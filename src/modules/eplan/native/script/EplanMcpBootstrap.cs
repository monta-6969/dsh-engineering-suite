// EPLAN 引导脚本：唯一一个装进 EPLAN 的东西。
//
// ── 为什么需要它 ────────────────────────────────────────────────
// EPLAN 自己的脚本编译器引用集是写死的（见 EplanEplApiScriptLogu.erx），只有
// mscorlib / System / System.Core / System.Drawing / System.XML / System.Xml.Linq /
// System.Windows.Forms / System.IO.Compression.FileSystem /
// Eplan.EplApi.Baseu / AFu / Guiu / RecorderToolsu / EServicesu。
// Eplan.EplApi.DataModelu.dll 和 HEServicesu.dll 都不在里面，
// 所以脚本里连 "DataModel" 这个命名空间都看不见，画不了图。
//
// 于是脚本只做一件事：反射加载我们自己的 EplanMcpHost.dll（它是用 csc 编的，
// 不受那个引用集约束），把 JSON 转交给它。脚本里不出现任何 DataModel 类型。
//
// ── 三个用 EPLAN 日志试出来的硬约束 ──────────────────────────────
// 1. ExecuteScript 动作只执行 [Start]，**不注册** [DeclareAction]。
//    要注册必须用 RegisterScript 动作（参数 ScriptFile=<绝对路径>）。
// 2. [DeclareAction] 方法必须是**无参 void**。带 ActionCallingContext 参数虽然
//    能注册、能执行，但 ExecuteAction 会返回 false，而且 context.GetContextParameter()
//    返回 null（Remoting 的上下文传不进来）。
// 3. 因此请求/响应不能走 CallingContext，改用文件交换（S-1 加固后）：
//       请求  %LOCALAPPDATA%\eplan-mcp\ipc\request-<32位随机hex>.json
//       响应  %LOCALAPPDATA%\eplan-mcp\ipc\reply-<32位随机hex>.json
//    脚本读走请求后立刻删除，处理完再写响应，客户端轮询响应文件。
//    目录只属于当前用户（不再是 Public 共享目录）；requestId 必须匹配
//    ^[0-9a-f]{32}$，响应路径由已校验的文件名 token 拼出，正文里的 id 也必须
//    等于文件名 token（防止 ..\ 路径穿越与抢答）。桥接器 native/bridge 同步实现同一套协议。
//
// ── 热重载 ──────────────────────────────────────────────────────
// EPLAN 进程一旦 Assembly.LoadFrom 了某个 DLL，那个文件就被锁住，改代码后
// 覆盖不了。所以宿主目录里放的是带版本号的文件（EplanMcpHost-<ticks>.dll），
// 每次构建产生一个新文件名，旧的不动。本脚本每次调用都取目录里最新的那个，
// 和当前已加载的不是同一个就重新加载 —— 改完宿主代码重新构建即可生效，
// 不用重启 EPLAN。
public class EplanMcpBootstrap
{
    // 宿主 DLL 目录。prepare-install.ps1 会自动改写这一行。
    private const string HostDir = @"__HOST_DLL_DIR__";

    private const string RequestPrefix = "request-";
    private const string ReplyPrefix = "reply-";

    /// <summary>当前用户的 eplan-mcp 状态目录：%LOCALAPPDATA%\eplan-mcp（与桥接器同一套推导）。</summary>
    private static string StateDir
    {
        get
        {
            string root = System.Environment.GetFolderPath(System.Environment.SpecialFolder.LocalApplicationData);
            if (string.IsNullOrEmpty(root)) root = System.Environment.GetEnvironmentVariable("LOCALAPPDATA");
            if (string.IsNullOrEmpty(root)) root = System.IO.Path.GetTempPath();
            return System.IO.Path.Combine(root, "eplan-mcp");
        }
    }

    private static string IpcDir
    {
        get { return System.IO.Path.Combine(StateDir, "ipc"); }
    }

    private static object _entry;
    private static string _loadedPath;

    [Eplan.EplApi.Scripting.Start]
    public void Start(Eplan.EplApi.ApplicationFramework.ActionCallingContext context)
    {
        Log("引导脚本已加载，宿主目录: " + HostDir);
    }

    [Eplan.EplApi.Scripting.DeclareAction("EplanMcpRun")]
    public void Run()
    {
        string requestText;
        string requestId;

        try
        {
            string ipcDir = IpcDir;
            if (!System.IO.Directory.Exists(ipcDir))
            {
                Log("IPC 目录不存在，动作被调用但无请求: " + ipcDir);
                return;
            }

            // S-1：只认 request-<32位小写hex>.json 这个名字。旧的固定 request.json、
            // 带 ..\ 或其它非法字符的文件名一律忽略。残留多个时取最新写的一个
            // （桥接器持有 IPC 互斥量，同一时刻只有一个有效请求）。
            string bestPath = null;
            string bestToken = null;
            System.DateTime bestTime = System.DateTime.MinValue;
            string[] files = System.IO.Directory.GetFiles(ipcDir, RequestPrefix + "*.json");
            foreach (string candidate in files)
            {
                string name = System.IO.Path.GetFileName(candidate);
                string token = TokenFromRequestFileName(name);
                if (token == null)
                {
                    Log("忽略名字不合法的请求文件（requestId 必须是 32 位小写十六进制）: " + name);
                    continue;
                }
                System.DateTime time;
                try { time = System.IO.File.GetLastWriteTimeUtc(candidate); }
                catch { continue; }
                if (bestPath == null || time > bestTime)
                {
                    bestPath = candidate;
                    bestToken = token;
                    bestTime = time;
                }
            }
            if (bestPath == null)
            {
                Log("没有待处理的请求文件（" + ipcDir + "）。");
                return;
            }

            // 先读再删：删掉才能让"处理中"和"新请求"区分开，
            // 也避免同一个请求被处理两次。
            requestText = System.IO.File.ReadAllText(bestPath, System.Text.Encoding.UTF8);
            System.IO.File.Delete(bestPath);
            requestId = bestToken;

            // 请求文件第一行是桥接器写的 requestId，必须和文件名 token 完全一致；
            // 不一致（或没有换行）就放弃处理。响应路径只用「已校验过的文件名 token」拼，
            // 绝不拿请求正文里可能被篡改的字符串拼路径 —— 没有 ..\ / 绝对路径穿越面。
            int firstNewline = requestText.IndexOf('\n');
            string lineToken = firstNewline > 0 ? requestText.Substring(0, firstNewline).Trim() : null;
            if (firstNewline <= 0 || !string.Equals(lineToken, requestId, System.StringComparison.Ordinal))
            {
                Log("请求第一行的 requestId 与文件名不一致（或缺少换行），放弃处理: " + requestId);
                return;
            }
        }
        catch (System.Exception ex)
        {
            Log("读取请求失败: " + ex.GetType().Name + ": " + ex.Message);
            return;
        }

        // 第一行是已校验的 requestId，后面的才是给宿主的 JSON（Entry.Run 只认 JSON）。
        int payloadStart = requestText.IndexOf('\n') + 1;
        string payloadText = requestText.Substring(payloadStart);

        string replyPath = System.IO.Path.Combine(IpcDir, ReplyPrefix + requestId + ".json");
        string replyText;

        try
        {
            replyText = InvokeHost(payloadText);
        }
        catch (System.Exception ex)
        {
            replyText = Fail("HOST_LOAD_FAILED",
                "加载或调用宿主失败: " + ex.GetType().Name + ": " + ex.Message,
                ex.ToString());
        }

        // 回包带上 requestId：桥接器校验 id 与本次请求一致才采信（防抢答/错配）。
        string wrapped = "{\"id\":\"" + requestId + "\",\"reply\":" + replyText + "}";

        // 先写临时文件再改名，避免客户端读到写了一半的 JSON。
        string tempPath = replyPath + ".tmp";
        try
        {
            System.IO.File.WriteAllText(tempPath, wrapped, System.Text.Encoding.UTF8);
            if (System.IO.File.Exists(replyPath)) System.IO.File.Delete(replyPath);
            System.IO.File.Move(tempPath, replyPath);
        }
        catch (System.Exception ex)
        {
            Log("写响应失败: " + ex.GetType().Name + ": " + ex.Message + " → " + replyPath);
        }
    }

    /// <summary>
    /// 文件名必须是 request-<32 位小写十六进制>.json；否则返回 null。
    /// 任何带目录分隔符 / .. / 大写 / 其它字符的名字都在这里被拒。
    /// </summary>
    private static string TokenFromRequestFileName(string fileName)
    {
        try { fileName = System.IO.Path.GetFileName(fileName); } catch { return null; }
        if (fileName == null) return null;
        if (!fileName.StartsWith(RequestPrefix, System.StringComparison.Ordinal)) return null;
        if (!fileName.EndsWith(".json", System.StringComparison.Ordinal)) return null;
        string token = fileName.Substring(RequestPrefix.Length, fileName.Length - RequestPrefix.Length - 5);
        return IsSafeRequestId(token) ? token : null;
    }

    private static bool IsSafeRequestId(string token)
    {
        if (token == null || token.Length != 32) return false;
        for (int i = 0; i < token.Length; i++)
        {
            char c = token[i];
            bool digit = c >= '0' && c <= '9';
            bool hex = c >= 'a' && c <= 'f';
            if (!digit && !hex) return false;
        }
        return true;
    }

    /// <summary>加载最新的宿主 DLL 并调用 Entry.Run(payload)。</summary>
    private static string InvokeHost(string payload)
    {
        string newest = NewestHostDll();
        if (newest == null)
            throw new System.IO.FileNotFoundException("宿主目录里没有 EplanMcpHost-*.dll: " + HostDir);

        // 构建出了新版本就换掉，实现热重载。
        if (_entry == null || !string.Equals(newest, _loadedPath, System.StringComparison.OrdinalIgnoreCase))
        {
            System.Reflection.Assembly assembly = System.Reflection.Assembly.LoadFrom(newest);
            System.Type entryType = assembly.GetType("EplanMcpHost.Entry", true);
            _entry = System.Activator.CreateInstance(entryType);
            _loadedPath = newest;
            Log("宿主已加载: " + newest);
        }

        System.Reflection.MethodInfo run = _entry.GetType().GetMethod("Run");
        object result = run.Invoke(_entry, new object[] { payload });
        return result as string;
    }

    /// <summary>取宿主目录里修改时间最新的 EplanMcpHost-*.dll。</summary>
    private static string NewestHostDll()
    {
        if (!System.IO.Directory.Exists(HostDir)) return null;

        string best = null;
        System.DateTime bestTime = System.DateTime.MinValue;
        string[] files = System.IO.Directory.GetFiles(HostDir, "EplanMcpHost-*.dll");
        foreach (string file in files)
        {
            System.DateTime time = System.IO.File.GetLastWriteTimeUtc(file);
            if (time > bestTime)
            {
                bestTime = time;
                best = file;
            }
        }
        return best;
    }

    private static string Fail(string code, string message, string detail)
    {
        System.Text.StringBuilder sb = new System.Text.StringBuilder();
        sb.Append("{\"ok\":false,\"error\":{\"code\":");
        sb.Append(Quote(code));
        sb.Append(",\"message\":");
        sb.Append(Quote(message));
        if (detail != null)
        {
            sb.Append(",\"detail\":");
            sb.Append(Quote(detail.Length > 4000 ? detail.Substring(0, 4000) : detail));
        }
        sb.Append("}}");
        return sb.ToString();
    }

    private static string Quote(string text)
    {
        if (text == null) return "null";
        System.Text.StringBuilder sb = new System.Text.StringBuilder("\"");
        foreach (char c in text)
        {
            switch (c)
            {
                case '"': sb.Append("\\\""); break;
                case '\\': sb.Append("\\\\"); break;
                case '\n': sb.Append("\\n"); break;
                case '\r': sb.Append("\\r"); break;
                case '\t': sb.Append("\\t"); break;
                default:
                    if (c < 0x20) sb.Append("\\u").Append(((int)c).ToString("x4"));
                    else sb.Append(c);
                    break;
            }
        }
        sb.Append('"');
        return sb.ToString();
    }

    /// <summary>日志写到当前用户的 %LOCALAPPDATA%\eplan-mcp\bootstrap.log。EPLAN 的 Remoting 通道不能往 console 写。</summary>
    private static void Log(string message)
    {
        try
        {
            string dir = StateDir;
            if (!System.IO.Directory.Exists(dir)) System.IO.Directory.CreateDirectory(dir);
            System.IO.File.AppendAllText(System.IO.Path.Combine(dir, "bootstrap.log"),
                System.DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss.fff") + "  " + message + "\r\n",
                System.Text.Encoding.UTF8);
        }
        catch { }
    }
}
