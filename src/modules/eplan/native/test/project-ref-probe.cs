// C-17.13 离线测试探针：只编译 ProjectRef.cs。
using System;
using EplanMcpHost;

internal static class ProjectRefProbe
{
    private static int _fail;
    private static int _pass;

    private static void Check(string name, bool ok, string detail)
    {
        if (ok) { _pass++; Console.WriteLine("PASS|" + name); }
        else { _fail++; Console.WriteLine("FAIL|" + name + "|" + (detail ?? "")); }
    }

    private static void Check(string name, bool ok) { Check(name, ok, ""); }

    private static int Main()
    {
        Check("bare xxx.elk -> xxx", ProjectRef.LeafName("xxx.elk") == "xxx", ProjectRef.LeafName("xxx.elk"));
        Check("uppercase XXX.ELK -> XXX", ProjectRef.LeafName("XXX.ELK") == "XXX", ProjectRef.LeafName("XXX.ELK"));
        Check("full Windows path -> xxx", ProjectRef.LeafName(@"C:\proj\xxx.elk") == "xxx", ProjectRef.LeafName(@"C:\proj\xxx.elk"));
        Check("forward-slash path -> xxx", ProjectRef.LeafName("C:/proj/xxx.elk") == "xxx", ProjectRef.LeafName("C:/proj/xxx.elk"));
        Check("plain project name unchanged", ProjectRef.LeafName("xxx") == "xxx", ProjectRef.LeafName("xxx"));
        Check("surrounding whitespace trimmed", ProjectRef.LeafName("  xxx.elk  ") == "xxx", ProjectRef.LeafName("  xxx.elk  "));
        Check("multi-dot name keeps inner dot", ProjectRef.LeafName("a.b.elk") == "a.b", ProjectRef.LeafName("a.b.elk"));
        Check("path without extension -> xxx", ProjectRef.LeafName(@"C:\proj\xxx") == "xxx", ProjectRef.LeafName(@"C:\proj\xxx"));
        Check("null stays null", ProjectRef.LeafName(null) == null);
        Check("empty stays empty", ProjectRef.LeafName("") == "");
        Check("bare .elk does not become a path", ProjectRef.LeafName(".elk") == ".elk", ProjectRef.LeafName(".elk"));

        Console.WriteLine("SUMMARY|pass=" + _pass + "|fail=" + _fail);
        return _fail == 0 ? 0 : 1;
    }
}
