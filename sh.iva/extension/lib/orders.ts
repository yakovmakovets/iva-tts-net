import { readAuthorizedArtifact, ARTIFACT_HANDLE_RE } from "./artifacts.ts";
import { explain, failure, VoiceFault } from "./diagnostics.ts";
import {eligible, describe, restrict, type Policy} from "./policy.ts";
import {loadRouting} from "./silero.ts";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { digest, openLedger, deliver, report } from "./ledger.ts";
import type { Ledger, WireResult } from "./ledger.ts";
import { identity, ownerTurn, helperTurn, mission, verifyJob } from "./authority.ts";
import type { Context } from "./authority.ts";
import { currentVoice, dataDir, configFile, isVoice, sendOwner, synthesizeOrder, DONE_NOTE } from "./voice.ts";

type Origin = ReturnType<typeof ownerTurn>;
export type Draft = Policy & { recipient: string; text: string; intro?: string; background?: boolean; voice?: string; audioHandle?: string };
type Peer = { peer: string; account: string; name: string; username: string };
type Order = Origin & Peer & {
  id: string; text: string; intro: string; voice: string; policy: Policy;
  background: boolean; created: number; config: string;
  audioHandle?: string;
  audioSha256?: string;
  audioScopeKind?: "owner" | "helper";
  audioScopeId?: string;
  audioMeta?: { provider: "silero" | "openrouter"; serviceName: string; serverId: string | null; model: string; voice: string };
  job?: { id: string; created: number };
};
const host = (name: string) => import(pathToFileURL(resolve("agent/lib",name + ".ts")).href);
const configId = () => digest([readFileSync(configFile(),"utf8"),currentVoice(),currentVoice("cloud")]);
const child = (id: string) => digest(["intro",id]).slice(0,32);
const denied = failure("OWNER_ONLY");
export async function gate(text: string) {
  const {scanOutbound} = await host("security-gate");
  if (scanOutbound(text).findings.length || /[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(text))
    throw Error("blocked");
}

async function rpc(bytes: Buffer, id?: string, signal?: AbortSignal) {
  const token = (process.env.TELEGRAM_MCP_TOKEN || readFileSync(join(dataDir(),"../../telegram-userbot.token"),"utf8")).trim();
  const timeout = AbortSignal.timeout(id ? 90000 : 20000);
  const res = await fetch("http://127.0.0.1:" + Number(process.env.TELEGRAM_MCP_PORT || 8724) + "/iva-voice-v1", {
    method:"POST", redirect:"error", signal: signal ? AbortSignal.any([signal,timeout]) : timeout,
    headers:{authorization:"Bearer "+token, ...(id ? {"x-voice-operation":id} : {})}, body: new Uint8Array(bytes),
  });
  if (!res.ok) throw Error("adapter");
  return await res.json() as any;
}

export async function bot(method: string, fields: Record<string,unknown>) {
  const res = await fetch("https://api.telegram.org/bot"+process.env.TELEGRAM_BOT_TOKEN+"/"+method,{
    method:"POST", redirect:"error",signal:AbortSignal.timeout(10000), headers:{"content-type":"application/json"},
    body: JSON.stringify(fields),
  });
  const reply = await res.json() as any;
  if (!res.ok || reply.ok !== true) throw Error("bot");
  return reply.result;
}

async function notify(o: Origin, text: string, keyboard?: unknown) {
  const result = await bot("sendMessage",{chat_id:o.owner, ...(o.threadId ? {message_thread_id:o.threadId}:{}),
    text, link_preview_options:{is_disabled:true}, ...(keyboard ? {reply_markup:keyboard}:{})});
  if (String(result?.chat?.id)!==o.owner || !Number.isSafeInteger(result.message_id)) throw Error("receipt");
  return String(result.message_id);
}

const rowFor = async (id:string) => {
  try {return await (await host("helper-store")).getHelper(id);}
  catch {throw new VoiceFault("JOB_MISSING");}
};
export const ports = {
  gate, notify, rowFor, render:synthesizeOrder, owner:sendOwner, rpc,
  tick: () => host("helper-tick").then((m) => m.runHelperTick()),
  async enqueue(order:Order, save:(job:{id:string;created:number})=>void) {
    const store = await host("helper-store");
    await store.mutateHelpers((state:unknown) => {
      const r = store.insertRow(state,{...mission(order.id),goal:null,chat:{id:order.owner,threadId:order.threadId}},Date.now());
      if (!r.ok) throw Error("capacity");
      save({id:r.row.id,created:r.row.createdAt});
      return { save:true, value:true };
    });
    void ports.tick().catch(()=>{});
  },
  async enqueueSynthesis(input: {
    owner: string;
    threadId: string | null;
    scope: "internal" | "external";
    cost: "free" | "paid";
    access: "private" | "public";
    textSha256: string;
    voice: string | null;
    onRow: (rowId: string) => void;
  }) {
    const store = await host("helper-store");
    let jobId = "";
    await store.mutateHelpers((state: unknown) => {
      const reserved = store.insertRow(
        state,
        {
          task: "Выполни фоновый синтез речи через iva_tts_net__synthesize без отправки в Telegram.",
          may: "pending",
          goal: null,
          chat: { id: input.owner, threadId: input.threadId },
        },
        Date.now(),
      );
      if (!reserved.ok) throw Error("capacity");
      jobId = reserved.row.id;
      reserved.row.task = `Выполни фоновый синтез речи: вызови iva_tts_net__synthesize с taskId=${jobId} без отправки в Telegram и верни полученный audioHandle.`;
      const mayParts = [
        `iva_tts_net:synthesize:${jobId}`,
        `scope=${input.scope}`,
        `cost=${input.cost}`,
        `access=${input.access}`,
        `textSha256=${input.textSha256}`,
        ...(input.voice ? [`voice=${input.voice}`] : []),
      ];
      reserved.row.may = mayParts.join(" ");
      input.onRow(jobId);
      return { save: true, value: true };
    });
    void ports.tick().catch(() => {});
    return jobId;
  },
};
type Ports = typeof ports;

export function snapshot(ledger: Ledger,id:string) {
  const intro = ledger.get(child(id));
  return {...report(ledger.get(id)!), ...(intro ? {intro:report(intro)} : {})};
}

export function summary(r:ReturnType<typeof snapshot>) {
  const line = (item:ReturnType<typeof report>) => item.status + (item.messageId ? " (Telegram ID "+item.messageId+")" :
    "error" in item ? " ["+item.code+"] "+item.error+" "+item.next : ". "+item.next);
  return "Получатель "+r.recipient+" · "+r.operation+"\n"+
    (r.intro ? "Представление — "+line(r.intro)+"\n":"")+"Голосовое — "+line(r)+
    (r.serviceName ? "\nОзвучка — "+r.serviceName+(r.serverId?" (ID "+r.serverId+")":"")+
      " · "+r.model+" · "+r.voice : "");
}

function insert(ledger:Ledger, o:Order, id:string, phase:string, payload:string|null) {
  return ledger.db.prepare("INSERT OR IGNORE INTO ops(id,peer,phase,created,updated,payload,job) VALUES(?,?,?,?,?,?,?)")
    .run(id,o.peer,phase,o.created,Date.now(),payload,o.job?.id ?? null).changes === 1;
}

async function execute(ledger:Ledger, o:Order, ctx:Context, api:Ports) {
  const signal = ctx.abortSignal;
  let scope:string|null = null;
  const check = async () => {
    signal?.throwIfAborted();
    const live = identity();
    if (o.owner !== live.owner || o.bot !== live.bot || o.config !== configId() ||
        Date.now() > o.created+3600000 || o.background !== !!o.job) throw Error("expired");
    if (o.job) {
      const row = await api.rowFor(o.job.id);
      verifyJob(row,ctx,o.id,{...o,...o.job});
      scope = JSON.stringify(row);
    }
    signal?.throwIfAborted();
  };
  const send = async (data:Buffer, id:string, kind:"voice"|"intro"):Promise<WireResult> => {
    if (o.peer===o.owner) {
      if (kind==="intro") return {messageId:await api.notify(o,data.toString())};
      return api.owner({id:o.owner,threadId:o.threadId},data,signal);
    }
    ledger.db.prepare("INSERT INTO tickets VALUES(?,?,?,?,?,?,?,?,?)")
      .run(id,o.peer,createHash("sha256").update(data).digest("hex"),Date.now()+30000,o.job?.id??null,
        o.account,scope,kind,o.id);
    try {
      const r = await api.rpc(data,id,signal);
      if (r.error === "rejected") return "rejected";
      return typeof r.messageId === "string" ? {messageId:r.messageId} : "unknown";
    } finally { ledger.db.prepare("DELETE FROM tickets WHERE id=?").run(id); }
  };
  await deliver(ledger,o.id,{
    check,
    render:async()=>{
      if (o.audioHandle) {
        if (!o.audioScopeKind || !o.audioScopeId || !o.audioSha256) {
          throw new VoiceFault("ARTIFACT_INVALID");
        }
        const verified = readAuthorizedArtifact(dataDir(), o.audioHandle, {
          owner: o.owner,
          scopeKind: o.audioScopeKind,
          scopeId: o.audioScopeId,
          expectedText: o.text,
          expectedVoice: o.voice,
          expectedSha256: o.audioSha256,
        });
        try {
          ledger.recordSynthesis(o.id, {
            serverId: verified.meta.provider === "silero" ? verified.meta.serverId : null,
            serviceName: verified.meta.serviceName,
            provider: verified.meta.provider,
            model: verified.meta.model,
            voice: verified.meta.voice,
          });
        } catch { throw new VoiceFault("STORAGE"); }
        return verified.audio;
      }
      const {audio,source}=await api.render(o.text,o.voice,o.policy,check,signal);
      try {ledger.recordSynthesis(o.id,source);} catch {throw new VoiceFault("STORAGE");}
      return audio;
    },
    beforeSend:o.intro ? async()=>{
      const id = child(o.id);
      insert(ledger,o,id,"ready",null);
      return (await deliver(ledger,id,{check,render:async()=>Buffer.from(o.intro),send:b=>send(b,id,"intro")},signal)).ok;
    }:undefined,
    send:b=>send(b,o.id,"voice"),
  },signal);
  return snapshot(ledger,o.id);
}

async function release(ledger:Ledger,o:Order,ctx:Context,api:Ports) {
  if (o.config !== configId() || Date.now() > o.created + 600000) {
    ledger.step(o.id,"pending","failed",null,"EXPIRED");
    return snapshot(ledger,o.id);
  }
  if (!ledger.step(o.id,"pending","ready")) return {...snapshot(ledger,o.id),replayed:true};
  try {
    if (o.background) {
      await api.enqueue(o, job=>{
        o.job = job;
        ledger.db.prepare("INSERT INTO bindings VALUES(?,?)").run(o.id, JSON.stringify({...job,owner:o.owner,bot:o.bot,threadId:o.threadId}));
        if (ledger.db.prepare("UPDATE ops SET job=?,payload=? WHERE id=? AND phase='ready' AND job IS NULL")
          .run(job.id,JSON.stringify(o),o.id).changes!==1) throw Error("changed");
      });
      return {ok:true,queued:true,operation:o.id,job:o.job!.id,status:"в очереди",code:"QUEUED"};
    }
    return await execute(ledger,o,ctx,api);
  } catch (e) {
    ledger.step(o.id,"ready","failed",null,explain(e).code);
    return snapshot(ledger,o.id);
  }
}

export async function propose(origin:Origin, draft:Draft, direct:boolean, ctx:Context, api=ports) {
  const {recipient,text,intro="",background=false,audioHandle}=draft;
  let voice = draft.voice ?? currentVoice();
  if (!recipient?.trim() || recipient.length>120 || !text?.trim() || text.length>8000 || intro.length>2000 ||
      !isVoice(voice) || (direct && (intro || !exact(recipient)))) return failure("INVALID_INPUT");
  let boundAudio: Pick<Order, "audioHandle" | "audioSha256" | "audioScopeKind" | "audioScopeId" | "audioMeta"> = {};
  if (audioHandle !== undefined) {
    if (!ARTIFACT_HANDLE_RE.test(audioHandle) || !ctx.session?.id) return failure("ARTIFACT_INVALID");
    try {
      const verified = readAuthorizedArtifact(dataDir(), audioHandle, {
        owner: origin.owner,
        scopeKind: "owner",
        scopeId: ctx.session.id,
        expectedText: text,
        ...(draft.voice !== undefined ? { expectedVoice: draft.voice } : {}),
      });
      voice = verified.meta.voice;
      boundAudio = {
        audioHandle,
        audioSha256: verified.meta.sha256,
        audioScopeKind: verified.meta.scopeKind,
        audioScopeId: verified.meta.scopeId,
        audioMeta: {
          provider: verified.meta.provider,
          serviceName: verified.meta.serviceName,
          serverId: verified.meta.provider === "silero" ? verified.meta.serverId : null,
          model: verified.meta.model,
          voice: verified.meta.voice,
        },
      };
    } catch { return failure("ARTIFACT_INVALID"); }
  }
  const policy=restrict({scope:draft.scope,cost:draft.cost,access:draft.access},ctx.session?.auth?.current?.attributes??{});
  let routes:string[];
  try { routes=loadRouting(configFile()).services.filter(s=>eligible(s,policy)).map(describe); }
  catch {return failure("CONFIG");}
  if (!boundAudio.audioMeta && !routes.length) return failure("NO_ROUTE");
  await api.gate(text);
  await api.gate(intro);
  await api.gate(recipient);
  ctx.abortSignal?.throwIfAborted();
  const peer:Peer & {error?:string} = recipient === "me" || recipient===origin.owner ? {peer:origin.owner,account:origin.bot,name:"Вы",username:""} :
    await api.rpc(Buffer.from(JSON.stringify({query:recipient})),undefined,ctx.abortSignal).catch(()=>{
      ctx.abortSignal?.throwIfAborted();
      throw new VoiceFault("ADAPTER");
    });
  if (peer?.error) return failure(peer.error==="ambiguous"?"AMBIGUOUS":peer.error==="missing"?"MISSING":peer.error==="unsupported"?"UNSUPPORTED":"ADAPTER");
  if (!/^-?[1-9]\d*$/.test(peer?.peer) || !/^[1-9]\d*$/.test(peer.account) ||
      (recipient!=="me" && recipient!==origin.owner && (peer.peer===origin.owner || peer.peer===peer.account || peer.peer===origin.bot)))
    return failure("MISSING");
  if (/^-?[0-9]+$/.test(recipient) && peer.peer!==recipient) return failure("MISSING");
  const id=digest(["voice",origin.bot,origin.owner,origin.message,origin.threadId,
    direct ? "literal" : [peer.peer,text,intro]]).slice(0,32);
  const o:Order={...origin,peer:peer.peer,account:peer.account,name:peer.name,username:peer.username,id,
    text,intro,voice,policy,background,created:Date.now(),config:configId(),...boundAudio};
  const ledger=openLedger(dataDir());
  try {
    const stale=ledger.db.prepare("SELECT id,phase FROM ops WHERE (phase='pending' AND created<?) OR (phase='ready' AND created<?)")
      .all(Date.now()-600000,Date.now()-3600000);
    for (const row of stale) ledger.step(String(row.id),row.phase==="pending"?"pending":"ready","failed",null,"EXPIRED");
    if (!insert(ledger,o,id,"pending",JSON.stringify(o))) return {...snapshot(ledger,id),replayed:true};
    try {
    if (direct) return await release(ledger,o,ctx,api);
    const target = o.peer===o.owner ? "вам от бота Ивы" :
      "от личного аккаунта "+o.account+" → "+JSON.stringify(o.name)+" "+(o.username?"@"+o.username:"")+" (ID "+o.peer+")";
    const header="Проверка отправки "+id+"\n"+target+"\n"+(background?"Фоновое задание":"Сразу после подтверждения")+
      " · "+o.voice+"\n";
    const audioLine = o.audioMeta
      ? "Готовое аудио: "+o.audioMeta.serviceName+(o.audioMeta.serverId?" (ID "+o.audioMeta.serverId+")":"")+
        " · "+o.audioMeta.provider+" · "+o.audioMeta.model+" · "+o.audioMeta.voice+"\n"
      : "Очередь: "+routes.join(" → ")+"\n";
    const preview=header+audioLine+(intro?"Сначала текст отдельно:\n"+JSON.stringify(intro)+"\n":"")+
      "Голосовая запись:\n"+JSON.stringify(text);
    await api.gate(preview);
    const buttons={inline_keyboard:[
      [{text:"Отправить",callback_data:"iva_tts_net:l:"+id}],
      [{text:"Отмена",callback_data:"iva_tts_net:x:"+id}],
    ]};
    for (let pos=0;pos<preview.length;) {
      let end=Math.min(pos+3800,preview.length);
      if (end<preview.length && /[\uD800-\uDBFF]/.test(preview[end-1])) end--;
      const last=end===preview.length;
      ctx.abortSignal?.throwIfAborted();
      const prompt=await api.notify(o,(pos?"Продолжение "+id+"\n":"")+preview.slice(pos,end)+
        (last?"\nКонец. Адресат ID "+o.peer+" · "+id:""),last?buttons:undefined);
      if (last) ledger.db.prepare("UPDATE ops SET prompt=? WHERE id=? AND phase='pending'").run(origin.bot+":"+prompt,id);
      pos=end;
    }
    return {ok:true,pending:true,operation:id,code:"PENDING",status:"ожидает подтверждения",note:DONE_NOTE};
    } catch (e) {
      ledger.step(id,"pending","failed",null,explain(e,"PREVIEW").code);
      return snapshot(ledger,id);
    }
  } finally { ledger.close(); }
}

export async function approve(query:any,api=ports) {
  const match=/^iva_tts_net:([lx]):([a-f0-9]{32})$/.exec(query.data);
  const {owner,bot:botId}=identity();
  const m=query.message;
  if (!match || query.from?.id!==owner || query.from.isBot || m?.chat?.type!=="private" ||
      m.chat.id!==owner || m.from?.id!==botId || !m.from.isBot) return denied;
  const ledger=openLedger(dataDir());
  try {
    const id=match[2];
    const row=ledger.db.prepare("SELECT payload FROM ops WHERE id=? AND prompt=? AND phase='pending'")
      .get(id,botId+":"+m.messageId);
    if (!row?.payload) return denied;
    const o=JSON.parse(String(row.payload)) as Order;
    if (o.id!==id || o.owner!==owner || o.bot!==botId || o.threadId!==(m.messageThreadId?.toString()??null)) return denied;
    if (match[1]==="x") { ledger.step(id,"pending","failed",null,"CANCELLED"); return {cancelled:true}; }

    return await release(ledger,o,{},api);
  } finally { ledger.close(); }
}

export async function boundJob(ledger:Ledger,ctx:Context,id:string,api:Ports) {
  const run=helperTurn(ctx);
  const bound=ledger.db.prepare("SELECT scope FROM bindings WHERE id=?").get(id);
  if (!bound || ledger.get(id)?.job!==run.id) throw new VoiceFault("HELPER_SCOPE");
  verifyJob(await api.rowFor(run.id),ctx,id,JSON.parse(String(bound.scope)));
}

export async function work(ctx:Context,id:string,api=ports) {
  const run=helperTurn(ctx);
  if (!/^[a-f0-9]{32}$/.test(id)) return failure("BAD_ID");
  const ledger=openLedger(dataDir());
  try {
    const r=ledger.db.prepare("SELECT payload,peer,phase FROM ops WHERE id=? AND job=?").get(id,run.id);
    if (!r) return failure("HELPER_SCOPE");
    await boundJob(ledger,ctx,id,api);
    if (!r.payload || r.phase!=="ready") return {...snapshot(ledger,id),replayed:true};
    const o=JSON.parse(String(r.payload)) as Order;
    if (!o.background || o.id!==id || o.peer!==r.peer || o.job?.id!==run.id) return failure("JOB_MISMATCH");
    return await execute(ledger,o,ctx,api);
  } finally { ledger.close(); }
}

export function outcome(row:any) {
  const id=/^iva_tts_net:send:([a-f0-9]{32})$/.exec(row.may)?.[1];
  if (!id || row.task!==mission(id).task) return null;
  const ledger=openLedger(dataDir());
  try {
    const saved=ledger.get(id);
    if (!saved || saved.job!==row.id) return "Не доставлено. Поручение не подтверждено.";
    if (saved.phase==="ready") ledger.step(id,"ready","failed",null,row.stop?"JOB_STOPPED":"NOT_EXECUTED");
    return summary(snapshot(ledger,id));
  } finally { ledger.close(); }
}

const exact=(s:string)=>/^(?:me|@[a-zA-Z][a-zA-Z0-9_]{3,31}|-?[1-9]\d{0,17})$/.test(s);

export async function command(message:any,api=ports) {
  const {owner,bot:botId}=identity();
  const raw=message.raw;
  if (!raw || message.chat.type!=="private" || message.chat.id!==owner || message.from?.id!==owner ||
      message.from.isBot || raw.iva_button_tap || raw.iva_buffered || raw.via_bot || raw.forward_origin ||
      raw.forward_from || raw.forward_from_chat || raw.iva_peer_bot_from || raw.edit_date ||
      raw.text!==message.text || !/^[1-9]\d*$/.test(message.messageId)) return;
  const origin={owner,bot:botId,threadId:message.messageThreadId?.toString()??null,message:message.messageId};
  const m=/^\/voice(_helper)? ([^\n]+)\n([\s\S]+)$/.exec(message.text);
  if (!m || !exact(m[2])) return api.notify(origin,"Формат: /voice или /voice_helper, пробел, me, @username или ID. С новой строки — дословный текст.");
  let result;
  try { result=await propose(origin,{recipient:m[2],text:m[3],background:!!m[1]},true,{},api); }
  catch (e) {
    const reason=explain(e);
    return api.notify(origin,"["+reason.code+"] "+reason.error+" "+reason.next);
  }
  if ("queued" in result) return api.notify(origin,"Задание "+result.job+" · "+result.operation);
  if ("recipient" in result) {
    if (!result.ok || result.recipient!==owner) await api.notify(origin,summary(result));
  } else await api.notify(origin,"error" in result ? result.error+" "+result.next : "Не доставлено");
}

export async function request(ctx:Context,draft:Draft) {
  return propose(ownerTurn(ctx),draft,false,ctx);
}

export async function tap(query:any) {
  const {owner,bot:botId}=identity();
  const m=query.message;
  if (query.from?.id!==owner || m?.chat?.id!==owner || m.chat.type!=="private" || m.from?.id!==botId) return;
  await bot("answerCallbackQuery",{callback_query_id:query.id}).catch(()=>{});
  const edit=(text:string)=>bot("editMessageText",{chat_id:owner,message_id:m.messageId,text,reply_markup:{inline_keyboard:[]}});
  try {
    const answer=await approve(query);
    if ("cancelled" in answer) await edit("Отменено. Не доставлено.");
    else if ("queued" in answer) await edit("Задание "+answer.job+" · "+answer.operation);
    else if ("recipient" in answer) await edit(summary(answer));
  } catch { /* A failed edit must never trigger another delivery. */ }
}
