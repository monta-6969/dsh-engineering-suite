using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

namespace SwMcp
{
    // Dedicated Win32 desktop in this login session. Never switch the input
    // desktop. Keep CAD windows available to SW graphics and automation here.
    internal static class BackgroundDesktop
    {
        internal const string Name = "DSH_SW_MCP_v1";
        internal static bool Enabled { get { return Environment.GetEnvironmentVariable("SW_MCP_BACKGROUND") == "1"; } }
        static IntPtr desktop;

        [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
        static extern IntPtr CreateDesktop(string name, IntPtr device, IntPtr mode, uint flags, uint access, IntPtr security);
        [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int kind);
        [DllImport("kernel32.dll")] static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);
        [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint millis);
        [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr handle, out int code);
        [DllImport("user32.dll", SetLastError=true)] static extern IntPtr GetThreadDesktop(uint tid);
        [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
        [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
        static extern bool GetUserObjectInformation(IntPtr handle, int index, StringBuilder value, int size, out int needed);
        [DllImport("user32.dll")] static extern uint WaitForInputIdle(IntPtr process, uint timeout);
        [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);

        [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
        struct StartupInfo
        {
            public int size;
            public string reserved, desktop, title;
            public int x, y, width, height, xChars, yChars, fill, flags;
            public short showWindow, reservedBytes;
            public IntPtr reserved2, input, output, error;
        }
        [StructLayout(LayoutKind.Sequential)]
        struct ProcessInfo { public IntPtr process, thread; public int pid, tid; }

        [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
        static extern bool CreateProcess(string file, StringBuilder command, IntPtr pa, IntPtr ta,
            bool inherit, uint flags, IntPtr env, string cwd, ref StartupInfo startup, out ProcessInfo info);

        internal static bool Matches(uint tid)
        {
            IntPtr handle = GetThreadDesktop(tid);
            if (handle == IntPtr.Zero) return false;
            var text = new StringBuilder(128);
            int needed;
            return GetUserObjectInformation(handle, 2, text, text.Capacity * 2, out needed)
                && String.Equals(text.ToString(), Name, StringComparison.OrdinalIgnoreCase);
        }

        internal static int? Enter(string[] args)
        {
            if (!Enabled || Matches(GetCurrentThreadId())) return null;
            if (Array.IndexOf(args, "--desktop-child") >= 0) throw new InvalidOperationException("SW_BACKGROUND_UNAVAILABLE");
            // An STA may already own a hidden COM window before Main. Give
            // the real worker its desktop at creation and share only stdio.
            desktop = CreateDesktop(Name, IntPtr.Zero, IntPtr.Zero, 0, 0x01ff, IntPtr.Zero);
            if (desktop == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
            if (args.Length == 2 && args[0] == "--check-background") return null;
            var start = new StartupInfo {
                size = Marshal.SizeOf(typeof(StartupInfo)), desktop = Name, flags = 0x101,
                input = GetStdHandle(-10), output = GetStdHandle(-11), error = GetStdHandle(-12)
            };
            foreach (IntPtr handle in new IntPtr[] { start.input, start.output, start.error })
                if (handle != IntPtr.Zero && handle != new IntPtr(-1)) SetHandleInformation(handle, 1, 1);
            string file = System.Reflection.Assembly.GetExecutingAssembly().Location;
            var command = new StringBuilder(Environment.CommandLine + " --desktop-child");
            ProcessInfo child;
            if (!CreateProcess(file, command, IntPtr.Zero, IntPtr.Zero, true, 0x08000000,
                    IntPtr.Zero, null, ref start, out child))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            try
            {
                int exit;
                if (WaitForSingleObject(child.process, 0xffffffff) != 0 || !GetExitCodeProcess(child.process, out exit))
                    throw new Win32Exception(Marshal.GetLastWin32Error());
                return exit;
            }
            finally { CloseHandle(child.thread); CloseHandle(child.process); }
        }

        internal static bool Owns(int pid)
        {
            if (!Enabled) return true;
            try
            {
                using (var process = Process.GetProcessById(pid))
                {
                    if (!String.Equals(process.ProcessName, "SLDWORKS", StringComparison.OrdinalIgnoreCase)) return false;
                    foreach (ProcessThread thread in process.Threads)
                        if (Matches((uint)thread.Id)) return true;
                }
            }
            catch (Exception) { return false; }
            return false;
        }

        internal static int Start(string file)
        {
            if (!Enabled || !Matches(GetCurrentThreadId())) throw new InvalidOperationException("SW_BACKGROUND_UNAVAILABLE");
            file = Path.GetFullPath(file);
            if (!String.Equals(Path.GetFileName(file), "SLDWORKS.exe", StringComparison.OrdinalIgnoreCase))
                throw new ArgumentException("SW_BACKGROUND_EXE_REQUIRED");
            return StartOnDesktop(file);
        }

        internal static int StartOnDesktop(string file)
        {
            if (!Enabled || !Matches(GetCurrentThreadId())) throw new InvalidOperationException("SW_BACKGROUND_UNAVAILABLE");
            var start = new StartupInfo { size = Marshal.SizeOf(typeof(StartupInfo)), desktop = Name };
            ProcessInfo child;
            if (!CreateProcess(file, new StringBuilder("\"" + file + "\""), IntPtr.Zero, IntPtr.Zero, false,
                    0, IntPtr.Zero, Path.GetDirectoryName(file), ref start, out child))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            try
            {
                // Keep the desktop alive until the new process connects to it.
                WaitForInputIdle(child.process, 8000);
                return child.pid;
            }
            finally { CloseHandle(child.thread); CloseHandle(child.process); }
        }
    }
}
