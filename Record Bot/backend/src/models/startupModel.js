/**
 * backend/src/models/startupModel.js
 * Manages Windows auto-start using the standard per-user registry key:
 *   HKCU\Software\Microsoft\Windows\CurrentVersion\Run
 * Avoids PowerShell COM / WScript.Shell / VBS / hidden Startup .lnk patterns
 * that trigger antivirus behavioral heuristics (e.g. Bitdefender ATD).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const config = require('../config');

const RUN_KEY_PATH = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const RUN_VALUE_NAME = 'MeetRecordPro';
const LEGACY_STARTUP_LNK = 'Google Meet Recorder.lnk';
const LEGACY_VBS_NAME = 'GoogleMeetRecorder.vbs';
const MAC_LAUNCH_AGENT_LABEL = 'com.meetrecordpro.agent';

function getMacLaunchAgentPath() {
  return path.join(os.homedir(), 'Library', 'LaunchAgents', `${MAC_LAUNCH_AGENT_LABEL}.plist`);
}

function getLinuxAutostartPath() {
  const xdgConfig = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(xdgConfig, 'autostart', 'meetrecordpro.desktop');
}

function getStartupFolder() {
  if (process.platform === 'win32' && process.env.APPDATA) {
    const dir = path.join(process.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
    if (fs.existsSync(dir)) return dir;
  }
  return null;
}

function getStartupShortcutPath() {
  if (process.platform === 'darwin') return getMacLaunchAgentPath();
  if (process.platform === 'linux') return getLinuxAutostartPath();
  const folder = getStartupFolder();
  return folder ? path.join(folder, LEGACY_STARTUP_LNK) : null;
}

function cleanupLegacyStartupFiles() {
  const folder = getStartupFolder();
  if (!folder) return;
  for (const name of [LEGACY_STARTUP_LNK, LEGACY_VBS_NAME]) {
    const fullPath = path.join(folder, name);
    if (fs.existsSync(fullPath)) {
      try { fs.unlinkSync(fullPath); } catch {}
    }
  }
}

function queryRunKeyValue() {
  if (process.platform !== 'win32') return null;
  try {
    const out = execFileSync('reg.exe', ['query', RUN_KEY_PATH, '/v', RUN_VALUE_NAME], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    return out && out.includes(RUN_VALUE_NAME) ? out.trim() : null;
  } catch {
    return null;
  }
}

function isStartupEnabled() {
  if (process.platform === 'darwin') {
    return fs.existsSync(getMacLaunchAgentPath());
  }
  if (process.platform === 'linux') {
    return fs.existsSync(getLinuxAutostartPath());
  }
  if (queryRunKeyValue()) return true;
  const folder = getStartupFolder();
  if (!folder) return false;
  return (
    fs.existsSync(path.join(folder, LEGACY_STARTUP_LNK)) ||
    fs.existsSync(path.join(folder, LEGACY_VBS_NAME))
  );
}

function resolveWindowsExecutable(customProjDir = null) {
  let winProjDir = customProjDir || config.EXTENSION_ROOT.replace(/\//g, '\\');
  const candidates = [
    { exe: path.join(path.dirname(winProjDir), 'MeetRecordPro.exe'), dir: path.dirname(winProjDir) },
    { exe: path.join(winProjDir, 'MeetRecordPro.exe'), dir: winProjDir },
    { exe: path.join(path.dirname(winProjDir), 'Google Meet Recorder.exe'), dir: path.dirname(winProjDir) },
    { exe: path.join(winProjDir, 'Google Meet Recorder.exe'), dir: winProjDir },
  ];
  for (const c of candidates) {
    if (fs.existsSync(c.exe)) {
      return { command: `"${c.exe}" --startup`, projectDir: c.dir };
    }
  }
  const serverJs = path.join(winProjDir, 'backend', 'src', 'server.js');
  return { command: `"${process.execPath}" "${serverJs}" --startup`, projectDir: winProjDir };
}

function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function enableStartup(customProjDir = null) {
  if (process.platform === 'darwin') {
    const plistPath = getMacLaunchAgentPath();
    const serverJs = path.join(customProjDir || config.EXTENSION_ROOT, 'backend', 'src', 'server.js');
    fs.mkdirSync(path.dirname(plistPath), { recursive: true });
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${MAC_LAUNCH_AGENT_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escapeXml(process.execPath)}</string>
    <string>${escapeXml(serverJs)}</string>
    <string>--startup</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <false/>
</dict>
</plist>
`;
    fs.writeFileSync(plistPath, plist, 'utf-8');
    try {
      execFileSync('launchctl', ['load', '-w', plistPath], { stdio: 'ignore' });
    } catch {}
    return {
      enabled: true,
      launchAgentPath: plistPath,
      command: `"${process.execPath}" "${serverJs}" --startup`,
      message: 'MeetRecord Pro is now set to start automatically on macOS login.',
    };
  }

  if (process.platform === 'linux') {
    const desktopPath = getLinuxAutostartPath();
    const serverJs = path.join(customProjDir || config.EXTENSION_ROOT, 'backend', 'src', 'server.js');
    fs.mkdirSync(path.dirname(desktopPath), { recursive: true });
    const desktopEntry = `[Desktop Entry]
Type=Application
Name=MeetRecord Pro
Comment=Automated Meeting Recording Bot
Exec="${process.execPath}" "${serverJs}" --startup
Terminal=false
X-GNOME-Autostart-enabled=true
`;
    fs.writeFileSync(desktopPath, desktopEntry, 'utf-8');
    return {
      enabled: true,
      desktopFilePath: desktopPath,
      command: `"${process.execPath}" "${serverJs}" --startup`,
      message: 'MeetRecord Pro is now set to start automatically on Linux login.',
    };
  }

  cleanupLegacyStartupFiles();

  const { command, projectDir } = resolveWindowsExecutable(customProjDir);
  execFileSync(
    'reg.exe',
    ['add', RUN_KEY_PATH, '/v', RUN_VALUE_NAME, '/t', 'REG_SZ', '/d', command, '/f'],
    { stdio: 'ignore', windowsHide: true }
  );

  return {
    enabled: true,
    registryKey: `${RUN_KEY_PATH}\\${RUN_VALUE_NAME}`,
    command,
    projectDir,
    message: 'MeetRecord Pro is now set to start automatically with Windows.',
  };
}

function disableStartup() {
  if (process.platform === 'darwin') {
    const plistPath = getMacLaunchAgentPath();
    if (fs.existsSync(plistPath)) {
      try {
        execFileSync('launchctl', ['unload', '-w', plistPath], { stdio: 'ignore' });
      } catch {}
      try { fs.unlinkSync(plistPath); } catch {}
    }
    return {
      enabled: false,
      message: 'MeetRecord Pro was removed from macOS login items.',
    };
  }

  if (process.platform === 'linux') {
    const desktopPath = getLinuxAutostartPath();
    if (fs.existsSync(desktopPath)) {
      try { fs.unlinkSync(desktopPath); } catch {}
    }
    return {
      enabled: false,
      message: 'MeetRecord Pro was removed from Linux autostart.',
    };
  }

  if (process.platform === 'win32') {
    try {
      execFileSync('reg.exe', ['delete', RUN_KEY_PATH, '/v', RUN_VALUE_NAME, '/f'], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } catch {}
  }
  cleanupLegacyStartupFiles();

  return {
    enabled: false,
    message: 'MeetRecord Pro was removed from Windows startup.',
  };
}

module.exports = {
  RUN_KEY_PATH,
  RUN_VALUE_NAME,
  getStartupFolder,
  getStartupShortcutPath,
  isStartupEnabled,
  enableStartup,
  disableStartup,
};
