/**
 * Controllers for extension webhooks, transcript summaries,
 * media post-processing, calendar import, and system health.
 */

const path = require('path');
const config = require('../config');
const { getSettings } = require('../models/settingsModel');
const { addOrUpdateClass } = require('../models/timetableModel');
const { PLATFORM_DEFINITIONS } = require('../services/platformAdapter');
const { verifySignature, recordWebhookEvent, getWebhookStatus } = require('../services/webhookService');
const { summarizeTranscriptFile } = require('../services/summaryService');
const { parseIcsEvents, fetchAndParseIcs } = require('../services/calendarService');
const {
  isFfmpegAvailable,
  getDiskHealth,
  runRetentionCleanup,
  processRecording,
  enqueueHevcCompression,
} = require('../services/postProcessService');
const fs = require('fs');

const VALID_PROCESS_MODES = new Set(['compress-hevc', 'compress-mp4', 'remux-mp4', 'extract-audio']);

function isSafeFilename(name) {
  return (
    typeof name === 'string' &&
    name.length > 0 &&
    !name.includes('..') &&
    !name.includes('/') &&
    !name.includes('\\')
  );
}

function extractWebmTargets(payload = {}, fallbackDirs = []) {
  const rawEntries = [];
  const baseDir = typeof payload.directory === 'string' && payload.directory.trim() ? payload.directory.trim() : null;

  for (const key of ['filePath', 'fullPath', 'videoPath', 'videoFilename', 'filename']) {
    if (typeof payload[key] === 'string' && payload[key].trim()) {
      rawEntries.push(payload[key].trim());
    }
  }
  if (Array.isArray(payload.files)) {
    for (const f of payload.files) {
      if (typeof f === 'string') rawEntries.push(f);
      else if (f && typeof f.fullPath === 'string') rawEntries.push(f.fullPath);
      else if (f && typeof f.filePath === 'string') rawEntries.push(f.filePath);
      else if (f && typeof f.filename === 'string') rawEntries.push(f.filename);
    }
  } else if (payload.files && Array.isArray(payload.files.videos)) {
    for (const f of payload.files.videos) {
      if (typeof f === 'string') rawEntries.push(f);
    }
  }

  const seen = new Set();
  const targets = [];

  for (const raw of rawEntries) {
    if (!raw.toLowerCase().endsWith('.webm')) continue;

    if (path.isAbsolute(raw)) {
      const dir = path.dirname(raw);
      const filename = path.basename(raw);
      if (fs.existsSync(raw)) {
        const key = path.resolve(dir, filename).toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          targets.push({ dir, filename });
        }
      }
      continue;
    }

    const filename = path.basename(raw);
    if (!isSafeFilename(filename)) continue;

    const searchDirs = [...(baseDir ? [baseDir] : []), ...fallbackDirs];
    for (const dir of searchDirs) {
      if (!dir) continue;
      const fullPath = path.join(dir, filename);
      if (fs.existsSync(fullPath)) {
        const key = path.resolve(dir, filename).toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          targets.push({ dir, filename });
        }
        break;
      }
    }
  }

  return targets;
}

function receiveWebhook(req, res) {
  const settings = getSettings();
  const sig = req.get('X-Meet-Recorder-Signature') || '';
  const rawBody = typeof req.rawBody === 'string' ? req.rawBody : JSON.stringify(req.body || {});
  if (settings.webhookSecret && !verifySignature(rawBody, sig, settings.webhookSecret)) {
    return res.status(401).json({ ok: false, error: 'Invalid webhook signature' });
  }
  const entry = recordWebhookEvent(req.body || {});

  const compressionQueued = [];
  if (settings.autoCompressHevc) {
    const fallbackDirs = [
      config.getDownloadDir(),
      ...(Array.isArray(settings.watchDirs) ? settings.watchDirs : []),
    ];
    for (const target of extractWebmTargets(req.body || {}, fallbackDirs)) {
      if (enqueueHevcCompression(target.dir, target.filename)) {
        compressionQueued.push(path.join(target.dir, target.filename));
      }
    }
  }

  return res.json({ ok: true, event: entry, compressionQueued });
}

function getWebhookState(_req, res) {
  return res.json({ ok: true, ...getWebhookStatus() });
}

async function generateSummary(req, res, next) {
  try {
    if (!isSafeFilename(req.params.filename)) {
      return res.status(400).json({ ok: false, error: 'Invalid filename.' });
    }
    const settings = getSettings();
    const downloadDir = config.getDownloadDir();
    const aiConfig = { ...(settings.ai || {}), ...(req.body?.ai || {}) };
    const result = await summarizeTranscriptFile(downloadDir, req.params.filename, aiConfig);
    return res.json({ ok: true, summary: result });
  } catch (err) {
    return next(err);
  }
}

async function runPostProcess(req, res, next) {
  try {
    if (!isSafeFilename(req.params.filename)) {
      return res.status(400).json({ ok: false, error: 'Invalid filename.' });
    }
    const mode = req.body?.mode || 'compress-mp4';
    if (!VALID_PROCESS_MODES.has(mode)) {
      return res.status(400).json({
        ok: false,
        error: `Invalid mode "${mode}". Allowed: ${[...VALID_PROCESS_MODES].join(', ')}`,
      });
    }
    const downloadDir = config.getDownloadDir();
    const result = await processRecording(downloadDir, req.params.filename, mode);
    return res.json(result);
  } catch (err) {
    return next(err);
  }
}

async function importCalendar(req, res, next) {
  try {
    const { icsText, feedUrl, saveToTimetable = false } = req.body || {};
    let events;
    if (icsText && typeof icsText === 'string') {
      events = parseIcsEvents(icsText);
    } else if (feedUrl && typeof feedUrl === 'string') {
      events = await fetchAndParseIcs(feedUrl);
    } else {
      return res.status(400).json({ ok: false, error: 'Provide either icsText or feedUrl.' });
    }

    const imported = [];
    if (saveToTimetable) {
      for (const ev of events) {
        imported.push(
          addOrUpdateClass({
            name: ev.title,
            link: ev.meetUrl,
            days: ev.days.map((d) => d.toLowerCase()),
            time: ev.time,
            duration: ev.duration,
            enabled: true,
          })
        );
      }
    }

    return res.json({
      ok: true,
      count: events.length,
      events,
      saved: saveToTimetable,
      imported,
    });
  } catch (err) {
    return next(err);
  }
}

function getSystemHealth(_req, res) {
  const downloadDir = config.getDownloadDir();
  return res.json({
    ok: true,
    ffmpegAvailable: isFfmpegAvailable(),
    disk: getDiskHealth(downloadDir),
    supportedPlatforms: Object.values(PLATFORM_DEFINITIONS).map((p) => ({ id: p.id, name: p.name })),
    webhook: getWebhookStatus().latest,
  });
}

function runCleanup(req, res) {
  const settings = getSettings();
  const days = Number(req.body?.retentionDays ?? settings.retentionDays ?? 30);
  const downloadDir = config.getDownloadDir();
  const result = runRetentionCleanup(downloadDir, days);
  return res.json({ ok: true, retentionDays: days, ...result });
}

module.exports = {
  receiveWebhook,
  getWebhookState,
  generateSummary,
  runPostProcess,
  importCalendar,
  getSystemHealth,
  runCleanup,
};
