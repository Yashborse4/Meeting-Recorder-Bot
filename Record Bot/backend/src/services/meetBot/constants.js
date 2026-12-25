/**
 * backend/src/services/meetBot/constants.js
 * Centralized error codes, timing constants, and shared helpers for meeting automation.
 */

const BOT_ERROR_CODES = Object.freeze({
  BOT_ERROR: 'BOT_ERROR',
  BOT_NOT_LAUNCHED: 'BOT_NOT_LAUNCHED',
  AUTH_REQUIRED: 'AUTH_REQUIRED',
  DENIED: 'DENIED',
  INVALID_MEETING: 'INVALID_MEETING',
  LOBBY_TIMEOUT: 'LOBBY_TIMEOUT',
  PAGE_CLOSED: 'PAGE_CLOSED',
  CONNECTION_LOST: 'CONNECTION_LOST',
  RECORDING_START_FAILED: 'RECORDING_START_FAILED',
});

const TIMING = Object.freeze({
  GOTO_TIMEOUT_MS: 60000,
  RELOAD_TIMEOUT_MS: 30000,
  NETWORK_IDLE_TIMEOUT_MS: 8000,
  NETWORK_IDLE_WINDOW_MS: 1000,
  INITIAL_PAGE_SETTLE_MS: 4000,
  RELOAD_SETTLE_MS: 4000,
  POPUP_DISMISS_SETTLE_MS: 1200,
  NAME_CLICK_SETTLE_MS: 300,
  NAME_TYPE_DELAY_MS: 40,
  NAME_SUBMIT_SETTLE_MS: 1500,
  DEVICE_TOGGLE_SETTLE_MS: 800,
  PRE_JOIN_CLICK_SETTLE_MS: 800,
  POST_JOIN_CLICK_SETTLE_MS: 3500,
  POST_LOBBY_CLICK_SETTLE_MS: 3000,
  LOBBY_CLICK_COOLDOWN_MS: 6000,
  POLL_INTERVAL_MS: 1500,
  ADMISSION_POLL_INTERVAL_MS: 2000,
  AUTO_RELOAD_INTERVAL_MS: 30000,
  START_RECORDING_SETTLE_MS: 1500,
  STOP_DOWNLOAD_DELAY_MS: 2000,
  DOWNLOAD_WAIT_TIMEOUT_MS: 45000,
  AUTO_LEAVE_INTERVAL_MS: 4000,
  BROWSER_CLOSE_TIMEOUT_MS: 5000,
  DEFAULT_LOBBY_WAIT_MIN: 15,
  MAX_EVAL_ERRORS: 5,
  MAX_LOBBY_TICKS: 20,
  MAX_JOIN_POLL_ATTEMPTS: 15,
  MIN_TICKS_BEFORE_TERMINAL_ERROR: 2,
});

const DEFAULT_MEDIA_SELECTORS = Object.freeze({
  camera: [
    'button[data-promo-anchor-id="yhZxwc"]',
    'button[jsname="psRWwc"]',
    'button[aria-label*="turn off camera" i]',
    'button[aria-label*="stop video" i]',
    'button[aria-label*="camera" i]',
    'button[aria-label*="video" i]',
  ],
  microphone: [
    'button[data-promo-anchor-id="aSBQL"]',
    'button[jsname="hw0c9"]',
    'button[aria-label*="turn off microphone" i]',
    'button[aria-label*="mute microphone" i]',
    'button[aria-label*="microphone" i]',
    'button[data-is-muted][aria-label*="mic" i]',
  ],
});

/**
 * Creates a typed Error carrying a machine-readable `code`.
 * @param {string} message
 * @param {string} [code]
 * @returns {Error & { code: string }}
 */
function createBotError(message, code = BOT_ERROR_CODES.BOT_ERROR) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/**
 * Returns a positive finite lobby wait timeout in minutes, or the fallback default.
 * @param {unknown} value
 * @param {number} [fallback]
 * @returns {number}
 */
function resolveLobbyTimeoutMin(value, fallback = TIMING.DEFAULT_LOBBY_WAIT_MIN) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : fallback;
}

/**
 * Promise-based delay helper.
 * @param {number} ms
 * @returns {Promise<void>}
 */
function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

module.exports = {
  BOT_ERROR_CODES,
  TIMING,
  DEFAULT_MEDIA_SELECTORS,
  createBotError,
  resolveLobbyTimeoutMin,
  delay,
};
