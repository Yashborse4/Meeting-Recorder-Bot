/**
 * backend/src/services/platformAdapter.js
 * Multi-platform meeting detection and DOM selector adapters for:
 * - Google Meet
 * - Google Classroom (resolves embedded Google Meet link)
 * - Microsoft Teams
 * - Zoom Web Client
 * - Cisco Webex
 */

const PLATFORM_DEFINITIONS = {
  google_meet: {
    id: 'google_meet',
    name: 'Google Meet',
    hostPatterns: [/meet\.google\.com/i],
    authHostPatterns: [/accounts\.google\.com/i],
    selectors: {
      leaveButtons: [
        'button[aria-label*="Leave call" i]',
        'button[aria-label*="Leave meeting" i]',
        'button[data-tooltip*="Leave call" i]',
      ],
      joinButtons: [
        'button[data-promo-anchor-id="w5gBed"]',
        'button[jslog^="227430;"]',
        'button[aria-label*="Join now" i]',
        'button[aria-label*="Ask to join" i]',
        'button[aria-label*="Join here too" i]',
        'button[aria-label*="Switch here" i]',
      ],
      micButtons: [
        'button[data-promo-anchor-id="aSBQL"]',
        'button[jsname="hw0c9"]',
        'button[aria-label*="microphone" i]',
        'button[data-is-muted][aria-label*="mic" i]',
      ],
      cameraButtons: [
        'button[data-promo-anchor-id="yhZxwc"]',
        'button[jsname="psRWwc"]',
        'button[aria-label*="camera" i]',
        'button[aria-label*="video" i]',
      ],
      moreOptionsButtons: [
        'button[data-promo-anchor-id="aGHX8e"]',
        'button[aria-label*="More options" i]',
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
      "you've left the meeting",
      'you’ve left the meeting',
      'meeting has ended',
      'the call ended',
      'removed from the meeting',
      'host ended the meeting',
      'the meeting has ended for everyone',
      'your host ended the meeting',
      'you have been removed from the meeting',
      'you’ve been removed from the meeting',
    ],
    lobbyPhrases: [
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
    ],
    waitingToStartPhrases: [
      "you can't create a meeting yourself",
      'you can’t create a meeting yourself',
      "meeting hasn't started",
      'meeting hasn’t started',
      'waiting for the host to start',
      'wait for the host to start',
      'wait for the host to join',
      'check back later',
      'this meeting has not started',
    ],
    deniedPhrases: [
      'someone denied your request to join',
      'your request to join was denied',
      'your request to join was not accepted',
      'no one responded to your request',
      "you weren't let in",
      'you weren’t let in',
    ],
    authWallPhrases: [
      'sign in to continue',
      'sign in to join',
      'please sign in',
      'you need to sign in',
      'must be signed in',
      'sign in to your google account',
      'use your google account',
    ],
    dismissTexts: [
      'continue without microphone and camera',
      'continue without microphone',
      'continue without camera',
      'use without microphone and camera',
      'got it',
      'dismiss',
      'join anyway',
      'not now',
    ],
  },

  google_classroom: {
    id: 'google_classroom',
    name: 'Google Classroom',
    hostPatterns: [/classroom\.google\.com/i],
    authHostPatterns: [/accounts\.google\.com/i],
    selectors: {
      meetLinks: [
        'a[href*="meet.google.com" i]',
      ],
      leaveButtons: [],
      joinButtons: [],
      micButtons: [],
      cameraButtons: [],
      nameInputs: [],
      participantCount: [],
    },
    endedPhrases: [],
    lobbyPhrases: [],
    waitingToStartPhrases: [
      'meet link is not visible',
      'no meet link',
      'wait for your teacher',
    ],
    deniedPhrases: [
      'class not found',
      "you don't have access to this class",
      'you don’t have access to this class',
    ],
    authWallPhrases: [
      'sign in to continue',
      'sign in to your google account',
      'use your google account',
      'sign in - google accounts',
    ],
    dismissTexts: [
      'got it',
      'dismiss',
      'not now',
      'ok',
    ],
  },

  microsoft_teams: {
    id: 'microsoft_teams',
    name: 'Microsoft Teams',
    hostPatterns: [/teams\.microsoft\.com/i, /teams\.live\.com/i],
    authHostPatterns: [/login\.microsoftonline\.com/i, /login\.live\.com/i],
    selectors: {
      leaveButtons: [
        'button#hangup-button',
        'button[data-tid="call-hangup"]',
        'button[aria-label*="Leave" i]',
        'button[aria-label*="Hang up" i]',
      ],
      joinButtons: [
        'button[data-tid="prejoin-join-button"]',
        'button[data-tid="joinOnWeb"]',
        'button[aria-label*="Join now" i]',
        'button[aria-label*="Join meeting" i]',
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
        'input[placeholder*="type your name" i]',
        'input[placeholder*="name" i]',
      ],
      participantCount: [
        'button[data-tid="call-roster-button"]',
        '[aria-label*="participants" i]',
        '[aria-label*="people" i]',
      ],
    },
    endedPhrases: [
      'you left the meeting',
      'you left',
      'call ended',
      'meeting ended',
      'removed from the meeting',
      "you've been removed from this meeting",
      'you’ve been removed from this meeting',
    ],
    lobbyPhrases: [
      'someone in the meeting should let you in',
      'when the meeting starts, we\'ll let people know you\'re waiting',
      'we\'ve let people in the meeting know you\'re waiting',
      'we’ve let people in the meeting know you’re waiting',
      'waiting in the lobby',
      'someone will let you in soon',
    ],
    waitingToStartPhrases: [
      "meeting hasn't started",
      'meeting hasn’t started',
      'waiting for others to join',
      'wait for the organizer to start',
    ],
    deniedPhrases: [
      'you were denied entry',
      'someone denied your request',
      "sorry, you can't join this meeting",
      "you don't have access to this meeting",
      'denied entry to the meeting',
    ],
    authWallPhrases: [
      'sign in to join',
      'sign in to your account',
      'use your microsoft account',
      'enter your work or school account',
      'pick an account',
    ],
    dismissTexts: [
      'continue on this browser',
      'join on the web instead',
      'use the web app instead',
      'continue without audio or video',
      'continue without microphone and camera',
      'got it',
      'dismiss',
      'not now',
    ],
  },

  zoom: {
    id: 'zoom',
    name: 'Zoom',
    hostPatterns: [/\.zoom\.us/i, /app\.zoom\.us/i],
    authHostPatterns: [/zoom\.us\/signin/i, /zoom\.us\/google_oauth/i],
    selectors: {
      leaveButtons: [
        'button.footer__leave-btn',
        'button[aria-label*="Leave" i]',
        'button[aria-label*="End meeting" i]',
      ],
      joinButtons: [
        'button.preview-join-button',
        'button[aria-label*="Join meeting" i]',
        'button[aria-label*="Join" i]',
        'button.zm-btn--primary[type="submit"]',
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
        'input[placeholder*="your name" i]',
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
      'the host has removed you',
    ],
    lobbyPhrases: [
      'please wait, the meeting host will let you in soon',
      'waiting room',
      'waiting for the host to let you in',
      'please wait for the host to admit you',
    ],
    waitingToStartPhrases: [
      'waiting for the host to start this meeting',
      'waiting for the host to start the meeting',
      'this meeting has not started',
      'meeting is scheduled for',
      'wait for the host to start',
    ],
    deniedPhrases: [
      'the host has declined your request',
      'denied your request to join',
      'unable to join this meeting',
    ],
    authWallPhrases: [
      'only authenticated users can join',
      'sign in to join',
      'please sign in to your zoom account',
      'you must sign in to join',
    ],
    dismissTexts: [
      'join from your browser',
      'join from browser',
      'i agree',
      'accept cookies',
      'accept all cookies',
      'continue without microphone and camera',
      'got it',
      'dismiss',
      'not now',
    ],
  },

  webex: {
    id: 'webex',
    name: 'Cisco Webex',
    hostPatterns: [/\.webex\.com/i],
    authHostPatterns: [/idbroker\.webex\.com/i, /signin\.webex\.com/i],
    selectors: {
      leaveButtons: [
        'button[data-test="leave-button"]',
        'button[aria-label*="Leave" i]',
        'button[aria-label*="End meeting" i]',
      ],
      joinButtons: [
        'button[data-test="join-button"]',
        'button[aria-label*="Join meeting" i]',
        'button[aria-label*="Join now" i]',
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
      'waiting for the host to admit',
      'the host will let you in',
      'waiting in the lobby',
    ],
    waitingToStartPhrases: [
      'waiting for the host to start',
      "meeting hasn't started",
      'meeting hasn’t started',
      'you can join this meeting when the host starts it',
    ],
    deniedPhrases: [
      'the host denied your request',
      'you cannot join this meeting',
    ],
    authWallPhrases: [
      'sign in to join',
      'host account required',
      'please sign in',
    ],
    dismissTexts: [
      'join from your browser',
      'join from browser',
      'continue in browser',
      'continue on this browser',
      'got it',
      'dismiss',
      'not now',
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
    /https?:\/\/(?:meet\.google\.com\/[a-z0-9-]+|classroom\.google\.com\/[^\s"'<>]+|teams\.(?:microsoft|live)\.com\/[^\s"'<>]+|[a-z0-9.-]*zoom\.us\/(?:[jws]|wc\/join)\/[^\s"'<>]+|[a-z0-9.-]*webex\.com\/[^\s"'<>]+)/gi;
  const matches = text.match(urlRegex) || [];
  return [...new Set(matches.map((u) => u.replace(/[),.;]+$/, '')))];
}

/**
 * Normalizes a Zoom link to prefer the browser Web Client when possible.
 * Handles /j/<id> and /wc/<id>/join formats cleanly.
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
  const zoomAltWcMatch = trimmed.match(/^(https?:\/\/[a-z0-9.-]*zoom\.us)\/wc\/(\d+)\/join(.*)$/i);
  if (zoomAltWcMatch) {
    return `${zoomAltWcMatch[1]}/wc/join/${zoomAltWcMatch[2]}${zoomAltWcMatch[3] || ''}`;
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
