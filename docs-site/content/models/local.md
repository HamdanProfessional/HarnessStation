---
title: Running models locally
description: Using a model on your own hardware — what to install, what fits in your memory, and what you give up.
---

# Running models locally

A local model costs nothing per token, works offline, and sends nothing anywhere.
It's also weaker than a frontier cloud model, and that gap is real.

## What to install

**[Ollama](https://ollama.com)** is the simplest. Install, then:

```bash
ollama pull qwen3          # good all-rounder
ollama serve               # usually already running
```

**[LM Studio](https://lmstudio.ai)** gives you a GUI for browsing and loading
models, and a server you start from the Developer tab.

Both are detected automatically if they're running when you open
**Settings › Providers**.

### Or nothing at all: the built-in engine

The desktop app can run models itself, through [llama.cpp](https://github.com/ggml-org/llama.cpp).
Pick one under **Discover › Local models** and press **Download & run**. The
first time, the app also downloads the engine and chooses the build for your
computer:

- **NVIDIA GPU:** the newest CUDA build your card and driver can run. CUDA 13
  needs a GTX 16- or RTX 20-series card or newer, and driver 580 or newer.
  Older cards such as the GTX 10 series get CUDA 12.
- **Other GPUs, or a GPU too old for CUDA:** Vulkan.
- **No GPU:** the CPU build.

New model families need a newer engine. **My Models** shows the installed
engine with an **Update engine** button. A model known to need a newer build,
such as LFM3, updates it before loading. If a model won't load, My Models
reads the engine's log and says why, for example "This version of llama.cpp
can't run lfm3 models" or that it didn't fit in memory. The full log is in
`~/.harnessx/logs/llama-server.log`.

### Models that see, hear or speak

Some models come with a second, smaller file, the **projector**
(`mmproj-*.gguf`), which lets them take in pictures and sound, and for a few
of them, speak. Discover downloads it along with the model. A projector in the
same folder as the model loads with it, and My Models marks the model
"with its projector (sees and hears)". Without it, the model loads text-only.

**Liquid LFM3-Omni 2B** is one of these. It hears and talks back, so once it's
loaded, [Live](../guide/live) offers it as a voice model that runs entirely on
this computer.

## What will fit

The limit is memory. A rough guide for 4-bit quantised models:

| RAM / VRAM | Size | Realistic expectation |
| --- | --- | --- |
| 8 GB | 3–4B | Chat and simple edits; tool use is unreliable |
| 16 GB | 7–8B | Solid general use, workable tool calling |
| 32 GB | 14B | Good; handles multi-step tool work |
| 64 GB+ | 32–70B | Approaches cloud quality for many tasks |

A GPU makes it much faster but isn't required — models run on CPU, more slowly.

## Tool calling is the sticking point

The single biggest difference in practice isn't the prose. It's that many small
models **cannot reliably call tools**, whatever their model card claims. They'll
describe calling one, or emit malformed arguments, or ignore the tools entirely.

If tool use is why you're here, test it early:

```text
Read the README in this folder and summarise it.
```

If that fails on a small model, it isn't a configuration problem. Go up a size,
or pick a model whose documentation is specific about tool calling.

## Where models live

Models pulled through Ollama or LM Studio stay in their own folders. Models the
app downloads for you go under `~/.harnessx/models`.

Speech models are separate and much smaller: Whisper for hearing, Kokoro or Piper
for speaking. → [Voice engines](../voice/engines)

## Mixing local and cloud

Nothing says you must choose. A common arrangement:

- A local model for everyday questions and anything touching private files
- A cloud model for hard reasoning, long context, or when the local one stalls

Switch per chat, or mid-chat. If you have a second machine with a better GPU, the
[device mesh](../advanced/devices) lets you use its models from this one.
