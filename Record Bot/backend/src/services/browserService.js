/**
 * backend/src/services/browserService.js
 * Service managing Chromium browser lifecycle, flags, persistent profile, and CDP behaviors
 */

const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer');
const config = require('../config');
const { getSettings } = require('../models/settingsModel');

const STALE_LOCK_FILES = ['SingletonLock', 'SingletonCookie', 'SingletonSocket'];

/**
 * Attempts to remove stale Chromium singleton lock files left behind by a crashed process.
 * Does NOT remove an active lockfile held by a running browser on Windows (which throws EBUSY/EPERM).
 * @param {string} userDataDir
 * @returns {{cleaned: string[], locked: boolean}}
 */
function cleanupStaleProfileLocks(userDataDir) {
  const cleaned = [];
  let locked = false;

  if (!userDataDir || !fs.existsSync(userDataDir)) {
    return { cleaned, locked };
  }

  // On Windows, Chromium holds an OS file lock on `lockfile` while actively running.
  const winLockFile = path.join(userDataDir, 'lockfile');
  if (fs.existsSync(winLockFile)) {
    try {
      const fd = fs.openSync(winLockFile, 'r+');
      fs.closeSync(fd);
      fs.unlinkSync(winLockFile);
      cleaned.push('lockfile');
    } catch (err) {
      if (err && (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES')) {
        locked = true;
      }
    }
  }

  if (!locked) {
    for (const file of STALE_LOCK_FILES) {
      const fullPath = path.join(userDataDir, file);
      if (fs.existsSync(fullPath)) {
        try {
          fs.unlinkSync(fullPath);
          cleaned.push(file);
        } catch (err) {
          if (err && (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES')) {
            locked = true;
          }
        }
      }
    }
  }

  return { cleaned, locked };
}

/**
 * Builds Chrome launch args, skipping extension flags gracefully if extensionPath is missing.
 * @param {string} extensionPath
 * @param {string} extensionId
 * @returns {string[]}
 */
function buildLaunchArgs(extensionPath, extensionId) {
  const hasExtension = !!(extensionPath && fs.existsSync(extensionPath));
  if (!hasExtension) {
    console.warn(`[BrowserService] Extension path not found: ${extensionPath}. Launching without extension flags.`);
  }

  const rawArgs = config.getChromeArgs(extensionPath, extensionId);
  if (hasExtension) {
    return rawArgs;
  }

  return rawArgs.filter(
    (arg) =>
      !arg.startsWith('--disable-extensions-except=') &&
      !arg.startsWith('--load-extension=') &&
      !arg.startsWith('--allowlisted-extension-id=') &&
      !arg.startsWith('--whitelisted-extension-id=')
  );
}

/**
 * Creates and launches a configured Puppeteer browser instance with Chrome extension loaded
 * @param {object} options
 * @returns {Promise<{browser: any, page: any, cdpSession: any, downloadDir: string}>}
 */
async function createBrowser(options = {}) {
  const extensionPath = options.extensionPath || config.EXTENSION_PATH;
  const extensionId = options.extensionId || config.EXTENSION_ID;
  const downloadDir = options.downloadDir || config.getDownloadDir();
  const executablePath = options.executablePath || config.getExecutablePath();
  const userDataDir = options.userDataDir || config.BOT_PROFILE_DIR;

  if (!fs.existsSync(userDataDir)) {
    fs.mkdirSync(userDataDir, { recursive: true });
  }

  const lockState = cleanupStaleProfileLocks(userDataDir);
  if (lockState.cleaned.length > 0) {
    console.log(`[BrowserService] Cleaned stale profile lock files: ${lockState.cleaned.join(', ')}`);
  }
  if (lockState.locked) {
    throw new Error(
      `The browser profile is currently in use (${userDataDir}). Close any open MeetRecord Pro / Chrome login window and try again.`
    );
  }

  const args = buildLaunchArgs(extensionPath, extensionId);

  if (!args.some((a) => a.startsWith('--disable-blink-features='))) {
    args.push('--disable-blink-features=AutomationControlled');
  }

  // Launch Chrome off-screen in the background so it doesn't interrupt the user's screen
  // while keeping GPU compositor active for chrome.tabCapture & Live View screenshots.
  const settings = getSettings();
  const runInBackground =
    options.background !== undefined ? Boolean(options.background) : settings.runBrowserInBackground !== false;
  if (runInBackground) {
    args.push('--window-position=-32000,-32000', '--window-size=1280,820');
    console.log('[BrowserService] Launching Chrome in background off-screen mode.');
  }

  if (options.additionalArgs && Array.isArray(options.additionalArgs)) {
    args.push(...options.additionalArgs);
  }

  console.log(`[BrowserService] Launching browser: ${executablePath || 'default'}`);
  console.log(`[BrowserService] Persistent Profile: ${userDataDir}`);
  console.log(`[BrowserService] Destination Directory: ${downloadDir}`);

  let browser;
  const maxLaunchAttempts = 2;
  for (let launchAttempt = 1; launchAttempt <= maxLaunchAttempts; launchAttempt++) {
    try {
      browser = await puppeteer.launch({
        headless: false, // Chrome extension tabCapture requires non-headless rendering
        defaultViewport: null,
        executablePath,
        userDataDir,
        ignoreDefaultArgs: ['--disable-extensions', '--enable-automation'],
        args,
      });
      break;
    } catch (err) {
      const msg = String(err?.message || '');
      const isProfileLocked =
        /already running for|user data directory is already in use|profile appears to be in use|singletonlock/i.test(msg);

      if (isProfileLocked && launchAttempt < maxLaunchAttempts) {
        console.warn('[BrowserService] Profile lock collision detected on launch. Waiting 2s and cleaning stale locks...');
        await new Promise((r) => setTimeout(r, 2000));
        const retryLock = cleanupStaleProfileLocks(userDataDir);
        if (retryLock.locked) {
          throw new Error(
            `The browser profile is currently in use (${userDataDir}). Close any open MeetRecord Pro / Chrome login window and try again.`
          );
        }
        continue;
      }

      if (isProfileLocked) {
        throw new Error(
          `The browser profile is currently in use (${userDataDir}). Close any open MeetRecord Pro / Chrome login window and try again.`
        );
      }

      throw err;
    }
  }

  const pages = await browser.pages();
  const page = pages.length > 0 ? pages[0] : await browser.newPage();

  // Reduce obvious automation fingerprints (Google Sign-In / Meet checks)
  await page.evaluateOnNewDocument(() => {
    try {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    } catch {}
  });

  // Configure Chrome DevTools Protocol to route downloads to configured storage folder
  const cdpSession = await page.target().createCDPSession();
  await cdpSession.send('Page.setDownloadBehavior', {
    behavior: 'allow',
    downloadPath: downloadDir,
  });

  return { browser, page, cdpSession, downloadDir };
}

module.exports = { createBrowser, cleanupStaleProfileLocks };
