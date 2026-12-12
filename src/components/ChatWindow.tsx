import { lazy, memo, Suspense, useCallback, useLayoutEffect, useEffect, useImperativeHandle, useMemo, useRef, useState, type RefObject } from "react";
import { Markdown } from "./Markdown";
import { Canvas } from "./Canvas";
import { prettyName } from "../lib/format";
import { formatCost, messageCost } from "../lib/cost";
import { fileToAttachment, extractArtifact } from "../lib/attach";
import { startRecording, type Recorder } from "../lib/audio";
import type { Attachment, Chat, Message } from "../lib/types";
import { useStore } from "../lib/store";
import { isWeb } from "../lib/web";
import { ensureWhisper, transcribePath } from "../lib/whisper";
import { IconArrowUp, IconMic, IconPaperclip, IconRefresh, IconSpeaker, IconStop, IconX, LogoMark } from "./icons";
import { anyProviderReady, chatReady, isSimpleMode } from "../lib/setup";
import { useMicAvailable, type MicStatus } from "../lib/micDetect";
import { FirstRunKey } from "./FirstRunKey";
import { AskUserPrompt } from "./AskUserPrompt";
import { MultiAgentBar } from "./MultiAgentBar";
// Opened by the Trace button, not needed to paint a conversation.
const TrajectoryView = lazy(() =>
  import("./TrajectoryView").then((m) => ({ default: m.TrajectoryView })),
);
import { SnippetPicker, SNIPPET_PICKER_MAX } from "./SnippetPicker";
import { applySnippet, findSnippetTrigger, filterSnippets, type SnippetTrigger } from "../lib/snippets";
import { planScroll, prefersReducedMotion } from "../lib/autoscroll";
import { initialFrom, expandFrom, anchorScroll } from "../lib/transcriptWindow";

// The browser dock is opt-in; its webview wiring has no place in the first frame.
const InlineBrowser = lazy(() =>
  import("./InlineBrowser").then((m) => ({ default: m.InlineBrowser })),
);

// Everyday asks first: the person reading these may never have used an AI
// chat, and a Python script tells them the app isn't for them.
const STARTER_PROMPTS = [
  "Help me write a friendly but firm email declining a meeting.",
  "Plan a relaxed 3-day trip to Lisbon on a budget.",
  "Explain how compound interest works, with a simple example.",
  "Summarize the latest news on a topic I choose, with sources.",
];

/** If the whole message is a JSON object/array, return it pretty-printed; else null. */
function prettyJson(content: string): string | null {
  const t = content.trim();
  if (!(t.startsWith("{") && t.endsWith("}")) && !(t.startsWith("[") && t.endsWith("]"))) return null;
  try {
    return JSON.stringify(JSON.parse(t), null, 2);
  } catch {
    return null;
  }
}

let speaking = false;
function speak(text: string) {
  const synth = window.speechSynthesis;
  if (!synth) return;
  // Cancel anything in flight, then speak the new text. It used to return here,
  // so clicking Speak on a second message only stopped the first — you had to
  // click twice, and it looked like the button had failed.
  if (speaking) synth.cancel();
  const u = new SpeechSynthesisUtterance(text.replace(/```[\s\S]*?```/g, " code block ").slice(0, 4000));
  // speechSynthesis fires `error` rather than `end` on interruption or a
  // missing voice. Handling only `end` left `speaking` stuck true, and the
  // Speak button became a silent no-op for the rest of the session.
  u.onend = u.onerror = () => (speaking = false);
  speaking = true;
  synth.speak(u);
}

function prettyArgs(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

function Reasoning({ text, onDelete }: { text: string; onDelete?: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="reasoning">
      <button className="toolcall-head" onClick={() => setOpen(!open)} aria-expanded={open}>
        <span className="reasoning-dot" />
        <span className="toolcall-label">Thinking</span>
        <span className="toolcall-toggle">{open ? "hide" : "show"}</span>
        {onDelete && <DeleteItemBtn label="Delete this thinking from context" onDelete={onDelete} />}
      </button>
      {open && <div className="reasoning-body">{text}</div>}
    </div>
  );
}

/** A small ✕ that removes one item from the conversation to trim context. */
function DeleteItemBtn({ label, onDelete }: { label: string; onDelete: () => void }) {
  return (
    <span
      className="item-del"
      role="button"
      tabIndex={0}
      title={label}
      aria-label={label}
      onClick={(e) => {
        e.stopPropagation();
        onDelete();
      }}
      onKeyDown={(e) => e.key === "Enter" && onDelete()}
    >
      <IconX size={11} />
    </span>
  );
}

function MsgMeta({ model, m }: { model: string; m: { promptTokens?: number; completionTokens?: number; model?: string } }) {
  if (!m.completionTokens && !m.promptTokens) return null;
  // In battle/collaborate chats the message records the model that produced it
  // (`m.model`); pricing against the chat's model silently mis-costs every
  // non-default participant. Absent `m.model` = single-agent, where chat's is right.
  const cost = messageCost(m.model ?? model, m.promptTokens, m.completionTokens);
  const tok = (m.promptTokens ?? 0) + (m.completionTokens ?? 0);
  return (
    <div className="msg-meta">
      {tok} tok
      {m.promptTokens != null && ` (${m.promptTokens}→${m.completionTokens ?? 0})`}
      {cost !== null && ` · ${formatCost(cost)}`}
    </div>
  );
}

function ToolCall({ name, args, onDelete }: { name: string; args: string; onDelete?: () => void }) {
  const [open, setOpen] = useState(false);
  const hasArgs = args && args.trim() !== "{}" && args.trim() !== "";
  return (
    <div className="toolcall">
      <button className="toolcall-head" onClick={() => setOpen(!open)} aria-expanded={open}>
        <span className="toolcall-dot" />
        <span className="toolcall-label">
          Called <b>{prettyName(name)}</b>
        </span>
        {hasArgs && <span className="toolcall-toggle">{open ? "hide args" : "args"}</span>}
        {onDelete && <DeleteItemBtn label="Delete this tool call from context" onDelete={onDelete} />}
      </button>
      {open && hasArgs && <pre className="toolcall-args">{prettyArgs(args)}</pre>}
    </div>
  );
}

function MediaAttachment({ a }: { a: Attachment }) {
  if (a.kind === "image") return <img className="msg-image" src={a.data} alt={a.name} />;
  if (a.kind === "audio") return <audio className="msg-audio" controls src={a.data} />;
  if (a.kind === "video") return <video className="msg-video" controls src={a.data} />;
  return (
    <span className="att-chip att-chip-msg">
      {a.name}
    </span>
  );
}

function ToolResult({
  name,
  content,
  attachments,
  onDelete,
}: {
  name?: string;
  content: string;
  attachments?: Attachment[];
  onDelete?: () => void;
}) {
  // Show tool responses by default; only long dumps start collapsed to reduce noise.
  const [open, setOpen] = useState((content?.length ?? 0) <= 1500);
  // A tool result can arrive empty and grow. Decided only at mount, the
  // collapse choice was made against the first content this component ever saw,
  // so a 40 kB dump stayed expanded because it started at zero characters.
  // Re-decide when the content changes — unless the user has clicked since,
  // which `touched` records, because overriding a deliberate click is worse
  // than a bad default.
  const touched = useRef(false);
  useEffect(() => {
    if (!touched.current) setOpen((content?.length ?? 0) <= 1500);
  }, [content]);
  const media = (attachments ?? []).filter((a) => a.kind !== "text");
  return (
    <div className="toolresult">
      {media.length > 0 && (
        <div className="toolresult-media">
          {media.map((a, k) => (
            <MediaAttachment key={k} a={a} />
          ))}
        </div>
      )}
      <button
        className="toolcall-head"
        onClick={() => {
          touched.current = true;
          setOpen(!open);
        }}
        aria-expanded={open}
      >
        <span className="toolcall-arrow" aria-hidden="true">
          &#8627;
        </span>
        <span className="toolcall-label">
          Result{name ? <> from <b>{prettyName(name)}</b></> : ""}
        </span>
        <span className="toolcall-toggle">{open ? "hide" : "show"}</span>
        {onDelete && <DeleteItemBtn label="Delete this tool response from context" onDelete={onDelete} />}
      </button>
      {open && <pre className="toolcall-args">{content.slice(0, 4000)}</pre>}
    </div>
  );
}

/**
 * The "it is working" indicator, shown under the thread for as long as a turn
 * is in flight.
 *
 * The chat had no live signal of its own. Waiting for the first token rendered
 * a literal "..." — three static full stops, indistinguishable from a model
 * that had actually replied with an ellipsis — and once a tool call started,
 * the assistant bubble was hidden entirely and nothing replaced it. The only
 * real indicator lived in ConfigPanel, which is closed by default.
 *
 * `activity` is already maintained by the store for every phase of a turn
 * ("Running read file...", "Conversation too long — summarising and
 * retrying..."), so this is a second reader of it rather than new state.
 */
function TodoPanel({ todos, onClear }: { todos: NonNullable<Chat["todos"]>; onClear: () => void }) {
  const done = todos.filter((t) => t.status === "done").length;
  const mark: Record<string, string> = {
    done: "✓",
    in_progress: "●",
    pending: "○",
    cancelled: "×",
  };
  return (
    <div className="todo-panel" role="list" aria-label="Task list">
      <div className="todo-head">
        <span>Plan</span>
        <span className="hint">
          {done}/{todos.length}
        </span>
        <button className="icon-btn todo-clear" title="Clear task list" onClick={onClear}>
          <IconX size={11} />
        </button>
      </div>
      {todos.map((t) => (
        <div key={t.id} className={`todo-row todo-${t.status}`} role="listitem">
          <span className="todo-mark" aria-hidden="true">{mark[t.status] ?? "○"}</span>
          <span>{t.text}</span>
        </div>
      ))}
    </div>
  );
}

function Working({ activity }: { activity: string | null }) {
  return (
    <div className="working" role="status" aria-live="polite">
      <span className="working-dots" aria-hidden="true">
        <i />
        <i />
        <i />
      </span>
      <span className="working-text">{activity ?? "Working…"}</span>
    </div>
  );
}

interface MessageRowProps {
  message: Message;
  index: number;
  isLast: boolean;
  streaming: boolean;
  mode: Chat["mode"];
  agentName?: string;
  model: string;
  toolName?: string;
  editing: boolean;
  draft: string;
  onStartEdit: (id: string, index: number, text: string) => void;
  onDraftChange: (text: string) => void;
  onEditSave: (index: number, id: string) => void;
  onEditCancel: () => void;
}

/**
 * One transcript row, memoised on its message object.
 *
 * A streaming turn replaces only the last message object; every earlier row
 * keeps its identity and skips rendering entirely. Before this, each token
 * re-ran the whole transcript — artifact detection, tool cards, metadata — and
 * only the markdown renderer bailed out.
 */
const MessageRow = memo(function MessageRow({
  message: m,
  index,
  isLast,
  streaming,
  mode,
  agentName,
  model,
  toolName,
  editing,
  draft,
  onStartEdit,
  onDraftChange,
  onEditSave,
  onEditCancel,
}: MessageRowProps) {
  const deleteItem = useStore((s) => s.deleteItem);
  const branchAt = useStore((s) => s.branchAt);
  const rewindTo = useStore((s) => s.rewindTo);

  if (m.role === "tool") {
    return (
      <ToolResult
        name={toolName}
        content={m.content}
        attachments={m.attachments}
        onDelete={streaming ? undefined : () => void deleteItem(index, "message")}
      />
    );
  }

  if (editing) {
    return (
      <div className="msg user">
        <div className="msg-role">Edit message</div>
        <textarea
          className="chat-input"
          rows={3}
          value={draft}
          onChange={(e) => onDraftChange(e.target.value)}
        />
        <div className="msg-actions">
          <button
            className="btn primary small"
            onClick={() => onEditSave(index, m.id ?? `idx-${index}`)}
          >
            Save &amp; regenerate
          </button>
          <button className="btn small" onClick={onEditCancel}>
            Cancel
          </button>
        </div>
      </div>
    );
  }

  const hasText = m.content.trim().length > 0;
  const artifact = m.role === "assistant" ? extractArtifact(m.content) : null;
  const json = m.role === "assistant" ? prettyJson(m.content) : null;

  return (
    <div
      className={`msg ${m.role} ${m.author && mode === "battle" ? "battle-col" : ""} ${
        // Only the newest message animates in. Marking it here rather than with
        // :last-child because the transcript's last node is often a tool result
        // or the Working indicator, not a .msg.
        isLast ? "msg-new" : ""
      }`}
    >
      <div className="msg-role">
        {m.role === "user" ? "You" : m.author ?? agentName ?? "Assistant"}
        {!streaming && (
          <span className="msg-hover-actions">
            {m.role === "user" && (
              <button
                className="msg-act"
                onClick={() => onStartEdit(m.id ?? `idx-${index}`, index, m.content)}
              >
                Edit
              </button>
            )}
            {m.role === "assistant" && m.content.trim() && (
              <button className="msg-act" title="Read aloud" onClick={() => speak(m.content)}>
                Speak
              </button>
            )}
            <button className="msg-act" title="Fork the chat here" onClick={() => branchAt(index)}>
              Branch
            </button>
            <button
              className="msg-act msg-act-danger"
              title="Delete this message and everything after it (a snapshot is saved first, so it's reversible)"
              onClick={() => void rewindTo(index)}
            >
              Rewind
            </button>
            <button
              className="msg-act msg-act-danger"
              title="Delete just this message from context"
              onClick={() =>
                void deleteItem(
                  index,
                  m.role === "assistant" && (m.toolCalls?.length || m.reasoning)
                    ? "content"
                    : "message",
                )
              }
            >
              Delete
            </button>
          </span>
        )}
      </div>
      {m.attachments?.map((a, k) =>
        a.kind === "text" ? (
          <span key={k} className="att-chip att-chip-msg">
            {a.name}
          </span>
        ) : (
          <MediaAttachment key={k} a={a} />
        ),
      )}
      {m.reasoning && m.role === "assistant" && (
        <Reasoning
          text={m.reasoning}
          onDelete={streaming ? undefined : () => void deleteItem(index, "reasoning")}
        />
      )}
      {m.toolCalls?.map((c) => (
        <ToolCall
          key={c.id}
          name={c.name}
          args={c.arguments}
          onDelete={streaming ? undefined : () => void deleteItem(index, { toolCallId: c.id })}
        />
      ))}
      {(hasText || m.role === "user" || (!m.toolCalls?.length && streaming)) && (
        <div className="msg-content">
          {m.role === "assistant" ? (
            json ? (
              <pre className="code-view">{json}</pre>
            ) : (
              <Markdown>{m.content}</Markdown>
            )
          ) : (
            m.content
          )}
        </div>
      )}
      {artifact && <Canvas artifact={artifact} />}
      {m.role === "assistant" && !streaming && <MsgMeta model={model} m={m} />}
    </div>
  );
});

export function ChatWindow() {
  const { chats, currentId, streaming, activity, error, clearError, agents, settings, browserDock, setView, updateChatById } =
    useStore();
  const [showTrace, setShowTrace] = useState(false);
  /** Edit state lives here, not in the row: the row can unmount when the
   *  transcript window slides, and a draft should survive that. The callbacks
   *  are stable so every other row still bails out of re-rendering. */
  const [edit, setEdit] = useState<{ id: string; index: number; text: string } | null>(null);
  const editRef = useRef(edit);
  editRef.current = edit;
  const startEdit = useCallback(
    (id: string, index: number, text: string) => setEdit({ id, index, text }),
    [],
  );
  const changeEdit = useCallback(
    (text: string) => setEdit((e) => (e ? { ...e, text } : e)),
    [],
  );
  const cancelEdit = useCallback(() => setEdit(null), []);
  const saveEdit = useCallback((index: number, id: string) => {
    const e = editRef.current;
    setEdit(null);
    // If the row moved because a message before it was deleted, `index` is the
    // current one; the id check abandons the edit if that message is gone.
    if (!e || e.id !== id) return;
    void useStore.getState().editUserMessage(index, e.text);
  }, []);
  const chat = chats.find((c) => c.id === currentId);
  /** Voice-first is the default empty state. The "Type instead" link toggles
   *  to the text-mode starter prompts. Persisted per-chat so a user who
   *  prefers text doesn't have to flip it every chat. The persisted choice
   *  wins, but if the user hasn't chosen, smart detection picks the default:
   *  voice-first when a mic is available or unknown, text-first when one
   *  isn't. Toggling always updates the persisted preference. */
  const micStatus = useMicAvailable();
  const [textMode, setTextMode] = useState<boolean | null>(() => {
    const saved = localStorage.getItem("hs-chat-textmode");
    if (saved === "1") return true;
    if (saved === "0") return false;
    return null; // not yet chosen — smart detection will decide
  });
  /** Resolved text-mode for this render. Pending until the mic status resolves
   *  (so we don't flash voice-first on a mic-less device). */
  const resolvedTextMode =
    textMode !== null ? textMode : micStatus === "unavailable";
  const scrollRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<ComposerHandle>(null);

  // Transcript window: null means "auto" (render the newest TRANSCRIPT_WINDOW
  // messages); a number is a reader-chosen start after pressing "show earlier".
  // New messages never re-shrink an expanded window, and switching chats
  // resets to auto — nobody expects a scroll position to survive that.
  const [windowFrom, setWindowFrom] = useState<number | null>(null);
  // Measured before the window grows so the layout effect can keep the reader
  // anchored on the message they were reading instead of jumping.
  const windowAnchor = useRef<{ height: number; top: number } | null>(null);

  // Grow towards the head when the reader reaches the top — the sentinel
  // button does the same on click; this is the scroll-driven version.
  const onMessagesScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const from = windowFrom ?? initialFrom(chat?.messages.length ?? 0);
    if (el.scrollTop < 80 && from > 0) {
      windowAnchor.current = { height: el.scrollHeight, top: el.scrollTop };
      setWindowFrom(expandFrom(from));
    }
  };

  useLayoutEffect(() => {
    const el = scrollRef.current;
    const anchor = windowAnchor.current;
    if (!el || !anchor) return;
    windowAnchor.current = null;
    el.scrollTop = anchorScroll(anchor, el.scrollHeight);
  }, [windowFrom]);

  // Switching chats resets the window and clears any pending anchor.
  useEffect(() => {
    setWindowFrom(null);
    windowAnchor.current = null;
    setEdit(null);
  }, [chat?.id]);

  // Which chat this scroller last painted. Switching chats has to jump rather
  // than glide — see planScroll.
  const paintedChat = useRef<string | null>(null);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const firstPaint = paintedChat.current !== (chat?.id ?? null);
    paintedChat.current = chat?.id ?? null;

    // An empty chat is a page read from the top (setup cards, starter prompts),
    // not a transcript to follow. Pinning it to the bottom scrolled the heading
    // off screen whenever the setup cards were taller than the window.
    if (!chat?.messages.length) {
      el.scrollTop = 0;
      return;
    }

    const { scroll, behavior } = planScroll({
      viewport: el,
      streaming,
      firstPaint,
      reducedMotion: prefersReducedMotion(),
    });
    if (scroll) el.scrollTo({ top: el.scrollHeight, behavior });
  }, [chat?.messages, chat?.id, streaming]);

  if (!chat) return <main className="chat-main" />;

  const agentName = chat.agentId ? agents.find((a) => a.id === chat.agentId)?.name : undefined;
  const simple = isSimpleMode(settings);
  const brandHeading = "What can I help with?";
  const privacyLine = isWeb()
    ? "Ask questions, write, plan and get things done. No account, and your chats stay in this browser."
    : "Ask questions, write, plan and get things done. No account, and your chats stay on this computer.";

  return (
    <main className="chat-main">
      <MultiAgentBar />
      {chat.messages.length > 0 && !simple && (
        <button
          className="traj-open-btn"
          title="Trajectory — trace every step of this run"
          aria-label="Open trajectory view"
          onClick={() => setShowTrace(true)}
        >
          ⤳ Trace
        </button>
      )}
      {showTrace && (
        <Suspense fallback={null}>
          <TrajectoryView chat={chat} onClose={() => setShowTrace(false)} />
        </Suspense>
      )}
      {chat.planMode && <div className="plan-banner">Plan mode — read-only investigation</div>}
      {chat.todos && chat.todos.length > 0 && (
        <TodoPanel todos={chat.todos} onClear={() => updateChatById(chat.id, { todos: [] })} />
      )}
      <div className={`messages ${chat.mode === "battle" ? "battle" : ""}`} ref={scrollRef} onScroll={onMessagesScroll}>
        {chat.messages.length === 0 && (() => {
          const currentReady = chatReady(settings, chat);
          // Set up at all — just not necessarily on this chat's provider. See
          // anyProviderReady for why localhost doesn't count in a browser tab.
          const ready = currentReady || anyProviderReady(settings, isWeb());
          // Voice-first is THE default. The brand promise is hands-free, and the
          // top of the empty state is the strongest piece of real estate in the
          // app. Text mode is still here, but one click away rather than equal.
          const toggleTextMode = () => {
            const next = !resolvedTextMode;
            setTextMode(next);
            localStorage.setItem("hs-chat-textmode", next ? "1" : "0");
          };
          // Voice mode is a property of the chat, not a navigation. Toggling
          // it on persists across loads, so the chat reopens in voice mode
          // when the user comes back. The VoiceView is still a fullscreen
          // focus-mode — voice mode is the persistent flag, the view is the
          // spot to use it.
          const openVoice = () => {
            updateChatById(chat.id, { voiceMode: true });
            setView("voice");
          };
          return (
            <div className="empty-state">
              {!ready ? (
                <>
                  <LogoMark size={44} />
                  <h2>Your private AI assistant</h2>
                  <p>{privacyLine}</p>
                  <p className="empty-hint">Choose how to run your AI. You can change this any time.</p>
                  <FirstRunKey />
                </>
              ) : resolvedTextMode ? (
                <>
                  <LogoMark size={44} />
                  <h2>{brandHeading}</h2>
                  <p>{privacyLine}</p>
                  <p className="empty-hint">Try one of these:</p>
                  <div className="prompt-chips">
                    {STARTER_PROMPTS.map((p) => (
                      <button key={p} className="prompt-chip" onClick={() => composerRef.current?.setDraft(p)}>
                        {p}
                      </button>
                    ))}
                  </div>
                  {!currentReady && (
                    <p className="hint">
                      <b>Pick a model from the menu at the top</b> to start this chat.
                    </p>
                  )}
                  <button className="link-btn empty-voice-link" onClick={toggleTextMode}>
                    🎙 Try voice instead
                  </button>
                </>
              ) : (
                <>
                  {/* The orb is the only button the user needs to press. It
                      opens the full Voice view, which handles its own setup
                      (mic permission, TTS engine, etc.). */}
                  <button
                    className="voice-orb-cta"
                    onClick={openVoice}
                    aria-label="Start a voice conversation"
                    title="Start a voice conversation"
                  >
                    <span className="orb-core" />
                  </button>
                  <h2>Press to talk</h2>
                  <p className="empty-hint">
                    Speak naturally — your AI chat listens and replies out loud. Your mic and
                    the conversation stay on your machine.
                  </p>
                  <MicStatusHint status={micStatus} />
                  <button className="link-btn empty-voice-link" onClick={toggleTextMode}>
                    Type instead →
                  </button>
                </>
              )}
            </div>
          );
        })()}
        {chat.summary && (chat.summaryUpto ?? 0) > 0 && (
          <details className="compact-banner">
            <summary>{chat.summaryUpto} earlier message(s) summarized — click to view</summary>
            <div className="compact-summary">{chat.summary}</div>
          </details>
        )}
        {(() => {
          // map each toolCallId to the name the assistant used, for result cards
          const callName: Record<string, string> = {};
          for (const m of chat.messages)
            for (const c of m.toolCalls ?? []) callName[c.id] = c.name;
          // Windowed render: only the newest slice is in the DOM. Indices stay
          // absolute (delete/edit target the real message), and the sentinel
          // plus the scroll-to-top ramp bring earlier turns back.
          const from = windowFrom ?? initialFrom(chat.messages.length);
          const hidden = from;
          return (
            <>
              {hidden > 0 && (
                <button
                  type="button"
                  className="load-earlier"
                  onClick={() => {
                    const el = scrollRef.current;
                    if (el) windowAnchor.current = { height: el.scrollHeight, top: el.scrollTop };
                    setWindowFrom(expandFrom(from));
                  }}
                >
                  Show earlier messages — {hidden} hidden
                </button>
              )}
              {chat.messages.slice(from).map((m, k) => {
                const i = from + k;
                // Key by identity, not position. Keyed by index, deleting a message
                // made React reuse each component for whatever slid into its slot,
                // so expanded tool cards collapsed and collapsed ones opened. Ids
                // are assigned on append and backfilled on load; the index fallback
                // only covers a message that somehow has neither.
                const key = m.id ?? `idx-${i}`;
                return (
                  <MessageRow
                    key={key}
                    message={m}
                    index={i}
                    isLast={i === chat.messages.length - 1}
                    streaming={streaming}
                    mode={chat.mode}
                    agentName={agentName}
                    model={chat.model}
                    toolName={m.role === "tool" ? callName[m.toolCallId ?? ""] : undefined}
                    editing={edit?.id === key}
                    draft={edit?.id === key ? edit.text : ""}
                    onStartEdit={startEdit}
                    onDraftChange={changeEdit}
                    onEditSave={saveEdit}
                    onEditCancel={cancelEdit}
                  />
                );
              })}
            </>
          );
        })()}
        {streaming && <Working activity={activity} />}
        {error && (
          // role="alert" so the failure is announced, and a real button so it can
          // be dismissed without a mouse.
          <div className="error-banner" role="alert">
            <span>{error}</span>
            <button className="error-dismiss" onClick={clearError} aria-label="Dismiss error">
              <IconX size={12} />
            </button>
          </div>
        )}
      </div>
      {/* Below the thread and above the composer — inside the conversation, but
          deliberately *not* inside the scrolling list. See InlineBrowser. */}
      {browserDock && (
        <Suspense fallback={null}>
          <InlineBrowser />
        </Suspense>
      )}
      {/* A paused turn waiting on an answer. Above the composer and outside the
          scrolling list, so it cannot scroll away while it is blocking. */}
      <AskUserPrompt chatId={chat.id} />
      <Composer chat={chat} composerRef={composerRef} />
     </main>
   );
 }

export type ComposerHandle = {
  /** Replace the draft from outside — used by the empty-state starter chips. */
  setDraft: (text: string) => void;
};

/**
 * The message box, and every piece of state that only it cares about: the
 * draft text, staged attachments, the dictation recorder, and the compaction
 * flag.
 *
 * This is a child rather than part of ChatWindow for one reason. `draft` used
 * to live in ChatWindow, so every keystroke re-rendered the whole component —
 * including the transcript, where each message runs ReactMarkdown with syntax
 * highlighting. On a long conversation that is a lot of work per character
 * typed. Moving the state down here means a keystroke re-renders the composer
 * and nothing else; the transcript above is untouched.
 *
 * The starter chips in the empty state still need to write into the draft, so
 * the one way in is `composerRef.setDraft` rather than a prop — a `draft` prop
 * would put the state back in the parent and undo the whole point.
 */
function Composer({ chat, composerRef }: { chat: Chat; composerRef: RefObject<ComposerHandle | null> }) {
  const { streaming, sendMessage, regenerate, stop, compactChat, setView, updateChatById } = useStore();
  const templates = useStore((s) => s.templates);
  const settings = useStore((s) => s.settings);
  const setupOpen = useStore((s) => s.setupOpen);
  const setSetupOpen = useStore((s) => s.setSetupOpen);
  const simple = isSimpleMode(settings);
  const ready = chatReady(settings, chat);
  /** Send was pressed before any AI was connected: the draft is kept, setup
   *  opens, and the message goes out by itself once the chat can answer. */
  const [queued, setQueued] = useState(false);
  const [draft, setDraft] = useState("");
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [recorder, setRecorder] = useState<Recorder | null>(null);
  const [voiceState, setVoiceState] = useState<string | null>(null);
  const [compacting, setCompacting] = useState(false);
  const [trigger, setTrigger] = useState<SnippetTrigger | null>(null);
  const [pickIndex, setPickIndex] = useState(0);
  const fileRef = useRef<HTMLInputElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  useImperativeHandle(composerRef, () => ({ setDraft }), []);

  // "/" opens the prompt library; the options narrow as the query grows.
  const snippetOptions = useMemo(
    () => (trigger ? filterSnippets(templates, trigger.query) : []),
    [templates, trigger],
  );
  useEffect(() => {
    setPickIndex(0);
  }, [trigger?.query]);

  const syncTrigger = (text: string) => {
    const caret = inputRef.current?.selectionStart;
    if (caret == null) {
      setTrigger(null);
      return;
    }
    setTrigger(findSnippetTrigger(text.slice(0, caret)));
  };

  const acceptSnippet = (content: string) => {
    if (!trigger) return;
    const next = applySnippet(draft, trigger, content);
    const caret = trigger.start + content.length;
    setDraft(next);
    setTrigger(null);
    // Put the caret where the inserted text ends; rAF because the textarea
    // hasn't re-rendered with the new value yet.
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.setSelectionRange(caret, caret);
    });
  };

  const submit = () => {
    const text = draft.trim();
    if ((!text && !attachments.length) || streaming) return;
    // Nothing connected yet: open setup rather than send into an error. The
    // draft stays put, so nothing typed is lost if they close the dialog.
    if (!ready) {
      setQueued(true);
      setSetupOpen(true);
      return;
    }
    setQueued(false);
    const atts = attachments;
    setDraft("");
    setAttachments([]);
    setTrigger(null);
    void sendMessage(text, atts.length ? atts : undefined);
  };

  // Setup finished with a message waiting: send it. Setup closed without
  // finishing: forget the intent, keep the draft.
  const submitRef = useRef(submit);
  submitRef.current = submit;
  useEffect(() => {
    if (!queued) return;
    if (ready) submitRef.current();
    else if (!setupOpen) setQueued(false);
  }, [queued, ready, setupOpen]);

  const addFiles = async (files: FileList | null) => {
    if (!files?.length) return;
    for (const f of Array.from(files)) {
      try {
        const att = await fileToAttachment(f);
        setAttachments((prev) => [...prev, att]);
      } catch (e) {
        useStore.setState({ error: `Could not read ${f.name}: ${(e as Error).message}` });
      }
    }
  };

  const toggleDictation = async () => {
    if (recorder) {
      // stop and transcribe
      const rec = recorder;
      setRecorder(null);
      try {
        setVoiceState("Processing audio...");
        const wavPath = await rec.stopPath();
        await ensureWhisper((s) => setVoiceState(s));
        setVoiceState("Transcribing...");
        const text = await transcribePath(wavPath);
        if (text) setDraft((d) => (d ? `${d} ${text}` : text));
        setVoiceState(null);
      } catch (e) {
        setVoiceState(null);
        useStore.setState({ error: `Dictation failed: ${(e as Error).message || String(e)}` });
      }
      return;
    }
    try {
      setVoiceState(null);
      const rec = await startRecording(useStore.getState().settings.voice?.micDevice);
      setRecorder(rec);
    } catch (e) {
      useStore.setState({ error: `Microphone unavailable: ${(e as Error).message || String(e)}` });
    }
  };

  return (
    <>
      {voiceState && <div className="voice-state">{voiceState}</div>}
      {attachments.length > 0 && (
        <div className="att-tray">
          {attachments.map((a, i) => (
            <span key={i} className="att-chip">
              {a.kind === "image" ? (
                <img className="att-thumb" src={a.data} alt={a.name} />
              ) : (
                <span className="att-file-ic">TXT</span>
              )}
              <span className="att-name">{a.name}</span>
              <button
                className="att-x"
                aria-label={`Remove attachment ${a.name}`}
                onClick={() => setAttachments((prev) => prev.filter((_, j) => j !== i))}
              >
                x
              </button>
            </span>
          ))}
        </div>
      )}
      <div className="input-row">
        <div
          className="composer"
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            void addFiles(e.dataTransfer.files);
          }}
        >
          <input
            ref={fileRef}
            type="file"
            multiple
            accept="image/*,.txt,.md,.csv,.json,.js,.ts,.py,.html,.css,.pdf,.log,.xml,.yaml,.yml"
            style={{ display: "none" }}
            onChange={(e) => {
              void addFiles(e.target.files);
              e.target.value = "";
            }}
          />
          <textarea
            ref={inputRef}
            className="composer-input"
            placeholder={simple ? "Ask anything…" : "Ask anything — type / for saved prompts"}
            aria-label="Message"
            value={draft}
            rows={2}
            aria-expanded={!!trigger}
            role="combobox"
            aria-controls="snippet-picker"
            onChange={(e) => {
              setDraft(e.target.value);
              syncTrigger(e.target.value);
            }}
            onSelect={(e) => syncTrigger((e.target as HTMLTextAreaElement).value)}
            onKeyDown={(e) => {
              // The picker eats navigation keys while it's open; typing still
              // falls through so the query keeps narrowing the list.
              if (trigger && snippetOptions.length > 0) {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setPickIndex((i) => (i + 1) % Math.min(snippetOptions.length, SNIPPET_PICKER_MAX));
                  return;
                }
                if (e.key === "ArrowUp") {
                  e.preventDefault();
                  const n = Math.min(snippetOptions.length, SNIPPET_PICKER_MAX);
                  setPickIndex((i) => (i - 1 + n) % n);
                  return;
                }
                if (e.key === "Enter" || e.key === "Tab") {
                  e.preventDefault();
                  // Clamp: options can shrink under a stale index for one tick.
                  const i = Math.min(pickIndex, snippetOptions.length - 1);
                  acceptSnippet(snippetOptions[i]?.content ?? "");
                  return;
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  setTrigger(null);
                  return;
                }
              }
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                submit();
              }
            }}
            onPaste={(e) => {
              const imgs = Array.from(e.clipboardData.files).filter((f) => f.type.startsWith("image/"));
              if (imgs.length) {
                e.preventDefault();
                void addFiles(e.clipboardData.files);
              }
            }}
          />
          {trigger && (
            <div id="snippet-picker">
              <SnippetPicker
                options={snippetOptions}
                index={pickIndex}
                trigger={trigger}
                draft={draft}
                onHover={setPickIndex}
                onPick={acceptSnippet}
                onDismiss={() => setTrigger(null)}
              />
            </div>
          )}
          <div className="composer-actions">
            <div className="composer-left">
              <button
                className="btn ghost composer-tool"
                onClick={() => fileRef.current?.click()}
                title="Attach files or images"
                aria-label="Attach files or images"
              >
                <IconPaperclip size={16} />
              </button>
              <button
                className={`btn ghost composer-tool ${recorder ? "recording" : ""}`}
                onClick={() => void toggleDictation()}
                disabled={!!voiceState}
                title={recorder ? "Stop and type what I said" : "Speak instead of typing"}
                aria-label={recorder ? "Stop dictation" : "Dictate a message"}
                aria-pressed={!!recorder}
              >
                {recorder ? <IconStop size={16} /> : <IconMic size={16} />}
              </button>
              {/* Persistent voice-mode entry point. Distinct from "Dictate" —
                  this opens the full hands-free voice session, not a one-shot
                  dictation. The mic button is always visible so the brand
                  promise of voice-first is reinforced every time the user
                  looks at the composer. */}
              <button
                className={`btn ghost composer-mic${chat.voiceMode ? " active" : ""}`}
                onClick={() => {
                  // Toggle voice mode on the chat, then open the VoiceView
                  // for the actual session. voiceMode persists so the chat
                  // is in voice mode next time the user opens it — the
                  // fullscreen view is just where you use it.
                  updateChatById(chat.id, { voiceMode: !chat.voiceMode });
                  setView("voice");
                }}
                title={chat.voiceMode ? "Voice mode is on — open session" : "Open voice mode (hands-free)"}
                aria-label="Open voice mode"
                aria-pressed={!!chat.voiceMode}
              >
                <IconSpeaker size={16} /> <span className="composer-tool-label">Voice chat</span>
              </button>
            </div>
            <div className="composer-right">
              {streaming ? (
                <button className="btn composer-send stop" onClick={stop} title="Stop answering" aria-label="Stop answering">
                  <IconStop size={16} />
                </button>
              ) : (
                <>
                  {chat.messages.length > 8 && (
                    <button
                      className="btn ghost"
                      disabled={compacting}
                      onClick={async () => {
                        setCompacting(true);
                        try {
                          await compactChat(chat.id);
                        } finally {
                          setCompacting(false);
                        }
                      }}
                      title="Summarize older messages to save context"
                    >
                      {compacting ? "Compacting…" : "Compact"}
                    </button>
                  )}
                  {chat.messages.length > 0 && (
                    <button
                      className="btn ghost composer-retry"
                      onClick={() => void regenerate()}
                      title="Get a new answer to your last message"
                    >
                      <IconRefresh size={14} /> Retry
                    </button>
                  )}
                  <button
                    className="btn primary composer-send"
                    onClick={submit}
                    disabled={!draft.trim() && !attachments.length}
                    title="Send (Enter)"
                    aria-label="Send"
                  >
                    <IconArrowUp size={18} />
                  </button>
                </>
              )}
             </div>
           </div>
         </div>
       </div>
    </>
  );
}

/**
 * One-line trust signal under the voice-first empty state. Three states:
 *
 *   - "available"   a small green dot says "Mic ready" — quiet reassurance
 *   - "unavailable" a warning says voice needs a mic, and a hint to type
 *   - "unknown"     nothing rendered — we don't want to claim what's
 *                   unverified. The orb CTA still works on click.
 *
 * The "unavailable" hint is the only one that surfaces a problem a user
 * might otherwise hit on click. The other two are quiet by design.
 */
function MicStatusHint({ status }: { status: MicStatus }) {
  if (status === "available") {
    return <p className="mic-hint mic-hint-ok"><span className="mic-dot" />Mic ready</p>;
  }
  if (status === "unavailable") {
    return (
      <p className="mic-hint mic-hint-warn">
        No microphone detected — voice mode won't work on this device.
      </p>
    );
  }
  return null;
}
