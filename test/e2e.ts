// End-to-end test against a running orchestrator that uses the stub phone image (see test/run.sh).
// Expects MAX_EMULATORS=2 WARM_POOL_SIZE=1 MAX_QUEUE_LENGTH=1 TRUSTED_PROXY_HOPS=1 HEARTBEAT_TIMEOUT_SECONDS=8.
import assert from 'node:assert/strict'
import { WebSocket } from 'ws'

const BASE = process.env.ORCHESTRATOR_URL ?? 'http://emulator-orchestrator:8080'
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** What the stub phones have seen (adb commands, control messages that reached scrcpy), from every slot that is up. */
async function phones(): Promise<{ adb: string; control: string }> {
  const all = await Promise.all(
    ['emu-test-slot-0', 'emu-test-slot-1'].map((host) =>
      fetch(`http://${host}:8000/debug`).then((r) => r.json() as Promise<{ adb: string; control: string }>, () => ({ adb: '', control: '' })),
    ),
  )
  return { adb: all.map((p) => p.adb).join('\n'), control: all.map((p) => p.control).join('') }
}

async function api(method: string, path: string, ip = '203.0.113.1') {
  const res = await fetch(BASE + path, { method, headers: { 'X-Forwarded-For': ip } })
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : null }
}

async function waitFor(id: string, state: string, ip: string, timeoutMs = 30_000) {
  const end = Date.now() + timeoutMs
  for (;;) {
    const r = await api('POST', `/api/sessions/${id}/heartbeat`, ip)
    if (r.body?.state === state) return r.body
    if (Date.now() > end) throw new Error(`session never reached ${state}, last: ${JSON.stringify(r.body)}`)
    await sleep(500)
  }
}

function step(name: string) {
  console.log(`\n▶ ${name}`)
}

// Keeps a session alive in the background, like the browser helper does.
const keepers = new Map<string, NodeJS.Timeout>()
function keepAlive(id: string, ip: string) {
  keepers.set(id, setInterval(() => void api('POST', `/api/sessions/${id}/heartbeat`, ip), 2000))
}
function stopKeepAlive(id: string) {
  clearInterval(keepers.get(id))
  keepers.delete(id)
}

for (let i = 0; ; i++) {
  if (await fetch(BASE + '/healthz').then((r) => r.ok, () => false)) break
  if (i > 40) throw new Error('orchestrator did not come up')
  await sleep(250)
}

step('warm pool boots one phone')
for (let i = 0; ; i++) {
  const s = (await api('GET', '/api/status')).body
  if (s.slots.some((x: any) => x.phase === 'ready')) {
    console.log('  status:', JSON.stringify(s.slots))
    break
  }
  if (i > 60) throw new Error('warm phone never became ready')
  await sleep(500)
}

step('visitor A gets the warm phone immediately')
const a = await api('POST', '/api/sessions', '198.51.100.1')
assert.equal(a.status, 201)
assert.equal(a.body.state, 'ready', JSON.stringify(a.body))
assert.match(a.body.gatewayPath, /^\/e\//)
keepAlive(a.body.id, '198.51.100.1')

step('the same IP asking again gets the same session back')
const a2 = await api('POST', '/api/sessions', '198.51.100.1')
assert.equal(a2.status, 200)
assert.equal(a2.body.id, a.body.id)

step('visitor B gets the second phone, which has to boot')
const b = await api('POST', '/api/sessions', '198.51.100.2')
assert.equal(b.status, 201)
assert.equal(b.body.state, 'starting', JSON.stringify(b.body))
keepAlive(b.body.id, '198.51.100.2')

step('visitor C waits in line')
const c = await api('POST', '/api/sessions', '198.51.100.3')
assert.equal(c.status, 201)
assert.equal(c.body.state, 'queued')
assert.equal(c.body.position, 1)
console.log('  estimated wait', c.body.estimatedWaitSeconds, 's')
keepAlive(c.body.id, '198.51.100.3')

step('visitor D is told it is busy (queue full)')
const d = await api('POST', '/api/sessions', '198.51.100.4')
assert.equal(d.status, 503)
assert.equal(d.body.error, 'busy')

step('the phones were booted and set up over adb')
const booted = (await phones()).adb
assert.match(booted, /shell getprop sys\.boot_completed/)

step('gateway: only the scrcpy WebSocket, no plain HTTP endpoints')
const gw = BASE + a.body.gatewayPath + '/api/v1/emulator'
assert.equal((await fetch(gw + '/status')).status, 404)

step('gateway: wrong session id is rejected')
assert.equal((await fetch(BASE + '/e/' + 'x'.repeat(32) + '/api/v1/emulator/status')).status, 401)
assert.equal(c.body.gatewayPath, undefined, 'queued sessions get no gateway yet')

step('gateway: screen and input over scrcpy')
const openStream = () => {
  const sock = new WebSocket(gw.replace(/^http/, 'ws') + '/scrcpy')
  const packets: Buffer[] = []
  sock.on('message', (data: Buffer) => packets.push(data))
  return { sock, packets, open: new Promise<void>((r, j) => (sock.on('open', () => r()), sock.on('error', j))) }
}
const first = openStream()
await first.open
const deadline = Date.now() + 15_000
while (first.packets.length < 5 && Date.now() < deadline) await sleep(100)
const [session, config, keyFrame, delta] = first.packets
assert.ok(session && session.length === 12 && session[0] & 0x80, 'first packet is a session packet: ' + session?.toString('hex'))
assert.deepEqual([session.readUInt32BE(4), session.readUInt32BE(8)], [1080, 2400])
assert.ok(config[0] & 0x40 && config.readUInt32BE(8) === config.length - 12, 'then the config packet, whole')
assert.ok(keyFrame[0] & 0x20, 'then a key frame')
assert.ok(delta && !(delta[0] & 0xe0), 'then ordinary frames')
console.log('  packets:', first.packets.length, 'in', 15_000 - (deadline - Date.now()), 'ms')

const touch = Buffer.alloc(32)
touch[0] = 2 // INJECT_TOUCH_EVENT
touch[1] = 0 // ACTION_DOWN
touch.writeBigInt64BE(-2n, 2) // pointer id
touch.writeInt32BE(540, 10)
touch.writeInt32BE(1200, 14)
touch.writeUInt16BE(1080, 18)
touch.writeUInt16BE(2400, 20)
touch.writeUInt16BE(0xffff, 22) // pressure
const key = (code: number) => {
  const b = Buffer.alloc(14)
  b.writeInt32BE(code, 2)
  return b
}
const text = Buffer.concat([Buffer.from([1, 0, 0, 0, 5]), Buffer.from('Squat')])
const allowed = [touch, key(4) /* BACK */, key(66) /* ENTER */, text]
const blocked = [
  Buffer.from([5]), // expand notification panel
  Buffer.from([16, 4, 0x63, 0x6f, 0x6d, 0x2e]), // start app
  key(3), // HOME
  key(26), // POWER
  key(187), // APP_SWITCH
  Buffer.concat([Buffer.from([9]), Buffer.alloc(13)]), // set clipboard
  touch.subarray(0, 20), // truncated
  Buffer.from('{"bye":true}'), // text frames are ignored
]
for (const m of [...blocked.slice(0, 4), ...allowed, ...blocked.slice(4)]) first.sock.send(m, { binary: !m.toString().startsWith('{') })
await sleep(500)
const seen = await phones()
assert.equal(seen.control, Buffer.concat(allowed).toString('hex'), 'only allowed control messages reach the phone')
assert.match(seen.adb, /forward tcp:0 localabstract:scrcpy_[0-9a-f]{8}/)
assert.match(seen.adb, /app_process \/ com\.genymobile\.scrcpy\.Server 5\.0\.1 .*clipboard_autosync=false/)
assert.match(seen.adb, /Server 5\.0\.1 .*cleanup=false/, 'scrcpy must keep its jar for the next stream')

step('gateway: a second stream replaces the first')
const firstClosed = new Promise<number>((r) => first.sock.on('close', (code) => r(code)))
const ws = openStream().sock
assert.equal(await firstClosed, 4002)
await new Promise<void>((r) => ws.once('message', () => r()))
console.log('  new stream is flowing')

step('ending A closes its WebSocket and hands its slot to C')
const closed = new Promise<number>((r) => ws.on('close', (code: number) => r(code)))
stopKeepAlive(a.body.id)
assert.equal((await api('DELETE', `/api/sessions/${a.body.id}`)).status, 204)
assert.equal(await closed, 4000)
assert.equal((await api('GET', `/api/sessions/${a.body.id}`)).body.endReason, 'user')
const cStarting = await waitFor(c.body.id, 'starting', '198.51.100.3', 10_000)
console.log('  C is', cStarting.state, '(fresh phone booting)')
await waitFor(c.body.id, 'ready', '198.51.100.3', 60_000)
console.log('  C is ready')
assert.equal((await fetch(gw + '/status')).status, 401, "A's gateway URL no longer works")

step('B stops sending heartbeats and is dropped as inactive')
await waitFor(b.body.id, 'ready', '198.51.100.2', 60_000)
stopKeepAlive(b.body.id)
await sleep(11_000)
const bEnd = await api('GET', `/api/sessions/${b.body.id}`, '198.51.100.2')
assert.equal(bEnd.body.state, 'ended')
assert.equal(bEnd.body.endReason, 'inactive')

step('C ends; warm pool settles back to one spare')
stopKeepAlive(c.body.id)
await api('POST', `/api/sessions/${c.body.id}/end`)
for (let i = 0; ; i++) {
  const s = (await api('GET', '/api/status')).body
  if (s.warm === 1 && s.inUse === 0 && s.slots.filter((x: any) => x.phase !== 'empty').length === 1) {
    console.log('  status:', JSON.stringify(s.slots))
    break
  }
  if (i > 60) throw new Error('pool did not settle: ' + JSON.stringify(s))
  await sleep(1000)
}

console.log('\nall e2e checks passed')
process.exit(0)
