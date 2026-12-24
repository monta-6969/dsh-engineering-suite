// look 渲染产物的归属判定 —— 纯文件系统逻辑，不依赖 EPLAN，可单独编译测试。
//
// S-2：以前 GraphicPageEx 直接输出到共享目录 %TEMP%\eplan-mcp\look，
// 兜底 NewestPng 扫描这个目录里「最近 5 秒内最新的 png」。多个会话/多页共用
// 同一个目录时，EPLAN 没按建议名写、或返回路径为空时，就可能把别页/别的会话
// 刚渲染的旧图当成本页结果返回（页名和图片对不上）。
//
// 现在每次 look 都在 outDir 下新建一个独占的 render-<guid32> 子目录，把那个
// 子目录交给 GraphicPageEx；EPLAN 返回的路径也必须在子目录内才采信，兜底
// NewestPng 只扫这个子目录。别的会话/别的页的图不可能出现在这个新目录里。
using System;
using System.IO;

namespace EplanMcpHost
{
    internal static class RenderOutput
    {
        /// <summary>本次渲染的独占目录：&lt;outDir&gt;\render-&lt;32位随机十六进制&gt;。</summary>
        public static string NewRenderDir(string outDir)
        {
            return Path.Combine(outDir, "render-" + Guid.NewGuid().ToString("N"));
        }

        /// <summary>path 是否在 dir 之内（按完整路径比较，含子目录）。</summary>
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

        /// <summary>EPLAN 返回的路径只有存在且在本渲染的独占目录内才采信。</summary>
        public static string FirstOwnedExisting(string produced, string renderDir)
        {
            if (string.IsNullOrEmpty(produced)) return null;
            if (!IsInside(renderDir, produced)) return null;
            try
            {
                if (File.Exists(produced)) return produced;
            }
            catch { }
            return null;
        }

        /// <summary>只在给定目录（本次渲染的独占目录）里找最新的 png；不递归、不看别处。</summary>
        public static string NewestPng(string renderDir)
        {
            try
            {
                if (!Directory.Exists(renderDir)) return null;
                string best = null;
                DateTime bestTime = DateTime.MinValue;
                foreach (string candidate in Directory.GetFiles(renderDir, "*.png"))
                {
                    DateTime time = File.GetLastWriteTimeUtc(candidate);
                    if (best == null || time > bestTime)
                    {
                        best = candidate;
                        bestTime = time;
                    }
                }
                return best;
            }
            catch
            {
                return null;
            }
        }
    }
}
