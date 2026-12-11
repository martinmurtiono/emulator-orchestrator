# emulator-orchestrator

Gives each portfolio visitor their own Android phone to try your app in the browser. It runs at most
`MAX_EMULATORS` (default 4) phones, each in its own container: [redroid](https://github.com/remote-android/redroid-doc)
by default, or the Android Emulator from
[google/android-emulator-container-scripts](https://github.com/google/android-emulator-container-scripts).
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
- **Streams over [scrcpy](https://github.com/Genymobile/scrcpy), through the page's own origin.** Screen and input share one WebSocket, so they pass any reverse proxy the page itself passes (nginx, Nginx Proxy Manager, Cloudflare Tunnel): no WebRTC, UDP, STUN or TURN, and nothing extra to forward on the router. The browser decodes H.264 with WebCodecs (Chrome/Edge 94+, Firefox 130+, Safari 16.4+).
- **Input allowlist.** The gateway only passes touches, scrolling, text, Back and editing keys to the phone. scrcpy's other controls (Home, Power, notification panel, clipboard, starting apps, rotation) are dropped.
- Removes its containers on shutdown and cleans up leftovers on start. If a boot fails, it retries with backoff.

## 1. Prepare the host

### redroid (default)

[redroid](https://github.com/remote-android/redroid-doc) runs Android in a container on the host's own kernel, with
no virtual machine. There is nothing to build: the default image is `redroid/redroid:15.0.0_64only-latest`
(Android 15, 64-bit only).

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

| | redroid | emulator (golden snapshot) |
| --- | --- | --- |
| Ready for a visitor after starting | ~12 s from cold, app set up | seconds (after a ~1 min one-off snapshot build) |
| RAM | ~1 GiB | ~3.6 GiB |
| CPU, idle (warm, waiting) | ~2% | 7–24% of a core |
| CPU, in use | ~0.4 cores | ~2.9 cores |

Without a GPU, redroid draws every frame in software, so `SCRCPY_MAX_FPS` (which with redroid is also the phone's
display refresh rate) sets most of its CPU use: 60 fps took about 3 cores. redroid can only use Intel and AMD GPUs
(through Mesa), not NVIDIA's driver.

What to know:

- **Privileged containers.** Android's init needs `--privileged` (it didn't boot with every capability added, no
  seccomp or AppArmor, and all devices allowed). Android shares the host's kernel and runs as root in that
  container, so a kernel exploit reachable from inside the phone reaches the host: a weaker boundary than the
  emulator's VM. See [Security](#security).
- **It shows on the host.** Each phone's Android processes appear in the host's process list, and each phone mounts
  about 36 Android system packages (APEX) as loop devices, which desktop file managers list as unmounted volumes.
  They all go away with the phone's container.
- **No gRPC:** the gateway's `status` and `gps` endpoints answer `501` (the portfolio uses neither).
- **No snapshots:** `EMULATOR_SNAPSHOT` is ignored; every phone boots fresh and is set up in a few seconds.
- The orchestrator runs adb itself (it's in its image) and reaches each phone's adbd at `<slot>:5555` on
  `emulator-net`. Nothing is published on the host.

### Or: the Android Emulator

`EMULATOR_BACKEND=emulator` runs the Android Emulator under KVM instead: a full VM per phone, so stronger isolation,
plus gRPC (`status`, `gps`) and snapshots, at several times the memory and CPU.

You need Linux with KVM (`/dev/kvm`; inside a VM, nested virtualisation) and Docker. Budget about **2–3 GiB of RAM
and 1–2 CPU cores per emulator**. On a 4-core / 11 GiB machine, 4 emulators at once will be slow. Consider
`MAX_EMULATORS=2` or 3.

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

Then set `EMULATOR_BACKEND=emulator` and `EMULATOR_IMAGE=local/35-aosp-x64-no-metrics:latest`.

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
| `EMULATOR_BACKEND` | `redroid` (default) or `emulator`. See [step 1](#1-prepare-the-host). |
| `EMULATOR_IMAGE` | The phone image. Defaults to `redroid/redroid:15.0.0_64only-latest` with redroid; **required** with the emulator (the image from step 1). |
| `APP_APK_PATH`, `APP_PACKAGE` | Copy your APK to `./apk/` and set e.g. `APP_APK_PATH=/apk/app.apk` and `APP_PACKAGE=com.you.app`. The APK is installed on every fresh phone (with the emulator: once, in the golden snapshot) and opened when a visitor gets the phone. |
| `MAX_EMULATORS` | Containers running at once, warm ones included (default 4). |
| `WARM_POOL_SIZE` | Spare phones booted ahead of time (default 1). |
| `MAX_QUEUE_LENGTH` | Visitors who can wait; beyond that the API answers busy (default 10, 0 = no queue). |
| `SESSION_MAX_SECONDS` / `HEARTBEAT_TIMEOUT_SECONDS` | Time limit per visitor / how quickly an abandoned tab is noticed. |
| `ONE_SESSION_PER_IP` | Starting again from the same IP returns that IP's session instead of using another phone. |
| `TRUSTED_PROXY_HOPS` | Set to `1` when a reverse proxy such as the portfolio's nginx sits in front, so the real client IP is used. |
| `CORS_ORIGINS` | e.g. `https://google.com`; empty allows any origin. |
| `EMULATOR_SNAPSHOT` | Emulator only: start from a golden snapshot (default `true`, needs an APK). See below. |
| `EMULATOR_SCREEN` | Phone screen as `WIDTHxHEIGHT@DPI` (default `720x1600@280`, which lays out like a 1080x2400@420 phone with 2.25x fewer pixels to render and stream). |
| `KEYBOARD_IME`, `KEYBOARD_APK_PATH` | The only keyboard allowed (e.g. AOSP's `com.android.inputmethod.latin/.LatinIME`), optionally installed from an APK first. Every other keyboard (Gboard, voice typing) is disabled. |
| `EMULATOR_PARAMS`, `EMULATOR_MEMORY_MB`, `EMULATOR_CPUS` | Extra emulator flags (with redroid: extra boot parameters such as `androidboot.redroid_net_ndns=1`) and per-container limits. (`-memory` doesn't help: the emulator raises API 35 images to 4 GB.) |
| `SCRCPY_MAX_FPS`, `SCRCPY_BIT_RATE` | Stream frame cap (default 60; with redroid also the display refresh rate) and H.264 bit rate (default 4 Mbit/s). |

Every setting is listed in `.env.example`.

**Kiosk mode (show only the app).** Set `APP_DEVICE_OWNER` to a `DeviceAdminReceiver` in your app. After installing,
the orchestrator runs `dpm set-device-owner` on the fresh phone. The app can then pin itself with
lock task mode: Home and Recents disappear, the notification shade and power menu stop working, and no other app can be
started. GorillaLifts does this in `kiosk/KioskMode.kt` (it also makes itself the home screen, so a crash or a Home key
sent over the API reopens the app instead of showing the launcher). On a normal phone the app is never device owner, so this code does nothing there.
GorillaLifts also hides the status and navigation bars, keeps the screen on, and adds user restrictions (no safe boot,
factory reset, other users, volume, calls, autofill or system error dialogs).


**Golden snapshot (emulator only).** A cold boot plus install and setup takes about 45 seconds per emulator. With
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

Visitors get a real Android device running **on your network**. Anything the phone can reach, they can reach,
for example by opening Chrome on the device.

- **Block the phones' network from your LAN.** Phones run on `emulator-net`, `172.31.250.0/24` by default (`EMULATOR_SUBNET`):
  ```sh
  sudo iptables -I DOCKER-USER -s 172.31.250.0/24 -d 192.168.0.0/16 -j DROP
  sudo iptables -I DOCKER-USER -s 172.31.250.0/24 -d 10.0.0.0/8 -j DROP
  ```
  Use `iptables-persistent` or similar to keep these rules after a reboot. Services listening on the host itself are still reachable at `172.31.250.1`.
- **With redroid, the phones are privileged containers on the host's kernel** (see [redroid](#redroid-default)). Visitors only reach the kiosked app through the gateway's input allowlist, never adb or a shell, but a kernel bug reachable from an Android app would be a way onto the host. If this host is itself a VM, that is where an escape would land.
- **The Docker socket.** The orchestrator has the Docker socket mounted, so it effectively has root on the host. Only expose its HTTP API, never the socket.
- **Keep visitors in the app (optional).** Ship your demo build with a screen-pinning / lock-task mode if you don't want visitors leaving the app.

## Development

```sh
npm install && npm run typecheck
sh test/run.sh       # end-to-end test with stub emulators (Docker only, ~1 min)
```

`test/run.sh` runs the emulator backend against `test/stub-emulator`: a small gRPC server with the same controller
service, a fake scrcpy on 27200 and a fake `adb`. (The redroid driver needs a real kernel with binder, so it isn't
covered: try it against the real thing.) The test covers:
- the warm pool
- the per-IP resume
- the queue and the busy answer
- the gateway's REST endpoints
- the scrcpy stream (packets reassembled from a split stream, the server's arguments) and the input allowlist
- a second stream replacing the first
- handing a freed slot to the next visitor
- the heartbeat timeout
- the warm pool settling back afterwards

Layout: `src/pool.ts` (scheduler), `src/docker.ts` (containers, emulator backend and device setup),
`src/redroid.ts` (redroid backend), `src/grpc.ts` (emulator gRPC),
`src/gateway.ts` (per-session gateway), `src/scrcpy.ts` (scrcpy protocol and input allowlist),
`src/server.ts` (HTTP API). The proto in `proto/` comes from the upstream repo and AOSP `hardware/google/aemu`
(Apache 2.0). `scrcpy/` holds the scrcpy server from its
[release page](https://github.com/Genymobile/scrcpy/releases) (Apache 2.0), checked against its SHA-256 at build
time. To update it, replace the file and its checksum and set `SCRCPY_VERSION`/`SCRCPY_SERVER_PATH`: the server and
`client/scrcpyPlayer.ts` must speak the same protocol version.
