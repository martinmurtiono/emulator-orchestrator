# A stand-in for a redroid phone in tests (see server.ts). Started by the orchestrator like a real phone, so the
# redroid boot parameters arrive as arguments and are ignored.
FROM node:24-slim
RUN mkdir -p /data/local/tmp
COPY server.ts /stub.ts
ENTRYPOINT ["node", "/stub.ts"]
