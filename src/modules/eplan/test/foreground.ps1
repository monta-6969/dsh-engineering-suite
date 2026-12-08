# Print the current foreground window (pid + title) as one line of JSON.
# Used by test/smoke-all.mjs to prove that EPLAN does not steal focus.
#
# 另外带一个 eplanMinimized：设计上切页只在 EPLAN **最小化**时还原它
# （最小化的窗口里看不到图纸，还原不等于抢焦点），其它窗口状态一概不动。
# 只比前台 pid 的话，EPLAN 最小化时这条断言必然误报，所以要把这个状态一起报出来。
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
Add-Type @"
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
public static class FgWin {
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr hWnd, StringBuilder text, int count);
    [DllImport("user32.dll")] public static extern int GetWindowThreadProcessId(IntPtr hWnd, out int processId);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
}
"@

$handle = [FgWin]::GetForegroundWindow()
$buffer = New-Object System.Text.StringBuilder 512
[void][FgWin]::GetWindowTextW($handle, $buffer, 512)
$procId = 0
[void][FgWin]::GetWindowThreadProcessId($handle, [ref]$procId)

# EPLAN 是否最小化：读的是它自己的主窗口，不是当前前台窗口。
$eplanMinimized = $false
try {
    foreach ($p in @(Get-Process EPLAN -ErrorAction SilentlyContinue)) {
        if ($p.MainWindowHandle -ne 0 -and [FgWin]::IsIconic([IntPtr]$p.MainWindowHandle)) {
            $eplanMinimized = $true
            break
        }
    }
} catch { }

@{ pid = $procId; title = $buffer.ToString(); eplanMinimized = $eplanMinimized } | ConvertTo-Json -Compress
