// S-2 离线测试探针：只编译 RenderOutput.cs。
// 用法：render-output-probe.exe <sandboxRoot>
// 在 sandboxRoot 下建共享 look 目录（含别页旧图）与本次独占 render-<id> 目录（含本页新图），
// 验证兜底扫描只可能返回本目录的图、EPLAN 返回别处路径时不会被采信。
using System;
using System.IO;
using EplanMcpHost;

internal static class RenderOutputProbe
{
    private static int _fail;
    private static int _pass;

    private static void Check(string name, bool ok, string detail)
    {
        if (ok) { _pass++; Console.WriteLine("PASS|" + name); }
        else { _fail++; Console.WriteLine("FAIL|" + name + "|" + (detail ?? "")); }
    }

    private static void Check(string name, bool ok) { Check(name, ok, ""); }

    private static int Main(string[] args)
    {
        if (args.Length < 1) { Console.WriteLine("FAIL|missing sandbox root|"); return 2; }
        string root = args[0];
        string shared = Path.Combine(root, "look");
        Directory.CreateDirectory(shared);

        // 另一个会话/另一页留在共享目录里的旧图（比本次渲染更晚写入，最容易被误拿）。
        string foreign = Path.Combine(shared, "other-page.png");
        File.WriteAllText(foreign, "foreign");
        File.SetLastWriteTimeUtc(foreign, DateTime.UtcNow.AddSeconds(30));

        string renderDir = RenderOutput.NewRenderDir(shared);
        string renderDir2 = RenderOutput.NewRenderDir(shared);
        Check("NewRenderDir creates a unique render-<32hex> subdirectory of outDir",
            renderDir != renderDir2 && renderDir.StartsWith(shared + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase),
            renderDir);
        Check("NewRenderDir name shape is render-<32 lowercase hex>",
            Path.GetFileName(renderDir).Length == "render-".Length + 32,
            Path.GetFileName(renderDir));
        Directory.CreateDirectory(renderDir);

        string own = Path.Combine(renderDir, "pageB.png");
        File.WriteAllText(own, "own");
        File.SetLastWriteTimeUtc(own, DateTime.UtcNow.AddSeconds(-10));

        // 1. 兜底只看独占目录：共享目录里更新的别页旧图不会被选中。
        string newest = RenderOutput.NewestPng(renderDir);
        Check("NewestPng(renderDir) returns only this render's png, never the newer foreign png in shared outDir",
            newest == own, newest ?? "(null)");
        Check("NewestPng scans the shared outDir directly would (control) see foreign; our call never receives that dir",
            RenderOutput.NewestPng(shared) == foreign,
            RenderOutput.NewestPng(shared) ?? "(null)");

        // 2. 两个 png 同在独占目录时取最新写入的那个（仍是本次渲染自己的产物）。
        string older = Path.Combine(renderDir, "variants.png");
        File.WriteAllText(older, "variant");
        File.SetLastWriteTimeUtc(older, DateTime.UtcNow.AddSeconds(-20));
        Check("NewestPng picks newest inside the owned render dir", RenderOutput.NewestPng(renderDir) == own, RenderOutput.NewestPng(renderDir) ?? "(null)");

        // 3. EPLAN 返回值必须位于独占目录内才采信。
        Check("FirstOwnedExisting accepts path inside this render dir", RenderOutput.FirstOwnedExisting(own, renderDir) == own);
        Check("FirstOwnedExisting rejects a foreign page's png outside render dir", RenderOutput.FirstOwnedExisting(foreign, renderDir) == null);
        Check("FirstOwnedExisting rejects traversal path renderDir\\..\\other-page.png",
            RenderOutput.FirstOwnedExisting(Path.Combine(renderDir, "..", "other-page.png"), renderDir) == null);
        Check("FirstOwnedExisting rejects non-existent path inside render dir",
            RenderOutput.FirstOwnedExisting(Path.Combine(renderDir, "missing.png"), renderDir) == null);
        Check("FirstOwnedExisting rejects null/empty produced", RenderOutput.FirstOwnedExisting(null, renderDir) == null && RenderOutput.FirstOwnedExisting("", renderDir) == null);

        // 4. IsInside: 前缀相同的兄弟目录不算在内（render-abc vs render-abc-evil）。
        Check("IsInside true for own file", RenderOutput.IsInside(renderDir, own));
        Check("IsInside false for sibling dir sharing the name prefix",
            !RenderOutput.IsInside(renderDir, renderDir + "-evil" + Path.DirectorySeparatorChar + "x.png"));
        Check("IsInside false for parent dir", !RenderOutput.IsInside(renderDir, shared + Path.DirectorySeparatorChar + "other-page.png"));
        Check("IsInside false for null/empty", !RenderOutput.IsInside(null, own) && !RenderOutput.IsInside(renderDir, null));

        // 5. 一个空的新渲染目录不会从共享目录兜底拿图。
        string emptyDir = RenderOutput.NewRenderDir(shared);
        Directory.CreateDirectory(emptyDir);
        Check("empty unique render dir -> NewestPng null (does NOT fall back to shared dir)", RenderOutput.NewestPng(emptyDir) == null);

        Console.WriteLine("SUMMARY|pass=" + _pass + "|fail=" + _fail);
        return _fail == 0 ? 0 : 1;
    }
}
