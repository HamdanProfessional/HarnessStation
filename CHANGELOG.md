# Changelog

All notable changes are recorded here. Versions follow [semantic versioning](https://semver.org).

## [Unreleased]

### Added
- **Live mode** (Automation › Live): a model that watches the screen as it
  changes and acts while you talk, instead of the screenshot → send → wait →
  click loop. The screen reaches the model as a short list of named controls
  (`[e12] button "Add to basket"`) once, then only what changed. Each action
  waits for the page to settle, spinners included, not a fixed sleep. Its
  result is the change it caused: about 70 tokens a step on the practice shop,
  against about 1,100–1,400 for one screenshot.
  - **Where it works:**
    - a built-in practice shop (also in the web version)
    - the in-app browser
    - your own Chrome or Edge, through the bridge extension
    - Windows apps, read through UI Automation by a PowerShell helper (no Rust
      changes)
  - **Models:**
    - OpenAI Realtime and Gemini Live keep one open voice connection, and you
      can talk over them.
    - Any chat model, local ones included, works typed. It still sends the
      screen as text and only the changes.
    - A voice model on this computer: Liquid LFM3-Omni 2B (in Discover), or
      any model llama.cpp says hears and speaks, through its `/v1/realtime`.
      It's found while loaded and listed first. Nothing leaves the machine.
      The OpenAI adapter covers it, adjusted for what llama.cpp does
      differently: it has no server-side turn detection, takes only user
      messages, rejects truncation, and sets its own output rate.
      - Small models get each tool without the optional settings that only
        fine-tune it (`read_text`'s length, `wait`'s seconds, `type`'s
        `replace`). LFM3-Omni 2B filled in `"max_chars":6000` and repeated it
        until cut off, about 30 seconds a step. Without it, a step takes 6–7
        seconds on a Quadro P1000.
      - Local replies stop at 1,024 tokens, over a minute of speech.
        llama.cpp has no limit by default and notices a hang-up only between
        replies, so a model stuck in a loop kept the GPU busy for minutes
        after Live stopped.
      - `tests/live.local.net.test.ts` (`LIVE_LOCAL_URL=…`) runs the adapter
        against a real llama-server and prints latency, real-time factor and
        what the model did on the practice shop.
  - **You stay in charge:**
    - Touching the mouse or keyboard pauses it.
    - New words cut in mid-task.
    - Paying, sending, posting, deleting and form submits wait for a yes.
    - Password fields and file pickers are off limits.
    - Escape twice stops it, and it stops by itself after five idle minutes.
  - Usage counts toward spend caps, and the first cloud session explains what
    is sent.
  - It's in the sidebar in Simple mode too.
  - Docs: `docs-site/content/guide/live.md`.
  - Opt-in tests run the observer and an end-to-end session in real Chrome
    (`LIVE_BROWSER=1`). `LIVE_BENCH=1` also prints the cost of each step next
    to a screenshot. `LIVE_NET=1` signs in to OpenAI Realtime and Gemini Live
    with a fake key and checks that the user sees a plain "didn't accept that
    key" message. `tests/live.csp.browser.test.ts` recreates the desktop app's
    script policy, which hashes Tauri's own scripts and so blocks inline
    scripts and `blob:` modules. The practice shop starts through the frame's
    own `Function`, and the mic worklet is a file
    (`public/live-mic-worklet.js`), so both work under that policy.

### Security
- **SVG code blocks can no longer execute.** A ```svg fence was injected into
  the DOM raw, and SVG carries `<script>`, event attributes and
  `<foreignObject>` — in a Tauri webview an XSS reaches every app command.
  Previews are now sealed into an `<img>` (data URL), which cannot run
  scripts, fire handlers, load external references or render foreignObject.
  Same picture, no attack surface, no sanitizer allowlist to maintain.
- **The browser-extension bridge authenticates both ways.** The WebSocket on
  127.0.0.1:8791 used to accept any connection and let it replace the real
  extension — and since WebSockets ignore CORS, any webpage could do it and
  feed the agent fabricated page contents. Connections are now refused unless
  the WebSocket Origin is a real extension origin *and* the client presents
  the bridge token (shown with a copy button in the Browser panel, pasted once
  into the extension's new options page).
- **The cloud-sync session token lives in the OS keychain**, not
  settings.json — same rule as provider keys. Existing sessions migrate on
  first use and the plaintext copy is scrubbed. (Blob confidentiality was
  never affected; the AES-GCM key was always vaulted.)
- **Community imports show what they'll run before installing.** Agents and
  setup templates now open a review dialog with their instruction text and
  tool grants — a published "agent" is arbitrary instructions plus tool
  permissions, and that deserves a look before it lands.
- **The loopback API now requires a bearer token, and wildcard CORS is gone.**
  Any webpage in any browser could previously POST to `127.0.0.1` and drive the
  app's models — spend tokens, read the model list, use it as a free proxy.
  The server now answers 401 to everything that doesn't present the token
  (`Authorization: Bearer` or `x-api-key`), which is minted once on first
  start, lives in settings.json, and is printed by `hs endpoint` and the
  Devices panel's paste-ready configs. **Existing external clients need the
  new token after updating.** CORS headers were removed entirely: real
  clients aren't browsers, and their absence is what stops a page from
  *reading* responses.
- **The fs tools' sandbox is real.** `resolve()` passed absolute paths
  straight through and never normalized `..`, so `read_file("C:/anywhere")`
  walked out of the working directory the README promised would confine it.
  Paths are now lexically normalized, canonicalized through their deepest
  existing ancestor (symlinks and `\\?\` prefixes included), and prefix-checked
  against the base; escapes are refused with the resolved path in the error.
- **MCP stdio spawn no longer chains shell commands.** Non-.exe commands went
  through `cmd /C` with raw arguments, so an imported config with an argument
  like `&calc` executed a second program. Arguments are now pre-quoted for
  cmd's parser (metacharacters stay literal), and commands containing quotes
  are refused.
- **Concurrent python tool calls no longer clobber each other.** The fixed
  temp filenames (`hs_pytool_run.py`) meant a swarm's parallel calls wrote
  over the same file mid-run; names are now unique per invocation.
- Stale comment in mesh.ts claimed mesh traffic "isn't encrypted yet" — it
  has been sealed with ChaCha20-Poly1305 since protocol v2; the comment now
  describes the actual residual exposure (metadata, no forward secrecy).
- **Deep links confirm before they change anything that matters.** A crafted
  `?system=…&key=…` link used to rewrite the chat's system prompt and install
  an attacker's API key on load, no questions asked — prompt injection by URL.
  Links now show every consequential change (system prompt, keys, new
  providers, trial redemptions) in a confirm dialog first; plain
  provider/model/style selection still applies silently.
- **The shared ui-kit package got the same SVG fix** as the app (its copy of
  the raw-DOM render survived the first patch).
- **Importing a custom tool asks first** — pasted JSON is untrusted, and a
  tool is arbitrary code running with the app's permissions once enabled.
- **Guardrail regexes run against a length-capped subject**, so a
  catastrophic-backtracking pattern pasted into Settings can stall a tool call
  but can't hang the app on huge tool arguments.
- **The desktop app ships a Content-Security-Policy** instead of
  `"csp": null`. It keeps Tauri IPC (`ipc:` / `ipc.localhost`), asset URLs,
  provider HTTPS, data/blob media and the inline scripts React artifacts need,
  while blocking object plugins and scripts from origins other than the app.
  The policy needs a desktop smoke test through the in-app browser and a React
  artifact before release — those paths are why `script-src` still permits
  inline/eval.

### Removed
- **The in-browser Linux VM is gone.** v86, its ~14 MB kernel/BIOS images, the
  Settings toggle and the terminal routing were removed; the web terminal is the
  coreutils shell over OPFS. This is the "no install, no tiny Linux" direction:
  small models run on WebGPU in the tab instead.
- **Dead code with no callers anywhere in the tree:** the superseded
  `Onboarding` modal (and its CSS/test), `public/vite.svg`, and a set of
  unreferenced helpers (`transcribeWav`, `listWindowsVoices`,
  `installedVoiceLanguages`, `refreshCatalog`, `seriesFor`, `alertDialog`,
  `stopChannels`, `hasDeepLink`, `fsExists`, `claudeStatus`, `hostRunning`,
  `kokoroSupports`, `webllmLoading`, `paneMounted`, `meshActivity`,
  `resetPointerTracking`, `isWindows`/`exeName`, the duplicate `estimateTokens`,
  and unused web-shim exports). `tsc --noUnusedLocals` and the full Vitest suite
  are clean afterwards.

### Performance
- **Transcript rows are memoised.** A streaming token replaces only the last
  message object; `MessageRow` now skips every earlier row instead of re-running
  artifact detection, tool cards and metadata for the whole conversation. The
  old inline map also kept edit state in `ChatWindow`, so a keystroke in the
  editor re-rendered the transcript; edit state now lives in the row.
- **The markdown renderer is its own chunk.** `react-markdown` + the syntax
  highlighter (305 kB minified / 92 kB gzip) used to sit in the entry bundle
  even though a fresh window has no messages to render. It now lazy-loads after
  first paint, with the app preloading it while idle. The trace view and the
  opt-in browser dock are lazy too. Entry chunk: **816 kB / 256 kB gzip →
  ~475 kB / ~154 kB gzip** (−42% / −40%); a plain-text fallback covers the rare
  case a message renders before the chunk arrives.
- **The budget is enforced.** `npm run check:bundle` fails if the entry chunk
  exceeds 600 kB or if the markdown renderer lands back in it, and CI builds the
  app on Linux before running it. The 816 kB regression can't quietly return.

### Reliability
- **JSON writes are atomic.** Settings, chats, the chat index, presets, agent
  memory, vectors, backups and exports now write to a sibling `.tmp` file and
  rename it into place. A crash or full disk mid-write leaves the previous file
  intact instead of a half-written JSON document. The desktop capability gains
  `fs:allow-rename` scoped to `$HOME`; the web OPFS shim implements rename as
  copy-then-delete (best-effort; OPFS has no portable atomic move yet).
  Writes to the same file are queued: several chats flushed at once all
  rewrite the index, and overlapping writes would share its `.tmp` (one save
  failing with ENOENT) and drop each other's index entries.
- **"Download & run" is one decision.** Discover's curated models now download,
  switch to My Models, and load automatically through a sessionStorage handoff;
  the existing "Download" path remains for the HF search results. LFM2.5 230M
  is the smallest entry, so the first-run local path is ~150 MB, not ~700 MB.

### Changed
- **New chats start with every tool off**, as the README and the Tools page
  already said ("every tool is off until you enable it"). They used to start
  with all the built-in tools on, a terminal pointed at the home folder
  included. Turn tools on per chat in the chat settings. Once you've granted
  tool access, a model can also find and ask for one itself (`find_tools`,
  `enable_tool`).
- **First run asks "how do you want to run your AI?" in plain words.** The
  empty chat now offers cards instead of a bare API-key field: a free AI that
  runs in the browser (WebGPU, one download), Google Gemini's free tier with
  numbered steps and a link straight to the key page, a local download on
  desktop, and "I have a key from another service", which recognises the key
  from its prefix, checks it with the service before saving, and picks a
  sensible default model. Errors read as what to do ("Google didn't accept
  that key…"), not as HTTP codes.
- **Send never dead-ends.** Pressing Send with nothing connected opens the
  same setup cards in a dialog and keeps the message; it sends by itself once
  an AI is connected.
- **The chat header is a model menu.** In a one-model chat the header names
  the AI you're talking to, grouped by service, with "+ Connect an AI
  service…" at the bottom. New chats start on a model that can actually
  answer.
- **Simple mode on new installs.** Fresh installs start with the chat-settings
  panel closed, and with the agent-mode tabs, Trace button and token counts
  hidden. Existing installs keep their layout; "Show all features" in the
  sidebar turns it off.
- **Phones get one panel at a time.** Below 760px the sidebar and chat
  settings are drawers over the chat with a tap-to-close backdrop, both start
  closed, and picking a chat closes the sidebar.
- **Refreshed look.** Neutral graphite surfaces instead of navy (dark and
  light), a centred 760px reading column, replies as plain text and your
  messages as soft bubbles, 15px chat text, a floating rounded composer with
  icon buttons and a round Send, a quieter sidebar (sentence-case headings,
  fills instead of accent rails), and a borderless header. Tokens are
  mirrored into `packages/ui-kit`.
- **Fewer technical words.** "No key"/"Key set" → "Not connected"/"Key saved";
  My Models says "Your AI services", "Add key" and "+ Backup key"; "New call"
  → "Voice call"; the missing-model error points at the model menu.
- **`npm run dev` is now the web build.** `npm run desktop:dev` serves the
  desktop frontend for Tauri (whose `beforeDevCommand` was updated), and CI and
  release verification build and budget both bundles. The web app is the
  zero-install path; the desktop remains for native GGUF models, stdio MCP and
  the device mesh.

### Fixed
- **Installing the llama.cpp engine works again.** llama.cpp's "latest"
  release now carries only a pointer (`nightly-tag.txt`) to the nightly
  build that has the binaries, so the installer found nothing to download.
  It now follows the pointer, falling back to the newest recent release with
  Windows builds. It also picks the right CUDA build: CUDA 13 doesn't run on
  cards older than the GTX 16 series or on drivers before 580, so those get
  CUDA 12, and the CUDA runtime that's downloaded matches the version chosen.
  `detect_hw` now reports the GPU's compute capability and driver for this.
- **The newest installed engine is the one used.** Engines were sorted as
  strings, which put b9800 ahead of b13368. They're now sorted by build
  number. My Models shows the installed engine, with an **Update engine**
  button, and a model known to need a newer build (LFM3) updates the engine
  before it loads.
- **Projector files work.** An `mmproj-*.gguf` beside a model was listed as a
  model of its own and never passed to llama-server, so vision and audio
  models loaded text-only. It's now paired with its model (same quant
  preferred) and loaded with `--mmproj`. Deleting the model removes a
  projector nothing else uses. Discover downloads the projector with models
  that need one.
- **A model that won't load says why.** llama-server's output goes to
  `~/.harnessx/logs/llama-server.log`, and My Models reads it to say, in a
  sentence, that the engine is too old for the model, that it ran out of
  memory, or that the projector failed. Before, it said only that the server
  stopped.
- **The hang watchdog no longer reports a hang one minute after every launch.**
  It skipped its pings during the first minute's grace period, so nothing could
  answer them. The first check after that read the whole minute as silence. A
  release build then restarted itself with "stopped responding" for no reason,
  and a dev build logged a 60-second hang. Pings now go out during the grace
  period, and only the judging waits. Unit tests cover the loop's decisions.
- **A reinstall or reset no longer deletes saved API keys.** Keys live in the
  OS keychain, which outlives `~/.harnessx`. With no settings file, the app
  started from bare defaults, and its first save wrote a blank key for each
  built-in provider (OpenAI, Anthropic and the rest). A blank deletes the
  keychain entry. A first run now picks up the keys that are already there.
- **The browser build no longer says keys are in the OS keychain.** My Models
  told web users their key was "stored in the OS keychain"; in a browser it
  is in the site's local storage. Setup and My Models now say the key is saved
  in this browser only, and the README documents that and the few services
  whose browser requests are relayed through the gateway.
- **An empty chat opens at the top.** The chat pinned itself to the bottom
  even with no messages, so on smaller windows and phones the heading of the
  welcome screen started scrolled out of view.
- **Kokoro runs ONNX Runtime from the app on desktop, not from a CDN.**
  transformers.js points the runtime at cdn.jsdelivr.net, and with that set it
  `import()`s its loader from there — blocked by the new CSP's `script-src`,
  and a network dependency for a voice meant to work offline. The desktop now
  uses the loader and `.wasm` bundled with the app. `desktop:dev` keeps
  `onnxruntime-web` out of dependency pre-bundling, which otherwise left its
  `.wasm` URL pointing at a file that doesn't exist. The web build still uses
  the CDN.
- **`hs --port` works before the app has ever run.** `diagnose()` checked for
  `~/.harnessx/settings.json` before honouring an explicit port, so `hs-acp`
  failed its initialize handshake on a fresh machine even when the port pointed
  at a working server. The missing-config and enabled-toggle checks now only
  apply when no port was named.
- Per-message cost in Battle/Collaborate chats was priced against the chat's
  model; participant messages now record the model that produced them and are
  priced accordingly.
- The ACP client test that cancels a hanging permission request now handles the
  in-flight turn promise it intentionally abandons, so `npm test` no longer
  exits non-zero on an unhandled rejection.
- **`@huggingface/transformers` and `esbuild` are declared dependencies.** Both
  were imported directly (the web speech shim and `build-react-runtime.mjs`)
  while only existing via hoisting from `kokoro-js` and Vite. A dependency
  reshuffle could have broken those builds; `npm ls` now shows both at the top
  level.
- Toasts dismiss with Escape (clicking worked; keyboards didn't).
- Dead code removed in ContextMenu.

### Noted
- Cloud-sync PBKDF2 stays at 200k iterations for now: raising it invalidates
  every existing login AND decryption key simultaneously. Doing it safely
  means versioned KDF params server-side plus a re-encryption migration —
  documented in cloud.ts, scheduled, not forgotten.

### Added
- **The in-browser model is now an agent, and starts at ~0.3 GB.** WebLLM was
  excluded by the tool resolver even though its transport supports OpenAI-shaped
  tool calls; it now gets the same tools as an OpenAI-compatible provider, with
  the existing plain-chat fallback for tiny models. First run uses SmolLM2 360M
  instead of Llama 3.2 1B, so trying the app no longer begins with a 0.9 GB
  download.
- **Opencode-style planning and patching.**
  - **Plan mode** is a per-chat switch in the tools panel. It filters the tool
    set to a read-only whitelist and adds an explicit plan prompt, so the model
    investigates and proposes without being able to edit or run anything.
  - **todo_write** gives the model a visible task list above the transcript,
    with pending / in-progress / done / cancelled states and a clear button.
  - **apply_patch** applies multi-file exact-text changes all-or-nothing: every
    file is read and every snippet is validated before any write, and the errors
    list every bad change.
- **Lab (experimental).** A new Library view with three benches:
  - **GGUF inspector** — reads a GGUF header/metadata/tensor table in the tab
    (never the weights), then reports architecture, context, parameter count,
    quantization mix, every metadata key and the tensor table.
  - **Training planner** — validates JSONL chat datasets, counts examples and
    approximate tokens, builds a `llama-finetune` command, and saves the dataset,
    config and command under `~/.harnessx/lab/` (or downloads them in a browser).
  - **Quantization planner** — estimates output size per quant type and builds
    the matching `llama-quantize` command, using the inspected model's real
    parameter count when available.
  Training and quantization are commands for a native llama.cpp build; the Lab
  plans and exports them, so the app doesn't pretend a browser can run them.
- **WebGPU is the web first run.** When the browser has WebGPU, the empty chat
  offers "Download & run" for Llama 3.2 1B (~0.9 GB) instead of starting with an
  API-key form. It downloads through WebLLM, adds the In-browser (WebGPU)
  provider, points the current chat at it, and caches the weights in the tab.
  The key path is one click away, and the web README/landing copy now leads with
  the no-install GPU path.
- **Liquid LFM2.5 230M is in Discover.** At ~150 MB it is the smallest local
  model option by a wide margin, which makes the "try a local model" path
  viable on very modest hardware. The entry matches LiquidAI's official GGUF
  (`LFM2.5-230M-GGUF`) and its real quant sizes.
- **CI exists.** The repo had no test workflow at all — only the release
  pipeline ran checks. New `ci.yml`: web tests + tsc on Ubuntu *and* Windows
  (the Windows leg would have caught the PowerShell/cmd-only bugs in this
  codebase's history), cargo tests + clippy `-D warnings` on Windows.
- **"Server default" temperature — the request can now carry no sampling at
  all.** New chats send no temperature field: a local llama.cpp/vLLM server's
  own sampler settings stand, instead of being silently overridden by a client
  constant. The config panel's temperature control gains a "Server default
  (send nothing)" checkbox; picking any number re-enables the slider. Existing
  chats keep their current value. Temperature 0 remains a real, sent choice.
- **ACP agents hosted in the chat (Option B).** Any agent from the ACP
  registry — Claude Code, Gemini CLI, Codex, 60+ more — runs inside
  HarnessStation: configure the command in Settings → ACP agents, run it in
  the new **ACP agents** view, and its streamed replies, tool-call status and
  permission requests surface in the transcript (permissions via the usual
  ask-first dialog). A Rust relay (`acp.rs`) shuttles newline-delimited
  JSON-RPC between the subprocess and the app; the protocol client
  (`lib/acp.ts`) owns id correlation and permission round-trips. Over time
  this retires the per-CLI wrappers — one protocol, every agent.
- **`hs-acp` — HarnessStation as an Agent Client Protocol agent.** The app's
  models, agents and combos appear in the agent picker of any ACP client
  (JetBrains 2026.2+, Zed, Devin Desktop). ACP launches `cli/acp.mjs` as a
  subprocess; prompts forward to the local API and replies stream back as
  `agent_message_chunk` frames, with cancellation, `max_tokens`, per-session
  history, and model selection at launch (`--model`/`--agent`/`--system`).
  Model-only by design — the editor's MCP servers are where tools come from.
- **The endpoint is now discoverable without the terminal.** Settings →
  Devices → Local API shows paste-ready, copy-button blocks for Claude Code
  and OpenAI-compatible tools (opencode, Aider, SDKs) while the server runs —
  the same output as `hs endpoint`, which previously was the only place it
  existed.
- **The first-run screen offers the subscription path.** "Already have Claude
  Pro or Copilot?" deep-links to Settings → Subscriptions, next to the
  existing key / provider / local-model options.
- **Connecting a subscription lands on a working model** — the current chat
  switches to the subscription provider and the toast says to send a message,
  instead of stranding you in Settings.
- **Smaller wayfinding**: My Models names subscription providers as
  subscriptions rather than "Key set"; the chat composer mentions the "/"
  prompt library; the sidebar search hints that meaning-based search needs an
  embeddings model.
- **Quota tracking from the provider's own 429s.** Every rate-limit response is
  recorded with its Retry-After; a success clears the record. My Models shows
  a "Limited · 3m" countdown badge on the affected provider, and combos try
  measured-exhausted steps last (reordered, never removed — when everything is
  limited your original order stands).
- **Subscription backends (Settings → Subscriptions).** Connect a Claude
  Pro/Max subscription (OAuth PKCE — approve in the browser, paste the code
  back) or GitHub Copilot (device flow) and it becomes a provider like any
  other: chat, voice, agents, combos, and anything pointed at the local API
  all use your existing subscription quota. Access and refresh tokens live in
  the OS keychain, never settings.json; refreshes are single-flight so a tool
  loop at token-expiry can't race the rotation. Claude speaks the Anthropic
  protocol with Bearer + OAuth beta headers; Copilot rides the
  OpenAI-compatible path with editor-identity headers. Codex/ChatGPT is not
  included — its endpoint speaks the Responses protocol. These flows identify
  as the official clients; providers tolerate that today and can change their
  terms — the panel says so where you connect.
- **Combos — fallback chains as one model.** Settings → Combos chains
  provider+model pairs into a named id (`combo/cheap-first`) that tries each
  step in order and moves on when one fails before replying — subscription,
  then cheap key, then free tier. Combos appear in every model picker, on the
  local API (both OpenAI and Anthropic protocols), and in Claude Code via
  `ANTHROPIC_MODEL=combo/cheap-first`. A chain never advances once text has
  started streaming, so a reply can't be duplicated or truncated.
- **Anthropic Messages endpoint on the local API** (`/v1/messages`) — Claude
  Code (or anything speaking anthropic-sdk) can now point `ANTHROPIC_BASE_URL`
  at HarnessStation and run any configured model, local GGUFs included.
  Streaming uses proper named-event frames; `count_tokens` is answered with a
  documented estimate; errors arrive in Anthropic's shape. `hs endpoint`
  prints the environment ready to paste.
- **Function calling on the local API** — OpenAI `tools` on
  `/v1/chat/completions` now pass through to the provider, and tool calls come
  back as `tool_calls` with `finish_reason` on both the streaming and
  non-streaming paths. Agents like opencode can drive HarnessStation's models
  with their own tools.
- **`hs chat` REPL** — a multi-turn interactive session with streaming replies
  and slash commands (`/new`, `/model`, `/agent`, `/system`, `/history`,
  `/exit`); Ctrl+C stops a reply without leaving. `hs endpoint` prints the
  base URL plus paste-ready configs for opencode-style tools and Claude Code.
- **Free tier surfaced** — Discover now leads with a "Free tier" section, and
  the Value tab gained a "Free only" filter over the feed's explicit free
  classifications.
- **Media generation as an MCP server** (`mcp-media/`) — a standalone,
  zero-dependency stdio server exposing `generate_image`, `generate_speech`,
  `generate_video` and `generate_3d` through the same four engines the app
  ships (OpenAI-compatible, A1111, Replicate). Point `MEDIA_CONFIG` at your
  `settings.json` and it reuses the models you already configured. Additive:
  the built-in tools stay until you switch. See `mcp-media/README.md`.
- **React artifacts in the canvas** — a ```jsx/```tsx block now compiles and
  runs in the sandboxed canvas instead of falling back to a code block.
  React ships from the app's own versions as a 189 kB IIFE inside the iframe;
  Babel transforms in the app (lazy ~2.7 MB chunk, loaded on first preview).
  Default-export a component (or name it Component/App/Demo) and it mounts;
  imports are limited to react/react-dom by design.
- **Avatar lip-sync and head tracking** — the VRM/MMD mouth now follows the
  measured loudness of the voice actually playing (WebAudio AnalyserNode on
  data-URL engines: Kokoro, Piper, WinRT data-URL, cloud), with the synthetic
  envelope kept for native SAPI where nothing is audible to analyse. The head
  eases toward the pointer, over the idle sway, on both rigs.
- **Prompt library** — type "/" at the start of the composer to insert a saved
  template or snippet; arrow keys navigate, Enter inserts, and "Save draft as
  snippet…" files the current draft away for reuse. Snippets and instruction
  templates share one store (`Template.kind`); ConfigPanel still applies
  instructions to the system prompt.
- **Semantic chat search** — behind the sidebar's substring fast path, chats
  that mean what you typed but don't say it now surface under "Semantic
  matches", ranked by embedding similarity. Uses the app's embeddings
  provider (Settings → Models); without one, search is substring-only exactly
  as before. Vectors cache per transcript in `conversations/vectors.json` so
  the embed cost is paid once per changed chat.
- **Value tab / price intelligence** — live prices for ~6,700 models plus VPS and
  GPU compute, read from providers' own published price lists. No key, no
  account; every row links to its source.
- **Multi-token prediction** for the local engine (`--spec-type draft-mtp`) —
  roughly 1.5-2x tokens/sec with no second model in memory. Off by default in
  Models -> Advanced; needs llama.cpp build 9200+ and a GGUF built with MTP
  heads, and is silently inert without them. Ships with
  `unsloth/Qwen3.6-27B-MTP-GGUF` in the staff picks.
- **Inline first-run key prompt** — a new user lands in the conversation instead
  of a chooser in front of a chooser.
- **Community library** — publish and import Skills, Agents, Workflows and
  Schedules; sort by trending / recommended / most-downloaded / newest; search,
  tag filters, and IP-based likes. Moderation: report → auto-hide, admin
  hide/restore/remove, per-IP publish limits, payload validation.
- **In-browser models (WebGPU / WebLLM)** on both web and desktop, with per-model
  download + progress.
- **Shareable setup links** (`?provider=&model=&style=&mode=`) and gateway
  **trial keys** (`?trial=CODE`) for zero-setup demos.
- **Secrets vault** — save API keys the model can use but never read.
- **Web voice** via the browser's built-in speech recognition (no model download).

### Changed
- **The transcript renders a window, not the whole history.** Opening a
  5,000-message chat used to build 5,000+ DOM subtrees; the page now renders
  the newest 200 with a "Show earlier messages" ramp at the top (scrolling to
  the top grows it automatically, and the reader stays anchored on the message
  they were reading). The autoscroll contract is untouched — the window only
  grows when the reader is at the top, where the follower already refuses to
  yank them down.
- **`npm run stress` now measures memory, not just throughput.** A new soak
  (`scripts/stress-memory.mjs`, STRESS-gated) prints the store layer's real
  footprint — 5,000 closed chats cost ~0.3 MB as stubs; hydrating one
  20,000-message transcript is per-chat and bounded — and samples the running
  app's own RSS, the `ps -o rss=` discipline: measure, don't assume.
- **Tool registry pruned to proper tools, in proper sections.** Removed three
  dumb tools: `calculate` (a one-line JS eval that taught models to outsource
  arithmetic and added an arbitrary-expression execution surface), `wikipedia`
  (a single-site wrapper over web_search + fetch_page), and `http_get` (its raw
  fetch role merged into `http_request`, which now also carries the
  offset-paging resume protocol http_get had). Sections fixed: `delete_path`
  joined the Coding agent set, `get_current_time` the Research set, media
  generation got its own set, and the MCP gateway tools are grouped under a new
  "MCP servers" section. A new meta-test files every user-facing built-in into
  at least one section, so orphans can't silently accumulate again.
- **House prompt sharpened against the leaked-prompt corpus** (asgeirtj/system_prompts_leaks):
  bans performative honesty ("Honestly?", "my blunt take") per ChatGPT's shipped
  rules; ambiguous requests now get a stated assumption and an answer instead of
  a clarifying question; tool-using models are told to find out with tools
  before asking; recalled memory now ships with guardrails — apply silently,
  never suppress honest feedback to honour a stored preference, never volunteer
  sensitive facts uninvited.
- New chats start with the built-in tools enabled.
- Flattened, professional UI (real icons, solid accent, no gradients).
- **Discover model catalog refreshed** against each provider's live docs. Several
  entries had gone past stale into broken: Groq's Llama 3.x / Qwen3-32B /
  Kimi-K2 endpoints and DeepSeek's `deepseek-chat` / `deepseek-reasoner` are
  retired and those ids now 404. Adds Qwen 3.8 27B to the local staff picks.
- **The catalog now checks itself.** `tests/catalog.live.test.ts` joins Discover's
  model ids to the live price feed and reports ids the feed has never heard of
  (`CATALOG_LIVE=1`). It found eight stale providers on its first run.

### Fixed
- **The Anthropic path no longer hides a 4096-token output cap.** With
  `max_tokens` unset it used to truncate long answers silently at 4096; it now
  derives the limit from the model's published maximum (models.dev /
  OpenRouter), falling back to 8192 for models without published facts. Your
  explicit max-tokens setting still wins.
- The release workflow decoded the Windows Authenticode certificate and then
  used nothing — signing silently never happened even with the secrets set. It
  now imports the .pfx into the runner's cert store and passes its thumbprint
  to the bundler via a `--config` override.
- `docs/freeze.md` claimed the entry chunk was ~6 MB (2.1 MB gzipped) and used
  that to justify freezing features. **The entry is 774 kB (241 kB gzipped)**;
  the 6 MB chunk is `web-llm`, which is lazy and was only named `index-*.js` by
  Rollup. The build now names it, so the log can't be misread the same way.

### Security
- **The device mesh now encrypts message bodies.** Both ends derive a
  per-connection key from the paired secret and the server's nonce, and seal the
  request and reply with ChaCha20-Poly1305. Previously the handshake was sound —
  the secret never crossed the wire — but bodies travelled as readable JSON, so
  anyone on the LAN could see which tools ran, with what arguments, and what came
  back. The token minted during pairing also went back in the clear; it is now
  sealed with everything else.

  Not a replacement for a tunnel, and the docs still say so: there is no forward
  secrecy (the key derives from a long-lived token), nothing authenticates the
  host, and call sizes and timings remain visible. Mesh protocol version is 2;
  a v1 peer gets "update both" rather than a silent plaintext downgrade.
- Replaced the compromised dev updater public key in `tauri.conf.json` with a
  placeholder so a build can't ship signed by the leaked key (see `SECURITY.md`).

## Project docs
- Licensed under **Apache-2.0** (`LICENSE`, `NOTICE`).
- Added `PRIVACY.md`, `TERMS.md`, `THIRD_PARTY.md`, `SECURITY.md`, and the
  `docs/launch-plan.md`.

---

*Release entries begin at v1.0.0. Until then, changes accumulate under
"Unreleased".*
