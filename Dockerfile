# syntax=docker/dockerfile:1
# MeetRecord Pro — Production Linux Server Dockerfile
# Runs Chromium (via Xvfb + virtual PulseAudio sink) so Chrome extension
# tabCapture video+audio recording works reliably on headless Linux servers.

FROM node:20-bookworm-slim AS extension-builder
WORKDIR /build
COPY ["Record Bot/package.json", "Record Bot/package-lock.json", "./"]
RUN npm ci
COPY ["Record Bot/tsconfig.json", "Record Bot/webpack.config.js", "Record Bot/manifest.json", "./"]
COPY ["Record Bot/popup.html", "Record Bot/popup.css", "Record Bot/offscreen.html", "Record Bot/micsetup.html", "./"]
COPY ["Record Bot/src", "./src"]
COPY ["Record Bot/icons", "./icons"]
RUN npm run build

FROM node:20-bookworm-slim AS runtime

ENV DEBIAN_FRONTEND=noninteractive \
    NODE_ENV=production \
    PORT=3000 \
    DISPLAY=:99 \
    TZ=Asia/Kolkata \
    DATA_DIR=/data \
    CHROME_PATH=/usr/bin/chromium \
    PUPPETEER_SKIP_DOWNLOAD=true \
    PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium

# Install Chromium, Xvfb virtual display, PulseAudio virtual sink, FFmpeg, and fonts
RUN apt-get update && apt-get install -y --no-install-recommends \
      chromium \
      ffmpeg \
      xvfb \
      pulseaudio \
      dbus-x11 \
      libnss3 \
      libatk-bridge2.0-0 \
      libcups2 \
      libdrm2 \
      libxkbcommon0 \
      libxcomposite1 \
      libxdamage1 \
      libxfixes3 \
      libxrandr2 \
      libgbm1 \
      libasound2 \
      fonts-liberation \
      fonts-noto-color-emoji \
      ca-certificates \
      curl \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Copy backend manifest & install production dependencies only
COPY ["Record Bot/backend/package.json", "Record Bot/backend/package-lock.json", "./Record Bot/backend/"]
RUN npm --prefix "./Record Bot/backend" ci --omit=dev

# Copy backend source, dashboard UI, and built Chrome extension
COPY ["Record Bot/backend/src", "./Record Bot/backend/src"]
COPY ["Record Bot/backend/public", "./Record Bot/backend/public"]
COPY ["Record Bot/manifest.json", "Record Bot/package.json", "./Record Bot/"]
COPY --from=extension-builder /build/dist "./Record Bot/dist"

# Entrypoint script that boots Xvfb + virtual PulseAudio sink before starting Node
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh \
    && mkdir -p /data/bot_profile /data/recordings /data/logs

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD curl -fsS http://127.0.0.1:3000/api/status > /dev/null || exit 1

ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
CMD ["node", "Record Bot/backend/src/server.js", "--startup"]
