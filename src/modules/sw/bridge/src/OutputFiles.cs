using System;
using System.IO;

namespace SwMcp
{
    static class OutputFiles
    {
        // The bridge is also used without the JS server. Check paths before
        // calling SW so a directory error is distinguishable from SaveAs/SaveBMP.
        public static void EnsureParent(string path)
        {
            if (string.IsNullOrEmpty(path)) return;
            string dir = null;
            try
            {
                dir = Path.GetDirectoryName(Path.GetFullPath(path));
                if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
            }
            catch (Exception ex)
            {
                throw new BridgeError("OUTPUT_DIRECTORY_FAILED", "Cannot create output directory: " + ex.Message,
                    Json.Dict("stage", "mkdir", "path", path, "directory", dir,
                        "exception", ex.GetType().Name, "hresult", "0x" + ex.HResult.ToString("X8")));
            }
        }
    }
}
