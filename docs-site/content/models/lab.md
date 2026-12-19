---
title: The Lab
description: Inspect GGUF files, prepare a training dataset and plan llama.cpp quantization — without guessing at flags.
---

# The Lab

The Lab is the experimental bench: it reads GGUF files, prepares fine-tuning
data and writes copy-ready `llama.cpp` commands. It does not modify the model
you inspect, and training itself is a native job — the browser plans it, your
machine runs it.

## GGUF inspector

Drop a `.gguf` file or choose one. The Lab reads the header, metadata and tensor
table, not the weights, so a 40 GB model is safe to inspect.

You get:

- architecture, context length, embedding size and block count
- parameter count from the tensor shapes
- the quantization mix, by tensor count and bytes
- every metadata key, including the tokenizer and chat-template fields
- the tensor table with shapes and types

This works in both the web and desktop builds. On the web the file stays in the
tab.

## Training planner

The training tab accepts JSONL chat examples:

```jsonl
{"messages":[{"role":"user","content":"..."},{"role":"assistant","content":"..."}]}
```

It also accepts the older `{"prompt":"...","completion":"..."}` shape. The Lab
validates each line, counts examples and approximate tokens, and shows the
errors before you export anything.

Set the base model, LoRA rank/alpha, learning rate, epochs, context and batch
size, then copy the generated `llama-finetune` command or save the kit:

```text
~/.harnessx/lab/<name>.jsonl
~/.harnessx/lab/<name>.training.json
~/.harnessx/lab/<name>.command.txt
```

The command is a starting point. llama.cpp flags have changed between builds,
so use the binary your engine ships and adjust the command if it rejects a flag.

## Quantization planner

Pick a source GGUF and a target type. The Lab estimates the output size from the
parameter count and bits per weight, and writes the matching command:

```bash
llama-quantize "source.gguf" "output.gguf" Q4_K_M
```

The estimate includes roughly 10% overhead for metadata and alignment; the real
file size depends on the tensor mix. If you inspected a model first, the Lab
uses its actual parameter count.

> **Note:** training and quantization need a llama.cpp build that includes
> `llama-finetune` and `llama-quantize`. The desktop app downloads `llama-server`
> for inference; the extra tools may need a full llama.cpp release or a local
> build.
