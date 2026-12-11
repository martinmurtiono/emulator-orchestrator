import { randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { config as appConfig, type Config } from './config.ts'
import { sleep, type EmulatorDriver } from './docker.ts'
import { EmulatorClient } from './grpc.ts'
import { errMsg, log } from './log.ts'

export type SessionState = 'queued' | 'starting' | 'ready' | 'ended'
export type EndReason = 'user' | 'expired' | 'inactive' | 'boot_failed' | 'emulator_exited' | 'shutdown'

export interface Session {
  /** Secret: whoever holds it controls the session, and it is part of the gateway URL. */
  id: string
  ip: string
  state: SessionState
  createdAt: number
  lastSeen: number
  slot: Slot | null
  readyAt?: number
  expiresAt?: number
  endedAt?: number
  endReason?: EndReason
  bootFailures: number
}

/**
 * A slot is one of the MAX_EMULATORS places a container can run in. It's named
 * (emu-slot-0, …) so the orchestrator can reach it over the Docker network by name.
 *
 *   empty ──boot()──▶ booting ──▶ ready ──stop()──▶ stopping ──▶ empty
 *
 * A slot with no session while booting/ready is "warm": waiting for the next visitor.
 */
export type SlotPhase = 'empty' | 'booting' | 'ready' | 'stopping'

export interface Slot {
  index: number
  name: string
  phase: SlotPhase
  /** Bumped every boot and stop, so a slow async step can tell it has been overtaken. */
  generation: number
  containerId: string | null
  client: EmulatorClient | null
  session: Session | null
  bootStartedAt: number
  readyAt: number
  stopping: Promise<void> | null
}

export interface SessionView {
  id: string
  state: SessionState
  /** 1-based place in line, while queued. */
  position?: number
  /** Rough guess, while queued or starting. */
  estimatedWaitSeconds?: number
  /** Gateway base path, once ready: the screen streams from <gatewayPath>/api/v1/emulator/scrcpy. */
  gatewayPath?: string
  expiresAt?: string
  endReason?: EndReason
  /** How often the client should call the heartbeat endpoint. */
  heartbeatIntervalSeconds: number
}

const ENDED_RETENTION_MS = 5 * 60_000
const DEFAULT_BOOT_ESTIMATE_MS = 60_000

export class Pool extends EventEmitter<{ 'session-ended': [Session] }> {
  readonly slots: Slot[]
  private sessions = new Map<string, Session>()
  private queue: Session[] = []
  private driver: EmulatorDriver
  private cfg: Config
  private timer: NodeJS.Timeout | null = null
  private shuttingDown = false
  private bootDurations: number[] = []
  private consecutiveBootFailures = 0
  private bootBackoffUntil = 0
  private backoffTimer: NodeJS.Timeout | null = null

  constructor(driver: EmulatorDriver, cfg: Config = appConfig) {
    super()
    this.driver = driver
    this.cfg = cfg
    this.slots = Array.from({ length: cfg.maxEmulators }, (_, index) => ({
      index,
      name: `${cfg.emulator.namePrefix}${index}`,
      phase: 'empty' as SlotPhase,
      generation: 0,
      containerId: null,
      client: null,
      session: null,
      bootStartedAt: 0,
      readyAt: 0,
      stopping: null,
    }))
  }

  start() {
    this.driver.watchExits((id) => this.onContainerExit(id))
    this.timer = setInterval(() => this.tick(), 1000)
    this.pump()
  }

  async shutdown() {
    this.shuttingDown = true
    if (this.timer) clearInterval(this.timer)
    if (this.backoffTimer) clearTimeout(this.backoffTimer)
    for (const s of this.sessions.values()) this.endSession(s, 'shutdown')
    await Promise.all(this.slots.map((slot) => this.stopSlot(slot)))
  }

  // ---------------------------------------------------------------- sessions

  /**
   * Starts a session for a visitor: hands them an emulator if one is free (or warm),
   * otherwise puts them in line. Returns null when the line is full too.
   */
  createSession(ip: string): { session: Session; resumed: boolean } | null {
    if (this.cfg.oneSessionPerIp) {
      for (const s of this.sessions.values()) {
        if (s.ip === ip && s.state !== 'ended') {
          this.touch(s)
          return { session: s, resumed: true }
        }
      }
    }
    const freeSlot = this.slots.some((slot) => !slot.session && slot.phase !== 'stopping')
    if (!freeSlot && this.queue.length >= this.cfg.maxQueueLength) return null

    const now = Date.now()
    const session: Session = {
      id: randomBytes(24).toString('base64url'),
      ip,
      state: 'queued',
      createdAt: now,
      lastSeen: now,
      slot: null,
      bootFailures: 0,
    }
    this.sessions.set(session.id, session)
    this.queue.push(session)
    log.info('session created', { session: short(session), queueLength: this.queue.length })
    this.pump()
    return { session, resumed: false }
  }

  get(id: string): Session | undefined {
    return this.sessions.get(id)
  }

  /** Marks the visitor as still there. */
  touch(s: Session) {
    if (s.state !== 'ended') s.lastSeen = Date.now()
  }

  endSession(s: Session, reason: EndReason) {
    if (s.state === 'ended') return
    const wasReady = s.state === 'ready'
    s.state = 'ended'
    s.endReason = reason
    s.endedAt = Date.now()
    const qi = this.queue.indexOf(s)
    if (qi >= 0) this.queue.splice(qi, 1)

    const slot = s.slot
    s.slot = null
    if (slot) {
      slot.session = null
      // A visitor who got to use the emulator leaves it dirty: throw it away. One who left
      // while it was still booting never touched it, so it stays as a warm spare.
      if (wasReady) void this.stopSlot(slot)
    }
    log.info('session ended', { session: short(s), reason, slot: slot?.index })
    this.emit('session-ended', s)
    this.pump()
  }

  view(s: Session): SessionView {
    const v: SessionView = {
      id: s.id,
      state: s.state,
      heartbeatIntervalSeconds: Math.max(5, Math.floor(this.cfg.heartbeatTimeoutMs / 3000)),
    }
    if (s.state === 'queued') {
      v.position = this.queue.indexOf(s) + 1
      v.estimatedWaitSeconds = Math.round(this.estimateQueueWaitMs(v.position) / 1000)
    } else if (s.state === 'starting' && s.slot) {
      const remaining = this.avgBootMs() - (Date.now() - s.slot.bootStartedAt)
      v.estimatedWaitSeconds = Math.max(5, Math.round(remaining / 1000))
    } else if (s.state === 'ready') {
      v.gatewayPath = `/e/${s.id}`
      v.expiresAt = new Date(s.expiresAt!).toISOString()
    } else if (s.state === 'ended') {
      v.endReason = s.endReason
    }
    return v
  }

  status() {
    return {
      maxEmulators: this.cfg.maxEmulators,
      inUse: this.slots.filter((s) => s.session?.state === 'ready').length,
      starting: this.slots.filter((s) => s.session?.state === 'starting').length,
      warm: this.slots.filter((s) => !s.session && (s.phase === 'ready' || s.phase === 'booting')).length,
      queueLength: this.queue.length,
      maxQueueLength: this.cfg.maxQueueLength,
      acceptingSessions: this.slots.some((s) => !s.session && s.phase !== 'stopping') || this.queue.length < this.cfg.maxQueueLength,
      slots: this.slots.map((s) => ({ index: s.index, phase: s.phase, session: s.session?.state ?? null })),
    }
  }

  /** The ready emulator a session may talk to over gRPC, if any (none with redroid). */
  emulatorFor(s: Session): EmulatorClient | null {
    return s.state === 'ready' && s.slot?.phase === 'ready' ? s.slot.client : null
  }

  /** Where a ready session's screen can be streamed from. */
  streamTarget(s: Session): { containerId: string; host: string } | null {
    const slot = s.slot
    if (s.state !== 'ready' || slot?.phase !== 'ready' || !slot.containerId) return null
    return { containerId: slot.containerId, host: slot.name }
  }

  // ---------------------------------------------------------------- scheduling

  /** Matches waiting visitors to emulators and keeps the warm pool topped up. Safe to call any time. */
  private pump() {
    if (this.shuttingDown) return
    const canBoot = Date.now() >= this.bootBackoffUntil

    while (this.queue.length) {
      const slot =
        this.slots.find((s) => !s.session && s.phase === 'ready') ??
        this.slots.find((s) => !s.session && s.phase === 'booting') ??
        (canBoot ? this.slots.find((s) => s.phase === 'empty') : undefined)
      if (!slot) break
      const session = this.queue.shift()!
      slot.session = session
      session.slot = slot
      if (slot.phase === 'empty') this.boot(slot)
      if (slot.phase === 'ready') this.activate(session)
      else session.state = 'starting'
      log.info('session assigned', { session: short(session), slot: slot.index, phase: slot.phase })
    }

    if (!this.queue.length) {
      const warm = () => this.slots.filter((s) => !s.session && (s.phase === 'booting' || s.phase === 'ready'))
      let count = warm().length
      while (canBoot && count < this.cfg.warmPoolSize) {
        const empty = this.slots.find((s) => s.phase === 'empty')
        if (!empty) break
        this.boot(empty)
        count++
      }
      // More spares than wanted (e.g. a visitor left while theirs was booting): drop the surplus.
      // Keep the ones that are already booted.
      const spares = warm().sort((a, b) => Number(b.phase === 'ready') - Number(a.phase === 'ready'))
      for (const extra of spares.slice(this.cfg.warmPoolSize)) void this.stopSlot(extra)
    }

    if (!canBoot && !this.backoffTimer && (this.queue.length || this.cfg.warmPoolSize)) {
      this.backoffTimer = setTimeout(() => {
        this.backoffTimer = null
        this.pump()
      }, this.bootBackoffUntil - Date.now())
    }
  }

  private activate(s: Session) {
    const now = Date.now()
    s.state = 'ready'
    s.readyAt = now
    s.expiresAt = now + this.cfg.sessionMaxMs
    s.lastSeen = now
    log.info('session ready', { session: short(s), slot: s.slot?.index, waitedMs: now - s.createdAt })
    // A warm emulator may have been sitting on the home screen: put the app back in front.
    if (this.driver.installsApp && s.slot?.containerId) void this.driver.launchApp(s.slot.containerId).catch(() => {})
  }

  private boot(slot: Slot) {
    const gen = ++slot.generation
    slot.phase = 'booting'
    slot.bootStartedAt = Date.now()
    const current = () => slot.generation === gen && !this.shuttingDown
    log.info('booting emulator', { slot: slot.index })

    void (async () => {
      try {
        const id = await this.driver.start(slot.index, slot.name)
        if (!current()) return void (await this.driver.remove(id))
        // start() waits for the golden image the first time: count the boot from here.
        slot.bootStartedAt = Date.now()
        slot.containerId = id
        if (this.driver.grpc) {
          slot.client = new EmulatorClient(`${slot.name}:${this.cfg.emulator.grpcPort}`)
          await this.waitForBoot(slot, id, current)
          if (!current()) return
        }
        // Without gRPC (redroid), setUp itself waits for Android to boot.
        await this.driver.setUp(id, current)
        if (!current()) return

        slot.phase = 'ready'
        slot.readyAt = Date.now()
        this.recordBoot(slot.readyAt - slot.bootStartedAt)
        log.info('emulator ready', { slot: slot.index, bootMs: slot.readyAt - slot.bootStartedAt })
        if (slot.session) this.activate(slot.session)
        this.pump()
      } catch (err) {
        if (!current()) return
        this.consecutiveBootFailures++
        const backoff = Math.min(60_000, 5000 * 2 ** (this.consecutiveBootFailures - 1))
        this.bootBackoffUntil = Date.now() + backoff
        log.error('emulator boot failed', { slot: slot.index, error: errMsg(err), retryInMs: backoff })
        // Mark the slot as stopping first so nothing below hands it to someone else.
        const stopped = this.stopSlot(slot)
        const s = slot.session
        slot.session = null
        if (s) {
          s.slot = null
          s.bootFailures++
          if (s.bootFailures >= 2) this.endSession(s, 'boot_failed')
          else {
            s.state = 'queued'
            this.queue.unshift(s)
          }
        }
        await stopped
      }
    })()
  }

  private async waitForBoot(slot: Slot, containerId: string, current: () => boolean) {
    const deadline = slot.bootStartedAt + this.cfg.bootTimeoutMs
    for (let attempt = 0; current(); attempt++) {
      if (Date.now() > deadline) throw new Error(`not booted after ${this.cfg.bootTimeoutMs / 1000}s`)
      try {
        if ((await slot.client!.getStatus(3000)).booted) return
      } catch {
        // gRPC isn't up yet while the container starts.
      }
      if (attempt % 10 === 9 && !(await this.driver.isRunning(containerId))) throw new Error('container exited while booting')
      await sleep(500) // a snapshot boot takes seconds: don't add up to two more
    }
  }

  private stopSlot(slot: Slot): Promise<void> {
    if (slot.phase === 'empty') return Promise.resolve()
    if (slot.stopping) return slot.stopping
    slot.generation++
    slot.phase = 'stopping'
    slot.client?.close()
    slot.client = null
    slot.containerId = null
    slot.stopping = (async () => {
      try {
        await this.driver.remove(slot.name)
      } finally {
        slot.phase = 'empty'
        slot.stopping = null
        log.info('emulator removed', { slot: slot.index })
        this.pump()
      }
    })()
    return slot.stopping
  }

  private onContainerExit(id: string) {
    const slot = this.slots.find((s) => s.containerId === id)
    if (!slot || slot.phase !== 'ready') return // booting failures are handled by boot()
    log.warn('emulator container exited unexpectedly', { slot: slot.index })
    if (slot.session) this.endSession(slot.session, 'emulator_exited')
    void this.stopSlot(slot)
  }

  private tick() {
    const now = Date.now()
    for (const s of this.sessions.values()) {
      if (s.state === 'ended') {
        if (now - s.endedAt! > ENDED_RETENTION_MS) this.sessions.delete(s.id)
      } else if (now - s.lastSeen > this.cfg.heartbeatTimeoutMs) {
        this.endSession(s, 'inactive')
      } else if (s.state === 'ready' && now > s.expiresAt!) {
        this.endSession(s, 'expired')
      }
    }
    if (this.cfg.warmRecycleMs) {
      for (const slot of this.slots) {
        if (!slot.session && slot.phase === 'ready' && now - slot.readyAt > this.cfg.warmRecycleMs) {
          log.info('recycling old warm emulator', { slot: slot.index })
          void this.stopSlot(slot)
        }
      }
    }
  }

  // ---------------------------------------------------------------- helpers

  private recordBoot(ms: number) {
    this.consecutiveBootFailures = 0
    this.bootBackoffUntil = 0
    this.bootDurations.push(ms)
    if (this.bootDurations.length > 10) this.bootDurations.shift()
  }

  private avgBootMs(): number {
    if (!this.bootDurations.length) return DEFAULT_BOOT_ESTIMATE_MS
    return this.bootDurations.reduce((a, b) => a + b, 0) / this.bootDurations.length
  }

  /** When each slot is likely to free up, then repeat by whole sessions for people further back. */
  private estimateQueueWaitMs(position: number): number {
    const now = Date.now()
    const max = this.cfg.sessionMaxMs
    const freeAt = this.slots
      .map((slot) => {
        const s = slot.session
        if (!s) return 0
        if (s.state === 'ready') return Math.max(0, s.expiresAt! - now)
        return Math.max(0, this.avgBootMs() - (now - slot.bootStartedAt)) + max
      })
      .sort((a, b) => a - b)
    const n = freeAt.length
    return freeAt[(position - 1) % n] + Math.floor((position - 1) / n) * max + this.avgBootMs()
  }
}

function short(s: Session) {
  return s.id.slice(0, 8)
}
