<#
  HarnessStation Live mode - Windows desktop helper.

  Reads what is on screen through UI Automation (the accessibility tree), not
  screenshots, and acts on it by element ref. The app spawns this script through
  acp_spawn and talks to it in JSON lines; targets/desktop.ts is the other half.

  Commands (stdin, one JSON object per line):
    {"type":"snapshot"}                              emit the current snapshot now, changed or not
    {"type":"act","id":"r1","action":{...},"delayMs":220}
                                                     run a LiveAction; answered by "result"
    {"type":"text","id":"r2","max":20000}            the readable text; answered by "text"
    {"type":"look","id":"r3"}                        a JPEG of the window; answered by "image"
    {"type":"pin","id":"r4","title":"Notepad"}       work in the window whose title contains this
    {"type":"pin","id":"r5","title":null}            follow the window in front again
    {"type":"windows","id":"r6"}                     list the windows that can be worked in
    {"type":"quit"}                                  exit (closing stdin does the same)

  Events (stdout, one JSON object per line, ASCII only):
    {"type":"ready","version":1,"pid":123}
    {"type":"snapshot","snapshot":{title,app,nodes,truncated?},"signals":[...]}
        only when the screen changed (or on request); signals ride along when a
        change of window caused it
    {"type":"signal","signal":{"type":"user-input","kind":"pointer"|"keyboard"}}
    {"type":"signal","signal":{"type":"stop","reason":"..."}}     Escape twice within 700 ms
    {"type":"result","id":"r1","ok":true,"note":"..."} / {"type":"result","id":"r1","ok":false,"error":"..."}
    {"type":"text","id":"r2","text":"..."}
    {"type":"image","id":"r3","dataUrl":"data:image/jpeg;base64,..."|null}
    {"type":"windows","id":"r6","windows":[{"title":"...","app":"..."}]}
    {"type":"error","message":"...","id"?:"r1","fatal"?:true}

  The target is the window in front, except this app's own windows (its parent
  process, plus -IgnoreProcess names) and the shell: while the user is typing to
  the model in HarnessStation, the target stays the window they were in before.
  "pin" fixes the target to one window; a dialog that window opens is followed
  while it is up.

  Never sends password values, and refuses to type into password fields. Actions
  use UI Automation patterns (Invoke, Toggle, SelectionItem, ExpandCollapse,
  Value, Scroll), which don't touch the real mouse or keyboard; real input
  (SendInput) is the fallback, and is marked so it never reads as the user
  taking over.
#>
param(
  [string]$IgnoreProcess = ""
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Write-Fatal([string]$msg) {
  $m = ($msg -replace '[^\x20-\x7E]', ' ') -replace '\\', '\\' -replace '"', '\"'
  [Console]::Out.WriteLine('{"type":"error","fatal":true,"message":"' + $m + '"}')
  [Console]::Out.Flush()
}

$source = @'
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Automation;
using System.Windows.Forms;

namespace HsLive {

// ------------------------------------------------------------------ JSON

public static class Json {
  public static string Write(object v) {
    var sb = new StringBuilder();
    W(sb, v);
    return sb.ToString();
  }

  static void W(StringBuilder sb, object v) {
    if (v == null) { sb.Append("null"); return; }
    var s = v as string;
    if (s != null) { Str(sb, s); return; }
    if (v is bool) { sb.Append((bool)v ? "true" : "false"); return; }
    if (v is int || v is long) { sb.Append(Convert.ToInt64(v).ToString(CultureInfo.InvariantCulture)); return; }
    if (v is double) {
      var d = (double)v;
      if (double.IsNaN(d) || double.IsInfinity(d)) { sb.Append("null"); return; }
      sb.Append(d.ToString("R", CultureInfo.InvariantCulture));
      return;
    }
    var dict = v as IDictionary<string, object>;
    if (dict != null) {
      sb.Append('{');
      bool first = true;
      foreach (var kv in dict) {
        if (!first) sb.Append(',');
        first = false;
        Str(sb, kv.Key);
        sb.Append(':');
        W(sb, kv.Value);
      }
      sb.Append('}');
      return;
    }
    var list = v as System.Collections.IEnumerable;
    if (list != null) {
      sb.Append('[');
      bool first = true;
      foreach (var item in list) {
        if (!first) sb.Append(',');
        first = false;
        W(sb, item);
      }
      sb.Append(']');
      return;
    }
    Str(sb, v.ToString());
  }

  // ASCII-only output: everything else goes out as \uXXXX, so no code page or
  // console encoding can mangle it on the way to the app.
  static void Str(StringBuilder sb, string s) {
    sb.Append('"');
    foreach (char c in s) {
      switch (c) {
        case '"': sb.Append("\\\""); break;
        case '\\': sb.Append("\\\\"); break;
        case '\n': sb.Append("\\n"); break;
        case '\r': sb.Append("\\r"); break;
        case '\t': sb.Append("\\t"); break;
        default:
          if (c < 0x20 || c > 0x7e) sb.Append("\\u").Append(((int)c).ToString("x4"));
          else sb.Append(c);
          break;
      }
    }
    sb.Append('"');
  }

  public static object Parse(string s) {
    int i = 0;
    var v = Val(s, ref i);
    Ws(s, ref i);
    if (i != s.Length) throw new FormatException("trailing characters");
    return v;
  }

  static void Ws(string s, ref int i) {
    while (i < s.Length && char.IsWhiteSpace(s[i])) i++;
  }

  static object Val(string s, ref int i) {
    Ws(s, ref i);
    if (i >= s.Length) throw new FormatException("unexpected end");
    char c = s[i];
    if (c == '{') {
      i++;
      var d = new Dictionary<string, object>();
      Ws(s, ref i);
      if (i < s.Length && s[i] == '}') { i++; return d; }
      while (true) {
        Ws(s, ref i);
        string k = StrP(s, ref i);
        Ws(s, ref i);
        if (i >= s.Length || s[i] != ':') throw new FormatException("expected :");
        i++;
        d[k] = Val(s, ref i);
        Ws(s, ref i);
        if (i < s.Length && s[i] == ',') { i++; continue; }
        if (i < s.Length && s[i] == '}') { i++; return d; }
        throw new FormatException("expected , or }");
      }
    }
    if (c == '[') {
      i++;
      var l = new List<object>();
      Ws(s, ref i);
      if (i < s.Length && s[i] == ']') { i++; return l; }
      while (true) {
        l.Add(Val(s, ref i));
        Ws(s, ref i);
        if (i < s.Length && s[i] == ',') { i++; continue; }
        if (i < s.Length && s[i] == ']') { i++; return l; }
        throw new FormatException("expected , or ]");
      }
    }
    if (c == '"') return StrP(s, ref i);
    if (string.CompareOrdinal(s, i, "true", 0, 4) == 0) { i += 4; return true; }
    if (string.CompareOrdinal(s, i, "false", 0, 5) == 0) { i += 5; return false; }
    if (string.CompareOrdinal(s, i, "null", 0, 4) == 0) { i += 4; return null; }
    int start = i;
    while (i < s.Length && "+-0123456789.eE".IndexOf(s[i]) >= 0) i++;
    if (i == start) throw new FormatException("unexpected character");
    return double.Parse(s.Substring(start, i - start), NumberStyles.Float, CultureInfo.InvariantCulture);
  }

  static string StrP(string s, ref int i) {
    if (i >= s.Length || s[i] != '"') throw new FormatException("expected string");
    i++;
    var sb = new StringBuilder();
    while (i < s.Length) {
      char c = s[i++];
      if (c == '"') return sb.ToString();
      if (c != '\\') { sb.Append(c); continue; }
      if (i >= s.Length) break;
      char e = s[i++];
      switch (e) {
        case 'n': sb.Append('\n'); break;
        case 'r': sb.Append('\r'); break;
        case 't': sb.Append('\t'); break;
        case 'b': sb.Append('\b'); break;
        case 'f': sb.Append('\f'); break;
        case 'u':
          if (i + 4 > s.Length) throw new FormatException("bad escape");
          sb.Append((char)int.Parse(s.Substring(i, 4), NumberStyles.HexNumber, CultureInfo.InvariantCulture));
          i += 4;
          break;
        default: sb.Append(e); break;
      }
    }
    throw new FormatException("unterminated string");
  }
}

// ------------------------------------------------------------------ Win32

[StructLayout(LayoutKind.Sequential)]
public struct RECT { public int Left, Top, Right, Bottom; }

[StructLayout(LayoutKind.Sequential)]
public struct POINT { public int X, Y; }

[StructLayout(LayoutKind.Sequential)]
public struct MSG { public IntPtr hwnd; public uint message; public IntPtr wParam; public IntPtr lParam; public uint time; public POINT pt; }

[StructLayout(LayoutKind.Sequential)]
public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }

[StructLayout(LayoutKind.Sequential)]
public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }

[StructLayout(LayoutKind.Sequential)]
public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }

[StructLayout(LayoutKind.Sequential)]
public struct HARDWAREINPUT { public uint uMsg; public ushort wParamL; public ushort wParamH; }

[StructLayout(LayoutKind.Explicit)]
public struct InputUnion {
  [FieldOffset(0)] public MOUSEINPUT mi;
  [FieldOffset(0)] public KEYBDINPUT ki;
  [FieldOffset(0)] public HARDWAREINPUT hi;
}

[StructLayout(LayoutKind.Sequential)]
public struct INPUT { public uint type; public InputUnion u; }

[StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
public struct PROCESSENTRY32 {
  public uint dwSize; public uint cntUsage; public uint th32ProcessID; public IntPtr th32DefaultHeapID;
  public uint th32ModuleID; public uint cntThreads; public uint th32ParentProcessID; public int pcPriClassBase;
  public uint dwFlags;
  [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string szExeFile;
}

public delegate void WinEventDelegate(IntPtr hook, uint ev, IntPtr hwnd, int idObject, int idChild, uint thread, uint time);
public delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr lParam);

public static class Native {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr h, uint flags);
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr h, uint cmd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder sb, int max);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder sb, int max);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int idx);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT p);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int vk);
  [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO li);
  [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint n, INPUT[] inputs, int size);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern short VkKeyScan(char c);
  [DllImport("user32.dll")] public static extern IntPtr SetWinEventHook(uint min, uint max, IntPtr mod, WinEventDelegate cb, uint pid, uint tid, uint flags);
  [DllImport("user32.dll")] public static extern int GetMessage(out MSG m, IntPtr h, uint min, uint max);
  [DllImport("user32.dll")] public static extern bool TranslateMessage(ref MSG m);
  [DllImport("user32.dll")] public static extern IntPtr DispatchMessage(ref MSG m);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr v);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr h, int attr, out int val, int size);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr h, int attr, out RECT val, int size);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern bool Process32FirstW(IntPtr snap, ref PROCESSENTRY32 e);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern bool Process32NextW(IntPtr snap, ref PROCESSENTRY32 e);
  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll")] public static extern void ExitProcess(uint code);

  public static string Title(IntPtr h) {
    var sb = new StringBuilder(512);
    GetWindowText(h, sb, sb.Capacity);
    return sb.ToString();
  }

  public static string Class(IntPtr h) {
    var sb = new StringBuilder(256);
    GetClassName(h, sb, sb.Capacity);
    return sb.ToString();
  }

  public static int Pid(IntPtr h) {
    uint pid;
    GetWindowThreadProcessId(h, out pid);
    return (int)pid;
  }

  public static bool Cloaked(IntPtr h) {
    int v;
    try { return DwmGetWindowAttribute(h, 14, out v, 4) == 0 && v != 0; } catch { return false; }
  }

  public static int ParentPid(int pid) {
    IntPtr snap = CreateToolhelp32Snapshot(2, 0);
    if (snap == IntPtr.Zero || snap == new IntPtr(-1)) return 0;
    try {
      var e = new PROCESSENTRY32();
      e.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32));
      if (!Process32FirstW(snap, ref e)) return 0;
      do {
        if (e.th32ProcessID == (uint)pid) return (int)e.th32ParentProcessID;
      } while (Process32NextW(snap, ref e));
    } finally { CloseHandle(snap); }
    return 0;
  }

  public static void DpiAware() {
    try { if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return; } catch { }
    try { SetProcessDPIAware(); } catch { }
  }
}

// ------------------------------------------------------------------ overlay

// A click-through border drawn around the element about to be acted on, for
// the pause before the action, so someone watching can follow along. Never
// takes focus.
public class OverlayForm : Form {
  public OverlayForm() {
    FormBorderStyle = FormBorderStyle.None;
    ShowInTaskbar = false;
    StartPosition = FormStartPosition.Manual;
    BackColor = Color.Magenta;
    TransparencyKey = Color.Magenta;
    TopMost = true;
  }
  protected override bool ShowWithoutActivation { get { return true; } }
  protected override CreateParams CreateParams {
    get {
      var cp = base.CreateParams;
      cp.ExStyle |= 0x20 | 0x80 | 0x80000 | 0x8 | 0x08000000; // transparent, toolwindow, layered, topmost, noactivate
      return cp;
    }
  }
  protected override void OnPaint(PaintEventArgs e) {
    using (var pen = new Pen(Color.FromArgb(255, 56, 132, 255), 4)) {
      e.Graphics.DrawRectangle(pen, 2, 2, Width - 5, Height - 5);
    }
  }
}

public static class Overlay {
  static OverlayForm form;
  static bool failed;

  static bool Ensure() {
    if (form != null) return true;
    if (failed) return false;
    var ready = new ManualResetEvent(false);
    var t = new Thread(() => {
      try {
        form = new OverlayForm();
        var h = form.Handle;
        ready.Set();
        Application.Run();
      } catch { failed = true; ready.Set(); }
    });
    t.IsBackground = true;
    t.SetApartmentState(ApartmentState.STA);
    t.Start();
    ready.WaitOne(3000);
    return form != null;
  }

  public static void Show(System.Windows.Rect r) {
    if (r.IsEmpty || r.Width < 1 || r.Height < 1) return;
    try {
      if (!Ensure()) return;
      int x = (int)r.X - 6, y = (int)r.Y - 6, w = (int)r.Width + 12, h = (int)r.Height + 12;
      form.BeginInvoke(new Action(() => {
        // HWND_TOPMOST, SWP_NOACTIVATE | SWP_SHOWWINDOW
        Native.SetWindowPos(form.Handle, new IntPtr(-1), x, y, w, h, 0x0010 | 0x0040);
        form.Invalidate();
      }));
    } catch { }
  }

  public static void Hide() {
    try {
      if (form == null) return;
      form.BeginInvoke(new Action(() => {
        // SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_HIDEWINDOW
        Native.SetWindowPos(form.Handle, IntPtr.Zero, 0, 0, 0, 0, 0x0002 | 0x0001 | 0x0004 | 0x0010 | 0x0080);
      }));
    } catch { }
  }
}

// ------------------------------------------------------------------ helper

class Info {
  public string Role;
  public string Name;
  public string Value;
  public List<string> States;
  public bool Password;
  public bool Focusable;
  public System.Windows.Rect Rect;
  public string Key;
}

class Walk {
  public List<Dictionary<string, object>> Nodes = new List<Dictionary<string, object>>();
  public Dictionary<string, AutomationElement> Refs = new Dictionary<string, AutomationElement>();
  public int Fetches;
  public bool Truncated;
}

public static class Helper {
  const int MaxNodes = 300;
  const int MaxFetches = 400;
  const int MaxDepth = 60;
  const long Debounce = 150;
  const long MaxWait = 600;
  const long Fallback = 3000;

  static readonly object outLock = new object();
  static Stream stdout;
  static readonly Stopwatch clock = Stopwatch.StartNew();
  static readonly BlockingCollection<Dictionary<string, object>> queue = new BlockingCollection<Dictionary<string, object>>();

  static readonly HashSet<int> ignorePids = new HashSet<int>();
  static readonly HashSet<string> ignoreNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
    "StartMenuExperienceHost", "ShellExperienceHost", "SearchApp", "SearchHost", "SearchUI", "LockApp", "TextInputHost"
  };
  static readonly HashSet<string> shellClasses = new HashSet<string>(StringComparer.Ordinal) {
    "Shell_TrayWnd", "Shell_SecondaryTrayWnd", "Progman", "WorkerW", "MultitaskingViewFrame", "ForegroundStaging",
    "XamlExplorerHostIslandWindow", "TaskListThumbnailWnd", "NotifyIconOverflowWindow", "TopLevelWindowForOverflowXamlIsland"
  };

  static readonly Dictionary<int, string> procNames = new Dictionary<int, string>();
  static readonly Dictionary<int, string> appNames = new Dictionary<int, string>();

  // Shared with the hook and input threads.
  static long lastChange;    // last WinEvent from the target process (ms)
  static long firstChange;   // first unhandled one, for the max wait
  static long injectUntil;   // our own SendInput is in flight until then
  static int fgChanged;
  static volatile int targetPid;
  static IntPtr target = IntPtr.Zero;  // read by the input thread
  static readonly object targetLock = new object();

  // Worker thread only.
  static IntPtr pinned = IntPtr.Zero;
  static long lastSnapshotAt = -100000;
  static string lastSnapshotJson;
  static readonly List<object> pendingSignals = new List<object>();
  static readonly Dictionary<string, string> keyToRef = new Dictionary<string, string>();
  static int nextRef = 1;
  static Dictionary<string, AutomationElement> curRefs = new Dictionary<string, AutomationElement>();
  static Dictionary<string, AutomationElement> prevRefs = new Dictionary<string, AutomationElement>();
  static CacheRequest cache;
  static WinEventDelegate hookProc;

  static long Now() { return clock.ElapsedMilliseconds; }

  static IntPtr Target {
    get { lock (targetLock) return target; }
    set { lock (targetLock) target = value; }
  }

  public static void Emit(Dictionary<string, object> ev) {
    byte[] bytes = Encoding.ASCII.GetBytes(Json.Write(ev) + "\n");
    lock (outLock) {
      try { stdout.Write(bytes, 0, bytes.Length); stdout.Flush(); }
      catch { Quit(); }
    }
  }

  // A clean CLR shutdown takes seconds here (UIA and the overlay's message
  // loop wind down slowly), and there's nothing to save: every line is
  // already flushed.
  public static void Quit() {
    lock (outLock) {
      try { if (stdout != null) stdout.Flush(); } catch { }
      Native.ExitProcess(0);
    }
  }

  static Dictionary<string, object> D(params object[] kv) {
    var d = new Dictionary<string, object>();
    for (int i = 0; i + 1 < kv.Length; i += 2) {
      if (kv[i + 1] != null) d[(string)kv[i]] = kv[i + 1];
    }
    return d;
  }

  static void EmitSignal(Dictionary<string, object> signal) {
    Emit(D("type", "signal", "signal", signal));
  }

  public static void Run(string ignore) {
    Native.DpiAware();
    stdout = Console.OpenStandardOutput();
    int own = Process.GetCurrentProcess().Id;
    ignorePids.Add(own);
    int parent = Native.ParentPid(own);
    if (parent > 0) {
      ignorePids.Add(parent);
      string pn = ProcName(parent);
      if (pn.Length > 0) ignoreNames.Add(pn);
    }
    foreach (var n in (ignore ?? "").Split(new[] { ',', ';' }, StringSplitOptions.RemoveEmptyEntries)) {
      var t = n.Trim();
      if (t.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)) t = t.Substring(0, t.Length - 4);
      if (t.Length > 0) ignoreNames.Add(t);
    }

    cache = new CacheRequest();
    cache.TreeScope = TreeScope.Element | TreeScope.Children;
    cache.AutomationElementMode = AutomationElementMode.Full;
    cache.TreeFilter = new AndCondition(Automation.ControlViewCondition,
      new PropertyCondition(AutomationElement.IsOffscreenProperty, false));
    foreach (var p in new AutomationProperty[] {
      AutomationElement.NameProperty, AutomationElement.ControlTypeProperty, AutomationElement.LocalizedControlTypeProperty,
      AutomationElement.IsEnabledProperty, AutomationElement.HasKeyboardFocusProperty, AutomationElement.IsKeyboardFocusableProperty,
      AutomationElement.IsPasswordProperty, AutomationElement.IsRequiredForFormProperty, AutomationElement.BoundingRectangleProperty,
      AutomationElement.RuntimeIdProperty, AutomationElement.AutomationIdProperty,
      AutomationElement.IsValuePatternAvailableProperty, AutomationElement.IsTextPatternAvailableProperty,
      ValuePattern.ValueProperty, ValuePattern.IsReadOnlyProperty, TogglePattern.ToggleStateProperty,
      ExpandCollapsePattern.ExpandCollapseStateProperty, SelectionItemPattern.IsSelectedProperty, RangeValuePattern.ValueProperty
    }) cache.Add(p);

    Start(HookLoop, ApartmentState.STA);
    Start(InputLoop, ApartmentState.MTA);
    Emit(D("type", "ready", "version", 1, "pid", own));
    Start(WorkerLoop, ApartmentState.MTA);

    var reader = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
    string line;
    while ((line = reader.ReadLine()) != null) {
      line = line.Trim();
      if (line.Length == 0) continue;
      Dictionary<string, object> cmd = null;
      try { cmd = Json.Parse(line) as Dictionary<string, object>; } catch { }
      if (cmd == null) { Emit(D("type", "error", "message", "Couldn't read that command.")); continue; }
      if (Str(cmd, "type") == "quit") break;
      queue.Add(cmd);
    }
    Quit();
  }

  static void Start(ThreadStart fn, ApartmentState apt) {
    var t = new Thread(fn);
    t.IsBackground = true;
    t.SetApartmentState(apt);
    t.Start();
  }

  static string Str(Dictionary<string, object> d, string k) {
    object v;
    return d != null && d.TryGetValue(k, out v) && v != null ? Convert.ToString(v, CultureInfo.InvariantCulture) : null;
  }

  static bool Bool(Dictionary<string, object> d, string k, bool dflt) {
    object v;
    return d != null && d.TryGetValue(k, out v) && v is bool ? (bool)v : dflt;
  }

  static int Int(Dictionary<string, object> d, string k, int dflt) {
    object v;
    if (d != null && d.TryGetValue(k, out v) && v is double) return (int)Math.Max(0, Math.Min(int.MaxValue, (double)v));
    return dflt;
  }

  // ---------------------------------------------------------------- threads

  static void HookLoop() {
    hookProc = OnWinEvent;
    const uint flags = 0x0000 | 0x0002; // WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS
    Native.SetWinEventHook(0x0003, 0x0003, IntPtr.Zero, hookProc, 0, 0, flags);  // foreground
    Native.SetWinEventHook(0x8000, 0x800A, IntPtr.Zero, hookProc, 0, 0, flags);  // create .. statechange
    Native.SetWinEventHook(0x800C, 0x800E, IntPtr.Zero, hookProc, 0, 0, flags);  // name, description, value
    MSG m;
    while (Native.GetMessage(out m, IntPtr.Zero, 0, 0) > 0) {
      Native.TranslateMessage(ref m);
      Native.DispatchMessage(ref m);
    }
  }

  // Runs on the hook thread for every event in the system: stamp and return.
  static void OnWinEvent(IntPtr hook, uint ev, IntPtr hwnd, int idObject, int idChild, uint thread, uint time) {
    if (ev == 0x0003) { Interlocked.Exchange(ref fgChanged, 1); return; }
    int pid = targetPid;
    if (pid == 0 || hwnd == IntPtr.Zero) return;
    if (Native.Pid(hwnd) != pid) return;
    long now = Now();
    Interlocked.Exchange(ref lastChange, now);
    Interlocked.CompareExchange(ref firstChange, now, 0);
  }

  static uint LastInput() {
    var li = new LASTINPUTINFO();
    li.cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO));
    return Native.GetLastInputInfo(ref li) ? li.dwTime : 0;
  }

  // Polls, never hooks: the last-input clock and the cursor tell "someone used
  // the keyboard or mouse" apart from our own (injected) input, and Escape is
  // watched on its own for the stop gesture. No keystrokes are recorded.
  static void InputLoop() {
    uint lastInput = LastInput();
    POINT lastCursor;
    Native.GetCursorPos(out lastCursor);
    bool escDown = false;
    long lastEsc = -1;
    var buttons = new bool[3];
    var vks = new[] { 0x01, 0x02, 0x04 };
    // Short, so a signal while the model was idle can't hide the one that
    // matters a moment later, when it has started working.
    const long Throttle = 300;
    long lastPointer = -10000, lastKeyboard = -10000;
    bool wasDown = false;
    while (true) {
      Thread.Sleep(30);
      long now = Now();
      bool injecting = now < Interlocked.Read(ref injectUntil);

      bool esc = (Native.GetAsyncKeyState(0x1B) & 0x8000) != 0;
      if (esc && !escDown && !injecting) {
        if (lastEsc >= 0 && now - lastEsc <= 700) {
          EmitSignal(D("type", "stop", "reason", "Escape pressed twice"));
          lastEsc = -1;
        } else {
          lastEsc = now;
        }
      }
      escDown = esc;

      bool pressed = false, anyDown = false;
      for (int i = 0; i < 3; i++) {
        bool down = (Native.GetAsyncKeyState(vks[i]) & 0x8000) != 0;
        if (down && !buttons[i]) pressed = true;
        if (down) anyDown = true;
        buttons[i] = down;
      }
      // A button let go since the last look is the mouse too, not a key.
      bool mouseButtons = anyDown || wasDown;
      wasDown = anyDown;
      POINT cur;
      Native.GetCursorPos(out cur);
      bool moved = cur.X != lastCursor.X || cur.Y != lastCursor.Y;
      lastCursor = cur;
      uint li = LastInput();
      bool advanced = li != lastInput;
      lastInput = li;
      if (injecting) continue;

      IntPtr t = Target;
      int tp = targetPid;
      if (t == IntPtr.Zero || tp == 0) continue;
      if (pressed) {
        IntPtr under = Native.GetAncestor(Native.WindowFromPoint(cur), 2);
        if ((under == t || Native.Pid(under) == tp) && now - lastPointer > Throttle) {
          lastPointer = now;
          EmitSignal(D("type", "user-input", "kind", "pointer"));
        }
      } else if (advanced && !moved && !mouseButtons) {
        IntPtr fg = Native.GetForegroundWindow();
        if ((fg == t || Native.Pid(fg) == tp) && now - lastKeyboard > Throttle) {
          lastKeyboard = now;
          EmitSignal(D("type", "user-input", "kind", "keyboard"));
        }
      }
    }
  }

  static void WorkerLoop() {
    try { Retarget(); } catch (Exception e) { Emit(D("type", "error", "message", e.Message)); }
    long lastParentCheck = Now();
    while (true) {
      Dictionary<string, object> cmd;
      if (queue.TryTake(out cmd, 40)) {
        try { Handle(cmd); }
        catch (Exception e) {
          string id = Str(cmd, "id");
          if (Str(cmd, "type") == "act") Emit(D("type", "result", "id", id, "ok", false, "error", Plain(e)));
          else Emit(D("type", "error", "id", id, "message", Plain(e)));
        }
        continue;
      }
      try { Tick(); } catch (Exception e) { Emit(D("type", "error", "message", e.Message)); Thread.Sleep(500); }
      long now = Now();
      if (now - lastParentCheck > 5000) {
        lastParentCheck = now;
        foreach (var pid in ignorePids) {
          if (pid == Process.GetCurrentProcess().Id) continue;
          try { if (Process.GetProcessById(pid).HasExited) Quit(); }
          catch (ArgumentException) { Quit(); }
          catch { }
        }
      }
    }
  }

  static void Tick() {
    long now = Now();
    if (Interlocked.Exchange(ref fgChanged, 0) == 1 || !Native.IsWindow(Target)) Retarget();
    long last = Interlocked.Read(ref lastChange);
    long first = Interlocked.Read(ref firstChange);
    bool dirty = first != 0;
    if (dirty && (now - last >= Debounce || now - first >= MaxWait)) {
      Interlocked.Exchange(ref firstChange, 0);
      Snapshot(false);
    } else if (!dirty && now - lastSnapshotAt >= Fallback) {
      Snapshot(false);  // apps that don't raise events still get noticed
    }
  }

  static void MarkDirty() {
    long now = Now();
    Interlocked.Exchange(ref lastChange, now);
    Interlocked.CompareExchange(ref firstChange, now, 0);
  }

  // ---------------------------------------------------------------- windows

  static string ProcName(int pid) {
    string n;
    if (procNames.TryGetValue(pid, out n)) return n;
    try { n = Process.GetProcessById(pid).ProcessName; } catch { n = ""; }
    procNames[pid] = n;
    return n;
  }

  static string AppName(int pid) {
    string n;
    if (appNames.TryGetValue(pid, out n)) return n;
    n = ProcName(pid);
    try {
      var d = Process.GetProcessById(pid).MainModule.FileVersionInfo.FileDescription;
      if (!string.IsNullOrWhiteSpace(d)) n = d.Trim();
    } catch { }
    appNames[pid] = n;
    return n;
  }

  static bool Ignored(IntPtr h) {
    int pid = Native.Pid(h);
    if (ignorePids.Contains(pid)) return true;
    if (ignoreNames.Contains(ProcName(pid))) return true;
    return shellClasses.Contains(Native.Class(h));
  }

  static bool Usable(IntPtr h) {
    return h != IntPtr.Zero && Native.IsWindow(h) && Native.IsWindowVisible(h) && !Native.Cloaked(h)
      && Native.GetAncestor(h, 2) == h && !Ignored(h);
  }

  // A window someone would call "a window": titled, not a tool palette, not minimized.
  static bool Listable(IntPtr h) {
    if (!Usable(h) || Native.IsIconic(h)) return false;
    if ((Native.GetWindowLong(h, -20) & 0x80) != 0) return false; // WS_EX_TOOLWINDOW
    return Native.Title(h).Trim().Length > 0;
  }

  static List<IntPtr> TopWindows() {
    var list = new List<IntPtr>();
    Native.EnumWindows((h, l) => { list.Add(h); return true; }, IntPtr.Zero);
    return list;
  }

  static IntPtr Resolve() {
    IntPtr fg = Native.GetForegroundWindow();
    if (pinned != IntPtr.Zero) {
      if (!Native.IsWindow(pinned)) {
        pinned = IntPtr.Zero;
        pendingSignals.Add(D("type", "error", "message", "The window I was working in closed."));
      } else {
        // A dialog the pinned window's app opens is where the action is while it's up.
        if (fg != pinned && Usable(fg) && Native.Pid(fg) == Native.Pid(pinned)) return fg;
        return pinned;
      }
    }
    if (Usable(fg)) return fg;
    IntPtr cur = Target;
    if (cur != IntPtr.Zero && Native.IsWindow(cur) && Native.IsWindowVisible(cur)) return cur;
    foreach (var h in TopWindows()) if (Listable(h)) return h;
    return IntPtr.Zero;
  }

  // Returns whether the target changed (and a snapshot went out for it).
  static bool Retarget() {
    IntPtr next = Resolve();
    if (next == Target && (targetPid != 0 || next == IntPtr.Zero)) return false;
    Target = next;
    targetPid = next == IntPtr.Zero ? 0 : Native.Pid(next);
    if (next != IntPtr.Zero) pendingSignals.Add(D("type", "window", "title", Native.Title(next), "app", AppName(targetPid)));
    Snapshot(true);
    return true;
  }

  // Menus and dropdowns are their own top-level windows; show them with the
  // window that opened them.
  static List<IntPtr> Popups(IntPtr t) {
    var list = new List<IntPtr>();
    int pid = Native.Pid(t);
    foreach (var h in TopWindows()) {
      if (h == t || !Native.IsWindowVisible(h) || Native.Pid(h) != pid || Native.Cloaked(h)) continue;
      string cls = Native.Class(h);
      if (cls == "tooltips_class32") continue;
      if (cls == "#32768" || cls == "ComboLBox" || Native.GetWindow(h, 4) == t) list.Add(h);
    }
    return list;
  }

  // ---------------------------------------------------------------- snapshot

  static object Cached(AutomationElement e, AutomationProperty p) {
    try {
      var v = e.GetCachedPropertyValue(p, true);
      return v == AutomationElement.NotSupported ? null : v;
    } catch { return null; }
  }

  static string Clean(string s, int max) {
    if (string.IsNullOrEmpty(s)) return "";
    var sb = new StringBuilder(Math.Min(s.Length, max + 8));
    bool space = false;
    foreach (char c in s) {
      if (char.IsWhiteSpace(c) || char.IsControl(c)) { space = sb.Length > 0; continue; }
      if (space) { sb.Append(' '); space = false; }
      sb.Append(c);
      if (sb.Length >= max) { sb.Append("..."); break; }
    }
    return sb.ToString();
  }

  static string Role(ControlType ct, string loc, bool inCombo) {
    if (ct == ControlType.Button || ct == ControlType.SplitButton) return "button";
    if (ct == ControlType.CheckBox) return "checkbox";
    if (ct == ControlType.RadioButton) return "radio";
    if (ct == ControlType.ComboBox) return "combobox";
    if (ct == ControlType.Edit) return "textbox";
    if (ct == ControlType.Document) return "document";
    if (ct == ControlType.Hyperlink) return "link";
    if (ct == ControlType.ListItem || ct == ControlType.DataItem) return inCombo ? "option" : "listitem";
    if (ct == ControlType.List) return "list";
    if (ct == ControlType.DataGrid) return "grid";
    if (ct == ControlType.Table) return "table";
    if (ct == ControlType.MenuItem) return "menuitem";
    if (ct == ControlType.Menu) return "menu";
    if (ct == ControlType.MenuBar) return "menubar";
    if (ct == ControlType.TabItem) return "tab";
    if (ct == ControlType.Tab) return "tablist";
    if (ct == ControlType.Tree) return "tree";
    if (ct == ControlType.TreeItem) return "treeitem";
    if (ct == ControlType.Text) return loc == "heading" ? "heading" : "text";
    if (ct == ControlType.Image) return "img";
    if (ct == ControlType.Slider) return "slider";
    if (ct == ControlType.Spinner) return "spinbutton";
    if (ct == ControlType.ProgressBar) return "progressbar";
    if (ct == ControlType.ToolBar) return "toolbar";
    if (ct == ControlType.StatusBar) return "status";
    if (ct == ControlType.Header) return "header";
    if (ct == ControlType.HeaderItem) return "columnheader";
    if (ct == ControlType.ScrollBar) return "scrollbar";
    if (ct == ControlType.Thumb) return "thumb";
    if (ct == ControlType.TitleBar) return "titlebar";
    if (ct == ControlType.Separator) return "separator";
    if (ct == ControlType.ToolTip) return "tooltip";
    if (ct == ControlType.Calendar) return "calendar";
    if (ct == ControlType.Window) return loc == "dialog" ? "dialog" : "window";
    if (loc == "dialog" || loc == "alert" || loc == "heading") return loc;
    if (ct == ControlType.Group) return "group";
    if (ct == ControlType.Pane) return "pane";
    return "generic";
  }

  static readonly HashSet<string> Interactive = new HashSet<string> {
    "button", "checkbox", "radio", "combobox", "textbox", "document", "link", "listitem", "option",
    "menuitem", "tab", "treeitem", "slider", "spinbutton"
  };
  static readonly HashSet<string> Content = new HashSet<string> {
    "text", "heading", "img", "progressbar", "columnheader", "tooltip", "dialog", "alert"
  };
  static readonly HashSet<string> Never = new HashSet<string> { "scrollbar", "thumb", "titlebar", "separator", "pane" };
  static readonly HashSet<string> Leaf = new HashSet<string> {
    "button", "checkbox", "radio", "combobox", "textbox", "link", "img", "text", "heading", "slider",
    "spinbutton", "progressbar", "scrollbar", "thumb", "titlebar", "separator", "tab", "menuitem"
  };

  static Info Read(AutomationElement e, bool inCombo, string pathKey) {
    var i = new Info();
    var ct = Cached(e, AutomationElement.ControlTypeProperty) as ControlType;
    string loc = (Cached(e, AutomationElement.LocalizedControlTypeProperty) as string ?? "").ToLowerInvariant();
    i.Role = ct == null ? "generic" : Role(ct, loc, inCombo);
    i.Name = Clean(Cached(e, AutomationElement.NameProperty) as string, 200);
    i.Password = Cached(e, AutomationElement.IsPasswordProperty) is bool && (bool)Cached(e, AutomationElement.IsPasswordProperty);
    i.Focusable = Cached(e, AutomationElement.IsKeyboardFocusableProperty) is bool && (bool)Cached(e, AutomationElement.IsKeyboardFocusableProperty);
    var rect = Cached(e, AutomationElement.BoundingRectangleProperty);
    i.Rect = rect is System.Windows.Rect ? (System.Windows.Rect)rect : System.Windows.Rect.Empty;

    var st = new List<string>();
    if (Cached(e, AutomationElement.HasKeyboardFocusProperty) is bool && (bool)Cached(e, AutomationElement.HasKeyboardFocusProperty)) st.Add("focused");
    var enabled = Cached(e, AutomationElement.IsEnabledProperty);
    if (enabled is bool && !(bool)enabled && Interactive.Contains(i.Role)) st.Add("disabled");
    var toggle = Cached(e, TogglePattern.ToggleStateProperty);
    if (toggle is ToggleState) {
      var ts = (ToggleState)toggle;
      st.Add(ts == ToggleState.On ? "checked" : ts == ToggleState.Off ? "unchecked" : "mixed");
    }
    var sel = Cached(e, SelectionItemPattern.IsSelectedProperty);
    if (sel is bool) {
      if (i.Role == "radio") { if (!(toggle is ToggleState)) st.Add((bool)sel ? "checked" : "unchecked"); }
      else if ((bool)sel) st.Add("selected");
    }
    var ec = Cached(e, ExpandCollapsePattern.ExpandCollapseStateProperty);
    if (ec is ExpandCollapseState) {
      var s = (ExpandCollapseState)ec;
      if (s == ExpandCollapseState.Expanded || s == ExpandCollapseState.PartiallyExpanded) st.Add("expanded");
      else if (s == ExpandCollapseState.Collapsed) st.Add("collapsed");
    }
    var req = Cached(e, AutomationElement.IsRequiredForFormProperty);
    if (req is bool && (bool)req) st.Add("required");
    if (i.Password) st.Add("password");
    var ro = Cached(e, ValuePattern.IsReadOnlyProperty);
    if (ro is bool && (bool)ro && (i.Role == "textbox" || i.Role == "combobox")) st.Add("readonly");
    i.States = st;

    if (!i.Password) {
      var v = Cached(e, ValuePattern.ValueProperty) as string;
      if (v == null) {
        var rv = Cached(e, RangeValuePattern.ValueProperty);
        if (rv is double) v = ((double)rv).ToString("0.##", CultureInfo.InvariantCulture);
      }
      if (v == null && i.Role == "combobox") v = Chosen(e);
      v = Clean(v, i.Role == "document" ? 300 : 500);
      if (v.Length > 0 && v != i.Name) i.Value = v;
    }

    var rid = Cached(e, AutomationElement.RuntimeIdProperty) as int[];
    i.Key = rid != null && rid.Length > 0 ? "r" + string.Join(".", rid) : "p" + pathKey + ":" + i.Role + ":" + i.Name;
    return i;
  }

  // A drop-down list (no edit box) has no Value; what it shows is its selection.
  static string Chosen(AutomationElement e) {
    try {
      object p;
      if (!e.TryGetCurrentPattern(SelectionPattern.Pattern, out p)) return null;
      var sel = ((SelectionPattern)p).Current.GetSelection();
      return sel.Length > 0 ? sel[0].Current.Name : null;
    } catch { return null; }
  }

  static bool Keep(Info i, string parentName) {
    if (Never.Contains(i.Role)) return false;
    if (Interactive.Contains(i.Role)) return true;
    if (Content.Contains(i.Role)) {
      if (i.Role == "dialog" || i.Role == "alert") return true;
      if (i.Name.Length == 0 && i.Value == null) return false;
      // The text inside a button or link is already its name.
      if (parentName != null && (i.Role == "text" || i.Role == "img") && parentName.IndexOf(i.Name, StringComparison.Ordinal) >= 0) return false;
      return true;
    }
    return i.Name.Length > 0;  // structure only when it's labelled
  }

  static string RefFor(string key) {
    string r;
    if (keyToRef.TryGetValue(key, out r)) return r;
    if (keyToRef.Count > 20000) keyToRef.Clear();
    r = "d" + (nextRef++).ToString(CultureInfo.InvariantCulture);
    keyToRef[key] = r;
    return r;
  }

  static AutomationElement Fetch(AutomationElement e) {
    return e.GetUpdatedCache(cache);
  }

  static void Visit(AutomationElement el, int depth, Walk w, string parentName, bool inCombo, string path) {
    AutomationElementCollection kids;
    try { kids = el.CachedChildren; } catch { return; }
    if (kids == null) return;
    int index = 0;
    foreach (AutomationElement k in kids) {
      index++;
      if (w.Nodes.Count >= MaxNodes) { w.Truncated = true; return; }
      Info i;
      string p = path + "/" + index.ToString(CultureInfo.InvariantCulture);
      try { i = Read(k, inCombo, p); } catch { continue; }
      bool keep = Keep(i, parentName);
      if (keep) {
        string r = RefFor(i.Key);
        if (!w.Refs.ContainsKey(r)) {
          w.Refs[r] = k;
          var node = D("ref", r, "role", i.Role, "name", i.Name);
          if (i.Value != null) node["value"] = i.Value;
          if (i.States.Count > 0) node["states"] = i.States;
          w.Nodes.Add(node);
        }
      }
      if (depth >= MaxDepth || Leaf.Contains(i.Role)) continue;
      if (w.Fetches >= MaxFetches) { w.Truncated = true; continue; }
      w.Fetches++;
      AutomationElement full;
      try { full = Fetch(k); } catch { continue; }
      string nextParent = keep && Interactive.Contains(i.Role) && i.Name.Length > 0 ? i.Name : parentName;
      Visit(full, depth + 1, w, nextParent, inCombo || i.Role == "combobox", p);
    }
  }

  static Walk Build(IntPtr hwnd) {
    var w = new Walk();
    var roots = new List<IntPtr> { hwnd };
    roots.AddRange(Popups(hwnd));
    int n = 0;
    foreach (var h in roots) {
      n++;
      AutomationElement root;
      try { root = Fetch(AutomationElement.FromHandle(h)); } catch { continue; }
      Visit(root, 0, w, null, false, n.ToString(CultureInfo.InvariantCulture));
    }
    // A label right before the field it names says nothing the field doesn't.
    for (int i = w.Nodes.Count - 2; i >= 0; i--) {
      var a = w.Nodes[i];
      var b = w.Nodes[i + 1];
      if ((string)a["role"] == "text" && !a.ContainsKey("value") && Interactive.Contains((string)b["role"])
          && (string)a["name"] == (string)b["name"] && ((string)a["name"]).Length > 0) {
        w.Nodes.RemoveAt(i);
      }
    }
    return w;
  }

  static void Snapshot(bool force) {
    IntPtr h = Target;
    Walk w;
    string title = "", app = "";
    if (h != IntPtr.Zero && Native.IsWindow(h)) {
      title = Native.Title(h);
      app = AppName(Native.Pid(h));
      w = Build(h);
    } else {
      w = new Walk();
    }
    lastSnapshotAt = Now();
    prevRefs = curRefs;
    curRefs = w.Refs;
    var snap = D("title", title, "app", app, "nodes", w.Nodes);
    if (w.Truncated) snap["truncated"] = true;
    string json = Json.Write(snap);
    if (!force && json == lastSnapshotJson && pendingSignals.Count == 0) return;
    lastSnapshotJson = json;
    var ev = D("type", "snapshot", "snapshot", snap);
    if (pendingSignals.Count > 0) {
      ev["signals"] = new List<object>(pendingSignals);
      pendingSignals.Clear();
    }
    Emit(ev);
  }

  // ---------------------------------------------------------------- commands

  static void Handle(Dictionary<string, object> cmd) {
    string type = Str(cmd, "type");
    string id = Str(cmd, "id");
    switch (type) {
      case "snapshot":
        if (!Retarget()) Snapshot(true);
        break;
      case "act": {
        object a;
        cmd.TryGetValue("action", out a);
        var result = Act(a as Dictionary<string, object>, Int(cmd, "delayMs", 0));
        result["type"] = "result";
        result["id"] = id;
        Emit(result);
        MarkDirty();
        break;
      }
      case "text":
        Emit(D("type", "text", "id", id, "text", ReadText(Int(cmd, "max", 20000))));
        break;
      case "look": {
        var ev = D("type", "image", "id", id);
        ev["dataUrl"] = Look();
        Emit(ev);
        break;
      }
      case "windows": {
        var list = new List<object>();
        foreach (var h in TopWindows()) {
          if (!Listable(h)) continue;
          list.Add(D("title", Native.Title(h), "app", AppName(Native.Pid(h))));
          if (list.Count >= 40) break;
        }
        Emit(D("type", "windows", "id", id, "windows", list));
        break;
      }
      case "pin":
        Emit(Pin(Str(cmd, "title"), id));
        break;
      default:
        Emit(D("type", "error", "id", id, "message", "Unknown command: " + type));
        break;
    }
  }

  static Dictionary<string, object> Pin(string title, string id) {
    if (string.IsNullOrEmpty(title)) {
      pinned = IntPtr.Zero;
      Retarget();
      return D("type", "result", "id", id, "ok", true, "note", "Following the window in front.");
    }
    IntPtr best = IntPtr.Zero;
    int bestScore = 0;
    foreach (var h in TopWindows()) {
      if (!Usable(h)) continue;
      string t = Native.Title(h);
      int score = string.Equals(t, title, StringComparison.OrdinalIgnoreCase) ? 3
        : t.StartsWith(title, StringComparison.OrdinalIgnoreCase) ? 2
        : t.IndexOf(title, StringComparison.OrdinalIgnoreCase) >= 0 ? 1 : 0;
      if (score > bestScore) { best = h; bestScore = score; }
    }
    if (best == IntPtr.Zero) return D("type", "result", "id", id, "ok", false, "error", "No open window is called \"" + title + "\".");
    pinned = best;
    Retarget();
    return D("type", "result", "id", id, "ok", true, "note", "Working in \"" + Native.Title(best) + "\".");
  }

  static string Plain(Exception e) {
    if (e is ElementNotAvailableException) return "That element is gone - the screen changed. Look at the latest screen and try again.";
    if (e is InvalidOperationException) return "That element can't do that right now (it may be disabled or hidden).";
    if (e is TimeoutException) return "The app didn't respond in time.";
    return e.Message;
  }

  static Dictionary<string, object> Ok(string note) { return D("ok", true, "note", note); }
  static Dictionary<string, object> Fail(string error) { return D("ok", false, "error", error); }

  static Dictionary<string, object> Act(Dictionary<string, object> a, int delayMs) {
    if (a == null) return Fail("No action given.");
    string kind = Str(a, "kind");
    if (kind == "open") return Fail("Opening addresses works in a browser target.");
    string r = Str(a, "ref");
    AutomationElement el = null;
    if (!string.IsNullOrEmpty(r)) {
      if (!curRefs.TryGetValue(r, out el) && !prevRefs.TryGetValue(r, out el)) {
        return Fail("There's no " + r + " on screen now. Use a ref from the latest screen.");
      }
    } else if (kind == "click" || kind == "type" || kind == "select") {
      return Fail("Say which element: give its ref.");
    }

    if (delayMs > 0) {
      if (el != null) { try { Overlay.Show(el.Current.BoundingRectangle); } catch { } }
      Thread.Sleep(Math.Min(delayMs, 5000));
    }
    try {
      switch (kind) {
        case "click": return Click(el);
        case "type": return TypeInto(el, Str(a, "text") ?? "", Bool(a, "replace", true), Bool(a, "submit", false));
        case "select": return Select(el, Str(a, "option") ?? "");
        case "press": return Press(el, Str(a, "key") ?? "");
        case "scroll": return Scroll(el, Str(a, "direction") == "up");
        default: return Fail("Unknown action: " + kind);
      }
    } catch (Exception e) {
      return Fail(Plain(e));
    } finally {
      Overlay.Hide();
    }
  }

  static T Pattern<T>(AutomationElement el, AutomationPattern p) where T : BasePattern {
    object o;
    return el.TryGetCurrentPattern(p, out o) ? o as T : null;
  }

  // Invoke on a classic button blocks until its handler returns - forever, if
  // the handler opens a modal dialog. Don't wait for that.
  static bool Bounded(Action fn, int ms) {
    Exception err = null;
    var t = new Thread(() => { try { fn(); } catch (Exception e) { err = e; } });
    t.IsBackground = true;
    t.Start();
    if (!t.Join(ms)) return false;
    if (err != null) throw err;
    return true;
  }

  static Dictionary<string, object> Click(AutomationElement el) {
    var ct = el.Current.ControlType;
    var toggle = Pattern<TogglePattern>(el, TogglePattern.Pattern);
    var selItem = Pattern<SelectionItemPattern>(el, SelectionItemPattern.Pattern);
    var invoke = Pattern<InvokePattern>(el, InvokePattern.Pattern);
    var expand = Pattern<ExpandCollapsePattern>(el, ExpandCollapsePattern.Pattern);

    if (toggle != null && (ct == ControlType.CheckBox || invoke == null)) {
      toggle.Toggle();
      var s = toggle.Current.ToggleState;
      return Ok("Now " + (s == ToggleState.On ? "checked" : s == ToggleState.Off ? "unchecked" : "mixed") + ".");
    }
    if (selItem != null && (ct == ControlType.RadioButton || ct == ControlType.TabItem || ct == ControlType.ListItem
        || ct == ControlType.TreeItem || ct == ControlType.DataItem || invoke == null)) {
      selItem.Select();
      return Ok(null);
    }
    if (expand != null && (ct == ControlType.ComboBox || invoke == null)) {
      var s = expand.Current.ExpandCollapseState;
      if (s == ExpandCollapseState.Collapsed) { expand.Expand(); return Ok("Opened."); }
      expand.Collapse();
      return Ok("Closed.");
    }
    if (invoke != null) {
      if (!Bounded(() => invoke.Invoke(), 2500)) return Ok("Clicked. It opened something that is waiting for an answer, probably a dialog.");
      return Ok(null);
    }
    return MouseClick(el);
  }

  static Dictionary<string, object> TypeInto(AutomationElement el, string text, bool replace, bool submit) {
    if (el.Current.IsPassword) return Fail("That's a password field. Passwords are for the user to type.");
    var vp = Pattern<ValuePattern>(el, ValuePattern.Pattern);
    bool done = false;
    string unsure = null;
    if (vp != null && !vp.Current.IsReadOnly) {
      string before = vp.Current.Value ?? "";
      string want = replace ? text : before + text;
      vp.SetValue(want);
      string got;
      try { got = vp.Current.Value ?? ""; } catch { got = want; }
      if (Norm(got) == Norm(want)) done = true;
      else if (Norm(got) != Norm(before)) {
        // It changed, just not to exactly this (a mask or formatter) - typing
        // it again would double it.
        done = true;
        unsure = "The field now reads \"" + Clean(got, 120) + "\".";
      }
    }
    if (!done) {
      if (!FocusFor(el)) return Fail("Couldn't bring the window to the front to type. Click it once and ask again.");
      if (replace) SendKeys(Chord("ctrl+a"));
      if (replace && text.Length == 0) SendKeys(Chord("delete"));
      SendText(text);
    }
    if (submit) {
      if (!FocusFor(el)) return Fail("Typed it, but couldn't bring the window to the front to press Enter.");
      SendKeys(Chord("enter"));
      return Ok((unsure != null ? unsure + " " : "") + (done ? "Pressed Enter." : "Typed with the keyboard and pressed Enter."));
    }
    return Ok(unsure ?? (done ? null : "Typed with the keyboard."));
  }

  static string Norm(string s) {
    return (s ?? "").Replace("\r\n", "\n").Replace('\r', '\n');
  }

  static readonly Condition OptionCondition = new OrCondition(
    new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.ListItem),
    new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.TreeItem),
    new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.TabItem),
    new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.DataItem),
    new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.MenuItem),
    new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.RadioButton));

  static AutomationElement FindOption(AutomationElement el, string option, List<string> seen) {
    AutomationElementCollection items;
    try { items = el.FindAll(TreeScope.Descendants, OptionCondition); } catch { return null; }
    AutomationElement starts = null, contains = null;
    string want = option.Trim();
    foreach (AutomationElement it in items) {
      string n;
      try { n = Clean(it.Current.Name, 200); } catch { continue; }
      if (seen != null && seen.Count < 25 && n.Length > 0) seen.Add(n);
      if (string.Equals(n, want, StringComparison.OrdinalIgnoreCase)) return it;
      if (starts == null && n.StartsWith(want, StringComparison.OrdinalIgnoreCase)) starts = it;
      if (contains == null && n.IndexOf(want, StringComparison.OrdinalIgnoreCase) >= 0) contains = it;
    }
    return starts ?? contains;
  }

  static Dictionary<string, object> Select(AutomationElement el, string option) {
    var own = Pattern<SelectionItemPattern>(el, SelectionItemPattern.Pattern);
    if (own != null && (option.Length == 0 || string.Equals(Clean(el.Current.Name, 200), option.Trim(), StringComparison.OrdinalIgnoreCase))) {
      own.Select();
      return Ok(null);
    }
    var seen = new List<string>();
    var item = FindOption(el, option, seen);
    var expand = Pattern<ExpandCollapsePattern>(el, ExpandCollapsePattern.Pattern);
    bool opened = false;
    if (item == null && expand != null) {
      // Some lists only exist while open.
      try {
        if (expand.Current.ExpandCollapseState == ExpandCollapseState.Collapsed) { expand.Expand(); opened = true; Thread.Sleep(150); }
      } catch { }
      if (opened) {
        seen.Clear();
        item = FindOption(el, option, seen);
      }
    }
    try {
      if (item == null) {
        var vp = Pattern<ValuePattern>(el, ValuePattern.Pattern);
        if (vp != null && !vp.Current.IsReadOnly) {
          vp.SetValue(option);
          return Ok("No list item matched, so I typed \"" + option + "\" into it.");
        }
        return Fail("There's no option \"" + option + "\" there." + (seen.Count > 0 ? " Options: " + string.Join(", ", seen) + "." : ""));
      }
      string picked = Clean(item.Current.Name, 200);
      var sel = Pattern<SelectionItemPattern>(item, SelectionItemPattern.Pattern);
      if (sel != null) sel.Select();
      else {
        var inv = Pattern<InvokePattern>(item, InvokePattern.Pattern);
        if (inv != null) Bounded(() => inv.Invoke(), 2500);
        else {
          var tg = Pattern<TogglePattern>(item, TogglePattern.Pattern);
          if (tg == null) return Fail("\"" + picked + "\" can't be selected.");
          tg.Toggle();
        }
      }
      return Ok("Selected \"" + picked + "\".");
    } finally {
      if (opened) {
        try { if (expand.Current.ExpandCollapseState != ExpandCollapseState.Collapsed) expand.Collapse(); } catch { }
      }
    }
  }

  static Dictionary<string, object> Scroll(AutomationElement el, bool up) {
    ScrollPattern sp = null;
    if (el != null) {
      var walker = TreeWalker.ControlViewWalker;
      var cur = el;
      for (int i = 0; cur != null && i < 30; i++) {
        var p = Pattern<ScrollPattern>(cur, ScrollPattern.Pattern);
        if (p != null && p.Current.VerticallyScrollable) { sp = p; break; }
        try { cur = walker.GetParent(cur); } catch { cur = null; }
      }
    } else {
      IntPtr h = Target;
      if (h != IntPtr.Zero) {
        AutomationElementCollection all;
        try {
          all = AutomationElement.FromHandle(h).FindAll(TreeScope.Subtree,
            new PropertyCondition(AutomationElement.IsScrollPatternAvailableProperty, true));
        } catch { all = null; }
        double best = 0;
        if (all != null) {
          foreach (AutomationElement c in all) {
            var p = Pattern<ScrollPattern>(c, ScrollPattern.Pattern);
            if (p == null || !p.Current.VerticallyScrollable) continue;
            var rc = c.Current.BoundingRectangle;
            double area = rc.IsEmpty ? 0 : rc.Width * rc.Height;
            if (area > best) { best = area; sp = p; }
          }
        }
      }
    }
    if (sp != null) {
      double before = sp.Current.VerticalScrollPercent;
      if (!up && before >= 99.9) return Ok("Already at the bottom.");
      if (up && before <= 0.1) return Ok("Already at the top.");
      sp.ScrollVertical(up ? ScrollAmount.LargeDecrement : ScrollAmount.LargeIncrement);
      return Ok(null);
    }
    if (!FocusFor(el)) return Fail("Nothing there scrolls, and the window couldn't be brought to the front to page.");
    SendKeys(Chord(up ? "pageup" : "pagedown"));
    return Ok("Paged with the keyboard.");
  }

  static Dictionary<string, object> Press(AutomationElement el, string key) {
    var keys = Chord(key);
    if (keys == null) return Fail("Don't know the key \"" + key + "\".");
    if (!FocusFor(el)) return Fail("Couldn't bring the window to the front to press keys. Click it once and ask again.");
    SendKeys(keys);
    return Ok(null);
  }

  // ---------------------------------------------------------------- real input

  static bool Front(IntPtr h) {
    if (h == IntPtr.Zero) return false;
    IntPtr fg = Native.GetForegroundWindow();
    if (fg == h || (fg != IntPtr.Zero && Native.Pid(fg) == Native.Pid(h) && !Ignored(fg))) return true;
    if (Native.IsIconic(h)) Native.ShowWindow(h, 9);
    Native.SetForegroundWindow(h);
    Thread.Sleep(60);
    if (Native.GetForegroundWindow() == h) return true;
    try { AutomationElement.FromHandle(h).SetFocus(); } catch { }
    Thread.Sleep(60);
    fg = Native.GetForegroundWindow();
    return fg == h || (fg != IntPtr.Zero && Native.Pid(fg) == Native.Pid(h) && !Ignored(fg));
  }

  // Real keys go wherever the focus is; make very sure that's the target and
  // not HarnessStation itself.
  static bool FocusFor(AutomationElement el) {
    IntPtr h = Target;
    if (!Front(h)) return false;
    if (el != null) {
      try { el.SetFocus(); } catch { }
    }
    IntPtr fg = Native.GetForegroundWindow();
    return fg != IntPtr.Zero && !Ignored(fg) && Native.Pid(fg) == Native.Pid(h);
  }

  static void Inject(INPUT[] inputs) {
    Interlocked.Exchange(ref injectUntil, Now() + 400);
    for (int i = 0; i < inputs.Length; i += 200) {
      int n = Math.Min(200, inputs.Length - i);
      var chunk = new INPUT[n];
      Array.Copy(inputs, i, chunk, 0, n);
      Native.SendInput((uint)n, chunk, Marshal.SizeOf(typeof(INPUT)));
    }
    Interlocked.Exchange(ref injectUntil, Now() + 400);
  }

  static INPUT Key(ushort vk, bool up) {
    var i = new INPUT();
    i.type = 1;
    i.u.ki.wVk = vk;
    uint flags = up ? 0x0002u : 0u;
    if (Array.IndexOf(Extended, vk) >= 0) flags |= 0x0001;
    i.u.ki.dwFlags = flags;
    return i;
  }

  static readonly ushort[] Extended = { 0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x2D, 0x2E, 0x5B, 0x5D };

  static readonly Dictionary<string, ushort> Named = new Dictionary<string, ushort>(StringComparer.OrdinalIgnoreCase) {
    {"enter",0x0D},{"return",0x0D},{"escape",0x1B},{"esc",0x1B},{"tab",0x09},{"backspace",0x08},
    {"delete",0x2E},{"del",0x2E},{"insert",0x2D},{"space",0x20},{"spacebar",0x20},
    {"arrowup",0x26},{"up",0x26},{"arrowdown",0x28},{"down",0x28},{"arrowleft",0x25},{"left",0x25},
    {"arrowright",0x27},{"right",0x27},{"home",0x24},{"end",0x23},{"pageup",0x21},{"pagedown",0x22},
    {"contextmenu",0x5D},{"apps",0x5D}
  };

  static readonly Dictionary<string, ushort> Mods = new Dictionary<string, ushort>(StringComparer.OrdinalIgnoreCase) {
    {"ctrl",0x11},{"control",0x11},{"shift",0x10},{"alt",0x12},{"option",0x12},
    {"win",0x5B},{"meta",0x5B},{"cmd",0x5B},{"command",0x5B},{"super",0x5B}
  };

  // "ctrl+shift+a" -> the key presses, modifiers wrapped around the key.
  static INPUT[] Chord(string spec) {
    spec = (spec ?? "").Trim();
    if (spec.Length == 0) return null;
    var parts = new List<string>();
    if (spec == "+") parts.Add("+");
    else {
      parts.AddRange(spec.Split('+'));
      if (spec.EndsWith("++")) { parts.RemoveAll(s => s.Length == 0); parts.Add("+"); }
    }
    var mods = new List<ushort>();
    ushort main = 0;
    for (int i = 0; i < parts.Count; i++) {
      string p = parts[i].Trim();
      if (p.Length == 0) continue;
      ushort vk;
      if (i < parts.Count - 1 && Mods.TryGetValue(p, out vk)) { mods.Add(vk); continue; }
      if (Mods.TryGetValue(p, out vk) && parts.Count == 1) { main = vk; continue; }
      if (Named.TryGetValue(p, out vk)) { main = vk; continue; }
      if (p.Length > 1 && (p[0] == 'f' || p[0] == 'F')) {
        int f;
        if (int.TryParse(p.Substring(1), out f) && f >= 1 && f <= 24) { main = (ushort)(0x6F + f); continue; }
      }
      if (p.Length == 1) {
        char c = p[0];
        if (char.IsLetter(c) && c < 128) { main = (ushort)char.ToUpperInvariant(c); continue; }
        if (char.IsDigit(c)) { main = (ushort)c; continue; }
        short scan = Native.VkKeyScan(c);
        if (scan == -1) return null;
        main = (ushort)(scan & 0xFF);
        int shiftState = (scan >> 8) & 0xFF;
        if ((shiftState & 1) != 0 && !mods.Contains(0x10)) mods.Add(0x10);
        if ((shiftState & 2) != 0 && !mods.Contains(0x11)) mods.Add(0x11);
        if ((shiftState & 4) != 0 && !mods.Contains(0x12)) mods.Add(0x12);
        continue;
      }
      return null;
    }
    if (main == 0) return null;
    var list = new List<INPUT>();
    foreach (var m in mods) list.Add(Key(m, false));
    list.Add(Key(main, false));
    list.Add(Key(main, true));
    for (int i = mods.Count - 1; i >= 0; i--) list.Add(Key(mods[i], true));
    return list.ToArray();
  }

  static void SendKeys(INPUT[] keys) {
    if (keys != null && keys.Length > 0) Inject(keys);
  }

  static void SendText(string text) {
    var list = new List<INPUT>();
    foreach (char c in text) {
      if (c == '\r') continue;
      if (c == '\n') { list.Add(Key(0x0D, false)); list.Add(Key(0x0D, true)); continue; }
      if (c == '\t') { list.Add(Key(0x09, false)); list.Add(Key(0x09, true)); continue; }
      for (int up = 0; up < 2; up++) {
        var i = new INPUT();
        i.type = 1;
        i.u.ki.wScan = c;
        i.u.ki.dwFlags = 0x0004 | (up == 1 ? 0x0002u : 0u); // KEYEVENTF_UNICODE
        list.Add(i);
      }
    }
    if (list.Count > 0) Inject(list.ToArray());
  }

  static Dictionary<string, object> MouseClick(AutomationElement el) {
    System.Windows.Point pt;
    if (!el.TryGetClickablePoint(out pt)) {
      var rc = el.Current.BoundingRectangle;
      if (rc.IsEmpty) return Fail("That element has no place on screen to click.");
      pt = new System.Windows.Point(rc.X + rc.Width / 2, rc.Y + rc.Height / 2);
    }
    if (!Front(Target)) return Fail("Couldn't bring the window to the front to click. Click it once and ask again.");
    int x = (int)pt.X, y = (int)pt.Y;
    IntPtr under = Native.GetAncestor(Native.WindowFromPoint(new POINT { X = x, Y = y }), 2);
    if (under == IntPtr.Zero || Native.Pid(under) != targetPid) return Fail("Something is covering that element, so I didn't click.");
    POINT back;
    Native.GetCursorPos(out back);
    Interlocked.Exchange(ref injectUntil, Now() + 600);
    Native.SetCursorPos(x, y);
    var down = new INPUT(); down.type = 0; down.u.mi.dwFlags = 0x0002;
    var up = new INPUT(); up.type = 0; up.u.mi.dwFlags = 0x0004;
    Inject(new[] { down, up });
    Thread.Sleep(40);
    Native.SetCursorPos(back.X, back.Y);
    Interlocked.Exchange(ref injectUntil, Now() + 400);
    return Ok("Clicked with the mouse.");
  }

  // ---------------------------------------------------------------- read / look

  static string ReadText(int max) {
    if (max <= 0) max = 20000;
    IntPtr h = Target;
    if (h == IntPtr.Zero || !Native.IsWindow(h)) return "";
    var sb = new StringBuilder();
    string last = null;
    int fetches = 0;
    Action<string> line = s => {
      s = s == null ? "" : s.Trim();
      if (s.Length == 0 || s == last || sb.Length >= max) return;
      last = s;
      if (sb.Length + s.Length + 1 > max) s = s.Substring(0, Math.Max(0, max - sb.Length - 1));
      sb.Append(s).Append('\n');
    };
    Action<AutomationElement, int, string> visit = null;
    visit = (el, depth, parentName) => {
      AutomationElementCollection kids;
      try { kids = el.CachedChildren; } catch { return; }
      if (kids == null) return;
      foreach (AutomationElement k in kids) {
        if (sb.Length >= max) return;
        Info i;
        try { i = Read(k, false, ""); } catch { continue; }
        if (i.Password || Never.Contains(i.Role) && i.Role != "pane") continue;
        bool textual = Cached(k, AutomationElement.IsTextPatternAvailableProperty) is bool && (bool)Cached(k, AutomationElement.IsTextPatternAvailableProperty);
        if (textual && (i.Role == "document" || i.Role == "textbox")) {
          try {
            var tp = (TextPattern)k.GetCurrentPattern(TextPattern.Pattern);
            string t = tp.DocumentRange.GetText(Math.Max(0, max - sb.Length));
            if (!string.IsNullOrWhiteSpace(t)) {
              var lines = Norm(t).Split('\n');
              if (i.Role == "textbox" && i.Name.Length > 0 && lines.Length == 1) { line(i.Name + ": " + lines[0]); continue; }
              if (i.Role == "textbox" && i.Name.Length > 0) line(i.Name + ":");
              foreach (var l in lines) line(l);
              continue;
            }
          } catch { }
        }
        bool dup = parentName != null && i.Name.Length > 0 && parentName.IndexOf(i.Name, StringComparison.Ordinal) >= 0;
        if (!dup && (i.Name.Length > 0 || i.Value != null) && i.Role != "pane") {
          line(i.Value != null && i.Name.Length > 0 ? i.Name + ": " + i.Value : i.Name.Length > 0 ? i.Name : i.Value);
        }
        if (depth >= MaxDepth || (Leaf.Contains(i.Role) && i.Role != "text") || fetches >= 1500) continue;
        fetches++;
        AutomationElement full;
        try { full = Fetch(k); } catch { continue; }
        visit(full, depth + 1, Interactive.Contains(i.Role) && i.Name.Length > 0 ? i.Name : parentName);
      }
    };
    var roots = new List<IntPtr> { h };
    roots.AddRange(Popups(h));
    foreach (var r in roots) {
      try { visit(Fetch(AutomationElement.FromHandle(r)), 0, null); } catch { }
    }
    return sb.ToString().TrimEnd();
  }

  static string Look() {
    IntPtr h = Target;
    if (h == IntPtr.Zero || !Native.IsWindow(h) || Native.IsIconic(h)) return null;
    RECT wr, fr;
    if (!Native.GetWindowRect(h, out wr)) return null;
    if (Native.DwmGetWindowAttribute(h, 9, out fr, Marshal.SizeOf(typeof(RECT))) != 0) fr = wr;
    int ww = wr.Right - wr.Left, wh = wr.Bottom - wr.Top;
    int fw = fr.Right - fr.Left, fh = fr.Bottom - fr.Top;
    if (ww <= 0 || wh <= 0 || fw <= 0 || fh <= 0) return null;
    Bitmap shot = null;
    try {
      bool inFront = Native.GetForegroundWindow() == h;
      if (!inFront) {
        // Behind other windows: ask the window to draw itself.
        using (var full = new Bitmap(ww, wh, PixelFormat.Format32bppArgb)) {
          bool ok;
          using (var g = Graphics.FromImage(full)) {
            IntPtr hdc = g.GetHdc();
            ok = Native.PrintWindow(h, hdc, 2);
            g.ReleaseHdc(hdc);
          }
          if (ok) {
            var crop = new Rectangle(Math.Max(0, fr.Left - wr.Left), Math.Max(0, fr.Top - wr.Top), fw, fh);
            crop.Intersect(new Rectangle(0, 0, ww, wh));
            shot = full.Clone(crop, PixelFormat.Format24bppRgb);
          }
        }
      }
      if (shot == null) {
        // In front: what's on screen, menus and all.
        shot = new Bitmap(fw, fh, PixelFormat.Format24bppRgb);
        using (var g = Graphics.FromImage(shot)) g.CopyFromScreen(fr.Left, fr.Top, 0, 0, new Size(fw, fh));
      }
      double scale = Math.Min(1.0, Math.Min(1280.0 / shot.Width, 1280.0 / shot.Height));
      Bitmap outImg = shot;
      if (scale < 1.0) {
        outImg = new Bitmap(Math.Max(1, (int)(shot.Width * scale)), Math.Max(1, (int)(shot.Height * scale)), PixelFormat.Format24bppRgb);
        using (var g = Graphics.FromImage(outImg)) {
          g.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.HighQualityBicubic;
          g.DrawImage(shot, 0, 0, outImg.Width, outImg.Height);
        }
      }
      try {
        ImageCodecInfo jpeg = null;
        foreach (var c in ImageCodecInfo.GetImageEncoders()) if (c.FormatID == ImageFormat.Jpeg.Guid) jpeg = c;
        using (var ms = new MemoryStream()) {
          var ps = new EncoderParameters(1);
          ps.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, 70L);
          outImg.Save(ms, jpeg, ps);
          return "data:image/jpeg;base64," + Convert.ToBase64String(ms.ToArray());
        }
      } finally {
        if (outImg != shot) outImg.Dispose();
      }
    } finally {
      if (shot != null) shot.Dispose();
    }
  }
}
}
'@

try {
  Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase, System.Windows.Forms, System.Drawing
  $refs = @('UIAutomationClient', 'UIAutomationTypes', 'WindowsBase', 'System.Windows.Forms', 'System.Drawing')

  # Compiling takes a couple of seconds; keep the result next to this script,
  # keyed by the source, so later starts skip it.
  $loaded = $false
  try {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    $hash = -join ($sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($source))[0..7] | ForEach-Object { $_.ToString('x2') })
    $dll = Join-Path $PSScriptRoot "desktop-helper-$hash.dll"
    if (-not (Test-Path -LiteralPath $dll)) {
      $tmp = Join-Path $PSScriptRoot ("desktop-helper-$hash-" + $PID + ".tmp.dll")
      Add-Type -TypeDefinition $source -ReferencedAssemblies $refs -OutputAssembly $tmp -OutputType Library
      Move-Item -LiteralPath $tmp -Destination $dll -Force
    }
    Add-Type -LiteralPath $dll
    $loaded = $true
    # Builds of older versions of this script (one still running keeps its file locked).
    Get-ChildItem -LiteralPath $PSScriptRoot -Filter 'desktop-helper-*.dll' |
      Where-Object { $_.FullName -ne $dll } |
      ForEach-Object { Remove-Item -LiteralPath $_.FullName -Force -ErrorAction SilentlyContinue }
  } catch { }
  if (-not $loaded) {
    Add-Type -TypeDefinition $source -ReferencedAssemblies $refs
  }

  [HsLive.Helper]::Run($IgnoreProcess)
} catch {
  Write-Fatal ("The desktop helper couldn't start: " + $_.Exception.Message)
  exit 1
}
