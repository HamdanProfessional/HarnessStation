/**
 * Live mode's realtime adapters (OpenAI Realtime, Gemini Live) driven over a
 * fake socket — what goes out on the wire for each LiveModel call, and what
 * each server event turns into — plus the audio pipeline's pure parts.
 * No network, no Web Audio.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LiveModel, LiveModelConfig, LiveModelEvents, LiveToolCall, LiveUsage } from "../src/lib/live/types";
import type { SocketFactory, WebSocketLike } from "../src/lib/live/models/realtimeCommon";
import {
  base64ToBytes,
  base64ToPcm16,
  bytesToBase64,
  FrameQueue,
  parseDataUrl,
  pcm16ToBase64,
} from "../src/lib/live/models/realtimeCommon";
import {
  createLocalRealtime,
  createOpenAIRealtime,
  explainLocalRealtimeError,
  explainRealtimeError,
  LOCAL_SCREEN_NOTE,
  realtimeSocketUrl,
} from "../src/lib/live/models/openaiRealtime";
import { createGeminiLive, explainGeminiClose, GEMINI_LIVE_URL } from "../src/lib/live/models/geminiLive";
import { DEFAULT_REALTIME_MODEL, findLocalRealtime, listRealtimeModels, localModelLabel } from "../src/lib/live/models/discover";
import {
  Chunker,
  createPlayer,
  floatToPcm16,
  MicPipeline,
  pcm16ToFloat,
  Resampler,
  rms,
  SpeechGate,
  type PlayerContext,
} from "../src/lib/live/audio";

// ---------------------------------------------------------------- fakes

type Sent = Record<string, any>;

class FakeSocket implements WebSocketLike {
  readyState = 0;
  sent: Sent[] = [];
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null = null;
  constructor(
    readonly url: string,
    readonly protocols?: string[],
  ) {}
  send(d: string) {
    this.sent.push(JSON.parse(d));
  }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code: 1000 });
  }
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  recv(m: unknown) {
    this.onmessage?.({ data: typeof m === "string" ? m : JSON.stringify(m) });
  }
  drop(code: number, reason = "") {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
  types() {
    return this.sent.map((m) => m.type ?? Object.keys(m)[0]);
  }
}

function sockets() {
  const list: FakeSocket[] = [];
  const factory: SocketFactory = (url, protocols) => {
    const s = new FakeSocket(url, protocols);
    list.push(s);
    return s;
  };
  return { list, factory };
}

function recorder() {
  const log = {
    user: [] as [string, boolean][],
    text: [] as string[],
    done: [] as string[],
    audio: [] as [Int16Array, number][],
    calls: [] as LiveToolCall[],
    speech: 0,
    usage: [] as LiveUsage[],
    errors: [] as string[],
    closed: [] as (string | undefined)[],
  };
  const ev: LiveModelEvents = {
    onUserTranscript: (t, f) => log.user.push([t, f]),
    onAssistantText: (d) => log.text.push(d),
    onAssistantTurnDone: (t) => log.done.push(t),
    onAudio: (pcm, rate) => log.audio.push([pcm, rate]),
    onToolCall: (c) => log.calls.push(c),
    onSpeechStarted: () => log.speech++,
    onUsage: (u) => log.usage.push(u),
    onError: (m) => log.errors.push(m),
    onClose: (r) => log.closed.push(r),
  };
  return { log, ev };
}

const TOOLS = [
  {
    name: "click",
    description: "Click an element by ref.",
    parameters: { type: "object", properties: { ref: { type: "string" } }, required: ["ref"] },
  },
];

const CFG: LiveModelConfig = { instructions: "You drive the screen.", tools: TOOLS, audioOut: true, voice: "marin" };

const flush = () => new Promise<void>((r) => setTimeout(r, 0));

const open: LiveModel[] = [];
afterEach(() => {
  for (const m of open.splice(0)) m.close();
  vi.useRealTimers();
});

// ---------------------------------------------------------------- OpenAI

async function openai(cfg: LiveModelConfig = CFG, extra: Record<string, unknown> = {}) {
  const { list, factory } = sockets();
  const fetcher = vi.fn(async (_url: string, _init: RequestInit) =>
    new Response(JSON.stringify({ value: "ek_short", expires_at: 1 }), { status: 200 }),
  );
  const model = createOpenAIRealtime({ apiKey: "sk-user", model: "gpt-realtime-2.1", socketFactory: factory, fetcher, ...extra });
  open.push(model);
  const { log, ev } = recorder();
  const connecting = model.connect(cfg, ev);
  await vi.waitFor(() => expect(list.length).toBe(1));
  const ws = list[0];
  ws.open();
  const setup = ws.sent[0];
  ws.recv({ type: "session.created", session: { id: "sess_1" } });
  ws.recv({ type: "session.updated", session: {} });
  await connecting;
  ws.sent.length = 0;
  return { model, ws, log, fetcher, setup };
}

describe("OpenAI Realtime", () => {
  it("mints a client secret, then connects with it in the subprotocol", async () => {
    const { ws, fetcher } = await openai();
    const [url, init] = fetcher.mock.calls[0];
    expect(url).toBe("https://api.openai.com/v1/realtime/client_secrets");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer sk-user");
    expect(JSON.parse(init.body as string)).toEqual({ session: { type: "realtime", model: "gpt-realtime-2.1" } });
    expect(ws.url).toBe("wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1");
    expect(ws.protocols).toEqual(["realtime", "openai-insecure-api-key.ek_short"]);
  });

  it("falls back to the user's key when minting fails", async () => {
    const { list, factory } = sockets();
    const model = createOpenAIRealtime({
      apiKey: "sk-user",
      model: "gpt-realtime-2.1",
      socketFactory: factory,
      fetcher: async () => {
        throw new TypeError("Failed to fetch");
      },
    });
    open.push(model);
    const connecting = model.connect(CFG, recorder().ev);
    await vi.waitFor(() => expect(list.length).toBe(1));
    expect(list[0].protocols).toEqual(["realtime", "openai-insecure-api-key.sk-user"]);
    model.close(); // stopping mid-connect rejects plainly
    await expect(connecting).rejects.toThrow("Stopped before the OpenAI session started.");
  });

  it("derives the socket URL from a custom base", () => {
    expect(realtimeSocketUrl("http://localhost:9000/v1/", "m x")).toBe("ws://localhost:9000/v1/realtime?model=m%20x");
  });

  it("configures the session: instructions, tools, audio, server VAD, transcription", async () => {
    const { setup } = await openai();
    expect(setup).toEqual({
      type: "session.update",
      session: {
        type: "realtime",
        instructions: "You drive the screen.",
        output_modalities: ["audio"],
        audio: {
          input: {
            format: { type: "audio/pcm", rate: 24000 },
            turn_detection: {
              type: "server_vad",
              threshold: 0.5,
              prefix_padding_ms: 300,
              silence_duration_ms: 500,
              create_response: true,
              interrupt_response: true,
            },
            transcription: { model: "gpt-transcribe" },
          },
          output: { format: { type: "audio/pcm", rate: 24000 }, voice: "marin" },
        },
        tools: [{ type: "function", ...TOOLS[0] }],
        tool_choice: "auto",
      },
    });
  });

  it("answers in text when audio is off", async () => {
    const { setup, ws, log } = await openai({ ...CFG, audioOut: false });
    expect(setup.session.output_modalities).toEqual(["text"]);
    expect(setup.session.audio.output.voice).toBeUndefined();
    ws.recv({ type: "response.created", response: { id: "r1" } });
    ws.recv({ type: "response.output_text.delta", response_id: "r1", delta: "Hel" });
    ws.recv({ type: "response.text.delta", response_id: "r1", delta: "lo" }); // beta name
    ws.recv({ type: "response.output_audio.delta", response_id: "r1", delta: pcm16ToBase64(new Int16Array([1])) });
    ws.recv({ type: "response.done", response: { id: "r1", status: "completed", output: [] } });
    expect(log.text).toEqual(["Hel", "lo"]);
    expect(log.done).toEqual(["Hello"]);
    expect(log.audio).toEqual([]); // audio off: never played
  });

  it("retries without transcription when the key can't use the transcription model", async () => {
    const { list, factory } = sockets();
    const model = createOpenAIRealtime({ apiKey: "k", model: "gpt-realtime-2.1", socketFactory: factory, mintSecret: false });
    open.push(model);
    const p = model.connect(CFG, recorder().ev);
    const ws = list[0];
    ws.open();
    ws.recv({ type: "error", error: { type: "invalid_request_error", param: "session.audio.input.transcription.model", message: "bad" } });
    expect(ws.sent).toHaveLength(2);
    expect(ws.sent[1].session.audio.input.transcription).toBeUndefined();
    ws.recv({ type: "session.updated", session: {} });
    await expect(p).resolves.toBeUndefined();
  });

  it("a typed instruction is a user item plus a response", async () => {
    const { model, ws } = await openai();
    model.sendText("open the settings");
    expect(ws.sent).toEqual([
      {
        type: "conversation.item.create",
        item: { type: "message", role: "user", content: [{ type: "input_text", text: "open the settings" }] },
      },
      { type: "response.create" },
    ]);
  });

  it("screen context is a silent system item — no response", async () => {
    const { model, ws } = await openai();
    model.addContext("+ [e4] dialog \"Saved\"");
    expect(ws.sent).toEqual([
      {
        type: "conversation.item.create",
        item: { type: "message", role: "system", content: [{ type: "input_text", text: "+ [e4] dialog \"Saved\"" }] },
      },
    ]);
  });

  it("an instruction mid-reply cancels it and waits for it to end before asking again", async () => {
    const { model, ws } = await openai();
    ws.recv({ type: "response.created", response: { id: "r1" } });
    model.sendText("no, the other one");
    expect(ws.types()).toEqual(["response.cancel", "conversation.item.create"]);
    ws.recv({ type: "response.done", response: { id: "r1", status: "cancelled", output: [] } });
    expect(ws.types()).toEqual(["response.cancel", "conversation.item.create", "response.create"]);
  });

  it("streams audio as base64 little-endian PCM16", async () => {
    const { model, ws } = await openai();
    const pcm = new Int16Array([0, 1, -1, 32767, -32768, 258]);
    model.sendAudio(pcm);
    expect(ws.sent[0].type).toBe("input_audio_buffer.append");
    expect([...base64ToBytes(ws.sent[0].audio)]).toEqual([0, 0, 1, 0, 255, 255, 255, 127, 0, 128, 2, 1]);
    expect(model.inputRate).toBe(24000);
  });

  it("images go in as input_image; anything but PNG/JPEG is dropped", async () => {
    const { model, ws } = await openai();
    model.sendImage("data:image/jpeg;base64,AAAA");
    model.sendImage("data:image/gif;base64,AAAA");
    expect(ws.sent).toEqual([
      {
        type: "conversation.item.create",
        item: { type: "message", role: "user", content: [{ type: "input_image", image_url: "data:image/jpeg;base64,AAAA" }] },
      },
    ]);
  });

  it("tool calls: dispatched once, answered, then exactly one continuation", async () => {
    const { model, ws, log } = await openai();
    ws.recv({ type: "response.created", response: { id: "r1" } });
    ws.recv({ type: "response.output_audio_transcript.delta", response_id: "r1", delta: "Clicking it." });
    ws.recv({
      type: "response.function_call_arguments.done",
      response_id: "r1",
      call_id: "c1",
      name: "click",
      arguments: '{"ref":"e7"}',
    });
    ws.recv({
      type: "response.output_item.done",
      response_id: "r1",
      item: { type: "function_call", status: "completed", call_id: "c1", name: "click", arguments: '{"ref":"e7"}' },
    });
    ws.recv({
      type: "response.output_item.done",
      response_id: "r1",
      item: { type: "function_call", status: "completed", call_id: "c2", name: "click", arguments: "not json" },
    });
    expect(log.calls).toEqual([
      { id: "c1", name: "click", args: { ref: "e7" } },
      { id: "c2", name: "click", args: {} },
    ]);

    model.sendToolResult("c1", "click", "~ [e7] checkbox \"Dark\" checked");
    expect(ws.types()).toEqual(["conversation.item.create"]); // response not done yet
    ws.recv({
      type: "response.done",
      response: { id: "r1", status: "completed", output: [], usage: { input_tokens: 120, output_tokens: 30 } },
    });
    expect(log.usage).toEqual([{ input: 120, output: 30 }]);
    expect(log.done).toEqual([]); // called tools: the turn isn't over
    expect(ws.types()).toEqual(["conversation.item.create"]); // c2 still unanswered

    model.sendToolResult("c2", "click", "ok");
    model.sendToolResult("c2", "click", "again"); // duplicate: ignored
    expect(ws.sent.slice(1)).toEqual([
      { type: "conversation.item.create", item: { type: "function_call_output", call_id: "c2", output: "ok" } },
      { type: "response.create" },
    ]);

    // The follow-up response ends the turn with everything said in it.
    ws.recv({ type: "response.created", response: { id: "r2" } });
    ws.recv({ type: "response.output_audio_transcript.delta", response_id: "r2", delta: " Done." });
    ws.recv({ type: "response.done", response: { id: "r2", status: "completed", output: [] } });
    expect(log.done).toEqual(["Clicking it. Done."]);
    expect(ws.types().filter((t) => t === "response.create")).toHaveLength(1);
  });

  it("results that arrive before the response ends continue at response.done", async () => {
    const { model, ws } = await openai();
    ws.recv({ type: "response.created", response: { id: "r1" } });
    ws.recv({
      type: "response.output_item.done",
      response_id: "r1",
      item: { type: "function_call", status: "completed", call_id: "c1", name: "click", arguments: "{}" },
    });
    model.sendToolResult("c1", "click", "ok");
    expect(ws.types()).toEqual(["conversation.item.create"]);
    ws.recv({ type: "response.done", response: { id: "r1", status: "completed", output: [] } });
    expect(ws.types()).toEqual(["conversation.item.create", "response.create"]);
  });

  it("takes calls from response.done when the item events never came", async () => {
    const { ws, log } = await openai();
    ws.recv({ type: "response.created", response: { id: "r1" } });
    ws.recv({
      type: "response.done",
      response: {
        id: "r1",
        status: "completed",
        output: [{ type: "function_call", status: "completed", call_id: "c9", name: "click", arguments: '{"ref":"e1"}' }],
      },
    });
    expect(log.calls).toEqual([{ id: "c9", name: "click", args: { ref: "e1" } }]);
  });

  it("never runs a call from a cancelled response", async () => {
    const { ws, log } = await openai();
    ws.recv({ type: "response.created", response: { id: "r1" } });
    ws.recv({ type: "response.function_call_arguments.done", response_id: "r1", call_id: "c1", name: "click", arguments: '{"ref":' });
    ws.recv({ type: "response.done", response: { id: "r1", status: "cancelled", output: [] } });
    expect(log.calls).toEqual([]);
    expect(log.done).toEqual([""]);
  });

  it("cancel() stops the response and suppresses the automatic follow-up", async () => {
    const { model, ws } = await openai();
    ws.recv({ type: "response.created", response: { id: "r1" } });
    ws.recv({
      type: "response.output_item.done",
      response_id: "r1",
      item: { type: "function_call", status: "completed", call_id: "c1", name: "click", arguments: "{}" },
    });
    model.cancel();
    expect(ws.types()).toEqual(["response.cancel"]);
    ws.recv({ type: "response.done", response: { id: "r1", status: "cancelled", output: [] } });
    model.sendToolResult("c1", "click", "stopped");
    expect(ws.types()).toEqual(["response.cancel", "conversation.item.create"]);
  });

  it("cuts an interrupted reply back to what was heard, and leaves a finished one alone", async () => {
    const { model, ws } = await openai();
    vi.useFakeTimers({ now: 1_000_000 });
    const oneSecond = pcm16ToBase64(new Int16Array(24_000));
    const reply = (item: string) => {
      ws.recv({ type: "response.created", response: { id: `r-${item}` } });
      ws.recv({ type: "response.output_audio.delta", response_id: `r-${item}`, item_id: item, content_index: 0, delta: oneSecond });
      ws.recv({ type: "response.output_audio.delta", response_id: `r-${item}`, item_id: item, content_index: 0, delta: oneSecond });
    };
    const truncates = () => ws.sent.filter((m) => m.type === "conversation.item.truncate");

    // Two seconds arrived, 700 ms played, then the user talks over it.
    reply("a1");
    vi.advanceTimersByTime(700);
    ws.recv({ type: "input_audio_buffer.speech_started" });
    expect(truncates()).toEqual([{ type: "conversation.item.truncate", item_id: "a1", content_index: 0, audio_end_ms: 700 }]);
    // The session cancelling as well doesn't cut it twice.
    model.cancel();
    expect(truncates()).toHaveLength(1);

    // A typed cut-in does the same.
    reply("a2");
    vi.advanceTimersByTime(300);
    model.sendText("stop, do something else");
    expect(truncates().at(-1)).toEqual({ type: "conversation.item.truncate", item_id: "a2", content_index: 0, audio_end_ms: 300 });

    // A reply that had time to play out isn't touched.
    reply("a3");
    vi.advanceTimersByTime(2_500);
    ws.recv({ type: "input_audio_buffer.speech_started" });
    expect(truncates()).toHaveLength(2);
  });

  it("speech, transcripts and audio", async () => {
    const { ws, log } = await openai();
    ws.recv({ type: "input_audio_buffer.speech_started", audio_start_ms: 10 });
    expect(log.speech).toBe(1);
    ws.recv({ type: "conversation.item.input_audio_transcription.delta", item_id: "u1", delta: "turn on" });
    ws.recv({ type: "conversation.item.input_audio_transcription.delta", item_id: "u1", delta: " dark mode" });
    ws.recv({ type: "conversation.item.input_audio_transcription.completed", item_id: "u1", transcript: "Turn on dark mode." });
    expect(log.user).toEqual([
      ["turn on", false],
      ["turn on dark mode", false],
      ["Turn on dark mode.", true],
    ]);
    const pcm = new Int16Array([5, -5, 1000]);
    ws.recv({ type: "response.created", response: { id: "r1" } });
    ws.recv({ type: "response.output_audio.delta", response_id: "r1", delta: pcm16ToBase64(pcm) });
    ws.recv({ type: "response.audio.delta", response_id: "r1", delta: pcm16ToBase64(pcm) }); // beta name
    expect(log.audio.map(([p, r]) => [[...p], r])).toEqual([
      [[5, -5, 1000], 24000],
      [[5, -5, 1000], 24000],
    ]);
  });

  it("ends the turn itself if server VAD never hears the user stop", async () => {
    vi.useFakeTimers();
    const { list, factory } = sockets();
    const model = createOpenAIRealtime({ apiKey: "k", model: "m", socketFactory: factory, mintSecret: false });
    open.push(model);
    const p = model.connect(CFG, recorder().ev);
    const ws = list[0];
    ws.open();
    ws.recv({ type: "session.updated" });
    await p;
    ws.sent.length = 0;
    ws.recv({ type: "input_audio_buffer.speech_started" });
    model.endAudio();
    vi.advanceTimersByTime(2000);
    expect(ws.types()).toEqual(["input_audio_buffer.commit", "response.create"]);

    // …but not when VAD did its job.
    ws.sent.length = 0;
    ws.recv({ type: "response.created", response: { id: "r1" } });
    ws.recv({ type: "response.done", response: { id: "r1", status: "completed", output: [] } });
    ws.recv({ type: "input_audio_buffer.speech_started" });
    model.endAudio();
    ws.recv({ type: "input_audio_buffer.speech_stopped" });
    vi.advanceTimersByTime(2000);
    expect(ws.types()).toEqual([]);
  });

  it("errors become plain sentences; harmless ones are dropped", async () => {
    const { ws, log } = await openai();
    ws.recv({ type: "error", error: { code: "response_cancel_not_active", message: "no active response" } });
    ws.recv({ type: "error", error: { code: "insufficient_quota", message: "You exceeded your current quota" } });
    ws.recv({ type: "error", error: { code: "weird", message: "Something  odd\nhappened" } });
    expect(log.errors).toEqual(["OpenAI says this key is out of credit.", "Something odd happened"]);
    expect(explainRealtimeError({ code: "invalid_api_key", message: "Incorrect API key provided" })).toBe(
      "OpenAI didn't accept that key.",
    );
  });

  it("connect fails with a sentence on a setup error, a dropped socket, or silence", async () => {
    const a = sockets();
    const m1 = createOpenAIRealtime({ apiKey: "k", model: "m", socketFactory: a.factory, mintSecret: false });
    const p1 = m1.connect(CFG, recorder().ev);
    a.list[0].open();
    a.list[0].recv({ type: "error", error: { code: "invalid_api_key", message: "Incorrect API key" } });
    await expect(p1).rejects.toThrow("OpenAI didn't accept that key.");

    const b = sockets();
    const m2 = createOpenAIRealtime({ apiKey: "k", model: "m", socketFactory: b.factory, mintSecret: false });
    const p2 = m2.connect(CFG, recorder().ev);
    b.list[0].drop(1006);
    await expect(p2).rejects.toThrow(/closed the connection before the session started/);

    vi.useFakeTimers();
    const c = sockets();
    const m3 = createOpenAIRealtime({ apiKey: "k", model: "m", socketFactory: c.factory, mintSecret: false });
    const p3 = m3.connect(CFG, recorder().ev);
    c.list[0].open();
    const check = expect(p3).rejects.toThrow("OpenAI Realtime didn't start the session within 10 seconds.");
    vi.advanceTimersByTime(10_001);
    await check;
    expect(c.list[0].readyState).toBe(3);
  });

  it("reports a server-side close, but not its own", async () => {
    const one = await openai();
    one.ws.drop(1006);
    expect(one.log.closed).toEqual(["Lost the connection to OpenAI."]);

    const two = await openai();
    two.model.close();
    expect(two.log.closed).toEqual([]);
    expect(two.ws.readyState).toBe(3);
  });
});

// ---------------------------------------------------------------- llama.cpp (local)

const LOCAL_BASE = "http://127.0.0.1:1244/v1";
const LFM = "C:/Users/me/.harnessx/models/LiquidAI/LFM3-Omni-2B-GGUF/LFM3-Omni-2B-Q4_K_M.gguf";

async function local(cfg: LiveModelConfig = CFG) {
  const { list, factory } = sockets();
  const model = createLocalRealtime({ baseUrl: LOCAL_BASE, model: LFM, label: "LFM3-Omni-2B", socketFactory: factory });
  open.push(model);
  const { log, ev } = recorder();
  const connecting = model.connect(cfg, ev);
  await vi.waitFor(() => expect(list.length).toBe(1));
  const ws = list[0];
  ws.open();
  const setup = ws.sent[0];
  // What llama-server sends first (server-realtime.cpp, session_json()).
  ws.recv({
    type: "session.created",
    session: { type: "realtime", audio: { input: { format: { rate: 16000 } }, output: { format: { rate: 24000 } } } },
  });
  ws.recv({ type: "session.updated", session: {} });
  await connecting;
  ws.sent.length = 0;
  return { model, ws, log, setup };
}

describe("On this computer (llama.cpp /v1/realtime)", () => {
  it("connects without a key or subprotocol: a browser fails a handshake the server doesn't answer", async () => {
    const { ws, model } = await local();
    expect((ws as FakeSocket).url).toBe(`ws://127.0.0.1:1244/v1/realtime?model=${encodeURIComponent(LFM)}`);
    expect((ws as FakeSocket).protocols).toBeUndefined();
    expect(model.label).toBe("On this computer · LFM3-Omni-2B");
    expect(model.audioIn).toBe(true);
    expect(model.inputRate).toBe(16000);
    expect(model.vision).toBe(false);
    expect(model.small).toBe(true); // so the session gives it the lean tools
  });

  it("configures only what llama.cpp reads: no server VAD, no transcription, no voice", async () => {
    const { setup } = await local();
    expect(setup).toEqual({
      type: "session.update",
      session: {
        type: "realtime",
        instructions: "You drive the screen.",
        output_modalities: ["text", "audio"],
        audio: { input: { format: { type: "audio/pcm", rate: 16000 } } },
        // A reply that never ends would hold the GPU after Live stops.
        max_output_tokens: 1024,
        tools: [{ type: "function", ...TOOLS[0] }],
        tool_choice: "auto",
      },
    });
    const quiet = await local({ ...CFG, audioOut: false });
    expect(quiet.setup.session.output_modalities).toEqual(["text"]);
  });

  it("screen updates go in as a user note, since llama.cpp takes only user messages", async () => {
    const { model, ws } = await local();
    model.addContext('+ [e4] dialog "Saved"');
    expect(ws.sent).toEqual([
      {
        type: "conversation.item.create",
        item: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: `${LOCAL_SCREEN_NOTE}\n+ [e4] dialog "Saved"` }],
        },
      },
    ]);
  });

  it("the mic gate ends the turn: commit, then ask for the reply, once", async () => {
    const { model, ws } = await local();
    model.sendAudio(new Int16Array([1, 2]));
    model.sendAudio(new Int16Array([3]));
    model.endAudio();
    model.endAudio(); // a second close of the gate is nothing
    expect(ws.types()).toEqual([
      "input_audio_buffer.append",
      "input_audio_buffer.append",
      "input_audio_buffer.commit",
      "response.create",
    ]);
    // No audio, no commit: llama.cpp rejects an empty buffer.
    ws.sent.length = 0;
    model.endAudio();
    expect(ws.sent).toEqual([]);
  });

  it("talking over a reply cancels it; the next reply waits for that one to end", async () => {
    const { model, ws } = await local();
    model.sendText("find shoes");
    ws.recv({ type: "response.created", response: { id: "r1" } });
    ws.sent.length = 0;

    model.sendAudio(new Int16Array([5]));
    expect(ws.types()).toEqual(["response.cancel", "input_audio_buffer.append"]);
    model.sendAudio(new Int16Array([6])); // only the first audio of a turn cancels
    model.endAudio();
    expect(ws.types()).toEqual([
      "response.cancel",
      "input_audio_buffer.append",
      "input_audio_buffer.append",
      "input_audio_buffer.commit",
    ]);
    ws.recv({ type: "response.done", response: { id: "r1", status: "cancelled", output: [] } });
    expect(ws.types().at(-1)).toBe("response.create");
  });

  it("a tool round finishing while the user talks waits for them, then one reply covers both", async () => {
    const { model, ws, log } = await local();
    model.sendText("add the cheapest shoes");
    ws.recv({ type: "response.created", response: { id: "r1" } });
    ws.recv({
      type: "response.output_item.done",
      response_id: "r1",
      item: { type: "function_call", status: "completed", call_id: "c1", name: "click", arguments: '{"ref":"e13"}' },
    });
    ws.recv({ type: "response.done", response: { id: "r1", status: "completed", output: [] } });
    expect(log.calls.map((c) => c.args)).toEqual([{ ref: "e13" }]);
    ws.sent.length = 0;

    model.sendAudio(new Int16Array([7])); // the user starts talking
    model.sendToolResult("c1", "click", "Clicked. Basket: 1 item");
    // response.create would end the user's turn mid-sentence on llama.cpp.
    expect(ws.types()).toEqual(["input_audio_buffer.append", "conversation.item.create"]);
    model.endAudio();
    expect(ws.types()).toEqual([
      "input_audio_buffer.append",
      "conversation.item.create",
      "input_audio_buffer.commit",
      "response.create",
    ]);
  });

  it("plays the reply at the rate the server announced, and shows its interleaved text", async () => {
    const { ws, log } = await local();
    ws.recv({ type: "response.created", response: { id: "r1" } });
    ws.recv({ type: "response.output_text.delta", response_id: "r1", delta: "Added " });
    ws.recv({ type: "response.output_audio.delta", response_id: "r1", item_id: "i1", delta: Buffer.from(new Int16Array([1, -1]).buffer).toString("base64") });
    ws.recv({ type: "response.output_text.delta", response_id: "r1", delta: "them." });
    ws.recv({ type: "response.done", response: { id: "r1", status: "completed", output: [] } });
    expect(log.audio.map(([pcm, rate]) => [[...pcm], rate])).toEqual([[[1, -1], 24000]]);
    expect(log.done).toEqual(["Added them."]);
  });

  it("never sends what llama.cpp would reject: truncate, images", async () => {
    const { model, ws } = await local();
    ws.recv({ type: "response.created", response: { id: "r1" } });
    ws.recv({ type: "response.output_audio.delta", response_id: "r1", item_id: "i1", delta: Buffer.from(new Int16Array(4800).buffer).toString("base64") });
    model.cancel();
    model.sendImage("data:image/png;base64,iVBORw0KGgo=");
    expect(ws.types()).toEqual(["response.cancel"]);
  });

  it("errors read as this computer's, harmless ones are dropped", async () => {
    expect(explainLocalRealtimeError({ message: "input_audio_buffer.commit: the buffer is empty" })).toBeNull();
    expect(explainLocalRealtimeError({ message: "response.create: the model cannot generate audio" })).toMatch(/can't speak/);
    expect(explainLocalRealtimeError({ message: "the request exceeds the available context size" })).toMatch(/ran out of context/);
    expect(explainLocalRealtimeError({})).toBe("The model on this computer reported an error.");
    const { ws, log } = await local();
    ws.recv({ type: "error", error: { message: "response.create: the model cannot generate audio" } });
    expect(log.errors).toHaveLength(1);
    ws.drop(1006);
    expect(log.closed).toEqual(["Lost the connection to the model on this computer. Was it ejected?"]);
  });

  it("a reply cut off at the output cap says so, and calls in it aren't run", async () => {
    const { model, ws, log } = await local();
    model.sendText("find shoes");
    ws.recv({ type: "response.created", response: { id: "r1" } });
    ws.sent.length = 0;
    ws.recv({
      type: "response.done",
      response: {
        id: "r1",
        status: "incomplete",
        status_details: { type: "incomplete", reason: "max_output_tokens" },
        output: [{ type: "function_call", status: "incomplete", call_id: "c1", name: "click", arguments: '{"ref":"e1' }],
      },
    });
    expect(log.calls).toEqual([]);
    expect(log.errors).toEqual(["The model on this computer kept going without finishing, so its reply was cut off."]);
    expect(log.done).toHaveLength(1);
    expect(ws.types()).not.toContain("response.create"); // it doesn't carry on by itself
  });

  it("connect fails with a sentence when nothing is listening or the model can't hold a conversation", async () => {
    const a = sockets();
    const m1 = createLocalRealtime({ baseUrl: LOCAL_BASE, model: "x", label: "x", socketFactory: a.factory });
    const p1 = m1.connect(CFG, recorder().ev);
    a.list[0].drop(1006);
    await expect(p1).rejects.toThrow("Couldn't reach the model on this computer. Load it in My Models, then start again.");

    const b = sockets();
    const m2 = createLocalRealtime({ baseUrl: LOCAL_BASE, model: "x", label: "x", socketFactory: b.factory });
    const p2 = m2.connect(CFG, recorder().ev);
    b.list[0].open();
    b.list[0].recv({ type: "error", error: { message: "the chat template does not fit the realtime turn format" } });
    await expect(p2).rejects.toThrow(/may not be a model that holds voice conversations/);
  });
});

describe("findLocalRealtime", () => {
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

  it("lists models whose server says they hear and speak, and skips the rest", async () => {
    const fetcher = vi.fn(async (url: string, _init: RequestInit) => {
      if (url.startsWith("http://127.0.0.1:1244")) {
        return json({
          data: [{ id: LFM, architecture: { input_modalities: ["text", "image", "audio"], output_modalities: ["text", "audio"] } }],
        });
      }
      if (url.startsWith("http://127.0.0.1:8080")) {
        return json({ data: [{ id: "qwen3-8b", architecture: { input_modalities: ["text"], output_modalities: ["text"] } }] });
      }
      if (url.startsWith("http://localhost:11434")) return json({ data: [{ id: "llama3.2" }] }); // Ollama: no architecture
      throw new Error("connection refused");
    });
    const found = await findLocalRealtime(
      ["http://127.0.0.1:1244/v1/", "http://127.0.0.1:1244/v1", "http://127.0.0.1:8080/v1", "http://localhost:11434/v1", "http://127.0.0.1:9/v1"],
      { fetcher },
    );
    expect(found).toEqual([{ baseUrl: "http://127.0.0.1:1244/v1", model: LFM, label: "LFM3-Omni-2B" }]);
    expect(fetcher).toHaveBeenCalledTimes(4); // the duplicate base is asked once
  });

  it("a model that hears but can't speak isn't a voice model", async () => {
    const fetcher = vi.fn(async () =>
      json({ data: [{ id: "voxtral", architecture: { input_modalities: ["text", "audio"], output_modalities: ["text"] } }] }),
    );
    expect(await findLocalRealtime(["http://127.0.0.1:1244/v1"], { fetcher })).toEqual([]);
  });

  it("names a model by its file", () => {
    expect(localModelLabel(LFM)).toBe("LFM3-Omni-2B");
    expect(localModelLabel("C:\\models\\LFM3-Audio-1.5B-Q8_0.gguf")).toBe("LFM3-Audio-1.5B");
    expect(localModelLabel("lfm3-omni")).toBe("lfm3-omni");
  });
});

// ---------------------------------------------------------------- Gemini

async function gemini(cfg: LiveModelConfig = { ...CFG, voice: "Kore" }, model = "gemini-live-1") {
  const { list, factory } = sockets();
  const m = createGeminiLive({ apiKey: "AIza key", model, socketFactory: factory });
  open.push(m);
  const { log, ev } = recorder();
  const connecting = m.connect(cfg, ev);
  const ws = list[0];
  ws.open();
  const setup = ws.sent[0];
  // Gemini sends its JSON as binary frames.
  ws.onmessage?.({ data: new TextEncoder().encode(JSON.stringify({ setupComplete: {} })).buffer });
  await connecting;
  ws.sent.length = 0;
  return { model: m, ws, log, setup, list };
}

describe("Gemini Live", () => {
  it("connects with the key and sends the setup", async () => {
    const { ws, setup } = await gemini();
    expect(ws.url).toBe(`${GEMINI_LIVE_URL}?key=AIza%20key`);
    expect(setup).toEqual({
      setup: {
        model: "models/gemini-live-1",
        generationConfig: {
          responseModalities: ["AUDIO"],
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: "Kore" } } },
        },
        systemInstruction: { parts: [{ text: "You drive the screen." }] },
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        contextWindowCompression: { slidingWindow: {} },
        sessionResumption: {},
        tools: [
          {
            functionDeclarations: [
              {
                name: "click",
                description: "Click an element by ref.",
                parametersJsonSchema: TOOLS[0].parameters,
                behavior: "BLOCKING",
              },
            ],
          },
        ],
      },
    });
  });

  it("leaves tools asynchronous on models that only allow that", async () => {
    const { setup } = await gemini(CFG, "models/gemini-3.8-live-extended-thinking");
    expect(setup.setup.model).toBe("models/gemini-3.8-live-extended-thinking");
    expect(setup.setup.tools[0].functionDeclarations[0].behavior).toBeUndefined();
  });

  it("text, context, audio, end of audio and images", async () => {
    const { model, ws } = await gemini();
    model.addContext("Screen: Settings");
    model.sendAudio(new Int16Array([1, -1]));
    model.endAudio();
    model.sendImage("data:image/jpeg;base64,/9j/AAA=");
    expect(ws.sent).toEqual([
      { clientContent: { turns: [{ role: "user", parts: [{ text: "Screen: Settings" }] }], turnComplete: false } },
      { realtimeInput: { audio: { mimeType: "audio/pcm;rate=16000", data: pcm16ToBase64(new Int16Array([1, -1])) } } },
      { realtimeInput: { audioStreamEnd: true } },
      { realtimeInput: { video: { mimeType: "image/jpeg", data: "/9j/AAA=" } } },
    ]);
    ws.sent.length = 0;
    model.sendText("scroll down");
    expect(ws.sent).toEqual([
      { clientContent: { turns: [{ role: "user", parts: [{ text: "scroll down" }] }], turnComplete: true } },
    ]);
  });

  it("holds screen context while the model answers, then sends it in one piece", async () => {
    const { model, ws, log } = await gemini();
    ws.recv({ serverContent: { outputTranscription: { text: "Sure" } } });
    model.addContext("+ [e1] button \"OK\"");
    model.addContext("- [e1] button \"OK\"");
    expect(ws.sent).toEqual([]); // clientContent would interrupt the reply
    ws.recv({ serverContent: { turnComplete: true } });
    expect(log.done).toEqual(["Sure"]);
    expect(ws.sent).toEqual([
      {
        clientContent: {
          turns: [{ role: "user", parts: [{ text: "+ [e1] button \"OK\"" }, { text: "- [e1] button \"OK\"" }] }],
          turnComplete: false,
        },
      },
    ]);
  });

  it("a typed instruction carries held context ahead of it", async () => {
    const { model, ws } = await gemini();
    ws.recv({ serverContent: { outputTranscription: { text: "…" } } });
    model.addContext("screen changed");
    model.sendText("stop");
    expect(ws.sent).toEqual([
      {
        clientContent: {
          turns: [
            { role: "user", parts: [{ text: "screen changed" }] },
            { role: "user", parts: [{ text: "stop" }] },
          ],
          turnComplete: true,
        },
      },
    ]);
  });

  it("tool calls are answered together in one toolResponse", async () => {
    const { model, ws, log } = await gemini();
    ws.recv({
      toolCall: {
        functionCalls: [
          { id: "f1", name: "click", args: { ref: "e3" } },
          { id: "f2", name: "click", args: { ref: "e4" } },
        ],
      },
    });
    expect(log.calls).toEqual([
      { id: "f1", name: "click", args: { ref: "e3" } },
      { id: "f2", name: "click", args: { ref: "e4" } },
    ]);
    model.sendToolResult("f2", "click", "second");
    expect(ws.sent).toEqual([]);
    model.sendToolResult("f1", "click", "first");
    expect(ws.sent).toEqual([
      {
        toolResponse: {
          functionResponses: [
            { id: "f1", name: "click", response: { output: "first" } },
            { id: "f2", name: "click", response: { output: "second" } },
          ],
        },
      },
    ]);
    model.sendToolResult("f1", "click", "late"); // already sent
    expect(ws.sent).toHaveLength(1);
  });

  it("a cancelled call is dropped from the batch", async () => {
    const { model, ws } = await gemini();
    ws.recv({ toolCall: { functionCalls: [{ id: "f1", name: "click", args: {} }, { id: "f2", name: "click", args: {} }] } });
    model.sendToolResult("f1", "click", "ok");
    ws.recv({ toolCallCancellation: { ids: ["f2"] } });
    expect(ws.sent).toEqual([
      { toolResponse: { functionResponses: [{ id: "f1", name: "click", response: { output: "ok" } }] } },
    ]);
  });

  it("shows the interim transcript while the user talks, and keeps only the final one", async () => {
    const { ws, log } = await gemini();
    ws.recv({ serverContent: { interimInputTranscription: { text: "op" } } });
    ws.recv({ serverContent: { interimInputTranscription: { text: "open ma" } } });
    ws.recv({ serverContent: { inputTranscription: { text: "open mail" } } });
    ws.recv({ serverContent: { interimInputTranscription: { text: " and re" } } });
    ws.recv({ serverContent: { inputTranscription: { text: " and read it" } } });
    ws.recv({ serverContent: { turnComplete: true } });
    expect(log.user).toEqual([
      ["op", false],
      ["open ma", false],
      ["open mail", false],
      ["open mail and re", false],
      ["open mail and read it", false],
      ["open mail and read it", true],
    ]);
    // If no final text ever comes, the last guess is what they said.
    ws.recv({ serverContent: { interimInputTranscription: { text: "thanks" } } });
    ws.recv({ serverContent: { turnComplete: true } });
    expect(log.user.at(-1)).toEqual(["thanks", true]);
  });

  it("speech, audio, transcripts and usage", async () => {
    const { ws, log } = await gemini();
    ws.recv({ serverContent: { inputTranscription: { text: "open" } } });
    ws.recv({ serverContent: { inputTranscription: { text: " mail" } } });
    const pcm = new Int16Array([7, -7, 300]);
    ws.recv({
      serverContent: {
        modelTurn: {
          parts: [
            { text: "planning…", thought: true },
            { inlineData: { mimeType: "audio/pcm;rate=24000", data: pcm16ToBase64(pcm) } },
          ],
        },
      },
    });
    ws.recv({ serverContent: { outputTranscription: { text: "Opening mail." } } });
    ws.recv({ serverContent: { interrupted: true } });
    ws.recv({ serverContent: { turnComplete: true }, usageMetadata: { promptTokenCount: 900, responseTokenCount: 40, thoughtsTokenCount: 10 } });
    expect(log.user).toEqual([
      ["open", false],
      ["open mail", false],
      ["open mail", true],
    ]);
    expect(log.audio.map(([p, r]) => [[...p], r])).toEqual([[[7, -7, 300], 24000]]);
    expect(log.text).toEqual(["Opening mail."]);
    expect(log.speech).toBe(1);
    expect(log.done).toEqual(["Opening mail."]);
    expect(log.usage).toEqual([{ input: 900, output: 50 }]);
  });

  it("with audio off, the reply is the transcript and nothing plays", async () => {
    const { ws, log, setup } = await gemini({ ...CFG, audioOut: false, voice: undefined });
    expect(setup.setup.generationConfig).toEqual({ responseModalities: ["AUDIO"] }); // native audio: AUDIO only
    ws.recv({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm", data: "AAAA" } }] } } });
    ws.recv({ serverContent: { outputTranscription: { text: "Hi" } } });
    expect(log.audio).toEqual([]);
    expect(log.text).toEqual(["Hi"]);
  });

  it("cancel() silences the rest of the turn and answers calls so the model isn't left waiting", async () => {
    const { model, ws, log } = await gemini();
    ws.recv({ toolCall: { functionCalls: [{ id: "f1", name: "click", args: {} }] } });
    model.cancel();
    expect(ws.sent).toEqual([
      {
        toolResponse: {
          functionResponses: [{ id: "f1", name: "click", response: { output: "Cancelled: the user interrupted." } }],
        },
      },
    ]);
    ws.recv({ serverContent: { outputTranscription: { text: "Anyway" } } });
    ws.recv({ toolCall: { functionCalls: [{ id: "f2", name: "click", args: {} }] } });
    expect(log.text).toEqual([]);
    expect(log.calls.map((c) => c.id)).toEqual(["f1"]); // f2 never reaches the session
    expect(ws.sent[1].toolResponse.functionResponses[0].id).toBe("f2");
    model.sendToolResult("f1", "click", "too late"); // ignored
    expect(ws.sent).toHaveLength(2);
    ws.recv({ serverContent: { turnComplete: true } });
    ws.recv({ serverContent: { outputTranscription: { text: "Next turn" } } });
    expect(log.text).toEqual(["Next turn"]);
  });

  it("decodes Blob frames in order with the ones around them", async () => {
    const { ws, log, model } = await gemini();
    ws.onmessage?.({ data: new Blob([JSON.stringify({ serverContent: { outputTranscription: { text: "a" } } })]) });
    ws.recv({ serverContent: { outputTranscription: { text: "b" } } });
    ws.onmessage?.({ data: new TextEncoder().encode(JSON.stringify({ serverContent: { outputTranscription: { text: "c" } } })) });
    await flush();
    await flush();
    expect(log.text).toEqual(["a", "b", "c"]);
    model.close();
  });

  it("keeps an idle session alive with a few ms of silence", async () => {
    vi.useFakeTimers();
    const { ws } = await gemini();
    vi.advanceTimersByTime(55_000);
    expect(ws.sent).toEqual([]);
    vi.advanceTimersByTime(20_000);
    expect(ws.sent).toHaveLength(1);
    const data = ws.sent[0].realtimeInput.audio.data as string;
    expect(ws.sent[0].realtimeInput.audio.mimeType).toBe("audio/pcm;rate=16000");
    expect([...base64ToPcm16(data)].every((s) => s === 0)).toBe(true);
    expect(base64ToPcm16(data).length).toBe(320);
  });

  it("held context is released if the expected reply never starts", async () => {
    vi.useFakeTimers();
    const { model, ws } = await gemini();
    model.endAudio();
    ws.sent.length = 0;
    model.addContext("late change");
    expect(ws.sent).toEqual([]);
    vi.advanceTimersByTime(10_000);
    expect(ws.sent).toEqual([
      { clientContent: { turns: [{ role: "user", parts: [{ text: "late change" }] }], turnComplete: false } },
    ]);
  });

  it("GoAway reconnects into the same session with the latest handle", async () => {
    const { model, ws, list, log } = await gemini();
    ws.recv({ sessionResumptionUpdate: { newHandle: "h-old", resumable: true } });
    ws.recv({ sessionResumptionUpdate: { newHandle: "", resumable: false } }); // mid-turn: not resumable
    ws.recv({ sessionResumptionUpdate: { newHandle: "h-1", resumable: true } });
    ws.recv({ goAway: { timeLeft: "50s" } });
    expect(list).toHaveLength(2);
    const next = list[1];
    next.open();
    expect(next.sent[0].setup.sessionResumption).toEqual({ handle: "h-1" });
    next.recv({ setupComplete: {} });
    await flush();
    expect(ws.readyState).toBe(3);
    model.sendText("still there?");
    expect(next.sent[next.sent.length - 1]).toEqual({
      clientContent: { turns: [{ role: "user", parts: [{ text: "still there?" }] }], turnComplete: true },
    });
    expect(log.closed).toEqual([]);
  });

  it("a dropped connection resumes when it can, and reports when it can't", async () => {
    const a = await gemini();
    a.ws.recv({ sessionResumptionUpdate: { newHandle: "h", resumable: true } });
    a.ws.drop(1006);
    expect(a.list).toHaveLength(2);
    a.list[1].open();
    a.list[1].recv({ setupComplete: {} });
    await flush();
    expect(a.log.closed).toEqual([]);

    const b = await gemini();
    b.ws.drop(1008, "Session closed due to client inactivity.");
    expect(b.log.closed).toEqual(["Gemini ended the session after two minutes without activity."]);
  });

  it("connect fails with a sentence when the settings are rejected or nothing answers", async () => {
    const a = sockets();
    const m1 = createGeminiLive({ apiKey: "k", model: "gemini-live-1", socketFactory: a.factory });
    const p1 = m1.connect(CFG, recorder().ev);
    a.list[0].open();
    a.list[0].drop(1007, "Unsupported voice ID");
    await expect(p1).rejects.toThrow("Gemini rejected the session settings: Unsupported voice ID");

    vi.useFakeTimers();
    const b = sockets();
    const m2 = createGeminiLive({ apiKey: "k", model: "gemini-live-1", socketFactory: b.factory });
    const p2 = m2.connect(CFG, recorder().ev);
    b.list[0].open();
    const check = expect(p2).rejects.toThrow("Gemini Live didn't start the session within 10 seconds.");
    vi.advanceTimersByTime(10_001);
    await check;
  });

  it("explains closes", () => {
    expect(explainGeminiClose(1008, "API key not valid. Please pass a valid API key.")).toBe("Google didn't accept that key.");
    // What the live service actually sends for a bad key (seen against the real endpoint).
    expect(explainGeminiClose(1007, "API key not valid. Please pass a valid API key.")).toBe("Google didn't accept that key.");
    // A settings problem is still a settings problem.
    expect(explainGeminiClose(1007, "Invalid JSON payload received. Unknown name \"foo\"")).toMatch(/^Gemini rejected the session settings: /);
    expect(explainGeminiClose(1011, "RESOURCE_EXHAUSTED: quota")).toBe("Gemini says this key is out of quota for now.");
    expect(explainGeminiClose(1006, "")).toBe("Lost the connection to Gemini.");
  });
});

// ---------------------------------------------------------------- discovery

describe("listRealtimeModels", () => {
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

  it("OpenAI: realtime conversation models, default first", async () => {
    const fetcher = vi.fn(async (_url: string, _init: RequestInit) =>
      json({
        data: [
          { id: "gpt-6.1" },
          { id: "gpt-realtime-1.5" },
          { id: "gpt-realtime-2.1-mini" },
          { id: "gpt-realtime-whisper" },
          { id: "gpt-realtime-2.1" },
        ],
      }),
    );
    expect(await listRealtimeModels("openai", "sk", { fetcher })).toEqual([
      DEFAULT_REALTIME_MODEL.openai,
      "gpt-realtime-2.1-mini",
      "gpt-realtime-1.5",
    ]);
    expect(fetcher.mock.calls[0]).toEqual([
      "https://api.openai.com/v1/models",
      { headers: { Authorization: "Bearer sk" } },
    ]);
  });

  it("Gemini: models that speak BidiGenerateContent, across pages", async () => {
    const pages = [
      {
        models: [
          { name: "models/gemini-3.7-flash", supportedGenerationMethods: ["generateContent"] },
          { name: "models/gemini-4-live", supportedGenerationMethods: ["bidiGenerateContent"] },
        ],
        nextPageToken: "p2",
      },
      {
        models: [
          { name: "models/gemini-live-1", supportedGenerationMethods: ["bidiGenerateContent", "countTokens"] },
          { name: "models/gemini-4-live-translate", supportedGenerationMethods: ["bidiGenerateContent"] },
        ],
      },
    ];
    const fetcher = vi.fn(async (_url: string, _init: RequestInit) => json(pages.shift()));
    expect(await listRealtimeModels("gemini", "AIza", { fetcher })).toEqual(["gemini-live-1", "gemini-4-live"]);
    expect(fetcher.mock.calls[1][0]).toContain("pageToken=p2");
  });

  it("never throws", async () => {
    expect(await listRealtimeModels("openai", "sk", { fetcher: async () => json({}, 401) })).toEqual([]);
    expect(
      await listRealtimeModels("gemini", "k", {
        fetcher: async () => {
          throw new TypeError("offline");
        },
      }),
    ).toEqual([]);
    expect(await listRealtimeModels("openai", "  ")).toEqual([]);
  });
});

// ---------------------------------------------------------------- encoding

describe("PCM16 and base64", () => {
  it("round-trips samples, little-endian", () => {
    const pcm = new Int16Array([0, 1, -1, 32767, -32768, 12345, -12345]);
    expect([...base64ToPcm16(pcm16ToBase64(pcm))]).toEqual([...pcm]);
    expect(pcm16ToBase64(new Int16Array([1]))).toBe("AQA=");
  });

  it("matches btoa/atob for every padding length", () => {
    for (let n = 0; n < 7; n++) {
      const bytes = Uint8Array.from({ length: n }, (_, i) => (i * 97 + 13) & 255);
      const ours = bytesToBase64(bytes);
      expect(ours).toBe(btoa(String.fromCharCode(...bytes)));
      expect([...base64ToBytes(ours)]).toEqual([...bytes]);
    }
  });

  it("drops a trailing odd byte", () => {
    expect([...base64ToPcm16(bytesToBase64(Uint8Array.from([1, 0, 9])))]).toEqual([1]);
  });

  it("converts floats with clipping", () => {
    expect([...floatToPcm16(Float32Array.from([0, 1, -1, 2, -2, 0.5]))]).toEqual([0, 32767, -32768, 32767, -32768, 16384]);
    expect([...pcm16ToFloat(Int16Array.from([32767, -32768, 0]))]).toEqual([1, -1, 0]);
  });

  it("parses data URLs", () => {
    expect(parseDataUrl("data:image/png;base64,iVBO")).toEqual({ mimeType: "image/png", data: "iVBO" });
    expect(parseDataUrl("https://example.com/x.png")).toBeNull();
  });

  it("FrameQueue keeps order across sync and async frames", async () => {
    const got: unknown[] = [];
    const q = new FrameQueue(
      (m) => got.push(m.n),
      () => got.push("bad"),
    );
    q.push('{"n":1}');
    q.push(new Blob(['{"n":2}']));
    q.push('{"n":3}');
    q.push("not json");
    await q.drain();
    expect(got).toEqual([1, 2, 3, "bad"]);
  });
});

// ---------------------------------------------------------------- audio pipeline

const sine = (rate: number, hz: number, seconds: number, amp = 0.5) =>
  Float32Array.from({ length: Math.round(rate * seconds) }, (_, i) => amp * Math.sin((2 * Math.PI * hz * i) / rate));

const crossings = (x: Float32Array) => {
  let n = 0;
  for (let i = 1; i < x.length; i++) if ((x[i - 1] < 0) !== (x[i] < 0)) n++;
  return n;
};

describe("Resampler", () => {
  it.each([
    [48000, 24000],
    [48000, 16000],
    [44100, 16000],
    [44100, 24000],
    [16000, 24000],
  ])("%i → %i keeps length, level and pitch", (from, to) => {
    const r = new Resampler(from, to);
    const out = r.process(sine(from, 440, 1));
    expect(Math.abs(out.length - to)).toBeLessThanOrEqual(2);
    // 440 Hz: ~880 zero crossings a second either side of the conversion.
    expect(Math.abs(crossings(out) - 880)).toBeLessThanOrEqual(4);
    const level = rms(floatToPcm16(out));
    expect(level).toBeGreaterThan(0.3);
    expect(level).toBeLessThan(0.37);
  });

  it("streams: chunked input gives the same samples as one block", () => {
    const x = sine(48000, 300, 0.25);
    const whole = new Resampler(48000, 16000).process(x);
    const r = new Resampler(48000, 16000);
    const parts: number[] = [];
    for (let i = 0; i < x.length; i += 128) parts.push(...r.process(x.subarray(i, i + 128)));
    expect(parts.length).toBe(whole.length);
    parts.forEach((v, i) => expect(v).toBeCloseTo(whole[i], 6));
  });

  it("passes equal rates through", () => {
    const x = Float32Array.from([0.1, 0.2]);
    expect([...new Resampler(24000, 24000).process(x)]).toEqual([...x]);
  });
});

describe("Chunker", () => {
  it("emits fixed-size chunks and keeps the remainder", () => {
    const c = new Chunker(4);
    expect(c.push(Int16Array.from([1, 2, 3]))).toEqual([]);
    const out = c.push(Int16Array.from([4, 5, 6, 7, 8, 9]));
    expect(out.map((x) => [...x])).toEqual([
      [1, 2, 3, 4],
      [5, 6, 7, 8],
    ]);
  });
});

describe("SpeechGate", () => {
  const RATE = 16000;
  const CH = 640; // 40 ms
  const quiet = () => new Int16Array(CH).fill(20);
  const loud = () => Int16Array.from({ length: CH }, (_, i) => (i % 2 ? 4000 : -4000));

  it("sends nothing for silence", () => {
    const g = new SpeechGate({ rate: RATE });
    for (let i = 0; i < 50; i++) expect(g.push(quiet())).toEqual([]);
  });

  it("a single click doesn't open it", () => {
    const g = new SpeechGate({ rate: RATE });
    g.push(loud());
    expect(g.push(quiet())).toEqual([]);
    expect(g.isOpen).toBe(false);
  });

  it("opens on speech with pre-roll, holds through a pause, closes with a silent tail", () => {
    const g = new SpeechGate({ rate: RATE });
    for (let i = 0; i < 20; i++) g.push(quiet());
    expect(g.push(loud())).toEqual([]);
    const opened = g.push(loud());
    expect(opened[0]).toEqual({ type: "start" });
    const pre = opened.slice(1);
    expect(pre.every((e) => e.type === "chunk")).toBe(true);
    // ~300 ms of audio before and including the opening chunk
    const preMs = (pre.reduce((n, e) => n + (e.type === "chunk" ? e.pcm.length : 0), 0) / RATE) * 1000;
    expect(preMs).toBeGreaterThanOrEqual(300);
    expect(preMs).toBeLessThanOrEqual(360);

    // A 400 ms pause stays open.
    for (let i = 0; i < 10; i++) expect(g.push(quiet()).map((e) => e.type)).toEqual(["chunk"]);
    g.push(loud());
    // 700 ms of quiet closes it: tail of zeros, then end.
    let closing: ReturnType<SpeechGate["push"]> = [];
    for (let i = 0; i < 18 && !closing.some((e) => e.type === "end"); i++) closing = g.push(quiet());
    expect(closing[closing.length - 1]).toEqual({ type: "end" });
    const tail = closing.slice(1, -1);
    const tailSamples = tail.reduce((n, e) => n + (e.type === "chunk" ? e.pcm.length : 0), 0);
    expect(tailSamples).toBe(RATE / 2);
    expect(tail.every((e) => e.type === "chunk" && e.pcm.every((s) => s === 0))).toBe(true);
    expect(g.isOpen).toBe(false);
  });

  it("close() mid-speech ends the turn; closed, it's a no-op", () => {
    const g = new SpeechGate({ rate: RATE });
    g.push(loud());
    g.push(loud());
    const closed = g.close();
    expect(closed[closed.length - 1]).toEqual({ type: "end" });
    expect(g.close()).toEqual([]);
  });
});

describe("MicPipeline", () => {
  it("48 kHz floats in → 40 ms 16 kHz chunks out, only while someone speaks", () => {
    const chunks: Int16Array[] = [];
    const marks: string[] = [];
    const levels: number[] = [];
    const p = new MicPipeline(48000, {
      rate: 16000,
      onChunk: (c) => chunks.push(c),
      onSpeechStart: () => marks.push("start"),
      onSpeechEnd: () => marks.push("end"),
      onLevel: (l) => levels.push(l),
    });
    p.feed(new Float32Array(48000)); // 1 s of silence
    expect(chunks).toEqual([]);
    expect(levels).toHaveLength(25);
    p.feed(sine(48000, 220, 0.5, 0.3)); // speech
    expect(marks).toEqual(["start"]);
    expect(chunks.every((c) => c.length === 640)).toBe(true);
    p.setMuted(true);
    expect(marks).toEqual(["start", "end"]);
    const sent = chunks.length;
    p.feed(sine(48000, 220, 0.5, 0.3));
    expect(chunks.length).toBe(sent); // muted: nothing goes out
    expect(p.muted).toBe(true);
  });
});

// ---------------------------------------------------------------- player

describe("createPlayer", () => {
  function fakeContext() {
    const started: { at: number; duration: number; stopped: boolean }[] = [];
    let now = 1;
    const ctx: PlayerContext & { advance(s: number): void } = {
      get currentTime() {
        return now;
      },
      state: "running",
      destination: {},
      resume: async () => {},
      close: async () => {},
      createBuffer: (_ch, length, rate) => {
        const data = new Float32Array(length);
        return { duration: length / rate, getChannelData: () => data };
      },
      createBufferSource() {
        const rec = { at: 0, duration: 0, stopped: false };
        const src = {
          buffer: null as unknown,
          onended: null as (() => void) | null,
          connect: () => undefined,
          start(when?: number) {
            rec.at = when ?? now;
            rec.duration = (src.buffer as { duration: number }).duration;
            started.push(rec);
          },
          stop() {
            rec.stopped = true;
          },
        };
        return src;
      },
      advance(s: number) {
        now += s;
      },
    };
    return { ctx, started };
  }

  it("schedules chunks back to back and cuts them all on stop", () => {
    const { ctx, started } = fakeContext();
    const player = createPlayer(() => ctx);
    player.play(new Int16Array(2400), 24000); // 100 ms
    player.play(new Int16Array(4800), 24000); // 200 ms
    expect(started[0].at).toBeCloseTo(1.06, 6);
    expect(started[1].at).toBeCloseTo(1.16, 6);
    expect(player.playing).toBe(true);
    player.stop();
    expect(started.every((s) => s.stopped)).toBe(true);
    expect(player.playing).toBe(false);
    // After a stop, the next reply starts fresh rather than after the cut audio.
    ctx.advance(0.01);
    player.play(new Int16Array(240), 24000);
    expect(started[2].at).toBeCloseTo(1.07, 6);
  });
});
