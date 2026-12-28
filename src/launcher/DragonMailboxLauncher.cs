using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading.Tasks;
using System.Windows.Forms;
using System.Web.Script.Serialization;

internal static class DragonMailboxLauncher
{
    private const uint TokenQuery = 0x0008;
    private const int TokenStatistics = 10;

    [StructLayout(LayoutKind.Sequential)]
    private struct Luid
    {
        public uint LowPart;
        public int HighPart;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct TokenStats
    {
        public Luid TokenId, AuthenticationId;
        public long ExpirationTime;
        public int TokenType, ImpersonationLevel;
        public uint DynamicCharged, DynamicAvailable, GroupCount, PrivilegeCount;
        public Luid ModifiedId;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct LsaUnicodeString
    {
        public ushort Length, MaximumLength;
        public IntPtr Buffer;
    }

    // SECURITY_LOGON_SESSION_DATA through LogonTime. Keep native alignment
    // for the pointer fields on both 32-bit and 64-bit Windows.
    [StructLayout(LayoutKind.Sequential)]
    private struct LogonSessionData
    {
        public uint Size;
        public Luid LogonId;
        public LsaUnicodeString UserName, LogonDomain, AuthenticationPackage;
        public uint LogonType, Session;
        public IntPtr Sid;
        public long LogonTime;
    }

    [DllImport("secur32.dll")]
    private static extern int LsaGetLogonSessionData(ref Luid logonId, out IntPtr data);

    [DllImport("secur32.dll")]
    private static extern int LsaFreeReturnBuffer(IntPtr buffer);

    [DllImport("kernel32.dll")]
    private static extern IntPtr GetCurrentProcess();

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool GetTokenInformation(IntPtr token, int infoClass,
        out TokenStats statistics, int size, out int required);

    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);

    private static string LoginSession()
    {
        IntPtr token;
        if (!OpenProcessToken(GetCurrentProcess(), TokenQuery, out token))
            throw new Win32Exception(Marshal.GetLastWin32Error());
        try
        {
            TokenStats stats;
            int required;
            if (!GetTokenInformation(token, TokenStatistics, out stats, Marshal.SizeOf(typeof(TokenStats)), out required))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            Luid id = stats.AuthenticationId;
            IntPtr buffer;
            if (LsaGetLogonSessionData(ref id, out buffer) != 0 || buffer == IntPtr.Zero)
                throw new InvalidOperationException("无法读取 Windows 登录会话。");
            try
            {
                if (Marshal.ReadInt32(buffer) < Marshal.SizeOf(typeof(LogonSessionData)))
                    throw new InvalidOperationException("Windows 登录会话信息不完整。");
                var data = (LogonSessionData)Marshal.PtrToStructure(buffer, typeof(LogonSessionData));
                if (data.LogonTime <= 0)
                    throw new InvalidOperationException("无法确认 Windows 登录时间。");
                return id.HighPart.ToString("x8", CultureInfo.InvariantCulture)
                    + id.LowPart.ToString("x8", CultureInfo.InvariantCulture)
                    + ":" + data.LogonTime.ToString("x16", CultureInfo.InvariantCulture);
            }
            finally
            {
                LsaFreeReturnBuffer(buffer);
            }
        }
        finally
        {
            CloseHandle(token);
        }
    }

    private static string FindNode()
    {
        string path = Environment.GetEnvironmentVariable("PATH") ?? "";
        foreach (string item in path.Split(Path.PathSeparator))
        {
            string directory = Environment.ExpandEnvironmentVariables(item.Trim().Trim('"'));
            if (directory.Length < 3 || directory[1] != ':' || directory[2] != '\\') continue;
            string candidate = Path.Combine(directory, "node.exe");
            if (File.Exists(candidate)) return candidate;
        }
        foreach (string candidate in new[] {
            @"D:\nodejs\node.exe",
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), @"nodejs\node.exe"),
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), @"nodejs\node.exe")
        })
        {
            if (File.Exists(candidate)) return candidate;
        }
        throw new FileNotFoundException("未找到 node.exe，请检查 Node.js 安装和 PATH。");
    }

    private static string ErrorMessage(string stderr)
    {
        string[] lines = stderr.Split(new[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries);
        if (lines.Length > 0)
        {
            try
            {
                var json = new JavaScriptSerializer();
                var result = json.Deserialize<System.Collections.Generic.Dictionary<string,
                    System.Collections.Generic.Dictionary<string, object>>>(lines[lines.Length - 1]);
                return (string)result["error"]["message"];
            }
            catch (Exception) { /* Startup may fail before the CLI can report JSON. */ }
        }
        return "无法打开信箱，请检查安装和 runtime\\server.log。";
    }

    [STAThread]
    private static int Main(string[] args)
    {
        if (args.Length != 1) return 2;
        if (args[0] == "--print-login-session")
        {
            try
            {
                byte[] bytes = Encoding.ASCII.GetBytes(LoginSession() + "\n");
                using (Stream output = Console.OpenStandardOutput())
                {
                    output.Write(bytes, 0, bytes.Length);
                    output.Flush();
                }
                return 0;
            }
            catch (Exception) { return 1; }
        }
        string command;
        switch (args[0])
        {
            case "--autostart": command = "start-bg --autostart"; break;
            case "--open": command = "open"; break;
            case "--stop": command = "stop"; break;
            default: return 2;
        }
        try
        {
            string root = AppDomain.CurrentDomain.BaseDirectory;
            string entry = Path.Combine(root, @"bin\dragonmailbox.mjs");
            if (!File.Exists(entry)) throw new FileNotFoundException("找不到 bin\\dragonmailbox.mjs，请检查安装目录。");
            var start = new ProcessStartInfo {
                FileName = FindNode(),
                Arguments = "\"" + entry + "\" " + command + " --login-session " + LoginSession(),
                WorkingDirectory = root,
                CreateNoWindow = true,
                UseShellExecute = false,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                StandardOutputEncoding = Encoding.UTF8,
                StandardErrorEncoding = Encoding.UTF8
            };
            using (Process child = Process.Start(start))
            {
                Task<string> output = child.StandardOutput.ReadToEndAsync();
                Task<string> errors = child.StandardError.ReadToEndAsync();
                child.WaitForExit();
                Task.WaitAll(output, errors);
                if (child.ExitCode != 0 && command == "open")
                    throw new InvalidOperationException(ErrorMessage(errors.Result));
                return child.ExitCode;
            }
        }
        catch (Exception error)
        {
            if (command == "open")
                MessageBox.Show("打开小龙信箱失败。\n" + error.Message, "小龙信箱",
                    MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
    }
}
