FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production

# adb for the redroid backend, which reaches each phone's adbd over the network (the emulator images bring their own).
RUN apt-get update && apt-get install -y --no-install-recommends adb && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-fund --no-audit

COPY proto ./proto
COPY src ./src
# scrcpy's server, from https://github.com/Genymobile/scrcpy/releases (pushed onto each emulator).
COPY scrcpy ./scrcpy
RUN cd scrcpy && sha256sum -c SHA256SUMS.txt

# Runs as root: it needs the mounted Docker socket to start and stop emulator containers.
EXPOSE 8080
CMD ["node", "src/index.ts"]
