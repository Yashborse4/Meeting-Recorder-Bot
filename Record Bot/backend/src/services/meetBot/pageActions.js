/**
 * backend/src/services/meetBot/pageActions.js
 * Multi-platform DOM inspection and interaction helpers for meeting pages.
 */

const { DEFAULT_MEDIA_SELECTORS, TIMING, delay } = require('./constants');

/**
 * Evaluates the current meeting page state across Meet, Classroom, Teams, Zoom, and Webex.
 * @param {import('puppeteer').Page} page
 * @param {object|null} platform
 * @returns {Promise<{ state: string, message: string, hasNameInput?: boolean, hasJoinBtn?: boolean }>}
 */
async function checkMeetingState(page, platform) {
  if (!page || page.isClosed()) {
    return { state: 'CLOSED', message: 'Browser page is closed' };
  }

  const platformConfig = {
    name: platform?.name || 'meeting',
    leaveSelectors: platform?.selectors?.leaveButtons || [],
    joinSelectors: platform?.selectors?.joinButtons || [],
    moreOptionsSelectors: platform?.selectors?.moreOptionsButtons || [],
    nameSelectors: platform?.selectors?.nameInputs || [],
    lobbyPhrases: platform?.lobbyPhrases || [],
    waitingToStartPhrases: platform?.waitingToStartPhrases || [],
    deniedPhrases: platform?.deniedPhrases || [],
    authWallPhrases: platform?.authWallPhrases || [],
    authHostPatterns: (platform?.authHostPatterns || []).map((re) => re.source),
  };

  try {
    return await page.evaluate((cfg) => {
      const {
        name: pName,
        leaveSelectors: extraLeaveSelectors,
        joinSelectors: extraJoinSelectors,
        moreOptionsSelectors: extraMoreOptionsSelectors,
        nameSelectors: extraNameSelectors,
        lobbyPhrases: extraLobbyPhrases,
        waitingToStartPhrases: extraWaitingToStartPhrases,
        deniedPhrases: extraDeniedPhrases,
        authWallPhrases: extraAuthWallPhrases,
        authHostPatterns: extraAuthHostPatterns,
      } = cfg;

      const isVisible = (el) => {
        if (!el) return false;
        const style = window.getComputedStyle(el);
        if (!style || style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
          return false;
        }
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };

      const getButtonLabel = (btn) => {
        const labelSpan = btn.querySelector('span[jsname="V67aGc"]');
        if (labelSpan && (labelSpan.textContent || '').trim()) {
          return labelSpan.textContent.trim().replace(/\s+/g, ' ');
        }
        return (btn.innerText || btn.textContent || '').trim().replace(/\s+/g, ' ');
      };

      const text = document.body ? document.body.innerText || '' : '';
      const textLower = text.toLowerCase();
      const hostname = window.location.hostname || '';
      const fullUrl = window.location.href || '';

      // 1. Explicit host rejection / denial
      const deniedPhrases = [
        ...extraDeniedPhrases,
        'someone denied your request to join',
        'your request to join was denied',
        'your request to join was not accepted',
        'no one responded to your request',
        "you weren't let in",
        'you weren’t let in',
      ];
      if (deniedPhrases.some((phrase) => textLower.includes(phrase.toLowerCase()))) {
        return { state: 'DENIED', message: `Host denied request to join the ${pName} call` };
      }

      // 2. Invalid meeting link or fatal connection errors
      const errorPhrases = [
        'this meeting link is invalid',
        'invalid meeting code',
        'check your meeting code',
        "couldn't connect to the meeting",
        'couldn’t connect to the meeting',
      ];
      if (errorPhrases.some((phrase) => textLower.includes(phrase))) {
        return { state: 'ERROR', message: 'Invalid or inaccessible meeting link' };
      }

      // 2b. Left meeting / returned to Meet home screen
      const pathname = window.location.pathname || '';
      const isMeetHome =
        hostname.includes('meet.google.com') &&
        /^\/(home|landing)\/?$/i.test(pathname);
      if (
        isMeetHome ||
        textLower.includes('you left the meeting') ||
        textLower.includes("you've left the meeting") ||
        textLower.includes('you’ve left the meeting') ||
        textLower.includes('returning to home screen')
      ) {
        return { state: 'ENDED', message: 'Left the meeting or returned to home screen' };
      }

      // 3. Inside the live meeting room
      const leaveSelectors = [
        ...extraLeaveSelectors,
        'button[aria-label*="leave call" i]',
        'button[aria-label*="leave meeting" i]',
        'button[aria-label*="end call" i]',
      ].join(', ');
      const hasLeaveBtn = Array.from(document.querySelectorAll(leaveSelectors)).some(isVisible);
      const hasPeopleBtn = Array.from(
        document.querySelectorAll(
          'button[aria-label*="everyone" i], button[aria-label*="people" i], button[aria-label*="show everyone" i]'
        )
      ).some(isVisible);
      const hasChatBtn = Array.from(
        document.querySelectorAll(
          'button[aria-label*="chat with everyone" i], button[aria-label*="in-call messages" i]'
        )
      ).some(isVisible);
      const moreOptionsSel = [
        ...extraMoreOptionsSelectors,
        'button[data-promo-anchor-id="aGHX8e"]',
        'button[aria-label*="more options" i]',
      ].join(', ');
      const hasMoreOptionsBtn = Array.from(document.querySelectorAll(moreOptionsSel)).some(isVisible);
      const hasCallControls = !!document.querySelector(
        '[data-unhovered-bottom-bar], [data-should-confirm-hangup], div[role="region"][aria-label*="call controls" i], div[role="region"][aria-label*="meeting controls" i]'
      );
      const participantTiles = document.querySelectorAll('[data-participant-id], [data-requested-participant-id]');

      if (hasLeaveBtn || (hasCallControls && (hasPeopleBtn || hasChatBtn || hasMoreOptionsBtn || participantTiles.length > 0))) {
        return { state: 'IN_MEETING', message: `Inside ${pName} meeting room` };
      }

      // 4. Waiting in lobby for host admission
      const lobbyPhrases = [
        ...extraLobbyPhrases,
        'asking to be let in',
        'asking to join',
        'asked to join',
        "you've asked to join",
        'you’ve asked to join',
        'waiting for someone to let you in',
        'someone needs to let you in',
        "you'll join the call when someone lets you in",
        'you’ll join the call when someone lets you in',
        'someone in the call should let you in',
        'someone will let you in soon',
        'waiting for host to admit you',
        'waiting for the host',
        'waiting for host',
        'waiting to be admitted',
        'request sent',
      ];
      if (lobbyPhrases.some((phrase) => textLower.includes(phrase.toLowerCase()))) {
        return { state: 'WAITING_FOR_HOST', message: 'Waiting for host to admit you to the class...' };
      }

      // Detect guest name input and visible Join / Ask to join button
      const nameInputSel = [
        ...extraNameSelectors,
        'input[type="text"][aria-label*="name" i]',
        'input[placeholder*="your name" i]',
        'input[placeholder*="name" i]',
      ].join(', ');
      const hasNameInput = Array.from(document.querySelectorAll(nameInputSel)).some(isVisible);

      const hasPlatformJoinBtn =
        extraJoinSelectors.length > 0 &&
        Array.from(document.querySelectorAll(extraJoinSelectors.join(', '))).some(isVisible);

      const hasJoinBtn =
        hasPlatformJoinBtn ||
        Array.from(document.querySelectorAll('button, [role="button"]')).some((btn) => {
          if (!isVisible(btn)) return false;
          const btnText = getButtonLabel(btn);
          const aria = (btn.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ');
          const combined = `${btnText} ${aria}`.toLowerCase();
          return (
            /^(join now|ask to join|join meeting|join|rejoin|join here too|switch here)$/i.test(btnText) ||
            combined.includes('join now') ||
            combined.includes('ask to join') ||
            combined.includes('join meeting') ||
            combined.includes('join here too') ||
            combined.includes('switch here')
          );
        });

      // 5. Meeting has not started yet
      const waitingToStartPhrases = [
        ...extraWaitingToStartPhrases,
        "you can't create a meeting yourself",
        'you can’t create a meeting yourself',
        "meeting hasn't started",
        'meeting hasn’t started',
        'waiting for the host to start',
        'wait for the host to start',
        'wait for the host to join',
        'check back later',
        'this meeting has not started',
      ];
      if (!hasJoinBtn && waitingToStartPhrases.some((phrase) => textLower.includes(phrase.toLowerCase()))) {
        return {
          state: 'WAITING_TO_START',
          message: `${pName} meeting has not started yet. Waiting for the host to start...`,
        };
      }

      // 6. Strict sign-in / blocked-guest check
      const isAuthPage =
        hostname.includes('accounts.google.com') ||
        hostname.includes('login.microsoftonline.com') ||
        hostname.includes('login.live.com') ||
        hostname.includes('signin.webex.com') ||
        hostname.includes('idbroker.webex.com') ||
        extraAuthHostPatterns.some((pattern) => {
          try {
            return new RegExp(pattern, 'i').test(fullUrl);
          } catch {
            return false;
          }
        });
      const authWallPhrases = [
        ...extraAuthWallPhrases,
        'sign in to continue',
        'sign in to join',
        'please sign in',
        'you need to sign in',
        'must be signed in',
        'only authenticated users can join',
        'sign in to your google account',
        'use your google account',
        'use your microsoft account',
      ];
      const hasAuthWallText = authWallPhrases.some((phrase) => textLower.includes(phrase.toLowerCase()));
      const hasBlockedJoinText =
        textLower.includes("you can't join this video call") ||
        textLower.includes('you can’t join this video call') ||
        textLower.includes("you can't join this call") ||
        textLower.includes('you can’t join this call') ||
        textLower.includes('unable to join the call');
      const hasPrejoinContainer = !!document.querySelector('[data-is-prejoin="true"]');

      if (isAuthPage || ((hasAuthWallText || hasBlockedJoinText) && !hasNameInput && !hasJoinBtn && !hasPrejoinContainer)) {
        return {
          state: 'AUTH_REQUIRED',
          message:
            hasBlockedJoinText && !isAuthPage && !hasAuthWallText
              ? `${pName} blocked joining this call (often caused by not being signed in or restricted organization access). Please sign in via Settings and try again.`
              : `${pName} requires signing in to an account. Please connect your account in Settings.`,
        };
      }

      // 7. Pre-join lobby
      return {
        state: 'LOBBY',
        message: `In ${pName} pre-join lobby`,
        hasNameInput,
        hasJoinBtn,
      };
    }, platformConfig);
  } catch (err) {
    const msg = String(err?.message || '');
    if (/execution context was destroyed|cannot find context|frame was detached|target closed|navigation/i.test(msg)) {
      return { state: 'TRANSITIONING', message: 'Meeting page is transitioning or reloading...' };
    }
    throw err;
  }
}

/**
 * Dismisses blocking permission prompts, cookie consents, and browser-launcher interstitials.
 * @param {import('puppeteer').Page} page
 * @param {object|null} platform
 * @returns {Promise<string|null>}
 */
async function dismissBlockingPopups(page, platform) {
  if (!page || page.isClosed()) return null;
  const extraDismissTexts = platform?.dismissTexts || [];

  try {
    const dismissed = await page.evaluate((platformTexts) => {
      const isVisible = (el) => {
        if (!el) return false;
        const style = window.getComputedStyle(el);
        if (!style || style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
          return false;
        }
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };

      const exactDismissTexts = new Set([
        ...platformTexts.map((t) => String(t).toLowerCase().trim()),
        'continue without microphone and camera',
        'continue without audio or video',
        'continue without microphone',
        'continue without camera',
        'use without microphone and camera',
        'continue on this browser',
        'join on the web instead',
        'use the web app instead',
        'join from your browser',
        'join from browser',
        'continue in browser',
        'got it',
        'dismiss',
        'join anyway',
        'not now',
        'accept all',
        'accept cookies',
        'accept all cookies',
        'reject all',
        'i agree',
      ]);

      const elements = Array.from(document.querySelectorAll('button, [role="button"], a'));
      for (const el of elements) {
        if (!isVisible(el) || el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
        const text = (el.innerText || el.textContent || '').trim().toLowerCase().replace(/\s+/g, ' ');
        const aria = (el.getAttribute('aria-label') || '').trim().toLowerCase().replace(/\s+/g, ' ');
        if (
          exactDismissTexts.has(text) ||
          exactDismissTexts.has(aria) ||
          text.includes('continue without microphone') ||
          text.includes('continue without camera') ||
          text.includes('continue on this browser') ||
          text.includes('join on the web instead') ||
          text.includes('join from your browser')
        ) {
          el.click();
          return text || aria;
        }
      }
      return null;
    }, extraDismissTexts);

    if (dismissed) {
      console.log(`[MeetBot] Dismissed popup / interstitial: "${dismissed}"`);
    }
    return dismissed;
  } catch {
    return null;
  }
}

/**
 * Finds and clicks the primary Join / Ask to join / Rejoin button using pointer coordinates,
 * explicitly excluding Companion mode, Present, Start (Gemini notes), and dropdown toggles.
 * @param {import('puppeteer').Page} page
 * @param {object|null} platform
 * @returns {Promise<string|null>}
 */
async function clickJoinButton(page, platform) {
  if (!page || page.isClosed()) return null;
  const platformJoinSelectors = platform?.selectors?.joinButtons || [];

  try {
    const target = await page.evaluate((extraJoinSelectors) => {
      const isVisible = (el) => {
        if (!el) return false;
        const style = window.getComputedStyle(el);
        if (!style || style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
          return false;
        }
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };

      const getButtonLabel = (btn) => {
        const labelSpan = btn.querySelector('span[jsname="V67aGc"]');
        if (labelSpan && (labelSpan.textContent || '').trim()) {
          return labelSpan.textContent.trim().replace(/\s+/g, ' ');
        }
        return (btn.innerText || btn.textContent || '').trim().replace(/\s+/g, ' ');
      };

      const isExcludedAction = (btn, labelText, ariaText) => {
        const combined = `${labelText} ${ariaText}`.toLowerCase();
        return (
          btn.getAttribute('jsname') === 'VO20se' ||
          (btn.getAttribute('jslog') || '').startsWith('226133;') ||
          combined.includes('companion mode') ||
          combined.includes('other ways to join') ||
          combined.includes('show fewer options') ||
          /^present$/i.test(labelText.trim()) ||
          /^start$/i.test(labelText.trim())
        );
      };

      const toTarget = (btn) => {
        btn.scrollIntoView({ block: 'center', inline: 'center' });
        const rect = btn.getBoundingClientRect();
        const text = getButtonLabel(btn);
        const aria = (btn.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ');
        return {
          label: text || aria || 'Join',
          x: rect.left + rect.width / 2,
          y: rect.top + rect.height / 2,
        };
      };

      // 1. Platform-specific selectors first
      if (extraJoinSelectors.length > 0) {
        const platformButtons = Array.from(document.querySelectorAll(extraJoinSelectors.join(', ')));
        for (const btn of platformButtons) {
          if (!isVisible(btn) || btn.disabled || btn.getAttribute('aria-disabled') === 'true') continue;
          const text = getButtonLabel(btn);
          const aria = (btn.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ');
          if (isExcludedAction(btn, text, aria)) continue;
          return toTarget(btn);
        }
      }

      // 2. Generic Join label fallback
      const buttons = Array.from(document.querySelectorAll('button, [role="button"]'));
      for (const btn of buttons) {
        if (!isVisible(btn) || btn.disabled || btn.getAttribute('aria-disabled') === 'true') continue;
        const text = getButtonLabel(btn);
        const aria = (btn.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ');
        if (isExcludedAction(btn, text, aria)) continue;
        const textLower = text.toLowerCase();
        const ariaLower = aria.toLowerCase();

        const isMatch =
          /^(join now|ask to join|join meeting|join|rejoin|join here too|switch here)$/i.test(textLower) ||
          ariaLower === 'join now' ||
          ariaLower === 'ask to join' ||
          ariaLower === 'join meeting' ||
          ariaLower === 'rejoin' ||
          ariaLower === 'join here too' ||
          ariaLower === 'switch here' ||
          ariaLower.startsWith('join now') ||
          ariaLower.startsWith('ask to join') ||
          ariaLower.startsWith('join meeting') ||
          ariaLower.startsWith('join here too') ||
          ariaLower.startsWith('switch here');

        if (isMatch) {
          return toTarget(btn);
        }
      }
      return null;
    }, platformJoinSelectors);

    if (!target) return null;

    try {
      await page.mouse.click(target.x, target.y);
    } catch {
      await page.evaluate((extraJoinSelectors) => {
        if (extraJoinSelectors.length > 0) {
          const pMatch = Array.from(document.querySelectorAll(extraJoinSelectors.join(', '))).find(
            (b) => !b.disabled && b.getAttribute('aria-disabled') !== 'true'
          );
          if (pMatch) {
            pMatch.click();
            return;
          }
        }
        const btns = Array.from(document.querySelectorAll('button, [role="button"]'));
        const match = btns.find((b) => {
          if (b.disabled || b.getAttribute('aria-disabled') === 'true') return false;
          const t = (b.innerText || b.textContent || '').trim().replace(/\s+/g, ' ').toLowerCase();
          return /^(join now|ask to join|join meeting|join|rejoin|join here too|switch here)$/i.test(t);
        });
        if (match) match.click();
      }, platformJoinSelectors);
    }

    return target.label;
  } catch {
    return null;
  }
}

/**
 * Ensures the microphone or camera is turned off on the pre-join screen without triggering
 * "problem / show more info" troubleshooting popups or toggling an already-off device back ON.
 * @param {import('puppeteer').Page} page
 * @param {object|null} platform
 * @param {'camera'|'microphone'} kind
 * @returns {Promise<boolean>} True if device is confirmed off/skipped
 */
async function ensureDeviceOff(page, platform, kind) {
  const isCam = kind === 'camera';
  const platformSelectors = isCam
    ? platform?.selectors?.cameraButtons || []
    : platform?.selectors?.micButtons || [];
  const selectors = [...new Set([...platformSelectors, ...DEFAULT_MEDIA_SELECTORS[kind]])];

  try {
    const inspect = await page.evaluate((selList) => {
      const isVisible = (el) => {
        if (!el) return false;
        const style = window.getComputedStyle(el);
        if (!style || style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
          return false;
        }
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };

      for (const sel of selList) {
        const btn = Array.from(document.querySelectorAll(sel)).find(isVisible);
        if (!btn) continue;
        const aria = (btn.getAttribute('aria-label') || '').trim();
        const ariaLower = aria.toLowerCase();
        const mutedAttr = btn.getAttribute('data-is-muted');
        const disabled = !!btn.disabled || btn.getAttribute('aria-disabled') === 'true';

        if (/problem|show more info|blocked|denied|unavailable|not found/i.test(ariaLower)) {
          return { status: 'PROBLEM', aria };
        }
        if (mutedAttr === 'true' || /^turn on |^unmute |^start video/i.test(ariaLower)) {
          return { status: 'ALREADY_OFF', aria };
        }
        if (disabled) {
          return { status: 'DISABLED', aria };
        }

        btn.scrollIntoView({ block: 'center', inline: 'center' });
        const rect = btn.getBoundingClientRect();
        return {
          status: 'NEEDS_CLICK',
          aria,
          selector: sel,
          x: rect.left + rect.width / 2,
          y: rect.top + rect.height / 2,
        };
      }
      return { status: 'NOT_FOUND' };
    }, selectors);

    if (inspect.status === 'PROBLEM') {
      console.warn(`[MeetBot] Skipping ${kind} toggle (device/permission warning: "${inspect.aria}").`);
      return true;
    }
    if (inspect.status === 'ALREADY_OFF') {
      console.log(`[MeetBot] ${kind} is already off ("${inspect.aria}").`);
      return true;
    }
    if (inspect.status === 'NEEDS_CLICK') {
      try {
        await page.mouse.click(inspect.x, inspect.y);
      } catch {
        await page.evaluate((sel) => {
          const btn = document.querySelector(sel);
          if (btn) btn.click();
        }, inspect.selector);
      }
      console.log(`[MeetBot] Turned off ${kind} ("${inspect.aria}").`);
      await delay(TIMING.DEVICE_TOGGLE_SETTLE_MS);
      return true;
    }

    await page.evaluate(() => {
      if (document.activeElement && document.activeElement.tagName === 'INPUT') {
        document.activeElement.blur();
      }
    });
    return false;
  } catch (err) {
    console.warn(`[MeetBot] Could not toggle ${kind} off:`, err.message);
    return false;
  }
}

/**
 * Toggles the live meeting microphone or camera button, skipping device-problem buttons.
 * @param {import('puppeteer').Page} page
 * @param {object|null} platform
 * @param {'camera'|'microphone'} kind
 * @param {boolean} fallbackCurrentState
 * @returns {Promise<boolean>} Updated muted/off state
 */
async function toggleMediaControl(page, platform, kind, fallbackCurrentState) {
  const isCam = kind === 'camera';
  const selectors =
    (isCam ? platform?.selectors?.cameraButtons : platform?.selectors?.micButtons) ||
    DEFAULT_MEDIA_SELECTORS[kind];

  let toggled = false;
  let newOffState = null;

  for (const sel of selectors) {
    try {
      const info = await page.evaluate((s) => {
        const btn = document.querySelector(s);
        if (!btn) return null;
        const aria = (btn.getAttribute('aria-label') || '').toLowerCase();
        if (/problem|show more info|blocked|denied|unavailable/i.test(aria)) {
          return { problem: true, aria };
        }
        btn.click();
        const muted = btn.getAttribute('data-is-muted');
        return { clicked: true, mutedAfter: muted === null ? null : muted === 'true' };
      }, sel);

      if (info?.problem) {
        console.warn(`[MeetBot] ${kind} button reports a device/permission problem: "${info.aria}"`);
        return fallbackCurrentState;
      }
      if (info?.clicked) {
        toggled = true;
        newOffState = info.mutedAfter;
        break;
      }
    } catch {}
  }

  if (!toggled) {
    await page.keyboard.down('Control');
    await page.keyboard.press(isCam ? 'e' : 'd');
    await page.keyboard.up('Control');
  }

  return typeof newOffState === 'boolean' ? newOffState : !fallbackCurrentState;
}

module.exports = {
  checkMeetingState,
  dismissBlockingPopups,
  clickJoinButton,
  ensureDeviceOff,
  toggleMediaControl,
};
