import { defineTool } from "eve/tools";
import { ownerTurn, helperTurn } from "../lib/authority.ts";
import { snapshot, boundJob, ports } from "../lib/orders.ts";
import { loadRouting } from "../lib/silero.ts";
import { dataDir, configFile } from "../lib/voice.ts";
import { openLedger } from "../lib/ledger.ts";
import { labels } from "../lib/policy.ts";
import { failure, explain } from "../lib/diagnostics.ts";
import { VOICE_CATALOG } from "../lib/catalog.ts";
import { rules } from "../lib/guidance.ts";

export default defineTool({
  description:"Доступно Иве и помощнику. Без operation возвращает ТОЛЬКО справку, правила, права и очередь серверов без синтеза (deliveryChecked: false). HELPER_SCOPE относится только к доставке и не диагностирует сбои синтеза. С operation показывает serverId из ответа Silero, имя записи serviceName, модель, голос и квитанцию владельца или своей подтверждённой операции helper. Повторный запрос безопасен. Ошибка запроса не означает отказ отправки.",
  inputSchema:{type:"object",additionalProperties:false,properties:{operation:{type:"string",description:"32 символа из просмотра или may. Не номер задания h-…"}}},
  async execute(input,ctx) {
    const status="статус доставки не проверен";
    try {
      const helper=ctx.session?.auth?.current?.attributes?.iva_turn==="helper";
      const run=helper?helperTurn(ctx):null;
      if (!helper) ownerTurn(ctx);
      const {operation} = input as {operation?:string};
      if (operation===undefined) {
        let grant:{code:string;operation?:string;next?:string} | undefined;
        if (run) {
          try {
            const row=await ports.rowFor(run.id);
            const id=/^iva_tts_net:send:([a-f0-9]{32})$/.exec(row?.may??"")?.[1];
            if (!row) grant=failure("JOB_MISSING",status);
            else if (!id) grant=failure("HELPER_SCOPE",status);
            else {
              const db=openLedger(dataDir());
              try {
                await boundJob(db,ctx,id,ports);
                grant={code:"BOUND",operation:id,next:"Используй только operation из своего may. Проверь квитанцию через status с operation."};
              } finally {db.close();}
            }
          } catch (e) {grant=explain(e,"JOB_MISSING",status);}
        }
        const info={rules,voices:VOICE_CATALOG.map(v=>v.id),grant,role:helper?"helper":"owner",status:"справка без проверки доставки",deliveryChecked:false,
          next:grant?.next??"Для проверки доставки укажи operation. Для нового поручения вызови speak с recipient и text."};
        try {
          const services=loadRouting(configFile()).services.map(s=>({name:s.name,type:s.type,...labels(s)}));
          return {...info,ok:true,code:"GUIDE",services};
        } catch {return {...info,...failure("CONFIG",info.status)};}
      }
      if (!/^[a-f0-9]{32}$/.test(operation)) return failure("BAD_ID",status);
      const db=openLedger(dataDir());
      try {
        if (helper) await boundJob(db,ctx,operation,ports);
        const saved=db.get(operation);
        if (!saved) return failure("NOT_FOUND",status);
        return {...snapshot(db,operation),deliveryChecked:true};
      } finally {db.close();}
    } catch (e) {return explain(e,"STORAGE",status);}
  },
});
