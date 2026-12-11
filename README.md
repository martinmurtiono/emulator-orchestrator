# emulator-orchestrator

Gives each portfolio visitor their own Android emulator to try your app in the browser. It runs at most
`MAX_EMULATORS` (default 4) containers from
[google/android-emulator-container-scripts](https://github.com/google/android-emulator-container-scripts).
When all of them are in use, visitors wait in a queue. When the queue is full, the API answers **busy**.

```
 browser (portfolio)                       this host
 ──────────────────                        ──────────────────────────────────────────────────────────────
 EmulatorSession ── POST /api/sessions ──▶ orchestrator ──Docker API──▶ emu-slot-0 … emu-slot-3
                 ◀─ queued / starting /     │  (queue, warm pool,        (one emulator per visitor,
                    ready + gateway URL     │   timeouts)                  thrown away afterwards)
 ScrcpyPlayer ═══ one WebSocket ═══════▶ gateway /e/<session>/… ══ TCP ══▶ scrcpy server in that emulator
   (<canvas>)  ◀═ H.264 video / input ═▶  (input allowlist)            (via socat + adb forward)
```

- **One fresh emulator per visitor.** Containers boot with `-wipe-data`, and each container is deleted when its visitor leaves, so no visitor ever sees another visitor's state.
- **Warm pool.** `WARM_POOL_SIZE` emulators boot ahead of time, so the next visitor gets one immediately instead of waiting through a 30–60 s boot.
- **Queue.** A queued visitor sees their place in line and a rough wait estimate. Beyond `MAX_QUEUE_LENGTH` the API returns `503 busy`.
- **Session limits.** A session ends after `SESSION_MAX_SECONDS`. It also ends when the page stops sending heartbeats or its stream is closed (tab closed). An open stream WebSocket counts as a heartbeat.
- **Streams over [scrcpy](https://github.com/Genymobile/scrcpy), through the page's own origin.** Screen and input share one WebSocket, so they pass any reverse proxy the page itself passes (nginx, Nginx Proxy Manager, Cloudflare Tunnel): no WebRTC, UDP, STUN or TURN, and nothing extra to forward on the router. The browser decodes H.264 with WebCodecs (Chrome/Edge 94+, Firefox 130+, Safari 16.4+).
- **Input allowlist.** The gateway only passes touches, scrolling, text, Back and editing keys to the phone. scrcpy's other controls (Home, Power, notification panel, clipboard, starting apps, rotation) are dropped.
- Removes its containers on shutdown and cleans up leftovers on start. If a boot fails, it retries with backoff.

## 1. Build an emulator image

You need Linux with KVM (`/dev/kvm`) and Docker. Budget about **2–3 GiB of RAM and 1–2 CPU cores per
emulator**. On a 4-core / 11 GiB machine, 4 emulators at once will be slow. Consider `MAX_EMULATORS=2` or 3.

Use a **current** emulator (the orchestrator talks to its gRPC service for boot status), and an image with
`socat` (emu-docker images have it): it exposes the phone's scrcpy socket to the orchestrator.

```sh
git clone https://github.com/google/android-emulator-container-scripts.git
cd android-emulator-container-scripts
source ./configure.sh                         # creates a venv with the emu-docker tool
emu-docker licenses                           # read and accept the Android SDK licenses
emu-docker list | grep 'android x86_64'       # pick a system image
# The image argument is a regex matched against "<letter> <tag> <abi>[ ps16k]" (no API number), e.g. V = API 35.
emu-docker create stable 'V android x86_64$' --no-metrics --repo local/
docker images | grep local/                   # → local/35-aosp-x64-no-metrics:latest
```

Pick an API level your app supports. Plain AOSP images (`android`) have no Google Play services, Gboard or other
Google apps running in the background: lighter and faster than `google_apis`, and they include Android's basic keyboard.
Use `google_apis` only if your app needs Google services.

Keep that image: it is the only input the orchestrator can't rebuild by itself. `docker image prune -a` while no emulator
is running deletes it (and the golden image, which the orchestrator does rebuild on the next boot).

## 2. Configure

```sh
cp .env.example .env
```

| Setting | What it does |
| --- | --- |
| `EMULATOR_IMAGE` | The image from step 1. **Required.** |
| `APP_APK_PATH`, `APP_PACKAGE` | Copy your APK to `./apk/` and set e.g. `APP_APK_PATH=/apk/app.apk` and `APP_PACKAGE=com.you.app`. The APK is installed in the golden snapshot (or on every fresh emulator without one) and opened when a visitor gets the emulator. |
| `MAX_EMULATORS` | Containers running at once, warm ones included (default 4). |
| `WARM_POOL_SIZE` | Spare emulators booted ahead of time (default 1). |
| `MAX_QUEUE_LENGTH` | Visitors who can wait; beyond that the API answers busy (default 10, 0 = no queue). |
| `SESSION_MAX_SECONDS` / `HEARTBEAT_TIMEOUT_SECONDS` | Time limit per visitor / how quickly an abandoned tab is noticed. |
| `ONE_SESSION_PER_IP` | Starting again from the same IP returns that IP's session instead of using another emulator. |
| `TRUSTED_PROXY_HOPS` | Set to `1` when a reverse proxy such as the portfolio's nginx sits in front, so the real client IP is used. |
| `CORS_ORIGINS` | e.g. `https://google.com`; empty allows any origin. |
| `EMULATOR_SNAPSHOT` | Start emulators from a golden snapshot (default `true`, needs an APK). See below. |
| `EMULATOR_SCREEN` | Phone screen as `WIDTHxHEIGHT@DPI` (default `720x1600@280`, which lays out like a 1080x2400@420 phone with 2.25x fewer pixels to render and stream). |
| `KEYBOARD_IME`, `KEYBOARD_APK_PATH` | The only keyboard allowed (e.g. AOSP's `com.android.inputmethod.latin/.LatinIME`), optionally installed from an APK first. Every other keyboard (Gboard, voice typing) is disabled. |
| `EMULATOR_PARAMS`, `EMULATOR_MEMORY_MB`, `EMULATOR_CPUS` | Extra emulator flags and per-container limits. (`-memory` doesn't help: the emulator raises API 35 images to 4 GB.) |

Every setting is listed in `.env.example`.

**Kiosk mode (show only the app).** Set `APP_DEVICE_OWNER` to a `DeviceAdminReceiver` in your app. After installing,
the orchestrator runs `dpm set-device-owner` on the freshly wiped emulator. The app can then pin itself with
lock task mode: Home and Recents disappear, the notification shade and power menu stop working, and no other app can be
started. GorillaLifts does this in `kiosk/KioskMode.kt` (it also makes itself the home screen, so a crash or a Home key
sent over the API reopens the app instead of showing the launcher). On a normal phone the app is never device owner, so this code does nothing there.
GorillaLifts also hides the status and navigation bars, keeps the screen on, and adds user restrictions (no safe boot,
factory reset, other users, volume, calls, autofill or system error dialogs).


**Golden snapshot (fast start).** A cold boot plus install and setup takes about 45 seconds per emulator. With
`EMULATOR_SNAPSHOT=true` the orchestrator does that once, on start: it boots an emulator, installs and sets everything up,
opens the app in kiosk mode, saves a quickboot snapshot and commits the result as the image
`emulator-orchestrator-golden:<hash>`. Every emulator then starts from that snapshot, ready in about 7-9 seconds with
nothing left to install; the orchestrator only sets the clock, which restarts at snapshot time. The hash covers the base
image, the APKs and the settings, so changing any of them builds a new golden image on the next start (about two minutes)
and removes the old one. If the build fails, emulators cold-boot as before. The image is about 8 GB on top of the base
image, and each running emulator writes about 1.5 GB to its container layer (removed with the container).

## 3. Run

```sh
docker compose up -d --build              # orchestrator on :8090
docker compose logs -f orchestrator
curl localhost:8090/api/status
```

The stream goes through the same port as the API (8090, or the site's `/emulator/` behind nginx), so visitors on
any network can use it without further setup.

## 4. Add it to the portfolio

**Serve the API from the site's own origin.** This avoids CORS and an extra public port. Add this to `portfolio-app/nginx.conf`, then set `TRUSTED_PROXY_HOPS=1`:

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

**Frontend.** Copy `client/emulatorSession.ts` and `client/scrcpyPlayer.ts` into the app (no dependencies), and:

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
    return () => session.end() // frees the emulator when the dialog closes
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
| `GET /e/:id/api/v1/emulator/status`, `POST …/gps`, `WS …/scrcpy` | The per-session emulator gateway; `ScrcpyPlayer` takes `uri = <base>/e/:id` |

A session view looks like:
`{ id, state: "queued"|"starting"|"ready"|"ended", position?, estimatedWaitSeconds?, gatewayPath?, expiresAt?, endReason?, heartbeatIntervalSeconds }`.

The session id is the only credential. It is 192 random bits and appears in the gateway URL, so treat it like a token.

**The stream WebSocket.** Server → browser: one binary message per scrcpy video packet, exactly as scrcpy sends
it (12-byte header, then the H.264 data; see `src/scrcpy.ts`). Browser → server: one binary message per scrcpy
control message, checked against the allowlist. Each connection starts its own scrcpy server on the phone; a newer
connection for the same session closes the older one (code 4002), and an ending session closes it with 4000.

## Security

Visitors get a real Android device running **on your network**. Anything the emulator can reach, they can reach,
for example by opening Chrome on the device.

- **Block the emulator network from your LAN.** Emulators run on `emulator-net`, `172.31.250.0/24` by default (`EMULATOR_SUBNET`):
  ```sh
  sudo iptables -I DOCKER-USER -s 172.31.250.0/24 -d 192.168.0.0/16 -j DROP
  sudo iptables -I DOCKER-USER -s 172.31.250.0/24 -d 10.0.0.0/8 -j DROP
  ```
  Use `iptables-persistent` or similar to keep these rules after a reboot. Services listening on the host itself are still reachable at `172.31.250.1`.
- **The Docker socket.** The orchestrator has the Docker socket mounted, so it effectively has root on the host. Only expose its HTTP API, never the socket.
- **Keep visitors in the app (optional).** Ship your demo build with a screen-pinning / lock-task mode if you don't want visitors leaving the app.

## Development

```sh
npm install && npm run typecheck
sh test/run.sh       # end-to-end test with stub emulators (Docker only, ~1 min)
```

`test/run.sh` replaces the emulator with `test/stub-emulator`: a small gRPC server with the same controller
service, a fake scrcpy on 27200 and a fake `adb`. The test covers:
- the warm pool
- the per-IP resume
- the queue and the busy answer
- the gateway's REST endpoints
- the scrcpy stream (packets reassembled from a split stream, the server's arguments) and the input allowlist
- a second stream replacing the first
- handing a freed slot to the next visitor
- the heartbeat timeout
- the warm pool settling back afterwards

Layout: `src/pool.ts` (scheduler), `src/docker.ts` (containers), `src/grpc.ts` (emulator gRPC),
`src/gateway.ts` (per-session gateway), `src/scrcpy.ts` (scrcpy protocol and input allowlist),
`src/server.ts` (HTTP API). The proto in `proto/` comes from the upstream repo and AOSP `hardware/google/aemu`
(Apache 2.0). `scrcpy/` holds the scrcpy server from its
[release page](https://github.com/Genymobile/scrcpy/releases) (Apache 2.0), checked against its SHA-256 at build
time. To update it, replace the file and its checksum and set `SCRCPY_VERSION`/`SCRCPY_SERVER_PATH`: the server and
`client/scrcpyPlayer.ts` must speak the same protocol version.
