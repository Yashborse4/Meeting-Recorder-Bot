/**
 * backend/src/services/postProcessService.js
 * Optional ffmpeg post-processing (remux/compress to MP4 or extract audio),
 * retention cleanup, and system health diagnostics.
 */

const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const config = require('../config');
const { notifyDesktop } = require('../utils/notifier');

const cachedBinaryPaths = { ffmpeg: null, ffprobe: null };
const cachedBinaryFound = { ffmpeg: false, ffprobe: false };
let cachedHevcEncoder = null;

const LOW_DISK_WARNING_MB = 1024; // 1 GB minimum recommended free space

/**
 * Detects the best available HEVC encoder (hardware NVENC/QSV/AMF first, CPU libx265 fallback).
 * @returns {{ codec: string, args: string[], isHardware: boolean }}
 */
function detectBestHevcEncoder() {
  if (cachedHevcEncoder) return cachedHevcEncoder;
  const ffmpegBin = resolveBinaryPath('ffmpeg');
  let encodersOut = '';
  try {
    const res = spawnSync(ffmpegBin, ['-hide_banner', '-encoders'], {
      encoding: 'utf-8',
      timeout: 5000,
      windowsHide: true,
    });
    if (res.status === 0 && res.stdout) encodersOut = res.stdout;
  } catch {}

  const candidates = [
    {
      codec: 'hevc_nvenc',
      isHardware: true,
      args: ['-c:v', 'hevc_nvenc', '-preset', 'p5', '-cq', '25', '-b:v', '0'],
    },
    {
      codec: 'hevc_qsv',
      isHardware: true,
      args: ['-c:v', 'hevc_qsv', '-preset', 'medium', '-global_quality', '25'],
    },
    {
      codec: 'hevc_amf',
      isHardware: true,
      args: ['-c:v', 'hevc_amf', '-quality', 'balanced', '-rc', 'cqp', '-qp_i', '24', '-qp_p', '26'],
    },
  ];

  // Probe each candidate quickly with a 0.1s null test to ensure driver/hardware actually works
  for (const cand of candidates) {
    if (!encodersOut.includes(cand.codec)) continue;
    try {
      const test = spawnSync(
        ffmpegBin,
        ['-v', 'error', '-f', 'lavfi', '-i', 'nullsrc=s=128x128:d=0.1', ...cand.args, '-f', 'null', '-'],
        { timeout: 6000, windowsHide: true }
      );
      if (test.status === 0) {
        console.log(`[PostProcess] Hardware HEVC encoder detected: ${cand.codec}`);
        cachedHevcEncoder = cand;
        return cand;
      }
    } catch {}
  }

  cachedHevcEncoder = {
    codec: 'libx265',
    isHardware: false,
    args: ['-c:v', 'libx265', '-preset', 'medium', '-crf', '24'],
  };
  return cachedHevcEncoder;
}

/**
 * Checks whether targetDir has at least `minMB` free space.
 * @param {string} targetDir
 * @param {number} [minMB]
 * @returns {{ ok: boolean, low: boolean, freeMB: number|null, freeGB: number|null, error?: string }}
 */
function checkLowDiskSpace(targetDir, minMB = LOW_DISK_WARNING_MB) {
  const health = getDiskHealth(targetDir);
  if (!health.ok) return { ok: false, low: true, freeMB: null, freeGB: null, error: health.error };
  const low = typeof health.freeMB === 'number' && health.freeMB < minMB;
  return {
    ok: true,
    low,
    freeMB: health.freeMB,
    freeGB: health.freeGB,
  };
}

/**
 * Resolves ffmpeg / ffprobe binary path, preferring bundled binaries over system PATH:
 *   1. backend/ffmpeg/<bin>.exe (or backend/ffmpeg/bin/<bin>.exe)
 *   2. <EXTENSION_ROOT>/ffmpeg/<bin>.exe
 *   3. System PATH fallback
 */
function resolveBinaryPath(name) {
  if (cachedBinaryPaths[name] && (cachedBinaryPaths[name] === name || fs.existsSync(cachedBinaryPaths[name]))) {
    return cachedBinaryPaths[name];
  }
  const exe = process.platform === 'win32' ? `${name}.exe` : name;
  const candidates = [
    path.join(config.ROOT_DIR, 'ffmpeg', exe),
    path.join(config.ROOT_DIR, 'ffmpeg', 'bin', exe),
    path.join(config.EXTENSION_ROOT, 'ffmpeg', exe),
    path.join(config.EXTENSION_ROOT, 'ffmpeg', 'bin', exe),
  ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      cachedBinaryPaths[name] = candidate;
      return candidate;
    }
  }

  cachedBinaryPaths[name] = name;
  return name;
}

function isBinaryAvailable(name) {
  if (cachedBinaryFound[name]) return true;
  const binPath = resolveBinaryPath(name);
  try {
    const res = spawnSync(binPath, ['-version'], { stdio: 'ignore', timeout: 5000, windowsHide: true });
    if (res.status === 0) {
      cachedBinaryFound[name] = true;
      return true;
    }
  } catch {}
  return false;
}

function isFfmpegAvailable() {
  return isBinaryAvailable('ffmpeg');
}

function getFfmpegDiagnostics() {
  const ffmpegPath = resolveBinaryPath('ffmpeg');
  const ffprobePath = resolveBinaryPath('ffprobe');
  return {
    ffmpegAvailable: isBinaryAvailable('ffmpeg'),
    ffprobeAvailable: isBinaryAvailable('ffprobe'),
    ffmpegPath,
    ffprobePath,
    bundled: ffmpegPath !== 'ffmpeg' && fs.existsSync(ffmpegPath),
  };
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
      const disk = checkLowDiskSpace(downloadDir);
      if (disk.ok && disk.low) {
        const msg = `Low disk space (${disk.freeMB} MB free). Skipping HEVC compression for ${safeName}.`;
        console.warn(`[PostProcess] ${msg}`);
        notifyDesktop('Low Disk Space', msg);
        const err = new Error(msg);
        err.status = 507;
        return reject(err);
      }
      const enc = detectBestHevcEncoder();
      args = [
        '-y',
        '-i',
        inputPath,
        ...enc.args,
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
        '128k',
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

    const ffmpegBin = resolveBinaryPath('ffmpeg');
    const proc = spawn(ffmpegBin, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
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
    const ffprobeBin = resolveBinaryPath('ffprobe');
    const res = spawnSync(
      ffprobeBin,
      [
        '-v',
        'error',
        '-print_format',
        'json',
        '-show_format',
        '-show_streams',
        filePath,
      ],
      { encoding: 'utf-8', timeout: 15_000, windowsHide: true }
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

function isCompressionActive() {
  return Boolean(isProcessingQueue || compressionQueue.length > 0);
}

/**
 * Losslessly concatenates multiple recording segments (e.g. Part 1 + Part 2) into one file.
 * @param {string} downloadDir
 * @param {string[]} filenames
 * @param {string} outputFilename
 * @returns {Promise<{ ok: boolean, output: string, outputPath: string, sizeBytes: number }>}
 */
function mergeVideoSegments(downloadDir, filenames, outputFilename) {
  return new Promise((resolve, reject) => {
    if (!isFfmpegAvailable()) {
      return reject(new Error('ffmpeg is not available.'));
    }
    if (!Array.isArray(filenames) || filenames.length < 2) {
      return reject(new Error('At least 2 video files are required to merge.'));
    }
    const safePaths = filenames.map((f) => path.join(downloadDir, path.basename(String(f || ''))));
    for (const p of safePaths) {
      if (!fs.existsSync(p)) {
        return reject(new Error(`Segment not found: ${path.basename(p)}`));
      }
    }

    const safeOutName = path.basename(String(outputFilename || `merged-${Date.now()}.mp4`));
    const finalOut = path.join(downloadDir, safeOutName);
    const listFile = path.join(downloadDir, `.concat-${Date.now()}.txt`);
    const listContent = safePaths.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join('\n');
    fs.writeFileSync(listFile, listContent, 'utf-8');

    const ffmpegBin = resolveBinaryPath('ffmpeg');
    const proc = spawn(
      ffmpegBin,
      ['-y', '-f', 'concat', '-safe', '0', '-i', listFile, '-c', 'copy', '-movflags', '+faststart', finalOut],
      { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true }
    );
    let stderrTail = '';
    proc.stderr.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk.toString()).slice(-1000);
    });
    proc.on('error', (err) => {
      try { fs.unlinkSync(listFile); } catch {}
      reject(err);
    });
    proc.on('close', (code) => {
      try { fs.unlinkSync(listFile); } catch {}
      if (code !== 0 || !fs.existsSync(finalOut) || fs.statSync(finalOut).size === 0) {
        return reject(new Error(`ffmpeg concat failed (code ${code}): ${stderrTail.trim()}`));
      }
      resolve({
        ok: true,
        output: safeOutName,
        outputPath: finalOut,
        sizeBytes: fs.statSync(finalOut).size,
      });
    });
  });
}

/**
 * Checks if a recorded video file has an audio stream (flags silent/no-audio captures early).
 * @param {string} filePath
 * @returns {{ hasVideo: boolean, hasAudio: boolean, duration: number, warning: string|null }}
 */
function checkRecordingAudioHealth(filePath) {
  const info = probeMediaInfo(filePath);
  if (!info) {
    return { hasVideo: false, hasAudio: false, duration: 0, warning: 'Could not probe media file.' };
  }
  const warning = !info.hasAudio
    ? 'Recording has NO audio stream — check tab audio / browser capture.'
    : info.duration < 2
      ? 'Recording is shorter than 2 seconds.'
      : null;
  if (warning) {
    console.warn(`[PostProcess] Audio/media warning for ${path.basename(filePath)}: ${warning}`);
  }
  return { ...info, warning };
}

module.exports = {
  resolveBinaryPath,
  isFfmpegAvailable,
  getFfmpegDiagnostics,
  detectBestHevcEncoder,
  getDiskHealth,
  checkLowDiskSpace,
  runRetentionCleanup,
  processRecording,
  verifyConvertedVideo,
  hasValidHevcOutput,
  findPendingWebmFiles,
  enqueueHevcCompression,
  scanAndQueuePendingWebm,
  scanAndQueuePendingDirs,
  isCompressionActive,
  mergeVideoSegments,
  checkRecordingAudioHealth,
};
