/**
 * backend/src/models/accountModel.js
 * Model managing Google Account detection, default-browser login, and Chromium profile sync
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const config = require('../config');
const {
  openInDefaultBrowser,
  getWindowsDefaultBrowser,
  classifyBrowser,
} = require('../utils/browserLauncher');

const BOT_PROFILE_DIR = config.BOT_PROFILE_DIR;
const GOOGLE_SIGNIN_URL = 'https://accounts.google.com/signin';

/**
 * Returns known system Chromium-based browser definitions with User Data Default profile paths
 * @returns {Array<{ id: string, name: string, profileDir: string, exeCandidates: string[] }>}
 */
function getSystemBrowserDefinitions() {
  const home = os.homedir();

  if (process.platform === 'darwin') {
    const appSupport = path.join(home, 'Library', 'Application Support');
    return [
      {
        id: 'chrome',
        name: 'Google Chrome',
        profileDir: path.join(appSupport, 'Google', 'Chrome', 'Default'),
        exeCandidates: [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          path.join(home, 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
        ],
      },
      {
        id: 'brave',
        name: 'Brave',
        profileDir: path.join(appSupport, 'BraveSoftware', 'Brave-Browser', 'Default'),
        exeCandidates: ['/Applications/Brave Browser.app/Contents/MacOS/Brave Browser'],
      },
      {
        id: 'edge',
        name: 'Microsoft Edge',
        profileDir: path.join(appSupport, 'Microsoft Edge', 'Default'),
        exeCandidates: ['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'],
      },
    ];
  }

  if (process.platform === 'linux') {
    const xdgConfig = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
    return [
      {
        id: 'chrome',
        name: 'Google Chrome',
        profileDir: path.join(xdgConfig, 'google-chrome', 'Default'),
        exeCandidates: ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable'],
      },
      {
        id: 'brave',
        name: 'Brave',
        profileDir: path.join(xdgConfig, 'BraveSoftware', 'Brave-Browser', 'Default'),
        exeCandidates: ['/usr/bin/brave-browser'],
      },
      {
        id: 'edge',
        name: 'Microsoft Edge',
        profileDir: path.join(xdgConfig, 'microsoft-edge', 'Default'),
        exeCandidates: ['/usr/bin/microsoft-edge'],
      },
    ];
  }

  const localAppData = process.env.LOCALAPPDATA || path.join(process.env.USERPROFILE || home, 'AppData', 'Local');
  const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
  const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';

  return [
    {
      id: 'brave',
      name: 'Brave',
      profileDir: path.join(localAppData, 'BraveSoftware', 'Brave-Browser', 'User Data', 'Default'),
      exeCandidates: [
        path.join(programFiles, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
        path.join(programFilesX86, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
        path.join(localAppData, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
      ],
    },
    {
      id: 'chrome',
      name: 'Google Chrome',
      profileDir: path.join(localAppData, 'Google', 'Chrome', 'User Data', 'Default'),
      exeCandidates: [
        path.join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        path.join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      ],
    },
    {
      id: 'edge',
      name: 'Microsoft Edge',
      profileDir: path.join(localAppData, 'Microsoft', 'Edge', 'User Data', 'Default'),
      exeCandidates: [
        path.join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        path.join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        path.join(localAppData, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      ],
    },
  ];
}

/**
 * Returns system browsers ordered with the OS default browser first (if Chromium-based)
 */
function getOrderedSystemBrowsers() {
  const defs = getSystemBrowserDefinitions();
  const defaultBrowser = getWindowsDefaultBrowser();
  if (!defaultBrowser) return defs;

  return [...defs].sort((a, b) => {
    if (a.id === defaultBrowser.id) return -1;
    if (b.id === defaultBrowser.id) return 1;
    return 0;
  });
}

/**
 * Detects the standard system Google Chrome User Data Default profile path
 */
function getSystemChromeDir() {
  const home = os.homedir();
  let candidates;
  if (process.platform === 'darwin') {
    candidates = [path.join(home, 'Library', 'Application Support', 'Google', 'Chrome', 'Default')];
  } else if (process.platform === 'linux') {
    const xdgConfig = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
    candidates = [
      path.join(xdgConfig, 'google-chrome', 'Default'),
      path.join(xdgConfig, 'chromium', 'Default'),
    ];
  } else {
    const localAppData = process.env.LOCALAPPDATA;
    const userProfile = process.env.USERPROFILE || home;
    candidates = [
      localAppData ? path.join(localAppData, 'Google', 'Chrome', 'User Data', 'Default') : null,
      userProfile ? path.join(userProfile, 'AppData', 'Local', 'Google', 'Chrome', 'User Data', 'Default') : null,
    ].filter(Boolean);
  }

  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return candidates[0] || '';
}

const SYSTEM_CHROME_DIR = getSystemChromeDir();

/**
 * Creates a typed Error with an HTTP statusCode and machine-readable code
 */
function createHttpError(message, statusCode = 500, code = 'ACCOUNT_ERROR') {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

/**
 * Checks whether an error code indicates a file is locked by another process
 */
function isLockError(err) {
  return Boolean(err && (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES'));
}

/**
 * Checks whether Chromium currently holds a lock on a user-data-dir profile
 * @param {string} profileDir
 * @returns {boolean}
 */
function isProfileLocked(profileDir) {
  if (!profileDir || !fs.existsSync(profileDir)) return false;

  // On Windows, Chromium holds an exclusive lock on "lockfile" inside user-data-dir
  const winLockFile = path.join(profileDir, 'lockfile');
  if (fs.existsSync(winLockFile)) {
    try {
      const fd = fs.openSync(winLockFile, 'r+');
      fs.closeSync(fd);
    } catch (err) {
      if (isLockError(err)) return true;
    }
  }

  // On Linux/macOS (or older Chromium), SingletonLock is created while running
  const singletonLock = path.join(profileDir, 'SingletonLock');
  if (fs.existsSync(singletonLock)) {
    try {
      const fd = fs.openSync(singletonLock, 'r+');
      fs.closeSync(fd);
    } catch (err) {
      if (isLockError(err)) return true;
    }
  }

  return false;
}

/**
 * Parses Chrome/Edge/Brave Preferences JSON to extract authenticated Google account details
 * @param {string} prefPath
 * @returns {object|null}
 */
function readAccountFromPreferences(prefPath) {
  if (!fs.existsSync(prefPath)) return null;
  try {
    const raw = fs.readFileSync(prefPath, 'utf-8');
    const data = JSON.parse(raw);

    // 1. Check account_info array (standard modern Chromium)
    if (Array.isArray(data.account_info) && data.account_info.length > 0) {
      const acc = data.account_info.find((entry) => entry && entry.email) || data.account_info[0];
      if (acc && (acc.email || acc.gaia || acc.account_id)) {
        return {
          email: acc.email || 'Unknown Email',
          name: acc.full_name || acc.given_name || 'Google User',
          avatar: acc.picture_url || acc.last_downloaded_image_url_with_size || null,
          gaia: acc.gaia || acc.account_id || null,
        };
      }
    }

    // 2. Fallback: check google.services.username
    if (data.google?.services?.username) {
      return {
        email: data.google.services.username,
        name: data.profile?.name || 'Google User',
        avatar: null,
      };
    }
  } catch {
    // Preferences file locked or temporarily unreadable
  }
  return null;
}

/**
 * Finds the best available signed-in account across system Chromium browsers (default first)
 * @param {string} [preferredBrowserId]
 * @returns {{ browser: object, account: object }|null}
 */
function findSystemBrowserAccount(preferredBrowserId) {
  let browsers = getOrderedSystemBrowsers();
  if (preferredBrowserId) {
    const target = preferredBrowserId.toLowerCase();
    browsers = browsers.filter((b) => b.id === target);
  }

  for (const browser of browsers) {
    const prefPath = path.join(browser.profileDir, 'Preferences');
    const account = readAccountFromPreferences(prefPath);
    if (account) {
      return { browser, account };
    }
  }
  return null;
}

/**
 * Returns connection status and identity for the active bot profile or host browsers
 * @returns {object}
 */
function getAccountStatus() {
  const defaultBrowser = getWindowsDefaultBrowser();
  const profileLocked = isProfileLocked(BOT_PROFILE_DIR);
  const botPref = path.join(BOT_PROFILE_DIR, 'Default', 'Preferences');
  const botAccount = readAccountFromPreferences(botPref);
  const botCookiesCandidates = [
    path.join(BOT_PROFILE_DIR, 'Default', 'Network', 'Cookies'),
    path.join(BOT_PROFILE_DIR, 'Default', 'Cookies'),
  ];
  const hasCookiesDb = botCookiesCandidates.some((p) => {
    try {
      return fs.existsSync(p) && fs.statSync(p).size > 0;
    } catch {
      return false;
    }
  });

  if (botAccount && hasCookiesDb) {
    return {
      connected: true,
      account: botAccount,
      source: 'bot_profile',
      profileLocked,
      hasCookiesDb,
      defaultBrowser: defaultBrowser ? { name: defaultBrowser.name, id: defaultBrowser.id, isChromium: defaultBrowser.isChromium } : null,
      message: `Connected as ${botAccount.email}`,
    };
  }

  if (botAccount && !hasCookiesDb) {
    return {
      connected: false,
      needsRelogin: true,
      account: botAccount,
      source: 'bot_profile',
      profileLocked,
      hasCookiesDb,
      defaultBrowser: defaultBrowser ? { name: defaultBrowser.name, id: defaultBrowser.id, isChromium: defaultBrowser.isChromium } : null,
      message: `Account metadata found (${botAccount.email}), but session cookies are missing. Click "Log In" to sign in directly with the bot browser.`,
    };
  }

  // Check if default browser, Chrome, Edge, or Brave has an account for quick import
  const detected = findSystemBrowserAccount();
  if (detected) {
    return {
      connected: false,
      hasSystemAccount: true,
      systemAccount: detected.account,
      sourceBrowser: detected.browser.name,
      sourceBrowserId: detected.browser.id,
      profileLocked,
      defaultBrowser: defaultBrowser ? { name: defaultBrowser.name, id: defaultBrowser.id, isChromium: defaultBrowser.isChromium } : null,
      message: `Detected ${detected.browser.name} account: ${detected.account.email}. Click "Quick Import" or "Log In".`,
    };
  }

  return {
    connected: false,
    hasSystemAccount: false,
    profileLocked,
    defaultBrowser: defaultBrowser ? { name: defaultBrowser.name, id: defaultBrowser.id, isChromium: defaultBrowser.isChromium } : null,
    message: 'No Google account connected. Running in Guest mode.',
  };
}

let activeLoginProcess = null;
let activeLoginBrowserName = null;

/**
 * Checks if our tracked login browser process is still running
 */
function isActiveLoginProcessRunning() {
  return Boolean(
    activeLoginProcess &&
    activeLoginProcess.exitCode === null &&
    !activeLoginProcess.killed
  );
}

/**
 * Finds the exact browser executable the recording bot uses so Google login cookies
 * are encrypted and decrypted by the same binary (DPAPI / App-Bound Encryption safe).
 * Falls back to the default Chromium browser, then Chrome/Edge/Brave if config returns none.
 * @returns {{ executablePath: string, name: string, isDefault: boolean, matchesBot: boolean }|null}
 */
function findLoginBrowserExecutable() {
  const defaultBrowser = getWindowsDefaultBrowser();
  const botExe = config.getExecutablePath();
  if (botExe && fs.existsSync(botExe)) {
    const meta = classifyBrowser('', botExe);
    return {
      executablePath: botExe,
      name: meta.name,
      isDefault: Boolean(defaultBrowser && defaultBrowser.id === meta.id),
      matchesBot: true,
    };
  }

  if (defaultBrowser && defaultBrowser.isChromium && defaultBrowser.executablePath && fs.existsSync(defaultBrowser.executablePath)) {
    return {
      executablePath: defaultBrowser.executablePath,
      name: defaultBrowser.name,
      isDefault: true,
      matchesBot: false,
    };
  }

  for (const browser of getOrderedSystemBrowsers()) {
    for (const exe of browser.exeCandidates) {
      if (exe && fs.existsSync(exe)) {
        return {
          executablePath: exe,
          name: browser.name,
          isDefault: Boolean(defaultBrowser && defaultBrowser.id === browser.id),
          matchesBot: false,
        };
      }
    }
  }

  return null;
}

/**
 * Launches a login window for Google Sign-In.
 * - If options.mode === 'default_browser' (or default browser is non-Chromium like Firefox),
 *   opens Google Sign-In in the user's OS default browser.
 * - Otherwise launches the user's default Chromium browser (e.g. Brave, Chrome, Edge) with
 *   BOT_PROFILE_DIR so Google Sign-In, 2FA, and Workspace SSO work and persist for the bot.
 * @param {{ mode?: string, useDefaultBrowser?: boolean }} [options]
 * @returns {Promise<object>}
 */
async function launchLoginWindow(options = {}) {
  const defaultBrowser = getWindowsDefaultBrowser();
  const forceDefaultBrowser =
    options.mode === 'default_browser' || options.useDefaultBrowser === true;

  // Explicit default-browser mode, or non-Chromium default browser (e.g. Firefox)
  if (forceDefaultBrowser || (defaultBrowser && !defaultBrowser.isChromium && options.mode !== 'bot_profile')) {
    const launched = openInDefaultBrowser(GOOGLE_SIGNIN_URL);
    return {
      ok: true,
      mode: 'default_browser',
      browser: launched.browser,
      isDefaultBrowser: true,
      message: `Opened Google Sign-In in your default browser (${launched.browser}). Note: to save a session directly for the recording bot, sign in using a Chromium browser profile or run Quick Import after closing your browser.`,
    };
  }

  if (isActiveLoginProcessRunning()) {
    return {
      ok: true,
      alreadyOpen: true,
      mode: 'bot_profile',
      browser: activeLoginBrowserName || 'Browser',
      message: `Login browser window (${activeLoginBrowserName || 'Browser'}) is already open.`,
    };
  }

  if (!fs.existsSync(BOT_PROFILE_DIR)) {
    fs.mkdirSync(BOT_PROFILE_DIR, { recursive: true });
  }

  // Detect if another process (e.g. running Meet bot or stray browser) holds the profile lock
  if (isProfileLocked(BOT_PROFILE_DIR)) {
    throw createHttpError(
      'The bot browser profile is currently in use (locked). Please stop any active recording or close the existing bot browser window, then try logging in again.',
      409,
      'PROFILE_LOCKED'
    );
  }

  const chosen = findLoginBrowserExecutable();
  if (!chosen) {
    // Last resort: open in default OS browser so user isn't completely blocked
    const launched = openInDefaultBrowser(GOOGLE_SIGNIN_URL);
    return {
      ok: true,
      mode: 'default_browser',
      browser: launched.browser,
      isDefaultBrowser: true,
      message: `No Chromium browser executable found; opened Google Sign-In in your default browser (${launched.browser}).`,
    };
  }

  console.log(`[AccountModel] Launching login browser (${chosen.name}): ${chosen.executablePath}`);

  return new Promise((resolve, reject) => {
    let settled = false;
    let child;

    try {
      child = spawn(
        chosen.executablePath,
        [
          `--user-data-dir=${BOT_PROFILE_DIR}`,
          '--no-first-run',
          '--no-default-browser-check',
          GOOGLE_SIGNIN_URL,
        ],
        {
          detached: true,
          stdio: 'ignore',
        }
      );
    } catch (err) {
      activeLoginProcess = null;
      activeLoginBrowserName = null;
      console.error('[AccountModel] Failed to spawn login browser:', err.message);
      return reject(createHttpError(`Failed to launch ${chosen.name}: ${err.message}`, 500, 'SPAWN_FAILED'));
    }

    activeLoginProcess = child;
    activeLoginBrowserName = chosen.name;

    child.once('error', (err) => {
      activeLoginProcess = null;
      activeLoginBrowserName = null;
      console.error('[AccountModel] Login browser error:', err.message);
      if (!settled) {
        settled = true;
        reject(createHttpError(`Could not launch ${chosen.name}: ${err.message}`, 500, 'SPAWN_ERROR'));
      }
    });

    child.once('exit', (code) => {
      activeLoginProcess = null;
      activeLoginBrowserName = null;
      console.log(`[AccountModel] Login browser (${chosen.name}) exited with code ${code}.`);
    });

    // Wait briefly so immediate spawn failures (ENOENT, EACCES) are reported accurately
    setTimeout(() => {
      if (settled) return;
      settled = true;
      child.unref();
      resolve({
        ok: true,
        mode: 'bot_profile',
        browser: chosen.name,
        isDefaultBrowser: chosen.isDefault,
        message: `${chosen.name} opened for Google Sign-In. Sign in normally, then close that window to save your session.`,
      });
    }, 200);
  });
}

/**
 * Safely copies a single file, reporting lock errors distinctly
 */
function copyFileSafe(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

/**
 * Copies authenticated session tokens and cookies from a host Chromium browser profile into bot_profile.
 * Detects and accurately reports locked cookie/profile files instead of silently pretending success.
 * @param {{ browser?: string }} [options]
 * @returns {object} Updated account status with import summary
 */
function importFromSystemChrome(options = {}) {
  if (isProfileLocked(BOT_PROFILE_DIR)) {
    throw createHttpError(
      'Cannot import while the bot browser profile is in use. Please stop any active recording or close the bot login window first.',
      409,
      'BOT_PROFILE_LOCKED'
    );
  }

  // Pick the preferred browser with an existing signed-in account, or fallback to Chrome dir
  let sourceBrowserName = 'Google Chrome';
  let sourceDir = SYSTEM_CHROME_DIR;

  const detected = findSystemBrowserAccount(options.browser);
  if (detected) {
    sourceBrowserName = detected.browser.name;
    sourceDir = detected.browser.profileDir;
  } else if (options.browser) {
    const match = getSystemBrowserDefinitions().find((b) => b.id === options.browser.toLowerCase());
    if (match) {
      sourceBrowserName = match.name;
      sourceDir = match.profileDir;
    }
  }

  if (!sourceDir || !fs.existsSync(sourceDir)) {
    throw createHttpError(
      `No compatible browser profile found to import from (checked Brave, Google Chrome, and Microsoft Edge).`,
      404,
      'PROFILE_NOT_FOUND'
    );
  }

  console.log(`[AccountModel] Importing Google login from ${sourceBrowserName} (${sourceDir})...`);

  const botDefault = path.join(BOT_PROFILE_DIR, 'Default');
  fs.mkdirSync(botDefault, { recursive: true });

  const fileTargets = [
    { rel: 'Preferences', critical: true },
    { rel: 'Secure Preferences', critical: false },
    { rel: 'Cookies', critical: true },
    { rel: path.join('Network', 'Cookies'), critical: true },
    { rel: 'Login Data', critical: false },
    { rel: 'Web Data', critical: false },
  ];

  const copied = [];
  const lockedFiles = [];
  const failed = [];

  for (const { rel, critical } of fileTargets) {
    const src = path.join(sourceDir, rel);
    const dest = path.join(botDefault, rel);
    if (!fs.existsSync(src)) continue;

    try {
      copyFileSafe(src, dest);
      copied.push(rel);
    } catch (err) {
      const entry = { file: rel, code: err.code || 'ERROR', message: err.message, critical };
      if (isLockError(err)) {
        lockedFiles.push(entry);
      } else {
        failed.push(entry);
      }
      console.warn(`[AccountModel] Could not copy ${rel} from ${sourceBrowserName}: ${err.message}`);
    }
  }

  // If critical cookie files are locked, fail loudly with an accurate, actionable message
  const lockedCritical = lockedFiles.filter((f) => f.critical && f.file !== 'Preferences');
  if (lockedCritical.length > 0 || lockedFiles.some((f) => /cookies/i.test(f.file))) {
    const names = lockedFiles.map((f) => f.file).join(', ');
    throw createHttpError(
      `${sourceBrowserName} is currently running and locking your session files (${names}). Please close all ${sourceBrowserName} windows completely and click Quick Import again.`,
      409,
      'SOURCE_BROWSER_LOCKED'
    );
  }

  if (copied.length === 0) {
    const detail = failed.length > 0 ? failed.map((f) => `${f.file}: ${f.message}`).join('; ') : 'No session files found.';
    throw createHttpError(
      `Failed to import session from ${sourceBrowserName}. ${detail}`,
      500,
      'IMPORT_EMPTY'
    );
  }

  // Copy Local State (contains os_crypt key needed to decrypt Cookies) from User Data root
  const sourceLocalState = path.join(path.dirname(sourceDir), 'Local State');
  const destLocalState = path.join(BOT_PROFILE_DIR, 'Local State');
  if (fs.existsSync(sourceLocalState)) {
    try {
      copyFileSafe(sourceLocalState, destLocalState);
      copied.push('Local State');
    } catch (err) {
      console.warn(`[AccountModel] Could not copy Local State from ${sourceBrowserName}: ${err.message}`);
    }
  }

  // Warn when importing from a different Chromium browser than the bot executable
  const botExe = config.getExecutablePath() || '';
  const botMeta = classifyBrowser('', botExe);
  const sourceMeta = classifyBrowser(sourceBrowserName, sourceDir);
  const crossBrowserImport = botMeta.id !== 'other' && sourceMeta.id !== botMeta.id;

  const updatedStatus = getAccountStatus();
  if (!updatedStatus.connected) {
    throw createHttpError(
      `Imported files from ${sourceBrowserName}, but no valid signed-in Google session was detected in the profile. Try "Log In" directly instead.`,
      422,
      'ACCOUNT_NOT_DETECTED'
    );
  }

  console.log(`[AccountModel] Import from ${sourceBrowserName} succeeded. Copied: ${copied.join(', ')}`);
  return {
    ...updatedStatus,
    importedFrom: sourceBrowserName,
    copiedFiles: copied,
    ...(crossBrowserImport
      ? {
          warning: `Cookies were imported from ${sourceBrowserName}, but the bot runs ${botMeta.name}. On Windows, App-Bound Encryption may prevent ${botMeta.name} from decrypting them. If Google Meet still asks you to sign in, use "Log In" directly.`,
        }
      : {}),
  };
}

/**
 * Wipes bot profile authentication tokens and preferences
 * @returns {object} Updated account status
 */
function logoutAccount() {
  if (isProfileLocked(BOT_PROFILE_DIR)) {
    throw createHttpError(
      'Cannot disconnect while the bot browser profile is in use. Please stop any active recording or close the login window first.',
      409,
      'PROFILE_LOCKED'
    );
  }

  console.log('[AccountModel] Logging out and clearing bot profile credentials...');
  const botDefault = path.join(BOT_PROFILE_DIR, 'Default');
  if (fs.existsSync(botDefault)) {
    const filesToRemove = ['Preferences', 'Secure Preferences', 'Cookies', 'Network', 'Login Data', 'Web Data'];
    for (const item of filesToRemove) {
      const p = path.join(botDefault, item);
      try {
        if (fs.existsSync(p)) {
          if (fs.statSync(p).isDirectory()) {
            fs.rmSync(p, { recursive: true, force: true });
          } else {
            fs.unlinkSync(p);
          }
        }
      } catch (e) {
        console.warn(`[AccountModel] Could not remove ${item}:`, e.message);
      }
    }
  }
  return getAccountStatus();
}

module.exports = {
  BOT_PROFILE_DIR,
  SYSTEM_CHROME_DIR,
  getAccountStatus,
  getSystemBrowserDefinitions,
  findLoginBrowserExecutable,
  isProfileLocked,
  launchLoginWindow,
  importFromSystemChrome,
  logoutAccount,
};
