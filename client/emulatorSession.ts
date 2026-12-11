/**
 * Browser helper for the portfolio: asks the orchestrator for an emulator, waits in line if needed,
 * keeps the session alive, and gives back the `uri` to stream the phone from (with scrcpyPlayer.ts).
 * No dependencies; copy it into the portfolio app.
 *
 *   const session = new EmulatorSession('https://example.com/emulator', (s) => render(s))
 *   await session.start()
 *   // s.state === 'ready'  →  new ScrcpyPlayer(canvas, s.uri, onState)
 *   session.end()  // when the dialog closes
 */

export type EmulatorSessionState =
  | { state: 'connecting' }
  | { state: 'busy'; message: string }
  | { state: 'queued'; position: number; estimatedWaitSeconds?: number }
  | { state: 'starting'; estimatedWaitSeconds?: number }
  | { state: 'ready'; uri: string; expiresAt: Date }
  | { state: 'ended'; reason: string }
  | { state: 'error'; message: string }

interface SessionView {
  id: string
  state: 'queued' | 'starting' | 'ready' | 'ended'
  position?: number
  estimatedWaitSeconds?: number
  gatewayPath?: string
  expiresAt?: string
  endReason?: string
  heartbeatIntervalSeconds: number
}

export class EmulatorSession {
  private base: string
  private onChange: (s: EmulatorSessionState) => void
  private id: string | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private stopped = false
  private unload = () => this.end()

  /** @param apiBase where the orchestrator is reachable, e.g. "https://example.com/emulator" or "http://localhost:8090" */
  constructor(apiBase: string, onChange: (s: EmulatorSessionState) => void) {
    this.base = new URL(apiBase.replace(/\/+$/, '') + '/', location.href).href
    this.onChange = onChange
  }

  async start() {
    this.stopped = false
    this.onChange({ state: 'connecting' })
    try {
      const res = await fetch(new URL('api/sessions', this.base), { method: 'POST' })
      if (res.status === 503) {
        const body = await res.json().catch(() => ({}))
        this.onChange({ state: 'busy', message: body.message ?? 'All emulators are busy right now.' })
        return
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const view: SessionView = await res.json()
      if (this.stopped) {
        // end() ran while the request was in flight: give the emulator straight back.
        navigator.sendBeacon(new URL(`api/sessions/${view.id}/end`, this.base))
        return
      }
      this.id = view.id
      addEventListener('pagehide', this.unload)
      this.apply(view)
    } catch (err) {
      this.onChange({ state: 'error', message: `Could not reach the emulator service (${(err as Error).message}).` })
    }
  }

  /** Frees the emulator. Safe to call more than once, and from page unload. */
  end() {
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    removeEventListener('pagehide', this.unload)
    if (!this.id) return
    navigator.sendBeacon(new URL(`api/sessions/${this.id}/end`, this.base))
    this.id = null
  }

  private apply(view: SessionView) {
    if (this.stopped) return
    switch (view.state) {
      case 'queued':
        this.onChange({ state: 'queued', position: view.position ?? 1, estimatedWaitSeconds: view.estimatedWaitSeconds })
        break
      case 'starting':
        this.onChange({ state: 'starting', estimatedWaitSeconds: view.estimatedWaitSeconds })
        break
      case 'ready':
        this.onChange({
          state: 'ready',
          // The player appends /api/v1/emulator/scrcpy to this.
          uri: new URL(view.gatewayPath!.replace(/^\//, ''), this.base).href.replace(/\/+$/, ''),
          expiresAt: new Date(view.expiresAt!),
        })
        break
      case 'ended':
        this.id = null
        removeEventListener('pagehide', this.unload)
        this.onChange({ state: 'ended', reason: view.endReason ?? 'ended' })
        return
    }
    // Poll quickly while waiting; once ready, just keep the session alive.
    const delay = view.state === 'ready' ? view.heartbeatIntervalSeconds * 1000 : 2000
    this.timer = setTimeout(() => this.poll(), delay)
  }

  private async poll() {
    if (this.stopped || !this.id) return
    try {
      const res = await fetch(new URL(`api/sessions/${this.id}/heartbeat`, this.base), { method: 'POST' })
      if (res.status === 404) return this.apply({ id: this.id, state: 'ended', endReason: 'expired', heartbeatIntervalSeconds: 0 })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      this.apply(await res.json())
    } catch {
      // Network blip: try again shortly.
      if (!this.stopped) this.timer = setTimeout(() => this.poll(), 3000)
    }
  }
}
