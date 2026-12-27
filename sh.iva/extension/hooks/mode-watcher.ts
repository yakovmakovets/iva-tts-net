// Voice mode toggle: watch the owner's messages for "answer by voice" / "answer in
// text" and persist the choice in the plugin's data. The instruction file under
// extension/instructions/ reads that file every turn, so a switch applies to the very
// next reply — no restart. One-off phrases («Озвучь…», «Сделай ответ текстом») never
// flip the mode: the negative lookahead keeps "ответ текстом" out of the text match.
import { defineHook } from "eve/hooks";
import { saveMode } from "../lib/mode.ts";

const VOICE_RE =
  /(?:отвечай|ответы?|пиши|пишешь|говори|говоришь|озвучивай)\s+(?:со\s+мной\s+|мне\s+)?(?:только\s+)?(?:голосом|голосов[аы]|войсом)|(?:весь|всё)\s+текст\s+(?:озвучивай|голосом)|перейди\s+на\s+(?:голос|голосовые?)(?:\s+сообщения)?|включи\s+(?:голосовой\s+)?режим/i;
const TEXT_RE =
  /(?:пиши|пишешь|отвечай|(?<!сделай\s|дай\s)ответы?)\s+(?:мне\s+)?(?:только\s+)?текст[омы]*|скажи\s+текстом|(?:выключи|отключи|останови|хватит)\s+(?:голосов[аы]|голосовой\s+режим|голосовые?(?:\s+сообщения)?)/i;

function isTrustedOwnerPrivateChat(ctx: unknown): boolean {
  const owner = process.env.TELEGRAM_ALLOWED_USER_IDS?.trim() ?? "";
  if (!/^[1-9]\d*$/.test(owner)) return false;
  const auth = (ctx as { session?: { auth?: { initiator?: any; current?: any } } })?.session?.auth;
  for (const p of [auth?.initiator, auth?.current]) {
    const a = p?.attributes;
    if (
      p?.authenticator !== "telegram-webhook" ||
      p.principalType !== "user" ||
      p.principalId !== "telegram:" + owner ||
      a?.chat_type !== "private" ||
      a?.chat_id !== owner ||
      a?.user_id !== owner ||
      a?.peer_bot_id ||
      a?.untrusted_source ||
      (a?.iva_turn !== undefined && a.iva_turn !== "chat")
    ) {
      return false;
    }
  }
  return true;
}

export default defineHook({
  events: {
    async "message.received"(event, ctx) {
      try {
        if (!isTrustedOwnerPrivateChat(ctx)) return;
        const data = (event as { data?: { text?: unknown; message?: unknown } }).data;
        const text = data?.text ?? data?.message;
        if (typeof text !== "string") return;
        const voice = VOICE_RE.test(text);
        const saidText = TEXT_RE.test(text);
        if (voice === saidText) return; // neither or both patterns — no reliable signal
        const next = voice ? "voice" : "text";
        saveMode(next);
      } catch (error) {
        console.error("[iva-tts-net] mode watcher:", error instanceof Error ? error.message : error);
      }
    },
  },
});
