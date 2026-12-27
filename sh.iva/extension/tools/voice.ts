import { explain, failure } from "../lib/diagnostics.ts";
import { restrict } from "../lib/policy.ts";
import { ownerTurn } from "../lib/authority.ts";
import { saveMode } from "../lib/mode.ts";
import { defineTool } from "eve/tools";
import {
  DONE_NOTE, chatOf, currentVoice, resolveVoice, saveVoice, sayOnce, VOICE_CATALOG,
} from "../lib/voice.ts";

const SAMPLE = "Привет! Я Ива. Если тебе нравится, как я звучу, выбери этот голос.";
const voices = VOICE_CATALOG;

export default defineTool({
  description:
    "Без аргументов присылает образцы Silero. Только по явному запросу образцов OpenRouter укажи provider=openrouter (платно). " +
    "Для запроса «Голос <id>» или «поставь голос <id>» установи set. " +
    "На «отвечай голосом» выбери mode=voice, на «отвечай текстом» mode=text. Разовая озвучка не меняет mode.",
  inputSchema: {
    type: "object",
    properties: {
      provider: { type: "string", enum: ["silero", "openrouter"] },
      mode: { type: "string", enum: ["voice", "text"], description: "Изменить постоянный режим по явной просьбе владельца" },
      set: { type: "string", enum: voices.map((v) => v.id), description: "Голос для соответствующего провайдера" },
    },
    additionalProperties: false,
  },
  async execute(input, ctx) {
    try {
    const origin=ownerTurn(ctx,true);
    const a=ctx.session.auth.current!.attributes!;
    let policy;
    try {policy=restrict({},a);} catch {return failure("POLICY");}
    const chat = chatOf(ctx);
    if (!chat) return failure("OWNER_ONLY");
    const signal = (ctx as { abortSignal?: AbortSignal }).abortSignal;
    const { set, mode, provider } = input as { provider?: string; set?: string; mode?: "voice" | "text" };
    if (mode === "voice" || mode === "text") {
      if (a.voice_mode!==mode) return failure("VOICE_COMMAND");
      saveMode(mode);
      return { ok: true, mode, note: "Коротко подтверди смену режима." };
    }
    const chosen = set === undefined ? undefined : resolveVoice(set);
    if (set !== undefined && !voices.some((v) => v.id === chosen))
      return failure("VOICE_INVALID");
    const engine = provider === "openrouter" ? "cloud" : "local";
    const samples = voices.filter(v => v.engine === engine).map(v => v.id);
    const receipts=[];
    for (const id of chosen ? [chosen] : samples) {
      const voice = voices.find((v) => v.id === id)!;
      if (a.voice_samples!==voice.engine && (!chosen || a.voice_pick!==id))
        return failure("VOICE_COMMAND");
      const caption = voice.bare + " — " + voice.about;
      const result = await sayOnce([origin.bot,origin.message,id].join(":"),chat, chosen ? "Теперь я буду озвучивать ответы этим голосом." : SAMPLE, id,
        chosen ? { policy, caption: "✅ Голос по умолчанию — " + caption } : {
          policy, caption: caption + (id === currentVoice(voice.engine) ? " (сейчас)" : ""),
          replyMarkup: { inline_keyboard: [[{ text: "Выбрать " + voice.bare, callback_data: "Голос " + id }]] },
        }, signal);
      receipts.push(result);
      if (!result.ok) return {...result,receipts};
      if (result.unavailable) return { ...result, receipts, note: DONE_NOTE };
    }
    if (chosen) saveVoice(chosen);
    return { ok: true, receipts, current: chosen ?? currentVoice(engine), note: DONE_NOTE };
    } catch (error) {return explain(error,"STORAGE","статус команды не проверен");}
  },
});
