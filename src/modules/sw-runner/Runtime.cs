using SolidWorks.Interop.sldworks;
using SolidWorks.Interop.swconst;
using System.Collections.Generic;
using System.Collections;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Runtime.InteropServices.ComTypes;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text.RegularExpressions;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System;
using BackgroundDesktop = SwRunner.BackgroundDesktop;
using Map = System.Collections.Generic.Dictionary<string,object>;
using Environment = System.Environment;

// Resident hosts keep different csc input lists. Only Runtime.cs is guaranteed
// to be present. Keep the complete runner here, including its dedicated desktop.

#region Runtime
internal static class Runtime {
    internal static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength=32000000 };
    [DllImport("ole32.dll")] static extern int GetRunningObjectTable(int res,out IRunningObjectTable table);
    [DllImport("ole32.dll")] static extern int CreateBindCtx(int res,out IBindCtx ctx);

    [DllImport("user32.dll")] static extern int GetGuiResources(IntPtr process,int flags);

    // Leave headroom below the observed 22 GiB idle failure and default 10k GUI quotas.
    sealed class Resources {
        public long privateBytes,workingSetBytes;
        public int handles,gdi,user;
        public bool recycleRecommended { get { return privateBytes>=16L*1024*1024*1024 || gdi>=8500 || user>=8500; } }
        internal Resources(int pid) {
            using(var p=Process.GetProcessById(pid)) {
                privateBytes=p.PrivateMemorySize64;workingSetBytes=p.WorkingSet64;
                handles=p.HandleCount;gdi=GetGuiResources(p.Handle,0);user=GetGuiResources(p.Handle,1);
            }
        }
    }
    static bool Acquire(Mutex gate,int wait) {
        try { return gate.WaitOne(wait); } catch(AbandonedMutexException){return true;}
    }
    // The dedicated desktop and the runner mutex are independent of sw-mcp.
    static bool RetireIdle(ISldWorks app,int pid,Map q) {
        using(var p=Process.GetProcessById(pid)) {
            if(q.ContainsKey("expectedPid") && (int)q["expectedPid"]!=pid)return false;
            if(q.ContainsKey("idleBefore")){
                var cutoff=DateTime.Parse((string)q["idleBefore"]).ToUniversalTime();
                string live=Path.Combine(Preview.Root,"live");
                if(p.StartTime.ToUniversalTime()>cutoff || File.GetLastWriteTimeUtc(Path.Combine(live,"status.json"))>cutoff
                    || File.GetLastWriteTimeUtc(Path.Combine(live,"index.json"))>cutoff)return false;
            }
            if(!BackgroundDesktop.Owns(pid) || !SwSdk.Same(p.MainModule.FileName,BackgroundDesktop.Exe)
                || app.GetProcessID()!=pid || app.GetDocumentCount()!=0 || SwSdk.Docs(app).Count()!=0
                || !Instances().SequenceEqual(new[]{pid}))return false;
            try { app.ExitApp(); }
            catch(COMException) { if(!p.WaitForExit(3000))throw; }
            finally { Marshal.FinalReleaseComObject(app); }
            if(!p.WaitForExit(30000))throw new TimeoutException("SW_RETIRE_TIMEOUT: "+pid);
            SwSdk.Check(Instances().Length==0,"SW_BACKGROUND_CHANGED: "+pid);
            return true;
        }
    }
    static object Busy(bool retire) {
        string code=retire?"SW_RETIRE_BUSY":"SW_BUSY";
        return new{ok=false,pass=false,code,error=code,locked=true};
    }
    static Map Status(bool locked,ISldWorks app=null) {
        var owned=new List<int>();var others=new List<int>();
        foreach(var p in Process.GetProcessesByName("SLDWORKS"))
            using(p)(BackgroundDesktop.Owns(p.Id)?owned:others).Add(p.Id);
        var row=new Map{{"running",owned.Count>0},{"locked",locked},{"pids",owned},{"foregroundPids",others},
            {"rot",locked?(object)"busy":app!=null},{"backgroundPid",null},{"background",owned.Count==1},
            {"desktop",BackgroundDesktop.Name},{"temp",BackgroundDesktop.Temp},{"documents",new string[0]}};
        if(owned.Count==1) {
            int pid=owned[0];row["backgroundPid"]=row["pid"]=pid;
            try {
                row["resources"]=new Resources(pid);
                row["journalWarning"]=BackgroundDesktop.JournalWarning(pid,false);
                using(var p=Process.GetProcessById(pid))row["processStartedAt"]=p.StartTime.ToUniversalTime().ToString("o");
            }catch(ArgumentException){}
        }
        if(app!=null) {
            row["version"]=app.RevisionNumber();row["documentCount"]=app.GetDocumentCount();
            row["documents"]=SwSdk.Docs(app).Select(d=>new{title=d.GetTitle(),path=d.GetPathName(),readOnly=d.IsOpenedReadOnly(),dirty=d.GetSaveFlag()}).ToArray();
        }
        return row;
    }

    static ISldWorks Attach(int pid) {
        IRunningObjectTable table; IBindCtx ctx=null; IEnumMoniker e=null;
        Marshal.ThrowExceptionForHR(GetRunningObjectTable(0,out table));
        try {
            Marshal.ThrowExceptionForHR(CreateBindCtx(0,out ctx));
            table.EnumRunning(out e);
            var item=new IMoniker[1];
            while(e.Next(1,item,IntPtr.Zero)==0) {
                try {
                    string name;
                    try { item[0].GetDisplayName(ctx,null,out name); } catch(COMException){continue;}
                    // A generic COM registration may belong to the user's session.
                    if(!String.Equals(name.TrimStart('!'),"SolidWorks_PID_"+pid,StringComparison.OrdinalIgnoreCase))continue;
                    object app; Marshal.ThrowExceptionForHR(table.GetObject(item[0],out app));
                    var s=app as ISldWorks;
                    if(s!=null && s.GetProcessID()==pid) return s;
                } finally {Marshal.ReleaseComObject(item[0]);}
            }
            return null;
        } finally {
            if(e!=null)Marshal.ReleaseComObject(e);
            if(ctx!=null)Marshal.ReleaseComObject(ctx);
            Marshal.ReleaseComObject(table);
        }
    }
    static ISldWorks Connect(int pid, bool starting) {
        var elapsed=Stopwatch.StartNew();
        do {
            try {
                if(starting)BackgroundDesktop.JournalWarning(pid,true);
                var app=BackgroundDesktop.Owns(pid)?Attach(pid):null;
                if(app!=null) {
                    string version=app.RevisionNumber();
                    SwSdk.Check(version.StartsWith("34."),"Expected SW 2026, got "+version);
                    SwSdk.Check(Instances().SequenceEqual(new[]{pid}),"SW_BACKGROUND_CHANGED: "+pid);
                    app.GetDocumentCount();
                    return app;
                }
            } catch(COMException) { }
            Thread.Sleep(300);
        } while(elapsed.Elapsed.TotalSeconds<(starting?140:5));
        throw new Exception("ROT: SOLIDWORKS PID "+pid+" unavailable on dedicated desktop");
    }
    static int[] Instances() {
        var ids=new List<int>();
        foreach(var p in Process.GetProcessesByName("SLDWORKS"))
            using(p)if(BackgroundDesktop.Owns(p.Id))ids.Add(p.Id);
        return ids.ToArray();
    }

    // Check compiler-emitted type references, not strings in comments/source.
    // No references to COM, IO, Reflection, dynamic binding, threads or process APIs.
    static MethodInfo Script(string entry) {
        var asm=Assembly.Load(File.ReadAllBytes("Mechanism.dll"));
        var allowed=new HashSet<string>(("Object String Char Boolean Byte SByte Int16 Int32 Int64 UInt16 UInt32 UInt64 "+
          "Single Double Decimal Math Convert Array Enum ValueType Nullable Tuple KeyValuePair Console StringComparer "+
          "Exception InvalidOperationException ArgumentException ArgumentOutOfRangeException ArithmeticException "+
          "DivideByZeroException FormatException NotSupportedException OverflowException Func Action Predicate Comparison "+
          "Delegate MulticastDelegate IDisposable IComparable IConvertible IEquatable IFormattable IFormatProvider "+
          "Collections.IEnumerable Collections.IEnumerator Collections.Generic.List Collections.Generic.IList Collections.Generic.IEnumerable "+
          "Collections.Generic.ICollection Collections.Generic.Dictionary Collections.Generic.KeyValuePair Collections.Generic.IEnumerator "+
          "Collections.Generic.HashSet Collections.Generic.Queue Collections.Generic.Stack Collections.Generic.IComparer Collections.Generic.IEqualityComparer "+
          "Collections.Generic.EqualityComparer Collections.Generic.Comparer Linq.Enumerable Linq.IOrderedEnumerable Linq.IGrouping "+
          "Text.StringBuilder Globalization.CultureInfo Globalization.NumberStyles StringComparison StringSplitOptions MidpointRounding "+
          "Diagnostics.DebuggableAttribute Diagnostics.DebuggerBrowsableAttribute Diagnostics.DebuggerBrowsableState Diagnostics.DebuggerHiddenAttribute "+
          "Runtime.CompilerServices.CompilerGeneratedAttribute Runtime.CompilerServices.ExtensionAttribute Runtime.CompilerServices.RuntimeCompatibilityAttribute "+
          "Runtime.CompilerServices.CompilationRelaxationsAttribute Runtime.CompilerServices.RuntimeHelpers RuntimeFieldHandle "+
          "Runtime.CompilerServices.DecimalConstantAttribute ParamArrayAttribute").Split(' ').Select(n=>"System."+n));
        for(int i=1;;i++) {
            Type t;
            try { t=asm.ManifestModule.ResolveType(0x01000000+i); } catch(ArgumentOutOfRangeException) { break; }
            if(t==typeof(SwSdk))continue;
            while(t.IsNested)t=t.DeclaringType;
            SwSdk.Check(allowed.Contains(t.FullName.Split('`')[0]),"SW_SCRIPT: type denied: "+t.FullName);
        }
        var flags=BindingFlags.Public|BindingFlags.NonPublic|BindingFlags.Instance|BindingFlags.Static|BindingFlags.DeclaredOnly;
        foreach(var type in asm.GetTypes()) {
            SwSdk.Check(!type.IsExplicitLayout && !type.IsImport && !type.IsSubclassOf(typeof(Delegate)), "SW_SCRIPT: invalid type");
            foreach(var method in type.GetMethods(flags))
                SwSdk.Check((method.Attributes&MethodAttributes.PinvokeImpl)==0 && method.Name!="Finalize","SW_SCRIPT: invalid method");
        }
        int dot=entry.LastIndexOf('.');
        var fn=asm.GetType(entry.Substring(0,dot),true).GetMethod(entry.Substring(dot+1),BindingFlags.Public|BindingFlags.Static);
        SwSdk.Check(fn!=null && fn.ReturnType==typeof(void) && fn.GetParameters().Select(p=>p.ParameterType).SequenceEqual(new[]{typeof(SwSdk)}),
            "Expected public static void "+entry+"(SwSdk s)");
        return fn;
    }

    static object Execute(Map q) {
        string mode=(string)q["mode"];
        bool status=mode=="sw_status", preview=mode=="on-demand";
        // Older hosts omit stop. A status query must opt in to either lifecycle action.
        bool stop=status && q.ContainsKey("stop") && (bool)q["stop"];
        bool startRequested=status && q.ContainsKey("start") && (bool)q["start"];
        int ms=status ? 0 : (int)q["timeout"];
        MethodInfo script=mode=="sw_run"?Script((string)q["entry"]):null;
        using(var gate=new Mutex(false,@"Local\DshSwRunner2026")) {
            if(!Acquire(gate,status||preview?0:Math.Min(ms,180000))) {
                if(stop||preview)return Busy(stop);
                if(status)return Status(true);
                throw new TimeoutException("SW_LOCK: busy");
            }
            try {
                var pids=Instances();
                if(pids.Length>1)return new{ok=false,pass=false,locked=false,pids,error="SW_MULTIPLE_INSTANCES",scope="background"};
                bool start=pids.Length==0;
                if(start && status && (stop || !startRequested)) {
                    var state=Status(false);if(stop)state["stopped"]=false;return state;
                }
                if(!status)Preview.Stage(start?"starting":"connecting",start?0:pids[0]);
                int pid=start?BackgroundDesktop.Start():pids[0];
                if(!status)Preview.Stage("connecting",pid);
                ISldWorks app;
                try { app=Connect(pid,start); }
                catch(Exception ex) {
                    var unavailable=Status(false);
                    unavailable["ok"]=unavailable["pass"]=false;
                    unavailable["error"]=ex.Message;
                    return unavailable;
                }
                if(!status || start || stop)BackgroundDesktop.JournalWarning(pid,true);
                if(stop){
                    try {if(!RetireIdle(app,pid,q))return Busy(true);}
                    catch(TimeoutException ex) {
                        return new {ok=false,pass=false,stopped=false,code="SW_RETIRE_TIMEOUT",pid,error=ex.Message,
                            message="后台 SW 已收到关闭请求，30 秒后进程 "+pid+" 仍在运行。"};
                    }
                    var state=Status(false);state["stopped"]=true;state["retiredPid"]=pid;return state;
                }
                if(status)return Status(false,app);
                if(preview && (app.GetDocumentCount()!=0 || SwSdk.Docs(app).Any()))return Busy(false);
                var resources=new Resources(pid);
                if(!start && resources.recycleRecommended) {
                    if(!RetireIdle(app,pid,q))return Busy(false);
                    Console.Error.WriteLine("SW_RECYCLED pid="+pid+" "+Json.Serialize(resources));
                    pid=BackgroundDesktop.Start();
                    app=Connect(pid,true);
                }
                SwSdk.Check(BackgroundDesktop.Owns(pid),"SW_FOREGROUND: use the dedicated desktop only");
                var sdk=new SwSdk(app,(string)q["workspace"],(string)q["dir"],q.ContainsKey("parameters")?(Map)q["parameters"]:new Map(),mode);
                var thread=Thread.CurrentThread;
                try {
                    using(var timer=new Timer(_=>thread.Abort(),null,ms,Timeout.Infinite)) {
                        Preview.Stage(mode=="sw_run"?"modeling":"opening",pid);
                        if(mode=="sw_verify")return SwVerify.Run(sdk,q);
                        var result=new Map{{"pid",pid},{"version",app.RevisionNumber()},{"files",sdk.Files}};
                        if(preview) {
                            string target=(string)q["target"];
                            sdk.Open(target,true);
                            result["readOnly"]=sdk.Doc.IsOpenedReadOnly();
                            SwSdk.Check(sdk.Doc.ForceRebuild3(false) && sdk.Doc.EditRebuild3(),"SW_PREVIEW_REBUILD");
                            sdk.Preview.Saved(target);
                            if(sdk.Preview.Warning!=null){
                                result["ok"]=false;result["code"]="SW_PREVIEW_FAILED";result["error"]=sdk.Preview.Warning;
                            }
                        }else {
                            try{script.Invoke(null,new object[]{sdk});}
                            catch(TargetInvocationException ex){
                                var locked=ex.InnerException as SwFileLocked;
                                if(locked==null)throw;
                                result["ok"]=result["pass"]=false;result["code"]="SW_FILE_LOCKED";
                                result["error"]=locked.Message;result["path"]=locked.FilePath;
                            }
                        }
                        sdk.Preview.Report(result);return result;
                    }
                } catch(ThreadAbortException) { Thread.ResetAbort();throw new TimeoutException("SW_TIMEOUT "+ms+"ms"); }
                finally { sdk.CloseOwned(); }
            } finally { gate.ReleaseMutex(); }
        }
    }
    [STAThread] static int Main(string[] args) {
        try {
            Console.OutputEncoding=new UTF8Encoding(false);
            var redirected=BackgroundDesktop.Enter(args);
            if(redirected.HasValue)return redirected.Value;
            Thread.CurrentThread.CurrentCulture=System.Globalization.CultureInfo.InvariantCulture;
            var q=Json.Deserialize<Map>(File.ReadAllText("request.json"));
            File.WriteAllText("result.json",Json.Serialize(Execute(q)));
            return 0;
        } catch(Exception e) { Console.Error.WriteLine(e);return 1; }
    }
}
#endregion

#region SwSdk
internal sealed class SwFileLocked : IOException {
    internal readonly string FilePath;
    internal SwFileLocked(string file):base("SW_FILE_LOCKED: "+file){FilePath=file;}
    internal static void CheckTarget(string file) {
        if(File.Exists(Path.Combine(Path.GetDirectoryName(file),"~$"+Path.GetFileName(file))))throw new SwFileLocked(file);
        if(!File.Exists(file))return;
        try {using(var handle=File.Open(file,FileMode.Open,FileAccess.Write,FileShare.ReadWrite|FileShare.Delete)){}}
        catch(IOException e) {if(Sharing(e))throw new SwFileLocked(file);throw;}
    }
    internal static bool Sharing(Exception e) {int code=e.HResult&65535;return code==32||code==33;}
}

// C# 5. Lengths in mm, angles in degrees. Public methods expose no COM handles.
public sealed class SwSdk {
    internal const double u=.001, rad=Math.PI/180;
    const string template=@"C:\ProgramData\SOLIDWORKS\SOLIDWORKS 2026\templates\gb_";
    internal readonly ISldWorks App;
    internal IModelDoc2 Doc;
    internal readonly List<string> Files=new List<string>();
    internal readonly Preview Preview;
    readonly Map parameters;
    readonly string root;
    readonly HashSet<IModelDoc2> prior;
    readonly List<IEntity> faces=new List<IEntity>();
    readonly Dictionary<string,IDimension> drivers=new Dictionary<string,IDimension>();
    readonly Dictionary<string,double> units=new Dictionary<string,double>();
    public string OutDir { get; private set; }
    internal IAssemblyDoc Assy { get { return (IAssemblyDoc)Doc; } }
    ISketchManager Sk { get { return Doc.SketchManager; } }
    IFeatureManager Ft { get { return Doc.FeatureManager; } }
    internal static void Check(bool ok,string why) { if(!ok)throw new InvalidOperationException(why); }
    internal static object[] Items(object data) { return (object[])data??new object[0]; }
    internal static IEnumerable<IModelDoc2> Docs(ISldWorks app) { return Items(app.GetDocuments()).Cast<IModelDoc2>(); }
    internal static bool Same(string a,string b) { return String.Equals(a,b,StringComparison.OrdinalIgnoreCase); }
    internal SwSdk(ISldWorks app,string workspace,string dir,Map values,string source) {
        root=Path.GetFullPath(workspace).TrimEnd('\\')+"\\";
        App=app; OutDir=Path.GetFullPath(dir).TrimEnd('\\'); parameters=values;
        prior=new HashSet<IModelDoc2>(Docs(app));
        Directory.CreateDirectory(OutDir);
        Preview=new Preview(this,source);
    }
    public double Param(string key) { return Convert.ToDouble(parameters[key]); }
    public string Text(string key) { return Convert.ToString(parameters[key]); }
    public object Parameter(string key) { return parameters[key]; }
    [DllImport("kernel32.dll",SetLastError=true)]
    static extern bool GetFileInformationByHandle(IntPtr handle,[Out] uint[] info);
    internal string Output(string path,params string[] extensions) {
        string file=Path.GetFullPath(Path.Combine(OutDir,path));
        Check(file.StartsWith(root,StringComparison.OrdinalIgnoreCase) &&
            !Regex.IsMatch(file.Substring(root.Length),@"(?i)^(dsh插件|工程提示词|竹序-SW\\原型|竹序-SW\\reports\\v2-z1\.draftboard)(\\|$)"),
            "SW_PATH: frozen output "+path);
        Check(file.StartsWith(OutDir+"\\",StringComparison.OrdinalIgnoreCase) && extensions.Any(e=>Same(Path.GetExtension(file),e)),
            "SW_PATH: outside OutDir or invalid extension: "+path);
        string at=root;
        foreach(string segment in file.Substring(root.Length).Split('\\')) {
            Check(!Regex.IsMatch(segment,@"(?i)[:~]|[ .]$|^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\.|$)"),"SW_PATH: "+segment);
            at=Path.Combine(at,segment);
            if(File.Exists(at)||Directory.Exists(at))
                Check((File.GetAttributes(at)&FileAttributes.ReparsePoint)==0,"SW_PATH: reparse point "+at);
        }
        if(extensions.Any(e=>Same(e,".sldprt")||Same(e,".sldasm")) &&
            !(Doc!=null && !Doc.IsOpenedReadOnly() && Same(file,Doc.GetPathName()) && !prior.Contains(Doc)))SwFileLocked.CheckTarget(file);
        if(File.Exists(file))using(var f=File.Open(file,FileMode.Open,FileAccess.Read,FileShare.ReadWrite|FileShare.Delete)) {
            var info=new uint[13];
            Check(GetFileInformationByHandle(f.SafeFileHandle.DangerousGetHandle(),info)&&info[10]==1,"SW_PATH: linked "+file);
        }
        Directory.CreateDirectory(Path.GetDirectoryName(file));
        return file;
    }
    internal string Local(string path) {
        var file=Path.GetFullPath(Path.Combine(OutDir,path));
        Check(Regex.IsMatch(file,@"(?i)^[a-z]:\\[^:]+\.sld(prt|asm)$") && File.Exists(file),"Missing local model "+file);
        return file;
    }
    internal IModelDoc2 Existing(string file) {
        return Docs(App).FirstOrDefault(d=>Same(d.GetPathName(),file));
    }
    internal void CloseForVerification(string file) {
        var m=Existing(file);
        if(m==null)return;
        Check(!m.GetSaveFlag(),"Target has unsaved edits: "+file);
        prior.Remove(m); App.CloseDoc(m.GetTitle());
        Check(Existing(file)==null,"Target in use: "+file);
    }
    public void CloseOwned() {
        for(int i=0;i<3;i++) {
            var docs=Docs(App).Where(d=>!prior.Contains(d)).ToList();
            if(docs.Count==0)break;
            foreach(var m in docs.OrderByDescending(d=>d.GetType()).ToArray())
                if(Docs(App).Contains(m))App.CloseDoc(m.GetTitle());
        }
        Doc=null; faces.Clear();drivers.Clear();units.Clear();
        Check(Docs(App).All(d=>prior.Contains(d)),"SW_CLEANUP: remaining owned documents");
    }
    void Activate(IModelDoc2 m) {
        int err=0;
        if((IModelDoc2)App.ActiveDoc!=m)App.ActivateDoc3(m.GetTitle(),false,2,ref err);
        Check((IModelDoc2)App.ActiveDoc==m,"ActivateDoc3 "+m.GetTitle()+" err="+err);
        Doc=m;drivers.Clear();units.Clear();
    }
    void New(bool part) {
        var m=(IModelDoc2)App.NewDocument(template+(part?"part.prtdot":"assembly.asmdot"),0,0,0);
        Check(m!=null && m.GetType()==(part?1:2) && m.GetPathName()=="","NewDocument failed");
        Activate(m);faces.Clear();
        m.Extension.SetUserPreferenceToggle((int)swUserPreferenceToggle_e.swDisplayOrigins,0,false);
    }
    public void NewPart() { New(true); }
    // 预载全部引用再插组件，最后选面。切换文档后重新取几何句柄。
    public void NewAssembly(params string[] paths) {
        foreach(string path in paths.Distinct())if(Existing(Local(path))==null)Open(path);
        New(false);
    }
    public int Open(string path,bool readOnly=true) {
        string file=Local(path); int err=0,warn=0;
        Check(Existing(file)==null && !Docs(App).Any(d=>Same(Path.GetFileName(d.GetPathName()),Path.GetFileName(file))),"Already open "+file);
        if(!readOnly)Output(file,".sldasm",".sldprt");
        int type=Same(Path.GetExtension(file),".sldasm")?2:1;
        IModelDoc2 m;
        try {m=(IModelDoc2)App.OpenDoc6(file,type,readOnly?3:1,"",ref err,ref warn);}
        catch(COMException e){if(!readOnly && SwFileLocked.Sharing(e))throw new SwFileLocked(file);throw;}
        if(!readOnly && ((err&24)!=0 || (m!=null && m.IsOpenedReadOnly())))throw new SwFileLocked(file);
        Check(m!=null && err==0 && Same(m.GetPathName(),file),"OpenDoc6 "+file+" err="+err+" warn="+warn);
        Check(!readOnly || m.IsOpenedReadOnly(),"Read-only open failed "+file);
        Activate(m);faces.Clear();return warn;
    }
    void Store(string file,bool copy,bool record=true) {
        Check(Doc==(IModelDoc2)App.ActiveDoc && !prior.Contains(Doc),"Inactive or unowned document");
        int err=0,warn=0;
        Doc.ClearSelection2(true);
        bool ok;
        try {ok=Doc.Extension.SaveAs3(file,0,copy?3:1,null,null,ref err,ref warn);}
        catch(COMException e){if(!copy && SwFileLocked.Sharing(e))throw new SwFileLocked(file);throw;}
        if(!copy && (err&18)!=0)throw new SwFileLocked(file);
        Check(ok && err==0 && File.Exists(file) && new FileInfo(file).Length>0,"SaveAs3 "+file+" err="+err+" warn="+warn);
        if(record)Files.Add(file);
    }
    public void Save(string path) {
        var file=Output(path,Doc.GetType()==1?".sldprt":".sldasm");
        Check(!Doc.IsOpenedReadOnly() && Doc.EditRebuild3(),"Save: read-only or rebuild failed");
        Store(file,false);
        Preview.Saved(file);
    }
    internal void ExportStep(string file) { Store(file,true,false); }
    public void SaveStep(string path) {
        var file=Output(path,".step",".stp");
        if(Preview.Reuse(file))Files.Add(file);else Store(file,true);
        Preview.SavedStep(file);
    }
    public void Shot(string path,string view="iso") {
        string[] views={"","front","back","left","right","top","bottom","iso","trimetric","dimetric"};
        int n=Array.IndexOf(views,view.ToLowerInvariant());Check(n>0,"Unknown view "+view);
        Doc.ClearSelection2(true);Doc.ShowNamedView2("",n);Doc.ViewZoomtofit2();
        ((IModelView)Doc.ActiveView).DisplayMode=5;Doc.GraphicsRedraw2();
        string file=Output(path,".png");
        Store(file,true);
        Preview.Shot(file);
    }

    // Front=0, Top=1, Right=2. Ext/Cut consume the active profile from start to end.
    public void Begin(int plane=0) {
        Doc.ClearSelection2(true);
        for(IFeature f=(IFeature)Doc.FirstFeature();f!=null;f=(IFeature)f.GetNextFeature()) {
            if(f.GetTypeName2()!="RefPlane" || plane--!=0)continue;
            Check(f.Select2(false,0),"Select plane");Sk.InsertSketch(true);
            Sk.AddToDB=true;Sk.DisplayWhenAdded=false;return;
        }
        throw new ArgumentException("Plane 0/1/2");
    }
    public void End() { Sk.DisplayWhenAdded=true;Sk.AddToDB=false;Doc.ClearSelection2(true); }
    public void Line(double x,double y,double x2,double y2) {
        Check(Sk.CreateLine(x*u,y*u,0,x2*u,y2*u,0)!=null,"Line");
    }
    public void Arc(double x,double y,double x2,double y2,double midX,double midY) {
        Check(Sk.Create3PointArc(x*u,y*u,0,x2*u,y2*u,0,midX*u,midY*u,0)!=null,"Arc");
    }
    public void Circle(double x,double y,double r) { Check(Sk.CreateCircleByRadius(x*u,y*u,0,r*u)!=null,"Circle"); }
    public void Poly(params double[] xy) {
        Check(xy.Length>=6 && xy.Length%2==0,"Poly: xy pairs");
        for(int i=0;i<xy.Length;i+=2)Line(xy[i],xy[i+1],xy[(i+2)%xy.Length],xy[(i+3)%xy.Length]);
    }
    public void Slot(double x,double y,double width,double length) {
        double r=width/2,a=y+(length-width)/2,b=2*y-a;Check(length>width,"Slot length");
        Arc(x-r,a,x+r,a,x,a+r);Line(x+r,a,x+r,b);Arc(x+r,b,x-r,b,x,b-r);Line(x-r,b,x-r,a);
    }
    public void Spline(params double[] xy) {
        Check(xy.Length>=6 && xy.Length%2==0,"Spline: xy pairs");
        var p=new List<double>();for(int i=0;i<xy.Length;i+=2)p.AddRange(new[]{xy[i]*u,xy[i+1]*u,0});
        Check(Sk.CreateSpline2(p.ToArray(),true)!=null,"Spline");
    }
    void Finish(IFeature f,string name) {
        Check(f!=null,"Feature failed "+name);
        bool w;int e=f.GetErrorCode2(out w);Check(e==0 && !w,"Feature "+name+" error="+e);
        f.Name=name;Doc.ClearSelection2(true);Check(f.Name==name,"Invalid or duplicate feature name "+name);
    }
    public void Ext(string name,double start,double end,bool merge=true) {
        End();Finish(Ft.FeatureExtrusion3(true,false,end<start,0,0,Math.Abs(end-start)*u,0,false,false,false,false,
            0,0,false,false,false,false,merge,true,true,start==0?0:3,Math.Abs(start)*u,start<0),name);
    }
    public void Cut(string name,double start,double end) {
        End();Finish(Ft.FeatureCut4(true,false,end>start,0,0,Math.Abs(end-start)*u,0,false,false,false,false,
            0,0,false,false,false,false,false,true,true,false,false,false,start==0?0:3,Math.Abs(start)*u,start<0,false),name);
    }
    public void Turn(string name,double degrees=360) {
        Sk.CreateCenterLine(0,-.08,0,0,.08,0);End();
        Finish(Ft.FeatureRevolve2(true,true,false,false,false,false,0,0,degrees*rad,0,false,false,0,0,0,0,0,true,true,true),name);
    }
    public void Profile(string name) {
        var f=(IFeature)Sk.ActiveSketch;End();Sk.InsertSketch(true);Finish(f,name);
    }
    IFeature Feature(string name) {
        for(IFeature f=(IFeature)Doc.FirstFeature();f!=null;f=(IFeature)f.GetNextFeature())if(f.Name==name)return f;
        throw new ArgumentException("Unknown feature "+name);
    }
    public void Sweep(string name,string path,double diameter,bool merge=true) { SweepCore(name,null,path,diameter,0,merge); }
    public void Twist(string name,string profile,string path,double degrees,bool merge=true) { SweepCore(name,profile,path,0,degrees,merge); }
    void SweepCore(string name,string profile,string path,double diameter,double twist,bool merge) {
        Doc.ClearSelection2(true);
        if(profile!=null)Check(Feature(profile).Select2(false,1),"Profile");
        Check(Feature(path).Select2(true,4),"Path");
        // SW 2026 normalizes a signed angle to its magnitude on a full rebuild.
        // Persist the sign on the sweep definition, leaving path direction unchanged.
        int control=twist==0 ? 0 : (int)swTwistControlType_e.swTwistControlConstantTwistAlongPath;
        var feature=Ft.InsertProtrusionSwept4(false,false,control,true,false,0,0,false,0,0,0,0,
            merge,true,true,Math.Abs(twist)*rad,true,profile==null,diameter*u,0);
        if(twist<0 && feature!=null) {
            var data=(ISweepFeatureData)feature.GetDefinition();
            Check(data!=null && data.AccessSelections(Doc,null),"Access sweep "+name);
            try { data.D1ReverseTwistDir=true; }
            catch { data.ReleaseSelectionAccess();throw; }
            // ModifyDefinition consumes selection access. The getter alone is unreliable
            // for one-way sweeps, so verify handedness on rebuilt STEP sections.
            Check(feature.ModifyDefinition(data,Doc,null),"Reverse sweep "+name);
            Check(Doc.EditRebuild3(),"Rebuild sweep "+name);
        }
        Finish(feature,name);
    }
    public void Disk(string name,double x,double y,double r,double z0,double z1) { Begin();Circle(x,y,r);Ext(name,z0,z1); }
    public void Ring(string name,double x,double y,double r,double inner,double z0,double z1) { Begin();Circle(x,y,r);Circle(x,y,inner);Ext(name,z0,z1); }
    public void Bore(string name,double x,double y,double r,double z0,double z1) { Begin();Circle(x,y,r);Cut(name,z0,z1); }
    public void Slab(string name,double x,double y,double w,double h,double z0,double z1) {
        Begin();Poly(x-w/2,y-h/2,x+w/2,y-h/2,x+w/2,y+h/2,x-w/2,y+h/2);Ext(name,z0,z1);
    }
    public void Notch(string name,double x,double y,double w,double h,double z0,double z1) {
        Begin();Poly(x-w/2,y-h/2,x+w/2,y-h/2,x+w/2,y+h/2,x-w/2,y+h/2);Cut(name,z0,z1);
    }
    public void Eq(string name,string expr) {
        Check(Regex.IsMatch(name,@"^[\w .@-]+$") && Regex.IsMatch(expr,@"^[\w "".+*/^(),@%-]+$"),"Equation syntax");
        var eq=(IEquationMgr)Doc.GetEquationMgr();
        Check(eq.Add2(-1,"\""+name+"\" = "+expr,true)>=0 && Doc.EditRebuild3(),"Equation "+name);
    }
    public void Link(string feature,string variable,string dimension="D1") { Eq(dimension+"@"+feature,"\""+variable+"\""); }
    public void Dim(string name,double mm,string feature,string dimension="D1") { Eq(name,mm+"mm");Link(feature,name,dimension); }
    public void SetMaterial(string name,string database="solidworks materials.sldmat") {
        Check(database==Path.GetFileName(database)&&Same(Path.GetExtension(database),".sldmat"),"Material library");
        var part=(IPartDoc)Doc;string db;
        part.SetMaterialPropertyName2("",@"C:\Program Files\SOLIDWORKS Corp\SOLIDWORKS\lang\chinese-simplified\sldmaterials\"+database,name);
        Check(part.GetMaterialPropertyName2("",out db)==name,"Material "+name);
    }
    public void Color(double r,double g,double b) { Doc.MaterialPropertyValues=new[]{r,g,b,.58,.83,.41,.32,0,0}; }
    static IEnumerable<IBody2> Bodies(IModelDoc2 m) { return Items(((IPartDoc)m).GetBodies2(0,false)).Cast<IBody2>(); }
    public Map MeasurePart() {
        var bodies=Bodies(Doc).ToArray();Check(bodies.Length>0,"No solid bodies");
        var box=new double[6];
        for(int i=0;i<6;i++) {
            int j=i%3,k=i<3?-1:1;
            box[i]=k*bodies.Max(b=>{
                double x,y,z;Check(b.GetExtremePoint(j==0?k:0,j==1?k:0,j==2?k:0,out x,out y,out z),"Extreme point");
                return k*new[]{x,y,z}[j]/u;
            });
        }
        int status;var mass=(double[])Doc.Extension.GetMassProperties2(2,out status,false);
        Check(status==0 && mass!=null && mass[3]>0,"Mass status="+status);
        return new Map{{"solids",bodies.Length},{"bboxMm",box},{"volumeMm3",mass[3]*1e9},{"centroidMm",mass.Take(3).Select(x=>x/u).ToArray()}};
    }

    // Components are identified by their SW instance names. Faces use local
    // part coordinates and transient handles, valid until a document change.
    internal IComponent2[] Components() { return Items(Assy.GetComponents(false)).Cast<IComponent2>().ToArray(); }
    internal IComponent2 Component(string id) {
        var all=Components();
        var matches=all.Where(c=>Same(c.Name2,id)).ToArray();
        if(matches.Length==0)matches=all.Where(c=>Same(Path.GetFileNameWithoutExtension(c.GetPathName()),id)).ToArray();
        Check(matches.Length==1,"Expected one instance "+id+" found "+matches.Length);
        return matches[0];
    }
    void Fix(IComponent2 c,bool value) {
        if(c.IsFixed()==value)return;
        Doc.ClearSelection2(true);Check(c.Select4(false,null,false),"Select "+c.Name2);
        if(value)Assy.FixComponent();else Assy.UnfixComponent();
        Doc.ClearSelection2(true);Check(c.IsFixed()==value,"Fix "+c.Name2);
    }
    public string Insert(string path,double x=0,double y=0,double z=0,double rx=0,double ry=0,double rz=0,bool fix=false) {
        var file=Local(path);var assembly=Doc;
        if(Existing(file)==null) { Open(file);Activate(assembly); }
        var c=(IComponent2)Assy.AddComponent5(file,0,"",false,"",x*u,y*u,z*u);
        Check(c!=null && Same(c.GetPathName(),file) && !c.IsVirtual,"Insert "+file);
        Fix(c,false);
        double a=Math.Cos(rx*rad),b=Math.Sin(rx*rad),d=Math.Cos(ry*rad),e=Math.Sin(ry*rad),f=Math.Cos(rz*rad),g=Math.Sin(rz*rad);
        var matrix=new[]{d*f,d*g,-e,b*e*f-a*g,b*e*g+a*f,b*d,a*e*f+b*g,a*e*g-b*f,a*d,x*u,y*u,z*u,1,0,0,0};
        c.Transform2=(MathTransform)((IMathUtility)App.GetMathUtility()).CreateTransform(matrix);
        Check(Doc.EditRebuild3(),"Rebuild "+c.Name2);Fix(c,fix);return c.Name2;
    }
    int Face(string id,Func<IFace2,ISurface,bool> predicate,string tag) {
        var c=Component(id);
        foreach(var f in Bodies((IModelDoc2)c.GetModelDoc2()).SelectMany(b=>Items(b.GetFaces()).Cast<IFace2>()).OrderByDescending(f=>f.GetArea())) {
            if(!predicate(f,(ISurface)f.GetSurface()))continue;
            var ent=(IEntity)c.GetCorrespondingEntity(f);
            Check(ent!=null,"Corresponding face "+id);faces.Add(ent);return faces.Count-1;
        }
        throw new ArgumentException(id+" missing "+tag);
    }
    // dir 0/1/2 = X/Y/Z. x,y,z is a point on the local cylinder axis.
    public int CylFace(string id,double radius,int dir=2,double x=0,double y=0,double z=0) {
        return Face(id,(f,s)=>{
            if(!s.IsCylinder())return false;
            var p=(double[])s.CylinderParams;var center=new[]{x,y,z};
            return Math.Abs(Math.Abs(p[dir+3])-1)<1e-7 && Math.Abs(p[6]/u-radius)<1e-5
                && Enumerable.Range(0,3).All(i=>i==dir || Math.Abs(p[i]/u-center[i])<1e-5);
        },"cylinder R"+radius);
    }
    public int Axis(string id,double radius,int dir=2,double x=0,double y=0,double z=0) { return CylFace(id,radius,dir,x,y,z); }
    public int PlaneFace(string id,double value,int dir=2,int sign=0) {
        return Face(id,(f,s)=>s.IsPlane() && Math.Abs(Math.Abs(((double[])f.Normal)[dir])-1)<1e-7
            && (sign==0 || Math.Sign(((double[])f.Normal)[dir])==sign)
            && Math.Abs(((double[])s.PlaneParams)[dir+3]/u-value)<1e-5,"plane "+dir+"="+value);
    }
    public int EndFace(string id,double value,int dir=2) { return PlaneFace(id,value,dir); }
    public int Edge(string id,int dir,double x,double y,double z) {
        var c=Component(id);var point=new[]{x,y,z};
        foreach(var b in Bodies((IModelDoc2)c.GetModelDoc2()))foreach(IEdge edge in Items(b.GetEdges())) {
            if(!((ICurve)edge.GetCurve()).IsLine())continue;
            var a=(double[])((IVertex)edge.GetStartVertex()).GetPoint();
            var d=(double[])((IVertex)edge.GetEndVertex()).GetPoint();
            if(!Enumerable.Range(0,3).All(k=>k==dir ? (a[k]/u-point[k])*(d[k]/u-point[k])<=1e-6 :
                Math.Abs(d[k]-a[k])<1e-8 && Math.Abs(a[k]/u-point[k])<1e-5))continue;
            var e=(IEntity)c.GetCorrespondingEntity(edge);
            Check(e!=null,"Corresponding edge "+id);faces.Add(e);return faces.Count-1;
        }
        throw new ArgumentException(id+" missing linear edge");
    }
    internal static IEnumerable<IFeature> Mates(IModelDoc2 doc) {
        for(IFeature g=(IFeature)doc.FirstFeature();g!=null;g=(IFeature)g.GetNextFeature()) {
            if(g.GetTypeName2()!="MateGroup")continue;
            for(IFeature f=(IFeature)g.GetFirstSubFeature();f!=null;f=(IFeature)f.GetNextSubFeature())
                if(f.GetTypeName2().StartsWith("Mate"))yield return f;
        }
    }
    IFeature Mate(string name,int type,int a,int b,int align=2,bool locked=false,double val=0,int num=0,int den=0,bool flip=false) {
        if(type!=16) {
            Doc.ClearSelection2(true);
            var sm=(ISelectionMgr)Doc.SelectionManager;var data=sm.CreateSelectData();data.Mark=1;
            Check(faces[a].Select4(false,data)&&faces[b].Select4(true,data)&&sm.GetSelectedObjectCount2(1)==2,"Select faces "+name);
        }
        int err;
        var mate=Assy.AddMate5(type,align,flip,type==5?val*u:0,0,0,num,den,type==6?val*rad:0,0,0,false,locked,0,out err);
        Doc.ClearSelection2(true);
        Check(err==1 && mate!=null && Doc.EditRebuild3(),"AddMate5 "+name+" err="+err);
        var f=Mates(Doc).Last();Finish(f,name);return f;
    }
    public void MateCoincident(string name,int a,int b,int align=2) { Mate(name,0,a,b,align); }
    public void MateConcentric(string name,int a,int b,bool lockRotation=false,int align=2) { Mate(name,1,a,b,align,lockRotation); }
    public void MateDistance(string name,int a,int b,double mm,int align=2,bool flip=false) { Mate(name,5,a,b,align,val:mm,flip:flip); }
    public void MateAngle(string name,int a,int b,double degrees,int align=2,bool flip=false) { Mate(name,6,a,b,align,val:degrees,flip:flip); }
    public void MateGear(string name,int a,int b,int num,int den,bool reverse=false) {
        Check(num>0&&den>0,"Positive tooth counts required");
        // SW 34 exposes the second selected face first in IGearMateFeatureData.
        // Reverse BOTH pairs so readback is num:den and B/A is num/den.
        var f=Mate(name,10,b,a,0,num:den,den:num,flip:reverse);
        var g=(IGearMateFeatureData)f.GetDefinition();
        Console.WriteLine("{0} = {1}:{2} reverse={3}",name,g.GearRatioNumerator,g.GearRatioDenominator,g.Reverse);
        Check(g.GearRatioNumerator==num && g.GearRatioDenominator==den && g.Reverse==reverse,"Gear readback "+name);
    }
    // rack 取直线 Edge，pinion 取 Axis。pitchDiameter 为分度圆直径（mm）。
    public void MateRackPinion(string name,int rack,int pinion,double pitchDiameter,bool reverse=false) {
        Check(pitchDiameter>0,"Positive pitch diameter required");
        var g=(IRackPinionMateFeatureData)Assy.CreateMateData(13);
        g.set_EntitiesToMate(0,faces[rack]);g.set_EntitiesToMate(1,faces[pinion]);
        // SW 34 returns the opposite Reverse flag for a line and cylinder.
        g.DiameterType=0;g.DiameterVal=pitchDiameter*u;g.Reverse=!reverse;
        Check(Assy.CreateMate(g)!=null && Doc.EditRebuild3(),"Rack pinion "+name);
        var f=Mates(Doc).Last();Finish(f,name);
        var stored=(IRackPinionMateFeatureData)f.GetDefinition();
        if(stored.Reverse!=reverse) {
            stored.Reverse=reverse;
            Check(f.ModifyDefinition(stored,Doc,null) && Doc.EditRebuild3(),"Modify rack "+name);
            stored=(IRackPinionMateFeatureData)f.GetDefinition();
        }
        Console.WriteLine("{0} type={1} diameterMm={2} reverse={3}",name,stored.DiameterType,stored.DiameterVal/u,stored.Reverse);
        Check(stored.DiameterType==0 && Math.Abs(stored.DiameterVal/u-pitchDiameter)<1e-6 && stored.Reverse==reverse,"Rack pinion readback "+name);
    }
    public void MateLock(string name,string first,string second) {
        Doc.ClearSelection2(true);var data=((ISelectionMgr)Doc.SelectionManager).CreateSelectData();data.Mark=1;
        Check(Component(first).Select4(false,data,false)&&Component(second).Select4(true,data,false),"Lock components");
        Mate(name,16,0,0);
    }
    internal IDimension Driver(string name,out double unit) {
        if(drivers.ContainsKey(name)) { unit=units[name];return drivers[name]; }
        var f=Mates(Doc).Single(t=>t.Name==name);int type=((IMate2)f.GetSpecificFeature2()).Type;
        Check(!f.IsSuppressed() && (type==5 || type==6),"Expected active angle/distance mate "+name);
        var dim=(IDimension)((IDisplayDimension)f.GetFirstDisplayDimension()).GetDimension2(0);
        Check(dim!=null && !dim.ReadOnly && dim.DrivenState!=1,"Expected driving dimension "+name);
        unit=type==6?rad:u;units[name]=unit;drivers[name]=dim;return dim;
    }
    internal void Set(string name,double value) {
        double scale;var d=Driver(name,out scale);
        Check(!Double.IsNaN(value) && !Double.IsInfinity(value),"Non-finite input");
        if(Math.Abs(d.SystemValue-value*scale)>1e-12) d.SystemValue=value*scale;
        Check(Math.Abs(d.SystemValue-value*scale)<1e-8,"Input readback "+name);
    }
    public void DriveDim(string mateName,double val) { Set(mateName,val);Check(Doc.EditRebuild3(),"Drive "+mateName); }
    // SW 原生矩阵 [0..8] 旋转，[9..11] 位移（m）。RelativeAngle 和 DriveDim 用度数或 mm。
    public double[] Transform2(string id) { return (double[])Component(id).Transform2.ArrayData; }
    // SW uses row vectors: R(0)^T * R(t) yields the world-axis rotation.
    internal static double[] Rotation(double[] t,double[] start) {
        return Enumerable.Range(0,9).Select(i=>Enumerable.Range(0,3).Sum(k=>start[3*k+i/3]*t[3*k+i%3])).ToArray();
    }
    internal static double Angle(double[] r,int axis=-1) {
        var v=new[]{r[5]-r[7],r[6]-r[2],r[1]-r[3]};
        if(axis<0)axis=Enumerable.Range(0,3).OrderByDescending(i=>Math.Abs(v[i])).First();
        return Math.Atan2(Math.Sign(v[axis])*Math.Sqrt(v.Sum(x=>x*x)),r[0]+r[4]+r[8]-1)/rad;
    }
    public double RelativeAngle(string id,double[] start,int axis=-1) { return Angle(Rotation(Transform2(id),start),axis); }
    public Map Clash() {
        var mgr=Assy.InterferenceDetectionManager; Doc.ClearSelection2(true);
        try {
            mgr.TreatCoincidenceAsInterference=false;mgr.IgnoreHiddenBodies=false;mgr.ShowIgnoredInterferences=true;
            mgr.MakeInterferingPartsTransparent=false;mgr.IncludeMultibodyPartInterferences=true;
            mgr.TreatSubAssembliesAsComponents=false;
            var hits=Items(mgr.GetInterferences()).Cast<IInterference>().Select(h=>new Map{
                {"components",Items(h.Components).Cast<IComponent2>().Select(c=>c.Name2).ToArray()},{"volumeMm3",h.Volume*1e9}}).ToArray();
            Check(hits.Length==mgr.GetInterferenceCount(),"Interference count mismatch");
            return new Map{{"count",hits.Length},{"pairs",hits},{"volumeMm3",hits.Sum(h=>(double)h["volumeMm3"])}};
        } finally { mgr.Done(); }
    }
}
#endregion

#region Preview
// Runs on the SW STA while DshSwRunner2026 is held. Nothing in the script API
// chooses a cache path. Sidecar export is independent of the caller's Save.
internal sealed class Preview {
    internal static readonly string Root=BackgroundDesktop.Data("sw-preview");
    static readonly string Index=Path.Combine(Root,"live","index.json");
    static readonly Encoding Utf8=new UTF8Encoding(false);
    static readonly DateTime Epoch=new DateTime(1970,1,1,0,0,0,DateTimeKind.Utc);
    readonly SwSdk sdk;
    readonly string mode;
    readonly List<string> warnings=new List<string>();
    internal Map Latest;
    IModelDoc2 stepDoc;
    int stamp;
    string step;
    Map native;
    IModelDoc2 nativeDoc;
    int nativeStamp;
    internal Preview(SwSdk owner,string source) {sdk=owner;mode=source;}
    internal string Warning {get{return warnings.Count==0?null:String.Join("\n",warnings.Distinct());}}
    internal void Report(Map result) {
        if(Warning!=null)result["previewWarning"]=Warning;
        if(Latest!=null)result["preview"]=Latest;
    }
    internal static string Id(string path) {
        using(var hash=SHA256.Create())
            return BitConverter.ToString(hash.ComputeHash(Utf8.GetBytes(Path.GetFullPath(path).ToLowerInvariant()))).Replace("-","").ToLowerInvariant();
    }
    [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)]
    static extern bool MoveFileEx(string from,string to,int flags);
    static void Replace(string from,string to) {
        if(!MoveFileEx(from,to,9))throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
    }
    static void Write(string path,object value) {
        Directory.CreateDirectory(Path.GetDirectoryName(path));
        string tmp=path+"."+Guid.NewGuid().ToString("N")+".tmp";
        try {
            File.WriteAllText(tmp,Runtime.Json.Serialize(value),Utf8);
            Replace(tmp,path);
        } finally {File.Delete(tmp);}
    }
    internal static void Stage(string stage,int pid,string target=null) {
        try {Write(Path.GetFullPath("progress.json"),new {stage,pid,target});}
        catch(Exception) { /* progress is best effort */ }
    }
    static string Slot(Map row) {return Path.Combine(Root,"sidecar",(string)row["id"]);}
    Map Row(string file,string kind) {
        var info=new FileInfo(file);
        return new Map{{"id",Id(file)},{"modelPath",file},{"name",info.Name},{"kind",kind},
            {"nativeSize",info.Length},{"nativeMtimeMs",(info.LastWriteTimeUtc-Epoch).Ticks/TimeSpan.TicksPerMillisecond},
            {"source",mode},{"workDir",mode=="on-demand"?info.DirectoryName:sdk.OutDir},{"summary",new Map()}};
    }
    void Store(Map row,bool writeMetadata=true) {
        row["updatedAt"]=DateTime.UtcNow.ToString("o");
        Latest=row;
        if(writeMetadata && (string)row["kind"]!="step")Write(Path.Combine(Slot(row),"preview.json"),row);
        var rows=new List<Map>{row};
        if(File.Exists(Index)) {
            var old=Runtime.Json.Deserialize<Map>(File.ReadAllText(Index));
            foreach(var item in ((IEnumerable)old["items"]).Cast<Map>())
                if(!Object.Equals(item["id"],row["id"]) && rows.Count<50)rows.Add(item);
        }
        Write(Index,new{items=rows});
    }
    void Warn(string file,Exception e,Map row) {
        var text=file+" — "+e.Message; warnings.Add(text);
        if(row==null)return;
        row["previewWarning"]=text;
        // A damaged or unwritable sidecar directory must not hide the failure
        // from the independent live index.
        try {Store(row);}
        catch(Exception) {
            try {Store(row,false);}catch(Exception err){warnings.Add("live/index.json — "+err.Message);}
        }
    }
    void Geometry(Map row) {
        try {
            if(sdk.Doc.GetType()==1)row["summary"]=sdk.MeasurePart();
            else {
                var summary=(Map)row["summary"];
                summary["componentCount"]=sdk.Assy.GetComponentCount(false);
                var box=(double[])sdk.Assy.GetBox(0);
                if(box!=null)summary["bboxMm"]=box.Select(n=>n/SwSdk.u).ToArray();
                int status;
                var mass=(double[])sdk.Doc.Extension.GetMassProperties2(2,out status,false);
                if(status==0 && mass!=null && mass.Length>=4)summary["volumeMm3"]=mass[3]*1e9;
            }
        } catch(Exception) { /* Optional for surface-only models. */ }
    }
    // SaveStep and Save can occur in either order. Reuse only the very same
    // document revision and never reuse an external STEP after its stamp changes.
    long stepTicks,stepSize;
    internal bool Reuse(string output) {
        if(stepDoc!=sdk.Doc || step==null || stamp!=sdk.Doc.GetUpdateStamp())return false;
        var info=new FileInfo(step);
        if(!info.Exists || info.Length!=stepSize || info.LastWriteTimeUtc.Ticks!=stepTicks)return false;
        if(!SwSdk.Same(output,step))File.Copy(step,output,true);
        return true;
    }
    void Remember(string file) {
        var info=new FileInfo(file);
        stamp=sdk.Doc.GetUpdateStamp();stepDoc=sdk.Doc;
        stepTicks=info.LastWriteTimeUtc.Ticks;stepSize=info.Length;step=file;
    }
    internal void SavedStep(string file) {
        Map row=null;
        try {
            Remember(file);
            row=Row(file,"step");row["previewStepPath"]=file;
            Geometry(row);Store(row);
        }catch(Exception e){Warn(file,e,row);}
    }
    internal void Saved(string file) {
        native=null;nativeDoc=null;
        int pid=0;
        try {
            pid=sdk.App.GetProcessID();
            Stage("preview",pid,file);
            var row=native=Row(file,sdk.Doc.GetType()==1?"part":"assembly");
            var slot=Slot(row);Directory.CreateDirectory(slot);
            string output=Path.Combine(slot,"preview.step");
            string tmp=Path.Combine(slot,Guid.NewGuid().ToString("N")+".step");
            try {
                if(!Reuse(tmp))sdk.ExportStep(tmp);
                Replace(tmp,output);
            } finally {File.Delete(tmp);}
            row["previewStepPath"]=output;
            row["previewStamp"]=new FileInfo(output).LastWriteTimeUtc.Ticks.ToString();
            Remember(output);
            Geometry(row);
            nativeDoc=sdk.Doc;nativeStamp=stamp;
            Store(row);
        }catch(Exception e){Warn(file,e,native);}
        finally {if(mode=="sw_run")Stage("modeling",pid,file);}
    }
    internal void Shot(string file) {
        if(mode!="sw_run" || nativeDoc!=sdk.Doc || native==null)return;
        try {
            if(nativeStamp!=sdk.Doc.GetUpdateStamp())return;
            var summary=(Map)native["summary"];
            var views=summary.ContainsKey("views")?(List<string>)summary["views"]:new List<string>();
            if(!views.Contains(file))views.Add(file);
            summary["views"]=views;
            Store(native);
        }catch(Exception e){Warn(file,e,native);}
    }
    internal void Verified(Map report,List<string> failed,List<Map> poses) {
        if(native==null)return;
        try {
            var s=(Map)native["summary"];
            s["verifyPass"]=failed.Count==0;
            s["failures"]=failed.ToArray();
            s["views"]=sdk.Files.Where(f=>f.EndsWith(".png",StringComparison.OrdinalIgnoreCase)).ToArray();
            foreach(var key in new[]{"componentCount","partInstances","uniqueParts","topMates","mateCount","mateErrors","openWarning"})
                if(report.ContainsKey(key))s[key]=report[key];
            if(s.ContainsKey("mateCount"))s["subMates"]=(int)s["mateCount"]-(int)s["topMates"];
            if(report.ContainsKey("maxErrorDeg"))s["maxAngleError"]=report["maxErrorDeg"];
            if(report.ContainsKey("clash"))s["interferenceCount"]=poses.Select(p=>(int)((Map)p["clash"])["count"])
                .Concat(new[]{(int)((Map)report["clash"])["count"]}).Max();
            Store(native);
        }catch(Exception e){Warn((string)native["modelPath"],e,native);}
    }
}
#endregion

#region SwVerify
// Independent entry. Only this class chooses the tests, read-only open and report.
internal sealed class SwVerify {
    readonly SwSdk s;
    IModelDoc2 doc;
    readonly Map report=new Map();
    readonly List<string> failed=new List<string>();
    readonly List<Map> poses=new List<Map>();
    readonly List<Map> mates=new List<Map>();
    readonly Dictionary<string,double[]> initial=new Dictionary<string,double[]>();
    SwVerify(SwSdk sdk) { s=sdk; }
    internal static object Run(SwSdk sdk,Map q) { return new SwVerify(sdk).Inspect(q); }
    static IEnumerable<object> ArrayOf(object o) { return ((IEnumerable)o).Cast<object>(); }
    static string Cell(object value) { return "\""+Convert.ToString(value).Replace("\"","\"\"")+"\""; }
    static string Row(params object[] cells) { return String.Join(",",cells.Select(Cell)); }
    void Csv(string name,string header,IEnumerable<string> rows) {
        var file=s.Output(name+".csv",".csv");
        File.WriteAllLines(file,new[]{header}.Concat(rows),new UTF8Encoding(true));s.Files.Add(file);
    }
    void Require(bool condition,string reason) { if(!condition)failed.Add(reason); }
    object Inspect(Map q) {
        string target=(string)q["target"];
        report["target"]=target;report["version"]=s.App.RevisionNumber();report["pid"]=s.App.GetProcessID();
        try {
            s.CloseForVerification(target);
            report["openWarning"]=s.Open(target,true);
            doc=s.Doc;report["readOnly"]=doc.IsOpenedReadOnly();
            report["config"]=doc.ConfigurationManager.ActiveConfiguration.Name;
            report["forceRebuilt"]=doc.ForceRebuild3(false);
            report["rebuilt"]=doc.EditRebuild3();
            Require((bool)report["forceRebuilt"],"ForceRebuild3");
            Require((bool)report["rebuilt"],"EditRebuild3");
            s.Preview.Saved(target);
            Preview.Stage("verify",s.App.GetProcessID(),target);
            if((bool)q["step"])s.SaveStep(Path.GetFileNameWithoutExtension(target)+".step");
            var requests=ArrayOf(q["poses"]).Cast<Map>().ToArray();
            if(doc.GetType()==1) {
                Require(requests.Length==0,"Motion requires an assembly");
                Part();
            } else Assembly(requests);
            foreach(string view in ArrayOf(q["views"]))s.Shot("视图-"+view+".png",view);
        } catch(Exception e) { failed.Add(e.ToString()); }
        finally { s.CloseOwned(); }
        s.Preview.Verified(report,failed,poses);
        s.Preview.Report(report);
        var file=s.Output("验尸报告.json",".json");s.Files.Add(file);
        report["files"]=s.Files;report["pass"]=failed.Count==0;report["failures"]=failed;
        File.WriteAllText(file,Runtime.Json.Serialize(report));
        // Keep the complete lists on disk, return compact evidence to the model.
        foreach(string k in new[]{"features","references","mates","dimensions","equations"})
            if(report.ContainsKey(k))report.Remove(k);
        return report;
    }
    static IEnumerable<IFeature> Features(IModelDoc2 m) {
        for(var f=(IFeature)m.FirstFeature();f!=null;f=(IFeature)f.GetNextFeature()) {
            yield return f;
            foreach(var child in Children(f))yield return child;
        }
    }
    static IEnumerable<IFeature> Children(IFeature parent) {
        for(var f=(IFeature)parent.GetFirstSubFeature();f!=null;f=(IFeature)f.GetNextSubFeature()) {
            yield return f;
            foreach(var child in Children(f))yield return child;
        }
    }
    void Part() {
        var features=new List<object>();var dims=new Dictionary<string,object>();
        foreach(var f in Features(doc).GroupBy(t=>t.GetID()).Select(g=>g.First())) {
            bool warning;int code=f.GetErrorCode2(out warning);
            features.Add(new{name=f.Name,type=f.GetTypeName2(),code,warning,suppressed=f.IsSuppressed()});
            Require(code==0&&!warning,f.Name+" code="+code+" warning="+warning);
            for(var d=(IDisplayDimension)f.GetFirstDisplayDimension();d!=null;d=(IDisplayDimension)f.GetNextDisplayDimension(d)) {
                var dim=(IDimension)d.GetDimension2(0);
                if(dim!=null)dims[dim.FullName]=new{valueSI=dim.SystemValue,drivenState=dim.DrivenState,type=dim.GetType()};
            }
        }
        var eq=(IEquationMgr)doc.GetEquationMgr();
        var equations=Enumerable.Range(0,eq.GetCount()).Select(i=>new{formula=eq.get_Equation(i),value=eq.get_Value(i),status=eq.Status}).ToArray();
        report["features"]=features;report["featureCount"]=features.Count;
        report["dimensions"]=dims;report["dimensionCount"]=dims.Count;
        report["equations"]=equations;report["equationCount"]=equations.Length;
        report["part"]=s.MeasurePart();
    }
    void Assembly(Map[] requests) {
        var components=s.Components();
        var refs=components.Select(c=>{
            var path=c.GetPathName();var model=(IModelDoc2)c.GetModelDoc2();
            bool exists=File.Exists(path),match=model!=null && SwSdk.Same(path,model.GetPathName());
            Require(exists && match && !c.IsVirtual && !c.IsSuppressed(),"Invalid reference "+c.Name2+" "+path);
            return new{instance=c.Name2,path,config=c.ReferencedConfiguration,exists,match,isVirtual=c.IsVirtual,
                suppressed=c.IsSuppressed(),part=SwSdk.Same(Path.GetExtension(path),".sldprt")};
        }).ToArray();
        Require(refs.Length>0 && refs.Length==s.Assy.GetComponentCount(false),"Incomplete component tree");
        report["references"]=refs;report["componentCount"]=refs.Length;report["topComponents"]=s.Assy.GetComponentCount(true);
        report["referenceErrors"]=refs.Count(r=>!r.exists || !r.match || r.isVirtual || r.suppressed);
        report["virtualCount"]=refs.Count(r=>r.isVirtual);report["partInstances"]=refs.Count(r=>r.part);
        var bom=refs.Where(r=>r.part).GroupBy(r=>new{r.path,r.config}).ToArray();
        report["uniqueParts"]=bom.Length;
        Csv("组件引用","实例,外部引用,配置,存在,路径一致,虚拟,压缩",refs.Select(r=>Row(r.instance,r.path,r.config,r.exists,r.match,r.isVirtual,r.suppressed)));
        Csv("整机物料清单","零件,配置,数量,路径",bom.Select(g=>Row(Path.GetFileNameWithoutExtension(g.Key.path),g.Key.config,g.Count(),g.Key.path)));
        report["topMates"]=CheckMates("初始",true);
        report["mates"]=mates;report["mateCount"]=mates.Count;
        report["mateErrors"]=mates.Count(m=>(int)m["code"]!=0 || (bool)m["warning"] || (bool)m["suppressed"]);
        Csv("配合复核","所属,名称,类型,代码,警告,压缩,分子,分母,反向,分度圆直径mm",mates.Select(m=>Row(m["owner"],m["name"],m["type"],m["code"],
            m["warning"],m["suppressed"],m["num"],m["den"],m["reverse"],m["pitchDiameterMm"])));
        report["clash"]=Clash("初始");
        if(requests.Length>0)Motion(requests);
    }
    int CheckMates(string pose,bool capture) {
        var owners=new Dictionary<string,IModelDoc2>{{"顶层",doc}};
        foreach(var c in s.Components().Where(t=>SwSdk.Same(Path.GetExtension(t.GetPathName()),".sldasm"))) {
            var child=(IModelDoc2)c.GetModelDoc2();
            Require(child!=null && SwSdk.Same(child.ConfigurationManager.ActiveConfiguration.Name,c.ReferencedConfiguration),
                pose+" subassembly configuration unavailable: "+c.Name2+" "+c.ReferencedConfiguration);
            if(child!=null)owners[c.Name2]=child;
        }
        int top=0;
        foreach(var owner in owners)foreach(var f in SwSdk.Mates(owner.Value)) {
            if(owner.Value==doc)top++;
            bool warn;int code=f.GetErrorCode2(out warn);bool suppressed=f.IsSuppressed();
            Require(code==0 && !warn && !suppressed,pose+" "+owner.Key+" "+f.Name+" code="+code+" warning="+warn+" suppressed="+suppressed);
            if(!capture)continue;
            var gear=f.GetTypeName2().StartsWith("MateGear")?f.GetDefinition() as IGearMateFeatureData:null;
            var rack=f.GetTypeName2().StartsWith("MateRackPinion")?f.GetDefinition() as IRackPinionMateFeatureData:null;
            mates.Add(new Map{{"owner",owner.Key},{"name",f.Name},{"type",f.GetTypeName2()},{"code",code},{"warning",warn},{"suppressed",suppressed},
                {"num",gear==null?null:(object)gear.GearRatioNumerator},{"den",gear==null?null:(object)gear.GearRatioDenominator},
                {"reverse",gear!=null?(object)gear.Reverse:rack!=null?(object)rack.Reverse:null},
                {"pitchDiameterMm",rack!=null && rack.DiameterType==0?(object)(rack.DiameterVal/SwSdk.u):null}});
        }
        return top;
    }
    Map Clash(string label) {
        var hits=s.Clash();Require((int)hits["count"]==0,label+" interference "+hits["volumeMm3"]+" mm3");return hits;
    }
    static Map Expected(Map q) { return q.ContainsKey("expected")?(Map)q["expected"]:new Map(); }
    static IEnumerable<string> Observe(Map q) {
        return (q.ContainsKey("observe")?ArrayOf(q["observe"]).Cast<string>():Enumerable.Empty<string>()).Union(Expected(q).Keys);
    }
    static double Numeric(object v) {
        SwSdk.Check(v is double || v is int || v is long || v is decimal,"Expected number");return Convert.ToDouble(v);
    }
    void Motion(Map[] requests) {
        var saved=new Dictionary<string,double>();
        var rows=new List<string>();report["poses"]=poses;
        foreach(var q in requests) {
            foreach(var key in ((Map)q["inputs"]).Keys) {
                double scale;var dim=s.Driver(key,out scale);saved[key]=dim.SystemValue/scale;
            }
            foreach(string id in Observe(q))if(!initial.ContainsKey(id))initial[id]=s.Transform2(id);
        }
        try {
            foreach(var q in requests) {
                string name=(string)q["name"];int before=failed.Count;
                var inputs=(Map)q["inputs"];var expected=Expected(q);
                foreach(var p in inputs)s.Set(p.Key,Numeric(p.Value));
                var rebuilt=doc.EditRebuild3();Require(rebuilt,name+" rebuild");
                var actualInputs=new Map();
                foreach(var p in inputs) {
                    double k;var d=s.Driver(p.Key,out k);
                    double actual=d.SystemValue/k;actualInputs[p.Key]=actual;
                    Require(Math.Abs(actual-Numeric(p.Value))<1e-5,name+" input "+p.Key);
                }
                int beforeMates=failed.Count;
                Require(CheckMates(name,false)==(int)report["topMates"],name+" mate count changed");
                int mateErrors=failed.Count-beforeMates;
                var hits=Clash(name);var measured=new Map();double deg=0,mm=0;
                bool hasAngle=false,hasLength=false;
                foreach(string id in Observe(q)) {
                    var t=s.Transform2(id);var r=SwSdk.Rotation(t,initial[id]);
                    var got=new Dictionary<string,double>{{"x",t[9]/SwSdk.u},{"y",t[10]/SwSdk.u},{"z",t[11]/SwSdk.u},{"angleDeg",SwSdk.Angle(r)}};
                    measured[id]=got;
                    if(!expected.ContainsKey(id))continue;
                    var values=expected[id] as Map??new Map{{"angleDeg",expected[id]}};
                    SwSdk.Check(values.Count>0,"Empty expectation "+id);
                    foreach(var kv in values) {
                        var error=Math.Abs(got[kv.Key]-Numeric(kv.Value));
                        if(kv.Key=="angleDeg") { hasAngle=true;deg=Math.Max(deg,Math.Abs(Math.IEEERemainder(error,360))); }
                        else { hasLength=true;mm=Math.Max(mm,error); }
                    }
                }
                Require(deg<.01 && mm<.01,name+" deviation deg="+deg+" mm="+mm);
                s.Shot("姿态-"+(poses.Count+1).ToString("D3")+".png");
                object angle=hasAngle?(object)deg:null,length=hasLength?(object)mm:null;
                poses.Add(new Map{{"name",name},{"inputs",inputs},{"inputReadback",actualInputs},{"observed",measured},{"expected",expected},
                    {"maxErrorDeg",angle},{"maxErrorMm",length},{"rebuilt",rebuilt},{"mateErrors",mateErrors},{"clash",hits},{"pass",failed.Count==before}});
                rows.Add(Row(name,Runtime.Json.Serialize(inputs),Runtime.Json.Serialize(measured),Runtime.Json.Serialize(expected),angle,length,
                    hits["count"],hits["volumeMm3"],Runtime.Json.Serialize(hits["pairs"]),failed.Count==before,Runtime.Json.Serialize(actualInputs),rebuilt,mateErrors));
            }
        } finally {
            foreach(var p in saved)s.Set(p.Key,p.Value);
            bool restored=doc.EditRebuild3() && saved.All(p=>{double k;return Math.Abs(s.Driver(p.Key,out k).SystemValue/k-p.Value)<1e-5;})
                && initial.All(p=>s.Transform2(p.Key).Take(12).Zip(p.Value,(a,b)=>Math.Abs(a-b)).Max()<1e-6);
            report["restored"]=restored;Require(restored,"Initial pose restore");
            report["maxErrorDeg"]=poses.Max(p=>(double?)p["maxErrorDeg"]);
            report["maxErrorMm"]=poses.Max(p=>(double?)p["maxErrorMm"]);
            Csv("运动与干涉","姿态,输入,实测,预期,最大角差deg,最大位置差mm,干涉数,体积mm3,干涉对,通过,输入回读,重建,配合错误数",rows);
        }
    }
}
#endregion

#region BackgroundDesktop
namespace SwRunner
{
    // Dedicated Win32 desktop in this login session. Never switch the input
    // desktop. Keep CAD windows available to SW graphics and automation here.
    internal static class BackgroundDesktop
    {
        // An optional runner namespace permits an isolated second host. Neither
        // Default nor the legacy MCP desktop is a valid runner desktop name.
        const string DefaultName="DSH_SW_RUNNER_v1";
        internal static readonly string Name=DesktopName();
        static string DesktopName() {
            var value=Environment.GetEnvironmentVariable("SW_RUNNER_DESKTOP");
            if(String.IsNullOrEmpty(value))return DefaultName;
            if(!Regex.IsMatch(value,@"\ADSH_SW_RUNNER_v1(?:_[a-zA-Z0-9_-]{1,48})?\z"))
                throw new InvalidOperationException("SW_INVALID_DESKTOP");
            return value;
        }
        internal static string Data(string module) {
            var dir=Path.Combine(Environment.GetEnvironmentVariable("LOCALAPPDATA")
                ?? Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),"DSH",module);
            return Name==DefaultName?dir:Path.Combine(dir,Name);
        }
        internal const string Exe = @"C:\Program Files\SOLIDWORKS Corp\SOLIDWORKS\SLDWORKS.exe";
        internal static readonly string Temp=Path.Combine(Data("sw-runner"),"sw-temp");
        static IntPtr desktop;

        [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
        static extern IntPtr CreateDesktop(string name, IntPtr device, IntPtr mode, uint flags, uint access, IntPtr security);
        [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int kind);
        [DllImport("kernel32.dll")] static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);
        [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint millis);
        [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr handle, out int code);
        [DllImport("user32.dll", SetLastError=true)] static extern IntPtr GetThreadDesktop(uint tid);
        [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
        [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
        static extern bool GetUserObjectInformation(IntPtr handle, int index, StringBuilder value, int size, out int needed);
        [DllImport("user32.dll")] static extern uint WaitForInputIdle(IntPtr process, uint timeout);
        [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
        delegate bool Visit(IntPtr window,IntPtr data);
        [DllImport("user32.dll")] static extern bool EnumWindows(Visit visit,IntPtr data);
        [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent,Visit visit,IntPtr data);
        [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window,out int pid);
        [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h,StringBuilder s,int size);
        [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h,StringBuilder s,int size);
        [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
        [DllImport("user32.dll")] static extern bool PostMessage(IntPtr window,uint message,IntPtr param,IntPtr data);
        static string Text(IntPtr h,bool cls=false) {
            var text=new StringBuilder(512);
            if(cls)GetClassName(h,text,512);else GetWindowText(h,text,512);
            return text.ToString();
        }
        static bool Ours(IntPtr window,int pid) {
            int owner;uint thread=GetWindowThreadProcessId(window,out owner);
            return owner==pid && Matches(thread) && IsWindowVisible(window);
        }
        internal static bool JournalWarning(int pid,bool acknowledge) {
            // 2026 Chinese Standard: the sole 确定 button is ID 2, not IDOK.
            // Match the *whole* confirmed diagnostic on our desktop. No generic
            // dialog dismissal, input simulation, foreground activation or HKCU.
            if(!Matches(GetCurrentThreadId()) || !Owns(pid))return false;
            var marker=Path.Combine(Temp,"journal-warning.txt");
            string key;
            using(var p=Process.GetProcessById(pid))key=pid+"/"+p.StartTime.ToUniversalTime().Ticks;
            bool seen=false;
            try{seen=File.Exists(marker) && File.ReadAllText(marker)==key;}catch(IOException){}
            if(!acknowledge)return seen;
            EnumWindows(delegate(IntPtr window,IntPtr data) {
                if(!Ours(window,pid) || Text(window,true)!="#32770" || Text(window)!="SOLIDWORKS Design")return true;
                bool match=false;IntPtr ok=IntPtr.Zero;int buttons=0;
                EnumChildWindows(window,delegate(IntPtr child,IntPtr param) {
                    if(!Ours(child,pid))return true;
                    var caption=Text(child);
                    if(Text(child,true)=="Button"){
                        buttons++;
                        if(caption=="确定" || caption=="OK")ok=child;
                    }else if(caption=="无法生成日志文件。自动恢复将不可使用。另外一个 SOLIDWORKS 程序可能已经在此机器上运行中。")match=true;
                    return true;
                },IntPtr.Zero);
                if(match && buttons==1 && ok!=IntPtr.Zero && Ours(ok,pid)) {
                    seen=true;
                    PostMessage(ok,0x00F5,IntPtr.Zero,IntPtr.Zero); // BM_CLICK only on the exact dialog above
                    try{File.WriteAllText(marker,key);}catch(IOException){}
                    return false;
                }
                return true;
            },IntPtr.Zero);
            return seen;
        }

        [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
        struct StartupInfo
        {
            public int size;
            public string reserved, desktop, title;
            public int x, y, width, height, xChars, yChars, fill, flags;
            public short showWindow, reservedBytes;
            public IntPtr reserved2, input, output, error;
        }
        [StructLayout(LayoutKind.Sequential)]
        struct ProcessInfo { public IntPtr process, thread; public int pid, tid; }

        [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
        static extern bool CreateProcess(string file, StringBuilder command, IntPtr pa, IntPtr ta,
            bool inherit, uint flags, IntPtr env, string cwd, ref StartupInfo startup, out ProcessInfo info);

        internal static bool Matches(uint tid)
        {
            IntPtr handle = GetThreadDesktop(tid);
            if (handle == IntPtr.Zero) return false;
            var text = new StringBuilder(128);
            int needed;
            return GetUserObjectInformation(handle, 2, text, text.Capacity * 2, out needed)
                && String.Equals(text.ToString(), Name, StringComparison.OrdinalIgnoreCase);
        }

        internal static int? Enter(string[] args)
        {
            if (Matches(GetCurrentThreadId())) return null;
            if (Array.IndexOf(args, "--desktop-child") >= 0) throw new InvalidOperationException("SW_BACKGROUND_UNAVAILABLE");
            // An STA may already own a hidden COM window before Main. Give
            // the real worker its desktop at creation and share only stdio.
            desktop = CreateDesktop(Name, IntPtr.Zero, IntPtr.Zero, 0, 0x01ff, IntPtr.Zero);
            if (desktop == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
            var start = new StartupInfo {
                size = Marshal.SizeOf(typeof(StartupInfo)), desktop = Name, flags = 0x101,
                input = GetStdHandle(-10), output = GetStdHandle(-11), error = GetStdHandle(-12)
            };
            foreach (IntPtr handle in new IntPtr[] { start.input, start.output, start.error })
                if (handle != IntPtr.Zero && handle != new IntPtr(-1)) SetHandleInformation(handle, 1, 1);
            string file = System.Reflection.Assembly.GetExecutingAssembly().Location;
            var command = new StringBuilder(Environment.CommandLine + " --desktop-child");
            ProcessInfo child;
            if (!CreateProcess(file, command, IntPtr.Zero, IntPtr.Zero, true, 0x08000000,
                    IntPtr.Zero, null, ref start, out child))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            try
            {
                int exit;
                if (WaitForSingleObject(child.process, 0xffffffff) != 0 || !GetExitCodeProcess(child.process, out exit))
                    throw new Win32Exception(Marshal.GetLastWin32Error());
                return exit;
            }
            finally { CloseHandle(child.thread); CloseHandle(child.process); }
        }

        internal static bool Owns(int pid)
        {
            try
            {
                using (var process = Process.GetProcessById(pid))
                {
                    if (!String.Equals(process.ProcessName, "SLDWORKS", StringComparison.OrdinalIgnoreCase)
                        || process.SessionId != Process.GetCurrentProcess().SessionId) return false;
                    foreach (ProcessThread thread in process.Threads)
                        if (Matches((uint)thread.Id)) return true;
                }
            }
            catch (Exception) { return false; }
            return false;
        }

        internal static int Start()
        {
            if (!Matches(GetCurrentThreadId())) throw new InvalidOperationException("SW_BACKGROUND_UNAVAILABLE");
            // Pass a private environment only to SLDWORKS and its children.
            Directory.CreateDirectory(Temp);
            var values = new SortedDictionary<string,string>(StringComparer.OrdinalIgnoreCase);
            foreach (DictionaryEntry pair in Environment.GetEnvironmentVariables())
                values[(string)pair.Key]=(string)pair.Value;
            values["TEMP"]=values["TMP"]=Temp;
            var block=new StringBuilder();
            foreach (var pair in values) block.Append(pair.Key).Append('=').Append(pair.Value).Append('\0');
            var env=Marshal.StringToHGlobalUni(block.Append('\0').ToString());
            var start = new StartupInfo { size = Marshal.SizeOf(typeof(StartupInfo)), desktop = Name };
            ProcessInfo child;
            try {
                if (!CreateProcess(Exe, new StringBuilder("\"" + Exe + "\""), IntPtr.Zero, IntPtr.Zero, false,
                        0x400, env, Path.GetDirectoryName(Exe), ref start, out child))
                    throw new Win32Exception(Marshal.GetLastWin32Error());
            } finally { Marshal.FreeHGlobal(env); }
            try
            {
                // Keep the desktop alive until the new process connects to it.
                WaitForInputIdle(child.process, 8000);
                return child.pid;
            }
            finally { CloseHandle(child.thread); CloseHandle(child.process); }
        }
    }
}
#endregion
