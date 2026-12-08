/**
 * 把一份 STEP 导入正在运行的 SolidWorks，读回装配树，可选存成原生 .sldasm。
 *
 * 这是「草稿 → SW 装配体」最后一公里的工具。判据不是「看起来对」，而是
 * IModelDoc2::GetBodies2(swSolidBody) ：面片文件读进来是「图形实体」，数到 0；
 * 真 BREP 读进来每一件都是实体，数到 ≥1。
 *
 * 用法（.NET Framework 的 csc，C# 5 语法）：
 *   csc /nologo /target:exe /out:swimport.exe tools\swimport.cs
 *   swimport.exe --list                         # 只看 ROT 里有哪几个 SW 实例，不连
 *   swimport.exe --docs                         # 顺带列出它打开的文档（只读）
 *   swimport.exe <file.step>                    # 导入 → 读回 → 关掉不保存
 *   swimport.exe <file.step> --saveas <dir>     # 存成原生 .sldasm（零件落在同目录）
 *   swimport.exe <file.step> --saveas <x.sldasm>
 *   swimport.exe <file.step> --saveas <dir> --save-strategy A|B|C   # 只试一条存盘路
 *   swimport.exe <file.step> --keep             # 导完不关（给人看）
 *   swimport.exe <file.step> --pid 21388        # 多个实例时指定哪一个；不给就要求只有一个
 *   swimport.exe --cleanup <标题片段> [--cleanup ...]   # 只关标题含片段的文档（收拾残留）
 *   swimport.exe --quit --pid <pid>             # 让脚本自己起的那个实例退出（必须点名 pid）
 *
 * 退出码：0 通过 · 2 没连上 SW · 3 打不开 · 4 空壳（装配树在、几何没有）· 5 存盘失败
 * 最后会打一行 `SUMMARY: components=… withBodies=… bodies=… method=… saved=… sldasm=…` 给调用方读。
 *
 * 这一路踩过的坑，别再踩：
 *   1. 连接只走 IDispatch（InvokeMember）。PowerShell（5.1 和 7 都一样）拿到 RCW 后
 *      会向 SW 要 ITypeInfo（GetTypeInfo），本机回 TYPE_E_ELEMENTNOTFOUND，
 *      看起来像「SW 不支持 COM」，其实只是宿主在要类型信息。
 *   2. 打开 STEP 不能用 OpenDoc6：它把文件当 SOLIDWORKS 文档解析，静默模式下
 *      立刻回 doc=null + 0x200000（swFileRequiresRepairError），跟文件内容无关。
 *      正确入口是 LoadFile4（3D Interconnect）：ArgString=""，ImportData=GetImportFileData(path)。
 *   3. LoadFile4 的 Errors、SaveAs4 的 Errors/Warnings 是 Int32* 出参，必须用 ParameterModifier 标 byref。
 *   4. OpenDoc6 的 options 只用 1（静默）。实测 options=0 会让 SW 直接崩（RPC 服务器不可用）。
 *   5. 多个 SW 实例时绝不「跟着前台走」：没给 --pid 就拒绝，列出 pid 让人选。
 *   6. 只关自己打开的文档；绝不 ExitApp、绝不杀进程——SW 的生命周期归用户。
 *      被开着的装配体引用着的文档关不掉，要先关引用它的那一个（Cleanup 会自己找顺序）。
 */

using System;
using System.Collections.Generic;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;

class SwImport
{
    static string FirstLine(string text)
    {
        if (text == null) return "";
        int cut = text.IndexOf('\n');
        return cut < 0 ? text : text.Substring(0, cut);
    }

    static object Call(object target, string name, params object[] args)
    {
        if (target == null) return null;
        try
        {
            return target.GetType().InvokeMember(
                name, BindingFlags.InvokeMethod | BindingFlags.GetProperty,
                null, target, args);
        }
        catch (Exception ex)
        {
            Exception inner = ex.InnerException != null ? ex.InnerException : ex;
            Console.WriteLine("  !! " + name + " -> " + FirstLine(inner.Message));
            return null;
        }
    }

    static int Int(object value)
    {
        try { return Convert.ToInt32(value); } catch { return 0; }
    }

    /** 不打印失败：用于「问了也没有」是正常情况的调用（装配体没有 GetBodies2）。 */
    static object CallQuiet(object target, string name, params object[] args)
    {
        if (target == null) return null;
        try
        {
            return target.GetType().InvokeMember(
                name, BindingFlags.InvokeMethod | BindingFlags.GetProperty,
                null, target, args);
        }
        catch { return null; }
    }

    static int LengthOf(object arrayLike)
    {
        Array array = arrayLike as Array;
        return array == null ? -1 : array.Length;
    }

    [DllImport("ole32.dll")]
    static extern int GetRunningObjectTable(int reserved, out IRunningObjectTable prot);

    [DllImport("ole32.dll")]
    static extern int CreateBindCtx(int reserved, out IBindCtx ppbc);

    sealed class Instance
    {
        public int Pid;
        public string Moniker;
        public object App;
        public string Rev;
    }

    /** ROT 里所有 SW 实例。只枚举、绑定、问一句 GetProcessID，别的什么都不做。 */
    static List<Instance> Instances()
    {
        List<Instance> found = new List<Instance>();
        IRunningObjectTable rot;
        if (GetRunningObjectTable(0, out rot) != 0 || rot == null) return found;
        IEnumMoniker en;
        rot.EnumRunning(out en);
        if (en == null) return found;
        IBindCtx ctx;
        CreateBindCtx(0, out ctx);
        IMoniker[] m = new IMoniker[1];
        while (en.Next(1, m, IntPtr.Zero) == 0)
        {
            if (m[0] == null) continue;
            string name;
            try { m[0].GetDisplayName(ctx, null, out name); }
            catch { continue; }
            if (string.IsNullOrEmpty(name)) continue;
            string t = name.TrimStart('!');
            bool looksLikeSw = t.StartsWith("SolidWorks_PID_", StringComparison.OrdinalIgnoreCase)
                || t.StartsWith("{666AAEE2-7A21-40FC-B768-2078840A88C3}", StringComparison.OrdinalIgnoreCase);
            if (!looksLikeSw) continue;
            object o;
            try { if (rot.GetObject(m[0], out o) != 0 || o == null) continue; }
            catch { continue; }
            // 同一个实例会在 ROT 里出现两次（!{clsid} 和 SolidWorks_PID_n），按 pid 去重。
            int pid = 0;
            if (t.StartsWith("SolidWorks_PID_", StringComparison.OrdinalIgnoreCase))
                int.TryParse(t.Substring(15), out pid);
            if (pid <= 0) pid = Int(Call(o, "GetProcessID"));
            if (found.Exists((x) => x.Pid == pid)) continue;
            Instance inst = new Instance();
            inst.Pid = pid;
            inst.Moniker = name;
            inst.App = o;
            inst.Rev = Convert.ToString(Call(o, "RevisionNumber"));
            found.Add(inst);
        }
        return found;
    }

    static Instance Attach(int wanted)
    {
        List<Instance> all = Instances();
        if (wanted > 0)
        {
            Instance hit = all.Find((x) => x.Pid == wanted);
            if (hit == null)
            {
                Console.WriteLine("ROT 里没有 pid " + wanted + " 的 SOLIDWORKS 实例。" + Describe(all));
                return null;
            }
            return hit;
        }
        if (all.Count == 1) return all[0];
        if (all.Count > 1)
        {
            Console.WriteLine("开着 " + all.Count + " 个 SOLIDWORKS 实例，不猜是哪一个——用 --pid 指定。" + Describe(all));
            return null;
        }
        // ROT 一个都没列出来：最后试一次 GetActiveObject（它走 ProgID，本机解析会失败）。
        try
        {
            object o = Marshal.GetActiveObject("SldWorks.Application");
            if (o != null)
            {
                Instance inst = new Instance();
                inst.App = o;
                inst.Moniker = "(GetActiveObject)";
                inst.Pid = Int(Call(o, "GetProcessID"));
                inst.Rev = Convert.ToString(Call(o, "RevisionNumber"));
                return inst;
            }
        }
        catch (Exception ex) { Console.WriteLine("  GetActiveObject: " + FirstLine(ex.Message)); }
        Console.WriteLine("没有正在运行的 SOLIDWORKS。请先打开一个实例再重试（本工具不启动 SOLIDWORKS）。");
        return null;
    }

    static string Describe(List<Instance> all)
    {
        if (all.Count == 0) return " ROT 里现在没有 SOLIDWORKS 实例。";
        string s = " 现有实例：";
        foreach (Instance i in all) s += " pid " + i.Pid + " (" + i.Rev + ", " + i.Moniker + ")";
        return s;
    }

    static HashSet<string> OpenTitles(object sw)
    {
        HashSet<string> titles = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        object docs = Call(sw, "GetDocuments");
        Array array = docs as Array;
        if (array == null) return titles;
        foreach (object d in array)
        {
            string t = Convert.ToString(Call(d, "GetTitle"));
            if (!string.IsNullOrEmpty(t)) titles.Add(t);
        }
        return titles;
    }

    /** OpenDoc6 的正确调法：Errors / Warnings 是 Int32* 出参，必须标 byref。 */
    static object OpenSilent(object sw, string path, int type, out int errors)
    {
        errors = 0;
        object[] args = new object[] { path, type, 1, "", 0, 0 };
        ParameterModifier mod = new ParameterModifier(6);
        mod[4] = true;
        mod[5] = true;
        try
        {
            object doc = sw.GetType().InvokeMember(
                "OpenDoc6", BindingFlags.InvokeMethod, null, sw, args,
                new ParameterModifier[] { mod }, null, null);
            int warnings = 0;
            try { errors = Convert.ToInt32(args[4]); } catch { }
            try { warnings = Convert.ToInt32(args[5]); } catch { }
            Console.WriteLine("  OpenDoc6(type=" + type + ") errors=0x" + errors.ToString("X")
                + " warnings=0x" + warnings.ToString("X")
                + " doc=" + (doc == null ? "null" : "ok"));
            return doc;
        }
        catch (Exception ex)
        {
            Exception inner = ex.InnerException != null ? ex.InnerException : ex;
            Console.WriteLine("  OpenDoc6(type=" + type + ") threw: " + FirstLine(inner.Message));
            return null;
        }
    }

    /**
     * LoadFile4：第三方 CAD 文件的正式入口（3D Interconnect）。OpenDoc6 对 STEP 只会
     * 把它当 SOLIDWORKS 文档去解析，静默模式下立刻回 doc=null + 0x200000
     * （swFileRequiresRepairError），跟文件内容无关。
     *   mode "load"  → ArgString=""，ImportData=IImportStepData（3D Interconnect 开着时的写法）
     *   mode "loadr" → ArgString="r"，ImportData=null（3D Interconnect 关着时的写法）
     */
    static object LoadFile(object sw, string path, string mode, out int errors)
    {
        errors = 0;
        try
        {
            object importData = null;
            string arg = "r";
            if (mode == "load")
            {
                arg = "";
                importData = Call(sw, "GetImportFileData", path);
            }
            object[] args = new object[] { path, arg, importData, 0 };
            ParameterModifier mod = new ParameterModifier(4);
            mod[3] = true;
            object doc = sw.GetType().InvokeMember(
                "LoadFile4", BindingFlags.InvokeMethod, null, sw, args,
                new ParameterModifier[] { mod }, null, null);
            try { errors = Convert.ToInt32(args[3]); } catch { }
            Console.WriteLine("  LoadFile4(" + mode + ") errors=0x" + errors.ToString("X")
                + " doc=" + (doc == null ? "null" : "ok"));
            return doc;
        }
        catch (Exception ex)
        {
            Exception inner = ex.InnerException != null ? ex.InnerException : ex;
            Console.WriteLine("  LoadFile4(" + mode + ") threw: " + FirstLine(inner.Message));
            return null;
        }
    }

    sealed class Tally
    {
        public int Components;
        public int WithBodies;
        public int TotalBodies;
        public int Suppressed;
        public int Named;
        public string FirstNames = "";
    }

    static Tally Report(object doc)
    {
        Tally t = new Tally();
        string title = Convert.ToString(Call(doc, "GetTitle"));
        Console.WriteLine("title: " + title);
        Console.WriteLine("type : " + Call(doc, "GetType") + "  (1=零件 2=装配 3=工程图)");
        object components = Call(doc, "GetComponents", false);
        Array array = components as Array;
        if (array != null && array.Length > 0)
        {
            // 装配体：逐个构件数实体。
        }
        else
        {
            // 单件零件：直接数自己的实体（装配体没有 GetBodies2，别去问）。
            object bodies = Call(doc, "GetBodies2", 0, true);
            int n = bodies == null ? 0 : LengthOf(bodies);
            t.Components = 1;
            t.TotalBodies = n;
            t.WithBodies = n > 0 ? 1 : 0;
            Console.WriteLine("bodies: " + n + "（单件零件）");
            return t;
        }
        t.Components = array.Length;
        int shown = 0;
        foreach (object component in array)
        {
            string name = Convert.ToString(Call(component, "Name2"));
            bool suppressed = Convert.ToBoolean(Call(component, "IsSuppressed"));
            if (suppressed) { t.Suppressed++; continue; }
            object componentDoc = Call(component, "GetModelDoc2");
            if (componentDoc == null) continue;
            object bodies = CallQuiet(componentDoc, "GetBodies2", 0, true);
            int count = bodies == null ? 0 : LengthOf(bodies);
            if (count > 0)
            {
                t.TotalBodies += count;
                t.WithBodies++;
                t.Named++;
                if (shown < 6) { t.FirstNames += (shown == 0 ? "" : " | ") + name + " (" + count + ")"; shown++; }
            }
        }
        Console.WriteLine("components: " + t.Components + "   带实体的: " + t.WithBodies
            + "   实体总数: " + t.TotalBodies + (t.Suppressed > 0 ? "   压缩的: " + t.Suppressed : ""));
        Console.WriteLine("前几件: " + t.FirstNames);
        object view = Call(doc, "ActiveView");
        if (view != null) Console.WriteLine("scale2: " + Call(view, "Scale2"));
        return t;
    }

    /** 文件名里不能有的字符一律换成下划线；中文名原样保留。 */
    static string SafeName(string text)
    {
        foreach (char c in Path.GetInvalidFileNameChars()) text = text.Replace(c, '_');
        return text.Trim();
    }

    /** 构件名 `根.step-1/p1 底板_2.step-1` → 零件文件名 `p1 底板_2.SLDPRT`。 */
    static string PartFileName(string componentName)
    {
        string t = componentName;
        int slash = t.LastIndexOf('/');
        if (slash >= 0) t = t.Substring(slash + 1);
        if (t.EndsWith("-1", StringComparison.Ordinal)) t = t.Substring(0, t.Length - 2);
        if (t.EndsWith(".step", StringComparison.OrdinalIgnoreCase)) t = t.Substring(0, t.Length - 5);
        if (t.EndsWith(".sldprt", StringComparison.OrdinalIgnoreCase)) t = t.Substring(0, t.Length - 7);
        return SafeName(t) + ".SLDPRT";
    }

    static int CountParts(string dir)
    {
        return CountParts(dir, new HashSet<string>(StringComparer.OrdinalIgnoreCase));
    }

    /** 中间层装配（3D Interconnect 的根）的文件名：`根.step-1` → `根.SLDASM`；和顶层装配撞名就加 `_sub`。 */
    static string SubAssemblyFileName(string componentName, string topPath)
    {
        string t = componentName;
        int slash = t.LastIndexOf('/');
        if (slash >= 0) t = t.Substring(slash + 1);
        if (t.EndsWith("-1", StringComparison.Ordinal)) t = t.Substring(0, t.Length - 2);
        if (t.EndsWith(".step", StringComparison.OrdinalIgnoreCase)) t = t.Substring(0, t.Length - 5);
        string name = SafeName(t) + ".SLDASM";
        if (string.Equals(name, Path.GetFileName(topPath), StringComparison.OrdinalIgnoreCase))
            name = SafeName(t) + "_sub.SLDASM";
        return name;
    }

    /** 目录里现在有的文件（存盘前的快照）：只用来区分「这次写出来的」和「用户原有的」。 */
    static HashSet<string> Snapshot(string dir)
    {
        HashSet<string> files = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        if (Directory.Exists(dir))
            foreach (string f in Directory.GetFiles(dir)) files.Add(f);
        return files;
    }

    /** 只删这次新写出来的文件。目录是用户的：里面原有的东西一个都不碰。 */
    static void RemoveNewFiles(string dir, HashSet<string> before)
    {
        if (!Directory.Exists(dir)) return;
        foreach (string f in Directory.GetFiles(dir))
        {
            if (before.Contains(f)) continue;
            try { File.Delete(f); } catch { }
        }
    }

    static int CountParts(string dir, HashSet<string> before)
    {
        int n = 0;
        if (!Directory.Exists(dir)) return 0;
        foreach (string f in Directory.GetFiles(dir))
        {
            // `~$x.SLDPRT` 是 SW 开着文档时放的锁文件，不是零件。
            if (before.Contains(f) || Path.GetFileName(f).StartsWith("~$", StringComparison.Ordinal)) continue;
            if (f.EndsWith(".SLDPRT", StringComparison.OrdinalIgnoreCase)) n++;
        }
        return n;
    }

    /**
     * 存成原生装配体：装配体 + 每个零件的 .sldprt 都要落盘，缺零件的装配体是坏文件。
     *
     * 三条路，按「纯 IDispatch、少类型信息」优先，哪条真把零件写出来了就用哪条：
     *   A  IModelDoc2::SaveAs4(name, 版本, Silent|SaveReferenced, ref err, ref warn)
     *   B  IModelDocExtension::SaveAs3(..., IAdvancedSaveAsOptions, ...)   ← 官方正路
     *   C  自底向上：每个零件 IModelDoc2::SaveAs3 → 3D Interconnect 根装配 → 顶层装配（最老、最钝、纯 IDispatch）
     *
     * 实测（2026-11-29，SW 2026 SP3.2，164 件真板子）：A 回 ok 但一个零件都不写（0/164）；
     * B 一律 DISP_E_TYPEMISMATCH，连 5 个参数的错写法都回同一个码——是本机类型信息的问题（见文件头）；
     * C 成了：164/164 零件 + 顶层 .sldasm + 根装配 _sub.SLDASM，重新 OpenDoc6 读回 164 件 / 389 实体。
     */
    static bool SaveNative(object sw, object doc, string path, string strategy, int expectedParts)
    {
        string dir = Path.GetDirectoryName(path);
        HashSet<string> before = Snapshot(dir);
        if (!Directory.Exists(dir)) Directory.CreateDirectory(dir);
        DateTime started = DateTime.UtcNow;
        string[] order = strategy == null
            ? new string[] { "A", "B", "C" }
            : new string[] { strategy.ToUpperInvariant() };
        foreach (string how in order)
        {
            bool ok = false;
            string note = "";
            try
            {
                if (how == "A")
                {
                    // swSaveAsOptions_Silent(1) | swSaveAsOptions_SaveReferenced(4)
                    object[] args = new object[] { path, 0, 5, 0, 0 };
                    ParameterModifier mod = new ParameterModifier(5);
                    mod[3] = true; mod[4] = true;
                    object r = doc.GetType().InvokeMember("SaveAs4", BindingFlags.InvokeMethod, null, doc, args,
                        new ParameterModifier[] { mod }, null, null);
                    ok = r != null && Convert.ToBoolean(r);
                    note = "errors=0x" + Int(args[3]).ToString("X") + " warnings=0x" + Int(args[4]).ToString("X");
                }
                else if (how == "B")
                {
                    object ext = Call(doc, "Extension");
                    object adv = Call(ext, "GetAdvancedSaveAsOptions", 0);
                    object[] args = new object[] { path, 0, 5, Type.Missing, adv ?? Type.Missing, 0, 0 };
                    ParameterModifier mod = new ParameterModifier(7);
                    mod[5] = true; mod[6] = true;
                    object r = ext.GetType().InvokeMember("SaveAs3", BindingFlags.InvokeMethod, null, ext, args,
                        new ParameterModifier[] { mod }, null, null);
                    ok = r != null && Convert.ToBoolean(r);
                    note = "errors=0x" + Int(args[5]).ToString("X") + " warnings=0x" + Int(args[6]).ToString("X");
                }
                else
                {
                    // C：自底向上。先把每个零件存下来，再存中间那层装配（3D Interconnect 会多出一个
                    // 根装配），最后存顶层装配——每一步写引用时，被引用的都已经在盘上了。
                    HashSet<string> done = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                    Array components = Call(doc, "GetComponents", false) as Array; // false = 连子装配里的也一起列
                    if (components != null)
                    {
                        foreach (object component in components)
                        {
                            object partDoc = Call(component, "GetModelDoc2");
                            if (partDoc == null || object.ReferenceEquals(partDoc, doc)) continue;
                            int type = Int(Call(partDoc, "GetType"));
                            string name = Convert.ToString(Call(component, "Name2"));
                            string partPath = type == 2
                                ? Path.Combine(dir, SubAssemblyFileName(name, path))
                                : Path.Combine(dir, PartFileName(name));
                            if (done.Contains(partPath)) continue;
                            object rc = Call(partDoc, "SaveAs3", partPath, 0, 1);
                            if (rc != null && Int(rc) == 0) done.Add(partPath);
                            else Console.WriteLine("  存盘失败: " + Path.GetFileName(partPath) + " -> " + rc);
                        }
                    }
                    object r = Call(doc, "SaveAs3", path, 0, 1);
                    ok = r != null && Int(r) == 0;
                    note = "引用文件 " + done.Count + " 个，零件 " + CountParts(dir, before) + "/" + expectedParts + "，顶层装配返回 " + r;
                }
            }
            catch (Exception ex)
            {
                Exception inner = ex.InnerException != null ? ex.InnerException : ex;
                note = "threw 0x" + inner.HResult.ToString("X8") + " " + FirstLine(inner.Message);
            }
            int parts = CountParts(dir, before);
            // 装配体文件得是这次写的（或这次被覆盖的）：目录里原本就有一个同名文件不算数。
            bool asmWritten = File.Exists(path)
                && (!before.Contains(path) || File.GetLastWriteTimeUtc(path) >= started.AddSeconds(-1));
            bool complete = ok && asmWritten && parts >= Math.Max(1, expectedParts);
            Console.WriteLine("  存盘 " + how + ": " + (ok ? "ok" : "fail") + "  " + note
                + "  零件文件 " + parts + "/" + expectedParts + (complete ? "" : "  ← 不完整"));
            if (complete)
            {
                Console.WriteLine("落盘文件（这次新写的，锁文件不算）：");
                foreach (string f in Directory.GetFiles(dir))
                    if (!before.Contains(f) && !Path.GetFileName(f).StartsWith("~$", StringComparison.Ordinal))
                        Console.WriteLine("  " + Path.GetFileName(f) + "  " + new FileInfo(f).Length + " B");
                return true;
            }
            RemoveNewFiles(dir, before);
        }
        return false;
    }

    /** 只关这次新冒出来的文档（标题不在导入前那一组里的）+ 明确点名的；装配体先关。 */
    static void CloseNew(object sw, HashSet<string> before, string[] mustClose)
    {
        Dictionary<string, bool> wanted = new Dictionary<string, bool>(StringComparer.OrdinalIgnoreCase);
        foreach (string t in mustClose) wanted[t] = true;
        object docs = Call(sw, "GetDocuments");
        Array array = docs as Array;
        if (array != null)
        {
            foreach (object d in array)
            {
                string t = Convert.ToString(Call(d, "GetTitle"));
                if (string.IsNullOrEmpty(t) || before.Contains(t)) continue;
                wanted[t] = true;
            }
        }
        if (wanted.Count == 0) return;
        string[] needles = new string[wanted.Count];
        wanted.Keys.CopyTo(needles, 0);
        Cleanup(sw, needles);
    }

    /**
     * 关掉标题里含给定片段的文档。装配体先关，关不动就换下一个。
     * 被开着的装配体引用着的文档关不掉（CloseDoc 对它无效，文档留在内存里），
     * 所以要先关引用它的那一个——哪个先关得动就先关哪个，关不动的记下来不再试。
     * 只用来收拾本工具自己打开的东西。
     */
    static int Cleanup(object sw, string[] needles)
    {
        int closed = 0;
        HashSet<string> stuck = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        for (int round = 0; round < 100; round++)
        {
            object docs = Call(sw, "GetDocuments");
            Array array = docs as Array;
            if (array == null || array.Length == 0) break;
            List<string> assemblies = new List<string>();
            List<string> others = new List<string>();
            foreach (object d in array)
            {
                string t = Convert.ToString(Call(d, "GetTitle"));
                if (string.IsNullOrEmpty(t) || stuck.Contains(t)) continue;
                bool wanted = false;
                foreach (string n in needles) if (n == "*" || t.IndexOf(n, StringComparison.OrdinalIgnoreCase) >= 0) { wanted = true; break; }
                if (!wanted) continue;
                if (Int(Call(d, "GetType")) == 2) assemblies.Add(t); else others.Add(t);
            }
            if (assemblies.Count == 0 && others.Count == 0) break;
            // 先试装配体，再试其它；一次只关一个，关完重新枚举（旧对象会失效）。
            List<string> order = new List<string>();
            order.AddRange(assemblies);
            order.AddRange(others);
            string pick = order[0];
            int before = array.Length;
            Call(sw, "CloseDoc", pick);
            Array after = Call(sw, "GetDocuments") as Array;
            int count = after == null ? 0 : after.Length;
            if (count < before) { Console.WriteLine("  关闭: " + pick); closed++; stuck.Clear(); }
            else { stuck.Add(pick); if (stuck.Count >= order.Count) break; }
        }
        return closed;
    }

    [STAThread]
    static int Main(string[] argv)
    {
        // 调用方多半是 Node（插件），按 UTF-8 读 stdout；控制台默认给的是 GBK，中文会变乱码。
        try { Console.OutputEncoding = System.Text.Encoding.UTF8; } catch { }
        string step = null, saveas = null, method = null, saveStrategy = null;
        string usedMethod = "";
        int pid = 0;
        bool keep = false, list = false, docs = false, quit = false;
        List<string> cleanup = new List<string>();
        for (int i = 0; i < argv.Length; i++)
        {
            string a = argv[i];
            if (a == "--list") list = true;
            else if (a == "--docs") docs = true;
            else if (a == "--quit") quit = true;
            else if (a == "--cleanup") cleanup.Add(argv[++i]);
            else if (a == "--keep") keep = true;
            else if (a == "--method") method = argv[++i];
            else if (a == "--pid") pid = Int(argv[++i]);
            else if (a == "--saveas") saveas = argv[++i];
            else if (a == "--save-strategy") saveStrategy = argv[++i];
            else if (!a.StartsWith("-")) step = a;
        }
        if (list || docs)
        {
            List<Instance> all = Instances();
            Console.WriteLine("ROT 里的 SOLIDWORKS 实例：" + all.Count);
            foreach (Instance i in all) Console.WriteLine("  pid " + i.Pid + "  rev " + i.Rev + "  " + i.Moniker);
            if (docs && all.Count > 0)
            {
                Instance one = pid > 0 ? all.Find((x) => x.Pid == pid) : (all.Count == 1 ? all[0] : null);
                if (one != null)
                {
                    HashSet<string> titles = OpenTitles(one.App);
                    Console.WriteLine("pid " + one.Pid + " 打开的文档: " + titles.Count);
                    foreach (string openTitle in titles) Console.WriteLine("  " + openTitle);
                }
            }
            return 0;
        }
        if (cleanup.Count > 0)
        {
            Instance clean = Attach(pid);
            if (clean == null) return 2;
            int n = Cleanup(clean.App, cleanup.ToArray());
            Console.WriteLine("关掉了 " + n + " 个文档；现在还开着 " + OpenTitles(clean.App).Count + " 个");
            return 0;
        }
        if (quit)
        {
            // 只许关「点名的那一个」：--quit 必须带 --pid，关的是本工具/脚本自己起的实例，不是用户的。
            if (pid <= 0) { Console.WriteLine("--quit 必须带 --pid：不关没点名的实例"); return 1; }
            Instance own = Attach(pid);
            if (own == null) return 2;
            Call(own.App, "ExitApp");
            Console.WriteLine("已请 SOLIDWORKS pid " + pid + " 退出");
            return 0;
        }
        if (step == null)
        {
            Console.WriteLine("用法: swimport.exe <file.step> [--saveas <dir|.sldasm>] [--keep] [--pid N] | --list | --docs | --cleanup <片段>");
            return 1;
        }
        step = Path.GetFullPath(step);
        if (!File.Exists(step)) { Console.WriteLine("文件不存在: " + step); return 1; }
        if (saveas != null)
        {
            saveas = Path.GetFullPath(saveas);
            // 以 .SLDASM 结尾的是文件名；否则一律当目录（哪怕它还不存在），装配体按 STEP 的名字落进去。
            if (!saveas.EndsWith(".SLDASM", StringComparison.OrdinalIgnoreCase))
                saveas = Path.Combine(saveas, Path.GetFileNameWithoutExtension(step) + ".SLDASM");
        }

        Instance inst = Attach(pid);
        if (inst == null) return 2;
        object sw = inst.App;
        Console.WriteLine("已连上 SOLIDWORKS pid " + inst.Pid + "  rev " + inst.Rev);

        HashSet<string> before = OpenTitles(sw);
        Console.WriteLine("导入前打开的文档: " + before.Count);

        Console.WriteLine("=== 导入: " + step + " (" + (new FileInfo(step).Length / 1024) + " KB) ===");
        DateTime t0 = DateTime.Now;
        int errors = 0;
        object doc = null;
        // 顺序：LoadFile4（3D Interconnect）→ LoadFile4("r") → OpenDoc6。哪个成了就停。
        string[] methods = method == null
            ? new string[] { "load", "loadr", "open" }
            : new string[] { method };
        foreach (string how in methods)
        {
            if (how == "open")
            {
                doc = OpenSilent(sw, step, 2, out errors);
                if (doc == null) doc = OpenSilent(sw, step, 1, out errors);
            }
            else doc = LoadFile(sw, step, how, out errors);
            if (doc != null) { usedMethod = how; break; }
        }
        Console.WriteLine("耗时 " + (int)(DateTime.Now - t0).TotalMilliseconds + " ms"
            + (doc != null ? "  路径: " + usedMethod : ""));
        if (doc == null)
        {
            Console.WriteLine("RESULT: 打不开（errors=0x" + errors.ToString("X") + "）");
            CloseNew(sw, before, new string[0]);
            return 3;
        }

        Tally t = Report(doc);
        string title = Convert.ToString(Call(doc, "GetTitle"));
        bool saved = true;
        if (saveas != null) saved = SaveNative(sw, doc, saveas, saveStrategy, Math.Max(1, t.WithBodies));
        if (!keep) CloseNew(sw, before, new string[] { title });

        // 给调用方（插件）读的一行；人看的 RESULT 在下面。
        Console.WriteLine("SUMMARY: components=" + t.Components + " withBodies=" + t.WithBodies
            + " bodies=" + t.TotalBodies + " method=" + usedMethod + " saved=" + (saved ? 1 : 0)
            + (saveas != null ? " sldasm=" + saveas : ""));
        if (t.Components > 0 && t.WithBodies == 0)
        {
            Console.WriteLine("RESULT: 空壳（装配树在、几何没有）");
            return 4;
        }
        if (!saved)
        {
            Console.WriteLine("RESULT: 几何读对了，但没存成原生装配体：" + saveas);
            return 5;
        }
        Console.WriteLine("RESULT: 有几何 —— " + t.TotalBodies + " 个实体 / " + t.WithBodies + " 个构件（共 " + t.Components + " 件）"
            + (saveas != null ? "，已存为 " + saveas : ""));
        return 0;
    }
}
