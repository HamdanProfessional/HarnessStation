/**
 * The page-based Live targets without a browser: how the observer gets
 * installed, how polls become batches, and how actions are paced.
 */
import { describe, expect, it } from "vitest";
import { createPageTarget, OBSERVER_SOURCE, OBSERVER_VERSION, type PageChannel, type PageMethod } from "../src/lib/live/targets/page";
import { callExpr, inAppChannel, installExpr } from "../src/lib/live/targets/inapp";
import { extensionChannel } from "../src/lib/live/targets/extension";
import type { LiveBatch, LiveSnapshot } from "../src/lib/live/types";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 2000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timed out waiting");
    await sleep(3);
  }
}

const snap = (url: string, title = "Page"): LiveSnapshot => ({ title, url, nodes: [{ ref: "e1", role: "button", name: "Go" }] });

describe("observer", () => {
  it("the app and the extension agree on its version", () => {
    const m = /var VERSION = (\d+);/.exec(OBSERVER_SOURCE);
    expect(m && Number(m[1])).toBe(OBSERVER_VERSION);
  });

  it("is one self-contained script", () => {
    expect(OBSERVER_SOURCE.trim().startsWith("/*") || OBSERVER_SOURCE.trim().startsWith("(")).toBe(true);
    expect(OBSERVER_SOURCE).not.toMatch(/\bimport\s|\brequire\(/);
    expect(() => new Function(OBSERVER_SOURCE)).not.toThrow();
  });
});

describe("in-app browser channel", () => {
  /** A pretend page: knows whether the observer is in, and how many times it was installed. */
  function fakePage() {
    const exprs: string[] = [];
    let installed = false;
    let bases: number[] = [];
    const evalPage = async (expr: string) => {
      exprs.push(expr);
      if (expr.includes("__hsLiveBase")) {
        installed = true;
        bases.push(Number(/__hsLiveBase = (\d+)/.exec(expr)![1]));
        return 1;
      }
      if (!installed) return { __install: 1 };
      return { called: /L\["(\w+)"\]/.exec(expr)![1] };
    };
    return {
      evalPage,
      exprs,
      get bases() {
        return bases;
      },
      navigate() {
        installed = false; // a new page has no observer
      },
    };
  }

  it("installs the observer on first use and again after each navigation, with a fresh ref range", async () => {
    const page = fakePage();
    const ch = inAppChannel(page.evalPage);
    expect(await ch.call("snapshot", [])).toEqual({ called: "snapshot" });
    expect(await ch.call("drain", [])).toEqual({ called: "drain" });
    page.navigate();
    expect(await ch.call("drain", [])).toEqual({ called: "drain" });
    expect(page.bases).toEqual([1000, 2000]);
    // Installed pages are polled with a one-liner, not the whole script.
    expect(page.exprs.filter((e) => e.length > 5000)).toHaveLength(2);
  });

  it("doesn't install just to stop", async () => {
    const page = fakePage();
    expect(await inAppChannel(page.evalPage).call("stop", [])).toBeNull();
    expect(page.bases).toEqual([]);
  });

  it("builds expressions the page can run", () => {
    expect(callExpr("act", [{ kind: "click", ref: "e1" }])).toBe(
      'var L = window.__hsLive; if (!L || L.v !== 1) return { __install: 1 }; return L["act"].apply(null, [{"kind":"click","ref":"e1"}]);',
    );
    const install = installExpr(3000);
    expect(install.startsWith("window.__hsLiveBase = 3000; window.__hsLiveSameTab = true;")).toBe(true);
    expect(install.endsWith("return 1;")).toBe(true);
    expect(() => new Function(install)).not.toThrow();
  });

  it("reports a failed navigation instead of throwing", async () => {
    const ch = inAppChannel(async () => null, async () => {
      throw new Error("The browser pane is closed.");
    });
    expect(await ch.open!("https://example.com")).toEqual({ ok: false, error: "The browser pane is closed." });
  });
});

describe("extension channel", () => {
  it("relays to the live_* actions", async () => {
    const calls: Array<[string, Record<string, unknown>]> = [];
    const ch = extensionChannel(async (action, args) => {
      calls.push([action, args]);
      if (action === "live_look") return { dataUrl: "data:image/jpeg;base64,AA" };
      return { ok: 1 };
    });
    await ch.call("act", [{ kind: "click", ref: "e2" }]);
    await ch.open!("https://example.com");
    expect(await ch.look!()).toBe("data:image/jpeg;base64,AA");
    expect(calls).toEqual([
      ["live_call", { method: "act", args: [{ kind: "click", ref: "e2" }] }],
      ["live_open", { url: "https://example.com" }],
      ["live_look", {}],
    ]);
  });
});

describe("page target", () => {
  function fakeChannel(over: Partial<PageChannel> = {}) {
    const calls: Array<[PageMethod, unknown[]]> = [];
    const queue: Array<unknown> = [];
    let failing = false;
    let disposed = false;
    const ch: PageChannel = {
      async call<T>(method: PageMethod, args: unknown[]): Promise<T> {
        calls.push([method, args]);
        if (method === "snapshot") return snap("https://a.example/") as T;
        if (method === "drain") {
          if (failing) throw new Error("page is loading");
          return (queue.shift() ?? null) as T;
        }
        if (method === "act") return { ok: true } as T;
        if (method === "text") return "hello" as T;
        return null as T;
      },
      async dispose() {
        disposed = true;
      },
      ...over,
    };
    return {
      ch,
      calls,
      queue,
      fail(v: boolean) {
        failing = v;
      },
      get disposed() {
        return disposed;
      },
    };
  }

  it("sends the first screen, then each change, and notices navigation", async () => {
    const f = fakeChannel();
    const t = createPageTarget("inapp", f.ch, { pollMs: 2 });
    const batches: LiveBatch[] = [];
    await t.start((b) => batches.push(b));
    expect(batches[0]).toEqual({ snapshot: snap("https://a.example/"), signals: [] });
    f.queue.push({ signals: [{ type: "user-input", kind: "pointer" }] });
    f.queue.push({ snapshot: snap("https://b.example/", "B"), signals: [] });
    await until(() => batches.length === 3);
    expect(batches[1]).toEqual({ snapshot: undefined, signals: [{ type: "user-input", kind: "pointer" }] });
    expect(batches[2].signals).toEqual([{ type: "navigated", url: "https://b.example/", title: "B" }]);
    await t.stop();
    expect(f.calls.at(-1)?.[0]).toBe("stop");
    expect(f.disposed).toBe(true);
  });

  it("only reports a run of failed polls, once", async () => {
    const f = fakeChannel();
    const t = createPageTarget("inapp", f.ch, { pollMs: 1, errorAfter: 4 });
    const batches: LiveBatch[] = [];
    await t.start((b) => batches.push(b));
    f.fail(true);
    await until(() => f.calls.filter((c) => c[0] === "drain").length > 10);
    const errors = batches.filter((b) => b.signals.some((s) => s.type === "error"));
    expect(errors).toHaveLength(1);
    expect(errors[0].signals[0]).toMatchObject({ message: "Can't see the page: page is loading" });
    await t.stop();
  });

  it("highlights before acting, at the chosen speed", async () => {
    const f = fakeChannel();
    const t = createPageTarget("inapp", f.ch, { pollMs: 1000 });
    const t0 = Date.now();
    await t.act({ kind: "type", ref: "e1", text: "hi" }, "normal");
    expect(Date.now() - t0).toBeGreaterThanOrEqual(200);
    expect(f.calls.map((c) => c[0])).toEqual(["highlight", "act"]);
    expect(f.calls[0][1]).toEqual(["e1", 'Typing "hi"', 670]);
    f.calls.length = 0;
    await t.act({ kind: "click", ref: "e1" }, "instant");
    expect(f.calls.map((c) => c[0])).toEqual(["act"]);
  });

  it("opens addresses only where the channel can", async () => {
    const t = createPageTarget("practice", fakeChannel().ch);
    expect(await t.act({ kind: "open", url: "https://x.example" }, "instant")).toEqual({
      ok: false,
      error: "This target can't open web addresses.",
    });
    expect(t.canLook).toBe(false);
    expect(await t.readText()).toBe("hello");
  });
});
