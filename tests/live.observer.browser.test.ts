/**
 * live-observer.js in a real browser: what it lists, how its actions land,
 * and which events it treats as the user taking over.
 *
 * Needs Chrome, so it's opt-in, like the live pricing checks:
 *   LIVE_BROWSER=1 npx vitest run tests/live.observer.browser.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { digest } from "../src/lib/live/digest";
import { PRACTICE_HTML } from "../src/lib/live/practice";
import { OBSERVER_SOURCE } from "../src/lib/live/targets/page";
import type { LiveActResult, LiveNode, LiveSignal, LiveSnapshot } from "../src/lib/live/types";
import { Cdp, findChrome, servePages } from "./liveCdp";

const chrome = findChrome();
const enabled = !!process.env.LIVE_BROWSER && !!chrome;

const EXTRAS = `<!doctype html><html><head><title>Extras</title></head><body>
<x-card></x-card>
<p id="out" role="status"></p>
<input id="tracked" aria-label="Tracked">
<div contenteditable="true" aria-label="Notes"></div>
<input aria-label="Card number" autocomplete="cc-number" value="4111111111111111">
<a href="/practice" target="_blank">Elsewhere</a>
<div style="height:3000px"></div>
<button id="far">Far button</button>
<script>
customElements.define("x-card", class extends HTMLElement {
  connectedCallback() {
    const r = this.attachShadow({ mode: "open" });
    const b = document.createElement("button");
    b.textContent = "Shadow button";
    b.onclick = () => { document.getElementById("out").textContent = "shadow clicked"; };
    r.appendChild(b);
  }
});
// React's trick: an instance-level value setter that records what the app set,
// so an input event whose value matches is treated as no change.
const el = document.getElementById("tracked");
const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
let tracked = "";
Object.defineProperty(el, "value", { configurable: true, get() { return desc.get.call(this); }, set(v) { tracked = v; desc.set.call(this, v); } });
el.addEventListener("input", () => { if (el.value === tracked) return; tracked = el.value; document.getElementById("out").textContent = "app saw " + el.value; });
</script></body></html>`;

describe.skipIf(!enabled)("live-observer.js in Chrome", () => {
  let cdp: Cdp;
  let server: { base: string; close: () => void };

  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  const install = () => cdp.eval(`${OBSERVER_SOURCE}; true`);
  const snap = () => cdp.eval<LiveSnapshot>("window.__hsLive.snapshot()");
  const drain = () => cdp.eval<{ snapshot?: LiveSnapshot; signals: LiveSignal[] }>("window.__hsLive.drain()");
  const act = (a: object) => cdp.eval<LiveActResult>(`window.__hsLive.act(${JSON.stringify(a)})`);
  const find = (s: LiveSnapshot, role: string, name: string | RegExp): LiveNode | undefined =>
    s.nodes.find((n) => n.role === role && (typeof name === "string" ? n.name === name : name.test(n.name)));
  /** Poll drain until a snapshot arrives (or give up), like the app does. */
  const nextScreen = async (ms = 2000): Promise<LiveSnapshot | undefined> => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      const r = await drain();
      if (r.snapshot) return r.snapshot;
      await sleep(60);
    }
    return undefined;
  };
  const settled = async (): Promise<LiveSnapshot> => {
    let last = await nextScreen();
    for (;;) {
      const more = await nextScreen(500);
      if (!more) return last ?? (await snap());
      last = more;
    }
  };

  beforeAll(async () => {
    server = await servePages({ "/practice": PRACTICE_HTML, "/extras": EXTRAS });
    cdp = await Cdp.launch(chrome!);
  }, 30_000);

  afterAll(async () => {
    await cdp?.close();
    server?.close();
  });

  it("lists the controls with roles, names, values and states", async () => {
    await cdp.navigate(`${server.base}/practice`);
    await install();
    await sleep(450); // the first results arrive after a delay
    const s = await snap();
    expect(s.title).toBe("Practice shop");
    expect(s.url).toBe(`${server.base}/practice`);
    expect(find(s, "tab", "Shop")?.states).toContain("selected");
    expect(find(s, "searchbox", "Search products")).toBeTruthy();
    expect(find(s, "combobox", "Sort by")?.value).toBe("Relevance");
    expect(find(s, "button", "Add Blue running shoes to basket")).toBeTruthy();
    expect(find(s, "status", /Basket: empty/)).toBeTruthy();
    expect(find(s, "heading", "Shop")?.level).toBe(1);
    // Hidden sections aren't listed.
    expect(find(s, "textbox", "To")).toBeUndefined();
    // Refs are stable between snapshots.
    const again = await snap();
    expect(find(again, "button", "Checkout")?.ref).toBe(find(s, "button", "Checkout")?.ref);
  });

  it("types like a person would, and the delayed results arrive as a change", async () => {
    const before = await snap();
    const q = find(before, "searchbox", "Search products")!;
    const r = await act({ kind: "type", ref: q.ref, text: "shoes" });
    expect(r.ok).toBe(true);
    const after = await settled();
    expect(find(after, "searchbox", "Search products")?.value).toBe("shoes");
    expect(find(after, "button", "Add Wool socks to basket")).toBeUndefined();
    expect(find(after, "button", "Add Canvas shoes to basket")).toBeTruthy();
    const d = digest(before, after);
    expect(d.kind).toBe("delta");
    expect(d.text).toMatch(/~ \[e\d+\] searchbox "Search products" = "shoes"/);
    expect(d.text).toMatch(/- \[e\d+\] button "Add Wool socks to basket"/);
  });

  it("chooses from a native select by its visible text", async () => {
    const s = await snap();
    const sort = find(s, "combobox", "Sort by")!;
    const r = await act({ kind: "select", ref: sort.ref, option: "price: low" });
    expect(r).toMatchObject({ ok: true, note: 'Chose "Price: low to high".' });
    const after = await settled();
    const adds = after.nodes.filter((n) => n.role === "button" && n.name.startsWith("Add "));
    expect(adds[0].name).toBe("Add Canvas shoes to basket");
  });

  it("clicks, and the result shows up as a change", async () => {
    const s = await snap();
    const add = find(s, "button", "Add Canvas shoes to basket")!;
    expect((await act({ kind: "click", ref: add.ref })).ok).toBe(true);
    const after = await settled();
    expect(find(after, "status", /Basket: 1 item, \$41/)).toBeTruthy();
    // Its aria-label still names it; the click shows as it becoming disabled.
    expect(after.nodes.find((n) => n.ref === add.ref)).toMatchObject({ name: "Add Canvas shoes to basket", states: ["disabled"] });
  });

  it("lists only the dialog while a modal is open", async () => {
    const s = await snap();
    await act({ kind: "click", ref: find(s, "button", "Checkout")!.ref });
    const after = await settled();
    expect(after.nodes[0]).toMatchObject({ role: "dialog", name: "Place this order?" });
    expect(find(after, "button", "Place order")).toBeTruthy();
    expect(find(after, "button", "Checkout")).toBeUndefined();
    await act({ kind: "click", ref: find(after, "button", "Cancel")!.ref });
    const closed = await settled();
    expect(find(closed, "button", "Checkout")).toBeTruthy();
  });

  it("never reads or types a password", async () => {
    let s = await snap();
    await act({ kind: "click", ref: find(s, "tab", "Settings")!.ref });
    s = await settled();
    const pw = find(s, "textbox", "New password")!;
    expect(pw.states).toContain("password");
    expect(pw.value).toBeUndefined();
    const r = await act({ kind: "type", ref: pw.ref, text: "hunter2" });
    expect(r.ok).toBe(false);
    expect(await cdp.eval("document.getElementById('pw').value")).toBe("");
  });

  it("toggles a checkbox and submits a form that validates", async () => {
    let s = await snap();
    const deals = find(s, "checkbox", "Email me deals")!;
    expect(deals.states).toContain("unchecked");
    await act({ kind: "click", ref: deals.ref });
    s = await settled();
    expect(s.nodes.find((n) => n.ref === deals.ref)?.states).toContain("checked");

    await act({ kind: "click", ref: find(s, "tab", "Mail")!.ref });
    s = await settled();
    await act({ kind: "type", ref: find(s, "textbox", "To")!.ref, text: "not an address" });
    await act({ kind: "type", ref: find(s, "textbox", "Subject")!.ref, text: "Late", submit: true });
    s = await settled();
    expect(find(s, "alert", "Enter an email address in To.")).toBeTruthy();
    expect(find(s, "textbox", "To")?.states).toContain("invalid");

    await act({ kind: "type", ref: find(s, "textbox", "To")!.ref, text: "sam@example.com" });
    await act({ kind: "click", ref: find(s, "button", "Send")!.ref });
    s = await settled();
    expect(await cdp.eval("document.getElementById('sent').textContent")).toMatch(/To sam@example.com: Late/);
  });

  it("reports the user's own mouse and keys, and Escape twice as stop", async () => {
    await drain(); // clear anything pending
    // Our own actions are script events: not the user.
    const s = await snap();
    await act({ kind: "click", ref: find(s, "tab", "Shop")!.ref });
    await sleep(50);
    expect((await drain()).signals).toEqual([]);

    await cdp.mouseClick(600, 600);
    await sleep(50);
    expect((await drain()).signals).toContainEqual({ type: "user-input", kind: "pointer" });

    await sleep(450);
    await cdp.key("Escape", "Escape", 27);
    await cdp.key("Escape", "Escape", 27);
    await sleep(50);
    expect((await drain()).signals).toContainEqual({ type: "stop", reason: "Escape pressed twice" });
  });

  it("draws its highlight without it counting as a page change", async () => {
    const s = await snap();
    await settled();
    expect(await cdp.eval(`window.__hsLive.highlight(${JSON.stringify(find(s, "button", "Checkout")!.ref)}, "Clicking", 600)`)).toBe(true);
    await sleep(200);
    expect((await drain()).snapshot).toBeUndefined();
  });

  it("reads the page's text", async () => {
    const text = await cdp.eval<string>("window.__hsLive.text(4000)");
    expect(text).toMatch(/Practice shop/);
    expect(text.length).toBeLessThanOrEqual(4000 + 40);
  });

  it("sees into shadow DOM, gets past React's value tracker, types into contenteditable", async () => {
    await cdp.navigate(`${server.base}/extras`);
    await install();
    let s = await snap();
    const shadow = find(s, "button", "Shadow button")!;
    expect(shadow).toBeTruthy();
    await act({ kind: "click", ref: shadow.ref });
    s = await settled();
    expect(find(s, "status", "shadow clicked")).toBeTruthy();

    await act({ kind: "type", ref: find(s, "textbox", "Tracked")!.ref, text: "hello" });
    s = await settled();
    expect(find(s, "status", "app saw hello")).toBeTruthy();

    await act({ kind: "type", ref: find(s, "textbox", "Notes")!.ref, text: "buy milk" });
    s = await settled();
    expect(find(s, "textbox", "Notes")?.value).toBe("buy milk");

    // A card number reads as filled, never as its digits.
    expect(find(s, "textbox", "Card number")).toMatchObject({ value: "(filled, hidden)" });
    expect(find(s, "textbox", "Card number")?.states).toContain("sensitive");
  });

  it("marks what's below the fold, and scrolls to it", async () => {
    let s = await snap();
    const far = find(s, "button", "Far button")!;
    expect(far.states).toContain("offscreen");
    const r = await act({ kind: "scroll", direction: "down" });
    expect(r.note).toMatch(/Scrolled down/);
    await act({ kind: "click", ref: far.ref }); // clicking scrolls it into view first
    s = await settled();
    expect(s.nodes.find((n) => n.ref === far.ref)?.states ?? []).not.toContain("offscreen");
  });

  it("opens target=_blank links in place when asked to (the in-app pane has one tab)", async () => {
    await cdp.eval("window.__hsLive.stop(); window.__hsLiveSameTab = true; true");
    await install();
    const s = await snap();
    const link = find(s, "link", "Elsewhere")!;
    const r = await act({ kind: "click", ref: link.ref });
    expect(r.note).toMatch(/opened here/);
    await sleep(500);
    expect(await cdp.eval("location.pathname")).toBe("/practice");
  });
});
