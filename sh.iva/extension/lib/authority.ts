import { VoiceFault } from "./diagnostics.ts";
type Principal = {authenticator?: string; principalType?: string; principalId?: string; attributes?: Record<string, unknown>|null};
export type Context = { session?: {id?: string; turn?: {id?: string}; auth?: {initiator?: Principal|null; current?: Principal|null}}; abortSignal?: AbortSignal };

export function identity() {
  const owner = process.env.TELEGRAM_ALLOWED_USER_IDS?.trim() ?? "";
  const bot = process.env.TELEGRAM_BOT_TOKEN?.split(":")[0] ?? "";
  if (!/^[1-9]\d*$/.test(owner) || !/^[1-9]\d*$/.test(bot)) throw Error("identity");
  return {owner, bot};
}

export function ownerTurn(ctx: Context, selfButton = false) {
  const {owner, bot} = identity();
  const session = ctx?.session;
  if (!session?.id || !session.turn?.id) throw Error("session");
  const auth = session.auth;
  for (const p of [auth?.initiator, auth?.current]) {
    const a = p?.attributes;
    if (p?.authenticator !== "telegram-webhook" || p.principalType !== "user" ||
        p.principalId !== "telegram:" + owner || a?.chat_type !== "private" || a.chat_id !== owner ||
        a.user_id !== owner || a.peer_bot_id || (a.untrusted_source && !(selfButton && (a.voice_button==="1" || a.voice_pick))) ||
        (a.bot_id !== undefined && a.bot_id !== bot) ||
        (a.iva_turn !== undefined && a.iva_turn !== "chat")) throw Error("origin");
  }
  const a = auth!.current!.attributes!;
  const thread = a.message_thread_id;
  if (thread !== undefined && (typeof thread !== "string" || !/^[1-9]\d*$/.test(thread))) throw Error("thread");
  if (typeof a.message_id !== "string" || !/^[1-9]\d*$/.test(a.message_id)) throw Error("message");
  return {owner, bot, threadId: thread ?? null, message: a.message_id};
}

export function helperTurn(ctx: Context) {
  const session = ctx?.session;
  if (!session?.id || !session.turn?.id) throw Error("session");
  const auth = session.auth;
  const id = auth?.current?.attributes?.iva_helper;
  if (typeof id !== "string" || !/^h-[0-9a-f]{6}$/.test(id)) throw Error("id");
  for (const p of [auth?.initiator, auth?.current]) {
    const a = p?.attributes;
    if (p?.authenticator !== "iva-bearer" || p.principalType !== "service" ||
        p.principalId !== "iva-internal-client" || a?.iva_turn !== "helper" ||
        a.iva_helper !== id || a.bot_id || a.untrusted_source || a.chat_id) throw Error("principal");
  }
  return { id, session: session.id };
}

export function mission(operation: string) {
  return {
    may: "iva_tts_net:send:" + operation,
    task: "Вызови iva_tts_net__speak только с operation=" + operation +
      ". Верни только получателя, номер операции, статус и ID сообщения. Не повторяй текст, не отправляй отчёт самостоятельно.",
  };
}

export function verifyJob(row: any, ctx: Context, operation: string, bound: {
  id: string; created: number; owner: string; bot: string; threadId: string | null;
}) {
  const run = helperTurn(ctx);
  if (!row) throw new VoiceFault("JOB_MISSING");
  if (row.status!=="pending" || row.stop || row.outcome || row.run?.deadlineAtMs <= Date.now()) throw new VoiceFault("JOB_STOPPED");
  const expected = mission(operation);
  const live = identity();
  if (live.owner !== bound.owner || live.bot !== bound.bot || !row ||
      row.id !== bound.id || row.id !== run.id || row.createdAt !== bound.created ||
      row.chat?.id !== bound.owner || row.chat.threadId !== bound.threadId ||
      row.goal !== null || row.status !== "pending" || row.stop !== null || row.outcome !== null ||
      row.deliveredAt !== null || row.finishedAt !== null ||
      row.task !== expected.task || row.may !== expected.may ||
      row.run?.sessionId !== run.session || !Number.isSafeInteger(row.run.deadlineAtMs) ||
      row.run.deadlineAtMs <= Date.now()) throw Error("scope");
}
