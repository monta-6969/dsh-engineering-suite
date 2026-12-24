// 回退时「到底该删哪一个对象」的判据 —— 纯数据逻辑，不依赖 EPLAN，可单独编译测试。
//
// C-13：以前 op_rollback 的 remove_object 只拿 record 里的 name（Function.Name）去
// page.Functions 里找第一个相等的，然后 Remove()。后果：
//   * 先有用户/别的会话的 -K1，本会话又插了一个同名 -K1，回退第二条会删掉第一个；
//   * 多个无 deviceTag 的占位符符号名字相同（或都为空），一命中就删错；
//   * 插入后 relabel 改过名 → 名字找不到（或误删后来改成这个名字的别的对象）；
//   * undone 标记没写成功、重试回退 → 再按名字删下一个同名对象。
//
// 新记录带稳定的 ObjectIdentifier（EPLAN 里是 Int64，ToString 后是十进制数字），
// 外加类型/符号名/名称/位置作为指纹。判据：
//   1. 有 objectId：只按 id 找，命中 0 → NotFound（不退回按名字猜）；
//      命中 >1 → Ambiguous；命中 1 个但类型/符号指纹对不上 → FingerprintMismatch
//      （id 被复用或数据变了，安全失败，不删）。
//      名称/位置允许变化：relabel 改的是 Name，move 改的是 Location，都是同一个对象，
//      按 id 回退它才是对的。
//   2. 没有 objectId（旧版记录）：只有 name 不足以证明归属（同名别人对象无法区分），
//      返回 UnsafeLegacy，由调用方明确拒绝并说明原因；只有同时带类型和位置指纹的
//      记录才按「类型 + 符号 + 位置（+名称）」唯一匹配，0/>1 都安全失败。
using System;
using System.Collections.Generic;

namespace EplanMcpHost
{
    /// <summary>回退时从页上对象读出来的候选指纹。</summary>
    internal class UndoCandidate
    {
        public string ObjectId;
        public string TypeName;
        public string Name;
        public string Symbol;
        public bool HasLocation;
        public double X;
        public double Y;
    }

    /// <summary>操作日志 undo 里记录的指纹。</summary>
    internal class UndoFingerprint
    {
        public string ObjectId;
        public string TypeName;
        public string Name;
        public string Symbol;
        public bool HasLocation;
        public double X;
        public double Y;
    }

    internal enum UndoLookup
    {
        /// <summary>唯一命中且指纹对得上，可以删。</summary>
        Matched,

        /// <summary>找不到（或对象已被删掉）。</summary>
        NotFound,

        /// <summary>多个候选同时命中，不能挑一个。</summary>
        Ambiguous,

        /// <summary>旧版记录只有名字（缺 objectId / 位置指纹），无法证明归属，拒绝自动回退。</summary>
        UnsafeLegacy,

        /// <summary>id 命中但类型/符号指纹不符（id 可能被复用或记录不属于该对象），拒绝删除。</summary>
        FingerprintMismatch
    }

    internal class UndoLookupResult
    {
        public UndoLookup Kind;
        public int Index = -1;
        public int Count;
    }

    internal static class UndoTarget
    {
        private const double LocationTolerance = 0.05;

        private static string Normalize(string value)
        {
            if (value == null) return null;
            string trimmed = value.Trim();
            return trimmed.Length == 0 ? null : trimmed;
        }

        private static bool SameId(string candidate, string wanted)
        {
            string a = Normalize(candidate);
            string b = Normalize(wanted);
            if (a == null || b == null) return false;
            return string.Equals(a, b, StringComparison.OrdinalIgnoreCase);
        }

        private static bool SameText(string candidate, string wanted)
        {
            return string.Equals(candidate ?? string.Empty, wanted ?? string.Empty, StringComparison.OrdinalIgnoreCase);
        }

        /// <summary>
        /// id 命中后的身份校验：类型和符号名不允许变（变了说明已经不是同一个对象）；
        /// Name / Location 可以变（relabel / move 之后仍然应该能回退插入）。
        /// </summary>
        private static bool IdFingerprintCompatible(UndoCandidate candidate, UndoFingerprint wanted)
        {
            string wantedType = Normalize(wanted.TypeName);
            if (wantedType != null && !SameText(candidate.TypeName, wantedType)) return false;

            string wantedSymbol = Normalize(wanted.Symbol);
            if (wantedSymbol != null && !SameText(candidate.Symbol, wantedSymbol)) return false;

            return true;
        }

        /// <summary>旧记录（没有 objectId）的完整指纹比较：所有记录了的字段都必须对得上。</summary>
        private static bool FullFingerprintMatches(UndoCandidate candidate, UndoFingerprint wanted)
        {
            string wantedType = Normalize(wanted.TypeName);
            if (wantedType == null || !SameText(candidate.TypeName, wantedType)) return false;

            string wantedSymbol = Normalize(wanted.Symbol);
            if (wantedSymbol != null && !SameText(candidate.Symbol, wantedSymbol)) return false;

            string wantedName = Normalize(wanted.Name);
            if (wantedName != null && !SameText(candidate.Name, wantedName)) return false;

            if (!wanted.HasLocation || !candidate.HasLocation) return false;
            if (Math.Abs(candidate.X - wanted.X) > LocationTolerance) return false;
            if (Math.Abs(candidate.Y - wanted.Y) > LocationTolerance) return false;

            return true;
        }

        public static UndoLookupResult Find(IList<UndoCandidate> candidates, UndoFingerprint wanted)
        {
            UndoLookupResult result = new UndoLookupResult();
            if (candidates == null || wanted == null)
            {
                result.Kind = UndoLookup.NotFound;
                return result;
            }

            string wantedId = Normalize(wanted.ObjectId);
            if (wantedId != null)
            {
                List<int> byId = new List<int>();
                for (int i = 0; i < candidates.Count; i++)
                {
                    if (candidates[i] != null && SameId(candidates[i].ObjectId, wantedId)) byId.Add(i);
                }
                if (byId.Count == 0)
                {
                    result.Kind = UndoLookup.NotFound;
                    return result;
                }
                if (byId.Count > 1)
                {
                    result.Kind = UndoLookup.Ambiguous;
                    result.Count = byId.Count;
                    return result;
                }
                if (!IdFingerprintCompatible(candidates[byId[0]], wanted))
                {
                    result.Kind = UndoLookup.FingerprintMismatch;
                    result.Count = 1;
                    return result;
                }
                result.Kind = UndoLookup.Matched;
                result.Index = byId[0];
                result.Count = 1;
                return result;
            }

            // 旧记录：必须有除 name 以外的指纹（类型 + 位置）才尝试匹配。
            bool hasRealFingerprint = Normalize(wanted.TypeName) != null && wanted.HasLocation;
            if (!hasRealFingerprint)
            {
                result.Kind = UndoLookup.UnsafeLegacy;
                return result;
            }

            List<int> byFingerprint = new List<int>();
            for (int i = 0; i < candidates.Count; i++)
            {
                if (candidates[i] != null && FullFingerprintMatches(candidates[i], wanted)) byFingerprint.Add(i);
            }
            if (byFingerprint.Count == 0)
            {
                result.Kind = UndoLookup.NotFound;
                return result;
            }
            if (byFingerprint.Count > 1)
            {
                result.Kind = UndoLookup.Ambiguous;
                result.Count = byFingerprint.Count;
                return result;
            }
            result.Kind = UndoLookup.Matched;
            result.Index = byFingerprint[0];
            result.Count = 1;
            return result;
        }
    }
}
