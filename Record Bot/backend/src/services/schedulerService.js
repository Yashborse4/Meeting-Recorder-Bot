/**
 * backend/src/services/schedulerService.js
 * Timetable daemon, active recording session manager, 3-attempt rejoin loop, and schedule monitoring
 */

const { MeetRecorderBot } = require('./meetBot');
const { getSettings } = require('../models/settingsModel');
const { loadTimetable, getNextUpcoming } = require('../models/timetableModel');
const { getAccountStatus } = require('../models/accountModel');
const { isCompressionActive, checkLowDiskSpace } = require('./postProcessService');
const { notifyDesktop } = require('../utils/notifier');
const config = require('../config');
const {
  getISTDate,
  normalizeTimeTo24,
  formatTimeTo12IST,
} = require('../utils/timeUtils');

const PREP_LEAD_MINUTES = 6;       // Start preparing 6 minutes before scheduled start
const PREJOIN_LEAD_MINUTES = 2;    // Join waiting room 2 minutes before scheduled start
const LATE_JOIN_GRACE_MINUTES = 15; // Catch up if laptop wakes up within 15m after start
const NEAR_POLL_MS = 15 * 1000;       // 15s poll when a meeting is within 10 minutes
const IDLE_POLL_MS = 5 * 60 * 1000;   // 5m low-resource sleep when idle
const NEAR_WINDOW_MINUTES = 10;

let activeRecordingState = null;
let activeBotInstance = null;
let activeStopTimer = null;
let isMidSessionRejoining = false;
let isDaemonRunning = false;
let daemonTimer = null;
let currentPollMs = IDLE_POLL_MS;
let preparingClassInfo = null;
const preparedToday = new Set(); // Prevents duplicate prep logs on the same day
const recordedToday = new Set(); // Prevents duplicate recordings on the same day

/**
 * Computes minutes from current IST HH:MM until target HH:MM (today).
 * Positive = upcoming, 0 = right now, negative = already passed.
 */
function minutesUntilHHMM(currentHHMM, targetHHMM) {
  const [ch, cm] = String(currentHHMM || '00:00').split(':').map(Number);
  const [th, tm] = String(targetHHMM || '00:00').split(':').map(Number);
  if (![ch, cm, th, tm].every(Number.isFinite)) return null;
  return (th * 60 + tm) - (ch * 60 + cm);
}

/**
 * Returns current status of scheduler daemon, live session, upcoming class, and IST time
 * @returns {object}
 */
function getStatus() {
  const ist = getISTDate();
  const timetable = loadTimetable();
  const compressing = isCompressionActive();

  let activeInfo = null;
  // Auto-clean stale session state if the user closed the browser manually
  if (activeBotInstance && (!activeBotInstance.page || activeBotInstance.page.isClosed())) {
    activeBotInstance = null;
    activeRecordingState = null;
  }

  if (activeRecordingState) {
    const isActuallyRecording = !!(activeBotInstance && activeBotInstance.isRecording);
    const elapsed = activeRecordingState.joinedAt
      ? Date.now() - activeRecordingState.joinedAt
      : Date.now() - activeRecordingState.startedAt;
    const remainingMs = Math.max(0, activeRecordingState.durationMs - elapsed);
    const elapsedMinutes = Math.floor(elapsed / 60000);
    const elapsedSeconds = Math.floor((elapsed % 60000) / 1000);

    activeInfo = {
      ...activeRecordingState,
      isRecording: isActuallyRecording,
      elapsedMs: elapsed,
      remainingMs,
      elapsedStr: !isActuallyRecording && activeRecordingState.joinedAt
        ? 'Recording saved'
        : activeRecordingState.joinedAt
          ? `${elapsedMinutes}m ${elapsedSeconds}s`
          : 'Waiting for host...',
    };
  }

  let mode = 'idle';
  if (activeInfo?.isRecording) mode = 'recording';
  else if (activeInfo) mode = 'in_meeting';
  else if (preparingClassInfo) mode = 'preparing';
  else if (compressing) mode = 'compressing';

  return {
    daemonRunning: isDaemonRunning,
    mode,
    idleOptimized: mode === 'idle',
    isCompressing: compressing,
    prepLeadMinutes: PREP_LEAD_MINUTES,
    prejoinLeadMinutes: PREJOIN_LEAD_MINUTES,
    nextPollMs: currentPollMs,
    preparingClass: preparingClassInfo,
    activeRecording: activeInfo,
    nextClass: getNextUpcoming(timetable),
    currentTime: ist.hhmm,
    currentTime12: ist.time12,
    currentDay: ist.dayFullName,
    timezone: 'Asia/Kolkata (IST)',
    timetableCount: timetable.length,
    activeCount: timetable.filter((c) => c.enabled).length,
  };
}

/**
 * Derives effective auto-leave options based on class-specific rules
 * @param {object} item
 * @param {object} [baseSettings]
 * @returns {object}
 */
function getAutoLeaveForClass(item, baseSettings = {}) {
  const base = { ...(baseSettings || {}), enabled: true };
  const condition = item.leaveCondition || 'both';
  const threshold = parseInt(item.leaveParticipantThreshold || base.minParticipants || '5', 10);

  if (condition === 'endTime') {
    // Leave strictly at Class End Time (disables low-participant auto-leave)
    return {
      ...base,
      maxDurationEnforced: true,
      minParticipants: 0,
    };
  } else if (condition === 'participants') {
    // Leave when participants drop below threshold
    return {
      ...base,
      maxDurationEnforced: false,
      minParticipants: threshold,
    };
  } else {
    // 'both': Leave when participants drop below threshold OR when End Time is reached
    return {
      ...base,
      maxDurationEnforced: true,
      minParticipants: threshold,
    };
  }
}

/**
 * Initiates a meeting recording session with up to 3 automatic join attempts
 * @param {string} link
 * @param {number} [durationMinutes]
 * @param {string} [name]
 * @param {object} [customAutoLeave]
 * @returns {Promise<object>}
 */
async function startManualSession(link, durationMinutes = 60, name = 'Manual Recording', customAutoLeave = null) {
  if (activeBotInstance) {
    throw new Error('A recording session is already currently active!');
  }

  const settings = getSettings();
  const downloadDir = config.getDownloadDir();
  const disk = checkLowDiskSpace(downloadDir);
  if (disk.ok && disk.low) {
    const warnMsg = `Low disk space (${disk.freeMB} MB free in ${downloadDir}). Recording may run out of space.`;
    console.warn(`[SchedulerService] ${warnMsg}`);
    notifyDesktop('Low Disk Space Warning', warnMsg);
  }
  const maxRetries = settings.rejoinRetries !== undefined ? Math.max(1, parseInt(settings.rejoinRetries, 10)) : 5;
  const retryDelaySec = settings.rejoinDelaySec !== undefined ? Math.max(1, parseInt(settings.rejoinDelaySec, 10)) : 10;
  const durationMs = durationMinutes * 60 * 1000;

  const effectiveAutoLeave = {
    ...settings.autoLeave,
    ...(customAutoLeave || {}),
  };

  activeRecordingState = {
    name,
    link,
    startedAt: Date.now(),
    joinedAt: null,
    durationMinutes,
    durationMs,
    attempt: 1,
    maxRetries,
    status: `Joining class (Attempt 1/${maxRetries})...`,
  };

  let bot = null;
  let lastError = null;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    activeRecordingState.attempt = attempt;
    activeRecordingState.status = attempt === 1
      ? `Joining class (Attempt 1/${maxRetries})...`
      : `Rejoining class (Attempt ${attempt}/${maxRetries})...`;

    console.log(`[SchedulerService] ${activeRecordingState.status} - "${name}"`);

    bot = new MeetRecorderBot({
      className: name,
      segment: 1,
      botName: `${name} Bot`,
      muteMicOnJoin: settings.muteMicOnJoin !== false,
      turnOffCameraOnJoin: settings.turnOffCameraOnJoin !== false,
      autoLeave: effectiveAutoLeave,
      maxLobbyWaitMin: settings.maxLobbyWaitMin || 15,
    });
    activeBotInstance = bot;

    try {
      await bot.launch();

      const onStatusUpdate = (statusText) => {
        if (activeRecordingState) {
          activeRecordingState.status = statusText;
        }
      };

      // Waits for host to admit bot into the class before returning
      await bot.joinMeeting(link, onStatusUpdate);

      const onAutoLeave = async (reason) => {
        console.log(`[SchedulerService] Auto-leave triggered (${reason}) for "${name}". Finalizing session...`);
        await stopActiveSession().catch(() => {});
      };

      const onUnexpectedDisconnect = async (reason) => {
        console.warn(`[SchedulerService] Unexpected disconnect/crash (${reason}) during "${name}".`);
        if (settings.autoRejoinOnDisconnect !== false && activeRecordingState) {
          handleMidSessionRejoin(link, durationMinutes, name, reason);
        } else {
          await stopActiveSession().catch(() => {});
        }
      };

      // Recording strictly starts only AFTER host admits the bot into class
      await bot.startRecording(durationMinutes, onAutoLeave, onUnexpectedDisconnect, onStatusUpdate);

      activeRecordingState.joinedAt = Date.now();
      activeRecordingState.status = 'Recording live';
      console.log(`[SchedulerService] Host let bot in! Recording live for: "${name}" (Attempt ${attempt}/${maxRetries})`);

      // Set auto-stop check starting from actual joined time.
      // If more than `keepAliveAbove` (default 3) members are still in the meeting, keep recording!
      const keepAliveAbove =
        effectiveAutoLeave.keepAliveIfParticipantsAbove !== undefined
          ? Number(effectiveAutoLeave.keepAliveIfParticipantsAbove)
          : 3;
      const scheduleAutoStop = (waitMs) => {
        if (activeStopTimer) clearTimeout(activeStopTimer);
        activeStopTimer = setTimeout(async () => {
          if (activeBotInstance !== bot) return;
          const count = typeof bot.getLastParticipantCount === 'function' ? bot.getLastParticipantCount() : null;
          if (typeof count === 'number' && Number.isFinite(keepAliveAbove) && count > keepAliveAbove) {
            console.log(
              `[SchedulerService] Scheduled duration (${durationMinutes}m) elapsed for "${name}", but ${count} members (> ${keepAliveAbove}) remain. Checking again in 2m...`
            );
            scheduleAutoStop(2 * 60 * 1000);
            return;
          }
          console.log(`[SchedulerService] Scheduled duration (${durationMinutes}m) reached. Auto-stopping.`);
          await stopActiveSession().catch(() => {});
        }, waitMs);
      };
      scheduleAutoStop(durationMs);

      return { ok: true, name, link, durationMinutes, attempt, maxRetries };
    } catch (err) {
      lastError = err;
      console.error(`[SchedulerService] Attempt ${attempt}/${maxRetries} failed for "${name}":`, err.message);

      if (bot) {
        try { await bot.close(); } catch {}
        bot = null;
      }
      activeBotInstance = null;

      const errCode = String(err?.code || '');
      const errMsg = String(err?.message || 'Unknown error');
      const nonRetryableCodes = new Set(['AUTH_REQUIRED', 'DENIED', 'INVALID_MEETING', 'LOBBY_TIMEOUT', 'PROFILE_LOCKED']);
      const isNonRetryable =
        nonRetryableCodes.has(errCode) ||
        /requires signing in|denied request|invalid.*meeting link|timed out waiting .* for host|currently in use/i.test(errMsg);

      if (attempt < maxRetries && !isNonRetryable) {
        const shortErr = errMsg.slice(0, 80);
        activeRecordingState.status = `Attempt ${attempt}/${maxRetries} failed (${shortErr}). Retrying rejoin in ${retryDelaySec}s...`;
        console.log(`[SchedulerService] Waiting ${retryDelaySec}s before attempt ${attempt + 1}/${maxRetries}...`);
        await new Promise((r) => setTimeout(r, retryDelaySec * 1000));
      } else if (isNonRetryable) {
        activeRecordingState.status = errMsg;
        if (errCode === 'AUTH_REQUIRED') {
          notifyDesktop('Sign-In Required', `Could not join "${name}" — please sign in to Google in Settings.`);
        } else if (errCode === 'LOBBY_TIMEOUT') {
          notifyDesktop('Meeting Join Timed Out', `Host did not admit you to "${name}".`);
        }
        activeBotInstance = null;
        activeRecordingState = null;
        throw err;
      }
    }
  }

  // All retries failed
  activeBotInstance = null;
  activeRecordingState = null;
  throw new Error(`Failed to join class "${name}" after ${maxRetries} attempts. Last error: ${lastError?.message || 'Unknown'}`);
}

const CRASH_RESTART_DELAY_MS = 5000;

/**
 * Handles automatic crash/disconnect recovery mid-session:
 * 1. Flushes & saves the previous recording segment (best-effort, capped timeout).
 * 2. Closes the crashed browser instance.
 * 3. Waits 5 seconds before starting a brand-new recording segment so nothing is lost.
 * @param {string} link
 * @param {number} durationMinutes
 * @param {string} name
 * @param {string} [reason]
 */
async function handleMidSessionRejoin(link, durationMinutes, name, reason = 'disconnect') {
  if (isMidSessionRejoining || !activeRecordingState) return;
  isMidSessionRejoining = true;

  const settings = getSettings();
  const downloadDir = config.getDownloadDir();
  const disk = checkLowDiskSpace(downloadDir);
  if (disk.ok && disk.low) {
    const warnMsg = `Low disk space (${disk.freeMB} MB free in ${downloadDir}). Recording may run out of space.`;
    console.warn(`[SchedulerService] ${warnMsg}`);
    notifyDesktop('Low Disk Space Warning', warnMsg);
  }
  const maxRetries = settings.rejoinRetries !== undefined ? Math.max(1, parseInt(settings.rejoinRetries, 10)) : 5;
  const retryDelaySec = settings.rejoinDelaySec !== undefined ? Math.max(1, parseInt(settings.rejoinDelaySec, 10)) : 10;
  const nextSegment = (activeRecordingState.segment || 1) + 1;

  console.warn(
    `[SchedulerService] Recording interrupted (${reason}) for "${name}". Saving old segment and starting Part ${nextSegment} in ${CRASH_RESTART_DELAY_MS / 1000}s...`
  );
  notifyDesktop(
    'Recording Interrupted — Recovering',
    `Saved previous part of "${name}". Starting Part ${nextSegment} in 5s.`
  );

  // 1. Best-effort flush & save of the old recording segment before closing the browser
  if (activeBotInstance) {
    const oldBot = activeBotInstance;
    activeBotInstance = null;
    if (activeRecordingState) {
      activeRecordingState.status = 'Saving previous recording segment...';
    }
    try {
      await Promise.race([
        oldBot.stopRecording(),
        new Promise((resolve) => setTimeout(resolve, 15000)),
      ]);
      console.log(`[SchedulerService] Old recording segment saved for "${name}".`);
    } catch (saveErr) {
      console.warn(`[SchedulerService] Could not flush old recording cleanly: ${saveErr.message}`);
    }
    try {
      await oldBot.close();
    } catch {}
  }

  // 2. Wait 5 seconds before launching the new recording segment
  if (!activeRecordingState) {
    isMidSessionRejoining = false;
    return;
  }
  activeRecordingState.status = `Saved previous segment. Starting Part ${nextSegment} in ${CRASH_RESTART_DELAY_MS / 1000}s...`;
  await new Promise((r) => setTimeout(r, CRASH_RESTART_DELAY_MS));

  if (!activeRecordingState) {
    isMidSessionRejoining = false;
    return;
  }

  const elapsed = Date.now() - (activeRecordingState.joinedAt || activeRecordingState.startedAt || Date.now());
  const remainingMinutes = Math.max(5, Math.ceil((activeRecordingState.durationMs - elapsed) / 60000));

  for (let retry = 1; retry <= maxRetries; retry++) {
    if (!activeRecordingState) break; // Terminated manually
    activeRecordingState.status = `Starting Part ${nextSegment} after ${reason} (Attempt ${retry}/${maxRetries})...`;

    try {
      const bot = new MeetRecorderBot({
        className: name,
        segment: nextSegment,
        botName: `${name} Bot`,
        muteMicOnJoin: settings.muteMicOnJoin !== false,
        turnOffCameraOnJoin: settings.turnOffCameraOnJoin !== false,
        autoLeave: settings.autoLeave,
        maxLobbyWaitMin: settings.maxLobbyWaitMin || 15,
      });
      activeBotInstance = bot;

      await bot.launch();

      const onStatusUpdate = (statusText) => {
        if (activeRecordingState) activeRecordingState.status = statusText;
      };
      await bot.joinMeeting(link, onStatusUpdate);

      await bot.startRecording(
        remainingMinutes,
        async () => { await stopActiveSession({ leaveMeeting: true }).catch(() => {}); },
        (nextReason) => { handleMidSessionRejoin(link, remainingMinutes, name, nextReason); },
        onStatusUpdate
      );

      activeRecordingState.segment = nextSegment;
      activeRecordingState.joinedAt = Date.now();
      activeRecordingState.status = `Recording live (Part ${nextSegment})`;
      console.log(`[SchedulerService] Recovered "${name}" — Part ${nextSegment} is now recording live!`);
      isMidSessionRejoining = false;
      return;
    } catch (e) {
      console.warn(`[SchedulerService] Mid-session recovery attempt ${retry}/${maxRetries} failed:`, e.message);
      if (activeBotInstance) {
        try { await activeBotInstance.close(); } catch {}
        activeBotInstance = null;
      }
      if (retry < maxRetries && activeRecordingState) {
        const shortErr = String(e?.message || 'Unknown error').slice(0, 80);
        activeRecordingState.status = `Recovery attempt ${retry}/${maxRetries} failed (${shortErr}). Retrying in ${retryDelaySec}s...`;
        await new Promise((r) => setTimeout(r, retryDelaySec * 1000));
      }
    }
  }

  console.error(`[SchedulerService] Exhausted all ${maxRetries} rejoin attempts for "${name}". Ending session.`);
  isMidSessionRejoining = false;
  activeBotInstance = null;
  activeRecordingState = null;
}

/**
 * Halts any active recording session, dispatches stop events, and collects output files.
 * @param {{ leaveMeeting?: boolean }} [options]
 *   - leaveMeeting=true (default): stop recording, leave the call, and close the browser.
 *   - leaveMeeting=false: stop & save recording while keeping the browser open inside the meeting.
 * @returns {Promise<object>}
 */
async function stopActiveSession(options = {}) {
  const leaveMeeting = options?.leaveMeeting !== false;

  if (activeStopTimer) {
    clearTimeout(activeStopTimer);
    activeStopTimer = null;
  }
  isMidSessionRejoining = false;

  if (!activeBotInstance) {
    return { ok: false, message: 'No recording is currently active.' };
  }

  const bot = activeBotInstance;
  const session = activeRecordingState;

  console.log(
    `[SchedulerService] Stopping session for "${session?.name || 'Meeting'}" (leaveMeeting: ${leaveMeeting})...`
  );
  try {
    const results = leaveMeeting
      ? await bot.leaveAndStop()
      : await bot.stopRecording();

    if (!leaveMeeting && activeRecordingState) {
      activeRecordingState.isRecording = false;
      activeRecordingState.status = 'Recording saved (still in meeting)';
    }
    return { ok: true, leaveMeeting, results };
  } finally {
    if (leaveMeeting) {
      try { await bot.close(); } catch {}
      activeBotInstance = null;
      activeRecordingState = null;
    } else if (bot.page && bot.page.isClosed()) {
      activeBotInstance = null;
      activeRecordingState = null;
    }
  }
}

/**
 * Checks scheduled timetable entries against current IST time:
 * - Prepares 6 minutes before start (verifies browser + account readiness)
 * - Joins waiting room 2 minutes before start
 * Returns the recommended sleep duration (ms) for adaptive low-resource idling.
 */
async function checkAndTriggerSchedule() {
  if (activeBotInstance) {
    preparingClassInfo = null;
    return NEAR_POLL_MS;
  }

  const timetable = loadTimetable();
  const ist = getISTDate();
  const todayStr = ist.isoDate;
  const currentDay = ist.dayName;
  const currentHHMM = ist.hhmm;

  // Prune stale keys from previous days
  for (const key of recordedToday) {
    if (!key.includes(todayStr)) recordedToday.delete(key);
  }
  for (const key of preparedToday) {
    if (!key.includes(todayStr)) preparedToday.delete(key);
  }

  let soonestDiffMin = Infinity;
  let activePrep = null;

  for (const item of timetable) {
    if (!item.enabled) continue;

    const itemDays = (Array.isArray(item.days) ? item.days : [item.days]).map((d) =>
      String(d).toLowerCase().trim().slice(0, 3)
    );
    const isToday =
      itemDays.includes(currentDay) ||
      itemDays.includes('all') ||
      itemDays.includes('*');
    if (!isToday) continue;

    const normalizedItemTime = normalizeTimeTo24(item.time);
    const diffMin = minutesUntilHHMM(currentHHMM, normalizedItemTime);
    if (diffMin === null) continue;

    const sessionKey = `${item.id || item.name}_${todayStr}_${normalizedItemTime}`;
    if (recordedToday.has(sessionKey)) continue;

    if (diffMin >= -LATE_JOIN_GRACE_MINUTES && diffMin < soonestDiffMin) {
      soonestDiffMin = diffMin;
    }

    // 1. Pre-join & late-wake catch-up window (2m early through 15m late if laptop slept)
    if (diffMin <= PREJOIN_LEAD_MINUTES && diffMin >= -LATE_JOIN_GRACE_MINUTES) {
      recordedToday.add(sessionKey);
      preparingClassInfo = null;
      const displayTime = item.timeRange || item.time12 || formatTimeTo12IST(normalizedItemTime);
      const settings = getSettings();
      const autoLeaveConfig = getAutoLeaveForClass(item, settings.autoLeave);
      const extraWaitBuffer = Math.max(0, diffMin);
      const lateMinutes = diffMin < 0 ? Math.abs(diffMin) : 0;

      console.log('\n========================================================================');
      console.log(
        lateMinutes > 0
          ? `[SchedulerService] Late wake catch-up for "${item.name}" (${displayTime}) — joining ${lateMinutes}m after start!`
          : `[SchedulerService] Pre-joining "${item.name}" (${displayTime}) — ${diffMin > 0 ? `${diffMin}m early for waiting room` : 'starting now'}!`
      );
      console.log(`[SchedulerService] Link: ${item.link}`);
      console.log(`[SchedulerService] Allowed Window: ${item.formattedDuration || (item.duration || 60) + ' minutes'}`);
      console.log(`[SchedulerService] Auto-Leave Rule: ${item.leaveRuleText || 'Default'}`);
      console.log('========================================================================\n');

      const adjustedDuration = lateMinutes > 0
        ? Math.max(5, (item.duration || 60) - lateMinutes)
        : (item.duration || 60) + extraWaitBuffer;
      startManualSession(item.link, adjustedDuration, item.name, autoLeaveConfig).catch((err) => {
        console.error(`[SchedulerService Error starting ${item.name}]:`, err.message);
      });
      return NEAR_POLL_MS;
    }

    // 2. Prep window: 6 minutes before start, verify browser & account readiness
    if (diffMin <= PREP_LEAD_MINUTES && diffMin > PREJOIN_LEAD_MINUTES) {
      activePrep = {
        name: item.name,
        startTime: normalizedItemTime,
        minutesUntilStart: diffMin,
        minutesUntilJoin: Math.max(0, diffMin - PREJOIN_LEAD_MINUTES),
      };

      if (!preparedToday.has(sessionKey)) {
        preparedToday.add(sessionKey);
        const browserPath = config.getExecutablePath();
        const account = getAccountStatus();
        console.log(
          `[SchedulerService] Preparing for "${item.name}" (${diffMin}m until start; joining waiting room in ${diffMin - PREJOIN_LEAD_MINUTES}m). ` +
          `Browser: ${browserPath ? 'ready' : 'MISSING'}, Account: ${account.connected ? account.account?.email : 'NOT connected'}`
        );
        if (!account.connected) {
          notifyDesktop('Sign-In Needed Soon', `"${item.name}" starts in ${diffMin}m, but no Google account is connected.`);
        }
      }
    }
  }

  preparingClassInfo = activePrep;

  // Low-resource adaptive sleep: 15s when a class is within 10m, else up to 5m
  if (soonestDiffMin <= NEAR_WINDOW_MINUTES) {
    return NEAR_POLL_MS;
  }
  if (Number.isFinite(soonestDiffMin)) {
    const msUntilPrep = Math.max(NEAR_POLL_MS, (soonestDiffMin - PREP_LEAD_MINUTES - 1) * 60 * 1000);
    return Math.min(IDLE_POLL_MS, msUntilPrep);
  }
  return IDLE_POLL_MS;
}

function scheduleNextTick(delayMs) {
  if (!isDaemonRunning) return;
  if (daemonTimer) clearTimeout(daemonTimer);
  currentPollMs = delayMs;
  daemonTimer = setTimeout(async () => {
    if (!isDaemonRunning) return;
    let nextDelay = IDLE_POLL_MS;
    try {
      nextDelay = await checkAndTriggerSchedule();
    } catch (err) {
      console.warn('[SchedulerService] Tick error:', err.message);
      nextDelay = NEAR_POLL_MS;
    }
    scheduleNextTick(nextDelay);
  }, delayMs);
  if (typeof daemonTimer.unref === 'function') {
    daemonTimer.unref();
  }
}

/**
 * Wakes the scheduler immediately (e.g. after a timetable change).
 */
function wakeScheduler() {
  if (!isDaemonRunning) return;
  scheduleNextTick(1000);
}

/**
 * Starts background daemon using adaptive low-resource scheduling.
 */
function startSchedulerDaemon() {
  if (isDaemonRunning) return;
  isDaemonRunning = true;
  console.log(
    `[SchedulerService] Adaptive daemon active (prep: ${PREP_LEAD_MINUTES}m before, pre-join: ${PREJOIN_LEAD_MINUTES}m before, idle sleep: ${IDLE_POLL_MS / 60000}m).`
  );

  checkAndTriggerSchedule()
    .then((nextDelay) => scheduleNextTick(nextDelay))
    .catch(() => scheduleNextTick(NEAR_POLL_MS));
}

/**
 * Pauses background timetable daemon
 */
function stopSchedulerDaemon() {
  isDaemonRunning = false;
  preparingClassInfo = null;
  if (daemonTimer) {
    clearTimeout(daemonTimer);
    daemonTimer = null;
  }
  console.log('[SchedulerService] Timetable daemon paused.');
}

function getActiveBot() {
  return activeBotInstance;
}

/**
 * Starts a new recording segment inside the already-open meeting tab (after Stop & Stay).
 * @returns {Promise<object>}
 */
async function resumeActiveSession() {
  if (!activeBotInstance || !activeBotInstance.page || activeBotInstance.page.isClosed()) {
    throw new Error('No open meeting tab available to resume recording.');
  }
  if (activeBotInstance.isRecording) {
    return { ok: true, alreadyRecording: true, status: 'Already recording live' };
  }

  const bot = activeBotInstance;
  const name = activeRecordingState?.name || 'Meeting';
  const link = activeRecordingState?.link || bot.page.url();
  const nextSegment = (activeRecordingState?.segment || 1) + 1;
  const settings = getSettings();
  const remainingMinutes = Math.max(
    10,
    activeRecordingState?.durationMinutes || 60
  );

  bot.options.segment = nextSegment;
  bot._closingIntentionally = false;

  const onStatusUpdate = (statusText) => {
    if (activeRecordingState) activeRecordingState.status = statusText;
  };
  await bot.startRecording(
    remainingMinutes,
    async () => { await stopActiveSession({ leaveMeeting: true }).catch(() => {}); },
    (reason) => { handleMidSessionRejoin(link, remainingMinutes, name, reason); },
    onStatusUpdate
  );

  if (activeRecordingState) {
    activeRecordingState.segment = nextSegment;
    activeRecordingState.isRecording = true;
    activeRecordingState.joinedAt = Date.now();
    activeRecordingState.status = `Recording live (Part ${nextSegment})`;
  }
  return { ok: true, segment: nextSegment, status: `Recording live (Part ${nextSegment})` };
}

module.exports = {
  PREP_LEAD_MINUTES,
  PREJOIN_LEAD_MINUTES,
  LATE_JOIN_GRACE_MINUTES,
  getStatus,
  getActiveBot,
  startManualSession,
  resumeActiveSession,
  stopActiveSession,
  startSchedulerDaemon,
  stopSchedulerDaemon,
  wakeScheduler,
  checkAndTriggerSchedule,
  getAutoLeaveForClass,
};
