import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { Writable } from 'node:stream'
import Docker from 'dockerode'
import { config as appConfig, type Config } from './config.ts'
import { errMsg, log } from './log.ts'
import type { ScrcpyServer, StreamTarget } from './scrcpy.ts'

/** Every container we start carries this label, so stale ones can be found and removed. */
export const LABEL = 'emulator-orchestrator.slot'
/** Golden images are tagged <repo>:<hash of what went into them>. */
const GOLDEN_REPO = 'emulator-orchestrator-golden'
const SNAPSHOT_NAME = 'golden'
/** Bump whenever device setup (below) changes, so existing golden images are rebuilt. */
const SETUP_VERSION = 4
const AVD_CONFIG = '/android-home/MediumPhone.avd/config.ini'
const BASE_LAUNCHER = '/android/sdk/launch-emulator.sh'
const GOLDEN_LAUNCHER = '/android/sdk/launch-golden.sh'
/** Where the scrcpy server lives on the phone. */
export const SCRCPY_DEVICE_PATH = '/data/local/tmp/scrcpy-server.jar'
/**
 * scrcpy's socket is in Android; `adb forward` makes it 127.0.0.1:SCRCPY_FORWARD_PORT inside the container, and
 * socat (started with the emulator) makes that reachable from the orchestrator as <container>:SCRCPY_PORT.
 */
const SCRCPY_FORWARD_PORT = 27183
const SCRCPY_PORT = 27200
const SOCAT = `command -v socat >/dev/null && socat TCP-LISTEN:${SCRCPY_PORT},reuseaddr,fork TCP:127.0.0.1:${SCRCPY_FORWARD_PORT} &`

/**
 * Thin wrapper over the Docker API for emulator containers.
 *
 * With snapshots on (the default when there is an APK), init() makes sure a "golden" image exists: the base image
 * after one cold boot with the app installed, the device set up and locked down, the app open in kiosk mode, and
 * a quickboot snapshot of exactly that. Every slot then starts from it: the snapshot loads in a few seconds, with
 * nothing left to install. Without it, every slot cold-boots, wipes and sets up the device itself.
 */
export class EmulatorDriver {
  /** The emulator answers gRPC (boot status, GPS) on EMULATOR_GRPC_PORT. */
  readonly grpc: boolean = true
  protected docker = new Docker() // DOCKER_HOST, or /var/run/docker.sock
  protected cfg: Config['emulator']
  protected app: Config['app']
  private apk: Buffer | null = null
  private keyboardApk: Buffer | null = null
  protected scrcpyServer: Buffer | null = null
  protected scrcpyCfg: Config['scrcpy']
  /** What slots run, settled by `ready`: the golden image, or the base image if snapshots are off or failed. */
  private runImage = ''
  private golden = false
  private ready: Promise<void> = Promise.resolve()
  /** The `ready` that the current runImage came from, so only one rebuild starts when several boots fail at once. */
  private settled: Promise<void> = this.ready
  /** The base image's own entrypoint and command: a cold boot applies the screen settings, then runs them. */
  private baseEntrypoint: string[] = []
  private baseCmd: string[] = []

  constructor(cfg: Config = appConfig) {
    this.cfg = cfg.emulator
    this.app = cfg.app
    this.scrcpyCfg = cfg.scrcpy
  }

  /**
   * Checks the image and network exist, loads the APKs and removes containers left over from a previous run.
   * Then starts building the golden image if needed (in the background: start() waits for it).
   */
  async init() {
    await this.docker.ping()
    try {
      const info = await this.docker.getImage(this.cfg.image).inspect()
      const list = (v: string | string[] | null | undefined) => (v == null ? [] : Array.isArray(v) ? v : [v])
      this.baseEntrypoint = list(info.Config.Entrypoint)
      this.baseCmd = list(info.Config.Cmd)
    } catch {
      throw new Error(
        `Emulator image "${this.cfg.image}" is not on this Docker host. Build it with emu-docker or pull it first (see README).`,
      )
    }
    try {
      await this.docker.getNetwork(this.cfg.network).inspect()
    } catch {
      throw new Error(`Docker network "${this.cfg.network}" does not exist (docker compose creates it).`)
    }
    if (this.app.apkPath) {
      this.apk = await readFile(this.app.apkPath)
      log.info('loaded APK', { path: this.app.apkPath, bytes: this.apk.length })
    }
    this.scrcpyServer = await readFile(this.scrcpyCfg.serverPath).catch((err) => {
      throw new Error(`scrcpy server not found at ${this.scrcpyCfg.serverPath} (SCRCPY_SERVER_PATH): ${errMsg(err)}`)
    })
    if (this.app.keyboardApkPath) {
      this.keyboardApk = await readFile(this.app.keyboardApkPath)
      log.info('loaded keyboard APK', { path: this.app.keyboardApkPath, bytes: this.keyboardApk.length })
    }
    await this.removeAll()
    this.runImage = this.cfg.image
    if (this.cfg.snapshot && this.apk) this.ready = this.prepareGolden()
    this.settled = this.ready
  }

  /**
   * Removes every container this orchestrator ever started: ours carry the label and our name prefix (another
   * orchestrator on the same host, such as the test one, uses a different prefix and is left alone).
   */
  async removeAll() {
    const labelled = await this.docker.listContainers({ all: true, filters: { label: [LABEL] } })
    const stale = labelled.filter((c) => c.Names.some((n) => n.replace(/^\//, '').startsWith(this.cfg.namePrefix)))
    await Promise.all(stale.map((c) => this.remove(c.Id)))
    if (stale.length) log.info('removed leftover emulator containers', { count: stale.length })
  }

  /** Creates and starts the container for a slot. Anything already using the name is removed first. */
  async start(slot: number, name: string): Promise<string> {
    await this.ready
    try {
      return await this.create(name, String(slot), this.runImage, !this.golden)
    } catch (err: any) {
      // The golden image was deleted under us (e.g. `docker image prune -a` while no emulator was running):
      // build it again rather than failing every boot from now on.
      if (!this.golden || err?.statusCode !== 404 || !/no such image/i.test(errMsg(err))) throw err
      if (this.ready === this.settled) {
        log.warn('the golden image is gone, building it again', { image: this.runImage })
        this.golden = false
        this.runImage = this.cfg.image
        this.ready = this.prepareGolden()
        this.settled = this.ready
      }
      await this.ready
      return this.create(name, String(slot), this.runImage, !this.golden)
    }
  }

  protected async create(name: string, label: string, image: string, cold: boolean): Promise<string> {
    await this.remove(name)
    const container = await this.docker.createContainer({
      name,
      Image: image,
      Env: this.cfg.params ? [`EMULATOR_PARAMS=${this.cfg.params}`] : [],
      Labels: { [LABEL]: label },
      // A cold boot applies the screen settings to the AVD first. The golden image already has them, and its own
      // launcher. emu-docker images have no entrypoint, so the wrapper goes in the command, which the golden
      // image's commit then simply replaces (an entrypoint can't be cleared on commit).
      ...(cold && this.baseEntrypoint.length
        ? { Entrypoint: ['bash', '-c', this.coldLauncher(), 'launch'], Cmd: [...this.baseEntrypoint, ...this.baseCmd] }
        : cold
          ? { Cmd: ['bash', '-c', this.coldLauncher(), 'launch', ...this.baseCmd] }
          : {}),
      HostConfig: {
        Devices: [{ PathOnHost: '/dev/kvm', PathInContainer: '/dev/kvm', CgroupPermissions: 'rwm' }],
        NetworkMode: this.cfg.network,
        // Lets the emulator reach a TURN server running on the host as host.docker.internal.
        ExtraHosts: ['host.docker.internal:host-gateway'],
        // Not with a snapshot: the launch script would copy the whole AVD, snapshot included, into memory first.
        Tmpfs: this.cfg.tmpfsData && cold ? { '/data': 'rw,exec' } : undefined,
        Memory: this.cfg.memoryMb ? this.cfg.memoryMb * 1024 * 1024 : undefined,
        NanoCpus: this.cfg.cpus ? Math.round(this.cfg.cpus * 1e9) : undefined,
        RestartPolicy: { Name: 'no' },
      },
    })
    await container.start()
    return container.id
  }

  /**
   * Sets the screen size in the AVD (the image's AVD_CONFIG option writes to a path that doesn't exist), then runs
   * the image's own command. Images without that AVD (like the test stub) just run their command.
   */
  private coldLauncher(): string {
    const { width, height, density } = this.cfg.screen
    const settings = { 'hw.lcd.width': width, 'hw.lcd.height': height, 'hw.lcd.density': density }
    const edits = Object.entries(settings).map(
      ([k, v]) => `sed -i '/^${k.replace(/\./g, '\\.')} *=/d' ${AVD_CONFIG} && echo '${k}=${v}' >> ${AVD_CONFIG}`,
    )
    return `if [ -f ${AVD_CONFIG} ]; then ${edits.join(' && ')} || exit 1; fi; ${SOCAT} exec "$@"`
  }

  // ---------------------------------------------------------------- golden image

  private async prepareGolden() {
    try {
      const ref = `${GOLDEN_REPO}:${await this.goldenTag()}`
      const exists = await this.docker.getImage(ref).inspect().then(() => true, () => false)
      if (!exists) {
        log.info('building the golden snapshot image (once per APK or setting change, about a minute)', { image: ref })
        const started = Date.now()
        // Setting up a fresh Android has the odd race (see setDeviceOwner): start over from scratch if it fails.
        for (let attempt = 1; ; attempt++) {
          try {
            await this.buildGolden(ref)
            break
          } catch (err) {
            if (attempt >= 3) throw err
            log.warn('golden image build failed, trying again from scratch', { attempt, error: errMsg(err) })
          }
        }
        log.info('golden snapshot image built', { image: ref, ms: Date.now() - started })
      }
      this.runImage = ref
      this.golden = true
      await this.removeOldGoldens(ref)
    } catch (err) {
      log.error('could not build the golden snapshot image: cold-booting every emulator instead', { error: errMsg(err) })
    }
  }

  /** A hash of everything that goes into the golden image, so it is rebuilt whenever any of it changes. */
  private async goldenTag(): Promise<string> {
    const sha = (b: Buffer | null) => (b ? createHash('sha256').update(b).digest('hex') : null)
    const base = await this.docker.getImage(this.cfg.image).inspect()
    const inputs = {
      base: base.Id,
      apk: sha(this.apk),
      keyboard: sha(this.keyboardApk),
      scrcpy: sha(this.scrcpyServer),
      keyboardIme: this.app.keyboardIme,
      package: this.app.package,
      deviceOwner: this.app.deviceOwner,
      screen: this.cfg.screen,
      params: this.cfg.params,
      setup: SETUP_VERSION,
    }
    return createHash('sha256').update(JSON.stringify(inputs)).digest('hex').slice(0, 16)
  }

  private async buildGolden(ref: string) {
    const name = `${this.cfg.namePrefix}golden`
    const id = await this.create(name, 'golden', this.cfg.image, true)
    try {
      await this.setUpDevice(id, () => true)
      if (this.app.deviceOwner) await this.waitForKiosk(id)
      await sleep(3000) // let the app finish drawing
      // The launcher for snapshot boots: no wipe, load the snapshot, never save over it, no verbose logcat.
      const launcher = await this.exec(id, [
        'sh',
        '-c',
        `sed -e 's/ "-wipe-data"//' -e 's/"-no-snapshot-save"/"-no-snapshot-save" "-snapshot" "${SNAPSHOT_NAME}"/' ` +
          `-e '/"-logcat" "\\*:V"/d' ${BASE_LAUNCHER} > ${GOLDEN_LAUNCHER} && chmod +x ${GOLDEN_LAUNCHER} && ` +
          `grep -c -- '"-snapshot" "${SNAPSHOT_NAME}"' ${GOLDEN_LAUNCHER} && ! grep -q -- '-wipe-data' ${GOLDEN_LAUNCHER}`,
      ])
      if (launcher.exitCode !== 0) throw new Error(`could not write the snapshot launcher: ${launcher.output}`)
      const save = await this.adb(id, ['emu', 'avd', 'snapshot', 'save', SNAPSHOT_NAME], 180_000)
      if (!/\bOK\b/.test(save.output)) throw new Error(`snapshot save failed: ${save.output}`)
      await this.adb(id, ['emu', 'kill'], 30_000)
      const container = this.docker.getContainer(id)
      await Promise.race([container.wait(), sleep(60_000).then(() => container.stop({ t: 5 }))])
      const [repo, tag] = ref.split(':')
      // Replace the build container's command (the cold launcher) with the snapshot launcher.
      const cmd = JSON.stringify(['bash', '-c', `${SOCAT} exec bash ${GOLDEN_LAUNCHER}`])
      await container.commit({ repo, tag, changes: `CMD ${cmd}` })
    } finally {
      await this.remove(id)
    }
  }

  private async removeOldGoldens(keep: string) {
    const images = await this.docker.listImages({ filters: { reference: [GOLDEN_REPO] } })
    for (const image of images) {
      if (image.RepoTags?.includes(keep)) continue
      await this.docker.getImage(image.Id).remove().then(
        () => log.info('removed old golden image', { image: image.RepoTags?.join(',') }),
        () => {}, // still used by a container, or already gone
      )
    }
  }

  /** Force-removes a container by id or name. Missing containers are fine. */
  async remove(idOrName: string) {
    try {
      await this.docker.getContainer(idOrName).remove({ force: true, v: true })
    } catch (err: any) {
      if (err?.statusCode !== 404 && err?.statusCode !== 409) log.warn('container remove failed', { container: idOrName, error: errMsg(err) })
    }
  }

  async isRunning(id: string): Promise<boolean> {
    try {
      const info = await this.docker.getContainer(id).inspect()
      return info.State.Running
    } catch {
      return false
    }
  }

  /** Calls back with the id of any of our containers that dies, for as long as the process runs. */
  watchExits(onExit: (id: string) => void) {
    const connect = async () => {
      try {
        const stream = (await this.docker.getEvents({
          filters: { type: ['container'], event: ['die'], label: [LABEL] },
        })) as NodeJS.ReadableStream
        let buf = ''
        stream.on('data', (chunk: Buffer) => {
          buf += chunk.toString()
          let nl: number
          while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl).trim()
            buf = buf.slice(nl + 1)
            if (!line) continue
            try {
              onExit(JSON.parse(line).id)
            } catch {}
          }
        })
        stream.on('end', () => setTimeout(connect, 2000))
        stream.on('error', () => setTimeout(connect, 2000))
      } catch (err) {
        log.warn('docker event stream failed, retrying', { error: errMsg(err) })
        setTimeout(connect, 5000)
      }
    }
    void connect()
  }

  /** Runs a command in the container and returns its exit code and combined output. */
  async exec(id: string, cmd: string[], timeoutMs = 120_000): Promise<{ exitCode: number; output: string }> {
    const exec = await this.docker.getContainer(id).exec({ Cmd: cmd, AttachStdout: true, AttachStderr: true })
    const stream = await exec.start({ hijack: true, stdin: false })
    const chunks: Buffer[] = []
    const sink = new Writable({
      write(chunk, _enc, cb) {
        chunks.push(chunk)
        cb()
      },
    })
    this.docker.modem.demuxStream(stream, sink, sink)
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        stream.destroy()
        reject(new Error(`timed out after ${timeoutMs} ms: ${cmd.join(' ')}`))
      }, timeoutMs)
      const done = () => {
        clearTimeout(timer)
        resolve()
      }
      stream.on('end', done)
      stream.on('close', done)
      stream.on('error', (err) => {
        clearTimeout(timer)
        reject(err)
      })
    })
    const info = await exec.inspect()
    return { exitCode: info.ExitCode ?? -1, output: Buffer.concat(chunks).toString('utf8').trim() }
  }

  get installsApp(): boolean {
    return this.apk !== null
  }

  /**
   * Gets a freshly started emulator ready for a visitor. From the golden snapshot, everything is already there:
   * only the clock needs setting, as it restarts at the moment the snapshot was taken. Otherwise, set it all up.
   */
  async setUp(id: string, isCurrent: () => boolean) {
    if (this.golden) await this.syncClock(id, isCurrent)
    else await this.setUpDevice(id, isCurrent)
  }

  /**
   * Sets the clock (it is the snapshot's), which also proves adb reaches the phone: the stream (scrcpy) needs it.
   * Now and then a restore leaves Android hung (a kernel soft lockup, adb stuck "offline"): throwing here makes
   * the pool count it as a failed boot and start a fresh emulator instead of handing this one out.
   */
  private async syncClock(id: string, isCurrent: () => boolean) {
    const deadline = Date.now() + 30_000
    for (;;) {
      if (!isCurrent()) return
      const now = new Date()
      const p = (n: number) => String(n).padStart(2, '0')
      // toybox date: MMDDhhmmYYYY.ss, in UTC.
      const stamp = `${p(now.getUTCMonth() + 1)}${p(now.getUTCDate())}${p(now.getUTCHours())}${p(now.getUTCMinutes())}${now.getUTCFullYear()}.${p(now.getUTCSeconds())}`
      const r = await this.adb(id, ['shell', `su 0 date -u ${stamp}`], 10_000).catch((e) => ({ exitCode: -1, output: errMsg(e) }))
      if (r.exitCode === 0) return
      if (Date.now() > deadline) throw new Error(`the restored phone does not answer adb: ${r.output}`)
      await sleep(500) // adb reconnects to the restored device
    }
  }

  /** Installs the keyboard and the app, locks the device down, makes the app device owner and opens it. */
  private async setUpDevice(id: string, isCurrent: () => boolean) {
    if (!this.apk) return
    await this.waitForAndroid(id, isCurrent)
    if (!isCurrent()) return
    if (this.keyboardApk) await this.install(id, 'keyboard.apk', this.keyboardApk)
    if (this.app.keyboardIme) await this.useOnlyKeyboard(id, this.app.keyboardIme)
    await this.install(id, 'app.apk', this.apk)
    await this.pushScrcpy(id)
    await this.lockDown(id)
    if (this.app.deviceOwner) await this.setDeviceOwner(id, isCurrent)
    if (this.app.package) await this.launchApp(id)
  }

  /** The emulator reports "booted" a little before the package manager is ready. */
  protected async waitForAndroid(id: string, isCurrent: () => boolean) {
    const deadline = Date.now() + 120_000
    for (;;) {
      if (!isCurrent()) return
      const r = await this.adb(id, ['shell', 'getprop', 'sys.boot_completed'], 30_000).catch((e) => ({ exitCode: -1, output: errMsg(e) }))
      if (r.output.trim() === '1') return
      if (Date.now() > deadline) throw new Error(`adb never saw sys.boot_completed=1 (last output: ${r.output})`)
      await sleep(1000)
    }
  }

  protected async pushScrcpy(id: string) {
    if (!this.scrcpyServer) return
    await this.docker.getContainer(id).putArchive(tarSingleFile('scrcpy-server.jar', this.scrcpyServer), { path: '/tmp' })
    const r = await this.adb(id, ['push', '/tmp/scrcpy-server.jar', SCRCPY_DEVICE_PATH], 60_000)
    if (r.exitCode !== 0) throw new Error(`could not push the scrcpy server: ${r.output}`)
  }

  /**
   * Starts a scrcpy server on the phone for one stream, reachable as <container>:SCRCPY_PORT once it listens
   * (connect, then read its dummy byte). It runs until the stream's sockets close. `scid` tells streams apart:
   * a reconnecting visitor gets a new one, and the forward switches to it.
   */
  async startScrcpy({ containerId: id, host }: StreamTarget, scid: string): Promise<ScrcpyServer> {
    const socket = `localabstract:scrcpy_${scid}`
    const fwd = await this.adb(id, ['forward', `tcp:${SCRCPY_FORWARD_PORT}`, socket], 15_000)
    if (fwd.exitCode !== 0) throw new Error(`adb forward failed: ${fwd.output}`)
    const exited = this.exec(id, [this.cfg.adbPath, 'shell', this.scrcpyCommand(scid)], 24 * 3600_000).then(
      (r) => r.output,
      (err) => errMsg(err),
    )
    return { exited, address: { host, port: SCRCPY_PORT } }
  }

  /** The shell command that runs the scrcpy server for one stream. */
  protected scrcpyCommand(scid: string): string {
    const { version, bitRate, maxFps } = this.scrcpyCfg
    const args = [
      `scid=${scid}`,
      'log_level=warn',
      'tunnel_forward=true',
      'audio=false',
      'control=true',
      'video_codec=h264',
      `video_bit_rate=${bitRate}`,
      `max_fps=${maxFps}`,
      'send_device_meta=false',
      'clipboard_autosync=false', // the phone's clipboard stays on the phone
      'power_on=false',
      // Otherwise scrcpy deletes its own jar as it starts (it expects to be pushed each time), and the next
      // stream on this phone (a reconnect, a reload) would find nothing to run.
      'cleanup=false',
    ]
    return `CLASSPATH=${SCRCPY_DEVICE_PATH} app_process / com.genymobile.scrcpy.Server ${version} ${args.join(' ')}`
  }

  protected async install(id: string, file: string, apk: Buffer) {
    await this.docker.getContainer(id).putArchive(tarSingleFile(file, apk), { path: '/tmp' })
    const r = await this.adb(id, ['install', '-r', '-g', `/tmp/${file}`], 180_000)
    if (r.exitCode !== 0 || !r.output.includes('Success')) throw new Error(`adb install ${file} failed: ${r.output}`)
  }

  /** Makes one keyboard the only one: Gboard (with its stylus and handwriting prompts) and voice typing are disabled. */
  private async useOnlyKeyboard(id: string, ime: string) {
    // A just-installed keyboard takes a moment to show up as an input method.
    let ids: string[] = []
    for (const deadline = Date.now() + 30_000; ; ) {
      const list = await this.adb(id, ['shell', 'ime', 'list', '-a', '-s'], 30_000)
      ids = list.output.split(/\s+/).filter((x) => x.includes('/'))
      if (ids.includes(ime)) break
      if (Date.now() > deadline) throw new Error(`${ime} is not an input method on the device (found: ${ids.join(', ')})`)
      await sleep(1000)
    }
    const others = ids.filter((x) => x !== ime)
    const r = await this.adb(id, ['shell', [`ime enable ${ime}`, `ime set ${ime}`, ...others.map((o) => `ime disable ${o}`)].join(' && ')], 30_000)
    if (r.exitCode !== 0) throw new Error(`could not switch keyboards: ${r.output}`)
    for (const pkg of new Set(others.map((o) => o.split('/')[0]))) {
      await this.adb(id, ['shell', 'pm', 'disable-user', '--user', '0', pkg], 30_000).catch(() => {})
    }
    // AOSP's keyboard otherwise keeps asking "Suggest contact names?" above the keys. (The phone has no contacts.)
    await this.adb(id, ['shell', 'pm', 'grant', ime.split('/')[0], 'android.permission.READ_CONTACTS'], 30_000).catch(() => {})
  }

  /** System settings that keep Android out of the way: no stylus prompts, pop-up notifications or screen timeout. */
  private async lockDown(id: string) {
    const commands = [
      'settings put secure stylus_handwriting_enabled 0', // the emulated touchscreen claims stylus support
      'settings put secure show_ime_with_hard_keyboard 1', // the emulator has a hardware keyboard: show the on-screen one anyway
      'settings put global heads_up_notifications_enabled 0',
      'settings put secure immersive_mode_confirmations confirmed', // no "viewing full screen" hint
      'settings put global window_animation_scale 0.5', // shorter animations: snappier, and fewer frames to stream
      'settings put global transition_animation_scale 0.5',
      'settings put global animator_duration_scale 0.5',
      'settings put system screen_off_timeout 2147483647',
      'svc power stayon true',
    ]
    const r = await this.adb(id, ['shell', commands.join(' && ')], 60_000)
    if (r.exitCode !== 0) throw new Error(`device settings failed: ${r.output}`)
  }

  /**
   * Makes the app device owner, so it can pin itself to the screen. A freshly wiped emulator has no accounts,
   * but for a while after boot Android (14+) still answers "there are already some accounts on the device":
   * it checks accounts from a cache that is filled in the background. Retry until that settles. A failed attempt
   * can still leave the app registered as an admin, and the next would refuse: remove that admin before retrying.
   */
  private async setDeviceOwner(id: string, isCurrent: () => boolean) {
    const deadline = Date.now() + 90_000
    for (let attempt = 1; ; attempt++) {
      if (!isCurrent()) return
      const r = await this.adb(id, ['shell', 'dpm', 'set-device-owner', this.app.deviceOwner], 60_000)
      if (r.exitCode === 0 && r.output.includes('Success')) {
        if (attempt > 1) log.info('device owner set', { attempts: attempt })
        return
      }
      const retryable = r.output.includes('already some accounts') || r.output.includes('already an admin')
      if (!retryable || Date.now() > deadline) throw new Error(`dpm set-device-owner failed: ${r.output.split('\n')[0]}`)
      await this.adb(id, ['shell', 'dpm', 'remove-active-admin', this.app.deviceOwner], 30_000).catch(() => {})
      await sleep(3000)
    }
  }

  /** Waits for the app to pin itself (lock task mode), so the snapshot is taken with the kiosk already on. */
  private async waitForKiosk(id: string) {
    const deadline = Date.now() + 30_000
    while (Date.now() < deadline) {
      const r = await this.adb(id, ['shell', 'dumpsys', 'activity', 'activities'], 30_000)
      if (r.output.includes('mLockTaskModeState=LOCKED')) return
      await sleep(1000)
    }
    log.warn('the app did not enter kiosk mode before the snapshot; check APP_DEVICE_OWNER and the app')
  }

  /** Brings the app to the front (used again when a warm emulator is handed to a visitor). */
  async launchApp(id: string) {
    if (!this.app.package) return
    // --pct-syskeys 0: monkey refuses to run on a device with no physical keys (redroid) unless told not to press any.
    const launch = ['monkey', '--pct-syskeys', '0', '-p', this.app.package, '-c', 'android.intent.category.LAUNCHER', '1']
    const r = await this.adb(id, ['shell', ...launch], 30_000)
    if (r.exitCode !== 0) log.warn('could not launch app', { package: this.app.package, output: r.output })
  }

  protected adb(id: string, args: string[], timeoutMs: number): Promise<{ exitCode: number; output: string }> {
    return this.exec(id, [this.cfg.adbPath, ...args], timeoutMs)
  }
}

export function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms))
}

/** A tar archive holding one regular file, which is what Docker's putArchive wants. */
export function tarSingleFile(name: string, data: Buffer): Buffer {
  const header = Buffer.alloc(512)
  const octal = (n: number, len: number) => n.toString(8).padStart(len - 1, '0') + '\0'
  header.write(name, 0, 100, 'utf8')
  header.write(octal(0o644, 8), 100)
  header.write(octal(0, 8), 108)
  header.write(octal(0, 8), 116)
  header.write(octal(data.length, 12), 124)
  header.write(octal(Math.floor(Date.now() / 1000), 12), 136)
  header.write('        ', 148) // checksum is computed with this field as spaces
  header.write('0', 156) // regular file
  header.write('ustar\0', 257)
  header.write('00', 263)
  let sum = 0
  for (const b of header) sum += b
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148)
  const pad = (512 - (data.length % 512)) % 512
  return Buffer.concat([header, data, Buffer.alloc(pad), Buffer.alloc(1024)])
}
