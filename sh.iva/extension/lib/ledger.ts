import { explain, failure, VoiceFault, type Code } from "./diagnostics.ts";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";

export const digest = (fields: unknown) => createHash("sha256").update(JSON.stringify(fields)).digest("hex");
export type Phase = "pending" | "ready" | "rendering" | "uncertain" | "failed" | "sent";
export type Synthesis = {
  serverId:string | null;
  serviceName:string;
  provider:"silero"|"openrouter";
  model:string;
  voice:string;
};
export type Receipt = Partial<Synthesis> & {
  id: string; peer: string; phase: Phase; message: string | null;
  created: number; updated: number; job: string | null; cause?:Code; detail?:string;
};

// SQLite is shared by all workers. Never hold a transaction during network I/O.
// An interrupted 'uncertain' is a permanent fence, even if Telegram never replied.
export function openLedger(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(dir, "delivery.sqlite"));
  db.exec(`PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON;
    CREATE TABLE IF NOT EXISTS ops (
      id TEXT PRIMARY KEY, peer TEXT NOT NULL, phase TEXT NOT NULL,
      created INTEGER NOT NULL, updated INTEGER NOT NULL, message TEXT, job TEXT,
      payload TEXT, prompt TEXT UNIQUE
    ) STRICT;
    CREATE TABLE IF NOT EXISTS synthesis(
      id TEXT PRIMARY KEY, serverId TEXT, serviceName TEXT NOT NULL,
      provider TEXT NOT NULL, model TEXT NOT NULL, voice TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS failures(id TEXT PRIMARY KEY, cause TEXT NOT NULL, detail TEXT) STRICT;
    CREATE TABLE IF NOT EXISTS bindings(id TEXT PRIMARY KEY, scope TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS tickets (
      id TEXT PRIMARY KEY, peer TEXT NOT NULL, sha TEXT NOT NULL, expires INTEGER NOT NULL,
      job TEXT, account TEXT NOT NULL, scope TEXT, kind TEXT NOT NULL, parent TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS artifacts (
      handle TEXT PRIMARY KEY, owner TEXT NOT NULL, scopeKind TEXT NOT NULL, scopeId TEXT NOT NULL,
      sha256 TEXT NOT NULL, textSha256 TEXT NOT NULL, bytes INTEGER NOT NULL,
      durationSec REAL, encoding TEXT NOT NULL, provider TEXT NOT NULL,
      serviceName TEXT NOT NULL, serverId TEXT, model TEXT NOT NULL, voice TEXT NOT NULL,
      bootId TEXT NOT NULL, created INTEGER NOT NULL, expires INTEGER NOT NULL,
      revoked INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE TABLE IF NOT EXISTS synthesis_grants (
      taskId TEXT PRIMARY KEY, owner TEXT NOT NULL, scope TEXT NOT NULL,
      cost TEXT NOT NULL, access TEXT NOT NULL, textSha256 TEXT NOT NULL,
      voice TEXT, created INTEGER NOT NULL, expires INTEGER NOT NULL,
      revoked INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE TABLE IF NOT EXISTS synthesis_jobs (
      taskId TEXT PRIMARY KEY, owner TEXT NOT NULL, ownerSessionId TEXT NOT NULL,
      text TEXT, textSha256 TEXT NOT NULL, voice TEXT, artifactHandle TEXT,
      status TEXT NOT NULL, attemptId TEXT, bootId TEXT, errorCode TEXT, errorDetail TEXT,
      created INTEGER NOT NULL, expires INTEGER NOT NULL, updated INTEGER NOT NULL
    ) STRICT;`);
  const jobCols = new Set(
    (db.prepare("PRAGMA table_info(synthesis_jobs)").all() as { name: string }[]).map((c) => c.name),
  );
  for (const [col, def] of [
    ["attemptId", "TEXT"],
    ["bootId", "TEXT"],
    ["errorCode", "TEXT"],
    ["errorDetail", "TEXT"],
  ] as const) {
    if (!jobCols.has(col)) {
      db.exec(`ALTER TABLE synthesis_jobs ADD COLUMN ${col} ${def};`);
    }
  }
  const get = (id: string) => db.prepare(
    "SELECT id,peer,phase,created,updated,message,job,cause,detail,serverId,serviceName,provider,model,voice FROM ops LEFT JOIN failures USING(id) LEFT JOIN synthesis USING(id) WHERE id=?"
  ).get(id) as Receipt | undefined;
  function step(id: string, from: Phase, to: Phase, message: string | null = null, cause?:Code, detail?:string) {
    if (cause) db.exec("BEGIN IMMEDIATE");
    try {
      const changed=db.prepare(`UPDATE ops SET phase=?,updated=?,message=?,
      payload=CASE WHEN ? IN ('failed','uncertain','sent') THEN NULL ELSE payload END
      WHERE id=? AND phase=?`).run(to, Date.now(), message, to, id, from).changes === 1;
      if (cause) {
        if (changed) db.prepare("INSERT OR REPLACE INTO failures VALUES(?,?,?)").run(id,cause,detail??null);
        db.exec("COMMIT");
      }
      return changed;
    } catch (error) {
      if (cause) db.exec("ROLLBACK");
      throw error;
    }
  }
  // Save the selected response, never the last attempt or the first configured server.
  function recordSynthesis(id:string, s:Synthesis) {
    const saved=db.prepare(`INSERT INTO synthesis(id,serverId,serviceName,provider,model,voice)
      SELECT id,?,?,?,?,? FROM ops WHERE id=? AND phase='rendering'`)
      .run(s.serverId,s.serviceName,s.provider,s.model,s.voice,id);
    if (saved.changes!==1) throw new VoiceFault("STORAGE");
  }
  return { db, get, step, recordSynthesis, close: () => db.close() };
}
export type Ledger = ReturnType<typeof openLedger>;

export function report(row: Receipt) {
  const sent = row.phase === "sent" && !!row.message;
  const meta = {operation:row.id,recipient:row.peer,phase:row.phase,messageId:sent?row.message:null,
    serverId:row.serverId??null,serviceName:row.serviceName??null,provider:row.provider??null,
    model:row.model??null,voice:row.voice??null,checkedAt:new Date(row.updated).toISOString()};
  if (sent) return {...meta,ok:true,status:"доставлено",code:"SENT",next:"Квитанция уже сохранена. Не дублируй отправку."};
  if (row.phase==="uncertain") return {...meta,...failure("UNCONFIRMED","результат неизвестен")};
  if (row.phase==="failed") return {...meta,...failure(row.cause??(row.message==="fallback"?"SYNTHESIS":"FAILED"),"не доставлено",row.detail??undefined)};
  const pending = row.phase==="pending";
  const expired = row.created+(pending?600000:3600000)<Date.now() && row.phase!=="rendering";
  if (expired) return {...meta,...failure("EXPIRED")};
  return {...meta,ok:false,code:pending?"PENDING":row.phase==="ready"?"QUEUED":"RENDERING",
    status:pending?"ожидает подтверждения":row.phase==="ready"?"в очереди":"начата обработка",
    next:pending?"Дождись нажатия владельцем кнопки в чате Ивы.":"Проверь status с тем же operation позже. Не создавай параллельное задание."};
}

export type WireResult = { messageId: string } | {rejected:Code} | "rejected" | "unknown";

export async function deliver(ledger: Ledger, id: string, ports: {
  check: () => Promise<void>;
  render: () => Promise<Buffer>;
  beforeSend?: () => Promise<boolean>;
  send: (audio: Buffer) => Promise<WireResult>;
}, signal?: AbortSignal) {
  const read = () => report(ledger.get(id)!);
  const check = async () => {
    signal?.throwIfAborted();
    await ports.check();
    signal?.throwIfAborted();
  };
  try { await check(); }
  catch (e) {
    ledger.step(id,"ready","failed",null,explain(e).code);
    return read();
  }
  if (!ledger.step(id, "ready", "rendering")) return {...read(),replayed:true};
  let audio: Buffer;
  try {
    audio = await ports.render();
    if (!audio?.length) throw Error("empty");
    await check();
    if (ports.beforeSend) {
      if (!await ports.beforeSend()) throw Error("intro");
      await check();
    }
  } catch (error) {
    const reason=explain(error,error instanceof Error && error.message==="intro"?"INTRO":"SYNTHESIS");
    ledger.step(id, "rendering", "failed",null,reason.code,reason.code==="SYNTHESIS" && error instanceof VoiceFault ? error.detail:undefined);
    return read();
  }
  if (!ledger.step(id, "rendering", "uncertain")) return read();
  try {
    const result = await ports.send(audio);
    if (result === "rejected") ledger.step(id, "uncertain", "failed",null,"REJECTED");
    else if (result !== "unknown" && "rejected" in result) ledger.step(id,"uncertain","failed",null,result.rejected);
    else if (result !== "unknown" && /^[1-9]\d*$/.test(result.messageId))
      ledger.step(id, "uncertain", "sent", result.messageId);
  } catch { /* A transport exception is not evidence of non-delivery. */ }
  return read();
}
