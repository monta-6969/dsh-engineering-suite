// project 参数的规范化 —— 纯字符串逻辑，不依赖 EPLAN，可以单独编译测试。
//
// C-17.13：FindOpenProject 以前只在参数里出现反斜杠时才去扩展名，
// 于是 project:"xxx.elk" 会被当成项目名 "xxx.elk" 去比，永远对不上，
// 明明注释说接受带 .elk 的文件名。这里把「项目名 / 带 .elk 的文件名 /
// 完整路径」统一收成项目名，Context.FindOpenProject 再用它比 ProjectName。
using System;
using System.IO;

namespace EplanMcpHost
{
    internal static class ProjectRef
    {
        /// <summary>把 project 参数收成项目名（不带目录和扩展名）。</summary>
        public static string LeafName(string wanted)
        {
            if (string.IsNullOrEmpty(wanted)) return wanted;
            string trimmed = wanted.Trim();
            if (trimmed.Length == 0) return trimmed;

            bool looksLikeFile =
                trimmed.EndsWith(".elk", StringComparison.OrdinalIgnoreCase) ||
                trimmed.IndexOf('\\') >= 0 ||
                trimmed.IndexOf('/') >= 0;
            if (!looksLikeFile) return trimmed;

            try
            {
                string leaf = Path.GetFileNameWithoutExtension(trimmed);
                if (!string.IsNullOrEmpty(leaf)) return leaf;
            }
            catch
            {
                // 非法路径字符：原样返回，让调用方拿它去比并报 PROJECT_NOT_OPEN。
            }
            return trimmed;
        }
    }
}
