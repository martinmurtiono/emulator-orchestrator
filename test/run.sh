#!/bin/sh
# Runs the orchestrator against stub phones (test/stub-phone, driven by test/fake-adb.mjs) on a throwaway
# network, then test/e2e.ts. Needs only Docker: no binder or redroid. Usage: sh test/run.sh
set -eu
cd "$(dirname "$0")/.."
NET=emulator-test-net
NAME=emulator-orchestrator-test

cleanup() {
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  docker ps -aq --filter label=emulator-orchestrator.slot --filter network="$NET" | xargs -r docker rm -f >/dev/null
  docker network rm "$NET" >/dev/null 2>&1 || true
}
trap cleanup EXIT
cleanup

docker build -q -t emulator-orchestrator . >/dev/null
docker build -q -t emulator-orchestrator-stub test/stub-phone >/dev/null
docker network create "$NET" >/dev/null

docker run -d --name "$NAME" --network "$NET" \
  -v /var/run/docker.sock:/var/run/docker.sock -v "$PWD/test/fake-adb.mjs:/test/fake-adb.mjs:ro" \
  -e ADB_PATH=/test/fake-adb.mjs -e CHECK_BINDER=false \
  -e EMULATOR_IMAGE=emulator-orchestrator-stub -e EMULATOR_NETWORK="$NET" -e EMULATOR_NAME_PREFIX=emu-test-slot- \
  -e MAX_EMULATORS=2 -e WARM_POOL_SIZE=1 -e MAX_QUEUE_LENGTH=1 -e TRUSTED_PROXY_HOPS=1 \
  -e HEARTBEAT_TIMEOUT_SECONDS=8 -e SESSION_MAX_SECONDS=120 \
  emulator-orchestrator >/dev/null

status=0
docker run --rm --network "$NET" -e ORCHESTRATOR_URL="http://$NAME:8080" \
  -v "$PWD/test/e2e.ts:/app/e2e.ts:ro" emulator-orchestrator node /app/e2e.ts || status=$?

if [ "$status" -ne 0 ]; then
  echo "--- orchestrator logs"
  docker logs "$NAME" 2>&1 | tail -60
fi
exit "$status"
