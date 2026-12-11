// A stand-in for the emulator container in tests: serves the emulator's gRPC controller on 8554,
// reports "booted" after BOOT_DELAY_MS, and plays scrcpy's side of a stream on 27200 (where socat
// would expose the real one). The fake adb next to it logs its calls to /tmp/adb.log.
import { readFileSync } from 'node:fs'
import { createServer, type Socket } from 'node:net'
import * as grpc from '@grpc/grpc-js'
import * as protoLoader from '@grpc/proto-loader'

const def = protoLoader.loadSync(['emulator_controller.proto'], {
  includeDirs: ['/app/proto'], keepCase: true, longs: Number, enums: String, defaults: true, oneofs: true,
})
const pkg = grpc.loadPackageDefinition(def) as any
const started = Date.now()
const bootDelay = Number(process.env.BOOT_DELAY_MS ?? 3000)
let gps: number[] = []
const control: string[] = []
const adbLog = () => {
  try {
    return readFileSync('/tmp/adb.log', 'utf8')
  } catch {
    return ''
  }
}

const server = new grpc.Server()
server.addService(pkg.android.emulation.control.EmulatorController.service, {
  getStatus: (_call: any, cb: any) =>
    cb(null, {
      version: 'stub', uptime: Date.now() - started, booted: Date.now() - started > bootDelay,
      platformConfig: { 'hw.lcd.width': '1080', 'hw.lcd.height': '2400', 'stub.gps': gps.join(','), 'stub.control': control.join(''), 'stub.adb': adbLog() },
    }),
  setPhysicalModel: (call: any, cb: any) => {
    gps = call.request.value.data
    cb(null, {})
  },
})
server.bindAsync('0.0.0.0:8554', grpc.ServerCredentials.createInsecure(), () => console.log('stub emulator on 8554'))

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
