import {eligible, type Policy} from "./policy.ts";
import { VoiceFault, type Code } from "./diagnostics.ts";
import { openLedger, digest, report, type Synthesis } from "./ledger.ts";
import { checkHealth, isDefiniteRejectionHttpStatus, loadRouting, ProviderAcceptedOutputError, ProviderUncertainError, synthesize, SileroResponseError, type Service } from "./silero.ts";
import { spawn, execFile } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { DEFAULT_CLOUD, DEFAULT_LOCAL, VOICE_CATALOG } from "./catalog.ts";
import type { Engine, VoiceEntry } from "./catalog.ts";

export { VOICE_CATALOG, DEFAULT_LOCAL, DEFAULT_CLOUD };
export type { Engine, VoiceEntry };

const byId = (id: string) => VOICE_CATALOG.find((v) => v.id === id);
export const isVoice = (id: unknown): id is string => typeof id === "string" && byId(id) !== undefined;

// Bare names keep their catalog voice.
export function resolveVoice(id: string): string | null {
  const clean = String(id ?? "").trim();
  const direct = byId(clean);
  if (direct) return direct.id;
  if (!clean) return null;
  return VOICE_CATALOG.find((v) => v.bare === clean.toLowerCase())?.id ?? null;
}
export function voiceOf(id: string): VoiceEntry {
  const voice = byId(id);
  if (!voice) throw Error("Unknown voice");
  return voice;
}

const withTimeout = (signal?: AbortSignal) =>
  signal ? AbortSignal.any([signal, AbortSignal.timeout(120_000)]) : AbortSignal.timeout(120_000);

export type Chat = { id: string; threadId: string | null };
export type Sent = { ok: true; messageId?: string; seconds: number | null; unavailable?: true } | { ok: false; error: string; unknown?: boolean; rejection?:Code };

// Configuration and saved choices live outside the installation.
export const dataDir = () => join(process.env.ASSISTANT_DATA_DIR || "data", "plugin-data", "iva-tts-net");
const dataFile = (name: string) => join(dataDir(), name);
const voiceFile = (engine: Engine) => dataFile(engine === "local" ? "voice" : "openrouter.voice");
const keyFile = () => dataFile("openrouter.key");

export const configFile = () => process.env.IVA_TTS_NET_CONFIG || dataFile("services.json");
export function currentVoice(engine: Engine = "local"): string {
  try {
    const saved = readFileSync(voiceFile(engine), "utf8").trim();
    if (saved && isVoice(saved) && voiceOf(saved).engine === engine) return saved;
  } catch {
    /* nothing chosen yet */
  }
  const env = (process.env.IVA_TTS_NET_VOICE ?? "").trim();
  if (env) {
    const resolved = resolveVoice(env);
    if (resolved && voiceOf(resolved).engine === engine) return resolved;
  }
  return engine === "local" ? DEFAULT_LOCAL : DEFAULT_CLOUD;
}

export function saveVoice(voice: string): void {
  const file = voiceFile(voiceOf(voice).engine);
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, voice + "\n", { mode: 0o600 });
  renameSync(tmp, file);
}

export const MAX_VOICE_BYTES = 12 * 1024 * 1024;

/**
 * Strictly parse an Ogg/Opus byte stream sequentially and return duration in seconds.
 * Rejects bare `OggSOpusHead` stubs, truncated headers, missing `OpusTags`, or streams
 * without a valid finalized audio granule position.
 */
export function opusDurationSeconds(audio: Buffer): number | null {
  if (!Buffer.isBuffer(audio) || audio.byteLength < 47 || audio.byteLength > MAX_VOICE_BYTES) {
    return null;
  }
  const pages: Array<{ readonly headerType: number; readonly granule: bigint; readonly body: Buffer }> = [];
  let offset = 0;
  const UNSET_GRANULE = 0xffffffffffffffffn;
  while (offset + 27 <= audio.byteLength) {
    if (audio.toString("ascii", offset, offset + 4) !== "OggS") return null;
    const version = audio.readUInt8(offset + 4);
    if (version !== 0) return null;
    const headerType = audio.readUInt8(offset + 5);
    const granule = audio.readBigUInt64LE(offset + 6);
    const segCount = audio.readUInt8(offset + 26);
    const tableEnd = offset + 27 + segCount;
    if (tableEnd > audio.byteLength) return null;
    let bodyLen = 0;
    for (let i = 0; i < segCount; i++) bodyLen += audio.readUInt8(offset + 27 + i);
    const nextOffset = tableEnd + bodyLen;
    if (nextOffset > audio.byteLength) return null;
    pages.push({ headerType, granule, body: audio.subarray(tableEnd, nextOffset) });
    offset = nextOffset;
  }
  if (offset !== audio.byteLength || pages.length < 3) return null;

  const head = pages[0];
  if ((head.headerType & 0x02) === 0) return null;
  if (head.body.byteLength < 19 || head.body.toString("ascii", 0, 8) !== "OpusHead") return null;
  if ((head.body.readUInt8(8) & 0xf0) !== 0) return null;
  if (head.body.readUInt8(9) < 1) return null;
  const preSkip = head.body.readUInt16LE(10);

  if (pages[1].body.byteLength < 8 || pages[1].body.toString("ascii", 0, 8) !== "OpusTags") return null;

  let lastGranule: bigint | null = null;
  for (let i = 2; i < pages.length; i++) {
    const g = pages[i].granule;
    if (g !== UNSET_GRANULE && g > 0n) lastGranule = g;
  }
  if (lastGranule === null) return null;
  const effectiveSamples = lastGranule > BigInt(preSkip) ? lastGranule - BigInt(preSkip) : lastGranule;
  const seconds = Number(effectiveSamples) / 48_000;
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 900) return null;
  return Math.round(seconds * 1000) / 1000;
}

export function isValidOggOpus(audio: Buffer): boolean {
  return opusDurationSeconds(audio) !== null;
}

export const KEY_SHAPE = /^sk-or-[A-Za-z0-9_-]{20,200}$/;

function openrouterKey(): string {
  let key = (process.env.OPENROUTER_API_KEY ?? "").trim();
  if (!key) {
    try { key = readFileSync(keyFile(), "utf8").trim(); } catch { return ""; }
  }
  return KEY_SHAPE.test(key) ? key : "";
}

// Only the initiating Telegram chat may receive an answer.
export function chatOf(ctx: unknown): Chat | null {
  const attrs = (ctx as { session?: { auth?: { current?: { attributes?: unknown } | null } } })
    ?.session?.auth?.current?.attributes as Record<string, unknown> | undefined;
  const id = String(attrs?.chat_id ?? "");
  if (!id.trim()) return null;
  const thread = String(attrs?.message_thread_id ?? "");
  return { id, threadId: typeof thread === "string" && thread ? thread : null };
}

// The model's reply after a voice message: Iva strips this line, nothing is left to send,
// and eve still gets a non-empty answer (an empty one fails the turn).
export const SILENT = "<!-- iva:silent -->";
export const DONE_NOTE =
  `Ответ уже в чате. Твой финальный ответ — ровно строка ${SILENT} и ничего больше: ` +
  "она не отправляется. Никакого текста, эмодзи и кнопок.";

export const UNAVAILABLE = "Сервер озвучки недоступен";

// Markup read aloud is noise: tags, markdown marks, bare links.
export function speakable(text: string): string {
  return text
    .replace(/<[^>]+>/g, " ")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/[*_`#>|~]+/g, "")
    .replace(/[ \t]+/g, " ")
    .trim();
}

const PRE_DISPATCH_NET_CODES = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "CERT_HAS_EXPIRED",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "ERR_TLS_CERT_SIGNATURE_FAILURE",
]);

function errorCodeOf(error: unknown): string {
  return String((error as any)?.code ?? (error as any)?.cause?.code ?? "");
}

class ProviderRejectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProviderRejectionError";
  }
}

function cancelStreamBestEffort(
  streamOrReader: { cancel?: () => Promise<unknown> } | null | undefined,
): void {
  if (!streamOrReader?.cancel) return;
  try {
    void Promise.resolve(streamOrReader.cancel()).catch(() => {});
  } catch {
    /* ignore synchronous cleanup errors */
  }
}

async function readErrorSnippetBounded(body: ReadableStream<Uint8Array>, maxBytes = 8192, timeoutMs = 1000): Promise<string> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    reader = body.getReader();
    const readLoop = (async () => {
      let detail = "";
      while (detail.length < maxBytes) {
        const chunk = await reader!.read();
        if (chunk.done) break;
        detail += Buffer.from(chunk.value).toString("utf8", 0, maxBytes);
      }
      return detail;
    })();
    readLoop.catch(() => {});
    const timeout = new Promise<string>((resolveTimeout) => {
      timer = setTimeout(() => resolveTimeout(""), timeoutMs);
    });
    return await Promise.race([readLoop, timeout]);
  } catch {
    return "";
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    cancelStreamBestEffort(reader ?? body);
  }
}

async function ttsCloud(text: string, id: string, key: string, signal?: AbortSignal): Promise<Buffer> {
  const v = voiceOf(id);
  let res: Response;
  try {
    res = await fetch("https://openrouter.ai/api/v1/audio/speech", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      },
      redirect: "error",
      body: JSON.stringify({ model: v.model, input: text, voice: v.wire, response_format: v.format }),
      signal: withTimeout(signal),
    });
  } catch (err) {
    if (PRE_DISPATCH_NET_CODES.has(errorCodeOf(err))) throw err;
    throw new ProviderUncertainError("OpenRouter response uncertain", null, err);
  }
  if (!res.ok) {
    // Never expose raw provider diagnostics, account data or user text to the chat.
    if (res.status === 404 && res.body) {
      const detail = await readErrorSnippetBounded(res.body);
      if (/No allowed providers are available|allowed-providers setting/i.test(detail)) {
        throw new ProviderRejectionError("Provider restricted");
      }
    } else {
      cancelStreamBestEffort(res.body);
    }
    if (!isDefiniteRejectionHttpStatus(res.status)) {
      throw new ProviderUncertainError("HTTP " + res.status, null);
    }
    throw new ProviderRejectionError("HTTP " + res.status);
  }
  if (!res.body) {
    throw new ProviderAcceptedOutputError("Empty response body", null);
  }
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const parts: Buffer[] = [];
  let size = 0;
  try {
    reader = res.body.getReader();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if ((size += value.length) > 48 * 1024 * 1024) {
        cancelStreamBestEffort(reader);
        throw new ProviderAcceptedOutputError("Audio too large", null);
      }
      parts.push(Buffer.from(value));
    }
  } catch (err) {
    cancelStreamBestEffort(reader);
    if (err instanceof ProviderAcceptedOutputError) throw err;
    throw new ProviderUncertainError("OpenRouter response stream uncertain", null, err);
  }
  return Buffer.concat(parts);
}

function toOpus(audio: Buffer, pcm: boolean, signal?: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const ff = spawn("ffmpeg", [
      "-nostdin", "-protocol_whitelist", "pipe", "-loglevel", "error", ...(pcm ? ["-f", "s16le", "-ar", "24000", "-ac", "1"] : ["-f", "mp3"]), "-i", "pipe:0",
      "-c:a", "libopus", "-b:a", "48k", "-ar", "48000", "-ac", "1", "-f", "ogg", "pipe:1",
    ], { env: { PATH: process.env.PATH }, signal: withTimeout(signal) });
    ff.stdin.on("error", reject);
    const out: Buffer[] = [];
    let err = "";
    ff.stdout.on("data", (c: Buffer) => out.push(c));
    ff.stderr.on("data", (c: Buffer) => (err += c));
    ff.on("error", (e: NodeJS.ErrnoException) =>
      reject(e.code === "ENOENT" ? new Error("на сервере нет ffmpeg: владелец ставит его сам (sudo apt install ffmpeg)") : e),
    );
    ff.on("close", (code) =>
      code === 0 ? resolve(Buffer.concat(out)) : reject(new Error(`ffmpeg ${code}: ${err.slice(0, 300)}`)),
    );
    ff.stdin.end(audio);
  });
}

async function postVoice(
  chat: Chat,
  ogg: Buffer,
  extra: { caption?: string; replyMarkup?: unknown },
  signal?: AbortSignal,
): Promise<Sent> {
  const token = process.env.TELEGRAM_BOT_TOKEN ?? "";
  const form = new FormData();
  form.append("chat_id", chat.id);
  if (chat.threadId) form.append("message_thread_id", chat.threadId);
  if (extra.caption) form.append("caption", extra.caption);
  if (extra.replyMarkup) form.append("reply_markup", JSON.stringify(extra.replyMarkup));
  form.append("voice", new File([new Uint8Array(ogg)], "voice.ogg", { type: "audio/ogg" }));
  const res = await fetch(`https://api.telegram.org/bot${token}/sendVoice`, {
    method: "POST",
    body: form, redirect: "error",
    signal: withTimeout(signal),
  });
  const body = await res.json().catch(() => null) as any;
  if (body?.ok === false && res.status >= 400 && res.status < 500)
    return { ok: false, error: "Telegram отклонил отправку", rejection: new Map<number,Code>([
      [400,"TELEGRAM_400"],[401,"TELEGRAM_401"],[403,"TELEGRAM_403"],[429,"TELEGRAM_429"],
    ]).get(res.status) ?? "REJECTED" };
  if (body?.ok !== true || !Number.isSafeInteger(body.result?.message_id) || body.result.message_id < 1 ||
      !body.result.voice || String(body.result.chat?.id) !== chat.id)
    return { ok: false, unknown: true, error: "результат неизвестен" };
  return { ok: true, messageId: String(body.result.message_id), seconds: body.result.voice.duration ?? null };
}

export async function sendOwner(chat: Chat, audio: Buffer, signal?: AbortSignal) {
  const result = await postVoice(chat, audio, {}, signal);
  if (result.ok && result.messageId) return {messageId: result.messageId};
  return !result.ok && !result.unknown ? {rejected:result.rejection??"REJECTED" as const} : "unknown" as const;
}

// Progress belongs to the initiating chat and thread. Never retry a Telegram upload
// as a synthesis failure: the original upload may already have been delivered.
function progress(chat: Chat, fallbackText?: string) {
  let messageId: number | undefined;
  async function call(method: string, fields: Record<string, unknown>) {
    try {
      const res = await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/${method}`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: chat.id, ...fields }),
        signal: AbortSignal.timeout(5000), redirect: "error",
      });
      const body = await res.json() as {ok?: boolean; result?: {message_id?: number}};
      return body.ok ? body.result : undefined;
    } catch { return undefined; }
  }
  return {
    async update(name?: string) {
      const text = name ? `Озвучиваю... [${name}]` : "Озвучиваю...";
      if (messageId !== undefined) {
        await call("editMessageText", { message_id: messageId, text });
        return;
      }
      const sent = await call("sendMessage", {
        ...(chat.threadId ? { message_thread_id: chat.threadId } : {}),
        text, disable_notification: true,
      });
      if (Number.isSafeInteger(sent?.message_id)) messageId = sent?.message_id;
    },
    async unavailable(): Promise<Sent> {
      const full = fallbackText ? UNAVAILABLE + "\n" + fallbackText : UNAVAILABLE;
      let rest = full;
      let first = true;
      while (rest) {
        let end = Math.min(4096, rest.length);
        if (end < rest.length && /[\uD800-\uDBFF]/.test(rest[end - 1])) end--;
        const text = rest.slice(0, end);
        if (first && messageId !== undefined && await call("editMessageText", { message_id: messageId, text })) {
          messageId = undefined;
        } else {
          const sent = await call("sendMessage", {
            ...(chat.threadId ? { message_thread_id: chat.threadId } : {}), text,
          });
          if (!sent) return { ok: false, error: UNAVAILABLE };
        }
        first = false;
        rest = rest.slice(end);
      }
      return { ok: true, unavailable: true, seconds: null };
    },
    async remove() {
      if (messageId !== undefined) await call("deleteMessage", { message_id: messageId });
    },
  };
}

export async function sayOnceAudio(
  key: string,
  chat: Chat,
  audio: Buffer,
  source: Synthesis,
  extra: { fallbackText?: string } = {},
  signal?: AbortSignal,
) {
  const ledger = openLedger(dataDir());
  const id = digest(["chat", chat.id, chat.threadId, key]).slice(0, 32);
  try {
    const now = Date.now();
    const inserted = ledger.db.prepare("INSERT OR IGNORE INTO ops(id,peer,phase,created,updated) VALUES(?,?,'rendering',?,?)")
      .run(id, chat.id, now, now);
    const resultOf = (replayed: boolean, seconds: number | null = null) => {
      const saved = ledger.get(id)!;
      const info = report(saved);
      return {
        ...info,
        replayed,
        seconds,
        ok: info.ok || saved.message === "fallback",
        unavailable: saved.message === "fallback",
        voiceDelivered: info.ok,
      };
    };
    if (!inserted.changes) return resultOf(true);
    try {
      signal?.throwIfAborted();
      ledger.recordSynthesis(id, source);
      if (!ledger.step(id, "rendering", "uncertain")) throw Error("changed");
    } catch {
      ledger.step(id, "rendering", "failed", null, signal?.aborted ? "CANCELLED" : "STORAGE");
      return resultOf(false, null);
    }
    const result = await postVoice(chat, audio, {}, signal);
    if (result.ok && result.messageId) ledger.step(id, "uncertain", "sent", result.messageId);
    else if (!result.ok && result.unknown) { /* retain the pre-upload fence */ }
    else ledger.step(id, "uncertain", "failed", null, !result.ok ? result.rejection ?? "REJECTED" : "REJECTED");
    return resultOf(false, result.ok ? result.seconds : null);
  } finally {
    ledger.close();
  }
}

export async function sayOnce(key: string, ...args: Parameters<typeof say>) {
  const ledger = openLedger(dataDir());
  const id = digest(["chat", args[0].id, args[0].threadId, key]).slice(0, 32);
  try {
    const now = Date.now();
    const inserted = ledger.db.prepare("INSERT OR IGNORE INTO ops(id,peer,phase,created,updated) VALUES(?,?,'rendering',?,?)")
      .run(id,args[0].id,now,now);
    const resultOf = (replayed:boolean, seconds:number|null=null) => {
      const saved=ledger.get(id)!;
      const info=report(saved);
      return {...info,replayed,seconds,ok:info.ok || saved.message==="fallback",
        unavailable:saved.message==="fallback",voiceDelivered:info.ok};
    };
    if (!inserted.changes) return resultOf(true);
    let code:Code="SYNTHESIS";
    const issues:string[]=[];
    args[3]={...args[3],problem:(cause,why)=>{
      code=cause;
      if (why && issues.length<5) issues.push(why);
    },beforeUpload:(source)=>{
      ledger.recordSynthesis(id,source);
      if (!ledger.step(id,"rendering","uncertain")) throw Error("changed");
    }};
    const result = await say(...args);
    if (result.ok && result.messageId) ledger.step(id,"uncertain","sent",result.messageId);
    else if (!result.ok && result.unknown) {
      if (ledger.get(id)?.phase === "rendering") {
        ledger.step(id, "rendering", "uncertain", null, "UNCONFIRMED", issues.join(". "));
      }
      /* otherwise retain the pre-upload fence */
    }
    else if (ledger.get(id)?.phase==="uncertain") ledger.step(id,"uncertain","failed",null,!result.ok ? result.rejection??"REJECTED" : "REJECTED");
    else ledger.step(id,"rendering","failed",result.ok ? "fallback" : null,args[4]?.aborted?"CANCELLED":code,issues.join(". "));
    return resultOf(false,result.ok?result.seconds:null);
  } finally { ledger.close(); }
}

export async function say(
  chat: Chat, text: string, voice: string,
  extra: { caption?: string; replyMarkup?: unknown; fallbackText?: string; policy?:Policy; problem?:(code:Code,why?:string)=>void; beforeUpload?:(source:Synthesis)=>void } = {},
  signal?: AbortSignal,
): Promise<Sent> {
  const selected = byId(voice);
  if (!selected) return { ok: false, error: "Неизвестный голос" };
  const status = progress(chat, extra.fallbackText);
  let stage = UNAVAILABLE;
  try {
    signal?.throwIfAborted();
    await status.update();
    let rendered: Awaited<ReturnType<typeof render>> | undefined;
    let routing;
    try { routing = loadRouting(configFile()); }
    catch { extra.problem?.("CONFIG"); return await status.unavailable(); }
    const candidates = routing.services.filter(s => eligible(s,extra.policy??{}) && (!extra.caption ||
      (s.type === "openrouter" ? selected.engine === "cloud" && (!s.model || s.model === selected.model)
        : selected.engine === "local")));
    if (!candidates.length) extra.problem?.("NO_ROUTE");
    let stoppedFault: VoiceFault | null = null;
    for (const [index, service] of candidates.entries()) {
      signal?.throwIfAborted();
      if (service.type === "openrouter" && !openrouterKey()) {
        extra.problem?.("SYNTHESIS",service.name+" — нет ключа OpenRouter");
        continue;
      }
      if (index) await status.update(service.name);
      let renderedOk = false;
      try {
        signal?.throwIfAborted();
        if (service.type === "silero" && service.cost === "paid") {
          const skipNote = await preflightPaidSilero(service, signal);
          if (skipNote !== null) {
            extra.problem?.("SYNTHESIS", skipNote);
            continue;
          }
        }
        signal?.throwIfAborted();
        rendered = await render(service, chooseVoice(service, selected), text, signal);
        renderedOk = true;
        if (rendered.audio.length > 12 * 1024 * 1024) {
          throw new ProviderAcceptedOutputError("Audio too large", null);
        }
        break;
      } catch (e) {
        const decision = classifyProviderAttemptError(service, e, { signal, renderedOk });
        if (decision.stop) {
          extra.problem?.(decision.fault.code, decision.fault.detail);
          if (decision.fault.code === "UNCONFIRMED") {
            return { ok: false, unknown: true, error: "результат синтеза неизвестен" };
          }
          stoppedFault = decision.fault;
          rendered = undefined;
          break;
        }
        extra.problem?.("SYNTHESIS", decision.note);
      }
    }
    if (stoppedFault) {
      return { ok: false, error: stoppedFault.detail ?? "Не удалось обработать ответ провайдера." };
    }
    if (!rendered?.audio.length) return await status.unavailable();
    signal?.throwIfAborted();
    try {extra.beforeUpload?.(rendered.source);}
    catch {
      extra.problem?.("STORAGE");
      return {ok:false,error:"Не удалось сохранить данные синтеза перед отправкой."};
    }
    stage = "результат неизвестен";
    return await postVoice(chat, rendered.audio, extra, signal);
  } catch {
    if (stage === "результат неизвестен") return {ok:false,unknown:true,error:stage};
    return { ok: false, error: signal?.aborted ? "Озвучка отменена" : stage };
  } finally {
    await status.remove();
  }
}

type Entry = ReturnType<typeof loadRouting>["services"][number];

function chooseVoice(service: Entry, requested?: VoiceEntry): VoiceEntry {
  if (service.type === "silero")
    return requested?.speaker ? requested : voiceOf(currentVoice());
  const saved = voiceOf(currentVoice("cloud"));
  const preferred = requested?.engine === "cloud" ? requested : saved;
  if (!service.model || preferred.model === service.model) return preferred;
  if (saved.model === service.model) return saved;
  return VOICE_CATALOG.find(v => v.model === service.model)!;
}

async function render(service: Entry, selected: VoiceEntry, text: string, abort?: AbortSignal):Promise<{audio:Buffer;source:Synthesis}> {
  const source = {serviceName:service.name,provider:service.type,voice:selected.id,model:selected.model??"Silero"};
  if (service.type === "silero") {
    const speaker = selected.speaker ?? voiceOf(currentVoice()).speaker!;
    const {audio,serverId}=await synthesize(service, speaker, text, abort);
    return {audio,source:{...source,serverId}};
  }
  const key = openrouterKey();
  if (!key) throw Error("Missing key");
  const id = selected.id;
  const deadline = AbortSignal.timeout(service.timeoutMs);
  const combined = abort ? AbortSignal.any([abort, deadline]) : deadline;
  const audio = await ttsCloud(text, id, key, combined);
  let opus: Buffer;
  try {
    opus = await toOpus(audio, voiceOf(id).format === "pcm", combined);
    if (!opus.length) throw Error("Empty audio");
  } catch (err) {
    if (abort?.aborted) throw err;
    throw new ProviderAcceptedOutputError(err instanceof Error ? err.message : "Audio conversion failed", null, err);
  }
  return {audio:opus,source:{...source,serverId:null}};
}

function checkAudio(audio: Buffer, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const ff = execFile("ffmpeg", ["-nostdin", "-v", "error", "-xerror", "-protocol_whitelist", "pipe",
      "-f", "ogg", "-i", "pipe:0", "-t", "15", "-ac", "1", "-ar", "8000", "-f", "s16le", "pipe:1"],
      { encoding: "buffer", signal, timeout: 10000, env: { PATH: process.env.PATH } },
      (err, pcm) => {
        if (err || pcm.length < 1600 || !pcm.some(byte => byte !== 0)) reject(Error("Decode"));
        else resolve();
      });
    ff.stdin?.on("error", () => reject(Error("Decode")));
    ff.stdin?.end(audio);
  });
}

function reason(error: unknown) {
  const serverId = error instanceof SileroResponseError || error instanceof ProviderUncertainError ? error.serverId : null;
  const prefix = serverId ? "[" + serverId + "] " : "";
  return prefix + describeFailure(error);
}

function describeFailure(error: unknown) {
  const target = (error instanceof ProviderUncertainError || error instanceof ProviderAcceptedOutputError) && error.cause ? error.cause : error;
  const message = target instanceof Error ? target.message : (error instanceof Error ? error.message : "");
  const code = String((target as any)?.code ?? (target as any)?.cause?.code ?? "");
  const issues=new Map([
    ["ENOENT","нет файла доступа, сертификата или FFmpeg"],["EACCES","доступ к файлу запрещён"],
    ["ENOTFOUND","DNS не нашёл сервер"],["ECONNREFUSED","сервер отклонил соединение"],
    ["ECONNRESET","соединение сброшено"],["ETIMEDOUT","истекло время подключения"],
    ["CERT_HAS_EXPIRED","истёк срок TLS-сертификата"],["ERR_TLS_CERT_ALTNAME_INVALID","адрес не совпал с TLS-сертификатом"],
  ]);
  if (issues.has(code)) return code+" — "+issues.get(code);
  if (message==="Invalid token") return "неверный формат токена Silero";
  const status = /^HTTP (\d{3})$/.exec(message)?.[1];
  if (status) {
    const details: Record<string,string> = {
      "400":"запрос отклонён", "401":"ошибка авторизации", "402":"требуется оплата или доступный лимит",
      "403":"доступ запрещён", "404":"адрес или модель недоступны", "408":"истекло время ожидания ответа шлюза",
      "411":"отсутствует длина тела запроса",
      "413":"превышен размер запроса (64 КиБ)", "415":"неподдерживаемый тип содержимого",
      "429":"превышен лимит или сервер занят", "500":"внутренняя ошибка сервера",
      "502":"ошибка шлюза или синтеза на сервере",
      "503":"провайдер не готов", "504":"шлюз не дождался ответа провайдера",
      "524":"шлюз не дождался ответа провайдера",
    };
    return "HTTP " + status + " — " + (details[status] ?? "ошибка запроса");
  }
  if (message === "Provider restricted") return "HTTP 404 — настройки OpenRouter исключают всех провайдеров модели";
  if (message === "Missing key") return "нет ключа OpenRouter подходящего формата";
  if (/timeout|aborted/i.test(message)) return "истекло время ожидания";
  if (/Decode|audio|ffmpeg|Invalid Silero response/i.test(message)) return "ошибка аудио или FFmpeg";
  return "ошибка доступа, сети или синтеза";
}

export async function diagnose(signal?: AbortSignal) {
  const results = [];
  for (const service of loadRouting(configFile()).services) {
    signal?.throwIfAborted();
    const voice = chooseVoice(service);
    const row = { name: service.name, model: voice.model ?? "Silero", voice: voice.bare,serverId:null as string|null };
    const start = performance.now();
    try {
      const {audio,source} = await render(service, voice, "Проверка озвучки.", signal);
      row.serverId=source.serverId;
      await checkAudio(audio, signal);
      results.push({ ...row, ok: true, ms: Math.round(performance.now() - start) });
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof SileroResponseError || error instanceof ProviderUncertainError) row.serverId = error.serverId;
      results.push({ ...row, ok: false, ms: Math.round(performance.now() - start), error: reason(error) });
    }
  }
  return results;
}

function isConfirmedPreDispatchOrRejection(error: unknown): boolean {
  if (error instanceof ProviderUncertainError || error instanceof ProviderAcceptedOutputError) {
    return false;
  }
  if (error instanceof SileroResponseError || error instanceof ProviderRejectionError) {
    return true;
  }
  const code = errorCodeOf(error);
  if (PRE_DISPATCH_NET_CODES.has(code) || code === "ENOENT" || code === "EACCES" || code === "ETIMEDOUT") {
    return true;
  }
  if (
    error instanceof Error &&
    (error.message === "Invalid token" ||
      error.message === "Missing key" ||
      error.message === "Silero connect timeout")
  ) {
    return true;
  }
  return false;
}

function classifyProviderAttemptError(
  service: Entry,
  error: unknown,
  opts: { readonly signal?: AbortSignal; readonly renderedOk: boolean },
): { readonly stop: true; readonly fault: VoiceFault } | { readonly stop: false; readonly note: string } {
  const acceptedOrUncertain =
    opts.renderedOk ||
    error instanceof ProviderUncertainError ||
    error instanceof ProviderAcceptedOutputError;
  if (opts.signal?.aborted) {
    if (service.cost === "paid" && acceptedOrUncertain) {
      return { stop: true, fault: new VoiceFault("UNCONFIRMED", `${service.name} — ${reason(error)}`) };
    }
    opts.signal.throwIfAborted();
  }
  if (
    error instanceof VoiceFault &&
    (error.code === "SYNTHESIS_SCOPE" ||
      error.code === "JOB_STOPPED" ||
      error.code === "STORAGE" ||
      error.code === "UNCONFIRMED")
  ) {
    return { stop: true, fault: error };
  }
  if (service.cost === "paid" && error instanceof ProviderUncertainError) {
    return { stop: true, fault: new VoiceFault("UNCONFIRMED", `${service.name} — ${reason(error)}`) };
  }
  if (service.cost === "paid" && (opts.renderedOk || error instanceof ProviderAcceptedOutputError)) {
    return { stop: true, fault: new VoiceFault("SYNTHESIS", `${service.name} — ${reason(error)}`) };
  }
  if (service.cost === "paid" && !isConfirmedPreDispatchOrRejection(error)) {
    return { stop: true, fault: new VoiceFault("UNCONFIRMED", `${service.name} — ${reason(error)}`) };
  }
  return { stop: false, note: `${service.name} — ${reason(error)}` };
}

async function preflightPaidSilero(service: Service, signal?: AbortSignal): Promise<string | null> {
  try {
    const health = await checkHealth(service, signal);
    if (health.unreadyConfirmed) {
      return `${service.name} — ${reason(new SileroResponseError("HTTP 503", health.serverId))}`;
    }
    return null;
  } catch (err) {
    if (signal?.aborted) throw err;
    if (isConfirmedPreDispatchOrRejection(err)) {
      return `${service.name} — ${reason(err)}`;
    }
    return null;
  }
}

export async function synthesizeOrder(text: string, voice: string, policy: Policy, check: () => Promise<void>, signal?: AbortSignal) {
  const selected = voiceOf(voice);
  const routing = loadRouting(configFile());
  const attempts:string[]=[];
  for (const service of routing.services) {
    if (!eligible(service,policy)) continue;
    if (service.type === "openrouter" && !openrouterKey()) {
      attempts.push(service.name+" — нет ключа OpenRouter");
      continue;
    }
    await check();
    signal?.throwIfAborted();
    if (service.type === "silero" && service.cost === "paid") {
      const skipNote = await preflightPaidSilero(service, signal);
      if (skipNote !== null) {
        attempts.push(skipNote);
        continue;
      }
      await check();
    }
    signal?.throwIfAborted();
    let renderedOk = false;
    try {
      const rendered = await render(service, chooseVoice(service, selected), text, signal);
      renderedOk = true;
      const {audio}=rendered;
      if (audio.length > 12 * 1024 * 1024) throw new ProviderAcceptedOutputError("Audio too large", null);
      await checkAudio(audio, signal);
      return rendered;
    } catch (e) {
      const decision = classifyProviderAttemptError(service, e, { signal, renderedOk });
      if (decision.stop) throw decision.fault;
      attempts.push(decision.note);
    }
  }
  if (!attempts.length) throw new VoiceFault("NO_ROUTE");
  throw new VoiceFault("SYNTHESIS",attempts.slice(0,5).join(". "));

}

/**
 * Independent synthesis without any Telegram traffic, progress messages, delivery job creation,
 * or delivery approval side effects. Preserves sequential routing and hard policy filters.
 */
export interface SynthesisCheckContext {
  readonly service: Entry;
  readonly phase: "before_attempt" | "before_store";
}

export async function synthesizeAudio(
  text: string,
  voice: string,
  policy: Policy,
  options: {
    readonly signal?: AbortSignal;
    readonly check?: (ctx: SynthesisCheckContext) => Promise<Policy | void>;
    readonly onBeforeDispatch?: (service: Entry) => void;
    readonly onPreDispatchFailure?: (service: Entry) => void;
  } = {},
): Promise<{
  audio: Buffer;
  bytes: number;
  durationSeconds: number | null;
  encoding: "audio/ogg; codecs=opus";
  source: Synthesis & { serverIdKnown: boolean };
  attempts: string[];
}> {
  const selected = voiceOf(voice);
  let routing;
  try { routing = loadRouting(configFile()); }
  catch { throw new VoiceFault("CONFIG"); }
  const attempts: string[] = [];
  for (const service of routing.services) {
    if (!eligible(service, policy)) continue;
    if (service.type === "openrouter" && !openrouterKey()) {
      attempts.push(service.name + " — нет ключа OpenRouter");
      continue;
    }
    const runBeforeAttemptCheck = async () => {
      if (!options.check) return;
      const livePolicy = await options.check({ service, phase: "before_attempt" });
      if (livePolicy && !eligible(service, livePolicy)) {
        throw new VoiceFault("SYNTHESIS_SCOPE", "Ограничения задания запрещают этот сервер синтеза.");
      }
    };
    await runBeforeAttemptCheck();
    options.signal?.throwIfAborted();
    if (service.type === "silero" && service.cost === "paid") {
      const skipNote = await preflightPaidSilero(service, options.signal);
      if (skipNote !== null) {
        attempts.push(skipNote);
        continue;
      }
      await runBeforeAttemptCheck();
    }
    options.signal?.throwIfAborted();
    options.onBeforeDispatch?.(service);
    let renderedOk = false;
    try {
      const rendered = await render(service, chooseVoice(service, selected), text, options.signal);
      renderedOk = true;
      const { audio, source } = rendered;
      if (audio.length > 12 * 1024 * 1024) throw new ProviderAcceptedOutputError("Audio too large", null);
      await checkAudio(audio, options.signal);
      if (options.check) {
        const storePolicy = await options.check({ service, phase: "before_store" });
        if (storePolicy && !eligible(service, storePolicy)) {
          throw new VoiceFault("SYNTHESIS_SCOPE", "Ограничения задания изменились до сохранения аудио.");
        }
      }
      const serverId = source.provider === "silero" ? source.serverId : null;
      return {
        audio,
        bytes: audio.byteLength,
        durationSeconds: opusDurationSeconds(audio),
        encoding: "audio/ogg; codecs=opus",
        source: { ...source, serverId, serverIdKnown: serverId !== null },
        attempts,
      };
    } catch (e) {
      const decision = classifyProviderAttemptError(service, e, { signal: options.signal, renderedOk });
      if (decision.stop) throw decision.fault;
      if (isConfirmedPreDispatchOrRejection(e)) options.onPreDispatchFailure?.(service);
      attempts.push(decision.note);
    }
  }
  if (!attempts.length) throw new VoiceFault("NO_ROUTE");
  throw new VoiceFault("SYNTHESIS", attempts.slice(0, 5).join(". "));
}
