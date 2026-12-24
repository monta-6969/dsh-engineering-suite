using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using SolidWorks.Interop.sldworks;

namespace SwMcp
{
    static class EquationCapability
    {
        // Part-local equations survive Save As and localized document titles.
        public static string KeyOf(string name)
        {
            int first = name.IndexOf('@');
            int second = first < 0 ? -1 : name.IndexOf('@', first + 1);
            return second < 0 ? name : name.Substring(0, second);
        }

        // A rejected equation depends on this document's globals and dimensions.
        // Never cache that rejection across documents in a long-lived worker.
        public static bool TryBind(IEquationMgr eq, string fullName, string rhs, out string failure)
        {
            var errors = new List<string>();
            string local = KeyOf(fullName);
            var names = new List<string> { local };
            if (local != fullName) names.Add(fullName);
            if (local != fullName && fullName.EndsWith(".Part", StringComparison.OrdinalIgnoreCase))
                names.Add(fullName.Substring(0, fullName.Length - 5));
            foreach (string name in names)
            {
                string text = "\"" + name + "\" = " + rhs;
                try
                {
                    int rc = eq.Add2(-1, text, true);
                    if (rc >= 0)
                    {
                        failure = null;
                        return true;
                    }
                    errors.Add(text + " returned rc=" + rc);
                }
                catch (COMException ex) { errors.Add(text + " threw " + ex.Message); }
            }
            failure = string.Join("; ", errors);
            return false;
        }
    }
}
