import { fileURLToPath } from 'node:url'
import * as grpc from '@grpc/grpc-js'
import * as protoLoader from '@grpc/proto-loader'

/**
 * Clients for the emulator's own gRPC endpoint (port 8554 in the container):
 *  - EmulatorController: status (boot detection, screen size) and GPS.
 * (The screen itself streams over scrcpy: see scrcpy.ts.)
 * The proto is copied from google/android-emulator-container-scripts and AOSP hardware/google/aemu.
 */

const protoDir = fileURLToPath(new URL('../proto/', import.meta.url))
const definition = protoLoader.loadSync(['emulator_controller.proto'], {
  includeDirs: [protoDir],
  keepCase: true,
  longs: Number,
  enums: String,
  defaults: true,
  oneofs: true,
})
const loaded = grpc.loadPackageDefinition(definition) as any
const ControllerClient: grpc.ServiceClientConstructor = loaded.android.emulation.control.EmulatorController

function unary<T>(client: grpc.Client, method: string, request: unknown, timeoutMs: number): Promise<T> {
  return new Promise((resolve, reject) => {
    ;(client as any)[method](request, { deadline: Date.now() + timeoutMs }, (err: grpc.ServiceError | null, res: T) =>
      err ? reject(err) : resolve(res),
    )
  })
}

export interface EmulatorStatus {
  version: string
  uptime: number
  booted: boolean
  hardwareConfig: Record<string, string>
  platformConfig: Record<string, string>
  vmConfig: { hypervisorType: string; numberOfCpuCores: number; ramSizeBytes: number }
}

export class EmulatorClient {
  readonly address: string
  private controller: grpc.Client

  constructor(address: string) {
    this.address = address
    const creds = grpc.credentials.createInsecure()
    // Allow big frames (screenshots etc.), and keep the channel alive across a long session.
    const options = { 'grpc.max_receive_message_length': 32 * 1024 * 1024, 'grpc.keepalive_time_ms': 30_000 }
    this.controller = new ControllerClient(address, creds, options)
  }

  close() {
    this.controller.close()
  }

  /** Emulator status, shaped like the upstream gateway's GET /api/v1/emulator/status. */
  async getStatus(timeoutMs = 5000): Promise<EmulatorStatus> {
    const res: any = await unary(this.controller, 'getStatus', {}, timeoutMs)
    // Newer emulators fill platformConfig, older ones only the deprecated hardwareConfig entry list.
    let platformConfig: Record<string, string> = { ...(res.platformConfig ?? {}) }
    if (!Object.keys(platformConfig).length && res.hardwareConfig?.entry) {
      platformConfig = Object.fromEntries(res.hardwareConfig.entry.map((e: any) => [e.key, e.value]))
    }
    return {
      version: res.version,
      uptime: Number(res.uptime ?? 0),
      booted: Boolean(res.booted),
      hardwareConfig: platformConfig,
      platformConfig,
      vmConfig: {
        hypervisorType: res.vmConfig?.hypervisorType ?? 'UNKNOWN',
        numberOfCpuCores: Number(res.vmConfig?.numberOfCpuCores ?? 0),
        ramSizeBytes: Number(res.vmConfig?.ramSizeBytes ?? 0),
      },
    }
  }

  async setGps(latitude: number, longitude: number, altitude = 0): Promise<void> {
    await unary(
      this.controller,
      'setPhysicalModel',
      { target: 'POSITION', value: { data: [longitude, latitude, altitude] } },
      5000,
    )
  }
}
