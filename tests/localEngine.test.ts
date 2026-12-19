import { describe, expect, it } from "vitest";
import {
  engineBuild,
  engineLabel,
  minContextFor,
  minEngineBuildFor,
  modelLaunchHints,
  newestEngineFirst,
} from "../src/lib/engines";
import {
  explainLoadFailure,
  pickEngineAssets,
  resolveEngineRelease,
  type HwInfo,
  type ReleaseAsset,
} from "../src/lib/local";
import { isProjectorFile, pairProjectors } from "../src/lib/storage";

// ---------------------------------------------------------------- fixtures

const REPO = "https://github.com/ggml-org/llama.cpp/releases/download";
const asset = (tag: string, name: string): ReleaseAsset => ({ name, browser_download_url: `${REPO}/${tag}/${name}` });

/** The Windows assets of b13368, as GitHub listed them on 2026-12-19. */
const B13368 = [
  "cudart-llama-bin-win-cuda-12.4-x64.zip",
  "cudart-llama-bin-win-cuda-13.5-arm64.zip",
  "cudart-llama-bin-win-cuda-13.5-x64.zip",
  "llama-b13368-bin-win-cpu-arm64.zip",
  "llama-b13368-bin-win-cpu-x64.zip",
  "llama-b13368-bin-win-cuda-12.4-x64.zip",
  "llama-b13368-bin-win-cuda-13.5-arm64.zip",
  "llama-b13368-bin-win-cuda-13.5-x64.zip",
  "llama-b13368-bin-win-opencl-adreno-arm64.zip",
  "llama-b13368-bin-win-openvino-2026.5.1-x64.zip",
  "llama-b13368-bin-win-rocm-10.0-x64.zip",
  "llama-b13368-bin-win-sycl-x64.zip",
  "llama-b13368-bin-win-vulkan-arm64.zip",
  "llama-b13368-bin-win-vulkan-x64.zip",
  "llama-b13368-bin-ubuntu-x64.tar.gz",
].map((n) => asset("b13368", n));

/** The layout before v1.0: binaries on the release itself, one CUDA version. */
const OLD = [
  "cudart-llama-bin-win-cuda-12.4-x64.zip",
  "llama-b9800-bin-win-cpu-x64.zip",
  "llama-b9800-bin-win-cuda-12.4-x64.zip",
  "llama-b9800-bin-win-vulkan-x64.zip",
].map((n) => asset("b9800", n));

const hw = (gpu: Partial<HwInfo> = {}): HwInfo => ({
  total_ram_mb: 65_000,
  avx2: true,
  gpu_name: null,
  vram_mb: null,
  ...gpu,
});
const P1000 = hw({ gpu_name: "Quadro P1000", vram_mb: 4096, gpu_compute_cap: "6.1", gpu_driver: "582.99" });
const RTX4070 = hw({ gpu_name: "NVIDIA GeForce RTX 4070", vram_mb: 12282, gpu_compute_cap: "8.9", gpu_driver: "591.44" });

// ---------------------------------------------------------------- which build

describe("pickEngineAssets", () => {
  it("gives a Pascal GPU the CUDA 12 build: CUDA 13 dropped it", () => {
    const pick = pickEngineAssets(B13368, P1000)!;
    expect(pick.kind).toBe("cuda-12.4");
    expect(pick.main.name).toBe("llama-b13368-bin-win-cuda-12.4-x64.zip");
    expect(pick.extras.map((a) => a.name)).toEqual(["cudart-llama-bin-win-cuda-12.4-x64.zip"]);
  });

  it("gives a newer GPU with a 580+ driver the newest CUDA, and the runtime of the same version", () => {
    const pick = pickEngineAssets(B13368, RTX4070)!;
    expect(pick.kind).toBe("cuda-13.5");
    expect(pick.main.name).toBe("llama-b13368-bin-win-cuda-13.5-x64.zip");
    // Not the arm64 runtime listed next to it.
    expect(pick.extras.map((a) => a.name)).toEqual(["cudart-llama-bin-win-cuda-13.5-x64.zip"]);
  });

  it("stays on CUDA 12 when the driver is too old for 13, or nothing says what the GPU is", () => {
    expect(pickEngineAssets(B13368, { ...RTX4070, gpu_driver: "560.94" })!.kind).toBe("cuda-12.4");
    expect(pickEngineAssets(B13368, hw({ gpu_name: "Some NVIDIA GPU", vram_mb: 8192 }))!.kind).toBe("cuda-12.4");
  });

  it("sends a GPU too old for any CUDA build to Vulkan", () => {
    expect(pickEngineAssets(B13368, hw({ gpu_name: "Tesla K80", gpu_compute_cap: "3.7", gpu_driver: "470.82" }))!.kind).toBe(
      "vulkan",
    );
    // A release with only CUDA 13 has nothing for Pascal either.
    const only13 = B13368.filter((a) => !/12\.4/.test(a.name));
    expect(pickEngineAssets(only13, P1000)!.kind).toBe("vulkan");
  });

  it("uses the CPU build without an NVIDIA GPU", () => {
    const pick = pickEngineAssets(B13368, hw())!;
    expect(pick.kind).toBe("cpu");
    expect(pick.main.name).toBe("llama-b13368-bin-win-cpu-x64.zip");
    expect(pick.extras).toEqual([]);
  });

  it("still reads the old single-CUDA layout", () => {
    expect(pickEngineAssets(OLD, P1000)!.main.name).toBe("llama-b9800-bin-win-cuda-12.4-x64.zip");
    expect(pickEngineAssets(OLD, hw())!.main.name).toBe("llama-b9800-bin-win-cpu-x64.zip");
  });

  it("finds nothing in a release without Windows x64 builds", () => {
    expect(pickEngineAssets([asset("v1.2.0", "nightly-tag.txt")], P1000)).toBeNull();
    expect(pickEngineAssets(B13368.filter((a) => /arm64|ubuntu/.test(a.name)), P1000)).toBeNull();
  });
});

// ---------------------------------------------------------------- which release

const API = "https://api.github.com/repos/ggml-org/llama.cpp/releases";

function github(routes: Record<string, unknown>, texts: Record<string, string> = {}) {
  const asked: string[] = [];
  return {
    asked,
    getJson: async (url: string) => {
      asked.push(url);
      if (!(url in routes)) throw new Error(`GitHub API: HTTP 404 (${url})`);
      return routes[url];
    },
    getText: async (url: string) => {
      asked.push(url);
      if (!(url in texts)) throw new Error("HTTP 404");
      return texts[url];
    },
  };
}

const release = (tag: string, assets: ReleaseAsset[], extra: Record<string, unknown> = {}) => ({
  tag_name: tag,
  assets,
  ...extra,
});

describe("resolveEngineRelease", () => {
  it("follows a stable release's nightly-tag.txt to the nightly that has the binaries", async () => {
    // The layout since v1.0: "latest" carries only a pointer.
    const pointer = asset("v1.2.0", "nightly-tag.txt");
    const g = github(
      {
        [`${API}/latest`]: release("v1.2.0", [pointer]),
        [`${API}/tags/b13368`]: release("b13368", B13368, { prerelease: true }),
      },
      { [pointer.browser_download_url]: "b13368\n" },
    );
    const rel = await resolveEngineRelease(g.getJson, g.getText);
    expect(rel.tag).toBe("b13368");
    expect(pickEngineAssets(rel.assets, P1000)!.main.name).toBe("llama-b13368-bin-win-cuda-12.4-x64.zip");
  });

  it("uses latest directly when it has binaries, as releases used to", async () => {
    const g = github({ [`${API}/latest`]: release("b9800", OLD) });
    expect((await resolveEngineRelease(g.getJson, g.getText)).tag).toBe("b9800");
    expect(g.asked).toEqual([`${API}/latest`]);
  });

  it("falls back to the newest recent release with binaries when the pointer leads nowhere", async () => {
    const pointer = asset("v1.2.0", "nightly-tag.txt");
    const g = github(
      {
        [`${API}/latest`]: release("v1.2.0", [pointer]),
        [`${API}?per_page=20`]: [
          release("b13522", [], { draft: true }),
          release("b13521", B13368.map((a) => ({ ...a, name: a.name.replace("b13368", "b13521") }))),
          release("b13368", B13368),
        ],
      },
      { [pointer.browser_download_url]: "not a tag" },
    );
    expect((await resolveEngineRelease(g.getJson, g.getText)).tag).toBe("b13521");
  });

  it("says so in words when nothing has a Windows build", async () => {
    const g = github({ [`${API}/latest`]: release("v1.2.0", []), [`${API}?per_page=20`]: [] });
    await expect(resolveEngineRelease(g.getJson, g.getText)).rejects.toThrow(/Couldn't find a llama.cpp release/);
  });
});

// ---------------------------------------------------------------- installed engines

describe("installed engines", () => {
  it("reads the build number out of a folder or a tag", () => {
    expect(engineBuild("engines/llama.cpp-b13368-cuda-12.4")).toBe(13368);
    expect(engineBuild("engines/llama.cpp-b9800-cpu")).toBe(9800);
    expect(engineBuild("b13521")).toBe(13521);
    expect(engineBuild("engines/llama.cpp-latest-cpu")).toBeNull();
    expect(engineBuild("C:/dev/ik_llama.cpp/build/bin")).toBeNull();
  });

  it("puts the newest build first, where a string sort put b9800 ahead of b13368", () => {
    const dirs = ["engines/llama.cpp-b9800-cuda", "engines/llama.cpp-b13368-cuda-12.4", "engines/llama.cpp-latest-cpu"];
    expect(newestEngineFirst(dirs)).toEqual([
      "engines/llama.cpp-b13368-cuda-12.4",
      "engines/llama.cpp-b9800-cuda",
      "engines/llama.cpp-latest-cpu",
    ]);
    expect([...dirs].sort().reverse()[0]).toBe("engines/llama.cpp-latest-cpu"); // the old order, for the record
  });

  it("labels an engine for people", () => {
    expect(engineLabel("engines/llama.cpp-b13368-cuda-12.4")).toBe("llama.cpp b13368 · CUDA 12.4");
    expect(engineLabel("engines/llama.cpp-b9800-cuda")).toBe("llama.cpp b9800 · CUDA");
    expect(engineLabel("engines/llama.cpp-b13368-vulkan")).toBe("llama.cpp b13368 · Vulkan");
    expect(engineLabel("engines/something-else")).toBe("something-else");
  });

  it("knows LFM3 needs build 11960 or newer, and that most models don't care", () => {
    expect(minEngineBuildFor("LFM3-Omni-2B-Q4_K_M.gguf")).toBe(11960);
    expect(minEngineBuildFor("lfm3-audio-1.5b-q8_0.gguf")).toBe(11960);
    expect(minEngineBuildFor("LFM2.5-1.2B-Instruct-Q4_K_M.gguf")).toBeNull();
    expect(minEngineBuildFor("Qwen3-8B-Q4_K_M.gguf")).toBeNull();
  });

  it("turns reasoning off for LFM3-Omni and LFM3-Audio only", () => {
    expect(modelLaunchHints("LFM3-Omni-2B-Q4_K_M.gguf")).toEqual({ reasoningOff: true });
    expect(modelLaunchHints("LFM3-Audio-1.5B-Q8_0.gguf")).toEqual({ reasoningOff: true });
    expect(modelLaunchHints("LFM2.5-1.2B-Instruct-Q4_K_M.gguf")).toEqual({});
    expect(modelLaunchHints("Qwen3-8B-Q4_K_M.gguf")).toEqual({});
  });

  it("gives a voice model room for a conversation's audio, and leaves others alone", () => {
    expect(minContextFor("LFM3-Omni-2B-Q4_K_M.gguf")).toBeGreaterThanOrEqual(16_384);
    expect(minContextFor("LFM3-Audio-1.5B-Q8_0.gguf")).toBeGreaterThanOrEqual(16_384);
    expect(minContextFor("LFM2.5-1.2B-Instruct-Q4_K_M.gguf")).toBeNull();
  });
});

// ---------------------------------------------------------------- projectors

describe("projector files", () => {
  it("recognises mmproj files and nothing else", () => {
    for (const f of ["mmproj-LFM3-Omni-2B-Q4_K_M.gguf", "model-mmproj-f16.gguf", "MMPROJ.gguf", "gemma-3-mmproj_Q8_0.gguf"]) {
      expect(isProjectorFile(f), f).toBe(true);
    }
    for (const f of ["LFM3-Omni-2B-Q4_K_M.gguf", "mmprojector-notes.gguf", "Qwen3-8B-Q4_K_M.gguf"]) {
      expect(isProjectorFile(f), f).toBe(false);
    }
  });

  it("pairs each model with the projector beside it, and never lists the projector as a model", () => {
    expect(pairProjectors(["mmproj-LFM3-Omni-2B-Q4_K_M.gguf", "LFM3-Omni-2B-Q4_K_M.gguf", "README.md"])).toEqual([
      { file: "LFM3-Omni-2B-Q4_K_M.gguf", mmproj: "mmproj-LFM3-Omni-2B-Q4_K_M.gguf" },
    ]);
  });

  it("prefers the projector of the same quant, then the first by name", () => {
    const files = [
      "LFM3-Omni-2B-Q4_K_M.gguf",
      "LFM3-Omni-2B-Q8_0.gguf",
      "LFM3-Omni-2B-F16.gguf",
      "mmproj-LFM3-Omni-2B-F16.gguf",
      "mmproj-LFM3-Omni-2B-Q8_0.gguf",
    ];
    expect(pairProjectors(files)).toEqual([
      { file: "LFM3-Omni-2B-F16.gguf", mmproj: "mmproj-LFM3-Omni-2B-F16.gguf" },
      { file: "LFM3-Omni-2B-Q4_K_M.gguf", mmproj: "mmproj-LFM3-Omni-2B-F16.gguf" },
      { file: "LFM3-Omni-2B-Q8_0.gguf", mmproj: "mmproj-LFM3-Omni-2B-Q8_0.gguf" },
    ]);
  });

  it("leaves a text-only folder as it was", () => {
    expect(pairProjectors(["Qwen3-8B-Q4_K_M.gguf", "Qwen3-8B-Q8_0.gguf"])).toEqual([
      { file: "Qwen3-8B-Q4_K_M.gguf" },
      { file: "Qwen3-8B-Q8_0.gguf" },
    ]);
  });
});

// ---------------------------------------------------------------- load failures

describe("explainLoadFailure", () => {
  it("names an engine too old for the model's architecture", () => {
    const log = [
      "llama_model_load: error loading model: error loading model architecture: unknown model architecture: 'lfm3'",
      "llama_model_load_from_file_impl: failed to load model",
    ].join("\n");
    expect(explainLoadFailure(log)).toMatch(/can't run lfm3 models.*Update engine/);
  });

  it("tells running out of memory apart", () => {
    expect(explainLoadFailure("ggml_vulkan: Device memory allocation of size 2147483648 failed.\nErrorOutOfDeviceMemory")).toMatch(
      /didn't fit in memory/,
    );
  });

  it("blames the projector when that's what failed", () => {
    expect(explainLoadFailure("clip_init: failed to load model 'mmproj-x.gguf'\nmtmd_init_from_file: error")).toMatch(/projector/);
  });

  it("falls back to the last error line, or nothing", () => {
    expect(explainLoadFailure("0.01.000.000 I loading\n0.02.000.000 E main: error: couldn't bind to port 1244")).toBe(
      "llama-server stopped: main: error: couldn't bind to port 1244",
    );
    expect(explainLoadFailure("")).toBeNull();
    expect(explainLoadFailure("all fine\nlistening")).toBeNull();
  });
});
