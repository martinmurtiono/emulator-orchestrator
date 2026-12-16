import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { config as appConfig, type Config } from './config.ts'
import { Gateway, json } from './gateway.ts'
import { errMsg, log } from './log.ts'
import type { Pool } from './pool.ts'

/**
 * Session API (what the portfolio page calls):
 *
 *   POST   /api/sessions                  start a session: get an emulator, or a place in line (503 when full)
 *   GET    /api/sessions/:id              poll state; also counts as a heartbeat
 *   POST   /api/sessions/:id/heartbeat    same as GET
 *   DELETE /api/sessions/:id              done: free the emulator
 *   POST   /api/sessions/:id/end          same as DELETE, for navigator.sendBeacon on page unload
 *   GET    /api/status                    capacity overview (to show "busy" before anyone clicks)
 *   GET    /healthz
 *
 * plus the per-session gateway (the scrcpy WebSocket) under /e/<id>/ (see gateway.ts).
 */
export function createApp(pool: Pool, gateway: Gateway, cfg: Config = appConfig) {
  const server = createServer((req, res) => {
    cors(req, res, cfg)
    if (req.method === 'OPTIONS') {
      res.writeHead(204).end()
      return
    }
    route(req, res).catch((err) => {
      log.error('request failed', { url: req.url, error: errMsg(err) })
      if (!res.headersSent) json(res, 500, { error: 'internal error' })
      else res.end()
    })
  })

  async function route(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const path = url.pathname
    const method = req.method ?? 'GET'

    if (path === '/healthz') return json(res, 200, { ok: true })
    if (path === '/api/status' && method === 'GET') return json(res, 200, pool.status())

    if (path === '/api/sessions' && method === 'POST') {
      const result = pool.createSession(clientIp(req, cfg))
      if (!result) {
        res.setHeader('Retry-After', '30')
        return json(res, 503, { error: 'busy', message: 'All emulators are in use and the queue is full. Try again in a few minutes.' })
      }
      return json(res, result.resumed ? 200 : 201, pool.view(result.session))
    }

    const m = /^\/api\/sessions\/([A-Za-z0-9_-]{16,64})(\/heartbeat|\/end)?$/.exec(path)
    if (m) {
      const session = pool.get(m[1])
      if (!session) return json(res, 404, { error: 'unknown or expired session' })
      const action = m[2]
      if ((method === 'GET' && !action) || (method === 'POST' && action === '/heartbeat')) {
        pool.touch(session)
        return json(res, 200, pool.view(session))
      }
      if ((method === 'DELETE' && !action) || (method === 'POST' && action === '/end')) {
        pool.endSession(session, 'user')
        res.writeHead(204).end()
        return
      }
      return json(res, 405, { error: 'method not allowed' })
    }

    const g = Gateway.parse(path)
    if (g) return gateway.handleHttp(req, res, g.id)

    return json(res, 404, { error: 'not found' })
  }

  server.on('upgrade', (req, socket, head) => {
    const g = Gateway.parse(new URL(req.url ?? '/', 'http://localhost').pathname)
    if (!g) return socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
    gateway.handleUpgrade(req, socket, head, g.id, g.endpoint)
  })

  return server
}

function cors(req: IncomingMessage, res: ServerResponse, cfg: Config) {
  const origin = req.headers.origin
  if (!cfg.corsOrigins.length) res.setHeader('Access-Control-Allow-Origin', '*')
  else if (origin && cfg.corsOrigins.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin)
    res.setHeader('Vary', 'Origin')
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  res.setHeader('Access-Control-Max-Age', '600')
}

/**
 * The visitor's address. Each trusted proxy in front appends the address it got the request from to
 * X-Forwarded-For, so with N proxies the real client is the Nth entry from the end. Anything further
 * left was written by the client and can't be trusted.
 */
export function clientIp(req: IncomingMessage, cfg: Config): string {
  const direct = req.socket.remoteAddress ?? 'unknown'
  if (!cfg.trustedProxyHops) return direct
  const xff = String(req.headers['x-forwarded-for'] ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  return xff[xff.length - cfg.trustedProxyHops] ?? direct
}
