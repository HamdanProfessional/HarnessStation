# HarnessStation

**Your AI chat. Your machine. Your keys.**

Local-first. No account. No telemetry. On desktop your keys stay in the OS
keychain; in a browser they stay in that browser's storage. Your chats never
leave your machine.

A serious AI chat app for people who'd rather their conversations weren't on
someone else's server. You bring the model — a local one through Ollama or
LM Studio, or a cloud one through your own API key — and the app gives it real
tools: your files, a terminal, the web, a browser it can drive, knowledge, memory
and a voice you can talk to.

The web app is the front door: open a tab, download a small model, and run it on
WebGPU — no install. The desktop build (Windows and Linux) adds native GGUF
models, stdio MCP and the device mesh. **Ships with no API keys of its own.**

Built with Tauri v2, React 19 and TypeScript, with a Rust backend.

---

## Getting started

No technical knowledge needed. Open the app and it asks one question — how do
you want to run your AI?

- **Free, in your browser.** A small model downloads once (about 0.3 GB), then
  runs on your graphics card and works offline. Nothing leaves the tab. Needs
  Chrome or Edge.
- **Google Gemini, free.** Three steps on screen: open Google AI Studio, click
  *Create API key*, paste it. Smarter than on-device models. On the free tier
  Google may use conversations to improve its products.
- **Download a free AI to this computer.** Desktop app only — pick one in
  Discover.
- **A key you already have** — Claude, ChatGPT, Grok, Groq, OpenRouter or
  Mistral. Paste it and the app works out which service it belongs to, checks
  that it works, and picks a sensible model.

You can start typing first: pressing Send opens the same choices and sends your
message as soon as you're connected. The menu at the top of every chat switches
models.

New installs start in **Simple mode** — chat, voice, your models and Live
mode, nothing else. Agents, workflows, MCP, model comparison, evals, the trace
view and token counts are one click away under **Show all features** in the
sidebar. Updating from an earlier version keeps the layout you had.

## What it does

**Conversations** — streaming chat with markdown, branching, editing, snapshots,
folders, and automatic compaction so long chats don't run out of context.
Projects group chats that share a brief, documents and memory.

**Tools** - files, terminal, web, browser control, media generation, and your own
scripts in JavaScript or Python. Every tool is off until you enable it, and file
access is confined to a working directory you choose. A **Plan mode** offers only
read-only tools, the model keeps a visible task list, and **apply_patch** applies
multi-file edits all-or-nothing.

**Knowledge** — index documents and the model searches them semantically, so it
answers from your material rather than from what it half-remembers.

**Memory** — facts persist across conversations in three scopes (chat, project,
global), capped at a fifth of the model's context window so recall never crowds
out the conversation.

**Voice** — talk to it. Whisper for speech recognition and Kokoro for synthesis,
both running locally; cloud engines (OpenAI, ElevenLabs, Cartesia, Groq) when
quality matters most. Optional 3D VRM or MMD avatar.

**Browser control** — a real browser embedded in the conversation that the model
can read and click, or an extension that drives the Chrome you already use, with
the sessions you're already signed into.

**Live mode**: say what you want and watch it happen. A model watches the
screen as it changes and clicks, types and scrolls while you talk. It can work
in a practice shop, the built-in browser, your Chrome, or a Windows app. It
skips the screenshot loop: the screen reaches the model as a short text list of
controls, then only what changed, about 70 tokens a step instead of a
1,000-plus-token picture. Use a realtime voice model (OpenAI, Gemini), talk to
one on your own computer (Liquid LFM3-Omni through llama.cpp), or type to any
chat model, including a local one. Touch the mouse to take over. It asks
before anything that pays, sends or deletes, and Escape twice stops it.

**Automation** — save a role as an agent, chain steps into a workflow, run either
on a schedule, or put several agents on one job at once.

**MCP** — connect Model Context Protocol servers over stdio or HTTP. Tools are
disclosed progressively, so connecting ten servers costs the same startup context
as connecting one.

**Device mesh** — pair the machines you own so they can share models, tools and
knowledge. Discovery over the LAN, pairing by a code that never crosses the wire.

**Lab** - inspect a GGUF's metadata, architecture, parameter count and tensor
mix in the tab; build a JSONL training dataset and a `llama-finetune` plan; and
estimate quantizations with copy-ready `llama-quantize` commands.

**Models** - any OpenAI-compatible endpoint plus Anthropic. Connect a
subscription you already pay for (Claude Pro/Max, GitHub Copilot) as a backend,
chain providers into combos that fail over on their own, and see which ones
are rate-limiting you before you wonder why replies got slow. Compare models
side by side, score them against your own eval set, and check public
benchmarks before paying for one. In the browser, small quantised models run
locally on WebGPU via WebLLM — no install, key or server.

**Open API** — the app is also a server: an OpenAI- and Anthropic-compatible
endpoint on loopback, so Claude Code, opencode, Aider or any SDK can drive
your models, agents and combos — local ones included. `hs endpoint` prints
the configs; Settings → Devices shows them with copy buttons.

**Value** — live prices for ~6,600 AI models, plus VPS and GPU compute, read
straight from the providers' own public price lists. No key and no account: these
are published numbers, and every row links to the page it came from. Ranks on
what a workload would actually cost — cache reads, cache writes, batch discounts,
long-context tiers and rate-limit feasibility, not the sticker price.

## Documentation

Full documentation lives in [`docs-site/`](docs-site/) — 40 pages including
end-to-end walkthroughs for real jobs: working with a codebase, research,
automating a recurring report, document processing, web scraping.

```bash
npm run docs:dev       # http://localhost:5174
npm run docs:build     # static site → docs-site/dist
```

Start with [what this is](docs-site/content/index.md),
[your first chat](docs-site/content/start/first-chat.md), or the
[use cases](docs-site/content/use-cases/overview.md).

## Running it

Prerequisites: [Node.js](https://nodejs.org) 20.19+. The web build needs nothing
else; use Chrome or Edge for WebGPU models.

```bash
npm install
npm run dev            # browser build → http://localhost:5175
npm run web:build      # static site → web/dist
```

The desktop app additionally needs [Rust](https://rustup.rs) and a C++ toolchain
— VS 2022 Build Tools with the C++ workload on Windows, `build-essential` on
Linux.

```bash
npm run tauri dev      # run the desktop app
npm run tauri build    # produce an installer
```

The first Rust build compiles several hundred crates and takes a few minutes.
Later builds are incremental.

```bash
npm test               # 1,300+ tests
npx tsc --noEmit       # type-check app and docs site

npm run build          # production bundle
npm run check:bundle   # fail if the entry chunk grows past its budget
npm run check:bundle:web   # the same budget for the browser build (after web:build)

# Price feeds change upstream; this checks the adapters against the real APIs.
PRICING_LIVE=1 npx vitest run tests/pricing.live.test.ts
```

## Where your data lives

One folder, plain JSON, no database:

```text
~/.harnessx/
├── settings.json      # providers (no keys), instructions, preferences
├── conversations/     # one JSON file per chat, plus an index
├── presets/           # saved prompt + parameter combinations
├── snapshots/         # chat snapshots
├── agent-memory/      # per-agent memory
├── avatars/           # imported VRM / MMD characters
├── models/            # models downloaded through the app
└── engines/           # Whisper, Piper
```

**API keys are not in there.** They go in your OS credential store — Windows
Credential Manager, or Secret Service on Linux.

In the browser build the same layout lives in that site's private browser
storage (the Origin Private File System), and API keys are kept in the
browser's local storage. That is weaker than an OS keychain — anything with
access to the site's storage can read them — so the setup screen tells you the
key is saved in this browser only.

## What leaves your machine

Worth stating plainly, because "AI app" usually implies otherwise.

Your prompts, files and documents go to the model provider **you** chose, and
nowhere else. With a local model they don't leave at all. While Live mode is
on, the text of the controls on screen (never password fields) goes to that
same provider too. There is no account, no
telemetry, and no server holding your conversations.

The one exception is public benchmark data, fetched through the gateway in
[`server/`](server/) so the Benchmarks panel isn't empty. It carries no key of
yours and no data about you — it's public information about models.

Provider keys, media keys and MCP credentials are deliberately **not** routed
through that gateway. They're yours, they stay on your machine, and they go only
to the service they belong to.

One exception, in the browser build only: a few services refuse calls from a
web page (Anthropic, Ollama Cloud, SambaNova, NVIDIA, Lambda, GitHub Models and
Avian), so the browser build relays those requests through the gateway's
`/api/llm-proxy`. It passes your key straight through to that service and does
not store or log it. The desktop app calls every service directly.

## Repository layout

| | |
| --- | --- |
| `src/` | React frontend — views, state, provider clients, tool implementations |
| `src-tauri/` | Rust backend — audio capture, MCP, browser bridge, mesh, keychain, speech |
| `extension/` | Chrome MV3 extension for driving the user's own browser |
| `server/` | Gateway for shared benchmark data (optional; not needed to run the app) |
| `docs-site/` | Public documentation — markdown plus a small React renderer |
| `docs/` | Internal planning notes and release process |
| `tests/` | Vitest suite |

## Status

Early software, used daily, with rough edges — the documentation says where they
are rather than glossing over them. Two worth knowing before deploying it widely:

- **Not code-signed.** Windows shows an unsigned-application warning on first
  launch.
- **The device mesh is not encrypted yet.** The handshake protects credentials
  and blocks replay, but request bodies are plaintext. Fine on your own network;
  across the internet, put it inside a VPN or tunnel.

See [`docs/roadmap.md`](docs/roadmap.md) for what's planned.
