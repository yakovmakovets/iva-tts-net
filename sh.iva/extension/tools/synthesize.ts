import { randomBytes } from "node:crypto";
import { defineTool } from "eve/tools";
import { helperTurn, identity, ownerTurn } from "../lib/authority.ts";
import {
  deleteArtifact,
  isBootIdAlive,
  PROCESS_BOOT_ID,
  readAuthorizedArtifact,
  sha256Hex,
  storeArtifact,
  type ArtifactScope,
} from "../lib/artifacts.ts";
import { explain, failure, VoiceFault, type Code } from "../lib/diagnostics.ts";
import { openLedger } from "../lib/ledger.ts";
import { ports } from "../lib/orders.ts";
import { eligible } from "../lib/policy.ts";
import { restrict, type Policy } from "../lib/policy.ts";
import { currentVoice, dataDir, isVoice, resolveVoice, synthesizeAudio, VOICE_CATALOG, type SynthesisCheckContext } from "../lib/voice.ts";

const STRUCTURED_HEAD_RE = /^iva_tts_net:synthesize:([A-Za-z0-9._-]{1,64})$/;
const TASK_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const ALLOWED_SCOPES = new Set(["internal", "external"]);
const ALLOWED_COSTS = new Set(["free", "paid"]);
const ALLOWED_ACCESS = new Set(["private", "public"]);

export interface SynthesisGrantRow {
  readonly taskId: string;
  readonly owner: string;
  readonly scope: "internal" | "external";
  readonly cost: "free" | "paid";
  readonly access: "private" | "public";
  readonly textSha256: string;
  readonly voice: string | null;
  readonly created: number;
  readonly expires: number;
  readonly revoked: number;
}

export interface SynthesisJobRow {
  readonly taskId: string;
  readonly owner: string;
  readonly ownerSessionId: string;
  readonly text: string | null;
  readonly textSha256: string;
  readonly voice: string | null;
  readonly artifactHandle: string | null;
  readonly status: "pending" | "running" | "dispatching" | "completed" | "failed" | "uncertain";
  readonly attemptId: string | null;
  readonly bootId: string | null;
  readonly errorCode: string | null;
  readonly errorDetail: string | null;
  readonly created: number;
  readonly expires: number;
  readonly updated: number;
}

function createSynthesisJob(input: {
  readonly taskId: string;
  readonly owner: string;
  readonly ownerSessionId: string;
  readonly text: string;
  readonly textSha256: string;
  readonly voice: string | null;
  readonly ttlMs?: number;
}): void {
  const now = Date.now();
  const ttl = Math.max(1000, Math.min(3600_000, input.ttlMs ?? 30 * 60_000));
  const ledger = openLedger(dataDir());
  try {
    ledger.db.prepare(
      `INSERT OR REPLACE INTO synthesis_jobs(
        taskId, owner, ownerSessionId, text, textSha256, voice, artifactHandle,
        status, attemptId, bootId, errorCode, errorDetail, created, expires, updated
      ) VALUES(?,?,?,?,?,?,NULL,'pending',NULL,NULL,NULL,NULL,?,?,?)`,
    ).run(
      input.taskId, input.owner, input.ownerSessionId, input.text,
      input.textSha256, input.voice, now, now + ttl, now,
    );
  } finally {
    ledger.close();
  }
}

function purgeExpiredSynthesisJobs(nowMs = Date.now()): void {
  const ledger = openLedger(dataDir());
  try {
    ledger.db.prepare("UPDATE synthesis_jobs SET text = NULL WHERE expires <= ?").run(nowMs);
    ledger.db.prepare("DELETE FROM synthesis_jobs WHERE expires <= ?").run(nowMs);
    ledger.db.prepare("DELETE FROM synthesis_grants WHERE expires <= ?").run(nowMs);
  } finally {
    ledger.close();
  }
}

const HELPER_READ_MAX_ATTEMPTS = 3;
const HELPER_READ_DEADLINE_MS = 1_500;

function abortErrorOf(signal: AbortSignal): unknown {
  return signal.reason ?? Object.assign(new Error("Aborted"), { name: "AbortError" });
}

async function awaitWithDeadlineAndAbort<T>(
  promise: Promise<T>,
  remainingMs: number,
  signal?: AbortSignal,
  throwIfAlreadyAborted = true,
): Promise<T> {
  if (throwIfAlreadyAborted && signal?.aborted) {
    promise.catch(() => {});
    throw abortErrorOf(signal);
  }
  if (remainingMs <= 0) {
    promise.catch(() => {});
    throw new VoiceFault("STORAGE", "Временная ошибка чтения состояния helper.");
  }
  // Prevent late rejection on abandoned hanging promises from crashing the process.
  promise.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await new Promise<T>((resolveRace, rejectRace) => {
      let settled = false;
      const finishOk = (value: T) => {
        if (settled) return;
        settled = true;
        resolveRace(value);
      };
      const finishErr = (err: unknown) => {
        if (settled) return;
        settled = true;
        rejectRace(err);
      };
      timer = setTimeout(() => {
        finishErr(new VoiceFault("STORAGE", "Временная ошибка чтения состояния helper."));
      }, remainingMs);
      if (signal && (!signal.aborted || throwIfAlreadyAborted)) {
        onAbort = () => finishErr(abortErrorOf(signal));
        signal.addEventListener("abort", onAbort, { once: true });
      }
      promise.then(finishOk, finishErr);
    });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort && signal) signal.removeEventListener("abort", onAbort);
  }
}

async function readHelperRowWithRetry(
  id: string,
  options: {
    readonly signal?: AbortSignal;
    readonly maxAttempts?: number;
    readonly throwIfAlreadyAborted?: boolean;
  } = {},
) {
  const {
    signal,
    maxAttempts = HELPER_READ_MAX_ATTEMPTS,
    throwIfAlreadyAborted = true,
  } = options;
  const deadline = Date.now() + HELPER_READ_DEADLINE_MS;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (throwIfAlreadyAborted) signal?.throwIfAborted();
    const remainingBeforeAttempt = deadline - Date.now();
    if (remainingBeforeAttempt <= 0) {
      throw new VoiceFault("STORAGE", "Временная ошибка чтения состояния helper.");
    }
    try {
      let pending: Promise<Awaited<ReturnType<typeof ports.rowFor>>>;
      try {
        pending = Promise.resolve(ports.rowFor(id));
      } catch (syncErr) {
        pending = Promise.reject(syncErr);
      }
      return await awaitWithDeadlineAndAbort(pending, remainingBeforeAttempt, signal, throwIfAlreadyAborted);
    } catch (err) {
      if (signal?.aborted && (throwIfAlreadyAborted || (err as { name?: string })?.name === "AbortError")) {
        throw err;
      }
      if (err instanceof VoiceFault && err.code !== "JOB_MISSING" && err.code !== "STORAGE") throw err;
      const delayMs = Math.min(50 * attempt, deadline - Date.now());
      if (attempt >= maxAttempts || delayMs <= 0) {
        throw new VoiceFault("STORAGE", "Временная ошибка чтения состояния helper.");
      }
      await new Promise<void>((resolveWait, rejectWait) => {
        let onAbort: (() => void) | undefined;
        const timer = setTimeout(() => {
          if (onAbort && signal) signal.removeEventListener("abort", onAbort);
          resolveWait();
        }, delayMs);
        if (signal && (!signal.aborted || throwIfAlreadyAborted)) {
          onAbort = () => {
            clearTimeout(timer);
            rejectWait(abortErrorOf(signal));
          };
          signal.addEventListener("abort", onAbort, { once: true });
        }
      });
    }
  }
  throw new VoiceFault("STORAGE", "Временная ошибка чтения состояния helper.");
}

const SYNTHESIS_JOB_STATUSES = new Set<SynthesisJobRow["status"]>([
  "pending",
  "running",
  "dispatching",
  "completed",
  "failed",
  "uncertain",
]);

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function asSynthesisJobRow(raw: unknown): SynthesisJobRow | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  if (
    typeof r.taskId !== "string" ||
    typeof r.owner !== "string" ||
    typeof r.ownerSessionId !== "string" ||
    !isNullableString(r.text) ||
    typeof r.textSha256 !== "string" ||
    !isNullableString(r.voice) ||
    !isNullableString(r.artifactHandle) ||
    typeof r.status !== "string" ||
    !SYNTHESIS_JOB_STATUSES.has(r.status as SynthesisJobRow["status"]) ||
    !isNullableString(r.attemptId) ||
    !isNullableString(r.bootId) ||
    !isNullableString(r.errorCode) ||
    !isNullableString(r.errorDetail) ||
    typeof r.created !== "number" ||
    typeof r.expires !== "number" ||
    typeof r.updated !== "number"
  ) {
    return undefined;
  }
  return {
    taskId: r.taskId,
    owner: r.owner,
    ownerSessionId: r.ownerSessionId,
    text: r.text,
    textSha256: r.textSha256,
    voice: r.voice,
    artifactHandle: r.artifactHandle,
    status: r.status as SynthesisJobRow["status"],
    attemptId: r.attemptId,
    bootId: r.bootId,
    errorCode: r.errorCode,
    errorDetail: r.errorDetail,
    created: r.created,
    expires: r.expires,
    updated: r.updated,
  };
}

const INVALID_JOB_DETAIL =
  "Запись задания синтеза в хранилище повреждена; проверь предыдущий результат перед повтором.";
const MISSING_HANDLE_DETAIL =
  "Запись завершённого синтеза не содержит audioHandle; проверь предыдущий результат перед повтором.";
const UNAVAILABLE_COMPLETED_ARTIFACT_DETAIL =
  "Аудиоартефакт завершённого синтеза недоступен.";
const UNAVAILABLE_COMPLETED_ARTIFACT_NEXT =
  "Проверь предыдущий результат и не повторяй вызов по этому же taskId. Если нужна повторная генерация, запроси новое авторизованное задание у владельца.";

function unavailableCompletedArtifactFailure() {
  return failure(
    "ARTIFACT_INVALID",
    "синтез не выполнен",
    UNAVAILABLE_COMPLETED_ARTIFACT_DETAIL,
    UNAVAILABLE_COMPLETED_ARTIFACT_NEXT,
  );
}

type SynthesisJobLookup =
  | { readonly state: "missing" }
  | { readonly state: "invalid" }
  | { readonly state: "valid"; readonly job: SynthesisJobRow };

function lookupSynthesisJob(taskId: string): SynthesisJobLookup {
  const ledger = openLedger(dataDir());
  try {
    const raw = ledger.db.prepare("SELECT * FROM synthesis_jobs WHERE taskId = ?").get(taskId);
    if (raw === undefined) return { state: "missing" };
    const job = asSynthesisJobRow(raw);
    return job ? { state: "valid", job } : { state: "invalid" };
  } finally {
    ledger.close();
  }
}

type ClaimJobResult =
  | { readonly kind: "claimed"; readonly attemptId: string; readonly job: SynthesisJobRow }
  | { readonly kind: "completed" | "running" | "failed" | "uncertain"; readonly job: SynthesisJobRow }
  | { readonly kind: "invalid" }
  | { readonly kind: "gone" };

function claimSynthesisJobAttempt(
  taskId: string,
  owner: string,
  attemptId: string,
  nowMs = Date.now(),
): ClaimJobResult {
  const ledger = openLedger(dataDir());
  try {
    ledger.db.exec("BEGIN IMMEDIATE");
    const raw = ledger.db.prepare("SELECT * FROM synthesis_jobs WHERE taskId = ?").get(taskId);
    if (raw === undefined) {
      ledger.db.exec("ROLLBACK");
      return { kind: "gone" };
    }
    const row = asSynthesisJobRow(raw);
    if (!row) {
      ledger.db.exec("ROLLBACK");
      return { kind: "invalid" };
    }
    if (row.owner !== owner || row.expires <= nowMs) {
      ledger.db.exec("ROLLBACK");
      return { kind: "gone" };
    }
    if (row.status === "completed") {
      ledger.db.exec("ROLLBACK");
      return { kind: "completed", job: row };
    }
    if (row.status === "failed") {
      ledger.db.exec("ROLLBACK");
      return { kind: "failed", job: row };
    }
    if (row.status === "uncertain") {
      ledger.db.exec("ROLLBACK");
      return { kind: "uncertain", job: row };
    }
    if (row.status === "running" || row.status === "dispatching") {
      if (isBootIdAlive(row.bootId)) {
        ledger.db.exec("ROLLBACK");
        return { kind: "running", job: row };
      }
      if (row.status === "dispatching") {
        ledger.db.prepare(
          `UPDATE synthesis_jobs
           SET status = 'uncertain', text = NULL, errorCode = 'UNCONFIRMED',
               errorDetail = 'Предыдущая попытка синтеза была прервана после обращения к провайдеру; автоматический повтор запрещён.',
               updated = ?
           WHERE taskId = ? AND status = 'dispatching' AND attemptId = ?`,
        ).run(nowMs, taskId, row.attemptId);
        const updated = asSynthesisJobRow(ledger.db.prepare("SELECT * FROM synthesis_jobs WHERE taskId = ?").get(taskId));
        if (!updated) {
          ledger.db.exec("ROLLBACK");
          return { kind: "gone" };
        }
        ledger.db.exec("COMMIT");
        return { kind: "uncertain", job: updated };
      }
      ledger.db.prepare(
        `UPDATE synthesis_jobs
         SET status = 'failed', text = NULL, errorCode = 'JOB_STOPPED',
             errorDetail = 'Предыдущая попытка синтеза была прервана до обращения к провайдеру.',
             updated = ?
         WHERE taskId = ? AND status = 'running' AND attemptId = ?`,
      ).run(nowMs, taskId, row.attemptId);
      const updated = asSynthesisJobRow(ledger.db.prepare("SELECT * FROM synthesis_jobs WHERE taskId = ?").get(taskId));
      if (!updated) {
        ledger.db.exec("ROLLBACK");
        return { kind: "gone" };
      }
      ledger.db.exec("COMMIT");
      return { kind: "failed", job: updated };
    }
    const res = ledger.db.prepare(
      `UPDATE synthesis_jobs
       SET status = 'running', attemptId = ?, bootId = ?, updated = ?
       WHERE taskId = ? AND owner = ? AND status = 'pending' AND expires > ?`,
    ).run(attemptId, PROCESS_BOOT_ID, nowMs, taskId, owner, nowMs);
    if (res.changes !== 1) {
      ledger.db.exec("ROLLBACK");
      return { kind: "gone" };
    }
    const claimed = asSynthesisJobRow(ledger.db.prepare("SELECT * FROM synthesis_jobs WHERE taskId = ?").get(taskId));
    if (!claimed) {
      ledger.db.exec("ROLLBACK");
      return { kind: "gone" };
    }
    ledger.db.exec("COMMIT");
    return { kind: "claimed", attemptId, job: claimed };
  } catch (err) {
    try { ledger.db.exec("ROLLBACK"); } catch { /* already rolled back */ }
    throw err;
  } finally {
    ledger.close();
  }
}

function markSynthesisJobDispatching(taskId: string, attemptId: string): boolean {
  const ledger = openLedger(dataDir());
  try {
    return (
      ledger.db.prepare(
        "UPDATE synthesis_jobs SET status = 'dispatching', updated = ? WHERE taskId = ? AND status = 'running' AND attemptId = ?",
      ).run(Date.now(), taskId, attemptId).changes === 1
    );
  } finally {
    ledger.close();
  }
}

function completeSynthesisJob(taskId: string, attemptId: string, artifactHandle: string): boolean {
  const ledger = openLedger(dataDir());
  try {
    return (
      ledger.db.prepare(
        `UPDATE synthesis_jobs
         SET text = NULL, artifactHandle = ?, status = 'completed',
             errorCode = NULL, errorDetail = NULL, updated = ?
         WHERE taskId = ? AND status = 'dispatching' AND attemptId = ?`,
      ).run(artifactHandle, Date.now(), taskId, attemptId).changes === 1
    );
  } finally {
    ledger.close();
  }
}

function failSynthesisJob(
  taskId: string,
  attemptId: string,
  errorCode: string,
  errorDetail: string | null = null,
  onlyRunning = false,
): boolean {
  const ledger = openLedger(dataDir());
  try {
    const sql = onlyRunning
      ? `UPDATE synthesis_jobs
         SET text = NULL, status = 'failed', errorCode = ?, errorDetail = ?, updated = ?
         WHERE taskId = ? AND status = 'running' AND attemptId = ?`
      : `UPDATE synthesis_jobs
         SET text = NULL, status = 'failed', errorCode = ?, errorDetail = ?, updated = ?
         WHERE taskId = ? AND status IN ('running', 'dispatching') AND attemptId = ?`;
    return ledger.db.prepare(sql).run(errorCode, errorDetail, Date.now(), taskId, attemptId).changes === 1;
  } finally {
    ledger.close();
  }
}

function markSynthesisJobUncertain(
  taskId: string,
  attemptId: string,
  errorDetail: string | null = null,
): boolean {
  const ledger = openLedger(dataDir());
  try {
    return (
      ledger.db.prepare(
        `UPDATE synthesis_jobs
         SET text = NULL, status = 'uncertain', errorCode = 'UNCONFIRMED', errorDetail = ?, updated = ?
         WHERE taskId = ? AND status = 'dispatching' AND attemptId = ?`,
      ).run(errorDetail, Date.now(), taskId, attemptId).changes === 1
    );
  } finally {
    ledger.close();
  }
}

function reconcileSynthesisJobForOwner(
  job: SynthesisJobRow,
  helperRow: { status?: string; outcome?: unknown; stop?: unknown } | null,
): SynthesisJobRow {
  const now = Date.now();
  const helperTerminated = !helperRow || helperRow.status !== "pending" || helperRow.outcome !== null;
  if (job.status === "pending" && (helperTerminated || helperRow.stop !== null)) {
    const ledger = openLedger(dataDir());
    try {
      ledger.db.prepare(
        `UPDATE synthesis_jobs
         SET text = NULL, status = 'failed', errorCode = 'JOB_STOPPED',
             errorDetail = 'Помощник завершился до запуска синтеза.', updated = ?
         WHERE taskId = ? AND status = 'pending'`,
      ).run(now, job.taskId);
      return asSynthesisJobRow(ledger.db.prepare("SELECT * FROM synthesis_jobs WHERE taskId = ?").get(job.taskId)) ?? job;
    } finally {
      ledger.close();
    }
  }
  if ((job.status === "running" || job.status === "dispatching") && (!isBootIdAlive(job.bootId) || helperTerminated)) {
    const ledger = openLedger(dataDir());
    try {
      if (job.status === "dispatching") {
        ledger.db.prepare(
          `UPDATE synthesis_jobs
           SET text = NULL, status = 'uncertain', errorCode = 'UNCONFIRMED',
               errorDetail = 'Попытка синтеза была прервана после обращения к провайдеру; автоматический повтор запрещён.',
               updated = ?
           WHERE taskId = ? AND status = 'dispatching' AND attemptId = ?`,
        ).run(now, job.taskId, job.attemptId);
      } else {
        ledger.db.prepare(
          `UPDATE synthesis_jobs
           SET text = NULL, status = 'failed', errorCode = 'JOB_STOPPED',
               errorDetail = 'Попытка синтеза была прервана до обращения к провайдеру.',
               updated = ?
           WHERE taskId = ? AND status = 'running' AND attemptId = ?`,
        ).run(now, job.taskId, job.attemptId);
      }
      return asSynthesisJobRow(ledger.db.prepare("SELECT * FROM synthesis_jobs WHERE taskId = ?").get(job.taskId)) ?? job;
    } finally {
      ledger.close();
    }
  }
  return job;
}

/**
 * Host/plugin-side helper synthesis grant issuer: callable ONLY from a verified owner turn.
 * Stores a durable row in `synthesis_grants` that helper synthesis checks on every attempt,
 * fallback, and before artifact storage.
 */
export function authorizeHelperSynthesis(
  ctx: unknown,
  input: {
    readonly taskId: string;
    readonly text: string;
    readonly voice?: string;
    readonly scope?: "internal" | "external";
    readonly cost?: "free" | "paid";
    readonly access?: "private" | "public";
    readonly ttlMs?: number;
  },
): SynthesisGrantRow {
  const origin = ownerTurn(ctx as any);
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(input.taskId)) {
    throw new VoiceFault("INVALID_INPUT", "Недопустимый taskId для разрешения синтеза.");
  }
  const text = String(input.text ?? "").trim();
  if (!text || text.length > 8000) {
    throw new VoiceFault("INVALID_INPUT", "Текст для разрешения синтеза должен быть 1–8000 знаков.");
  }
  const voice = input.voice !== undefined ? resolveVoice(input.voice) : null;
  if (input.voice !== undefined && !voice) {
    throw new VoiceFault("VOICE_INVALID");
  }
  const scope = input.scope ?? "internal";
  const cost = input.cost ?? "free";
  const access = input.access ?? "private";
  const now = Date.now();
  const ttl = Math.max(1000, Math.min(3600_000, input.ttlMs ?? 30 * 60_000));
  const row: SynthesisGrantRow = {
    taskId: input.taskId,
    owner: origin.owner,
    scope,
    cost,
    access,
    textSha256: sha256Hex(text),
    voice,
    created: now,
    expires: now + ttl,
    revoked: 0,
  };
  const ledger = openLedger(dataDir());
  try {
    ledger.db.prepare(
      `INSERT OR REPLACE INTO synthesis_grants(
        taskId, owner, scope, cost, access, textSha256, voice, created, expires, revoked
      ) VALUES(?,?,?,?,?,?,?,?,?,0)`,
    ).run(
      row.taskId, row.owner, row.scope, row.cost, row.access,
      row.textSha256, row.voice, row.created, row.expires,
    );
  } finally {
    ledger.close();
  }
  return row;
}

function readSynthesisGrant(taskId: string): SynthesisGrantRow | undefined {
  const ledger = openLedger(dataDir());
  try {
    return ledger.db.prepare("SELECT * FROM synthesis_grants WHERE taskId = ?").get(taskId) as SynthesisGrantRow | undefined;
  } finally {
    ledger.close();
  }
}

/**
 * Strictly parse structured helper synthesis permissions from trusted `row.may`
 * AND require an exact taskId binding (`iva_tts_net:synthesize:<run.id>`), mandatory `textSha256`,
 * and matching live unrevoked `synthesis_grants` row.
 */
function parseHelperSynthesisGrant(
  may: string,
  expectedTaskId: string,
  ownerId: string,
  requested: Policy,
  text: string,
  voice: string,
): { readonly ok: true; readonly policy: Policy } | { readonly ok: false; readonly reason: string } {
  const trimmed = may.trim();
  if (!trimmed) {
    return { ok: false, reason: "Пустое поле may не разрешает синтез." };
  }
  const tokens = trimmed.split(/[\s;]+/).filter(Boolean);
  const head = tokens[0];
  const headMatch = head ? STRUCTURED_HEAD_RE.exec(head) : null;
  if (!headMatch) {
    return {
      ok: false,
      reason: "Требуется структурированное разрешение iva_tts_net:synthesize:<taskId> в may.",
    };
  }
  if (headMatch[1] !== expectedTaskId) {
    return {
      ok: false,
      reason: "taskId в may не соответствует идентификатору текущего задания helper.",
    };
  }

  const parsed: Record<string, string> = {};
  for (let i = 1; i < tokens.length; i += 1) {
    const token = tokens[i];
    const eq = token.indexOf("=");
    if (eq <= 0 || eq === token.length - 1) {
      return { ok: false, reason: "Неизвестный параметр в may задания синтеза." };
    }
    const key = token.slice(0, eq);
    const val = token.slice(eq + 1);
    if (key in parsed) {
      return { ok: false, reason: "Дублирующийся или конфликтующий параметр в may." };
    }
    if (key === "scope") {
      if (!ALLOWED_SCOPES.has(val)) return { ok: false, reason: "Недопустимое значение scope в may." };
    } else if (key === "cost") {
      if (!ALLOWED_COSTS.has(val)) return { ok: false, reason: "Недопустимое значение cost в may." };
    } else if (key === "access") {
      if (!ALLOWED_ACCESS.has(val)) return { ok: false, reason: "Недопустимое значение access в may." };
    } else if (key === "textSha256") {
      if (!/^[a-f0-9]{64}$/.test(val)) return { ok: false, reason: "Недопустимый textSha256 в may." };
    } else if (key === "voice") {
      if (!isVoice(val)) return { ok: false, reason: "Недопустимый voice в may." };
    } else {
      return { ok: false, reason: "Неразрешённый ключ ограничения в may." };
    }
    parsed[key] = val;
  }

  const textHash = sha256Hex(text);
  if (parsed.textSha256 === undefined || parsed.textSha256 !== textHash) {
    return { ok: false, reason: "Требуется совпадающий textSha256 в разрешении may." };
  }
  if (parsed.voice !== undefined && parsed.voice !== voice) {
    return { ok: false, reason: "Голос не соответствует voice из разрешения may." };
  }

  // Require matching live, unrevoked, unexpired owner-issued synthesis_grants row.
  const grant = readSynthesisGrant(expectedTaskId);
  if (!grant || grant.revoked !== 0 || grant.expires <= Date.now()) {
    return { ok: false, reason: "Отсутствует активное разрешение synthesis_grants от владельца." };
  }
  if (grant.owner !== ownerId) {
    return { ok: false, reason: "Разрешение synthesis_grants принадлежит другому владельцу." };
  }
  if (grant.textSha256 !== textHash) {
    return { ok: false, reason: "Текст не соответствует textSha256 в synthesis_grants." };
  }
  if (grant.voice !== null && grant.voice !== voice) {
    return { ok: false, reason: "Голос не соответствует voice в synthesis_grants." };
  }

  // Intersect trusted helper may dimensions AND owner synthesis_grants row (fail-closed defaults).
  const mayScope = (parsed.scope as Policy["scope"]) ?? "internal";
  const mayCost = (parsed.cost as Policy["cost"]) ?? "free";
  const mayAccess = (parsed.access as Policy["access"]) ?? "private";
  if (mayScope !== grant.scope || mayCost !== grant.cost || mayAccess !== grant.access) {
    return { ok: false, reason: "Параметры may шире или противоречат synthesis_grants владельца." };
  }

  const grantedPolicy: Policy = {
    scope: grant.scope,
    cost: grant.cost,
    access: grant.access,
  };

  for (const key of ["scope", "cost", "access"] as const) {
    if (requested[key] !== undefined && requested[key] !== grantedPolicy[key]) {
      return { ok: false, reason: `Ограничение ${key} противоречит разрешению задания.` };
    }
  }
  return { ok: true, policy: grantedPolicy };
}

export default defineTool({
  description:
    "Синтезирует проверенную голосовую запись Ogg/Opus БЕЗ отправки в Telegram, создания заданий доставки или запроса подтверждения. " +
    "Возвращает непрозрачный audioHandle (НЕ путь к файлу!), encoding, bytes, durationSeconds, provider, serviceName, serverId, serverIdKnown, model, voice и expiresAt. " +
    "Хэндл сам по себе НЕ даёт права на отправку (sendAuthorized: false). " +
    "Для helper требуется структурированное поле may формата iva_tts_net:synthesize:<taskId> с обязательным textSha256 и активной записью synthesis_grants владельца. " +
    "Для постановки фонового синтеза владелец вызывает этот инструмент с background=true — хост сам создаст helper-задание, synthesis_grants и закрытую запись synthesis_jobs (точный текст НЕ попадает в helpers.json). " +
    "Helper и исходный владелец передают taskId для выполнения/получения результата; текст из synthesis_jobs очищается после завершения, ошибки или истечения срока. " +
    "До синтеза запиши все числа в text словами, сохранив знаки, точность, единицы и ведущие нули.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      text: {
        type: "string",
        description: "Текст для озвучки (1–8000 знаков). Все числа должны быть записаны словами.",
      },
      taskId: {
        type: "string",
        description: "Идентификатор фонового задания синтеза (для helper — загрузка точного текста из закрытого хранилища; для исходного владельца — получение готового audioHandle).",
      },
      voice: { type: "string", enum: VOICE_CATALOG.map((v) => v.id) },
      background: { type: "boolean", description: "Поставить фоновый синтез через helper с автоматическим созданием synthesis_grants и synthesis_jobs (только для владельца)" },
      cost: { type: "string", enum: ["free", "paid"], description: "Фильтр стоимости (только по просьбе)" },
      scope: { type: "string", enum: ["internal", "external"], description: "Фильтр провайдера (только по просьбе)" },
      access: { type: "string", enum: ["private", "public"], description: "Фильтр доступа (только по просьбе)" },
    },
  },
  async execute(input, ctx) {
    try {
      const v = input as {
        text?: string;
        taskId?: string;
        voice?: string;
        background?: boolean;
        cost?: Policy["cost"];
        scope?: Policy["scope"];
        access?: Policy["access"];
      };
      const requestedPolicy = restrict(
        { cost: v.cost, scope: v.scope, access: v.access },
        ctx.session?.auth?.current?.attributes ?? {},
      );
      const isHelper = ctx.session?.auth?.current?.attributes?.iva_turn === "helper";

      purgeExpiredSynthesisJobs();

      // Owner retrieval of a background synthesis result by taskId (no auto-send).
      if (!isHelper && v.taskId !== undefined) {
        const origin = ownerTurn(ctx);
        if (!ctx.session?.id || v.text !== undefined || v.background !== undefined) {
          return failure("INVALID_INPUT", "синтез не выполнен");
        }
        if (typeof v.taskId !== "string" || !TASK_ID_RE.test(v.taskId)) {
          return failure("ARTIFACT_INVALID", "синтез не выполнен");
        }
        const jobLookup = lookupSynthesisJob(v.taskId);
        if (jobLookup.state === "invalid") {
          return failure("STORAGE", "состояние фонового синтеза повреждено", INVALID_JOB_DETAIL);
        }
        if (jobLookup.state === "missing") {
          return failure("ARTIFACT_INVALID", "синтез не выполнен");
        }
        let job = jobLookup.job;
        if (
          job.owner !== origin.owner ||
          job.ownerSessionId !== ctx.session.id ||
          job.expires <= Date.now()
        ) {
          return failure("ARTIFACT_INVALID", "синтез не выполнен");
        }
        if (job.status === "pending" || job.status === "running" || job.status === "dispatching") {
          let helperRow: { status?: string; outcome?: unknown; stop?: unknown } | null;
          try {
            helperRow = await readHelperRowWithRetry(job.taskId, {
              signal: ctx.abortSignal,
              maxAttempts: 1,
            });
          } catch (readErr) {
            if (ctx.abortSignal?.aborted) throw readErr;
            return failure(
              "STORAGE",
              "статус задания временно недоступен",
              "Временная ошибка чтения состояния helper; задание не изменено, повтори запрос по taskId позже.",
            );
          }
          job = reconcileSynthesisJobForOwner(job, helperRow);
        }
        if (job.status === "pending") {
          return {
            ok: true,
            queued: true,
            code: "QUEUED",
            job: job.taskId,
            status: "в очереди",
            sendAuthorized: false,
            next: "Фоновый синтез ещё выполняется. Повтори запрос с тем же taskId позже.",
          };
        }
        if (job.status === "running" || job.status === "dispatching") {
          return {
            ok: true,
            queued: true,
            inProgress: true,
            code: "RENDERING",
            job: job.taskId,
            status: "выполняется",
            sendAuthorized: false,
            next: "Фоновый синтез выполняется. Повтори запрос с тем же taskId позже.",
          };
        }
        if (job.status === "uncertain") {
          return failure("UNCONFIRMED", "результат фонового синтеза неизвестен", job.errorDetail ?? undefined);
        }
        if (job.status === "failed") {
          const code = (job.errorCode as Code | null) ?? "SYNTHESIS";
          return failure(code, "фоновый синтез не выполнен", job.errorDetail ?? undefined);
        }
        if (!job.artifactHandle) {
          return failure("STORAGE", "результат фонового синтеза повреждён", MISSING_HANDLE_DETAIL);
        }
        let verified;
        try {
          verified = readAuthorizedArtifact(dataDir(), job.artifactHandle, {
            owner: origin.owner,
            scopeKind: "owner",
            scopeId: ctx.session.id,
          });
        } catch {
          return unavailableCompletedArtifactFailure();
        }
        return {
          ok: true,
          code: "SYNTHESIZED",
          job: job.taskId,
          status: "синтезировано без отправки",
          audioHandle: job.artifactHandle,
          encoding: verified.meta.encoding,
          bytes: verified.meta.bytes,
          durationSeconds: verified.meta.durationSec,
          provider: verified.meta.provider,
          serviceName: verified.meta.serviceName,
          serverId: verified.meta.provider === "silero" ? verified.meta.serverId : null,
          serverIdKnown: verified.meta.provider === "silero" && verified.meta.serverId !== null,
          model: verified.meta.model,
          voice: verified.meta.voice,
          expiresAt: new Date(verified.meta.expires).toISOString(),
          sendAuthorized: false,
          next: "Аудио готово. Для отправки нужно отдельное подтверждение владельца и авторизованный канал доставки (iva_tts_net__speak для чата бота Ивы или telegram_deliver на хосте для Saved Messages).",
        };
      }

      let scope: ArtifactScope;
      let policy: Policy = requestedPolicy;
      let text: string;
      let voice: string;
      let activeJob: SynthesisJobRow | undefined;
      let activeAttemptId: string | undefined;
      let checkJob: ((checkCtx: SynthesisCheckContext) => Promise<Policy>) | undefined;

      if (isHelper) {
        const run = helperTurn(ctx);
        const live = identity();
        if (v.background === true) return failure("SYNTHESIS_SCOPE", "синтез не выполнен");
        if (v.taskId !== undefined && v.taskId !== run.id) {
          return failure("SYNTHESIS_SCOPE", "синтез не выполнен", "taskId не соответствует текущему заданию helper.");
        }
        const row = await readHelperRowWithRetry(run.id, {
          signal: ctx.abortSignal,
          throwIfAlreadyAborted: false,
        });
        if (!row) return failure("JOB_MISSING", "синтез не выполнен");
        if (
          row.id !== run.id ||
          row.chat?.id !== live.owner ||
          row.status !== "pending" ||
          row.stop !== null ||
          row.outcome !== null ||
          row.run?.sessionId !== run.session ||
          !Number.isSafeInteger(row.run?.deadlineAtMs) ||
          row.run.deadlineAtMs <= Date.now()
        ) {
          return failure("JOB_STOPPED", "синтез не выполнен");
        }
        const jobLookup = lookupSynthesisJob(run.id);
        if (jobLookup.state === "invalid") {
          return failure("STORAGE", "состояние задания синтеза повреждено", INVALID_JOB_DETAIL);
        }
        const job = jobLookup.state === "valid" ? jobLookup.job : undefined;
        if (job) {
          if (job.owner !== live.owner || job.expires <= Date.now()) {
            return failure("JOB_STOPPED", "синтез не выполнен");
          }
          if (job.status === "completed") {
            if (!job.artifactHandle) {
              return failure("STORAGE", "результат синтеза повреждён", MISSING_HANDLE_DETAIL);
            }
            try {
              const existingArt = readAuthorizedArtifact(dataDir(), job.artifactHandle, {
                owner: live.owner,
                scopeKind: "owner",
                scopeId: job.ownerSessionId,
              });
              return {
                ok: true,
                replayed: true,
                code: "SYNTHESIZED",
                job: job.taskId,
                status: "синтезировано без отправки",
                audioHandle: job.artifactHandle,
                encoding: existingArt.meta.encoding,
                bytes: existingArt.meta.bytes,
                durationSeconds: existingArt.meta.durationSec,
                provider: existingArt.meta.provider,
                serviceName: existingArt.meta.serviceName,
                serverId: existingArt.meta.provider === "silero" ? existingArt.meta.serverId : null,
                serverIdKnown: existingArt.meta.provider === "silero" && existingArt.meta.serverId !== null,
                model: existingArt.meta.model,
                voice: existingArt.meta.voice,
                expiresAt: new Date(existingArt.meta.expires).toISOString(),
                sendAuthorized: false,
              };
            } catch {
              return unavailableCompletedArtifactFailure();
            }
          }
          if (job.status === "uncertain") {
            return failure("UNCONFIRMED", "результат синтеза неизвестен", job.errorDetail ?? undefined);
          }
          if (job.status === "failed") {
            return failure((job.errorCode as Code | null) ?? "SYNTHESIS", "синтез не выполнен", job.errorDetail ?? undefined);
          }
          if (job.status === "running" || job.status === "dispatching") {
            if (isBootIdAlive(job.bootId)) {
              return {
                ok: false,
                inProgress: true,
                code: "RENDERING",
                job: run.id,
                status: "выполняется",
                sendAuthorized: false,
                next: "Синтез этого задания уже выполняется другой попыткой. Не запускай повторный синтез; дождись завершения.",
              };
            }
          }
        }
        if (v.text === undefined) {
          if (!job || (job.status === "pending" && (typeof job.text !== "string" || !job.text.trim()))) {
            return failure("INVALID_INPUT", "синтез не выполнен", "Исходный текст задания недоступен или истёк.");
          }
          if (job.status === "pending" && typeof job.text === "string" && sha256Hex(job.text) !== job.textSha256) {
            return failure("SYNTHESIS_SCOPE", "синтез не выполнен", "Хеш текста в хранилище не совпадает.");
          }
          text = typeof job.text === "string" ? job.text : "";
          const explicitVoice = v.voice ? resolveVoice(v.voice) : undefined;
          if (v.voice && !explicitVoice) return failure("VOICE_INVALID", "синтез не выполнен");
          voice = explicitVoice ?? job.voice ?? currentVoice();
        } else {
          text = String(v.text).trim();
          if (!text || text.length > 8000) return failure("INVALID_INPUT", "синтез не выполнен");
          if (job && sha256Hex(text) !== job.textSha256) {
            return failure("SYNTHESIS_SCOPE", "синтез не выполнен", "Переданный текст не совпадает с заданием.");
          }
          const resolvedVoice = v.voice ? resolveVoice(v.voice) : currentVoice();
          if (!resolvedVoice) return failure("VOICE_INVALID", "синтез не выполнен");
          voice = resolvedVoice;
        }
        if (job) {
          if (job.status === "pending") {
            const allowed = parseHelperSynthesisGrant(row.may ?? "", run.id, live.owner, requestedPolicy, text, voice);
            if (!allowed.ok) return failure("SYNTHESIS_SCOPE", "синтез не выполнен", allowed.reason);
            policy = allowed.policy;
          }
          const attemptId = randomBytes(16).toString("hex");
          const claimed = claimSynthesisJobAttempt(run.id, live.owner, attemptId);
          if (claimed.kind === "invalid") {
            return failure("STORAGE", "состояние задания синтеза повреждено", INVALID_JOB_DETAIL);
          }
          if (claimed.kind === "completed") {
            if (!claimed.job.artifactHandle) {
              return failure("STORAGE", "результат синтеза повреждён", MISSING_HANDLE_DETAIL);
            }
            try {
              const existingArt = readAuthorizedArtifact(dataDir(), claimed.job.artifactHandle, {
                owner: live.owner,
                scopeKind: "owner",
                scopeId: claimed.job.ownerSessionId,
              });
              return {
                ok: true,
                replayed: true,
                code: "SYNTHESIZED",
                job: claimed.job.taskId,
                status: "синтезировано без отправки",
                audioHandle: claimed.job.artifactHandle,
                encoding: existingArt.meta.encoding,
                bytes: existingArt.meta.bytes,
                durationSeconds: existingArt.meta.durationSec,
                provider: existingArt.meta.provider,
                serviceName: existingArt.meta.serviceName,
                serverId: existingArt.meta.provider === "silero" ? existingArt.meta.serverId : null,
                serverIdKnown: existingArt.meta.provider === "silero" && existingArt.meta.serverId !== null,
                model: existingArt.meta.model,
                voice: existingArt.meta.voice,
                expiresAt: new Date(existingArt.meta.expires).toISOString(),
                sendAuthorized: false,
              };
            } catch {
              return unavailableCompletedArtifactFailure();
            }
          }
          if (claimed.kind === "running") {
            return {
              ok: false,
              inProgress: true,
              code: "RENDERING",
              job: run.id,
              status: "выполняется",
              sendAuthorized: false,
              next: "Синтез этого задания уже выполняется другой попыткой. Не запускай повторный синтез; дождись завершения.",
            };
          }
          if (claimed.kind === "uncertain") {
            return failure("UNCONFIRMED", "результат синтеза неизвестен", claimed.job.errorDetail ?? undefined);
          }
          if (claimed.kind === "failed") {
            return failure((claimed.job.errorCode as Code | null) ?? "SYNTHESIS", "синтез не выполнен", claimed.job.errorDetail ?? undefined);
          }
          if (claimed.kind !== "claimed") {
            return failure("JOB_STOPPED", "синтез не выполнен");
          }
          activeJob = claimed.job;
          activeAttemptId = claimed.attemptId;
          // Use claimed row's authoritative text/voice (never re-trust pre-claim snapshot).
          if (v.text === undefined) {
            if (typeof claimed.job.text !== "string" || !claimed.job.text.trim()) {
              failSynthesisJob(run.id, claimed.attemptId, "INVALID_INPUT", "Исходный текст задания недоступен.", true);
              return failure("INVALID_INPUT", "синтез не выполнен");
            }
            if (sha256Hex(claimed.job.text) !== claimed.job.textSha256) {
              failSynthesisJob(run.id, claimed.attemptId, "SYNTHESIS_SCOPE", "Хеш текста в хранилище не совпадает.", true);
              return failure("SYNTHESIS_SCOPE", "синтез не выполнен");
            }
            text = claimed.job.text;
          }
        } else {
          const allowed = parseHelperSynthesisGrant(row.may ?? "", run.id, live.owner, requestedPolicy, text, voice);
          if (!allowed.ok) return failure("SYNTHESIS_SCOPE", "синтез не выполнен", allowed.reason);
          policy = allowed.policy;
        }
        scope = activeJob
          ? { owner: live.owner, scopeKind: "owner", scopeId: activeJob.ownerSessionId }
          : { owner: live.owner, scopeKind: "helper", scopeId: run.id };
        checkJob = async ({ service }: SynthesisCheckContext): Promise<Policy> => {
          const fresh = await readHelperRowWithRetry(run.id, { signal: ctx.abortSignal });
          if (
            !fresh ||
            fresh.status !== "pending" ||
            fresh.stop !== null ||
            fresh.outcome !== null ||
            fresh.run?.sessionId !== run.session ||
            fresh.run.deadlineAtMs <= Date.now()
          ) {
            throw new VoiceFault("JOB_STOPPED");
          }
          const recheck = parseHelperSynthesisGrant(fresh.may ?? "", run.id, live.owner, requestedPolicy, text, voice);
          if (!recheck.ok) {
            throw new VoiceFault("SYNTHESIS_SCOPE", recheck.reason);
          }
          if (!eligible(service, recheck.policy)) {
            throw new VoiceFault("SYNTHESIS_SCOPE", "Ограничения задания запрещают этот сервер синтеза.");
          }
          return recheck.policy;
        };
      } else {
        const origin = ownerTurn(ctx);
        if (!ctx.session?.id) return failure("INVALID_INPUT", "синтез не выполнен");
        text = String(v.text ?? "").trim();
        if (!text || text.length > 8000) return failure("INVALID_INPUT", "синтез не выполнен");
        const resolvedVoice = v.voice ? resolveVoice(v.voice) : currentVoice();
        if (!resolvedVoice) return failure("VOICE_INVALID", "синтез не выполнен");
        voice = resolvedVoice;
        if (v.background === true) {
          await ports.gate(text);
          ctx.abortSignal?.throwIfAborted();
          const grantScope = requestedPolicy.scope ?? "internal";
          const grantCost = requestedPolicy.cost ?? "free";
          const grantAccess = requestedPolicy.access ?? "private";
          const textSha = sha256Hex(text);
          const jobId = await ports.enqueueSynthesis({
            owner: origin.owner,
            threadId: origin.threadId,
            scope: grantScope,
            cost: grantCost,
            access: grantAccess,
            textSha256: textSha,
            voice,
            onRow: (rowId) => {
              authorizeHelperSynthesis(ctx, {
                taskId: rowId,
                text,
                voice,
                scope: grantScope,
                cost: grantCost,
                access: grantAccess,
              });
              createSynthesisJob({
                taskId: rowId,
                owner: origin.owner,
                ownerSessionId: ctx.session!.id!,
                text,
                textSha256: textSha,
                voice,
              });
            },
          });
          return {
            ok: true,
            queued: true,
            code: "QUEUED",
            job: jobId,
            status: "в очереди",
            voice,
            sendAuthorized: false,
            next: `Фоновый синтез поставлен в очередь. Дождись результата helper и получи audioHandle через iva_tts_net__synthesize { taskId: "${jobId}" }; аудио не отправляется автоматически.`,
          };
        }
        scope = { owner: origin.owner, scopeKind: "owner", scopeId: ctx.session.id };
      }

      let dbDispatching = false;
      let attemptInFlight = false;
      try {
        await ports.gate(text);
        ctx.abortSignal?.throwIfAborted();

        const rendered = await synthesizeAudio(text, voice, policy, {
          signal: ctx.abortSignal,
          check: checkJob,
          onBeforeDispatch: () => {
            if (activeJob && activeAttemptId && !dbDispatching) {
              if (!markSynthesisJobDispatching(activeJob.taskId, activeAttemptId)) {
                throw new VoiceFault("JOB_STOPPED");
              }
              dbDispatching = true;
            }
            attemptInFlight = true;
          },
          onPreDispatchFailure: () => {
            attemptInFlight = false;
          },
        });

        ctx.abortSignal?.throwIfAborted();

        let artifact;
        try {
          artifact = storeArtifact(dataDir(), scope, {
            audio: rendered.audio,
            text,
            durationSeconds: rendered.durationSeconds,
            encoding: rendered.encoding,
            provider: rendered.source.provider,
            serviceName: rendered.source.serviceName,
            serverId: rendered.source.serverId,
            model: rendered.source.model,
            voice: rendered.source.voice,
          });
        } catch (storeErr) {
          if (activeJob && activeAttemptId) {
            failSynthesisJob(
              activeJob.taskId,
              activeAttemptId,
              "STORAGE",
              "Не удалось сохранить аудиоартефакт.",
            );
          }
          return explain(storeErr, "STORAGE", "синтез не выполнен");
        }

        if (activeJob && activeAttemptId) {
          let committed = false;
          try {
            committed = completeSynthesisJob(activeJob.taskId, activeAttemptId, artifact.audioHandle);
          } catch {
            committed = false;
          }
          if (!committed) {
            deleteArtifact(dataDir(), artifact.audioHandle);
            try {
              failSynthesisJob(activeJob.taskId, activeAttemptId, "STORAGE", "Не удалось зафиксировать результат синтеза.");
            } catch { /* best effort */ }
            return failure("STORAGE", "синтез не выполнен");
          }
        }

        return {
          ok: true,
          code: "SYNTHESIZED",
          ...(activeJob ? { job: activeJob.taskId } : {}),
          status: "синтезировано без отправки",
          ...artifact,
          next: "Аудио готово. Для отправки нужно отдельное подтверждение владельца и авторизованный канал доставки (iva_tts_net__speak для чата бота Ивы или telegram_deliver на хосте для Saved Messages).",
        };
      } catch (err) {
        const exp = explain(err, "SYNTHESIS", "синтез не выполнен");
        if (activeJob && activeAttemptId) {
          try {
            if (dbDispatching && ((attemptInFlight && ctx.abortSignal?.aborted) || exp.code === "UNCONFIRMED")) {
              const detail =
                err instanceof VoiceFault && err.detail
                  ? err.detail
                  : ctx.abortSignal?.aborted
                    ? "Запрос был отменён после обращения к провайдеру; автоматический повтор запрещён."
                    : "Запрос мог быть принят провайдером, но подтверждённый ответ не получен; автоматический повтор запрещён.";
              markSynthesisJobUncertain(activeJob.taskId, activeAttemptId, detail);
              return failure("UNCONFIRMED", "результат синтеза неизвестен", detail);
            }
            failSynthesisJob(activeJob.taskId, activeAttemptId, exp.code, null, !dbDispatching);
          } catch { /* preserve original error */ }
        }
        return exp;
      }
    } catch (error) {
      return explain(error, "SYNTHESIS", "синтез не выполнен");
    }
  },
});
