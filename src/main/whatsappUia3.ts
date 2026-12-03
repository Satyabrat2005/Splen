/**
 * whatsappUia3 — read WhatsApp Desktop through UI Automation 3 (the COM API),
 * because the managed System.Windows.Automation API cannot see inside it.
 *
 * WHY THIS EXISTS. WhatsApp Desktop 2.24+ for Windows is a WinUI 3 window that
 * hosts the WhatsApp web app in a WebView2. Measured on the owner's machine
 * (WhatsApp 2.2646.103.0, 2026-11-29):
 *
 *   managed System.Windows.Automation  →     8 elements (window frame only)
 *   UI Automation 3 (IUIAutomation)    → 16,865 elements (every chat row, the
 *                                         header, the search box, the composer)
 *
 * The old probe used the managed API, so on this WhatsApp it read nothing: no
 * focus, no header, no rows. Every check fell back to blind keystrokes, which is
 * how Splen ended up "typing the name but never opening the chat".
 *
 * HOW. A small C# helper (below) declares the few IUIAutomation COM interfaces it
 * needs. Node writes its source to %TEMP% once per version; PowerShell's
 * Add-Type compiles it to a DLL there once and loads it on later calls. Modes:
 *
 *   probe — focused element (name, type, value), the open chat's header texts
 *           and whether a composer exists, in the shape parseWhatsAppUiProbe
 *           reads. The header is found by climbing from the chat list to its
 *           sibling panes (about 0.1 s), not by walking the whole window.
 *   list  — chat rows in the left pane, top to bottom (DataItem rows; nested
 *           sub-rows dropped).
 *   act   — re-list, check row N still has the expected name, then click its
 *           centre, only if WhatsApp is in front and is the window under that
 *           point. Verified on the owner's machine: InvokePattern returns success
 *           on a row but opens nothing, while the click opens the chat.
 *   focus — put keyboard focus in the open chat's message box and check it.
 *   read  — the open chat's visible messages as text (raw view), oldest first.
 *   chats — the chat list as rows: name, unread count (WhatsApp's own label), preview.
 *   diag  — reader timings and counts for the smoke test (no names).
 *
 * SPEED. Rows are read inside the chat list only: FindFirst stops at the first
 * DataGrid (the chat list), then one cached FindAll inside it. Measured on
 * 2.2646: 0.24 s for that read (about 2 s per call including PowerShell start),
 * against 12 to 25 s for walking the whole window. Point lookups
 * (ElementFromPoint) were tried and do not work here: they stop at the WinUI
 * host pane and never reach the web content.
 *
 * The C# deliberately contains no backslashes, so it can live in a JS template
 * literal without escaping mistakes; JSON quotes are written as char codes.
 */
import { createHash } from 'node:crypto'
import { existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const WA_UIA3_CS = `
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

namespace OpenUiWa3 {
  [StructLayout(LayoutKind.Sequential)] public struct UPoint { public int x; public int y; }

  [ComImport, Guid("352ffba8-0973-437c-a61f-f64cafd81df9"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface ICond { }

  [ComImport, Guid("b32a92b5-bc25-4078-9c08-d7ee95c48e03"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface ICache {
    void AddProperty(int propertyId);
    void AddPattern(int patternId);
  }

  [ComImport, Guid("30cbe57d-d9d0-452a-ab13-7ac5ac4825ee"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IUia {
    int CompareElements(IntPtr a, IntPtr b);
    int CompareRuntimeIds(IntPtr a, IntPtr b);
    IntPtr GetRootElement();
    IEl ElementFromHandle(IntPtr hwnd);
    IEl ElementFromPoint(UPoint pt);
    IEl GetFocusedElement();
    IntPtr GetRootElementBuildCache(IntPtr c);
    IntPtr ElementFromHandleBuildCache(IntPtr h, IntPtr c);
    IntPtr ElementFromPointBuildCache(UPoint pt, IntPtr c);
    IntPtr GetFocusedElementBuildCache(IntPtr c);
    IntPtr CreateTreeWalker(IntPtr cond);
    IntPtr get_ControlViewWalker();
    IntPtr get_ContentViewWalker();
    IntPtr get_RawViewWalker();
    IntPtr get_RawViewCondition();
    IntPtr get_ControlViewCondition();
    IntPtr get_ContentViewCondition();
    ICache CreateCacheRequest();
    ICond CreateTrueCondition();
    ICond CreateFalseCondition();
    ICond CreatePropertyCondition(int propertyId, [MarshalAs(UnmanagedType.Struct)] object value);
  }

  [ComImport, Guid("14314595-b4bc-4055-95f2-58f2e42c9855"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IArr { int get_Length(); IEl GetElement(int index); }

  [ComImport, Guid("d22108aa-8ac5-49a5-837b-37bbb3d7591e"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IEl {
    void SetFocus();
    IntPtr GetRuntimeId();
    IEl FindFirst(int scope, ICond cond);
    IArr FindAll(int scope, ICond cond);
    IntPtr FindFirstBuildCache(int s, ICond c, ICache r);
    IArr FindAllBuildCache(int scope, ICond cond, ICache cache);
    IntPtr BuildUpdatedCache(ICache r);
    [return: MarshalAs(UnmanagedType.Struct)] object GetCurrentPropertyValue(int id);
    IntPtr GetCurrentPropertyValueEx(int id, int ignoreDefault);
    [return: MarshalAs(UnmanagedType.Struct)] object GetCachedPropertyValue(int id);
    IntPtr GetCachedPropertyValueEx(int id, int ignoreDefault);
    IntPtr GetCurrentPatternAs(int id, ref Guid riid);
    IntPtr GetCachedPatternAs(int id, ref Guid riid);
    [return: MarshalAs(UnmanagedType.IUnknown)] object GetCurrentPattern(int id);
  }

  [ComImport, Guid("fb377fbe-8ea6-46d5-9c73-6499642d3059"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IInvoke { void Invoke(); }

  [ComImport, Guid("828055ad-355b-4435-86d5-3b51c14a9b1b"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface ILegacy { void Select(int flags); void DoDefaultAction(); }

  // IUIAutomationTreeWalker (IID from the Windows SDK header UIAutomationClient.h).
  [ComImport, Guid("4042c624-389c-4afc-a630-9df854a541fc"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IWalk {
    IEl GetParentElement(IEl e);
    IEl GetFirstChildElement(IEl e);
    IEl GetLastChildElement(IEl e);
    IEl GetNextSiblingElement(IEl e);
  }

  public class Item { public string Name; public int Type; public bool Selected; public double X, Y, W, H; public IEl El; }

  public static class Wa {
    const int NAME = 30005, RECT = 30001, TYPE = 30003, AUTOID = 30011, CLASS = 30012, VALUE = 30045;
    const int DATAITEM = 50029, TEXT = 50020, BUTTON = 50000, LINK = 50005;

    const int SELECTED = 30079, DATAGRID = 50028, EDIT = 50004;

    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(UPoint p);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint flags);
    [DllImport("user32.dll")] static extern bool GetCursorPos(out UPoint p);
    [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] static extern void mouse_event(uint flags, int dx, int dy, uint data, IntPtr extra);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder name, int max);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [StructLayout(LayoutKind.Sequential)] struct WRect { public int L, T, R, B; }
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out WRect r);

    /**
     * Is window w (the foreground window, or the one under a point) WhatsApp?
     * Measured on 2.2646: once keyboard focus is inside the web content (after
     * focusing the message box), the foreground window is the WebView2 host
     * (msedgewebview2, class Chrome_WidgetWin_1), a separate top-level window
     * that is neither WhatsApp's main window nor owned by it. Comparing only
     * against the main window read that as "another window has focus".
     */
    static bool IsWhatsApp(IntPtr w, IntPtr hwnd) {
      if (w == IntPtr.Zero) return false;
      if (w == hwnd || GetAncestor(w, 2) == hwnd || GetAncestor(w, 3) == hwnd) return true;
      try {
        var cls = new StringBuilder(64);
        GetClassName(w, cls, 64);
        if (cls.ToString() != "Chrome_WidgetWin_1") return false;
        uint pid;
        GetWindowThreadProcessId(w, out pid);
        if (System.Diagnostics.Process.GetProcessById((int)pid).ProcessName.ToLowerInvariant() != "msedgewebview2") return false;
        WRect a, b;
        if (!GetWindowRect(w, out a) || !GetWindowRect(hwnd, out b)) return false;
        // The web view sits inside WhatsApp's window (a few px of frame slack).
        return a.L >= b.L - 8 && a.T >= b.T - 8 && a.R <= b.R + 8 && a.B <= b.B + 8;
      } catch { return false; }
    }
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();

    static bool dpiSet = false;
    /** Physical pixels, the same space nut-js clicks in from Electron. */
    static void Dpi() {
      if (dpiSet) return;
      dpiSet = true;
      try { if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return; } catch { }
      try { SetProcessDPIAware(); } catch { }
    }

    static IUia NewUia() {
      return (IUia)Activator.CreateInstance(Type.GetTypeFromCLSID(new Guid("ff48dba4-60ef-4201-aa87-54103eef594e")));
    }

    static double[] RectOf(object v) {
      double[] r = v as double[];
      return (r != null && r.Length >= 4) ? r : null;
    }

    static ICache RowCache(IUia uia) {
      ICache cache = uia.CreateCacheRequest();
      cache.AddProperty(NAME);
      cache.AddProperty(RECT);
      cache.AddProperty(SELECTED);
      return cache;
    }

    static List<Item> Collect(IArr arr) {
      var items = new List<Item>();
      int n = arr.get_Length();
      for (int i = 0; i < n; i++) {
        IEl e = arr.GetElement(i);
        double[] r = RectOf(e.GetCachedPropertyValue(RECT));
        if (r == null || r[2] <= 0 || r[3] <= 0) continue;
        object sel = null;
        try { sel = e.GetCachedPropertyValue(SELECTED); } catch { sel = null; }
        var it = new Item();
        it.Name = ((e.GetCachedPropertyValue(NAME) as string) ?? "").Trim();
        it.Type = DATAITEM;
        it.Selected = (sel is bool) && (bool)sel;
        it.X = r[0]; it.Y = r[1]; it.W = r[2]; it.H = r[3]; it.El = e;
        items.Add(it);
      }
      return items;
    }

    /**
     * Fast path: rows read inside the chat list only. FindFirst stops at the
     * first DataGrid (WhatsApp's chat list comes first in the page), so WhatsApp
     * walks just that subtree. Measured on 2.2646: 73 ms, vs 5 to 24 s for
     * walking the whole window (about 17k elements).
     */
    static List<Item> RowsInGrid(IUia uia, IEl win, double[] w) {
      IEl grid = win.FindFirst(4, uia.CreatePropertyCondition(TYPE, DATAGRID));
      if (grid == null) return new List<Item>();
      return Rows(Collect(grid.FindAllBuildCache(4, uia.CreatePropertyCondition(TYPE, DATAITEM), RowCache(uia))), w);
    }

    /** Fallback: every DataItem in the window (slow, but layout-independent). */
    static List<Item> RowsFiltered(IUia uia, IEl win, double[] w) {
      return Rows(Collect(win.FindAllBuildCache(4, uia.CreatePropertyCondition(TYPE, DATAITEM), RowCache(uia))), w);
    }

    /** Chat rows in the left pane, top to bottom, outer rows only. */
    static List<Item> Rows(List<Item> all, double[] w) {
      double maxX = w[0] + w[2] * 0.45, minY = w[1] + Math.Min(140, w[3] * 0.12), maxY = w[1] + w[3];
      var rows = new List<Item>();
      foreach (var it in all) {
        if (it.Name.Length == 0) continue;
        if (it.X > maxX || it.Y < minY || it.Y + it.H > maxY + 2) continue;
        if (it.H < 36 || it.H > 200) continue;
        rows.Add(it);
      }
      rows.Sort((a, b) => a.Y != b.Y ? a.Y.CompareTo(b.Y) : b.H.CompareTo(a.H));
      var outer = new List<Item>();
      foreach (var r in rows) {
        bool nested = false;
        foreach (var o in outer) {
          if (r.Y >= o.Y - 2 && r.Y + r.H <= o.Y + o.H + 2) {
            nested = true;
            if (r.Selected) o.Selected = true;
            break;
          }
        }
        if (!nested) outer.Add(r);
      }
      return outer;
    }

    static List<Item> RowsAny(IUia uia, IEl win, double[] w) {
      List<Item> rows = null;
      try { rows = RowsInGrid(uia, win, w); } catch { rows = null; }
      if (rows == null || rows.Count == 0) { try { rows = RowsFiltered(uia, win, w); } catch { rows = new List<Item>(); } }
      return rows;
    }

    static string NameOf(IEl e) {
      try { return ((e.GetCurrentPropertyValue(NAME) as string) ?? "").Trim(); } catch { return ""; }
    }

    /**
     * The open chat, read from the panes beside the chat list. Measured on
     * 2.2646 with a chat open: the chat list, the chat header, the message list
     * and the footer (which holds the composer) are siblings a few levels above
     * the DataGrid. Climbing from the grid and looking only at siblings to its
     * right takes about 0.1 s, with no walk of the whole window. "header" gets
     * the header's first text, the chat name (measured: the self chat's header
     * reads name, "(You)", "Message yourself"); "composer" is true
     * when a message box exists, i.e. a chat is open. Selected-row state is not
     * used: WhatsApp did not mark any row selected in search results.
     */
    static void OpenChat(IUia uia, IEl win, double[] w, List<string> header, out IEl composer) {
      composer = null;
      IEl grid = win.FindFirst(4, uia.CreatePropertyCondition(TYPE, DATAGRID));
      if (grid == null) return;
      double[] g = RectOf(grid.GetCurrentPropertyValue(RECT));
      if (g == null) return;
      double right = g[0] + g[2] - 5;
      IntPtr wp = uia.get_ControlViewWalker();
      IWalk walk = (IWalk)Marshal.GetObjectForIUnknown(wp);
      Marshal.Release(wp);
      IEl cur = grid;
      for (int level = 0; level < 6; level++) {
        IEl parent = walk.GetParentElement(cur);
        if (parent == null) return;
        IEl head = null; double headTop = double.MaxValue;
        bool any = false;
        for (IEl s = walk.GetFirstChildElement(parent); s != null; s = walk.GetNextSiblingElement(s)) {
          double[] r = RectOf(s.GetCurrentPropertyValue(RECT));
          if (r == null || r[0] < right || r[2] < 150 || r[3] <= 0) continue;
          any = true;
          if (r[3] >= 30 && r[3] <= 140 && r[1] < w[1] + w[3] * 0.25 && r[1] < headTop) { head = s; headTop = r[1]; }
          if (composer == null) { try { composer = s.FindFirst(4, uia.CreatePropertyCondition(TYPE, EDIT)); } catch { } }
        }
        if (any) {
          if (head != null) {
            try {
              IArr texts = head.FindAll(4, uia.CreatePropertyCondition(TYPE, TEXT));
              // Title only. The subtitle can be a group's member list, and a member
              // named like the wanted chat must never "confirm" the wrong chat.
              for (int i = 0; i < texts.get_Length() && header.Count < 1; i++) {
                string nm = NameOf(texts.GetElement(i));
                if (nm.Length >= 2 && nm.Length <= 120 && !header.Contains(nm)) header.Add(nm);
              }
            } catch { }
          }
          return;
        }
        cur = parent;
      }
    }

    /** The open chat's title: the first text inside the selected chat row (fallback). */
    static string OpenChatTitle(IUia uia, List<Item> rows) {
      foreach (var r in rows) {
        if (!r.Selected) continue;
        try {
          IEl t = r.El.FindFirst(4, uia.CreatePropertyCondition(TYPE, TEXT));
          string nm = t == null ? "" : ((t.GetCurrentPropertyValue(NAME) as string) ?? "").Trim();
          if (nm.Length >= 2) return nm;
        } catch { }
        return r.Name.Length > 80 ? r.Name.Substring(0, 80) : r.Name;
      }
      return null;
    }

    static string Q(string s) {
      var sb = new StringBuilder();
      sb.Append((char)34);
      foreach (char c in s ?? "") {
        if (c == (char)34 || c == (char)92) { sb.Append((char)92); sb.Append(c); }
        else if (c < (char)32) { sb.Append(' '); }
        else sb.Append(c);
      }
      sb.Append((char)34);
      return sb.ToString();
    }

    static string TypeName(int t) {
      switch (t) {
        case 50004: return "ControlType.Edit";
        case 50030: return "ControlType.Document";
        case 50007: return "ControlType.ListItem";
        case 50029: return "ControlType.DataItem";
        case 50024: return "ControlType.TreeItem";
        case 50008: return "ControlType.List";
        case 50000: return "ControlType.Button";
        case 50020: return "ControlType.Text";
        case 50033: return "ControlType.Pane";
        case 50032: return "ControlType.Window";
        default: return "ControlType.Custom";
      }
    }

    /**
     * Focus + which chat is open. "header" carries the open chat's header texts
     * (see OpenChat), falling back to the selected row's title. "chatOpen" is
     * true when a composer exists beside the chat list.
     */
    public static string Probe(IntPtr hwnd) {
      Dpi();
      IUia uia = NewUia();
      IEl win = uia.ElementFromHandle(hwnd);
      double[] w = RectOf(win.GetCurrentPropertyValue(RECT));
      var sb = new StringBuilder("{");
      sb.Append(Q("windowFound") + ":true,");
      sb.Append(Q("focusInWindow") + ":" + (IsWhatsApp(GetForegroundWindow(), hwnd) ? "true" : "false") + ",");
      sb.Append(Q("focused") + ":");
      try {
        IEl f = uia.GetFocusedElement();
        object t = f.GetCurrentPropertyValue(TYPE);
        string val = null;
        try { val = f.GetCurrentPropertyValue(VALUE) as string; } catch { val = null; }
        sb.Append("{" + Q("name") + ":" + Q((f.GetCurrentPropertyValue(NAME) as string) ?? ""));
        sb.Append("," + Q("controlType") + ":" + Q(TypeName((t is int) ? (int)t : 0)));
        sb.Append("," + Q("automationId") + ":" + Q((f.GetCurrentPropertyValue(AUTOID) as string) ?? ""));
        sb.Append("," + Q("className") + ":" + Q((f.GetCurrentPropertyValue(CLASS) as string) ?? ""));
        sb.Append("," + Q("value") + ":" + (val == null ? "null" : Q(val)) + "}");
      } catch { sb.Append("null"); }
      var header = new List<string>();
      IEl composer = null;
      if (w != null) {
        try { OpenChat(uia, win, w, header, out composer); } catch { }
        if (header.Count == 0) {
          string title = null;
          try { title = OpenChatTitle(uia, RowsInGrid(uia, win, w)); } catch { title = null; }
          if (title != null) header.Add(title);
        }
      }
      sb.Append("," + Q("chatOpen") + ":" + (composer != null ? "true" : "false"));
      // The message box's own text, read from the box (not from focus): after a
      // click into the web view, focus reads as WhatsApp's outer pane, so this
      // is how the send flow knows the typed text really is in the box.
      string boxText = null;
      if (composer != null) { try { boxText = composer.GetCurrentPropertyValue(VALUE) as string; } catch { boxText = null; } }
      sb.Append("," + Q("composerValue") + ":" + (boxText == null ? "null" : Q(boxText)));
      sb.Append("," + Q("header") + ":[");
      for (int i = 0; i < header.Count; i++) { if (i > 0) sb.Append(","); sb.Append(Q(header[i])); }
      sb.Append("]}");
      return sb.ToString();
    }

    public static string List(IntPtr hwnd) {
      Dpi();
      IUia uia = NewUia();
      IEl win = uia.ElementFromHandle(hwnd);
      double[] w = RectOf(win.GetCurrentPropertyValue(RECT));
      if (w == null) return "{" + Q("status") + ":" + Q("no_window") + "}";
      var sb = new StringBuilder("{" + Q("status") + ":" + Q("listed") + "," + Q("rows") + ":[");
      int k = 0;
      foreach (var r in RowsAny(uia, win, w)) {
        if (k > 0) sb.Append(",");
        sb.Append(Q(r.Name));
        if (++k >= 40) break;
      }
      sb.Append("]}");
      return sb.ToString();
    }

    /** Timings of the row readers, for the smoke test. Counts only, no names. */
    public static string Diag(IntPtr hwnd) {
      Dpi();
      IUia uia = NewUia();
      IEl win = uia.ElementFromHandle(hwnd);
      double[] w = RectOf(win.GetCurrentPropertyValue(RECT));
      var t0 = DateTime.Now;
      List<Item> g = null;
      try { g = RowsInGrid(uia, win, w); } catch { g = null; }
      int tg = (int)(DateTime.Now - t0).TotalMilliseconds;
      t0 = DateTime.Now;
      int f = -1;
      try { f = RowsFiltered(uia, win, w).Count; } catch { f = -1; }
      int tf = (int)(DateTime.Now - t0).TotalMilliseconds;
      int selected = 0;
      if (g != null) foreach (var r in g) if (r.Selected) selected++;
      return "{" + Q("gridRows") + ":" + (g == null ? -1 : g.Count) + "," + Q("gridMs") + ":" + tg + "," + Q("selectedRows") + ":" + selected + "," + Q("filteredRows") + ":" + f + "," + Q("filteredMs") + ":" + tf + "}";
    }

    /**
     * Put keyboard focus in the open chat's message box, then read focus back.
     * Measured on 2.2646: after a chat opens from search, focus sits on a pane,
     * not the composer, so typed text could go nowhere. Status: focused (the
     * focused element is now the composer), not_focused, no_composer (no chat
     * open), or covered (WhatsApp is not the foreground window).
     */
    public static string Focus(IntPtr hwnd) {
      Dpi();
      IUia uia = NewUia();
      IEl win = uia.ElementFromHandle(hwnd);
      double[] w = RectOf(win.GetCurrentPropertyValue(RECT));
      if (w == null) return "{" + Q("status") + ":" + Q("no_window") + "}";
      if (!IsWhatsApp(GetForegroundWindow(), hwnd)) return "{" + Q("status") + ":" + Q("covered") + "}";
      var header = new List<string>();
      IEl composer = null;
      try { OpenChat(uia, win, w, header, out composer); } catch { composer = null; }
      if (composer == null) return "{" + Q("status") + ":" + Q("no_composer") + "}";
      // A real click on the message box. Measured on 2.2646: UI Automation's
      // SetFocus reports success, but keys typed afterwards never reach the box
      // (the web view host takes the foreground without keyboard input). A
      // click gives focus the way a person does. Same guards as Act: WhatsApp
      // in front and under the point; SetFocus only as a fallback.
      double[] cr0 = RectOf(composer.GetCurrentPropertyValue(RECT));
      bool clicked = false;
      if (cr0 != null && cr0[2] > 4 && cr0[3] > 4) {
        UPoint c; c.x = (int)(cr0[0] + Math.Min(40, cr0[2] / 2)); c.y = (int)(cr0[1] + cr0[3] / 2);
        if (IsWhatsApp(WindowFromPoint(c), hwnd)) {
          UPoint before;
          bool had = GetCursorPos(out before);
          SetCursorPos(c.x, c.y);
          System.Threading.Thread.Sleep(60);
          mouse_event(2, 0, 0, 0, IntPtr.Zero);
          mouse_event(4, 0, 0, 0, IntPtr.Zero);
          System.Threading.Thread.Sleep(60);
          if (had) SetCursorPos(before.x, before.y);
          clicked = true;
        }
      }
      if (!clicked) { try { composer.SetFocus(); } catch { } }
      System.Threading.Thread.Sleep(200);
      // A click into the web view cannot be confirmed through focus (it reads
      // as the outer pane, measured), so a guarded click on the box counts as
      // focused; the send flow then checks the box's text before Enter.
      if (clicked) return "{" + Q("status") + ":" + Q("focused") + "}";
      bool ok = false;
      try {
        IEl f = uia.GetFocusedElement();
        object t = f.GetCurrentPropertyValue(TYPE);
        double[] fr = RectOf(f.GetCurrentPropertyValue(RECT));
        double[] cr = RectOf(composer.GetCurrentPropertyValue(RECT));
        ok = (t is int) && (int)t == EDIT && fr != null && cr != null
          && Math.Abs(fr[0] - cr[0]) < 2 && Math.Abs(fr[1] - cr[1]) < 2;
      } catch { ok = false; }
      return "{" + Q("status") + ":" + Q(ok ? "focused" : "not_focused") + "}";
    }

    /** "9:05", "21:04", "9:05 PM": a message time stamp. */
    static bool IsDayLabel(string s) {
      string t = s.Trim().ToLowerInvariant();
      string[] days = { "yesterday", "today", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday" };
      foreach (string d in days) if (t == d) return true;
      // 30/11/2026, 11/30/2026, 30-11-2026: digits and separators only.
      if (t.Length < 6 || t.Length > 10) return false;
      int digits = 0;
      foreach (char c in t) { if (c >= '0' && c <= '9') digits++; else if (c != '/' && c != '-' && c != '.') return false; }
      return digits >= 4;
    }

    static bool IsClock(string s) {
      string t = s.Trim();
      if (t.EndsWith(" AM") || t.EndsWith(" PM") || t.EndsWith(" am") || t.EndsWith(" pm")) t = t.Substring(0, t.Length - 3);
      int colon = t.IndexOf(':');
      if (colon < 1 || colon > 2 || t.Length != colon + 3) return false;
      for (int i = 0; i < t.Length; i++) if (i != colon && (t[i] < '0' || t[i] > '9')) return false;
      return true;
    }

    /**
     * The open chat's visible messages as text, oldest first. Measured on
     * 2.2646: each message is a DataItem in the message pane (the tall pane
     * beside the chat list, between header and footer); its text is NOT in the
     * control view (names are empty there) but each message's text is a Text
     * element in the RAW view. Time stamps are buttons named like "21:04".
     * About 0.1 s; replaces screenshot + OCR when it works.
     */
    public static string Read(IntPtr hwnd) {
      Dpi();
      IUia uia = NewUia();
      IEl win = uia.ElementFromHandle(hwnd);
      double[] w = RectOf(win.GetCurrentPropertyValue(RECT));
      if (w == null) return "{" + Q("status") + ":" + Q("no_window") + "}";
      IEl grid = win.FindFirst(4, uia.CreatePropertyCondition(TYPE, DATAGRID));
      if (grid == null) return "{" + Q("status") + ":" + Q("no_chat") + "}";
      double[] g = RectOf(grid.GetCurrentPropertyValue(RECT));
      double right = g[0] + g[2] - 5;
      IntPtr cp = uia.get_ControlViewWalker();
      IWalk walk = (IWalk)Marshal.GetObjectForIUnknown(cp);
      Marshal.Release(cp);
      IntPtr rp = uia.get_RawViewWalker();
      IWalk raw = (IWalk)Marshal.GetObjectForIUnknown(rp);
      Marshal.Release(rp);
      IEl pane = null;
      IEl cur = grid;
      for (int level = 0; level < 6 && pane == null; level++) {
        IEl parent = walk.GetParentElement(cur);
        if (parent == null) break;
        double best = 0;
        for (IEl s = walk.GetFirstChildElement(parent); s != null; s = walk.GetNextSiblingElement(s)) {
          double[] r = RectOf(s.GetCurrentPropertyValue(RECT));
          if (r == null || r[0] < right || r[2] < 150) continue;
          if (r[3] > 200 && r[3] > best) { pane = s; best = r[3]; }
        }
        cur = parent;
      }
      if (pane == null) return "{" + Q("status") + ":" + Q("no_chat") + "}";
      IArr rows = pane.FindAll(4, uia.CreatePropertyCondition(TYPE, DATAITEM));
      var items = new List<KeyValuePair<double, string>>();
      for (int i = 0; i < rows.get_Length(); i++) {
        IEl row = rows.GetElement(i);
        double[] rr = RectOf(row.GetCurrentPropertyValue(RECT));
        var text = new StringBuilder();
        string time = "";
        var stack = new Stack<IEl>();
        stack.Push(row);
        int seen = 0;
        while (stack.Count > 0 && seen < 300) {
          IEl el = stack.Pop();
          seen++;
          object t = null;
          try { t = el.GetCurrentPropertyValue(TYPE); } catch { }
          string nm = NameOf(el);
          if (nm.Length > 0 && t is int) {
            int ti = (int)t;
            if (ti == TEXT && time.Length == 0 && IsClock(nm)) time = nm;
            else if (ti == TEXT) { if (text.Length > 0) text.Append(" "); text.Append(nm); }
            else if (ti == BUTTON && time.Length == 0 && nm.Length <= 8 && nm.IndexOf(':') > 0) time = nm;
          }
          // Children pushed in reverse so they pop in reading order.
          var kids = new List<IEl>();
          for (IEl c = raw.GetFirstChildElement(el); c != null; c = raw.GetNextSiblingElement(c)) kids.Add(c);
          for (int k = kids.Count - 1; k >= 0; k--) stack.Push(kids[k]);
        }
        if (text.Length == 0) continue;
        // WhatsApp's own notices ("Messages ... are end-to-end encrypted ...").
        if (text.ToString().IndexOf("end-to-end encrypted", StringComparison.OrdinalIgnoreCase) >= 0) continue;
        string line = time.Length > 0 ? "[" + time + "] " + text.ToString() : text.ToString();
        items.Add(new KeyValuePair<double, string>(rr == null ? i : rr[1], line));
      }
      items.Sort((a, b) => a.Key.CompareTo(b.Key));
      var sb = new StringBuilder("{" + Q("status") + ":" + Q("read") + "," + Q("messages") + ":[");
      int start = Math.Max(0, items.Count - 60);
      for (int i = start; i < items.Count; i++) { if (i > start) sb.Append(","); sb.Append(Q(items[i].Value)); }
      sb.Append("]}");
      return sb.ToString();
    }

    /** "215 unread messages" anywhere in a row's name: the count, else 0. */
    static int UnreadCount(string rowName) {
      int at = rowName.IndexOf(" unread message", StringComparison.OrdinalIgnoreCase);
      if (at <= 0) return 0;
      int end = at, start = at;
      while (start > 0 && rowName[start - 1] >= '0' && rowName[start - 1] <= '9') start--;
      int n;
      return start < end && int.TryParse(rowName.Substring(start, end - start), out n) ? n : 0;
    }

    /**
     * The chat list as structured rows: name, unread count, last-message
     * preview. Measured on 2.2646: each row's name includes WhatsApp's own
     * "N unread messages" label, so unread comes from WhatsApp, not from badge
     * colour or OCR'd digits; the row's texts (raw view) are name first, then
     * time, then the preview.
     */
    public static string Chats(IntPtr hwnd) {
      // Measured on 2.2646 (2026-11-30): a minimised WhatsApp exposes no chat
      // rows (0 rows, 5 to 7 s spent finding nothing). Say so at once.
      if (IsIconic(hwnd)) return "{" + Q("status") + ":" + Q("minimised") + "}";
      Dpi();
      IUia uia = NewUia();
      IEl win = uia.ElementFromHandle(hwnd);
      double[] w = RectOf(win.GetCurrentPropertyValue(RECT));
      if (w == null) return "{" + Q("status") + ":" + Q("no_window") + "}";
      IntPtr rp = uia.get_RawViewWalker();
      IWalk raw = (IWalk)Marshal.GetObjectForIUnknown(rp);
      Marshal.Release(rp);
      var sb = new StringBuilder("{" + Q("status") + ":" + Q("chats") + "," + Q("chats") + ":[");
      int k = 0;
      foreach (var r in RowsAny(uia, win, w)) {
        var texts = new List<string>();
        var stack = new Stack<IEl>();
        stack.Push(r.El);
        int seen = 0;
        while (stack.Count > 0 && seen < 200) {
          IEl el = stack.Pop();
          seen++;
          object t = null;
          try { t = el.GetCurrentPropertyValue(TYPE); } catch { }
          if (t is int && (int)t == TEXT) { string nm = NameOf(el); if (nm.Length > 0) texts.Add(nm); }
          var kids = new List<IEl>();
          for (IEl c = raw.GetFirstChildElement(el); c != null; c = raw.GetNextSiblingElement(c)) kids.Add(c);
          for (int i = kids.Count - 1; i >= 0; i--) stack.Push(kids[i]);
        }
        int unread = UnreadCount(r.Name);
        // Measured on 2.2646 (2026-11-30): an UNREAD row starts with its
        // "31 unread messages" label, then the name; a read row starts with
        // the name. Group previews arrive as pieces: sender, ":", message.
        var rest = new List<string>();
        string name = null;
        foreach (string x in texts) {
          if (IsClock(x) || IsDayLabel(x) || x.IndexOf("unread message", StringComparison.OrdinalIgnoreCase) >= 0) continue;
          if (unread > 0 && x == unread.ToString()) continue;
          if (name == null) { name = x; continue; }
          rest.Add(x);
        }
        if (name == null) name = r.Name;
        int colon = rest.IndexOf(":");
        var preview = new StringBuilder();
        if (colon > 0) preview.Append(rest[colon - 1]).Append(": ");
        for (int i = colon > 0 ? colon + 1 : 0; i < rest.Count; i++) {
          if (i > (colon > 0 ? colon + 1 : 0)) preview.Append(" ");
          preview.Append(rest[i]);
        }
        if (k > 0) sb.Append(",");
        sb.Append("{" + Q("name") + ":" + Q(name) + "," + Q("unread") + ":" + unread + "," + Q("preview") + ":" + Q(preview.Length > 300 ? preview.ToString().Substring(0, 300) : preview.ToString()) + "}");
        if (++k >= 40) break;
      }
      sb.Append("]}");
      return sb.ToString();
    }

    public static string Act(IntPtr hwnd, int index, string expect) {
      Dpi();
      IUia uia = NewUia();
      IEl win = uia.ElementFromHandle(hwnd);
      double[] w = RectOf(win.GetCurrentPropertyValue(RECT));
      if (w == null) return "{" + Q("status") + ":" + Q("no_window") + "}";
      var rows = RowsAny(uia, win, w);
      if (index < 0 || index >= rows.Count || rows[index].Name != expect) return "{" + Q("status") + ":" + Q("changed") + "}";
      Item row = rows[index];
      UPoint c; c.x = (int)(row.X + row.W / 2); c.y = (int)(row.Y + row.H / 2);
      bool inWindow = c.x > w[0] + 2 && c.x < w[0] + w[2] - 2 && c.y > w[1] + 2 && c.y < w[1] + w[3] - 4;
      // A real click is what opens a chat. Measured on 2.2646: InvokePattern on a
      // row returns success but opens nothing (the web view ignores it), while a
      // click on the row's centre opens the chat. The click happens in this
      // process, in the same DPI-aware pixel space the rectangle was read in, and
      // only when WhatsApp is in front AND is the window under that exact point,
      // so a covering window is never clicked. The cursor is put back afterwards.
      if (inWindow) {
        if (!IsWhatsApp(GetForegroundWindow(), hwnd) || !IsWhatsApp(WindowFromPoint(c), hwnd)) {
          return "{" + Q("status") + ":" + Q("covered") + "}";
        }
        UPoint before;
        bool had = GetCursorPos(out before);
        SetCursorPos(c.x, c.y);
        System.Threading.Thread.Sleep(60);
        mouse_event(2, 0, 0, 0, IntPtr.Zero);
        mouse_event(4, 0, 0, 0, IntPtr.Zero);
        System.Threading.Thread.Sleep(60);
        if (had) SetCursorPos(before.x, before.y);
        return "{" + Q("status") + ":" + Q("clicked") + "}";
      }
      // Off-screen row: no point to click. Try the accessibility actions; the
      // caller still verifies the chat afterwards and falls back to the keyboard.
      try {
        IInvoke inv = row.El.GetCurrentPattern(10000) as IInvoke;
        if (inv != null) { inv.Invoke(); return "{" + Q("status") + ":" + Q("invoked") + "}"; }
      } catch { }
      try {
        ILegacy leg = row.El.GetCurrentPattern(10018) as ILegacy;
        if (leg != null) { leg.DoDefaultAction(); return "{" + Q("status") + ":" + Q("invoked") + "}"; }
      } catch { }
      return "{" + Q("status") + ":" + Q("changed") + "}";
    }
  }
}
`.trim()

/** Bumps whenever the C# changes, so a stale compiled helper is never reused. */
export const WA_UIA3_TAG = createHash('sha1').update(WA_UIA3_CS).digest('hex').slice(0, 12)

/**
 * The PowerShell wrapper: compile the helper (source at OPENUI_WA_CS) once into
 * %TEMP% (keyed by WA_UIA3_TAG), load it, find WhatsApp's top-level window, and run one mode.
 * Env in: OPENUI_WA_MODE (probe | list | act), OPENUI_WA_INDEX, OPENUI_WA_EXPECT,
 * OPENUI_WA_TAG. Out: one line of JSON. Read paths never click or type.
 */
export const WA_UIA3_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$dll = Join-Path $env:TEMP ('openui-wa-uia3-' + $env:OPENUI_WA_TAG + '.dll')
if (-not (Test-Path $dll)) {
  $src = [System.IO.File]::ReadAllText($env:OPENUI_WA_CS)
  Add-Type -TypeDefinition $src -Language CSharp -OutputAssembly $dll -OutputType Library
}
Add-Type -Path $dll
$h = [IntPtr]::Zero
foreach ($p in (Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -match '^WhatsApp' -and $_.MainWindowHandle -ne 0 })) {
  if ($p.MainWindowTitle -match '^(\\(\\d+\\)\\s*)?WhatsApp(\\s+Beta)?$') { $h = $p.MainWindowHandle; break }
}
if ($h -eq [IntPtr]::Zero) { '{"status":"no_window","windowFound":false}'; exit }
switch ($env:OPENUI_WA_MODE) {
  'probe' { [OpenUiWa3.Wa]::Probe($h) }
  'diag' { [OpenUiWa3.Wa]::Diag($h) }
  'act' { [OpenUiWa3.Wa]::Act($h, [int]$env:OPENUI_WA_INDEX, [string]$env:OPENUI_WA_EXPECT) }
  'focus' { [OpenUiWa3.Wa]::Focus($h) }
  'read' { [OpenUiWa3.Wa]::Read($h) }
  'chats' { [OpenUiWa3.Wa]::Chats($h) }
  default { [OpenUiWa3.Wa]::List($h) }
}
`.trim()

/**
 * Write the C# source next to where the compiled helper will live, once per
 * version. Passed by path because inlining it pushes the -EncodedCommand line
 * past Windows' 32,767-character command-line limit.
 */
export function ensureUia3Source(dir: string = tmpdir()): string {
  const path = join(dir, `openui-wa-uia3-${WA_UIA3_TAG}.cs`)
  if (!existsSync(path)) writeFileSync(path, WA_UIA3_CS, 'utf8')
  return path
}

/** Env for one run of WA_UIA3_SCRIPT. */
export function uia3Env(mode: 'probe' | 'list' | 'act' | 'diag' | 'focus' | 'read' | 'chats', extra: Record<string, string> = {}): Record<string, string> {
  return { OPENUI_WA_MODE: mode, OPENUI_WA_TAG: WA_UIA3_TAG, OPENUI_WA_CS: ensureUia3Source(), ...extra }
}
