// Offline stdio worker. Only the COM inputs are simulated. Load the actual
// compiled Geometry.Snapshot without starting the bridge's SW host.
using System;
using System.Reflection;
using System.Runtime.Remoting.Messaging;
using System.Runtime.Remoting.Proxies;
using System.Web.Script.Serialization;
using SolidWorks.Interop.sldworks;

interface Part : IModelDoc2, IPartDoc {}

partial class InspectFaces : RealProxy
{
    readonly Func<IMethodCallMessage, object> read;
    InspectFaces(Type type, Func<IMethodCallMessage, object> read) : base(type) { this.read = read; }

    static T Mock<T>(Func<IMethodCallMessage, object> read)
    {
        return (T)new InspectFaces(typeof(T), read).GetTransparentProxy();
    }

    public override IMessage Invoke(IMessage msg)
    {
        var call = (IMethodCallMessage)msg;
        return new ReturnMessage(read(call), call.Args, call.ArgCount, call.LogicalCallContext, call);
    }

    static int invalidReads;
    static IFace2 Face(string kind, params double[] data)
    {
        var surface = Mock<ISurface>(call => {
            switch (call.MethodName)
            {
                case "IsPlane": return kind == "plane";
                case "IsCylinder": return kind == "cylinder";
                case "get_PlaneParams": return data;
                case "get_CylinderParams":
                    if (kind != "cylinder") invalidReads++;
                    return data;
                default: throw new NotSupportedException(call.MethodName);
            }
        });
        return Mock<IFace2>(call => surface);
    }

    static IFace2[] Faces(string design)
    {
        switch (design)
        {
            case "ZXV2-1A-Z1_B6001":
                // Two planar ends, bore, OD and the two conical C0.3 cuts.
                return new[] {
                    Face("plane", 0,-1,0, 0,0,0), Face("plane", 0,1,0, 0,.008,0),
                    Face("cylinder", 0,.008,0, 0,-1,0, .006),
                    Face("cylinder", 0,.008,0, 0,-1,0, .014),
                    Face("cone", new double[7]), Face("cone", new double[7]) };
            case "other-surfaces":
                // A non-cylinder must never be queried, even with plausible data.
                return new[] { Face("cone", 0,0,0, 0,1,0, .006), Face("torus", new double[7]) };
            case "degenerate":
                return new[] {
                    Face("cylinder", null), Face("cylinder", 0,0),
                    Face("cylinder", 0,0,0, 0,1,0, 0), Face("cylinder", 0,0,0, 0,1,0, -.006),
                    Face("cylinder", 0,0,0, 0,0,0, .006), Face("cylinder", 0,0,0, 0,1,0, 1e-10),
                    Face("cylinder", double.NaN,0,0, 0,1,0, .006),
                    Face("cylinder", 0,0,0, 0,double.PositiveInfinity,0, .006),
                    Face("cylinder", 0,0,0, 0,1,0, double.NaN) };
            case "split":
                return new[] {
                    Face("cylinder", .001,.002,.003, 3,4,0, .005),
                    Face("cylinder", .004,.006,.003, .6,.8,0, .005),
                    Face("cylinder", .001,.002,.004, .6,.8,0, .005) };
            default: throw new ArgumentException(design);
        }
    }

    static void Main()
    {
        Console.InputEncoding = new System.Text.UTF8Encoding(false);
        Console.OutputEncoding = new System.Text.UTF8Encoding(false);
        var bridge = Assembly.LoadFrom(System.Environment.GetEnvironmentVariable("TEST_SW_ASSEMBLY"));
        var snapshot = bridge.GetType("SwMcp.Geometry").GetMethod("Snapshot");
        var json = new JavaScriptSerializer();
        string line;
        while ((line = Console.ReadLine()) != null)
        {
            var req = json.Deserialize<System.Collections.Generic.Dictionary<string, object>>(line);
            if ((string)req["op"] == "capture")
            {
                Console.WriteLine(json.Serialize(Capture(bridge, req)));
                continue;
            }
            if ((string)req["op"] != "inspect" || (string)req["format"] != "both")
                throw new ArgumentException(line);
            var design = (string)req["designId"];
            var faces = Faces(design);
            var body = Mock<IBody2>(call => {
                switch (call.MethodName)
                {
                    case "GetFaces": return faces;
                    case "GetMassProperties": return new double[5];
                    case "GetExtremePoint":
                        for (int i = 3; i < 6; i++) call.Args[i] = 0.0;
                        return true;
                    default: throw new NotSupportedException(call.MethodName);
                }
            });
            var part = Mock<Part>(call => new[] { body });
            invalidReads = 0;
            try
            {
                var geometry = snapshot.Invoke(null, new object[] { part });
                Console.WriteLine(json.Serialize(new { id = req["id"], ok = true,
                    document = new { title = design }, geometry, featureTree = new[] { new { invalidReads } } }));
            }
            catch (TargetInvocationException ex)
            {
                var cause = ex.InnerException;
                Console.WriteLine(json.Serialize(new { id = req["id"], ok = false,
                    error = new { code = cause.GetType().Name, message = design + ": " + cause.Message } }));
            }
        }
    }
}
