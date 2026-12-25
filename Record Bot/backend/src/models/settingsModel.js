/**
 * backend/src/models/settingsModel.js
 * Model managing persistent bot preferences, storage path, and auto-leave configuration
 */

const fs = require('fs');
const path = require('path');
const config = require('../config');

const SETTINGS_FILE = config.SETTINGS_FILE;

const DEFAULT_SETTINGS = {
  storagePath: config.DEFAULT_RECORDINGS_DIR,
  botName: 'Meeting Recorder Bot',
  muteMicOnJoin: true,
  turnOffCameraOnJoin: true,
  autoOpenBrowser: true,
  runBrowserInBackground: true, // Keep Chrome off-screen during automated recording until "Open Window" is clicked
  browserEngine: 'system_chrome', // 'system_chrome' | 'testing_chrome'
  rejoinRetries: 5, // Auto retry up to 5 times to rejoin class if disconnected or join fails
  rejoinDelaySec: 10, // Wait 10 seconds between retry attempts
  autoRejoinOnDisconnect: true, // Auto retry rejoins if call drops unexpectedly
  maxLobbyWaitMin: 15, // Wait up to 15 minutes for host to let bot into class
  richColor: false, // Opt-in higher bitrate for richer colors & gradients
  autoCompressHevc: true, // Auto-transcode WebM recordings to compact H.265 MP4 when ffmpeg is installed
  deleteSourceAfterCompress: true, // Delete original .webm ONLY after ffprobe verifies the converted .hevc.mp4
  watchDirs: [], // Extra folders (e.g. D:\Lectures, E:\Meetings) to auto-scan for uncompressed .webm files
  webhookSecret: '',
  retentionDays: 30,
  ai: {
    provider: 'auto', // 'auto' | 'gemini' | 'openai' | 'ollama' | 'extractive'
    model: '',
    ollamaUrl: 'http://localhost:11434',
  },
  autoLeave: {
    enabled: true,
    minParticipants: 3,
    keepAliveIfParticipantsAbove: 3, // Do not leave after scheduled duration if more than 3 members remain
    gracePeriodSec: 60,
    onHostExit: true,
    maxDurationEnforced: true,
    onSilence: false,
    silenceMinutes: 10,
  },
};

/**
 * Loads current settings from settings.json or initializes with defaults
 * @returns {object}
 */
function getSettings() {
  if (!fs.existsSync(SETTINGS_FILE)) {
    try {
      fs.writeFileSync(SETTINGS_FILE, JSON.stringify(DEFAULT_SETTINGS, null, 2), 'utf-8');
    } catch (e) {
      console.warn('[SettingsModel] Could not initialize settings.json:', e.message);
    }
    return { ...DEFAULT_SETTINGS };
  }

  try {
    const raw = fs.readFileSync(SETTINGS_FILE, 'utf-8');
    const parsed = JSON.parse(raw);
    const merged = {
      ...DEFAULT_SETTINGS,
      ...parsed,
      autoLeave: {
        ...DEFAULT_SETTINGS.autoLeave,
        ...(parsed.autoLeave || {}),
      },
    };
    if (!merged.storagePath || config.isInsideProgramFiles(merged.storagePath)) {
      merged.storagePath = config.DEFAULT_RECORDINGS_DIR;
    }
    return merged;
  } catch (err) {
    console.error('[SettingsModel] Error reading settings.json:', err.message);
    return { ...DEFAULT_SETTINGS };
  }
}

/**
 * Merges and saves updated settings to settings.json
 * @param {object} newSettings
 * @returns {object}
 */
function saveSettings(newSettings) {
  try {
    let current = { ...DEFAULT_SETTINGS };
    if (fs.existsSync(SETTINGS_FILE)) {
      try {
        const raw = fs.readFileSync(SETTINGS_FILE, 'utf-8');
        const parsed = JSON.parse(raw);
        current = {
          ...DEFAULT_SETTINGS,
          ...parsed,
          autoLeave: {
            ...DEFAULT_SETTINGS.autoLeave,
            ...(parsed.autoLeave || {}),
          },
        };
      } catch (e) {
        // fallback to default
      }
    }

    const merged = {
      ...current,
      ...newSettings,
      autoLeave: {
        ...current.autoLeave,
        ...(newSettings.autoLeave || {}),
      },
    };

    if (!merged.storagePath || config.isInsideProgramFiles(merged.storagePath)) {
      merged.storagePath = config.DEFAULT_RECORDINGS_DIR;
    }

    // Ensure storage path directory exists
    if (merged.storagePath && !fs.existsSync(merged.storagePath)) {
      try {
        fs.mkdirSync(merged.storagePath, { recursive: true });
      } catch (e) {
        console.warn(`[SettingsModel] Could not create storage directory ${merged.storagePath}:`, e.message);
      }
    }

    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(merged, null, 2), 'utf-8');
    return merged;
  } catch (err) {
    console.error('[SettingsModel] Error saving settings.json:', err.message);
    throw err;
  }
}

module.exports = {
  SETTINGS_FILE,
  DEFAULT_SETTINGS,
  getSettings,
  saveSettings,
};
