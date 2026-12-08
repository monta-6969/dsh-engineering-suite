// 设备标识的宽松比较 —— 纯字符串逻辑，不依赖 EPLAN，可以单独编译测试。
//
// 为什么单独一个文件：这是「delete_placement 连撞 28 次 OBJECT_NOT_FOUND」的正解，
// 值得有回归测试。放在这里就能用 csc 只编这一个文件来测（见 test/tag-match.mjs），
// 不用为了跑一条字符串比较把整个 EPLAN 宿主加载起来。
using System;

namespace EplanMcpHost
{
    internal static class TagMatch
    {
        /// <summary>
        /// 设备标识是否匹配。
        ///
        /// 2026-11-30 session-47fbd5bc：页上真实标识是 "=+-U16:I0.0"（= 高层代号、
        /// + 位置代号，两个都空着就是这个样子），模型照着图上看到的写了 "-U16:I0.0"。
        /// 人看着一模一样，但精确比较永远不相等 —— delete_placement 连撞 28 次。
        ///
        /// 规则：精确相等算匹配；一方是另一方的**后缀**，且多出来的那段是纯结构代号
        /// （不含 '-' ':' '?'）时也算匹配。
        ///
        /// 为什么这样就够安全：
        ///   * 结构代号里不会出现 '-'，因为 '-' 正是「结构」与「设备标识」的分界 ——
        ///     所以前缀里出现 '-' 就说明那不是同一台设备的全名，一律不认；
        ///   * 必须是后缀，所以 "-U16" **不会**匹配到它的连接点 "=+-U16:I0.0"
        ///     （那个名字结尾是 I0.0），器件本体和连接点仍然是两个对象；
        ///   * 万一真匹配到多个，调用方会回 OBJECT_AMBIGUOUS 并把候选全列出来，
        ///     不会闷头改错对象。
        /// </summary>
        public static bool Matches(string full, string wanted)
        {
            if (string.IsNullOrEmpty(full) || string.IsNullOrEmpty(wanted)) return false;
            if (string.Equals(full, wanted, StringComparison.OrdinalIgnoreCase)) return true;

            string longer = full;
            string shorter = wanted;
            if (wanted.Length > full.Length)
            {
                longer = wanted;
                shorter = full;
            }
            if (!longer.EndsWith(shorter, StringComparison.OrdinalIgnoreCase)) return false;

            string prefix = longer.Substring(0, longer.Length - shorter.Length);
            for (int i = 0; i < prefix.Length; i++)
            {
                char c = prefix[i];
                if (c == '-' || c == ':' || c == '?') return false;
            }
            return true;
        }
    }
}
