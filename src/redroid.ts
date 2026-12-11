import { execFile, spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { posix } from 'node:path'
import { config as appConfig, type Config } from './config.ts'
import { EmulatorDriver, LABEL, SCRCPY_DEVICE_PATH, sleep, tarSingleFile } from './docker.ts'
import { errMsg, log } from './log.ts'
import type { ScrcpyServer, StreamTarget } from './scrcpy.ts'

/** adbd's port in a redroid container. */
const ADB_PORT = 5555
/** Where files go on the phone before they are installed (shell can read them there). */
const DEVICE_TMP = '/data/local/tmp'

/**
 * Runs each phone as a redroid container (https://github.com/remote-android/redroid-doc): Android on the host's
 * own kernel, no VM. Compared with the emulator it uses about a quarter of the memory, next to no CPU while idle,
 * and boots in under ten seconds, so there is no golden snapshot: every phone boots fresh and is set up in seconds.
 *
 * There is no emulator gRPC and no adb inside the container. The orchestrator runs adb itself and reaches each
 * phone's adbd over the Docker network (<slot name>:5555), which also gives commands Android's full environment
 * (a plain `docker exec` lacks BOOTCLASSPATH, so app_process tools like scrcpy and monkey fail silently there).
 * The screen streams through an `adb forward` on the orchestrator's own loopback.
 *
 * Device setup (keyboard, install, lockdown, kiosk, launch) is the emulator driver's, over this adb.
 *
 * Needs, on the host: the binder_linux module (modprobe binder_linux devices="binder,hwbinder,vndbinder"), and
 * privileged containers: Android's init mounts binderfs and more, which nothing short of --privileged allows.
 */
export class RedroidDriver extends EmulatorDriver {
  override readonly grpc = false
  private adbPath: string
  /** Container id → slot name (its host name on the network), for adb serials. */
  private names = new Map<string, string>()

  constructor(cfg: Config = appConfig) {
    // No snapshots: a cold boot is already about as fast as a snapshot restore.
    super({ ...cfg, emulator: { ...cfg.emulator, snapshot: false } })
    this.adbPath = cfg.emulator.localAdbPath
  }

  override async init() {
    // /proc/filesystems is the host kernel's: binderfs shows up once binder_linux is loaded.
    const filesystems = await readFile('/proc/filesystems', 'utf8').catch(() => '')
    if (!/\bbinder\b/.test(filesystems)) {
      throw new Error(
        'The host kernel has no binder (redroid needs it). On the host: sudo modprobe binder_linux devices="binder,hwbinder,vndbinder"',
      )
    }
    const started = await this.localAdb(['start-server'], 30_000)
    if (started.exitCode !== 0) throw new Error(`could not start adb (${this.adbPath}): ${started.output}`)
    await super.init()
  }

  protected override async create(name: string, label: string, image: string): Promise<string> {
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
      Image: image,
      Cmd: boot, // the image's entrypoint is Android's /init; these are its boot parameters
      Labels: { [LABEL]: label },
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

  override async remove(idOrName: string) {
    const name = this.names.get(idOrName) ?? idOrName
    for (const [id, n] of this.names) if (n === name) this.names.delete(id)
    // Forget the old connection: the next container with this name has a new address.
    await this.localAdb(['disconnect', serial(name)], 10_000).catch(() => {})
    await super.remove(idOrName)
  }

  /** Connects adb to the phone once adbd is up, then waits for Android as the emulator driver does. */
  protected override async waitForAndroid(id: string, isCurrent: () => boolean) {
    const target = this.serialOf(id)
    const deadline = Date.now() + 60_000
    for (let attempt = 0; ; attempt++) {
      if (!isCurrent()) return
      const r = await this.localAdb(['connect', target], 10_000)
      if (/^connected to|already connected/m.test(r.output)) break
      if (attempt % 5 === 4 && !(await this.isRunning(id))) throw new Error('container exited while booting')
      if (Date.now() > deadline) throw new Error(`adb could not connect to ${target}: ${r.output}`)
      await sleep(500)
    }
    await super.waitForAndroid(id, isCurrent)
  }

  protected override async install(id: string, file: string, apk: Buffer) {
    await this.docker.getContainer(id).putArchive(tarSingleFile(file, apk), { path: DEVICE_TMP })
    const path = `${DEVICE_TMP}/${file}`
    const r = await this.adb(id, ['shell', 'pm', 'install', '-r', '-g', path], 180_000)
    await this.adb(id, ['shell', 'rm', '-f', path], 10_000).catch(() => {})
    if (r.exitCode !== 0 || !r.output.includes('Success')) throw new Error(`pm install ${file} failed: ${r.output}`)
  }

  protected override async pushScrcpy(id: string) {
    if (!this.scrcpyServer) return
    const { dir, base } = posix.parse(SCRCPY_DEVICE_PATH)
    await this.docker.getContainer(id).putArchive(tarSingleFile(base, this.scrcpyServer), { path: dir })
  }

  /**
   * Starts a scrcpy server for one stream. Each stream gets its own forward (a free port on the orchestrator's
   * loopback, never reachable from outside), removed again when the server stops.
   */
  override async startScrcpy({ containerId }: StreamTarget, scid: string): Promise<ScrcpyServer> {
    const fwd = await this.adb(containerId, ['forward', 'tcp:0', `localabstract:scrcpy_${scid}`], 15_000)
    const port = Number(fwd.output.trim())
    if (fwd.exitCode !== 0 || !Number.isInteger(port) || port <= 0) throw new Error(`adb forward failed: ${fwd.output}`)
    const target = this.serialOf(containerId)
    const exited = new Promise<string>((resolve) => {
      const child = spawn(this.adbPath, ['-s', target, 'shell', this.scrcpyCommand(scid)], { stdio: ['ignore', 'pipe', 'pipe'] })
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

  protected override adb(id: string, args: string[], timeoutMs: number) {
    return this.localAdb(['-s', this.serialOf(id), ...args], timeoutMs)
  }

  private serialOf(id: string): string {
    const name = this.names.get(id)
    if (!name) throw new Error(`unknown redroid container ${id.slice(0, 12)}`)
    return serial(name)
  }

  /** Runs the orchestrator's adb; never throws for a failed command (see exitCode). */
  private localAdb(args: string[], timeoutMs: number): Promise<{ exitCode: number; output: string }> {
    return new Promise((resolve) => {
      execFile(this.adbPath, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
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
