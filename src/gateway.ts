import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocketServer, type WebSocket } from 'ws'
import { errMsg, log } from './log.ts'
import type { Pool, Session } from './pool.ts'
import { CODEC_H264, PacketReader, TYPE_RESET_VIDEO, checkControlMessage, openScrcpy, type ScrcpyConnection, type ScrcpyHost } from './scrcpy.ts'

/**
 * The per-session gateway to a visitor's emulator. Each session gets its own base URL, /e/<sessionId>,
 * so the browser needs no auth headers (which WebSockets can't send):
 *
 *   GET  /e/<id>/api/v1/emulator/status   → emulator status (screen size, …)
 *   POST /e/<id>/api/v1/emulator/gps      → mock location
 *   WS   /e/<id>/api/v1/emulator/scrcpy   → the screen and input, over scrcpy
 *
 * The scrcpy socket carries everything over the page's own origin (so it passes any HTTP proxy, with
 * no UDP, STUN or TURN):
 *   server → browser: binary messages, each one scrcpy video packet (12-byte header + H.264 payload)
 *   browser → server: binary messages, each one scrcpy control message (touch, key, text, scroll, back),
 *                     checked against an allowlist (scrcpy.ts) before it reaches the phone
 */

const MAX_SOCKETS_PER_SESSION = 3
/** Past this much unsent video, frames are dropped and a fresh key frame requested (slow visitor). */
const BACKLOG_HIGH = 1024 * 1024
const BACKLOG_LOW = 128 * 1024

export class Gateway {
  private pool: Pool
  private host: ScrcpyHost
  private wss = new WebSocketServer({ noServer: true, maxPayload: 1024, perMessageDeflate: false })
  private sockets = new Map<string, Set<WebSocket>>()
  private keepAlive: NodeJS.Timeout

  constructor(pool: Pool, host: ScrcpyHost) {
    this.pool = pool
    this.host = host
    // When a session ends, cut its streams; the container is about to go away anyway.
    pool.on('session-ended', (s) => {
      for (const ws of this.sockets.get(s.id) ?? []) ws.close(4000, `session ended: ${s.endReason}`)
    })
    // An open stream means the tab is still open: count it as a heartbeat.
    this.keepAlive = setInterval(() => {
      for (const id of this.sockets.keys()) {
        const s = pool.get(id)
        if (s) pool.touch(s)
      }
    }, 5000)
  }

  close() {
    clearInterval(this.keepAlive)
    for (const set of this.sockets.values()) for (const ws of set) ws.terminate()
    this.wss.close()
  }

  /** Splits /e/<id>/api/v1/emulator/<rest> into its parts. */
  static parse(pathname: string): { id: string; endpoint: string } | null {
    const m = /^\/e\/([A-Za-z0-9_-]{16,64})\/api\/v1\/emulator\/([a-z-]+)\/?$/.exec(pathname)
    return m ? { id: m[1], endpoint: m[2] } : null
  }

  async handleHttp(req: IncomingMessage, res: ServerResponse, id: string, endpoint: string) {
    const session = this.pool.get(id)
    if (!session || !this.pool.streamTarget(session)) return json(res, 401, { error: 'no active emulator for this session' })
    this.pool.touch(session)
    const emulator = this.pool.emulatorFor(session)
    if (!emulator) return json(res, 501, { error: 'not available with this backend' })

    try {
      if (endpoint === 'status' && req.method === 'GET') {
        return json(res, 200, await emulator.getStatus())
      }
      if (endpoint === 'gps' && req.method === 'POST') {
        const body = await readJson(req)
        const lat = Number(body.latitude)
        const lon = Number(body.longitude)
        const alt = Number(body.altitude ?? 0)
        if (![lat, lon, alt].every(Number.isFinite)) return json(res, 400, { error: 'latitude and longitude must be numbers' })
        await emulator.setGps(lat, lon, alt)
        return json(res, 200, { status: 'success' })
      }
      return json(res, 404, { error: 'not found' })
    } catch (err) {
      log.warn('gateway request failed', { endpoint, error: errMsg(err) })
      return json(res, 502, { error: 'emulator did not answer' })
    }
  }

  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, id: string, endpoint: string) {
    const session = this.pool.get(id)
    const reject = (code: number, text: string) => {
      socket.end(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
    }
    if (endpoint !== 'scrcpy') return reject(404, 'Not Found')
    if (!session || !this.pool.streamTarget(session)) return reject(401, 'Unauthorized')
    if ((this.sockets.get(id)?.size ?? 0) >= MAX_SOCKETS_PER_SESSION) return reject(429, 'Too Many Requests')
    this.wss.handleUpgrade(req, socket, head, (ws) => void this.bridge(ws, session))
  }

  /** Connects a browser's WebSocket to a fresh scrcpy server on the session's emulator. */
  private async bridge(ws: WebSocket, session: Session) {
    // One stream per visitor: a newer one (reload, second tab) replaces the older.
    for (const old of this.sockets.get(session.id) ?? []) old.close(4002, 'replaced by a newer stream')
    let set = this.sockets.get(session.id)
    if (!set) this.sockets.set(session.id, (set = new Set()))
    set.add(ws)
    this.pool.touch(session)

    let conn: ScrcpyConnection | null = null
    let closed = false
    ws.on('close', () => {
      closed = true
      set!.delete(ws)
      if (!set!.size && this.sockets.get(session.id) === set) this.sockets.delete(session.id)
      conn?.video.destroy()
      conn?.control.destroy()
    })
    ws.on('error', () => ws.terminate())
    ws.on('message', (data, isBinary) => {
      if (!conn || !isBinary) return
      const msg = checkControlMessage(Buffer.isBuffer(data) ? data : Buffer.concat(data as Buffer[]))
      if (msg) conn.control.write(msg)
    })

    const target = this.pool.streamTarget(session)
    if (!target) return ws.close(4001, 'no emulator')
    const started = Date.now()
    try {
      conn = await openScrcpy(this.host, target)
    } catch (err) {
      log.warn('could not start scrcpy', { session: session.id.slice(0, 6), error: errMsg(err) })
      return ws.close(1011, 'emulator unavailable')
    }
    if (closed) {
      conn.video.destroy()
      conn.control.destroy()
      return
    }
    if (conn.codec !== CODEC_H264) {
      log.warn('scrcpy sent an unexpected codec', { codec: conn.codec.toString(16) })
      return ws.close(1011, 'unexpected codec')
    }
    log.info('stream started', { session: session.id.slice(0, 6), ms: Date.now() - started })

    const { video, control } = conn
    control.on('data', () => {}) // device messages (clipboard etc.): not wanted
    control.on('error', () => {})
    const reader = new PacketReader()
    let dropping = false
    let lastReset = 0
    video.on('data', (chunk: Buffer) => {
      let packets
      try {
        packets = reader.push(chunk)
      } catch (err) {
        log.warn('bad scrcpy stream', { error: errMsg(err) })
        return ws.close(1011, 'bad stream')
      }
      for (const p of packets) {
        if (ws.readyState !== ws.OPEN) return
        if (!p.session && !p.config) {
          if (!dropping && ws.bufferedAmount > BACKLOG_HIGH) dropping = true
          if (dropping) {
            if (p.key && ws.bufferedAmount < BACKLOG_LOW) dropping = false
            else {
              // Ask for a key frame now rather than waiting for the next one.
              if (ws.bufferedAmount < BACKLOG_LOW && Date.now() - lastReset > 1000) {
                lastReset = Date.now()
                control.write(Buffer.from([TYPE_RESET_VIDEO]))
              }
              continue
            }
          }
        }
        ws.send(p.bytes, { binary: true })
      }
    })
    video.on('error', () => {})
    video.on('close', () => {
      if (ws.readyState === ws.OPEN) ws.close(1011, 'stream ended')
    })
    video.resume()
    void conn.exited.then((out) => {
      if (out && !closed) log.warn('scrcpy server stopped', { output: out.slice(-500) })
    })
  }
}

export function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(body))
}

export async function readJson(req: IncomingMessage, limit = 16 * 1024): Promise<any> {
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new Error('body too large')
    chunks.push(chunk)
  }
  if (!size) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}
