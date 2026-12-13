// A stand-in for a redroid phone in tests. The orchestrator's adb is replaced by test/fake-adb.mjs, which sends
// every command for this phone here (HTTP on 8000) and relays forwarded sockets to the fake scrcpy server on 27200.
//   GET  /        adbd is "up" (what `adb connect` checks)
//   POST /adb     {args}: one adb command for this phone; answers {exitCode, output}
//   GET  /debug   what the phone has seen: adb commands, and the control messages that reached scrcpy (hex)
import { createServer as createHttpServer } from 'node:http'
import { createServer, type Socket } from 'node:net'

const started = Date.now()
const bootDelay = Number(process.env.BOOT_DELAY_MS ?? 3000)
const adbLog: string[] = []
const control: string[] = []

createHttpServer((req, res) => {
  const reply = (body: unknown) => {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(body))
  }
  if (req.method === 'GET' && req.url === '/debug') return reply({ adb: adbLog.join('\n'), control: control.join('') })
  if (req.method === 'POST' && req.url === '/adb') {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      const args: string[] = JSON.parse(body).args
      const line = args.join(' ')
      adbLog.push(line)
      if (line === 'shell getprop sys.boot_completed') return reply({ exitCode: 0, output: Date.now() - started > bootDelay ? '1' : '' })
      return reply({ exitCode: 0, output: '' })
    })
    return
  }
  reply({ ok: true })
}).listen(8000, () => console.log('stub phone adb on 8000'))

// scrcpy: connections come in pairs, video then control (as with the real server's forward tunnel).
const header = (flags: number, pts: number, size: number) => {
  const h = Buffer.alloc(12)
  h.writeBigUInt64BE((BigInt(flags) << 56n) | BigInt(pts))
  h.writeUInt32BE(size, 8)
  return h
}
let nth = 0
createServer((sock: Socket) => {
  sock.on('error', () => {})
  if (nth++ % 2 === 0) {
    const session = Buffer.alloc(12)
    session.writeUInt32BE(0x80000000, 0)
    session.writeUInt32BE(1080, 4)
    session.writeUInt32BE(2400, 8)
    const config = Buffer.from('0000000167420028', 'hex')
    const key = Buffer.from('0000000165888000', 'hex')
    // Written in odd pieces, so the gateway has to reassemble packets.
    const all = Buffer.concat([Buffer.from([0]), Buffer.from('h264'), session, header(0x40, 0, config.length), config, header(0x20, 1, key.length), key])
    sock.write(all.subarray(0, 7))
    setTimeout(() => sock.write(all.subarray(7)), 50)
    let pts = 2
    const timer = setInterval(() => {
      const delta = Buffer.from('0000000141' + '00'.repeat(20), 'hex')
      sock.write(Buffer.concat([header(0, pts++, delta.length), delta]))
    }, 100)
    sock.on('close', () => clearInterval(timer))
  } else {
    sock.on('data', (b) => control.push(b.toString('hex')))
  }
}).listen(27200, () => console.log('stub scrcpy on 27200'))
