/**
 * backend/src/services/calendarService.js
 * Lightweight RFC 5545 (.ics) parser for importing upcoming meetings
 * with Google Meet, Zoom, Microsoft Teams, or Webex links into the timetable.
 */

const { detectPlatform, extractMeetingUrls, normalizeMeetingUrl } = require('./platformAdapter');

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const RRULE_DAY_MAP = {
  SU: 'Sun',
  MO: 'Mon',
  TU: 'Tue',
  WE: 'Wed',
  TH: 'Thu',
  FR: 'Fri',
  SA: 'Sat',
};

function unfoldIcsLines(icsText) {
  return String(icsText || '')
    .replace(/\r\n[ \t]/g, '')
    .replace(/\n[ \t]/g, '')
    .split(/\r?\n/);
}

function unescapeIcsValue(value) {
  return String(value || '')
    .replace(/\\n/gi, '\n')
    .replace(/\\,/g, ',')
    .replace(/\\;/g, ';')
    .replace(/\\\\/g, '\\');
}

function parseIcsDate(raw) {
  const clean = String(raw || '').trim();
  const match = clean.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?/);
  if (!match) return null;
  const [, year, month, day, hour = '00', minute = '00', second = '00', isUtc] = match;
  if (isUtc) {
    return new Date(Date.UTC(+year, +month - 1, +day, +hour, +minute, +second));
  }
  return new Date(+year, +month - 1, +day, +hour, +minute, +second);
}

function formatTimeHHMM(date) {
  const h = String(date.getHours()).padStart(2, '0');
  const m = String(date.getMinutes()).padStart(2, '0');
  return `${h}:${m}`;
}

function parseDaysFromRrule(rrule, startDate) {
  if (rrule) {
    const byDayMatch = rrule.match(/BYDAY=([A-Z,]+)/i);
    if (byDayMatch) {
      const days = byDayMatch[1]
        .split(',')
        .map((d) => RRULE_DAY_MAP[d.toUpperCase().replace(/^[+-]?\d+/, '')])
        .filter(Boolean);
      if (days.length > 0) return [...new Set(days)];
    }
    if (/FREQ=DAILY/i.test(rrule)) {
      return ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
    }
  }
  return [DAY_NAMES[startDate.getDay()]];
}

/**
 * Parses raw .ics text and returns meeting entries suitable for the timetable.
 * @param {string} icsText
 * @returns {Array<object>}
 */
function parseIcsEvents(icsText) {
  const lines = unfoldIcsLines(icsText);
  const events = [];
  let current = null;

  for (const line of lines) {
    if (line === 'BEGIN:VEVENT') {
      current = {};
      continue;
    }
    if (line === 'END:VEVENT' && current) {
      events.push(current);
      current = null;
      continue;
    }
    if (!current) continue;

    const colonIdx = line.indexOf(':');
    if (colonIdx === -1) continue;
    const rawKey = line.slice(0, colonIdx);
    const key = rawKey.split(';')[0].toUpperCase();
    const val = unescapeIcsValue(line.slice(colonIdx + 1));

    if (key === 'SUMMARY') current.summary = val;
    else if (key === 'DESCRIPTION') current.description = val;
    else if (key === 'LOCATION') current.location = val;
    else if (key === 'URL') current.url = val;
    else if (key === 'DTSTART') current.dtstart = val;
    else if (key === 'DTEND') current.dtend = val;
    else if (key === 'RRULE') current.rrule = val;
    else if (key === 'UID') current.uid = val;
  }

  const results = [];
  for (const ev of events) {
    const searchText = [ev.location, ev.url, ev.description].filter(Boolean).join('\n');
    const urls = extractMeetingUrls(searchText);
    if (urls.length === 0) continue;

    const startDate = parseIcsDate(ev.dtstart);
    if (!startDate) continue;
    const endDate = parseIcsDate(ev.dtend);
    const durationMin = endDate
      ? Math.max(5, Math.round((endDate.getTime() - startDate.getTime()) / 60000))
      : 60;

    const meetingUrl = normalizeMeetingUrl(urls[0]);
    const platform = detectPlatform(meetingUrl);

    results.push({
      uid: ev.uid || null,
      title: (ev.summary || 'Imported Meeting').trim(),
      meetUrl: meetingUrl,
      platform: platform ? platform.id : 'unknown',
      platformName: platform ? platform.name : 'Unknown',
      time: formatTimeHHMM(startDate),
      duration: durationMin,
      days: parseDaysFromRrule(ev.rrule, startDate),
      startIso: startDate.toISOString(),
    });
  }

  return results;
}

/**
 * Fetches a remote .ics calendar feed (https:// only or http://localhost) and parses events.
 */
async function fetchAndParseIcs(feedUrl) {
  let parsed;
  try {
    parsed = new URL(feedUrl);
  } catch {
    const err = new Error('Invalid calendar feed URL.');
    err.status = 400;
    throw err;
  }
  const isHttps = parsed.protocol === 'https:';
  const isLocal = parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');
  if (!isHttps && !isLocal) {
    const err = new Error('Calendar feed URL must use https:// (or http://localhost).');
    err.status = 400;
    throw err;
  }
  const res = await fetch(parsed.toString(), { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) {
    throw new Error(`Failed to fetch calendar feed: HTTP ${res.status}`);
  }
  const text = await res.text();
  return parseIcsEvents(text);
}

module.exports = {
  parseIcsEvents,
  fetchAndParseIcs,
};
