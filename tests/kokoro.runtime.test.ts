/**
 * Where Kokoro's ONNX Runtime comes from.
 *
 * transformers.js points ONNX Runtime at cdn.jsdelivr.net unless told
 * otherwise, and with that prefix set the runtime `import()`s its loader from
 * the CDN — blocked by the desktop CSP, and a network dependency for an
 * offline voice. The desktop must clear it before the model loads; the web
 * build keeps the CDN on purpose.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const CDN = "https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1/dist/";

const state = vi.hoisted(() => ({
  // Stands in for transformers.js's env.backends.onnx.wasm.wasmPaths.
  wasmPaths: undefined as unknown,
  seenAtLoad: "not loaded" as unknown,
}));

vi.mock("kokoro-js", () => ({
  // Same shape as kokoro-js's real export: a setter that writes through.
  env: {
    set wasmPaths(v: unknown) {
      state.wasmPaths = v;
    },
    get wasmPaths() {
      return state.wasmPaths;
    },
  },
  KokoroTTS: {
    from_pretrained: vi.fn(async () => {
      state.seenAtLoad = state.wasmPaths;
      return { generate: async () => ({ toBlob: () => new Blob() }) };
    }),
  },
}));

const g = globalThis as unknown as { __HS_WEB__?: boolean };

beforeEach(() => {
  vi.resetModules(); // kokoro.ts caches the loaded model; start each test cold
  state.wasmPaths = CDN; // what transformers.js sets when it's first imported
  state.seenAtLoad = "not loaded";
});

afterEach(() => {
  delete g.__HS_WEB__;
});

describe("Kokoro's ONNX Runtime", () => {
  it("desktop: the CDN default is cleared before the model loads", async () => {
    const { loadKokoro } = await import("../src/lib/kokoro");
    await loadKokoro();

    expect(state.seenAtLoad).toBeUndefined();
  });

  it("web: the CDN default is left alone", async () => {
    g.__HS_WEB__ = true;
    const { loadKokoro } = await import("../src/lib/kokoro");
    await loadKokoro();

    expect(state.seenAtLoad).toBe(CDN);
  });
});
