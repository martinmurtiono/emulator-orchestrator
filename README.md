# emulator-orchestrator

Gives each portfolio visitor their own Android phone to try your app in the browser. It runs at most
`MAX_EMULATORS` (default 4) phones, each in its own [redroid](https://github.com/remote-android/redroid-doc)
container, and streams them to the page with [scrcpy](https://github.com/Genymobile/scrcpy).
When all of them are in use, visitors wait in a queue. When the queue is full, the API answers **busy**.

```
 browser (portfolio)                       this host
 ──────────────────                        ──────────────────────────────────────────────────────────────
 EmulatorSession ── POST /api/sessions ──▶ orchestrator ──Docker API──▶ emu-slot-0 … emu-slot-3
                 ◀─ queued / starting /     │  (queue, warm pool,        (one phone per visitor,
                    ready + gateway URL     │   timeouts, adb)             thrown away afterwards)
 ScrcpyPlayer ═══ one WebSocket ═══════▶ gateway /e/<session>/… ══ TCP ══▶ scrcpy server on that phone
   (<canvas>)  ◀═ H.264 video / input ═▶  (input allowlist)            (via adb forward)
```

- **One fresh phone per visitor.** Each phone boots from a clean image, and its container is deleted when its visitor leaves, so no visitor ever sees another visitor's state.
- **Warm pool.** `WARM_POOL_SIZE` phones boot ahead of time, so the next visitor gets one immediately instead of waiting for a boot.
- **Queue.** A queued visitor sees their place in line and a rough wait estimate. Beyond `MAX_QUEUE_LENGTH` the API returns `503 busy`.
- **Session limits.** A session ends after `SESSION_MAX_SECONDS`. It also ends when the page stops sending heartbeats or its stream is closed (tab closed). An open stream WebSocket counts as a heartbeat.
- **Streams over [scrcpy](https://github.com/Genymobile/scrcpy), through the page's own origin.** Screen and input share one WebSocket, so they pass any reverse proxy the page itself passes (nginx, Nginx Proxy Manager, Cloudflare Tunnel), with nothing extra to forward on the router. The browser decodes H.264 with WebCodecs (Chrome/Edge 94+, Firefox 130+, Safari 16.4+).
- **Input allowlist.** The gateway only passes touches, scrolling, text, Back and editing keys to the phone. scrcpy's other controls (Home, Power, notification panel, clipboard, starting apps, rotation) are dropped.
- Removes its containers on shutdown and cleans up leftovers on start. If a boot fails, it retries with backoff.

## 1. Prepare the host

[redroid](https://github.com/remote-android/redroid-doc) runs Android in a container on the host's own kernel, with
no virtual machine. There is nothing to build: the default image is `redroid/redroid:15.0.0_64only-latest`
(Android 15, 64-bit only). You need Linux with Docker.

```sh
docker pull redroid/redroid:15.0.0_64only-latest
# Android's binder IPC, which redroid needs from the host kernel (on Ubuntu: in linux-modules-extra-$(uname -r)):
sudo modprobe binder_linux devices="binder,hwbinder,vndbinder"
# … and at every boot:
echo binder_linux | sudo tee /etc/modules-load.d/redroid.conf
echo 'options binder_linux devices="binder,hwbinder,vndbinder"' | sudo tee /etc/modprobe.d/redroid.conf
```

The orchestrator refuses to start without binder. Budget about **1 GiB of RAM per phone**, and CPU according to the
frame rate (below).

Measured on an 8-core VM with no GPU, at 720x1600 and `SCRCPY_MAX_FPS=15`, for one phone:

| | redroid |
| --- | --- |
| Ready for a visitor after starting | ~12 s from cold, app set up |
| RAM | ~1 GiB |
| CPU, idle (warm, waiting) | ~2% |
| CPU, in use | ~0.4 cores |

Without a GPU, redroid draws every frame in software, so `SCRCPY_MAX_FPS` (which is also the phone's display refresh
rate) sets most of its CPU use: 60 fps took about 3 cores. redroid can only use Intel and AMD GPUs (through Mesa),
not NVIDIA's driver.

What to know:

- **Privileged containers.** Android's init needs `--privileged` (it didn't boot with every capability added, no
  seccomp or AppArmor, and all devices allowed). Android shares the host's kernel and runs as root in that
  container, so a kernel exploit reachable from inside the phone reaches the host. See [Security](#security).
- **It shows on the host.** Each phone's Android processes appear in the host's process list, and each phone mounts
  about 36 Android system packages (APEX) as loop devices, which desktop file managers list as unmounted volumes.
  They all go away with the phone's container.
- **Every phone boots fresh** and is set up (app installed, device locked down) in a few seconds; nothing is reused
  between visitors.
- The orchestrator runs adb itself (it's in its image) and reaches each phone's adbd at `<slot>:5555` on
  `emulator-net`. Nothing is published on the host.

## 2. Configure

```sh
cp .env.example .env
```

| Setting | What it does |
| --- | --- |
| `EMULATOR_IMAGE` | The redroid image. Default `redroid/redroid:15.0.0_64only-latest`. |
| `APP_APK_PATH`, `APP_PACKAGE` | Copy your APK to `./apk/` and set e.g. `APP_APK_PATH=/apk/app.apk` and `APP_PACKAGE=com.you.app`. The APK is installed on every fresh phone and opened when a visitor gets the phone. |
| `MAX_EMULATORS` | Containers running at once, warm ones included (default 4). |
| `WARM_POOL_SIZE` | Spare phones booted ahead of time (default 1). |
| `MAX_QUEUE_LENGTH` | Visitors who can wait; beyond that the API answers busy (default 10, 0 = no queue). |
| `SESSION_MAX_SECONDS` / `HEARTBEAT_TIMEOUT_SECONDS` | Time limit per visitor / how quickly an abandoned tab is noticed. |
| `ONE_SESSION_PER_IP` | Starting again from the same IP returns that IP's session instead of using another phone. |
| `TRUSTED_PROXY_HOPS` | Set to `1` when something in front passes on the visitor's IP in `X-Forwarded-For` (the portfolio's backend, or a reverse proxy), so the real client IP is used. |
| `CORS_ORIGINS` | Only when browsers call the orchestrator directly (see [Without a backend](#without-a-backend)), e.g. `https://example.com`; empty allows any origin. |
| `EMULATOR_SCREEN` | Phone screen as `WIDTHxHEIGHT@DPI` (default `720x1600@280`, which lays out like a 1080x2400@420 phone with 2.25x fewer pixels to render and stream). |
| `KEYBOARD_IME`, `KEYBOARD_APK_PATH` | The only keyboard allowed (e.g. AOSP's `com.android.inputmethod.latin/.LatinIME`, built into redroid), optionally installed from an APK first. Every other keyboard is disabled. |
| `EMULATOR_PARAMS`, `EMULATOR_MEMORY_MB`, `EMULATOR_CPUS` | Extra redroid boot parameters (e.g. `androidboot.redroid_net_ndns=1`) and per-container limits. |
| `SCRCPY_MAX_FPS`, `SCRCPY_BIT_RATE` | Stream frame cap (default 60; also the phone's display refresh rate) and H.264 bit rate (default 4 Mbit/s). |

Every setting is listed in `.env.example`.
upda
**Kiosk mode (show only the app).** Set `APP_DEVICE_OWNER` to a `DeviceAdminReceiver` in your app. After installing,
the orchestrator runs `dpm set-device-owner` on the fresh phone. The app can then pin itself with
lock task mode: Home and Recents disappear, the notification shade and power menu stop working, and no other app can be
started. GorillaLifts does this in `kiosk/KioskMode.kt` (it also makes itself the home screen, so a crash or a Home key
sent over the API reopens the app instead of showing the launcher). On a normal phone the app is never device owner, so this code does nothing there.
GorillaLifts also hides the status and navigation bars, keeps the screen on, and adds user restrictions (no safe boot,
factory reset, other users, volume, calls, autofill or system error dialogs).


## 3. Run

```sh
docker compose up -d --build              # orchestrator on :8090
docker compose logs -f orchestrator
curl localhost:8090/api/status
```

The stream goes through the same port as the API (8090), so nothing else needs to be published or forwarded.

## 4. Add it to the portfolio

[portfolio-app](https://github.com/martinmurtiono/portfolio-app) already uses it: its backend talks to the
orchestrator, and the browser only ever talks to the backend.

```
browser ──▶ nginx (portfolio-app, :8080) ──/api/──▶ portfolio-backend ──▶ orchestrator (:8090 on the host)
             /api/emulator/session  (cookie)            POST/heartbeat/DELETE /api/sessions…  (X-Forwarded-For)
             WS /api/emulator/stream                    WS /e/<id>/api/v1/emulator/scrcpy     (relayed as is)
```

- The backend keeps the visitor's session in an httpOnly cookie and maps it to the orchestrator's session, so the
  orchestrator's address, API and session ids never reach the browser.
- It sends each visitor's IP as `X-Forwarded-For`: set **`TRUSTED_PROXY_HOPS=1`** here, or every visitor looks like
  the backend and `ONE_SESSION_PER_IP` hands them all the same phone.
- It relays the stream WebSocket unchanged, close codes included (4000 session ended, 4002 replaced by a newer stream).
- It finds the orchestrator at `ORCHESTRATOR_URL`: by default `http://host.docker.internal:8090` in its compose
  setup and `http://localhost:8090` with `npm run dev`. Port 8090 doesn't need to be reachable from the internet:
  only the backend calls it. `CORS_ORIGINS` doesn't matter here (no browser calls the orchestrator).
- The portfolio's own copy of the player is `frontend/src/features/emulator/scrcpyPlayer.ts`: it must speak the same
  scrcpy protocol version as `scrcpy/` here (5.0.1), so update them together.

To run both on one host:

```sh
cd emulator-orchestrator && docker compose up -d --build     # with TRUSTED_PROXY_HOPS=1 in .env
cd ../portfolio-app && docker compose up --build -d          # http://localhost:8080, "Try it out" on the project
```

### Without a backend

A site without a backend of its own can let the browser call the orchestrator directly, using the two files in
`client/`. **Serve the API from the site's own origin**: this avoids CORS and an extra public port. Add this to the
site's nginx config, then set `TRUSTED_PROXY_HOPS=1`:

```nginx
location /emulator/ {
    proxy_pass http://host.docker.internal:8090/;   # add extra_hosts: ["host.docker.internal:host-gateway"] to its compose service
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;          # the phone's screen and input (WebSocket)
    proxy_set_header Connection "upgrade";
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_read_timeout 1h;
}
```

Then copy `client/emulatorSession.ts` and `client/scrcpyPlayer.ts` into the app (no dependencies), and:

```tsx
import { EmulatorSession, type EmulatorSessionState } from './emulatorSession'
import { ScrcpyPlayer, type PlayerState } from './scrcpyPlayer'

function PhoneDemo() {
  const [s, setS] = useState<EmulatorSessionState>({ state: 'connecting' })
  const [stream, setStream] = useState<PlayerState>({ state: 'connecting' })
  const canvas = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const session = new EmulatorSession('/emulator', setS)
    session.start()
    return () => session.end() // frees the phone when the dialog closes
  }, [])
  const uri = s.state === 'ready' ? s.uri : null
  useEffect(() => {
    if (!uri) return
    const player = new ScrcpyPlayer(canvas.current!, uri, setStream)
    return () => player.close()
  }, [uri])

  return (
    <>
      <canvas ref={canvas} tabIndex={0} style={{ width: 360, height: 800, objectFit: 'contain' }} hidden={stream.state !== 'playing'} />
      {s.state === 'queued' && <p>You're #{s.position} in line (~{s.estimatedWaitSeconds}s)</p>}
      {s.state === 'starting' && <p>Booting your phone…</p>}
      {stream.state === 'failed' && <p>{stream.reason}</p>}
    </>
  )
}
```

`EmulatorSession` handles queue polling, heartbeats and freeing the session on page unload (`sendBeacon`).
`ScrcpyPlayer` draws the phone on the canvas, turns mouse, touch, wheel and keyboard input into scrcpy messages,
offers `back()`, and reconnects by itself if the connection drops.

## API

| Method & path | |
| --- | --- |
| `POST /api/sessions` | `201` new session, `200` existing session for this IP, `503 {"error":"busy"}` when everything (queue included) is full |
| `GET /api/sessions/:id`, `POST /api/sessions/:id/heartbeat` | Session state; also counts as a heartbeat |
| `DELETE /api/sessions/:id`, `POST /api/sessions/:id/end` | Ends the session (POST works with `sendBeacon`) |
| `GET /api/status` | Slots, warm count, queue length and `acceptingSessions`: lets the page show "busy" before anyone clicks |
| `WS /e/:id/api/v1/emulator/scrcpy` | The per-session gateway: the phone's screen and input. `ScrcpyPlayer` takes `uri = <base>/e/:id` |

A session view looks like:
`{ id, state: "queued"|"starting"|"ready"|"ended", position?, estimatedWaitSeconds?, gatewayPath?, expiresAt?, endReason?, heartbeatIntervalSeconds }`.

The session id is the only credential. It is 192 random bits and appears in the gateway URL, so treat it like a token.

**The stream WebSocket.** Server → browser: one binary message per scrcpy video packet, exactly as scrcpy sends
it (12-byte header, then the H.264 data; see `src/scrcpy.ts`). Browser → server: one binary message per scrcpy
control message, checked against the allowlist. Each connection starts its own scrcpy server on the phone; a newer
connection for the same session closes the older one (code 4002), and an ending session closes it with 4000.

## Security

Visitors get a real Android device running **on your network**. Anything the phone can reach, they can reach,
for example by opening Chrome on the device.

- **Block the phones' network from your LAN.** Phones run on `emulator-net`, `172.31.250.0/24` by default (`EMULATOR_SUBNET`):
  ```sh
  sudo iptables -I DOCKER-USER -s 172.31.250.0/24 -d 192.168.0.0/16 -j DROP
  sudo iptables -I DOCKER-USER -s 172.31.250.0/24 -d 10.0.0.0/8 -j DROP
  ```
  Use `iptables-persistent` or similar to keep these rules after a reboot. Services listening on the host itself are still reachable at `172.31.250.1`.
- **The phones are privileged containers on the host's kernel** (see [Prepare the host](#1-prepare-the-host)). Visitors only reach the kiosked app through the gateway's input allowlist, never adb or a shell, but a kernel bug reachable from an Android app would be a way onto the host. If this host is itself a VM, that is where an escape would land.
- **The Docker socket.** The orchestrator has the Docker socket mounted, so it effectively has root on the host. Only expose its HTTP API, never the socket.
- **Keep visitors in the app (optional).** Ship your demo build with a screen-pinning / lock-task mode if you don't want visitors leaving the app.

## Development

```sh
npm install && npm run typecheck
sh test/run.sh       # end-to-end test with stub emulators (Docker only, ~1 min)
```

`test/run.sh` runs the orchestrator against `test/stub-phone`, a container that stands in for a redroid phone: it
answers adb commands over HTTP and plays scrcpy's side of a stream on 27200. `test/fake-adb.mjs` replaces adb in the
orchestrator (`ADB_PATH`) and sends it there, and `CHECK_BINDER=false` skips the binder check, so the test needs no
binder or redroid image. (Android itself isn't covered: try it against the real thing.) The test covers:
- the warm pool
- the per-IP resume
- the queue and the busy answer
- booting and setting up phones over adb
- the gateway rejecting unknown and ended sessions
- the scrcpy stream (packets reassembled from a split stream, the server's arguments) and the input allowlist
- a second stream replacing the first
- handing a freed slot to the next visitor
- the heartbeat timeout
- the warm pool settling back afterwards

Layout: `src/pool.ts` (scheduler), `src/redroid.ts` (phone containers over Docker, adb and device setup),
`src/gateway.ts` (per-session gateway), `src/scrcpy.ts` (scrcpy protocol and input allowlist),
`src/server.ts` (HTTP API). `scrcpy/` holds the scrcpy server from its
[release page](https://github.com/Genymobile/scrcpy/releases) (Apache 2.0), checked against its SHA-256 at build
time. To update it, replace the file and its checksum and set `SCRCPY_VERSION`/`SCRCPY_SERVER_PATH`: the server and
`client/scrcpyPlayer.ts` must speak the same protocol version.
