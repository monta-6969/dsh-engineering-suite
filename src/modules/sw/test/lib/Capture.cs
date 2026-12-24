using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Reflection;
using SolidWorks.Interop.sldworks;

partial class InspectFaces
{
    // Use the compiled renderer and GDI+. Only the COM SaveBMP call is simulated.
    static object Capture(Assembly bridge, Dictionary<string, object> req)
    {
        var id = req["id"];
        var path = (string)req["path"];
        var parentReady = Directory.Exists(Path.GetDirectoryName(path));
        int width = (int)req["width"], height = (int)req["height"];
        var doc = Mock<IModelDoc2>(call => {
            if (call.MethodName != "SaveBMP") throw new NotSupportedException(call.MethodName);
            var bmp = (string)call.Args[0];
            if (!Directory.Exists(Path.GetDirectoryName(bmp))) return false;
            switch ((string)req["designId"])
            {
                case "sw-false": return false;
                case "sw-empty": return true;
                case "sw-invalid": File.WriteAllText(bmp, "invalid bitmap"); return true;
            }
            using (var image = new Bitmap((int)call.Args[1], (int)call.Args[2]))
                image.Save(bmp, System.Drawing.Imaging.ImageFormat.Bmp);
            return true;
        });
        try
        {
            var render = bridge.GetType("SwMcp.Observe").GetMethod("RenderTo");
            var saved = render.Invoke(null, new object[] { doc, path, width, height }) != null;
            return new { id, ok = true, saved, path, width, height, bytes = saved ? new FileInfo(path).Length : 0,
                highlight = new { parentReady }, view = req.ContainsKey("view") ? req["view"] : null };
        }
        catch (TargetInvocationException ex)
        {
            var e = ex.InnerException;
            var code = e.GetType().GetField("Code");
            var detail = e.GetType().GetField("Detail");
            return new { id, ok = false, error = new {
                code = code == null ? e.GetType().Name : code.GetValue(e),
                message = e.Message, detail = detail == null ? null : detail.GetValue(e) } };
        }
    }
}
