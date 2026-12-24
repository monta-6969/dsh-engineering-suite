// 离线测试用的桥接器替身：只认 op，不解析 JSON。
//
// 为什么需要它：present 的 job 语义（立刻返回 jobId、同页复用、wait 轮询）
// 和改页的占用门都发生在 server.mjs 里，跟 EPLAN 无关。用真 EPLAN 测要
// 挪窗口、可能撞模态框；用替身可以让 present 慢 1.5 秒，把「等不到」这条路
// 也走一遍。
//
// 编译：csc /nologo /target:exe /out:test\stub-bridge.exe test\stub-bridge.cs
// 环境变量：
//   STUB_OPEN_DELAY_MS  page_open 延迟（默认 0）
//   STUB_LOOK_DELAY_MS  look 延迟（默认 0）
//   STUB_CREATE_DELAY_MS page_create 延迟（默认 0）
//   STUB_DELAYS         按 op 延迟，例如 "page_open=13000,status=200"（逗号分隔 op=ms）
//   STUB_ERROR_OPS      这些 op 一律回失败，例如 "check,inspect,look"（逗号分隔）
//   STUB_BLOCK_OPS      这些 op 回 EPLAN_BLOCKED_BY_DIALOG（模拟模态框挡住），例如 "page_open"
//   STUB_LOG            每个收到的请求追加一行到这个文件（供回归测试查转发载荷）
//   STUB_STATUS_JSON / STUB_CHECK_JSON / STUB_INSPECT_JSON / STUB_SYMBOLS_JSON /
//   STUB_PAGES_JSON / STUB_ANNOTATE_JSON / STUB_MOVE_JSON / STUB_RELABEL_JSON / STUB_DELETE_JSON
//                       这些 op 直接回环境变量里给的 JSON（result 部分），用于构造宿主形状
using System;
using System.Collections.Generic;
using System.IO;
using System.Text.RegularExpressions;
using System.Threading;

internal static class StubBridge
{
    private const string OnePixelPng =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

    private static string _logFile;
    private static Dictionary<string, int> _delays = new Dictionary<string, int>();
    private static HashSet<string> _errorOps = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
    private static HashSet<string> _blockOps = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

    private static int Main()
    {
        Console.OutputEncoding = System.Text.Encoding.UTF8;
        // 不设置 InputEncoding 时 ReadLine 按系统 ANSI 码页解 UTF-8 请求，中文参数会变乱码
        // （STUB_LOG 里会写出非法 JSON）；真实 bridge 也做了同样的设置。
        Console.InputEncoding = new System.Text.UTF8Encoding(false);
        string dir = Path.Combine(Path.GetTempPath(), "eplan-stub");
        Directory.CreateDirectory(dir);
        string png = Path.Combine(dir, "stub-page.png");
        if (!File.Exists(png)) File.WriteAllBytes(png, Convert.FromBase64String(OnePixelPng));

        _logFile = Environment.GetEnvironmentVariable("STUB_LOG");
        _delays = ParseDelays(Environment.GetEnvironmentVariable("STUB_DELAYS"));
        string errorOps = Environment.GetEnvironmentVariable("STUB_ERROR_OPS") ?? "";
        foreach (string name in errorOps.Split(new char[] { ',' }, StringSplitOptions.RemoveEmptyEntries))
        {
            string trimmed = name.Trim();
            if (trimmed.Length > 0) _errorOps.Add(trimmed);
        }
        string blockOps = Environment.GetEnvironmentVariable("STUB_BLOCK_OPS") ?? "";
        foreach (string name in blockOps.Split(new char[] { ',' }, StringSplitOptions.RemoveEmptyEntries))
        {
            string trimmed = name.Trim();
            if (trimmed.Length > 0) _blockOps.Add(trimmed);
        }

        string line;
        while ((line = Console.ReadLine()) != null)
        {
            if (line.Trim().Length == 0) continue;
            if (!string.IsNullOrEmpty(_logFile))
            {
                try { File.AppendAllText(_logFile, line + "\n"); } catch { }
            }
            string id = Pick(line, "\"id\"\\s*:\\s*\"([^\"]+)\"");
            string op = Pick(line, "\"op\"\\s*:\\s*\"([^\"]+)\"");
            string result;

            if (_errorOps.Contains(op))
            {
                Console.WriteLine("{\"id\":" + Quote(id) + ",\"ok\":false,\"error\":{\"code\":\"STUB_ERROR\",\"message\":\"stub: STUB_ERROR_OPS 让 " + op + " 失败\"}}");
                Console.Out.Flush();
                continue;
            }
            if (_blockOps.Contains(op))
            {
                Console.WriteLine("{\"id\":" + Quote(id) + ",\"ok\":false,\"error\":{\"code\":\"EPLAN_BLOCKED_BY_DIALOG\",\"message\":\"stub: 模拟模态框挡住了 " + op + "\",\"detail\":\"对话框标题: 系统消息\"}}");
                Console.Out.Flush();
                continue;
            }

            string overrideJson = OverrideFor(op);
            if (overrideJson != null)
            {
                SleepFor(op);
                Console.WriteLine("{\"id\":" + Quote(id) + ",\"ok\":true,\"result\":" + overrideJson + "}");
                Console.Out.Flush();
                continue;
            }

            SleepFor(op);
            switch (op)
            {
                case "page_open":
                    Sleep("STUB_OPEN_DELAY_MS");
                    result = "{\"ok\":true,\"page\":\"=STUB/1\",\"focusRequested\":true,\"visibleInTitle\":true}";
                    break;
                case "look":
                    Sleep("STUB_LOOK_DELAY_MS");
                    result = "{\"imagePath\":" + Quote(png) + ",\"counts\":{\"symbols\":2,\"wires\":1},\"renderMs\":7}";
                    break;
                case "pages":
                    result = "{\"pages\":[{\"name\":\"=STUB/1\",\"size\":[420,297]}]}";
                    break;
                case "page_create":
                    Sleep("STUB_CREATE_DELAY_MS");
                    result = "{\"page\":\"=STUB/1\",\"created\":true,\"nodes\":2}";
                    break;
                case "page_delete":
                    result = "{\"deleted\":true,\"page\":\"=STUB/1\"}";
                    break;
                case "props":
                    result = "{\"values\":{\"PAGE_COUNTER\":\"1\"}}";
                    break;
                default:
                    result = "{\"ok\":true,\"op\":" + Quote(op) + "}";
                    break;
            }

            Console.WriteLine("{\"id\":" + Quote(id) + ",\"ok\":true,\"result\":" + result + "}");
            Console.Out.Flush();
        }
        return 0;
    }

    private static string OverrideFor(string op)
    {
        string name;
        switch (op)
        {
            case "status": name = "STUB_STATUS_JSON"; break;
            case "check": name = "STUB_CHECK_JSON"; break;
            case "inspect": name = "STUB_INSPECT_JSON"; break;
            case "symbols": name = "STUB_SYMBOLS_JSON"; break;
            case "pages": name = "STUB_PAGES_JSON"; break;
            case "knowledge_annotate": name = "STUB_ANNOTATE_JSON"; break;
            case "placement_move": name = "STUB_MOVE_JSON"; break;
            case "placement_relabel": name = "STUB_RELABEL_JSON"; break;
            case "placement_delete": name = "STUB_DELETE_JSON"; break;
            default: return null;
        }
        return Environment.GetEnvironmentVariable(name);
    }

    private static Dictionary<string, int> ParseDelays(string raw)
    {
        Dictionary<string, int> map = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
        if (string.IsNullOrEmpty(raw)) return map;
        foreach (string pair in raw.Split(new char[] { ',' }, StringSplitOptions.RemoveEmptyEntries))
        {
            string[] parts = pair.Split(new char[] { '=' }, 2);
            if (parts.Length != 2) continue;
            int ms;
            if (int.TryParse(parts[1].Trim(), out ms) && ms > 0) map[parts[0].Trim()] = ms;
        }
        return map;
    }

    private static void SleepFor(string op)
    {
        int delay;
        if (_delays.TryGetValue(op, out delay)) Thread.Sleep(delay);
    }

    private static void Sleep(string name)
    {
        int delay;
        string raw = Environment.GetEnvironmentVariable(name);
        if (raw != null && int.TryParse(raw, out delay) && delay > 0) Thread.Sleep(delay);
    }

    private static string Pick(string text, string pattern)
    {
        Match match = Regex.Match(text, pattern);
        return match.Success ? match.Groups[1].Value : string.Empty;
    }

    private static string Quote(string text)
    {
        return "\"" + text.Replace("\\", "\\\\").Replace("\"", "\\\"") + "\"";
    }
}
