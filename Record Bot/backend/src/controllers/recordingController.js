/**
 * backend/src/controllers/recordingController.js
 * Controller handling manual session triggers, stopping recordings, and media file management
 */

const fs = require('fs');
const schedulerService = require('../services/schedulerService');
const recordingModel = require('../models/recordingModel');
const { isSupportedMeetingUrl } = require('../services/platformAdapter');
const { mergeVideoSegments } = require('../services/postProcessService');
const { getLogPaths } = require('../utils/logger');
const config = require('../config');

/**
 * Triggers an instant on-demand meeting recording session
 */
async function startRecording(req, res) {
  const { link, duration, name, leaveCondition, leaveParticipantThreshold } = req.body;
  if (!link || !isSupportedMeetingUrl(link)) {
    return res.status(400).json({
      ok: false,
      error: 'Please enter a valid Google Meet, Google Classroom, Zoom, Microsoft Teams, or Webex URL.',
    });
  }

  try {
    const dur = parseInt(duration || '60', 10);
    const customAutoLeave = (leaveCondition || leaveParticipantThreshold)
      ? { leaveCondition, leaveParticipantThreshold: parseInt(leaveParticipantThreshold || '5', 10) }
      : null;
    const session = await schedulerService.startManualSession(link, dur, name || 'Manual Session', customAutoLeave);
    res.json({ ok: true, session });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
}

/**
 * Halts the actively running recording session and finalizes downloads
 */
async function stopRecording(req, res) {
  try {
    const leaveMeeting = req.body?.leaveMeeting !== false;
    const result = await schedulerService.stopActiveSession({ leaveMeeting });
    res.json(result);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
}

/**
 * Lists all recorded media, transcripts, and metadata files in the configured storage directory
 */
function listRecordings(req, res) {
  try {
    const downloadDir = config.getDownloadDir();
    const files = recordingModel.listRecordings(downloadDir);
    res.json({ ok: true, directory: downloadDir, count: files.length, files });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
}

/**
 * Deletes a recorded file by filename
 */
function deleteRecording(req, res) {
  try {
    const downloadDir = config.getDownloadDir();
    const filename = req.params.filename;
    recordingModel.deleteRecordingFile(filename, downloadDir);
    res.json({ ok: true, deleted: filename });
  } catch (err) {
    if (err.message === 'File not found') {
      return res.status(404).json({ ok: false, error: 'File not found' });
    }
    res.status(500).json({ ok: false, error: err.message });
  }
}

/**
 * Streams a JPEG screenshot of the live meeting tab for in-dashboard viewing
 */
async function getLiveFrame(_req, res) {
  try {
    const bot = schedulerService.getActiveBot();
    if (!bot) return res.status(204).end();
    const frame = await bot.captureLiveFrame(62);
    if (!frame) return res.status(204).end();
    res.set('Content-Type', 'image/jpeg');
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.send(frame);
  } catch {
    res.status(204).end();
  }
}

/**
 * Returns the live meeting remote control state
 */
function getLiveControls(_req, res) {
  const bot = schedulerService.getActiveBot();
  if (!bot) {
    return res.json({
      ok: true,
      active: false,
      isRecording: false,
      micMuted: true,
      cameraOff: true,
      captionsOn: false,
      platform: null,
      url: null,
    });
  }
  return res.json({ ok: true, ...bot.getControlState() });
}

/**
 * Executes a live control action inside the active meeting
 */
async function performLiveAction(req, res) {
  const action = String(req.body?.action || '').trim();
  const bot = schedulerService.getActiveBot();
  if (!bot) {
    return res.status(409).json({ ok: false, error: 'No active meeting session.' });
  }

  try {
    let state;
    if (action === 'toggle-mic') {
      state = await bot.toggleMic();
    } else if (action === 'toggle-camera') {
      state = await bot.toggleCamera();
    } else if (action === 'toggle-captions') {
      state = await bot.toggleCaptions();
    } else if (action === 'focus-window') {
      state = await bot.focusBrowserWindow();
    } else if (action === 'stop') {
      const leaveMeeting = req.body?.leaveMeeting !== false;
      const result = await schedulerService.stopActiveSession({ leaveMeeting });
      return res.json({ ok: true, action, leaveMeeting, result });
    } else {
      return res.status(400).json({ ok: false, error: `Unknown action: ${action}` });
    }
    res.json({ ok: true, action, ...state });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
}

async function resumeRecording(_req, res) {
  try {
    const result = await schedulerService.resumeActiveSession();
    res.json(result);
  } catch (err) {
    res.status(409).json({ ok: false, error: err.message });
  }
}

async function mergeRecordings(req, res) {
  const { files, outputFilename } = req.body || {};
  if (!Array.isArray(files) || files.length < 2) {
    return res.status(400).json({ ok: false, error: 'Provide at least 2 video files to merge.' });
  }
  try {
    const downloadDir = config.getDownloadDir();
    const result = await mergeVideoSegments(downloadDir, files, outputFilename);
    res.json(result);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
}

function getRecentLogs(req, res) {
  try {
    const type = req.query.type === 'error' ? 'error' : 'app';
    const limit = Math.min(500, Math.max(20, parseInt(req.query.lines || '150', 10) || 150));
    const paths = getLogPaths();
    const target = type === 'error' ? paths.errorLogPath : paths.appLogPath;
    if (!fs.existsSync(target)) {
      return res.json({ ok: true, type, logDir: paths.logDir, lines: [] });
    }
    const content = fs.readFileSync(target, 'utf-8');
    const allLines = content.split(/\r?\n/).filter(Boolean);
    res.json({
      ok: true,
      type,
      logDir: paths.logDir,
      lines: allLines.slice(-limit),
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
}

module.exports = {
  startRecording,
  resumeRecording,
  stopRecording,
  listRecordings,
  mergeRecordings,
  deleteRecording,
  getLiveFrame,
  getLiveControls,
  performLiveAction,
  getRecentLogs,
};
