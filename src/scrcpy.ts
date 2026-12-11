import { connect, type Socket } from 'node:net'
import { randomInt } from 'node:crypto'

/**
 * The scrcpy wire protocol (server v5.0.1, doc/develop.md in Genymobile/scrcpy), as far as the
 * orchestrator needs it.
 *
 * Video socket, device → us: a dummy byte (forward tunnel), the codec id (u32), then packets that each
 * start with a 12-byte header:
 *   session packet: bit 63 set; bytes 4..7 width, 8..11 height (u32)   — no payload
 *   media packet:   bit 62 config, bit 61 key frame, bits 0..60 PTS (u64), then payload size (u32), payload
 *
 * Control socket, us → device: one message per input event, first byte = type. Only the types (and keys)
 * a visitor needs are let through; the rest (clipboard, notification panel, rotation, start app, …) would
 * reach parts of the OS that kiosk mode is meant to hide.
 */

export const CODEC_H264 = 0x68323634
const HEADER = 12
const MAX_PACKET = 8 * 1024 * 1024

export const TYPE_INJECT_KEYCODE = 0
export const TYPE_INJECT_TEXT = 1
export const TYPE_INJECT_TOUCH_EVENT = 2
export const TYPE_INJECT_SCROLL_EVENT = 3
export const TYPE_BACK_OR_SCREEN_ON = 4
export const TYPE_RESET_VIDEO = 17
const INJECT_TEXT_MAX_LENGTH = 300

/** Android KeyEvent codes a visitor may send: Back, editing, arrows, letters, digits and punctuation. */
const ALLOWED_KEYCODES = new Set<number>([
  4, // BACK
  ...range(7, 18), // 0-9, *, #
  ...range(19, 23), // DPAD up/down/left/right
  ...range(29, 57), // A-Z, comma, period
  61, // TAB
  62, // SPACE
  66, // ENTER
  67, // DEL (backspace)
  ...range(68, 78), // ` - = [ ] \ ; ' / @
  81, // PLUS
  92, // PAGE_UP
  93, // PAGE_DOWN
  111, // ESCAPE
  112, // FORWARD_DEL
  122, // MOVE_HOME
  123, // MOVE_END
])

/** MotionEvent actions: DOWN, UP, MOVE, CANCEL, POINTER_DOWN, POINTER_UP. */
const ALLOWED_TOUCH_ACTIONS = new Set([0, 1, 2, 3, 5, 6])

function range(from: number, to: number): number[] {
  return Array.from({ length: to - from }, (_, i) => from + i)
}

/** Returns the message if a visitor may send it to the phone, or null to drop it. */
export function checkControlMessage(msg: Buffer): Buffer | null {
  if (!msg.length) return null
  switch (msg[0]) {
    case TYPE_INJECT_KEYCODE:
      // type, action (u8), keycode (i32), repeat (i32), meta state (i32)
      if (msg.length !== 14 || msg[1] > 1) return null
      return ALLOWED_KEYCODES.has(msg.readInt32BE(2)) && msg.readInt32BE(6) >= 0 && msg.readInt32BE(6) < 32 ? msg : null
    case TYPE_INJECT_TEXT: {
      // type, length (u32), UTF-8 text
      if (msg.length < 5) return null
      const len = msg.readUInt32BE(1)
      return len > 0 && len <= INJECT_TEXT_MAX_LENGTH && msg.length === 5 + len ? msg : null
    }
    case TYPE_INJECT_TOUCH_EVENT:
      // type, action (u8), pointer id (i64), x, y (i32), screen w, h (u16), pressure (u16), action button, buttons (i32)
      return msg.length === 32 && ALLOWED_TOUCH_ACTIONS.has(msg[1]) ? msg : null
    case TYPE_INJECT_SCROLL_EVENT:
      // type, x, y (i32), screen w, h (u16), hscroll, vscroll (i16), buttons (i32)
      return msg.length === 21 ? msg : null
    case TYPE_BACK_OR_SCREEN_ON:
      // type, action (u8): acts as Back while the screen is on
      return msg.length === 2 && msg[1] <= 1 ? msg : null
    case TYPE_RESET_VIDEO:
      // asks for a fresh key frame (the player does after a decode error); touches only this visitor's stream
      return msg.length === 1 ? msg : null
    default:
      return null
  }
}

/** A phone's container: its id, and its name on the Docker network. */
export interface StreamTarget {
  containerId: string
  host: string
}

export interface ScrcpyServer {
  /** Where the server's sockets can be reached once it listens (connect, then read its dummy byte). */
  address: { host: string; port: number }
  /** Resolves with the server's output once it stops. */
  exited: Promise<string>
}

export interface ScrcpyHost {
  /** Starts the scrcpy server on the phone with this socket id (8 hex digits). */
  startScrcpy(target: StreamTarget, scid: string): Promise<ScrcpyServer>
}

export interface ScrcpyConnection {
  video: Socket
  control: Socket
  codec: number
  /** Resolves with the server's output once it stops. */
  exited: Promise<string>
}

// One connection setup at a time per emulator: the adb forward is shared, so a second setup
// starting in between would point it at its own server before the first one connected.
const setupLocks = new Map<string, Promise<unknown>>()

/** Starts a scrcpy server on the emulator and opens its video and control sockets. */
export async function openScrcpy(host: ScrcpyHost, target: StreamTarget, timeoutMs = 15_000): Promise<ScrcpyConnection> {
  const { containerId } = target
  const previous = setupLocks.get(containerId) ?? Promise.resolve()
  const attempt = previous.catch(() => {}).then(() => setUp(host, target, timeoutMs))
  setupLocks.set(containerId, attempt)
  try {
    return await attempt
  } finally {
    if (setupLocks.get(containerId) === attempt) setupLocks.delete(containerId)
  }
}

async function setUp(host: ScrcpyHost, target: StreamTarget, timeoutMs: number): Promise<ScrcpyConnection> {
  const scid = randomInt(1, 0x7fffffff).toString(16).padStart(8, '0')
  const { exited, address } = await host.startScrcpy(target, scid)
  let serverOutput: string | null = null
  void exited.then((out) => (serverOutput = out))

  // Until the server listens, adb accepts the connection and closes it at once: retry until the
  // dummy byte arrives.
  const deadline = Date.now() + timeoutMs
  let video: Socket | null = null
  let leftover: Buffer = Buffer.alloc(0)
  while (!video) {
    if (serverOutput !== null) throw new Error(`scrcpy server stopped: ${serverOutput || '(no output)'}`)
    if (Date.now() > deadline) throw new Error('scrcpy server did not start in time')
    const s = await tcp(address)
    const first = s ? await readSome(s, 1000) : null
    if (s && first?.length) {
      video = s
      leftover = first.subarray(1) // the dummy byte; anything after it is stream data
    } else {
      s?.destroy()
      await new Promise((r) => setTimeout(r, 150))
    }
  }
  try {
    const control = await tcp(address)
    if (!control) throw new Error('could not open the scrcpy control socket')
    while (leftover.length < 4) {
      const more = await readSome(video, Math.max(1000, deadline - Date.now()))
      if (!more?.length) throw new Error('scrcpy closed before sending its codec')
      leftover = Buffer.concat([leftover, more])
    }
    const codec = leftover.readUInt32BE(0)
    const rest = leftover.subarray(4)
    if (rest.length) video.unshift(rest)
    return { video, control, codec, exited }
  } catch (err) {
    video.destroy()
    throw err
  }
}

function tcp(address: { host: string; port: number }): Promise<Socket | null> {
  return new Promise((resolve) => {
    const s = connect({ ...address, noDelay: true })
    const fail = () => {
      s.destroy()
      resolve(null)
    }
    s.setTimeout(3000, fail)
    s.once('error', fail)
    s.once('connect', () => {
      s.setTimeout(0)
      s.removeListener('error', fail)
      resolve(s)
    })
  })
}

/** Waits for the next chunk; null if the socket closed or nothing came in time. Leaves the socket paused. */
function readSome(s: Socket, timeoutMs: number): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const done = (b: Buffer | null) => {
      clearTimeout(timer)
      s.removeListener('data', onData)
      s.removeListener('end', onEnd)
      s.removeListener('close', onEnd)
      s.removeListener('error', onEnd)
      s.pause()
      resolve(b)
    }
    const onData = (b: Buffer) => done(b)
    const onEnd = () => done(null)
    const timer = setTimeout(() => done(null), timeoutMs)
    s.on('data', onData)
    s.once('end', onEnd)
    s.once('close', onEnd)
    s.once('error', onEnd)
    s.resume()
  })
}

export interface Packet {
  /** The 12-byte header and the payload, exactly as scrcpy sent them. */
  bytes: Buffer
  session: boolean
  config: boolean
  key: boolean
}

/** Splits scrcpy's video byte stream into packets. */
export class PacketReader {
  private buf: Buffer = Buffer.alloc(0)

  push(chunk: Buffer): Packet[] {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk
    const out: Packet[] = []
    for (;;) {
      if (this.buf.length < HEADER) break
      const session = (this.buf[0] & 0x80) !== 0
      const size = session ? 0 : this.buf.readUInt32BE(8)
      if (size > MAX_PACKET) throw new Error(`scrcpy packet too large: ${size}`)
      if (this.buf.length < HEADER + size) break
      const bytes = this.buf.subarray(0, HEADER + size)
      this.buf = this.buf.subarray(HEADER + size)
      out.push({ bytes, session, config: !session && (bytes[0] & 0x40) !== 0, key: !session && (bytes[0] & 0x20) !== 0 })
    }
    return out
  }
}
