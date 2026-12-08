/**
 * SolidWorks 侧验证：读正在运行的 SW 实例，报告导入的装配体到底有没有几何。
 *
 * 为什么写成 .cs 而不是 .ps1 或 .vbs：
 *   1. PowerShell 7 没有 Marshal.GetActiveObject（.NET Core 移除了），
 *      用 New-Object -ComObject 拿到的代理一调用就报
 *      TYPE_E_ELEMENTNOTFOUND (0x8002802B)，看起来像「SW 不支持 COM」。
 *   2. VBScript 能连上，但 OpenDoc6 的 Errors / Warnings 是 Int32* 的 byref 出参，
 *      VBS 晚绑定塞不进去，一律「类型不匹配」。
 *   C# + InvokeMember + ParameterModifier 是唯一能把这两件事都做对的路径。
 *
 * 判据不是「看起来对」，而是 IModelDoc2::GetBodies2(swSolidBody, visibleOnly)：
 *   面片文件读进来是「图形实体」，这里数到 0；
 *   真 BREP 读进来是实体，每一件数到 1。
 *
 * 用法：
 *   csc /nologo /target:exe /out:swcheck.exe swcheck.cs
 *   swcheck.exe                 # 看当前打开的那个文档
 *   swcheck.exe <step 文件>      # 顺带把它打开（静默模式）
 *
 * 编译用 .NET Framework 的 csc（C# 5 语法，没有模式匹配）：
 *   C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe
 */

using System;
using System.Reflection;
using System.Runtime.InteropServices;

class SwCheck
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

    static object GetProp(object target, string name)
    {
        if (target == null) return null;
        try
        {
            return target.GetType().InvokeMember(name, BindingFlags.GetProperty, null, target, null);
        }
        catch (Exception ex)
        {
            Exception inner = ex.InnerException != null ? ex.InnerException : ex;
            Console.WriteLine("  !! " + name + " -> " + FirstLine(inner.Message));
            return null;
        }
    }

    static int LengthOf(object arrayLike)
    {
        Array array = arrayLike as Array;
        return array == null ? -1 : array.Length;
    }

    /**
     * OpenDoc6 的正确调法：Errors / Warnings 是 Int32* 出参，
     * 必须用 ParameterModifier 标成 byref，否则 COM 回 DISP_E_TYPEMISMATCH。
     *
     * options 只能用 1（静默）：实测 options=0 会让 SW 直接崩
     * （RPC 服务器不可用 0x800706BA），因为非静默导入要弹对话框。
     */
    static object OpenSilent(object sw, string path, int type)
    {
        object[] args = new object[] { path, type, 1, "", 0, 0 };
        ParameterModifier mod = new ParameterModifier(6);
        mod[4] = true;
        mod[5] = true;
        try
        {
            object doc = sw.GetType().InvokeMember(
                "OpenDoc6", BindingFlags.InvokeMethod, null, sw, args,
                new ParameterModifier[] { mod }, null, null);
            int errors = 0;
            int warnings = 0;
            try { errors = Convert.ToInt32(args[4]); } catch { }
            try { warnings = Convert.ToInt32(args[5]); } catch { }
            Console.WriteLine("  OpenDoc6 errors=0x" + errors.ToString("X")
                + " warnings=0x" + warnings.ToString("X")
                + " doc=" + (doc == null ? "null" : "ok"));
            // 0x200000 是 swFileLoadError_e 里的「自定义属性数据损坏」，
            // 属于非致命，不能当成「打不开」。
            return doc;
        }
        catch (Exception ex)
        {
            Exception inner = ex.InnerException != null ? ex.InnerException : ex;
            Console.WriteLine("  OpenDoc6 threw: " + FirstLine(inner.Message));
            return null;
        }
    }

    static int Report(object doc)
    {
        if (doc == null)
        {
            Console.WriteLine("RESULT: 没有文档");
            return 3;
        }

        string title = Convert.ToString(Call(doc, "GetTitle"));
        object type = Call(doc, "GetType");
        Console.WriteLine("title: " + title);
        Console.WriteLine("type : " + type + "  (1=零件 2=装配 3=工程图)");

        object feature = Call(doc, "FirstFeature");
        int features = 0;
        int referenceFeatures = 0;
        while (feature != null && features < 80)
        {
            string kind = Convert.ToString(Call(feature, "GetTypeName2"));
            if (kind == "Reference") referenceFeatures++;
            features++;
            feature = Call(feature, "GetNextFeature");
        }
        Console.WriteLine("features: " + features + "   其中 Reference 型: " + referenceFeatures);

        object components = Call(doc, "GetComponents", false);
        Array array = components as Array;
        int componentCount = 0;
        int withBodies = 0;
        int totalBodies = 0;
        if (array != null)
        {
            componentCount = array.Length;
            foreach (object component in array)
            {
                object componentDoc = Call(component, "GetModelDoc2");
                if (componentDoc == null) continue;
                object bodies = Call(componentDoc, "GetBodies2", 0, true);
                int count = bodies == null ? 0 : LengthOf(bodies);
                if (count > 0)
                {
                    totalBodies += count;
                    withBodies++;
                }
            }
        }
        Console.WriteLine("components: " + componentCount);
        Console.WriteLine("带实体的构件: " + withBodies);
        Console.WriteLine("实体总数: " + totalBodies);

        object view = Call(doc, "ActiveView");
        if (view != null) Console.WriteLine("scale2: " + Call(view, "Scale2"));

        if (componentCount > 0 && withBodies == 0)
        {
            Console.WriteLine("RESULT: 空壳（装配树在、几何没有）");
            return 1;
        }
        if (withBodies > 0)
        {
            Console.WriteLine("RESULT: 有几何 —— " + totalBodies + " 个实体 / "
                + withBodies + " 个构件");
            return 0;
        }
        Console.WriteLine("RESULT: 没有构件（可能是单件零件）");
        return 0;
    }

    [STAThread]
    static int Main(string[] argv)
    {
        object sw = null;
        try
        {
            sw = Marshal.GetActiveObject("SldWorks.Application");
        }
        catch (Exception ex)
        {
            Console.WriteLine("没有正在运行的 SolidWorks：" + FirstLine(ex.Message));
            Console.WriteLine("先手动开一个 SW 实例，或 Start-Process SLDWORKS.exe");
            return 2;
        }

        object doc = null;
        if (argv.Length > 0)
        {
            Console.WriteLine("=== 打开: " + argv[0] + " ===");
            doc = OpenSilent(sw, argv[0], 2);
            if (doc == null) doc = OpenSilent(sw, argv[0], 1);
        }
        if (doc == null) doc = GetProp(sw, "ActiveDoc");

        return Report(doc);
    }
}
