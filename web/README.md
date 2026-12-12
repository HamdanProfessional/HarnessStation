# HarnessStation on the web

The primary build of the app. It reuses the **entire** desktop `src/` tree —
there is no forked UI — and small models run on WebGPU in the tab, so trying it
needs no install, key or server.

```bash
npm run dev            # http://localhost:5175
npm run web:build      # static site -> web/dist
npm run web:preview
```

## How it works

The desktop app talks to a Rust backend through five `@tauri-apps/*` module
imports. The web build aliases each of those to a browser shim in `web/shims/`,
so the same call that reaches Rust on the desktop reaches a browser API here:

| Import | Desktop | Web shim |
| --- | --- | --- |
| `api/core` (`invoke`) | Rust commands | `core.ts` — a dispatcher; a command is implemented or fails honestly |
| `plugin-fs` | files under `~/.harnessx` | `fs.ts` — the Origin Private File System |
| `plugin-http` | CORS-free Rust HTTP | `http.ts` — native `fetch` (so CORS applies) |
| `api/event` | Rust event bus | `event.ts` — a local no-op bus |
| `plugin-opener` | OS open | `opener.ts` — `window.open` |
| `plugin-updater/process` | installer self-update | `updater.ts` — reload the page |

## What works, and what can't

Runs in the browser, and verified end-to-end:

- **Chat** — streamed replies render token-by-token (native fetch + the app's
  SSE parser), against any CORS-enabled provider. Proven with a mock provider.
- **Voice input** — getUserMedia capture (`mic.ts`) → 16 kHz WAV in OPFS →
  transformers.js Whisper (`whisper.ts`), reusing the desktop's record-then-
  transcribe-a-file flow.
- **Voice output** — Kokoro (already WASM), cloud engines, or the browser's own
  SpeechSynthesis voices (`speak.ts`) as the system-voice equivalent.
- **Storage** — settings, conversations and presets persist to OPFS; keys go in
  a browser secret store (`secret.ts`).
- **In-browser models** — WebLLM runs small quantised models on WebGPU
  (`providers/webllm.ts`), with the weights cached in the browser after the
  first download. No install, no server, no API key.
- Plus all the views, memory and knowledge.

Runs client-side — no server, loaded into the user's own memory, over one
sandboxed OPFS workspace:

- **Files** — the file tools operate on a persistent workspace in OPFS
  (`vfs.ts`), sandboxed so a path can't escape into the app's own data.
- **Python** — real CPython via Pyodide (`pyodide.ts`), loaded from CDN on first
  use.
- **Terminal** — a coreutils subset (`shell.ts`): ls, cat, echo, grep, pipes,
  redirection, `&&`/`;`, cd — over the same workspace. Fast to start, and enough
  for most file work.

Still genuinely can't run in a browser tab:

- **Native GGUF models and local servers** — WebGPU covers small in-tab models;
  llama.cpp/Ollama/LM Studio need a native process (and an https page can't
  reach `http://localhost` anyway).
- **stdio MCP, device mesh, native in-app browser** — need a real OS process.
- **Provider CORS** — a provider that doesn't send CORS headers needs a proxy.

Those surface in the UI as ordinary "not available" errors rather than crashes.

## Adding a browser backend for a command

As subsystems land (mic, STT, the VM), register the command in `core.ts`:

```ts
registerCommand("mic_start", async (args) => { /* getUserMedia … */ });
```

No change to the app code — it keeps calling `invoke("mic_start")`.
