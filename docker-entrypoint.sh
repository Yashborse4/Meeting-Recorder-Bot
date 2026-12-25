#!/usr/bin/env bash
set -euo pipefail

# Clean up any stale Xvfb lock from previous container restarts
rm -f /tmp/.X99-lock /tmp/.X11-unix/X99

# Start virtual X11 display so Chromium extension tabCapture works headless on Linux servers
Xvfb "${DISPLAY:-:99}" -screen 0 1280x820x24 -ac +extension GLX +render -noreset >/tmp/xvfb.log 2>&1 &
XVFB_PID=$!

# Start virtual PulseAudio null sink so meeting tab audio captures without physical sound hardware
if command -v pulseaudio >/dev/null 2>&1; then
  pulseaudio --start --exit-idle-time=-1 --daemonize=yes --disallow-exit >/tmp/pulseaudio.log 2>&1 || true
  pactl load-module module-null-sink sink_name=virtual_speaker sink_properties=device.description=VirtualSpeaker >/dev/null 2>&1 || true
  pactl set-default-sink virtual_speaker >/dev/null 2>&1 || true
fi

# Give Xvfb a moment to initialize the socket
for _ in $(seq 1 20); do
  if [ -e "/tmp/.X11-unix/X${DISPLAY#:}" ]; then
    break
  fi
  sleep 0.2
done

cleanup() {
  kill "$XVFB_PID" 2>/dev/null || true
}
trap cleanup INT TERM EXIT

exec "$@"
