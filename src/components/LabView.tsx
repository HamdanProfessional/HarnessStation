import { useEffect, useMemo, useRef, useState } from "react";
import { BaseDirectory, mkdir, writeTextFile } from "@tauri-apps/plugin-fs";
import { useStore } from "../lib/store";
import { toast } from "../lib/toast";
import { isWeb } from "../lib/web";
import { listLocalModels, type LocalModel } from "../lib/storage";
import {
  QUANT_OPTIONS,
  downloadText,
  estimateQuantMB,
  inspectGgufFile,
  parseTrainingDataset,
  quantizeCommand,
  trainingCommand,
  type GgufInfo,
} from "../lib/lab";

const SAMPLE_DATASET = [
  JSON.stringify({
    messages: [
      { role: "user", content: "What does HarnessStation do?" },
      {
        role: "assistant",
        content:
          "It runs a model as an agent with tools, files, knowledge and memory — locally or through your own provider key.",
      },
    ],
  }),
  JSON.stringify({
    messages: [
      { role: "user", content: "Summarize this note in one sentence: the build is red because the lockfile drifted." },
      { role: "assistant", content: "The build is failing because the lockfile no longer matches the package manifest." },
    ],
  }),
].join("\n");

const fmtBytes = (n: number) => {
  if (!n) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1000)));
  return `${(n / 1000 ** i).toFixed(i === 0 ? 0 : 2)} ${units[i]}`;
};

const fmtCount = (n: number) => {
  if (!n) return "0";
  if (n >= 1e12) return `${(n / 1e12).toFixed(2)}T`;
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  return n.toLocaleString();
};

const short = (v: string | number | boolean, max = 260) => {
  const s = String(v);
  return s.length > max ? `${s.slice(0, max)}…` : s;
};

/** Save under ~/.harnessx/lab on desktop; download the same file in a browser. */
async function saveLab(fileName: string, text: string): Promise<string> {
  if (isWeb()) {
    downloadText(fileName, text);
    return fileName;
  }
  const path = `.harnessx/lab/${fileName}`;
  await mkdir(".harnessx/lab", { baseDir: BaseDirectory.Home, recursive: true });
  await writeTextFile(path, text, { baseDir: BaseDirectory.Home });
  return path;
}

export function LabView() {
  const { setView } = useStore();
  const [tab, setTab] = useState<"gguf" | "train" | "quantize">("gguf");

  // ---------- GGUF ----------
  const [info, setInfo] = useState<GgufInfo | null>(null);
  const [ggufError, setGgufError] = useState<string | null>(null);
  const [reading, setReading] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const readFile = async (file: File | undefined) => {
    if (!file) return;
    setReading(true);
    setGgufError(null);
    try {
      setInfo(await inspectGgufFile(file));
    } catch (e) {
      setInfo(null);
      setGgufError((e as Error).message || String(e));
    } finally {
      setReading(false);
    }
  };

  // ---------- local model choices ----------
  const [localModels, setLocalModels] = useState<LocalModel[]>([]);
  useEffect(() => {
    void listLocalModels().then(setLocalModels).catch(() => {});
  }, []);

  // ---------- training ----------
  const [dataset, setDataset] = useState(SAMPLE_DATASET);
  const parsed = useMemo(() => parseTrainingDataset(dataset), [dataset]);
  const datasetRef = useRef<HTMLInputElement>(null);
  const [baseModel, setBaseModel] = useState("");
  const [rank, setRank] = useState(16);
  const [alpha, setAlpha] = useState(32);
  const [lr, setLr] = useState(1e-4);
  const [epochs, setEpochs] = useState(3);
  const [ctx, setCtx] = useState(4096);
  const [batch, setBatch] = useState(1);
  const [threads, setThreads] = useState(
    typeof navigator !== "undefined" ? Math.max(2, navigator.hardwareConcurrency || 8) : 8,
  );
  const [trainName, setTrainName] = useState("adapter");
  const datasetPath = `~/.harnessx/lab/${trainName}.jsonl`;
  const outputPath = `~/.harnessx/lab/${trainName}.gguf`;
  const command = trainingCommand({
    baseModel: baseModel || "~/.harnessx/models/…/base.gguf",
    datasetPath,
    outputPath,
    rank,
    alpha,
    learningRate: lr,
    epochs,
    ctx,
    batch,
    threads,
  });

  const saveDataset = async () => {
    try {
      const path = await saveLab(`${trainName}.jsonl`, dataset);
      toast.success(`Dataset saved: ${path}`);
    } catch (e) {
      toast.error(`Could not save dataset: ${(e as Error).message || String(e)}`);
    }
  };

  const saveTrainingKit = async () => {
    try {
      const config = JSON.stringify(
        { baseModel, datasetPath, outputPath, rank, alpha, learningRate: lr, epochs, ctx, batch, threads },
        null,
        2,
      );
      await saveLab(`${trainName}.jsonl`, dataset);
      await saveLab(`${trainName}.training.json`, config);
      await saveLab(`${trainName}.command.txt`, `${command}\n`);
      toast.success(`Training kit saved under .harnessx/lab/${trainName}.*`);
    } catch (e) {
      toast.error(`Could not save the kit: ${(e as Error).message || String(e)}`);
    }
  };

  const copy = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(`${label} copied.`);
    } catch {
      toast.error("Could not copy to the clipboard.");
    }
  };

  // ---------- quantization ----------
  const [source, setSource] = useState("");
  const [quantOut, setQuantOut] = useState("model-Q4_K_M.gguf");
  const [quant, setQuant] = useState("Q4_K_M");
  const [paramB, setParamB] = useState("7");
  const parameterCount = info?.parameterCount || Math.max(0, Number(paramB) || 0) * 1e9;
  const quantCommand = quantizeCommand(source || "source.gguf", quantOut || "output.gguf", quant);

  return (
    <main className="settings-main">
      <div className="settings-header">
        <div>
          <h1>Lab</h1>
          <p className="hint">
            Inspect GGUF files, prepare training data and plan llama.cpp commands. Inspection runs in
            this tab; training and quantization are commands you run on your own machine.
          </p>
        </div>
        <button className="btn" onClick={() => setView("models")}>
          My Models
        </button>
      </div>

      <div className="seg">
        <button className={`seg-btn ${tab === "gguf" ? "active" : ""}`} onClick={() => setTab("gguf")}>
          GGUF inspector
        </button>
        <button className={`seg-btn ${tab === "train" ? "active" : ""}`} onClick={() => setTab("train")}>
          Training planner
        </button>
        <button
          className={`seg-btn ${tab === "quantize" ? "active" : ""}`}
          onClick={() => setTab("quantize")}
        >
          Quantization planner
        </button>
      </div>

      {tab === "gguf" && (
        <section>
          <div
            className="lab-drop"
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault();
              void readFile(e.dataTransfer.files?.[0]);
            }}
          >
            <p className="hint">
              Drop a <code>.gguf</code> file here, or choose one. Only the header and tensor table are
              read — the weights stay on disk.
            </p>
            <div className="provider-row">
              <button className="btn primary" disabled={reading} onClick={() => fileRef.current?.click()}>
                {reading ? "Reading…" : "Choose GGUF"}
              </button>
              <input
                ref={fileRef}
                type="file"
                accept=".gguf"
                hidden
                onChange={(e) => void readFile(e.target.files?.[0] ?? undefined)}
              />
            </div>
          </div>
          {ggufError && <div className="error-banner">{ggufError}</div>}
          {info && (
            <>
              <div className="lab-grid">
                <div className="lab-stat"><span>File</span><b>{info.fileName}</b></div>
                <div className="lab-stat"><span>Size</span><b>{fmtBytes(info.fileSize)}</b></div>
                <div className="lab-stat"><span>Parameters</span><b>{fmtCount(info.parameterCount)}</b></div>
                <div className="lab-stat"><span>Quantization</span><b>{info.quantization}</b></div>
                <div className="lab-stat"><span>Architecture</span><b>{info.architecture || "unknown"}</b></div>
                <div className="lab-stat"><span>Context</span><b>{info.contextLength ? info.contextLength.toLocaleString() : "unknown"}</b></div>
                <div className="lab-stat"><span>Tensors</span><b>{info.tensorCount}</b></div>
                <div className="lab-stat"><span>GGUF version</span><b>{info.version}</b></div>
              </div>
              {info.warnings.map((w) => (
                <p key={w} className="hint">⚠ {w}</p>
              ))}
              <div className="provider-row">
                <button
                  className="btn small"
                  onClick={() =>
                    void saveLab(`${info.fileName}.report.json`, JSON.stringify(info, null, 2)).then(
                      (p) => toast.success(`Report saved: ${p}`),
                      (e) => toast.error((e as Error).message || String(e)),
                    )
                  }
                >
                  Export report
                </button>
              </div>
              <h2>Tensor mix</h2>
              <table className="lab-table">
                <thead><tr><th>Type</th><th>Tensors</th><th>Bytes</th><th>Share</th></tr></thead>
                <tbody>
                  {info.typeShares.map((s) => (
                    <tr key={s.type}>
                      <td>{s.type}</td>
                      <td>{s.tensors}</td>
                      <td>{fmtBytes(s.bytes)}</td>
                      <td>{s.percent.toFixed(1)}%</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <h2>Metadata</h2>
              <div className="lab-meta">
                {info.metadata.map((m, i) => (
                  <div key={`${m.key}-${i}`} className="lab-meta-row">
                    <code>{m.key}</code>
                    <span className="hint">{m.type}</span>
                    <span title={short(m.value, 2000)}>{short(m.value)}</span>
                  </div>
                ))}
              </div>
              <h2>Tensors</h2>
              <table className="lab-table">
                <thead><tr><th>Name</th><th>Shape</th><th>Type</th><th>Bytes</th></tr></thead>
                <tbody>
                  {info.tensors.slice(0, 80).map((t) => (
                    <tr key={t.name}>
                      <td><code>{t.name}</code></td>
                      <td>{t.dims.join(" × ") || "scalar"}</td>
                      <td>{t.type}</td>
                      <td>{fmtBytes(t.bytes)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {info.tensors.length > 80 && (
                <p className="hint">Showing the first 80 of {info.tensors.length} tensors.</p>
              )}
            </>
          )}
        </section>
      )}

      {tab === "train" && (
        <section>
          <p className="hint">
            Build a JSONL chat dataset and a <code>llama-finetune</code> command. The command assumes a
            llama.cpp build that ships the fine-tune binary; flags can differ slightly between builds,
            so keep it editable.
          </p>

          <div className="lab-grid two">
            <label className="field">
              <span>Run name</span>
              <input value={trainName} onChange={(e) => setTrainName(e.target.value.replace(/[^\w.-]+/g, "-"))} />
            </label>
            <label className="field">
              <span>Base model path</span>
              <input
                value={baseModel}
                placeholder="~/.harnessx/models/…/base.gguf"
                onChange={(e) => setBaseModel(e.target.value)}
              />
            </label>
          </div>
          {localModels.length > 0 && (
            <label className="field">
              <span>Or pick a downloaded model</span>
              <select
                value=""
                onChange={(e) => {
                  if (e.target.value) setBaseModel(`~/.harnessx/${e.target.value}`);
                }}
              >
                <option value="">Choose a local model…</option>
                {localModels.map((m) => (
                  <option key={m.relPath} value={m.relPath}>
                    {m.file} ({m.sizeMB} MB)
                  </option>
                ))}
              </select>
            </label>
          )}

          <div className="lab-grid four">
            <label className="field"><span>LoRA rank</span><input type="number" min={1} value={rank} onChange={(e) => setRank(Number(e.target.value) || 1)} /></label>
            <label className="field"><span>LoRA alpha</span><input type="number" min={1} value={alpha} onChange={(e) => setAlpha(Number(e.target.value) || 1)} /></label>
            <label className="field"><span>Learning rate</span><input type="number" step="0.00001" value={lr} onChange={(e) => setLr(Number(e.target.value) || 1e-4)} /></label>
            <label className="field"><span>Epochs</span><input type="number" min={1} value={epochs} onChange={(e) => setEpochs(Number(e.target.value) || 1)} /></label>
            <label className="field"><span>Context</span><input type="number" min={128} value={ctx} onChange={(e) => setCtx(Number(e.target.value) || 4096)} /></label>
            <label className="field"><span>Batch size</span><input type="number" min={1} value={batch} onChange={(e) => setBatch(Number(e.target.value) || 1)} /></label>
            <label className="field"><span>Threads</span><input type="number" min={1} value={threads} onChange={(e) => setThreads(Number(e.target.value) || 1)} /></label>
          </div>

          <h2>Dataset</h2>
          <div className="provider-row">
            <button className="btn small" onClick={() => setDataset(SAMPLE_DATASET)}>Load example</button>
            <button className="btn small" onClick={() => datasetRef.current?.click()}>Import JSONL</button>
            <button className="btn small" onClick={() => void saveDataset()}>Save JSONL</button>
            <input
              ref={datasetRef}
              type="file"
              accept=".jsonl,.json,.txt"
              hidden
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (!file) return;
                void file.text().then(setDataset);
                e.target.value = "";
              }}
            />
          </div>
          <textarea
            className="lab-dataset"
            rows={10}
            value={dataset}
            spellCheck={false}
            onChange={(e) => setDataset(e.target.value)}
            aria-label="Training dataset JSONL"
          />
          <p className="hint">
            {parsed.stats.examples} examples · {parsed.stats.messages} messages · ~
            {parsed.stats.approxTokens.toLocaleString()} tokens
          </p>
          {parsed.stats.errors.map((e) => (
            <div className="error-banner" key={e}>{e}</div>
          ))}

          <h2>Command</h2>
          <pre className="code-view lab-command">{command}</pre>
          <div className="provider-row">
            <button className="btn small" onClick={() => void copy(command, "Command")}>Copy command</button>
            <button className="btn primary small" onClick={() => void saveTrainingKit()}>Save training kit</button>
          </div>
          <p className="hint">
            The kit writes <code>{trainName}.jsonl</code>, <code>{trainName}.training.json</code> and{" "}
            <code>{trainName}.command.txt</code> under <code>.harnessx/lab/</code> (or downloads them
            in the browser). Training itself can take hours and needs the base model plus a llama.cpp
            build with fine-tune support. On Windows, replace leading <code>~</code> with{" "}
            <code>%USERPROFILE%</code> (or run the command from your home folder).
          </p>
        </section>
      )}

      {tab === "quantize" && (
        <section>
          <p className="hint">
            Estimate an output size and generate a <code>llama-quantize</code> command. The source is
            never modified; the command writes a new file.
          </p>
          <div className="lab-grid two">
            <label className="field">
              <span>Source GGUF</span>
              <input value={source} placeholder="~/.harnessx/models/…/model-F16.gguf" onChange={(e) => setSource(e.target.value)} />
            </label>
            <label className="field">
              <span>Output name</span>
              <input value={quantOut} onChange={(e) => setQuantOut(e.target.value)} />
            </label>
          </div>
          {!info && (
            <label className="field">
              <span>Parameters (billions, for the estimate)</span>
              <input type="number" step="0.1" value={paramB} onChange={(e) => setParamB(e.target.value)} />
            </label>
          )}
          {info && (
            <p className="hint">
              Using the inspected model: {fmtCount(info.parameterCount)} parameters, source {fmtBytes(info.fileSize)}.
            </p>
          )}
          <table className="lab-table">
            <thead><tr><th>Type</th><th>Bits/weight</th><th>Estimate</th><th>Note</th></tr></thead>
            <tbody>
              {QUANT_OPTIONS.map((q) => (
                <tr key={q.id} className={q.id === quant ? "lab-selected" : ""} onClick={() => setQuant(q.id)}>
                  <td><b>{q.label}</b></td>
                  <td>{q.bits}</td>
                  <td>{estimateQuantMB(parameterCount, q.bits).toLocaleString()} MB</td>
                  <td className="hint">{q.note}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <h2>Command</h2>
          <pre className="code-view lab-command">{quantCommand}</pre>
          <div className="provider-row">
            <button className="btn small" onClick={() => void copy(quantCommand, "Command")}>Copy command</button>
            <button
              className="btn small"
              onClick={() =>
                void saveLab(`${trainName || "quantize"}.command.txt`, `${quantCommand}\n`).then(
                  (p) => toast.success(`Command saved: ${p}`),
                  (e) => toast.error((e as Error).message || String(e)),
                )
              }
            >
              Save command
            </button>
          </div>
        </section>
      )}
    </main>
  );
}
