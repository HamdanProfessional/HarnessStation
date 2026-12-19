/**
 * Live through the bridge extension, end to end: the real extension loaded in
 * a real Chrome, connecting to a stand-in for the app's bridge (the same
 * handshake browser.rs does: extension origin, then the token in a hello),
 * and the same start path LiveView takes (createExtensionTarget(), whose
 * calls go through invoke("browser_call")).
 *
 * The extension is loaded through the DevTools protocol, which works in
 * ordinary Chrome too. It listens on the bridge's fixed port, so close
 * HarnessStation first.
 *
 *   LIVE_EXTENSION=1 npx vitest run tests/live.extension.browser.test.ts
 */
import { createHash } from "node:crypto";
import http from "node:http";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { LiveSession, type LiveEvent } from "../src/lib/live/session";
import { PRACTICE_HTML } from "../src/lib/live/practice";
import { Cdp, findChrome, servePages } from "./liveCdp";
import { ScriptModel } from "./liveScriptModel";

const chrome = findChrome();
const enabled = !!process.env.LIVE_EXTENSION && !!chrome;
const EXTENSION = fileURLToPath(new URL("../extension", import.meta.url));
const PORT = 8791; // fixed in extension/background.js
const TOKEN = "e2e-test-token-0123456789abcdef";

// ------------------------------------------------------------ the bridge

/**
 * The app's side of the bridge (src-tauri/src/browser.rs), on a bare-bones
 * WebSocket server: only an extension origin gets in, its first frame must be
 * the hello with the token, then calls are {id, action, args} answered by
 * {id, ok, result | error}.
 */
async function bridgeServer(token: string) {
  const server = http.createServer((_q, r) => r.writeHead(426).end());
  let live: Duplex | null = null;
  let seq = 0;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  const log = { rejectedOrigin: 0, rejectedToken: 0, accepted: 0 };
  let onAccept: (() => void) | null = null;

  const frame = (text: string) => {
    const p = Buffer.from(text, "utf8");
    let h: Buffer;
    if (p.length < 126) h = Buffer.from([0x81, p.length]);
    else if (p.length < 65536) {
      h = Buffer.alloc(4);
      h[0] = 0x81;
      h[1] = 126;
      h.writeUInt16BE(p.length, 2);
    } else {
      h = Buffer.alloc(10);
      h[0] = 0x81;
      h[1] = 127;
      h.writeBigUInt64BE(BigInt(p.length), 2);
    }
    return Buffer.concat([h, p]);
  };

  server.on("upgrade", (req, socket: Duplex) => {
    const origin = String(req.headers.origin ?? "");
    if (!/^(chrome|moz)-extension:\/\//.test(origin)) {
      log.rejectedOrigin++;
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    const accept = createHash("sha1")
      .update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    let buf = Buffer.alloc(0);
    let parts: Buffer[] = [];
    let proven = false;
    const onText = (text: string) => {
      let msg: any;
      try {
        msg = JSON.parse(text);
      } catch {
        return;
      }
      if (!proven) {
        if (msg?.type === "hello" && msg.token === token) {
          proven = true;
          live = socket;
          log.accepted++;
          onAccept?.();
        } else {
          log.rejectedToken++;
          socket.write(frame(JSON.stringify({ type: "error", error: "missing or invalid bridge token" })));
          socket.end();
        }
        return;
      }
      const w = pending.get(msg?.id);
      if (!w) return;
      pending.delete(msg.id);
      if (msg.ok === true) w.resolve(msg.result ?? null);
      else w.reject(new Error(msg.error || "the browser reported an unknown error"));
    };
    socket.on("data", (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 2) {
        const fin = (buf[0] & 0x80) !== 0;
        const op = buf[0] & 0x0f;
        const masked = (buf[1] & 0x80) !== 0;
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          off = 10;
        }
        const maskAt = off;
        if (masked) off += 4;
        if (buf.length < off + len) return;
        let payload = Buffer.from(buf.subarray(off, off + len));
        if (masked) for (let i = 0; i < payload.length; i++) payload[i] ^= buf[maskAt + (i % 4)];
        buf = buf.subarray(off + len);
        if (op === 0x8) {
          socket.end();
          return;
        }
        if (op === 0x9) {
          socket.write(Buffer.concat([Buffer.from([0x8a, payload.length]), payload]));
          continue;
        }
        if (op === 0xa) continue;
        parts.push(payload);
        if (!fin) continue;
        const text = Buffer.concat(parts).toString("utf8");
        parts = [];
        onText(text);
      }
    });
    const gone = () => {
      if (live === socket) live = null;
    };
    socket.on("close", gone);
    socket.on("error", gone);
  });

  await new Promise<void>((ok, fail) => {
    server.once("error", fail);
    server.listen(PORT, "127.0.0.1", ok);
  });

  return {
    log,
    get connected() {
      return live !== null;
    },
    connectedSoon(ms: number) {
      return live ? Promise.resolve() : Promise.race([
        new Promise<void>((r) => (onAccept = r)),
        new Promise<void>((_r, j) => setTimeout(() => j(new Error("the extension never connected with the token")), ms)),
      ]);
    },
    /** browser_call: one request, one answer. */
    call(action: string, args: unknown): Promise<unknown> {
      const s = live;
      if (!s) return Promise.reject(new Error("The browser extension isn't connected."));
      const id = ++seq;
      return new Promise((res, rej) => {
        const t = setTimeout(() => {
          pending.delete(id);
          rej(new Error("the browser didn't answer"));
        }, 30_000);
        pending.set(id, {
          resolve: (v) => (clearTimeout(t), res(v)),
          reject: (e) => (clearTimeout(t), rej(e)),
        });
        s.write(frame(JSON.stringify({ id, action, args })));
      });
    },
    close() {
      live?.destroy();
      server.close();
    },
  };
}

// ------------------------------------------------------------ the test

describe.skipIf(!enabled)("Live through the bridge extension", () => {
  let cdp: Cdp;
  let pages: { base: string; close: () => void };
  let bridge: Awaited<ReturnType<typeof bridgeServer>>;

  beforeAll(async () => {
    bridge = await bridgeServer(TOKEN);
    vi.mocked(invoke).mockImplementation((async (cmd: string, a: { action: string; args: unknown }) => {
      if (cmd === "browser_call") return bridge.call(a.action, a.args);
      throw new Error(`tauri command not stood in for: ${cmd}`);
    }) as typeof invoke);
    pages = await servePages({ "/practice": PRACTICE_HTML, "/other": "<title>Other</title><button>Elsewhere</button>" });
    cdp = await Cdp.launch(chrome!, { extension: EXTENSION });

    const id = cdp.extensionId;
    expect(id).toMatch(/^[a-p]{32}$/);

    // Setup as a person does it: paste the token on the options page and save.
    await cdp.navigate(`chrome-extension://${id}/options.html`);
    await cdp.eval(`(() => { document.getElementById("token").value = ${JSON.stringify(TOKEN)}; document.getElementById("save").click(); })()`);
    await bridge.connectedSoon(10_000);
    await cdp.navigate(`${pages.base}/practice`);
  }, 60_000);

  afterAll(async () => {
    await cdp?.close();
    pages?.close();
    bridge?.close();
  });

  const until = async (what: string, cond: () => boolean, ms = 15_000) => {
    const t0 = Date.now();
    while (!cond()) {
      if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  };

  it("connects with the token saved on its options page", () => {
    // Whether its very first try beat the save is a race. What matters is that
    // it came in once, with the right token.
    expect(bridge.log.accepted).toBe(1);
    expect(bridge.log.rejectedOrigin).toBe(0);
  });

  it("does the shopping task in the tab, asks before checkout, follows a reload, and stops cleanly", async () => {
    // Exactly LiveView's call for "Your Chrome".
    const { createExtensionTarget } = await import("../src/lib/live/targets/extension");
    const target = createExtensionTarget();
    const model = new ScriptModel();
    model.plans = [
      [
        (m) => ({ tool: "type", args: { ref: m.ref(/^searchbox "Search products"/), text: "shoes", submit: true } }),
        (m) => ({ tool: "select", args: { ref: m.ref(/^combobox "Sort by"/), option: "price" } }),
        (m) => ({ tool: "click", args: { ref: m.ref(/^button "Add Canvas shoes to basket"/) } }),
        () => ({ say: "Added the canvas shoes, $41." }),
      ],
      [
        (m) => ({ tool: "click", args: { ref: m.ref(/^button "Checkout"/) } }),
        (m) => ({ tool: "click", args: { ref: m.ref(/^button "Place order"/) } }),
        () => ({ say: "Ordered." }),
      ],
      [
        // After a reload: the page is new, and so are its refs.
        (m) => ({ tool: "type", args: { ref: m.ref(/^searchbox "Search products"/), text: "canvas", submit: true } }),
        (m) => ({ tool: "click", args: { ref: m.ref(/^button "Add Canvas shoes to basket"/) } }),
        () => ({ say: "Added again." }),
      ],
    ];
    const events: LiveEvent[] = [];
    const confirms: string[] = [];
    const session = new LiveSession({
      target,
      model,
      spoken: false,
      speed: "instant",
      timing: { idleStopMs: 0 },
      onEvent: (e) => {
        events.push(e);
        if (e.type === "confirm" && e.request) {
          confirms.push(e.request.reason);
          setTimeout(() => session.confirm(e.request!.id, true), 30);
        }
      },
    });
    const turns = () => events.filter((e) => e.type === "assistant-done").length;
    try {
      await session.start();
      expect(model.screen.size).toBeGreaterThan(5);

      session.say("Find the cheapest shoes and add them to the basket");
      await until("the first task", () => turns() === 1, 30_000);
      const [typed, sorted, added] = model.results;
      expect(typed).toMatch(/^Done\./);
      expect(typed).toMatch(/button "Add Canvas shoes to basket"/);
      expect(typed).not.toMatch(/Searching/);
      expect(sorted).toMatch(/combobox "Sort by" = "Price: low to high"/);
      expect(added).toMatch(/status "Basket: 1 item, \$41"/);
      expect(confirms).toEqual([]);

      session.say("check out");
      await until("checkout", () => turns() === 2, 30_000);
      expect(confirms).toHaveLength(2);
      expect(model.results[4]).toMatch(/Order placed/i);

      // The user reloads the tab: the extension puts the observer back with a fresh ref range.
      const oldSearch = model.ref(/^searchbox "Search products"/);
      const seenBefore = events.length;
      await cdp.navigate(`${pages.base}/practice`);
      const searchRef = (e: LiveEvent) => (e.type === "screen" ? e.snapshot.nodes.find((n) => n.role === "searchbox")?.ref : undefined);
      await until("the reloaded page", () => events.slice(seenBefore).some((e) => !!searchRef(e) && searchRef(e) !== oldSearch), 10_000);
      session.say("add them again");
      await until("the task after the reload", () => turns() === 3, 30_000);
      expect(model.ref(/^searchbox "Search products"/)).not.toBe(oldSearch);
      expect(model.results.at(-1)).toMatch(/status "Basket: 1 item, \$41"/);

      // A look goes through captureVisibleTab.
      const shot = await target.look!();
      expect(shot ?? "").toMatch(/^data:image\/jpeg;base64,/);
    } finally {
      await session.stop();
    }
    // Stopping took the observer out of the page.
    expect(await cdp.eval<boolean>("!!window.__hsLive")).toBe(false);
  }, 120_000);

  it("explains instead of failing silently on a page it isn't allowed into", async () => {
    await cdp.navigate("chrome://version");
    const r = bridge.call("live_call", { method: "snapshot", args: [] });
    await expect(r).rejects.toThrow(/can't read this tab/);
    // And an action the bridge doesn't know is refused, not run.
    await cdp.navigate(`${pages.base}/other`);
    await expect(bridge.call("live_call", { method: "eval", args: ["1"] })).rejects.toThrow(/unknown live method/);
    await expect(bridge.call("live_open", { url: "file:///C:/Windows/win.ini" })).rejects.toThrow(/only http and https/);
  });
});
