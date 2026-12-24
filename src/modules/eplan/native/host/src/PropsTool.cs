// props：读写对象属性。
//
// 属性访问有两条路：
//   1. Properties.Function.FUNC_XXX 这类静态字段 → 强类型、IDE 可补全，但名字写死；
//   2. UniversalPropertyList 的字符串索引器 → 可以传 EPLAN 的标识名（如 "FUNC_COMMENT"）。
// 这里优先用 1（可靠），失败后退到 2。
//
// 定位（C-2 修复）：selector 支持 {page, project, objectId, index, deviceTag}。
//   * 出现 objectId / index / deviceTag 任一 → 只选对象，绝不把 Page/Project 当目标；
//   * 只有显式 page / project、没有对象选择器 → 才返回 Page / Project；
//   * 判据在 PropsSelector.cs（纯逻辑、可离线测试）；这里只做 EPLAN 数据映射与属性读写。
using System;
using System.Collections.Generic;
using System.Reflection;
using Eplan.EplApi.DataModel;
using EplanMcp;

namespace EplanMcpHost
{
    internal static class PropsTool
    {
        private static readonly string[] KnownLists = new string[]
        {
            "Eplan.EplApi.DataModel.Properties+Function",
            "Eplan.EplApi.DataModel.Properties+FunctionBase",
            "Eplan.EplApi.DataModel.Properties+Placement",
            "Eplan.EplApi.DataModel.Properties+StorableObject",
            "Eplan.EplApi.DataModel.Properties+Page",
            "Eplan.EplApi.DataModel.Properties+Project"
        };

        public static JsonValue Run(JsonValue args)
        {
            JsonValue selector = args["selector"];
            if (selector == null || !selector.IsObject)
                throw new HostException("BAD_ARGUMENT",
                    "缺少 selector（给 objectId / index / deviceTag 选对象，或显式给 page / project）。");

            bool dryRun = args["dryRun"].AsBool(false);
            JsonValue get = args["get"];
            JsonValue set = args["set"];

            List<ObjectInfo> targets = Resolve(selector);
            if (targets.Count == 0)
                throw new HostException("OBJECT_NOT_FOUND",
                    "没有找到匹配的对象：selector = " + Json.Write(selector));

            // C-12：只读保护只落在写路径。get-only、以及带 set 的 dryRun 都允许读只读项目；
            // 真正要写（有 set 且非 dryRun）时，先对每个目标的项目确认可写，避免写一半才报错。
            bool willWrite = set != null && set.IsObject && set.Count > 0 && !dryRun;
            if (willWrite)
            {
                foreach (ObjectInfo info in targets) Context.RequireWritable(info.Project);
            }

            JsonValue result = JsonValue.NewObject();
            result.Set("matched", targets.Count);
            result.Set("dryRun", dryRun);

            JsonValue rows = JsonValue.NewArray();
            foreach (ObjectInfo info in targets)
            {
                JsonValue row = JsonValue.NewObject();
                row.Set("kind", info.Kind);
                row.Set("type", info.TypeName);
                if (info.Name != null) row.Set("name", info.Name);
                if (info.Page != null) row.Set("page", info.Page);
                // 让调用方回读时能核对到底改的是哪个对象（C-2 的验收点之一）。
                if (info.ObjectId != null) row.Set("objectId", info.ObjectId);

                if (get != null && get.IsArray && get.Count > 0)
                {
                    JsonValue values = JsonValue.NewObject();
                    for (int i = 0; i < get.Count; i++)
                    {
                        string key = get[i].AsString(null);
                        if (string.IsNullOrEmpty(key)) continue;
                        values.Set(key, ReadProperty(info, key));
                    }
                    row.Set("values", values);
                }

                if (set != null && set.IsObject)
                {
                    JsonValue applied = JsonValue.NewArray();
                    JsonValue failed = JsonValue.NewArray();
                    foreach (string key in set.Keys)
                    {
                        string value = set[key].AsString(null);
                        if (dryRun)
                        {
                            applied.Add(JsonValue.NewString(key + " = " + value + "（未写入，dryRun）"));
                            continue;
                        }
                        try
                        {
                            WriteProperty(info, key, value);
                            applied.Add(JsonValue.NewString(key));
                        }
                        catch (Exception ex)
                        {
                            failed.Add(JsonValue.NewString(key + "：" + ex.Message));
                        }
                    }
                    row.Set("applied", applied);
                    if (failed.Count > 0) row.Set("failed", failed);
                }

                rows.Add(row);
            }

            result.Set("objects", rows);
            return result;
        }

        // ---------------------------------------------------------------
        // 定位对象
        // ---------------------------------------------------------------

        private class ObjectInfo
        {
            public string Kind;          // page / function / placement / project
            public string TypeName;
            public string Name;
            public string Page;
            public string ObjectId;
            public object Target;
            public Project Project;
        }

        /// <summary>
        /// 把 selector 解析成恰好一个目标。
        ///
        /// 规则（见 PropsSelector.cs 顶部）：
        ///   - 对象选择器 objectId / index / deviceTag 任一出现 → 只查对象，0 命中或歧义直接报错；
        ///   - 没有对象选择器时，显式 page 才给 Page、显式 project 才给 Project，否则 BAD_ARGUMENT；
        ///   - 给了 page 就把搜索范围限定在这一页；没给 page 就在项目所有页里找，
        ///     objectId 跨页精确匹配、deviceTag 跨页必须唯一。
        /// 优先级：objectId > index > deviceTag；同时给多个时做一致性校验。
        /// </summary>
        private static List<ObjectInfo> Resolve(JsonValue selector)
        {
            List<ObjectInfo> found = new List<ObjectInfo>();

            // selector 里可以带 project，和顶层参数同义；写操作要能指定目标项目。
            string projectName = PropsSelector.Normalize(selector["project"].AsString(null));
            string pageName = PropsSelector.Normalize(selector["page"].AsString(null));
            string deviceTag = PropsSelector.Normalize(selector["deviceTag"].AsString(null));
            string objectId = PropsSelector.Normalize(selector["objectId"].AsString(null));

            // index 的 0 是合法值，所以不能拿 AsInt 的 -1 当「没给」。
            int index = -1;
            JsonValue indexRaw = selector["index"];
            if (indexRaw != null && indexRaw.Kind != JsonKind.Null)
            {
                double indexNumber = indexRaw.AsDouble(double.NaN);
                if (double.IsNaN(indexNumber) || indexNumber < 0 || indexNumber != Math.Floor(indexNumber) ||
                    indexNumber > int.MaxValue)
                {
                    throw new HostException("BAD_ARGUMENT",
                        "selector.index 必须是非负整数（page.AllPlacements 的 0 基下标），收到：" + Json.Write(indexRaw));
                }
                index = (int)indexNumber;
            }
            bool hasIndex = index >= 0;

            bool objectSelector = PropsSelector.IsObjectSelector(objectId, deviceTag, hasIndex);
            if (!objectSelector)
            {
                // 只有显式页 / 项目选择才返回它们。
                if (pageName != null)
                {
                    Page page = Context.FindPage(pageName, projectName);
                    found.Add(PageInfo(page));
                    return found;
                }
                if (projectName != null)
                {
                    Project projectTarget = Context.Resolve(projectName);
                    found.Add(ProjectInfo(projectTarget));
                    return found;
                }
                throw new HostException("BAD_ARGUMENT",
                    "selector 没有定位条件：给 objectId / index / deviceTag 选对象，或显式给 page / project。");
            }

            // 选对象：page 只是搜索范围，不是目标。
            Page scopedPage = null;
            Project project;
            if (pageName != null)
            {
                scopedPage = Context.FindPage(pageName, projectName);
                project = scopedPage.Project;
            }
            else
            {
                project = Context.Resolve(projectName);
            }

            List<object> targets = new List<object>();
            List<PropsCandidate> candidates = new List<PropsCandidate>();
            if (scopedPage != null)
            {
                AddCandidates(scopedPage, targets, candidates);
            }
            else
            {
                Page[] pages = project.Pages;
                if (pages != null)
                {
                    foreach (Page page in pages) AddCandidates(page, targets, candidates);
                }
            }

            string scope = scopedPage != null
                ? "页「" + scopedPage.Name + "」上"
                : "项目「" + project.ProjectName + "」的已打开页里";

            int selected = -1;

            if (objectId != null)
            {
                List<int> ids = PropsSelector.MatchObjectId(candidates, objectId);
                if (ids.Count == 0)
                {
                    throw new HostException("OBJECT_NOT_FOUND",
                        scope + "没有 objectId 为「" + objectId + "」的对象。objectId 要用 page_inspect view=\"list\" 返回的 rows[].id；" +
                        "如果对象在别的页，请把 selector.page 改成那一页或去掉。");
                }
                if (ids.Count > 1)
                {
                    throw new HostException("OBJECT_AMBIGUOUS",
                        scope + "匹配到 " + ids.Count + " 个 objectId 相同的对象（数据可能损坏，不能猜一个）：" +
                        PropsSelector.Describe(candidates, ids, 8));
                }
                selected = ids[0];

                // 同时给了 deviceTag / index 时做一致性校验：避免 objectId 与 deviceTag 一新一旧时，
                // 静默按其中一个执行、改到调用方没预期的对象。
                if (deviceTag != null && !TagMatch.Matches(candidates[selected].Name, deviceTag))
                {
                    throw new HostException("OBJECT_NOT_FOUND",
                        "selector 自相矛盾：objectId「" + objectId + "」对应的对象标识是「" +
                        (candidates[selected].Name ?? "(无)") + "」，和 deviceTag「" + deviceTag + "」不一致。" +
                        "去掉其中一个，或先用 page_inspect 核对当前值。");
                }
                if (hasIndex && index != selected)
                {
                    throw new HostException("OBJECT_NOT_FOUND",
                        "selector 自相矛盾：objectId「" + objectId + "」在候选列表的第 " + selected +
                        " 位，不是你给的 index " + index + "。去掉其中一个再试。");
                }
            }
            else if (hasIndex)
            {
                if (scopedPage == null)
                {
                    throw new HostException("BAD_ARGUMENT",
                        "selector.index 是页内 page.AllPlacements 的 0 基下标，必须同时给 page（或把 page 放在顶层）。");
                }
                if (!PropsSelector.IndexInRange(index, candidates.Count))
                {
                    throw new HostException("OBJECT_NOT_FOUND",
                        "index " + index + " 越界：页「" + scopedPage.Name + "」只有 " + candidates.Count +
                        " 个放置对象（合法下标 0.." + (candidates.Count - 1) + "）。");
                }
                if (deviceTag != null && !TagMatch.Matches(candidates[index].Name, deviceTag))
                {
                    throw new HostException("OBJECT_NOT_FOUND",
                        "selector 自相矛盾：index " + index + " 指向的对象标识是「" +
                        (candidates[index].Name ?? "(无)") + "」，和 deviceTag「" + deviceTag + "」不一致。");
                }
                selected = index;
            }
            else
            {
                List<int> hits = PropsSelector.MatchDeviceTag(candidates, deviceTag);
                if (hits.Count == 0)
                {
                    throw new HostException("OBJECT_NOT_FOUND",
                        scope + "没有 deviceTag 匹配「" + deviceTag + "」的 Function。先用 page_inspect view=\"list\" 看 rows[].tag 里的真实标识；" +
                        "匹配允许省略结构代号前缀（如 =+-U16 可用 -U16），但不会跨页猜或退到 Page。");
                }
                if (hits.Count > 1)
                {
                    throw new HostException("OBJECT_AMBIGUOUS",
                        scope + "匹配到 " + hits.Count + " 个 deviceTag 为「" + deviceTag + "」的对象，这次只改一个。" +
                        "请在 selector 里加 page（限定一页），或把 selector.objectId 换成下面某一个具体值：[" +
                        PropsSelector.Describe(candidates, hits, 8) + "]。");
                }
                selected = hits[0];
            }

            object target = targets[selected];
            PropsCandidate chosen = candidates[selected];
            ObjectInfo info = new ObjectInfo();
            info.Kind = (target is Function) ? "function" : "placement";
            info.TypeName = target.GetType().Name;
            info.Name = chosen.Name;
            info.Page = chosen.Page;
            info.ObjectId = chosen.ObjectId;
            info.Target = target;
            info.Project = project;
            found.Add(info);
            return found;
        }

        private static void AddCandidates(Page page, List<object> targets, List<PropsCandidate> candidates)
        {
            Placement[] all = page.AllPlacements;
            if (all == null) return;
            foreach (Placement placement in all)
            {
                PropsCandidate candidate = new PropsCandidate();
                candidate.Page = page.Name;
                candidate.TypeName = placement.GetType().Name;
                try { candidate.ObjectId = placement.ObjectIdentifier.ToString(); } catch { }
                Function function = placement as Function;
                if (function != null)
                {
                    try { candidate.Name = function.Name; } catch { }
                }
                candidates.Add(candidate);
                targets.Add(placement);
            }
        }

        private static ObjectInfo PageInfo(Page page)
        {
            ObjectInfo info = new ObjectInfo();
            info.Kind = "page";
            info.TypeName = page.GetType().Name;
            info.Name = page.Name;
            info.Page = page.Name;
            info.Target = page;
            info.Project = page.Project;
            return info;
        }

        private static ObjectInfo ProjectInfo(Project project)
        {
            ObjectInfo info = new ObjectInfo();
            info.Kind = "project";
            info.TypeName = project.GetType().Name;
            info.Name = project.ProjectName;
            info.Target = project;
            info.Project = project;
            return info;
        }

        // ---------------------------------------------------------------
        // 属性读写
        // ---------------------------------------------------------------

        private static JsonValue ReadProperty(ObjectInfo info, string key)
        {
            UniversalPropertyList list = PropertyListOf(info);
            if (list == null) return JsonValue.NewString("(该对象没有属性表)");

            try
            {
                object anyId = ResolvePropertyId(info, key);
                if (anyId != null)
                {
                    PropertyValue value = list[(AnyPropertyId)anyId];
                    if (value == null || value.IsEmpty) return JsonValue.NewNull();
                    return JsonValue.NewString(value.ToString());
                }
                PropertyValue byName = list[key];
                if (byName == null || byName.IsEmpty) return JsonValue.NewNull();
                return JsonValue.NewString(byName.ToString());
            }
            catch (Exception ex)
            {
                return JsonValue.NewString("(读取失败: " + ex.Message + ")");
            }
        }

        private static void WriteProperty(ObjectInfo info, string key, string value)
        {
            UniversalPropertyList list = PropertyListOf(info);
            if (list == null) throw new HostException("NOT_WRITABLE", "该对象没有属性表。");

            object anyId = ResolvePropertyId(info, key);
            if (anyId != null)
            {
                list[(AnyPropertyId)anyId] = value;
                return;
            }
            list[key] = value;
        }

        private static UniversalPropertyList PropertyListOf(ObjectInfo info)
        {
            if (info.Kind == "page") return ((Page)info.Target).Properties;
            if (info.Kind == "project") return ((Project)info.Target).Properties;
            // 不带名字的图形/文字也是 Placement，有 PlacementPropertyList：
            // index 选中的对象以前返回「该对象没有属性表」，现在走它自己的属性表。
            FunctionBase function = info.Target as FunctionBase;
            if (function != null) return function.Properties;
            Placement placement = info.Target as Placement;
            if (placement != null) return placement.Properties;
            return null;
        }

        /// <summary>
        /// 把 "FUNC_COMMENT" 这样的名字解析成 AnyPropertyId。
        /// EPLAN 的静态属性（Properties.Function.FUNC_COMMENT）本身就是 AnyPropertyId 的子类，
        /// 反射取它们的值即可。
        /// </summary>
        private static object ResolvePropertyId(ObjectInfo info, string key)
        {
            Assembly assembly = typeof(Properties).Assembly;
            foreach (string typeName in KnownLists)
            {
                Type type = assembly.GetType(typeName);
                if (type == null) continue;
                PropertyInfo property = type.GetProperty(key, BindingFlags.Public | BindingFlags.Static);
                if (property == null) continue;
                object value = property.GetValue(null, null);
                if (value is AnyPropertyId) return value;
            }
            return null;
        }
    }
}
