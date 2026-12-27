import { labels } from "./policy.ts";
import { VOICE_CATALOG } from "./catalog.ts";
import { readFileSync } from "node:fs";
import { request } from "node:https";
import { dirname, resolve } from "node:path";

export const MAX_SILERO_REQUEST_BYTES = 64 * 1024;
export const MAX_SILERO_AUDIO_BYTES = 12 * 1024 * 1024;
export const DEFINITE_REJECTION_HTTP_STATUSES = new Set([
  400, 401, 402, 403, 404, 405, 411, 413, 415, 422, 429,
]);

export function isDefiniteRejectionHttpStatus(status: number | undefined): boolean {
  return status !== undefined && DEFINITE_REJECTION_HTTP_STATUSES.has(status);
}

function matchesSileroUnready503Headers(
  headers: Record<string, string | string[] | undefined>,
  serverId: string | null,
): boolean {
  return (
    serverId !== null &&
    headers["content-length"] === "0" &&
    headers["cache-control"] === "no-store" &&
    headers["x-content-type-options"] === "nosniff" &&
    typeof headers["content-type"] === "string" &&
    headers["content-type"].split(";")[0]?.trim().toLowerCase() === "text/plain"
  );
}

export type Service = {
  type: "silero"; access?: string; scope?: string; cost?: string;
  name: string;
  url: string;
  login: string;
  tokenFile: string;
  caFile?: string;
  timeoutMs: number;
};

export function loadRouting(file: string) {
  const config = JSON.parse(readFileSync(file, "utf8"));
  if (!Array.isArray(config?.services) || !config.services.length) throw Error("Пустой список озвучки");
  const names = new Set<string>();
  type Entry = Service | { type: "openrouter"; model?: string; access?: string; scope?: string; cost?: string; name: string; timeoutMs: number };
  const services: Entry[] = config.services.map((s: Entry): Entry => {
    const tags = labels(s);
    if (s.type === "openrouter") {
      const timeoutMs = s.timeoutMs ?? 120000;
      if (typeof s.name !== "string" || !s.name.trim() || s.name.length > 64 ||
          /[\x00-\x1f\[\]]/.test(s.name) || names.has(s.name) ||
          !Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 1800000)
        throw Error("Ошибка конфигурации OpenRouter");
      if (s.model !== undefined && !VOICE_CATALOG.some(v => v.engine === "cloud" && v.model === s.model))
        throw Error("Неизвестная модель OpenRouter");
      names.add(s.name);
      return { ...tags, type: "openrouter", model: s.model, name: s.name, timeoutMs };
    }
    if (s.type !== undefined && s.type !== "silero") throw Error("Неизвестный тип озвучки");
    const url = new URL(s.url);
    const timeoutMs = s.timeoutMs ?? 60000;
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash ||
        typeof s.name !== "string" || !s.name.trim() || s.name.length > 64 ||
        /[\x00-\x1f\[\]]/.test(s.name) || names.has(s.name) ||
        typeof s.login !== "string" || !/^[\w.-]{1,64}$/.test(s.login) ||
        !Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 1800000 ||
        !s.tokenFile || typeof s.tokenFile !== "string") throw Error("Ошибка конфигурации Silero");
    names.add(s.name);
    return {
      ...tags, type: "silero", name: s.name, url: url.href, login: s.login, timeoutMs,
      tokenFile: resolve(dirname(file), s.tokenFile),
      caFile: s.caFile ? resolve(dirname(file), s.caFile) : undefined,
    };
  });
  return { services };
}

export class SileroResponseError extends Error {
  serverId: string | null;
  constructor(message: string, serverId: string | null) {
    super(message);
    this.serverId = serverId;
  }
}

export class ProviderUncertainError extends Error {
  serverId: string | null;
  override cause?: unknown;
  constructor(message: string, serverId: string | null = null, cause?: unknown) {
    super(message);
    this.name = "ProviderUncertainError";
    this.serverId = serverId;
    if (cause !== undefined) this.cause = cause;
  }
}

export class ProviderAcceptedOutputError extends SileroResponseError {
  override cause?: unknown;
  constructor(message: string, serverId: string | null = null, cause?: unknown) {
    super(message, serverId);
    this.name = "ProviderAcceptedOutputError";
    if (cause !== undefined) this.cause = cause;
  }
}

function parseServerId(raw: unknown): string | null {
  return typeof raw === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(raw) ? raw : null;
}

function readToken(service: Service): string {
  const token = readFileSync(service.tokenFile, "utf8").trim();
  if (!/^[\w-]{32,256}$/.test(token)) throw Error("Invalid token");
  return token;
}

export async function checkHealth(service: Service, signal?: AbortSignal): Promise<{
  ok: boolean;
  ready: boolean;
  statusCode: number;
  serverId: string | null;
  serverIdKnown: boolean;
  unreadyConfirmed: boolean;
  elapsedMs: number;
}> {
  const token = readToken(service);
  const healthUrl = new URL("/health", service.url);
  const timeout = AbortSignal.timeout(Math.min(service.timeoutMs, 10_000));
  const abort = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const started = performance.now();
  return new Promise((resolveHealth, reject) => {
    const req = request(healthUrl, {
      method: "GET", signal: abort, agent: false,
      ca: service.caFile ? readFileSync(service.caFile) : undefined,
      rejectUnauthorized: true, minVersion: "TLSv1.2",
      headers: {
        "x-silero-user": service.login, authorization: "Bearer " + token,
      },
    }, (res) => {
      res.resume();
      const serverId = parseServerId(res.headers["x-silero-server-id"]);
      const statusCode = res.statusCode ?? 0;
      const ready = statusCode === 204;
      const unreadyConfirmed = statusCode === 503 && matchesSileroUnready503Headers(res.headers, serverId);
      resolveHealth({
        ok: ready,
        ready,
        statusCode,
        serverId,
        serverIdKnown: serverId !== null,
        unreadyConfirmed,
        elapsedMs: Math.round(performance.now() - started),
      });
    });
    const timer = setTimeout(() => req.destroy(Error("Silero connect timeout")), 3500);
    req.once("socket", (sock) => sock.once("secureConnect", () => clearTimeout(timer)));
    req.once("close", () => clearTimeout(timer));
    req.on("error", reject);
    req.end();
  });
}

export async function synthesize(service: Service, speaker: string, text: string, signal?: AbortSignal) {
  const token = readToken(service);
  const body = Buffer.from(JSON.stringify({ speaker, text }));
  if (body.length > MAX_SILERO_REQUEST_BYTES) throw new SileroResponseError("HTTP 413", null);
  const timeout = AbortSignal.timeout(service.timeoutMs);
  const abort = signal ? AbortSignal.any([signal, timeout]) : timeout;
  // No redirect following or connection reuse between identities.
  return new Promise<{ audio: Buffer; serverId: string | null; serverIdKnown: boolean }>((resolveAudio, reject) => {
    let connected = false;
    let settled = false;
    const finishOk = (value: { audio: Buffer; serverId: string | null; serverIdKnown: boolean }) => {
      if (settled) return;
      settled = true;
      resolveAudio(value);
    };
    const finishErr = (err: unknown) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const req = request(service.url, {
      method: "POST", signal: abort, agent: false,
      ca: service.caFile ? readFileSync(service.caFile) : undefined,
      rejectUnauthorized: true, minVersion: "TLSv1.2",
      headers: {
        "content-type": "application/json", "content-length": body.length,
        "x-silero-user": service.login, authorization: "Bearer " + token,
      },
    }, (res) => {
      const serverId = parseServerId(res.headers["x-silero-server-id"]);
      const chunks: Buffer[] = [];
      let bytes = 0;
      res.on("error", (err) => finishErr(new ProviderUncertainError("Silero response stream error", serverId, err)));
      const invalid = () => {
        finishErr(new ProviderAcceptedOutputError("Invalid Silero response", serverId));
        res.destroy();
      };
      if (res.statusCode !== 200) {
        if (isDefiniteRejectionHttpStatus(res.statusCode)) {
          finishErr(new SileroResponseError("HTTP " + res.statusCode, serverId));
        } else {
          finishErr(new ProviderUncertainError("HTTP " + res.statusCode, serverId));
        }
        res.destroy();
        return;
      }
      const mediaType = res.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
      if (mediaType !== "audio/ogg") {
        return invalid();
      }
      res.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > MAX_SILERO_AUDIO_BYTES) return invalid();
        chunks.push(chunk);
      });
      res.on("close", () => {
        if (!settled && !res.complete && res.statusCode === 200) {
          finishErr(new ProviderUncertainError("Silero response closed prematurely", serverId));
        }
      });
      res.on("end", () => {
        if (!res.complete) {
          finishErr(new ProviderUncertainError("Silero response incomplete", serverId));
          return;
        }
        const data = Buffer.concat(chunks);
        if (data.byteLength < 47 || data.toString("ascii", 0, 4) !== "OggS" ||
            !data.subarray(0, 200).includes("OpusHead") || !data.includes("OpusTags")) return invalid();
        finishOk({ audio: data, serverId, serverIdKnown: serverId !== null });
      });
    });
    const wasDispatched = () => connected;
    const timer = setTimeout(() => req.destroy(Error("Silero connect timeout")), 3500);
    req.once("socket", (sock) => sock.once("secureConnect", () => {
      connected = true;
      clearTimeout(timer);
    }));
    req.once("close", () => clearTimeout(timer));
    req.on("error", (err) => {
      if (wasDispatched()) {
        finishErr(new ProviderUncertainError("Silero response uncertain", null, err));
      } else {
        finishErr(err);
      }
    });
    req.end(body);
  });
}
