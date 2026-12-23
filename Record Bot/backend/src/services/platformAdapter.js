/**
 * backend/src/services/platformAdapter.js
 * Multi-platform meeting detection and DOM selector adapters for:
 * - Google Meet
 * - Microsoft Teams
 * - Zoom Web Client
 * - Cisco Webex
 */

const PLATFORM_DEFINITIONS = {
  google_meet: {
    id: 'google_meet',
    name: 'Google Meet',
    hostPatterns: [/meet\.google\.com/i],
    selectors: {
      leaveButtons: [
        'button[aria-label*="Leave call" i]',
        'button[aria-label*="Leave meeting" i]',
        'button[data-tooltip*="Leave call" i]',
      ],
      joinButtons: [
        'button[aria-label*="Join now" i]',
        'button[aria-label*="Ask to join" i]',
      ],
      micButtons: [
        'button[aria-label*="microphone" i]',
        'button[data-is-muted][aria-label*="mic" i]',
      ],
      cameraButtons: [
        'button[aria-label*="camera" i]',
        'button[aria-label*="video" i]',
      ],
      nameInputs: [
        'input[type="text"][placeholder*="name" i]',
        'input[aria-label*="Your name" i]',
      ],
      participantCount: [
        '[aria-label*="participant" i]',
        '[aria-label*="people" i]',
        '[data-participant-count]',
      ],
    },
    endedPhrases: [
      'you left the meeting',
      'you\'ve left the meeting',
      'meeting has ended',
      'the call ended',
      'removed from the meeting',
      'host ended the meeting',
    ],
    lobbyPhrases: [
      'asking to be let in',
      'waiting for the host',
      'someone will let you in',
    ],
  },

  microsoft_teams: {
    id: 'microsoft_teams',
    name: 'Microsoft Teams',
    hostPatterns: [/teams\.microsoft\.com/i, /teams\.live\.com/i],
    selectors: {
      leaveButtons: [
        'button#hangup-button',
        'button[data-tid="call-hangup"]',
        'button[aria-label*="Leave" i]',
        'button[aria-label*="Hang up" i]',
      ],
      joinButtons: [
        'button[data-tid="prejoin-join-button"]',
        'button[aria-label*="Join now" i]',
      ],
      micButtons: [
        'button[data-tid="toggle-mute"]',
        'button[aria-label*="microphone" i]',
        'button[aria-label*="Mute" i]',
      ],
      cameraButtons: [
        'button[data-tid="toggle-video"]',
        'button[aria-label*="camera" i]',
      ],
      nameInputs: [
        'input[data-tid="prejoin-display-name-input"]',
        'input[placeholder*="name" i]',
      ],
      participantCount: [
        'button[data-tid="call-roster-button"]',
        '[aria-label*="participants" i]',
        '[aria-label*="people" i]',
      ],
    },
    endedPhrases: [
      'you left',
      'call ended',
      'meeting ended',
      'removed from the meeting',
    ],
    lobbyPhrases: [
      'someone in the meeting should let you in',
      'waiting in the lobby',
    ],
  },

  zoom: {
    id: 'zoom',
    name: 'Zoom',
    hostPatterns: [/\.zoom\.us/i, /app\.zoom\.us/i],
    selectors: {
      leaveButtons: [
        'button.footer__leave-btn',
        'button[aria-label*="Leave" i]',
        'button[aria-label*="End meeting" i]',
      ],
      joinButtons: [
        'button.preview-join-button',
        'button[type="submit"]',
      ],
      micButtons: [
        'button.join-audio-container__btn',
        'button[aria-label*="mute" i]',
        'button[aria-label*="audio" i]',
      ],
      cameraButtons: [
        'button.send-video-container__btn',
        'button[aria-label*="video" i]',
      ],
      nameInputs: [
        'input#input-for-name',
        'input#inputname',
        'input[placeholder*="name" i]',
      ],
      participantCount: [
        '.footer-button__number-counter',
        'button[aria-label*="participants" i]',
      ],
    },
    endedPhrases: [
      'this meeting has been ended by host',
      'you have left the meeting',
      'meeting ended',
      'removed from this meeting',
    ],
    lobbyPhrases: [
      'please wait, the meeting host will let you in soon',
      'waiting room',
    ],
  },

  webex: {
    id: 'webex',
    name: 'Cisco Webex',
    hostPatterns: [/\.webex\.com/i],
    selectors: {
      leaveButtons: [
        'button[data-test="leave-button"]',
        'button[aria-label*="Leave" i]',
        'button[aria-label*="End meeting" i]',
      ],
      joinButtons: [
        'button[data-test="join-button"]',
        'button[aria-label*="Join meeting" i]',
      ],
      micButtons: [
        'button[data-test="mute-button"]',
        'button[aria-label*="Mute" i]',
        'button[aria-label*="Unmute" i]',
      ],
      cameraButtons: [
        'button[data-test="video-button"]',
        'button[aria-label*="video" i]',
      ],
      nameInputs: [
        'input[name="name"]',
        'input[placeholder*="name" i]',
      ],
      participantCount: [
        'button[data-test="participants-button"]',
        '[aria-label*="participants" i]',
      ],
    },
    endedPhrases: [
      'the meeting has ended',
      'you left the meeting',
      'removed from the meeting',
    ],
    lobbyPhrases: [
      'waiting for the host to start',
      'waiting in the lobby',
    ],
  },
};

/**
 * Detects the meeting platform from a URL.
 * @param {string} url
 * @returns {object|null} Platform definition or null if unsupported
 */
function detectPlatform(url) {
  if (!url || typeof url !== 'string') return null;
  for (const def of Object.values(PLATFORM_DEFINITIONS)) {
    if (def.hostPatterns.some((re) => re.test(url))) {
      return def;
    }
  }
  return null;
}

/**
 * Returns true if the URL belongs to any supported meeting platform.
 * @param {string} url
 * @returns {boolean}
 */
function isSupportedMeetingUrl(url) {
  return detectPlatform(url) !== null;
}

/**
 * Extracts all supported meeting URLs from arbitrary text (e.g. calendar descriptions/locations).
 * @param {string} text
 * @returns {string[]}
 */
function extractMeetingUrls(text) {
  if (!text || typeof text !== 'string') return [];
  const urlRegex =
    /https?:\/\/(?:meet\.google\.com\/[a-z0-9-]+|teams\.(?:microsoft|live)\.com\/[^\s"'<>]+|[a-z0-9.-]*zoom\.us\/[jw]\/[^\s"'<>]+|[a-z0-9.-]*webex\.com\/[^\s"'<>]+)/gi;
  const matches = text.match(urlRegex) || [];
  return [...new Set(matches.map((u) => u.replace(/[),.;]+$/, '')))];
}

/**
 * Normalizes a Zoom link to prefer the browser Web Client when possible.
 * @param {string} url
 * @returns {string}
 */
function normalizeMeetingUrl(url) {
  if (!url || typeof url !== 'string') return url;
  const trimmed = url.trim();
  const zoomMatch = trimmed.match(/^(https?:\/\/[a-z0-9.-]*zoom\.us)\/j\/(\d+)(.*)$/i);
  if (zoomMatch) {
    return `${zoomMatch[1]}/wc/join/${zoomMatch[2]}${zoomMatch[3] || ''}`;
  }
  return trimmed;
}

module.exports = {
  PLATFORM_DEFINITIONS,
  detectPlatform,
  isSupportedMeetingUrl,
  extractMeetingUrls,
  normalizeMeetingUrl,
};
