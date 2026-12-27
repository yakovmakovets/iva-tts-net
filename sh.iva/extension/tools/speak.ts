import { defineTool } from "eve/tools";
import { ownerTurn } from "../lib/authority.ts";
import { ARTIFACT_HANDLE_RE, readAuthorizedArtifact } from "../lib/artifacts.ts";
import { explain, failure } from "../lib/diagnostics.ts";
import { ports, request, work } from "../lib/orders.ts";
import { currentMode } from "../lib/mode.ts";
import { restrict } from "../lib/policy.ts";
import { DONE_NOTE, currentVoice, dataDir, resolveVoice, sayOnce, sayOnceAudio, speakable, VOICE_CATALOG } from "../lib/voice.ts";

export default defineTool({
  description: "Доставка голосовых сообщений для чата бота Ивы и «Озвучь» (для синтеза без отправки используй iva_tts_net__synthesize; для Saved Messages через личный userbot используй telegram_deliver на хосте с destination='saved_messages' — оба принимают audioHandle). Правила и серверы доступны через iva_tts_net__status {} (только справка). Для фоновой доставки плагина вызывай этот инструмент из основного чата с background=true, не создавай helper доставки вручную. Озвучь предыдущий ответ владельцу (source=previous) или новый (new). Для отправки по поручению укажи recipient (me — ТОЛЬКО чат с ботом Ивы), полный текст в text, необязательное отдельное intro, audioHandle (если синтез уже выполнен) и background=true для helper. В служебном задании iva_tts_net:send передай ТОЛЬКО operation из may. Не повторяй при неизвестном результате.",
  inputSchema: {
    type:"object", additionalProperties:false,
    properties:{
      operation:{type:"string",description:"Только для helper, идентификатор из may"},
      text:{type:"string",description:"До подтверждения запиши в text все числа словами, сохрани знак, дробную часть, ведущие нули и единицы. До 8000 знаков."},
      audioHandle:{type:"string",description:"Необязательный непрозрачный хэндл syn_... от iva_tts_net__synthesize (не даёт права отправки)"},
      source:{type:"string",enum:["previous","new"]},
      voice:{type:"string",enum:VOICE_CATALOG.map(v=>v.id)},
      recipient:{type:"string",description:"me — ТОЛЬКО личный чат с ботом Ивы (НЕ Избранное / Saved Messages! Для Saved Messages используй telegram_deliver с destination='saved_messages' на хосте). Или точное имя, @username, Telegram ID."},
      intro:{type:"string",description:"Отдельное сообщение перед записью, только по просьбе владельца"},
      background:{type:"boolean"},
      cost:{type:"string",enum:["free","paid"],description:"Только при ограничении стоимости владельцем"},
      scope:{type:"string",enum:["internal","external"],description:"Внутренний или внешний провайдер. Без просьбы не указывай"},
      access:{type:"string",enum:["private","public"],description:"Приватный, закрытый = private. Публичный в интернете, открытый = public. Без просьбы не указывай"},
    },
  },
  async execute(input,ctx) {
    try {
      const v=input as any;
      const helper=ctx.session?.auth?.current?.attributes?.iva_turn==="helper";
      if (helper && v.operation===undefined) return failure("HELPER_SCOPE");
      if (v.operation !== undefined) {
        if (!helper) return failure("HELPER_ARGUMENTS");
        if (Object.entries(v).filter(([, val]) => val !== undefined).length !== 1) return failure("HELPER_ARGUMENTS");
        return await work(ctx,v.operation);
      }
      const original=String(v.text??"").trim();
      if (!original || original.length>8000) return failure("INVALID_INPUT");
      let explicitVoice: string | undefined;
      if (v.voice !== undefined) {
        const resolved = resolveVoice(v.voice);
        if (!resolved) return failure("VOICE_INVALID");
        explicitVoice = resolved;
      }
      if (v.recipient!==undefined) {
        return await request(ctx,{
          ...v,
          ...(explicitVoice !== undefined ? { voice: explicitVoice } : {}),
          text:original,
        });
      }
      const voice=explicitVoice ?? currentVoice();
      if (v.intro!==undefined || v.background!==undefined || !["previous","new"].includes(v.source)) return failure("INVALID_INPUT");
      const origin=ownerTurn(ctx,true);
      const a=ctx.session.auth.current!.attributes!;
      const policy=restrict({cost:v.cost,scope:v.scope,access:v.access},a);
      if (a.voice_button ? v.source!=="previous" :
          (a.untrusted_source || (a.voice_intent!==v.source && !(v.source==="new" && currentMode()==="voice"))))
        return failure("INTENT");
      if (v.audioHandle !== undefined) {
        if (typeof v.audioHandle !== "string" || !ARTIFACT_HANDLE_RE.test(v.audioHandle) || !ctx.session?.id) {
          return failure("ARTIFACT_INVALID");
        }
        let verified;
        try {
          verified = readAuthorizedArtifact(dataDir(), v.audioHandle, {
            owner: origin.owner,
            scopeKind: "owner",
            scopeId: ctx.session.id,
            expectedText: original,
            ...(explicitVoice !== undefined ? { expectedVoice: explicitVoice } : {}),
          });
        } catch {
          return failure("ARTIFACT_INVALID");
        }
        await ports.gate(original);
        const sent = await sayOnceAudio(
          [origin.bot, origin.message, "self"].join(":"),
          { id: origin.owner, threadId: origin.threadId },
          verified.audio,
          {
            serverId: verified.meta.provider === "silero" ? verified.meta.serverId : null,
            serviceName: verified.meta.serviceName,
            provider: verified.meta.provider,
            model: verified.meta.model,
            voice: verified.meta.voice,
          },
          { fallbackText: v.source === "new" ? original : undefined },
          ctx.abortSignal,
        );
        return sent.ok ? { ...sent, note: DONE_NOTE } : sent;
      }
      const text=speakable(original);
      if (!text) return failure("INVALID_INPUT");
      await ports.gate(original);
      const sent=await sayOnce([origin.bot,origin.message,"self"].join(":"),
        {id:origin.owner,threadId:origin.threadId}, text,voice,
        {fallbackText:v.source==="new"?original:undefined,policy},ctx.abortSignal);
      return sent.ok ? {...sent, note:DONE_NOTE} : sent;
    } catch (e) {
      const reason=explain(e);
      return ["INTERNAL","STORAGE"].includes(reason.code)?{...reason,status:"статус доставки не проверен"}:reason;
    }
  },
});
