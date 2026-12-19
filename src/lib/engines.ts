/**
 * Which llama.cpp lineage a local engine directory holds.
 *
 * Both build a binary called `llama-server`, both serve an OpenAI-compatible
 * API, and both take most of the same flags — so everything downstream of the
 * launch is shared. The differences are confined to two places: how you *get*
 * the engine (this file) and what its command line accepts (`launch_flag_args`
 * in src-tauri/src/local.rs, which is where the translation is tested).
 */

export type EngineKind = "llama.cpp" | "ik_llama";

export const ENGINE_LABEL: Record<EngineKind, string> = {
  "llama.cpp": "llama.cpp",
  ik_llama: "ik_llama.cpp",
};

export const ENGINE_BLURB: Record<EngineKind, string> = {
  "llama.cpp": "Upstream. Downloaded for you, CUDA or Vulkan when a GPU is present.",
  ik_llama: "CPU-focused fork. Faster prompt processing and quantized matmul on CPU — you build it yourself.",
};

/**
 * Engine directories are named after what produced them, so the lineage is
 * recoverable from the path alone and doesn't need a sidecar file.
 * `installEngine` writes `engines/llama.cpp-<tag>-<kind>`; an ik_llama engine
 * is whatever directory the user points at, so the check is on the name rather
 * than an exact prefix.
 */
export function engineKindOf(dir: string): EngineKind {
  return /ik[_-]?llama/i.test(dir) ? "ik_llama" : "llama.cpp";
}

export const isIk = (k: EngineKind) => k === "ik_llama";

/**
 * The llama.cpp build number in an installed engine's name or a release tag
 * (`engines/llama.cpp-b13368-cuda-12.4` → 13368), or null when there isn't one.
 */
export function engineBuild(dirOrTag: string): number | null {
  const m = /(?:^|[-/])b(\d{3,})(?=-|$)/i.exec(dirOrTag);
  return m ? Number(m[1]) : null;
}

/**
 * Installed engines, newest build first. A plain string sort put b9800 ahead
 * of b13368, so an update was installed and then never used.
 */
export function newestEngineFirst(dirs: string[]): string[] {
  return [...dirs].sort((a, b) => {
    const x = engineBuild(a);
    const y = engineBuild(b);
    if (x !== y) return (y ?? -1) - (x ?? -1);
    return b.localeCompare(a);
  });
}

/** "llama.cpp b13368 · CUDA 12.4" for `engines/llama.cpp-b13368-cuda-12.4`. */
export function engineLabel(dir: string): string {
  const m = /llama\.cpp-(b\d+)-(.+)$/i.exec(dir.replace(/[\\/]+$/, ""));
  if (!m) return dir.replace(/^engines[\\/]/, "");
  const kind = m[2]
    .replace(/^cuda-?/i, "CUDA ")
    .replace(/^vulkan$/i, "Vulkan")
    .replace(/^cpu$/i, "CPU")
    .trim();
  return `llama.cpp ${m[1]} · ${kind}`;
}

/**
 * The oldest llama.cpp build that can load a model, judged from its file name,
 * or null when any build will do. Loading on an older engine fails with an
 * unknown-architecture error that otherwise looks like running out of memory.
 */
export function minEngineBuildFor(file: string): number | null {
  // LFM3 (and its Omni and Audio variants): support landed in b11960.
  if (/lfm-?3/i.test(file)) return 11960;
  return null;
}

/**
 * Launch settings a model needs to behave, judged from its file name.
 * LFM3-Omni and LFM3-Audio aren't trained to reason: Liquid's docs run them
 * with `--reasoning off`, so each turn opens with an empty think block instead
 * of one left open for thinking the model never does.
 */
export function modelLaunchHints(file: string): { reasoningOff?: boolean } {
  return /lfm-?3.*(omni|audio)/i.test(file) ? { reasoningOff: true } : {};
}

/**
 * The least context a model is useful with, or null for no opinion. A voice
 * conversation keeps every second of what was said and spoken back in the
 * context, so the chat default of 4096 runs out within a few exchanges.
 */
export function minContextFor(file: string): number | null {
  return /lfm-?3.*(omni|audio)/i.test(file) ? VOICE_MIN_CTX : null;
}
export const VOICE_MIN_CTX = 16_384;

/**
 * Whether the engine takes the `--spec-draft-*` tuning flags alongside MTP.
 *
 * Upstream does. ik_llama has MTP — it names the stage `mtp` rather than
 * `draft-mtp` — but tunes stages with an inline `key=value` syntax on
 * `--spec-type` instead, and has no `--spec-draft-*` flags at all. The draft
 * number box is therefore hidden rather than ignored on the fork.
 */
export const supportsMtpTuning = (k: EngineKind) => !isIk(k);

/**
 * Whether auto-fit is on by default and can be switched off with a flag.
 *
 * Upstream: on by default, `--fit off` disables. The fork: off by default,
 * bare `--fit` opts in — so there is nothing for a "disable auto-fit" control
 * to do there.
 */
export const supportsFitOff = (k: EngineKind) => !isIk(k);

/** Where a user-supplied ik_llama build lives. Absolute; empty when unset. */
const IK_DIR_KEY = "hs-ik-llama-dir";

export const ikDir = (): string => localStorage.getItem(IK_DIR_KEY) ?? "";

export function setIkDir(dir: string): void {
  const clean = normalizeEngineDir(dir);
  if (clean) localStorage.setItem(IK_DIR_KEY, clean);
  else localStorage.removeItem(IK_DIR_KEY);
}

/**
 * Tidy a hand-typed path.
 *
 * There is no native folder picker in the app, so this arrives as pasted text —
 * and the two things Windows users paste are a quoted path (from "Copy as
 * path", which includes the quotes) and one with a trailing separator. Both
 * would resolve to nothing.
 */
export function normalizeEngineDir(raw: string): string {
  let s = raw.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) s = s.slice(1, -1).trim();
  s = s.replace(/[\\/]+$/, "");
  return s;
}

/**
 * ik_llama.cpp publishes no binaries — its GitHub releases carry no assets, and
 * the README says to compile locally. So there is no download button for it,
 * and pretending otherwise would just fail at the first fetch. This is the
 * build, verbatim, for the CPU-only case it exists to serve.
 *
 * `-DGGML_NATIVE=ON` is the flag that matters: without it the IQK quantized
 * GEMM kernels fall back to a generic path and the fork loses most of its
 * reason to exist.
 */
export const IK_BUILD_STEPS = [
  "git clone https://github.com/ikawrakow/ik_llama.cpp",
  "cd ik_llama.cpp",
  "cmake -B build -DGGML_NATIVE=ON -DGGML_CUDA=OFF",
  "cmake --build build --config Release -j",
] as const;

/** Where `llama-server` lands after the build above, relative to the clone. */
export const IK_BUILD_OUTPUT = "build/bin";
