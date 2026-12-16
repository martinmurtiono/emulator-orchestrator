#!/usr/bin/env node
// Stands in for adb in the orchestrator's container during tests (ADB_PATH). Each stub phone (test/stub-phone)
// answers adb commands over HTTP, and `adb forward` starts a small relay on the orchestrator's loopback to the
// phone's fake scrcpy server, the way a real forward reaches the device's scrcpy socket.
import { spawn } from 'node:child_process'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { connect, createServer } from 'node:net'

const args = process.argv.slice(2)
const hostOf = (serial) => serial.split(':')[0]
const phone = (host, path, body) =>
  fetch(`http://${host}:8000${path}`, body && { method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(5000) })

if (args[0] === '__relay') {
  const host = args[1]
  const server = createServer((c) => {
    const u = connect(27200, host)
    c.pipe(u).pipe(c)
    c.on('error', () => u.destroy())
    u.on('error', () => c.destroy())
    c.on('close', () => u.destroy())
    u.on('close', () => c.destroy())
  })
  server.listen(0, '127.0.0.1', () => process.stdout.write(`${server.address().port}\n`))
} else if (args[0] === 'start-server' || args[0] === 'disconnect') {
  process.exit(0)
} else if (args[0] === 'connect') {
  const ok = await phone(hostOf(args[1]), '/').then((r) => r.ok, () => false)
  console.log(ok ? `connected to ${args[1]}` : `failed to connect to ${args[1]}`)
  process.exit(ok ? 0 : 1)
} else if (args[0] === '-s') {
  const host = hostOf(args[1])
  const rest = args.slice(2)
  const answer = await phone(host, '/adb', { args: rest }).then((r) => r.json())
  if (rest[0] === 'forward' && rest[1] === '--remove') {
    const port = rest[2].replace('tcp:', '')
    try {
      process.kill(Number(readFileSync(`/tmp/fwd-${port}.pid`, 'utf8')))
      rmSync(`/tmp/fwd-${port}.pid`)
    } catch {}
  } else if (rest[0] === 'forward') {
    const relay = spawn(process.execPath, [process.argv[1], '__relay', host], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] })
    const port = await new Promise((resolve) => relay.stdout.once('data', (d) => resolve(String(d).trim())))
    writeFileSync(`/tmp/fwd-${port}.pid`, String(relay.pid))
    relay.stdout.destroy()
    relay.unref()
    console.log(port)
  } else if (rest[0] === 'shell' && rest.join(' ').includes('app_process')) {
    setInterval(() => {}, 1 << 30) // a running scrcpy server: blocks until killed
  } else {
    if (answer.output) console.log(answer.output)
    process.exit(answer.exitCode)
  }
} else {
  console.error(`fake adb: unsupported command: ${args.join(' ')}`)
  process.exit(1)
}
