/**
 * Lab helpers: GGUF inspection, training-dataset validation and command plans.
 *
 * Everything here is pure and testable; the Lab view only renders it. The GGUF
 * parser reads the header/metadata/tensor table, never tensor data — a 4 GB
 * model can be inspected from its first few megabytes.
 */

// ---------- GGUF ----------

const GGUF_MAGIC = 0x46554747; // "GGUF" little-endian
const MAX_METADATA_BYTES = 64 * 1024 * 1024;

const VALUE_TYPES = [
  "UINT8",
  "INT8",
  "UINT16",
  "INT16",
  "UINT32",
  "INT32",
  "FLOAT32",
  "BOOL",
  "STRING",
  "ARRAY",
  "UINT64",
  "INT64",
  "FLOAT64",
] as const;

/** GGML tensor types -> display name and bits per element. Unknown types are shown raw. */
const TENSOR_TYPES: Record<number, { name: string; bits: number }> = {
  0: { name: "F32", bits: 32 },
  1: { name: "F16", bits: 16 },
  2: { name: "Q4_0", bits: 4.5 },
  3: { name: "Q4_1", bits: 5 },
  6: { name: "Q5_0", bits: 5.5 },
  7: { name: "Q5_1", bits: 6 },
  8: { name: "Q8_0", bits: 8.5 },
  9: { name: "Q8_1", bits: 8.5 },
  10: { name: "Q2_K", bits: 2.5625 },
  11: { name: "Q3_K", bits: 3.4375 },
  12: { name: "Q4_K", bits: 4.5 },
  13: { name: "Q5_K", bits: 5.5 },
  14: { name: "Q6_K", bits: 6.5625 },
  15: { name: "Q8_K", bits: 8.5 },
  16: { name: "IQ2_XXS", bits: 2.0625 },
  17: { name: "IQ2_XS", bits: 2.3125 },
  18: { name: "IQ3_XXS", bits: 3.0625 },
  19: { name: "IQ1_S", bits: 1.5625 },
  20: { name: "IQ4_NL", bits: 4.5 },
  21: { name: "IQ3_S", bits: 3.4375 },
  22: { name: "IQ2_S", bits: 2.5 },
  23: { name: "IQ4_XS", bits: 4.25 },
  24: { name: "I8", bits: 8 },
  25: { name: "I16", bits: 16 },
  26: { name: "I32", bits: 32 },
  27: { name: "I64", bits: 64 },
  28: { name: "F64", bits: 64 },
  29: { name: "IQ1_M", bits: 1.75 },
  30: { name: "BF16", bits: 16 },
  34: { name: "TQ1_0", bits: 1.6875 },
  35: { name: "TQ2_0", bits: 2.0625 },
  39: { name: "MXFP4", bits: 4.25 },
};

export interface GgufValue {
  key: string;
  type: string;
  /** A scalar, or a summary string for arrays. */
  value: string | number | boolean;
}

export interface GgufTensor {
  name: string;
  dims: number[];
  typeId: number;
  type: string;
  bits: number;
  offset: number;
  bytes: number;
}

export interface GgufTypeShare {
  type: string;
  tensors: number;
  bytes: number;
  percent: number;
}

export interface GgufInfo {
  fileName: string;
  version: number;
  tensorCount: number;
  metadata: GgufValue[];
  architecture: string;
  contextLength: number | null;
  embeddingLength: number | null;
  blockCount: number | null;
  quantization: string;
  parameterCount: number;
  fileSize: number;
  tensorBytes: number;
  typeShares: GgufTypeShare[];
  tensors: GgufTensor[];
  warnings: string[];
}

class Reader {
  offset = 0;
  private view: DataView;

  constructor(
    private bytes: Uint8Array,
    private metadataStart = 0,
  ) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  private check(n: number) {
    if (n < 0 || this.offset + n > this.bytes.length) {
      throw new Error(
        `GGUF metadata is larger than the ${Math.round(MAX_METADATA_BYTES / 1024 / 1024)} MB Lab reads. ` +
          "This is unusual; the file may be corrupt or use a very large tokenizer.",
      );
    }
    if (this.offset - this.metadataStart > MAX_METADATA_BYTES) {
      throw new Error("GGUF metadata is too large to inspect in the browser.");
    }
  }

  u8(): number {
    this.check(1);
    const v = this.view.getUint8(this.offset);
    this.offset += 1;
    return v;
  }

  i8(): number {
    this.check(1);
    const v = this.view.getInt8(this.offset);
    this.offset += 1;
    return v;
  }

  u16(): number {
    this.check(2);
    const v = this.view.getUint16(this.offset, true);
    this.offset += 2;
    return v;
  }

  i16(): number {
    this.check(2);
    const v = this.view.getInt16(this.offset, true);
    this.offset += 2;
    return v;
  }

  u32(): number {
    this.check(4);
    const v = this.view.getUint32(this.offset, true);
    this.offset += 4;
    return v;
  }

  i32(): number {
    this.check(4);
    const v = this.view.getInt32(this.offset, true);
    this.offset += 4;
    return v;
  }

  u64(): number {
    this.check(8);
    const v = this.view.getBigUint64(this.offset, true);
    this.offset += 8;
    if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("GGUF value exceeds JS safe integer range.");
    return Number(v);
  }

  i64(): number {
    this.check(8);
    const v = this.view.getBigInt64(this.offset, true);
    this.offset += 8;
    if (v > BigInt(Number.MAX_SAFE_INTEGER) || v < BigInt(Number.MIN_SAFE_INTEGER)) {
      throw new Error("GGUF value exceeds JS safe integer range.");
    }
    return Number(v);
  }

  f32(): number {
    this.check(4);
    const v = this.view.getFloat32(this.offset, true);
    this.offset += 4;
    return v;
  }

  f64(): number {
    this.check(8);
    const v = this.view.getFloat64(this.offset, true);
    this.offset += 8;
    return v;
  }

  string(): string {
    const len = this.u64();
    if (len < 0 || len > this.bytes.length || len > MAX_METADATA_BYTES) {
      throw new Error("GGUF string length is out of range.");
    }
    this.check(len);
    const v = new TextDecoder().decode(this.bytes.subarray(this.offset, this.offset + len));
    this.offset += len;
    return v;
  }

  value(type: number): string | number | boolean {
    switch (type) {
      case 0:
        return this.u8();
      case 1:
        return this.i8();
      case 2:
        return this.u16();
      case 3:
        return this.i16();
      case 4:
        return this.u32();
      case 5:
        return this.i32();
      case 6:
        return this.f32();
      case 7:
        return this.u8() !== 0;
      case 8:
        return this.string();
      case 9: {
        const elemType = this.u32();
        const count = this.u64();
        if (count > 5_000_000) throw new Error("GGUF metadata array is too large.");
        for (let i = 0; i < count; i++) this.value(elemType);
        return `[${count} × ${VALUE_TYPES[elemType] ?? `type ${elemType}`}]`;
      }
      case 10:
        return this.u64();
      case 11:
        return this.i64();
      case 12:
        return this.f64();
      default:
        throw new Error(`Unknown GGUF metadata type ${type}.`);
    }
  }
}

const align = (n: number, a: number) => (a > 1 ? Math.ceil(n / a) * a : n);

/** Parse a GGUF header from its leading bytes. `fileSize` is the full on-disk size. */
export function parseGguf(bytes: Uint8Array, fileSize = bytes.length, fileName = "model.gguf"): GgufInfo {
  const r = new Reader(bytes);
  if (r.u32() !== GGUF_MAGIC) throw new Error("Not a GGUF file (bad magic).");
  const version = r.u32();
  if (version < 2 || version > 3) {
    throw new Error(`GGUF version ${version} is not supported (expected 2 or 3).`);
  }
  const tensorCount = r.u64();
  const metadataCount = r.u64();
  if (tensorCount > 100_000 || metadataCount > 100_000) throw new Error("GGUF header counts look corrupt.");

  const metadata: GgufValue[] = [];
  let alignment = 32;
  for (let i = 0; i < metadataCount; i++) {
    const key = r.string();
    const valueType = r.u32();
    const value = r.value(valueType);
    metadata.push({ key, type: VALUE_TYPES[valueType] ?? `type ${valueType}`, value });
    if (key === "general.alignment" && typeof value === "number" && value > 0) alignment = value;
  }

  const tensors: GgufTensor[] = [];
  for (let i = 0; i < tensorCount; i++) {
    const name = r.string();
    const nDims = r.u32();
    if (nDims > 8) throw new Error(`Tensor ${name} has an implausible ${nDims} dimensions.`);
    const dims: number[] = [];
    for (let d = 0; d < nDims; d++) dims.push(r.u64());
    const typeId = r.u32();
    const offset = r.u64();
    const meta = TENSOR_TYPES[typeId] ?? { name: `TYPE_${typeId}`, bits: 0 };
    tensors.push({ name, dims, typeId, type: meta.name, bits: meta.bits, offset, bytes: 0 });
  }

  const dataStart = align(r.offset, alignment);
  const sorted = [...tensors].sort((a, b) => a.offset - b.offset);
  for (let i = 0; i < sorted.length; i++) {
    const t = sorted[i];
    const end = i + 1 < sorted.length ? dataStart + sorted[i + 1].offset : fileSize;
    t.bytes = Math.max(0, end - (dataStart + t.offset));
  }

  let parameterCount = 0;
  for (const t of tensors) {
    if (!t.dims.length) continue;
    const n = t.dims.reduce((a, b) => a * b, 1);
    if (Number.isFinite(n)) parameterCount += n;
  }

  const byType = new Map<string, { tensors: number; bytes: number }>();
  let tensorBytes = 0;
  for (const t of tensors) {
    tensorBytes += t.bytes;
    const row = byType.get(t.type) ?? { tensors: 0, bytes: 0 };
    row.tensors++;
    row.bytes += t.bytes;
    byType.set(t.type, row);
  }
  const typeShares = [...byType.entries()]
    .map(([type, v]) => ({
      type,
      tensors: v.tensors,
      bytes: v.bytes,
      percent: tensorBytes ? (v.bytes / tensorBytes) * 100 : 0,
    }))
    .sort((a, b) => b.bytes - a.bytes);

  const meta = (key: string) => metadata.find((m) => m.key === key)?.value;
  const architecture = String(meta("general.architecture") ?? "");
  const numberMeta = (key: string): number | null => {
    const v = meta(key);
    return typeof v === "number" && Number.isFinite(v) ? v : null;
  };
  const contextLength = numberMeta(`${architecture}.context_length`);
  const embeddingLength = numberMeta(`${architecture}.embedding_length`);
  const blockCount = numberMeta(`${architecture}.block_count`);
  const quantization = typeShares[0]?.type ?? "unknown";

  const warnings: string[] = [];
  if (tensorBytes === 0) warnings.push("No tensor bytes were measured — the file may be truncated.");
  if (typeShares.some((s) => s.type.startsWith("TYPE_"))) {
    warnings.push("Some tensor types are newer than this Lab build; their names are shown as TYPE_n.");
  }

  return {
    fileName,
    version,
    tensorCount,
    metadata,
    architecture,
    contextLength,
    embeddingLength,
    blockCount,
    quantization,
    parameterCount,
    fileSize,
    tensorBytes,
    typeShares,
    tensors,
    warnings,
  };
}

/** Read the first 64 MB of a File and inspect it. Tensor data is never loaded. */
export async function inspectGgufFile(file: File): Promise<GgufInfo> {
  if (!/\.gguf$/i.test(file.name)) throw new Error("Choose a .gguf file.");
  if (file.size < 24) throw new Error("That file is too small to be GGUF.");
  const head = file.slice(0, MAX_METADATA_BYTES);
  const bytes = new Uint8Array(await head.arrayBuffer());
  return parseGguf(bytes, file.size, file.name);
}

// ---------- training data ----------

export interface TrainingMessage {
  role: string;
  content: string;
}

export interface TrainingExample {
  messages: TrainingMessage[];
}

export interface DatasetStats {
  examples: number;
  messages: number;
  chars: number;
  approxTokens: number;
  errors: string[];
}

/** Parse JSONL chat examples; also accepts `{"prompt": "...", "completion": "..."}`. */
export function parseTrainingDataset(text: string): {
  examples: TrainingExample[];
  stats: DatasetStats;
} {
  const examples: TrainingExample[] = [];
  const errors: string[] = [];
  let chars = 0;
  let messages = 0;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      if (errors.length < 20) errors.push(`Line ${i + 1}: not valid JSON.`);
      continue;
    }
    if (!row || typeof row !== "object") {
      if (errors.length < 20) errors.push(`Line ${i + 1}: expected an object.`);
      continue;
    }
    const obj = row as Record<string, unknown>;
    let msgs: TrainingMessage[] | null = null;
    if (Array.isArray(obj.messages)) {
      const parsed: TrainingMessage[] = [];
      for (const m of obj.messages) {
        if (!m || typeof m !== "object") continue;
        const mm = m as Record<string, unknown>;
        if (typeof mm.role !== "string" || typeof mm.content !== "string") continue;
        parsed.push({ role: mm.role, content: mm.content });
      }
      if (parsed.length) msgs = parsed;
    } else if (typeof obj.prompt === "string" && typeof obj.completion === "string") {
      msgs = [
        { role: "user", content: obj.prompt },
        { role: "assistant", content: obj.completion },
      ];
    }
    if (!msgs) {
      if (errors.length < 20) errors.push(`Line ${i + 1}: needs messages[] or prompt/completion.`);
      continue;
    }
    examples.push({ messages: msgs });
    messages += msgs.length;
    for (const m of msgs) chars += m.role.length + m.content.length;
  }
  return {
    examples,
    stats: {
      examples: examples.length,
      messages,
      chars,
      approxTokens: Math.ceil(chars / 4),
      errors,
    },
  };
}

export interface TrainingConfig {
  baseModel: string;
  datasetPath: string;
  outputPath: string;
  rank: number;
  alpha: number;
  learningRate: number;
  epochs: number;
  ctx: number;
  batch: number;
  threads: number;
}

/** A copy-ready llama.cpp fine-tune command. Flags vary slightly by build. */
export function trainingCommand(c: TrainingConfig): string {
  return [
    "llama-finetune",
    `--model-base "${c.baseModel}"`,
    `--train-data "${c.datasetPath}"`,
    `--lora-out "${c.outputPath}"`,
    `--lora-r ${c.rank}`,
    `--lora-alpha ${c.alpha}`,
    `--learning-rate ${c.learningRate}`,
    `--num-epochs ${c.epochs}`,
    `--ctx ${c.ctx}`,
    `--batch-size ${c.batch}`,
    `--threads ${c.threads}`,
  ].join(" ");
}

// ---------- quantization ----------

export interface QuantOption {
  id: string;
  label: string;
  bits: number;
  note: string;
}

export const QUANT_OPTIONS: QuantOption[] = [
  { id: "Q2_K", label: "Q2_K", bits: 2.56, note: "Smallest; visible quality loss." },
  { id: "Q3_K_M", label: "Q3_K_M", bits: 3.44, note: "Small, decent for tight RAM." },
  { id: "Q4_0", label: "Q4_0", bits: 4.5, note: "Very compatible legacy 4-bit." },
  { id: "Q4_K_M", label: "Q4_K_M", bits: 4.5, note: "The usual default trade-off." },
  { id: "Q5_K_M", label: "Q5_K_M", bits: 5.5, note: "Better quality, more memory." },
  { id: "Q6_K", label: "Q6_K", bits: 6.56, note: "Near-lossless for most uses." },
  { id: "Q8_0", label: "Q8_0", bits: 8.5, note: "Large; close to the source." },
  { id: "F16", label: "F16", bits: 16, note: "Half precision; very large." },
];

/** Rough output size: parameters × bits/8, with 10% for metadata and alignment. */
export function estimateQuantMB(parameterCount: number, bits: number): number {
  if (!parameterCount || !bits) return 0;
  return Math.round(((parameterCount * bits) / 8 / 1_000_000) * 1.1);
}

export function quantizeCommand(source: string, output: string, type: string): string {
  return `llama-quantize "${source}" "${output}" ${type}`;
}

// ---------- export ----------

export function downloadText(fileName: string, text: string, mime = "application/octet-stream"): void {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
