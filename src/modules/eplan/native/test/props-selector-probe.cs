// C-2 离线测试探针：只编译 PropsSelector.cs + TagMatch.cs（不引用 EPLAN）。
// 由 eplan-native-offline.mjs 编译运行；每行 PASS|名字 或 FAIL|名字|细节。
using System;
using System.Collections.Generic;
using EplanMcpHost;

internal static class PropsSelectorProbe
{
    private static int _fail;
    private static int _pass;

    private static void Check(string name, bool ok, string detail)
    {
        if (ok) { _pass++; Console.WriteLine("PASS|" + name); }
        else { _fail++; Console.WriteLine("FAIL|" + name + "|" + (detail ?? "")); }
    }

    private static void Check(string name, bool ok) { Check(name, ok, ""); }

    private static PropsCandidate C(string page, string id, string name, string type)
    {
        PropsCandidate c = new PropsCandidate();
        c.Page = page;
        c.ObjectId = id;
        c.Name = name;
        c.TypeName = type;
        return c;
    }

    private static int Main()
    {
        List<PropsCandidate> page1 = new List<PropsCandidate>();
        page1.Add(C("=P/1", "2545", "-K1", "Function"));
        page1.Add(C("=P/1", "2546", "-K1", "Function"));
        page1.Add(C("=P/1", "2547", null, "Text"));

        List<PropsCandidate> page2 = new List<PropsCandidate>();
        page2.Add(C("=P/2", "3001", "=+-U16", "Function"));
        page2.Add(C("=P/2", "3002", "=+-U16:I0.0", "Function"));
        page2.Add(C("=P/2", "3003", "-U16", "Function"));

        List<PropsCandidate> all = new List<PropsCandidate>();
        all.AddRange(page1);
        all.AddRange(page2);

        // Normalize / IsObjectSelector
        Check("Normalize: null and blank become null",
            PropsSelector.Normalize(null) == null && PropsSelector.Normalize("  ") == null && PropsSelector.Normalize("\t") == null);
        Check("Normalize: trims surrounding whitespace", PropsSelector.Normalize(" 2545 ") == "2545");
        Check("IsObjectSelector: objectId", PropsSelector.IsObjectSelector("2545", null, false));
        Check("IsObjectSelector: deviceTag", PropsSelector.IsObjectSelector(null, "-K1", false));
        Check("IsObjectSelector: index 0 is a real selector", PropsSelector.IsObjectSelector(null, null, true));
        Check("IsObjectSelector: none (blank strings ignored)", !PropsSelector.IsObjectSelector(" ", "  ", false));
        Check("IsObjectSelector: empty strings are not selectors", !PropsSelector.IsObjectSelector("", "", false));

        // objectId
        List<int> ids = PropsSelector.MatchObjectId(all, "2545");
        Check("objectId exact -> one hit at index 0", ids.Count == 1 && ids[0] == 0, "count=" + ids.Count);
        ids = PropsSelector.MatchObjectId(all, " 2545 ");
        Check("objectId trims input", ids.Count == 1 && ids[0] == 0);
        ids = PropsSelector.MatchObjectId(all, "9999");
        Check("objectId 0 hit reports none", ids.Count == 0);
        ids = PropsSelector.MatchObjectId(all, "25");
        Check("objectId does not prefix-match", ids.Count == 0);
        ids = PropsSelector.MatchObjectId(all, "3002");
        Check("objectId finds object on another page", ids.Count == 1 && ids[0] == 4, "count=" + ids.Count);
        ids = PropsSelector.MatchObjectId(page1, "3002");
        Check("objectId scoped to one page does not leak another page's object", ids.Count == 0);
        List<PropsCandidate> dups = new List<PropsCandidate>();
        dups.Add(C("=P/1", "7001", "-A", "Function"));
        dups.Add(C("=P/1", "7001", "-B", "Function"));
        ids = PropsSelector.MatchObjectId(dups, "7001");
        Check("duplicate objectId returns 2 hits (caller must report ambiguous, not pick first)", ids.Count == 2);

        // deviceTag
        ids = PropsSelector.MatchDeviceTag(page1, "-K1");
        Check("deviceTag ambiguous within page (2 hits)", ids.Count == 2, "count=" + ids.Count);
        ids = PropsSelector.MatchDeviceTag(all, "-K1");
        Check("deviceTag ambiguous across project (still exactly the 2 hits)", ids.Count == 2, "count=" + ids.Count);
        ids = PropsSelector.MatchDeviceTag(page2, "-U16");
        Check("deviceTag loose match: =+-U16 and -U16, NOT contact =+-U16:I0.0",
            ids.Count == 2 && ids.Contains(0) && ids.Contains(2) && !ids.Contains(1), "count=" + ids.Count);
        ids = PropsSelector.MatchDeviceTag(page2, "=+-U16");
        Check("deviceTag full designation still matches its structural-short form (2 hits = ambiguous)",
            ids.Count == 2 && ids.Contains(0) && ids.Contains(2), "count=" + ids.Count);
        ids = PropsSelector.MatchDeviceTag(page2, "=+-U16:I0.0");
        Check("deviceTag contact tag uniquely matches only the contact", ids.Count == 1 && ids[0] == 1, "count=" + ids.Count);
        ids = PropsSelector.MatchDeviceTag(page2, "-U16:I0.0");
        Check("deviceTag loose contact tag still uniquely matches only the contact", ids.Count == 1 && ids[0] == 1, "count=" + ids.Count);
        ids = PropsSelector.MatchDeviceTag(page2, "-Q99");
        Check("deviceTag 0 hit reports none", ids.Count == 0);
        ids = PropsSelector.MatchDeviceTag(page2, "-U1");
        Check("deviceTag must not match a shorter prefix of a longer name", ids.Count == 0);
        ids = PropsSelector.MatchDeviceTag(page2, null);
        Check("deviceTag null -> no hit", ids.Count == 0);
        ids = PropsSelector.MatchDeviceTag(page1, "-K1 ");
        Check("deviceTag trims input", ids.Count == 2);
        ids = PropsSelector.MatchDeviceTag(page1, "text");
        Check("deviceTag only matches Functions (never a nameless Text)", ids.Count == 0);

        // index
        Check("IndexInRange: 0-based bounds",
            PropsSelector.IndexInRange(0, 1) && PropsSelector.IndexInRange(2, 3) &&
            !PropsSelector.IndexInRange(3, 3) && !PropsSelector.IndexInRange(-1, 3) &&
            !PropsSelector.IndexInRange(0, 0));

        // Describe
        string desc = PropsSelector.Describe(all, new List<int>(new int[] { 0, 1 }), 8);
        Check("Describe: lists type/name/id/page for ambiguity",
            desc.Contains("Function") && desc.Contains("name=-K1") && desc.Contains("id=2545") && desc.Contains("page==P/1"),
            desc);
        desc = PropsSelector.Describe(all, new List<int>(new int[] { 0, 1, 2 }), 2);
        Check("Describe: honors limit and notes remaining count", desc.Contains("还有 1 个"), desc);

        Console.WriteLine("SUMMARY|pass=" + _pass + "|fail=" + _fail);
        return _fail == 0 ? 0 : 1;
    }
}
