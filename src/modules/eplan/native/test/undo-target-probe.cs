// C-13 离线测试探针：只编译 UndoTarget.cs（不引用 EPLAN）。
// 由 eplan-native-offline.mjs 编译运行。
using System;
using System.Collections.Generic;
using EplanMcpHost;

internal static class UndoTargetProbe
{
    private static int _fail;
    private static int _pass;

    private static void Check(string name, bool ok, string detail)
    {
        if (ok) { _pass++; Console.WriteLine("PASS|" + name); }
        else { _fail++; Console.WriteLine("FAIL|" + name + "|" + (detail ?? "")); }
    }

    private static void Check(string name, bool ok) { Check(name, ok, ""); }

    private static UndoCandidate Cand(string id, string type, string name, string symbol, double x, double y)
    {
        UndoCandidate c = new UndoCandidate();
        c.ObjectId = id;
        c.TypeName = type;
        c.Name = name;
        c.Symbol = symbol;
        c.HasLocation = true;
        c.X = x;
        c.Y = y;
        return c;
    }

    private static UndoFingerprint Fp(string id, string type, string name, string symbol, double x, double y, bool hasLoc)
    {
        UndoFingerprint f = new UndoFingerprint();
        f.ObjectId = id;
        f.TypeName = type;
        f.Name = name;
        f.Symbol = symbol;
        f.HasLocation = hasLoc;
        f.X = x;
        f.Y = y;
        return f;
    }

    private static int Main()
    {
        List<UndoCandidate> page = new List<UndoCandidate>();
        page.Add(Cand("2545", "Function", "-K1", "FA3", 10, 20));
        page.Add(Cand("2546", "Function", "-K1", "FA3", 30, 40));
        page.Add(Cand("3001", "Text", null, null, 5, 5));

        // 1. id hit, but the object was renamed (Name changed) -> still the same object: Matched.
        UndoLookupResult r = UndoTarget.Find(page, Fp("2545", "Function", "=+-K9", "FA3", 99, 99, true));
        Check("id match + relabel/move: still Matched on original id (rename-safe)", r.Kind == UndoLookup.Matched && r.Index == 0, r.Kind + "/" + r.Index);

        // 2. id absent -> NotFound; never fall back to deleting a same-named object.
        r = UndoTarget.Find(page, Fp("9999", "Function", "-K1", "FA3", 10, 20, true));
        Check("unknown objectId -> NotFound (no fallback to first same-name object)", r.Kind == UndoLookup.NotFound, r.Kind.ToString());

        // 3. duplicate id -> Ambiguous.
        List<UndoCandidate> dupIds = new List<UndoCandidate>();
        dupIds.Add(Cand("2545", "Function", "-K1", "FA3", 10, 20));
        dupIds.Add(Cand("2545", "Function", "-K2", "FA3", 30, 40));
        r = UndoTarget.Find(dupIds, Fp("2545", "Function", "-K1", "FA3", 10, 20, true));
        Check("duplicate objectId -> Ambiguous (count=2), never pick first", r.Kind == UndoLookup.Ambiguous && r.Count == 2, r.Kind + "/" + r.Count);

        // 4. id hit but type changed -> FingerprintMismatch.
        r = UndoTarget.Find(page, Fp("2545", "Text", "-K1", "FA3", 10, 20, true));
        Check("id hit but recorded type differs -> FingerprintMismatch", r.Kind == UndoLookup.FingerprintMismatch, r.Kind.ToString());

        // 5. id hit but symbol changed -> FingerprintMismatch.
        r = UndoTarget.Find(page, Fp("2545", "Function", "-K1", "FA4", 10, 20, true));
        Check("id hit but recorded symbol differs -> FingerprintMismatch", r.Kind == UndoLookup.FingerprintMismatch, r.Kind.ToString());

        // 6. legacy record: name only -> UnsafeLegacy; name+type without location -> UnsafeLegacy.
        r = UndoTarget.Find(page, Fp(null, null, "-K1", null, 0, 0, false));
        Check("legacy record with only Name -> UnsafeLegacy (refuse to delete same-name object)", r.Kind == UndoLookup.UnsafeLegacy, r.Kind.ToString());
        r = UndoTarget.Find(page, Fp(null, "Function", "-K1", "FA3", 10, 20, false));
        Check("record without objectId and without location -> UnsafeLegacy", r.Kind == UndoLookup.UnsafeLegacy, r.Kind.ToString());

        // 7. non-Function Placement (Text) addressed by id works too.
        r = UndoTarget.Find(page, Fp("3001", "Text", null, null, 5, 5, true));
        Check("non-Function placement matched by id (Text), not limited to page.Functions", r.Kind == UndoLookup.Matched && r.Index == 2, r.Kind + "/" + r.Index);

        // 8. legacy record WITH real fingerprint: unique by type+symbol+name+location.
        r = UndoTarget.Find(page, Fp(null, "Function", "-K1", "FA3", 10, 20, true));
        Check("legacy record with full fingerprint -> unique Matched (index 0)", r.Kind == UndoLookup.Matched && r.Index == 0, r.Kind + "/" + r.Index);
        r = UndoTarget.Find(page, Fp(null, "Function", "-K1", "FA3", 30, 40, true));
        Check("legacy fingerprint distinguishes same-name sibling by location -> index 1", r.Kind == UndoLookup.Matched && r.Index == 1, r.Kind + "/" + r.Index);
        r = UndoTarget.Find(page, Fp(null, "Function", "-K1", "FA3", 10.02, 20.01, true));
        Check("legacy fingerprint tolerates sub-0.05mm location rounding", r.Kind == UndoLookup.Matched && r.Index == 0, r.Kind + "/" + r.Index);
        r = UndoTarget.Find(page, Fp(null, "Function", "-K1", "FA3", 99, 99, true));
        Check("legacy fingerprint with no candidate at that location -> NotFound", r.Kind == UndoLookup.NotFound, r.Kind.ToString());
        r = UndoTarget.Find(page, Fp(null, "Function", "-K1", "FA3", 10, 20, true));
        // duplicate full fingerprint scenario
        List<UndoCandidate> twins = new List<UndoCandidate>();
        twins.Add(Cand("4001", "Function", "-K1", "FA3", 10, 20));
        twins.Add(Cand("4002", "Function", "-K1", "FA3", 10, 20));
        r = UndoTarget.Find(twins, Fp(null, "Function", "-K1", "FA3", 10, 20, true));
        Check("legacy fingerprint matching two objects -> Ambiguous", r.Kind == UndoLookup.Ambiguous && r.Count == 2, r.Kind + "/" + r.Count);

        // 9. empty candidate list / empty page.
        r = UndoTarget.Find(new List<UndoCandidate>(), Fp("2545", "Function", "-K1", "FA3", 10, 20, true));
        Check("id on a page with no placements -> NotFound", r.Kind == UndoLookup.NotFound, r.Kind.ToString());
        r = UndoTarget.Find(null, Fp("2545", null, null, null, 0, 0, false));
        Check("null candidate list -> NotFound", r.Kind == UndoLookup.NotFound, r.Kind.ToString());

        Console.WriteLine("SUMMARY|pass=" + _pass + "|fail=" + _fail);
        return _fail == 0 ? 0 : 1;
    }
}
