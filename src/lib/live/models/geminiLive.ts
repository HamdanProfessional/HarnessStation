/**
 * Gemini Live (BidiGenerateContent over WebSocket), as a LiveModel.
 *
 * Protocol, checked against:
 *   https://ai.google.dev/api/live                      (message reference)
 *   https://ai.google.dev/gemini-api/docs/live-guide    (capabilities, limits)
 *   https://ai.google.dev/gemini-api/docs/live-tools    (function calling, BLOCKING)
 *   https://ai.google.dev/gemini-api/docs/live-session  (lifetime, inactivity, resumption)
 *
 * What shapes this adapter:
 *   - The native-audio Live models only answer in AUDIO; text comes from
 *     outputAudioTranscription. With audioOut off we still ask for audio and
 *     simply don't play it.
 *   - clientContent interrupts whatever the model is generating, so screen
 *     context (addContext → clientContent, turnComplete:false) is held while a
 *     turn is running and sent when it completes.
 *   - Tools are declared BLOCKING so the model waits for the result of an action
 *     (what changed on screen) before carrying on. The models that only allow
 *     asynchronous calls (the extended-thinking ones) get the default.
 *   - The server closes a session after 120 s with no client message. The mic
 *     gate doesn't stream silence, so a quiet keep-alive (a few ms of silent
 *     audio) goes out when nothing else has for a while.
 *   - Without compression an audio+video session ends after 2 minutes, so
 *     contextWindowCompression is on; sessionResumption is on so a GoAway (the
 *     connection's ~60-minute lifetime) reconnects into the same session.
 *   - cancel() has nothing to send: the protocol has no "stop" message for a
 *     turn. It stops passing on this turn's audio and text, and answers any tool
 *     call that is (or becomes) pending, so a BLOCKING call can't leave the
 *     model waiting forever.
 *
 * Auth: the user's own key in the `key` query parameter (browsers can't set
 * headers on a WebSocket). Google recommends ephemeral tokens for apps that
 * ship to other people's browsers; here the key is the user's, on their machine.
 */
import type { LiveModel, LiveModelConfig, LiveModelEvents } from "../types";
import {
  base64ToPcm16,
  browserSocket,
  CONNECT_TIMEOUT_MS,
  FrameQueue,
  parseArgs,
  parseDataUrl,
  pcm16ToBase64,
  plain,
  WS_OPEN,
  type SocketFactory,
  type WebSocketLike,
} from "./realtimeCommon";

export const GEMINI_INPUT_RATE = 16_000;
export const GEMINI_OUTPUT_RATE = 24_000;

/** A few of the prebuilt voices every Live model has (the default is Zephyr). */
export const GEMINI_VOICES = ["Zephyr", "Puck", "Charon", "Kore", "Fenrir", "Aoede", "Leda", "Orus"];

export const GEMINI_LIVE_URL =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

/** Send a silent keep-alive once nothing has gone out for this long (server limit: 120 s). */
export const GEMINI_KEEPALIVE_MS = 60_000;
const KEEPALIVE_CHECK_MS = 10_000;
/**
 * After the user speaks or types, hold screen context back this long (or until
 * the reply starts): a clientContent sent while the model is about to answer
 * would interrupt the answer.
 */
const REPLY_GRACE_MS = 8_000;

export interface GeminiLiveOptions {
  apiKey: string;
  model: string;
  socketFactory?: SocketFactory;
}

type Json = Record<string, unknown>;

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const obj = (v: unknown): Json => (v && typeof v === "object" ? (v as Json) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** Models that reject BLOCKING function declarations (asynchronous calling only). */
export function geminiAllowsBlocking(model: string): boolean {
  return !/extended-thinking|duplex/i.test(model);
}

/** A plain sentence for a Live API close. */
export function explainGeminiClose(code: number | undefined, reason: string | undefined): string {
  const r = (reason ?? "").trim();
  if (/inactivity/i.test(r)) return "Gemini ended the session after two minutes without activity.";
  // A bad key closes with 1007 ("API key not valid"), not 1008, so check the words first.
  if (/api[ _]?key/i.test(r) || (code === 1008 && /permission|unauth|credential|denied/i.test(r))) {
    return "Google didn't accept that key.";
  }
  if (code === 1008 && /not found|not supported|unsupported model/i.test(r)) {
    return "This Gemini key can't use that live model.";
  }
  if (code === 1011 && /quota|exhausted|rate/i.test(r)) return "Gemini says this key is out of quota for now.";
  if (code === 1007) return `Gemini rejected the session settings${r ? `: ${plain(r, "")}` : "."}`;
  if (code === 1006) return "Lost the connection to Gemini.";
  if (r) return plain(r, "Gemini closed the session.");
  return "Gemini closed the session.";
}

export function geminiSocketUrl(apiKey: string): string {
  return `${GEMINI_LIVE_URL}?key=${encodeURIComponent(apiKey)}`;
}

export function createGeminiLive(opts: GeminiLiveOptions): LiveModel {
  return new GeminiLive(opts);
}

interface PendingCallBatch {
  /** call id → output (undefined until answered) */
  outputs: Map<string, { name: string; output?: string }>;
}

class GeminiLive implements LiveModel {
  readonly label: string;
  readonly audioIn = true;
  readonly inputRate = GEMINI_INPUT_RATE;
  readonly vision = true;

  private ws: WebSocketLike | null = null;
  private ev: LiveModelEvents | null = null;
  private cfg: LiveModelConfig | null = null;
  private closedByUs = false;
  private ready = false;
  private lastSent = 0;
  private keepAlive: ReturnType<typeof setInterval> | null = null;

  /** The model is mid-turn (between its first output and turnComplete). */
  private generating = false;
  /** cancel() was called: drop this turn's output until turnComplete. */
  private muted = false;
  /** Screen context held back while the model is (about to be) answering. */
  private heldContext: string[] = [];
  private holdUntil = 0;
  private turnText = "";
  /** What the user said, finalized a piece at a time (inputTranscription). */
  private userText = "";
  /** The guess at the piece they're still saying (interimInputTranscription), shown, never kept. */
  private userInterim = "";
  /** Each toolCall message's calls, answered together in one toolResponse. */
  private batches: PendingCallBatch[] = [];
  private speechSignalled = false;

  /** Latest resumable session handle, for reconnecting after GoAway. */
  private resumeHandle: string | null = null;
  private resuming = false;
  /** The old socket closed while a resume was in flight. */
  private closedDuringResume: { code?: number; reason?: string } | null = null;

  constructor(private readonly opts: GeminiLiveOptions) {
    this.label = `Gemini Live · ${opts.model.replace(/^models\//, "")}`;
  }

  async connect(cfg: LiveModelConfig, ev: LiveModelEvents): Promise<void> {
    this.cfg = cfg;
    this.ev = ev;
    this.ws = await this.open(null);
    this.ready = true;
    this.lastSent = Date.now();
    this.keepAlive = setInterval(() => this.tickKeepAlive(), KEEPALIVE_CHECK_MS);
  }

  /** Open a socket, send setup, resolve once setupComplete arrives. */
  private open(handle: string | null): Promise<WebSocketLike> {
    const factory = this.opts.socketFactory ?? browserSocket;
    return new Promise<WebSocketLike>((resolve, reject) => {
      let settled = false;
      let ws: WebSocketLike;
      const finish = (err?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) {
          ws.onclose = null;
          try {
            ws.close();
          } catch {
            /* already closed */
          }
          reject(new Error(err));
        } else resolve(ws);
      };
      const timer = setTimeout(() => finish("Gemini Live didn't start the session within 10 seconds."), CONNECT_TIMEOUT_MS);
      try {
        ws = factory(geminiSocketUrl(this.opts.apiKey));
      } catch (e) {
        clearTimeout(timer);
        reject(new Error(plain(e instanceof Error ? e.message : "", "Couldn't open a connection to Gemini.")));
        return;
      }
      const frames = new FrameQueue(
        (m) => {
          if (!settled) {
            if ("setupComplete" in m) finish();
            return;
          }
          if (ws === this.ws) this.onServerMessage(m);
        },
        () => {},
      );
      ws.onopen = () => ws.send(JSON.stringify(this.setupMessage(handle)));
      ws.onmessage = (e) => frames.push(e.data);
      ws.onerror = () => {
        /* the close event carries the outcome */
      };
      ws.onclose = (e) => {
        if (!settled) {
          finish(this.closedByUs ? "Stopped before the Gemini session started." : explainGeminiClose(e.code, e.reason));
          return;
        }
        if (ws !== this.ws) return; // an old socket we've already replaced
        this.onSocketClosed(e.code, e.reason);
      };
    });
  }

  setupMessage(handle: string | null): Json {
    const cfg = this.cfg!;
    const model = this.opts.model.replace(/^models\//, "");
    const blocking = geminiAllowsBlocking(model);
    const generationConfig: Json = { responseModalities: ["AUDIO"] };
    if (cfg.voice) generationConfig.speechConfig = { voiceConfig: { prebuiltVoiceConfig: { voiceName: cfg.voice } } };
    const setup: Json = {
      model: `models/${model}`,
      generationConfig,
      systemInstruction: { parts: [{ text: cfg.instructions }] },
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      contextWindowCompression: { slidingWindow: {} },
      sessionResumption: handle ? { handle } : {},
    };
    if (cfg.tools.length) {
      setup.tools = [
        {
          functionDeclarations: cfg.tools.map((t) => ({
            name: t.name,
            description: t.description,
            parametersJsonSchema: t.parameters,
            ...(blocking ? { behavior: "BLOCKING" } : {}),
          })),
        },
      ];
    }
    return { setup };
  }

  // ------------------------------------------------------------ client → server

  sendText(text: string): void {
    if (!text.trim()) return;
    // Held context goes first, in the same message, so the order is kept. A
    // clientContent interrupts the current turn — which is what a new
    // instruction from the user should do.
    const turns = this.takeHeldContext().map((t) => ({ role: "user", parts: [{ text: t }] }));
    turns.push({ role: "user", parts: [{ text }] });
    this.send({ clientContent: { turns, turnComplete: true } });
    this.holdUntil = Date.now() + REPLY_GRACE_MS;
  }

  addContext(text: string): void {
    if (!text.trim()) return;
    this.heldContext.push(text);
    if (!this.holding()) this.flushHeldContext();
  }

  sendAudio(pcm: Int16Array): void {
    if (!pcm.length) return;
    this.pushAudio(pcm);
    this.holdUntil = Date.now() + REPLY_GRACE_MS; // the user is talking
  }

  endAudio(): void {
    this.send({ realtimeInput: { audioStreamEnd: true } });
    this.holdUntil = Date.now() + REPLY_GRACE_MS;
  }

  private pushAudio(pcm: Int16Array): void {
    this.send({ realtimeInput: { audio: { mimeType: `audio/pcm;rate=${GEMINI_INPUT_RATE}`, data: pcm16ToBase64(pcm) } } });
  }

  sendImage(dataUrl: string): void {
    const img = parseDataUrl(dataUrl);
    if (!img || !/^image\/(jpeg|png)$/i.test(img.mimeType)) return;
    // The realtime video stream: doesn't interrupt the turn, so it reaches a
    // model that is waiting on a look_at_screen result.
    this.send({ realtimeInput: { video: { mimeType: img.mimeType.toLowerCase(), data: img.data } } });
  }

  sendToolResult(callId: string, name: string, output: string): void {
    const batch = this.batches.find((b) => b.outputs.has(callId));
    if (!batch) return;
    const entry = batch.outputs.get(callId)!;
    if (entry.output !== undefined) return;
    entry.output = output;
    if (!entry.name) entry.name = name;
    this.flushBatch(batch);
  }

  cancel(): void {
    if (this.generating) this.muted = true;
    // A BLOCKING call nobody answers leaves the model waiting, so answer them now.
    for (const b of this.batches) {
      for (const e of b.outputs.values()) if (e.output === undefined) e.output = "Cancelled: the user interrupted.";
    }
    for (const b of [...this.batches]) this.flushBatch(b);
  }

  close(): void {
    this.closedByUs = true;
    this.ready = false;
    if (this.keepAlive) clearInterval(this.keepAlive);
    this.keepAlive = null;
    try {
      this.ws?.close();
    } catch {
      /* already closed */
    }
    this.ws = null;
  }

  // ------------------------------------------------------------ server → client

  private onServerMessage(m: Json): void {
    const ev = this.ev;
    if (!ev) return;

    if (str(obj(m.voiceActivity).type) === "ACTIVITY_START") this.signalSpeech();

    const sc = obj(m.serverContent);
    if (m.serverContent) {
      if (sc.interrupted === true) this.signalSpeech();

      // The interim guess fills in while they talk; the final text replaces it
      // when they pause.
      const input = str(obj(sc.inputTranscription).text);
      const interim = str(obj(sc.interimInputTranscription).text);
      if (input) {
        this.userText += input;
        this.userInterim = "";
        ev.onUserTranscript(this.userText.trim(), false);
      } else if (interim) {
        this.userInterim = interim;
        ev.onUserTranscript(`${this.userText}${interim}`.trim(), false);
      }

      const turn = obj(sc.modelTurn);
      for (const p of arr(turn.parts)) {
        const part = obj(p);
        const inline = obj(part.inlineData);
        if (str(inline.data) && /^audio\//i.test(str(inline.mimeType) || "audio/pcm")) {
          this.beginModelOutput();
          if (!this.muted && this.cfg?.audioOut) {
            const pcm = base64ToPcm16(str(inline.data));
            if (pcm.length) ev.onAudio(pcm, rateOf(str(inline.mimeType)));
          }
        } else if (str(part.text) && part.thought !== true) {
          this.beginModelOutput();
          this.emitText(str(part.text));
        }
      }

      const out = str(obj(sc.outputTranscription).text);
      if (out) {
        this.beginModelOutput();
        this.emitText(out);
      }

      if (sc.turnComplete === true) this.onTurnComplete();
    }

    if (m.toolCall) {
      this.beginModelOutput();
      const calls = arr(obj(m.toolCall).functionCalls).map(obj).filter((c) => str(c.id) && str(c.name));
      if (calls.length) {
        const batch: PendingCallBatch = { outputs: new Map() };
        for (const c of calls) batch.outputs.set(str(c.id), { name: str(c.name) });
        this.batches.push(batch);
        if (this.muted) {
          for (const e of batch.outputs.values()) e.output = "Cancelled: the user interrupted.";
          this.flushBatch(batch);
        } else {
          for (const c of calls) ev.onToolCall({ id: str(c.id), name: str(c.name), args: parseArgs(c.args) });
        }
      }
    }

    if (m.toolCallCancellation) {
      const ids = new Set(arr(obj(m.toolCallCancellation).ids).map(str));
      for (const b of this.batches) for (const id of ids) b.outputs.delete(id);
      this.batches = this.batches.filter((b) => b.outputs.size > 0);
      for (const b of [...this.batches]) this.flushBatch(b);
    }

    if (m.usageMetadata) {
      const u = obj(m.usageMetadata);
      const input = Number(u.promptTokenCount) || 0;
      const output = (Number(u.responseTokenCount) || 0) + (Number(u.thoughtsTokenCount) || 0);
      if (input || output) ev.onUsage({ input, output });
    }

    if (m.sessionResumptionUpdate) {
      const r = obj(m.sessionResumptionUpdate);
      if (r.resumable === true && str(r.newHandle)) this.resumeHandle = str(r.newHandle);
    }

    if (m.goAway) void this.resume();
  }

  private beginModelOutput(): void {
    this.holdUntil = 0;
    if (!this.generating) {
      this.generating = true;
      this.speechSignalled = false;
    }
    this.finishUserText();
  }

  private emitText(t: string): void {
    if (this.muted) return;
    this.turnText += t;
    this.ev?.onAssistantText(t);
  }

  private finishUserText(): void {
    const said = (this.userText.trim() || this.userInterim).trim();
    this.userText = "";
    this.userInterim = "";
    if (said) this.ev?.onUserTranscript(said, true);
  }

  private signalSpeech(): void {
    if (this.speechSignalled) return;
    this.speechSignalled = true;
    this.ev?.onSpeechStarted();
  }

  private onTurnComplete(): void {
    const ev = this.ev!;
    this.finishUserText();
    const text = this.turnText;
    this.turnText = "";
    this.generating = false;
    this.muted = false;
    this.speechSignalled = false;
    ev.onAssistantTurnDone(text);
    this.holdUntil = 0;
    if (!this.holding()) this.flushHeldContext();
  }

  private pendingCalls(): boolean {
    return this.batches.length > 0;
  }

  private holding(): boolean {
    return this.generating || this.pendingCalls() || Date.now() < this.holdUntil;
  }

  private flushBatch(batch: PendingCallBatch): void {
    for (const e of batch.outputs.values()) if (e.output === undefined) return;
    this.batches = this.batches.filter((b) => b !== batch);
    const functionResponses = [...batch.outputs].map(([id, e]) => ({
      id,
      name: e.name,
      response: { output: e.output },
    }));
    if (functionResponses.length) this.send({ toolResponse: { functionResponses } });
    if (!this.holding()) this.flushHeldContext();
  }

  private takeHeldContext(): string[] {
    const held = this.heldContext;
    this.heldContext = [];
    return held;
  }

  private flushHeldContext(): void {
    const held = this.takeHeldContext();
    if (!held.length) return;
    this.send({
      clientContent: { turns: [{ role: "user", parts: held.map((text) => ({ text })) }], turnComplete: false },
    });
  }

  private tickKeepAlive(): void {
    if (!this.ready) return;
    if (this.heldContext.length && !this.holding()) this.flushHeldContext(); // a reply that never came
    if (Date.now() - this.lastSent < GEMINI_KEEPALIVE_MS) return;
    // 20 ms of silence: counts as client activity, costs next to nothing.
    this.pushAudio(new Int16Array(GEMINI_INPUT_RATE / 50));
  }

  /** Reconnect into the same session (GoAway, or a dropped connection with a handle). */
  private async resume(): Promise<boolean> {
    if (this.resuming || this.closedByUs || !this.resumeHandle) return false;
    this.resuming = true;
    const old = this.ws;
    try {
      const next = await this.open(this.resumeHandle);
      if (this.closedByUs) {
        next.onclose = null;
        next.close();
        return false;
      }
      this.ws = next;
      this.ready = true;
      if (old) {
        old.onclose = null;
        try {
          old.close();
        } catch {
          /* already closed */
        }
      }
      return true;
    } catch {
      const closed = this.closedDuringResume;
      if (closed) this.finalClose(closed.code, closed.reason);
      return false;
    } finally {
      this.resuming = false;
      this.closedDuringResume = null;
    }
  }

  private onSocketClosed(code: number | undefined, reason: string | undefined): void {
    if (this.closedByUs) return;
    if (this.resuming) {
      // The replacement socket is on its way; if it doesn't make it, this is the reason.
      this.closedDuringResume = { code, reason };
      this.ready = false;
      return;
    }
    if (code === 1006 && this.resumeHandle) {
      this.ready = false;
      this.closedDuringResume = { code, reason };
      void this.resume();
      return;
    }
    this.finalClose(code, reason);
  }

  private finalClose(code: number | undefined, reason: string | undefined): void {
    this.ready = false;
    if (this.keepAlive) clearInterval(this.keepAlive);
    this.keepAlive = null;
    if (!this.closedByUs) this.ev?.onClose(explainGeminiClose(code, reason));
  }

  private send(msg: Json): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== WS_OPEN || !this.ready) return;
    ws.send(JSON.stringify(msg));
    this.lastSent = Date.now();
  }
}

function rateOf(mime: string): number {
  const m = /rate=(\d+)/i.exec(mime);
  return m ? Number(m[1]) : GEMINI_OUTPUT_RATE;
}
