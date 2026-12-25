/**
 * backend/src/services/storageService.js
 * Service for tracking file downloads, polling completion, and recording session metadata
 */

const fs = require('fs');
const path = require('path');

/**
 * Monitors the download directory until active Chrome downloads (.crdownload / .tmp) finish
 * and the expected recording media/transcripts are on disk.
 * @param {string} downloadDir
 * @param {number} [timeoutMs]
 * @param {Set<string>|null} [initialFiles] Snapshot of files existing before download started
 * @returns {Promise<object>}
 */
async function waitForDownloads(downloadDir, timeoutMs = 45000, initialFiles = null) {
  console.log(`[StorageService] Monitoring ${downloadDir} for completed files...`);
  const startTime = Date.now();

  return new Promise((resolve, reject) => {
    const checkInterval = setInterval(() => {
      if (Date.now() - startTime > timeoutMs) {
        clearInterval(checkInterval);
        return reject(new Error('Timed out waiting for file downloads to finalize.'));
      }

      try {
        if (!fs.existsSync(downloadDir)) return;
        const files = fs.readdirSync(downloadDir);
        // Chrome downloads have .crdownload extension while downloading
        const activeDownloads = files.filter((f) => f.endsWith('.crdownload') || f.endsWith('.tmp'));

        // Don't finish while Chrome is actively downloading
        if (activeDownloads.length > 0) return;

        // If initialFiles snapshot was provided, focus on new files
        const candidateFiles = initialFiles
          ? files.filter((f) => !initialFiles.has(f) && !f.startsWith('.'))
          : files.filter((f) => !f.startsWith('.'));

        const webmFiles = candidateFiles.filter((f) => f.endsWith('.webm') || f.endsWith('.mp4'));
        const txtFiles = candidateFiles.filter((f) => f.endsWith('.txt'));
        const vttFiles = candidateFiles.filter((f) => f.endsWith('.vtt'));
        const csvFiles = candidateFiles.filter((f) => f.endsWith('.csv'));

        if (webmFiles.length > 0 || txtFiles.length > 0) {
          clearInterval(checkInterval);
          console.log('[StorageService] All downloads finalized successfully:');
          console.log(`  - Video: ${webmFiles.join(', ') || 'none'}`);
          console.log(`  - Transcripts: ${txtFiles.join(', ') || 'none'}`);
          console.log(`  - Subtitles: ${vttFiles.join(', ') || 'none'}`);
          console.log(`  - Attendance: ${csvFiles.join(', ') || 'none'}`);

          return resolve({
            directory: downloadDir,
            videos: webmFiles.map((f) => path.join(downloadDir, f)),
            transcripts: txtFiles.map((f) => path.join(downloadDir, f)),
            subtitles: vttFiles.map((f) => path.join(downloadDir, f)),
            attendance: csvFiles.map((f) => path.join(downloadDir, f)),
          });
        }
      } catch (err) {
        // Directory read error, retry next tick
      }
    }, 1000);
  });
}

const RESERVED_WINDOWS_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/**
 * Sanitizes a meeting/class name into a safe cross-platform filename base.
 * Handles illegal characters, control chars, trailing dots/spaces, reserved Windows names, and length caps.
 * @param {string} rawName
 * @param {string} [fallback]
 * @returns {string}
 */
function sanitizeFilenameBase(rawName, fallback = 'Class Recording') {
  let cleaned = String(rawName || '')
    .replace(/\s+Bot$/i, '')
    .replace(/[\x00-\x1f<>:"/\\|?*]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .slice(0, 80)
    .replace(/[.\s]+$/g, '');

  if (!cleaned || RESERVED_WINDOWS_NAMES.test(cleaned)) {
    return fallback;
  }
  return cleaned;
}

/**
 * Formats a recording base filename as "<Class Name> - <YYYY-MM-DD>" (optionally with " (Part N)").
 * Uses IST local date so late-night/early-morning classes match the user's schedule.
 * @param {string} className
 * @param {Date} [date]
 * @param {number} [segment]
 * @returns {string}
 */
function buildRecordingBaseName(className, date = new Date(), segment = 1) {
  const safeClass = sanitizeFilenameBase(className);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date); // YYYY-MM-DD
  const partSuffix = segment > 1 ? ` (Part ${segment})` : '';
  return `${safeClass} - ${parts}${partSuffix}`;
}

/**
 * Returns a non-colliding file path inside downloadDir by appending " (2)", " (3)", ... when needed.
 */
function getUniqueFilePath(downloadDir, baseName, ext) {
  let candidate = path.join(downloadDir, `${baseName}${ext}`);
  if (!fs.existsSync(candidate)) return candidate;
  for (let n = 2; n < 1000; n++) {
    candidate = path.join(downloadDir, `${baseName} (${n})${ext}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  return path.join(downloadDir, `${baseName} (${Date.now()})${ext}`);
}

/**
 * Renames newly downloaded session files to "<Class Name> - <YYYY-MM-DD>.<ext>" with collision safety.
 * @param {string} downloadDir
 * @param {object} results
 * @param {string} className
 * @param {{ segment?: number, date?: Date }} [options]
 * @returns {object} Updated results with renamed paths and `baseName`
 */
function renameSessionFiles(downloadDir, results, className, options = {}) {
  if (!results || !downloadDir) return results;
  const baseName = buildRecordingBaseName(className, options.date || new Date(), options.segment || 1);

  const renameList = (filePaths) => {
    if (!Array.isArray(filePaths)) return [];
    return filePaths.map((oldPath, idx) => {
      try {
        if (!oldPath || !fs.existsSync(oldPath)) return oldPath;
        const ext = path.extname(oldPath);
        const itemBase = filePaths.length > 1 ? `${baseName} (${idx + 1})` : baseName;
        const newPath = getUniqueFilePath(downloadDir, itemBase, ext);
        if (path.resolve(oldPath) === path.resolve(newPath)) return oldPath;
        fs.renameSync(oldPath, newPath);
        console.log(`[StorageService] Renamed "${path.basename(oldPath)}" -> "${path.basename(newPath)}"`);
        return newPath;
      } catch (err) {
        console.warn(`[StorageService] Could not rename "${path.basename(oldPath)}": ${err.message}`);
        return oldPath;
      }
    });
  };

  return {
    ...results,
    baseName,
    videos: renameList(results.videos),
    transcripts: renameList(results.transcripts),
    subtitles: renameList(results.subtitles),
    attendance: renameList(results.attendance),
  };
}

/**
 * Saves JSON metadata about the recording session using the clean class+date base name when available.
 * @param {string} downloadDir
 * @param {object} metadata
 * @param {string} [baseName]
 * @returns {string} File path written
 */
function writeSessionMetadata(downloadDir, metadata, baseName = null) {
  const safeBase = baseName ? sanitizeFilenameBase(baseName) : `session-${Date.now()}`;
  const metaPath = getUniqueFilePath(downloadDir, safeBase, '.metadata.json');
  fs.writeFileSync(metaPath, JSON.stringify(metadata, null, 2), 'utf-8');
  console.log(`[StorageService] Session metadata saved to: ${metaPath}`);
  return metaPath;
}

module.exports = {
  sanitizeFilenameBase,
  buildRecordingBaseName,
  renameSessionFiles,
  waitForDownloads,
  writeSessionMetadata,
};
