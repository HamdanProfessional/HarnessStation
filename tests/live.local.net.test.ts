/**
 * The local voice adapter against a real llama-server running a model that
 * hears and speaks, such as LFM3-Omni. This checks that llama.cpp's
 * /v1/realtime still behaves the way openaiRealtime.ts assumes, and it prints
 * how fast the replies come. Start the server, then:
 *
 *   llama-server -m LFM3-Omni-2B-Q4_K_M.gguf --mmproj mmproj-LFM3-Omni-2B-Q4_K_M.gguf \
 *     -ngl 99 -c 16384 --reasoning off --port 8091
 *   LIVE_LOCAL_URL=http://127.0.0.1:8091/v1 npx vitest run tests/live.local.net.test.ts
 *
 * LIVE_LOCAL_WAV (optional): a mono 16-bit WAV of someone asking to add the
 * cheapest shoes to the basket. Without it the request is typed.
 *
 * What the model does with the screen is printed, not asserted: that is the
 * model's quality, which this can't fix. What is asserted is the protocol:
 * sessions open, replies arrive and speak, a cut-in stops one and the next
 * turn still works.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { findLocalRealtime, localModelLabel } from "../src/lib/live/models/discover";
import { createLocalRealtime, LOCAL_REALTIME_INPUT_RATE } from "../src/lib/live/models/openaiRealtime";
import { browserSocket } from "../src/lib/live/models/realtimeCommon";
import { liveInstructions, liveTools } from "../src/lib/live/tools";
import type { LiveModel, LiveModelConfig, LiveModelEvents, LiveToolCall } from "../src/lib/live/types";

// Discovery goes through Tauri's HTTP plugin, absent in Node.
vi.mock("@tauri-apps/plugin-http", () => ({ fetch: globalThis.fetch }));

const URL_ = process.env.LIVE_LOCAL_URL ?? "";
const WAV = process.env.LIVE_LOCAL_WAV ?? "";

/** The practice shop's opening screen, as the digest writes it. */
const SCREEN = [
  'Screen: "Practice shop"',
  '[e1001] status "Basket: empty"',
  '[e1006] searchbox "Search products"',
  '[e1008] status "12 products"',
  '[e1013] button "Add Canvas shoes to basket" ($41)',
  '[e1014] button "Add Wool socks to basket" ($12)',
  '[e1015] button "Add Running shoes to basket" ($89)',
].join("\n");

interface Run {
  model: LiveModel;
  t0: number;
  firstAudio: number[];
  /** Seconds of reply audio per finished turn. */
  audioSec: number;
  rate: number;
  done: string[];
  doneAt: number[];
  calls: LiveToolCall[];
  usage: { input: number; output: number }[];
  errors: string[];
  /** What happened, as it happened: "12.3s text: Add", "14.0s call click {...}". */
  trace: string[];
  closed: (string | undefined)[];
}

async function session(cfg: LiveModelConfig): Promise<Run> {
  const [found] = await findLocalRealtime([URL_]);
  const model = createLocalRealtime({ baseUrl: URL_, model: found.model, label: found.label, socketFactory: browserSocket });
  const r: Run = {
    model,
    t0: performance.now(),
    firstAudio: [],
    audioSec: 0,
    rate: 0,
    done: [],
    doneAt: [],
    calls: [],
    usage: [],
    errors: [],
    closed: [],
    trace: [],
  };
  const t = () => ((performance.now() - r.t0) / 1000).toFixed(1) + "s";
  let waitingForAudio = true;
  let loud = 0;
  const ev: LiveModelEvents = {
    onUserTranscript: () => {},
    onAssistantText: (d) => r.trace.push(`${t()} text: ${d}`),
    onAssistantTurnDone: (text) => {
      r.trace.push(`${t()} turn done (audio so far ${r.audioSec.toFixed(1)} s)`);
      r.done.push(text);
      r.doneAt.push(performance.now());
      waitingForAudio = true;
    },
    onAudio: (pcm, rate) => {
      if (waitingForAudio) r.firstAudio.push(performance.now());
      waitingForAudio = false;
      r.rate = rate;
      const before = Math.floor(r.audioSec);
      r.audioSec += pcm.length / rate;
      let sq = 0;
      for (const v of pcm) sq += v * v;
      loud = Math.max(loud, Math.sqrt(sq / Math.max(1, pcm.length)));
      // One line per second of audio, with how loud it was: speech, or silence?
      if (Math.floor(r.audioSec) > before) {
        r.trace.push(`${t()} audio ${Math.floor(r.audioSec)} s (peak rms ${Math.round(loud)})`);
        loud = 0;
      }
    },
    onToolCall: (c) => {
      r.trace.push(`${t()} call ${c.name} ${JSON.stringify(c.args)} (audio so far ${r.audioSec.toFixed(1)} s)`);
      r.calls.push(c);
    },
    onSpeechStarted: () => {},
    onUsage: (u) => r.usage.push(u),
    onError: (m) => {
      r.trace.push(`${t()} error: ${m}`);
      r.errors.push(m);
    },
    onClose: (why) => r.closed.push(why),
  };
  await model.connect(cfg, ev);
  return r;
}

async function until(cond: () => boolean, ms: number, what: string): Promise<void> {
  const end = performance.now() + ms;
  while (!cond()) {
    if (performance.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((res) => setTimeout(res, 20));
  }
}

/** A WAV's samples, mixed to mono and resampled (linearly) to `rate`. */
function readWav(path: string, rate: number): Int16Array {
  const b = readFileSync(path);
  const channels = b.readUInt16LE(22);
  const from = b.readUInt32LE(24);
  const at = b.indexOf("data") + 8;
  const src = new Int16Array(b.buffer.slice(b.byteOffset + at, b.byteOffset + b.length - ((b.length - at) % 2)));
  const frames = Math.floor(src.length / channels);
  const out = new Int16Array(Math.floor((frames * rate) / from));
  for (let i = 0; i < out.length; i++) {
    const x = (i * from) / rate;
    const j = Math.floor(x);
    const k = Math.min(j + 1, frames - 1);
    let a = 0;
    let c = 0;
    for (let ch = 0; ch < channels; ch++) {
      a += src[j * channels + ch];
      c += src[k * channels + ch];
    }
    out[i] = Math.round(((a + (c - a) * (x - j)) / channels) | 0);
  }
  return out;
}

function speak(model: LiveModel, pcm: Int16Array): void {
  const chunk = LOCAL_REALTIME_INPUT_RATE / 10; // 100 ms, as the mic worklet sends
  for (let i = 0; i < pcm.length; i += chunk) model.sendAudio(pcm.subarray(i, i + chunk));
  model.endAudio();
}

/** What the practice shop's session would answer, roughly. */
function shopResult(c: LiveToolCall): string {
  const ref = String(c.args.ref ?? "");
  if (c.name === "read_text") return SCREEN;
  if (c.name === "click" && ref === "e1013") return 'Clicked. Changed: [e1001] status "Basket: 1 item, $41"';
  if (c.name === "click") return `Clicked ${ref}. Nothing on the screen changed.`;
  if (c.name === "type") return `Typed into ${ref}. Changed: [e1008] status "3 products"`;
  return "Done. Nothing on the screen changed.";
}

const sec = (ms: number) => (ms / 1000).toFixed(2) + " s";

describe.skipIf(!URL_)("a voice model on this computer, through llama.cpp's /v1/realtime", () => {
  it("is found as a model that hears and speaks", async () => {
    const found = await findLocalRealtime([URL_]);
    expect(found).toHaveLength(1);
    expect(found[0].label).toBe(localModelLabel(found[0].model));
    console.log(`found: ${found[0].label} at ${found[0].baseUrl}`);
  }, 10_000);

  it("answers a typed question out loud, and prints whether it speaks faster than real time", async () => {
    const r = await session({ instructions: "Answer in one short sentence.", tools: [], audioOut: true });
    try {
      // Twice in one session: the first can include one-off warm-up.
      const questions = ["What colour is the sky on a clear day?", "Name a fruit that is yellow."];
      const lines: string[] = [];
      for (const [i, q] of questions.entries()) {
        const audioBefore = r.audioSec;
        const asked = performance.now();
        r.model.sendText(q);
        await until(() => r.done.length > i, 120_000, `reply ${i + 1}`);
        expect(r.done[i].length).toBeGreaterThan(0);
        const said = r.audioSec - audioBefore;
        expect(said).toBeGreaterThan(0.3);
        const gen = r.doneAt[i] - r.firstAudio[i];
        lines.push(
          `reply ${i + 1}: "${r.done[i]}"`,
          `  first audio after ${sec(r.firstAudio[i] - asked)}`,
          `  ${said.toFixed(2)} s of ${r.rate} Hz audio, made in ${sec(gen)} after that: real-time factor ${(gen / 1000 / said).toFixed(2)} (below 1 plays without gaps)`,
        );
      }
      console.log([...lines, `tokens: ${JSON.stringify(r.usage)}`].join("\n"));
      expect(r.errors).toEqual([]);
    } finally {
      r.model.close();
    }
  }, 150_000);

  it("works the practice shop from a request, with Live's own tools and instructions", async () => {
    const spoken = !!WAV;
    const r = await session({
      instructions: liveInstructions({ target: "practice", canLook: false, spoken: true }),
      tools: liveTools({ target: "practice", canLook: false, lean: true }), // as the session gives a small model
      audioOut: true,
    });
    try {
      r.model.addContext(SCREEN);
      const asked = performance.now();
      if (spoken) speak(r.model, readWav(WAV, LOCAL_REALTIME_INPUT_RATE));
      else r.model.sendText("Add the cheapest shoes to my basket.");
      // Answer every call, as the session would, until the turn ends.
      let answered = 0;
      let firstCall: number | null = null;
      const end = performance.now() + 180_000;
      while (r.done.length === 0) {
        if (performance.now() > end) {
          console.log(r.trace.join("\n"));
          throw new Error("Timed out waiting for the end of the turn");
        }
        for (const c of r.calls.slice(answered)) {
          firstCall ??= performance.now() - asked;
          r.model.sendToolResult(c.id, c.name, shopResult(c));
          answered++;
        }
        await new Promise((res) => setTimeout(res, 20));
      }
      console.log(
        [
          ...r.trace,
          `request ${spoken ? "spoken" : "typed"}`,
          `tool calls: ${JSON.stringify(r.calls.map((c) => ({ [c.name]: c.args })))}${firstCall !== null ? ` (first after ${sec(firstCall)})` : ""}`,
          `clicked the cheapest shoes (e1013): ${r.calls.some((c) => c.name === "click" && (c.args as { ref?: string }).ref === "e1013")}`,
          `said: "${r.done.join(" | ")}"`,
          `tokens: ${JSON.stringify(r.usage)}`,
        ].join("\n"),
      );
      expect(r.errors).toEqual([]);
    } finally {
      r.model.close();
    }
  }, 300_000);

  it("stops talking when cut in on, and takes the next turn", async () => {
    const r = await session({ instructions: "You are a helpful assistant.", tools: [], audioOut: true });
    try {
      r.model.sendText("Count slowly from one to forty, one number per sentence.");
      await until(() => r.firstAudio.length > 0, 120_000, "the reply to start");
      const before = r.audioSec;
      const cut = performance.now();
      // The user starts talking: the adapter cancels the reply.
      const words = WAV ? readWav(WAV, LOCAL_REALTIME_INPUT_RATE) : new Int16Array(LOCAL_REALTIME_INPUT_RATE);
      speak(r.model, WAV ? words : words.map((_, i) => Math.round(2000 * Math.sin(i / 8))));
      await until(() => r.done.length > 0, 30_000, "the cancelled reply to end");
      const stoppedAfter = r.doneAt[0] - cut;
      const tail = r.audioSec - before;
      await until(() => r.done.length > 1, 120_000, "the reply to the new turn");
      expect(r.errors).toEqual([]);
      console.log(
        [
          `cut in after ${before.toFixed(2)} s of audio; the reply ended ${sec(stoppedAfter)} later`,
          `audio that still arrived after the cut: ${tail.toFixed(2)} s`,
          `first reply (cut): "${r.done[0]}"`,
          `second reply: "${r.done[1]}"`,
        ].join("\n"),
      );
    } finally {
      r.model.close();
    }
  }, 300_000);
});
