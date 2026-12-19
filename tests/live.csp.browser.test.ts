/**
 * Live under the desktop app's script policy, in real Chrome.
 *
 * Tauri adds a sha256 hash for each of its own inline scripts to script-src,
 * and a policy with a hash ignores 'unsafe-inline'. A srcdoc frame inherits
 * the page's policy. In the desktop app that meant the practice shop's inline
 * script never ran (no products, ever), and the microphone's blob: worklet
 * never loaded. Neither showed in the browser build or the other Chrome
 * tests, which have no such policy. This page recreates it.
 *
 *   LIVE_BROWSER=1 npx vitest run tests/live.csp.browser.test.ts
 */
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PRACTICE_HTML, PRACTICE_SCRIPT, PRACTICE_SRCDOC } from "../src/lib/live/practice";
import { Cdp, findChrome, servePages } from "./liveCdp";

const chrome = findChrome();
const enabled = !!process.env.LIVE_BROWSER && !!chrome;

// The shape of src-tauri/tauri.conf.json's policy once Tauri has added its hashes.
const TAURI_LIKE_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' 'sha256-47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU='",
  "frame-src 'self' data: blob:",
  "worker-src 'self' blob:",
].join("; ");

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

describe.skipIf(!enabled)("Live under the desktop app's script policy", () => {
  let cdp: Cdp;
  let server: { base: string; close: () => void };

  beforeAll(async () => {
    server = await servePages({
      "/app": { body: "<!doctype html><title>app</title><body></body>", headers: { "content-security-policy": TAURI_LIKE_CSP } },
      "/live-mic-worklet.js": { body: readFileSync("public/live-mic-worklet.js", "utf8"), type: "text/javascript" },
    });
    cdp = await Cdp.launch(chrome!);
    await cdp.navigate(`${server.base}/app`);
  }, 30_000);

  afterAll(async () => {
    await cdp?.close();
    server?.close();
  });

  /** A practice frame as LiveView makes it. */
  const addFrame = (id: string, srcdoc: string) =>
    cdp.eval(`new Promise((r) => {
      const f = document.createElement("iframe");
      f.id = ${JSON.stringify(id)};
      f.setAttribute("sandbox", "allow-scripts allow-same-origin allow-forms allow-modals");
      f.onload = () => r(true);
      f.srcdoc = ${JSON.stringify(srcdoc)};
      document.body.append(f);
    })`);
  const shop = (id: string) => `document.getElementById(${JSON.stringify(id)}).contentDocument`;
  const productCount = (id: string) => cdp.eval<number>(`${shop(id)}.getElementById("results").children.length`);

  it("an inline script in the practice frame doesn't run under it (why the shop sat empty)", async () => {
    await addFrame("inline", PRACTICE_HTML);
    await sleep(800); // the shop lists everything 350 ms after it starts
    expect(await productCount("inline")).toBe(0);
  });

  it("started through the frame's own Function, as startPracticeShop does, the shop works, and only once", async () => {
    await addFrame("started", PRACTICE_SRCDOC);
    const start = `new (document.getElementById("started").contentWindow.Function)(${JSON.stringify(PRACTICE_SCRIPT)})()`;
    await cdp.eval(start);
    await cdp.eval(start); // the frame's onLoad and the target may both start it
    await sleep(800);
    expect(await productCount("started")).toBe(12); // twice started would list 24

    await cdp.eval(`(() => {
      const q = ${shop("started")}.getElementById("q");
      q.value = "shoes";
      q.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await sleep(800);
    expect(await productCount("started")).toBe(4);
    expect(await cdp.eval<string>(`${shop("started")}.getElementById("searching").textContent`)).toBe("4 products");
  });

  it("the mic worklet loads from the page's own origin, where a blob: module is refused", async () => {
    const r = await cdp.eval<{ blob: string; file: string }>(`(async () => {
      const ctx = new AudioContext();
      const out = {};
      const blob = URL.createObjectURL(new Blob(['registerProcessor("x", class extends AudioWorkletProcessor { process() { return true; } })'], { type: "application/javascript" }));
      try { await ctx.audioWorklet.addModule(blob); out.blob = "loaded"; } catch { out.blob = "refused"; }
      try {
        await ctx.audioWorklet.addModule("/live-mic-worklet.js");
        new AudioWorkletNode(ctx, "hs-live-mic");
        out.file = "loaded";
      } catch (e) { out.file = "failed: " + (e && e.message); }
      await ctx.close();
      return out;
    })()`);
    expect(r).toEqual({ blob: "refused", file: "loaded" });
  });
});
