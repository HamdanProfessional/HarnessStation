/**
 * Live end to end in a real browser: the session, the in-app channel's
 * install-and-poll path and the observer, on the practice shop, driven by a
 * scripted "model" that reads the same text a real one would and picks refs
 * from it. Also measures what each step costs next to a screenshot.
 *
 *   LIVE_BROWSER=1 npx vitest run tests/live.e2e.browser.test.ts
 *   LIVE_BROWSER=1 LIVE_BENCH=1 npx vitest run tests/live.e2e.browser.test.ts   (prints the comparison)
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LiveSession, type LiveEvent } from "../src/lib/live/session";
import { PRACTICE_HTML } from "../src/lib/live/practice";
import { createPageTarget } from "../src/lib/live/targets/page";
import { inAppChannel } from "../src/lib/live/targets/inapp";
import { Cdp, findChrome, servePages } from "./liveCdp";
import { ScriptModel, type StepCost } from "./liveScriptModel";

const chrome = findChrome();
const enabled = !!process.env.LIVE_BROWSER && !!chrome;

describe.skipIf(!enabled)("Live end to end on the practice shop", () => {
  let cdp: Cdp;
  let server: { base: string; close: () => void };

  beforeAll(async () => {
    server = await servePages({ "/practice": PRACTICE_HTML });
    cdp = await Cdp.launch(chrome!);
    await cdp.navigate(`${server.base}/practice`);
  }, 30_000);

  afterAll(async () => {
    await cdp?.close();
    server?.close();
  });

  const until = async (cond: () => boolean, ms = 15_000) => {
    const t0 = Date.now();
    while (!cond()) {
      if (Date.now() - t0 > ms) throw new Error("timed out");
      await new Promise((r) => setTimeout(r, 20));
    }
  };

  it("finds the cheapest shoes, adds them, and checks out only with a yes", async () => {
    // Exactly what inapp_eval does: run the text as a function body, return its JSON value.
    const evalPage = (expr: string) => cdp.eval(`(function(){${expr}\n})()`);
    const target = createPageTarget("inapp", inAppChannel(evalPage, (url) => cdp.navigate(url)));
    const model = new ScriptModel();
    model.plans = [
      [
        (m) => ({ tool: "type", args: { ref: m.ref(/^searchbox "Search products"/), text: "shoes", submit: true } }),
        (m) => ({ tool: "select", args: { ref: m.ref(/^combobox "Sort by"/), option: "price" } }),
        (m) => {
          // The cheapest is listed first once sorted; read prices off the button names.
          expect(m.results.at(-1)).toMatch(/Price: low to high/);
          return { tool: "click", args: { ref: m.ref(/^button "Add Canvas shoes to basket"/) } };
        },
        () => ({ say: "Added the canvas shoes, $41." }),
      ],
      [
        (m) => ({ tool: "click", args: { ref: m.ref(/^button "Checkout"/) } }),
        (m) => ({ tool: "click", args: { ref: m.ref(/^button "Place order"/) } }),
        () => ({ say: "Ordered." }),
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
    try {
      await session.start();
      // The model starts out holding the whole screen.
      expect(model.screen.size).toBeGreaterThan(5);

      session.say("Find the cheapest shoes and add them to the basket");
      await until(() => events.some((e) => e.type === "assistant-done"));
      const [typed, sorted, added] = model.results;
      // Typing waited out "Searching…" and came back with the results.
      expect(typed).toMatch(/^Done\./);
      expect(typed).toMatch(/button "Add Canvas shoes to basket"/);
      expect(typed).not.toMatch(/Searching/);
      expect(sorted).toMatch(/combobox "Sort by" = "Price: low to high"/);
      expect(added).toMatch(/status "Basket: 1 item, \$41"/);
      expect(confirms).toEqual([]);

      session.say("check out");
      await until(() => events.filter((e) => e.type === "assistant-done").length === 2);
      // Both the checkout and the order needed a yes.
      expect(confirms).toHaveLength(2);
      expect(confirms[0]).toMatch(/Checkout/);
      expect(confirms[1]).toMatch(/Place order/);
      expect(model.results[3]).toMatch(/dialog "Place this order\?"/);
      expect(model.results[4]).toMatch(/Order placed/i);

      if (process.env.LIVE_BENCH) await bench(cdp, model.costs);
    } finally {
      await session.stop();
    }
  }, 60_000);
});

/** Print what each step cost here, next to what a screenshot of the same page costs. */
async function bench(cdp: Cdp, costs: StepCost[]) {
  const shots: { ms: number; bytes: number; w: number; h: number }[] = [];
  for (let i = 0; i < 5; i++) {
    const t0 = Date.now();
    const b64 = await cdp.screenshot("png");
    const ms = Date.now() - t0;
    const png = Buffer.from(b64, "base64");
    shots.push({ ms, bytes: png.length, w: png.readUInt32BE(16), h: png.readUInt32BE(20) });
  }
  const shot = shots.sort((a, b) => a.ms - b.ms)[2];
  // OpenAI high detail: fit 2048, shortest side 768, 170 per 512px tile + 85.
  const fit = Math.min(1, 2048 / Math.max(shot.w, shot.h));
  let w = shot.w * fit;
  let h = shot.h * fit;
  const short = Math.min(w, h);
  if (short > 768) {
    w = (w * 768) / short;
    h = (h * 768) / short;
  }
  const openaiTokens = 85 + 170 * Math.ceil(w / 512) * Math.ceil(h / 512);
  // Anthropic: long edge to 1568, then w*h/750.
  const fitA = Math.min(1, 1568 / Math.max(shot.w, shot.h));
  const anthropicTokens = Math.round((shot.w * fitA * (shot.h * fitA)) / 750);

  const rows = costs.map((c) => `  ${c.step.slice(0, 64).padEnd(64)} ${String(c.ms).padStart(6)} ms ${String(c.tokens).padStart(6)} tok`);
  const avgTok = Math.round(costs.reduce((s, c) => s + c.tokens, 0) / costs.length);
  const avgMs = Math.round(costs.reduce((s, c) => s + c.ms, 0) / costs.length);
  console.log(
    [
      "",
      "Live: each step's action, wait-until-settled and result (the change it caused):",
      ...rows,
      `  average ${avgMs} ms, ${avgTok} tokens per step`,
      "",
      `Screenshot of the same ${shot.w}x${shot.h} page: capture ${shot.ms} ms, ${(shot.bytes / 1024).toFixed(0)} KB PNG,`,
      `  ~${openaiTokens} tokens (OpenAI, high detail) or ~${anthropicTokens} (Anthropic) every step, before any fixed`,
      "  wait for the page to finish, and with no way to know it has (the search above took a beat to load).",
      "",
    ].join("\n"),
  );
}
