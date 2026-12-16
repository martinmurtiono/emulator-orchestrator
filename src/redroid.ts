import { execFile, spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { posix } from 'node:path'
import Docker from 'dockerode'
import { config as appConfig, type Config } from './config.ts'
import { errMsg, log } from './log.ts'
import type { ScrcpyServer, StreamTarget } from './scrcpy.ts'

/** Every container we start carries this label, so stale ones can be found and removed. */
export const LABEL = 'emulator-orchestrator.slot'
/** adbd's port in a redroid container. */
const ADB_PORT = 5555
/** Where files go on the phone before they are installed (shell can read them there). */
const DEVICE_TMP = '/data/local/tmp'
/** Where the scrcpy server lives on the phone. */
const SCRCPY_DEVICE_PATH = `${DEVICE_TMP}/scrcpy-server.jar`

type AdbResult = { exitCode: number; output: string }

/**
 * Runs each phone as a redroid container (https://github.com/remote-android/redroid-doc): Android on the host's
 * own kernel, no VM. A phone boots in about ten seconds and is set up in a few more, so every visitor gets a fresh one.
 *
 * The orchestrator runs adb itself and reaches each phone's adbd over the Docker network (<slot name>:5555), which
 * also gives commands Android's full environment (a plain `docker exec` lacks BOOTCLASSPATH, so app_process tools
 * like scrcpy and monkey fail silently there). The screen streams through an `adb forward` on the orchestrator's
 * own loopback.
 *
 * Needs, on the host: the binder_linux module (modprobe binder_linux devices="binder,hwbinder,vndbinder"), and
 * privileged containers: Android's init mounts binderfs and more, which nothing short of --privileged allows.
 */
export class RedroidDriver {
  private docker = new Docker() // DOCKER_HOST, or /var/run/docker.sock
  private cfg: Config['emulator']
  private app: Config['app']
  private scrcpyCfg: Config['scrcpy']
  private bootTimeoutMs: number
  private apk: Buffer | null = null
  private keyboardApk: Buffer | null = null
  private scrcpyServer: Buffer | null = null
  /** Container id → slot name (its host name on the network), for adb serials. */
  private names = new Map<string, string>()

  constructor(cfg: Config = appConfig) {
    this.cfg = cfg.emulator
    this.app = cfg.app
    this.scrcpyCfg = cfg.scrcpy
    this.bootTimeoutMs = cfg.bootTimeoutMs
  }

  /** Checks binder, Docker, the image and the network, loads the APKs and removes containers left from a previous run. */
  async init() {
    if (this.cfg.checkBinder) {
      // /proc/filesystems is the host kernel's: binderfs shows up once binder_linux is loaded.
      const filesystems = await readFile('/proc/filesystems', 'utf8').catch(() => '')
      if (!/\bbinder\b/.test(filesystems)) {
        throw new Error(
          'The host kernel has no binder (redroid needs it). On the host: sudo modprobe binder_linux devices="binder,hwbinder,vndbinder"',
        )
      }
    }
    await this.docker.ping()
    try {
      await this.docker.getImage(this.cfg.image).inspect()
    } catch {
      throw new Error(`Image "${this.cfg.image}" is not on this Docker host. Pull it first: docker pull ${this.cfg.image}`)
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
    const started = await this.localAdb(['start-server'], 30_000)
    if (started.exitCode !== 0) throw new Error(`could not start adb (${this.cfg.adbPath}): ${started.output}`)
    await this.removeAll()
  }

  /**
   * Removes every container this orchestrator ever started: ours carry the label and our name prefix (another
   * orchestrator on the same host, such as the test one, uses a different prefix and is left alone).
   */
  async removeAll() {
    const labelled = await this.docker.listContainers({ all: true, filters: { label: [LABEL] } })
    const stale = labelled.filter((c) => c.Names.some((n) => n.replace(/^\//, '').startsWith(this.cfg.namePrefix)))
    await Promise.all(stale.map((c) => this.remove(c.Id)))
    if (stale.length) log.info('removed leftover phone containers', { count: stale.length })
  }

  /** Creates and starts the container for a slot. Anything already using the name is removed first. */
  async start(slot: number, name: string): Promise<string> {
    await this.remove(name)
    const { width, height, density } = this.cfg.screen
    const boot = [
      `androidboot.redroid_width=${width}`,
      `androidboot.redroid_height=${height}`,
      `androidboot.redroid_dpi=${density}`,
      // The display's refresh rate: without a GPU every frame is drawn in software, so this sets the CPU cost.
      `androidboot.redroid_fps=${this.scrcpyCfg.maxFps}`,
      'androidboot.redroid_gpu_mode=guest',
      'androidboot.use_memfd=true', // instead of ashmem, which newer kernels don't have
      ...this.cfg.params.split(/\s+/).filter(Boolean),
    ]
    const container = await this.docker.createContainer({
      name,
      Image: this.cfg.image,
      Cmd: boot, // the image's entrypoint is Android's /init; these are its boot parameters
      Labels: { [LABEL]: String(slot) },
      HostConfig: {
        Privileged: true,
        NetworkMode: this.cfg.network,
        Memory: this.cfg.memoryMb ? this.cfg.memoryMb * 1024 * 1024 : undefined,
        NanoCpus: this.cfg.cpus ? Math.round(this.cfg.cpus * 1e9) : undefined,
        RestartPolicy: { Name: 'no' },
      },
    })
    this.names.set(container.id, name)
    await container.start()
    return container.id
  }

  /** Force-removes a container by id or name. Missing containers are fine. */
  async remove(idOrName: string) {
    const name = this.names.get(idOrName) ?? idOrName
    for (const [id, n] of this.names) if (n === name) this.names.delete(id)
    // Forget the old connection: the next container with this name has a new address.
    await this.localAdb(['disconnect', serial(name)], 10_000).catch(() => {})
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

  get installsApp(): boolean {
    return this.apk !== null
  }

  /**
   * Gets a freshly started phone ready for a visitor: waits for Android, pushes the scrcpy server, then installs the
   * keyboard and the app, locks the device down, makes the app device owner and opens it.
   */
  async setUp(id: string, isCurrent: () => boolean) {
    await this.waitForAndroid(id, isCurrent)
    if (!isCurrent()) return
    await this.pushScrcpy(id)
    if (!this.apk) return
    if (this.keyboardApk) await this.install(id, 'keyboard.apk', this.keyboardApk)
    if (this.app.keyboardIme) await this.useOnlyKeyboard(id, this.app.keyboardIme)
    await this.install(id, 'app.apk', this.apk)
    await this.lockDown(id)
    if (this.app.deviceOwner) await this.setDeviceOwner(id, isCurrent)
    if (this.app.package) await this.launchApp(id)
  }

  /** Connects adb once adbd is up, then waits for Android to finish booting (BOOT_TIMEOUT_SECONDS in all). */
  private async waitForAndroid(id: string, isCurrent: () => boolean) {
    const target = this.serialOf(id)
    const deadline = Date.now() + this.bootTimeoutMs
    for (let attempt = 0; ; attempt++) {
      if (!isCurrent()) return
      const r = await this.localAdb(['connect', target], 10_000)
      if (/^connected to|already connected/m.test(r.output)) break
      if (attempt % 5 === 4 && !(await this.isRunning(id))) throw new Error('container exited while booting')
      if (Date.now() > deadline) throw new Error(`adb could not connect to ${target}: ${r.output}`)
      await sleep(500)
    }
    // sys.boot_completed comes a little before the package manager is ready, but close enough for what follows.
    for (;;) {
      if (!isCurrent()) return
      const r = await this.adb(id, ['shell', 'getprop', 'sys.boot_completed'], 30_000)
      if (r.output.trim() === '1') return
      if (Date.now() > deadline) throw new Error(`adb never saw sys.boot_completed=1 (last output: ${r.output})`)
      await sleep(1000)
    }
  }

  private async pushScrcpy(id: string) {
    if (!this.scrcpyServer) return
    const { dir, base } = posix.parse(SCRCPY_DEVICE_PATH)
    await this.docker.getContainer(id).putArchive(tarSingleFile(base, this.scrcpyServer), { path: dir })
  }

  /**
   * Starts a scrcpy server for one stream. Each stream gets its own forward (a free port on the orchestrator's
   * loopback, never reachable from outside), removed again when the server stops. `scid` tells streams apart: a
   * reconnecting visitor gets a new one.
   */
  async startScrcpy({ containerId }: StreamTarget, scid: string): Promise<ScrcpyServer> {
    const fwd = await this.adb(containerId, ['forward', 'tcp:0', `localabstract:scrcpy_${scid}`], 15_000)
    const port = Number(fwd.output.trim())
    if (fwd.exitCode !== 0 || !Number.isInteger(port) || port <= 0) throw new Error(`adb forward failed: ${fwd.output}`)
    const target = this.serialOf(containerId)
    const exited = new Promise<string>((resolve) => {
      const child = spawn(this.cfg.adbPath, ['-s', target, 'shell', this.scrcpyCommand(scid)], { stdio: ['ignore', 'pipe', 'pipe'] })
      let output = ''
      const keep = (chunk: Buffer) => (output = (output + chunk.toString()).slice(-4000))
      child.stdout.on('data', keep)
      child.stderr.on('data', keep)
      child.on('error', (err) => resolve(errMsg(err)))
      child.on('close', () => {
        void this.localAdb(['-s', target, 'forward', '--remove', `tcp:${port}`], 10_000).catch(() => {})
        resolve(output.trim())
      })
    })
    return { exited, address: { host: '127.0.0.1', port } }
  }

  /** The shell command that runs the scrcpy server for one stream. */
  private scrcpyCommand(scid: string): string {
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

  private async install(id: string, file: string, apk: Buffer) {
    await this.docker.getContainer(id).putArchive(tarSingleFile(file, apk), { path: DEVICE_TMP })
    const path = `${DEVICE_TMP}/${file}`
    const r = await this.adb(id, ['shell', 'pm', 'install', '-r', '-g', path], 180_000)
    await this.adb(id, ['shell', 'rm', '-f', path], 10_000).catch(() => {})
    if (r.exitCode !== 0 || !r.output.includes('Success')) throw new Error(`pm install ${file} failed: ${r.output}`)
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
      'settings put secure stylus_handwriting_enabled 0',
      'settings put secure show_ime_with_hard_keyboard 1', // show the on-screen keyboard even if Android thinks there is a hardware one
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
   * Makes the app device owner, so it can pin itself to the screen. A fresh phone has no accounts, but for a while
   * after boot Android (14+) still answers "there are already some accounts on the device": it checks accounts from
   * a cache that is filled in the background. Retry until that settles. A failed attempt can still leave the app
   * registered as an admin, and the next would refuse: remove that admin before retrying.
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

  /** Brings the app to the front (used again when a warm phone is handed to a visitor). */
  async launchApp(id: string) {
    if (!this.app.package) return
    // --pct-syskeys 0: monkey refuses to run on a device with no physical keys unless told not to press any.
    const launch = ['monkey', '--pct-syskeys', '0', '-p', this.app.package, '-c', 'android.intent.category.LAUNCHER', '1']
    const r = await this.adb(id, ['shell', ...launch], 30_000)
    if (r.exitCode !== 0) log.warn('could not launch app', { package: this.app.package, output: r.output })
  }

  private adb(id: string, args: string[], timeoutMs: number): Promise<AdbResult> {
    return this.localAdb(['-s', this.serialOf(id), ...args], timeoutMs)
  }

  private serialOf(id: string): string {
    const name = this.names.get(id)
    if (!name) throw new Error(`unknown phone container ${id.slice(0, 12)}`)
    return serial(name)
  }

  /** Runs the orchestrator's adb; never throws for a failed command (see exitCode). */
  private localAdb(args: string[], timeoutMs: number): Promise<AdbResult> {
    return new Promise((resolve) => {
      execFile(this.cfg.adbPath, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
        const output = `${stdout}${stderr}`.trim()
        if (err && typeof err.code !== 'number') log.warn('adb failed to run', { args: args.join(' '), error: errMsg(err) })
        resolve({ exitCode: err ? (typeof err.code === 'number' ? err.code : -1) : 0, output: output || (err ? errMsg(err) : '') })
      })
    })
  }
}

function serial(name: string) {
  return `${name}:${ADB_PORT}`
}

export function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms))
}

/** A tar archive holding one regular file, which is what Docker's putArchive wants. */
function tarSingleFile(name: string, data: Buffer): Buffer {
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
