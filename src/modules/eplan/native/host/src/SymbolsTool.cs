// symbols：查符号库，确认符号名存在再插。
// 模型最容易犯的错就是凭记忆编符号名，这个工具就是为了堵住这个错。
using System;
using System.Collections.Generic;
using Eplan.EplApi.DataModel;
using Eplan.EplApi.DataModel.MasterData;
using EplanMcp;

namespace EplanMcpHost
{
    internal static class SymbolsTool
    {
        public static JsonValue Run(JsonValue args)
        {
            string libraryName = args["library"].AsString("GB_symbol");
            // query 和 filter 都接受：工具描述里写的是 query，
            // 但 EPLAN 用户的习惯说法是 filter（和 pages 一致）。谁给了就用谁。
            string query = args["query"].AsString(null);
            if (string.IsNullOrEmpty(query)) query = args["filter"].AsString(null);
            int limit = args["limit"].AsInt(50);
            if (limit <= 0) limit = 50;

            Project project = Context.Resolve(args["project"].AsString(null));

            JsonValue available = JsonValue.NewArray();
            if (project.SymbolLibraries != null)
            {
                foreach (SymbolLibrary lib in project.SymbolLibraries)
                    available.Add(JsonValue.NewString(lib.Name));
            }

            SymbolLibrary library;
            try
            {
                library = Context.Library(libraryName, args["project"].AsString(null));
            }
            catch (Exception ex)
            {
                throw new HostException("LIBRARY_NOT_FOUND",
                    "打不开符号库「" + libraryName + "」：" + ex.Message,
                    "当前项目可用的符号库: " + Json.Write(available));
            }

            Symbol[] symbols = library.Symbols;
            if (symbols == null) symbols = new Symbol[0];

            List<Symbol> matched = new List<Symbol>();
            foreach (Symbol symbol in symbols)
            {
                if (query != null && query.Length > 0)
                {
                    string name = symbol.Name ?? string.Empty;
                    if (name.IndexOf(query, StringComparison.OrdinalIgnoreCase) < 0) continue;
                }
                matched.Add(symbol);
            }

            matched.Sort(delegate (Symbol a, Symbol b)
            {
                return string.Compare(a.Name, b.Name, StringComparison.OrdinalIgnoreCase);
            });

            JsonValue result = JsonValue.NewObject();
            result.Set("library", libraryName);
            result.Set("availableLibraries", available);
            result.Set("totalSymbols", symbols.Length);
            result.Set("matchedCount", matched.Count);

            // 2026-11-30 session-7ceaeaee：search SPECIAL limit=200 在宿主里跑了 206 秒。慢的不是筛名字
            // （823 个名字 0.3 秒），而是逐个符号读 Type / Variants —— 每个约 1 秒，要从符号文件里加载变体表。
            // run_code 的硬超时是 120 秒：模型永远收不到结果，宿主队列却被占着，并行的其它会话全在排队。
            // 所以命中超过 12 个的页只给名字（筛名字很快，先筛完再决定）；要变体号用 pins，
            // 或者显式传 variants=true。带 filter 只命中几个符号的照旧带变体。
            bool wantVariants = args["variants"].AsBool(false) || matched.Count <= 12;

            JsonValue list = JsonValue.NewArray();
            int emitted = 0;
            foreach (Symbol symbol in matched)
            {
                if (emitted >= limit) break;
                emitted++;
                JsonValue item = JsonValue.NewObject();
                item.Set("name", symbol.Name);
                if (wantVariants)
                {
                    try { item.Set("type", symbol.Type.ToString()); } catch { }
                    JsonValue variants = JsonValue.NewArray();
                    try
                    {
                        if (symbol.Variants != null)
                            foreach (SymbolVariant v in symbol.Variants)
                                variants.Add(JsonValue.NewNumber(v.VariantNr));
                    }
                    catch { }
                    item.Set("variants", variants);
                }
                list.Add(item);
            }
            result.Set("symbols", list);
            result.Set("namesOnly", !wantVariants);
            if (matched.Count > emitted) result.Set("truncated", true);
            return result;
        }
    }
}
