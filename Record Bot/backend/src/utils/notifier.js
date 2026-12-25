/**
 * backend/src/utils/notifier.js
 * Lightweight cross-platform desktop notification helper (no native dependencies).
 * Falls back gracefully to console logs when notifications are unavailable.
 */

const { execFile } = require('child_process');

function escapePs(str) {
  return String(str || '').replace(/'/g, "''").replace(/\r?\n/g, ' ');
}

function escapeAppleScript(str) {
  return String(str || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r?\n/g, ' ');
}

/**
 * Displays a native OS desktop notification asynchronously (never blocks or throws).
 * @param {string} title
 * @param {string} message
 */
function notifyDesktop(title, message) {
  const safeTitle = String(title || 'MeetRecord Pro').slice(0, 80);
  const safeMsg = String(message || '').slice(0, 240);

  try {
    if (process.platform === 'win32') {
      const psScript = [
        '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null',
        '[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null',
        `$xml = New-Object Windows.Data.Xml.Dom.XmlDocument`,
        `$xml.LoadXml('<toast><visual><binding template="ToastGeneric"><text>${escapePs(safeTitle)}</text><text>${escapePs(safeMsg)}</text></binding></visual></toast>')`,
        `$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)`,
        `[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('MeetRecord Pro').Show($toast)`,
      ].join('; ');
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', psScript], {
        windowsHide: true,
        timeout: 5000,
      }, () => {});
      return;
    }

    if (process.platform === 'darwin') {
      execFile(
        'osascript',
        ['-e', `display notification "${escapeAppleScript(safeMsg)}" with title "${escapeAppleScript(safeTitle)}"`],
        { timeout: 5000 },
        () => {}
      );
      return;
    }

    if (process.platform === 'linux') {
      execFile('notify-send', [safeTitle, safeMsg], { timeout: 5000 }, () => {});
    }
  } catch {
    // Non-fatal: already logged by caller
  }
}

module.exports = { notifyDesktop };
