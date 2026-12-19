/**
 * The Live loop: the target reports what's on screen as it changes, the model
 * stays connected and asks for actions, and this sits in between.
 *
 * What makes it faster than screenshot → send → act:
 *   - The model already has the screen. Changes are kept here while it's idle
 *     and handed over the moment the user starts a turn, as a few lines.
 *   - An action's result IS the change it caused: we wait for the page to go
 *     quiet (not a fixed sleep) and answer the tool call with the diff.
 *   - The session never re-sends the world; the connection holds the context.
 *
 * And what keeps the user in charge:
 *   - Their mouse or keyboard on the target pauses the model at once.
 *   - New words from them cut in, even mid-task, and reach the model inside the
 *     very next tool result, so nothing is lost or replayed out of order.
 *   - Sensitive actions wait for a yes (policy.ts); Escape twice stops it.
 */
import { digest, type DigestResult } from "./digest";
import { describeAction, judge } from "./policy";
import { liveInstructions, liveTools, toAction } from "./tools";
import {
  SPEED_DELAY_MS,
  type LiveAction,
  type LiveBatch,
  type LiveModel,
  type LiveModelEvents,
  type LiveSignal,
  type LiveSnapshot,
  type LiveSpeed,
  type LiveTarget,
  type LiveToolCall,
  type LiveUsage,
} from "./types";

export type LiveState =
  | "idle"
  | "connecting"
  | "listening"
  | "thinking"
  | "acting"
  | "confirming"
  | "paused"
  | "stopped";

export type ActionStatus = "running" | "done" | "failed" | "blocked" | "declined" | "waiting" | "skipped";

export interface LiveLogEntry {
  id: string;
  text: string;
  status: ActionStatus;
  detail?: string;
  at: number;
  /** How long from the model asking to the screen settling, in ms. */
  ms?: number;
}

export interface ConfirmRequest {
  id: string;
  text: string;
  reason: string;
}

export type LiveEvent =
  | { type: "state"; state: LiveState }
  | { type: "user"; text: string; final: boolean }
  | { type: "assistant"; delta: string }
  | { type: "assistant-done"; text: string }
  /** A new screen arrived. `sent` is present when it was passed to the model just now. */
  | { type: "screen"; snapshot: LiveSnapshot; sent?: DigestResult }
  | { type: "action"; entry: LiveLogEntry }
  | { type: "confirm"; request: ConfirmRequest | null }
  | { type: "audio"; pcm: Int16Array; rate: number }
  /** Stop playing the model's voice now. */
  | { type: "barge-in" }
  | { type: "usage"; usage: LiveUsage; total: LiveUsage }
  | { type: "notice"; text: string }
  | { type: "error"; message: string };

export interface LiveTiming {
  /** Always wait this long after an action before reading the result. */
  settleMinMs: number;
  /** After the screen changes, how long it must stay still to count as settled. */
  settleQuietMs: number;
  /** Give up waiting for a change after this (an action that changes nothing). */
  noChangeMs: number;
  /** Upper bound on waiting, for ordinary actions. */
  settleMaxMs: number;
  /** Upper bound for actions that likely load a page. */
  navSettleMaxMs: number;
  /** Stop on its own after this long with no instruction (0 = never). */
  idleStopMs: number;
  /** A confirmation nobody answers counts as no. */
  confirmTimeoutMs: number;
  /** How long to wait for the first screen at start. */
  firstScreenMs: number;
}

export const DEFAULT_TIMING: LiveTiming = {
  settleMinMs: 120,
  settleQuietMs: 280,
  noChangeMs: 700,
  settleMaxMs: 2500,
  navSettleMaxMs: 8000,
  idleStopMs: 5 * 60_000,
  confirmTimeoutMs: 120_000,
  firstScreenMs: 4000,
};

export interface LiveSessionOptions {
  target: LiveTarget;
  model: LiveModel;
  speed?: LiveSpeed;
  /** Ask the model to speak its replies. */
  spoken: boolean;
  voice?: string;
  allowSites?: string[];
  extraInstructions?: string;
  onEvent(e: LiveEvent): void;
  timing?: Partial<LiveTiming>;
  /** For tests. */
  now?: () => number;
}

const YES_RE = /^(yes|yeah|yep|yup|sure|ok|okay|go ahead|do it|confirm(ed)?|send it|please do|approved?)[.!,]*$/i;
const NO_RE = /^(no|nope|stop|cancel|don'?t|wait|hold on)\b/i;

/** "Yes" or "no" to a pending confirmation, from what the user said or typed. */
export function readAnswer(text: string): boolean | null {
  const t = text.trim().replace(/[.!?,]+$/g, "");
  if (!t || t.split(/\s+/).length > 4) return null;
  if (YES_RE.test(t)) return true;
  if (NO_RE.test(t)) return false;
  return null;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Actions that often load a new page, so the result is worth waiting longer for. */
function mayNavigate(a: LiveAction, screen: LiveSnapshot | null): boolean {
  if (a.kind === "open") return true;
  if (a.kind === "type") return !!a.submit;
  if (a.kind === "press") return /^(enter|return)$/i.test(a.key);
  if (a.kind === "click") {
    const n = screen?.nodes.find((x) => x.ref === a.ref);
    return !n || n.role === "link" || n.role === "button";
  }
  return false;
}

export class LiveSession {
  private o: LiveSessionOptions;
  private t: LiveTiming;
  private now: () => number;
  private state: LiveState = "idle";
  private speed: LiveSpeed;

  /** The latest screen from the target. */
  private screen: LiveSnapshot | null = null;
  /** The screen as the model last saw it; deltas are taken against this. */
  private sent: LiveSnapshot | null = null;
  private lastScreenAt = 0;

  /** Tool calls not yet answered, oldest first. */
  private calls: LiveToolCall[] = [];
  private pumping = false;
  /** Something the user said while calls were outstanding; goes out with the next result. */
  private interruption: string | null = null;
  private paused = false;
  /**
   * The model's response was cancelled while it had work outstanding. A
   * cancelled response never carries on by itself (the adapters guarantee
   * that), so the next step has to be started explicitly with sendText.
   */
  private cancelled = false;
  /** Start a new turn once the held calls are answered (Resume). */
  private kick = false;
  /** Answer every held call with "not done" and nothing more (the user spoke). */
  private skipReason: string | null = null;
  private responding = false;
  private stopped = false;
  private confirmWait: { id: string; resolve: (yes: boolean) => void } | null = null;
  private lastAudioAt = 0;
  private lastUserAt = 0;
  private idleTimer: ReturnType<typeof setInterval> | null = null;
  private total: LiveUsage = { input: 0, output: 0 };
  private seq = 0;
  private lastErrorText = "";

  constructor(o: LiveSessionOptions) {
    this.o = o;
    this.t = { ...DEFAULT_TIMING, ...o.timing };
    this.now = o.now ?? Date.now;
    this.speed = o.speed ?? "normal";
  }

  get currentState(): LiveState {
    return this.state;
  }

  get currentScreen(): LiveSnapshot | null {
    return this.screen;
  }

  setSpeed(speed: LiveSpeed): void {
    this.speed = speed;
  }

  private emit(e: LiveEvent): void {
    try {
      this.o.onEvent(e);
    } catch {
      /* a UI bug must not break the loop */
    }
  }

  private set(state: LiveState): void {
    if (this.state === state || (this.stopped && state !== "stopped")) return;
    this.state = state;
    this.emit({ type: "state", state });
  }

  private notice(text: string): void {
    this.emit({ type: "notice", text });
  }

  // ---------------------------------------------------------------- lifecycle

  async start(): Promise<void> {
    if (this.state !== "idle") throw new Error("This session has already started.");
    const { target, model } = this.o;
    this.set("connecting");
    const canLook = !!target.look && target.canLook && model.vision;
    try {
      await model.connect(
        {
          instructions: liveInstructions({
            target: target.kind,
            canLook,
            spoken: this.o.spoken,
            extra: this.o.extraInstructions,
          }),
          tools: liveTools({ target: target.kind, canLook, lean: !!model.small }),
          audioOut: this.o.spoken,
          voice: this.o.voice,
        },
        this.modelEvents(),
      );
    } catch (e) {
      this.set("stopped");
      this.stopped = true;
      throw e;
    }
    try {
      await target.start((b) => this.onBatch(b));
    } catch (e) {
      this.stopped = true;
      model.close();
      this.set("stopped");
      throw e;
    }
    // The model starts out knowing the whole screen.
    const t0 = this.now();
    while (!this.screen && this.now() - t0 < this.t.firstScreenMs && !this.stopped) await sleep(30);
    this.flushScreen();
    this.lastUserAt = this.now();
    this.set("listening");
    if (this.t.idleStopMs > 0) {
      this.idleTimer = setInterval(() => {
        if (this.state === "listening" && this.now() - this.lastUserAt > this.t.idleStopMs) {
          void this.stop("Stopped after a few quiet minutes, so it costs nothing while you're away.");
        }
      }, Math.min(15_000, this.t.idleStopMs));
    }
  }

  async stop(reason?: string): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.confirmWait?.resolve(false);
    if (this.idleTimer) clearInterval(this.idleTimer);
    this.emit({ type: "barge-in" });
    try {
      this.o.model.cancel();
    } catch {
      /* already gone */
    }
    this.o.model.close();
    this.state = "stopped";
    this.emit({ type: "state", state: "stopped" });
    if (reason) this.notice(reason);
    await this.o.target.stop().catch(() => {});
  }

  // ---------------------------------------------------------------- user input

  /** A typed (or dictated) instruction. */
  say(text: string): void {
    const t = text.trim();
    if (!t || this.stopped) return;
    this.lastUserAt = this.now();
    this.emit({ type: "user", text: t, final: true });

    if (this.confirmWait) {
      const answer = readAnswer(t);
      if (answer !== null) {
        this.answerConfirm(answer);
        return;
      }
      // Anything else is a change of plan: the pending action is a no.
      this.interruption = t;
      this.answerConfirm(false);
      return;
    }

    this.paused = false;
    if (this.calls.length || this.pumping) {
      // Calls are outstanding. If the model is still waiting on them, the words
      // ride along with the next result, so it reads them in order instead of
      // racing its own continuation. If it was cancelled, pump() answers the
      // calls and then starts a turn with the words.
      this.interruption = t;
      this.emit({ type: "barge-in" });
      this.set("thinking");
      void this.pump();
      return;
    }
    if (this.responding) {
      this.o.model.cancel();
      this.emit({ type: "barge-in" });
    }
    this.cancelled = false;
    this.kick = false;
    this.flushScreen();
    this.o.model.sendText(t);
    this.set("thinking");
  }

  /**
   * The user started talking (the mic gate opened, or the server heard them).
   * Their voice goes first: stop playback, and hand the model the latest
   * screen so the reply it's about to start is based on what's there now.
   */
  userSpeaking(): void {
    if (this.stopped) return;
    this.lastUserAt = this.now();
    this.emit({ type: "barge-in" });
    if (this.paused) {
      // Talking is taking the conversation back. The server starts the reply to
      // what they say; the calls held from before just need closing off.
      this.paused = false;
      this.kick = false;
      this.cancelled = false;
      this.skipReason = "the user took over";
      this.set("listening");
      void this.pump();
    }
    if (!this.pumping && !this.calls.length) this.flushScreen();
  }

  /** Audio from the microphone, for models that listen. */
  sendAudio(pcm: Int16Array): void {
    if (this.stopped || !this.o.model.audioIn) return;
    this.o.model.sendAudio(pcm);
  }

  endAudio(): void {
    if (this.stopped || !this.o.model.audioIn) return;
    this.o.model.endAudio();
  }

  pause(reason = "Paused. Say or type what to do next, or press Resume."): void {
    if (this.stopped || this.paused) return;
    // Remember whether there was work to come back to.
    this.kick =
      this.state === "thinking" || this.state === "acting" || this.state === "confirming" || this.calls.length > 0;
    this.paused = true;
    this.cancelled = true;
    this.o.model.cancel();
    this.emit({ type: "barge-in" });
    this.confirmWait?.resolve(false);
    this.set("paused");
    this.notice(reason);
  }

  resume(): void {
    if (this.stopped || !this.paused) return;
    this.paused = false;
    if (this.calls.length || this.kick) {
      // The held calls were planned against a screen the user has since
      // touched: close them off as not done, then ask the model to carry on
      // from the screen as it is now.
      this.kick = true;
      this.skipReason = "the user took over for a moment";
      this.set("thinking");
      void this.pump();
    } else {
      this.cancelled = false;
      this.set("listening");
    }
  }

  confirm(id: string, yes: boolean): void {
    if (this.confirmWait?.id === id) this.answerConfirm(yes);
  }

  private answerConfirm(yes: boolean): void {
    const w = this.confirmWait;
    this.confirmWait = null;
    w?.resolve(yes);
  }

  // ---------------------------------------------------------------- screen

  private onBatch(b: LiveBatch): void {
    if (this.stopped) return;
    for (const s of b.signals) this.onSignal(s);
    if (b.snapshot) {
      this.screen = b.snapshot;
      this.lastScreenAt = this.now();
      this.emit({ type: "screen", snapshot: b.snapshot });
    }
  }

  private onSignal(s: LiveSignal): void {
    switch (s.type) {
      case "user-input":
        this.lastUserAt = this.now();
        // Using the page while the model is idle is just using the page. Doing it
        // while the model is working means "let me".
        if (this.state === "thinking" || this.state === "acting" || this.state === "confirming") {
          this.pause("Paused because you took over. Say or type what to do next, or press Resume.");
        }
        break;
      case "stop":
        void this.stop(`Stopped: ${s.reason}.`);
        break;
      case "error":
        if (s.message !== this.lastErrorText) {
          this.lastErrorText = s.message;
          this.notice(s.message);
        }
        break;
      case "navigated":
      case "window":
        break;
    }
  }

  /** Give the model whatever changed since it last looked, as silent context. */
  private flushScreen(): DigestResult | null {
    if (!this.screen) return null;
    const d = digest(this.sent, this.screen);
    this.sent = this.screen;
    if (d.kind !== "none") {
      this.o.model.addContext(d.kind === "full" ? d.text : `Screen changes:\n${d.text}`);
      this.emit({ type: "screen", snapshot: this.screen, sent: d });
    }
    return d;
  }

  /** The change since the model last looked, to put in a tool result. */
  private takeChanges(): string {
    if (!this.screen) return "Can't see the screen right now.";
    const d = digest(this.sent, this.screen);
    this.sent = this.screen;
    if (d.kind === "none") return "Nothing on screen changed.";
    this.emit({ type: "screen", snapshot: this.screen, sent: d });
    return d.kind === "full" ? d.text : `Screen changes:\n${d.text}`;
  }

  /**
   * Wait for the screen to react to an action: for the first change, then for
   * it to go quiet. A fixed sleep would be either too slow for a checkbox or
   * too fast for a page load; this is neither.
   */
  private async settle(startedAt: number, maxMs: number, firstChangeMs: number): Promise<void> {
    await sleep(this.t.settleMinMs);
    // A pause ends it too: the user has the screen now, and Resume shouldn't
    // sit out the rest of a wait first.
    while (!this.stopped && !this.paused) {
      const t = this.now();
      if (t - startedAt >= maxMs) return;
      const changed = this.lastScreenAt > startedAt;
      // "Searching…" on screen means the answer is still coming: keep waiting.
      if (changed && t - this.lastScreenAt >= this.t.settleQuietMs && !this.screen?.busy) return;
      if (!changed && t - startedAt >= firstChangeMs) return;
      await sleep(40);
    }
  }

  // ---------------------------------------------------------------- model

  private modelEvents(): LiveModelEvents {
    let turnText = "";
    return {
      onUserTranscript: (text, final) => {
        if (this.stopped) return;
        this.emit({ type: "user", text, final });
        if (!final) return;
        this.lastUserAt = this.now();
        // A spoken yes/no answers a pending confirmation — but not while the
        // model's own voice is playing, so it can't approve itself through the
        // speakers.
        if (this.confirmWait && this.now() - this.lastAudioAt > 1500) {
          const answer = readAnswer(text);
          if (answer !== null) this.answerConfirm(answer);
        }
      },
      onAssistantText: (delta) => {
        if (this.stopped) return;
        this.responding = true;
        turnText += delta;
        if (this.state === "listening") this.set("thinking");
        this.emit({ type: "assistant", delta });
      },
      onAssistantTurnDone: (text) => {
        if (this.stopped) return;
        this.responding = false;
        this.emit({ type: "assistant-done", text: text || turnText });
        turnText = "";
        if (!this.calls.length && !this.pumping && !this.paused && !this.confirmWait) this.set("listening");
      },
      onAudio: (pcm, rate) => {
        if (this.stopped || this.paused) return;
        this.lastAudioAt = this.now();
        this.emit({ type: "audio", pcm, rate });
      },
      onToolCall: (call) => {
        if (this.stopped) return;
        this.calls.push(call);
        if (!this.paused) this.set("thinking");
        void this.pump();
      },
      onSpeechStarted: () => this.userSpeaking(),
      onUsage: (u) => {
        this.total = { input: this.total.input + u.input, output: this.total.output + u.output };
        this.emit({ type: "usage", usage: u, total: this.total });
      },
      onError: (message) => this.emit({ type: "error", message }),
      onClose: (reason) => {
        if (!this.stopped) void this.stop(reason ? `The model disconnected: ${reason}` : "The model disconnected.");
      },
    };
  }

  /**
   * Run outstanding tool calls one at a time, answering each with what it
   * changed. Calls the user has overtaken are answered "not done" instead of
   * run: a plan made before they cut in isn't one to carry on with.
   */
  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    const quietly = this.skipReason !== null;
    try {
      while (this.calls.length && !this.stopped && !this.paused) {
        const call = this.calls[0];
        const skip = this.skipReason ?? (this.interruption !== null ? "the user cut in before this ran" : null);
        let output: string;
        if (skip) {
          output = `Not done: ${skip}.`;
          this.log(call.id, describeCall(call, this.screen), "skipped");
        } else {
          output = await this.runCall(call);
        }
        if (this.stopped) return;
        this.calls.shift();
        if (!this.calls.length && this.interruption !== null && !this.cancelled) {
          // The model is waiting on this result, so it carries the user's words.
          if (skip) output += `\n${this.takeChanges()}`;
          output += `\n\nThe user just said: "${this.interruption}". Follow that now.`;
          this.interruption = null;
        }
        this.o.model.sendToolResult(call.id, call.name, output);
      }
    } finally {
      this.pumping = false;
    }
    if (this.stopped || this.paused || this.calls.length) return;
    this.skipReason = null;
    if (this.cancelled && (this.interruption !== null || this.kick)) {
      // A cancelled response won't continue from tool results: start a turn.
      const text = this.interruption ?? "I've handed control back. Carry on, starting from the screen as it is now.";
      this.interruption = null;
      this.kick = false;
      this.cancelled = false;
      this.flushScreen();
      this.o.model.sendText(text);
      this.set("thinking");
      return;
    }
    this.set(quietly ? "listening" : "thinking");
  }

  private log(id: string, text: string, status: ActionStatus, detail?: string, ms?: number): void {
    this.emit({ type: "action", entry: { id, text, status, detail, at: this.now(), ms } });
  }

  private async runCall(call: LiveToolCall): Promise<string> {
    const { target } = this.o;
    const args = call.args ?? {};
    const id = `${call.id || "call"}-${++this.seq}`;

    if (call.name === "read_text") {
      const max = Math.max(500, Math.min(Number(args.max_chars) || 6000, 20000));
      this.log(id, "Read the page's text", "running");
      try {
        const text = await target.readText(max);
        this.log(id, "Read the page's text", "done", `${text.length.toLocaleString()} characters`);
        return text ? `Text on screen:\n${text}` : "There's no text on screen.";
      } catch (e) {
        this.log(id, "Read the page's text", "failed", errText(e));
        return `Couldn't read the text: ${errText(e)}`;
      }
    }

    if (call.name === "look") {
      if (!target.look || !target.canLook || !this.o.model.vision) return "Pictures aren't available here; use the screen list.";
      this.log(id, "Look at the screen", "running");
      try {
        const img = await target.look();
        if (!img) {
          this.log(id, "Look at the screen", "failed", "no picture");
          return "Couldn't take a picture just now.";
        }
        this.o.model.sendImage(img);
        this.log(id, "Look at the screen", "done");
        return "A picture of the screen is attached.";
      } catch (e) {
        this.log(id, "Look at the screen", "failed", errText(e));
        return `Couldn't take a picture: ${errText(e)}`;
      }
    }

    if (call.name === "wait") {
      const secs = Math.max(1, Math.min(Number(args.seconds) || 3, 10));
      this.log(id, `Wait up to ${secs}s`, "running");
      this.set("acting");
      const t0 = this.now();
      await this.settle(t0, secs * 1000, secs * 1000);
      const cut = this.paused && this.now() - t0 < secs * 1000;
      this.log(id, `Wait up to ${secs}s`, "done", cut ? "you took over" : undefined, this.now() - t0);
      return cut ? `Stopped waiting: the user took over.\n${this.takeChanges()}` : this.takeChanges();
    }

    const action = toAction(call.name, args);
    if ("error" in action) {
      this.log(id, `${call.name}`, "failed", action.error);
      return `Error: ${action.error}`;
    }
    const text = describeAction(action, this.screen);

    // A ref the model hasn't been shown isn't one it can mean.
    if ("ref" in action && action.ref && this.screen && !this.screen.nodes.some((n) => n.ref === action.ref)) {
      this.log(id, text, "failed", "not on screen");
      return `Error: ${action.ref} isn't on screen any more.\n${this.takeChanges()}`;
    }

    const verdict = judge(action, { target: target.kind, screen: this.screen, allowSites: this.o.allowSites });
    if (verdict.decision === "block") {
      this.log(id, text, "blocked", verdict.reason);
      return `Blocked: ${verdict.reason} Don't look for another way to do it; tell the user.`;
    }
    if (verdict.decision === "confirm") {
      this.log(id, text, "waiting", verdict.reason);
      const yes = await this.askConfirm(id, text, verdict.reason);
      if (this.stopped) return "Stopped.";
      if (!yes) {
        this.log(id, text, "declined");
        return this.paused
          ? "Not done: the user took over."
          : `The user said no to: ${text}. Don't do it. Ask what they'd like instead.`;
      }
    }

    this.set("acting");
    this.log(id, text, "running");
    const t0 = this.now();
    let res;
    try {
      res = await target.act(action, this.speed);
    } catch (e) {
      res = { ok: false, error: errText(e) };
    }
    if (this.stopped) return "Stopped.";
    const nav = mayNavigate(action, this.screen);
    // The pause before acting is for the person watching; don't count it as page time.
    const actedAt = this.now();
    await this.settle(actedAt, nav ? this.t.navSettleMaxMs : this.t.settleMaxMs, nav ? Math.max(this.t.noChangeMs, 1500) : this.t.noChangeMs);
    const ms = this.now() - t0;
    this.log(id, text, res.ok ? "done" : "failed", res.ok ? res.note : res.error, ms);
    const head = res.ok ? "Done." : `Failed: ${res.error ?? "it didn't work"}`;
    return [head, res.ok ? res.note : "", this.takeChanges()].filter(Boolean).join("\n");
  }

  private askConfirm(id: string, text: string, reason: string): Promise<boolean> {
    this.set("confirming");
    this.emit({ type: "confirm", request: { id, text, reason } });
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => this.answerConfirm(false), this.t.confirmTimeoutMs);
      this.confirmWait = {
        id,
        resolve: (yes) => {
          clearTimeout(timer);
          this.confirmWait = null;
          this.emit({ type: "confirm", request: null });
          if (!this.stopped && !this.paused) this.set("thinking");
          resolve(yes);
        },
      };
    });
  }
}

function errText(e: unknown): string {
  return (e as Error)?.message || String(e);
}

function describeCall(call: LiveToolCall, screen: LiveSnapshot | null): string {
  const a = toAction(call.name, call.args ?? {});
  return "error" in a ? call.name : describeAction(a, screen);
}

/** For the UI: how long the pause before each action is. */
export function speedDelay(speed: LiveSpeed): number {
  return SPEED_DELAY_MS[speed];
}
