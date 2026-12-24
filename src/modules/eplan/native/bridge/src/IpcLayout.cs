// 文件 IPC 的路径/文件名约定 —— 纯字符串逻辑，不依赖 EPLAN，可单独编译测试。
//
// S-1 加固：
//   * 目录从 Public\EPLAN\Data\eplan-mcp（所有本机用户可能都能写）
//     迁到当前用户的 %LOCALAPPDATA%\eplan-mcp\ipc（Windows 默认 ACL 只允许本人/system/admins）；
//   * 请求不再固定叫 request.json，而是 request-<requestId>.json；requestId 是 128 位随机 GUID
//     的小写十六进制（32 位）。脚本只认这个形状，且响应路径由「已校验的文件名 token」
//     拼出（reply-<requestId>.json），绝不拿请求正文里的字符串拼路径 → 无 ..\ 穿越；
//   * 脚本回包带 {"id":"<requestId>","reply":{...}}，桥接器校验 id 与本次请求一致才采信。
//
// 引导脚本 EplanMcpBootstrap.cs 不能引用这个程序集，里面有一份等价的逻辑
// （IpcDir / TokenFromFileName / 前缀校验）；两边必须保持一致。
using System;
using System.IO;

namespace EplanMcp.Bridge
{
    internal static class IpcLayout
    {
        public const int TokenLength = 32;
        public const string RequestPrefix = "request-";
        public const string ReplyPrefix = "reply-";
        public const string JsonSuffix = ".json";

        /// <summary>当前用户的 eplan-mcp 状态目录：%LOCALAPPDATA%\eplan-mcp。</summary>
        public static string StateDir
        {
            get { return Path.Combine(UserRoot(), "eplan-mcp"); }
        }

        public static string IpcDir
        {
            get { return Path.Combine(StateDir, "ipc"); }
        }

        private static string UserRoot()
        {
            string root = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            if (string.IsNullOrEmpty(root)) root = Environment.GetEnvironmentVariable("LOCALAPPDATA");
            if (string.IsNullOrEmpty(root)) root = Path.GetTempPath();
            return root;
        }

        /// <summary>requestId 必须是 32 位小写十六进制（Guid.NewGuid().ToString("N")）。</summary>
        public static bool IsSafeToken(string token)
        {
            if (token == null || token.Length != TokenLength) return false;
            for (int i = 0; i < token.Length; i++)
            {
                char c = token[i];
                bool digit = c >= '0' && c <= '9';
                bool lowerHex = c >= 'a' && c <= 'f';
                if (!digit && !lowerHex) return false;
            }
            return true;
        }

        public static string NewToken()
        {
            return Guid.NewGuid().ToString("N");
        }

        public static string RequestFileName(string token)
        {
            if (!IsSafeToken(token)) throw new ArgumentException("requestId 不是 32 位小写十六进制。", "token");
            return RequestPrefix + token + JsonSuffix;
        }

        public static string ReplyFileName(string token)
        {
            if (!IsSafeToken(token)) throw new ArgumentException("requestId 不是 32 位小写十六进制。", "token");
            return ReplyPrefix + token + JsonSuffix;
        }

        public static string RequestPath(string ipcDir, string token)
        {
            return Path.Combine(ipcDir, RequestFileName(token));
        }

        public static string ReplyPath(string ipcDir, string token)
        {
            return Path.Combine(ipcDir, ReplyFileName(token));
        }

        public static string RequestTempPath(string ipcDir, string token)
        {
            return RequestPath(ipcDir, token) + ".tmp";
        }

        public static string ReplyTempPath(string ipcDir, string token)
        {
            return ReplyPath(ipcDir, token) + ".tmp";
        }

        /// <summary>
        /// 从文件名（或完整路径）里取 requestId。不是 &lt;prefix&gt;&lt;32位小写hex&gt;.json
        /// 就返回 null —— 任何带目录分隔符 / .. / 非法字符的名字都在这里被拒。
        /// </summary>
        public static string TokenFromFileName(string fileNameOrPath, string prefix)
        {
            if (string.IsNullOrEmpty(fileNameOrPath)) return null;
            string leaf;
            try { leaf = Path.GetFileName(fileNameOrPath); } catch { return null; }
            if (leaf == null) return null;
            if (!leaf.StartsWith(prefix, StringComparison.Ordinal)) return null;
            if (!leaf.EndsWith(JsonSuffix, StringComparison.Ordinal)) return null;
            int length = leaf.Length - prefix.Length - JsonSuffix.Length;
            if (length != TokenLength) return null;
            string token = leaf.Substring(prefix.Length, length);
            return IsSafeToken(token) ? token : null;
        }

        /// <summary>校验一个路径是否仍在 ipcDir 之内（桥接器读响应前的纵深防御）。</summary>
        public static bool IsInside(string dir, string path)
        {
            if (string.IsNullOrEmpty(dir) || string.IsNullOrEmpty(path)) return false;
            try
            {
                string root = Path.GetFullPath(dir);
                string full = Path.GetFullPath(path);
                string prefix = root.EndsWith(Path.DirectorySeparatorChar.ToString(), StringComparison.Ordinal)
                    ? root
                    : root + Path.DirectorySeparatorChar;
                return full.StartsWith(prefix, StringComparison.OrdinalIgnoreCase);
            }
            catch
            {
                return false;
            }
        }
    }
}
