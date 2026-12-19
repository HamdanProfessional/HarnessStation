import { useStore } from "../lib/store";
import { WEBLLM_MODELS } from "../lib/providers/webllm";
import { chatReady, isSelfHosted, modelChoices, modelLabel, type ModelChoice } from "../lib/setup";
import { IconChevron, IconSparkle } from "./icons";

const WEBLLM_LABELS = Object.fromEntries(WEBLLM_MODELS.map((m) => [m.id, m.label]));
const SEP = "\u0000";
const CONNECT = "__connect__";

/**
 * Which AI answers in this chat, as one menu at the top of the conversation.
 *
 * It lists only models that can actually answer: services with a key, the
 * in-browser model, and local servers. The last entry opens setup, so adding a
 * service is never more than one step from the place you'd look for it. The
 * full provider/model controls are still in the chat settings panel.
 *
 * A native <select> on purpose: it's keyboard- and screen-reader-correct for
 * free, and on a phone it opens the system picker, which is what people expect.
 */
export function ModelPicker() {
  const { chats, currentId, settings, updateChat, setSetupOpen } = useStore();
  const chat = chats.find((c) => c.id === currentId);
  if (!chat) return null;

  const choices = modelChoices(settings, WEBLLM_LABELS);
  const value = `${chat.providerId}${SEP}${chat.model}`;
  const listed = choices.some((c) => c.providerId === chat.providerId && c.model === chat.model);
  // A working choice the menu doesn't list (a combo, a hand-typed model id) is
  // shown as-is rather than replaced by "Choose a model".
  const keepCurrent = !listed && chatReady(settings, chat);

  const groups = new Map<string, ModelChoice[]>();
  for (const c of choices) {
    const p = settings.providers.find((x) => x.id === c.providerId);
    const name =
      p?.kind === "webllm" ? "In this browser" : p && isSelfHosted(p.baseUrl) ? `${p.name} · on this device` : c.providerName;
    groups.set(name, [...(groups.get(name) ?? []), c]);
  }

  const onChange = (v: string) => {
    if (v === CONNECT) {
      setSetupOpen(true);
      return;
    }
    const [providerId, model] = v.split(SEP);
    updateChat({ providerId, model });
  };

  return (
    <label className="model-picker" title="Which AI answers in this chat">
      <span className="model-picker-ic" aria-hidden="true">
        <IconSparkle size={14} />
      </span>
      <select aria-label="AI model" value={listed || keepCurrent ? value : ""} onChange={(e) => onChange(e.target.value)}>
        {!listed && !keepCurrent && (
          <option value="" disabled>
            {choices.length ? "Choose an AI model" : "No AI connected yet"}
          </option>
        )}
        {keepCurrent && <option value={value}>{WEBLLM_LABELS[chat.model] ?? modelLabel(chat.model)}</option>}
        {[...groups].map(([name, list]) => (
          <optgroup key={name} label={name}>
            {list.map((c) => (
              <option key={`${c.providerId}${SEP}${c.model}`} value={`${c.providerId}${SEP}${c.model}`}>
                {c.label}
              </option>
            ))}
          </optgroup>
        ))}
        <option value={CONNECT}>+ Connect an AI service…</option>
      </select>
      <span className="model-picker-caret" aria-hidden="true">
        <IconChevron size={14} />
      </span>
    </label>
  );
}
