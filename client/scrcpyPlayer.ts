/**
 * Browser player for the orchestrator's scrcpy stream: shows the phone's screen on a <canvas> and sends
 * touches, mouse clicks, the wheel and the keyboard back. No dependencies; copy it next to emulatorSession.ts.
 *
 *   const player = new ScrcpyPlayer(canvas, session.uri, (state) => render(state))
 *   player.back()    // Android's Back button
 *   player.close()   // when the dialog closes
 *
 * Everything goes over one WebSocket on the page's own origin (see the orchestrator's gateway.ts), so it
 * works wherever the page loads, through any HTTP proxy. Frames are H.264, decoded with WebCodecs
 * (Chrome/Edge 94+, Firefox 130+, Safari 16.4+).
 */

export type PlayerState =
  | { state: 'connecting' }
  /** At least one frame is on the canvas. */
  | { state: 'playing'; width: number; height: number }
  /** The stream stopped and reconnecting didn't help (or `reason` says why it can't work here). */
  | { state: 'failed'; reason: string }

// scrcpy 5.0.1 protocol: see the orchestrator's src/scrcpy.ts.
const TYPE_INJECT_KEYCODE = 0
const TYPE_INJECT_TEXT = 1
const TYPE_INJECT_TOUCH_EVENT = 2
const TYPE_INJECT_SCROLL_EVENT = 3
const TYPE_BACK_OR_SCREEN_ON = 4
const TYPE_RESET_VIDEO = 17
const ACTION_DOWN = 0
const ACTION_UP = 1
const ACTION_MOVE = 2
const ACTION_CANCEL = 3
/** scrcpy's id for "a finger", used for the mouse so the app sees it as a touch. */
const POINTER_ID_GENERIC_FINGER = -2n
const MAX_TEXT_BYTES = 300

/** Keys sent as Android key events (the rest of typing goes as text). */
const KEYCODES: Record<string, number> = {
  Backspace: 67,
  Delete: 112,
  Enter: 66,
  Tab: 61,
  ArrowUp: 19,
  ArrowDown: 20,
  ArrowLeft: 21,
  ArrowRight: 22,
  Home: 122,
  End: 123,
  PageUp: 92,
  PageDown: 93,
  Escape: 111,
}

/** Close codes after which reconnecting is pointless: the session is over, or another tab took the stream. */
const FINAL_CLOSE_CODES = new Set([4000, 4001, 4002])
const MAX_RECONNECTS = 3

export class ScrcpyPlayer {
  private canvas: HTMLCanvasElement
  private ctx: CanvasRenderingContext2D
  private url: string
  private onState: (s: PlayerState) => void
  private ws: WebSocket | null = null
  private decoder: VideoDecoder | null = null
  private config: Uint8Array | null = null
  private needKey = true
  private width = 0
  private height = 0
  private playing = false
  private closed = false
  private reconnects = 0
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private pointers = new Map<number, bigint>()
  private cleanup: (() => void)[] = []

  /** @param gatewayUri the session's `uri` from EmulatorSession (…/e/<id>) */
  constructor(canvas: HTMLCanvasElement, gatewayUri: string, onState: (s: PlayerState) => void) {
    this.canvas = canvas
    this.ctx = canvas.getContext('2d', { alpha: false, desynchronized: true })!
    this.url = gatewayUri.replace(/^http/, 'ws').replace(/\/+$/, '') + '/api/v1/emulator/scrcpy'
    this.onState = onState
    if (typeof VideoDecoder === 'undefined') {
      this.closed = true
      onState({ state: 'failed', reason: 'This browser cannot play the stream (it has no WebCodecs). Try a current Chrome, Firefox or Safari.' })
      return
    }
    this.listen()
    this.connect()
  }

  /** Presses Android's Back button. */
  back() {
    this.send(new Uint8Array([TYPE_BACK_OR_SCREEN_ON, ACTION_DOWN]))
    this.send(new Uint8Array([TYPE_BACK_OR_SCREEN_ON, ACTION_UP]))
  }

  close() {
    this.closed = true
    if (this.retryTimer) clearTimeout(this.retryTimer)
    for (const off of this.cleanup) off()
    this.cleanup = []
    this.ws?.close(1000)
    this.ws = null
    this.closeDecoder()
  }

  // ------------------------------------------------------------------ video

  private connect() {
    // On a reconnect the last frame stays up (and the state stays 'playing') until new ones come.
    if (!this.playing) this.onState({ state: 'connecting' })
    const ws = new WebSocket(this.url)
    ws.binaryType = 'arraybuffer'
    this.ws = ws
    ws.onopen = () => {
      this.needKey = true
    }
    ws.onmessage = (e) => {
      if (e.data instanceof ArrayBuffer) this.onPacket(new Uint8Array(e.data))
    }
    ws.onclose = (e) => {
      if (this.ws !== ws || this.closed) return
      this.ws = null
      this.closeDecoder()
      if (FINAL_CLOSE_CODES.has(e.code) || this.reconnects >= MAX_RECONNECTS) {
        this.playing = false
        this.onState({ state: 'failed', reason: e.code === 4002 ? 'The phone was opened in another tab.' : 'The video stream was lost.' })
        return
      }
      // A dropped connection (network change, proxy timeout): come back with a fresh stream.
      this.reconnects++
      this.retryTimer = setTimeout(() => this.connect(), 500 * this.reconnects)
    }
  }

  private onPacket(p: Uint8Array) {
    if (p.length < 12) return
    const view = new DataView(p.buffer, p.byteOffset, p.byteLength)
    if (p[0] & 0x80) {
      // Session packet: a new capture (first one, or after a rotation/reset) with its size.
      this.width = view.getUint32(4)
      this.height = view.getUint32(8)
      return
    }
    const isConfig = (p[0] & 0x40) !== 0
    const isKey = (p[0] & 0x20) !== 0
    const payload = p.subarray(12)
    if (isConfig) {
      // SPS/PPS: (re)configure the decoder; they are sent again ahead of the next key frame.
      this.config = payload.slice()
      this.configure(payload)
      return
    }
    if (!this.decoder || this.decoder.state !== 'configured') return
    if (this.needKey && !isKey) return
    if (!isKey && this.decoder.decodeQueueSize > 8) {
      // The decoder is falling behind (slow device): skip ahead to a fresh key frame instead of lagging.
      this.needKey = true
      this.send(new Uint8Array([TYPE_RESET_VIDEO]))
      return
    }
    this.needKey = false
    const pts = Number(view.getBigUint64(0) & 0x1fffffffffffffffn)
    const data = isKey && this.config ? concat(this.config, payload) : payload
    try {
      this.decoder.decode(new EncodedVideoChunk({ type: isKey ? 'key' : 'delta', timestamp: pts, data }))
    } catch {
      this.recoverDecoder()
    }
  }

  private configure(sps: Uint8Array) {
    this.closeDecoder()
    const decoder = new VideoDecoder({
      output: (frame) => this.draw(frame),
      error: () => {
        if (this.decoder === decoder) this.recoverDecoder()
      },
    })
    // No `description`: chunks stay in Annex B form, as scrcpy sends them.
    decoder.configure({ codec: avcCodec(sps), optimizeForLatency: true })
    this.decoder = decoder
    this.needKey = true
  }

  /** After a decode error: start over from the next key frame, and ask for one now. */
  private recoverDecoder() {
    if (this.config) this.configure(this.config)
    this.send(new Uint8Array([TYPE_RESET_VIDEO]))
  }

  private closeDecoder() {
    if (this.decoder && this.decoder.state !== 'closed') this.decoder.close()
    this.decoder = null
  }

  private draw(frame: VideoFrame) {
    const w = frame.displayWidth
    const h = frame.displayHeight
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w
      this.canvas.height = h
    }
    this.ctx.drawImage(frame, 0, 0, w, h)
    frame.close()
    this.reconnects = 0
    if (!this.playing) {
      this.playing = true
      this.onState({ state: 'playing', width: w, height: h })
    }
  }

  // ------------------------------------------------------------------ input

  private send(msg: Uint8Array<ArrayBuffer>) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(msg)
  }

  private listen() {
    const c = this.canvas
    const on = <K extends keyof HTMLElementEventMap>(type: K, fn: (e: HTMLElementEventMap[K]) => void, opts?: AddEventListenerOptions) => {
      c.addEventListener(type, fn as EventListener, opts)
      this.cleanup.push(() => c.removeEventListener(type, fn as EventListener, opts))
    }
    // Pointer events cover mouse, touch and pen alike; `touch-action: none` on the canvas (set here)
    // keeps the browser from scrolling or zooming instead.
    c.style.touchAction = 'none'
    on('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return
      e.preventDefault()
      c.focus({ preventScroll: true })
      c.setPointerCapture(e.pointerId)
      const id = e.pointerType === 'mouse' ? POINTER_ID_GENERIC_FINGER : BigInt(e.pointerId)
      this.pointers.set(e.pointerId, id)
      this.touch(ACTION_DOWN, id, e)
    })
    on('pointermove', (e) => {
      const id = this.pointers.get(e.pointerId)
      if (id === undefined) return
      e.preventDefault()
      // Coalesced events keep fast swipes smooth where the browser batches moves per frame.
      const events = e.getCoalescedEvents?.() ?? []
      for (const ev of events.length ? events : [e]) this.touch(ACTION_MOVE, id, ev)
    })
    const end = (action: number) => (e: PointerEvent) => {
      const id = this.pointers.get(e.pointerId)
      if (id === undefined) return
      e.preventDefault()
      this.pointers.delete(e.pointerId)
      this.touch(action, id, e)
    }
    on('pointerup', end(ACTION_UP))
    on('pointercancel', end(ACTION_CANCEL))
    on('lostpointercapture', end(ACTION_UP))
    on('contextmenu', (e) => e.preventDefault())
    on('wheel', (e) => this.scroll(e), { passive: false })
    on('keydown', (e) => this.key(e))
    on('keyup', (e) => {
      const code = KEYCODES[e.key]
      if (code !== undefined && e.key !== 'Escape') {
        e.preventDefault()
        this.keycode(ACTION_UP, code)
      }
    })
    // Pasted text goes in as typing.
    on('paste' as keyof HTMLElementEventMap, (e) => {
      const text = (e as ClipboardEvent).clipboardData?.getData('text/plain')
      if (text) {
        e.preventDefault()
        this.text(text)
      }
    })
  }

  /** Maps a point on the canvas (shown with object-fit: contain) to the phone's screen. */
  private position(e: { clientX: number; clientY: number }): [number, number] | null {
    if (!this.width || !this.height) return null
    const r = this.canvas.getBoundingClientRect()
    const scale = Math.min(r.width / this.width, r.height / this.height)
    const left = r.left + (r.width - this.width * scale) / 2
    const top = r.top + (r.height - this.height * scale) / 2
    const x = Math.round((e.clientX - left) / scale)
    const y = Math.round((e.clientY - top) / scale)
    return [Math.min(Math.max(x, 0), this.width - 1), Math.min(Math.max(y, 0), this.height - 1)]
  }

  private touch(action: number, pointerId: bigint, e: { clientX: number; clientY: number }) {
    const pos = this.position(e)
    if (!pos) return
    const b = new DataView(new ArrayBuffer(32))
    b.setUint8(0, TYPE_INJECT_TOUCH_EVENT)
    b.setUint8(1, action)
    b.setBigInt64(2, pointerId)
    b.setInt32(10, pos[0])
    b.setInt32(14, pos[1])
    b.setUint16(18, this.width)
    b.setUint16(20, this.height)
    // A full press while the finger is down. (Browser pressure is unreliable: Safari reports 0 for touches.)
    b.setUint16(22, action === ACTION_UP || action === ACTION_CANCEL ? 0 : 0xffff)
    b.setInt32(24, 0) // action button
    b.setInt32(28, 0) // buttons
    this.send(new Uint8Array(b.buffer))
  }

  private scroll(e: WheelEvent) {
    const pos = this.position(e)
    if (!pos) return
    e.preventDefault()
    // One wheel notch ≈ 100 px (or 3 lines) ≈ one Android scroll unit; scrcpy encodes value / 16 as i16 fixed point.
    const unit = e.deltaMode === WheelEvent.DOM_DELTA_LINE ? 3 : e.deltaMode === WheelEvent.DOM_DELTA_PAGE ? 0.1 : 100
    const fixed = (v: number) => Math.round(Math.max(-1, Math.min(1, v / 16)) * 0x7fff)
    const b = new DataView(new ArrayBuffer(21))
    b.setUint8(0, TYPE_INJECT_SCROLL_EVENT)
    b.setInt32(1, pos[0])
    b.setInt32(5, pos[1])
    b.setUint16(9, this.width)
    b.setUint16(11, this.height)
    b.setInt16(13, fixed(-e.deltaX / unit))
    b.setInt16(15, fixed(-e.deltaY / unit))
    b.setInt32(17, 0)
    this.send(new Uint8Array(b.buffer))
  }

  private key(e: KeyboardEvent) {
    if (e.ctrlKey || e.metaKey || e.altKey) return // leave browser shortcuts alone (paste arrives as 'paste')
    if (e.isComposing) return
    const code = KEYCODES[e.key]
    if (code !== undefined) {
      if (e.key === 'Escape') return // Escape belongs to the page (it closes the demo)
      e.preventDefault()
      this.keycode(ACTION_DOWN, code, e.repeat ? 1 : 0)
    } else if ([...e.key].length === 1) {
      e.preventDefault()
      this.text(e.key)
    }
  }

  private keycode(action: number, code: number, repeat = 0) {
    const b = new DataView(new ArrayBuffer(14))
    b.setUint8(0, TYPE_INJECT_KEYCODE)
    b.setUint8(1, action)
    b.setInt32(2, code)
    b.setInt32(6, repeat)
    b.setInt32(10, 0) // meta state
    this.send(new Uint8Array(b.buffer))
  }

  private text(text: string) {
    const encoder = new TextEncoder()
    // In pieces no longer than scrcpy accepts, without splitting a character.
    let piece = ''
    const flush = () => {
      if (!piece) return
      const bytes = encoder.encode(piece)
      const msg = new Uint8Array(5 + bytes.length)
      msg[0] = TYPE_INJECT_TEXT
      new DataView(msg.buffer).setUint32(1, bytes.length)
      msg.set(bytes, 5)
      this.send(msg)
      piece = ''
    }
    for (const ch of text) {
      if (encoder.encode(piece + ch).length > MAX_TEXT_BYTES) flush()
      piece += ch
    }
    flush()
  }
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length)
  out.set(a)
  out.set(b, a.length)
  return out
}

/** The WebCodecs codec string (avc1.PPCCLL) from the SPS in scrcpy's config packet. */
function avcCodec(config: Uint8Array): string {
  for (let i = 0; i + 4 < config.length; i++) {
    // Start code 00 00 01, then a NAL header with type 7 (SPS): profile, constraints and level follow.
    if (config[i] === 0 && config[i + 1] === 0 && config[i + 2] === 1 && (config[i + 3] & 0x1f) === 7 && i + 6 < config.length) {
      const hex = (n: number) => n.toString(16).padStart(2, '0')
      return `avc1.${hex(config[i + 4])}${hex(config[i + 5])}${hex(config[i + 6])}`
    }
  }
  return 'avc1.42e01f' // constrained baseline 3.1: what Android's software encoder makes
}
