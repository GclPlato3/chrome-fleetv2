using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Management;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;
using System.Windows.Forms;

namespace ChromeFleetRouter
{
    internal sealed class AccountConfig
    {
        public string Key;
        public string DisplayName;
        public string Subtitle;
        public string Badge;
        public int Port;
        public string ProfileDir;
        public Color Accent;
        public List<string> ExtraArgs = new List<string>();
    }

    internal sealed class FleetConfig
    {
        public string SourcePath;
        public string DefaultAccount;
        public bool UseChinese;
        public string ChromeExe;
        public List<AccountConfig> Accounts = new List<AccountConfig>();
    }

    internal sealed class WindowScanResult
    {
        public Dictionary<string, IntPtr> TopHwnds = new Dictionary<string, IntPtr>(StringComparer.OrdinalIgnoreCase);
        public Dictionary<string, int> WindowCounts = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
        public List<string> OpenOrder = new List<string>();
        public string MruOpenAccount;
        public string LastSavedAccount;
        public string ResolvedTarget;
    }

    internal static class NativeMethods
    {
        public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

        [DllImport("user32.dll")]
        public static extern bool SetProcessDPIAware();

        [DllImport("shcore.dll")]
        public static extern int SetProcessDpiAwareness(int awareness);

        [DllImport("user32.dll")]
        public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

        [DllImport("user32.dll")]
        public static extern bool IsWindowVisible(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern bool IsIconic(IntPtr hWnd);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);

        [DllImport("user32.dll")]
        public static extern int GetWindowTextLength(IntPtr hWnd);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

        [DllImport("user32.dll")]
        public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

        [DllImport("user32.dll")]
        public static extern IntPtr GetForegroundWindow();

        [DllImport("user32.dll")]
        public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);

        [DllImport("user32.dll")]
        public static extern bool SetForegroundWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);

        [DllImport("kernel32.dll")]
        public static extern uint GetCurrentThreadId();

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool QueryFullProcessImageName(IntPtr hProcess, int dwFlags, StringBuilder lpExeName, ref int lpdwSize);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool CloseHandle(IntPtr hObject);

        public const int SW_SHOW = 5;
        public const int SW_RESTORE = 9;
        public const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
    }

    internal static class Program
    {
        public static FleetConfig Config;
        private static readonly string[] Palette = new[]
        {
            "#1a73e8", "#00897b", "#8e24aa", "#e65100", "#546e7a",
            "#c62828", "#2e7d32", "#0277bd", "#6d4c41"
        };

        private static string GetHomeDir()
        {
            string up = Environment.GetEnvironmentVariable("USERPROFILE");
            if (!string.IsNullOrEmpty(up)) return up;
            return Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        }

        private static string GetLocalAppData()
        {
            string lad = Environment.GetEnvironmentVariable("LOCALAPPDATA");
            if (!string.IsNullOrEmpty(lad)) return lad;
            return Path.Combine(GetHomeDir(), "AppData", "Local");
        }

        private static string GetStateFilePath()
        {
            return Path.Combine(GetHomeDir(), ".config", "chrome-fleet", "last-account.json");
        }

        private static string ExpandPath(string raw)
        {
            if (string.IsNullOrEmpty(raw)) return string.Empty;
            string s = raw.Trim();
            string home = GetHomeDir();
            string lad = GetLocalAppData();

            if (s == "~") s = home;
            else if (s.StartsWith("~/") || s.StartsWith("~\\"))
                s = Path.Combine(home, s.Substring(2));

            s = Regex.Replace(s, "%([^%]+)%", delegate(Match m)
            {
                string name = m.Groups[1].Value;
                if (string.Equals(name, "LOCALAPPDATA", StringComparison.OrdinalIgnoreCase)) return lad;
                if (string.Equals(name, "USERPROFILE", StringComparison.OrdinalIgnoreCase)) return home;
                string v = Environment.GetEnvironmentVariable(name);
                return v != null ? v : m.Value;
            });

            s = Regex.Replace(s, @"\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)", delegate(Match m)
            {
                string name = m.Groups[1].Success ? m.Groups[1].Value : m.Groups[2].Value;
                if (name == "HOME") return home;
                if (name == "LOCALAPPDATA") return lad;
                string v = Environment.GetEnvironmentVariable(name);
                return v != null ? v : m.Value;
            });

            try { return Path.GetFullPath(s); }
            catch { return s; }
        }

        private static string FindConfigPath(string explicitPath)
        {
            if (!string.IsNullOrEmpty(explicitPath))
            {
                string p = ExpandPath(explicitPath);
                if (File.Exists(p)) return p;
                throw new FileNotFoundException("Config file not found: " + p);
            }

            string envCfg = Environment.GetEnvironmentVariable("CHROME_FLEET_CONFIG");
            string baseDir = AppDomain.CurrentDomain.BaseDirectory;
            var candidates = new List<string>();
            if (!string.IsNullOrEmpty(envCfg)) candidates.Add(ExpandPath(envCfg));
            candidates.Add(Path.Combine(baseDir, "accounts.json"));
            candidates.Add(Path.Combine(baseDir, "..", "config", "accounts.json"));
            candidates.Add(Path.Combine(baseDir, "..", "accounts.json"));
            candidates.Add(Path.Combine(GetHomeDir(), ".config", "chrome-fleet", "accounts.json"));

            foreach (string c in candidates)
            {
                try
                {
                    string full = Path.GetFullPath(c);
                    if (File.Exists(full)) return full;
                }
                catch { }
            }

            throw new FileNotFoundException(
                "No chrome-fleet accounts.json found. Run \"node scripts/chrome_cdp.mjs init\" first, or pass --config=<path>."
            );
        }

        private static string FindChromeBinary(string configured)
        {
            if (!string.IsNullOrEmpty(configured))
            {
                string exp = ExpandPath(configured);
                if (File.Exists(exp)) return exp;
            }
            string envBin = Environment.GetEnvironmentVariable("CHROME_FLEET_CHROME");
            if (!string.IsNullOrEmpty(envBin))
            {
                string exp = ExpandPath(envBin);
                if (File.Exists(exp)) return exp;
            }
            string[] candidates = new[]
            {
                @"C:\Program Files\Google\Chrome\Application\chrome.exe",
                @"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
                Path.Combine(GetLocalAppData(), "Google", "Chrome", "Application", "chrome.exe")
            };
            foreach (string c in candidates)
            {
                if (File.Exists(c)) return c;
            }
            return candidates[0];
        }

        private static Color ParseHexColor(string hex, string fallbackHex)
        {
            try
            {
                if (!string.IsNullOrEmpty(hex) && Regex.IsMatch(hex.Trim(), "^#[0-9a-fA-F]{6}$"))
                    return ColorTranslator.FromHtml(hex.Trim());
            }
            catch { }
            return ColorTranslator.FromHtml(fallbackHex);
        }

        private static string GetString(Dictionary<string, object> dict, string key)
        {
            object val;
            if (dict != null && dict.TryGetValue(key, out val) && val != null)
                return Convert.ToString(val);
            return null;
        }

        private static FleetConfig LoadConfig(string explicitPath, string langOverride)
        {
            string path = FindConfigPath(explicitPath);
            string json = File.ReadAllText(path, Encoding.UTF8);
            var serializer = new JavaScriptSerializer();
            var root = serializer.Deserialize<Dictionary<string, object>>(json);
            if (root == null) throw new InvalidDataException("Invalid JSON in " + path);

            var cfg = new FleetConfig();
            cfg.SourcePath = path;
            string locale = !string.IsNullOrEmpty(langOverride) ? langOverride : GetString(root, "locale");
            cfg.UseChinese = string.Equals(locale, "zh", StringComparison.OrdinalIgnoreCase);
            cfg.ChromeExe = FindChromeBinary(GetString(root, "chromeBinary"));

            object accObj;
            if (!root.TryGetValue("accounts", out accObj))
                throw new InvalidDataException("Missing \"accounts\" array in " + path);

            var rawList = accObj as System.Collections.IEnumerable;
            if (rawList == null)
                throw new InvalidDataException("\"accounts\" must be an array in " + path);

            int idx = 0;
            foreach (object item in rawList)
            {
                var d = item as Dictionary<string, object>;
                if (d == null) continue;
                string key = (GetString(d, "key") ?? "").Trim().ToLowerInvariant();
                if (string.IsNullOrEmpty(key)) continue;

                object portObj;
                if (!d.TryGetValue("port", out portObj) || portObj == null) continue;
                int port = Convert.ToInt32(portObj);

                string rawDir = GetString(d, "profileDirWin");
                if (string.IsNullOrEmpty(rawDir)) rawDir = GetString(d, "profileDir");
                string profileDir = string.IsNullOrEmpty(rawDir)
                    ? Path.Combine(GetLocalAppData(), "ChromeFleet", key)
                    : ExpandPath(rawDir);

                var acc = new AccountConfig
                {
                    Key = key,
                    DisplayName = GetString(d, "label") ?? key,
                    Subtitle = GetString(d, "subtitle") ?? "",
                    Badge = GetString(d, "badge") ?? ("CDP " + port),
                    Port = port,
                    ProfileDir = profileDir,
                    Accent = ParseHexColor(GetString(d, "accent"), Palette[idx % Palette.Length])
                };

                object extraObj;
                if (d.TryGetValue("extraArgs", out extraObj) && extraObj is System.Collections.IEnumerable && !(extraObj is string))
                {
                    foreach (object ea in (System.Collections.IEnumerable)extraObj)
                    {
                        if (ea != null) acc.ExtraArgs.Add(Convert.ToString(ea));
                    }
                }

                cfg.Accounts.Add(acc);
                idx++;
            }

            if (cfg.Accounts.Count == 0)
                throw new InvalidDataException("No valid accounts found in " + path);

            string reqDefault = (GetString(root, "defaultAccount") ?? "").Trim().ToLowerInvariant();
            cfg.DefaultAccount = cfg.Accounts[0].Key;
            foreach (AccountConfig a in cfg.Accounts)
            {
                if (string.Equals(a.Key, reqDefault, StringComparison.OrdinalIgnoreCase))
                {
                    cfg.DefaultAccount = a.Key;
                    break;
                }
            }
            return cfg;
        }

        [STAThread]
        private static int Main(string[] args)
        {
            EnableHighDpi();

            bool statusMode = false;
            bool selfTestUi = false;
            bool forcePicker = false;
            string explicitAccount = null;
            string explicitConfig = null;
            string langOverride = null;
            string targetArg = null;

            foreach (string raw in args)
            {
                if (string.Equals(raw, "--status", StringComparison.OrdinalIgnoreCase))
                    statusMode = true;
                else if (string.Equals(raw, "--self-test-ui", StringComparison.OrdinalIgnoreCase))
                    selfTestUi = true;
                else if (string.Equals(raw, "--picker", StringComparison.OrdinalIgnoreCase))
                    forcePicker = true;
                else if (raw.StartsWith("--account=", StringComparison.OrdinalIgnoreCase))
                    explicitAccount = raw.Substring("--account=".Length).Trim();
                else if (raw.StartsWith("--config=", StringComparison.OrdinalIgnoreCase))
                    explicitConfig = raw.Substring("--config=".Length).Trim();
                else if (raw.StartsWith("--lang=", StringComparison.OrdinalIgnoreCase))
                    langOverride = raw.Substring("--lang=".Length).Trim();
            }

            try
            {
                Config = LoadConfig(explicitConfig, langOverride);
            }
            catch (Exception ex)
            {
                if (statusMode || selfTestUi)
                {
                    SafeWriteStdout("{\"ok\":false,\"error\":\"" + JsonEscape(ex.Message) + "\"}");
                }
                else
                {
                    MessageBox.Show(ex.Message, "Chrome Fleet Router", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                }
                return 1;
            }

            if (!forcePicker && !statusMode && !selfTestUi && string.IsNullOrEmpty(explicitAccount))
            {
                targetArg = ExtractSingleArgumentFromCommandLine(Environment.CommandLine);
                if (string.IsNullOrEmpty(targetArg))
                {
                    foreach (string raw in args)
                    {
                        if (!raw.StartsWith("--", StringComparison.Ordinal))
                        {
                            targetArg = raw;
                            break;
                        }
                    }
                }
            }

            WindowScanResult scan = ScanWindows();

            if (statusMode)
            {
                SafeWriteStdout(BuildStatusJson(scan));
                return 0;
            }

            if (selfTestUi)
            {
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                using (var form = new PickerForm(scan, true))
                {
                    Application.Run(form);
                    SafeWriteStdout("{\"ok\":true,\"cards\":" + Config.Accounts.Count + ",\"loadedAvatars\":" + form.LoadedAvatarCount + "}");
                }
                return 0;
            }

            if (!string.IsNullOrEmpty(explicitAccount))
            {
                AccountConfig cfg = FindAccount(explicitAccount);
                if (cfg == null) return 1;
                ActivateOrLaunch(cfg, scan, null, false);
                return 0;
            }

            if (!string.IsNullOrEmpty(targetArg))
            {
                AccountConfig cfg = FindAccount(scan.ResolvedTarget) ?? Config.Accounts[0];
                SaveLastAccount(cfg.Key);
                LaunchChromeWithArgs(cfg, targetArg, false);
                return 0;
            }

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            using (var picker = new PickerForm(scan, false))
            {
                Application.Run(picker);
            }
            return 0;
        }

        private static void EnableHighDpi()
        {
            try { NativeMethods.SetProcessDpiAwareness(2); }
            catch
            {
                try { NativeMethods.SetProcessDPIAware(); } catch { }
            }
        }

        private static void SafeWriteStdout(string text)
        {
            try
            {
                byte[] bytes = new UTF8Encoding(false).GetBytes(text + Environment.NewLine);
                using (Stream stdout = Console.OpenStandardOutput())
                {
                    stdout.Write(bytes, 0, bytes.Length);
                    stdout.Flush();
                }
            }
            catch { }
        }

        private static string ExtractSingleArgumentFromCommandLine(string cmdLine)
        {
            if (string.IsNullOrEmpty(cmdLine)) return null;
            int idx = -1;
            int searchStart = 0;
            bool inQuotes = false;
            for (int i = 0; i < cmdLine.Length; i++)
            {
                char ch = cmdLine[i];
                if (ch == '"')
                {
                    inQuotes = !inQuotes;
                    continue;
                }
                if (!inQuotes && (i == 0 || char.IsWhiteSpace(cmdLine[i - 1])))
                {
                    if (string.Compare(cmdLine, i, "--single-argument", 0, 17, StringComparison.OrdinalIgnoreCase) == 0)
                    {
                        int afterFlag = i + 17;
                        if (afterFlag < cmdLine.Length && (char.IsWhiteSpace(cmdLine[afterFlag]) || cmdLine[afterFlag] == '='))
                        {
                            idx = afterFlag;
                            searchStart = afterFlag + 1;
                            break;
                        }
                    }
                }
            }
            if (idx < 0) return null;
            string tail = cmdLine.Substring(searchStart).Trim();
            if (tail.Length >= 2 && tail[0] == '"' && tail[tail.Length - 1] == '"')
                tail = tail.Substring(1, tail.Length - 2);
            return string.IsNullOrWhiteSpace(tail) ? null : tail;
        }

        public static AccountConfig FindAccount(string key)
        {
            if (string.IsNullOrEmpty(key) || Config == null) return null;
            foreach (AccountConfig acc in Config.Accounts)
            {
                if (string.Equals(acc.Key, key, StringComparison.OrdinalIgnoreCase))
                    return acc;
            }
            return null;
        }

        private static string LoadLastAccount()
        {
            try
            {
                string stateFile = GetStateFilePath();
                if (File.Exists(stateFile))
                {
                    string raw = File.ReadAllText(stateFile, Encoding.UTF8);
                    var serializer = new JavaScriptSerializer();
                    var dict = serializer.Deserialize<Dictionary<string, object>>(raw);
                    string val = GetString(dict, "lastAccount");
                    if (!string.IsNullOrEmpty(val) && FindAccount(val) != null)
                        return val;
                }
            }
            catch { }
            return Config.DefaultAccount;
        }

        public static void SaveLastAccount(string key)
        {
            try
            {
                string stateFile = GetStateFilePath();
                string dir = Path.GetDirectoryName(stateFile);
                if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
                string json = "{\"lastAccount\":\"" + JsonEscape(key) + "\",\"updatedAt\":\"" + DateTime.UtcNow.ToString("o") + "\"}";
                File.WriteAllText(stateFile, json, new UTF8Encoding(false));
            }
            catch { }
        }

        private sealed class ChromeWindowItem
        {
            public IntPtr Hwnd;
            public uint Pid;
            public bool Minimized;
        }

        public static WindowScanResult ScanWindows()
        {
            var visibleWins = new List<ChromeWindowItem>();
            var minimizedWins = new List<ChromeWindowItem>();

            NativeMethods.EnumWindows(delegate(IntPtr hWnd, IntPtr lParam)
            {
                if (!NativeMethods.IsWindowVisible(hWnd)) return true;

                var cls = new StringBuilder(64);
                NativeMethods.GetClassName(hWnd, cls, cls.Capacity);
                if (!string.Equals(cls.ToString(), "Chrome_WidgetWin_1", StringComparison.Ordinal)) return true;

                int tLen = NativeMethods.GetWindowTextLength(hWnd);
                if (tLen <= 0) return true;

                uint pid;
                NativeMethods.GetWindowThreadProcessId(hWnd, out pid);
                string exePath = QueryProcessExePath(pid);
                if (!string.Equals(Path.GetFileName(exePath), "chrome.exe", StringComparison.OrdinalIgnoreCase))
                    return true;

                var item = new ChromeWindowItem
                {
                    Hwnd = hWnd,
                    Pid = pid,
                    Minimized = NativeMethods.IsIconic(hWnd)
                };
                if (item.Minimized) minimizedWins.Add(item);
                else visibleWins.Add(item);
                return true;
            }, IntPtr.Zero);

            var orderedWins = new List<ChromeWindowItem>(visibleWins.Count + minimizedWins.Count);
            orderedWins.AddRange(visibleWins);
            orderedWins.AddRange(minimizedWins);

            Dictionary<uint, string> cmdLines = QueryChromeCommandLines();
            var result = new WindowScanResult();

            foreach (ChromeWindowItem w in orderedWins)
            {
                string cmd;
                if (!cmdLines.TryGetValue(w.Pid, out cmd) || string.IsNullOrEmpty(cmd))
                    continue;

                AccountConfig matched = MatchAccountFromCommandLine(cmd);
                if (matched == null) continue;

                if (!result.TopHwnds.ContainsKey(matched.Key))
                {
                    result.TopHwnds[matched.Key] = w.Hwnd;
                    result.OpenOrder.Add(matched.Key);
                }
                int cnt;
                result.WindowCounts.TryGetValue(matched.Key, out cnt);
                result.WindowCounts[matched.Key] = cnt + 1;
                if (result.MruOpenAccount == null)
                    result.MruOpenAccount = matched.Key;
            }

            result.LastSavedAccount = LoadLastAccount();
            result.ResolvedTarget = result.MruOpenAccount ?? result.LastSavedAccount ?? Config.DefaultAccount;
            return result;
        }

        private static string QueryProcessExePath(uint pid)
        {
            IntPtr h = NativeMethods.OpenProcess(NativeMethods.PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
            if (h == IntPtr.Zero) return string.Empty;
            try
            {
                var sb = new StringBuilder(520);
                int cap = sb.Capacity;
                if (NativeMethods.QueryFullProcessImageName(h, 0, sb, ref cap))
                    return sb.ToString();
                return string.Empty;
            }
            finally
            {
                NativeMethods.CloseHandle(h);
            }
        }

        private static Dictionary<uint, string> QueryChromeCommandLines()
        {
            var map = new Dictionary<uint, string>();
            try
            {
                using (var searcher = new ManagementObjectSearcher("SELECT ProcessId, CommandLine FROM Win32_Process WHERE Name = 'chrome.exe'"))
                using (ManagementObjectCollection results = searcher.Get())
                {
                    foreach (ManagementBaseObject obj in results)
                    {
                        try
                        {
                            object pidObj = obj["ProcessId"];
                            object cmdObj = obj["CommandLine"];
                            if (pidObj != null && cmdObj != null)
                                map[Convert.ToUInt32(pidObj)] = cmdObj.ToString();
                        }
                        finally { obj.Dispose(); }
                    }
                }
            }
            catch { }
            return map;
        }

        private static AccountConfig MatchAccountFromCommandLine(string cmd)
        {
            foreach (AccountConfig acc in Config.Accounts)
            {
                if (!string.IsNullOrEmpty(acc.ProfileDir) &&
                    cmd.IndexOf(acc.ProfileDir, StringComparison.OrdinalIgnoreCase) >= 0)
                    return acc;
                if (Regex.IsMatch(cmd, @"--remote-debugging-port=" + acc.Port + @"(?:\s|$|"")", RegexOptions.IgnoreCase))
                    return acc;
            }
            return null;
        }

        public static void ActivateOrLaunch(AccountConfig cfg, WindowScanResult scan, string targetUrl, bool forceNewWindow)
        {
            SaveLastAccount(cfg.Key);
            IntPtr existing;
            if (!forceNewWindow && string.IsNullOrEmpty(targetUrl) && scan != null &&
                scan.TopHwnds.TryGetValue(cfg.Key, out existing) && existing != IntPtr.Zero)
            {
                if (BringWindowToFront(existing)) return;
            }
            LaunchChromeWithArgs(cfg, targetUrl, forceNewWindow);
        }

        private static bool BringWindowToFront(IntPtr hWnd)
        {
            try
            {
                if (!NativeMethods.IsWindowVisible(hWnd)) return false;
                if (NativeMethods.IsIconic(hWnd))
                    NativeMethods.ShowWindowAsync(hWnd, NativeMethods.SW_RESTORE);
                else
                    NativeMethods.ShowWindowAsync(hWnd, NativeMethods.SW_SHOW);

                IntPtr fg = NativeMethods.GetForegroundWindow();
                uint dummy;
                uint fgThread = fg != IntPtr.Zero ? NativeMethods.GetWindowThreadProcessId(fg, out dummy) : 0;
                uint curThread = NativeMethods.GetCurrentThreadId();
                bool attached = false;
                if (fgThread != 0 && fgThread != curThread)
                    attached = NativeMethods.AttachThreadInput(curThread, fgThread, true);
                try { NativeMethods.SetForegroundWindow(hWnd); }
                finally
                {
                    if (attached) NativeMethods.AttachThreadInput(curThread, fgThread, false);
                }
                return true;
            }
            catch { return false; }
        }

        public static void LaunchChromeWithArgs(AccountConfig cfg, string targetUrl, bool forceNewWindow)
        {
            try { Directory.CreateDirectory(cfg.ProfileDir); } catch { }

            var sb = new StringBuilder();
            sb.Append("--remote-debugging-port=").Append(cfg.Port)
              .Append(" --user-data-dir=\"").Append(cfg.ProfileDir).Append('"')
              .Append(" --profile-directory=\"Default\"")
              .Append(" --no-first-run --no-default-browser-check --restore-last-session --disable-background-mode");

            foreach (string extra in cfg.ExtraArgs)
            {
                if (!string.IsNullOrEmpty(extra))
                    sb.Append(' ').Append(extra.Contains(" ") ? QuoteArg(extra) : extra);
            }

            if (forceNewWindow) sb.Append(" --new-window");
            if (!string.IsNullOrWhiteSpace(targetUrl)) sb.Append(' ').Append(QuoteArg(targetUrl));

            var psi = new ProcessStartInfo
            {
                FileName = Config.ChromeExe,
                Arguments = sb.ToString(),
                WorkingDirectory = Path.GetDirectoryName(Config.ChromeExe),
                UseShellExecute = false
            };
            Process.Start(psi);
        }

        private static string QuoteArg(string arg)
        {
            if (string.IsNullOrEmpty(arg)) return "\"\"";
            return "\"" + arg.Replace("\"", "\\\"") + "\"";
        }

        private static string BuildStatusJson(WindowScanResult scan)
        {
            var sb = new StringBuilder();
            sb.Append("{");
            sb.Append("\"configPath\":\"").Append(JsonEscape(Config.SourcePath)).Append("\",");
            sb.Append("\"mruOpenAccount\":").Append(scan.MruOpenAccount == null ? "null" : "\"" + JsonEscape(scan.MruOpenAccount) + "\"").Append(",");
            sb.Append("\"lastAccount\":\"").Append(JsonEscape(scan.LastSavedAccount)).Append("\",");
            sb.Append("\"resolvedTarget\":\"").Append(JsonEscape(scan.ResolvedTarget)).Append("\",");
            sb.Append("\"openOrder\":[");
            for (int i = 0; i < scan.OpenOrder.Count; i++)
            {
                if (i > 0) sb.Append(",");
                sb.Append("\"").Append(JsonEscape(scan.OpenOrder[i])).Append("\"");
            }
            sb.Append("],\"accounts\":[");
            for (int i = 0; i < Config.Accounts.Count; i++)
            {
                AccountConfig a = Config.Accounts[i];
                int cnt;
                scan.WindowCounts.TryGetValue(a.Key, out cnt);
                if (i > 0) sb.Append(",");
                sb.Append("{");
                sb.Append("\"key\":\"").Append(JsonEscape(a.Key)).Append("\",");
                sb.Append("\"label\":\"").Append(JsonEscape(a.DisplayName)).Append("\",");
                sb.Append("\"port\":").Append(a.Port).Append(",");
                sb.Append("\"open\":").Append(cnt > 0 ? "true" : "false").Append(",");
                sb.Append("\"windows\":").Append(cnt);
                sb.Append("}");
            }
            sb.Append("]}");
            return sb.ToString();
        }

        private static string JsonEscape(string s)
        {
            if (string.IsNullOrEmpty(s)) return string.Empty;
            return s.Replace("\\", "\\\\").Replace("\"", "\\\"").Replace("\r", "\\r").Replace("\n", "\\n");
        }
    }

    internal sealed class AccountCardControl : Control
    {
        public readonly AccountConfig Config;
        public readonly int IndexNumber;
        public readonly bool IsOpen;
        public bool IsSelected;
        public bool IsHovered;
        public bool IsNewWinHovered;
        private readonly Bitmap _avatar;
        private readonly bool _zh;
        private Rectangle _newWinRect;

        public event Action<AccountConfig, bool> Activated;

        public AccountCardControl(AccountConfig config, int indexNumber, bool isOpen, Bitmap avatar, bool zh)
        {
            Config = config;
            IndexNumber = indexNumber;
            IsOpen = isOpen;
            _avatar = avatar;
            _zh = zh;

            SetStyle(
                ControlStyles.AllPaintingInWmPaint |
                ControlStyles.UserPaint |
                ControlStyles.OptimizedDoubleBuffer |
                ControlStyles.ResizeRedraw,
                true
            );
            Cursor = Cursors.Hand;
            TabStop = false;
        }

        protected override void OnResize(EventArgs e)
        {
            base.OnResize(e);
            int btnW = Math.Max(76, Width - 36);
            int btnH = 26;
            _newWinRect = new Rectangle((Width - btnW) / 2, Height - btnH - 12, btnW, btnH);
        }

        protected override void OnMouseMove(MouseEventArgs e)
        {
            base.OnMouseMove(e);
            bool hoverCard = ClientRectangle.Contains(e.Location);
            bool hoverNew = _newWinRect.Contains(e.Location);
            if (hoverCard != IsHovered || hoverNew != IsNewWinHovered)
            {
                IsHovered = hoverCard;
                IsNewWinHovered = hoverNew;
                Invalidate();
            }
        }

        protected override void OnMouseLeave(EventArgs e)
        {
            base.OnMouseLeave(e);
            if (IsHovered || IsNewWinHovered)
            {
                IsHovered = false;
                IsNewWinHovered = false;
                Invalidate();
            }
        }

        protected override void OnMouseClick(MouseEventArgs e)
        {
            base.OnMouseClick(e);
            if (e.Button != MouseButtons.Left) return;
            bool forceNew = _newWinRect.Contains(e.Location) || (Control.ModifierKeys & Keys.Shift) == Keys.Shift;
            if (Activated != null) Activated(Config, forceNew);
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            Graphics g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.InterpolationMode = InterpolationMode.HighQualityBicubic;
            g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.ClearTypeGridFit;
            string fontName = _zh ? "Microsoft YaHei UI" : "Segoe UI";

            Rectangle rect = new Rectangle(2, 2, Width - 5, Height - 5);
            using (GraphicsPath path = RoundedRect(rect, 14))
            {
                Color bg = IsHovered || IsSelected ? Color.FromArgb(245, 248, 255) : Color.White;
                using (var br = new SolidBrush(bg)) g.FillPath(br, path);

                Color borderColor = IsSelected
                    ? Config.Accent
                    : (IsHovered ? Color.FromArgb(170, Config.Accent) : Color.FromArgb(224, 227, 232));
                float borderW = IsSelected ? 2.2f : 1.1f;
                using (var pen = new Pen(borderColor, borderW)) g.DrawPath(pen, path);
            }

            string pillText = IsOpen ? (_zh ? "● 已打开" : "● Running") : Config.Badge;
            Color pillBg = IsOpen ? Color.FromArgb(230, 244, 234) : Color.FromArgb(241, 243, 244);
            Color pillFg = IsOpen ? Color.FromArgb(19, 115, 51) : Color.FromArgb(95, 99, 104);
            using (var pillFont = new Font(fontName, 8.2f, IsOpen ? FontStyle.Bold : FontStyle.Regular))
            {
                SizeF sz = g.MeasureString(pillText, pillFont);
                int pw = (int)Math.Ceiling(sz.Width) + 14;
                int ph = 22;
                Rectangle pillRect = new Rectangle((Width - pw) / 2, 12, pw, ph);
                using (GraphicsPath pp = RoundedRect(pillRect, 11))
                using (var pbr = new SolidBrush(pillBg)) g.FillPath(pbr, pp);
                TextRenderer.DrawText(g, pillText, pillFont, pillRect, pillFg,
                    TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.NoPadding);
            }

            int avSize = 68;
            int avX = (Width - avSize) / 2;
            int avY = 44;
            Rectangle avRect = new Rectangle(avX, avY, avSize, avSize);
            using (var ringPen = new Pen(IsOpen ? Config.Accent : Color.FromArgb(215, 220, 228), 2.2f))
                g.DrawEllipse(ringPen, avX - 3, avY - 3, avSize + 6, avSize + 6);

            if (_avatar != null)
            {
                GraphicsState st = g.Save();
                using (var clipPath = new GraphicsPath())
                {
                    clipPath.AddEllipse(avRect);
                    g.SetClip(clipPath);
                    g.DrawImage(_avatar, avRect);
                }
                g.Restore(st);
            }
            else
            {
                using (var abr = new SolidBrush(Config.Accent)) g.FillEllipse(abr, avRect);
                string initial = string.IsNullOrEmpty(Config.DisplayName) ? "?" : Config.DisplayName.Substring(0, 1).ToUpperInvariant();
                using (var af = new Font(fontName, 20f, FontStyle.Bold))
                    TextRenderer.DrawText(g, initial, af, avRect, Color.White,
                        TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter);
            }

            if (IndexNumber <= 9)
            {
                Rectangle numRect = new Rectangle(avX + avSize - 17, avY + avSize - 17, 20, 20);
                using (var nbr = new SolidBrush(Color.FromArgb(45, 49, 56))) g.FillEllipse(nbr, numRect);
                using (var npen = new Pen(Color.White, 1.5f)) g.DrawEllipse(npen, numRect);
                using (var nf = new Font(fontName, 7.8f, FontStyle.Bold))
                    TextRenderer.DrawText(g, IndexNumber.ToString(), nf, numRect, Color.White,
                        TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.NoPadding);
            }

            Rectangle nameRect = new Rectangle(8, 122, Width - 16, 26);
            using (var nameFont = new Font(fontName, 11f, FontStyle.Bold))
                TextRenderer.DrawText(g, Config.DisplayName, nameFont, nameRect, Color.FromArgb(32, 33, 36),
                    TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis);

            Rectangle subRect = new Rectangle(8, 148, Width - 16, 18);
            using (var subFont = new Font(fontName, 7.6f, FontStyle.Regular))
                TextRenderer.DrawText(g, Config.Subtitle, subFont, subRect, Color.FromArgb(95, 99, 104),
                    TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis);

            Rectangle badgeRect = new Rectangle(8, 166, Width - 16, 18);
            using (var badgeFont = new Font(fontName, 7.8f, FontStyle.Regular))
                TextRenderer.DrawText(g, Config.Badge, badgeFont, badgeRect, Color.FromArgb(128, 134, 139),
                    TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter);

            using (GraphicsPath bp = RoundedRect(_newWinRect, 8))
            {
                Color btnBg = IsNewWinHovered ? Config.Accent : Color.FromArgb(244, 246, 249);
                Color btnFg = IsNewWinHovered ? Color.White : Color.FromArgb(68, 71, 70);
                using (var bbr = new SolidBrush(btnBg)) g.FillPath(bbr, bp);
                using (var bf = new Font(fontName, 8.2f, FontStyle.Regular))
                    TextRenderer.DrawText(g, _zh ? "+ 新窗口" : "+ New Window", bf, _newWinRect, btnFg,
                        TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.NoPadding);
            }
        }

        private static GraphicsPath RoundedRect(Rectangle bounds, int radius)
        {
            int d = radius * 2;
            var path = new GraphicsPath();
            path.AddArc(bounds.X, bounds.Y, d, d, 180, 90);
            path.AddArc(bounds.Right - d, bounds.Y, d, d, 270, 90);
            path.AddArc(bounds.Right - d, bounds.Bottom - d, d, d, 0, 90);
            path.AddArc(bounds.X, bounds.Bottom - d, d, d, 90, 90);
            path.CloseFigure();
            return path;
        }
    }

    internal sealed class PickerForm : Form
    {
        private readonly WindowScanResult _scan;
        private readonly List<AccountCardControl> _cards = new List<AccountCardControl>();
        private readonly List<Bitmap> _avatars = new List<Bitmap>();
        private int _selectedIndex = 0;
        public int LoadedAvatarCount { get; private set; }

        public PickerForm(WindowScanResult scan, bool selfTest)
        {
            _scan = scan;
            bool zh = Program.Config.UseChinese;
            string fontName = zh ? "Microsoft YaHei UI" : "Segoe UI";

            Text = zh ? "选择 Chrome 档案" : "Who's using Chrome?";
            BackColor = Color.FromArgb(247, 249, 252);
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            MinimizeBox = false;
            KeyPreview = true;
            StartPosition = FormStartPosition.Manual;

            int count = Program.Config.Accounts.Count;
            int cardW = 160;
            int cardH = 228;
            int gap = 14;
            int cols = Math.Min(5, Math.Max(1, count));
            int rows = (int)Math.Ceiling(count / (double)cols);
            int gridW = cols * cardW + (cols - 1) * gap;
            int gridH = rows * cardH + (rows - 1) * gap;
            int clientW = Math.Max(520, gridW + 56);
            int clientH = gridH + 118;
            ClientSize = new Size(clientW, clientH);

            try
            {
                if (File.Exists(Program.Config.ChromeExe))
                    Icon = Icon.ExtractAssociatedIcon(Program.Config.ChromeExe);
            }
            catch { }

            Screen targetScreen = Screen.FromPoint(Cursor.Position);
            Rectangle wa = targetScreen.WorkingArea;
            Location = new Point(
                wa.Left + (wa.Width - Width) / 2,
                wa.Top + (wa.Height - Height) / 2
            );

            var titleLbl = new Label
            {
                Text = Text,
                Font = new Font(fontName, 16f, FontStyle.Bold),
                ForeColor = Color.FromArgb(32, 33, 36),
                AutoSize = false,
                TextAlign = ContentAlignment.MiddleCenter,
                Bounds = new Rectangle(24, 16, ClientSize.Width - 48, 34)
            };
            Controls.Add(titleLbl);

            AccountConfig mruCfg = Program.FindAccount(_scan.ResolvedTarget);
            string sub = mruCfg != null
                ? (zh
                    ? "点击卡片唤醒或启动档案 · 外部链接将自动投递至最近操作的「" + mruCfg.DisplayName + " (" + mruCfg.Port + ")」"
                    : "Click a profile to focus or launch · External links route to recent window \"" + mruCfg.DisplayName + " (" + mruCfg.Port + ")\"")
                : (zh
                    ? "点击卡片唤醒或启动独立调试档案"
                    : "Click a profile to focus or launch an isolated CDP-enabled Chrome");
            var subLbl = new Label
            {
                Text = sub,
                Font = new Font(fontName, 9.2f, FontStyle.Regular),
                ForeColor = Color.FromArgb(95, 99, 104),
                AutoSize = false,
                TextAlign = ContentAlignment.MiddleCenter,
                Bounds = new Rectangle(20, 50, ClientSize.Width - 40, 22)
            };
            Controls.Add(subLbl);

            int startY = 82;
            for (int i = 0; i < count; i++)
            {
                int row = i / cols;
                int col = i % cols;
                int itemsInRow = (row == rows - 1) ? (count - row * cols) : cols;
                int rowW = itemsInRow * cardW + (itemsInRow - 1) * gap;
                int rowStartX = (ClientSize.Width - rowW) / 2;

                AccountConfig acc = Program.Config.Accounts[i];
                if (string.Equals(acc.Key, _scan.ResolvedTarget, StringComparison.OrdinalIgnoreCase))
                    _selectedIndex = i;

                Bitmap bmp = LoadAvatarNonLocking(Path.Combine(acc.ProfileDir, "Default", "Google Profile Picture.png"));
                if (bmp != null)
                {
                    _avatars.Add(bmp);
                    LoadedAvatarCount++;
                }

                bool isOpen = _scan.TopHwnds.ContainsKey(acc.Key);
                var card = new AccountCardControl(acc, i + 1, isOpen, bmp, zh)
                {
                    Bounds = new Rectangle(rowStartX + col * (cardW + gap), startY + row * (cardH + gap), cardW, cardH)
                };
                card.Activated += OnCardActivated;
                _cards.Add(card);
                Controls.Add(card);
            }
            UpdateSelection(_selectedIndex);

            var footLbl = new Label
            {
                Text = zh
                    ? "回车 / 数字键 1-9 打开 · Shift+点击或点「+ 新窗口」新建独立窗口 · Esc 取消"
                    : "Enter / Keys 1-9 open · Shift+Click or \"+ New Window\" opens a new window · Esc cancels",
                Font = new Font(fontName, 8.6f, FontStyle.Regular),
                ForeColor = Color.FromArgb(128, 134, 139),
                AutoSize = false,
                TextAlign = ContentAlignment.MiddleCenter,
                Bounds = new Rectangle(20, ClientSize.Height - 28, ClientSize.Width - 40, 20)
            };
            Controls.Add(footLbl);

            if (selfTest)
            {
                var timer = new Timer { Interval = 150 };
                timer.Tick += delegate
                {
                    timer.Stop();
                    timer.Dispose();
                    Close();
                };
                Shown += delegate { timer.Start(); };
            }
        }

        private static Bitmap LoadAvatarNonLocking(string imgPath)
        {
            try
            {
                if (!File.Exists(imgPath)) return null;
                byte[] bytes = File.ReadAllBytes(imgPath);
                using (var ms = new MemoryStream(bytes))
                using (Image img = Image.FromStream(ms))
                {
                    return new Bitmap(img);
                }
            }
            catch { return null; }
        }

        private void UpdateSelection(int idx)
        {
            if (_cards.Count == 0) return;
            _selectedIndex = ((idx % _cards.Count) + _cards.Count) % _cards.Count;
            for (int i = 0; i < _cards.Count; i++)
            {
                bool sel = i == _selectedIndex;
                if (_cards[i].IsSelected != sel)
                {
                    _cards[i].IsSelected = sel;
                    _cards[i].Invalidate();
                }
            }
        }

        private void OnCardActivated(AccountConfig cfg, bool forceNewWindow)
        {
            Hide();
            Program.ActivateOrLaunch(cfg, _scan, null, forceNewWindow);
            Close();
        }

        protected override void OnKeyDown(KeyEventArgs e)
        {
            base.OnKeyDown(e);
            if (e.KeyCode == Keys.Escape)
            {
                Close();
                return;
            }
            if (e.KeyCode == Keys.Left || e.KeyCode == Keys.Up)
            {
                UpdateSelection(_selectedIndex - 1);
                e.Handled = true;
                return;
            }
            if (e.KeyCode == Keys.Right || e.KeyCode == Keys.Down)
            {
                UpdateSelection(_selectedIndex + 1);
                e.Handled = true;
                return;
            }
            if (e.KeyCode == Keys.Enter || e.KeyCode == Keys.Space)
            {
                bool shift = (e.Modifiers & Keys.Shift) == Keys.Shift;
                OnCardActivated(_cards[_selectedIndex].Config, shift);
                e.Handled = true;
                return;
            }
            int num = -1;
            if (e.KeyCode >= Keys.D1 && e.KeyCode <= Keys.D9) num = e.KeyCode - Keys.D1;
            else if (e.KeyCode >= Keys.NumPad1 && e.KeyCode <= Keys.NumPad9) num = e.KeyCode - Keys.NumPad1;
            if (num >= 0 && num < _cards.Count)
            {
                bool shift = (e.Modifiers & Keys.Shift) == Keys.Shift;
                OnCardActivated(_cards[num].Config, shift);
                e.Handled = true;
            }
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                foreach (Bitmap b in _avatars)
                {
                    try { b.Dispose(); } catch { }
                }
                _avatars.Clear();
            }
            base.Dispose(disposing);
        }
    }
}
