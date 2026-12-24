// 增量改页：移动 / 改名 / 删除单个对象。
//
// 为什么需要它：以前改一个标签或挪一个元件，只能删页重建整页（审计里同一页
// 被重建 6 次、其中三次输出字节级相同）。这三个动作在 API 里都只是一行赋值，
// 但 Location 和 Name 都不是「属性」，所以 props 工具改不了，必须单独做 op。
//
// 选对象：objectId（page_inspect 会返回）> deviceTag（Function.Name）> index
// （AllPlacements 下标，用于没有名字的文字/图形）。三选一，且必须唯一命中。
using System;
using System.Collections.Generic;
using Eplan.EplApi.Base;
using Eplan.EplApi.DataModel;
using EplanMcp;

namespace EplanMcpHost
{
    internal static class PlacementEditTool
    {
        public static JsonValue Move(JsonValue args)
        {
            Page page;
            Placement target;
            Resolve(args, out page, out target);

            JsonValue result = JsonValue.NewObject();
            result.Set("page", page.Name);
            result.Set("type", target.GetType().Name);
            result.Set("from", Context.PointJson(target.Location));
            try { result.Set("objectId", target.ObjectIdentifier.ToString()); } catch { }

            JsonValue at = args["at"];
            JsonValue offset = args["offset"];
            PointD to;
            if (at != null && at.IsArray)
            {
                to = Context.Point(at, "at");
            }
            else if (offset != null && offset.IsArray)
            {
                PointD delta = Context.Point(offset, "offset");
                to = new PointD(target.Location.X + delta.X, target.Location.Y + delta.Y);
            }
            else
            {
                throw new HostException("BAD_ARGUMENT",
                    "要给 at [x, y]（绝对坐标）或 offset [dx, dy]（相对位移）。");
            }
            result.Set("to", Context.PointJson(to));

            bool dryRun = args["dryRun"].AsBool(false);
            result.Set("dryRun", dryRun);
            // C-12：写保护只在真正写入之前（dryRun 不落盘，放行）。
            if (!dryRun) Context.RequireWritable(page.Project);
            if (dryRun)
            {
                result.Set("moved", false);
                return result;
            }

            target.Location = to;
            result.Set("moved", true);
            return result;
        }

        public static JsonValue Relabel(JsonValue args)
        {
            Page page;
            Function function;
            ResolveFunction(args, out page, out function);
            string to = args["to"].AsString(null);
            if (string.IsNullOrEmpty(to))
                throw new HostException("BAD_ARGUMENT", "要给 to（新的设备标识），例如 \"-K2\"。");

            JsonValue result = JsonValue.NewObject();
            result.Set("page", page.Name);
            result.Set("from", function.Name);
            result.Set("to", to);
            try { result.Set("objectId", function.ObjectIdentifier.ToString()); } catch { }

            bool dryRun = args["dryRun"].AsBool(false);
            result.Set("dryRun", dryRun);
            // C-12：写保护只在真正写入之前（dryRun 不落盘，放行）。
            if (!dryRun) Context.RequireWritable(page.Project);
            if (dryRun)
            {
                result.Set("renamed", false);
                return result;
            }

            function.Name = to;
            result.Set("renamed", true);
            // 设备标识的文字是单独的 PropertyPlacement：有些项目里它跟着 Name 变，
            // 有些不会。所以改完必须重新出图确认，这一句写进结果里，别让人猜。
            result.Set("note", "改完请重新出图确认图上的标识文字也跟着变了；没变就用 page_edit action=\"draw_graphics\" 补。");
            return result;
        }

        public static JsonValue Delete(JsonValue args)
        {
            Page page;
            Placement target;
            Resolve(args, out page, out target);

            JsonValue result = JsonValue.NewObject();
            result.Set("page", page.Name);
            result.Set("type", target.GetType().Name);
            result.Set("from", Context.PointJson(target.Location));
            try { result.Set("objectId", target.ObjectIdentifier.ToString()); } catch { }

            bool dryRun = args["dryRun"].AsBool(false);
            result.Set("dryRun", dryRun);
            // C-12：写保护只在真正写入之前（dryRun 不落盘，放行）。
            if (!dryRun) Context.RequireWritable(page.Project);
            if (dryRun)
            {
                result.Set("deleted", false);
                return result;
            }

            target.Remove();
            result.Set("deleted", true);
            return result;
        }

        // ---------------------------------------------------------------
        // 定位
        // ---------------------------------------------------------------

        private static void Resolve(JsonValue args, out Page page, out Placement target)
        {
            JsonValue selector = args["selector"];
            if (selector == null || !selector.IsObject)
                throw new HostException("BAD_ARGUMENT", "缺少 selector（给 objectId / deviceTag / index 之一）。");

            page = Context.FindPage(
                selector["page"].AsString(args["page"].AsString(null)),
                selector["project"].AsString(args["project"].AsString(null)));

            List<Placement> matches = Match(page, selector);
            if (matches.Count == 0)
                throw new HostException("OBJECT_NOT_FOUND",
                    "页「" + page.Name + "」上没找到匹配的对象：" + Json.Write(selector) + "。" +
                    DescribeNearMisses(page, selector) +
                    "先用 page_inspect view=\"list\" 看 rows[].tag（就是页上真实的完整标识），" +
                    "或者 page_inspect format=\"structure\" view=\"summary\" 看 deviceTags。");
            if (matches.Count > 1)
            {
                // 2026-11-30 session-47fbd5bc：只说「请给更具体的 objectId」没用 ——
                // 模型手上的 objectId 就那一个值，重试一次还是同样的报错（实测连撞两次）。
                // 把命中的对象连同各自的 objectId / 坐标一起列出来，模型才有得选。
                string candidates = DescribeCandidates(matches, 8);
                throw new HostException("OBJECT_AMBIGUOUS",
                    "匹配到 " + matches.Count + " 个对象，这次只改一个。" +
                    "把 selector.objectId 换成下面某一个具体值：[" + candidates + "]。");
            }
            target = matches[0];
        }

        /// <summary>
        /// 按 selector 找**唯一一个** Function。
        ///
        /// 2026-12-01：这里原来一命中就 `break`，取的是页上**第一个**匹配项。
        /// 同一页的两个不同结构位置上各有一台 `-K1` 是常见写法（比如现场 A 的
        /// 柜门按钮和现场 B 的柜门按钮在两张结构下画在同一页上），这时
        /// `placement_relabel` 改的是哪一台**取决于页面枚举顺序**——
        /// 同一个请求，枚举顺序一反过来，就从不该动的那台改成该动的那台。
        /// 而 delete/move 走的是 `Resolve`/`Match`，多个命中会报 OBJECT_AMBIGUOUS；
        /// 只有改名这条分支漏了这道检查。改名尤其不能猜：它是**覆盖写**，
        /// 悄悄改错一台就等于把两台的标识弄成一样的。
        ///
        /// 2026-12-18（C-17.2）：补上 index。语义和 Match() 完全一致 ——
        /// page.AllPlacements 的 0 基下标；ObjectIdentifier/deviceTag 都拿不到时，
        /// 模型还能用 page_inspect view="list" 的 rows[].i 指到对象。
        /// </summary>
        private static void ResolveFunction(JsonValue args, out Page page, out Function function)
        {
            JsonValue selector = args["selector"];
            if (selector == null || !selector.IsObject)
                throw new HostException("BAD_ARGUMENT", "缺少 selector（给 objectId / deviceTag / index 之一）。");

            page = Context.FindPage(
                selector["page"].AsString(args["page"].AsString(null)),
                selector["project"].AsString(args["project"].AsString(null)));

            string objectId = selector["objectId"].AsString(null);
            string deviceTag = selector["deviceTag"].AsString(null);
            int index = selector["index"].AsInt(-1);

            // objectId 是精确值，命中多个说明页上真有两个同 id 的对象——那不是歧义，
            // 是数据坏了，取第一个没有意义。只有按 deviceTag 的宽松比较才会一命中一大片。
            List<Function> matches = new List<Function>();
            if (index >= 0)
            {
                Placement[] allPlacements = page.AllPlacements;
                if (allPlacements == null || index >= allPlacements.Length)
                    throw new HostException("OBJECT_NOT_FOUND",
                        "index " + index + " 越界：这一页只有 " +
                        (allPlacements == null ? 0 : allPlacements.Length) + " 个放置对象。");
                Placement picked = allPlacements[index];
                Function indexedFunction = picked as Function;
                if (indexedFunction == null)
                    throw new HostException("OBJECT_NOT_FUNCTION",
                        "index " + index + " 指向的是 " + picked.GetType().Name +
                        "，不是 Function；relabel 只能改带设备标识的 Function，请改用 objectId / deviceTag。");
                matches.Add(indexedFunction);
            }
            else
            {
                Function[] functions = page.Functions;
                if (functions != null)
                {
                    foreach (Function candidate in functions)
                    {
                        if (!string.IsNullOrEmpty(objectId))
                        {
                            try
                            {
                                if (string.Equals(candidate.ObjectIdentifier.ToString(), objectId, StringComparison.OrdinalIgnoreCase))
                                    matches.Add(candidate);
                            }
                            catch { }
                        }
                        else if (!string.IsNullOrEmpty(deviceTag) &&
                                 TagMatches(candidate.Name, deviceTag))
                        {
                            matches.Add(candidate);
                        }
                    }
                }
            }

            if (matches.Count == 0)
                throw new HostException("OBJECT_NOT_FOUND",
                    "页「" + page.Name + "」上没有设备标识为「" + (deviceTag ?? objectId) + "」的 Function。" +
                    DescribeNearMisses(page, selector) +
                    "先 page_inspect view=\"list\" 看 rows[].tag 里的真实标识（连接点形如 \"=+-U16:I0.0\"）。");

            SelectMatch.Verdict verdict = SelectMatch.Of(matches.Count);
            if (verdict == SelectMatch.Verdict.Ambiguous)
            {
                // 和 Resolve 一样：光说「给更具体的 objectId」没用，模型手里那一个值
                // 重试一次还是同样的报错。把命中的全列出来，它才有得选。
                // 候选里带**完整标识**：短名相同、结构位置不同才是这种情况的关键，
                // 只给 objectId 的话人在外面看不出这两台到底哪里不一样。
                string candidates = SelectMatch.Explain(DescribeFunctionNames(matches), 8);
                throw new HostException("OBJECT_AMBIGUOUS",
                    "设备标识「" + deviceTag + "」在这一页上匹配到 " + matches.Count + " 个 Function，" +
                    "这次只改一个。把 selector.objectId 换成下面某一个具体值：[" + candidates + "]。");
            }
            function = SelectMatch.Single(matches);
            if (function == null)
                throw new HostException("OBJECT_NOT_FOUND",
                    "页「" + page.Name + "」上没找到唯一的设备标识为「" + (deviceTag ?? objectId) + "」的 Function。");
        }

        /// <summary>
        /// 命中函数的完整标识，按**固定顺序**排好再报。
        ///
        /// 排序不是洁癖：报错文本会进模型上下文，同一次请求两次跑出两种顺序，
        /// 只会让人以为是两个不同的问题。按字符串序排，和 EPLAN 怎么枚举无关。
        /// </summary>
        private static List<string> DescribeFunctionNames(List<Function> matches)
        {
            List<string> names = new List<string>();
            foreach (Function match in matches)
            {
                string name = null;
                try { name = match.Name; } catch { }
                names.Add(name ?? "?");
            }
            names.Sort(StringComparer.Ordinal);
            return names;
        }

        /// <summary>
        /// 把多个命中对象摊成一行：类型 + objectId + 坐标。
        /// 用于 OBJECT_AMBIGUOUS —— 光说「给更具体的 objectId」，模型手里没有别的 id 可给。
        /// </summary>
        private static string DescribeCandidates(List<Placement> matches, int limit)
        {
            System.Text.StringBuilder text = new System.Text.StringBuilder();
            int shown = 0;
            foreach (Placement match in matches)
            {
                if (shown >= limit) break;
                if (shown > 0) text.Append("; ");
                text.Append(match.GetType().Name);
                try { text.Append(" id=").Append(match.ObjectIdentifier.ToString()); } catch { }
                try
                {
                    text.Append(" @(")
                        .Append(Math.Round(match.Location.X, 2))
                        .Append(',')
                        .Append(Math.Round(match.Location.Y, 2))
                        .Append(')');
                }
                catch { }
                shown++;
            }
            if (matches.Count > shown) text.Append("; …还有 ").Append(matches.Count - shown).Append(" 个");
            return text.ToString();
        }

        /// <summary>
        /// 设备标识的宽松比较，实现见 TagMatch.cs（单独一个文件，能脱离 EPLAN 单独测）。
        /// </summary>
        private static bool TagMatches(string full, string wanted)
        {
            return TagMatch.Matches(full, wanted);
        }

        /// <summary>
        /// 找不到时给几个「长得像的」真实标识。
        ///
        /// 只说「没找到」等于让模型继续猜；28 次空转里模型试过 -U16 / -S5 / -K1 各种写法，
        /// 每次都要一个模型回合。把它写的那个名字在页上做子串比对，能捞到的都列出来。
        /// </summary>
        private static string DescribeNearMisses(Page page, JsonValue selector)
        {
            string wanted = selector["deviceTag"].AsString(null);
            if (string.IsNullOrEmpty(wanted)) return string.Empty;

            Placement[] all = page.AllPlacements;
            if (all == null) return string.Empty;

            string bare = wanted.TrimStart('=', '+');
            System.Text.StringBuilder text = new System.Text.StringBuilder();
            int shown = 0;
            foreach (Placement placement in all)
            {
                Function function = placement as Function;
                if (function == null) continue;
                string name = null;
                try { name = function.Name; } catch { }
                if (string.IsNullOrEmpty(name)) continue;

                bool similar =
                    name.IndexOf(bare, StringComparison.OrdinalIgnoreCase) >= 0 ||
                    bare.IndexOf(name.TrimStart('=', '+'), StringComparison.OrdinalIgnoreCase) >= 0;
                if (!similar) continue;

                if (shown == 0) text.Append("页上这些标识长得像，挑一个原样用：");
                if (shown >= 8) { text.Append("…"); break; }
                text.Append(" 「").Append(name).Append("」");
                shown++;
            }
            if (shown > 0) text.Append("。");
            return text.ToString();
        }

        private static List<Placement> Match(Page page, JsonValue selector)
        {
            string objectId = selector["objectId"].AsString(null);
            string deviceTag = selector["deviceTag"].AsString(null);
            int index = selector["index"].AsInt(-1);

            Placement[] all = page.AllPlacements;
            List<Placement> matches = new List<Placement>();

            if (index >= 0)
            {
                if (all == null || index >= all.Length)
                    throw new HostException("OBJECT_NOT_FOUND",
                        "index " + index + " 越界：这一页只有 " + (all == null ? 0 : all.Length) + " 个放置对象。");
                matches.Add(all[index]);
                return matches;
            }

            if (all == null) return matches;

            foreach (Placement placement in all)
            {
                if (!string.IsNullOrEmpty(objectId))
                {
                    try
                    {
                        if (string.Equals(placement.ObjectIdentifier.ToString(), objectId, StringComparison.OrdinalIgnoreCase))
                            matches.Add(placement);
                    }
                    catch { }
                    continue;
                }

                Function function = placement as Function;
                if (function != null && !string.IsNullOrEmpty(deviceTag) &&
                    TagMatches(function.Name, deviceTag))
                {
                    matches.Add(placement);
                }
            }
            return matches;
        }
    }
}
