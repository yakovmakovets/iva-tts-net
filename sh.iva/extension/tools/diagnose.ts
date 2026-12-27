import { explain, failure } from "../lib/diagnostics.ts";
import { ownerTurn } from "../lib/authority.ts";
import { defineTool } from "eve/tools";
import { chatOf, diagnose } from "../lib/voice.ts";

export default defineTool({
  description: "Только по прямой просьбе «Проверь серверы озвучки» проверяет все записи очереди реальным синтезом. OpenRouter может списать средства. Покажи таблицу с именем, serverId из ответа Silero, моделью, голосом, временем в мс и результатом каждой попытки. Не повторяй проверку автоматически.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  async execute(_input, ctx) {
    try { ownerTurn(ctx); } catch (e) { return explain(e,"OWNER_ONLY","проверка не запущена"); }
    if (!chatOf(ctx) || ctx.session.auth.current?.attributes?.voice_diagnose!=="1") return failure("DIAGNOSE_COMMAND","проверка не запущена");
    const signal = (ctx as {abortSignal?: AbortSignal}).abortSignal;
    try {
      const results = await diagnose(signal);
      return { ok: results.every(r => r.ok), status:"проверка завершена",code:results.every(r=>r.ok)?"HEALTHY":"CHECK_RESULTS", results };
    } catch {
      return failure(signal?.aborted?"CANCELLED":"CONFIG","проверка не завершена");
    }
  },
});
