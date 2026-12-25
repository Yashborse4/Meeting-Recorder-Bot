/**
 * backend/src/utils/logger.js
 * Lightweight rotating file logger that captures console output, warnings, errors,
 * uncaught exceptions, and unhandled promise rejections into <DATA_DIR>/logs/.
 */

const fs = require('fs');
const path = require('path');
const util = require('util');
const config = require('../config');

const MAX_LOG_BYTES = 5 * 1024 * 1024; // 5 MB per file
const MAX_BACKUPS = 3;

let initialized = false;
let logDir = null;
let appLogPath = null;
let errorLogPath = null;

function ensureLogDir() {
  if (!logDir) {
    logDir = path.join(config.DATA_DIR, 'logs');
    appLogPath = path.join(logDir, 'app.log');
    errorLogPath = path.join(logDir, 'error.log');
  }
  if (!fs.existsSync(logDir)) {
    fs.mkdirSync(logDir, { recursive: true });
  }
  return logDir;
}

function rotateIfNeeded(filePath) {
  try {
    if (!fs.existsSync(filePath)) return;
    if (fs.statSync(filePath).size < MAX_LOG_BYTES) return;

    for (let i = MAX_BACKUPS - 1; i >= 1; i--) {
      const older = `${filePath}.${i}`;
      const newer = `${filePath}.${i + 1}`;
      if (fs.existsSync(older)) {
        try {
          if (fs.existsSync(newer)) fs.unlinkSync(newer);
          fs.renameSync(older, newer);
        } catch {}
      }
    }
    const firstBackup = `${filePath}.1`;
    if (fs.existsSync(firstBackup)) fs.unlinkSync(firstBackup);
    fs.renameSync(filePath, firstBackup);
  } catch {}
}

function appendLine(filePath, line) {
  try {
    ensureLogDir();
    rotateIfNeeded(filePath);
    fs.appendFileSync(filePath, line + '\n', 'utf-8');
  } catch {}
}

function formatEntry(level, args) {
  const ts = new Date().toISOString();
  const text = args
    .map((arg) => {
      if (arg instanceof Error) {
        return arg.stack || arg.message;
      }
      if (typeof arg === 'string') return arg;
      return util.inspect(arg, { depth: 4, colors: false });
    })
    .join(' ');
  return `[${ts}] [${level}] ${text}`;
}

/**
 * Installs global file logging by teeing console.* methods and capturing fatal process errors.
 * Safe to call multiple times (idempotent).
 * @returns {{ logDir: string, appLogPath: string, errorLogPath: string }}
 */
function initFileLogger(tag = 'app') {
  ensureLogDir();
  if (initialized) {
    return { logDir, appLogPath, errorLogPath };
  }
  initialized = true;

  const orig = {
    log: console.log.bind(console),
    info: console.info.bind(console),
    warn: console.warn.bind(console),
    error: console.error.bind(console),
  };

  console.log = (...args) => {
    orig.log(...args);
    appendLine(appLogPath, formatEntry('INFO', args));
  };

  console.info = (...args) => {
    orig.info(...args);
    appendLine(appLogPath, formatEntry('INFO', args));
  };

  console.warn = (...args) => {
    orig.warn(...args);
    const line = formatEntry('WARN', args);
    appendLine(appLogPath, line);
    appendLine(errorLogPath, line);
  };

  console.error = (...args) => {
    orig.error(...args);
    const line = formatEntry('ERROR', args);
    appendLine(appLogPath, line);
    appendLine(errorLogPath, line);
  };

  process.on('uncaughtException', (err) => {
    const line = formatEntry('FATAL_UNCAUGHT', [err]);
    appendLine(appLogPath, line);
    appendLine(errorLogPath, line);
    orig.error(line);
  });

  process.on('unhandledRejection', (reason) => {
    const line = formatEntry('UNHANDLED_REJECTION', [reason]);
    appendLine(appLogPath, line);
    appendLine(errorLogPath, line);
    orig.error(line);
  });

  appendLine(appLogPath, formatEntry('BOOT', [`Logger initialized (${tag}) — pid=${process.pid}, node=${process.version}, platform=${process.platform}`]));
  return { logDir, appLogPath, errorLogPath };
}

function getLogPaths() {
  ensureLogDir();
  return { logDir, appLogPath, errorLogPath };
}

module.exports = {
  initFileLogger,
  getLogPaths,
};
