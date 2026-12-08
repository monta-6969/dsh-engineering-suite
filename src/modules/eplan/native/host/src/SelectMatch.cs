// 选对象时的「多命中」判定 —— 纯字符串/计数逻辑，不依赖 EPLAN，可以单独编译测试。
//
// 为什么单独一个文件（和 TagMatch.cs 同一个理由）：这是「按短设备标识改名时
// 改错元件」的正解（2026-12-01 报告），值得有回归测试。判据本身只有两个数，
// 但弄错一边的代价很实在：放宽到「取第一个」= 悄悄改错一台设备，
// 收得太紧 = 明明只有一台也报歧义，模型白跑一个回合。
//
// 关键点：**这个判据和页面枚举顺序无关**。以前 `ResolveFunction` 在循环里
// 一命中就 `break`，于是「改哪一台」取决于 EPLAN 返回 `page.Functions` 的顺序；
// 同一页的两个结构位置上各有一台 `-K1` 时，同一个请求换个顺序就换了对象。
using System.Collections.Generic;

namespace EplanMcpHost
{
    internal static class SelectMatch
    {
        /// <summary>
        /// 一次 selector 命中的结果。
        /// </summary>
        internal enum Verdict
        {
            /// <summary>一个都没命中。</summary>
            None,

            /// <summary>正好命中一个，可以动手。</summary>
            Unique,

            /// <summary>命中多个 —— 必须报 OBJECT_AMBIGUOUS，不许自己挑。</summary>
            Ambiguous,
        }

        /// <summary>
        /// 由命中个数下判断。**不接收任何「取哪一个」的信息**，因为那就等于把
        /// 枚举顺序偷偷变成决策依据。
        /// </summary>
        public static Verdict Of(int matches)
        {
            if (matches <= 0) return Verdict.None;
            return matches == 1 ? Verdict.Unique : Verdict.Ambiguous;
        }

        /// <summary>
        /// 从命中列表里取唯一那一个。多于一个直接返回 null —— 调用方必须先把
        /// <see cref="Of"/> 的结论处理掉，不许在这里「顺手拿第一个」。
        /// </summary>
        public static T Single<T>(IList<T> matches) where T : class
        {
            if (matches == null || matches.Count != 1) return null;
            return matches[0];
        }

        /// <summary>
        /// 命中多个时，报错里该不该把候选列出来。
        ///
        /// 只说「请给更具体的 objectId」没用：模型手上的 objectId 就那一个值，
        /// 重试一次还是同样的报错（delete 那条实测连撞两次）。所以有候选就列出，
        /// 并且要能看出「这两台**全名不同**」——短名相同、结构位置不同才是关键。
        /// </summary>
        public static string Explain(IList<string> fullNames, int limit)
        {
            if (fullNames == null || fullNames.Count == 0) return string.Empty;
            System.Text.StringBuilder text = new System.Text.StringBuilder();
            int shown = 0;
            foreach (string name in fullNames)
            {
                if (shown >= limit) break;
                if (shown > 0) text.Append("; ");
                text.Append('「').Append(name).Append('」');
                shown++;
            }
            if (fullNames.Count > shown)
                text.Append("; …还有 ").Append(fullNames.Count - shown).Append(" 个");
            return text.ToString();
        }
    }
}
