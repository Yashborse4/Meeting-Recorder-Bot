const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const {
  detectPlatform,
  isSupportedMeetingUrl,
  extractMeetingUrls,
  normalizeMeetingUrl,
} = require('../src/services/platformAdapter');
const { verifySignature, recordWebhookEvent, getWebhookStatus } = require('../src/services/webhookService');
const { buildExtractiveSummary, stripVttFormatting } = require('../src/services/summaryService');
const { parseIcsEvents } = require('../src/services/calendarService');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { getDiskHealth, findPendingWebmFiles, hasValidHevcOutput, verifyConvertedVideo } = require('../src/services/postProcessService');
const { listRecordings, deleteRecordingFile } = require('../src/models/recordingModel');
const { sanitizeFilenameBase, buildRecordingBaseName, renameSessionFiles } = require('../src/services/storageService');

describe('platformAdapter', () => {
  it('detects Google Meet, Google Classroom, Teams, Zoom, and Webex', () => {
    assert.equal(detectPlatform('https://meet.google.com/abc-defg-hij').id, 'google_meet');
    assert.equal(detectPlatform('https://classroom.google.com/c/MTIzNDU2Nzg5').id, 'google_classroom');
    assert.equal(detectPlatform('https://teams.microsoft.com/l/meetup-join/123').id, 'microsoft_teams');
    assert.equal(detectPlatform('https://us02web.zoom.us/j/123456789').id, 'zoom');
    assert.equal(detectPlatform('https://company.webex.com/meet/alex').id, 'webex');
    assert.equal(detectPlatform('https://example.com'), null);
    assert.equal(isSupportedMeetingUrl('https://meet.google.com/abc-defg-hij'), true);
    assert.equal(isSupportedMeetingUrl('https://classroom.google.com/c/MTIzNDU2Nzg5'), true);
    assert.equal(isSupportedMeetingUrl('https://example.com'), false);
  });

  it('normalizes Zoom /j/ and /wc/<id>/join links to web client /wc/join/', () => {
    assert.equal(
      normalizeMeetingUrl('https://us02web.zoom.us/j/987654321?pwd=abc'),
      'https://us02web.zoom.us/wc/join/987654321?pwd=abc'
    );
    assert.equal(
      normalizeMeetingUrl('https://us02web.zoom.us/wc/987654321/join?pwd=abc'),
      'https://us02web.zoom.us/wc/join/987654321?pwd=abc'
    );
  });

  it('extracts meeting URLs from free text', () => {
    const urls = extractMeetingUrls('Join here: https://meet.google.com/abc-defg-hij, https://classroom.google.com/c/ABC, or https://teams.microsoft.com/l/meetup-join/xyz.');
    assert.equal(urls.length, 3);
  });
});

describe('webhookService', () => {
  it('verifies HMAC-SHA256 signatures accurately', () => {
    const body = JSON.stringify({ event: 'recording.completed', meetingId: 'abc' });
    const secret = 'test-secret';
    const sig = crypto.createHmac('sha256', secret).update(body).digest('hex');
    assert.equal(verifySignature(body, `sha256=${sig}`, secret), true);
    assert.equal(verifySignature(body, 'sha256=deadbeef', secret), false);
    assert.equal(verifySignature(body, '', ''), true);
  });

  it('records events and updates latest status', () => {
    const entry = recordWebhookEvent({ event: 'recording.started', meetingId: 'meet-1' });
    assert.equal(entry.event, 'recording.started');
    assert.equal(getWebhookStatus().latest.meetingId, 'meet-1');
  });
});

describe('summaryService', () => {
  it('strips VTT formatting and extracts speakers & action items', () => {
    const vtt = `WEBVTT

00:00:01.000 --> 00:00:04.000
Alice: We will deploy the new release on Friday.

00:00:05.000 --> 00:00:09.000
Bob: Action item: update the documentation before the deadline.`;
    const cleaned = stripVttFormatting(vtt);
    assert.ok(!cleaned.includes('WEBVTT'));
    assert.ok(!cleaned.includes('-->'));

    const res = buildExtractiveSummary(vtt);
    assert.equal(res.provider, 'extractive');
    assert.deepEqual(res.speakers.sort(), ['Alice', 'Bob']);
    assert.ok(res.actionItems.length >= 1);
  });
});

describe('calendarService', () => {
  it('parses ICS events with recurring rules and meeting links', () => {
    const ics = [
      'BEGIN:VCALENDAR',
      'BEGIN:VEVENT',
      'UID:ev-1',
      'SUMMARY:Weekly Standup',
      'DTSTART:20261221T093000',
      'DTEND:20261221T100000',
      'RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR',
      'LOCATION:https://meet.google.com/abc-defg-hij',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

    const events = parseIcsEvents(ics);
    assert.equal(events.length, 1);
    assert.equal(events[0].title, 'Weekly Standup');
    assert.equal(events[0].platform, 'google_meet');
    assert.equal(events[0].duration, 30);
    assert.deepEqual(events[0].days, ['Mon', 'Wed', 'Fri']);
  });
});

describe('postProcessService', () => {
  it('returns disk health info', () => {
    const health = getDiskHealth(process.cwd());
    assert.equal(health.ok, true);
  });

  it('finds only uncompressed .webm files lacking a valid .hevc.mp4 output', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meetrec-test-'));
    try {
      fs.writeFileSync(path.join(tmpDir, 'pending.webm'), 'raw-webm');
      fs.writeFileSync(path.join(tmpDir, 'done.webm'), 'raw-webm');
      fs.writeFileSync(path.join(tmpDir, 'done.hevc.mp4'), 'compressed-mp4');
      fs.writeFileSync(path.join(tmpDir, 'empty.webm'), 'raw-webm');
      fs.writeFileSync(path.join(tmpDir, 'empty.hevc.mp4'), '');
      fs.writeFileSync(path.join(tmpDir, 'pending.hevc.mp4.part.mp4'), 'interrupted-partial');
      fs.writeFileSync(path.join(tmpDir, '.hidden.webm'), 'ignored');

      assert.equal(hasValidHevcOutput(tmpDir, 'done.webm'), true);
      assert.equal(hasValidHevcOutput(tmpDir, 'pending.webm'), false);
      assert.equal(hasValidHevcOutput(tmpDir, 'empty.webm'), false);

      const pending = findPendingWebmFiles(tmpDir).sort();
      assert.deepEqual(pending, ['empty.webm', 'pending.webm']);
      assert.equal(fs.existsSync(path.join(tmpDir, 'pending.hevc.mp4.part.mp4')), false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects missing, empty, or corrupt outputs in verifyConvertedVideo', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meetrec-verify-'));
    try {
      const inPath = path.join(tmpDir, 'src.webm');
      const missingOut = path.join(tmpDir, 'missing.hevc.mp4');
      const emptyOut = path.join(tmpDir, 'empty.hevc.mp4');
      const corruptOut = path.join(tmpDir, 'corrupt.hevc.mp4');
      fs.writeFileSync(inPath, 'dummy');
      fs.writeFileSync(emptyOut, '');
      fs.writeFileSync(corruptOut, 'not-a-valid-mp4-stream');

      assert.equal(verifyConvertedVideo(inPath, missingOut).ok, false);
      assert.equal(verifyConvertedVideo(inPath, emptyOut).ok, false);
      assert.equal(verifyConvertedVideo(inPath, corruptOut).ok, false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('storageService naming', () => {
  it('sanitizes illegal chars, strips Bot suffix, and guards reserved Windows names', () => {
    assert.equal(sanitizeFilenameBase('Engineering: Math/2* Bot'), 'Engineering Math 2');
    assert.equal(sanitizeFilenameBase('CON'), 'Class Recording');
    assert.equal(sanitizeFilenameBase('...   ...'), 'Class Recording');
  });

  it('formats class + IST date and Part suffix, and avoids collisions on rename', () => {
    const fixedDate = new Date('2026-12-24T12:00:00Z');
    assert.equal(buildRecordingBaseName('DBMS Lecture Bot', fixedDate, 1), 'DBMS Lecture - 2026-12-24');
    assert.equal(buildRecordingBaseName('DBMS Lecture', fixedDate, 2), 'DBMS Lecture - 2026-12-24 (Part 2)');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meetrec-rename-'));
    try {
      const existing = path.join(tmpDir, 'DBMS Lecture - 2026-12-24.webm');
      const raw = path.join(tmpDir, 'GoogleMeet-Recording-123.webm');
      fs.writeFileSync(existing, 'old');
      fs.writeFileSync(raw, 'new');

      const out = renameSessionFiles(tmpDir, { videos: [raw], transcripts: [], subtitles: [], attendance: [] }, 'DBMS Lecture', { date: fixedDate, segment: 1 });
      assert.equal(path.basename(out.videos[0]), 'DBMS Lecture - 2026-12-24 (2).webm');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('recordingModel', () => {
  it('excludes .part.mp4 temp files and directories, and rejects traversal deletes', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meetrec-recmodel-'));
    try {
      fs.writeFileSync(path.join(tmpDir, 'lecture.hevc.mp4'), 'video');
      fs.writeFileSync(path.join(tmpDir, 'lecture.hevc.mp4.part.mp4'), 'partial');
      fs.mkdirSync(path.join(tmpDir, 'subfolder'));

      const files = listRecordings(tmpDir).map((f) => f.filename);
      assert.deepEqual(files, ['lecture.hevc.mp4']);

      assert.throws(() => deleteRecordingFile('..', tmpDir), /Invalid filename/);
      assert.throws(() => deleteRecordingFile('', tmpDir), /Invalid filename/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
