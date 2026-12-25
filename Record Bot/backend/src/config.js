/**
 * backend/src/config.js
 * Central configuration module for paths, Chrome flags, and extension metadata
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT_DIR = path.resolve(__dirname, '..');
const EXTENSION_ROOT = path.resolve(ROOT_DIR, '..');

function isInsideProgramFiles(dirPath) {
  return /[\\/]Program Files( \(x86\))?[\\/]/i.test(String(dirPath || ''));
}

function isInsideSystemInstallDir(dirPath) {
  const p = String(dirPath || '');
  if (isInsideProgramFiles(p)) return true;
  if (process.platform === 'darwin' && /^\/Applications\//i.test(p)) return true;
  if (process.platform === 'linux' && /^\/(?:usr|opt)\//i.test(p)) return true;
  return false;
}

function resolveDataDir() {
  if (process.env.DATA_DIR && process.env.DATA_DIR.trim()) {
    const customDir = path.resolve(process.env.DATA_DIR.trim());
    try {
      if (!fs.existsSync(customDir)) {
        fs.mkdirSync(customDir, { recursive: true });
      }
    } catch {}
    return customDir;
  }
  if (isInsideSystemInstallDir(ROOT_DIR)) {
    let userDataDir;
    if (process.platform === 'win32') {
      const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
      userDataDir = path.join(localAppData, 'MeetRecordPro');
    } else if (process.platform === 'darwin') {
      userDataDir = path.join(os.homedir(), 'Library', 'Application Support', 'MeetRecordPro');
    } else {
      const xdgData = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
      userDataDir = path.join(xdgData, 'meetrecordpro');
    }
    try {
      if (!fs.existsSync(userDataDir)) {
        fs.mkdirSync(userDataDir, { recursive: true });
      }
    } catch {}
    return userDataDir;
  }
  return ROOT_DIR;
}

const DATA_DIR = resolveDataDir();
const TIMETABLE_FILE = path.resolve(DATA_DIR, 'timetable.json');
const SUBJECTS_FILE = path.resolve(DATA_DIR, 'subjects.json');
const SETTINGS_FILE = path.resolve(DATA_DIR, 'settings.json');
const BOT_PROFILE_DIR = path.resolve(DATA_DIR, 'bot_profile');
const DEFAULT_RECORDINGS_DIR = path.join(os.homedir(), 'Downloads', 'MeetRecord Pro');
const EXTENSION_PATH = path.resolve(EXTENSION_ROOT, 'dist');
const EXTENSION_ID = 'mplkadfplilndegehopgdojhlpddgdfl';
const DEFAULT_BOT_NAME = 'Meeting Recorder Bot';

/**
 * Resolves the active recording download directory based on settings
 */
function getDownloadDir() {
  try {
    const { getSettings } = require('./models/settingsModel');
    const settings = getSettings();
    if (settings && settings.storagePath && !isInsideProgramFiles(settings.storagePath)) {
      if (!fs.existsSync(settings.storagePath)) {
        fs.mkdirSync(settings.storagePath, { recursive: true });
      }
      return settings.storagePath;
    }
  } catch {}
  if (!fs.existsSync(DEFAULT_RECORDINGS_DIR)) {
    fs.mkdirSync(DEFAULT_RECORDINGS_DIR, { recursive: true });
  }
  return DEFAULT_RECORDINGS_DIR;
}

/**
 * Detects Chrome for Testing or installed Chrome / Chromium executable
 */
function getExecutablePath() {
  if (process.env.CHROME_PATH && fs.existsSync(process.env.CHROME_PATH)) {
    return process.env.CHROME_PATH;
  }
  const localAppData = process.env.LOCALAPPDATA;
  const standardPaths =
    process.platform === 'win32'
      ? [
          'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
          localAppData ? path.join(localAppData, 'Google\\Chrome\\Application\\chrome.exe') : null,
          'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
          'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        ].filter(Boolean)
      : process.platform === 'darwin'
        ? [
            '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
            '/Applications/Chromium.app/Contents/MacOS/Chromium',
            '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
            '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
            path.join(os.homedir(), 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
          ]
        : [
            '/usr/bin/google-chrome',
            '/usr/bin/google-chrome-stable',
            '/usr/bin/chromium',
            '/usr/bin/chromium-browser',
            '/snap/bin/chromium',
            '/usr/bin/microsoft-edge',
            '/usr/bin/brave-browser',
          ];

  try {
    const { getSettings } = require('./models/settingsModel');
    const settings = getSettings();
    if (settings && settings.browserEngine === 'system_chrome') {
      for (const p of standardPaths) {
        if (fs.existsSync(p)) return p;
      }
    }
  } catch {}

  // Check locally bundled Chrome for Testing under backend/chrome
  const chromeDir = path.resolve(ROOT_DIR, 'chrome');
  if (fs.existsSync(chromeDir)) {
    try {
      const dirs = fs.readdirSync(chromeDir);
      const bundledCandidates =
        process.platform === 'win32'
          ? [['chrome-win64', 'chrome.exe']]
          : process.platform === 'darwin'
            ? [
                ['chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'],
                ['chrome-mac-x64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'],
              ]
            : [['chrome-linux64', 'chrome']];
      for (const d of dirs) {
        for (const parts of bundledCandidates) {
          const candidate = path.join(chromeDir, d, ...parts);
          if (fs.existsSync(candidate)) {
            return candidate;
          }
        }
      }
    } catch {}
  }

  // Fallback: check standard paths
  for (const p of standardPaths) {
    if (fs.existsSync(p)) return p;
  }
  return undefined;
}

/**
 * Chromium command-line flags required for hands-free tab capture without user prompts
 */
function getChromeArgs(extPath = EXTENSION_PATH, extId = EXTENSION_ID) {
  return [
    `--disable-extensions-except=${extPath}`,
    `--load-extension=${extPath}`,
    `--allowlisted-extension-id=${extId}`,
    `--whitelisted-extension-id=${extId}`,
    '--enable-features=MediaRouter',
    '--autoplay-policy=no-user-gesture-required',
    '--enable-usermedia-screen-capturing',
    '--auto-select-desktop-capture-source=Entire screen',
    '--force-color-profile=srgb',
    ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-setuid-sandbox'] : []),
    '--disable-dev-shm-usage',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--no-first-run',
    '--no-default-browser-check',
  ];
}

module.exports = {
  ROOT_DIR,
  DATA_DIR,
  EXTENSION_ROOT,
  EXTENSION_ID,
  EXTENSION_PATH,
  BOT_PROFILE_DIR,
  DEFAULT_RECORDINGS_DIR,
  TIMETABLE_FILE,
  SUBJECTS_FILE,
  SETTINGS_FILE,
  isInsideProgramFiles,
  DEFAULT_BOT_NAME,
  getDownloadDir,
  getExecutablePath,
  getChromeArgs,
};
