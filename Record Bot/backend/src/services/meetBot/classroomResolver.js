/**
 * backend/src/services/meetBot/classroomResolver.js
 * Resolves a Google Classroom course URL into its embedded Google Meet link.
 */

const { BOT_ERROR_CODES, TIMING, createBotError, resolveLobbyTimeoutMin, delay } = require('./constants');

/**
 * Navigates to a Google Classroom URL and polls until a Meet link is visible,
 * reloading periodically if the teacher has not enabled the link yet.
 * @param {import('puppeteer').Page} page
 * @param {string} classroomUrl
 * @param {number} [maxWaitMinutes]
 * @param {(status: string) => void} [onStatusUpdate]
 * @returns {Promise<string>} Discovered Google Meet URL
 */
async function resolveGoogleClassroomMeetUrl(page, classroomUrl, maxWaitMinutes = TIMING.DEFAULT_LOBBY_WAIT_MIN, onStatusUpdate = null) {
  const safeTimeoutMin = resolveLobbyTimeoutMin(maxWaitMinutes, TIMING.DEFAULT_LOBBY_WAIT_MIN);
  const maxWaitMs = safeTimeoutMin * 60 * 1000;
  const startWait = Date.now();
  let lastReloadAt = Date.now();

  console.log(`[MeetBot] Opening Google Classroom to locate Meet link: ${classroomUrl}`);
  await page.goto(classroomUrl, { waitUntil: 'domcontentloaded', timeout: TIMING.GOTO_TIMEOUT_MS });
  await delay(TIMING.INITIAL_PAGE_SETTLE_MS);

  while (Date.now() - startWait < maxWaitMs) {
    if (!page || page.isClosed()) {
      throw createBotError('Browser page closed while opening Google Classroom.', BOT_ERROR_CODES.PAGE_CLOSED);
    }

    let result;
    try {
      result = await page.evaluate(() => {
        const host = window.location.hostname || '';
        const textLower = (document.body?.innerText || '').toLowerCase();

        if (host.includes('accounts.google.com') || textLower.includes('sign in to continue')) {
          return { status: 'AUTH_REQUIRED' };
        }
        if (
          textLower.includes('class not found') ||
          textLower.includes("you don't have access to this class") ||
          textLower.includes('you don’t have access to this class')
        ) {
          return { status: 'DENIED' };
        }

        const link = document.querySelector('a[href*="meet.google.com" i]');
        if (link && link.href) {
          return { status: 'FOUND', url: link.href };
        }

        return { status: 'WAITING' };
      });
    } catch (evalErr) {
      const msg = String(evalErr?.message || '');
      if (/execution context was destroyed|cannot find context|frame was detached|navigation/i.test(msg)) {
        await delay(TIMING.POLL_INTERVAL_MS);
        continue;
      }
      throw evalErr;
    }

    if (result.status === 'AUTH_REQUIRED') {
      throw createBotError(
        'Google Classroom requires signing in to a Google account. Please connect your account in Settings.',
        BOT_ERROR_CODES.AUTH_REQUIRED
      );
    }
    if (result.status === 'DENIED') {
      throw createBotError(
        'Cannot access this Google Classroom class (class not found or access denied).',
        BOT_ERROR_CODES.DENIED
      );
    }
    if (result.status === 'FOUND' && result.url) {
      console.log(`[MeetBot] Found Google Meet link in Classroom: ${result.url}`);
      await delay(1000);
      return result.url;
    }

    const waitSec = Math.floor((Date.now() - startWait) / 1000);
    if (typeof onStatusUpdate === 'function') {
      onStatusUpdate(`Waiting for Meet link in Google Classroom (${waitSec}s)...`);
    }

    if (Date.now() - lastReloadAt >= TIMING.AUTO_RELOAD_INTERVAL_MS) {
      lastReloadAt = Date.now();
      console.log('[MeetBot] Reloading Google Classroom to check for Meet link...');
      try {
        await page.reload({ waitUntil: 'domcontentloaded', timeout: TIMING.RELOAD_TIMEOUT_MS });
        await delay(TIMING.RELOAD_SETTLE_MS);
      } catch {}
    } else {
      await delay(TIMING.ADMISSION_POLL_INTERVAL_MS);
    }
  }

  throw createBotError(
    `Timed out waiting ${safeTimeoutMin}m for a Google Meet link to appear in Google Classroom.`,
    BOT_ERROR_CODES.LOBBY_TIMEOUT
  );
}

module.exports = { resolveGoogleClassroomMeetUrl };
