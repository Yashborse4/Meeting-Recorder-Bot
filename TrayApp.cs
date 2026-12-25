using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Text;
using System.IO;
using System.Net.NetworkInformation;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

namespace GoogleMeetRecorder {
    static class Program {
        [DllImport("user32.dll")]
        private static extern bool SetProcessDPIAware();

        [STAThread]
        static void Main() {
            try {
                try { SetProcessDPIAware(); } catch { }

                bool isNewInstance;
                using (Mutex mutex = new Mutex(true, "GoogleMeetRecorder_TrayApp_Singleton", out isNewInstance)) {
                    if (!isNewInstance) {
                        TrayAppContext.OpenDashboardUI();
                        return;
                    }

                    Application.EnableVisualStyles();
                    Application.SetCompatibleTextRenderingDefault(false);
                    Application.Run(new TrayAppContext());
                }
            } catch (Exception ex) {
                try {
                    string logPath = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "tray_crash.log");
                    File.WriteAllText(logPath, ex.ToString());
                } catch { }
            }
        }
    }

    public enum TrayStatusState {
        Starting,
        Active,
        Restarting,
        Offline,
        Error
    }

    /// <summary>
    /// Minimal Apple-style dark glass menu with native Windows 11 rounded corners.
    /// </summary>
    internal class DarkGlassMenu : ContextMenuStrip {
        private const int DWMWA_WINDOW_CORNER_PREFERENCE = 33;
        private const int DWMWCP_ROUND = 2;

        [DllImport("dwmapi.dll", CharSet = CharSet.Unicode, PreserveSig = true)]
        private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int attrValue, int attrSize);

        public DarkGlassMenu() {
            ShowImageMargin = false;
            ShowCheckMargin = false;
            AutoSize = true;
            Padding = new Padding(6, 6, 6, 6);
            BackColor = Color.FromArgb(24, 26, 33);
            ForeColor = Color.FromArgb(242, 244, 248);
            Font = CreateMenuFont(9.5f, FontStyle.Regular);
            Renderer = new AppleDarkRenderer();
        }

        public static Font CreateMenuFont(float size, FontStyle style) {
            try {
                Font f = new Font("Segoe UI Variable Text", size, style, GraphicsUnit.Point);
                if (f.Name == "Segoe UI Variable Text") return f;
                f.Dispose();
            } catch { }
            return new Font("Segoe UI", size, style, GraphicsUnit.Point);
        }

        protected override void OnHandleCreated(EventArgs e) {
            base.OnHandleCreated(e);
            try {
                int preference = DWMWCP_ROUND;
                DwmSetWindowAttribute(Handle, DWMWA_WINDOW_CORNER_PREFERENCE, ref preference, sizeof(int));
            } catch { }
        }
    }

    /// <summary>
    /// Custom GDI+ renderer for an Apple-inspired dark glass tray context menu.
    /// </summary>
    internal class AppleDarkRenderer : ToolStripProfessionalRenderer {
        private static readonly Color BgColor = Color.FromArgb(24, 26, 33);
        private static readonly Color BorderColor = Color.FromArgb(48, 52, 64);
        private static readonly Color HoverBg = Color.FromArgb(44, 49, 64);
        private static readonly Color DangerHoverBg = Color.FromArgb(62, 30, 35);
        private static readonly Color DangerText = Color.FromArgb(255, 105, 97);
        private static readonly Color PrimaryText = Color.FromArgb(242, 244, 248);
        private static readonly Color SecondaryText = Color.FromArgb(148, 155, 172);
        private static readonly Color SeparatorColor = Color.FromArgb(40, 44, 55);

        private static GraphicsPath RoundedRect(Rectangle bounds, int radius) {
            GraphicsPath path = new GraphicsPath();
            int d = radius * 2;
            Rectangle arc = new Rectangle(bounds.Location, new Size(d, d));
            path.AddArc(arc, 180, 90);
            arc.X = bounds.Right - d;
            path.AddArc(arc, 270, 90);
            arc.Y = bounds.Bottom - d;
            path.AddArc(arc, 0, 90);
            arc.X = bounds.Left;
            path.AddArc(arc, 90, 90);
            path.CloseFigure();
            return path;
        }

        protected override void OnRenderToolStripBackground(ToolStripRenderEventArgs e) {
            using (SolidBrush brush = new SolidBrush(BgColor)) {
                e.Graphics.FillRectangle(brush, e.AffectedBounds);
            }
        }

        protected override void OnRenderToolStripBorder(ToolStripRenderEventArgs e) {
            Rectangle r = new Rectangle(0, 0, e.ToolStrip.Width - 1, e.ToolStrip.Height - 1);
            using (Pen pen = new Pen(BorderColor, 1f)) {
                e.Graphics.DrawRectangle(pen, r);
            }
        }

        protected override void OnRenderSeparator(ToolStripSeparatorRenderEventArgs e) {
            int y = e.Item.Height / 2;
            using (Pen pen = new Pen(SeparatorColor, 1f)) {
                e.Graphics.DrawLine(pen, 12, y, e.Item.Width - 12, y);
            }
        }

        protected override void OnRenderMenuItemBackground(ToolStripItemRenderEventArgs e) {
            Graphics g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;

            string tag = e.Item.Tag as string ?? "";
            if (tag == "header") return;

            if (e.Item.Selected && e.Item.Enabled) {
                Rectangle rect = new Rectangle(4, 1, e.Item.Width - 8, e.Item.Height - 2);
                Color fill = (tag == "danger") ? DangerHoverBg : HoverBg;
                using (GraphicsPath path = RoundedRect(rect, 7))
                using (SolidBrush brush = new SolidBrush(fill)) {
                    g.FillPath(brush, path);
                }
            }
        }

        protected override void OnRenderItemText(ToolStripItemTextRenderEventArgs e) {
            Graphics g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.TextRenderingHint = TextRenderingHint.ClearTypeGridFit;

            string tag = e.Item.Tag as string ?? "";
            if (tag == "header") {
                // Draw clean status dot + title + subtle subtitle
                TrayStatusState state = TrayAppContext.CurrentStatusState;
                Color dotColor = Color.FromArgb(48, 209, 88); // Apple green
                if (state == TrayStatusState.Starting || state == TrayStatusState.Restarting) {
                    dotColor = Color.FromArgb(255, 214, 10); // Apple amber
                } else if (state == TrayStatusState.Offline || state == TrayStatusState.Error) {
                    dotColor = Color.FromArgb(255, 69, 58); // Apple red
                }

                int dotSize = 8;
                int dotX = 14;
                int dotY = (e.Item.Height - dotSize) / 2;
                using (SolidBrush glow = new SolidBrush(Color.FromArgb(65, dotColor))) {
                    g.FillEllipse(glow, dotX - 3, dotY - 3, dotSize + 6, dotSize + 6);
                }
                using (SolidBrush dot = new SolidBrush(dotColor)) {
                    g.FillEllipse(dot, dotX, dotY, dotSize, dotSize);
                }

                string[] parts = (e.Text ?? "").Split('|');
                string title = parts.Length > 0 ? parts[0] : "MeetRecord Pro";
                string subtitle = parts.Length > 1 ? parts[1] : "";

                using (Font titleFont = DarkGlassMenu.CreateMenuFont(9.5f, FontStyle.Bold))
                using (SolidBrush titleBrush = new SolidBrush(PrimaryText)) {
                    g.DrawString(title, titleFont, titleBrush, new PointF(dotX + dotSize + 10, 6));
                }
                if (!string.IsNullOrEmpty(subtitle)) {
                    using (Font subFont = DarkGlassMenu.CreateMenuFont(8f, FontStyle.Regular))
                    using (SolidBrush subBrush = new SolidBrush(SecondaryText)) {
                        g.DrawString(subtitle, subFont, subBrush, new PointF(dotX + dotSize + 10, 23));
                    }
                }
                return;
            }

            Color textColor = PrimaryText;
            if (tag == "danger" && e.Item.Selected) {
                textColor = DangerText;
            } else if (tag == "danger") {
                textColor = Color.FromArgb(255, 132, 126);
            } else if (!e.Item.Enabled) {
                textColor = SecondaryText;
            }

            int iconLeft = 14;
            int iconY = e.Item.Height / 2;
            DrawVectorIcon(g, tag, iconLeft, iconY, textColor);

            Rectangle textRect = new Rectangle(38, 0, e.Item.Width - 50, e.Item.Height);
            TextFormatFlags flags = TextFormatFlags.VerticalCenter | TextFormatFlags.Left | TextFormatFlags.NoPrefix | TextFormatFlags.SingleLine;
            TextRenderer.DrawText(g, e.Text, e.TextFont, textRect, textColor, flags);
        }

        private static void DrawVectorIcon(Graphics g, string kind, int x, int cy, Color color) {
            using (Pen pen = new Pen(color, 1.45f)) {
                pen.StartCap = LineCap.Round;
                pen.EndCap = LineCap.Round;
                pen.LineJoin = LineJoin.Round;

                if (kind == "dashboard") {
                    // Minimal rounded window glyph
                    g.DrawRectangle(pen, x, cy - 6, 13, 12);
                    g.DrawLine(pen, x, cy - 2, x + 13, cy - 2);
                } else if (kind == "folder") {
                    // Minimal folder glyph
                    GraphicsPath p = new GraphicsPath();
                    p.AddLine(x, cy - 4, x + 5, cy - 4);
                    p.AddLine(x + 5, cy - 4, x + 7, cy - 2);
                    p.AddLine(x + 7, cy - 2, x + 13, cy - 2);
                    p.AddLine(x + 13, cy - 2, x + 13, cy + 5);
                    p.AddLine(x + 13, cy + 5, x, cy + 5);
                    p.CloseFigure();
                    g.DrawPath(pen, p);
                    p.Dispose();
                } else if (kind == "restart") {
                    // Minimal circular arrow glyph
                    g.DrawArc(pen, x + 1, cy - 6, 11, 11, 35, 290);
                    g.DrawLine(pen, x + 9, cy - 6, x + 12, cy - 3);
                    g.DrawLine(pen, x + 12, cy - 3, x + 9, cy - 1);
                } else if (kind == "logs") {
                    // Minimal document glyph
                    g.DrawRectangle(pen, x + 1, cy - 6, 11, 12);
                    g.DrawLine(pen, x + 4, cy - 2, x + 9, cy - 2);
                    g.DrawLine(pen, x + 4, cy + 2, x + 9, cy + 2);
                } else if (kind == "danger") {
                    // Minimal power/close X glyph
                    g.DrawLine(pen, x + 2, cy - 4, x + 11, cy + 5);
                    g.DrawLine(pen, x + 11, cy - 4, x + 2, cy + 5);
                }
            }
        }
    }

    public class TrayAppContext : ApplicationContext {
        public static TrayStatusState CurrentStatusState = TrayStatusState.Starting;

        private NotifyIcon notifyIcon;
        private Process serverProcess;
        private string projectDir;
        private string recordingsDir;
        private ToolStripMenuItem statusMenuItem;
        private System.Windows.Forms.Timer healthCheckTimer;
        private Form hiddenHostForm;

        public TrayAppContext() {
            hiddenHostForm = new Form {
                ShowInTaskbar = false,
                WindowState = FormWindowState.Minimized,
                FormBorderStyle = FormBorderStyle.None,
                Size = new Size(0, 0),
                Opacity = 0
            };
            this.MainForm = hiddenHostForm;

            ResolvePaths();
            InitializeTrayIcon();
            StartServer();

            string[] args = Environment.GetCommandLineArgs();
            bool isSilent = false;
            for (int i = 1; i < args.Length; i++) {
                if (args[i].Equals("--startup", StringComparison.OrdinalIgnoreCase) ||
                    args[i].Equals("--silent", StringComparison.OrdinalIgnoreCase)) {
                    isSilent = true;
                    break;
                }
            }

            if (!isSilent) {
                Thread readyThread = new Thread(() => {
                    for (int i = 0; i < 30; i++) {
                        if (IsPortListening(3000)) break;
                        Thread.Sleep(100);
                    }
                    OpenDashboardUI();
                });
                readyThread.IsBackground = true;
                readyThread.Start();
            }

            healthCheckTimer = new System.Windows.Forms.Timer();
            healthCheckTimer.Interval = 10000;
            healthCheckTimer.Tick += (s, e) => UpdateStatus();
            healthCheckTimer.Start();

            Application.ApplicationExit += OnApplicationExit;
        }

        private void ResolvePaths() {
            string baseDir = AppDomain.CurrentDomain.BaseDirectory;
            if (Directory.Exists(Path.Combine(baseDir, "Record Bot"))) {
                projectDir = Path.Combine(baseDir, "Record Bot");
            } else {
                projectDir = baseDir;
            }

            // Prefer configured storagePath from %LOCALAPPDATA%\MeetRecordPro\settings.json or backend\settings.json
            recordingsDir = null;
            string[] settingsCandidates = new string[] {
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "MeetRecordPro", "settings.json"),
                Path.Combine(projectDir, "backend", "settings.json")
            };
            foreach (string settingsPath in settingsCandidates) {
                try {
                    if (!File.Exists(settingsPath)) continue;
                    string json = File.ReadAllText(settingsPath);
                    Match m = Regex.Match(json, "\"storagePath\"\\s*:\\s*\"([^\"]+)\"");
                    if (m.Success) {
                        string candidate = m.Groups[1].Value.Replace("\\\\", "\\");
                        if (!string.IsNullOrWhiteSpace(candidate)) {
                            recordingsDir = candidate;
                            break;
                        }
                    }
                } catch { }
            }

            if (string.IsNullOrWhiteSpace(recordingsDir)) {
                recordingsDir = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
                    "Downloads",
                    "MeetRecord Pro"
                );
            }
        }

        private ToolStripMenuItem CreateMenuItem(string text, string tag, int height, bool bold = false) {
            ToolStripMenuItem item = new ToolStripMenuItem(text) {
                Tag = tag,
                AutoSize = false,
                Size = new Size(228, height),
                Font = DarkGlassMenu.CreateMenuFont(9.5f, bold ? FontStyle.Bold : FontStyle.Regular)
            };
            return item;
        }

        private void InitializeTrayIcon() {
            DarkGlassMenu menu = new DarkGlassMenu();

            statusMenuItem = new ToolStripMenuItem("MeetRecord Pro|Starting server...") {
                Tag = "header",
                Enabled = false,
                AutoSize = false,
                Size = new Size(228, 46)
            };
            menu.Items.Add(statusMenuItem);

            menu.Items.Add(new ToolStripSeparator { AutoSize = false, Size = new Size(228, 9) });

            ToolStripMenuItem openItem = CreateMenuItem("Open Dashboard", "dashboard", 34, true);
            openItem.Click += (s, e) => OpenDashboardUI();
            menu.Items.Add(openItem);

            ToolStripMenuItem folderItem = CreateMenuItem("Recordings Folder", "folder", 34, false);
            folderItem.Click += (s, e) => OpenRecordingsFolder();
            menu.Items.Add(folderItem);

            ToolStripMenuItem logsItem = CreateMenuItem("Logs Folder", "logs", 34, false);
            logsItem.Click += (s, e) => OpenLogsFolder();
            menu.Items.Add(logsItem);

            menu.Items.Add(new ToolStripSeparator { AutoSize = false, Size = new Size(228, 9) });

            ToolStripMenuItem restartItem = CreateMenuItem("Restart Server", "restart", 34, false);
            restartItem.Click += (s, e) => RestartServer();
            menu.Items.Add(restartItem);

            menu.Items.Add(new ToolStripSeparator { AutoSize = false, Size = new Size(228, 9) });

            ToolStripMenuItem exitItem = CreateMenuItem("Quit MeetRecord Pro", "danger", 34, false);
            exitItem.Click += (s, e) => ExitApplication();
            menu.Items.Add(exitItem);

            Icon trayIcon = LoadTrayIcon();

            notifyIcon = new NotifyIcon {
                Icon = trayIcon,
                ContextMenuStrip = menu,
                Text = "MeetRecord Pro — Active",
                Visible = true
            };

            notifyIcon.DoubleClick += (s, e) => OpenDashboardUI();
            notifyIcon.BalloonTipClicked += (s, e) => OpenDashboardUI();

            notifyIcon.ShowBalloonTip(
                2500,
                "MeetRecord Pro",
                "Running quietly in the background. Double-click the tray icon anytime.",
                ToolTipIcon.Info
            );
        }

        private void SetStatus(TrayStatusState state, string subtitle) {
            CurrentStatusState = state;
            if (statusMenuItem != null) {
                statusMenuItem.Text = "MeetRecord Pro|" + subtitle;
            }
            if (notifyIcon != null) {
                string shortText = "MeetRecord Pro — " + subtitle;
                notifyIcon.Text = shortText.Length > 63 ? shortText.Substring(0, 63) : shortText;
            }
        }

        private Icon LoadTrayIcon() {
            Size smallSize = SystemInformation.SmallIconSize;
            string baseDir = AppDomain.CurrentDomain.BaseDirectory;
            string trayIcoPath = Path.Combine(baseDir, "tray.ico");
            string appIcoPath = Path.Combine(baseDir, "app.ico");

            try {
                using (Stream stream = Assembly.GetExecutingAssembly().GetManifestResourceStream("tray.ico")) {
                    if (stream != null) return new Icon(stream, smallSize);
                }
            } catch { }

            if (File.Exists(trayIcoPath)) {
                try { return new Icon(trayIcoPath, smallSize); } catch { }
            }
            if (File.Exists(appIcoPath)) {
                try { return new Icon(appIcoPath, smallSize); } catch { }
            }
            return SystemIcons.Application;
        }

        private void StartServer() {
            if (IsPortListening(3000)) {
                SetStatus(TrayStatusState.Active, "Active · Port 3000");
                return;
            }

            try {
                string serverScript = Path.Combine(projectDir, "backend", "src", "server.js");
                ProcessStartInfo psi = new ProcessStartInfo {
                    FileName = FindNodeExecutable(),
                    Arguments = string.Format("\"{0}\" --managed", serverScript),
                    WorkingDirectory = projectDir,
                    CreateNoWindow = true,
                    UseShellExecute = false
                };

                serverProcess = Process.Start(psi);
                SetStatus(TrayStatusState.Active, "Active · Port 3000");
            } catch (Exception ex) {
                SetStatus(TrayStatusState.Error, "Error starting server");
                MessageBox.Show(
                    "Could not start MeetRecord Pro server:\n" + ex.Message,
                    "Startup Error",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error
                );
            }
        }

        private static string FindNodeExecutable() {
            string[] candidates = new string[] {
                @"C:\Program Files\nodejs\node.exe",
                @"C:\Program Files (x86)\nodejs\node.exe"
            };
            foreach (string path in candidates) {
                if (File.Exists(path)) return path;
            }
            return "node.exe";
        }

        private void StopServer() {
            try {
                if (serverProcess != null && !serverProcess.HasExited) {
                    serverProcess.Kill();
                    serverProcess.WaitForExit(3000);
                }
            } catch { }
            serverProcess = null;
        }

        private void RestartServer() {
            SetStatus(TrayStatusState.Restarting, "Restarting server...");
            StopServer();
            Thread.Sleep(1200);
            StartServer();
            notifyIcon.ShowBalloonTip(2000, "MeetRecord Pro", "Server restarted successfully.", ToolTipIcon.Info);
        }

        private void UpdateStatus() {
            if (IsPortListening(3000)) {
                SetStatus(TrayStatusState.Active, "Active · Port 3000");
            } else {
                SetStatus(TrayStatusState.Offline, "Offline · Click Restart");
            }
        }

        public static void OpenDashboardUI() {
            string url = "http://localhost:3000";
            string browserPath = FindBrowserApp();

            try {
                if (!string.IsNullOrEmpty(browserPath)) {
                    ProcessStartInfo psi = new ProcessStartInfo {
                        FileName = browserPath,
                        Arguments = string.Format("--app=\"{0}\" --window-size=1280,820", url),
                        UseShellExecute = false
                    };
                    Process.Start(psi);
                } else {
                    Process.Start(url);
                }
            } catch {
                try { Process.Start(url); } catch { }
            }
        }

        private static string FindBrowserApp() {
            string[] candidates = new string[] {
                @"C:\Program Files\Google\Chrome\Application\chrome.exe",
                @"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
                @"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
                @"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
            };

            foreach (string path in candidates) {
                if (File.Exists(path)) return path;
            }
            return null;
        }

        private void OpenRecordingsFolder() {
            try {
                ResolvePaths();
                if (!Directory.Exists(recordingsDir)) {
                    Directory.CreateDirectory(recordingsDir);
                }
                Process.Start("explorer.exe", recordingsDir);
            } catch (Exception ex) {
                MessageBox.Show("Could not open recordings folder: " + ex.Message);
            }
        }

        private void OpenLogsFolder() {
            try {
                string installedLogs = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "MeetRecordPro",
                    "logs"
                );
                string devLogs = Path.Combine(projectDir, "backend", "logs");
                string target = Directory.Exists(installedLogs) ? installedLogs : devLogs;
                if (!Directory.Exists(target)) {
                    Directory.CreateDirectory(target);
                }
                Process.Start("explorer.exe", target);
            } catch (Exception ex) {
                MessageBox.Show("Could not open logs folder: " + ex.Message);
            }
        }

        private static bool IsPortListening(int port) {
            try {
                IPGlobalProperties ipProps = IPGlobalProperties.GetIPGlobalProperties();
                foreach (var endpoint in ipProps.GetActiveTcpListeners()) {
                    if (endpoint.Port == port) return true;
                }
            } catch { }
            return false;
        }

        private void ExitApplication() {
            if (healthCheckTimer != null) {
                healthCheckTimer.Stop();
                healthCheckTimer.Dispose();
            }

            if (notifyIcon != null) {
                notifyIcon.Visible = false;
                notifyIcon.Dispose();
            }

            StopServer();

            if (hiddenHostForm != null) {
                hiddenHostForm.Close();
                hiddenHostForm.Dispose();
            }

            Application.Exit();
        }

        private void OnApplicationExit(object sender, EventArgs e) {
            if (notifyIcon != null) {
                notifyIcon.Visible = false;
                notifyIcon.Dispose();
            }
            StopServer();
        }
    }
}
