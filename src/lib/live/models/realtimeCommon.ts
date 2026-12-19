/**
 * Shared plumbing for the realtime adapters (OpenAI Realtime, Gemini Live):
 * the socket seam tests plug a fake into, PCM16 <-> base64, and frame decoding.
 */

/** The part of the browser WebSocket the adapters use — so tests can pass a fake. */
export interface WebSocketLike {
  readyState: number;
  send(data: string): void;
  close(): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null;
}

export type SocketFactory = (url: string, protocols?: string[]) => WebSocketLike;

export const WS_OPEN = 1;

/** The real thing. Binary frames arrive as ArrayBuffer so most decode synchronously. */
export const browserSocket: SocketFactory = (url, protocols) => {
  const ws = new WebSocket(url, protocols);
  ws.binaryType = "arraybuffer";
  return ws as unknown as WebSocketLike;
};

/** How long connect() waits for the server to accept the session setup. */
export const CONNECT_TIMEOUT_MS = 10_000;

// ---------------------------------------------------------------- base64

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64_INDEX = (() => {
  const t = new Int16Array(128).fill(-1);
  for (let i = 0; i < B64.length; i++) t[B64.charCodeAt(i)] = i;
  t["-".charCodeAt(0)] = 62; // base64url, just in case
  t["_".charCodeAt(0)] = 63;
  return t;
})();

/** Bytes → base64, without btoa's string-building limits on large chunks. */
export function bytesToBase64(bytes: Uint8Array): string {
  let out = "";
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + B64[(n >> 6) & 63] + B64[n & 63];
  }
  const rest = bytes.length - i;
  if (rest === 1) {
    const n = bytes[i] << 16;
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + "==";
  } else if (rest === 2) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8);
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + B64[(n >> 6) & 63] + "=";
  }
  return out;
}

/** base64 (standard or url-safe, padded or not, whitespace ignored) → bytes. */
export function base64ToBytes(b64: string): Uint8Array {
  const clean = b64.replace(/[^A-Za-z0-9+/\-_]/g, "");
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let o = 0;
  let acc = 0;
  let bits = 0;
  for (let i = 0; i < clean.length; i++) {
    const v = B64_INDEX[clean.charCodeAt(i)];
    if (v < 0) continue;
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[o++] = (acc >> bits) & 0xff;
    }
  }
  return o === out.length ? out : out.subarray(0, o);
}

// ---------------------------------------------------------------- PCM16

/** 16-bit mono PCM → base64 of its little-endian bytes (what both APIs expect). */
export function pcm16ToBase64(pcm: Int16Array): string {
  const bytes = new Uint8Array(pcm.length * 2);
  for (let i = 0; i < pcm.length; i++) {
    const s = pcm[i];
    bytes[i * 2] = s & 0xff;
    bytes[i * 2 + 1] = (s >> 8) & 0xff;
  }
  return bytesToBase64(bytes);
}

/** base64 little-endian PCM16 → samples. A trailing odd byte is dropped. */
export function base64ToPcm16(b64: string): Int16Array {
  const bytes = base64ToBytes(b64);
  const out = new Int16Array(bytes.length >> 1);
  for (let i = 0; i < out.length; i++) {
    const v = bytes[i * 2] | (bytes[i * 2 + 1] << 8);
    out[i] = v >= 0x8000 ? v - 0x10000 : v;
  }
  return out;
}

/** "data:image/jpeg;base64,AAAA" → { mimeType, data }. Null for anything else. */
export function parseDataUrl(url: string): { mimeType: string; data: string } | null {
  const m = /^data:([^;,]+)(?:;[^,]*)?;base64,(.*)$/s.exec(url);
  return m ? { mimeType: m[1], data: m[2] } : null;
}

// ---------------------------------------------------------------- frames

/**
 * A WebSocket message's payload as text. Strings and ArrayBuffers decode
 * synchronously; a Blob (Gemini's frames, when binaryType wasn't set) needs a
 * promise — the caller keeps order with {@link FrameQueue}.
 */
export function frameText(data: unknown): string | Promise<string> {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(data));
  if (ArrayBuffer.isView(data)) {
    return new TextDecoder().decode(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  }
  if (data && typeof (data as Blob).text === "function") return (data as Blob).text();
  return String(data);
}

/**
 * Delivers parsed JSON frames in arrival order, synchronously while every frame
 * so far was synchronous, and through a promise chain once one wasn't.
 */
export class FrameQueue {
  private chain: Promise<void> | null = null;
  private pending = 0;
  constructor(
    private readonly handle: (msg: Record<string, unknown>) => void,
    private readonly onBadFrame: (err: unknown) => void,
  ) {}

  push(data: unknown): void {
    const text = frameText(data);
    if (typeof text === "string" && !this.chain) {
      this.deliver(text);
      return;
    }
    this.pending++;
    this.chain = (this.chain ?? Promise.resolve())
      .then(() => text)
      .then((t) => this.deliver(t))
      .catch((e) => this.onBadFrame(e))
      .finally(() => {
        if (--this.pending === 0) this.chain = null;
      });
  }

  /** Resolves once every queued frame has been handled (tests). */
  drain(): Promise<void> {
    return this.chain ?? Promise.resolve();
  }

  private deliver(text: string): void {
    let msg: unknown;
    try {
      msg = JSON.parse(text);
    } catch (e) {
      this.onBadFrame(e);
      return;
    }
    if (msg && typeof msg === "object") this.handle(msg as Record<string, unknown>);
  }
}

/** Parse a tool call's JSON arguments; anything unparseable becomes {}. */
export function parseArgs(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw !== "string" || !raw.trim()) return {};
  try {
    const v = JSON.parse(raw);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** Trim a server message to something a person can read in a toast. */
export function plain(msg: unknown, fallback: string): string {
  const s = typeof msg === "string" ? msg.replace(/\s+/g, " ").trim() : "";
  if (!s) return fallback;
  return s.length > 180 ? s.slice(0, 177) + "…" : s;
}
