// S-1 离线测试探针：只编译 bridge/src/IpcLayout.cs（不引用 EPLAN、不建真实目录）。
using System;
using System.IO;
using System.Text.RegularExpressions;
using EplanMcp.Bridge;

internal static class IpcLayoutProbe
{
    private static int _fail;
    private static int _pass;

    private static void Check(string name, bool ok, string detail)
    {
        if (ok) { _pass++; Console.WriteLine("PASS|" + name); }
        else { _fail++; Console.WriteLine("FAIL|" + name + "|" + (detail ?? "")); }
    }

    private static void Check(string name, bool ok) { Check(name, ok, ""); }

    private static bool Throws(Action action)
    {
        try { action(); return false; }
        catch (ArgumentException) { return true; }
        catch (Exception) { return false; }
    }

    private static int Main()
    {
        string ipcDir = Path.Combine(Path.GetTempPath(), "eplan-native-ipc-probe", "ipc");

        // 1. token 形状：32 位小写十六进制，两次生成不同（128 位随机）。
        string token = IpcLayout.NewToken();
        Check("NewToken is 32 lowercase hex chars", IpcLayout.IsSafeToken(token) && Regex.IsMatch(token, "^[0-9a-f]{32}$"), token);
        Check("NewToken is random (two calls differ)", IpcLayout.NewToken() != IpcLayout.NewToken());

        // 2. IsSafeToken 拒绝一切可能构成路径穿越/伪造的名字。
        Check("IsSafeToken rejects null/empty/short/long",
            !IpcLayout.IsSafeToken(null) && !IpcLayout.IsSafeToken("") &&
            !IpcLayout.IsSafeToken(token.Substring(1)) && !IpcLayout.IsSafeToken(token + "0"));
        Check("IsSafeToken rejects uppercase hex", !IpcLayout.IsSafeToken(token.ToUpperInvariant()));
        Check("IsSafeToken rejects GUID with dashes/braces", !IpcLayout.IsSafeToken(Guid.NewGuid().ToString("D")) && !IpcLayout.IsSafeToken("{" + token + "}"));
        Check("IsSafeToken rejects traversal / separators / spaces / non-hex",
            !IpcLayout.IsSafeToken("../" + token) && !IpcLayout.IsSafeToken(token + "\\..\\x") &&
            !IpcLayout.IsSafeToken(token.Substring(0, 31) + "g") && !IpcLayout.IsSafeToken(token.Substring(0, 31) + " "));

        // 3. 请求/响应路径都由已校验的 token 派生，非法 token 直接抛 ArgumentException。
        string requestPath = IpcLayout.RequestPath(ipcDir, token);
        string replyPath = IpcLayout.ReplyPath(ipcDir, token);
        Check("RequestPath = ipcDir\\request-<token>.json", requestPath == Path.Combine(ipcDir, "request-" + token + ".json"), requestPath);
        Check("ReplyPath = ipcDir\\reply-<token>.json", replyPath == Path.Combine(ipcDir, "reply-" + token + ".json"), replyPath);
        Check("RequestTempPath = request path + .tmp", IpcLayout.RequestTempPath(ipcDir, token) == requestPath + ".tmp");
        Check("ReplyTempPath = reply path + .tmp", IpcLayout.ReplyTempPath(ipcDir, token) == replyPath + ".tmp");
        Check("RequestPath rejects traversal token", Throws(delegate { IpcLayout.RequestPath(ipcDir, "..\\..\\evil"); }));
        Check("ReplyPath rejects traversal token", Throws(delegate { IpcLayout.ReplyPath(ipcDir, ".."); }));
        Check("RequestPath rejects token with trailing path", Throws(delegate { IpcLayout.RequestPath(ipcDir, token + "\\..\\x"); }));
        Check("ReplyFileName rejects uppercase token", Throws(delegate { IpcLayout.ReplyFileName(token.ToUpperInvariant()); }));
        Check("RequestPath rejects '.' / '..'", Throws(delegate { IpcLayout.RequestPath(ipcDir, ".."); }) && Throws(delegate { IpcLayout.RequestPath(ipcDir, "."); }));

        // 4. TokenFromFileName 只认 request-<32hex>.json / reply-<32hex>.json。
        Check("TokenFromFileName(request-<token>.json) -> token", IpcLayout.TokenFromFileName("request-" + token + ".json", IpcLayout.RequestPrefix) == token);
        Check("TokenFromFileName(reply-<token>.json, replyPrefix) -> token", IpcLayout.TokenFromFileName("reply-" + token + ".json", IpcLayout.ReplyPrefix) == token);
        Check("TokenFromFileName rejects fixed request.json", IpcLayout.TokenFromFileName("request.json", IpcLayout.RequestPrefix) == null);
        Check("TokenFromFileName rejects wrong prefix", IpcLayout.TokenFromFileName("reply-" + token + ".json", IpcLayout.RequestPrefix) == null);
        Check("TokenFromFileName rejects uppercase token", IpcLayout.TokenFromFileName("request-" + token.ToUpperInvariant() + ".json", IpcLayout.RequestPrefix) == null);
        Check("TokenFromFileName rejects short/long token",
            IpcLayout.TokenFromFileName("request-" + token.Substring(1) + ".json", IpcLayout.RequestPrefix) == null &&
            IpcLayout.TokenFromFileName("request-" + token + "0.json", IpcLayout.RequestPrefix) == null);
        Check("TokenFromFileName rejects non-json suffix and .tmp",
            IpcLayout.TokenFromFileName("request-" + token + ".tmp", IpcLayout.RequestPrefix) == null &&
            IpcLayout.TokenFromFileName("request-" + token + ".json.tmp", IpcLayout.RequestPrefix) == null);
        Check("TokenFromFileName extracts from a full path leaf", IpcLayout.TokenFromFileName(Path.Combine(ipcDir, "request-" + token + ".json"), IpcLayout.RequestPrefix) == token);

        // 5. IsInside 防越界（含同前缀兄弟目录）。
        Check("IsInside accepts request/reply paths in ipcDir", IpcLayout.IsInside(ipcDir, requestPath) && IpcLayout.IsInside(ipcDir, replyPath));
        Check("IsInside rejects ..\\ traversal", !IpcLayout.IsInside(ipcDir, Path.Combine(ipcDir, "..", "evil.json")));
        Check("IsInside rejects absolute other dir", !IpcLayout.IsInside(ipcDir, Path.Combine(ipcDir + "2", "x.json")));
        Check("IsInside rejects null/empty", !IpcLayout.IsInside(ipcDir, null) && !IpcLayout.IsInside(null, replyPath));

        // 6. StateDir 在 LOCALAPPDATA 下，不再是 Public。
        string expectedRoot = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        Check("StateDir lives under current user's LocalApplicationData",
            !string.IsNullOrEmpty(expectedRoot) && IpcLayout.StateDir.StartsWith(expectedRoot, StringComparison.OrdinalIgnoreCase), IpcLayout.StateDir);
        Check("StateDir ends with eplan-mcp and IpcDir with ipc",
            IpcLayout.StateDir.EndsWith("eplan-mcp", StringComparison.OrdinalIgnoreCase) &&
            IpcLayout.IpcDir.EndsWith("ipc", StringComparison.OrdinalIgnoreCase), IpcLayout.IpcDir);
        Check("StateDir does not reference Public", IpcLayout.StateDir.IndexOf("Public", StringComparison.OrdinalIgnoreCase) < 0, IpcLayout.StateDir);

        Console.WriteLine("SUMMARY|pass=" + _pass + "|fail=" + _fail);
        return _fail == 0 ? 0 : 1;
    }
}
