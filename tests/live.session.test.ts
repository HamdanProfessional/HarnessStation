/**
 * The Live loop with a scripted model and a fake screen: what the model is
 * told, when actions run, and how the user stays in charge.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCascadedModel } from "../src/lib/live/models/cascaded";
import { readAnswer, LiveSession, type LiveEvent, type LiveTiming } from "../src/lib/live/session";
import type {
  LiveAction,
  LiveActResult,
  LiveBatch,
  LiveModel,
  LiveModelConfig,
  LiveModelEvents,
  LiveNode,
  LiveSnapshot,
  LiveTarget,
} from "../src/lib/live/types";
import type { ChatParams, ChatResult } from "../src/lib/providers";
import type { Provider } from "../src/lib/types";

const FAST: Partial<LiveTiming> = {
  settleMinMs: 5,
  settleQuietMs: 30,
  noChangeMs: 60,
  settleMaxMs: 400,
  navSettleMaxMs: 400,
  idleStopMs: 0,
  confirmTimeoutMs: 2000,
  firstScreenMs: 200,
};

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 2000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timed out waiting");
    await sleep(5);
  }
}

/** A screen whose actions are scripted: each click can change what's listed. */
class FakeTarget implements LiveTarget {
  readonly kind = "inapp" as const;
  readonly canLook = false;
  onBatch: ((b: LiveBatch) => void) | null = null;
  acted: LiveAction[] = [];
  screen: LiveSnapshot;
  /** What a click on a ref turns the screen into. */
  effects: Record<string, (s: LiveSnapshot) => LiveSnapshot> = {};
  stopped = false;

  constructor(nodes: LiveNode[]) {
    this.screen = { title: "Shop", url: "https://shop.example/", nodes };
  }
  async start(onBatch: (b: LiveBatch) => void) {
    this.onBatch = onBatch;
    onBatch({ snapshot: this.screen, signals: [] });
  }
  push(b: LiveBatch) {
    if (b.snapshot) this.screen = b.snapshot;
    this.onBatch?.(b);
  }
  async act(a: LiveAction): Promise<LiveActResult> {
    this.acted.push(a);
    const fx = "ref" in a && a.ref ? this.effects[a.ref] : undefined;
    if (fx) setTimeout(() => this.push({ snapshot: fx(this.screen), signals: [] }), 15);
    return { ok: true };
  }
  async readText() {
    return "Welcome to the shop.";
  }
  async stop() {
    this.stopped = true;
  }
}

/** A model the test drives by hand, recording everything sent to it. */
class FakeModel implements LiveModel {
  readonly label = "fake";
  readonly audioIn = true;
  readonly inputRate = 16000;
  readonly vision = false;
  small = false;
  ev!: LiveModelEvents;
  cfg!: LiveModelConfig;
  sent: Array<{ type: string; [k: string]: unknown }> = [];
  async connect(cfg: LiveModelConfig, ev: LiveModelEvents) {
    this.cfg = cfg;
    this.ev = ev;
  }
  sendText(text: string) {
    this.sent.push({ type: "text", text });
  }
  addContext(text: string) {
    this.sent.push({ type: "context", text });
  }
  sendAudio() {
    this.sent.push({ type: "audio" });
  }
  endAudio() {}
  sendImage() {}
  sendToolResult(callId: string, name: string, output: string) {
    this.sent.push({ type: "result", callId, name, output });
  }
  cancel() {
    this.sent.push({ type: "cancel" });
  }
  close() {
    this.sent.push({ type: "close" });
  }
  results() {
    return this.sent.filter((s) => s.type === "result") as unknown as Array<{ callId: string; output: string }>;
  }
}

const n = (ref: string, role: string, name: string, extra: Partial<LiveNode> = {}): LiveNode => ({ ref, role, name, ...extra });

function setup(nodes: LiveNode[], opts: { spoken?: boolean; allowSites?: string[] } = {}) {
  const target = new FakeTarget(nodes);
  const model = new FakeModel();
  const events: LiveEvent[] = [];
  const session = new LiveSession({
    target,
    model,
    spoken: opts.spoken ?? false,
    allowSites: opts.allowSites,
    speed: "instant",
    timing: FAST,
    onEvent: (e) => events.push(e),
  });
  const states = () => events.filter((e) => e.type === "state").map((e) => (e as { state: string }).state);
  return { target, model, events, session, states };
}

let live: LiveSession | null = null;
afterEach(async () => {
  await live?.stop();
  live = null;
});

describe("LiveSession", () => {
  it("connects with the tools and instructions, then hands over the whole screen once", async () => {
    const { model, session, states } = setup([n("e1", "button", "Go")], { spoken: true });
    live = session;
    await session.start();
    expect(model.cfg.tools.map((t) => t.name)).toEqual(expect.arrayContaining(["click", "type", "open", "read_text"]));
    expect(model.cfg.audioOut).toBe(true);
    expect(model.cfg.instructions).toMatch(/built-in browser/);
    expect(model.sent).toEqual([{ type: "context", text: 'Screen: "Shop" https://shop.example/\n[e1] button "Go"' }]);
    expect(states()).toEqual(["connecting", "listening"]);
  });

  it("gives a small model the lean tools", async () => {
    const { model, session } = setup([n("e1", "button", "Go")], { spoken: true });
    model.small = true;
    live = session;
    await session.start();
    const readText = model.cfg.tools.find((t) => t.name === "read_text")!;
    expect(readText.parameters).toEqual({ type: "object", properties: {} });
  });

  it("keeps changes while idle and passes them on, as a diff, when the user speaks", async () => {
    const { model, session, target } = setup([n("e1", "textbox", "Search", { value: "" })]);
    live = session;
    await session.start();
    model.sent = [];
    target.push({ snapshot: { ...target.screen, nodes: [n("e1", "textbox", "Search", { value: "a" })] }, signals: [] });
    target.push({ snapshot: { ...target.screen, nodes: [n("e1", "textbox", "Search", { value: "ab" })] }, signals: [] });
    expect(model.sent).toEqual([]); // nothing sent while nobody's asking
    session.say("search for shoes");
    expect(model.sent).toEqual([
      { type: "context", text: 'Screen changes:\n~ [e1] textbox "Search" = "ab"' },
      { type: "text", text: "search for shoes" },
    ]);
  });

  it("answers a tool call with the change the action caused, once the page is quiet", async () => {
    const { model, session, target, events } = setup([n("e1", "button", "Show basket")]);
    live = session;
    target.effects.e1 = (s) => ({ ...s, nodes: [...s.nodes, n("e2", "dialog", "Place this order?")] });
    await session.start();
    model.ev.onToolCall({ id: "c1", name: "click", args: { ref: "e1" } });
    await until(() => model.results().length === 1);
    expect(target.acted).toEqual([{ kind: "click", ref: "e1" }]);
    expect(model.results()[0]).toMatchObject({
      callId: "c1",
      output: 'Done.\nScreen changes:\n+ [e2] dialog "Place this order?"',
    });
    const log = events.filter((e) => e.type === "action").map((e) => (e as { entry: { status: string } }).entry.status);
    expect(log).toEqual(["running", "done"]);
  });

  it("says so when nothing changed, and refuses refs that aren't on screen", async () => {
    const { model, session } = setup([n("e1", "button", "Nothing")]);
    live = session;
    await session.start();
    model.ev.onToolCall({ id: "c1", name: "click", args: { ref: "e1" } });
    model.ev.onToolCall({ id: "c2", name: "click", args: { ref: "e99" } });
    await until(() => model.results().length === 2);
    expect(model.results()[0].output).toBe("Done.\nNothing on screen changed.");
    expect(model.results()[1].output).toMatch(/^Error: e99 isn't on screen/);
  });

  it("blocks what policy forbids without asking", async () => {
    const { model, session, target } = setup([n("e1", "textbox", "Password", { states: ["password"] })]);
    live = session;
    await session.start();
    model.ev.onToolCall({ id: "c1", name: "type", args: { ref: "e1", text: "hunter2" } });
    await until(() => model.results().length === 1);
    expect(model.results()[0].output).toMatch(/^Blocked: Passwords are typed by you/);
    expect(target.acted).toEqual([]);
  });

  it("waits for a yes before a sensitive action, and a no stops it", async () => {
    const { model, session, target, events, states } = setup([n("e1", "button", "Place order"), n("e2", "button", "Send")]);
    live = session;
    await session.start();
    model.ev.onToolCall({ id: "c1", name: "click", args: { ref: "e1" } });
    await until(() => events.some((e) => e.type === "confirm" && e.request));
    expect(states()).toContain("confirming");
    expect(target.acted).toEqual([]);
    const req = (events.find((e) => e.type === "confirm" && e.request) as { request: { id: string; reason: string } }).request;
    expect(req.reason).toMatch(/Place order/);
    session.confirm(req.id, true);
    await until(() => model.results().length === 1);
    expect(target.acted).toEqual([{ kind: "click", ref: "e1" }]);

    model.ev.onToolCall({ id: "c2", name: "click", args: { ref: "e2" } });
    await until(() => events.filter((e) => e.type === "confirm" && e.request).length === 2);
    session.say("no");
    await until(() => model.results().length === 2);
    expect(model.results()[1].output).toMatch(/The user said no/);
    expect(target.acted).toHaveLength(1);
  });

  it("accepts a spoken yes, but not while its own voice is playing", async () => {
    const { model, session, target, events } = setup([n("e1", "button", "Send")]);
    live = session;
    await session.start();
    model.ev.onToolCall({ id: "c1", name: "click", args: { ref: "e1" } });
    await until(() => events.some((e) => e.type === "confirm" && e.request));
    model.ev.onAudio(new Int16Array(10), 24000); // the model is talking
    model.ev.onUserTranscript("yes", true);
    await sleep(30);
    expect(target.acted).toEqual([]);
    await sleep(1600);
    model.ev.onUserTranscript("Yes.", true);
    await until(() => target.acted.length === 1);
  });

  it("pauses when the user takes the mouse mid-task, and resumes from the screen as it is", async () => {
    const { model, session, target, states } = setup([n("e1", "button", "Next"), n("e2", "button", "Other")]);
    live = session;
    await session.start();
    model.ev.onAssistantText("Going to click next");
    target.push({ signals: [{ type: "user-input", kind: "pointer" }] });
    expect(states()).toContain("paused");
    expect(model.sent.map((s) => s.type)).toContain("cancel");
    // A call that arrives while paused is held, not run.
    model.ev.onToolCall({ id: "c1", name: "click", args: { ref: "e1" } });
    await sleep(40);
    expect(target.acted).toEqual([]);
    model.sent = [];
    session.resume();
    await until(() => model.sent.some((s) => s.type === "text"));
    expect(model.results()[0].output).toMatch(/^Not done: the user took over/);
    expect(model.sent.at(-1)).toMatchObject({ type: "text", text: expect.stringMatching(/handed control back/) });
    expect(target.acted).toEqual([]);
  });

  it("a wait ends when the user takes over, so Resume carries on at once", async () => {
    // Found in the real app: the model's 10 s wait ran on through the pause,
    // and Resume sat there until it timed out.
    const { model, session, target } = setup([n("e1", "button", "Next")]);
    live = session;
    await session.start();
    const t0 = Date.now();
    model.ev.onToolCall({ id: "c1", name: "wait", args: { seconds: 10 } });
    await sleep(60);
    target.push({ signals: [{ type: "user-input", kind: "pointer" }] });
    await until(() => model.results().length === 1);
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(model.results()[0].output).toMatch(/^Stopped waiting: the user took over\./);
    model.sent = [];
    session.resume();
    await until(() => model.sent.some((s) => s.type === "text"));
    expect(model.sent.at(-1)).toMatchObject({ type: "text", text: expect.stringMatching(/handed control back/) });
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it("ignores the user's own clicks while the model is idle", async () => {
    const { session, target, states } = setup([n("e1", "button", "Next")]);
    live = session;
    await session.start();
    target.push({ signals: [{ type: "user-input", kind: "pointer" }] });
    expect(states()).not.toContain("paused");
  });

  it("words typed mid-task cut in: the next result carries them, later calls are skipped", async () => {
    const { model, session, target } = setup([n("e1", "button", "A"), n("e2", "button", "B")]);
    live = session;
    target.effects.e1 = (s) => ({ ...s, title: "Shop " });
    await session.start();
    model.ev.onToolCall({ id: "c1", name: "click", args: { ref: "e1" } });
    model.ev.onToolCall({ id: "c2", name: "click", args: { ref: "e2" } });
    await sleep(2);
    session.say("actually, stop and go home");
    await until(() => model.results().length === 2);
    expect(target.acted).toEqual([{ kind: "click", ref: "e1" }]);
    expect(model.results()[1].output).toMatch(/^Not done: the user cut in/);
    expect(model.results()[1].output).toMatch(/The user just said: "actually, stop and go home"/);
    // No separate turn: the model is still waiting on these results.
    expect(model.sent.filter((s) => s.type === "text")).toEqual([]);
  });

  it("speaking while paused takes the conversation back", async () => {
    const { model, session, target, states } = setup([n("e1", "button", "A")]);
    live = session;
    await session.start();
    model.ev.onAssistantText("…");
    target.push({ signals: [{ type: "user-input", kind: "keyboard" }] });
    model.ev.onToolCall({ id: "c1", name: "click", args: { ref: "e1" } });
    await sleep(10);
    model.ev.onSpeechStarted();
    await until(() => model.results().length === 1);
    expect(model.results()[0].output).toBe("Not done: the user took over.");
    expect(states().at(-1)).toBe("listening");
    expect(model.sent.filter((s) => s.type === "text")).toEqual([]); // the server answers the speech
  });

  it("Escape twice stops everything", async () => {
    const { model, session, target, events } = setup([n("e1", "button", "A")]);
    live = session;
    await session.start();
    target.push({ signals: [{ type: "stop", reason: "Escape pressed twice" }] });
    await until(() => target.stopped);
    expect(model.sent.map((s) => s.type)).toEqual(expect.arrayContaining(["cancel", "close"]));
    expect(session.currentState).toBe("stopped");
    expect(events.some((e) => e.type === "notice" && /Escape pressed twice/.test(e.text))).toBe(true);
  });

  it("stops when the model hangs up, and totals usage", async () => {
    const { model, session, events } = setup([n("e1", "button", "A")]);
    live = session;
    await session.start();
    model.ev.onUsage({ input: 100, output: 20 });
    model.ev.onUsage({ input: 50, output: 5 });
    expect(events.filter((e) => e.type === "usage").at(-1)).toMatchObject({ total: { input: 150, output: 25 } });
    model.ev.onClose("session expired");
    await until(() => session.currentState === "stopped");
  });

  it("stops by itself after a quiet spell", async () => {
    const { session } = setup([n("e1", "button", "A")]);
    const s2 = new LiveSession({
      ...(session as unknown as { o: ConstructorParameters<typeof LiveSession>[0] }).o,
      timing: { ...FAST, idleStopMs: 40 },
    });
    live = s2;
    await s2.start();
    await until(() => s2.currentState === "stopped", 3000);
  });

  it("reads text and waits on request", async () => {
    const { model, session, target } = setup([n("e1", "status", "Loading…")]);
    live = session;
    await session.start();
    model.ev.onToolCall({ id: "c1", name: "read_text", args: {} });
    await until(() => model.results().length === 1);
    expect(model.results()[0].output).toBe("Text on screen:\nWelcome to the shop.");
    model.ev.onToolCall({ id: "c2", name: "wait", args: { seconds: 1 } });
    setTimeout(() => target.push({ snapshot: { ...target.screen, nodes: [n("e1", "status", "3 results")] }, signals: [] }), 50);
    await until(() => model.results().length === 2);
    expect(model.results()[1].output).toBe('Screen changes:\n~ [e1] status "3 results"');
  });

  it("keeps waiting while the screen says it's busy", async () => {
    const { model, session, target } = setup([n("e1", "searchbox", "Search")]);
    live = session;
    target.effects.e1 = (s) => ({ ...s, busy: true, nodes: [...s.nodes, n("e2", "status", "Searching…")] });
    await session.start();
    model.ev.onToolCall({ id: "c1", name: "click", args: { ref: "e1" } });
    setTimeout(
      () => target.push({ snapshot: { ...target.screen, busy: false, nodes: [n("e1", "searchbox", "Search"), n("e3", "link", "Result")] }, signals: [] }),
      150,
    );
    await until(() => model.results().length === 1);
    expect(model.results()[0].output).toMatch(/\+ \[e3\] link "Result"/);
  });
});

describe("readAnswer", () => {
  it.each([
    ["yes", true],
    ["Yes.", true],
    ["go ahead", true],
    ["no", false],
    ["no, wait", false],
    ["Cancel", false],
    ["yes but change the subject first please", null],
    ["maybe", null],
  ])("%s → %s", (text, want) => expect(readAnswer(text)).toBe(want));
});

describe("the cascaded model in a session", () => {
  const provider: Provider = { id: "p", name: "Local", kind: "openai-compatible", baseUrl: "http://localhost:1/v1", apiKey: "", models: ["m"] };

  it("runs a whole task: instruction → tool call → diff result → answer", async () => {
    const requests: ChatParams[] = [];
    const replies: ChatResult[] = [
      { toolCalls: [{ id: "t1", name: "click", arguments: '{"ref":"e1"}' }], usage: { promptTokens: 300, completionTokens: 10 } },
      { toolCalls: null, usage: { promptTokens: 320, completionTokens: 8 } },
    ];
    const chat = vi.fn(async (p: ChatParams) => {
      requests.push({ ...p, messages: p.messages.map((m) => ({ ...m })) });
      const r = replies.shift()!;
      if (!r.toolCalls) p.onDelta("Added it.");
      return r;
    });
    const target = new FakeTarget([n("e1", "button", "Add to basket")]);
    target.effects.e1 = (s) => ({ ...s, nodes: [n("e1", "button", "Add to basket", { states: ["disabled"] }), n("e2", "status", "Basket: 1 item")] });
    const events: LiveEvent[] = [];
    const s = new LiveSession({
      target,
      model: createCascadedModel({ provider, model: "m", chat }),
      spoken: false,
      speed: "instant",
      timing: FAST,
      onEvent: (e) => events.push(e),
    });
    live = s;
    await s.start();
    s.say("add it to the basket");
    await until(() => events.some((e) => e.type === "assistant-done"));
    expect(requests).toHaveLength(2);
    expect(requests[0].tools?.map((t) => t.name)).toContain("click");
    // The screen rides along with the instruction, in the same user message.
    expect(requests[0].messages).toEqual([
      { role: "user", content: 'Screen: "Shop" https://shop.example/\n[e1] button "Add to basket"\n\nadd it to the basket' },
    ]);
    const tool = requests[1].messages.find((m) => m.role === "tool")!;
    expect(tool.content).toBe('Done.\nScreen changes:\n+ [e2] status "Basket: 1 item"\n~ [e1] button "Add to basket" (disabled)');
    expect(events.filter((e) => e.type === "usage").at(-1)).toMatchObject({ total: { input: 620, output: 18 } });
    expect(events.find((e) => e.type === "assistant-done")).toMatchObject({ text: "Added it." });
  });

  it("doesn't carry on by itself after it was cancelled", async () => {
    const roles: string[][] = [];
    const chat = vi.fn(async (p: ChatParams): Promise<ChatResult> => {
      roles.push(p.messages.map((x) => x.role));
      return { toolCalls: [{ id: `t${roles.length}`, name: "scroll", arguments: "{}" }] };
    });
    const m = createCascadedModel({ provider, model: "m", chat });
    const calls: string[] = [];
    await m.connect({ instructions: "", tools: [], audioOut: false }, {
      onUserTranscript() {},
      onAssistantText() {},
      onAssistantTurnDone() {},
      onAudio() {},
      onToolCall: (c) => calls.push(c.id),
      onSpeechStarted() {},
      onUsage() {},
      onError() {},
      onClose() {},
    });
    m.sendText("go");
    await until(() => calls.length === 1);
    m.cancel();
    m.sendToolResult("t1", "scroll", "Not done");
    await sleep(20);
    expect(chat).toHaveBeenCalledTimes(1);
    m.sendText("now this");
    await until(() => chat.mock.calls.length === 2);
    expect(roles[1]).toEqual(["user", "assistant", "tool", "user"]);
  });
});
