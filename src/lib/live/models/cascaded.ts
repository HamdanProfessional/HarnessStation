/**
 * Live with any chat model: the provider the user already has, local ones
 * included. It isn't a realtime connection — each step is a normal streamed
 * request — but it gets the same screen-as-text and change-only results, so
 * it still skips the screenshot round trip that makes ordinary agents slow.
 *
 * Takes typed (or dictated) instructions; replies in text, which the Live view
 * can speak with the app's own voice.
 */
import type { ChatParams, ChatResult } from "../../providers";
import { SERVER_DEFAULT_TEMPERATURE, type Message, type Provider, type Tool } from "../../types";
import type { LiveModel, LiveModelConfig, LiveModelEvents, LiveToolDef } from "../types";

export interface CascadedOptions {
  provider: Provider;
  model: string;
  /** Shown in the UI. Defaults to "<provider> · <model>". */
  label?: string;
  /** Whether the model takes images. */
  vision?: boolean;
  /** The chat call. Defaults to the app's streamChat; injectable for tests. */
  chat?: (p: ChatParams) => Promise<ChatResult>;
  maxTokens?: number;
}

function asAppTools(defs: LiveToolDef[]): Tool[] {
  return defs.map((d) => ({
    id: `live_${d.name}`,
    name: d.name,
    description: d.description,
    parameters: d.parameters,
    code: "",
    builtin: true,
  }));
}

function parseArgs(raw: string): Record<string, unknown> {
  try {
    const v = JSON.parse(raw || "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

class CascadedModel implements LiveModel {
  readonly label: string;
  readonly audioIn = false;
  readonly inputRate = 0;
  readonly vision: boolean;

  private cfg: LiveModelConfig | null = null;
  private ev: LiveModelEvents | null = null;
  private messages: Message[] = [];
  /** Screen context waiting for the next message. */
  private context: string[] = [];
  /** A picture to attach to the next request. */
  private image: string | null = null;
  /** Calls from the last reply: id → answered. */
  private pending = new Map<string, boolean>();
  private abort: AbortController | null = null;
  /** cancel() was called: tool results alone don't start the next request. */
  private halted = false;
  private closed = false;

  constructor(private readonly o: CascadedOptions) {
    this.label = o.label ?? `${o.provider.name} · ${o.model}`;
    this.vision = !!o.vision;
  }

  async connect(cfg: LiveModelConfig, ev: LiveModelEvents): Promise<void> {
    this.cfg = cfg;
    this.ev = ev;
  }

  private takeContext(): string {
    const c = this.context.join("\n\n");
    this.context = [];
    return c;
  }

  sendText(text: string): void {
    if (this.closed || !text.trim()) return;
    this.abort?.abort();
    // Close off anything left hanging, so the transcript stays valid for APIs
    // that insist every tool call has a result.
    for (const [id, answered] of this.pending) {
      if (!answered) this.messages.push({ role: "tool", toolCallId: id, content: "Not done: the user moved on." });
    }
    this.pending.clear();
    const ctx = this.takeContext();
    const content = ctx ? `${ctx}\n\n${text}` : text;
    const last = this.messages[this.messages.length - 1];
    // Two instructions in a row (the first was cut off) become one message:
    // some APIs reject consecutive user turns.
    if (last?.role === "user" && !last.attachments?.length) last.content = `${last.content}\n\n${content}`;
    else this.messages.push({ role: "user", content });
    this.halted = false;
    void this.run();
  }

  addContext(text: string): void {
    if (text.trim()) this.context.push(text);
  }

  sendAudio(): void {
    /* text only */
  }

  endAudio(): void {
    /* text only */
  }

  sendImage(dataUrl: string): void {
    this.image = dataUrl;
  }

  sendToolResult(callId: string, name: string, output: string): void {
    if (this.pending.get(callId) !== false) return;
    this.pending.set(callId, true);
    this.messages.push({ role: "tool", toolCallId: callId, toolName: name, content: output });
    if (this.halted || this.closed) return;
    for (const answered of this.pending.values()) if (!answered) return;
    this.pending.clear();
    const ctx = this.takeContext();
    if (ctx || this.image) {
      // Context and pictures go in a user message; tool messages can't carry images.
      this.messages.push({
        role: "user",
        content: ctx || "The picture you asked for.",
        ...(this.image
          ? { attachments: [{ kind: "image" as const, name: "screen.jpg", mime: "image/jpeg", data: this.image }] }
          : {}),
      });
      this.image = null;
    }
    void this.run();
  }

  cancel(): void {
    this.halted = true;
    this.abort?.abort();
  }

  close(): void {
    this.closed = true;
    this.cancel();
  }

  private async run(): Promise<void> {
    const ev = this.ev;
    const cfg = this.cfg;
    if (!ev || !cfg || this.closed) return;
    const ctrl = new AbortController();
    this.abort = ctrl;
    let text = "";
    try {
      const chat = this.o.chat ?? (await import("../../providers")).streamChat;
      const res = await chat({
        provider: this.o.provider,
        model: this.o.model,
        system: cfg.instructions,
        messages: this.messages,
        temperature: SERVER_DEFAULT_TEMPERATURE,
        maxTokens: this.o.maxTokens ?? 1024,
        tools: asAppTools(cfg.tools),
        noThinking: true,
        signal: ctrl.signal,
        onDelta: (d) => {
          if (ctrl.signal.aborted) return;
          text += d;
          ev.onAssistantText(d);
        },
      });
      if (ctrl.signal.aborted) return;
      if (res.usage) ev.onUsage({ input: res.usage.promptTokens, output: res.usage.completionTokens });
      const calls = res.toolCalls ?? [];
      this.messages.push({ role: "assistant", content: text, ...(calls.length ? { toolCalls: calls } : {}) });
      if (!calls.length) {
        ev.onAssistantTurnDone(text);
        return;
      }
      for (const c of calls) this.pending.set(c.id, false);
      for (const c of calls) ev.onToolCall({ id: c.id, name: c.name, args: parseArgs(c.arguments) });
    } catch (e) {
      if (ctrl.signal.aborted) return;
      ev.onError((e as Error)?.message || String(e));
      ev.onAssistantTurnDone(text);
    } finally {
      if (this.abort === ctrl) this.abort = null;
    }
  }
}

export function createCascadedModel(o: CascadedOptions): LiveModel {
  return new CascadedModel(o);
}
