/**
 * Stands in for the model in the Live end-to-end tests: keeps what it was told
 * about the screen (the full screen, then the changes) and runs a fixed plan,
 * finding each ref by what the element is called, so it fails if the text it
 * gets is wrong. Not a test file itself.
 */
import { estimateTokens } from "../src/lib/live/digest";
import type { LiveModel, LiveModelConfig, LiveModelEvents } from "../src/lib/live/types";

/** One model turn: call a tool, say something and end the turn, or hold the turn open (still "thinking"). */
export type Step = (m: ScriptModel) => { tool: string; args: Record<string, unknown> } | { say: string } | "hold";

export interface StepCost {
  step: string;
  ms: number;
  tokens: number;
}

export class ScriptModel implements LiveModel {
  readonly label = "script";
  readonly audioIn = false;
  readonly inputRate = 0;
  readonly vision = false;
  ev!: LiveModelEvents;
  cfg!: LiveModelConfig;
  /** ref → its latest line. */
  screen = new Map<string, string>();
  /** Everything the model was sent about the screen, to check what it never saw. */
  seen: string[] = [];
  results: string[] = [];
  /** What the session said to it (the user's words, or "carry on" after a hand-back). */
  texts: string[] = [];
  costs: StepCost[] = [];
  /** One plan per sendText, in order. */
  plans: Step[][] = [];
  private plan: Step[] = [];
  private seq = 0;
  private pending: { name: string; at: number } | null = null;

  async connect(cfg: LiveModelConfig, ev: LiveModelEvents) {
    this.cfg = cfg;
    this.ev = ev;
  }
  private learn(text: string) {
    this.seen.push(text);
    for (const line of text.split("\n")) {
      const m = /^(?:([+~-]) )?\[([a-z]\d+)\] (.*)$/.exec(line);
      if (!m) continue;
      if (m[1] === "-") this.screen.delete(m[2]);
      else this.screen.set(m[2], m[3]);
    }
  }
  /** The ref of the element whose line matches. */
  ref(re: RegExp): string {
    for (const [ref, line] of this.screen) if (re.test(line)) return ref;
    throw new Error(`nothing on screen matches ${re}; screen:\n${[...this.screen].map(([r, l]) => `[${r}] ${l}`).join("\n")}`);
  }
  addContext(text: string) {
    if (/^Screen:/m.test(text)) this.screen.clear();
    this.learn(text);
  }
  sendText(text: string) {
    this.texts.push(text);
    this.plan = this.plans.shift() ?? [];
    this.next();
  }
  sendAudio() {}
  endAudio() {}
  sendImage() {}
  sendToolResult(_id: string, _name: string, output: string) {
    if (/^Screen:/m.test(output)) this.screen.clear();
    this.learn(output);
    this.results.push(output);
    if (this.pending) {
      const label = this.pending.name.replace(/"ref":"([a-z]\d+)"/, (_m, r) => `"${this.screen.get(r)?.slice(0, 40) ?? r}"`);
      this.costs.push({ step: label, ms: Date.now() - this.pending.at, tokens: estimateTokens(output) });
      this.pending = null;
    }
    this.next();
  }
  cancel() {
    this.plan = [];
  }
  close() {}
  private next() {
    setTimeout(() => {
      const step = this.plan.shift();
      if (!step) return;
      const r = step(this);
      if (r === "hold") return;
      if ("say" in r) {
        this.ev.onAssistantText(r.say);
        this.ev.onAssistantTurnDone(r.say);
        return;
      }
      this.pending = { name: `${r.tool} ${JSON.stringify(r.args)}`, at: Date.now() };
      this.ev.onToolCall({ id: `c${++this.seq}`, name: r.tool, args: r.args });
    }, 0);
  }
}
