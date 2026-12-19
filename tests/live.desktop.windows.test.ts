/**
 * Live on the real Windows desktop, end to end: the same start path LiveView
 * takes (createDesktopTarget() with no arguments, so the Tauri transport writes
 * the helper and spawns it through acp_spawn), the real PowerShell helper, real
 * UI Automation, and a real window. Only Tauri itself is stood in for: invoke,
 * listen and the fs plugin are replaced by a few lines that do what acp.rs and
 * the fs plugin do (spawn the process, forward its stdout lines, write the file).
 *
 * It uses the real mouse and keyboard for a few seconds: it clicks and types in
 * its own test window, plays "the user" taking over, and presses Escape twice.
 * So it's off unless asked for, and only on Windows:
 *
 *   LIVE_DESKTOP=1 npx vitest run tests/live.desktop.windows.test.ts
 *
 * Leave the machine alone while it runs (about 30 seconds): touching the mouse
 * or keyboard is exactly what it's watching for.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { LiveSession, type LiveEvent } from "../src/lib/live/session";
import { ScriptModel } from "./liveScriptModel";

const enabled = !!process.env.LIVE_DESKTOP && process.platform === "win32";

// ------------------------------------------------------------ Tauri stand-in

const tauri = vi.hoisted(() => {
  const listeners = new Map<string, Set<(e: { payload: unknown }) => void>>();
  return {
    home: "",
    listeners,
    emit(event: string, payload: unknown) {
      for (const cb of listeners.get(event) ?? []) cb({ payload });
    },
  };
});

vi.mock("@tauri-apps/api/event", () => ({
  listen: async (event: string, cb: (e: { payload: unknown }) => void) => {
    if (!tauri.listeners.has(event)) tauri.listeners.set(event, new Set());
    tauri.listeners.get(event)!.add(cb);
    return () => tauri.listeners.get(event)?.delete(cb);
  },
}));

vi.mock("@tauri-apps/plugin-fs", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const at = (p: string) => path.join(tauri.home, p);
  return {
    BaseDirectory: { Home: 11 },
    exists: async (p: string) => fs.existsSync(at(p)),
    mkdir: async (p: string, o?: { recursive?: boolean }) => void fs.mkdirSync(at(p), { recursive: !!o?.recursive }),
    writeTextFile: async (p: string, text: string) => fs.writeFileSync(at(p), text, "utf8"),
  };
});

vi.mock("@tauri-apps/api/path", async () => {
  const path = await import("node:path");
  return {
    homeDir: async () => tauri.home,
    join: async (...parts: string[]) => path.join(...parts),
  };
});

/** acp_spawn / acp_write / acp_kill, as src-tauri/src/acp.rs does them. */
const children = new Map<string, ChildProcessWithoutNullStreams>();
const stderrOf = new Map<string, string>();
async function fakeInvoke(cmd: string, a: Record<string, any> = {}): Promise<unknown> {
  switch (cmd) {
    case "platform":
      return "windows";
    case "acp_spawn": {
      const old = children.get(a.id);
      if (old) {
        old.stdin.end();
        old.kill();
      }
      const child = spawn(a.command, a.args, { env: { ...process.env, ...a.env }, windowsHide: true, stdio: "pipe" });
      await new Promise<void>((ok, fail) => {
        child.once("spawn", ok);
        child.once("error", (e) => fail(`could not start \`${a.command}\`: ${e.message}`));
      });
      children.set(a.id, child);
      let buf = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (d: string) => {
        buf += d;
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).replace(/[\r\n]+$/, "");
          buf = buf.slice(nl + 1);
          if (process.env.LIVE_DEBUG && /"type":"(signal|error)"/.test(line)) console.log(`${Date.now() % 100000} helper:`, line);
          if (line.trim()) tauri.emit("acp-event", { id: a.id, line });
        }
      });
      child.stdout.on("end", () => tauri.emit("acp-exit", { id: a.id }));
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (d: string) => stderrOf.set(a.id, (stderrOf.get(a.id) ?? "") + d));
      return null;
    }
    case "acp_write": {
      const c = children.get(a.id);
      if (!c || c.exitCode !== null) throw new Error(`no such agent: ${a.id}`);
      c.stdin.write(`${a.line}\n`);
      return null;
    }
    case "acp_kill": {
      const c = children.get(a.id);
      children.delete(a.id);
      if (c) {
        c.stdin.end();
        c.kill();
      }
      return null;
    }
  }
  throw new Error(`tauri command not stood in for: ${cmd}`);
}

// ------------------------------------------------------------ the test window

/** A small WinForms window with one of each kind of control the helper handles. */
const TEST_WINDOW = String.raw`
param([string]$Dir)
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
$f = New-Object Windows.Forms.Form
$f.Text = 'HS Live Test'
$f.ClientSize = New-Object Drawing.Size(360, 300)
$f.StartPosition = 'Manual'
$wa = [Windows.Forms.Screen]::PrimaryScreen.WorkingArea
$f.Location = New-Object Drawing.Point(($wa.Right - 400), ($wa.Bottom - 360))
function L($text, $x, $y, $w) { $l = New-Object Windows.Forms.Label; $l.Text = $text; $l.Location = "$x,$y"; $l.Size = "$w,20"; $l }
$status = L 'Status: idle' 10 10 330
$nameLbl = L 'Your name' 10 40 100
$name = New-Object Windows.Forms.TextBox; $name.AccessibleName = 'Your name'; $name.Location = '120,40'; $name.Size = '200,20'
$greet = New-Object Windows.Forms.Button; $greet.Text = 'Greet'; $greet.Location = '120,70'; $greet.Size = '100,26'
$greet.Add_Click({ $status.Text = 'Hello, ' + $name.Text })
$f.AcceptButton = $greet
$sub = New-Object Windows.Forms.CheckBox; $sub.Text = 'Subscribe'; $sub.Location = '10,105'; $sub.Size = '200,22'
$colLbl = L 'Colour' 10 140 100
$col = New-Object Windows.Forms.ComboBox; $col.AccessibleName = 'Colour'; $col.DropDownStyle = 'DropDownList'; $col.Location = '120,140'; $col.Size = '200,22'
[void]$col.Items.AddRange(@('Red', 'Green', 'Blue')); $col.SelectedIndex = 0
$pwLbl = L 'Password' 10 175 100
$pw = New-Object Windows.Forms.TextBox; $pw.AccessibleName = 'Password'; $pw.PasswordChar = '*'; $pw.Location = '120,175'; $pw.Size = '200,20'; $pw.Text = 'hunter2'
$send = New-Object Windows.Forms.Button; $send.Text = 'Send report'; $send.Location = '120,210'; $send.Size = '100,26'
$send.Add_Click({ $status.Text = 'Report sent' })
# A label that reacts to clicks: no Invoke pattern, so the helper has to use the mouse.
$tap = L 'Tap here' 10 250 100
$tap.Add_Click({ $status.Text = 'Tapped' })
$f.Controls.AddRange(@($status, $nameLbl, $name, $greet, $sub, $colLbl, $col, $pwLbl, $pw, $send, $tap))
$t = New-Object Windows.Forms.Timer; $t.Interval = 200
$t.Add_Tick({ if ((Test-Path (Join-Path $Dir 'close.flag')) -or ((Get-Date) - $script:born).TotalSeconds -gt 120) { $f.Close() } })
$script:born = Get-Date
$f.Add_Shown({
  $t.Start()
  $r = $nameLbl.RectangleToScreen($nameLbl.ClientRectangle)
  Set-Content -LiteralPath (Join-Path $Dir 'bounds.txt') -Value "$($r.X + 20),$($r.Y + 8)"
})
# Read before the form is disposed: disposed text boxes say "".
$f.Add_FormClosing({ $script:final = "status=[$($status.Text)] name=[$($name.Text)] subscribe=[$($sub.Checked)] colour=[$($col.SelectedItem)] pw=[$($pw.Text)]" })
[Windows.Forms.Application]::Run($f)
$script:final
`;

/** Plays the user: real clicks and keys, from outside the helper. Reads one command per line. */
const USER = String.raw`
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Threading;
public static class U {
  [StructLayout(LayoutKind.Sequential)] public struct MI { public int dx, dy; public uint data, flags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Sequential)] public struct KI { public ushort vk, scan; public uint flags, time; public IntPtr extra; public int pad1, pad2; }
  [StructLayout(LayoutKind.Explicit)] public struct IN { [FieldOffset(0)] public uint type; [FieldOffset(8)] public MI mi; [FieldOffset(8)] public KI ki; }
  [StructLayout(LayoutKind.Sequential)] public struct PT { public int X, Y; }
  [DllImport("user32.dll")] static extern uint SendInput(uint n, IN[] i, int size);
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] static extern bool GetCursorPos(out PT p);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, System.Text.StringBuilder s, int n);
  public static string Front() { var sb = new System.Text.StringBuilder(256); GetWindowText(GetForegroundWindow(), sb, 256); return sb.ToString(); }
  static void Send(IN i) { SendInput(1, new[] { i }, Marshal.SizeOf(typeof(IN))); }
  static IN Mouse(uint f) { var i = new IN(); i.type = 0; i.mi.flags = f; return i; }
  static IN Key(ushort vk, bool up) { var i = new IN(); i.type = 1; i.ki.vk = vk; i.ki.flags = up ? 2u : 0u; return i; }
  public static void Click(int x, int y) {
    PT back; GetCursorPos(out back);
    SetCursorPos(x, y); Thread.Sleep(60);
    Send(Mouse(2)); Thread.Sleep(90); Send(Mouse(4)); Thread.Sleep(90);
    SetCursorPos(back.X, back.Y);
  }
  public static void Tap(ushort vk) { Send(Key(vk, false)); Thread.Sleep(90); Send(Key(vk, true)); }
}
'@
[Console]::Out.WriteLine('ready')
while ($null -ne ($line = [Console]::In.ReadLine())) {
  $p = $line.Split(' ')
  switch ($p[0]) {
    'click' { [U]::Click([int]$p[1], [int]$p[2]); [Console]::Out.WriteLine('ok') }
    'key' { [U]::Tap([uint16]$p[1]); [Console]::Out.WriteLine('ok') }
    'esc2' { [U]::Tap(0x1B); Start-Sleep -Milliseconds 200; [U]::Tap(0x1B); [Console]::Out.WriteLine('ok') }
    'quit' { exit 0 }
    'front' { [Console]::Out.WriteLine('front ' + [U]::Front()) }
    default { [Console]::Out.WriteLine('ok') }
  }
}
`;

class PsProcess {
  proc: ChildProcessWithoutNullStreams;
  out = "";
  private waiting: Array<(line: string) => void> = [];
  /** `shown`: a process that opens a window can't be started hidden — Windows applies the hide to its first window. */
  constructor(file: string, args: string[] = [], shown = false) {
    this.proc = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file, ...args], {
      windowsHide: !shown,
      stdio: "pipe",
    });
    this.proc.stdout.setEncoding("utf8");
    this.proc.stdout.on("data", (d: string) => {
      this.out += d;
      for (const line of d.split(/\r?\n/).filter(Boolean)) this.waiting.shift()?.(line);
    });
    this.proc.stderr.on("data", (d) => (this.out += d));
  }
  next(): Promise<string> {
    return new Promise((r) => this.waiting.push(r));
  }
  cmd(line: string): Promise<string> {
    const done = this.next();
    this.proc.stdin.write(`${line}\n`);
    return done;
  }
  exited(): Promise<void> {
    return this.proc.exitCode !== null ? Promise.resolve() : new Promise((r) => this.proc.once("exit", () => r()));
  }
}

// ------------------------------------------------------------ the test

describe.skipIf(!enabled)("Live on the Windows desktop", () => {
  const dir = enabled ? mkdtempSync(join(tmpdir(), "hs-live-desk-")) : "";
  let win: PsProcess;
  let user: PsProcess;

  beforeAll(async () => {
    tauri.home = join(dir, "home");
    mkdirSync(tauri.home, { recursive: true });
    vi.mocked(invoke).mockImplementation(fakeInvoke as typeof invoke);
    // What the app does at startup; createDesktopTarget() checks it.
    const { detectOs } = await import("../src/lib/platform");
    expect(await detectOs()).toBe("windows");

    writeFileSync(join(dir, "window.ps1"), TEST_WINDOW);
    writeFileSync(join(dir, "user.ps1"), USER);
    win = new PsProcess(join(dir, "window.ps1"), ["-Dir", dir], true);
    user = new PsProcess(join(dir, "user.ps1"));
    await user.next();
    for (let i = 0; i < 150 && !existsSync(join(dir, "bounds.txt")); i++) await new Promise((r) => setTimeout(r, 100));
    expect(existsSync(join(dir, "bounds.txt"))).toBe(true);
  }, 40_000);

  afterAll(async () => {
    if (!enabled) return;
    writeFileSync(join(dir, "close.flag"), "");
    await Promise.race([win?.exited(), new Promise((r) => setTimeout(r, 5000))]);
    win?.proc.kill();
    if (user && user.proc.exitCode === null) user.proc.stdin.write("quit\n");
    const gone = (p: { exitCode: number | null; once: (e: "exit", f: () => void) => void }) =>
      p.exitCode !== null ? Promise.resolve() : new Promise<void>((r) => p.once("exit", () => r()));
    const all = [...children.values()];
    for (const c of all) c.kill();
    await Promise.race([Promise.all([...all.map(gone), user && gone(user.proc)]), new Promise((r) => setTimeout(r, 5000))]);
    // The helper's compiled cache sits in there; a process that won't die keeps it locked.
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      console.warn(`left ${dir} behind (still in use)`);
    }
  }, 15_000);

  const until = async (what: string, cond: () => boolean, ms = 20_000) => {
    const t0 = Date.now();
    while (!cond()) {
      if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 25));
    }
  };

  it("reads the window, acts with patterns and real input, hands over to the user, and stops on Escape twice", async () => {
    // Exactly LiveView's call for "Windows apps".
    const { createDesktopTarget } = await import("../src/lib/live/targets/desktop");
    const target = createDesktopTarget();
    const model = new ScriptModel();
    const events: LiveEvent[] = [];
    const states: string[] = [];
    const session = new LiveSession({
      target,
      model,
      spoken: false,
      speed: "instant",
      timing: { idleStopMs: 0 },
      onEvent: (e) => {
        events.push(e);
        if (e.type === "state") states.push(e.state);
        if (process.env.LIVE_DEBUG && (e.type === "state" || e.type === "notice")) console.log(`${Date.now() % 100000} session:`, e.type === "state" ? e.state : e.text);
        if (e.type === "confirm" && e.request) setTimeout(() => session.confirm(e.request!.id, true), 50);
      },
    });
    const turnsDone = () => events.filter((e) => e.type === "assistant-done").length;

    // The helper was written where the app writes it, then started from there.
    await session.start();
    expect(existsSync(join(tauri.home, ".harnessx", "live", "desktop-helper.ps1"))).toBe(true);

    // The window list, then pinning the test window: what the picker does.
    const listed = await target.windows();
    expect(listed.map((w) => w.title)).toContain("HS Live Test");
    expect((await target.pin("HS Live Test")).ok).toBe(true);
    await until("the test window's screen", () =>
      events.some((e) => e.type === "screen" && e.snapshot.title === "HS Live Test"),
    );

    // ---- 1. A task: patterns where they exist, the real keyboard and mouse where they don't.
    model.plans.push([
      (m) => ({ tool: "type", args: { ref: m.ref(/^textbox "Your name"/), text: "Ada", submit: true } }),
      (m) => ({ tool: "click", args: { ref: m.ref(/^checkbox "Subscribe"/) } }),
      (m) => ({ tool: "select", args: { ref: m.ref(/^combobox "Colour"/), option: "Blue" } }),
      (m) => ({ tool: "press", args: { ref: m.ref(/^combobox "Colour"/), key: "ArrowUp" } }),
      (m) => ({ tool: "click", args: { ref: m.ref(/^text "Tap here"/) } }),
      (m) => ({ tool: "type", args: { ref: m.ref(/^textbox "Password"/), text: "guess" } }),
      (m) => ({ tool: "click", args: { ref: m.ref(/^button "Send report"/) } }),
      () => ({ say: "All done." }),
    ]);
    session.say("Greet Ada, subscribe, pick green, tap, and send the report");
    await until("the task to finish", () => turnsDone() === 1, 60_000);
    const [typed, checked, selected, pressed, tapped, password, sent] = model.results;
    // SetValue, then a real Enter that reached the form's default button.
    expect(typed).toMatch(/^Done\./);
    expect(typed).toMatch(/text "Hello, Ada"/);
    expect(checked).toMatch(/Now checked/);
    expect(selected).toMatch(/combobox "Colour" = "Blue"/);
    // A real arrow key, sent to the combobox.
    expect(pressed).toMatch(/combobox "Colour" = "Green"/);
    // No Invoke pattern on a label: a real mouse click.
    expect(tapped).toMatch(/Clicked with the mouse/);
    expect(tapped).toMatch(/text "Tapped"/);
    // Refused by the session's rules before it got anywhere near the window...
    expect(password).toMatch(/^Blocked: Passwords are typed by you/);
    // ...and by the helper too, if anything ever went around them.
    const direct = await target.act({ kind: "type", ref: model.ref(/^textbox "Password"/), text: "guess" }, "instant");
    expect(direct.ok).toBe(false);
    expect(direct.error).toMatch(/password field/i);
    // "Send" needed a yes, then went through.
    expect(events.some((e) => e.type === "confirm")).toBe(true);
    expect(sent).toMatch(/text "Report sent"/);
    // The password never reached the model, as a value or otherwise.
    expect(model.seen.join("\n")).not.toContain("hunter2");

    // ---- 2. The user clicks the window while the model is working: it pauses.
    model.plans.push([() => "hold"], [() => ({ say: "Carrying on." })]);
    session.say("Wait while I check something");
    await until("thinking", () => states.at(-1) === "thinking");
    const [x, y] = readFileSync(join(dir, "bounds.txt"), "utf8").trim().split(",").map(Number);
    await user.cmd(`click ${x} ${y}`);
    await until("a pause after the click", () => states.at(-1) === "paused", 5000);
    expect(events.some((e) => e.type === "notice" && /took over/.test(e.text))).toBe(true);
    // Resume: the model is told it has control back, and carries on.
    session.resume();
    await until("the turn after resuming", () => turnsDone() === 2);
    expect(model.texts.at(-1)).toMatch(/handed control back/);

    // ---- 3. The user presses a key in the window while the model is working: it pauses.
    model.plans.push([() => "hold"], [() => ({ say: "OK." })]);
    session.say("One more");
    await until("thinking", () => states.at(-1) === "thinking");
    if (process.env.LIVE_DEBUG) console.log(`${Date.now() % 100000}`, await user.cmd("front"));
    await user.cmd("key 16"); // Shift: no character, no effect on the form
    await until("a pause after the key", () => states.at(-1) === "paused", 5000);
    session.resume();
    await until("the turn after resuming", () => turnsDone() === 3);

    // While nobody is working, using the window is just using it.
    const pausesBefore = states.filter((s) => s === "paused").length;
    await user.cmd("key 16");
    await new Promise((r) => setTimeout(r, 600));
    expect(states.filter((s) => s === "paused").length).toBe(pausesBefore);

    // ---- 4. A look, and the readable text.
    const shot = await target.look!();
    expect(shot).toMatch(/^data:image\/jpeg;base64,/);
    const text = await target.readText(5000);
    expect(text).toMatch(/Report sent/);

    // ---- 5. Escape twice, anywhere: it stops, and the helper exits.
    const helperId = [...children.keys()].find((k) => k.startsWith("live-desktop#"))!;
    const helper = children.get(helperId)!;
    await user.cmd("esc2");
    await until("the stop", () => states.at(-1) === "stopped", 5000);
    expect(events.some((e) => e.type === "notice" && /Escape pressed twice/.test(e.text))).toBe(true);
    await until("the helper to exit", () => helper.exitCode !== null, 5000);

    // The window ends up the way the model left it.
    writeFileSync(join(dir, "close.flag"), "");
    await win.exited();
    expect(win.out).toMatch(/status=\[Report sent\] name=\[Ada\] subscribe=\[True\] colour=\[Green\] pw=\[hunter2\]/);
    expect(stderrOf.get(helperId) ?? "").toBe("");
  }, 120_000);
});
