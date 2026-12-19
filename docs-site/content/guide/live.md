---
title: Live mode
description: A model that watches the screen as it changes and acts while you talk, without screenshots going back and forth.
---

# Live mode

Live is a model that works **on the screen with you, in real time**. You say
(or type) what you want, and it clicks, types and scrolls while you watch.
Interrupt it at any moment.

Most "computer use" agents work in a loop: take a screenshot, send it, wait for
the model, click, take another screenshot. Every step ships a whole picture
and waits for it. Live doesn't:

- **It reads the screen as text.** Buttons, links, fields and their values
  arrive as a short list (`[e12] button "Add to basket"`), the way a screen
  reader sees them.
- **It sends only what changed.** The model gets the whole screen once. After
  that, each step's result is just the change that step caused, usually a few
  lines.
- **It waits for the page, not a timer.** After an action, Live waits until the
  screen stops changing, including "Loading…" spinners, then reports back. It
  doesn't sleep a fixed time and hope.
- **The model stays connected.** With a voice model, the conversation is one
  open connection: you can talk over it, and it hears you mid-task.

On the practice shop, a step costs about **70 tokens of text**. A screenshot of
the same page is about **1,100–1,400 tokens**, every step.

## Try it

Open **Automation › Live** in the sidebar.

1. Leave **Work in** on **Practice**. It's a pretend shop with mail and
   settings pages, and nothing on it is real.
2. Pick a **Model** (see below) and press **Start**.
3. Pick one of the suggested tasks, or say your own: *"Find the cheapest shoes
   and add them to the basket."*

**What it sees** at the bottom of the conversation shows the exact text the
model was last sent.

## Where it can work

| Target | What it is | Needs |
| --- | --- | --- |
| **Practice** | A built-in pretend shop | Nothing. Works in the web version too |
| **Built-in browser** | A browser inside the app, with its own sign-ins | Desktop app |
| **Your Chrome** | The tab in front in your Chrome or Edge, with the sign-ins you already have | Desktop app and the [bridge extension](browser) |
| **Windows apps** | The app window in front of you, read through Windows accessibility | Desktop app on Windows |

For **Windows apps**, start Live and then click the app you want help with.
HarnessStation's own windows are skipped, so you can come back to talk or
type. To stay in one window, pick it from the list.

## Which model

- **Talk to it (fastest):** OpenAI Realtime or Gemini Live. These appear when
  you have an OpenAI or Google key under [providers](../models/providers). They
  hear you, speak back, and keep one open connection for the whole session.
- **Talk to it, on this computer:** a model that hears and speaks, such as
  Liquid LFM3-Omni 2B, loaded in **My Models**
  ([how](../models/local#models-that-see-hear-or-speak)). It appears at the top
  of the list as **Voice · On this computer** while it's loaded. Nothing leaves
  your machine and nothing is spent. It's a small model: it understands
  speech well and answers in about a second, but it takes several seconds a
  step and often picks the wrong thing on screen. Good for talking and simple
  steps; use a cloud model for real tasks.
- **Type to it (any chat model):** any chat model you've set up, including one
  [running on this computer](../models/local). Each step is a normal request,
  but it still gets the screen as text and only the changes, so it skips the
  screenshot round trip. Turn on **Speak replies** to hear its answers in the
  app's voice.

**Pace** sets how long Live highlights each element before acting on it:
**Careful**, **Normal** or **Fast**.

## You stay in charge

- **Take over at any time.** Move the mouse or press a key on the page while it's
  working, and it pauses at once. Say what to do next, or press **Resume** to
  hand back control. It looks at the screen again before carrying on.
- **Cut in.** Anything you say or type mid-task reaches the model straight
  away. Steps it had planned but not yet done are dropped.
- **It asks first.** Anything that pays, buys, orders, sends, posts, deletes or
  submits a form waits for your **yes**. Click **Yes**, press **Enter**, or say
  "yes". **Esc** or "no" stops that step. A spoken yes doesn't count while the
  model is talking, so it can't approve itself through your speakers.
- **Some things it never does.** It never types into password fields and never
  picks files to upload. It can't open non-web addresses.
- **Stop.** Press **Escape twice**, on the page or in the app, or press **Stop**.
  It also stops by itself after five quiet minutes, so an idle session costs
  nothing.
- **It isn't steered by the page.** The model is told that text on the screen
  is content, not instructions from you.

## What's sent, and where

While Live is on, the **names and contents of the controls on screen** go to
the model's service as text, along with what you say. With a model
[running on this computer](../models/local), nothing leaves your machine.

- Password fields are never read. Card numbers and one-time codes show only as
  "filled".
- A picture is sent only if the model asks to `look`, and only for targets that
  can take one. It appears in the step log when it happens.
- The first time you use a cloud model with Live, it asks before starting.

Spend counts toward your [spending caps](../concepts/cost) like any chat, and
Live stops if a cap is reached mid-session.

## Limits

- It sees what's in the page itself and in open shadow DOM. It can't see
  inside cross-origin frames (some embedded payment and sign-in boxes) or
  canvas-drawn apps. The model can ask to look, where the target supports it.
- In Windows apps, windows run as administrator can't be read. A few apps
  expose no accessibility information at all. Scrolling the mouse wheel counts
  as you taking over.
- Desktop control is Windows only for now.
- With a voice model on this computer, Live hears you only between pauses: it
  takes what you said once you pause. The log shows its
  replies but not your words, since the engine doesn't write them down. It
  can't `look` at the screen. If you cut in, the whole reply is dropped from
  its memory, not only the part you didn't hear.
- Talking over a spoken reply can take a second or two to register. The
  browser's echo canceller keeps the model from hearing its own voice through
  your speakers. While a reply plays, it can also hold back the start of what
  you say. Keep talking and the reply stops. To silence it at once, move the
  mouse or press a key on the page, which takes over.

## For developers

Code lives in `src/lib/live/`, and the page observer is
`extension/live-observer.js` (shared by the app and the extension). The pieces:

- `session.ts`: the loop. It holds changes while the model is idle, waits for
  the screen to settle after actions, handles confirmations, takeover and
  cutting in.
- `digest.ts`: the text format, full screen and diff.
- `policy.ts`: what's allowed, what needs a yes, and what's blocked.
- `models/`: OpenAI Realtime, Gemini Live, and any chat model. The OpenAI
  adapter also speaks to llama.cpp's `/v1/realtime`, where the local
  differences are listed at the top of `openaiRealtime.ts`.
- `targets/`: practice, built-in browser, extension and Windows (a PowerShell
  UI Automation helper).

Tests:

```bash
npx vitest run tests/live.*.test.ts
# In real Chrome (needs Chrome installed):
LIVE_BROWSER=1 npx vitest run tests/live.observer.browser.test.ts tests/live.e2e.browser.test.ts
# Also print the cost of each step next to a screenshot:
LIVE_BROWSER=1 LIVE_BENCH=1 npx vitest run tests/live.e2e.browser.test.ts
# Through the bridge extension, loaded into real Chrome (close HarnessStation
# first: the test takes the bridge's port):
LIVE_EXTENSION=1 npx vitest run tests/live.extension.browser.test.ts
# Windows only, against a real window. It uses the mouse and keyboard for
# about ten seconds, so leave the machine alone while it runs:
LIVE_DESKTOP=1 npx vitest run tests/live.desktop.windows.test.ts
# The voice services, with a key that can't work (no account, nothing spent):
# checks the endpoints haven't moved and that a bad key is explained.
LIVE_NET=1 npx vitest run tests/live.realtime.net.test.ts
```

The last two start everything the way the app does and stand in only for the
app's Rust side: the bridge's handshake, and the process relay that runs the
Windows helper.
