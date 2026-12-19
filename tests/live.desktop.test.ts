/**
 * The desktop Live target's half of the helper protocol: lines in, batches
 * out, requests matched to answers, and every way the helper can go away.
 *
 * The helper itself (UI Automation on a real window) can't run here; a fake
 * transport plays its part line by line. The script's own contract checks
 * are at the end.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createDesktopTarget, type DesktopTargetOptions, type DesktopTransport } from "../src/lib/live/targets/desktop";
import { SPEED_DELAY_MS, type LiveBatch } from "../src/lib/live/types";

type Cmd = Record<string, unknown> & { type: string; id?: string };

class FakeHelper implements DesktopTransport {
  sent: Cmd[] = [];
  killed = 0;
  started = false;
  onLine: (line: string) => void = () => {};
  onExit: () => void = () => {};
  /** Answer commands as they arrive (set per test). */
  reply: ((cmd: Cmd) => void) | null = null;

  constructor(private opts: { ready?: boolean; failStart?: Error } = {}) {}

  async start(onLine: (line: string) => void, onExit: () => void) {
    if (this.opts.failStart) throw this.opts.failStart;
    this.started = true;
    this.onLine = onLine;
    this.onExit = onExit;
    if (this.opts.ready !== false) queueMicrotask(() => this.emit({ type: "ready", version: 1, pid: 42 }));
  }
  async send(line: string) {
    const cmd = JSON.parse(line) as Cmd;
    this.sent.push(cmd);
    if (cmd.type === "quit") return;
    this.reply?.(cmd);
  }
  async kill() {
    this.killed++;
  }
  emit(ev: unknown) {
    this.onLine(typeof ev === "string" ? ev : JSON.stringify(ev));
  }
  last(type: string) {
    return [...this.sent].reverse().find((c) => c.type === type);
  }
}

const snapshot = {
  title: "Untitled - Notepad",
  app: "Notepad",
  nodes: [
    { ref: "d1", role: "document", name: "Text Editor", value: "hello", states: ["focused"] },
    { ref: "d2", role: "menuitem", name: "File", states: ["collapsed"] },
  ],
};

async function started(helper = new FakeHelper(), timeouts?: DesktopTargetOptions["timeouts"]) {
  const batches: LiveBatch[] = [];
  const target = createDesktopTarget({ transport: helper, timeouts });
  await target.start((b) => batches.push(b));
  return { target, helper, batches };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("start", () => {
  it("is the desktop target, can look, and is up once the helper says ready", async () => {
    const { target, helper } = await started();
    expect(target.kind).toBe("desktop");
    expect(target.canLook).toBe(true);
    expect(helper.started).toBe(true);
  });

  it("says why when the helper dies before it's ready", async () => {
    const helper = new FakeHelper({ ready: false });
    const target = createDesktopTarget({ transport: helper });
    const p = target.start(() => {});
    await tick();
    helper.emit({ type: "error", fatal: true, message: "The desktop helper couldn't start: Access is denied." });
    helper.onExit();
    await expect(p).rejects.toThrow("Access is denied");
    expect(helper.killed).toBe(1);
  });

  it("blames PowerShell when the helper dies without a word", async () => {
    const helper = new FakeHelper({ ready: false });
    const target = createDesktopTarget({ transport: helper });
    const p = target.start(() => {});
    await tick();
    helper.onExit();
    await expect(p).rejects.toThrow(/PowerShell may be blocked/);
  });

  it("gives up when ready never comes, and kills the helper", async () => {
    const helper = new FakeHelper({ ready: false });
    const target = createDesktopTarget({ transport: helper, timeouts: { ready: 20 } });
    await expect(target.start(() => {})).rejects.toThrow("didn't start in time");
    expect(helper.killed).toBe(1);
    expect(await target.act({ kind: "click", ref: "d1" }, "instant")).toEqual({ ok: false, error: "Desktop control isn't running." });
  });

  it("passes on a spawn failure", async () => {
    const target = createDesktopTarget({ transport: new FakeHelper({ failStart: new Error("spawn powershell.exe ENOENT") }) });
    await expect(target.start(() => {})).rejects.toThrow("ENOENT");
  });

  it("starts once", async () => {
    const { target } = await started();
    await expect(target.start(() => {})).rejects.toThrow(/already/);
  });

  it("refuses to run off Windows (here: no OS detected) without a transport", () => {
    expect(() => createDesktopTarget()).toThrow("Desktop control works on Windows for now");
  });
});

describe("batches", () => {
  it("a snapshot is a batch; signals that came with it ride along", async () => {
    const { helper, batches } = await started();
    helper.emit({ type: "snapshot", snapshot, signals: [{ type: "window", title: snapshot.title, app: "Notepad" }] });
    helper.emit({ type: "snapshot", snapshot });
    expect(batches).toEqual([
      { snapshot, signals: [{ type: "window", title: snapshot.title, app: "Notepad" }] },
      { snapshot, signals: [] },
    ]);
  });

  it("a signal on its own is a batch with no snapshot", async () => {
    const { helper, batches } = await started();
    helper.emit({ type: "signal", signal: { type: "user-input", kind: "keyboard" } });
    helper.emit({ type: "signal", signal: { type: "stop", reason: "Escape pressed twice" } });
    expect(batches).toEqual([
      { signals: [{ type: "user-input", kind: "keyboard" }] },
      { signals: [{ type: "stop", reason: "Escape pressed twice" }] },
    ]);
  });

  it("an error that answers no request becomes an error signal", async () => {
    const { helper, batches } = await started();
    helper.emit({ type: "error", message: "UI Automation hiccuped" });
    expect(batches).toEqual([{ signals: [{ type: "error", message: "UI Automation hiccuped" }] }]);
  });

  it("ignores lines that aren't protocol", async () => {
    const { helper, batches } = await started();
    helper.emit("WARNING: something PowerShell felt like saying");
    helper.emit("[1,2,3]");
    helper.emit("null");
    helper.emit({ type: "snapshot", snapshot: { title: "x" } }); // no nodes: not a snapshot
    helper.emit({ type: "result", id: "r404", ok: true }); // nobody asked
    expect(batches).toEqual([]);
  });

  it("a callback that throws doesn't stop the next batch", async () => {
    const helper = new FakeHelper();
    const target = createDesktopTarget({ transport: helper });
    let n = 0;
    await target.start(() => {
      n++;
      throw new Error("session bug");
    });
    helper.emit({ type: "snapshot", snapshot });
    helper.emit({ type: "snapshot", snapshot });
    expect(n).toBe(2);
  });
});

describe("act", () => {
  it("sends the action with the speed's pause and returns the helper's answer", async () => {
    const { target, helper } = await started();
    helper.reply = (cmd) => helper.emit({ type: "result", id: cmd.id, ok: true, note: "Now checked." });
    const r = await target.act({ kind: "click", ref: "d5" }, "deliberate");
    expect(r).toEqual({ ok: true, note: "Now checked." });
    expect(helper.last("act")).toMatchObject({
      type: "act",
      action: { kind: "click", ref: "d5" },
      delayMs: SPEED_DELAY_MS.deliberate,
    });
  });

  it("passes on a refusal", async () => {
    const { target, helper } = await started();
    helper.reply = (cmd) =>
      helper.emit({ type: "result", id: cmd.id, ok: false, error: "That's a password field. Passwords are for the user to type." });
    expect(await target.act({ kind: "type", ref: "d9", text: "x" }, "instant")).toEqual({
      ok: false,
      error: "That's a password field. Passwords are for the user to type.",
    });
    expect(helper.last("act")?.delayMs).toBe(0);
  });

  it("matches answers to requests, whatever order they come back in", async () => {
    const { target, helper } = await started();
    const a = target.act({ kind: "click", ref: "d1" }, "instant");
    const b = target.act({ kind: "press", key: "Enter" }, "instant");
    await tick();
    const [ca, cb] = helper.sent.filter((c) => c.type === "act");
    expect(ca.id).not.toBe(cb.id);
    helper.emit({ type: "result", id: cb.id, ok: true, note: "second" });
    helper.emit({ type: "result", id: ca.id, ok: true, note: "first" });
    expect(await a).toEqual({ ok: true, note: "first" });
    expect(await b).toEqual({ ok: true, note: "second" });
  });

  it("times out without throwing, and a late answer is dropped", async () => {
    const { target, helper } = await started(new FakeHelper(), { act: 20 });
    const r = await target.act({ kind: "click", ref: "d1" }, "instant");
    expect(r).toEqual({ ok: false, error: "The desktop didn't answer in time." });
    helper.emit({ type: "result", id: helper.last("act")!.id, ok: true }); // no throw, no effect
  });

  it("the timeout allows for the pause before the action", async () => {
    const { target, helper } = await started(new FakeHelper(), { act: 20 });
    const p = target.act({ kind: "click", ref: "d1" }, "normal"); // 220 ms pause
    await new Promise((r) => setTimeout(r, 60));
    helper.emit({ type: "result", id: helper.last("act")!.id, ok: true });
    expect(await p).toEqual({ ok: true });
  });

  it("an error event for the request fails it with the helper's words", async () => {
    const { target, helper } = await started();
    helper.reply = (cmd) => helper.emit({ type: "error", id: cmd.id, message: "Unknown action: fly" });
    expect(await target.act({ kind: "click", ref: "d1" }, "instant")).toEqual({ ok: false, error: "Unknown action: fly" });
  });

  it("doesn't send open: that's for browser targets", async () => {
    const { target, helper } = await started();
    const r = await target.act({ kind: "open", url: "https://example.com" }, "instant");
    expect(r.ok).toBe(false);
    expect(helper.sent.filter((c) => c.type === "act")).toEqual([]);
  });

  it("a send that fails fails the action", async () => {
    const helper = new FakeHelper();
    const { target } = await started(helper);
    helper.send = async () => {
      throw new Error("broken pipe");
    };
    expect(await target.act({ kind: "click", ref: "d1" }, "instant")).toEqual({ ok: false, error: "broken pipe" });
  });
});

describe("readText / look / pin / windows", () => {
  it("readText asks for at most maxChars and returns the text", async () => {
    const { target, helper } = await started();
    helper.reply = (cmd) => helper.emit({ type: "text", id: cmd.id, text: "Hello, Ada\nYour name: Ada" });
    expect(await target.readText(500)).toBe("Hello, Ada\nYour name: Ada");
    expect(helper.last("text")).toMatchObject({ type: "text", max: 500 });
  });

  it("readText rejects with the helper's error", async () => {
    const { target, helper } = await started();
    helper.reply = (cmd) => helper.emit({ type: "error", id: cmd.id, message: "The app didn't respond in time." });
    await expect(target.readText()).rejects.toThrow("didn't respond");
  });

  it("look returns the JPEG, or null when there's nothing to see", async () => {
    const { target, helper } = await started();
    helper.reply = (cmd) => helper.emit({ type: "image", id: cmd.id, dataUrl: "data:image/jpeg;base64,/9j/" });
    expect(await target.look!()).toBe("data:image/jpeg;base64,/9j/");
    helper.reply = (cmd) => helper.emit({ type: "image", id: cmd.id, dataUrl: null });
    expect(await target.look!()).toBeNull();
    helper.reply = null;
    const { target: slow } = await started(new FakeHelper(), { read: 20 });
    expect(await slow.look!()).toBeNull();
  });

  it("pin and windows", async () => {
    const { target, helper } = await started();
    helper.reply = (cmd) => {
      if (cmd.type === "pin") helper.emit({ type: "result", id: cmd.id, ok: true, note: `Working in "${cmd.title}".` });
      if (cmd.type === "windows") helper.emit({ type: "windows", id: cmd.id, windows: [{ title: "HS Live Test", app: "Windows PowerShell" }] });
    };
    expect(await target.pin("HS Live Test")).toEqual({ ok: true, note: 'Working in "HS Live Test".' });
    expect(helper.last("pin")).toMatchObject({ title: "HS Live Test" });
    await target.pin(null);
    expect(helper.last("pin")).toMatchObject({ title: null });
    expect(await target.windows()).toEqual([{ title: "HS Live Test", app: "Windows PowerShell" }]);
  });
});

describe("the helper going away", () => {
  it("unexpectedly: pending requests fail, the session hears about it, later actions say so", async () => {
    const { target, helper, batches } = await started();
    const pending = target.act({ kind: "click", ref: "d1" }, "instant");
    const reading = target.readText().then(
      () => "resolved",
      (e: Error) => e.message,
    );
    await tick();
    helper.onExit();
    expect(await pending).toEqual({ ok: false, error: "Desktop control stopped." });
    expect(await reading).toBe("Desktop control stopped.");
    expect(batches).toEqual([{ signals: [{ type: "error", message: "Desktop control stopped unexpectedly." }] }]);
    expect(await target.act({ kind: "click", ref: "d1" }, "instant")).toEqual({ ok: false, error: "Desktop control isn't running." });
  });

  it("with last words: those are what the session hears", async () => {
    const { helper, batches } = await started();
    helper.emit({ type: "error", fatal: true, message: "Out of memory" });
    helper.onExit();
    expect(batches).toEqual([{ signals: [{ type: "error", message: "Out of memory" }] }]);
  });

  it("stop: asks it to quit, waits for it, cleans up, and stays quiet", async () => {
    const { target, helper, batches } = await started();
    const pending = target.readText().then(
      () => "resolved",
      (e: Error) => e.message,
    );
    await tick();
    const stopping = target.stop();
    await tick();
    expect(helper.last("quit")).toEqual({ type: "quit" });
    helper.onExit();
    await stopping;
    expect(await pending).toBe("Desktop control stopped.");
    expect(helper.killed).toBe(1);
    expect(batches).toEqual([]);
    helper.emit({ type: "snapshot", snapshot }); // stragglers after stop go nowhere
    expect(batches).toEqual([]);
    await target.stop(); // twice is fine
    expect(helper.killed).toBe(1);
  });

  it("stop: kills it when it won't quit", async () => {
    const { target, helper } = await started(new FakeHelper(), { quit: 20 });
    await target.stop();
    expect(helper.last("quit")).toBeTruthy();
    expect(helper.killed).toBe(1);
  });

  it("stop before start does nothing", async () => {
    const helper = new FakeHelper();
    const target = createDesktopTarget({ transport: helper });
    await target.stop();
    expect(helper.started).toBe(false);
    expect(helper.killed).toBe(0);
  });
});

describe("desktop-helper.ps1", () => {
  const script = readFileSync(new URL("../src/lib/live/desktop-helper.ps1", import.meta.url), "utf8");

  it("is plain ASCII (Windows PowerShell 5.1 reads a file without a BOM as ANSI)", () => {
    expect(script).toMatch(/^[\x09\x0a\x0d\x20-\x7e]*$/);
  });

  it("handles every command the target sends", () => {
    for (const cmd of ["snapshot", "act", "text", "look", "windows", "pin"]) {
      expect(script).toContain(`case "${cmd}"`);
    }
    expect(script).toContain('"quit"');
  });

  it("emits every event the target reads", () => {
    for (const ev of ["ready", "snapshot", "signal", "result", "text", "image", "windows", "error"]) {
      expect(script).toMatch(new RegExp(`"type", "${ev}"|\\["type"\\] = "${ev}"`));
    }
  });

  it("keeps the C# within what Windows PowerShell 5.1 compiles (C# 5)", () => {
    const cs = script.slice(script.indexOf("$source = @'"), script.lastIndexOf("'@"));
    expect(cs).not.toMatch(/\$"/); // string interpolation
    expect(cs).not.toMatch(/\?\.[A-Za-z]/); // null-conditional
    expect(cs).not.toMatch(/\bnameof\(/);
    expect(cs).not.toMatch(/\bout var\b/);
  });

  it("never reports a password's value and refuses to type one", () => {
    expect(script).toMatch(/if \(!i\.Password\)/);
    expect(script).toContain("That's a password field.");
  });
});
