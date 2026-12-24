// props 的目标选择规则 —— 纯数据逻辑，不依赖 EPLAN，可以单独编译测试。
//
// C-2：以前 PropsTool.Resolve 完全不读 selector.objectId / index，且一旦 selector 里有
// page 就无条件先塞一个 Page 目标，deviceTag 找不到也不报错；只给 deviceTag 时又把
// 所有页上的同名 Function 全加进来。结果就是「按 objectId 改属性」实际改的是页/项目，
// 「按 deviceTag 改属性」会静默落到 Page 或跨页批量改多台。
//
// 这里把「选谁」的判据固定下来，PropsTool 只负责把 EPLAN 对象映射成 Candidate：
//   1. 只要出现 objectId / index / deviceTag 中任意一个，就是「选对象」；
//      只返回命中的对象，绝不夹带 Page / Project。
//   2. objectId 精确相等（ObjectIdentifier.ToString()）；0 命中 OBJECT_NOT_FOUND，
//      >1 命中 OBJECT_AMBIGUOUS（重复 id 属于数据损坏，不猜第一个）。
//   3. index 是 page.AllPlacements 的 0 基下标，必须有 page；越界 OBJECT_NOT_FOUND。
//   4. deviceTag 用 TagMatch（和 placement_* 一致，允许省略结构代号前缀）；
//      在作用域内（给了 page 就只在这一页，否则整个项目）必须唯一：
//      0 命中 OBJECT_NOT_FOUND，>1 命中 OBJECT_AMBIGUOUS。
//   5. 只有显式给 page / project、且没有对象选择器时才返回 Page / Project。
using System;
using System.Collections.Generic;
using System.Text;

namespace EplanMcpHost
{
    /// <summary>候选对象（PropsTool 从 EPLAN 对象映射而来，纯数据）。</summary>
    internal class PropsCandidate
    {
        public string Page;
        public string ObjectId;
        public string Name;
        public string TypeName;
    }

    internal static class PropsSelector
    {
        /// <summary>空串 / 纯空白一律视为没给。</summary>
        public static string Normalize(string value)
        {
            if (value == null) return null;
            string trimmed = value.Trim();
            return trimmed.Length == 0 ? null : trimmed;
        }

        /// <summary>只要出现了对象定位字段，就是「选对象」，不是「选页/项目」。</summary>
        public static bool IsObjectSelector(string objectId, string deviceTag, bool hasIndex)
        {
            return Normalize(objectId) != null || Normalize(deviceTag) != null || hasIndex;
        }

        /// <summary>ObjectIdentifier 是 Int64；这里按规范字符串做精确比较（忽略大小写/首尾空白）。</summary>
        public static bool SameObjectId(string left, string right)
        {
            string a = Normalize(left);
            string b = Normalize(right);
            if (a == null || b == null) return false;
            return string.Equals(a, b, StringComparison.OrdinalIgnoreCase);
        }

        public static List<int> MatchObjectId(IList<PropsCandidate> candidates, string objectId)
        {
            List<int> hits = new List<int>();
            if (candidates == null) return hits;
            for (int i = 0; i < candidates.Count; i++)
            {
                if (candidates[i] != null && SameObjectId(candidates[i].ObjectId, objectId)) hits.Add(i);
            }
            return hits;
        }

        /// <summary>deviceTag 只匹配 Function（Name 非空）；宽松比较走 TagMatch。</summary>
        public static List<int> MatchDeviceTag(IList<PropsCandidate> candidates, string deviceTag)
        {
            List<int> hits = new List<int>();
            if (candidates == null) return hits;
            string wanted = Normalize(deviceTag);
            if (wanted == null) return hits;
            for (int i = 0; i < candidates.Count; i++)
            {
                PropsCandidate candidate = candidates[i];
                if (candidate == null || string.IsNullOrEmpty(candidate.Name)) continue;
                if (TagMatch.Matches(candidate.Name, wanted)) hits.Add(i);
            }
            return hits;
        }

        public static bool IndexInRange(int index, int count)
        {
            return index >= 0 && index < count;
        }

        /// <summary>把命中的候选摊成一行，供 OBJECT_AMBIGUOUS / 一致性报错使用。顺序按候选枚举顺序，稳定。</summary>
        public static string Describe(IList<PropsCandidate> candidates, IList<int> hits, int limit)
        {
            if (candidates == null || hits == null || hits.Count == 0) return string.Empty;
            StringBuilder text = new StringBuilder();
            int shown = 0;
            for (int k = 0; k < hits.Count; k++)
            {
                int i = hits[k];
                if (i < 0 || i >= candidates.Count) continue;
                if (shown >= limit) break;
                if (shown > 0) text.Append("; ");
                PropsCandidate c = candidates[i];
                text.Append(string.IsNullOrEmpty(c.TypeName) ? "?" : c.TypeName);
                if (!string.IsNullOrEmpty(c.Name)) text.Append(" name=").Append(c.Name);
                if (!string.IsNullOrEmpty(c.ObjectId)) text.Append(" id=").Append(c.ObjectId);
                if (!string.IsNullOrEmpty(c.Page)) text.Append(" page=").Append(c.Page);
                shown++;
            }
            if (hits.Count > shown) text.Append("; …还有 ").Append(hits.Count - shown).Append(" 个");
            return text.ToString();
        }
    }
}
