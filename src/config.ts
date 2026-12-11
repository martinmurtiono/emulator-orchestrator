const env = process.env

function str(name: string, fallback = ''): string {
  const v = env[name]?.trim()
  return v ? v : fallback
}

function num(name: string, fallback: number): number {
  const raw = env[name]?.trim()
  if (!raw) return fallback
  const n = Number(raw)
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a non-negative number, got "${raw}"`)
  return n
}

function int(name: string, fallback: number): number {
  return Math.floor(num(name, fallback))
}

function bool(name: string, fallback: boolean): boolean {
  const raw = env[name]?.trim().toLowerCase()
  if (!raw) return fallback
  return ['1', 'true', 'yes', 'on'].includes(raw)
}

function screen(name: string, fallback: string) {
  const raw = str(name, fallback)
  const m = /^(\d+)x(\d+)@(\d+)$/.exec(raw)
  if (!m) throw new Error(`${name} must look like 720x1600@280, got "${raw}"`)
  return { width: Number(m[1]), height: Number(m[2]), density: Number(m[3]) }
}

function oneOf<T extends string>(name: string, options: readonly T[], fallback: T): T {
  const raw = str(name, fallback).toLowerCase()
  if (!options.includes(raw as T)) throw new Error(`${name} must be one of ${options.join(', ')}, got "${raw}"`)
  return raw as T
}

function list(name: string, fallback: string[] = []): string[] {
  const raw = env[name]
  if (raw === undefined) return fallback
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}

const BACKEND = oneOf('EMULATOR_BACKEND', ['redroid', 'emulator'] as const, 'redroid')

export const config = {
  port: int('PORT', 8080),

  /** Hard cap on emulator containers running at once (warm ones included). */
  maxEmulators: int('MAX_EMULATORS', 4),
  /** Booted-but-unclaimed containers kept ready so a visitor doesn't wait for a cold boot. Counts toward maxEmulators. */
  warmPoolSize: int('WARM_POOL_SIZE', 1),
  /** Visitors allowed to wait in line when every emulator is taken. Beyond this the API answers "busy". 0 = no queue. */
  maxQueueLength: int('MAX_QUEUE_LENGTH', 10),

  /** How long a visitor may use an emulator before it is taken back. */
  sessionMaxMs: int('SESSION_MAX_SECONDS', 600) * 1000,
  /** A session (or queue spot) with no heartbeat or open stream for this long is dropped. */
  heartbeatTimeoutMs: int('HEARTBEAT_TIMEOUT_SECONDS', 45) * 1000,
  /** Give up on a container that has not finished booting (and installing the app) by then. */
  bootTimeoutMs: int('BOOT_TIMEOUT_SECONDS', 300) * 1000,
  /** Warm containers older than this are recycled, so idle ones never go stale. 0 = never. */
  warmRecycleMs: num('WARM_RECYCLE_HOURS', 6) * 3600_000,

  /** A second "start" from the same client IP returns that IP's live session instead of taking another emulator. */
  oneSessionPerIp: bool('ONE_SESSION_PER_IP', true),
  /** Reverse proxies in front of this service that append to X-Forwarded-For (e.g. 1 when behind the portfolio's nginx). */
  trustedProxyHops: int('TRUSTED_PROXY_HOPS', 0),
  /** Allowed browser origins for CORS. Empty = any origin. */
  corsOrigins: list('CORS_ORIGINS'),

  emulator: {
    /**
     * What runs Android in each container:
     *  - redroid (default): Android in a container on the host's kernel (redroid/redroid images). Much lighter (no
     *    VM), boots in seconds without a snapshot, but needs the binder_linux kernel module and privileged containers.
     *  - emulator: the Android Emulator (an image built with emu-docker), under KVM. Snapshots, gRPC status and GPS.
     */
    backend: BACKEND,
    /** The phone image: redroid's own by default, or (required) the image built with emu-docker. */
    image: str('EMULATOR_IMAGE', BACKEND === 'redroid' ? 'redroid/redroid:15.0.0_64only-latest' : ''),
    network: str('EMULATOR_NETWORK', 'emulator-net'),
    namePrefix: str('EMULATOR_NAME_PREFIX', 'emu-slot-'),
    grpcPort: int('EMULATOR_GRPC_PORT', 8554),
    /** Extra emulator flags, passed to launch-emulator.sh as EMULATOR_PARAMS. */
    params: str('EMULATOR_PARAMS'),
    /** adb in the orchestrator's own container: the redroid backend reaches each phone's adbd over the network with it. */
    localAdbPath: str('ADB_PATH', 'adb'),
    /** Container memory limit in MiB, 0 = no limit. */
    memoryMb: int('EMULATOR_MEMORY_MB', 0),
    /** Container CPU limit, 0 = no limit. */
    cpus: num('EMULATOR_CPUS', 0),
    /**
     * Start every emulator from a "golden" snapshot: the app installed, set up and open, the device locked down.
     * The orchestrator builds that image itself on start (about a minute, once per APK/setting change), after which
     * a new emulator is ready in seconds instead of a cold boot plus install. Needs APP_APK_PATH.
     */
    snapshot: bool('EMULATOR_SNAPSHOT', true),
    /** Screen as WIDTHxHEIGHT@DPI. Fewer pixels = less to render and encode: smoother video, less bandwidth. */
    screen: screen('EMULATOR_SCREEN', '720x1600@280'),
    /** Put the emulator's /data on tmpfs (nothing survives the container). Not used with snapshots: see README. */
    tmpfsData: bool('EMULATOR_TMPFS_DATA', false),
    adbPath: str('EMULATOR_ADB_PATH', '/android/sdk/platform-tools/adb'),
  },

  app: {
    /** APK to install on every fresh emulator (path inside the orchestrator container). Empty = don't install anything. */
    apkPath: str('APP_APK_PATH'),
    /** Package to launch once the APK is installed, e.g. com.example.myapp. */
    package: str('APP_PACKAGE'),
    /**
     * Device admin component to make device owner after install, e.g. com.example.myapp/.KioskAdminReceiver.
     * An app that is device owner can pin itself to the screen (lock task mode), hiding Home, Recents and the rest of the OS.
     */
    deviceOwner: str('APP_DEVICE_OWNER'),
    /**
     * Optional: the only on-screen keyboard allowed, every other one (Gboard, voice typing) disabled. KEYBOARD_IME is
     * its input method, e.g. com.android.inputmethod.latin/.LatinIME (the AOSP keyboard in plain Android images);
     * KEYBOARD_APK_PATH optionally installs it first.
     */
    keyboardApkPath: str('KEYBOARD_APK_PATH'),
    keyboardIme: str('KEYBOARD_IME'),
  },

  scrcpy: {
    /** The scrcpy server (from the scrcpy release) and its exact version: the protocol changes between versions. */
    serverPath: str('SCRCPY_SERVER_PATH', '/app/scrcpy/scrcpy-server-v5.0.1'),
    version: str('SCRCPY_VERSION', '5.0.1'),
    /**
     * H.264 bit rate and frame cap. Lower = less bandwidth for visitors on slow connections. With redroid, the frame
     * cap is also the phone's display refresh rate: fewer frames rendered (in software) as well as encoded, less CPU.
     */
    bitRate: int('SCRCPY_BIT_RATE', 4_000_000),
    maxFps: int('SCRCPY_MAX_FPS', 60),
  },
}

export type Config = typeof config

export function validateConfig(c: Config) {
  const problems: string[] = []
  if (!c.emulator.image) problems.push('EMULATOR_IMAGE is required (the image built with emu-docker, or a prebuilt one).')
  if (c.maxEmulators < 1) problems.push('MAX_EMULATORS must be at least 1.')
  if (c.warmPoolSize > c.maxEmulators) problems.push('WARM_POOL_SIZE cannot be larger than MAX_EMULATORS.')
  if (c.app.package && !c.app.apkPath) problems.push('APP_PACKAGE is set but APP_APK_PATH is not.')
  if (c.app.deviceOwner && !c.app.deviceOwner.includes('/')) problems.push('APP_DEVICE_OWNER must be a component like com.example.app/.AdminReceiver.')
  if (c.app.deviceOwner && !c.app.apkPath) problems.push('APP_DEVICE_OWNER is set but APP_APK_PATH is not.')
  if (c.app.keyboardApkPath && !c.app.keyboardIme) problems.push('KEYBOARD_APK_PATH needs KEYBOARD_IME (the keyboard to switch to).')
  if (c.app.keyboardIme && !c.app.keyboardIme.includes('/')) problems.push('KEYBOARD_IME must be a component like com.example.keyboard/.LatinIME.')
  if (problems.length) throw new Error(`Invalid configuration:\n  - ${problems.join('\n  - ')}`)
}
