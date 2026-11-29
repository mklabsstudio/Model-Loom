// Window-scoped Windows backend for the public Codex/MCP tool bridge.
// .NET Framework 4.8, x64; one JSON request on stdin and one response on stdout.
using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Automation;

internal static class ComputerUseWindows {
    private static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 32 * 1024 * 1024, RecursionLimit = 64 };
    private delegate bool WindowCallback(IntPtr window, IntPtr extra);
    [StructLayout(LayoutKind.Sequential)] private struct Rect { public int Left, Top, Right, Bottom; public int Width { get { return Right - Left; } } public int Height { get { return Bottom - Top; } } }
    [StructLayout(LayoutKind.Sequential)] private struct Point { public int X, Y; public Point(int x, int y) { X=x; Y=y; } }
    [StructLayout(LayoutKind.Sequential)] private struct Input { public uint Type; public InputUnion Data; }
    [StructLayout(LayoutKind.Explicit)] private struct InputUnion { [FieldOffset(0)] public MouseInput Mouse; [FieldOffset(0)] public KeyboardInput Keyboard; }
    [StructLayout(LayoutKind.Sequential)] private struct MouseInput { public int X,Y; public uint MouseData,Flags,Time; public UIntPtr Extra; }
    [StructLayout(LayoutKind.Sequential)] private struct KeyboardInput { public ushort Key,Scan; public uint Flags,Time; public UIntPtr Extra; }
    [DllImport("user32.dll")] private static extern bool EnumWindows(WindowCallback callback, IntPtr extra);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr window);
    [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr window, out Rect rect);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern int GetWindowText(IntPtr window, StringBuilder title, int size);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
    [DllImport("user32.dll")] private static extern IntPtr GetAncestor(IntPtr window, uint flags);
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")] private static extern bool BringWindowToTop(IntPtr window);
    [DllImport("user32.dll")] private static extern IntPtr WindowFromPoint(Point point);
    [DllImport("user32.dll")] private static extern bool GetCursorPos(out Point point);
    [DllImport("user32.dll")] private static extern IntPtr GetWindow(IntPtr window, uint command);
    [DllImport("user32.dll", EntryPoint="GetWindowLongPtrW")] private static extern IntPtr GetWindowLongPtr(IntPtr window, int index);
    [DllImport("user32.dll")] private static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll", SetLastError=true)] private static extern uint SendInput(uint count, Input[] input, int size);
    [DllImport("user32.dll", SetLastError=true)] private static extern bool PrintWindow(IntPtr window, IntPtr dc, uint flags);
    [DllImport("user32.dll")] private static extern bool SetProcessDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] private static extern int GetSystemMetrics(int index);
    [DllImport("user32.dll", SetLastError=true)] private static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
    [DllImport("user32.dll")] private static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern bool GetUserObjectInformation(IntPtr handle, int index, StringBuilder info, uint length, out uint needed);
    [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(IntPtr window, int attr, out int value, int size);
    private sealed class Window { public IntPtr Handle; public Rect Frame; public string Title; }
    private static Dictionary<string,object> Obj(params object[] values) { var result=new Dictionary<string,object>(); for(int i=0;i<values.Length;i+=2) result.Add((string)values[i],values[i+1]); return result; }
    private static string Str(Dictionary<string,object> data, string key) { object value; if(!data.TryGetValue(key,out value) || !(value is string) || String.IsNullOrEmpty((string)value)) throw new Exception("Missing " + key + "."); return (string)value; }
    private static double Num(Dictionary<string,object> data,string key) { object value; if(!data.TryGetValue(key,out value) || value == null || value is bool || value is string) throw new Exception("Invalid " + key + "."); var n=Convert.ToDouble(value,CultureInfo.InvariantCulture); if(Double.IsNaN(n)||Double.IsInfinity(n)) throw new Exception("Invalid " + key + "."); return n; }
    private static string Limit(string value,int length) { return value == null ? "" : value.Substring(0,Math.Min(value.Length,length)); }
    private static string Launch(Process process) { return process.StartTime.ToUniversalTime().Ticks.ToString(CultureInfo.InvariantCulture); }
    private static string AppId(Process process) { return "win32:" + process.Id + ":" + Launch(process); }
    private static bool DesktopReady() {
        var desktop=OpenInputDesktop(0,false,1); if(desktop==IntPtr.Zero) return false;
        try { uint size; var name=new StringBuilder(256); return GetUserObjectInformation(desktop,2,name,512,out size) && name.ToString()=="Default" && GetForegroundWindow()!=IntPtr.Zero; }
        finally { CloseDesktop(desktop); }
    }
    private static void RequireDesktop() { if(!DesktopReady()) throw new Exception("No unlocked interactive Windows desktop. Unlock this session; secure/UAC desktops cannot be controlled."); }
    private static Dictionary<string,object> Status() { bool ready=DesktopReady(); return Obj("supported",Environment.OSVersion.Version.Major>=10,"platform","win32","interactiveDesktop",ready,"accessibility",ready,"screenRecording",ready,"foregroundOnly",true,"message","Windows uses the unlocked active desktop. No macOS-style permissions are needed; each app needs a separate confirmation in Model Loom. Elevated apps and secure/UAC desktops may be inaccessible. Stop: Ctrl+Alt+Esc, the tray menu, or Stop in the chat."); }
    private static List<Window> Windows(int pid) {
        var result=new List<Window>();
        EnumWindows(delegate(IntPtr handle,IntPtr extra) {
            uint owner; GetWindowThreadProcessId(handle,out owner); Rect r; int cloaked=0;
            if(owner!=(uint)pid || !IsWindowVisible(handle) || IsIconic(handle) || !GetWindowRect(handle,out r) || r.Width<=1 || r.Height<=1) return true;
            try { DwmGetWindowAttribute(handle,14,out cloaked,4); } catch(DllNotFoundException) {}
            if(cloaked!=0) return true;
            var title=new StringBuilder(1024); GetWindowText(handle,title,title.Capacity);
            result.Add(new Window { Handle=handle, Frame=r, Title=title.ToString() }); return true;
        },IntPtr.Zero);
        return result;
    }
    private static Process RunningId(string id) {
        var parts=id.Split(':'); int pid;
        if(parts.Length!=3 || parts[0]!="win32" || !Int32.TryParse(parts[1],out pid) || pid<=0) throw new Exception("Use an appId from computer_apps or an absolute .exe path.");
        var p=Process.GetProcessById(pid);
        if(p.HasExited || Launch(p)!=parts[2]) { p.Dispose(); throw new Exception("The application exited or its process changed. List apps and request access again."); }
        return p;
    }
    private static Dictionary<string,object> Resolve(string id) {
        if(id.StartsWith("win32:",StringComparison.Ordinal)) {
            using(var p=RunningId(id)) return Obj("bundleId",id,"appId",id,"name",p.ProcessName,"path",p.MainModule.FileName,"pid",p.Id);
        }
        if(id.Length<4 || !Char.IsLetter(id[0]) || id[1]!=':' || (id[2]!='\\' && id[2]!='/') || !id.EndsWith(".exe",StringComparison.OrdinalIgnoreCase) || !File.Exists(id)) throw new Exception("Use a running appId from computer_apps or an existing absolute local .exe path, without arguments.");
        var file=Path.GetFullPath(id);
        return Obj("bundleId",id,"appId",id,"name",Path.GetFileNameWithoutExtension(file),"path",file,"pid",0);
    }
    private static Process ApprovedProcess(Dictionary<string,object> data) {
        double pid=Num(data,"pid"); if(pid<1 || pid>Int32.MaxValue || Math.Truncate(pid)!=pid) throw new Exception("Invalid process ID.");
        var p=Process.GetProcessById((int)pid);
        try { if(p.HasExited || Launch(p)!=Str(data,"launched") || !String.Equals(p.MainModule.FileName,Str(data,"path"),StringComparison.OrdinalIgnoreCase)) throw new Exception("The approved process changed. Open it again to renew access."); return p; }
        catch { p.Dispose(); throw; }
    }
    private static Dictionary<string,object> Open(Dictionary<string,object> data) {
        RequireDesktop(); string id=Str(data,"bundleId"); var resolved=Resolve(id);
        if(!String.Equals((string)resolved["path"],Str(data,"path"),StringComparison.OrdinalIgnoreCase)) throw new Exception("Application path changed. Request access again.");
        Process process=null;
        try {
            if(id.StartsWith("win32:",StringComparison.Ordinal)) process=RunningId(id);
            else {
                process=Process.Start(new ProcessStartInfo { FileName=(string)resolved["path"], UseShellExecute=false, WorkingDirectory=Path.GetDirectoryName((string)resolved["path"]) });
                if(process==null) throw new Exception("Application did not start.");
                try { process.WaitForInputIdle(3000); } catch(InvalidOperationException) {}
                // Packaged aliases can forward startup to a different executable; never silently grant that process.
                if(process.HasExited) throw new Exception("This app redirected startup. List running apps and connect using its appId instead.");
            }
            if(!String.Equals(process.MainModule.FileName,(string)resolved["path"],StringComparison.OrdinalIgnoreCase)) throw new Exception("The executable changed. List apps and request access again.");
            var windows=Windows(process.Id); if(windows.Count>0) { BringWindowToTop(windows[0].Handle); SetForegroundWindow(windows[0].Handle); }
            return Obj("pid",process.Id,"launched",Launch(process));
        } finally { if(process!=null) process.Dispose(); }
    }
    private static Dictionary<string,object> Frame(Rect r) { return Obj("x",r.Left,"y",r.Top,"width",r.Width,"height",r.Height); }
    private static bool Same(Rect r,Dictionary<string,object> expected) { return r.Left==Num(expected,"x") && r.Top==Num(expected,"y") && r.Width==Num(expected,"width") && r.Height==Num(expected,"height"); }
    private static Window Select(List<Window> list, Dictionary<string,object> data) {
        object value; if(data.TryGetValue("windowId",out value) && value!=null) {
            double id=Num(data,"windowId"); if(id<=0 || id>UInt32.MaxValue || Math.Truncate(id)!=id) throw new Exception("Invalid window ID.");
            var match=list.FirstOrDefault(w=>w.Handle.ToInt64()==(long)id); if(match==null) throw new Exception("This window is no longer visible. Observe the application again."); return match;
        }
        return list.FirstOrDefault(w=>w.Handle==GetAncestor(GetForegroundWindow(),2)) ?? list.FirstOrDefault();
    }
    private static List<Dictionary<string,object>> Tree(AutomationElement root, Rect frame) {
        var result=new List<Dictionary<string,object>>(); var timer=Stopwatch.StartNew();
        Walk(root,"0",0,frame,result,timer); return result;
    }
    private static void Walk(AutomationElement element,string id,int depth,Rect frame,List<Dictionary<string,object>> result,Stopwatch timer) {
        if(depth>12 || result.Count>=300 || timer.ElapsedMilliseconds>2500) return;
        try {
            var current=element.Current; var operations=new List<string>(); object pattern;
            if(element.TryGetCurrentPattern(InvokePattern.Pattern,out pattern)) operations.Add("Invoke");
            if(element.TryGetCurrentPattern(SelectionItemPattern.Pattern,out pattern)) operations.Add("Select");
            if(element.TryGetCurrentPattern(TogglePattern.Pattern,out pattern)) operations.Add("Toggle");
            RangeValuePattern range=element.TryGetCurrentPattern(RangeValuePattern.Pattern,out pattern)?(RangeValuePattern)pattern:null;
            if(range!=null && !range.Current.IsReadOnly) operations.AddRange(new[]{"Increment","Decrement","SetValue"});
            string value="";
            if(current.IsPassword) value="[secure field]";
            else if(element.TryGetCurrentPattern(ValuePattern.Pattern,out pattern)) value=Limit(((ValuePattern)pattern).Current.Value,1000);
            else if(element.TryGetCurrentPattern(TextPattern.Pattern,out pattern)) value=Limit(((TextPattern)pattern).DocumentRange.GetText(1000),1000);
            else if(range!=null) value=range.Current.Value.ToString(CultureInfo.InvariantCulture);
            var bounds=current.BoundingRectangle;
            var item=Obj("id",id,"runtimeId",String.Join(".",element.GetRuntimeId()),"role",current.ControlType.ProgrammaticName,"title",Limit(current.Name,500),"description",Limit(current.HelpText,500),"automationId",current.AutomationId,"actions",operations,"value",value,
                "frame",bounds.IsEmpty || Double.IsInfinity(bounds.Left) || Double.IsNaN(bounds.Left) ? null : Obj("x",bounds.Left-frame.Left,"y",bounds.Top-frame.Top,"width",bounds.Width,"height",bounds.Height));
            if(range!=null) { item["min"]=range.Current.Minimum; item["max"]=range.Current.Maximum; }
            result.Add(item);
            var child=TreeWalker.ControlViewWalker.GetFirstChild(element); int index=0;
            while(child!=null && result.Count<300 && timer.ElapsedMilliseconds<2500) { Walk(child,id+"/"+index,depth+1,frame,result,timer); child=TreeWalker.ControlViewWalker.GetNextSibling(child); index++; }
        } catch(ElementNotAvailableException) {} catch(InvalidOperationException) {} catch(COMException) {}
    }
    private static AutomationElement Find(AutomationElement root,Dictionary<string,object> expected) {
        var parts=Str(expected,"id").Split('/'); if(parts[0]!="0" || parts.Length>14) throw new Exception("Invalid UI Automation element.");
        var element=root;
        for(int i=1;i<parts.Length;i++) {
            int index; if(!Int32.TryParse(parts[i],out index)||index<0||index>300) throw new Exception("Invalid UI Automation path.");
            element=TreeWalker.ControlViewWalker.GetFirstChild(element);
            while(index-->0 && element!=null) element=TreeWalker.ControlViewWalker.GetNextSibling(element);
            if(element==null) throw new Exception("The UI changed. Observe again.");
        }
        if(element.Current.ControlType.ProgrammaticName!=Str(expected,"role") || Limit(element.Current.Name,500)!=(string)expected["title"] || String.Join(".",element.GetRuntimeId())!=Str(expected,"runtimeId")) throw new Exception("The UI element changed. Observe again.");
        return element;
    }
    private static Dictionary<string,object> Observe(Process p,Dictionary<string,object> data) {
        RequireDesktop(); var list=Windows(p.Id); var summaries=list.Select(w=>Obj("windowId",w.Handle.ToInt64(),"title",w.Title,"frame",Frame(w.Frame))).ToList();
        var window=Select(list,data); if(window==null) return Obj("windows",summaries,"message","No visible windows. Open a window in this application and observe again.");
        var frame=window.Frame; if(frame.Width>12000 || frame.Height>12000 || (long)frame.Width*frame.Height>40000000) throw new Exception("Window is too large to capture. Resize it and observe again.");
        using(var bitmap=new Bitmap(frame.Width,frame.Height,PixelFormat.Format32bppArgb)) {
            using(var graphics=Graphics.FromImage(bitmap)) {
                var dc=graphics.GetHdc(); bool captured;
                try { captured=PrintWindow(window.Handle,dc,2); } finally { graphics.ReleaseHdc(dc); }
                if(!captured) throw new Exception("This application could not render a window screenshot. Keep it visible; protected or elevated apps may require manual interaction.");
            }
            double scale=Math.Min(1.0,1600.0/Math.Max(bitmap.Width,bitmap.Height)); int width=Math.Max(1,(int)Math.Round(bitmap.Width*scale)),height=Math.Max(1,(int)Math.Round(bitmap.Height*scale));
            List<Dictionary<string,object>> elements;
            try { elements=Tree(AutomationElement.FromHandle(window.Handle),frame); } catch(Exception) { elements=new List<Dictionary<string,object>>(); }
            using(var resized=new Bitmap(width,height)) using(var graphics=Graphics.FromImage(resized)) using(var stream=new MemoryStream()) {
                graphics.InterpolationMode=InterpolationMode.HighQualityBicubic; graphics.DrawImage(bitmap,0,0,width,height); resized.Save(stream,ImageFormat.Png);
                return Obj("windowId",window.Handle.ToInt64(),"title",window.Title,"windows",summaries,"frame",Frame(frame),"imageWidth",width,"imageHeight",height,"elements",elements,"image",Convert.ToBase64String(stream.ToArray()));
            }
        }
    }
    private static void VerifyFocus(Window window) { RequireDesktop(); if(GetAncestor(GetForegroundWindow(),2)!=window.Handle) throw new Exception("Focus changed. No further input was sent. Observe the window again."); }
    private static void Focus(Window window) { BringWindowToTop(window.Handle); SetForegroundWindow(window.Handle); Thread.Sleep(150); VerifyFocus(window); }
    // Image pixels to screen pixels, without checking what is under them.
    private static Point ScreenPoint(Dictionary<string,object> data,Dictionary<string,object> xy,Window window,string keyX="x",string keyY="y") {
        double x=Num(xy,keyX),y=Num(xy,keyY),width=Num(data,"imageWidth"),height=Num(data,"imageHeight");
        if(width<=0||height<=0||x<0||y<0||x>=width||y>=height) throw new Exception("Coordinates are outside the observed window.");
        return new Point(window.Frame.Left+(int)Math.Round(x*window.Frame.Width/width),window.Frame.Top+(int)Math.Round(y*window.Frame.Height/height));
    }
    private static Point Position(Dictionary<string,object> data,Window window,string keyX="x",string keyY="y") {
        var point=ScreenPoint(data,data,window,keyX,keyY);
        VerifyFocus(window); if(TopWindow(point,data)!=window.Handle) throw new Exception("Another window covers this point. No input was sent."); return point;
    }
    private static List<ushort> Modifiers(Dictionary<string,object> data) {
        var result=new List<ushort>(); object raw; if(!data.TryGetValue("modifiers",out raw) || raw==null) return result;
        var names=((IEnumerable)raw).Cast<object>().ToArray(); if(names.Length>4) throw new Exception("Invalid modifiers.");
        foreach(var name in names) {
            ushort key=(string)name=="SHIFT"?(ushort)16:(string)name=="CTRL"?(ushort)17:(string)name=="ALT"?(ushort)18:(ushort)0;
            if((string)name=="CMD") throw new Exception("CMD is macOS only; use CTRL on Windows.");
            if(key==0) throw new Exception("Modifiers must be SHIFT, CTRL or ALT."); if(!result.Contains(key)) result.Add(key);
        }
        return result;
    }
    private static string Opt(Dictionary<string,object> data,string key,string fallback) { object value; return data.TryGetValue(key,out value)&&value!=null?(string)value:fallback; }
    // The top-level window under a point, past Model Loom's own click-through overlays (the AI cursor and the
    // session notice: WS_EX_TRANSPARENT, so input passes them too). Other windows of that process still cover.
    private static IntPtr TopWindow(Point point,Dictionary<string,object> data) {
        IntPtr hit=GetAncestor(WindowFromPoint(point),2); object value; int overlay=0;
        if(data.TryGetValue("overlayPid",out value) && value!=null) overlay=(int)Num(data,"overlayPid");
        for(int guard=0; overlay>0 && hit!=IntPtr.Zero && guard<1000; guard++) {
            uint owner; GetWindowThreadProcessId(hit,out owner);
            if(owner!=(uint)overlay || (GetWindowLongPtr(hit,-20).ToInt64() & 0x20)==0) break;
            var next=GetWindow(hit,2); hit=IntPtr.Zero;
            for(; next!=IntPtr.Zero; next=GetWindow(next,2)) {
                Rect r; int cloaked=0;
                if(!IsWindowVisible(next) || IsIconic(next) || !GetWindowRect(next,out r) || point.X<r.Left || point.X>=r.Right || point.Y<r.Top || point.Y>=r.Bottom) continue;
                try { DwmGetWindowAttribute(next,14,out cloaked,4); } catch(DllNotFoundException) {}
                if(cloaked==0) { hit=next; break; }
            }
        }
        return hit;
    }
    private static Input Mouse(uint flags,uint value,Point point) {
        int left=GetSystemMetrics(76),top=GetSystemMetrics(77),width=GetSystemMetrics(78),height=GetSystemMetrics(79);
        if(width<2||height<2) throw new Exception("No usable desktop bounds.");
        return new Input { Type=0,Data=new InputUnion { Mouse=new MouseInput { X=(int)Math.Round((point.X-left)*65535.0/(width-1)),Y=(int)Math.Round((point.Y-top)*65535.0/(height-1)),Flags=flags,MouseData=value } } };
    }
    private static Input Key(ushort key,bool up,ushort scan=0) { return new Input { Type=1,Data=new InputUnion { Keyboard=new KeyboardInput { Key=key,Scan=scan,Flags=(scan!=0?4U:0U)|(up?2U:0U) } } }; }
    private static void Send(Window window,List<Input> input) {
        VerifyFocus(window); if(SendInput((uint)input.Count,input.ToArray(),Marshal.SizeOf(typeof(Input)))!=(uint)input.Count) throw new Exception("Windows refused input (possibly an elevated app). Input may be partial; observe before continuing.");
    }
    // SendInput clicks and wheels land where the real pointer is, so the batch moves it there; the same batch moves it
    // back, so the user's pointer stays put and only the AI cursor overlay shows where the agent acts.
    private static void SendPointer(Window window,List<Input> input) {
        Point home; if(GetCursorPos(out home)) input.Add(Mouse(0xc001,0,home));
        Send(window,input);
    }
    private static void RequireReleasedModifiers() { foreach(int key in new[]{0x10,0x11,0x12,0x5b,0x5c}) if(GetAsyncKeyState(key)<0) throw new Exception("Release the physical modifier keys before Computer Use sends input."); }
    private static ushort KeyCode(string name) {
        ushort code; var named=new Dictionary<string,ushort> { {"ENTER",13},{"RETURN",13},{"TAB",9},{"SPACE",32},{"BACKSPACE",8},{"DELETE",46},{"ESC",27},{"ESCAPE",27},{"LEFT",37},{"UP",38},{"RIGHT",39},{"DOWN",40},{"HOME",36},{"END",35},{"PAGEUP",33},{"PAGEDOWN",34},{"INSERT",45} };
        if(named.TryGetValue(name,out code)) return code;
        if(name.Length==1 && ((name[0]>='A'&&name[0]<='Z') || (name[0]>='0'&&name[0]<='9'))) return (ushort)name[0];
        int f; if(name.StartsWith("F") && Int32.TryParse(name.Substring(1),out f) && f>=1&&f<=12) return (ushort)(111+f);
        throw new Exception("Unsupported Windows key. Use a letter, digit, navigation key, F1–F12, and optional CTRL, ALT, SHIFT.");
    }
    private static Dictionary<string,object> Act(Process p,Dictionary<string,object> data,string action) {
        RequireDesktop(); var window=Select(Windows(p.Id),data); var expected=data["frame"] as Dictionary<string,object>;
        if(window==null||expected==null||!Same(window.Frame,expected)) throw new Exception("Window moved or resized. Observe before acting.");
        Focus(window); Rect now; if(!GetWindowRect(window.Handle,out now)||!Same(now,expected)) throw new Exception("Window moved while focusing. Observe again.");
        if(action=="press") {
            var item=Find(AutomationElement.FromHandle(window.Handle),(Dictionary<string,object>)data["element"]); object pattern; VerifyFocus(window);
            if(item.TryGetCurrentPattern(InvokePattern.Pattern,out pattern)) ((InvokePattern)pattern).Invoke();
            else if(item.TryGetCurrentPattern(SelectionItemPattern.Pattern,out pattern)) ((SelectionItemPattern)pattern).Select();
            else if(item.TryGetCurrentPattern(TogglePattern.Pattern,out pattern)) ((TogglePattern)pattern).Toggle();
            else throw new Exception("This control has no supported action. Observe again.");
        } else if(action=="adjust") {
            var item=Find(AutomationElement.FromHandle(window.Handle),(Dictionary<string,object>)data["element"]); object pattern;
            if(!item.TryGetCurrentPattern(RangeValuePattern.Pattern,out pattern) || ((RangeValuePattern)pattern).Current.IsReadOnly) throw new Exception("This control has no adjustable value. Observe again.");
            var range=(RangeValuePattern)pattern; double min=range.Current.Minimum,max=range.Current.Maximum;
            if(data.ContainsKey("value") && data["value"]!=null) {
                double target=Num(data,"value"); if(target<min||target>max) throw new Exception("Value is outside "+min.ToString(CultureInfo.InvariantCulture)+"–"+max.ToString(CultureInfo.InvariantCulture)+".");
                VerifyFocus(window); range.SetValue(target);
            } else {
                string step=Opt(data,"step",""); int count=data.ContainsKey("count")&&data["count"]!=null?(int)Num(data,"count"):1;
                if((step!="increment"&&step!="decrement")||count<1||count>50) throw new Exception("Pass step increment or decrement with count 1–50, or a numeric value.");
                double change=range.Current.SmallChange>0?range.Current.SmallChange:range.Current.LargeChange>0?range.Current.LargeChange:(max-min)/100;
                for(int i=0;i<count;i++) { VerifyFocus(window); range.SetValue(Math.Max(min,Math.Min(max,range.Current.Value+(step=="decrement"?-change:change)))); Thread.Sleep(20); }
            }
        } else {
            RequireReleasedModifiers();
            if(action=="click") {
                var point=Position(data,window); string button=Opt(data,"button","left"); int count=data.ContainsKey("count")&&data["count"]!=null?(int)Num(data,"count"):1;
                if((button!="left"&&button!="right"&&button!="middle")||count<1||count>3) throw new Exception("Invalid click.");
                uint down=button=="right"?8U:button=="middle"?0x20U:2U; var held=Modifiers(data);
                var input=new List<Input> { Mouse(0xc001,0,point) }; input.AddRange(held.Select(m=>Key(m,false)));
                for(int i=0;i<count;i++) { input.Add(Mouse(down,0,point)); input.Add(Mouse(down*2,0,point)); }
                held.Reverse(); input.AddRange(held.Select(m=>Key(m,true)));
                SendPointer(window,input);
            } else if(action=="move") {
                // Hover state follows the real pointer, so this one leaves it at the point.
                Send(window,new List<Input> { Mouse(0xc001,0,Position(data,window)) });
            } else if(action=="drag") {
                // Every point is checked before the button goes down; once it is down, it is always released.
                var start=Position(data,window); var end=Position(data,window,"toX","toY"); string button=Opt(data,"button","left");
                if(button!="left"&&button!="right") throw new Exception("Invalid drag button.");
                var stops=new List<Point>(); object raw; if(data.TryGetValue("via",out raw) && raw!=null) foreach(var xy in ((IEnumerable)raw).Cast<Dictionary<string,object>>()) stops.Add(ScreenPoint(data,xy,window));
                if(stops.Count>20) throw new Exception("At most 20 via points."); stops.Add(end);
                uint down=button=="right"?8U:2U; var held=Modifiers(data); Point home; bool hasHome=GetCursorPos(out home);
                try {
                    var first=new List<Input> { Mouse(0xc001,0,start) }; first.AddRange(held.Select(m=>Key(m,false))); Send(window,first); Thread.Sleep(30);
                    Send(window,new List<Input> { Mouse(down,0,start) });
                    var from=start;
                    foreach(var stop in stops) {
                        int steps=Math.Max(1,Math.Min(30,(int)Math.Ceiling(Math.Sqrt(Math.Pow(stop.X-from.X,2)+Math.Pow(stop.Y-from.Y,2))/12)));
                        for(int i=1;i<=steps;i++) { Send(window,new List<Input> { Mouse(0xc001,0,new Point(from.X+(stop.X-from.X)*i/steps,from.Y+(stop.Y-from.Y)*i/steps)) }); Thread.Sleep(12); }
                        from=stop;
                    }
                    Thread.Sleep(50);
                } finally {
                    var last=new List<Input> { Mouse(down*2,0,end) }; held.Reverse(); last.AddRange(held.Select(m=>Key(m,true)));
                    SendInput((uint)last.Count,last.ToArray(),Marshal.SizeOf(typeof(Input))); Thread.Sleep(50);
                    if(hasHome) { var back=new[]{ Mouse(0xc001,0,home) }; SendInput(1,back,Marshal.SizeOf(typeof(Input))); }
                }
            } else if(action=="type") {
                string value=Str(data,"text"); if(value.Length>4000) throw new Exception("Text exceeds 4000 UTF-16 units.");
                for(int i=0;i<value.Length;) {
                    var input=new List<Input>(); int end=Math.Min(value.Length,i+20); if(end<value.Length && Char.IsHighSurrogate(value[end-1])) end--;
                    for(;i<end;i++) { input.Add(Key(0,false,value[i])); input.Add(Key(0,true,value[i])); }
                    Send(window,input); Thread.Sleep(5);
                }
            } else if(action=="key") {
                var keys=((IEnumerable)data["keys"]).Cast<object>().ToArray(); if(keys.Length<1||keys.Length>5) throw new Exception("Invalid key chord.");
                var modifiers=new List<ushort>(); ushort key=0;
                foreach(var raw in keys) { string name=((string)raw).ToUpperInvariant(); ushort modifier=0;
                    if(name=="CTRL"||name=="CONTROL") modifier=17; else if(name=="ALT"||name=="OPTION") modifier=18; else if(name=="SHIFT") modifier=16;
                    if(modifier!=0) { if(!modifiers.Contains(modifier)) modifiers.Add(modifier); } else { if(key!=0) throw new Exception("Use one main key per chord."); key=KeyCode(name); }
                }
                if(key==0) throw new Exception("Include a non-modifier key.");
                if((modifiers.Contains(18)&&(key==9||key==27)) || (modifiers.Contains(17)&&key==27) || (modifiers.Contains(17)&&modifiers.Contains(18)&&key==46)) throw new Exception("System-switching key chords are outside this app grant.");
                var input=modifiers.Select(m=>Key(m,false)).ToList(); input.Add(Key(key,false)); input.Add(Key(key,true)); modifiers.Reverse(); input.AddRange(modifiers.Select(m=>Key(m,true))); Send(window,input);
            } else if(action=="scroll") {
                var point=Position(data,window); int dy=(int)Num(data,"deltaY"),dx=data.ContainsKey("deltaX")&&data["deltaX"]!=null?(int)Num(data,"deltaX"):0;
                if(Math.Abs(dy)>2000||Math.Abs(dx)>2000) throw new Exception("Scroll delta exceeds 2000.");
                var input=new List<Input> { Mouse(0xc001,0,point) }; if(dy!=0) input.Add(Mouse(0x800,unchecked((uint)-dy),point)); if(dx!=0) input.Add(Mouse(0x1000,unchecked((uint)dx),point)); SendPointer(window,input);
            } else throw new Exception("Unknown input action.");
        }
        // A batch step before the last one: give the app a moment, then the next input; only the last step observes.
        object observe; if(data.TryGetValue("observe",out observe) && observe is bool && !(bool)observe) { Thread.Sleep(50); return Obj("actionCompleted",true); }
        Thread.Sleep(100);
        try { return Observe(p,data); }
        catch(Exception error) { return Obj("actionCompleted",true,"message","Input was sent but the window could not be observed: "+error.Message+". Observe again; do not repeat input blindly."); }
    }
    private static Dictionary<string,object> Handle(Dictionary<string,object> data) {
        string action=Str(data,"action"); if(action=="status"||action=="request_permissions") return Status();
        if(action=="apps") {
            RequireDesktop(); var apps=new List<Dictionary<string,object>>();
            foreach(var p in Process.GetProcesses()) using(p) { try { if(Windows(p.Id).Count>0) apps.Add(Obj("name",p.ProcessName,"appId",AppId(p),"bundleId",AppId(p),"path",p.MainModule.FileName,"pid",p.Id)); } catch(Exception) {} }
            return Obj("apps",apps.OrderBy(a=>(string)a["name"]).ToList());
        }
        if(action=="resolve") return Resolve(Str(data,"bundleId")); if(action=="open") return Open(data);
        using(var p=ApprovedProcess(data)) { if(action=="observe") return Observe(p,data); return Act(p,data,action); }
    }
    [STAThread] private static int Main() {
        Console.InputEncoding=new UTF8Encoding(false); Console.OutputEncoding=new UTF8Encoding(false);
        try {
            try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch(EntryPointNotFoundException) {}
            string input=Console.In.ReadToEnd(); if(input.Length>100000) throw new Exception("Request too large.");
            var data=Json.Deserialize<Dictionary<string,object>>(input); Console.Write(Json.Serialize(Handle(data))); return 0;
        } catch(Exception error) { Console.Write(Json.Serialize(Obj("error",error.Message))); return 1; }
    }
}
