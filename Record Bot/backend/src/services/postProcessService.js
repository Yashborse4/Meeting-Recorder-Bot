/**
 * backend/src/services/postProcessService.js
 * Optional ffmpeg post-processing (remux/compress to MP4 or extract audio),
 * retention cleanup, and system health diagnostics.
 */

const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

let cachedFfmpegFound = false;

function isFfmpegAvailable() {
  if (cachedFfmpegFound) return true;
  try {
    const res = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore', timeout: 5000 });
    if (res.status === 0) {
      cachedFfmpegFound = true;
      return true;
    }
  } catch {}
  return false;
}

function getDiskHealth(targetDir) {
  try {
    if (!fs.existsSync(targetDir)) {
      fs.mkdirSync(targetDir, { recursive: true });
    }
    if (typeof fs.statfsSync === 'function') {
      const stat = fs.statfsSync(targetDir);
      const totalBytes = stat.blocks * stat.bsize;
      const freeBytes = stat.bfree * stat.bsize;
      return {
        ok: true,
        freeMB: Math.round(freeBytes / (1024 * 1024)),
        totalMB: Math.round(totalBytes / (1024 * 1024)),
        freeGB: Number((freeBytes / (1024 * 1024 * 1024)).toFixed(2)),
      };
    }
  } catch (err) {
    return { ok: false, error: err.message };
  }
  return { ok: true, freeMB: null, totalMB: null, freeGB: null };
}

/**
 * Deletes files older than retentionDays inside downloadDir.
 */
function runRetentionCleanup(downloadDir, retentionDays = 30) {
  if (!Number.isFinite(retentionDays) || retentionDays <= 0) {
    return { deleted: [], kept: 0 };
  }
  if (!fs.existsSync(downloadDir)) return { deleted: [], kept: 0 };

  const cutoffMs = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
  const deleted = [];
  let kept = 0;

  for (const name of fs.readdirSync(downloadDir)) {
    if (name.startsWith('.')) continue;
    const fullPath = path.join(downloadDir, name);
    try {
      const stat = fs.statSync(fullPath);
      if (!stat.isFile()) continue;
      if (stat.mtimeMs < cutoffMs) {
        fs.unlinkSync(fullPath);
        deleted.push(name);
      } else {
        kept++;
      }
    } catch {}
  }

  return { deleted, kept };
}

/**
 * Runs an ffmpeg conversion job on a recording file.
 * Modes:
 *   - 'compress-mp4': transcode to compact H.264/AAC MP4
 *   - 'extract-audio': extract M4A audio track
 *   - 'remux-mp4': stream-copy into MP4 container with faststart
 */
function processRecording(downloadDir, filename, mode = 'compress-mp4') {
  return new Promise((resolve, reject) => {
    if (!isFfmpegAvailable()) {
      const err = new Error('ffmpeg is not installed or not available on PATH.');
      err.status = 501;
      return reject(err);
    }

    const safeName = path.basename(filename);
    const inputPath = path.join(downloadDir, safeName);
    if (!fs.existsSync(inputPath)) {
      const err = new Error(`Recording not found: ${safeName}`);
      err.status = 404;
      return reject(err);
    }

    const baseName = safeName.replace(/\.[^.]+$/, '');
    let outputName;
    let args;
    let useAtomicPart = false;

    if (mode === 'extract-audio') {
      outputName = `${baseName}.m4a`;
      args = ['-y', '-i', inputPath, '-vn', '-c:a', 'aac', '-b:a', '128k'];
    } else if (mode === 'remux-mp4') {
      outputName = `${baseName}.remux.mp4`;
      args = ['-y', '-i', inputPath, '-c', 'copy', '-movflags', '+faststart'];
    } else if (mode === 'compress-hevc') {
      outputName = `${baseName}.hevc.mp4`;
      useAtomicPart = true;
      args = [
        '-y',
        '-i',
        inputPath,
        '-c:v',
        'libx265',
        '-preset',
        'medium',
        '-crf',
        '26',
        '-pix_fmt',
        'yuv420p',
        '-colorspace',
        'bt709',
        '-color_primaries',
        'bt709',
        '-color_trc',
        'bt709',
        '-tag:v',
        'hvc1',
        '-c:a',
        'aac',
        '-b:a',
        '96k',
        '-movflags',
        '+faststart',
      ];
    } else {
      outputName = `${baseName}.compressed.mp4`;
      useAtomicPart = true;
      args = [
        '-y',
        '-i',
        inputPath,
        '-c:v',
        'libx264',
        '-preset',
        'fast',
        '-crf',
        '22',
        '-pix_fmt',
        'yuv420p',
        '-colorspace',
        'bt709',
        '-color_primaries',
        'bt709',
        '-color_trc',
        'bt709',
        '-c:a',
        'aac',
        '-b:a',
        '128k',
        '-movflags',
        '+faststart',
      ];
    }

    const finalOutputPath = path.join(downloadDir, outputName);
    const writePath = useAtomicPart ? `${finalOutputPath}.part.mp4` : finalOutputPath;
    args.push(writePath);

    const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderrTail = '';
    proc.stderr.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk.toString()).slice(-1000);
    });
    proc.on('error', (err) => {
      if (useAtomicPart) {
        try { fs.unlinkSync(writePath); } catch {}
      }
      reject(err);
    });
    proc.on('close', (code) => {
      if (code === 0 && fs.existsSync(writePath) && fs.statSync(writePath).size > 0) {
        try {
          if (useAtomicPart) {
            fs.renameSync(writePath, finalOutputPath);
          }
          const stat = fs.statSync(finalOutputPath);
          resolve({
            ok: true,
            mode,
            inputFile: safeName,
            outputFile: outputName,
            sizeBytes: stat.size,
          });
        } catch (err) {
          if (useAtomicPart) {
            try { fs.unlinkSync(writePath); } catch {}
          }
          reject(err);
        }
      } else {
        if (useAtomicPart) {
          try { fs.unlinkSync(writePath); } catch {}
        }
        reject(new Error(`ffmpeg exited with code ${code}: ${stderrTail}`));
      }
    });
  });
}

const compressionQueue = [];
const queuedKeys = new Set();
let isProcessingQueue = false;

function hasValidHevcOutput(downloadDir, webmFilename) {
  const baseName = webmFilename.replace(/\.webm$/i, '');
  const outPath = path.join(downloadDir, `${baseName}.hevc.mp4`);
  try {
    return fs.existsSync(outPath) && fs.statSync(outPath).size > 0;
  } catch {
    return false;
  }
}

function probeMediaInfo(filePath) {
  try {
    const res = spawnSync(
      'ffprobe',
      [
        '-v',
        'error',
        '-print_format',
        'json',
        '-show_format',
        '-show_streams',
        filePath,
      ],
      { encoding: 'utf-8', timeout: 15_000 }
    );
    if (res.status !== 0 || !res.stdout) return null;
    const parsed = JSON.parse(res.stdout);
    const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
    const hasVideo = streams.some((s) => s.codec_type === 'video');
    const hasAudio = streams.some((s) => s.codec_type === 'audio');
    const duration = parseFloat(parsed.format?.duration || '0');
    return {
      hasVideo,
      hasAudio,
      duration: Number.isFinite(duration) ? duration : 0,
    };
  } catch {
    return null;
  }
}

/**
 * Verifies with ffprobe that outputPath is a valid, playable video matching inputPath duration.
 * Never returns ok: true unless every check passes.
 */
function verifyConvertedVideo(inputPath, outputPath) {
  try {
    if (!fs.existsSync(outputPath)) {
      return { ok: false, reason: 'Output file does not exist' };
    }
    const outStat = fs.statSync(outputPath);
    if (outStat.size <= 0) {
      return { ok: false, reason: 'Output file is empty' };
    }
    const outInfo = probeMediaInfo(outputPath);
    if (!outInfo) {
      return { ok: false, reason: 'ffprobe could not read output file' };
    }
    if (!outInfo.hasVideo) {
      return { ok: false, reason: 'Output file has no video stream' };
    }
    if (outInfo.duration <= 0) {
      return { ok: false, reason: 'Output duration is zero or unreadable' };
    }
    const inInfo = fs.existsSync(inputPath) ? probeMediaInfo(inputPath) : null;
    if (inInfo && inInfo.duration > 0) {
      const diff = Math.abs(outInfo.duration - inInfo.duration);
      const tolerance = Math.max(2.5, inInfo.duration * 0.03);
      if (diff > tolerance) {
        return {
          ok: false,
          reason: `Duration mismatch (input=${inInfo.duration.toFixed(1)}s, output=${outInfo.duration.toFixed(1)}s)`,
        };
      }
      if (inInfo.hasAudio && !outInfo.hasAudio) {
        return { ok: false, reason: 'Input had audio stream but output is missing audio' };
      }
    }
    return { ok: true, sizeBytes: outStat.size, duration: outInfo.duration };
  } catch (err) {
    return { ok: false, reason: err.message };
  }
}

async function drainCompressionQueue() {
  if (isProcessingQueue) return;
  isProcessingQueue = true;
  while (compressionQueue.length > 0) {
    const job = compressionQueue.shift();
    try {
      const inputPath = path.join(job.downloadDir, job.filename);
      const baseName = job.filename.replace(/\.webm$/i, '');
      const outputPath = path.join(job.downloadDir, `${baseName}.hevc.mp4`);

      if (!hasValidHevcOutput(job.downloadDir, job.filename)) {
        console.log(`[CompressionQueue] Compressing ${job.filename} -> H.265 MP4...`);
        const info = await processRecording(job.downloadDir, job.filename, 'compress-hevc');
        console.log(`[CompressionQueue] Done: ${info.outputFile} (${info.sizeBytes ?? 0} bytes)`);
      }

      // 100% verify output before optionally removing the original .webm
      const { getSettings } = require('../models/settingsModel');
      const settings = getSettings();
      if (settings.deleteSourceAfterCompress && fs.existsSync(inputPath)) {
        const verification = verifyConvertedVideo(inputPath, outputPath);
        if (verification.ok) {
          fs.unlinkSync(inputPath);
          console.log(
            `[CompressionQueue] Verified (${verification.duration.toFixed(1)}s, ${verification.sizeBytes} bytes) & removed source: ${job.filename}`
          );
        } else {
          console.warn(
            `[CompressionQueue] Keeping source ${job.filename} — verification failed: ${verification.reason}`
          );
        }
      }
    } catch (err) {
      console.warn(`[CompressionQueue] Failed for ${job.filename}:`, err.message);
    } finally {
      queuedKeys.delete(job.key);
    }
  }
  isProcessingQueue = false;
}

/**
 * Queues a single .webm file for sequential background H.265 compression.
 * Deduplicates identical jobs and skips files that already have a .hevc.mp4 output.
 */
function enqueueHevcCompression(downloadDir, filename) {
  const safeName = path.basename(filename);
  if (!safeName.toLowerCase().endsWith('.webm')) return false;
  if (!isFfmpegAvailable()) return false;
  if (hasValidHevcOutput(downloadDir, safeName)) return false;

  const key = path.resolve(downloadDir, safeName).toLowerCase();
  if (queuedKeys.has(key)) return false;

  queuedKeys.add(key);
  compressionQueue.push({ key, downloadDir, filename: safeName });
  void drainCompressionQueue();
  return true;
}

/**
 * Removes leftover *.part.mp4 temp files from an interrupted compression (e.g. laptop shutdown).
 */
function cleanupStalePartFiles(downloadDir) {
  if (!downloadDir || !fs.existsSync(downloadDir)) return [];
  const removed = [];
  for (const name of fs.readdirSync(downloadDir)) {
    if (!name.toLowerCase().endsWith('.part.mp4')) continue;
    try {
      fs.unlinkSync(path.join(downloadDir, name));
      removed.push(name);
    } catch {}
  }
  return removed;
}

/**
 * Finds all .webm files in downloadDir that lack a matching .hevc.mp4 output.
 */
function findPendingWebmFiles(downloadDir) {
  if (!downloadDir || !fs.existsSync(downloadDir)) return [];
  cleanupStalePartFiles(downloadDir);
  const pending = [];
  for (const name of fs.readdirSync(downloadDir)) {
    if (name.startsWith('.')) continue;
    if (!name.toLowerCase().endsWith('.webm')) continue;
    if (hasValidHevcOutput(downloadDir, name)) continue;
    try {
      const fullPath = path.join(downloadDir, name);
      if (fs.statSync(fullPath).isFile()) {
        pending.push(name);
      }
    } catch {}
  }
  return pending;
}

/**
 * Scans downloadDir for uncompressed .webm recordings and queues them sequentially.
 */
function scanAndQueuePendingWebm(downloadDir) {
  if (!isFfmpegAvailable()) return [];
  const pending = findPendingWebmFiles(downloadDir);
  const queued = [];
  for (const name of pending) {
    if (enqueueHevcCompression(downloadDir, name)) {
      queued.push(name);
    }
  }
  if (queued.length > 0) {
    console.log(`[CompressionQueue] Startup scan queued ${queued.length} pending recording(s): ${queued.join(', ')}`);
  }
  return queued;
}

/**
 * Scans multiple directories (any drive/folder) for uncompressed .webm recordings
 * and queues them sequentially without duplicates.
 */
function scanAndQueuePendingDirs(dirs = []) {
  if (!isFfmpegAvailable()) return [];
  const seenDirs = new Set();
  const queued = [];
  for (const rawDir of dirs) {
    if (!rawDir || typeof rawDir !== 'string') continue;
    const resolved = path.resolve(rawDir);
    const key = resolved.toLowerCase();
    if (seenDirs.has(key)) continue;
    seenDirs.add(key);
    for (const name of findPendingWebmFiles(resolved)) {
      if (enqueueHevcCompression(resolved, name)) {
        queued.push(path.join(resolved, name));
      }
    }
  }
  if (queued.length > 0) {
    console.log(`[CompressionQueue] Multi-folder scan queued ${queued.length} pending recording(s).`);
  }
  return queued;
}

module.exports = {
  isFfmpegAvailable,
  getDiskHealth,
  runRetentionCleanup,
  processRecording,
  verifyConvertedVideo,
  hasValidHevcOutput,
  findPendingWebmFiles,
  enqueueHevcCompression,
  scanAndQueuePendingWebm,
  scanAndQueuePendingDirs,
};
