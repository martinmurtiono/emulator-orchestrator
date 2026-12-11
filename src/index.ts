import { config, validateConfig } from './config.ts'
import { EmulatorDriver } from './docker.ts'
import { Gateway } from './gateway.ts'
import { errMsg, log } from './log.ts'
import { Pool } from './pool.ts'
import { RedroidDriver } from './redroid.ts'
import { createApp } from './server.ts'

async function main() {
  validateConfig(config)
  const driver = config.emulator.backend === 'redroid' ? new RedroidDriver(config) : new EmulatorDriver(config)
  await driver.init()

  const pool = new Pool(driver, config)
  const gateway = new Gateway(pool, driver)
  const server = createApp(pool, gateway, config)

  pool.start()
  server.listen(config.port, () =>
    log.info('emulator orchestrator listening', {
      port: config.port,
      backend: config.emulator.backend,
      image: config.emulator.image,
      maxEmulators: config.maxEmulators,
      warmPoolSize: config.warmPoolSize,
      maxQueueLength: config.maxQueueLength,
    }),
  )

  let stopping = false
  const shutdown = async (signal: string) => {
    if (stopping) return
    stopping = true
    log.info('shutting down, removing emulator containers', { signal })
    server.close()
    gateway.close()
    await pool.shutdown()
    process.exit(0)
  }
  process.on('SIGTERM', () => void shutdown('SIGTERM'))
  process.on('SIGINT', () => void shutdown('SIGINT'))
}

main().catch((err) => {
  log.error('failed to start', { error: errMsg(err) })
  process.exit(1)
})
