import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { fetch } from "@tauri-apps/plugin-http";
import type { EngineKind } from "./engines";

export const LOCAL_PORT = 1244;

/**
 * sessionStorage handoff from Discover to My Models. The value is the model's
 * path relative to ~/.harnessx; My Models loads it once and clears the key.
 */
export const AUTO_LOAD_MODEL_KEY = "hs-auto-load-model";

export interface HwInfo {
  total_ram_mb: number;
  avx2: boolean;
  gpu_name: string | null;
  vram_mb: number | null;
  /** CUDA compute capability, e.g. "6.1" (Pascal). Absent on older drivers. */
  gpu_compute_cap?: string | null;
  /** NVIDIA driver version, e.g. "582.99". */
  gpu_driver?: string | null;
}

export interface ServerStatus {
  running: boolean;
  model: string | null;
  port: number | null;
}

export interface DownloadProgress {
  id: string;
  received: number;
  total: number | null;
  done: boolean;
}

export const hwInfo = () => invoke<HwInfo>("hw_info");
export const serverStatus = () => invoke<ServerStatus>("server_status");
export const stopServer = () => invoke("stop_server");

/** Optional llama-server performance flags. Only what's set is passed through. */
export interface LaunchOpts {
  /** CPU threads (`--threads`). */
  threads?: number;
  /** MoE expert offload: 0 = all experts to RAM (`--cpu-moe`), N = first N layers. */
  cpuMoe?: number;
  /** Flash attention (`--flash-attn on`) — on by default; a broad speed/memory win. */
  flashAttn?: boolean;
  /** Pin the model in RAM (`--mlock`). */
  mlock?: boolean;
  /** Load fully into RAM rather than mmap (`--no-mmap`). */
  noMmap?: boolean;
  /** Disable llama.cpp auto-fit (`--fit off`). */
  fitOff?: boolean;
  /** Auto-fit VRAM margin per GPU, MB (`--fit-target`). */
  fitTarget?: number;
  /**
   * Multi-token prediction (`--spec-type draft-mtp`) — ~1.5–2x tokens/sec with
   * no second model in memory, because the draft heads ship inside the model.
   *
   * Needs llama.cpp build 9200+ *and* a GGUF built with MTP heads; on a normal
   * GGUF the flag is silently inert. Long generations benefit most — below a few
   * hundred output tokens the speedup doesn't show up.
   */
  mtp?: boolean;
  /** Draft tokens per step (`--spec-draft-n-max`): 2 for dense, 3 for MoE. */
  specDraftNMax?: number;
  /**
   * Minimum acceptance probability for a draft token (`--spec-draft-p-min`).
   * Effectively required: without it, rejection on long contexts eats the gain.
   */
  specDraftPMin?: number;

  // ---- ik_llama.cpp only. Dropped before the command line on other engines. ----
  /**
   * Run-time repack (`-rtr`): rewrite tensors into row-interleaved layout during
   * load so CPU matmul hits the fork's IQK kernels. The main reason to run
   * ik_llama on a CPU-only machine.
   *
   * Trades load time and memory for throughput — the fork turns mmap off when
   * this is set, so the model is read in full rather than paged from disk.
   */
  rtr?: boolean;
  /** Smart expert reduction (`-ser`) as the fork's `min,threshold` pair, e.g. "5,1". */
  ser?: string;
  /** Attention compute buffer cap in MB (`-amb`). The fork raises anything under 128. */
  amb?: number;
  /**
   * Open every turn with an empty think block (`--reasoning off`), for models
   * not trained to reason such as LFM3-Omni. Upstream llama.cpp only.
   */
  reasoningOff?: boolean;
}

/** Defaults applied when the user turns MTP on but doesn't tune it. */
export const MTP_DEFAULTS = { specDraftNMax: 2, specDraftPMin: 0.75 } as const;

export const startServer = (
  engineDir: string,
  modelPath: string,
  ctx: number,
  gpuLayers: number,
  opts: LaunchOpts = {},
  engine: EngineKind = "llama.cpp",
  mmproj?: string,
) =>
  invoke("start_server", {
    engineDir,
    modelPath,
    port: LOCAL_PORT,
    ctx,
    gpuLayers,
    opts,
    engine,
    mmproj: mmproj ?? null,
  });

/** The end of the running (or last) llama-server's log. */
export const serverLogTail = (lines = 40) => invoke<string>("server_log_tail", { lines }).catch(() => "");

/**
 * Why a llama-server load failed, in words, from the end of its log. Null when
 * the log doesn't say, and the caller falls back to its own guess.
 */
export function explainLoadFailure(log: string): string | null {
  const arch = /unknown model architecture:?\s*'?([\w.-]+)'?/i.exec(log);
  if (arch) {
    return `This version of llama.cpp can't run ${arch[1]} models. Press Update engine in My Models, then load it again.`;
  }
  if (/out of memory|failed to allocate|ErrorOutOfDeviceMemory|cudaMalloc failed/i.test(log)) {
    return "The model didn't fit in memory. Try a smaller quantization, a shorter context, or fewer GPU layers.";
  }
  if (/mmproj|clip_init|projector/i.test(log) && /\b(error|failed)\b/i.test(log)) {
    return "The model loaded but its projector file (mmproj) didn't. It may belong to a different model, or the engine may be too old for it.";
  }
  const last = log
    .split(/\r?\n/)
    .reverse()
    .find((l) => /\b(error|failed|exception)\b/i.test(l));
  return last ? `llama-server stopped: ${last.replace(/^[\d.:\s]*[EWI]\s+/, "").trim().slice(0, 240)}` : null;
}

/**
 * Resolve the `llama-server` inside an engine directory, or null if there
 * isn't one. Cheap, and it turns "wrong folder" into a clear message instead of
 * a spawn failure that reads like the model didn't fit in memory.
 */
export const probeEngine = (engineDir: string) =>
  invoke<string | null>("probe_engine", { engineDir });

export const downloadFile = (url: string, dest: string, id: string) =>
  invoke("download", { url, dest, id });

export const extractZip = (zip: string, dest: string) => invoke("extract_zip", { zip, dest });

export function onDownloadProgress(cb: (p: DownloadProgress) => void): Promise<UnlistenFn> {
  return listen<DownloadProgress>("download-progress", (e) => cb(e.payload));
}

export interface ReleaseAsset {
  name: string;
  browser_download_url: string;
}

export interface EngineRelease {
  tag: string;
  assets: ReleaseAsset[];
}

export interface EnginePick {
  /** Folder suffix and what it runs on: "cuda-12.4", "vulkan" or "cpu". */
  kind: string;
  main: ReleaseAsset;
  /** Downloaded and unpacked into the same folder (the CUDA runtime). */
  extras: ReleaseAsset[];
}

const RELEASES = "https://api.github.com/repos/ggml-org/llama.cpp/releases";

const isWinX64Build = (a: ReleaseAsset) => /^llama-.*-bin-win-.*-x64\.zip$/i.test(a.name);

/**
 * Which assets of a release to install on this machine, or null if it has no
 * Windows x64 build.
 *
 * NVIDIA: the newest CUDA build the GPU and driver can run. CUDA 13 dropped
 * GPUs below compute capability 7.5 (Pascal, Volta and older, such as a GTX
 * 1080 or a Quadro P1000) and needs driver 580+, so those get the CUDA 12
 * build, which still covers Maxwell (5.0) up. With the capability unknown,
 * CUDA 12 is the safe guess. Kepler and older (below 5.0) get Vulkan. The CUDA
 * runtime of the same version (cudart-…-cuda-<version>-x64) comes along.
 *
 * No NVIDIA GPU: the CPU build, as before (a weak integrated GPU under Vulkan
 * is often slower than the CPU), and Vulkan only when there's no CPU build.
 */
export function pickEngineAssets(assets: ReleaseAsset[], hw: HwInfo): EnginePick | null {
  const builds = assets.filter(isWinX64Build);
  if (!builds.length) return null;
  const find = (re: RegExp) => builds.find((a) => re.test(a.name));
  const cpu = find(/-bin-win-cpu-x64\.zip$/i) ?? find(/-bin-win-avx2-x64\.zip$/i);
  const vulkan = find(/-bin-win-vulkan-x64\.zip$/i);

  if (hw.gpu_name) {
    const cc = Number.parseFloat(hw.gpu_compute_cap ?? "");
    const driver = Number.parseInt(hw.gpu_driver ?? "", 10);
    const cuda13ok = cc >= 7.5 && driver >= 580;
    const tooOld = Number.isFinite(cc) && cc < 5;
    const cuda = builds
      .map((a) => {
        const m = /-bin-win-cuda-(\d+)\.(\d+)-x64\.zip$/i.exec(a.name);
        return m ? { a, major: Number(m[1]), minor: Number(m[2]), ver: `${m[1]}.${m[2]}` } : null;
      })
      .filter((c): c is NonNullable<typeof c> => !!c && (c.major <= 12 || cuda13ok))
      .sort((x, y) => y.major - x.major || y.minor - x.minor)[0];
    if (cuda && !tooOld) {
      const cudart = assets.find(
        (a) => /^cudart-/i.test(a.name) && a.name.toLowerCase().endsWith(`-cuda-${cuda.ver}-x64.zip`),
      );
      return { kind: `cuda-${cuda.ver}`, main: cuda.a, extras: cudart ? [cudart] : [] };
    }
    if (vulkan) return { kind: "vulkan", main: vulkan, extras: [] };
  }
  if (cpu) return { kind: "cpu", main: cpu, extras: [] };
  if (vulkan) return { kind: "vulkan", main: vulkan, extras: [] };
  return null;
}

type GetJson = (url: string) => Promise<unknown>;
type GetText = (url: string) => Promise<string>;

function asRelease(j: unknown): EngineRelease | null {
  const r = j as { tag_name?: unknown; assets?: unknown; draft?: unknown } | null;
  if (!r || typeof r.tag_name !== "string" || r.draft === true) return null;
  const assets = Array.isArray(r.assets)
    ? r.assets.filter(
        (a): a is ReleaseAsset => typeof a?.name === "string" && typeof a?.browser_download_url === "string",
      )
    : [];
  return { tag: r.tag_name, assets };
}

/**
 * The llama.cpp release to install from.
 *
 * llama.cpp used to attach its binaries to every release, so "latest" was
 * enough. Since v1.0 the stable release carries only `nightly-tag.txt`, naming
 * the nightly build (b13368, say) it was cut from, and the binaries live on
 * that nightly. So: latest if it has binaries, else the nightly it names, else
 * the newest recent release that has them.
 */
export async function resolveEngineRelease(getJson: GetJson, getText: GetText): Promise<EngineRelease> {
  // A plain boolean, not a type guard: a guard would narrow `latest` to null
  // when it's false, and a release without binaries is still worth reading.
  const usable = (r: EngineRelease | null): boolean => !!r && r.assets.some(isWinX64Build);
  const latest = asRelease(await getJson(`${RELEASES}/latest`));
  if (latest && usable(latest)) return latest;

  const pointer = latest?.assets.find((a) => a.name === "nightly-tag.txt");
  if (pointer) {
    try {
      const tag = (await getText(pointer.browser_download_url)).trim();
      if (/^b\d+$/.test(tag)) {
        const nightly = asRelease(await getJson(`${RELEASES}/tags/${tag}`));
        if (nightly && usable(nightly)) return nightly;
      }
    } catch {
      /* fall through to the list */
    }
  }

  const list = await getJson(`${RELEASES}?per_page=20`);
  const found = (Array.isArray(list) ? list : []).map(asRelease).find((r) => usable(r));
  if (found) return found;
  throw new Error("Couldn't find a llama.cpp release with a Windows build on GitHub. Try again later.");
}

/**
 * Pick + download the right llama.cpp server build for this machine. Skips the
 * download when that exact build is already among `installed`.
 */
export async function installEngine(
  hw: HwInfo,
  onStatus: (s: string) => void,
  installed: string[] = [],
): Promise<string> {
  onStatus("Finding the latest llama.cpp…");
  const headers = { "User-Agent": "HarnessX" };
  const getJson: GetJson = async (url) => {
    const res = await fetch(url, { headers: { ...headers, Accept: "application/vnd.github+json" } });
    // GitHub allows 60 unsigned requests an hour per address, then answers 403 or 429.
    if (res.status === 403 || res.status === 429) {
      throw new Error("GitHub is limiting requests from this network right now. Try again in an hour.");
    }
    if (!res.ok) throw new Error(`GitHub API: HTTP ${res.status}`);
    return res.json();
  };
  const getText: GetText = async (url) => {
    const res = await fetch(url, { headers });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.text();
  };
  const rel = await resolveEngineRelease(getJson, getText);
  const pick = pickEngineAssets(rel.assets, hw);
  if (!pick) throw new Error(`llama.cpp ${rel.tag} has no Windows build for this computer.`);

  const engineDir = `engines/llama.cpp-${rel.tag}-${pick.kind}`;
  if (installed.includes(engineDir) && (await probeEngine(engineDir))) return engineDir;
  for (const asset of [pick.main, ...pick.extras]) {
    onStatus(`Downloading ${asset.name}…`);
    const zipRel = `engines/${asset.name}`;
    await downloadFile(asset.browser_download_url, zipRel, `engine-${asset.name}`);
    onStatus(`Extracting ${asset.name}…`);
    await extractZip(zipRel, engineDir);
  }
  return engineDir;
}
