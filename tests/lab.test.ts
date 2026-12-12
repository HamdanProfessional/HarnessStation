import { describe, expect, it } from "vitest";
import {
  estimateQuantMB,
  parseGguf,
  parseTrainingDataset,
  quantizeCommand,
  trainingCommand,
} from "../src/lib/lab";

/** Build the smallest valid GGUF header with one tensor and three metadata keys. */
function sampleGguf(): { bytes: Uint8Array; fileSize: number } {
  const chunks: Uint8Array[] = [];
  const enc = new TextEncoder();
  const push = (b: Uint8Array) => chunks.push(b);
  const u32 = (n: number) => {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, n, true);
    push(b);
  };
  const u64 = (n: number) => {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigUint64(0, BigInt(n), true);
    push(b);
  };
  const str = (s: string) => {
    const b = enc.encode(s);
    u64(b.length);
    push(b);
  };
  const kv = (key: string, type: number, value: (() => void)) => {
    str(key);
    u32(type);
    value();
  };

  u32(0x46554747); // GGUF
  u32(3); // version
  u64(1); // tensor count
  u64(3); // metadata count
  kv("general.architecture", 8, () => str("llama"));
  kv("llama.context_length", 4, () => u32(4096));
  kv("general.alignment", 4, () => u32(32));
  str("token_embd.weight");
  u32(2); // dims
  u64(10);
  u64(5);
  u32(12); // Q4_K
  u64(0); // offset

  const header = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) {
    header.set(c, at);
    at += c.length;
  }
  const dataStart = Math.ceil(at / 32) * 32;
  const fileSize = dataStart + 100;
  const bytes = new Uint8Array(fileSize);
  bytes.set(header);
  return { bytes, fileSize };
}

describe("GGUF inspection", () => {
  it("reads metadata, tensor shape and quantization", () => {
    const { bytes, fileSize } = sampleGguf();
    const info = parseGguf(bytes, fileSize, "sample.gguf");
    expect(info.version).toBe(3);
    expect(info.tensorCount).toBe(1);
    expect(info.architecture).toBe("llama");
    expect(info.contextLength).toBe(4096);
    expect(info.parameterCount).toBe(50);
    expect(info.quantization).toBe("Q4_K");
    expect(info.tensors[0]).toMatchObject({ name: "token_embd.weight", type: "Q4_K", dims: [10, 5] });
    expect(info.tensors[0].bytes).toBe(100);
  });

  it("rejects a file that is not GGUF", () => {
    expect(() => parseGguf(new Uint8Array(64))).toThrow(/bad magic/i);
  });
});

describe("training dataset", () => {
  it("accepts messages and prompt/completion rows and reports stats", () => {
    const text = [
      JSON.stringify({ messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }] }),
      JSON.stringify({ prompt: "two", completion: "three" }),
    ].join("\n");
    const { examples, stats } = parseTrainingDataset(text);
    expect(stats.examples).toBe(2);
    expect(stats.messages).toBe(4);
    expect(stats.errors).toEqual([]);
    expect(stats.approxTokens).toBeGreaterThan(0);
    expect(examples[0].messages[1].content).toBe("hello");
  });

  it("reports bad JSON and malformed rows without throwing", () => {
    const { stats } = parseTrainingDataset('not json\n{"messages":[]}\n{"x":1}');
    expect(stats.examples).toBe(0);
    expect(stats.errors.length).toBe(3);
  });
});

describe("lab commands", () => {
  it("estimates quant sizes and builds commands", () => {
    expect(estimateQuantMB(7_000_000_000, 4.5)).toBeGreaterThan(4_000);
    expect(quantizeCommand("in.gguf", "out.gguf", "Q4_K_M")).toContain("llama-quantize");
    expect(
      trainingCommand({
        baseModel: "base.gguf",
        datasetPath: "train.jsonl",
        outputPath: "lora.gguf",
        rank: 16,
        alpha: 32,
        learningRate: 1e-4,
        epochs: 3,
        ctx: 4096,
        batch: 1,
        threads: 8,
      }),
    ).toContain("--lora-r 16");
  });
});
