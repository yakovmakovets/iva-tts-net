/**
 * Private, owner- and scope-bound audio artifact store for independent synthesis (`iva_tts_net__synthesize`).
 *
 * - Opaque handle: `syn_<32 lowercase hex chars>` (NEVER a filesystem path).
 * - Storage: `<pluginDataDir>/artifacts/<handle>.ogg` inside a real `0700` UID-owned directory
 *   (symlinks refused), file mode `0600`, metadata tracked in `delivery.sqlite` (`artifacts` table).
 * - Lifecycle: cleaned up on failure, cancellation, expiry, and restart (`bootId` mismatch / orphan sweep)
 *   via `startArtifactLifecycle()`, removing ONLY owned artifact/temp files while preserving unrelated
 *   files, directories, and active in-process writes.
 * - Security: holding an audio handle grants NO right to send (`sendAuthorized: false`).
 *   Every read requires explicit `owner`, `scopeKind`, and `scopeId` (or an explicit trusted owner transfer),
 *   uses descriptor-based `O_NOFOLLOW` bounded reads, and re-verifies SHA-256 and strict Ogg/Opus structure.
 */
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { VoiceFault } from "./diagnostics.ts";
import { openLedger } from "./ledger.ts";
import { isValidOggOpus, MAX_VOICE_BYTES } from "./voice.ts";

export const ARTIFACT_HANDLE_RE = /^syn_[a-f0-9]{32}$/;
export const ARTIFACT_TTL_MS = 30 * 60 * 1000;
export const MAX_ARTIFACT_BYTES = MAX_VOICE_BYTES;
export const PROCESS_BOOT_ID = `${process.pid}-${Date.now()}-${randomBytes(8).toString("hex")}`;
const OWNED_ARTIFACT_FILE_RE = /^(syn_[a-f0-9]{32})\.ogg$/;
const OWNED_TEMP_FILE_RE = /^\.(syn_[a-f0-9]{32})\.(\d+)\.tmp$/;
const SWEEP_INTERVAL_MS = 5 * 60 * 1000;
const ORPHAN_GRACE_MS = 15_000;

function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function extractBootPid(bootId: string): number | null {
  const match = /^(\d+)-/.exec(bootId);
  if (!match) return null;
  const pid = Number(match[1]);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

export function isBootIdAlive(bootId: string | null | undefined): boolean {
  if (!bootId) return false;
  if (bootId === PROCESS_BOOT_ID) return true;
  const pid = extractBootPid(bootId);
  return pid !== null && isProcessAlive(pid);
}

const activeArtifactWrites = new Set<string>();
let lifecycleTimer: NodeJS.Timeout | null = null;
let lifecycleDir: string | null = null;

export interface ArtifactScope {
  readonly owner: string;
  readonly scopeKind: "owner" | "helper";
  readonly scopeId: string;
}

export interface StoredArtifact {
  readonly handle: string;
  readonly owner: string;
  readonly scopeKind: "owner" | "helper";
  readonly scopeId: string;
  readonly sha256: string;
  readonly textSha256: string;
  readonly bytes: number;
  readonly durationSec: number | null;
  readonly encoding: string;
  readonly provider: "silero" | "openrouter";
  readonly serviceName: string;
  readonly serverId: string | null;
  readonly model: string;
  readonly voice: string;
  readonly bootId: string;
  readonly created: number;
  readonly expires: number;
  readonly revoked: number;
}

export function sha256Hex(input: string | Buffer): string {
  return createHash("sha256").update(input).digest("hex");
}

function artifactsDir(pluginDataDir: string): string {
  return join(pluginDataDir, "artifacts");
}

function ensurePrivateDir(dir: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const info = lstatSync(dir);
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new VoiceFault("ARTIFACT_INVALID", "Каталог артефактов не должен быть символической ссылкой.");
  }
  const uid = process.getuid?.();
  if (uid !== undefined && info.uid !== uid) {
    throw new VoiceFault("ARTIFACT_INVALID", "Каталог артефактов принадлежит другому пользователю.");
  }
  if ((info.mode & 0o077) !== 0) {
    throw new VoiceFault("ARTIFACT_INVALID", "Каталог артефактов должен иметь приватные права (0700).");
  }
  return realpathSync(dir);
}

function safeUnlink(filePath: string): void {
  try {
    unlinkSync(filePath);
  } catch {
    // Already removed.
  }
}

/** Remove expired, revoked, previous-boot, and orphaned owned artifact/temp files only. */
export function sweepArtifacts(
  pluginDataDir: string,
  options: { readonly includePreviousBoots?: boolean; readonly nowMs?: number } = {},
): number {
  const nowMs = options.nowMs ?? Date.now();
  const dir = artifactsDir(pluginDataDir);
  const ledger = openLedger(pluginDataDir);
  let removed = 0;
  try {
    const candidates = options.includePreviousBoots
      ? (ledger.db.prepare(
          "SELECT handle, bootId, expires, revoked FROM artifacts WHERE expires <= ? OR revoked != 0 OR bootId != ?",
        ).all(nowMs, PROCESS_BOOT_ID) as { handle: string; bootId: string; expires: number; revoked: number }[])
      : (ledger.db.prepare(
          "SELECT handle, bootId, expires, revoked FROM artifacts WHERE expires <= ? OR revoked != 0",
        ).all(nowMs) as { handle: string; bootId: string; expires: number; revoked: number }[]);

    for (const row of candidates) {
      const expiredOrRevoked = row.expires <= nowMs || row.revoked !== 0;
      if (!expiredOrRevoked && row.bootId !== PROCESS_BOOT_ID) {
        const ownerPid = extractBootPid(row.bootId);
        // Protect live unexpired artifacts created by another overlapping process.
        if (ownerPid !== null && isProcessAlive(ownerPid)) continue;
      }
      if (ARTIFACT_HANDLE_RE.test(row.handle)) {
        const target = join(dir, `${row.handle}.ogg`);
        if (!activeArtifactWrites.has(target)) {
          safeUnlink(target);
          ledger.db.prepare("DELETE FROM artifacts WHERE handle = ?").run(row.handle);
          removed += 1;
        }
      } else {
        ledger.db.prepare("DELETE FROM artifacts WHERE handle = ?").run(row.handle);
        removed += 1;
      }
    }

    let realDir: string;
    let entries;
    try {
      const info = lstatSync(dir);
      if (!info.isDirectory() || info.isSymbolicLink()) return removed;
      realDir = realpathSync(dir);
      entries = readdirSync(realDir, { withFileTypes: true });
    } catch {
      return removed;
    }
    const valid = new Set(
      (ledger.db.prepare("SELECT handle FROM artifacts").all() as { handle: string }[]).map((r) => r.handle),
    );
    for (const entry of entries) {
      const artMatch = OWNED_ARTIFACT_FILE_RE.exec(entry.name);
      const tmpMatch = OWNED_TEMP_FILE_RE.exec(entry.name);
      if (!artMatch && !tmpMatch) continue;
      if (artMatch && valid.has(artMatch[1])) continue;
      const target = join(realDir, entry.name);
      if (activeArtifactWrites.has(target)) continue;
      if (tmpMatch) {
        const handle = tmpMatch[1];
        const tmpPid = Number(tmpMatch[2]);
        if (activeArtifactWrites.has(join(realDir, `${handle}.ogg`))) continue;
        if (Number.isSafeInteger(tmpPid) && tmpPid > 0 && isProcessAlive(tmpPid)) continue;
      }
      try {
        const info = lstatSync(target);
        if (!info.isFile() || info.isSymbolicLink()) continue;
        if (artMatch && nowMs - info.mtimeMs < ORPHAN_GRACE_MS) continue;
        unlinkSync(target);
        removed += 1;
      } catch {
        // Ignore entries disappearing concurrently during sweep.
      }
    }
  } finally {
    try {
      ledger.db.prepare("UPDATE synthesis_jobs SET text = NULL WHERE expires <= ?").run(nowMs);
      ledger.db.prepare("DELETE FROM synthesis_jobs WHERE expires <= ?").run(nowMs);
      ledger.db.prepare("DELETE FROM synthesis_grants WHERE expires <= ?").run(nowMs);
    } catch {
      // Non-fatal cleanup of expired synthesis job records.
    }
    ledger.close();
  }
  return removed;
}

/** Start idempotent startup previous-boot sweep + periodic expiry sweep (skipped in health probes). */
export function startArtifactLifecycle(pluginDataDir: string): void {
  if (process.env.IVA_HEALTH_PROBE) return;
  if (lifecycleDir === pluginDataDir && lifecycleTimer !== null) return;
  lifecycleDir = pluginDataDir;
  try {
    sweepArtifacts(pluginDataDir, { includePreviousBoots: true });
  } catch {
    // Non-fatal startup sweep.
  }
  if (lifecycleTimer) clearInterval(lifecycleTimer);
  lifecycleTimer = setInterval(() => {
    try {
      sweepArtifacts(pluginDataDir);
    } catch {
      // Never crash the process from a periodic sweep error.
    }
  }, SWEEP_INTERVAL_MS);
  lifecycleTimer.unref?.();
}

export function storeArtifact(
  pluginDataDir: string,
  scope: ArtifactScope,
  input: {
    readonly audio: Buffer;
    readonly text: string;
    readonly durationSeconds: number | null;
    readonly encoding: string;
    readonly provider: "silero" | "openrouter";
    readonly serviceName: string;
    readonly serverId: string | null;
    readonly model: string;
    readonly voice: string;
    readonly ttlMs?: number;
    readonly nowMs?: number;
  },
): {
  readonly audioHandle: string;
  readonly encoding: string;
  readonly bytes: number;
  readonly durationSeconds: number | null;
  readonly provider: "silero" | "openrouter";
  readonly serviceName: string;
  readonly serverId: string | null;
  readonly serverIdKnown: boolean;
  readonly model: string;
  readonly voice: string;
  readonly expiresAt: string;
  readonly sendAuthorized: false;
} {
  if (!isValidOggOpus(input.audio)) {
    throw new VoiceFault("SYNTHESIS", "Получено некорректное аудио Ogg/Opus.");
  }
  sweepArtifacts(pluginDataDir, { nowMs: input.nowMs });
  const dir = ensurePrivateDir(artifactsDir(pluginDataDir));
  const handle = `syn_${randomBytes(16).toString("hex")}`;
  const filePath = join(dir, `${handle}.ogg`);
  const tmpPath = join(dir, `.${handle}.${process.pid}.tmp`);
  const now = input.nowMs ?? Date.now();
  const ttl = Math.max(1000, Math.min(ARTIFACT_TTL_MS, input.ttlMs ?? ARTIFACT_TTL_MS));
  const expires = now + ttl;
  const sha = sha256Hex(input.audio);
  const textSha = sha256Hex(input.text);
  const serverId = input.provider === "silero" ? input.serverId : null;

  activeArtifactWrites.add(tmpPath);
  activeArtifactWrites.add(filePath);
  const ledger = openLedger(pluginDataDir);
  try {
    writeFileSync(tmpPath, input.audio, { mode: 0o600, flag: "wx" });
    renameSync(tmpPath, filePath);
    ledger.db.prepare(
      `INSERT INTO artifacts(
        handle, owner, scopeKind, scopeId, sha256, textSha256, bytes, durationSec,
        encoding, provider, serviceName, serverId, model, voice, bootId, created, expires, revoked
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0)`,
    ).run(
      handle, scope.owner, scope.scopeKind, scope.scopeId, sha, textSha,
      input.audio.byteLength, input.durationSeconds, input.encoding, input.provider,
      input.serviceName, serverId, input.model, input.voice, PROCESS_BOOT_ID, now, expires,
    );
  } catch (error) {
    safeUnlink(tmpPath);
    safeUnlink(filePath);
    throw error;
  } finally {
    activeArtifactWrites.delete(tmpPath);
    activeArtifactWrites.delete(filePath);
    ledger.close();
  }

  return {
    audioHandle: handle,
    encoding: input.encoding,
    bytes: input.audio.byteLength,
    durationSeconds: input.durationSeconds,
    provider: input.provider,
    serviceName: input.serviceName,
    serverId,
    serverIdKnown: serverId !== null,
    model: input.model,
    voice: input.voice,
    expiresAt: new Date(expires).toISOString(),
    sendAuthorized: false,
  };
}

export function deleteArtifact(pluginDataDir: string, handle: string): boolean {
  if (!ARTIFACT_HANDLE_RE.test(handle)) return false;
  safeUnlink(join(artifactsDir(pluginDataDir), `${handle}.ogg`));
  const ledger = openLedger(pluginDataDir);
  try {
    return ledger.db.prepare("DELETE FROM artifacts WHERE handle = ?").run(handle).changes === 1;
  } finally {
    ledger.close();
  }
}

export interface ReadArtifactExpectation {
  readonly owner: string;
  readonly scopeKind: "owner" | "helper";
  readonly scopeId: string;
  readonly expectedText?: string;
  readonly expectedVoice?: string;
  readonly expectedSha256?: string;
  readonly trustedTransferFrom?: {
    readonly scopeKind: "owner";
    readonly scopeId: string;
  };
  readonly nowMs?: number;
}

/**
 * Validate handle, ownership, mandatory job/session scope (or explicit trusted owner transfer),
 * expiry, revocation, optional expected text/voice/SHA-256, and descriptor-based `O_NOFOLLOW`
 * read with strict Ogg/Opus validation.
 */
export function readAuthorizedArtifact(
  pluginDataDir: string,
  handle: string,
  expected: ReadArtifactExpectation,
): { readonly audio: Buffer; readonly meta: StoredArtifact } {
  if (!ARTIFACT_HANDLE_RE.test(handle)) {
    throw new VoiceFault("ARTIFACT_INVALID");
  }
  if (!expected.owner || !expected.scopeKind || !expected.scopeId) {
    throw new VoiceFault("ARTIFACT_INVALID");
  }
  const nowMs = expected.nowMs ?? Date.now();
  const ledger = openLedger(pluginDataDir);
  let row: StoredArtifact | undefined;
  try {
    row = ledger.db.prepare("SELECT * FROM artifacts WHERE handle = ?").get(handle) as StoredArtifact | undefined;
  } finally {
    ledger.close();
  }
  const ownerPid = row ? extractBootPid(row.bootId) : null;
  const fromLiveOwnerProcess =
    row !== undefined && (row.bootId === PROCESS_BOOT_ID || (ownerPid !== null && isProcessAlive(ownerPid)));
  if (!row || row.revoked !== 0 || row.expires <= nowMs || !fromLiveOwnerProcess) {
    if (row) deleteArtifact(pluginDataDir, handle);
    throw new VoiceFault("ARTIFACT_INVALID");
  }
  if (row.owner !== expected.owner) {
    throw new VoiceFault("ARTIFACT_INVALID");
  }
  const matchesDirectScope = row.scopeKind === expected.scopeKind && row.scopeId === expected.scopeId;
  const matchesTrustedTransfer =
    expected.trustedTransferFrom !== undefined &&
    row.scopeKind === expected.trustedTransferFrom.scopeKind &&
    row.scopeId === expected.trustedTransferFrom.scopeId;
  if (!matchesDirectScope && !matchesTrustedTransfer) {
    throw new VoiceFault("ARTIFACT_INVALID");
  }
  if (expected.expectedText !== undefined && row.textSha256 !== sha256Hex(expected.expectedText)) {
    throw new VoiceFault("ARTIFACT_INVALID");
  }
  if (expected.expectedVoice !== undefined && row.voice !== expected.expectedVoice) {
    throw new VoiceFault("ARTIFACT_INVALID");
  }
  if (expected.expectedSha256 !== undefined && row.sha256 !== expected.expectedSha256) {
    throw new VoiceFault("ARTIFACT_INVALID");
  }

  const realDir = ensurePrivateDir(artifactsDir(pluginDataDir));
  const candidate = join(realDir, `${handle}.ogg`);
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = openSync(candidate, flags);
  } catch {
    deleteArtifact(pluginDataDir, handle);
    throw new VoiceFault("ARTIFACT_INVALID");
  }
  let audio: Buffer;
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1 || info.size !== row.bytes || info.size <= 0 || info.size > MAX_ARTIFACT_BYTES) {
      throw new VoiceFault("ARTIFACT_INVALID");
    }
    const uid = process.getuid?.();
    if (uid !== undefined && info.uid !== uid) {
      throw new VoiceFault("ARTIFACT_INVALID");
    }
    const realCandidate = realpathSync(candidate);
    if (realCandidate !== candidate) {
      throw new VoiceFault("ARTIFACT_INVALID");
    }
    audio = readFileSync(fd);
  } finally {
    closeSync(fd);
  }
  if (
    audio.byteLength !== row.bytes ||
    sha256Hex(audio) !== row.sha256 ||
    !isValidOggOpus(audio)
  ) {
    deleteArtifact(pluginDataDir, handle);
    throw new VoiceFault("ARTIFACT_INVALID");
  }
  return { audio, meta: row };
}

/**
 * Bounded handoff for host-side authorized delivery: verifies the opaque artifact handle
 * and copies the validated Ogg/Opus bytes into a caller-owned private directory (0700)
 * as a 0600 file, returning a `cleanup()` callback. Never exposes internal artifact paths.
 */
export function stageArtifactForHostDelivery(
  pluginDataDir: string,
  handle: string,
  expected: ReadArtifactExpectation,
  targetPrivateDir: string,
): {
  readonly filePath: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly meta: StoredArtifact;
  cleanup(): void;
} {
  const { audio, meta } = readAuthorizedArtifact(pluginDataDir, handle, expected);
  const targetDir = ensurePrivateDir(targetPrivateDir);
  const filePath = join(targetDir, `handoff-${randomBytes(16).toString("hex")}.ogg`);
  writeFileSync(filePath, audio, { mode: 0o600, flag: "wx" });
  let cleaned = false;
  return {
    filePath,
    bytes: audio.byteLength,
    sha256: meta.sha256,
    meta,
    cleanup() {
      if (cleaned) return;
      cleaned = true;
      safeUnlink(filePath);
    },
  };
}
