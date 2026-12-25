# MeetRecord Pro

Automated multi-platform meeting recording bot, Chrome extension, scheduler, post-processor, and Apple Dark Glass web dashboard.

Supports **Google Meet**, **Google Classroom** (auto-resolves embedded Meet links), **Microsoft Teams**, **Zoom Web Client**, and **Cisco Webex** on **Windows**, **macOS**, **Linux**, and **Docker**.

---

## Architecture

```text
Meeting-Recorder-Bot/
├── TrayApp.cs                      # Windows system tray app (Apple dark glass menu, Win11 DWM rounded corners)
├── installer/MeetRecorderSetup.iss # Inno Setup 6 Windows installer (bundles FFmpeg + FFprobe)
├── Dockerfile                      # Production Linux server image (Node 20 + Chromium + Xvfb + PulseAudio + FFmpeg)
├── docker-compose.yml              # One-command container deployment with persistent /data volume
├── docker-entrypoint.sh            # Starts Xvfb + virtual PulseAudio sink before Node server
└── Record Bot/
    ├── src/                        # Chrome Extension (TypeScript + Webpack, tabCapture + transcript scraper + ACK handshake)
    └── backend/
        ├── public/                 # Apple Dark Glass dashboard + borderless Full Screen Live Viewer
        ├── src/
        │   ├── config.js           # Cross-platform paths (Win/macOS/Linux/Docker env vars) & Chrome flags
        │   ├── server.js           # Express API + static dashboard + scheduler boot + rotating logger
        │   ├── controllers/        # REST API controllers (account, recordings, timetable, settings, startup, logs)
        │   ├── models/             # Persistent JSON models (account, settings, timetable, recordings, startup)
        │   ├── services/
        │   │   ├── meetBot.js      # High-level bot orchestrator + crash recovery + auto-leave watcher
        │   │   ├── meetBot/        # Modular helpers (constants, pageActions, classroomResolver)
        │   │   ├── browserService.js   # Persistent profile, stale lock cleanup, stealth & background mode
        │   │   ├── platformAdapter.js  # Selectors & state phrases for Meet/Classroom/Teams/Zoom/Webex
        │   │   ├── schedulerService.js # Adaptive low-resource daemon (6m prep, 2m pre-join, 15m late catch-up)
        │   │   ├── postProcessService.js # Bundled FFmpeg/FFprobe, GPU HEVC auto-detect, merge, audio health check
        │   │   └── storageService.js   # Safe "<Class Name> - <YYYY-MM-DD>" naming & collision handling
        │   └── utils/
        │       ├── browserLauncher.js  # Cross-platform default browser launcher
        │       ├── logger.js           # 5 MB rotating app.log / error.log + uncaught exception capture
        │       └── notifier.js         # Native OS notifications (Toast / osascript / notify-send)
        └── tests/                  # Node.js built-in test runner suite
```

---

## Key Features

- **Autonomous Multi-Platform Joining**
  - Handles **Google Meet**, **Google Classroom**, **Microsoft Teams**, **Zoom Web Client** (`/j/` and `/wc/<id>/join` normalized), and **Cisco Webex**.
  - Same browser executable used for login and bot automation (prevents Windows DPAPI / App-Bound cookie decryption failures).
  - Separates `AUTH_REQUIRED`, `DENIED`, `WAITING_TO_START` (auto-reloads every 30s), `WAITING_FOR_HOST`, and `ENDED` (`meet.google.com/home`, `"You left the meeting"`).
  - Never clicks *Use Companion mode*, *Present*, *Other ways to join*, or *Gemini Start*; uses Google Meet's `c` shortcut to avoid opening the floating captions popover.
- **Privacy-First Permissions & Background Mode**
  - Mic & camera permissions are **only** granted when explicitly enabled in Settings (`muteMicOnJoin: false` / `turnOffCameraOnJoin: false`).
  - Launches Chrome **off-screen** (`runBrowserInBackground: true`) with anti-throttling flags; automatically restores the window onto the screen on `AUTH_REQUIRED` or when clicking **Open Window** in Live View.
- **Verified Recording Handshake & Crash Recovery**
  - Debounced `START_RECORDING_BOT` → `START_RECORDING_BOT_ACK` handshake with 3× retry before marking a session active.
  - On tab crash / browser disconnect / network drop: flushes & saves Part 1, waits **5 seconds**, and automatically restarts **Part 2** (separate file).
  - Default **5 retry attempts**; stays in the meeting past 60 minutes if **> 3 participants** remain.
- **Adaptive Low-Resource Scheduler**
  - Prepares **6 minutes before** start (verifies browser + account readiness).
  - Joins the waiting room **2 minutes before** start.
  - Late-wake catch-up within **15 minutes after** start (handles laptop sleep/hibernate).
  - Sleeps up to **5 minutes** when idle (wakes immediately on any timetable edit).
- **Clean Atomic File Naming & FFmpeg Post-Processing**
  - Saves files as **`<Class Name> - <YYYY-MM-DD>.<ext>`** (IST date, `(Part 2)` for crash segments, `(2)` on same-day collisions, safe across Windows/macOS/Linux).
  - Auto-detects bundled `ffmpeg`/`ffprobe` first, then system `PATH`.
  - Hardware HEVC encoder auto-detection (`hevc_nvenc` → `hevc_qsv` → `hevc_amf`, falling back to CPU `libx265` CRF 24, BT.709, `hvc1`, AAC 128k, `+faststart`).
  - Validates every output with `ffprobe` before optionally deleting the source `.webm`.
  - Low disk space guard (`< 1 GB` warning) and lossless segment merge (`POST /api/recordings/merge`).
- **Live Viewer & Rotating Logs**
  - Borderless **Full Screen (`F` / double-click / `Esc`)** live preview with remote Mic, Camera, Captions, Open Window, **Stop & Save (Leave vs. Stay)**, and **Start New Recording**.
  - Rotating 5 MB logs (`app.log` + `error.log`) with 3 backups in `<DATA_DIR>/logs/`.

---

## Quick Start

### Windows (Installer)
1. Run `release/MeetRecordPro-Setup-v1.2.6.exe` (includes bundled `ffmpeg.exe` & `ffprobe.exe`).
2. Launch **MeetRecord Pro** from the Start Menu or system tray.
3. Wait 5 seconds (or open **Settings**) to sign in once via **Google Chrome**.

### Local Development (Windows / macOS / Linux)
```bash
# 1. Install dependencies & build Chrome extension
npm --prefix "Record Bot" install
npm --prefix "Record Bot" run build
npm --prefix "Record Bot/backend" install

# 2. Run unit tests
npm --prefix "Record Bot" test

# 3. Start dashboard + scheduler daemon
npm --prefix "Record Bot" run dashboard
```
Dashboard: `http://localhost:3000`

### Docker (Linux Server)
```bash
docker compose up -d --build
```
Check health & logs:
```bash
docker compose ps
docker compose logs -f
```
All persistent data (Google profile, recordings, timetable, settings, logs) is stored inside the `meetrecord_data` volume mounted at `/data`.

> **Tip:** `docker-compose.yml` sets `shm_size: "2gb"` — keep this so Chromium tabs do not crash under Linux container `/dev/shm` limits.

---

## Standard Data & Log Locations

| Platform | Data Directory (`DATA_DIR`) | Logs |
|---|---|---|
| Windows (installed) | `%LOCALAPPDATA%\MeetRecordPro` | `%LOCALAPPDATA%\MeetRecordPro\logs` |
| macOS (installed) | `~/Library/Application Support/MeetRecordPro` | `~/Library/Application Support/MeetRecordPro/logs` |
| Linux (installed) | `$XDG_DATA_HOME/meetrecordpro` (`~/.local/share/meetrecordpro`) | `~/.local/share/meetrecordpro/logs` |
| Docker | `/data` (overridable via `DATA_DIR`) | `/data/logs` |
| Dev mode | `Record Bot/backend` | `Record Bot/backend/logs` |

---

## Environment Variables

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | HTTP dashboard & API port |
| `TZ` | `Asia/Kolkata` | Timezone for scheduled classes and filename dates |
| `DATA_DIR` | Platform default | Overrides root directory for profile, settings, timetable, and logs |
| `CHROME_PATH` | Auto-detected | Overrides Chromium/Chrome executable path |
| `DISPLAY` | `:99` (Docker) | X11 display used by Chromium under Xvfb |

---

## Key API Endpoints

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/status` | Scheduler mode (`idle`/`preparing`/`recording`/`in_meeting`/`compressing`), next class, IST time |
| `POST` | `/api/record/start` | Start an instant recording session |
| `POST` | `/api/record/resume` | Start a new recording segment inside an open meeting tab |
| `POST` | `/api/record/stop` | Stop & save recording (`{ "leaveMeeting": true \| false }`) |
| `GET` | `/api/recordings` | List completed recordings, transcripts, subtitles, attendance, and metadata |
| `POST` | `/api/recordings/merge` | Losslessly concatenate multiple segments (`{ "files": [...], "outputFilename": "..." }`) |
| `GET` | `/api/logs?type=app\|error&lines=150` | Fetch recent rotating log lines |
| `GET` | `/api/account` | Check Google account connection & cookie DB status |
| `POST` | `/api/account/login` | Open the matching browser binary for Google Sign-In |

---

## Verification

```bash
npm --prefix "Record Bot" test
```
Runs the built-in Node test suite covering multi-platform URL adapters, webhooks, extractive summaries, ICS calendar parsing, FFmpeg post-processing, filename sanitization/collision handling, and recording listing safety.
