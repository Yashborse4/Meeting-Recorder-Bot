/**
 * backend/src/services/meetBot.js
 * High-level orchestrator for multi-platform meeting navigation, admission waiting,
 * recording lifecycle, auto-leave watchers, and live dashboard controls.
 *
 * Modular helpers live under ./meetBot/:
 * - constants.js          Error codes, centralized timing constants, shared helpers
 * - pageActions.js        DOM inspection, popup dismissal, join click, media device toggles
 * - classroomResolver.js  Google Classroom -> embedded Google Meet URL resolver
 */

const fs = require('fs');
const path = require('path');
const { createBrowser } = require('./browserService');
const { waitForDownloads, renameSessionFiles, writeSessionMetadata } = require('./storageService');
const { getSettings } = require('../models/settingsModel');
const { detectPlatform, normalizeMeetingUrl } = require('./platformAdapter');
const { enqueueHevcCompression, checkRecordingAudioHealth } = require('./postProcessService');
const config = require('../config');

const {
  BOT_ERROR_CODES,
  TIMING,
  createBotError,
  resolveLobbyTimeoutMin,
  delay,
} = require('./meetBot/constants');
const {
  checkMeetingState,
  dismissBlockingPopups,
  clickJoinButton,
  ensureDeviceOff,
  toggleMediaControl,
} = require('./meetBot/pageActions');
const { resolveGoogleClassroomMeetUrl } = require('./meetBot/classroomResolver');

function throwIfTerminalState(stateInfo) {
  const { state, message } = stateInfo;
  if (state === 'DENIED') {
    throw createBotError(message || 'Host denied request to join the class.', BOT_ERROR_CODES.DENIED);
  }
  if (state === 'AUTH_REQUIRED') {
    throw createBotError(message || 'Meeting requires signing in to an account.', BOT_ERROR_CODES.AUTH_REQUIRED);
  }
  if (state === 'ERROR') {
    throw createBotError(message || 'Meeting connection error.', BOT_ERROR_CODES.INVALID_MEETING);
  }
  if (state === 'CLOSED') {
    throw createBotError('Meeting page was closed.', BOT_ERROR_CODES.PAGE_CLOSED);
  }
}

class MeetRecorderBot {
  /**
   * @param {object} [options]
   */
  constructor(options = {}) {
    const settings = getSettings();
    this.options = {
      botName: options.botName || settings.botName || config.DEFAULT_BOT_NAME,
      muteMicOnJoin: options.muteMicOnJoin !== undefined ? options.muteMicOnJoin : settings.muteMicOnJoin,
      turnOffCameraOnJoin: options.turnOffCameraOnJoin !== undefined ? options.turnOffCameraOnJoin : settings.turnOffCameraOnJoin,
      autoLeave: {
        ...settings.autoLeave,
        ...(options.autoLeave || {}),
      },
      ...options,
    };
    this.browser = null;
    this.page = null;
    this.platform = null;
    this.isRecording = false;
    this.monitorInterval = null;
    this.downloadDir = null;
    this.micMuted = !!this.options.muteMicOnJoin;
    this.cameraOff = !!this.options.turnOffCameraOnJoin;
    this.captionsOn = false;
    this.lastFramePromise = null;
    this.lastParticipantCount = null;
    this._lastLobbyClickAt = 0;
    this._closingIntentionally = false;
  }

  /**
   * Launches the configured browser instance with the persistent profile and extension.
   */
  async launch() {
    const downloadDir = config.getDownloadDir();
    const { browser, page } = await createBrowser({
      ...this.options,
      downloadDir,
    });
    this.browser = browser;
    this.page = page;
    this.downloadDir = downloadDir;
  }

  checkMeetingState() {
    return checkMeetingState(this.page, this.platform);
  }

  dismissBlockingPopups() {
    return dismissBlockingPopups(this.page, this.platform);
  }

  clickJoinButton() {
    return clickJoinButton(this.page, this.platform);
  }

  /**
   * Polls until admitted into the live meeting room, throwing typed errors on denial,
   * auth wall, invalid link, page close, or lobby timeout.
   * @param {number} [maxWaitMinutes]
   * @param {(status: string) => void} [onStatusUpdate]
   * @returns {Promise<boolean>}
   */
  async waitForAdmission(maxWaitMinutes = TIMING.DEFAULT_LOBBY_WAIT_MIN, onStatusUpdate = null) {
    const safeTimeoutMin = resolveLobbyTimeoutMin(maxWaitMinutes, TIMING.DEFAULT_LOBBY_WAIT_MIN);
    const maxWaitMs = safeTimeoutMin * 60 * 1000;
    const startWait = Date.now();
    let lastLoggedState = '';
    let lastReloadAt = Date.now();
    let consecutiveEvalErrors = 0;

    console.log(`[MeetBot] Waiting for host admission (timeout: ${safeTimeoutMin}m)...`);

    while (Date.now() - startWait < maxWaitMs) {
      if (!this.page || this.page.isClosed()) {
        throw createBotError('Meeting page was closed while waiting to join.', BOT_ERROR_CODES.PAGE_CLOSED);
      }

      let stateInfo;
      try {
        stateInfo = await this.checkMeetingState();
        consecutiveEvalErrors = 0;
      } catch (err) {
        consecutiveEvalErrors += 1;
        console.warn(`[MeetBot] Transient error checking meeting state (${consecutiveEvalErrors}/${TIMING.MAX_EVAL_ERRORS}): ${err.message}`);
        if (consecutiveEvalErrors >= TIMING.MAX_EVAL_ERRORS) {
          throw createBotError(
            `Lost connection to meeting tab while waiting for host: ${err.message}`,
            BOT_ERROR_CODES.CONNECTION_LOST
          );
        }
        await delay(TIMING.ADMISSION_POLL_INTERVAL_MS);
        continue;
      }

      const { state, message } = stateInfo;

      if (state === 'IN_MEETING') {
        console.log('[MeetBot] Successfully admitted into the meeting room!');
        if (typeof onStatusUpdate === 'function') {
          onStatusUpdate('Joined meeting room — starting recording...');
        }
        return true;
      }

      if (state === 'DENIED') {
        console.error('[MeetBot] Host denied admission to the meeting.');
        if (typeof onStatusUpdate === 'function') onStatusUpdate('Host denied entry to the class');
        throw createBotError(message || 'Host denied request to join the class.', BOT_ERROR_CODES.DENIED);
      }

      if (state === 'AUTH_REQUIRED') {
        console.error('[MeetBot] Meeting requires account login — bringing browser window on-screen.');
        await this.focusBrowserWindow().catch(() => {});
        if (typeof onStatusUpdate === 'function') onStatusUpdate('Login required — browser opened for sign-in');
        throw createBotError(message || 'Meeting requires signing in to an account.', BOT_ERROR_CODES.AUTH_REQUIRED);
      }

      if (state === 'ERROR') {
        throw createBotError(message || 'Meeting connection error', BOT_ERROR_CODES.INVALID_MEETING);
      }

      if (state === 'TRANSITIONING') {
        await delay(TIMING.POLL_INTERVAL_MS);
        continue;
      }

      const waitSec = Math.floor((Date.now() - startWait) / 1000);
      const waitMins = Math.floor(waitSec / 60);
      const waitRemSec = waitSec % 60;

      if (state === 'WAITING_TO_START') {
        if (lastLoggedState !== 'WAITING_TO_START') {
          console.log('[MeetBot] Meeting has not started yet. Will periodically refresh until host starts...');
          lastLoggedState = 'WAITING_TO_START';
        }
        if (typeof onStatusUpdate === 'function') {
          onStatusUpdate(`Waiting for host to start meeting (${waitMins}m ${waitRemSec}s)...`);
        }
        if (Date.now() - lastReloadAt >= TIMING.AUTO_RELOAD_INTERVAL_MS) {
          lastReloadAt = Date.now();
          console.log('[MeetBot] Reloading meeting page to check if host has started the call...');
          try {
            await this.page.reload({ waitUntil: 'domcontentloaded', timeout: TIMING.RELOAD_TIMEOUT_MS });
            await delay(TIMING.RELOAD_SETTLE_MS);
          } catch (reloadErr) {
            console.warn('[MeetBot] Reload while waiting for host to start failed:', reloadErr.message);
          }
        }
      } else if (state === 'WAITING_FOR_HOST') {
        if (lastLoggedState !== 'WAITING_FOR_HOST') {
          console.log('[MeetBot] Request sent. Waiting for host to let you in...');
          lastLoggedState = 'WAITING_FOR_HOST';
        }
        if (typeof onStatusUpdate === 'function') {
          onStatusUpdate(`Waiting for host to let you in (${waitMins}m ${waitRemSec}s)...`);
        }
      } else if (state === 'LOBBY') {
        const dismissedInLobby = await this.dismissBlockingPopups();
        if (dismissedInLobby) {
          await delay(TIMING.POPUP_DISMISS_SETTLE_MS);
        }
        const now = Date.now();
        if (!this._lastLobbyClickAt || now - this._lastLobbyClickAt >= TIMING.LOBBY_CLICK_COOLDOWN_MS) {
          this._lastLobbyClickAt = now;
          const clicked = await this.clickJoinButton();
          if (clicked) {
            console.log(`[MeetBot] Clicked lobby button: "${clicked}"`);
            await delay(TIMING.POST_LOBBY_CLICK_SETTLE_MS);
          } else if (lastLoggedState !== 'LOBBY_WAITING') {
            lastLoggedState = 'LOBBY_WAITING';
            if (typeof onStatusUpdate === 'function') {
              onStatusUpdate(`In pre-join lobby (${waitSec}s)...`);
            }
          }
        }
      }

      await delay(TIMING.ADMISSION_POLL_INTERVAL_MS);
    }

    if (typeof onStatusUpdate === 'function') {
      onStatusUpdate(`Timed out waiting ${safeTimeoutMin}m for host to admit you.`);
    }
    throw createBotError(
      `Timed out waiting ${safeTimeoutMin}m for host to admit you into the class.`,
      BOT_ERROR_CODES.LOBBY_TIMEOUT
    );
  }

  /**
   * Navigates to a meeting URL (resolving Google Classroom links first), handles popups,
   * pre-join guest name, mic/camera mute, Join click, host admission wait, and live captions.
   * @param {string} meetingUrl
   * @param {(status: string) => void} [onStatusUpdate]
   */
  async joinMeeting(meetingUrl, onStatusUpdate = null) {
    if (!this.page) {
      throw createBotError('Bot not launched. Call launch() first.', BOT_ERROR_CODES.BOT_NOT_LAUNCHED);
    }

    let targetUrl = normalizeMeetingUrl(meetingUrl);
    let platform = detectPlatform(targetUrl);
    this.platform = platform;
    this._lastLobbyClickAt = 0;

    const settings = getSettings();
    const maxLobbyWaitMin = resolveLobbyTimeoutMin(this.options.maxLobbyWaitMin ?? settings.maxLobbyWaitMin, TIMING.DEFAULT_LOBBY_WAIT_MIN);

    // Resolve Google Classroom URLs to their embedded Google Meet link before joining
    if (platform && platform.id === 'google_classroom') {
      targetUrl = await resolveGoogleClassroomMeetUrl(this.page, targetUrl, maxLobbyWaitMin, onStatusUpdate);
      platform = detectPlatform(targetUrl);
      this.platform = platform;
    }

    console.log(`[MeetBot] Detected platform: ${platform ? platform.name : 'Unknown'}`);
    console.log(`[MeetBot] Navigating to: ${targetUrl}`);
    const permissionsToGrant = [];
    if (!this.options.muteMicOnJoin) permissionsToGrant.push('microphone');
    if (!this.options.turnOffCameraOnJoin) permissionsToGrant.push('camera');
    if (permissionsToGrant.length > 0) {
      const context = this.browser.defaultBrowserContext();
      try {
        const origin = new URL(targetUrl).origin;
        await context.overridePermissions(origin, permissionsToGrant);
        console.log(`[MeetBot] Granted media permissions per Settings: ${permissionsToGrant.join(', ')}`);
      } catch (e) {
        console.warn('[MeetBot] Could not override permissions for origin:', e.message);
      }
    } else {
      console.log('[MeetBot] Skipping mic/camera permissions (both muted/off in Settings).');
    }

    await this.page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: TIMING.GOTO_TIMEOUT_MS });
    try {
      await this.page.waitForNetworkIdle({
        idleTime: TIMING.NETWORK_IDLE_WINDOW_MS,
        timeout: TIMING.NETWORK_IDLE_TIMEOUT_MS,
      });
    } catch {}
    await delay(TIMING.INITIAL_PAGE_SETTLE_MS);

    await this._prepareLobby();
    await this._clickInitialJoinButton();
    await this.waitForAdmission(maxLobbyWaitMin, onStatusUpdate);
    await this._enableCaptionsBestEffort();
  }

  async _prepareLobby() {
    console.log('[MeetBot] Checking lobby / guest login state...');
    const platformNameSelectors = this.platform?.selectors?.nameInputs || [];
    const nameInputSelector = [
      ...platformNameSelectors,
      'input[type="text"][aria-label*="name" i]',
      'input[placeholder*="your name" i]',
      'input[placeholder*="name" i]',
    ].join(', ');

    let guestNameFilled = false;
    for (let waitTick = 0; waitTick < TIMING.MAX_LOBBY_TICKS; waitTick++) {
      const dismissedPopup = await this.dismissBlockingPopups();
      if (dismissedPopup) {
        await delay(TIMING.POPUP_DISMISS_SETTLE_MS);
      }

      const lobbyCheck = await this.checkMeetingState();
      if (waitTick >= TIMING.MIN_TICKS_BEFORE_TERMINAL_ERROR) {
        if (lobbyCheck.state === 'AUTH_REQUIRED') {
          await this.focusBrowserWindow().catch(() => {});
        }
        throwIfTerminalState(lobbyCheck);
      }
      if (lobbyCheck.state === 'IN_MEETING' || lobbyCheck.state === 'WAITING_FOR_HOST') {
        break;
      }
      if (lobbyCheck.state === 'TRANSITIONING') {
        await delay(TIMING.POLL_INTERVAL_MS);
        continue;
      }

      if (!guestNameFilled && lobbyCheck.hasNameInput) {
        try {
          const nameInput = await this.page.$(nameInputSelector);
          if (nameInput) {
            console.log(`[MeetBot] Guest mode: entering display name "${this.options.botName}"`);
            await nameInput.click({ clickCount: 3 });
            await delay(TIMING.NAME_CLICK_SETTLE_MS);
            await nameInput.type(this.options.botName, { delay: TIMING.NAME_TYPE_DELAY_MS });
            await this.page.evaluate((sel) => {
              const el = document.querySelector(sel);
              if (el) {
                el.dispatchEvent(new Event('input', { bubbles: true }));
                el.dispatchEvent(new Event('change', { bubbles: true }));
                el.blur();
              }
            }, nameInputSelector);
            guestNameFilled = true;
            await delay(TIMING.NAME_SUBMIT_SETTLE_MS);
            break;
          }
        } catch (e) {
          console.warn('[MeetBot] Name input handling:', e.message);
        }
      }

      if (lobbyCheck.hasJoinBtn && !lobbyCheck.hasNameInput && waitTick >= TIMING.MIN_TICKS_BEFORE_TERMINAL_ERROR) {
        break;
      }

      await delay(TIMING.POLL_INTERVAL_MS);
    }

    if (this.options.turnOffCameraOnJoin) {
      const off = await ensureDeviceOff(this.page, this.platform, 'camera');
      if (off) this.cameraOff = true;
    }
    if (this.options.muteMicOnJoin) {
      const muted = await ensureDeviceOff(this.page, this.platform, 'microphone');
      if (muted) this.micMuted = true;
    }
  }

  async _clickInitialJoinButton() {
    console.log('[MeetBot] Searching for Join/Ask to join button...');
    let joinClicked = false;

    for (let i = 0; i < TIMING.MAX_JOIN_POLL_ATTEMPTS; i++) {
      const stateInfo = await this.checkMeetingState();
      const { state } = stateInfo;
      if (state === 'IN_MEETING') {
        console.log('[MeetBot] Already entered meeting room.');
        break;
      }
      if (state === 'WAITING_TO_START') {
        console.log('[MeetBot] Meeting has not started yet; handing off to admission watcher.');
        break;
      }
      if (state === 'WAITING_FOR_HOST') {
        console.log('[MeetBot] In waiting lobby for host.');
        break;
      }
      throwIfTerminalState(stateInfo);
      if (state === 'TRANSITIONING') {
        await delay(TIMING.ADMISSION_POLL_INTERVAL_MS);
        continue;
      }

      const dismissedBeforeJoin = await this.dismissBlockingPopups();
      if (dismissedBeforeJoin) {
        await delay(TIMING.POPUP_DISMISS_SETTLE_MS);
      }

      await delay(TIMING.PRE_JOIN_CLICK_SETTLE_MS);

      const clicked = await this.clickJoinButton();
      if (clicked) {
        joinClicked = true;
        this._lastLobbyClickAt = Date.now();
        console.log(`[MeetBot] Clicked button: "${clicked}"`);
        await delay(TIMING.POST_JOIN_CLICK_SETTLE_MS);

        throwIfTerminalState(await this.checkMeetingState());
        break;
      }

      await delay(TIMING.ADMISSION_POLL_INTERVAL_MS);
    }

    if (!joinClicked) {
      const stateAfterSearch = await this.checkMeetingState();
      if (stateAfterSearch.state === 'LOBBY') {
        console.warn('[MeetBot] Join button was not found during initial scan; continuing to monitor lobby...');
      }
    }
  }

  async _enableCaptionsBestEffort() {
    try {
      if (this.platform?.id === 'google_meet') {
        // Use Google Meet's direct 'c' shortcut so the 2026 "Turn on captions / Translate speech" popover never stays open
        await this.page.evaluate(() => {
          if (document.activeElement && /^(INPUT|TEXTAREA)$/i.test(document.activeElement.tagName)) {
            document.activeElement.blur();
          }
        });
        await this.page.keyboard.press('c');
        await delay(400);
        // If the floating "Turn on captions" popover is somehow open, close it cleanly
        const closedPopover = await this.page.evaluate(() => {
          const hasTurnOn = Array.from(document.querySelectorAll('button, [role="button"]')).some((b) =>
            /^turn on captions$/i.test((b.innerText || b.textContent || '').trim())
          );
          if (hasTurnOn) {
            const turnOnBtn = Array.from(document.querySelectorAll('button, [role="button"]')).find((b) =>
              /^turn on captions$/i.test((b.innerText || b.textContent || '').trim())
            );
            if (turnOnBtn) turnOnBtn.click();
            return true;
          }
          return false;
        });
        if (closedPopover) {
          await delay(300);
          await this.page.keyboard.press('Escape');
        }
        this.captionsOn = true;
        console.log('[MeetBot] Live captions enabled via shortcut.');
        return;
      }

      await this.page.evaluate(() => {
        const captionBtn = document.querySelector('button[aria-label*="caption" i], button[aria-label*="subtitles" i]');
        if (captionBtn && captionBtn.getAttribute('aria-pressed') !== 'true') {
          captionBtn.click();
        }
      });
      this.captionsOn = true;
      console.log('[MeetBot] Live captions enabled.');
    } catch {}
  }

  /**
   * Confirms the bot is inside the live meeting room, dispatches START_RECORDING_BOT,
   * and starts the auto-leave / disconnect watcher.
   */
  async startRecording(durationMinutes = 60, onAutoLeave = null, onUnexpectedDisconnect = null, onStatusUpdate = null) {
    if (!this.page || this.page.isClosed()) {
      throw createBotError('Bot page is not active or was closed.', BOT_ERROR_CODES.PAGE_CLOSED);
    }

    let stateInfo = await this.checkMeetingState();
    for (let confirmAttempt = 0; confirmAttempt < 3 && stateInfo.state !== 'IN_MEETING'; confirmAttempt++) {
      throwIfTerminalState(stateInfo);
      await delay(1000);
      stateInfo = await this.checkMeetingState();
    }

    if (stateInfo.state !== 'IN_MEETING') {
      console.warn(`[MeetBot] startRecording called but state is "${stateInfo.state}". Waiting for host admission...`);
      const settings = getSettings();
      const maxLobbyWaitMin = resolveLobbyTimeoutMin(this.options.maxLobbyWaitMin ?? settings.maxLobbyWaitMin, TIMING.DEFAULT_LOBBY_WAIT_MIN);
      await this.waitForAdmission(maxLobbyWaitMin, onStatusUpdate);
    }

    console.log('[MeetBot] Inside meeting room confirmed! Preparing recording...');
    if (typeof onStatusUpdate === 'function') {
      onStatusUpdate('Starting recording...');
    }
    await delay(TIMING.START_RECORDING_SETTLE_MS);

    let startedAck = null;
    const maxStartAttempts = 3;
    for (let triggerAttempt = 1; triggerAttempt <= maxStartAttempts; triggerAttempt++) {
      if (!this.page || this.page.isClosed()) {
        throw createBotError('Meeting page closed while starting recording.', BOT_ERROR_CODES.PAGE_CLOSED);
      }
      try {
        // Send a SINGLE trigger and wait up to 5s for the extension's START_RECORDING_BOT_ACK
        startedAck = await this.page.evaluate(() => {
          return new Promise((resolve) => {
            let done = false;
            const finish = (payload) => {
              if (done) return;
              done = true;
              window.removeEventListener('message', onMsg);
              clearTimeout(timer);
              resolve(payload);
            };
            const onMsg = (event) => {
              if (event.data?.type === 'START_RECORDING_BOT_ACK') {
                finish({
                  acked: true,
                  ok: Boolean(event.data.ok),
                  error: event.data.response?.error || null,
                });
              }
            };
            const timer = setTimeout(() => finish({ acked: false, ok: false, error: 'ACK timeout' }), 5000);
            window.addEventListener('message', onMsg);
            window.postMessage({ type: 'START_RECORDING_BOT' }, '*');
          });
        });

        if (startedAck?.ok) {
          break;
        }
        console.warn(
          `[MeetBot] Recording start attempt ${triggerAttempt}/${maxStartAttempts} did not confirm (${startedAck?.error || 'no ACK'}).`
        );
      } catch (err) {
        console.warn(`[MeetBot] Recording start attempt ${triggerAttempt}/${maxStartAttempts} error: ${err.message}`);
        startedAck = { acked: false, ok: false, error: err.message };
      }

      if (triggerAttempt < maxStartAttempts) {
        if (typeof onStatusUpdate === 'function') {
          onStatusUpdate(`Retrying recording start (${triggerAttempt + 1}/${maxStartAttempts})...`);
        }
        await delay(2000);
      }
    }

    if (!startedAck?.ok) {
      this.isRecording = false;
      throw createBotError(
        `Recording failed to start after ${maxStartAttempts} attempts (${startedAck?.error || 'extension did not acknowledge'}).`,
        BOT_ERROR_CODES.RECORDING_START_FAILED
      );
    }

    this.isRecording = true;
    console.log('[MeetBot] Recording confirmed active inside the live class!');
    this.startAutoLeaveWatcher(durationMinutes, onAutoLeave, onUnexpectedDisconnect);
  }

  /**
   * Monitors the active call for max duration, host exit, network drops, and low participant count.
   */
  startAutoLeaveWatcher(durationMinutes, onAutoLeave, onUnexpectedDisconnect) {
    const autoLeave = this.options.autoLeave || {};
    const startTime = Date.now();
    const maxDurationMs = durationMinutes * 60 * 1000;
    const keepAliveAbove =
      autoLeave.keepAliveIfParticipantsAbove !== undefined
        ? Number(autoLeave.keepAliveIfParticipantsAbove)
        : 3;
    let lowParticipantStart = null;
    let loggedOvertimeKeepAlive = false;
    let disconnectHandled = false;

    const triggerCrashRecovery = (reason) => {
      if (disconnectHandled || this._closingIntentionally) return;
      disconnectHandled = true;
      console.warn(`[MeetBot] Unexpected crash/disconnect detected (${reason}). Triggering recovery...`);
      if (this.monitorInterval) {
        clearInterval(this.monitorInterval);
        this.monitorInterval = null;
      }
      if (typeof onUnexpectedDisconnect === 'function') {
        onUnexpectedDisconnect(reason);
      }
    };

    if (this.page && typeof this.page.once === 'function') {
      this.page.once('error', (err) => {
        console.error('[MeetBot] Page renderer crashed:', err?.message || err);
        triggerCrashRecovery('page_crashed');
      });
    }
    if (this.browser && typeof this.browser.once === 'function') {
      this.browser.once('disconnected', () => {
        if (this.isRecording && !this._closingIntentionally) {
          triggerCrashRecovery('browser_disconnected');
        }
      });
    }

    this.monitorInterval = setInterval(async () => {
      if (!this.isRecording || !this.page) {
        clearInterval(this.monitorInterval);
        return;
      }

      try {
        if (this.page.isClosed()) {
          console.log('[MeetBot] Meet page was closed unexpectedly.');
          clearInterval(this.monitorInterval);
          if (typeof onUnexpectedDisconnect === 'function') onUnexpectedDisconnect('page_closed');
          return;
        }

        // Single IPC snapshot per watcher tick instead of 4 separate page.evaluate calls
        const platformEndedPhrases = this.platform?.endedPhrases || [];
        const shouldCheckParticipants = !!(
          autoLeave.enabled &&
          (autoLeave.minParticipants > 0 || (autoLeave.maxDurationEnforced && Number.isFinite(keepAliveAbove)))
        );
        const snapshot = await this.page.evaluate((extraEnded, checkExit, checkParticipants) => {
          const body = document.body ? document.body.innerText || '' : '';
          const bodyLower = body.toLowerCase();
          const host = window.location.hostname || '';
          const pathname = window.location.pathname || '';

          // 1. Detect left/ended/home screen FIRST so we NEVER auto-click "Rejoin" after leaving intentionally
          const isMeetHome =
            host.includes('meet.google.com') &&
            (/^\/(home|landing)\/?$/i.test(pathname) || pathname === '/');
          let isExitScreen = isMeetHome;
          if (!isExitScreen && checkExit) {
            const exitPhrases = [
              ...extraEnded.map((p) => String(p).toLowerCase()),
              'you left the meeting',
              "you've left the meeting",
              'you’ve left the meeting',
              'returning to home screen',
              'return to home screen',
              'the meeting has ended for everyone',
              'your host ended the meeting',
              'this meeting has been ended by host',
              'you have been removed from the meeting',
              'you’ve been removed from the meeting',
              "you've been removed from this meeting",
              'you’ve been removed from this meeting',
              'the meeting has ended',
            ];
            isExitScreen = exitPhrases.some((phrase) => bodyLower.includes(phrase));
          }
          if (isExitScreen) {
            return { clickedRejoin: false, isExitScreen: true, isMeetHome, isNetworkDropped: false, participantCount: null };
          }

          // 2. Only click "Rejoin" / "Try again" on transient disconnect prompts (NOT after leaving/removal)
          const isNetworkDropped =
            body.includes('You lost your network connection') || body.includes('Unable to join the call');
          if (isNetworkDropped) {
            const buttons = Array.from(document.querySelectorAll('button, [role="button"], a'));
            const rejoinBtn = buttons.find((b) => {
              const text = (b.innerText || '').trim().toLowerCase();
              const aria = (b.getAttribute('aria-label') || '').toLowerCase();
              return text === 'rejoin' || aria.includes('rejoin') || text === 'try again';
            });
            if (rejoinBtn) {
              rejoinBtn.click();
              return { clickedRejoin: true };
            }
          }

          let participantCount = null;
          if (checkParticipants) {
            const peopleBtn = document.querySelector(
              'button[aria-label*="people" i], button[aria-label*="everyone" i], button[aria-label*="participants" i]'
            );
            if (peopleBtn) {
              const match = (peopleBtn.getAttribute('aria-label') || '').match(/\d+/);
              if (match) participantCount = parseInt(match[0], 10);
            }
            if (participantCount === null) {
              const tiles = document.querySelectorAll('[data-participant-id], [data-requested-participant-id]');
              if (tiles.length > 0) participantCount = tiles.length;
            }
          }

          return { clickedRejoin: false, isExitScreen: false, isMeetHome: false, isNetworkDropped, participantCount };
        }, platformEndedPhrases, !!(autoLeave.enabled && autoLeave.onHostExit), shouldCheckParticipants);

        if (typeof snapshot.participantCount === 'number') {
          this.lastParticipantCount = snapshot.participantCount;
        }

        if (snapshot.clickedRejoin) {
          console.log('[MeetBot] Detected on-screen Rejoin button after network drop. Clicked Rejoin!');
          return;
        }

        if (snapshot.isExitScreen) {
          console.log(
            snapshot.isMeetHome
              ? '[MeetBot] Redirected to Google Meet home screen after leaving. Finalizing recording...'
              : '[MeetBot] Left call / host ended / removed from meeting. Finalizing recording...'
          );
          clearInterval(this.monitorInterval);
          await this.leaveAndStop();
          if (typeof onAutoLeave === 'function') onAutoLeave(snapshot.isMeetHome ? 'returned_home' : 'host_ended');
          return;
        }

        if (snapshot.isNetworkDropped) {
          console.warn('[MeetBot] Network connection dropped in meeting.');
          clearInterval(this.monitorInterval);
          if (typeof onUnexpectedDisconnect === 'function') {
            onUnexpectedDisconnect('network_dropped');
            return;
          }
        }

        const { participantCount } = snapshot;

        // Check max scheduled duration, but stay if more than `keepAliveAbove` (default 3) members are still in the call
        if (autoLeave.enabled && autoLeave.maxDurationEnforced && Date.now() - startTime >= maxDurationMs) {
          const hasActiveCrowd =
            typeof participantCount === 'number' &&
            Number.isFinite(keepAliveAbove) &&
            participantCount > keepAliveAbove;

          if (hasActiveCrowd) {
            if (!loggedOvertimeKeepAlive) {
              loggedOvertimeKeepAlive = true;
              console.log(
                `[MeetBot] Scheduled duration (${durationMinutes}m) reached, but ${participantCount} members (> ${keepAliveAbove}) are still in the meeting. Staying until call winds down...`
              );
            }
          } else {
            console.log(`[MeetBot] Max scheduled duration (${durationMinutes}m) reached. Auto-leaving meeting...`);
            clearInterval(this.monitorInterval);
            await this.leaveAndStop();
            if (typeof onAutoLeave === 'function') onAutoLeave('duration_reached');
            return;
          }
        }

        if (autoLeave.minParticipants > 0 && typeof participantCount === 'number') {
          if (participantCount <= autoLeave.minParticipants) {
            if (!lowParticipantStart) {
              lowParticipantStart = Date.now();
              console.log(`[MeetBot] Participants dropped to ${participantCount} (<= ${autoLeave.minParticipants}). Grace timer started...`);
            } else {
              const elapsedGrace = (Date.now() - lowParticipantStart) / 1000;
              const graceNeeded = autoLeave.gracePeriodSec || 60;
              if (elapsedGrace >= graceNeeded) {
                console.log(`[MeetBot] Participant count remained <= ${autoLeave.minParticipants} for ${graceNeeded}s. Auto-leaving meeting...`);
                clearInterval(this.monitorInterval);
                await this.leaveAndStop();
                if (typeof onAutoLeave === 'function') onAutoLeave('min_participants');
                return;
              }
            }
          } else if (lowParticipantStart) {
            console.log(`[MeetBot] Participant count increased to ${participantCount}. Grace timer reset.`);
            lowParticipantStart = null;
          }
        }
      } catch {
        // Ignore transient navigation/evaluation errors inside watcher ticks
      }
    }, TIMING.AUTO_LEAVE_INTERVAL_MS);
  }

  async leaveAndStop() {
    this._closingIntentionally = true;
    if (this.monitorInterval) {
      clearInterval(this.monitorInterval);
      this.monitorInterval = null;
    }

    if (this.page) {
      try {
        await this.page.evaluate(() => {
          const leaveBtn = document.querySelector('button[aria-label*="leave call" i], button[aria-label*="leave meeting" i]');
          if (leaveBtn) leaveBtn.click();
        });
      } catch {}
    }

    return this.stopRecording();
  }

  async stopRecording() {
    if (this.monitorInterval) {
      clearInterval(this.monitorInterval);
      this.monitorInterval = null;
    }

    if (!this.page || !this.isRecording) return;
    console.log('[MeetBot] Dispatching STOP_RECORDING_BOT event...');

    let initialFiles = null;
    try {
      if (fs.existsSync(this.downloadDir)) {
        initialFiles = new Set(fs.readdirSync(this.downloadDir));
      }
    } catch {}

    try {
      await this.page.evaluate(() => {
        window.postMessage({ type: 'STOP_RECORDING_BOT' }, '*');
      });
    } catch {}

    this.isRecording = false;
    console.log(`[MeetBot] Stop command sent. Waiting for downloads in ${this.downloadDir}...`);
    await delay(TIMING.STOP_DOWNLOAD_DELAY_MS);

    const rawResults = await waitForDownloads(this.downloadDir, TIMING.DOWNLOAD_WAIT_TIMEOUT_MS, initialFiles);
    const classLabel = this.options.className || this.options.botName || 'Class Recording';
    const results = renameSessionFiles(this.downloadDir, rawResults, classLabel, {
      segment: this.options.segment || 1,
    });
    const audioHealth = Array.isArray(results?.videos)
      ? results.videos.map((v) => ({ file: path.basename(v), ...checkRecordingAudioHealth(v) }))
      : [];
    writeSessionMetadata(
      this.downloadDir,
      {
        className: classLabel,
        segment: this.options.segment || 1,
        completedAt: new Date().toISOString(),
        audioHealth,
        files: results,
      },
      results?.baseName
    );

    const settings = getSettings();
    if (settings.autoCompressHevc && Array.isArray(results?.videos)) {
      for (const videoPath of results.videos) {
        if (videoPath.toLowerCase().endsWith('.webm')) {
          enqueueHevcCompression(this.downloadDir, path.basename(videoPath));
        }
      }
    }

    return results;
  }

  async close() {
    this._closingIntentionally = true;
    if (this.monitorInterval) {
      clearInterval(this.monitorInterval);
      this.monitorInterval = null;
    }
    if (this.browser) {
      const browser = this.browser;
      this.browser = null;
      this.page = null;
      try {
        await Promise.race([
          browser.close(),
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error('browser.close timeout')), TIMING.BROWSER_CLOSE_TIMEOUT_MS)
          ),
        ]);
      } catch (err) {
        console.warn('[MeetBot] Force-terminating lingering browser process:', err.message);
        try {
          const proc = browser.process();
          if (proc && !proc.killed) {
            proc.kill('SIGKILL');
          }
        } catch {}
      }
    }
  }

  /**
   * Captures a JPEG screenshot of the active meeting tab for the live dashboard viewer.
   * Deduplicates concurrent calls so polling never piles up screenshots.
   */
  async captureLiveFrame(quality = 62) {
    if (!this.page || this.page.isClosed()) {
      return null;
    }
    if (this.lastFramePromise) {
      return this.lastFramePromise;
    }
    this.lastFramePromise = this.page
      .screenshot({ type: 'jpeg', quality, fullPage: false })
      .catch(() => null)
      .finally(() => {
        this.lastFramePromise = null;
      });
    return this.lastFramePromise;
  }

  getLastParticipantCount() {
    return this.lastParticipantCount;
  }

  getControlState() {
    return {
      active: !!(this.page && !this.page.isClosed()),
      isRecording: this.isRecording,
      micMuted: this.micMuted,
      cameraOff: this.cameraOff,
      captionsOn: this.captionsOn,
      platform: this.platform ? { id: this.platform.id, name: this.platform.name } : null,
      url: this.page && !this.page.isClosed() ? this.page.url() : null,
    };
  }

  async toggleMic() {
    if (!this.page || this.page.isClosed()) throw new Error('No active meeting page.');
    this.micMuted = await toggleMediaControl(this.page, this.platform, 'microphone', this.micMuted);
    return this.getControlState();
  }

  async toggleCamera() {
    if (!this.page || this.page.isClosed()) throw new Error('No active meeting page.');
    this.cameraOff = await toggleMediaControl(this.page, this.platform, 'camera', this.cameraOff);
    return this.getControlState();
  }

  async toggleCaptions() {
    if (!this.page || this.page.isClosed()) throw new Error('No active meeting page.');
    try {
      if (this.platform?.id === 'google_meet') {
        await this.page.keyboard.press('c');
      } else {
        const btn = await this.page.$('button[aria-label*="caption" i], button[aria-label*="subtitle" i]');
        if (btn) {
          await btn.click();
        } else {
          await this.page.keyboard.press('c');
        }
      }
    } catch {
      await this.page.keyboard.press('c');
    }
    this.captionsOn = !this.captionsOn;
    return this.getControlState();
  }

  async focusBrowserWindow() {
    if (!this.page || this.page.isClosed()) throw new Error('No active meeting page.');
    // If Chrome was launched off-screen in background mode, restore it onto the primary display first
    try {
      const cdp = await this.page.target().createCDPSession();
      const { windowId } = await cdp.send('Browser.getWindowForTarget');
      await cdp.send('Browser.setWindowBounds', {
        windowId,
        bounds: { left: 80, top: 60, width: 1280, height: 820, windowState: 'normal' },
      });
      await cdp.detach();
    } catch {}
    await this.page.bringToFront();
    return this.getControlState();
  }
}

module.exports = {
  MeetRecorderBot,
  BOT_ERROR_CODES,
};
