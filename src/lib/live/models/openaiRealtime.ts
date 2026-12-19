/**
 * OpenAI Realtime over WebSocket, as a LiveModel.
 *
 * Protocol (GA, `session.type: "realtime"`), checked against:
 *   https://developers.openai.com/api/docs/guides/realtime-websocket.md
 *   https://developers.openai.com/api/docs/guides/realtime-conversations.md
 *   https://developers.openai.com/api/reference/resources/realtime/client-events.md
 *   https://developers.openai.com/api/reference/resources/realtime/server-events.md
 *
 * Auth: a browser WebSocket can't set an Authorization header, so the key goes
 * in the `openai-insecure-api-key.<key>` subprotocol next to `realtime`. We
 * first mint a short-lived client secret (POST /v1/realtime/client_secrets)
 * and put that there instead; if minting fails (CORS on the web build, an old
 * proxy) we fall back to the user's own key. It's their key on their machine,
 * going only to OpenAI — the docs' warning is about shipping a server's key to
 * strangers' browsers, which isn't the case here.
 *
 * Event names: GA renamed several beta events (response.audio.delta →
 * response.output_audio.delta, response.text.delta → response.output_text.delta,
 * response.audio_transcript.delta → response.output_audio_transcript.delta).
 * Both spellings are accepted on the way in; only the GA shape is sent.
 *
 * Local flavour (createLocalRealtime): llama.cpp's server speaks the same
 * events on /v1/realtime for models that hear and speak, such as LFM3-Omni.
 * Checked against tools/server/README.md and server-realtime.cpp (b13521).
 * What it doesn't do, and what we do instead:
 *   - no key, no subprotocol (a browser fails the handshake if it offers one
 *     the server doesn't pick);
 *   - no server VAD: the mic gate ends the turn (commit + response.create),
 *     and the first audio of a new turn cancels a reply still running;
 *   - no transcript of what the user said in a conversation session;
 *   - only user messages: screen updates go in as a user note marked as such;
 *   - no conversation.item.truncate, no images;
 *   - the output rate comes from session.created (24 kHz for LFM3).
 */
import { fetch as httpFetch } from "@tauri-apps/plugin-http";
import type { LiveModel, LiveModelConfig, LiveModelEvents, LiveToolCall } from "../types";
import {
  browserSocket,
  CONNECT_TIMEOUT_MS,
  FrameQueue,
  parseArgs,
  pcm16ToBase64,
  base64ToPcm16,
  plain,
  WS_OPEN,
  type SocketFactory,
  type WebSocketLike,
} from "./realtimeCommon";

export const OPENAI_REALTIME_RATE = 24_000;

/** Voices the GA Realtime API lists for `audio.output.voice`. marin and cedar are the newest. */
export const OPENAI_VOICES = ["marin", "cedar", "alloy", "ash", "ballad", "coral", "echo", "sage", "shimmer", "verse"];

/** Input transcription model. Runs on committed turns, which server VAD produces. */
export const OPENAI_TRANSCRIBE_MODEL = "gpt-transcribe";

/** If server VAD hasn't ended the turn this long after the mic gate closed, end it ourselves. */
const END_AUDIO_FALLBACK_MS = 1_500;

type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

export interface OpenAIRealtimeOptions {
  apiKey: string;
  model: string;
  /** REST base, e.g. https://api.openai.com/v1. The socket URL is derived from it. */
  baseUrl?: string;
  socketFactory?: SocketFactory;
  /** For minting the client secret. Defaults to the app's HTTP (Tauri on desktop). */
  fetcher?: Fetcher;
  /** Mint a short-lived client secret before connecting (default true). */
  mintSecret?: boolean;
  /** A llama.cpp server's /v1/realtime instead of OpenAI; see the file header. */
  local?: { label: string };
}

/** What a llama.cpp audio model takes natively (LFM3's encoder is 16 kHz), so the server needn't resample. */
export const LOCAL_REALTIME_INPUT_RATE = 16_000;

/** How a screen update is marked when it has to travel as a user message. */
export const LOCAL_SCREEN_NOTE = "[Screen update, not from the user]";

/**
 * The most a local reply may run to. llama.cpp's default is no limit, and it
 * only notices the app hanging up between replies, so a small model that
 * never stops (it happens under the tool-call grammar) would hold the GPU
 * until its context is full. Speech is about 12.5 tokens a second, so this is
 * over a minute of talking.
 */
export const LOCAL_MAX_OUTPUT_TOKENS = 1024;

export interface LocalRealtimeOptions {
  /** The server's REST base, e.g. http://127.0.0.1:1244/v1. */
  baseUrl: string;
  /** The model id from its /v1/models. */
  model: string;
  /** Shown in the UI, e.g. "LFM3-Omni-2B". */
  label: string;
  socketFactory?: SocketFactory;
}

/** A model running on this computer under llama.cpp, that hears and speaks. */
export function createLocalRealtime(o: LocalRealtimeOptions): LiveModel {
  return new OpenAIRealtime({
    apiKey: "",
    model: o.model,
    baseUrl: o.baseUrl,
    mintSecret: false,
    socketFactory: o.socketFactory,
    local: { label: o.label },
  });
}

/** A plain sentence for a llama.cpp realtime `error` event. Null for ones that aren't worth showing. */
export function explainLocalRealtimeError(err: Json): string | null {
  const message = str(err.message);
  // A cancel or commit that raced the end of a turn: nothing went wrong.
  if (/buffer is empty|no active response|nothing to cancel/i.test(message)) return null;
  if (/cannot generate audio/i.test(message)) {
    return "This model can't speak. Turn off Speak replies, or load a model that talks (LFM3-Omni, say).";
  }
  if (/context|n_ctx|too long|exceed/i.test(message)) {
    return "The model on this computer ran out of context. Stop and start again, or load it with a longer context in My Models.";
  }
  return plain(message, "The model on this computer reported an error.");
}

interface ResponseRecord {
  id: string;
  done: boolean;
  status?: string;
  /** call_id → answered? */
  calls: Map<string, boolean>;
  /** Calls whose arguments finished but whose item hasn't — dispatched at done if it completed. */
  stashed: Map<string, { name: string; args: string }>;
  continued: boolean;
}

type Json = Record<string, unknown>;

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const obj = (v: unknown): Json => (v && typeof v === "object" ? (v as Json) : {});

export function realtimeSocketUrl(baseUrl: string, model: string): string {
  const base = baseUrl.replace(/\/+$/, "").replace(/^http(s?):\/\//i, (_m, s: string) => `ws${s}://`);
  return `${base}/realtime?model=${encodeURIComponent(model)}`;
}

/** A plain sentence for an OpenAI Realtime `error` event. Null for ones that aren't worth showing. */
export function explainRealtimeError(err: Json): string | null {
  const code = str(err.code);
  const message = str(err.message);
  if (code === "response_cancel_not_active") return null; // cancel raced the end of a response
  if (code === "conversation_already_has_active_response") return null; // handled by queueing
  if (code === "invalid_api_key" || /api key/i.test(message)) return "OpenAI didn't accept that key.";
  if (code === "model_not_found" || /model .*(not found|does not exist)/i.test(message)) {
    return "This OpenAI key can't use that realtime model.";
  }
  if (code === "insufficient_quota" || /quota/i.test(message)) return "OpenAI says this key is out of credit.";
  if (code === "rate_limit_exceeded") return "OpenAI is rate-limiting this key. Try again in a moment.";
  if (code === "session_expired" || /maximum duration/i.test(message)) {
    return "The OpenAI session reached its 60-minute limit. Start it again to carry on.";
  }
  return plain(message, "OpenAI Realtime reported an error.");
}

export function createOpenAIRealtime(opts: OpenAIRealtimeOptions): LiveModel {
  return new OpenAIRealtime(opts);
}

class OpenAIRealtime implements LiveModel {
  readonly label: string;
  readonly audioIn = true;
  readonly inputRate: number;
  readonly vision: boolean;
  readonly small: boolean;
  private readonly local: boolean;
  /** Sample rate of the reply audio. OpenAI's is fixed; llama.cpp says in session.created. */
  private outRate = OPENAI_REALTIME_RATE;
  /** Local only: audio of a user turn has gone out and the turn isn't committed yet. */
  private userTurn = false;

  private ws: WebSocketLike | null = null;
  private ev: LiveModelEvents | null = null;
  private cfg: LiveModelConfig | null = null;
  private frames: FrameQueue;
  private closedByUs = false;
  private ready = false;
  /** Setup-phase interceptor: returns true when it consumed the event. */
  private pendingSetup: ((m: Json) => boolean) | null = null;

  /** Responses by id; `current` is the one created and not yet done. */
  private responses = new Map<string, ResponseRecord>();
  private current: ResponseRecord | null = null;
  /** A response.create was sent and its response.created hasn't arrived. */
  private createSent = false;
  /** Something needs a response once the in-flight one finishes. */
  private wantResponse = false;
  /** call_id → owning response id, for every dispatched call. */
  private callOwner = new Map<string, string>();
  /** Assistant text since the last onAssistantTurnDone. */
  private turnText = "";
  /** User transcript so far, per input item. */
  private userText = new Map<string, string>();
  /** Server VAD saw speech start and hasn't seen it stop. */
  private userSpeaking = false;
  /**
   * The reply audio being played. Over a WebSocket the server can't know how
   * much of it the user heard, so an interruption cuts the item back to that
   * (conversation.item.truncate); otherwise the model remembers saying words
   * nobody heard.
   */
  private playing: { itemId: string; part: number; receivedMs: number; startedAt: number } | null = null;
  private endAudioTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly opts: OpenAIRealtimeOptions) {
    this.local = !!opts.local;
    this.label = opts.local ? `On this computer · ${opts.local.label}` : `OpenAI Realtime · ${opts.model}`;
    this.inputRate = this.local ? LOCAL_REALTIME_INPUT_RATE : OPENAI_REALTIME_RATE;
    this.vision = !this.local;
    this.small = !!this.local;
    this.frames = new FrameQueue(
      (m) => this.onServerEvent(m),
      () => {},
    );
  }

  async connect(cfg: LiveModelConfig, ev: LiveModelEvents): Promise<void> {
    this.cfg = cfg;
    this.ev = ev;
    const base = this.opts.baseUrl || "https://api.openai.com/v1";
    const token = this.local || this.opts.mintSecret === false ? null : await this.mint(base);
    const secret = token ?? this.opts.apiKey;
    const factory = this.opts.socketFactory ?? browserSocket;
    const local = this.local;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let triedWithoutTranscription = false;
      const finish = (err?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.pendingSetup = null;
        if (err) {
          this.closedByUs = true;
          try {
            ws.close();
          } catch {
            /* already closed */
          }
          reject(new Error(err));
        } else {
          this.ready = true;
          resolve();
        }
      };
      const timer = setTimeout(
        () =>
          finish(
            local
              ? "The model on this computer didn't start the session within 10 seconds. If it's still loading, wait a moment and start again."
              : "OpenAI Realtime didn't start the session within 10 seconds.",
          ),
        CONNECT_TIMEOUT_MS,
      );

      let ws: WebSocketLike;
      try {
        ws = local
          ? factory(realtimeSocketUrl(base, this.opts.model))
          : factory(realtimeSocketUrl(base, this.opts.model), ["realtime", `openai-insecure-api-key.${secret}`]);
      } catch (e) {
        clearTimeout(timer);
        const fallback = local ? "Couldn't connect to the model on this computer." : "Couldn't open a connection to OpenAI.";
        reject(new Error(plain(e instanceof Error ? e.message : "", fallback)));
        return;
      }
      this.ws = ws;

      // Setup handshake: session.update → session.updated (or error).
      this.pendingSetup = (m) => {
        const type = str(m.type);
        if (type === "session.updated") {
          finish();
          return true;
        }
        if (type === "error") {
          const err = obj(m.error);
          if (local) {
            finish(
              plain(str(err.message), "The model on this computer rejected the session settings.") +
                (/template|realtime turn/i.test(str(err.message)) ? " It may not be a model that holds voice conversations." : ""),
            );
            return true;
          }
          const about = `${str(err.param)} ${str(err.message)}`;
          if (!triedWithoutTranscription && /transcri/i.test(about)) {
            // The transcription model isn't available to this key — run without user transcripts.
            triedWithoutTranscription = true;
            this.send(this.sessionUpdate(false));
            return true;
          }
          finish(explainRealtimeError(err) ?? "OpenAI Realtime rejected the session settings.");
          return true;
        }
        return false;
      };

      ws.onopen = () => this.send(this.sessionUpdate(true));
      ws.onmessage = (e) => this.frames.push(e.data);
      ws.onerror = () => {
        /* the close event that follows carries the outcome */
      };
      ws.onclose = (e) => {
        this.clearEndAudioTimer();
        if (!settled) {
          finish(
            this.closedByUs
              ? local
                ? "Stopped before the session started."
                : "Stopped before the OpenAI session started."
              : local
              ? "Couldn't reach the model on this computer. Load it in My Models, then start again."
              : e.code === 1006 || !e.reason
              ? "OpenAI closed the connection before the session started. Check the key has access to realtime models."
              : plain(e.reason, "OpenAI closed the connection."),
          );
          return;
        }
        this.ready = false;
        if (!this.closedByUs) {
          this.ev?.onClose(
            local ? "Lost the connection to the model on this computer. Was it ejected?" : closeReason(e.code, e.reason),
          );
        }
      };
    });
  }

  private async mint(base: string): Promise<string | null> {
    const doFetch: Fetcher = this.opts.fetcher ?? ((url, init) => httpFetch(url, init));
    try {
      const r = await doFetch(`${base.replace(/\/+$/, "")}/realtime/client_secrets`, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.opts.apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ session: { type: "realtime", model: this.opts.model } }),
      });
      if (!r.ok) return null;
      const j = obj(await r.json());
      return str(j.value) || str(obj(j.client_secret).value) || null;
    } catch {
      return null;
    }
  }

  private sessionUpdate(withTranscription: boolean): Json {
    const cfg = this.cfg!;
    const tools = cfg.tools.map((t) => ({
      type: "function",
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    }));
    if (this.local) {
      // No turn_detection (the mic gate ends turns), no transcription model,
      // no voice (the model has the one it was trained with). Speech comes with
      // its text interleaved, so the conversation shows what it said.
      return {
        type: "session.update",
        session: {
          type: "realtime",
          instructions: cfg.instructions,
          output_modalities: cfg.audioOut ? ["text", "audio"] : ["text"],
          audio: { input: { format: { type: "audio/pcm", rate: this.inputRate } } },
          max_output_tokens: LOCAL_MAX_OUTPUT_TOKENS,
          tools,
          tool_choice: "auto",
        },
      };
    }
    const input: Json = {
      format: { type: "audio/pcm", rate: OPENAI_REALTIME_RATE },
      turn_detection: {
        type: "server_vad",
        threshold: 0.5,
        prefix_padding_ms: 300,
        silence_duration_ms: 500,
        create_response: true,
        interrupt_response: true,
      },
    };
    if (withTranscription) input.transcription = { model: OPENAI_TRANSCRIBE_MODEL };
    const output: Json = { format: { type: "audio/pcm", rate: OPENAI_REALTIME_RATE } };
    if (cfg.audioOut && cfg.voice) output.voice = cfg.voice;
    return {
      type: "session.update",
      session: {
        type: "realtime",
        instructions: cfg.instructions,
        output_modalities: [cfg.audioOut ? "audio" : "text"],
        audio: { input, output },
        tools,
        tool_choice: "auto",
      },
    };
  }

  // ------------------------------------------------------------ client → server

  sendText(text: string): void {
    if (!text.trim()) return;
    if (this.current && !this.current.done) this.send({ type: "response.cancel" });
    this.truncateUnheard();
    this.send({
      type: "conversation.item.create",
      item: { type: "message", role: "user", content: [{ type: "input_text", text }] },
    });
    this.requestResponse();
  }

  addContext(text: string): void {
    if (!text.trim()) return;
    // A system item mid-conversation: the model reads it on its next turn and
    // doesn't treat it as something the user said. No response.create.
    // llama.cpp takes only user messages, so there it's a user note that says
    // where it came from; the instructions already say screen text isn't the user.
    this.send({
      type: "conversation.item.create",
      item: this.local
        ? { type: "message", role: "user", content: [{ type: "input_text", text: `${LOCAL_SCREEN_NOTE}\n${text}` }] }
        : { type: "message", role: "system", content: [{ type: "input_text", text }] },
    });
  }

  sendAudio(pcm: Int16Array): void {
    if (!pcm.length) return;
    if (this.local && !this.userTurn) {
      this.userTurn = true;
      // No server VAD to cut the reply short: the user talking is the cue. The
      // audio that follows waits on the server until the reply has stopped.
      if (this.current && !this.current.done) this.send({ type: "response.cancel" });
    }
    this.send({ type: "input_audio_buffer.append", audio: pcm16ToBase64(pcm) });
  }

  /**
   * Server VAD ends the turn on the trailing silence the mic gate sends. If it
   * still thinks the user is talking a moment later (the gate closed on audio
   * the server heard as speech), commit the buffer and ask for the reply.
   *
   * Locally there's no server VAD: the gate closing is the end of the turn.
   */
  endAudio(): void {
    this.clearEndAudioTimer();
    if (this.local) {
      if (!this.userTurn) return;
      this.userTurn = false;
      this.send({ type: "input_audio_buffer.commit" });
      // Covers anything that wanted a reply while the user was talking, too.
      this.wantResponse = false;
      this.requestResponse();
      return;
    }
    this.endAudioTimer = setTimeout(() => {
      this.endAudioTimer = null;
      if (!this.userSpeaking) return;
      this.userSpeaking = false;
      this.send({ type: "input_audio_buffer.commit" });
      this.requestResponse();
    }, END_AUDIO_FALLBACK_MS);
  }

  sendImage(dataUrl: string): void {
    if (!this.vision) return; // llama.cpp's realtime items carry text only
    if (!/^data:image\/(png|jpe?g);base64,/i.test(dataUrl)) return; // PNG and JPEG only
    this.send({
      type: "conversation.item.create",
      item: { type: "message", role: "user", content: [{ type: "input_image", image_url: dataUrl }] },
    });
  }

  sendToolResult(callId: string, _name: string, output: string): void {
    const ownerId = this.callOwner.get(callId);
    const owner = ownerId ? this.responses.get(ownerId) : undefined;
    if (!owner || owner.calls.get(callId) !== false) return; // unknown or already answered
    owner.calls.set(callId, true);
    this.send({ type: "conversation.item.create", item: { type: "function_call_output", call_id: callId, output } });
    this.maybeContinue(owner);
  }

  cancel(): void {
    this.wantResponse = false;
    for (const r of this.responses.values()) r.continued = true; // no automatic follow-ups
    if (this.current && !this.current.done) this.send({ type: "response.cancel" });
    this.truncateUnheard();
  }

  /** Cut the reply being played back to what has had time to play. */
  private truncateUnheard(): void {
    const a = this.playing;
    this.playing = null;
    if (!a?.itemId || this.local) return; // llama.cpp has no truncate: it remembers the whole reply
    // Playback starts as the first chunk arrives and can't outrun what arrived.
    const heard = Math.max(0, Math.floor(Math.min(a.receivedMs, Date.now() - a.startedAt)));
    if (a.receivedMs - heard < 50) return; // it all played
    this.send({ type: "conversation.item.truncate", item_id: a.itemId, content_index: a.part, audio_end_ms: heard });
  }

  close(): void {
    this.closedByUs = true;
    this.ready = false;
    this.clearEndAudioTimer();
    try {
      this.ws?.close();
    } catch {
      /* already closed */
    }
    this.ws = null;
  }

  // ------------------------------------------------------------ server → client

  private onServerEvent(m: Json): void {
    if (this.pendingSetup?.(m)) return;
    const ev = this.ev;
    if (!ev) return;
    switch (str(m.type)) {
      case "session.created":
      case "session.updated": {
        const rate = obj(obj(obj(obj(m.session).audio).output).format).rate;
        if (typeof rate === "number" && rate >= 8000 && rate <= 192_000) this.outRate = rate;
        return;
      }
      case "error": {
        const msg = this.local ? explainLocalRealtimeError(obj(m.error)) : explainRealtimeError(obj(m.error));
        if (msg) ev.onError(msg);
        return;
      }
      case "response.created": {
        const id = str(obj(m.response).id) || `resp_${this.responses.size}`;
        const rec: ResponseRecord = {
          id,
          done: false,
          calls: new Map(),
          stashed: new Map(),
          continued: false,
        };
        this.responses.set(id, rec);
        this.current = rec;
        this.createSent = false;
        return;
      }
      case "response.output_text.delta":
      case "response.text.delta":
      case "response.output_audio_transcript.delta":
      case "response.audio_transcript.delta": {
        const d = str(m.delta);
        if (d) {
          this.turnText += d;
          ev.onAssistantText(d);
        }
        return;
      }
      case "response.output_audio.delta":
      case "response.audio.delta": {
        if (!this.cfg?.audioOut) return;
        const pcm = base64ToPcm16(str(m.delta));
        if (!pcm.length) return;
        const itemId = str(m.item_id);
        if (!this.playing || this.playing.itemId !== itemId) {
          const part = typeof m.content_index === "number" ? m.content_index : 0;
          this.playing = { itemId, part, receivedMs: 0, startedAt: Date.now() };
        }
        this.playing.receivedMs += (pcm.length / this.outRate) * 1000;
        ev.onAudio(pcm, this.outRate);
        return;
      }
      case "response.function_call_arguments.done": {
        // Also sent for interrupted responses, so hold it until the item (or the
        // response) says it completed.
        const rec = this.recordFor(str(m.response_id));
        const callId = str(m.call_id);
        if (rec && callId && !rec.calls.has(callId)) {
          rec.stashed.set(callId, { name: str(m.name), args: str(m.arguments) });
        }
        return;
      }
      case "response.output_item.done": {
        const item = obj(m.item);
        if (str(item.type) !== "function_call") return;
        if (str(item.status) && str(item.status) !== "completed") return;
        const rec = this.recordFor(str(m.response_id));
        if (rec) this.dispatchCall(rec, str(item.call_id), str(item.name), item.arguments);
        return;
      }
      case "response.done":
        this.onResponseDone(obj(m.response));
        return;
      case "input_audio_buffer.speech_started":
        this.userSpeaking = true;
        // The server cancels the reply itself; what was heard is ours to say.
        this.truncateUnheard();
        ev.onSpeechStarted();
        return;
      case "input_audio_buffer.speech_stopped":
      case "input_audio_buffer.committed":
        this.userSpeaking = false;
        this.clearEndAudioTimer();
        return;
      case "conversation.item.input_audio_transcription.delta": {
        const id = str(m.item_id);
        const text = (this.userText.get(id) ?? "") + str(m.delta);
        this.userText.set(id, text);
        if (text.trim()) ev.onUserTranscript(text, false);
        return;
      }
      case "conversation.item.input_audio_transcription.completed": {
        const id = str(m.item_id);
        this.userText.delete(id);
        const text = str(m.transcript).trim();
        if (text) ev.onUserTranscript(text, true);
        return;
      }
      default:
        return;
    }
  }

  private recordFor(responseId: string): ResponseRecord | null {
    return (responseId && this.responses.get(responseId)) || this.current;
  }

  private dispatchCall(rec: ResponseRecord, callId: string, name: string, rawArgs: unknown): void {
    if (!callId || !name || rec.calls.has(callId)) return;
    rec.calls.set(callId, false);
    rec.stashed.delete(callId);
    this.callOwner.set(callId, rec.id);
    const call: LiveToolCall = { id: callId, name, args: parseArgs(rawArgs) };
    this.ev?.onToolCall(call);
  }

  private onResponseDone(resp: Json): void {
    const ev = this.ev!;
    const id = str(resp.id);
    const rec = (id && this.responses.get(id)) || this.current;
    const status = str(resp.status) || "completed";

    if (rec) {
      if (status === "completed") {
        // Calls whose item event never arrived: take them from the stash, then from the output list.
        for (const [callId, c] of rec.stashed) this.dispatchCall(rec, callId, c.name, c.args);
        for (const it of Array.isArray(resp.output) ? resp.output : []) {
          const item = obj(it);
          if (str(item.type) === "function_call" && (!str(item.status) || str(item.status) === "completed")) {
            this.dispatchCall(rec, str(item.call_id), str(item.name), item.arguments);
          }
        }
      }
      rec.stashed.clear();
      rec.done = true;
      rec.status = status;
      if (status !== "completed") rec.continued = true; // cancelled/failed: don't carry on by ourselves
    }
    if (this.current === rec) this.current = null;
    this.createSent = false;

    const usage = obj(resp.usage);
    if (typeof usage.input_tokens === "number" || typeof usage.output_tokens === "number") {
      ev.onUsage({ input: Number(usage.input_tokens) || 0, output: Number(usage.output_tokens) || 0 });
    }
    if (status === "failed") {
      const err = obj(obj(resp.status_details).error);
      ev.onError(
        plain(str(err.message), this.local ? "The model on this computer couldn't finish that reply." : "OpenAI couldn't finish that reply."),
      );
    }
    // Only LOCAL_MAX_OUTPUT_TOKENS does this: the model went on and on.
    if (status === "incomplete" && this.local) {
      ev.onError("The model on this computer kept going without finishing, so its reply was cut off.");
    }

    // A reply that only called tools isn't the end of the turn — the model
    // carries on once the results are in.
    if (!rec || rec.calls.size === 0 || status !== "completed") {
      const text = this.turnText;
      this.turnText = "";
      ev.onAssistantTurnDone(text);
    }

    // One response.create covers both a finished tool round and anything that
    // asked for a reply while this response was running.
    const carryOn = rec ? this.readyToContinue(rec) : false;
    if (carryOn) rec!.continued = true;
    if (carryOn || this.wantResponse) {
      this.wantResponse = false;
      this.requestResponse();
    }
  }

  private readyToContinue(rec: ResponseRecord): boolean {
    if (!rec.done || rec.continued || rec.calls.size === 0) return false;
    for (const answered of rec.calls.values()) if (!answered) return false;
    return true;
  }

  /** Once a response is done and every call it made is answered, ask for the next one — once. */
  private maybeContinue(rec: ResponseRecord): void {
    if (!this.readyToContinue(rec)) return;
    rec.continued = true;
    this.requestResponse();
  }

  private requestResponse(): void {
    // Locally, response.create ends the user's turn: while they're still
    // talking, hold it for the end of what they say.
    if ((this.current && !this.current.done) || this.createSent || (this.local && this.userTurn)) {
      this.wantResponse = true;
      return;
    }
    this.createSent = true;
    this.send({ type: "response.create" });
  }

  private clearEndAudioTimer(): void {
    if (this.endAudioTimer) clearTimeout(this.endAudioTimer);
    this.endAudioTimer = null;
  }

  private send(msg: Json): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== WS_OPEN) return;
    if (!this.ready && msg.type !== "session.update") return; // nothing before the session is set up
    ws.send(JSON.stringify(msg));
  }
}

function closeReason(code?: number, reason?: string): string {
  if (reason && reason.trim()) return plain(reason, "OpenAI closed the session.");
  if (code === 1006) return "Lost the connection to OpenAI.";
  return "OpenAI closed the session.";
}
