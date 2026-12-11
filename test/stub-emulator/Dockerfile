# Built FROM the orchestrator image to reuse its node_modules and protos.
FROM emulator-orchestrator
COPY server.ts /app/stub.ts
COPY --chmod=755 adb /android/sdk/platform-tools/adb
CMD ["node", "/app/stub.ts"]
