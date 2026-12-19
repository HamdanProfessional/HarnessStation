/**
 * Audio for Live mode: a microphone stream that only sends speech, and a player
 * for the model's spoken reply that can be cut off mid-word.
 *
 *   mic → resample to the model's rate → 40 ms chunks → speech gate → onChunk
 *
 * The gate is what keeps a long session cheap: realtime models bill every
 * second of audio they receive, and most of a session is silence. It opens on
 * speech (sending ~300 ms of pre-roll so the first syllable isn't clipped),
 * stays open through short pauses (~700 ms), and on close sends ~500 ms of
 * zeros so the server's own turn detection sees the end of the turn.
 *
 * The pure parts (resampler, chunker, gate, sample conversion) are exported and
 * unit-tested; startMic/createPlayer are the Web Audio glue around them.
 */
import { base64ToPcm16, pcm16ToBase64 } from "./models/realtimeCommon";

export { base64ToPcm16, pcm16ToBase64 };

// ---------------------------------------------------------------- samples

/** Float samples in [-1, 1] → 16-bit PCM (clipped). */
export function floatToPcm16(f: Float32Array): Int16Array {
  const out = new Int16Array(f.length);
  for (let i = 0; i < f.length; i++) {
    const s = Math.max(-1, Math.min(1, f[i]));
    out[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
  }
  return out;
}

/** 16-bit PCM → float samples in [-1, 1]. */
export function pcm16ToFloat(p: Int16Array): Float32Array {
  const out = new Float32Array(p.length);
  for (let i = 0; i < p.length; i++) out[i] = p[i] / (p[i] < 0 ? 0x8000 : 0x7fff);
  return out;
}

/** Root-mean-square level of PCM16, as a fraction of full scale (0..1). */
export function rms(p: Int16Array): number {
  if (!p.length) return 0;
  let sum = 0;
  for (let i = 0; i < p.length; i++) {
    const s = p[i] / 32768;
    sum += s * s;
  }
  return Math.sqrt(sum / p.length);
}

// ---------------------------------------------------------------- resampler

/**
 * Streaming sample-rate converter. Downsampling averages each output sample's
 * span of input (a box filter — enough to keep speech from aliasing at the
 * 2:1 and 3:1 ratios a 48 kHz mic needs); upsampling interpolates linearly.
 * State carries across calls, so chunk boundaries don't click.
 */
export class Resampler {
  private readonly ratio: number;
  private carry = new Float32Array(0);
  private pos = 0;

  constructor(
    readonly fromRate: number,
    readonly toRate: number,
  ) {
    this.ratio = fromRate / toRate;
  }

  process(input: Float32Array): Float32Array {
    if (this.fromRate === this.toRate) return input.slice();
    const data = new Float32Array(this.carry.length + input.length);
    data.set(this.carry);
    data.set(input, this.carry.length);

    const r = this.ratio;
    const out: number[] = [];
    let p = this.pos;
    if (r > 1) {
      while (p + r <= data.length) {
        const a = Math.floor(p);
        const b = Math.max(a + 1, Math.floor(p + r));
        let sum = 0;
        for (let i = a; i < b; i++) sum += data[i];
        out.push(sum / (b - a));
        p += r;
      }
    } else {
      while (Math.floor(p) + 1 < data.length) {
        const i = Math.floor(p);
        const f = p - i;
        out.push(data[i] * (1 - f) + data[i + 1] * f);
        p += r;
      }
    }
    const consumed = Math.min(Math.floor(p), data.length);
    this.carry = data.slice(consumed);
    this.pos = p - consumed;
    return Float32Array.from(out);
  }
}

// ---------------------------------------------------------------- chunker

/** Collects samples into fixed-size PCM16 chunks. */
export class Chunker {
  private buf: Int16Array;
  private fill = 0;

  constructor(readonly size: number) {
    this.buf = new Int16Array(size);
  }

  push(samples: Int16Array): Int16Array[] {
    const out: Int16Array[] = [];
    let i = 0;
    while (i < samples.length) {
      const n = Math.min(this.size - this.fill, samples.length - i);
      this.buf.set(samples.subarray(i, i + n), this.fill);
      this.fill += n;
      i += n;
      if (this.fill === this.size) {
        out.push(this.buf);
        this.buf = new Int16Array(this.size);
        this.fill = 0;
      }
    }
    return out;
  }
}

// ---------------------------------------------------------------- gate

export type GateEvent = { type: "start" } | { type: "chunk"; pcm: Int16Array } | { type: "end" };

export interface GateOptions {
  /** Sample rate of the chunks pushed in. */
  rate: number;
  /** RMS (0..1) that counts as speech. */
  threshold?: number;
  /** Audio kept from before speech starts. */
  preRollMs?: number;
  /** Quiet this long closes the gate. */
  hangoverMs?: number;
  /** Silence sent after closing, so the server's turn detection sees the end. */
  tailMs?: number;
  /** Loud this long (consecutively) opens the gate — a single click doesn't. */
  minSpeechMs?: number;
}

/** About -38 dBFS: above a quiet room with noise suppression on, well below speech. */
export const DEFAULT_GATE_THRESHOLD = 0.012;

/**
 * Decides which chunks are worth sending. Pure: push chunks in, get back what
 * to send and when speech started and ended.
 */
export class SpeechGate {
  readonly rate: number;
  threshold: number;
  private readonly preRollMs: number;
  private readonly hangoverMs: number;
  private readonly tailMs: number;
  private readonly minSpeechMs: number;
  private open = false;
  private preRoll: Int16Array[] = [];
  private preRollLen = 0;
  private loudMs = 0;
  private quietMs = 0;

  constructor(o: GateOptions) {
    this.rate = o.rate;
    this.threshold = o.threshold ?? DEFAULT_GATE_THRESHOLD;
    this.preRollMs = o.preRollMs ?? 300;
    this.hangoverMs = o.hangoverMs ?? 700;
    this.tailMs = o.tailMs ?? 500;
    this.minSpeechMs = o.minSpeechMs ?? 60;
  }

  get isOpen(): boolean {
    return this.open;
  }

  push(chunk: Int16Array): GateEvent[] {
    const ms = (chunk.length / this.rate) * 1000;
    const loud = rms(chunk) >= this.threshold;
    const events: GateEvent[] = [];

    if (!this.open) {
      this.loudMs = loud ? this.loudMs + ms : 0;
      this.remember(chunk);
      if (this.loudMs >= this.minSpeechMs) {
        this.open = true;
        this.quietMs = 0;
        events.push({ type: "start" });
        for (const c of this.preRoll) events.push({ type: "chunk", pcm: c });
        this.preRoll = [];
        this.preRollLen = 0;
      }
      return events;
    }

    events.push({ type: "chunk", pcm: chunk });
    // Hysteresis: once open, quieter speech (trailing syllables) still counts.
    this.quietMs = rms(chunk) >= this.threshold * 0.6 ? 0 : this.quietMs + ms;
    if (this.quietMs >= this.hangoverMs) events.push(...this.close());
    return events;
  }

  /** Close now (mute, stop): tail of silence, then end. Nothing if already closed. */
  close(): GateEvent[] {
    if (!this.open) {
      this.reset();
      return [];
    }
    this.open = false;
    this.reset();
    const events: GateEvent[] = [];
    const tail = Math.round((this.tailMs / 1000) * this.rate);
    const step = Math.max(1, Math.round(this.rate / 10)); // 100 ms pieces
    for (let left = tail; left > 0; left -= step) events.push({ type: "chunk", pcm: new Int16Array(Math.min(step, left)) });
    events.push({ type: "end" });
    return events;
  }

  private reset(): void {
    this.preRoll = [];
    this.preRollLen = 0;
    this.loudMs = 0;
    this.quietMs = 0;
  }

  private remember(chunk: Int16Array): void {
    this.preRoll.push(chunk);
    this.preRollLen += chunk.length;
    const max = (this.preRollMs / 1000) * this.rate;
    while (this.preRoll.length > 1 && this.preRollLen - this.preRoll[0].length >= max) {
      this.preRollLen -= this.preRoll.shift()!.length;
    }
  }
}

// ---------------------------------------------------------------- microphone

export interface MicHandle {
  stop(): void;
  setMuted(muted: boolean): void;
  readonly muted: boolean;
}

export interface MicOptions {
  /** Rate the model wants (24000 OpenAI, 16000 Gemini). */
  rate: number;
  onChunk(pcm: Int16Array): void;
  onSpeechStart?(): void;
  onSpeechEnd?(): void;
  /** 0..1 level of every chunk, gate open or not — for a meter. */
  onLevel?(level: number): void;
  threshold?: number;
}

/** Chunk length sent to the model. */
export const MIC_CHUNK_MS = 40;

/** Ties resampler → chunker → gate to the callbacks; the Web Audio part feeds it floats. */
export class MicPipeline {
  private readonly resampler: Resampler;
  private readonly chunker: Chunker;
  readonly gate: SpeechGate;
  private mutedFlag = false;

  constructor(
    deviceRate: number,
    private readonly o: MicOptions,
  ) {
    this.resampler = new Resampler(deviceRate, o.rate);
    this.chunker = new Chunker(Math.round((o.rate * MIC_CHUNK_MS) / 1000));
    this.gate = new SpeechGate({ rate: o.rate, threshold: o.threshold });
  }

  get muted(): boolean {
    return this.mutedFlag;
  }

  setMuted(m: boolean): void {
    if (m === this.mutedFlag) return;
    this.mutedFlag = m;
    if (m) this.emit(this.gate.close());
  }

  feed(samples: Float32Array): void {
    const pcm = floatToPcm16(this.resampler.process(samples));
    for (const chunk of this.chunker.push(pcm)) {
      if (this.mutedFlag) {
        this.o.onLevel?.(0);
        continue;
      }
      this.o.onLevel?.(rms(chunk));
      this.emit(this.gate.push(chunk));
    }
  }

  /** Stopping mid-sentence still ends the turn cleanly. */
  finish(): void {
    this.emit(this.gate.close());
  }

  private emit(events: GateEvent[]): void {
    for (const e of events) {
      if (e.type === "start") this.o.onSpeechStart?.();
      else if (e.type === "chunk") this.o.onChunk(e.pcm);
      else this.o.onSpeechEnd?.();
    }
  }
}

/** Registered by public/live-mic-worklet.js. */
const WORKLET_NAME = "hs-live-mic";
/** Same origin as the page, which any script policy with 'self' allows. */
const WORKLET_URL = `${import.meta.env?.BASE_URL ?? "/"}live-mic-worklet.js`;

/**
 * Open the microphone. Echo cancellation keeps the model's own voice (from the
 * speakers) from opening the gate. Uses an AudioWorklet (served beside the
 * page), else a ScriptProcessorNode.
 */
export async function startMic(opts: MicOptions): Promise<MicHandle> {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error("This window can't use the microphone.");
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
  } catch (e) {
    const name = e instanceof DOMException ? e.name : "";
    if (name === "NotAllowedError" || name === "SecurityError") {
      throw new Error("Microphone access was blocked. Allow it for this app, then try again.");
    }
    if (name === "NotFoundError") throw new Error("No microphone was found.");
    throw new Error("Couldn't open the microphone.");
  }

  const ctx = new AudioContext();
  if (ctx.state === "suspended") await ctx.resume().catch(() => {});
  const pipeline = new MicPipeline(ctx.sampleRate, opts);
  const source = ctx.createMediaStreamSource(stream);
  const sink = ctx.createGain();
  sink.gain.value = 0; // keeps the graph pulled without playing the mic back
  sink.connect(ctx.destination);

  let node: AudioNode;
  let worklet: AudioWorkletNode | null = null;
  try {
    await ctx.audioWorklet.addModule(WORKLET_URL);
    const w = new AudioWorkletNode(ctx, WORKLET_NAME, { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1 });
    w.port.onmessage = (e: MessageEvent<Float32Array>) => pipeline.feed(e.data);
    node = worklet = w;
  } catch {
    const sp = ctx.createScriptProcessor(2048, 1, 1);
    sp.onaudioprocess = (e) => pipeline.feed(new Float32Array(e.inputBuffer.getChannelData(0)));
    node = sp;
  }
  source.connect(node);
  node.connect(sink);

  let stopped = false;
  return {
    stop() {
      if (stopped) return;
      stopped = true;
      pipeline.finish();
      try {
        source.disconnect();
        node.disconnect();
      } catch {
        /* already disconnected */
      }
      if (worklet) worklet.port.onmessage = null;
      for (const t of stream.getTracks()) t.stop();
      void ctx.close().catch(() => {});
    },
    setMuted(m: boolean) {
      pipeline.setMuted(m);
    },
    get muted() {
      return pipeline.muted;
    },
  };
}

// ---------------------------------------------------------------- player

export interface PcmPlayer {
  play(pcm: Int16Array, sampleRate: number): void;
  /** Cut playback now and drop everything queued (barge-in). */
  stop(): void;
  close(): void;
  readonly playing: boolean;
}

/** The slice of AudioContext the player uses — tests pass a fake. */
export interface PlayerContext {
  readonly currentTime: number;
  readonly state: string;
  readonly destination: unknown;
  resume(): Promise<void>;
  close(): Promise<void>;
  createBuffer(channels: number, length: number, sampleRate: number): {
    readonly duration: number;
    getChannelData(channel: number): Float32Array;
  };
  createBufferSource(): {
    buffer: unknown;
    onended: (() => void) | null;
    connect(dest: unknown): unknown;
    start(when?: number): void;
    stop(when?: number): void;
  };
}

/** Lead time before the first chunk of a reply, so the next chunk is there before this one ends. */
const PLAY_LEAD_S = 0.06;

/**
 * Plays streamed PCM chunks back to back. Each chunk is scheduled at the end of
 * the previous one, so network jitter doesn't leave gaps as long as chunks
 * arrive faster than real time (they do).
 */
export function createPlayer(makeContext: () => PlayerContext = () => new AudioContext() as unknown as PlayerContext): PcmPlayer {
  let ctx: PlayerContext | null = null;
  let nextAt = 0;
  const live = new Set<ReturnType<PlayerContext["createBufferSource"]>>();

  return {
    play(pcm, sampleRate) {
      if (!pcm.length) return;
      ctx ??= makeContext();
      if (ctx.state === "suspended") void ctx.resume().catch(() => {});
      const buf = ctx.createBuffer(1, pcm.length, sampleRate);
      buf.getChannelData(0).set(pcm16ToFloat(pcm));
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(ctx.destination);
      const now = ctx.currentTime;
      if (nextAt < now + 0.005) nextAt = now + PLAY_LEAD_S;
      src.start(nextAt);
      nextAt += buf.duration;
      live.add(src);
      src.onended = () => live.delete(src);
    },
    stop() {
      for (const s of live) {
        s.onended = null;
        try {
          s.stop();
        } catch {
          /* not started yet / already stopped */
        }
      }
      live.clear();
      nextAt = 0;
    },
    close() {
      this.stop();
      const c = ctx;
      ctx = null;
      void c?.close().catch(() => {});
    },
    get playing() {
      return live.size > 0;
    },
  };
}
