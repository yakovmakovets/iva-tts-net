import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import {
  ARTIFACT_HANDLE_RE,
  deleteArtifact,
  readAuthorizedArtifact,
  sha256Hex,
  stageArtifactForHostDelivery,
  storeArtifact,
  sweepArtifacts,
} from "../sh.iva/extension/lib/artifacts.ts";
import { checkHealth } from "../sh.iva/extension/lib/silero.ts";
import { loadRouting } from "../sh.iva/extension/lib/silero.ts";
import { opusDurationSeconds, synthesizeAudio } from "../sh.iva/extension/lib/voice.ts";

function makeRealOggOpus(seconds = 1): Buffer {
  return execFileSync(
    "ffmpeg",
    [
      "-nostdin", "-v", "error", "-f", "lavfi",
      "-i", `sine=frequency=440:duration=${seconds}`,
      "-c:a", "libopus", "-b:a", "24k", "-ar", "48000", "-ac", "1",
      "-f", "ogg", "pipe:1",
    ],
    { maxBuffer: 4 * 1024 * 1024 },
  );
}

async function runAsyncNodeScript(
  code: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs = 15_000,
): Promise<string> {
  return await new Promise<string>((resolveOut, rejectOut) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", code], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      rejectOut(new Error(`child script timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectOut(err);
    });
    child.on("close", (codeOut, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const out = Buffer.concat(stdout).toString("utf8").trim();
      const err = Buffer.concat(stderr).toString("utf8").trim();
      if (codeOut !== 0) {
        rejectOut(new Error(`child exited with code=${codeOut} signal=${signal}: ${err}`));
        return;
      }
      resolveOut(out);
    });
  });
}

function makeTlsFixture(dir: string) {
  const cert = join(dir, "server.crt");
  const key = join(dir, "server.key");
  execFileSync(
    "openssl",
    [
      "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
      "-nodes", "-days", "1", "-subj", "/CN=localhost",
      "-addext", "subjectAltName=IP:127.0.0.1,DNS:localhost",
      "-keyout", key, "-out", cert,
    ],
    { stdio: "ignore" },
  );
  const token = "S".repeat(48);
  writeFileSync(join(dir, "token"), token, { mode: 0o600 });
  return { cert, key, token };
}

test("independent synthesis against real silero-https-server api.mjs, health check, routing, and private artifacts", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "iva-tts-synth-"));
  const prevEnv = { ...process.env };
  const prevFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = prevFetch;
    process.env = prevEnv;
    rmSync(dir, { recursive: true, force: true });
  });

  process.env.ASSISTANT_DATA_DIR = dir;
  process.env.TELEGRAM_ALLOWED_USER_IDS = "1001";
  process.env.TELEGRAM_BOT_TOKEN = "9900:mock-token";
  delete process.env.OPENROUTER_API_KEY;
  const configPath = (process.env.IVA_TTS_NET_CONFIG = join(dir, "services.json"));

  const realAudio = makeRealOggOpus(1);
  const dur = opusDurationSeconds(realAudio);
  assert.ok(dur !== null && dur >= 0.9 && dur <= 1.2, `unexpected duration: ${dur}`);
  assert.equal(opusDurationSeconds(Buffer.from("not-ogg")), null);

  // Import sibling read-only silero-https-server/server/api.mjs portably when present,
  // or fall back to an in-test contract-compatible HTTPS fixture on standalone checkouts.
  type VoiceServerOpts = {
    cert: Buffer;
    key: Buffer;
    login: string;
    token: string;
    serverId: string;
    worker: { readonly ready: boolean; run(input: { speaker: string; text: string }): Promise<Buffer> };
  };
  const sileroApiPath = process.env.SILERO_HTTPS_SERVER_DIR
    ? join(process.env.SILERO_HTTPS_SERVER_DIR, "server", "api.mjs")
    : resolve(import.meta.dirname, "../../../../silero-https-server/server/api.mjs");
  const createFallbackVoiceServer = (opts: VoiceServerOpts) =>
    createHttpsServer({ key: opts.key, cert: opts.cert }, (req, res) => {
      const end = (code: number, body: Buffer | string = "") => {
        res.writeHead(code, {
          "Content-Type": Buffer.isBuffer(body) ? "audio/ogg" : "text/plain; charset=utf-8",
          "Content-Length": Buffer.byteLength(body),
          "Cache-Control": "no-store",
        });
        res.end(body);
      };
      if (
        req.headers["x-silero-user"] !== opts.login ||
        req.headers.authorization !== `Bearer ${opts.token}`
      ) {
        req.resume();
        return end(401);
      }
      res.setHeader("X-Silero-Server-Id", opts.serverId);
      if (req.method === "GET" && req.url === "/health") {
        return end(opts.worker.ready ? 204 : 503);
      }
      if (req.method !== "POST" || req.url !== "/v1/speech") {
        req.resume();
        return end(404);
      }
      if (!opts.worker.ready) {
        req.resume();
        return end(503);
      }
      if (req.headers["content-type"]?.split(";")[0].trim() !== "application/json") {
        req.resume();
        return end(415);
      }
      const length = Number(req.headers["content-length"]);
      if (!Number.isSafeInteger(length) || length < 1) {
        req.resume();
        return end(411);
      }
      if (length > 64 * 1024) {
        req.resume();
        return end(413);
      }
      const chunks: Buffer[] = [];
      let received = 0;
      req.on("data", (chunk: Buffer) => {
        received += chunk.length;
        if (received <= length) chunks.push(chunk);
      });
      req.on("end", () => {
        if (received !== length) return end(400);
        try {
          const input = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            speaker?: string;
            text?: string;
          };
          if (!input || typeof input.speaker !== "string" || typeof input.text !== "string") {
            return end(400);
          }
          void opts.worker.run({ speaker: input.speaker, text: input.text }).then(
            (buf) => end(200, buf),
            () => end(502),
          );
        } catch {
          end(400);
        }
      });
    });
  const createVoiceServer: (opts: VoiceServerOpts) => ReturnType<typeof createHttpsServer> = existsSync(sileroApiPath)
    ? (await import(pathToFileURL(sileroApiPath).href)).createVoiceServer
    : createFallbackVoiceServer;
  const tls = makeTlsFixture(dir);
  let workerReady = false;
  const sileroCalls: string[] = [];
  const server = createVoiceServer({
    cert: readFileSync(tls.cert),
    key: readFileSync(tls.key),
    login: "iva",
    token: tls.token,
    serverId: "worker-eu-1",
    worker: {
      get ready() {
        return workerReady;
      },
      async run(input: { speaker: string; text: string }) {
        sileroCalls.push(`${input.speaker}:${input.text.slice(0, 20)}`);
        return realAudio;
      },
    },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const port = (server.address() as { port: number }).port;

  // Legacy Silero fixture omitting X-Silero-Server-Id
  const legacyServer = createHttpsServer(
    { key: readFileSync(tls.key), cert: readFileSync(tls.cert) },
    (req, res) => {
      req.resume();
      res.writeHead(200, { "content-type": "audio/ogg; codecs=opus" });
      res.end(realAudio);
    },
  );
  legacyServer.listen(0, "127.0.0.1");
  await once(legacyServer, "listening");
  t.after(() => legacyServer.close());
  const legacyPort = (legacyServer.address() as { port: number }).port;

  let telegramCalls = 0;
  globalThis.fetch = async (url, init) => {
    const parsed = new URL(String(url));
    if (parsed.hostname === "api.telegram.org") {
      telegramCalls += 1;
      throw new Error("Independent synthesis must NEVER call Telegram");
    }
    if (parsed.hostname === "openrouter.ai") {
      const payload = JSON.parse(String(init?.body ?? "{}"));
      assert.equal(payload.model, "x-ai/grok-voice-tts-1.0");
      return new Response(new Uint8Array(24000), { status: 200 });
    }
    throw new Error(`Unexpected fetch: ${parsed.href}`);
  };

  const mainRoute = {
    type: "silero",
    name: "Primary",
    scope: "internal",
    access: "private",
    cost: "free",
    url: `https://127.0.0.1:${port}/v1/speech`,
    login: "iva",
    tokenFile: "token",
    caFile: "server.crt",
    timeoutMs: 10_000,
  };
  const legacyRoute = {
    ...mainRoute,
    name: "Legacy",
    url: `https://127.0.0.1:${legacyPort}/v1/speech`,
  };
  writeFileSync(configPath, JSON.stringify({ services: [mainRoute, legacyRoute] }));
  const loaded = loadRouting(configPath).services[0] as any;

  // /health reports 503 while not ready, then 204 + serverId when ready.
  const notReady = await checkHealth(loaded);
  assert.equal(notReady.ok, false);
  assert.equal(notReady.statusCode, 503);
  assert.equal(notReady.serverId, "worker-eu-1");
  assert.equal(notReady.serverIdKnown, true);

  workerReady = true;
  const ready = await checkHealth(loaded);
  assert.equal(ready.ok, true);
  assert.equal(ready.statusCode, 204);
  assert.equal(ready.serverId, "worker-eu-1");
  assert.equal(ready.serverIdKnown, true);

  // Spoken numbers & literal intro preserved
  const spokenText =
    "Температура двадцать три целых восемь десятых градуса Цельсия, влажность пятьдесят пять процентов, на улице минус четыре целых пять десятых градуса, код ноль ноль семь.";
  const synth = await synthesizeAudio(spokenText, "kseniya.local", {});
  assert.equal(synth.encoding, "audio/ogg; codecs=opus");
  assert.equal(synth.bytes, realAudio.byteLength);
  assert.ok(synth.durationSeconds !== null && synth.durationSeconds > 0);
  assert.equal(synth.source.serverId, "worker-eu-1");
  assert.equal(synth.source.serverIdKnown, true);
  assert.equal(synth.source.serviceName, "Primary");
  assert.equal(synth.source.provider, "silero");
  assert.equal(telegramCalls, 0);

  // Missing X-Silero-Server-Id is distinguished from known server
  writeFileSync(configPath, JSON.stringify({ services: [legacyRoute] }));
  const legacySynth = await synthesizeAudio(spokenText, "kseniya.local", {});
  assert.equal(legacySynth.source.serverId, null);
  assert.equal(legacySynth.source.serverIdKnown, false);
  assert.equal(legacySynth.source.serviceName, "Legacy");
  assert.equal(telegramCalls, 0);

  // Hard filter rejects unmatched route
  await assert.rejects(
    () => synthesizeAudio(spokenText, "kseniya.local", { cost: "paid" }),
    /NO_ROUTE/,
  );

  // Cancellation aborts cleanly
  const cancelled = AbortSignal.abort();
  await assert.rejects(() => synthesizeAudio(spokenText, "kseniya.local", {}, { signal: cancelled }));

  // Private artifact lifecycle & bounded handoff
  const pluginData = join(dir, "plugin-data", "iva-tts-net");
  const stored = storeArtifact(
    pluginData,
    { owner: "1001", scopeKind: "helper", scopeId: "h-aa11bb" },
    {
      audio: synth.audio,
      text: spokenText,
      durationSeconds: synth.durationSeconds,
      encoding: synth.encoding,
      provider: synth.source.provider,
      serviceName: synth.source.serviceName,
      serverId: synth.source.serverId,
      model: synth.source.model,
      voice: synth.source.voice,
    },
  );
  assert.match(stored.audioHandle, ARTIFACT_HANDLE_RE);
  assert.equal(stored.sendAuthorized, false);
  assert.equal(stored.serverIdKnown, true);
  assert.ok(!stored.audioHandle.includes("/"));

  const artDir = join(pluginData, "artifacts");
  assert.equal(lstatSync(artDir).mode & 0o077, 0);
  const artFile = join(artDir, `${stored.audioHandle}.ogg`);
  assert.equal(lstatSync(artFile).mode & 0o077, 0);

  // Cross-owner, cross-job, wrong-voice, text mismatch, bare-stub, and traversal attempts are all rejected
  assert.throws(() =>
    readAuthorizedArtifact(pluginData, stored.audioHandle, { owner: "9999", scopeKind: "helper", scopeId: "h-aa11bb" }),
  );
  assert.throws(() =>
    readAuthorizedArtifact(pluginData, stored.audioHandle, {
      owner: "1001",
      scopeKind: "helper",
      scopeId: "h-cc22dd",
    }),
  );
  assert.throws(() =>
    readAuthorizedArtifact(pluginData, stored.audioHandle, {
      owner: "1001",
      scopeKind: "helper",
      scopeId: "h-aa11bb",
      expectedText: "other text",
    }),
  );
  assert.throws(() =>
    readAuthorizedArtifact(pluginData, stored.audioHandle, {
      owner: "1001",
      scopeKind: "helper",
      scopeId: "h-aa11bb",
      expectedVoice: "eugene.local",
    }),
  );
  assert.throws(() => readAuthorizedArtifact(pluginData, "../secret.ogg", { owner: "1001", scopeKind: "helper", scopeId: "h-aa11bb" }));
  assert.throws(() => readAuthorizedArtifact(pluginData, artFile, { owner: "1001", scopeKind: "helper", scopeId: "h-aa11bb" }));
  // 12-byte OggSOpusHead stub is rejected by storeArtifact
  assert.throws(() =>
    storeArtifact(
      pluginData,
      { owner: "1001", scopeKind: "owner", scopeId: "s-stub" },
      {
        audio: Buffer.from("OggSOpusHead"),
        text: spokenText,
        durationSeconds: 1,
        encoding: "audio/ogg; codecs=opus",
        provider: "silero",
        serviceName: "Primary",
        serverId: "worker-eu-1",
        model: "silero-v4",
        voice: "kseniya.local",
      },
    ),
  );

  // Bounded handoff stages a clean 0600 file and cleans it up
  const handoffTarget = join(dir, "private-handoff");
  const staged = stageArtifactForHostDelivery(
    pluginData,
    stored.audioHandle,
    { owner: "1001", scopeKind: "helper", scopeId: "h-aa11bb", expectedText: spokenText },
    handoffTarget,
  );
  assert.equal(lstatSync(staged.filePath).mode & 0o077, 0);
  assert.equal(staged.bytes, realAudio.byteLength);
  staged.cleanup();
  assert.throws(() => lstatSync(staged.filePath));

  // Symlink replacement is refused
  const decoy = join(dir, "decoy.ogg");
  writeFileSync(decoy, realAudio);
  rmSync(artFile);
  symlinkSync(decoy, artFile);
  assert.throws(() =>
    readAuthorizedArtifact(pluginData, stored.audioHandle, { owner: "1001", scopeKind: "helper", scopeId: "h-aa11bb" }),
  );

  // Expiry & restart sweep removes ONLY owned stale artifacts and preserves sentinel files/dirs
  deleteArtifact(pluginData, stored.audioHandle);
  const sentinelFile = join(artDir, "unrelated-sentinel.txt");
  writeFileSync(sentinelFile, "keep-me", { mode: 0o600 });
  const exp = storeArtifact(
    pluginData,
    { owner: "1001", scopeKind: "owner", scopeId: "s-1" },
    {
      audio: synth.audio,
      text: spokenText,
      durationSeconds: synth.durationSeconds,
      encoding: synth.encoding,
      provider: "openrouter",
      serviceName: "Cloud",
      serverId: "must-be-cleared",
      model: "x-ai/grok-voice-tts-1.0",
      voice: "eve.cloud",
      ttlMs: 1000,
    },
  );
  assert.equal(exp.serverId, null);
  assert.equal(exp.serverIdKnown, false);
  const removed = sweepArtifacts(pluginData, { nowMs: Date.now() + 5000 });
  assert.equal(removed, 1);
  assert.throws(() => readAuthorizedArtifact(pluginData, exp.audioHandle, { owner: "1001", scopeKind: "owner", scopeId: "s-1" }));
  assert.equal(readFileSync(sentinelFile, "utf8"), "keep-me");
  assert.equal(telegramCalls, 0);
});

test("helper grants bind task and text, enforce narrower live permissions and protect active recordings", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "iva-tts-grant-policy-"));
  const prevEnv = { ...process.env };
  t.after(() => {
    process.env = prevEnv;
    rmSync(dir, { recursive: true, force: true });
  });

  process.env.ASSISTANT_DATA_DIR = dir;
  process.env.TELEGRAM_ALLOWED_USER_IDS = "1001";
  process.env.TELEGRAM_BOT_TOKEN = "9900:mock-token";
  const configPath = (process.env.IVA_TTS_NET_CONFIG = join(dir, "services.json"));

  const tls = makeTlsFixture(dir);
  const realAudio = makeRealOggOpus(1);
  let primaryCalls = 0;
  let fallbackCalls = 0;
  let onPrimaryCall: (() => void) | null = null;
  let primaryStatus = 429;
  const pubServer = createHttpsServer({ key: readFileSync(tls.key), cert: readFileSync(tls.cert) }, (req, res) => {
    req.resume();
    if (req.method === "GET" && req.url === "/health") { res.writeHead(204).end(); return; }
    primaryCalls += 1;
    onPrimaryCall?.();
    if (primaryStatus !== 200) {
      res.writeHead(primaryStatus, { "Content-Type": "text/plain" });
      res.end("fail");
      return;
    }
    res.writeHead(200, { "Content-Type": "audio/ogg", "X-Silero-Server-Id": "pub-1" });
    res.end(realAudio);
  });
  pubServer.listen(0, "127.0.0.1");
  await once(pubServer, "listening");
  t.after(() => pubServer.close());
  const pubPort = (pubServer.address() as { port: number }).port;

  const fallbackServer = createHttpsServer({ key: readFileSync(tls.key), cert: readFileSync(tls.cert) }, (req, res) => {
    req.resume();
    if (req.method === "GET" && req.url === "/health") { res.writeHead(204).end(); return; }
    fallbackCalls += 1;
    res.writeHead(200, { "Content-Type": "audio/ogg", "X-Silero-Server-Id": "pub-2" });
    res.end(realAudio);
  });
  fallbackServer.listen(0, "127.0.0.1");
  await once(fallbackServer, "listening");
  t.after(() => fallbackServer.close());
  const fallbackPort = (fallbackServer.address() as { port: number }).port;

  writeFileSync(
    configPath,
    JSON.stringify({
      services: [
        {
          type: "silero",
          name: "PrimaryExternalPaid",
          url: `https://127.0.0.1:${pubPort}/v1/speech`,
          login: "iva",
          tokenFile: join(dir, "token"),
          caFile: tls.cert,
          scope: "external",
          cost: "paid",
          access: "public",
          timeoutMs: 5000,
        },
        {
          type: "silero",
          name: "FallbackExternalPaid",
          url: `https://127.0.0.1:${fallbackPort}/v1/speech`,
          login: "iva",
          tokenFile: join(dir, "token"),
          caFile: tls.cert,
          scope: "external",
          cost: "paid",
          access: "public",
          timeoutMs: 5000,
        },
      ],
    }),
  );

  const { default: synthTool, authorizeHelperSynthesis } = await import("../sh.iva/extension/tools/synthesize.ts");
  const { ports } = await import("../sh.iva/extension/lib/orders.ts");
  const { openLedger } = await import("../sh.iva/extension/lib/ledger.ts");
  const prevRowFor = ports.rowFor;
  const prevGate = ports.gate;
  t.after(() => {
    ports.rowFor = prevRowFor;
    ports.gate = prevGate;
  });
  ports.gate = async () => {};

  const ownerCtx = {
    session: {
      id: "sess-o-grant-policy",
      turn: { id: "turn-o-grant-policy" },
      auth: {
        initiator: {
          authenticator: "telegram-webhook",
          principalType: "user",
          principalId: "telegram:1001",
          attributes: { chat_id: "1001", user_id: "1001", chat_type: "private", message_id: "1" },
        },
        current: {
          authenticator: "telegram-webhook",
          principalType: "user",
          principalId: "telegram:1001",
          attributes: { chat_id: "1001", user_id: "1001", chat_type: "private", message_id: "1" },
        },
      },
    },
  };

  const helperCtx = {
    session: {
      id: "sess-h-grant-policy",
      turn: { id: "turn-h-grant-policy" },
      auth: {
        initiator: {
          authenticator: "iva-bearer",
          principalType: "service",
          principalId: "iva-internal-client",
          attributes: { iva_turn: "helper", iva_helper: "h-fade01" },
        },
        current: {
          authenticator: "iva-bearer",
          principalType: "service",
          principalId: "iva-internal-client",
          attributes: { iva_turn: "helper", iva_helper: "h-fade01" },
        },
      },
    },
  };

  const sampleText = "Проверка ограничений";
  const sampleSha = sha256Hex(sampleText);

  let rowState = {
    id: "h-fade01",
    may: "",
    status: "pending",
    stop: null as string | null,
    outcome: null,
    chat: { id: "1001", threadId: null },
    run: { sessionId: "sess-h-grant-policy", deadlineAtMs: Date.now() + 60_000 },
  };
  ports.rowFor = async () => rowState;

  // Reject prose, negations, missing taskId, wrong taskId, missing/mismatched textSha256, and missing synthesis_grants
  for (const badMay of [
    "",
    "iva_tts_net:send:0123456789abcdef0123456789abcdef",
    "synthesize internal free only, never use external or paid services",
    "Синтез разрешён",
    "iva_tts_net:synthesize scope=external cost=paid access=public",
    `iva_tts_net:synthesize:other-task scope=external cost=paid access=public textSha256=${sampleSha}`,
    `iva_tts_net:synthesize:h-fade01 scope=external cost=paid access=public`,
    `iva_tts_net:synthesize:h-fade01 scope=external cost=paid access=public textSha256=${"0".repeat(64)}`,
    `iva_tts_net:synthesize:h-fade01 scope=external cost=paid access=public textSha256=${sampleSha}`,
  ]) {
    rowState = { ...rowState, may: badMay };
    const out = (await synthTool.execute({ text: sampleText }, helperCtx as never)) as {
      ok: boolean;
      code: string;
    };
    assert.equal(out.ok, false, `must reject may=${badMay}`);
    assert.equal(out.code, "SYNTHESIS_SCOPE", `${badMay}: got ${out.code}`);
  }
  assert.equal(primaryCalls, 0);
  assert.equal(fallbackCalls, 0);

  // Issue owner synthesis grant allowing external/paid/public for h-fade01
  authorizeHelperSynthesis(ownerCtx, {
    taskId: "h-fade01",
    text: sampleText,
    scope: "external",
    cost: "paid",
    access: "public",
  });

  // Mid-call policy narrowing between candidate 1 failure and candidate 2 fallback MUST stop with SYNTHESIS_SCOPE
  rowState = {
    ...rowState,
    may: `iva_tts_net:synthesize:h-fade01 scope=external cost=paid access=public textSha256=${sampleSha}`,
  };
  primaryStatus = 429;
  onPrimaryCall = () => {
    rowState = {
      ...rowState,
      may: `iva_tts_net:synthesize:h-fade01 scope=internal cost=free access=private textSha256=${sampleSha}`,
    };
    const l = openLedger(join(dir, "plugin-data", "iva-tts-net"));
    l.db.prepare("UPDATE synthesis_grants SET scope='internal', cost='free', access='private' WHERE taskId='h-fade01'").run();
    l.close();
  };
  const narrowedFallback = (await synthTool.execute({ text: sampleText }, helperCtx as never)) as {
    ok: boolean;
    code: string;
  };
  assert.equal(narrowedFallback.ok, false);
  assert.equal(narrowedFallback.code, "SYNTHESIS_SCOPE");
  assert.equal(primaryCalls, 1);
  assert.equal(fallbackCalls, 0, "disallowed fallback service must NEVER be called after mid-call narrowing");
  onPrimaryCall = null;

  // Mid-call policy narrowing before storage MUST reject and store 0 artifacts
  authorizeHelperSynthesis(ownerCtx, {
    taskId: "h-fade01",
    text: sampleText,
    scope: "external",
    cost: "paid",
    access: "public",
  });
  rowState = {
    ...rowState,
    may: `iva_tts_net:synthesize:h-fade01 scope=external cost=paid access=public textSha256=${sampleSha}`,
  };
  primaryStatus = 200;
  onPrimaryCall = () => {
    rowState = {
      ...rowState,
      may: `iva_tts_net:synthesize:h-fade01 scope=internal cost=free access=private textSha256=${sampleSha}`,
    };
    const l = openLedger(join(dir, "plugin-data", "iva-tts-net"));
    l.db.prepare("UPDATE synthesis_grants SET scope='internal', cost='free', access='private' WHERE taskId='h-fade01'").run();
    l.close();
  };
  const narrowedBeforeStore = (await synthTool.execute({ text: sampleText }, helperCtx as never)) as {
    ok: boolean;
    code: string;
  };
  assert.equal(narrowedBeforeStore.ok, false);
  assert.equal(narrowedBeforeStore.code, "SYNTHESIS_SCOPE");
  onPrimaryCall = null;
  const ledgerCheck = openLedger(join(dir, "plugin-data", "iva-tts-net"));
  const artCount = (ledgerCheck.db.prepare("SELECT COUNT(*) as c FROM artifacts").get() as { c: number }).c;
  ledgerCheck.close();
  assert.equal(artCount, 0, "no artifact may be stored after mid-call narrowing");

  // Mid-call job stop MUST return JOB_STOPPED
  authorizeHelperSynthesis(ownerCtx, {
    taskId: "h-fade01",
    text: sampleText,
    scope: "external",
    cost: "paid",
    access: "public",
  });
  rowState = {
    ...rowState,
    may: `iva_tts_net:synthesize:h-fade01 scope=external cost=paid access=public textSha256=${sampleSha}`,
  };
  onPrimaryCall = () => {
    rowState = { ...rowState, stop: "closed" };
  };
  const revokedMidCall = (await synthTool.execute({ text: sampleText }, helperCtx as never)) as {
    ok: boolean;
    code: string;
  };
  assert.equal(revokedMidCall.ok, false);
  assert.equal(revokedMidCall.code, "JOB_STOPPED");
  onPrimaryCall = null;

  // Owner turn remains unrestricted without needing synthesis_grants
  const ownerSynth = (await synthTool.execute({ text: "Владелец без ограничений" }, ownerCtx as never)) as {
    ok: boolean;
    code: string;
    audioHandle: string;
  };
  assert.equal(ownerSynth.ok, true);
  assert.equal(ownerSynth.code, "SYNTHESIZED");

  // An overlapping live child process A holding artifact + .tmp survives sweepArtifacts from B
  const pluginData = join(dir, "plugin-data", "iva-tts-net");
  const { spawn, execFileSync: runNode } = await import("node:child_process");
  const artUrl = pathToFileURL(join(import.meta.dirname, "../sh.iva/extension/lib/artifacts.ts")).href;
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { storeArtifact } from ${JSON.stringify(artUrl)};
       import { writeFileSync } from "node:fs";
       import { join } from "node:path";
       const a = storeArtifact(${JSON.stringify(pluginData)}, { owner: "1001", scopeKind: "owner", scopeId: "s-live" }, {
         audio: Buffer.from(${JSON.stringify(realAudio.toString("base64"))}, "base64"),
         text: "живой артефакт", durationSeconds: 1, encoding: "audio/ogg; codecs=opus",
         provider: "silero", serviceName: "Primary", serverId: "srv-live", model: "silero-v4", voice: "kseniya.local"
       });
       const tmpFile = join(${JSON.stringify(pluginData)}, "artifacts", "." + a.audioHandle + "." + process.pid + ".tmp");
       writeFileSync(tmpFile, "partial", { mode: 0o600 });
       process.stdout.write(JSON.stringify({ handle: a.audioHandle, tmpFile }) + "\\n");
       setTimeout(() => {}, 30000);`,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  const childLine = await new Promise<string>((resolveLine, rejectLine) => {
    let buf = "";
    child.stdout.on("data", (d) => {
      buf += d.toString("utf8");
      if (buf.includes("\n")) resolveLine(buf.trim());
    });
    child.on("error", rejectLine);
    child.on("exit", (code) => { if (!buf.includes("\n")) rejectLine(new Error(`child exited ${code}`)); });
  });
  const liveInfo = JSON.parse(childLine) as { handle: string; tmpFile: string };
  const sentinelPath = join(pluginData, "artifacts", "keep-sentinel.txt");
  writeFileSync(sentinelPath, "sentinel", { mode: 0o600 });

  // While child A is ALIVE, process B's previous-boot sweep MUST preserve both artifact and .tmp
  const removedLive = runNode(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { sweepArtifacts } from ${JSON.stringify(artUrl)}; process.stdout.write(String(sweepArtifacts(${JSON.stringify(pluginData)}, { includePreviousBoots: true })));`,
    ],
    { encoding: "utf8" },
  );
  assert.equal(removedLive, "0", "live overlapping process artifact and .tmp must NOT be swept");
  assert.equal(existsSync(liveInfo.tmpFile), true);
  assert.ok(readAuthorizedArtifact(pluginData, liveInfo.handle, { owner: "1001", scopeKind: "owner", scopeId: "s-live" }).audio.byteLength > 0);

  // After child A exits, dead-PID artifact and .tmp MUST be swept while sentinel survives
  const exitP = new Promise<void>((r) => child.once("exit", () => r()));
  child.kill("SIGKILL");
  await exitP;
  const removedDead = runNode(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { sweepArtifacts } from ${JSON.stringify(artUrl)}; process.stdout.write(String(sweepArtifacts(${JSON.stringify(pluginData)}, { includePreviousBoots: true })));`,
    ],
    { encoding: "utf8" },
  );
  assert.equal(removedDead, "2", "dead process artifact and .tmp must both be cleaned");
  assert.equal(existsSync(liveInfo.tmpFile), false);
  assert.equal(readFileSync(sentinelPath, "utf8"), "sentinel");
  assert.throws(() =>
    readAuthorizedArtifact(pluginData, liveInfo.handle, { owner: "1001", scopeKind: "owner", scopeId: "s-live" }),
  );
});

test("speak uses the recorded voice and rejects an explicit mismatch without regenerating audio", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "iva-tts-recorded-voice-"));
  const prevEnv = { ...process.env };
  t.after(() => {
    process.env = prevEnv;
    rmSync(dir, { recursive: true, force: true });
  });

  process.env.ASSISTANT_DATA_DIR = dir;
  process.env.TELEGRAM_ALLOWED_USER_IDS = "1001";
  process.env.TELEGRAM_BOT_TOKEN = "9900:mock-token";
  const configPath = (process.env.IVA_TTS_NET_CONFIG = join(dir, "services.json"));
  const tls = makeTlsFixture(dir);
  const realAudio = makeRealOggOpus(1);
  let synthCalls = 0;
  const server = createHttpsServer({ key: readFileSync(tls.key), cert: readFileSync(tls.cert) }, (req, res) => {
    req.resume();
    synthCalls += 1;
    res.writeHead(200, { "Content-Type": "audio/ogg", "X-Silero-Server-Id": "recorded-voice-srv" });
    res.end(realAudio);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const port = (server.address() as { port: number }).port;
  writeFileSync(
    configPath,
    JSON.stringify({
      services: [
        {
          type: "silero",
          name: "LocalSilero",
          url: `https://127.0.0.1:${port}/v1/speech`,
          login: "iva",
          tokenFile: join(dir, "token"),
          caFile: tls.cert,
          scope: "internal",
          cost: "free",
          access: "private",
          timeoutMs: 5000,
        },
      ],
    }),
  );

  const { saveVoice } = await import("../sh.iva/extension/lib/voice.ts");
  saveVoice("kseniya.local");
  const { default: synthTool } = await import("../sh.iva/extension/tools/synthesize.ts");
  const { default: speakTool } = await import("../sh.iva/extension/tools/speak.ts");
  const { ports } = await import("../sh.iva/extension/lib/orders.ts");
  const { openLedger } = await import("../sh.iva/extension/lib/ledger.ts");
  const prevGate = ports.gate;
  const prevNotify = ports.notify;
  t.after(() => { ports.gate = prevGate; ports.notify = prevNotify; });
  ports.gate = async () => {};
  ports.notify = async () => "prompt-recorded-voice-1";

  const ownerCtx = {
    session: {
      id: "sess-recorded-voice",
      turn: { id: "turn-recorded-voice" },
      auth: {
        initiator: {
          authenticator: "telegram-webhook",
          principalType: "user",
          principalId: "telegram:1001",
          attributes: { chat_id: "1001", user_id: "1001", chat_type: "private", message_id: "10" },
        },
        current: {
          authenticator: "telegram-webhook",
          principalType: "user",
          principalId: "telegram:1001",
          attributes: { chat_id: "1001", user_id: "1001", chat_type: "private", message_id: "10" },
        },
      },
    },
  };

  const text = "Тест голоса Айдар без перезаписи";
  const synth = (await synthTool.execute({ text, voice: "aidar.local" }, ownerCtx as never)) as {
    ok: boolean;
    audioHandle: string;
    voice: string;
  };
  assert.equal(synth.ok, true);
  assert.equal(synth.voice, "aidar.local");
  assert.equal(synthCalls, 1);

  // Explicit contradictory voice MUST fail with ARTIFACT_INVALID and 0 extra synthesis calls
  const mismatch = (await speakTool.execute(
    { recipient: "me", text, audioHandle: synth.audioHandle, voice: "kseniya.local" },
    ownerCtx as never,
  )) as { ok: boolean; code: string };
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.code, "ARTIFACT_INVALID");
  assert.equal(synthCalls, 1);

  // Omitted voice MUST adopt stored aidar.local authoritatively (NOT default kseniya.local)
  const accepted = (await speakTool.execute(
    { recipient: "me", text, audioHandle: synth.audioHandle },
    ownerCtx as never,
  )) as { ok: boolean; code: string; operation: string };
  assert.equal(accepted.ok, true);
  assert.equal(accepted.code, "PENDING");
  assert.equal(synthCalls, 1);
  const ledger = openLedger(join(dir, "plugin-data", "iva-tts-net"));
  const payloadRow = ledger.db.prepare("SELECT payload FROM ops WHERE id = ?").get(accepted.operation) as { payload: string };
  ledger.close();
  assert.equal((JSON.parse(payloadRow.payload) as { voice: string }).voice, "aidar.local");
});

test("Iva delivers a prepared recording after confirmation and accepts a separately approved helper repeat", async (t) => {
  const ivaRoot = resolve(import.meta.dirname, "../../../iva");
  if (!existsSync(join(ivaRoot, "agent/tools/telegram_deliver.ts"))) {
    t.skip("sibling IVA checkout not present");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "iva-tts-host-delivery-"));
  const prevEnv = { ...process.env };
  const prevCwd = process.cwd();
  t.after(() => {
    process.chdir(prevCwd);
    process.env = prevEnv;
    rmSync(dir, { recursive: true, force: true });
  });

  process.env.ASSISTANT_DATA_DIR = dir;
  process.env.TELEGRAM_ALLOWED_USER_IDS = "777001";
  process.env.TELEGRAM_BOT_TOKEN = "990001:mock-token";
  const configPath = (process.env.IVA_TTS_NET_CONFIG = join(dir, "services.json"));
  const tls = makeTlsFixture(dir);
  const realAudio = makeRealOggOpus(1);
  let synthCalls = 0;

  const synthServer = createHttpsServer({ key: readFileSync(tls.key), cert: readFileSync(tls.cert) }, (req, res) => {
    req.resume();
    synthCalls += 1;
    res.writeHead(200, { "Content-Type": "audio/ogg", "X-Silero-Server-Id": "host-delivery-source" });
    res.end(realAudio);
  });
  synthServer.listen(0, "127.0.0.1");
  await once(synthServer, "listening");
  t.after(() => synthServer.close());
  const port = (synthServer.address() as { port: number }).port;

  writeFileSync(
    configPath,
    JSON.stringify({
      services: [
        {
          type: "silero",
          name: "LocalSilero",
          url: `https://127.0.0.1:${port}/v1/speech`,
          login: "iva",
          tokenFile: join(dir, "token"),
          caFile: tls.cert,
          scope: "internal",
          cost: "free",
          access: "private",
          timeoutMs: 5000,
        },
      ],
    }),
  );

  // Trust iva-tts-net in IVA's canonical custom/plugins.json
  const customDir = join(dir, "custom");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(customDir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(customDir, "plugins.json"),
    JSON.stringify({
      marketplaces: [],
      plugins: [{ name: "iva-tts-net", enabled: true, trusted: true }],
    }),
  );

  process.chdir(ivaRoot);
  const { default: extension } = await import("../sh.iva/extension/extension.ts");
  const { default: synthTool } = await import("../sh.iva/extension/tools/synthesize.ts");
  const mediaMod = await import(pathToFileURL(join(ivaRoot, "agent/lib/media-artifacts.ts")).href);
  const voiceMod = await import(pathToFileURL(join(ivaRoot, "agent/lib/voice-handoff.ts")).href);
  const helperStore = await import(pathToFileURL(join(ivaRoot, "agent/lib/helper-store.ts")).href);
  const helperOutcome = await import(pathToFileURL(join(ivaRoot, "agent/lib/helper-outcome.ts")).href);
  const deliverMod = await import(pathToFileURL(join(ivaRoot, "agent/tools/telegram_deliver.ts")).href);
  const { ToolBroker } = await import(pathToFileURL(join(ivaRoot, "packages/iva-core/src/tool-broker.ts")).href);

  mediaMod.registerMediaArtifactResolver("iva-tts-net", extension.mediaArtifactResolver);
  t.after(() => {
    deliverMod.setTelegramDeliverTestRuntime(null);
    mediaMod.__testing.reset();
  });

  const ownerCtx = {
    session: {
      id: "sess-host-delivery-owner",
      turn: { id: "turn-host-delivery-owner" },
      auth: {
        initiator: {
          authenticator: "telegram-webhook",
          principalType: "user",
          principalId: "telegram:777001",
          attributes: { chat_id: "777001", user_id: "777001", chat_type: "private", message_id: "1" },
        },
        current: {
          authenticator: "telegram-webhook",
          principalType: "user",
          principalId: "telegram:777001",
          attributes: { chat_id: "777001", user_id: "777001", chat_type: "private", message_id: "1" },
        },
      },
    },
  };

  // 1. Public synthesis (returns ONLY public audioHandle — NO audioSha256!)
  const spokenText =
    "Температура двадцать три целых восемь десятых градуса Цельсия, влажность пятьдесят пять процентов, минус четыре целых пять десятых градуса Цельсия.";
  const synthRes = (await synthTool.execute({ text: spokenText, voice: "kseniya.local" }, ownerCtx as never)) as {
    ok: boolean;
    code: string;
    audioHandle: string;
    serverId: string;
    sendAuthorized: boolean;
  };
  assert.equal(synthRes.ok, true);
  assert.equal(synthRes.code, "SYNTHESIZED");
  assert.equal(synthRes.serverId, "host-delivery-source");
  assert.equal(synthRes.sendAuthorized, false);
  assert.equal("audioSha256" in synthRes, false);
  assert.equal(synthCalls, 1);

  const exactIntro = "Это секретарь Ива. По поручению владельца отправляю голосовое сообщение";
  const nowMs = Date.now();
  const wireSent: Array<{ kind: string; text?: string; sha?: string; id: number }> = [];
  const prompts: Array<{ buttons: Array<Array<{ text: string; callback_data: string }>>; messageId: number }> = [];
  let seq = 800;

  deliverMod.setTelegramDeliverTestRuntime({
    getOwnerChatId: () => "777001",
    getHelperRow: (id: string) => helperStore.getHelper(id),
    sendApprovalPrompt: async ({ buttons }: { buttons: Array<Array<{ text: string; callback_data: string }>> }) => {
      const messageId = 500 + prompts.length;
      prompts.push({ buttons, messageId });
      return { messageId, botId: "990001" };
    },
    deps: {
      dataDir: dir,
      now: () => nowMs,
      getBotId: () => "990001",
      getUserbotAccountId: async () => "777001",
      refreshHelperRow: (id: string) => helperStore.getHelper(id),
      sendUserbotText: async ({ text }: { text: string }) => {
        const id = ++seq;
        wireSent.push({ kind: "text", text, id });
        return {
          ok: true, verified: true, transport: "userbot", destination: "saved_messages",
          kind: "message", senderId: "777001", peerId: "777001",
          savedMessages: true, messageId: String(id), isVoice: false,
        };
      },
      sendUserbotVoice: async ({ filePath }: { filePath: string }) => {
        const bytes = readFileSync(filePath);
        const id = ++seq;
        wireSent.push({ kind: "voice", sha: sha256Hex(bytes), id });
        return {
          ok: true, verified: true, transport: "userbot", destination: "saved_messages",
          kind: "voice", senderId: "777001", peerId: "777001",
          savedMessages: true, messageId: String(id), isVoice: true,
        };
      },
    },
  });

  const broker = new ToolBroker({ spillDir: join(dir, "spill") });
  broker.registerTool("telegram_deliver", deliverMod.default);
  const ownerGrant = broker.issueGrant({
    sessionId: "sess-host-delivery-owner",
    turnId: "turn-host-delivery-owner",
    auth: ownerCtx.session.auth,
    channelKind: "telegram",
    abortController: new AbortController(),
    skills: new Map(),
    emit: () => {},
  });

  // 2. Public prepare (ZERO hidden SHA or manual grant!)
  const prep1 = (await broker.executeTool(ownerGrant, "telegram_deliver", {
    action: "prepare",
    destination: "saved_messages",
    kind: "intro_and_voice",
    introText: exactIntro,
    audioHandle: synthRes.audioHandle,
  })).output as Record<string, unknown>;
  assert.equal(prep1.ok, true);
  assert.equal(prep1.status, "pending_owner_confirmation");
  const op1 = String(prep1.operationKey);

  // Attempted deliver before owner confirmation MUST fail
  const beforeConfirm = (await broker.executeTool(ownerGrant, "telegram_deliver", {
    action: "deliver",
    destination: "saved_messages",
    kind: "intro_and_voice",
    introText: exactIntro,
    audioHandle: synthRes.audioHandle,
    operationKey: op1,
  })).output as Record<string, unknown>;
  assert.equal(beforeConfirm.ok, false);
  assert.equal(beforeConfirm.reason, "approval_pending");
  assert.equal(wireSent.length, 0);

  // Owner clicks Confirm button
  const cb1 = await voiceMod.handleTelegramDeliverCallback(
    {
      data: prompts[0]!.buttons[0]![0]!.callback_data,
      chatId: "777001",
      chatType: "private",
      fromUserId: "777001",
      principalId: "telegram:777001",
      messageId: prompts[0]!.messageId,
      botId: "990001",
      isPrimaryBot: true,
    },
    { dataDir: dir, now: () => nowMs, tick: async () => {} },
  );
  assert.equal(cb1.ok, true);
  assert.equal(cb1.action, "approved");

  // Deliver using ONLY public operationKey + audioHandle + introText
  const firstOut = (await broker.executeTool(ownerGrant, "telegram_deliver", {
    action: "deliver",
    destination: "saved_messages",
    kind: "intro_and_voice",
    introText: exactIntro,
    audioHandle: synthRes.audioHandle,
    operationKey: op1,
  })).output as Record<string, unknown>;
  assert.equal(firstOut.ok, true);
  assert.equal(wireSent.length, 2);
  assert.equal(wireSent[0]?.kind, "text");
  assert.equal(wireSent[0]?.text, exactIntro);
  assert.equal(wireSent[1]?.kind, "voice");
  assert.equal(synthCalls, 1, "must NOT synthesize a second time during delivery");

  // 3. Background helper repeat via public prepare(background=true) -> owner button -> real helper row
  const prep2 = (await broker.executeTool(ownerGrant, "telegram_deliver", {
    action: "prepare",
    destination: "saved_messages",
    kind: "intro_and_voice",
    introText: exactIntro,
    audioHandle: synthRes.audioHandle,
    repeatsOperationKey: op1,
    background: true,
  })).output as Record<string, unknown>;
  assert.equal(prep2.ok, true);
  const op2 = String(prep2.operationKey);
  const cb2 = await voiceMod.handleTelegramDeliverCallback(
    {
      data: prompts[1]!.buttons[0]![0]!.callback_data,
      chatId: "777001",
      chatType: "private",
      fromUserId: "777001",
      principalId: "telegram:777001",
      messageId: prompts[1]!.messageId,
      botId: "990001",
      isPrimaryBot: true,
    },
    { dataDir: dir, now: () => nowMs, tick: async () => {} },
  );
  assert.equal(cb2.ok, true);
  assert.equal(cb2.action, "approved");
  const hid = String(cb2.helperId);
  assert.match(hid, /^h-[0-9a-f]{6}$/u);
  const claimed = await helperStore.claimHelper(hid, { ownerStartedAt: nowMs }, nowMs);
  assert.ok(claimed);
  const helperSessionId = "sess-host-delivery-helper-real";
  await helperStore.recordHelperSession(hid, claimed.run!.firedAt, helperSessionId);

  const helperAuth = {
    initiator: {
      authenticator: "iva-bearer",
      principalId: "iva-internal-client",
      principalType: "service",
      attributes: { iva_turn: "helper", iva_helper: hid },
    },
    current: {
      authenticator: "iva-bearer",
      principalId: "iva-internal-client",
      principalType: "service",
      attributes: { iva_turn: "helper", iva_helper: hid },
    },
  };
  const helperGrant = broker.issueGrant({
    sessionId: helperSessionId,
    turnId: "turn-host-delivery-helper",
    auth: helperAuth,
    channelKind: "telegram",
    abortController: new AbortController(),
    skills: new Map(),
    emit: () => {},
  });
  const repeatOut = (await broker.executeTool(helperGrant, "telegram_deliver", {
    action: "deliver",
    destination: "saved_messages",
    kind: "intro_and_voice",
    operationKey: op2,
  })).output as Record<string, unknown>;
  assert.equal(repeatOut.ok, true);
  assert.equal(wireSent.length, 4);
  assert.equal(wireSent[3]?.sha, wireSent[1]?.sha);
  assert.equal(synthCalls, 1, "helper repeat must reuse exact validated audio without re-synthesis");

  await helperStore.finalizeHelper(
    hid,
    { kind: "running", firedAt: claimed.run!.firedAt },
    {
      outcome: "done",
      summary: `delivered saved_messages intro=${String(repeatOut.introMessageId)} voice=${String(repeatOut.voiceMessageId)}`,
      reason: null,
      model: "mock-helper",
      steps: 1,
      tokens: 12,
    },
    nowMs,
  );
  const report = await helperOutcome.readHelperOutcome(
    hid,
    { id: "777001", threadId: null },
    { sessionId: "sess-host-delivery-owner", turnId: "t-report" },
  );
  assert.match(report, /"outcome":"done"/u);
  assert.match(report, new RegExp(String(repeatOut.voiceMessageId)));
});

test("new and previous replies reuse a verified recording without another synthesis request", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "iva-tts-reply-reuse-"));
  const prevEnv = { ...process.env };
  const prevFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = prevFetch;
    process.env = prevEnv;
    rmSync(dir, { recursive: true, force: true });
  });

  process.env.ASSISTANT_DATA_DIR = dir;
  process.env.TELEGRAM_ALLOWED_USER_IDS = "1001";
  process.env.TELEGRAM_BOT_TOKEN = "9900:mock-token";
  const configPath = (process.env.IVA_TTS_NET_CONFIG = join(dir, "services.json"));
  const tls = makeTlsFixture(dir);
  const realAudio = makeRealOggOpus(1);
  let synthCalls = 0;
  let sendVoiceCalls = 0;
  const server = createHttpsServer({ key: readFileSync(tls.key), cert: readFileSync(tls.cert) }, (req, res) => {
    req.resume();
    synthCalls += 1;
    res.writeHead(200, { "Content-Type": "audio/ogg", "X-Silero-Server-Id": "reply-reuse-srv" });
    res.end(realAudio);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const port = (server.address() as { port: number }).port;
  writeFileSync(
    configPath,
    JSON.stringify({
      services: [
        {
          type: "silero",
          name: "LocalSilero",
          url: `https://127.0.0.1:${port}/v1/speech`,
          login: "iva",
          tokenFile: join(dir, "token"),
          caFile: tls.cert,
          scope: "internal",
          cost: "free",
          access: "private",
          timeoutMs: 5000,
        },
      ],
    }),
  );

  globalThis.fetch = async (url) => {
    if (String(url).includes("/sendVoice")) {
      sendVoiceCalls += 1;
      return new Response(
        JSON.stringify({ ok: true, result: { message_id: 900 + sendVoiceCalls, chat: { id: 1001 }, voice: { duration: 1 } } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200, headers: { "content-type": "application/json" } });
  };

  const { default: synthTool } = await import("../sh.iva/extension/tools/synthesize.ts");
  const { default: speakTool } = await import("../sh.iva/extension/tools/speak.ts");
  const { ports } = await import("../sh.iva/extension/lib/orders.ts");
  const prevGate = ports.gate;
  t.after(() => { ports.gate = prevGate; });
  ports.gate = async () => {};

  const makeCtx = (msgId: string, source: "new" | "previous") => ({
    session: {
      id: "sess-reply-reuse",
      turn: { id: `turn-${msgId}` },
      auth: {
        initiator: {
          authenticator: "telegram-webhook",
          principalType: "user",
          principalId: "telegram:1001",
          attributes: { chat_id: "1001", user_id: "1001", bot_id: "9900", chat_type: "private", message_id: msgId, voice_intent: source },
        },
        current: {
          authenticator: "telegram-webhook",
          principalType: "user",
          principalId: "telegram:1001",
          attributes: { chat_id: "1001", user_id: "1001", bot_id: "9900", chat_type: "private", message_id: msgId, voice_intent: source },
        },
      },
    },
  });

  const text = "Озвучка готового артефакта";
  const synth = (await synthTool.execute({ text, voice: "aidar.local" }, makeCtx("1", "new") as never)) as {
    ok: boolean;
    audioHandle: string;
  };
  assert.equal(synth.ok, true);
  assert.equal(synthCalls, 1);

  // Invalid handle -> ARTIFACT_INVALID, 0 new synth, 0 send
  const badHandle = (await speakTool.execute(
    { source: "new", text, audioHandle: "syn_00000000000000000000000000000000" },
    makeCtx("2", "new") as never,
  )) as { ok: boolean; code: string };
  assert.equal(badHandle.ok, false);
  assert.equal(badHandle.code, "ARTIFACT_INVALID");
  assert.equal(synthCalls, 1);
  assert.equal(sendVoiceCalls, 0);

  // Contradictory explicit voice -> ARTIFACT_INVALID, 0 new synth, 0 send
  const badVoice = (await speakTool.execute(
    { source: "new", text, audioHandle: synth.audioHandle, voice: "kseniya.local" },
    makeCtx("3", "new") as never,
  )) as { ok: boolean; code: string };
  assert.equal(badVoice.ok, false);
  assert.equal(badVoice.code, "ARTIFACT_INVALID");
  assert.equal(synthCalls, 1);
  assert.equal(sendVoiceCalls, 0);

  // source=new reuses exact artifact with 0 new synth
  const newOut = (await speakTool.execute(
    { source: "new", text, audioHandle: synth.audioHandle },
    makeCtx("4", "new") as never,
  )) as { ok: boolean; voiceDelivered: boolean; voice: string };
  assert.equal(newOut.ok, true);
  assert.equal(newOut.voiceDelivered, true);
  assert.equal(newOut.voice, "aidar.local");
  assert.equal(synthCalls, 1);
  assert.equal(sendVoiceCalls, 1);

  // source=previous reuses exact artifact with 0 new synth
  const prevOut = (await speakTool.execute(
    { source: "previous", text, audioHandle: synth.audioHandle },
    makeCtx("5", "previous") as never,
  )) as { ok: boolean; voiceDelivered: boolean; voice: string };
  assert.equal(prevOut.ok, true);
  assert.equal(prevOut.voiceDelivered, true);
  assert.equal(prevOut.voice, "aidar.local");
  assert.equal(synthCalls, 1);
  assert.equal(sendVoiceCalls, 2);
});

test("background synthesis creates a helper and grants access through the public tool", async (t) => {
  const ivaRoot = resolve(import.meta.dirname, "../../../iva");
  if (!existsSync(join(ivaRoot, "agent/lib/helper-store.ts"))) {
    t.skip("sibling IVA checkout not present");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "iva-tts-helper-grant-"));
  const prevEnv = { ...process.env };
  const prevCwd = process.cwd();
  t.after(() => {
    process.chdir(prevCwd);
    process.env = prevEnv;
    rmSync(dir, { recursive: true, force: true });
  });

  process.env.ASSISTANT_DATA_DIR = dir;
  process.env.TELEGRAM_ALLOWED_USER_IDS = "1001";
  process.env.TELEGRAM_BOT_TOKEN = "9900:mock-token";
  const configPath = (process.env.IVA_TTS_NET_CONFIG = join(dir, "services.json"));
  const tls = makeTlsFixture(dir);
  const realAudio = makeRealOggOpus(1);
  let synthCalls = 0;
  const server = createHttpsServer({ key: readFileSync(tls.key), cert: readFileSync(tls.cert) }, (req, res) => {
    req.resume();
    synthCalls += 1;
    res.writeHead(200, { "Content-Type": "audio/ogg", "X-Silero-Server-Id": "helper-grant-srv" });
    res.end(realAudio);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const port = (server.address() as { port: number }).port;
  writeFileSync(
    configPath,
    JSON.stringify({
      services: [
        {
          type: "silero",
          name: "LocalSilero",
          url: `https://127.0.0.1:${port}/v1/speech`,
          login: "iva",
          tokenFile: join(dir, "token"),
          caFile: tls.cert,
          scope: "internal",
          cost: "free",
          access: "private",
          timeoutMs: 5000,
        },
      ],
    }),
  );

  process.chdir(ivaRoot);
  const { default: synthTool } = await import("../sh.iva/extension/tools/synthesize.ts");
  const { ports } = await import("../sh.iva/extension/lib/orders.ts");
  const helperStore = await import(pathToFileURL(join(ivaRoot, "agent/lib/helper-store.ts")).href);
  const prevGate = ports.gate;
  const prevRowFor = ports.rowFor;
  const prevTick = ports.tick;
  t.after(() => {
    ports.gate = prevGate;
    ports.rowFor = prevRowFor;
    ports.tick = prevTick;
  });
  ports.gate = async () => {};
  ports.rowFor = (id: string) => helperStore.getHelper(id);
  ports.tick = async () => {};

  const ownerCtx = {
    session: {
      id: "sess-helper-grant-owner",
      turn: { id: "turn-helper-grant-owner" },
      auth: {
        initiator: {
          authenticator: "telegram-webhook",
          principalType: "user",
          principalId: "telegram:1001",
          attributes: { chat_id: "1001", user_id: "1001", chat_type: "private", message_id: "42" },
        },
        current: {
          authenticator: "telegram-webhook",
          principalType: "user",
          principalId: "telegram:1001",
          attributes: { chat_id: "1001", user_id: "1001", chat_type: "private", message_id: "42" },
        },
      },
    },
  };

  const text = "Фоновый синтез через публичный вход";
  // Public owner call with background: true (NO direct authorizeHelperSynthesis call!)
  const queued = (await synthTool.execute(
    { text, voice: "aidar.local", background: true },
    ownerCtx as never,
  )) as { ok: boolean; queued?: boolean; code: string; job?: string; sendAuthorized?: boolean };
  assert.equal(queued.ok, true);
  assert.equal(queued.queued, true);
  assert.equal(queued.code, "QUEUED");
  assert.equal(queued.sendAuthorized, false);
  const hid = String(queued.job);
  assert.match(hid, /^h-[0-9a-f]{6}$/u);
  assert.equal(synthCalls, 0, "enqueue must not synthesize inline");

  // Claim real helper row and run helper synthesis cleanly
  const nowMs = Date.now();
  const claimed = await helperStore.claimHelper(hid, { ownerStartedAt: nowMs }, nowMs);
  assert.ok(claimed);
  await helperStore.recordHelperSession(hid, claimed.run!.firedAt, "sess-helper-grant-helper");

  const helperCtx = {
    session: {
      id: "sess-helper-grant-helper",
      turn: { id: "turn-helper-grant-helper" },
      auth: {
        initiator: {
          authenticator: "iva-bearer",
          principalType: "service",
          principalId: "iva-internal-client",
          attributes: { iva_turn: "helper", iva_helper: hid },
        },
        current: {
          authenticator: "iva-bearer",
          principalType: "service",
          principalId: "iva-internal-client",
          attributes: { iva_turn: "helper", iva_helper: hid },
        },
      },
    },
  };

  const synthOut = (await synthTool.execute(
    { text, voice: "aidar.local" },
    helperCtx as never,
  )) as { ok: boolean; code: string; audioHandle?: string; sendAuthorized?: boolean };
  assert.equal(synthOut.ok, true);
  assert.equal(synthOut.code, "SYNTHESIZED");
  assert.match(String(synthOut.audioHandle), ARTIFACT_HANDLE_RE);
  assert.equal(synthOut.sendAuthorized, false);
  assert.equal(synthCalls, 1);
});

test("background synthesis preserves multiline input privately and removes text after completion", async (t) => {
  const ivaRoot = resolve(import.meta.dirname, "../../../iva");
  if (!existsSync(join(ivaRoot, "agent/lib/helper-store.ts"))) {
    t.skip("sibling IVA checkout not present");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "iva-tts-private-text-"));
  const prevEnv = { ...process.env };
  const prevCwd = process.cwd();
  t.after(() => {
    process.chdir(prevCwd);
    process.env = prevEnv;
    rmSync(dir, { recursive: true, force: true });
  });

  process.env.ASSISTANT_DATA_DIR = dir;
  process.env.TELEGRAM_ALLOWED_USER_IDS = "1001";
  process.env.TELEGRAM_BOT_TOKEN = "9900:mock-token";
  const configPath = (process.env.IVA_TTS_NET_CONFIG = join(dir, "services.json"));
  const tls = makeTlsFixture(dir);
  const realAudio = makeRealOggOpus(1);
  let synthCalls = 0;
  const receivedBodies: string[] = [];
  const server = createHttpsServer({ key: readFileSync(tls.key), cert: readFileSync(tls.cert) }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      synthCalls += 1;
      receivedBodies.push(Buffer.concat(chunks).toString("utf8"));
      res.writeHead(200, { "Content-Type": "audio/ogg", "X-Silero-Server-Id": "private-text-srv" });
      res.end(realAudio);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const port = (server.address() as { port: number }).port;
  writeFileSync(
    configPath,
    JSON.stringify({
      services: [
        {
          type: "silero",
          name: "LocalSilero",
          url: `https://127.0.0.1:${port}/v1/speech`,
          login: "iva",
          tokenFile: join(dir, "token"),
          caFile: tls.cert,
          scope: "internal",
          cost: "free",
          access: "private",
          timeoutMs: 5000,
        },
      ],
    }),
  );

  process.chdir(ivaRoot);
  const { default: synthTool } = await import("../sh.iva/extension/tools/synthesize.ts");
  const { default: speakTool } = await import("../sh.iva/extension/tools/speak.ts");
  const { ports } = await import("../sh.iva/extension/lib/orders.ts");
  const { openLedger } = await import("../sh.iva/extension/lib/ledger.ts");
  const { sweepArtifacts } = await import("../sh.iva/extension/lib/artifacts.ts");
  const helperStore = await import(pathToFileURL(join(ivaRoot, "agent/lib/helper-store.ts")).href);

  const prevGate = ports.gate;
  const prevRowFor = ports.rowFor;
  const prevFetch = globalThis.fetch;
  const prevTick = (ports as { tick?: () => Promise<void> }).tick;
  let sendVoiceCalls = 0;
  let pendingRunner: Promise<void> = Promise.resolve();
  t.after(async () => {
    await pendingRunner;
    ports.gate = prevGate;
    ports.rowFor = prevRowFor;
    globalThis.fetch = prevFetch;
    if (prevTick) (ports as { tick?: () => Promise<void> }).tick = prevTick;
  });
  ports.gate = async () => {};
  ports.rowFor = (id: string) => helperStore.getHelper(id);
  globalThis.fetch = async (url, init) => {
    if (String(url).includes("/sendVoice")) {
      sendVoiceCalls += 1;
      return new Response(
        JSON.stringify({ ok: true, result: { message_id: 900 + sendVoiceCalls, chat: { id: 1001 }, voice: { duration: 1 } } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return prevFetch(url, init);
  };

  // Isolated background runner: reads ONLY helperStore pending row (task + may), NO closure over multilineText!
  const runIsolatedWorker = async (): Promise<void> => {
    const state = await helperStore.readHelpers();
    for (const row of state.rows) {
      if (row.status !== "pending" || row.run) continue;
      const nowMs = Date.now();
      const claimed = await helperStore.claimHelper(row.id, { ownerStartedAt: nowMs }, nowMs);
      if (!claimed?.run) continue;
      await helperStore.recordHelperSession(row.id, claimed.run.firedAt, `sess-bg-${row.id}`);
      const taskIdMatch = /iva_tts_net:synthesize:([A-Za-z0-9._-]{1,64})/.exec(row.may ?? "");
      const workerCtx = {
        session: {
          id: `sess-bg-${row.id}`,
          turn: { id: `turn-bg-${row.id}` },
          auth: {
            initiator: {
              authenticator: "iva-bearer",
              principalType: "service",
              principalId: "iva-internal-client",
              attributes: { iva_turn: "helper", iva_helper: row.id },
            },
            current: {
              authenticator: "iva-bearer",
              principalType: "service",
              principalId: "iva-internal-client",
              attributes: { iva_turn: "helper", iva_helper: row.id },
            },
          },
        },
      };
      // Helper passes ONLY taskId parsed from row.may — NO text variable supplied externally!
      await synthTool.execute(
        { ...(taskIdMatch ? { taskId: taskIdMatch[1] } : {}) },
        workerCtx as never,
      );
      await helperStore.finalizeHelper(
        row.id,
        { kind: "running", firedAt: claimed.run.firedAt },
        { outcome: "done", summary: "done", reason: null, model: "test", steps: 1, tokens: 1 },
        Date.now(),
      );
    }
  };
  (ports as { tick?: () => Promise<void> }).tick = () => {
    pendingRunner = runIsolatedWorker();
    return pendingRunner;
  };

  const makeOwnerCtx = (sessionId: string) => ({
    session: {
      id: sessionId,
      turn: { id: `turn-${sessionId}` },
      auth: {
        initiator: {
          authenticator: "telegram-webhook",
          principalType: "user",
          principalId: "telegram:1001",
          attributes: { chat_id: "1001", user_id: "1001", chat_type: "private", message_id: "77", voice_intent: "new" },
        },
        current: {
          authenticator: "telegram-webhook",
          principalType: "user",
          principalId: "telegram:1001",
          attributes: { chat_id: "1001", user_id: "1001", chat_type: "private", message_id: "77", voice_intent: "new" },
        },
      },
    },
  });
  const ownerCtx = makeOwnerCtx("sess-private-text-owner");
  const foreignOwnerCtx = makeOwnerCtx("sess-private-text-foreign");

  const multilineText = "Первая строка.\n\nВторая строка: ноль целых пять десятых!\nТретья строка.";
  const queued = (await synthTool.execute(
    { text: multilineText, voice: "aidar.local", background: true },
    ownerCtx as never,
  )) as { ok: boolean; queued?: boolean; code: string; job?: string; sendAuthorized?: boolean };
  assert.equal(queued.ok, true);
  assert.equal(queued.queued, true);
  const hid = String(queued.job);
  assert.match(hid, /^h-[0-9a-f]{6}$/u);

  // Verify plaintext is NOT leaked into helpers.json
  const rowBefore = await helperStore.getHelper(hid);
  assert.ok(rowBefore);
  assert.equal(rowBefore.task.includes("Первая строка"), false, "plaintext must not be stored in helpers.json task");

  // Wait for isolated background worker to finish
  await pendingRunner;
  if (synthCalls === 0) {
    await runIsolatedWorker();
  }

  // Exact multiline text must have reached Silero verbatim with 1 synthesis call
  assert.equal(synthCalls, 1, "isolated helper must synthesize exact text from closed store");
  const parsedBody = JSON.parse(receivedBodies[0]) as { text?: string };
  assert.equal(parsedBody.text, multilineText);

  // Closed store must scrub plaintext after completion
  const { dataDir: pluginDataDir } = await import("../sh.iva/extension/lib/voice.ts");
  const pluginData = pluginDataDir();
  const ledger = openLedger(pluginData);
  try {
    const jobRow = ledger.db.prepare("SELECT text, status, artifactHandle FROM synthesis_jobs WHERE taskId = ?").get(hid) as
      | { text: string | null; status: string; artifactHandle: string | null }
      | undefined;
    assert.ok(jobRow);
    assert.equal(jobRow.text, null, "plaintext must be scrubbed after completion");
    assert.equal(jobRow.status, "completed");
    assert.match(String(jobRow.artifactHandle), ARTIFACT_HANDLE_RE);
  } finally {
    ledger.close();
  }

  // Original owner retrieves usable audioHandle via taskId (without auto-sending)
  const retrieved = (await synthTool.execute(
    { taskId: hid },
    ownerCtx as never,
  )) as { ok: boolean; code: string; audioHandle?: string; sendAuthorized?: boolean };
  assert.equal(retrieved.ok, true);
  assert.equal(retrieved.code, "SYNTHESIZED");
  assert.equal(retrieved.sendAuthorized, false);
  const handle = String(retrieved.audioHandle);
  assert.match(handle, ARTIFACT_HANDLE_RE);
  assert.equal(sendVoiceCalls, 0, "background synthesis and retrieval must not auto-send");

  // Foreign owner session MUST be rejected on both synthesize(taskId) and speak(audioHandle)
  const foreignRetrieve = (await synthTool.execute(
    { taskId: hid },
    foreignOwnerCtx as never,
  )) as { ok: boolean; code: string };
  assert.equal(foreignRetrieve.ok, false);
  assert.equal(foreignRetrieve.code, "ARTIFACT_INVALID");

  const foreignSpeak = (await speakTool.execute(
    { source: "new", text: multilineText, audioHandle: handle },
    foreignOwnerCtx as never,
  )) as { ok: boolean; code: string };
  assert.equal(foreignSpeak.ok, false);
  assert.equal(foreignSpeak.code, "ARTIFACT_INVALID");
  assert.equal(sendVoiceCalls, 0);

  // Original owner uses the handle in ordinary speak with 0 additional synthesis calls
  const ownerSpeak = (await speakTool.execute(
    { source: "new", text: multilineText, audioHandle: handle },
    ownerCtx as never,
  )) as { ok: boolean; code?: string };
  assert.equal(ownerSpeak.ok, true);
  assert.equal(synthCalls, 1, "must reuse synthesized handle with 0 new synthesis calls");
  assert.equal(sendVoiceCalls, 1);

  // Expired synthesis_jobs row is purged and scrubbed by sweepArtifacts
  const ledger2 = openLedger(pluginData);
  try {
    ledger2.db.prepare(
      `INSERT INTO synthesis_jobs(
        taskId, owner, ownerSessionId, text, textSha256, voice, artifactHandle, status, created, expires, updated
      ) VALUES('h-dead01', '1001', 'sess-private-text-owner', 'expired-secret', '0000000000000000000000000000000000000000000000000000000000000000', 'aidar.local', NULL, 'pending', 1, 2, 1)`,
    ).run();
  } finally {
    ledger2.close();
  }
  sweepArtifacts(pluginData, { nowMs: 1000 });
  const ledger3 = openLedger(pluginData);
  try {
    const gone = ledger3.db.prepare("SELECT * FROM synthesis_jobs WHERE taskId = 'h-dead01'").get();
    assert.equal(gone, undefined, "expired synthesis_jobs row must be deleted");
  } finally {
    ledger3.close();
  }
});

test("concurrent helpers render once and replay the completed recording across process restarts", async (t) => {
  const ivaRoot = resolve(import.meta.dirname, "../../../iva");
  if (!existsSync(join(ivaRoot, "agent/lib/helper-store.ts"))) {
    t.skip("sibling IVA checkout not present");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "iva-tts-concurrent-claim-"));
  const prevEnv = { ...process.env };
  const prevCwd = process.cwd();
  t.after(() => {
    process.chdir(prevCwd);
    process.env = prevEnv;
    rmSync(dir, { recursive: true, force: true });
  });

  process.env.ASSISTANT_DATA_DIR = dir;
  process.env.TELEGRAM_ALLOWED_USER_IDS = "1001";
  process.env.TELEGRAM_BOT_TOKEN = "9900:mock-token";
  const configPath = (process.env.IVA_TTS_NET_CONFIG = join(dir, "services.json"));
  const tls = makeTlsFixture(dir);
  const realAudio = makeRealOggOpus(1);

  let synthCalls = 0;
  let holdNext = false;
  let releaseBarrier!: () => void;
  let requestArrived!: () => void;
  let barrierPromise = new Promise<void>((res) => { releaseBarrier = res; });
  let arrivedPromise = new Promise<void>((res) => { requestArrived = res; });
  const resetBarrier = () => {
    barrierPromise = new Promise<void>((res) => { releaseBarrier = res; });
    arrivedPromise = new Promise<void>((res) => { requestArrived = res; });
  };

  let hangForever = false;
  const server = createHttpsServer({ key: readFileSync(tls.key), cert: readFileSync(tls.cert) }, (req, res) => {
    req.resume();
    req.on("end", async () => {
      synthCalls += 1;
      if (hangForever) {
        requestArrived();
        return; // intentionally keep open until SIGKILL
      }
      if (holdNext) {
        holdNext = false;
        requestArrived();
        await barrierPromise;
      }
      res.writeHead(200, { "Content-Type": "audio/ogg", "X-Silero-Server-Id": "concurrent-claim-srv" });
      res.end(realAudio);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const port = (server.address() as { port: number }).port;
  writeFileSync(
    configPath,
    JSON.stringify({
      services: [
        {
          type: "silero",
          name: "LocalSilero",
          url: `https://127.0.0.1:${port}/v1/speech`,
          login: "iva",
          tokenFile: join(dir, "token"),
          caFile: tls.cert,
          scope: "internal",
          cost: "free",
          access: "private",
          timeoutMs: 5000,
        },
      ],
    }),
  );

  process.chdir(ivaRoot);
  const { default: synthTool } = await import("../sh.iva/extension/tools/synthesize.ts");
  const { ports } = await import("../sh.iva/extension/lib/orders.ts");
  const { openLedger } = await import("../sh.iva/extension/lib/ledger.ts");
  const { dataDir: pluginDataDir } = await import("../sh.iva/extension/lib/voice.ts");
  const helperStore = await import(pathToFileURL(join(ivaRoot, "agent/lib/helper-store.ts")).href);

  const prevGate = ports.gate;
  const prevRowFor = ports.rowFor;
  const prevTick = ports.tick;
  t.after(() => {
    ports.gate = prevGate;
    ports.rowFor = prevRowFor;
    ports.tick = prevTick;
  });
  ports.gate = async () => {};
  ports.rowFor = (id: string) => helperStore.getHelper(id);
  ports.tick = async () => {};

  const ownerCtx = {
    session: {
      id: "sess-concurrent-claim-owner",
      turn: { id: "turn-concurrent-claim-owner" },
      auth: {
        initiator: {
          authenticator: "telegram-webhook",
          principalType: "user",
          principalId: "telegram:1001",
          attributes: { chat_id: "1001", user_id: "1001", chat_type: "private", message_id: "11" },
        },
        current: {
          authenticator: "telegram-webhook",
          principalType: "user",
          principalId: "telegram:1001",
          attributes: { chat_id: "1001", user_id: "1001", chat_type: "private", message_id: "11" },
        },
      },
    },
  };
  const makeHelperCtx = (hid: string, sessId: string, abortSignal?: AbortSignal) => ({
    session: {
      id: sessId,
      turn: { id: `turn-${hid}` },
      auth: {
        initiator: {
          authenticator: "iva-bearer",
          principalType: "service",
          principalId: "iva-internal-client",
          attributes: { iva_turn: "helper", iva_helper: hid },
        },
        current: {
          authenticator: "iva-bearer",
          principalType: "service",
          principalId: "iva-internal-client",
          attributes: { iva_turn: "helper", iva_helper: hid },
        },
      },
    },
    ...(abortSignal ? { abortSignal } : {}),
  });

  // (a-d) Concurrent calls with barrier + failing rival call (aborted / mismatched voice)
  const text = "Параллельный синтез без двойного списания";
  const queued = (await synthTool.execute(
    { text, voice: "aidar.local", background: true },
    ownerCtx as never,
  )) as { ok: boolean; job?: string };
  assert.equal(queued.ok, true);
  const hid = String(queued.job);
  const nowMs = Date.now();
  const claimed = await helperStore.claimHelper(hid, { ownerStartedAt: nowMs }, nowMs);
  assert.ok(claimed?.run);
  await helperStore.recordHelperSession(hid, claimed.run.firedAt, "sess-concurrent-claim-helper");

  resetBarrier();
  holdNext = true;
  const initialRender = synthTool.execute({ taskId: hid }, makeHelperCtx(hid, "sess-concurrent-claim-helper") as never) as Promise<{
    ok: boolean;
    code: string;
    audioHandle?: string;
    replayed?: boolean;
  }>;
  await arrivedPromise;
  assert.equal(synthCalls, 1, "first call must be at provider barrier");

  // Second concurrent call while first is in flight
  const concurrentAttempt = (await synthTool.execute(
    { taskId: hid },
    makeHelperCtx(hid, "sess-concurrent-claim-helper") as never,
  )) as { ok: boolean; inProgress?: boolean; code: string };
  // Third concurrent call with already-aborted signal / bad voice must NOT cancel active attempt
  const ac = new AbortController();
  ac.abort();
  const abortedAttempt = (await synthTool.execute(
    { taskId: hid, voice: "kseniya.local" },
    makeHelperCtx(hid, "sess-concurrent-claim-helper", ac.signal) as never,
  )) as { ok: boolean; code: string };
  assert.equal(abortedAttempt.ok, false);
  assert.equal(concurrentAttempt.ok, false, "concurrent call must NOT launch a second provider request");
  assert.equal(concurrentAttempt.inProgress, true);
  assert.equal(concurrentAttempt.code, "RENDERING");
  assert.equal(synthCalls, 1, "must have exactly 1 provider call during concurrency");

  releaseBarrier();
  const renderResult = await initialRender;
  assert.equal(renderResult.ok, true);
  assert.equal(renderResult.code, "SYNTHESIZED");
  const renderedHandle = String(renderResult.audioHandle);
  assert.match(renderedHandle, ARTIFACT_HANDLE_RE);
  assert.equal(synthCalls, 1);

  const pluginData = pluginDataDir();
  const artFiles = readdirSync(join(pluginData, "artifacts")).filter((f) => f.endsWith(".ogg"));
  assert.equal(artFiles.length, 1, "exactly 1 artifact file must be stored");

  // (e) Sequential helper repeat & owner retrieval return the exact same handle with 0 new calls
  const helperRepeat = (await synthTool.execute(
    { taskId: hid },
    makeHelperCtx(hid, "sess-concurrent-claim-helper") as never,
  )) as { ok: boolean; replayed?: boolean; audioHandle?: string };
  assert.equal(helperRepeat.ok, true);
  assert.equal(helperRepeat.replayed, true);
  assert.equal(helperRepeat.audioHandle, renderedHandle);

  const ownerRes = (await synthTool.execute(
    { taskId: hid },
    ownerCtx as never,
  )) as { ok: boolean; code: string; audioHandle?: string };
  assert.equal(ownerRes.ok, true);
  assert.equal(ownerRes.code, "SYNTHESIZED");
  assert.equal(ownerRes.audioHandle, renderedHandle);
  assert.equal(synthCalls, 1);

  // (f) Delayed failure update from stale attempt cannot overwrite completed row
  const ledger = openLedger(pluginData);
  try {
    const stale = ledger.db.prepare(
      "UPDATE synthesis_jobs SET status = 'failed', errorCode = 'SYNTHESIS', text = NULL WHERE taskId = ? AND status IN ('running', 'dispatching') AND attemptId = 'stale-attempt'",
    ).run(hid);
    assert.equal(stale.changes, 0);
    const row = ledger.db.prepare("SELECT status, artifactHandle, text FROM synthesis_jobs WHERE taskId = ?").get(hid) as {
      status: string;
      artifactHandle: string | null;
      text: string | null;
    };
    assert.equal(row.status, "completed");
    assert.equal(row.artifactHandle, renderedHandle);
    assert.equal(row.text, null);
  } finally {
    ledger.close();
  }

  // (g) Real child process SIGKILL while request is in flight -> dead PID dispatching transitions to uncertain (0 retries)
  const queued2 = (await synthTool.execute(
    { text: "Запрос прерванный сигналом", voice: "aidar.local", background: true },
    ownerCtx as never,
  )) as { ok: boolean; job?: string };
  assert.equal(queued2.ok, true);
  const hid2 = String(queued2.job);
  const claimed2 = await helperStore.claimHelper(hid2, { ownerStartedAt: Date.now() }, Date.now());
  assert.ok(claimed2?.run);
  await helperStore.recordHelperSession(hid2, claimed2.run.firedAt, "sess-concurrent-claim-kill");

  resetBarrier();
  hangForever = true;
  const synthBeforeKill = synthCalls;
  const synthToolPath = resolve(import.meta.dirname, "../sh.iva/extension/tools/synthesize.ts");
  const childCode = `
    import { registerHooks } from "node:module";
    import { readFileSync } from "node:fs";
    import { join } from "node:path";
    const coreDir = ${JSON.stringify(join(ivaRoot, "packages/iva-core"))};
    const pkg = JSON.parse(readFileSync(join(coreDir, "package.json"), "utf8"));
    const map = Object.fromEntries(Object.entries(pkg.exports).map(([k, v]) => [k === "." ? "eve" : "eve/" + k.slice(2), join(coreDir, v.default ?? v)]));
    registerHooks({ resolve(spec, ctx, next) { if (spec in map) return { url: new URL("file://" + map[spec]).href, shortCircuit: true }; return next(spec, ctx); } });
    const { default: synthTool } = await import(${JSON.stringify(pathToFileURL(synthToolPath).href)});
    const { ports } = await import(${JSON.stringify(pathToFileURL(resolve(import.meta.dirname, "../sh.iva/extension/lib/orders.ts")).href)});
    const helperStore = await import(${JSON.stringify(pathToFileURL(join(ivaRoot, "agent/lib/helper-store.ts")).href)});
    ports.gate = async () => {};
    ports.rowFor = (id) => helperStore.getHelper(id);
    await synthTool.execute(
      { taskId: ${JSON.stringify(hid2)} },
      {
        session: {
          id: "sess-concurrent-claim-kill",
          turn: { id: "turn-kill" },
          auth: {
            initiator: { authenticator: "iva-bearer", principalType: "service", principalId: "iva-internal-client", attributes: { iva_turn: "helper", iva_helper: ${JSON.stringify(hid2)} } },
            current: { authenticator: "iva-bearer", principalType: "service", principalId: "iva-internal-client", attributes: { iva_turn: "helper", iva_helper: ${JSON.stringify(hid2)} } },
          },
        },
      },
    );
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", childCode], {
    cwd: ivaRoot,
    env: { ...process.env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  await arrivedPromise;
  child.kill("SIGKILL");
  await once(child, "exit");
  assert.equal(synthCalls, synthBeforeKill + 1);
  hangForever = false;

  const afterKillHelper = (await synthTool.execute(
    { taskId: hid2 },
    makeHelperCtx(hid2, "sess-concurrent-claim-kill") as never,
  )) as { ok: boolean; code: string };
  assert.equal(afterKillHelper.ok, false);
  assert.equal(afterKillHelper.code, "UNCONFIRMED", "interrupted dispatching request must become UNCONFIRMED without retry");
  assert.equal(synthCalls, synthBeforeKill + 1, "must NOT retry interrupted provider request");

  const afterKillOwner = (await synthTool.execute(
    { taskId: hid2 },
    ownerCtx as never,
  )) as { ok: boolean; code: string };
  assert.equal(afterKillOwner.ok, false);
  assert.equal(afterKillOwner.code, "UNCONFIRMED");

  const ledger2 = openLedger(pluginData);
  try {
    const row2 = ledger2.db.prepare("SELECT status, text, errorCode FROM synthesis_jobs WHERE taskId = ?").get(hid2) as {
      status: string;
      text: string | null;
      errorCode: string | null;
    };
    assert.equal(row2.status, "uncertain");
    assert.equal(row2.text, null);
    assert.equal(row2.errorCode, "UNCONFIRMED");
  } finally {
    ledger2.close();
  }
});

test("authorization, cancellation, provider and storage failures terminate the job and clear its text", async (t) => {
  const ivaRoot = resolve(import.meta.dirname, "../../../iva");
  if (!existsSync(join(ivaRoot, "agent/lib/helper-store.ts"))) {
    t.skip("sibling IVA checkout not present");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "iva-tts-job-failure-"));
  const prevEnv = { ...process.env };
  const prevCwd = process.cwd();
  const artifactsPath = join(dir, "plugins", "iva-tts-net", "artifacts");
  t.after(() => {
    try { chmodSync(artifactsPath, 0o700); } catch { /* ignore */ }
    process.chdir(prevCwd);
    process.env = prevEnv;
    rmSync(dir, { recursive: true, force: true });
  });

  process.env.ASSISTANT_DATA_DIR = dir;
  process.env.TELEGRAM_ALLOWED_USER_IDS = "1001";
  process.env.TELEGRAM_BOT_TOKEN = "9900:mock-token";
  const configPath = (process.env.IVA_TTS_NET_CONFIG = join(dir, "services.json"));
  const tls = makeTlsFixture(dir);
  const realAudio = makeRealOggOpus(1);
  let synthCalls = 0;
  let serverStatus = 200;
  let onBeforeReply: (() => void) | null = null;
  const server = createHttpsServer({ key: readFileSync(tls.key), cert: readFileSync(tls.cert) }, (req, res) => {
    req.resume();
    req.on("end", () => {
      synthCalls += 1;
      onBeforeReply?.();
      if (serverStatus !== 200) {
        res.writeHead(serverStatus, { "Content-Type": "text/plain" });
        res.end("upstream failure");
        return;
      }
      res.writeHead(200, { "Content-Type": "audio/ogg", "X-Silero-Server-Id": "job-failure-srv" });
      res.end(realAudio);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const port = (server.address() as { port: number }).port;
  writeFileSync(
    configPath,
    JSON.stringify({
      services: [
        {
          type: "silero",
          name: "LocalSilero",
          url: `https://127.0.0.1:${port}/v1/speech`,
          login: "iva",
          tokenFile: join(dir, "token"),
          caFile: tls.cert,
          scope: "internal",
          cost: "free",
          access: "private",
          timeoutMs: 5000,
        },
      ],
    }),
  );

  process.chdir(ivaRoot);
  const { default: synthTool } = await import("../sh.iva/extension/tools/synthesize.ts");
  const { ports } = await import("../sh.iva/extension/lib/orders.ts");
  const { openLedger } = await import("../sh.iva/extension/lib/ledger.ts");
  const { dataDir: pluginDataDir } = await import("../sh.iva/extension/lib/voice.ts");
  const helperStore = await import(pathToFileURL(join(ivaRoot, "agent/lib/helper-store.ts")).href);

  const prevGate = ports.gate;
  const prevRowFor = ports.rowFor;
  const prevTick = ports.tick;
  let gateShouldThrow = false;
  t.after(() => {
    try { chmodSync(join(pluginDataDir(), "artifacts"), 0o700); } catch { /* ignore */ }
    ports.gate = prevGate;
    ports.rowFor = prevRowFor;
    ports.tick = prevTick;
  });
  ports.gate = async () => { if (gateShouldThrow) throw new Error("blocked"); };
  ports.rowFor = (id: string) => helperStore.getHelper(id);
  ports.tick = async () => {};

  const ownerCtx = {
    session: {
      id: "sess-job-failure-owner",
      turn: { id: "turn-job-failure-owner" },
      auth: {
        initiator: {
          authenticator: "telegram-webhook",
          principalType: "user",
          principalId: "telegram:1001",
          attributes: { chat_id: "1001", user_id: "1001", chat_type: "private", message_id: "12" },
        },
        current: {
          authenticator: "telegram-webhook",
          principalType: "user",
          principalId: "telegram:1001",
          attributes: { chat_id: "1001", user_id: "1001", chat_type: "private", message_id: "12" },
        },
      },
    },
  };
  const makeClaimedHelper = async (text: string) => {
    const q = (await synthTool.execute({ text, voice: "aidar.local", background: true }, ownerCtx as never)) as {
      ok: boolean;
      job?: string;
    };
    assert.equal(q.ok, true);
    const hid = String(q.job);
    const claimed = await helperStore.claimHelper(hid, { ownerStartedAt: Date.now() }, Date.now());
    assert.ok(claimed?.run);
    await helperStore.recordHelperSession(hid, claimed.run.firedAt, `sess-${hid}`);
    const ctx = {
      session: {
        id: `sess-${hid}`,
        turn: { id: `turn-${hid}` },
        auth: {
          initiator: { authenticator: "iva-bearer", principalType: "service", principalId: "iva-internal-client", attributes: { iva_turn: "helper", iva_helper: hid } },
          current: { authenticator: "iva-bearer", principalType: "service", principalId: "iva-internal-client", attributes: { iva_turn: "helper", iva_helper: hid } },
        },
      },
    };
    return { hid, firedAt: claimed.run.firedAt, ctx };
  };
  const finalizeJob = async (hid: string, firedAt: number, outcome: "done" | "failed" = "done") => {
    await helperStore.finalizeHelper(
      hid,
      { kind: "running", firedAt },
      { outcome, summary: outcome === "done" ? "done" : null, reason: outcome === "done" ? null : "test", model: "test", steps: 1, tokens: 1 },
      Date.now(),
    );
  };
  const finalize = async (hid: string, firedAt: number) => {
    await helperStore.finalizeHelper(
      hid,
      { kind: "running", firedAt },
      { outcome: "failed", summary: null, reason: "test", model: "test", steps: 1, tokens: 1 },
      Date.now(),
    );
  };
  const pluginData = pluginDataDir();
  const inspectJob = (hid: string) => {
    const ledger = openLedger(pluginData);
    try {
      const r = ledger.db.prepare("SELECT status, length(text) AS textLen, errorCode FROM synthesis_jobs WHERE taskId = ?").get(hid) as {
        status: string;
        textLen: number | null;
        errorCode: string | null;
      };
      return { status: r.status, textLen: r.textLen, errorCode: r.errorCode };
    } finally {
      ledger.close();
    }
  };

  // (a) Gate failure during helper run
  gateShouldThrow = false;
  const gJob = await makeClaimedHelper("Текст для проверки отказа фильтра безопасности");
  gateShouldThrow = true;
  const gHelper = (await synthTool.execute({ taskId: gJob.hid }, gJob.ctx as never)) as { ok: boolean; code: string };
  await finalize(gJob.hid, gJob.firedAt);
  gateShouldThrow = false;
  assert.equal(gHelper.ok, false);
  assert.equal(gHelper.code, "BLOCKED");
  assert.equal(synthCalls, 0);
  const gRow = inspectJob(gJob.hid);
  assert.equal(gRow.status, "failed", "gate failure must mark job failed instead of leaving pending");
  assert.equal(gRow.textLen, null, "gate failure must scrub plaintext");
  const gOwner = (await synthTool.execute({ taskId: gJob.hid }, ownerCtx as never)) as { ok: boolean; code: string };
  assert.equal(gOwner.ok, false);
  assert.equal(gOwner.code, "BLOCKED");

  // (b) Pre-dispatch cancellation
  const cJob = await makeClaimedHelper("Текст отменённый до обращения к провайдеру");
  const ac = new AbortController();
  ac.abort();
  const cHelper = (await synthTool.execute(
    { taskId: cJob.hid },
    { ...cJob.ctx, abortSignal: ac.signal } as never,
  )) as { ok: boolean; code: string };
  await finalize(cJob.hid, cJob.firedAt);
  assert.equal(cHelper.ok, false);
  assert.equal(cHelper.code, "CANCELLED");
  assert.equal(synthCalls, 0);
  const cRow = inspectJob(cJob.hid);
  assert.equal(cRow.status, "failed");
  assert.equal(cRow.textLen, null);
  const cOwner = (await synthTool.execute({ taskId: cJob.hid }, ownerCtx as never)) as { ok: boolean; code: string };
  assert.equal(cOwner.ok, false);
  assert.equal(cOwner.code, "CANCELLED");

  // (c) Provider HTTP 500
  const pJob = await makeClaimedHelper("Текст для проверки ошибки провайдера");
  serverStatus = 500;
  const pHelper = (await synthTool.execute({ taskId: pJob.hid }, pJob.ctx as never)) as { ok: boolean; code: string };
  serverStatus = 200;
  assert.equal(pHelper.ok, false);
  assert.equal(pHelper.code, "SYNTHESIS");
  assert.equal(synthCalls, 1);
  const pRow = inspectJob(pJob.hid);
  assert.equal(pRow.status, "failed");
  assert.equal(pRow.textLen, null);
  const pOwner = (await synthTool.execute({ taskId: pJob.hid }, ownerCtx as never)) as { ok: boolean; code: string };
  assert.equal(pOwner.ok, false);
  assert.equal(pOwner.code, "SYNTHESIS");
  const pRetry = (await synthTool.execute({ taskId: pJob.hid }, pJob.ctx as never)) as { ok: boolean; code: string };
  assert.equal(pRetry.ok, false);
  assert.equal(synthCalls, 1, "failed provider call must not retry automatically");

  // (d) Artifact persistence failure after provider 200
  const sJob = await makeClaimedHelper("Текст для проверки сбоя сохранения артефакта");
  const realArtifactsDir = join(pluginData, "artifacts");
  mkdirSync(realArtifactsDir, { recursive: true, mode: 0o700 });
  onBeforeReply = () => { chmodSync(realArtifactsDir, 0o500); };
  const sHelper = (await synthTool.execute({ taskId: sJob.hid }, sJob.ctx as never)) as { ok: boolean; code: string };
  onBeforeReply = null;
  chmodSync(realArtifactsDir, 0o700);
  assert.equal(sHelper.ok, false);
  assert.equal(sHelper.code, "STORAGE");
  assert.equal(synthCalls, 2);
  const sRow = inspectJob(sJob.hid);
  assert.equal(sRow.status, "failed");
  assert.equal(sRow.textLen, null);
  const sOwner = (await synthTool.execute({ taskId: sJob.hid }, ownerCtx as never)) as { ok: boolean; code: string };
  assert.equal(sOwner.ok, false);
  assert.equal(sOwner.code, "STORAGE");
  const sRetry = (await synthTool.execute({ taskId: sJob.hid }, sJob.ctx as never)) as { ok: boolean; code: string };
  assert.equal(sRetry.ok, false);
  assert.equal(synthCalls, 2, "must not re-call provider after artifact persistence failure");

  // (e) Helper terminated without calling synthesize -> owner poll reconciles to JOB_STOPPED & scrubs plaintext
  const tJob = await makeClaimedHelper("Текст helper который завершился без синтеза");
  await finalize(tJob.hid, tJob.firedAt);
  const tOwner = (await synthTool.execute({ taskId: tJob.hid }, ownerCtx as never)) as { ok: boolean; code: string };
  assert.equal(tOwner.ok, false);
  assert.equal(tOwner.code, "JOB_STOPPED");
  const tRow = inspectJob(tJob.hid);
  assert.equal(tRow.status, "failed");
  assert.equal(tRow.textLen, null);
});

test("lost paid synthesis responses stop fallback and leave the job unconfirmed", async (t) => {
  const ivaRoot = resolve(import.meta.dirname, "../../../iva");
  if (!existsSync(join(ivaRoot, "agent/lib/helper-store.ts"))) {
    t.skip("sibling IVA checkout not present");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "iva-tts-paid-disconnect-"));
  const prevEnv = { ...process.env };
  const prevCwd = process.cwd();
  t.after(() => {
    process.chdir(prevCwd);
    process.env = prevEnv;
    rmSync(dir, { recursive: true, force: true });
  });

  process.env.ASSISTANT_DATA_DIR = dir;
  process.env.TELEGRAM_ALLOWED_USER_IDS = "1001";
  process.env.TELEGRAM_BOT_TOKEN = "9900:mock-token";
  const configPath = (process.env.IVA_TTS_NET_CONFIG = join(dir, "services.json"));
  const tls = makeTlsFixture(dir);
  const realAudio = makeRealOggOpus(1);
  writeFileSync(join(dir, "token"), "a".repeat(40));

  let primaryMode: "drop" | "timeout" = "drop";
  const receivedPaths: string[] = [];
  const server = createHttpsServer({ key: readFileSync(tls.key), cert: readFileSync(tls.cert) }, (req, res) => {
    req.resume();
    req.on("end", () => {
      if (req.method === "GET" && req.url === "/health") { res.writeHead(204).end(); return; }
      const path = req.url ?? "";
      receivedPaths.push(path);
      if (path === "/v1/speech") {
        if (primaryMode === "drop") {
          req.socket.destroy();
          return;
        }
        // timeout: hold open after full POST body received
        return;
      }
      res.writeHead(200, { "Content-Type": "audio/ogg", "X-Silero-Server-Id": "paid-disconnect-fb" });
      res.end(realAudio);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const port = (server.address() as { port: number }).port;

  // Allocate and immediately close a local port to deterministically trigger ECONNREFUSED pre-dispatch
  const deadServer = createHttpsServer({ key: readFileSync(tls.key), cert: readFileSync(tls.cert) });
  deadServer.listen(0, "127.0.0.1");
  await once(deadServer, "listening");
  const deadPort = (deadServer.address() as { port: number }).port;
  deadServer.close();
  await once(deadServer, "close");

  const writeConfig = (services: Array<{ name: string; url: string; timeoutMs?: number }>) => {
    writeFileSync(
      configPath,
      JSON.stringify({
        services: services.map((s) => ({
          type: "silero",
          name: s.name,
          url: s.url,
          login: "iva",
          tokenFile: join(dir, "token"),
          caFile: tls.cert,
          scope: "internal",
          cost: "paid",
          access: "private",
          timeoutMs: s.timeoutMs ?? 1000,
        })),
      }),
    );
  };

  process.chdir(ivaRoot);
  const { default: synthTool } = await import("../sh.iva/extension/tools/synthesize.ts");
  const { ports } = await import("../sh.iva/extension/lib/orders.ts");
  const { openLedger } = await import("../sh.iva/extension/lib/ledger.ts");
  const { dataDir: pluginDataDir } = await import("../sh.iva/extension/lib/voice.ts");
  const helperStore = await import(pathToFileURL(join(ivaRoot, "agent/lib/helper-store.ts")).href);

  const prevGate = ports.gate;
  const prevRowFor = ports.rowFor;
  const prevTick = ports.tick;
  t.after(() => {
    ports.gate = prevGate;
    ports.rowFor = prevRowFor;
    ports.tick = prevTick;
  });
  ports.gate = async () => {};
  ports.rowFor = (id: string) => helperStore.getHelper(id);
  ports.tick = async () => {};

  const ownerCtx = {
    session: {
      id: "sess-paid-disconnect-owner",
      turn: { id: "turn-paid-disconnect-owner" },
      auth: {
        initiator: { authenticator: "telegram-webhook", principalType: "user", principalId: "telegram:1001", attributes: { chat_id: "1001", user_id: "1001", chat_type: "private", message_id: "21" } },
        current: { authenticator: "telegram-webhook", principalType: "user", principalId: "telegram:1001", attributes: { chat_id: "1001", user_id: "1001", chat_type: "private", message_id: "21" } },
      },
    },
  };
  const makeClaimedPaidJob = async (text: string) => {
    const q = (await synthTool.execute({ text, voice: "aidar.local", cost: "paid", background: true }, ownerCtx as never)) as {
      ok: boolean;
      job?: string;
    };
    assert.equal(q.ok, true);
    const hid = String(q.job);
    const claimed = await helperStore.claimHelper(hid, { ownerStartedAt: Date.now() }, Date.now());
    assert.ok(claimed?.run);
    await helperStore.recordHelperSession(hid, claimed.run.firedAt, `sess-${hid}`);
    const ctx = {
      session: {
        id: `sess-${hid}`,
        turn: { id: `turn-${hid}` },
        auth: {
          initiator: { authenticator: "iva-bearer", principalType: "service", principalId: "iva-internal-client", attributes: { iva_turn: "helper", iva_helper: hid } },
          current: { authenticator: "iva-bearer", principalType: "service", principalId: "iva-internal-client", attributes: { iva_turn: "helper", iva_helper: hid } },
        },
      },
    };
    return { hid, firedAt: claimed.run.firedAt, ctx };
  };
  const finalizePaidJob = async (hid: string, firedAt: number, outcome: "done" | "failed" = "failed") => {
    await helperStore.finalizeHelper(
      hid,
      { kind: "running", firedAt },
      { outcome, summary: outcome === "done" ? "done" : null, reason: outcome === "done" ? null : "test", model: "test", steps: 1, tokens: 1 },
      Date.now(),
    );
  };
  const pluginData = pluginDataDir();
  const inspectJob = (hid: string) => {
    const ledger = openLedger(pluginData);
    try {
      const r = ledger.db.prepare("SELECT status, length(text) AS textLen, errorCode FROM synthesis_jobs WHERE taskId = ?").get(hid) as {
        status: string;
        textLen: number | null;
        errorCode: string | null;
      };
      return { status: r.status, textLen: r.textLen, errorCode: r.errorCode };
    } finally {
      ledger.close();
    }
  };

  // (a) Two paid routes + socket destroy after full POST body received
  receivedPaths.length = 0;
  primaryMode = "drop";
  writeConfig([
    { name: "PaidPrimary", url: `https://127.0.0.1:${port}/v1/speech` },
    { name: "PaidFallback", url: `https://127.0.0.1:${port}/v1/speech/fallback` },
  ]);
  const jA = await makeClaimedPaidJob("Платный запрос два маршрута обрыв соединения");
  const rA = (await synthTool.execute({ taskId: jA.hid }, jA.ctx as never)) as { ok: boolean; code: string };
  assert.deepEqual(receivedPaths, ["/v1/speech"], "must NOT fall back to second paid provider after body sent");
  assert.equal(rA.ok, false);
  assert.equal(rA.code, "UNCONFIRMED");
  assert.deepEqual(inspectJob(jA.hid), { status: "uncertain", textLen: null, errorCode: "UNCONFIRMED" });
  const oA = (await synthTool.execute({ taskId: jA.hid }, ownerCtx as never)) as { ok: boolean; code: string };
  assert.equal(oA.ok, false);
  assert.equal(oA.code, "UNCONFIRMED");
  // Repeat helper call must NOT retry
  const repA = (await synthTool.execute({ taskId: jA.hid }, jA.ctx as never)) as { ok: boolean; code: string };
  assert.equal(repA.ok, false);
  assert.equal(repA.code, "UNCONFIRMED");
  assert.deepEqual(receivedPaths, ["/v1/speech"]);

  // Fresh child process simulating restart must also refuse retry
  const synthToolPath = resolve(import.meta.dirname, "../sh.iva/extension/tools/synthesize.ts");
  const ordersPath = resolve(import.meta.dirname, "../sh.iva/extension/lib/orders.ts");
  const restartCode = `
    import { registerHooks } from "node:module";
    import { readFileSync } from "node:fs";
    import { join } from "node:path";
    const coreDir = ${JSON.stringify(join(ivaRoot, "packages/iva-core"))};
    const pkg = JSON.parse(readFileSync(join(coreDir, "package.json"), "utf8"));
    const map = Object.fromEntries(Object.entries(pkg.exports).map(([k, v]) => [k === "." ? "eve" : "eve/" + k.slice(2), join(coreDir, v.default ?? v)]));
    registerHooks({ resolve(spec, ctx, next) { if (spec in map) return { url: new URL("file://" + map[spec]).href, shortCircuit: true }; return next(spec, ctx); } });
    const { default: synthTool } = await import(${JSON.stringify(pathToFileURL(synthToolPath).href)});
    const { ports } = await import(${JSON.stringify(pathToFileURL(ordersPath).href)});
    const hs = await import(${JSON.stringify(pathToFileURL(join(ivaRoot, "agent/lib/helper-store.ts")).href)});
    ports.gate = async () => {};
    ports.rowFor = (id) => hs.getHelper(id);
    const out = await synthTool.execute(
      { taskId: ${JSON.stringify(jA.hid)} },
      { session: { id: ${JSON.stringify(`sess-${jA.hid}`)}, turn: { id: "t-restart" }, auth: { initiator: { authenticator: "iva-bearer", principalType: "service", principalId: "iva-internal-client", attributes: { iva_turn: "helper", iva_helper: ${JSON.stringify(jA.hid)} } }, current: { authenticator: "iva-bearer", principalType: "service", principalId: "iva-internal-client", attributes: { iva_turn: "helper", iva_helper: ${JSON.stringify(jA.hid)} } } } } },
    );
    console.log(JSON.stringify({ ok: out.ok, code: out.code }));
  `;
  const restartOut = await runAsyncNodeScript(restartCode, ivaRoot, { ...process.env });
  const restartParsed = JSON.parse(restartOut.split("\n").pop()!) as { ok: boolean; code: string };
  assert.equal(restartParsed.ok, false);
  assert.equal(restartParsed.code, "UNCONFIRMED");
  assert.deepEqual(receivedPaths, ["/v1/speech"]);
  await finalizePaidJob(jA.hid, jA.firedAt);

  // (b) Single paid route + socket destroy after POST end
  receivedPaths.length = 0;
  primaryMode = "drop";
  writeConfig([{ name: "PaidOnly", url: `https://127.0.0.1:${port}/v1/speech` }]);
  const jB = await makeClaimedPaidJob("Платный запрос один маршрут обрыв соединения");
  const rB = (await synthTool.execute({ taskId: jB.hid }, jB.ctx as never)) as { ok: boolean; code: string };
  assert.deepEqual(receivedPaths, ["/v1/speech"]);
  assert.equal(rB.ok, false);
  assert.equal(rB.code, "UNCONFIRMED");
  assert.deepEqual(inspectJob(jB.hid), { status: "uncertain", textLen: null, errorCode: "UNCONFIRMED" });
  await finalizePaidJob(jB.hid, jB.firedAt);

  // (c) Two paid routes + timeout after POST end
  receivedPaths.length = 0;
  primaryMode = "timeout";
  writeConfig([
    { name: "PaidPrimaryTimeout", url: `https://127.0.0.1:${port}/v1/speech`, timeoutMs: 1000 },
    { name: "PaidFallbackAfterTimeout", url: `https://127.0.0.1:${port}/v1/speech/fallback`, timeoutMs: 1000 },
  ]);
  const jC = await makeClaimedPaidJob("Платный запрос два маршрута тайм-аут ответа");
  const rC = (await synthTool.execute({ taskId: jC.hid }, jC.ctx as never)) as { ok: boolean; code: string };
  assert.deepEqual(receivedPaths, ["/v1/speech"], "timeout after body sent must NOT fall back to second paid provider");
  assert.equal(rC.ok, false);
  assert.equal(rC.code, "UNCONFIRMED");
  assert.deepEqual(inspectJob(jC.hid), { status: "uncertain", textLen: null, errorCode: "UNCONFIRMED" });
  await finalizePaidJob(jC.hid, jC.firedAt);

  // (d) Single paid route + timeout after POST end
  receivedPaths.length = 0;
  primaryMode = "timeout";
  writeConfig([{ name: "PaidSingleTimeout", url: `https://127.0.0.1:${port}/v1/speech`, timeoutMs: 1000 }]);
  const jD = await makeClaimedPaidJob("Платный запрос один маршрут тайм-аут ответа");
  const rD = (await synthTool.execute({ taskId: jD.hid }, jD.ctx as never)) as { ok: boolean; code: string };
  assert.deepEqual(receivedPaths, ["/v1/speech"]);
  assert.equal(rD.ok, false);
  assert.equal(rD.code, "UNCONFIRMED");
  assert.deepEqual(inspectJob(jD.hid), { status: "uncertain", textLen: null, errorCode: "UNCONFIRMED" });
  await finalizePaidJob(jD.hid, jD.firedAt);

  // (e) Safe pre-dispatch fallback preserved (ECONNREFUSED on route 1 -> succeeds on route 2)
  receivedPaths.length = 0;
  writeConfig([
    { name: "PaidClosedPort", url: `https://127.0.0.1:${deadPort}/v1/speech`, timeoutMs: 1000 },
    { name: "PaidHealthyFallback", url: `https://127.0.0.1:${port}/v1/speech/fallback`, timeoutMs: 1000 },
  ]);
  const jE = await makeClaimedPaidJob("Безопасный переход до отправки при отказе соединения");
  const rE = (await synthTool.execute({ taskId: jE.hid }, jE.ctx as never)) as { ok: boolean; code: string; audioHandle?: string };
  assert.equal(rE.ok, true);
  assert.equal(rE.code, "SYNTHESIZED");
  assert.match(String(rE.audioHandle), ARTIFACT_HANDLE_RE);
  assert.deepEqual(receivedPaths, ["/v1/speech/fallback"]);
});

test("transient helper lookup errors do not terminate an active synthesis job", async (t) => {
  const ivaRoot = resolve(import.meta.dirname, "../../../iva");
  if (!existsSync(join(ivaRoot, "agent/lib/helper-store.ts"))) {
    t.skip("sibling IVA checkout not present");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "iva-tts-helper-read-"));
  const prevEnv = { ...process.env };
  const prevCwd = process.cwd();
  t.after(() => {
    process.chdir(prevCwd);
    process.env = prevEnv;
    rmSync(dir, { recursive: true, force: true });
  });

  process.env.ASSISTANT_DATA_DIR = dir;
  process.env.TELEGRAM_ALLOWED_USER_IDS = "1001";
  process.env.TELEGRAM_BOT_TOKEN = "9900:mock-token";
  const configPath = (process.env.IVA_TTS_NET_CONFIG = join(dir, "services.json"));
  const tls = makeTlsFixture(dir);
  const realAudio = makeRealOggOpus(1);
  writeFileSync(join(dir, "token"), "b".repeat(40));

  let synthCalls = 0;
  let holdProvider = false;
  let providerArrived!: () => void;
  let releaseProvider!: () => void;
  let arrivedPromise = new Promise<void>((res) => { providerArrived = res; });
  let providerBarrier = new Promise<void>((res) => { releaseProvider = res; });
  const resetProviderBarrier = () => {
    arrivedPromise = new Promise<void>((res) => { providerArrived = res; });
    providerBarrier = new Promise<void>((res) => { releaseProvider = res; });
  };
  let providerResponded = false;

  const server = createHttpsServer({ key: readFileSync(tls.key), cert: readFileSync(tls.cert) }, (req, res) => {
    req.resume();
    req.on("end", async () => {
      synthCalls += 1;
      if (holdProvider) {
        holdProvider = false;
        providerArrived();
        await providerBarrier;
      }
      providerResponded = true;
      res.writeHead(200, { "Content-Type": "audio/ogg", "X-Silero-Server-Id": "helper-read-srv" });
      res.end(realAudio);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const port = (server.address() as { port: number }).port;
  writeFileSync(
    configPath,
    JSON.stringify({
      services: [
        {
          type: "silero",
          name: "LocalSilero",
          url: `https://127.0.0.1:${port}/v1/speech`,
          login: "iva",
          tokenFile: join(dir, "token"),
          caFile: tls.cert,
          scope: "internal",
          cost: "free",
          access: "private",
          timeoutMs: 5000,
        },
      ],
    }),
  );

  process.chdir(ivaRoot);
  const { default: synthTool } = await import("../sh.iva/extension/tools/synthesize.ts");
  const { ports } = await import("../sh.iva/extension/lib/orders.ts");
  const { openLedger } = await import("../sh.iva/extension/lib/ledger.ts");
  const { dataDir: pluginDataDir } = await import("../sh.iva/extension/lib/voice.ts");
  const helperStore = await import(pathToFileURL(join(ivaRoot, "agent/lib/helper-store.ts")).href);

  const prevGate = ports.gate;
  const prevRowFor = ports.rowFor;
  const prevTick = ports.tick;
  let throwForOwner = false;
  let pauseBeforeStore = false;
  let beforeStoreArrived!: () => void;
  let releaseBeforeStore!: () => void;
  let beforeStoreArrivedPromise = new Promise<void>((res) => { beforeStoreArrived = res; });
  let beforeStoreBarrier = new Promise<void>((res) => { releaseBeforeStore = res; });
  const resetBeforeStoreBarrier = () => {
    beforeStoreArrivedPromise = new Promise<void>((res) => { beforeStoreArrived = res; });
    beforeStoreBarrier = new Promise<void>((res) => { releaseBeforeStore = res; });
  };
  let ownerPolling = false;

  t.after(() => {
    ports.gate = prevGate;
    ports.rowFor = prevRowFor;
    ports.tick = prevTick;
  });
  ports.gate = async () => {};
  ports.tick = async () => {};
  ports.rowFor = async (id: string) => {
    if (ownerPolling && throwForOwner) {
      throw new Error("temporary helper store read error (EAGAIN)");
    }
    if (!ownerPolling && pauseBeforeStore && providerResponded) {
      pauseBeforeStore = false;
      beforeStoreArrived();
      await beforeStoreBarrier;
    }
    return helperStore.getHelper(id);
  };

  const ownerCtx = {
    session: {
      id: "sess-helper-read-owner",
      turn: { id: "turn-helper-read-owner" },
      auth: {
        initiator: { authenticator: "telegram-webhook", principalType: "user", principalId: "telegram:1001", attributes: { chat_id: "1001", user_id: "1001", chat_type: "private", message_id: "31" } },
        current: { authenticator: "telegram-webhook", principalType: "user", principalId: "telegram:1001", attributes: { chat_id: "1001", user_id: "1001", chat_type: "private", message_id: "31" } },
      },
    },
  };
  const pollOwner = async (hid: string) => {
    ownerPolling = true;
    try {
      return (await synthTool.execute({ taskId: hid }, ownerCtx as never)) as {
        ok: boolean;
        code: string;
        audioHandle?: string;
      };
    } finally {
      ownerPolling = false;
    }
  };
  const makeClaimedJob = async (text: string) => {
    const q = (await synthTool.execute({ text, voice: "aidar.local", background: true }, ownerCtx as never)) as {
      ok: boolean;
      job?: string;
    };
    assert.equal(q.ok, true);
    const hid = String(q.job);
    const claimed = await helperStore.claimHelper(hid, { ownerStartedAt: Date.now() }, Date.now());
    assert.ok(claimed?.run);
    await helperStore.recordHelperSession(hid, claimed.run.firedAt, `sess-${hid}`);
    const ctx = {
      session: {
        id: `sess-${hid}`,
        turn: { id: `turn-${hid}` },
        auth: {
          initiator: { authenticator: "iva-bearer", principalType: "service", principalId: "iva-internal-client", attributes: { iva_turn: "helper", iva_helper: hid } },
          current: { authenticator: "iva-bearer", principalType: "service", principalId: "iva-internal-client", attributes: { iva_turn: "helper", iva_helper: hid } },
        },
      },
    };
    return { hid, firedAt: claimed.run.firedAt, ctx };
  };
  const finalizeJob = async (hid: string, firedAt: number, outcome: "done" | "failed" = "done") => {
    await helperStore.finalizeHelper(
      hid,
      { kind: "running", firedAt },
      { outcome, summary: outcome === "done" ? "done" : null, reason: outcome === "done" ? null : "test", model: "test", steps: 1, tokens: 1 },
      Date.now(),
    );
  };
  const pluginData = pluginDataDir();
  const inspectJob = (hid: string) => {
    const ledger = openLedger(pluginData);
    try {
      return ledger.db.prepare("SELECT status, length(text) AS textLen, attemptId, artifactHandle, errorCode FROM synthesis_jobs WHERE taskId = ?").get(hid) as {
        status: string;
        textLen: number | null;
        attemptId: string | null;
        artifactHandle: string | null;
        errorCode: string | null;
      };
    } finally {
      ledger.close();
    }
  };

  // (a) Transient rowFor error BEFORE helper execution
  const jA = await makeClaimedJob("Проверка временной ошибки чтения до запуска");
  throwForOwner = true;
  const oFailA = await pollOwner(jA.hid);
  throwForOwner = false;
  assert.equal(oFailA.ok, false);
  assert.equal(oFailA.code, "STORAGE");
  const rowAfterFailA = inspectJob(jA.hid);
  assert.equal(rowAfterFailA.status, "pending", "transient read error must not fail pending job");
  assert.ok(rowAfterFailA.textLen && rowAfterFailA.textLen > 0, "plaintext must remain intact for healthy pending job");
  const hResA = (await synthTool.execute({ taskId: jA.hid }, jA.ctx as never)) as { ok: boolean; code: string; audioHandle?: string };
  assert.equal(hResA.ok, true);
  assert.equal(hResA.code, "SYNTHESIZED");
  const oOkA = await pollOwner(jA.hid);
  assert.equal(oOkA.ok, true);
  assert.equal(oOkA.audioHandle, hResA.audioHandle);
  assert.equal(synthCalls, 1);
  await finalizeJob(jA.hid, jA.firedAt);

  // (b) Transient rowFor error DURING rendering
  const jB = await makeClaimedJob("Проверка временной ошибки чтения во время синтеза");
  resetProviderBarrier();
  holdProvider = true;
  const pB = synthTool.execute({ taskId: jB.hid }, jB.ctx as never) as Promise<{ ok: boolean; code: string; audioHandle?: string }>;
  await arrivedPromise;
  const midRowBefore = inspectJob(jB.hid);
  assert.equal(midRowBefore.status, "dispatching");
  throwForOwner = true;
  const oFailB = await pollOwner(jB.hid);
  throwForOwner = false;
  assert.equal(oFailB.ok, false);
  assert.equal(oFailB.code, "STORAGE");
  const midRowAfter = inspectJob(jB.hid);
  assert.equal(midRowAfter.status, "dispatching");
  assert.equal(midRowAfter.attemptId, midRowBefore.attemptId);
  releaseProvider();
  const hResB = await pB;
  assert.equal(hResB.ok, true);
  assert.equal(hResB.code, "SYNTHESIZED");
  const oOkB = await pollOwner(jB.hid);
  assert.equal(oOkB.ok, true);
  assert.equal(oOkB.audioHandle, hResB.audioHandle);
  assert.equal(synthCalls, 2);
  await finalizeJob(jB.hid, jB.firedAt);

  // (c) Transient rowFor error IMMEDIATELY BEFORE artifact persistence (exact verdict scenario)
  const jC = await makeClaimedJob("Проверка временной ошибки чтения перед сохранением аудио");
  providerResponded = false;
  resetBeforeStoreBarrier();
  pauseBeforeStore = true;
  const pC = synthTool.execute({ taskId: jC.hid }, jC.ctx as never) as Promise<{ ok: boolean; code: string; audioHandle?: string }>;
  await beforeStoreArrivedPromise;
  const preStoreBefore = inspectJob(jC.hid);
  assert.equal(preStoreBefore.status, "dispatching");
  throwForOwner = true;
  const oFailC = await pollOwner(jC.hid);
  throwForOwner = false;
  assert.equal(oFailC.ok, false);
  assert.equal(oFailC.code, "STORAGE");
  const preStoreAfter = inspectJob(jC.hid);
  assert.equal(preStoreAfter.status, "dispatching", "owner read error must NOT mark dispatching job uncertain");
  assert.equal(preStoreAfter.attemptId, preStoreBefore.attemptId);
  releaseBeforeStore();
  const hResC = await pC;
  assert.equal(hResC.ok, true, "healthy worker must complete and keep generated audio after transient owner read error");
  assert.equal(hResC.code, "SYNTHESIZED");
  const doneRowC = inspectJob(jC.hid);
  assert.equal(doneRowC.status, "completed");
  assert.equal(doneRowC.artifactHandle, hResC.audioHandle);
  assert.equal(doneRowC.textLen, null);
  const oOkC = await pollOwner(jC.hid);
  assert.equal(oOkC.ok, true);
  assert.equal(oOkC.audioHandle, hResC.audioHandle);
  assert.equal(synthCalls, 3);
  await finalizeJob(jC.hid, jC.firedAt);

  // (d) Confirmed helper termination still reconciles to JOB_STOPPED
  const jD = await makeClaimedJob("Подтверждённая остановка helper должна завершить задание");
  await helperStore.finalizeHelper(
    jD.hid,
    { kind: "running", firedAt: jD.firedAt },
    { outcome: "failed", summary: null, reason: "test", model: "test", steps: 1, tokens: 1 },
    Date.now(),
  );
  const oDoneD = await pollOwner(jD.hid);
  assert.equal(oDoneD.ok, false);
  assert.equal(oDoneD.code, "JOB_STOPPED");
  const doneRowD = inspectJob(jD.hid);
  assert.equal(doneRowD.status, "failed");
  assert.equal(doneRowD.textLen, null);
});

test("new and previous replies stop paid fallback after a lost response or timeout", async (t) => {
  const ivaRoot = resolve(import.meta.dirname, "../../../iva");
  if (!existsSync(join(ivaRoot, "agent/lib/helper-store.ts"))) {
    t.skip("sibling IVA checkout not present");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "iva-tts-reply-timeout-"));
  const prevEnv = { ...process.env };
  const prevCwd = process.cwd();
  const prevFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = prevFetch;
    process.chdir(prevCwd);
    process.env = prevEnv;
    rmSync(dir, { recursive: true, force: true });
  });

  process.env.ASSISTANT_DATA_DIR = dir;
  process.env.TELEGRAM_ALLOWED_USER_IDS = "1001";
  process.env.TELEGRAM_BOT_TOKEN = "9900:mock-token";
  const configPath = (process.env.IVA_TTS_NET_CONFIG = join(dir, "services.json"));
  const tls = makeTlsFixture(dir);
  const realAudio = makeRealOggOpus(1);
  writeFileSync(join(dir, "token"), "c".repeat(40));

  let primaryMode: "drop" | "timeout" = "drop";
  const receivedPaths: string[] = [];
  const server = createHttpsServer({ key: readFileSync(tls.key), cert: readFileSync(tls.cert) }, (req, res) => {
    req.resume();
    req.on("end", () => {
      if (req.method === "GET" && req.url === "/health") { res.writeHead(204).end(); return; }
      const path = req.url ?? "";
      receivedPaths.push(path);
      if (path === "/v1/speech") {
        if (primaryMode === "drop") {
          req.socket.destroy();
          return;
        }
        return; // hold open until timeout
      }
      res.writeHead(200, { "Content-Type": "audio/ogg", "X-Silero-Server-Id": "reply-timeout-fb" });
      res.end(realAudio);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const port = (server.address() as { port: number }).port;

  const deadServer = createHttpsServer({ key: readFileSync(tls.key), cert: readFileSync(tls.cert) });
  deadServer.listen(0, "127.0.0.1");
  await once(deadServer, "listening");
  const deadPort = (deadServer.address() as { port: number }).port;
  deadServer.close();
  await once(deadServer, "close");

  const tgCalls: Array<{ method: string; text?: string }> = [];
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    const method = u.split("/").pop() ?? "";
    if (u.includes("api.telegram.org")) {
      if (method === "sendVoice") {
        tgCalls.push({ method });
        return new Response(
          JSON.stringify({ ok: true, result: { message_id: 801 + tgCalls.length, chat: { id: 1001 }, voice: { duration: 1 } } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      let text: string | undefined;
      if (typeof init?.body === "string") {
        try { text = (JSON.parse(init.body) as { text?: string }).text; } catch { /* ignore */ }
      }
      tgCalls.push({ method, text });
      return new Response(
        JSON.stringify({ ok: true, result: { message_id: 500 + tgCalls.length, chat: { id: 1001 } } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return prevFetch(url, init);
  };

  process.chdir(ivaRoot);
  const { default: speakTool } = await import("../sh.iva/extension/tools/speak.ts");
  const { ports } = await import("../sh.iva/extension/lib/orders.ts");
  const prevGate = ports.gate;
  t.after(() => { ports.gate = prevGate; });
  ports.gate = async () => {};

  const writeConfig = (services: Array<{ name: string; url: string; timeoutMs?: number }>) => {
    writeFileSync(
      configPath,
      JSON.stringify({
        services: services.map((s) => ({
          type: "silero",
          name: s.name,
          url: s.url,
          login: "iva",
          tokenFile: join(dir, "token"),
          caFile: tls.cert,
          scope: "internal",
          cost: "paid",
          access: "private",
          timeoutMs: s.timeoutMs ?? 1000,
        })),
      }),
    );
  };
  const makeOwnerCtx = (messageId: string, intent: "new" | "previous") => ({
    session: {
      id: "sess-reply-timeout-owner",
      turn: { id: `turn-reply-timeout-${messageId}` },
      auth: {
        initiator: { authenticator: "telegram-webhook", principalType: "user", principalId: "telegram:1001", attributes: { chat_id: "1001", user_id: "1001", chat_type: "private", message_id: messageId, voice_intent: intent } },
        current: { authenticator: "telegram-webhook", principalType: "user", principalId: "telegram:1001", attributes: { chat_id: "1001", user_id: "1001", chat_type: "private", message_id: messageId, voice_intent: intent } },
      },
    },
  });

  writeConfig([
    { name: "PaidPrimary", url: `https://127.0.0.1:${port}/v1/speech`, timeoutMs: 1000 },
    { name: "PaidFallback", url: `https://127.0.0.1:${port}/v1/speech/fallback`, timeoutMs: 1000 },
  ]);

  const cases: Array<{ msgId: string; source: "new" | "previous"; mode: "drop" | "timeout" }> = [
    { msgId: "101", source: "new", mode: "drop" },
    { msgId: "102", source: "previous", mode: "drop" },
    { msgId: "103", source: "new", mode: "timeout" },
    { msgId: "104", source: "previous", mode: "timeout" },
  ];

  for (const c of cases) {
    receivedPaths.length = 0;
    tgCalls.length = 0;
    primaryMode = c.mode;
    const out = (await speakTool.execute(
      { source: c.source, text: "Обычная озвучка с платным провайдером", voice: "aidar.local", cost: "paid" },
      makeOwnerCtx(c.msgId, c.source) as never,
    )) as { ok: boolean; code: string; voiceDelivered: boolean; unavailable: boolean; messageId: string | null };
    assert.deepEqual(receivedPaths, ["/v1/speech"], `${c.source}/${c.mode}: must NOT call second paid provider`);
    assert.equal(out.ok, false, `${c.source}/${c.mode}: must not report ok=true`);
    assert.equal(out.code, "UNCONFIRMED", `${c.source}/${c.mode}: must report UNCONFIRMED`);
    assert.equal(out.voiceDelivered, false);
    assert.equal(out.unavailable, false);
    assert.equal(out.messageId, null);
    assert.equal(tgCalls.filter((x) => x.method === "sendVoice").length, 0);

    // Repeat with same message_id must replay UNCONFIRMED with 0 new POSTs
    const rep = (await speakTool.execute(
      { source: c.source, text: "Обычная озвучка с платным провайдером", voice: "aidar.local", cost: "paid" },
      makeOwnerCtx(c.msgId, c.source) as never,
    )) as { ok: boolean; replayed?: boolean; code: string };
    assert.equal(rep.replayed, true);
    assert.equal(rep.ok, false);
    assert.equal(rep.code, "UNCONFIRMED");
    assert.deepEqual(receivedPaths, ["/v1/speech"]);
  }

  // Safe pre-dispatch fallback preserved (ECONNREFUSED on route 1 -> succeeds on route 2)
  receivedPaths.length = 0;
  tgCalls.length = 0;
  writeConfig([
    { name: "PaidDead", url: `https://127.0.0.1:${deadPort}/v1/speech`, timeoutMs: 1000 },
    { name: "PaidHealthy", url: `https://127.0.0.1:${port}/v1/speech/fallback`, timeoutMs: 1000 },
  ]);
  const okOut = (await speakTool.execute(
    { source: "new", text: "Безопасный переход до отправки", voice: "aidar.local", cost: "paid" },
    makeOwnerCtx("105", "new") as never,
  )) as { ok: boolean; voiceDelivered: boolean };
  assert.equal(okOut.ok, true);
  assert.equal(okOut.voiceDelivered, true);
  assert.deepEqual(receivedPaths, ["/v1/speech/fallback"]);
});

test("invalid audio or conversion failure after paid HTTP 200 stops fallback for synthesis and delivery", async (t) => {
  const ivaRoot = resolve(import.meta.dirname, "../../../iva");
  if (!existsSync(join(ivaRoot, "agent/lib/helper-store.ts"))) {
    t.skip("sibling IVA checkout not present");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "iva-tts-invalid-audio-"));
  const prevEnv = { ...process.env };
  const prevCwd = process.cwd();
  const prevFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = prevFetch;
    process.chdir(prevCwd);
    process.env = prevEnv;
    rmSync(dir, { recursive: true, force: true });
  });

  process.env.ASSISTANT_DATA_DIR = dir;
  process.env.TELEGRAM_ALLOWED_USER_IDS = "1001";
  process.env.TELEGRAM_BOT_TOKEN = "9900:mock-token";
  const configPath = (process.env.IVA_TTS_NET_CONFIG = join(dir, "services.json"));
  const tls = makeTlsFixture(dir);
  const realAudio = makeRealOggOpus(1);
  writeFileSync(join(dir, "token"), "d".repeat(40));

  const receivedPaths: string[] = [];
  const server = createHttpsServer({ key: readFileSync(tls.key), cert: readFileSync(tls.cert) }, (req, res) => {
    req.resume();
    req.on("end", () => {
      if (req.method === "GET" && req.url === "/health") { res.writeHead(204).end(); return; }
      const path = req.url ?? "";
      receivedPaths.push(path);
      if (path === "/v1/speech") {
        // HTTP 200 with invalid 3-byte Ogg body
        res.writeHead(200, { "Content-Type": "audio/ogg", "X-Silero-Server-Id": "invalid-audio-bad" });
        res.end(Buffer.from("bad"));
        return;
      }
      res.writeHead(200, { "Content-Type": "audio/ogg", "X-Silero-Server-Id": "invalid-audio-fb" });
      res.end(realAudio);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const port = (server.address() as { port: number }).port;

  let cloudCalls = 0;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.includes("openrouter.ai/api/v1/audio/speech")) {
      cloudCalls += 1;
      return new Response(Buffer.from("not-mp3"), { status: 200, headers: { "content-type": "audio/mpeg" } });
    }
    if (u.includes("api.telegram.org")) {
      return new Response(JSON.stringify({ ok: true, result: { message_id: 601, chat: { id: 1001 } } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return prevFetch(url, init);
  };

  writeFileSync(
    configPath,
    JSON.stringify({
      services: [
        { type: "silero", name: "PaidBad200", url: `https://127.0.0.1:${port}/v1/speech`, login: "iva", tokenFile: join(dir, "token"), caFile: tls.cert, scope: "internal", cost: "paid", access: "private", timeoutMs: 5000 },
        { type: "silero", name: "PaidFallback", url: `https://127.0.0.1:${port}/v1/speech/fallback`, login: "iva", tokenFile: join(dir, "token"), caFile: tls.cert, scope: "internal", cost: "paid", access: "private", timeoutMs: 5000 },
      ],
    }),
  );

  process.chdir(ivaRoot);
  const { default: synthTool } = await import("../sh.iva/extension/tools/synthesize.ts");
  const { default: speakTool } = await import("../sh.iva/extension/tools/speak.ts");
  const { ports } = await import("../sh.iva/extension/lib/orders.ts");
  const { openLedger } = await import("../sh.iva/extension/lib/ledger.ts");
  const { dataDir: pluginDataDir, synthesizeOrder } = await import("../sh.iva/extension/lib/voice.ts");
  const helperStore = await import(pathToFileURL(join(ivaRoot, "agent/lib/helper-store.ts")).href);

  const prevGate = ports.gate;
  const prevRowFor = ports.rowFor;
  const prevTick = ports.tick;
  t.after(() => {
    ports.gate = prevGate;
    ports.rowFor = prevRowFor;
    ports.tick = prevTick;
  });
  ports.gate = async () => {};
  ports.rowFor = (id: string) => helperStore.getHelper(id);
  ports.tick = async () => {};

  const ownerCtx = (msgId = "201", intent: "new" | "previous" = "new") => ({
    session: {
      id: "sess-invalid-audio-owner",
      turn: { id: `turn-invalid-audio-${msgId}` },
      auth: {
        initiator: { authenticator: "telegram-webhook", principalType: "user", principalId: "telegram:1001", attributes: { chat_id: "1001", user_id: "1001", chat_type: "private", message_id: msgId, voice_intent: intent } },
        current: { authenticator: "telegram-webhook", principalType: "user", principalId: "telegram:1001", attributes: { chat_id: "1001", user_id: "1001", chat_type: "private", message_id: msgId, voice_intent: intent } },
      },
    },
  });

  // (a) Background synthesize (synthesizeAudio path)
  receivedPaths.length = 0;
  const q = (await synthTool.execute({ text: "Платный ответ с битым телом", voice: "aidar.local", cost: "paid", background: true }, ownerCtx() as never)) as { ok: boolean; job?: string };
  assert.equal(q.ok, true);
  const hid = String(q.job);
  const cl = await helperStore.claimHelper(hid, { ownerStartedAt: Date.now() }, Date.now());
  assert.ok(cl?.run);
  await helperStore.recordHelperSession(hid, cl.run.firedAt, "sess-invalid-audio-helper");
  const hCtx = {
    session: {
      id: "sess-invalid-audio-helper",
      turn: { id: "turn-invalid-audio-h" },
      auth: {
        initiator: { authenticator: "iva-bearer", principalType: "service", principalId: "iva-internal-client", attributes: { iva_turn: "helper", iva_helper: hid } },
        current: { authenticator: "iva-bearer", principalType: "service", principalId: "iva-internal-client", attributes: { iva_turn: "helper", iva_helper: hid } },
      },
    },
  };
  const hOut = (await synthTool.execute({ taskId: hid }, hCtx as never)) as { ok: boolean; code: string };
  assert.deepEqual(receivedPaths, ["/v1/speech"], "HTTP 200 with invalid body must NOT fall back to second paid provider");
  assert.equal(hOut.ok, false);
  assert.equal(hOut.code, "SYNTHESIS");
  const db = openLedger(pluginDataDir());
  try {
    const row = db.db.prepare("SELECT status, length(text) AS textLen, errorCode FROM synthesis_jobs WHERE taskId = ?").get(hid) as { status: string; textLen: number | null; errorCode: string | null };
    assert.deepEqual({ status: row.status, textLen: row.textLen, errorCode: row.errorCode }, { status: "failed", textLen: null, errorCode: "SYNTHESIS" });
  } finally {
    db.close();
  }
  const oOut = (await synthTool.execute({ taskId: hid }, ownerCtx() as never)) as { ok: boolean; code: string };
  assert.equal(oOut.ok, false);
  assert.equal(oOut.code, "SYNTHESIS");
  assert.deepEqual(receivedPaths, ["/v1/speech"]);

  // (b) synthesizeOrder path
  receivedPaths.length = 0;
  await assert.rejects(
    () => synthesizeOrder("Тест заказа", "aidar.local", { cost: "paid" }, async () => {}),
    (err: unknown) => err instanceof Error && (err as { code?: string }).code === "SYNTHESIS",
  );
  assert.deepEqual(receivedPaths, ["/v1/speech"], "synthesizeOrder must NOT fall back after paid HTTP 200 bad body");

  // (c) Ordinary speak (say / sayOnce) for both source=new and source=previous
  for (const [msgId, source] of [["202", "new"], ["203", "previous"]] as const) {
    receivedPaths.length = 0;
    const sOut = (await speakTool.execute(
      { source, text: "Обычная озвучка с битым ответом", voice: "aidar.local", cost: "paid" },
      ownerCtx(msgId, source) as never,
    )) as { ok: boolean; code: string; voiceDelivered: boolean; messageId: string | null };
    assert.deepEqual(receivedPaths, ["/v1/speech"], `speak(${source}) must NOT fall back after paid HTTP 200 bad body`);
    assert.equal(sOut.voiceDelivered, false);
    assert.equal(sOut.code, "SYNTHESIS");
    assert.equal(sOut.messageId, null);
  }

  // (d) OpenRouter cloud post-HTTP-200 toOpus conversion failure must NOT fall back to paid Silero
  receivedPaths.length = 0;
  cloudCalls = 0;
  process.env.OPENROUTER_API_KEY = "sk-or-" + "a".repeat(30);
  writeFileSync(
    configPath,
    JSON.stringify({
      services: [
        { type: "openrouter", name: "PaidCloud", scope: "external", cost: "paid", access: "public", timeoutMs: 5000 },
        { type: "silero", name: "PaidSileroFb", url: `https://127.0.0.1:${port}/v1/speech/fallback`, login: "iva", tokenFile: join(dir, "token"), caFile: tls.cert, scope: "internal", cost: "paid", access: "private", timeoutMs: 5000 },
      ],
    }),
  );
  await assert.rejects(
    () => synthesizeAudio("Облачный тест", "eve.cloud", { cost: "paid" }),
    (err: unknown) => err instanceof Error && (err as { code?: string }).code === "SYNTHESIS",
  );
  assert.equal(cloudCalls, 1);
  assert.deepEqual(receivedPaths, [], "must NOT fall back to paid Silero after OpenRouter returned HTTP 200");
});

test("helper validation retries a transient read before dispatch or storage without discarding audio", async (t) => {
  const ivaRoot = resolve(import.meta.dirname, "../../../iva");
  if (!existsSync(join(ivaRoot, "agent/lib/helper-store.ts"))) {
    t.skip("sibling IVA checkout not present");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "iva-tts-helper-retry-"));
  const prevEnv = { ...process.env };
  const prevCwd = process.cwd();
  t.after(() => {
    process.chdir(prevCwd);
    process.env = prevEnv;
    rmSync(dir, { recursive: true, force: true });
  });

  process.env.ASSISTANT_DATA_DIR = dir;
  process.env.TELEGRAM_ALLOWED_USER_IDS = "1001";
  process.env.TELEGRAM_BOT_TOKEN = "9900:mock-token";
  const configPath = (process.env.IVA_TTS_NET_CONFIG = join(dir, "services.json"));
  const tls = makeTlsFixture(dir);
  const realAudio = makeRealOggOpus(1);
  writeFileSync(join(dir, "token"), "e".repeat(40));

  let synthCalls = 0;
  let onServerHit: (() => void) | null = null;
  const server = createHttpsServer({ key: readFileSync(tls.key), cert: readFileSync(tls.cert) }, (req, res) => {
    req.resume();
    req.on("end", () => {
      synthCalls += 1;
      onServerHit?.();
      res.writeHead(200, { "Content-Type": "audio/ogg", "X-Silero-Server-Id": "helper-retry-srv" });
      res.end(realAudio);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const port = (server.address() as { port: number }).port;
  writeFileSync(
    configPath,
    JSON.stringify({
      services: [
        { type: "silero", name: "LocalSilero", url: `https://127.0.0.1:${port}/v1/speech`, login: "iva", tokenFile: join(dir, "token"), caFile: tls.cert, scope: "internal", cost: "free", access: "private", timeoutMs: 5000 },
      ],
    }),
  );

  process.chdir(ivaRoot);
  const { default: synthTool } = await import("../sh.iva/extension/tools/synthesize.ts");
  const { ports } = await import("../sh.iva/extension/lib/orders.ts");
  const { openLedger } = await import("../sh.iva/extension/lib/ledger.ts");
  const { dataDir: pluginDataDir } = await import("../sh.iva/extension/lib/voice.ts");
  const helperStore = await import(pathToFileURL(join(ivaRoot, "agent/lib/helper-store.ts")).href);

  const prevGate = ports.gate;
  const prevRowFor = ports.rowFor;
  const prevTick = ports.tick;
  let rowForHook: ((id: string) => Promise<unknown> | unknown) | null = null;
  t.after(() => {
    ports.gate = prevGate;
    ports.rowFor = prevRowFor;
    ports.tick = prevTick;
  });
  ports.gate = async () => {};
  ports.tick = async () => {};
  ports.rowFor = async (id: string) => {
    if (rowForHook) return rowForHook(id);
    return helperStore.getHelper(id);
  };

  const ownerCtx = {
    session: {
      id: "sess-helper-retry-owner",
      turn: { id: "turn-helper-retry-owner" },
      auth: {
        initiator: { authenticator: "telegram-webhook", principalType: "user", principalId: "telegram:1001", attributes: { chat_id: "1001", user_id: "1001", chat_type: "private", message_id: "41" } },
        current: { authenticator: "telegram-webhook", principalType: "user", principalId: "telegram:1001", attributes: { chat_id: "1001", user_id: "1001", chat_type: "private", message_id: "41" } },
      },
    },
  };
  const makeJob = async (text: string) => {
    const q = (await synthTool.execute({ text, voice: "aidar.local", background: true }, ownerCtx as never)) as { ok: boolean; job?: string };
    assert.equal(q.ok, true);
    const hid = String(q.job);
    const cl = await helperStore.claimHelper(hid, { ownerStartedAt: Date.now() }, Date.now());
    assert.ok(cl?.run);
    await helperStore.recordHelperSession(hid, cl.run.firedAt, `sess-${hid}`);
    const ctx = {
      session: {
        id: `sess-${hid}`,
        turn: { id: `turn-${hid}` },
        auth: {
          initiator: { authenticator: "iva-bearer", principalType: "service", principalId: "iva-internal-client", attributes: { iva_turn: "helper", iva_helper: hid } },
          current: { authenticator: "iva-bearer", principalType: "service", principalId: "iva-internal-client", attributes: { iva_turn: "helper", iva_helper: hid } },
        },
      },
    };
    return { hid, firedAt: cl.run.firedAt, ctx };
  };
  const finish = async (hid: string, firedAt: number, outcome: "done" | "failed" = "done") => {
    await helperStore.finalizeHelper(
      hid,
      { kind: "running", firedAt },
      { outcome, summary: outcome === "done" ? "done" : null, reason: outcome === "done" ? null : "test", model: "test", steps: 1, tokens: 1 },
      Date.now(),
    );
  };
  const inspect = (hid: string) => {
    const db = openLedger(pluginDataDir());
    try {
      const r = db.db.prepare("SELECT status, length(text) AS textLen, artifactHandle, errorCode FROM synthesis_jobs WHERE taskId = ?").get(hid) as { status: string; textLen: number | null; artifactHandle: string | null; errorCode: string | null };
      return { status: r.status, textLen: r.textLen, artifactHandle: r.artifactHandle, errorCode: r.errorCode };
    } finally {
      db.close();
    }
  };

  // (a) Single transient rowFor throw in before_attempt
  const jA = await makeJob("Разовый сбой чтения до отправки");
  let countA = 0;
  rowForHook = (id) => {
    countA += 1;
    if (countA === 2) throw new Error("transient before_attempt EAGAIN");
    return helperStore.getHelper(id);
  };
  const resA = (await synthTool.execute({ taskId: jA.hid }, jA.ctx as never)) as { ok: boolean; code: string; audioHandle?: string };
  rowForHook = null;
  assert.equal(resA.ok, true, "single transient error before_attempt must succeed on retry");
  assert.equal(resA.code, "SYNTHESIZED");
  assert.equal(synthCalls, 1);
  const oA = (await synthTool.execute({ taskId: jA.hid }, ownerCtx as never)) as { ok: boolean; audioHandle?: string };
  assert.equal(oA.ok, true);
  assert.equal(oA.audioHandle, resA.audioHandle);
  await finish(jA.hid, jA.firedAt);

  // (b) Single transient rowFor throw in before_store (after HTTP 200)
  const jB = await makeJob("Разовый сбой чтения после ответа провайдера");
  let hitB = false;
  let threwB = false;
  onServerHit = () => { hitB = true; };
  rowForHook = (id) => {
    if (hitB && !threwB) {
      threwB = true;
      throw new Error("transient before_store EAGAIN");
    }
    return helperStore.getHelper(id);
  };
  const resB = (await synthTool.execute({ taskId: jB.hid }, jB.ctx as never)) as { ok: boolean; code: string; audioHandle?: string };
  rowForHook = null;
  onServerHit = null;
  assert.equal(threwB, true);
  assert.equal(resB.ok, true, "single transient error before_store must retain buffer and complete");
  assert.equal(resB.code, "SYNTHESIZED");
  assert.equal(synthCalls, 2);
  const rowB = inspect(jB.hid);
  assert.equal(rowB.status, "completed");
  assert.equal(rowB.artifactHandle, resB.audioHandle);
  const oB = (await synthTool.execute({ taskId: jB.hid }, ownerCtx as never)) as { ok: boolean; audioHandle?: string };
  assert.equal(oB.ok, true);
  assert.equal(oB.audioHandle, resB.audioHandle);
  await finish(jB.hid, jB.firedAt);

  // (c) Confirmed revocation in before_store stops immediately without storing artifact
  const jC = await makeJob("Отзыв задания перед сохранением");
  let stoppedC = false;
  onServerHit = () => { stoppedC = true; };
  rowForHook = async (id) => {
    if (stoppedC) {
      await helperStore.stopHelper(id, jC.firedAt, "closed");
      stoppedC = false;
    }
    return helperStore.getHelper(id);
  };
  const resC = (await synthTool.execute({ taskId: jC.hid }, jC.ctx as never)) as { ok: boolean; code: string };
  rowForHook = null;
  onServerHit = null;
  assert.equal(resC.ok, false);
  assert.equal(resC.code, "JOB_STOPPED");
  const rowC = inspect(jC.hid);
  assert.equal(rowC.status, "failed");
  assert.equal(rowC.textLen, null);
  assert.equal(rowC.artifactHandle, null);
  await finish(jC.hid, jC.firedAt, "failed");

  // (d) Sustained rowFor failure in before_store fails promptly with bounded retries & no re-synthesis
  const jD = await makeJob("Длительный отказ чтения перед сохранением");
  let hitD = false;
  onServerHit = () => { hitD = true; };
  rowForHook = (id) => {
    if (hitD) throw new Error("persistent helper store outage");
    return helperStore.getHelper(id);
  };
  const t0 = performance.now();
  const resD = (await synthTool.execute({ taskId: jD.hid }, jD.ctx as never)) as { ok: boolean; code: string };
  const elapsedMs = performance.now() - t0;
  rowForHook = null;
  onServerHit = null;
  assert.equal(resD.ok, false);
  assert.equal(resD.code, "STORAGE");
  assert.ok(elapsedMs < 3000, `sustained read failure must be bounded (<3000ms), took ${Math.round(elapsedMs)}ms`);
  const callsAfterD = synthCalls;
  const rowD = inspect(jD.hid);
  assert.equal(rowD.status, "failed");
  assert.equal(rowD.textLen, null);
  const retryD = (await synthTool.execute({ taskId: jD.hid }, jD.ctx as never)) as { ok: boolean; code: string };
  assert.equal(retryD.ok, false);
  assert.equal(synthCalls, callsAfterD, "retry after sustained STORAGE failure must not re-synthesize");
  await finish(jD.hid, jD.firedAt, "failed");
});

test("HTTP 408, 504 and 524 stop paid fallback for Silero and OpenRouter", async (t) => {
  const ivaRoot = resolve(import.meta.dirname, "../../../iva");
  if (!existsSync(join(ivaRoot, "agent/lib/helper-store.ts"))) {
    t.skip("sibling IVA checkout not present");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "iva-tts-gateway-timeout-"));
  const prevEnv = { ...process.env };
  const prevCwd = process.cwd();
  const prevFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = prevFetch;
    process.chdir(prevCwd);
    process.env = prevEnv;
    rmSync(dir, { recursive: true, force: true });
  });

  process.env.ASSISTANT_DATA_DIR = dir;
  process.env.TELEGRAM_ALLOWED_USER_IDS = "1001";
  process.env.TELEGRAM_BOT_TOKEN = "9900:mock-token";
  process.env.OPENROUTER_API_KEY = "sk-or-v1-" + "r".repeat(64);
  const configPath = (process.env.IVA_TTS_NET_CONFIG = join(dir, "services.json"));
  const tls = makeTlsFixture(dir);
  const realAudio = makeRealOggOpus(1);
  writeFileSync(join(dir, "token"), "f".repeat(40));

  let primaryStatus = 504;
  const receivedPaths: string[] = [];
  const server = createHttpsServer({ key: readFileSync(tls.key), cert: readFileSync(tls.cert) }, (req, res) => {
    req.resume();
    req.on("end", () => {
      if (req.method === "GET" && req.url === "/health") { res.writeHead(204).end(); return; }
      const path = req.url ?? "";
      receivedPaths.push(path);
      if (path === "/v1/speech") {
        res.writeHead(primaryStatus, { "Content-Type": "text/plain", "X-Silero-Server-Id": "gateway-timeout-gw" });
        res.end(`HTTP ${primaryStatus} from gateway`);
        return;
      }
      res.writeHead(200, { "Content-Type": "audio/ogg", "X-Silero-Server-Id": "gateway-timeout-fb" });
      res.end(realAudio);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const port = (server.address() as { port: number }).port;

  // Unused local port for deterministic ECONNREFUSED pre-dispatch failure
  const closedServer = createHttpsServer({ key: readFileSync(tls.key), cert: readFileSync(tls.cert) });
  closedServer.listen(0, "127.0.0.1");
  await once(closedServer, "listening");
  const deadPort = (closedServer.address() as { port: number }).port;
  await new Promise<void>((res) => closedServer.close(() => res()));

  let openrouterCalls = 0;
  let openrouterStatus = 504;
  const tgCalls: string[] = [];
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.includes("openrouter.ai/api/v1/audio/speech")) {
      openrouterCalls += 1;
      return new Response(`HTTP ${openrouterStatus} gateway timeout`, {
        status: openrouterStatus,
        headers: { "content-type": "text/plain" },
      });
    }
    if (u.includes("api.telegram.org")) {
      const method = u.split("/").pop() ?? "";
      tgCalls.push(method);
      if (method === "sendVoice") {
        return new Response(JSON.stringify({ ok: true, result: { message_id: 901, chat: { id: 1001 }, voice: { duration: 1 } } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: 902, chat: { id: 1001 } } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return prevFetch(url, init);
  };

  const writeServices = (services: unknown[]) => writeFileSync(configPath, JSON.stringify({ services }));
  const sileroRoute = (name: string, url: string) => ({
    type: "silero",
    name,
    url,
    login: "iva",
    tokenFile: join(dir, "token"),
    caFile: tls.cert,
    scope: "internal",
    cost: "paid",
    access: "private",
    timeoutMs: 5000,
  });

  process.chdir(ivaRoot);
  const { default: synthTool } = await import("../sh.iva/extension/tools/synthesize.ts");
  const { default: speakTool } = await import("../sh.iva/extension/tools/speak.ts");
  const { ports } = await import("../sh.iva/extension/lib/orders.ts");
  const { openLedger } = await import("../sh.iva/extension/lib/ledger.ts");
  const { dataDir: pluginDataDir } = await import("../sh.iva/extension/lib/voice.ts");
  const helperStore = await import(pathToFileURL(join(ivaRoot, "agent/lib/helper-store.ts")).href);

  const prevGate = ports.gate;
  const prevRowFor = ports.rowFor;
  const prevTick = ports.tick;
  t.after(() => {
    ports.gate = prevGate;
    ports.rowFor = prevRowFor;
    ports.tick = prevTick;
  });
  ports.gate = async () => {};
  ports.rowFor = (id: string) => helperStore.getHelper(id);
  ports.tick = async () => {};

  const ownerCtx = (msgId = "301", intent: "new" | "previous" = "new") => ({
    session: {
      id: "sess-gateway-timeout-owner",
      turn: { id: `turn-gateway-timeout-${msgId}` },
      auth: {
        initiator: { authenticator: "telegram-webhook", principalType: "user", principalId: "telegram:1001", attributes: { chat_id: "1001", user_id: "1001", chat_type: "private", message_id: msgId, voice_intent: intent } },
        current: { authenticator: "telegram-webhook", principalType: "user", principalId: "telegram:1001", attributes: { chat_id: "1001", user_id: "1001", chat_type: "private", message_id: msgId, voice_intent: intent } },
      },
    },
  });
  const makeJob = async (text: string, opts: { voice?: string; scope?: "internal" | "external"; access?: "private" | "public" } = {}) => {
    const q = (await synthTool.execute(
      {
        text,
        voice: opts.voice ?? "aidar.local",
        cost: "paid",
        ...(opts.scope ? { scope: opts.scope } : {}),
        ...(opts.access ? { access: opts.access } : {}),
        background: true,
      },
      ownerCtx() as never,
    )) as { ok: boolean; job?: string };
    assert.equal(q.ok, true);
    const hid = String(q.job);
    const cl = await helperStore.claimHelper(hid, { ownerStartedAt: Date.now() }, Date.now());
    assert.ok(cl?.run);
    await helperStore.recordHelperSession(hid, cl.run.firedAt, `sess-${hid}`);
    const ctx = {
      session: {
        id: `sess-${hid}`,
        turn: { id: `turn-${hid}` },
        auth: {
          initiator: { authenticator: "iva-bearer", principalType: "service", principalId: "iva-internal-client", attributes: { iva_turn: "helper", iva_helper: hid } },
          current: { authenticator: "iva-bearer", principalType: "service", principalId: "iva-internal-client", attributes: { iva_turn: "helper", iva_helper: hid } },
        },
      },
    };
    return { hid, firedAt: cl.run.firedAt, ctx };
  };
  const finish = async (hid: string, firedAt: number, outcome: "done" | "failed" = "failed") => {
    await helperStore.finalizeHelper(
      hid,
      { kind: "running", firedAt },
      { outcome, summary: outcome === "done" ? "done" : null, reason: outcome === "done" ? null : "test", model: "test", steps: 1, tokens: 1 },
      Date.now(),
    );
  };
  const inspect = (hid: string) => {
    const db = openLedger(pluginDataDir());
    try {
      const r = db.db.prepare("SELECT status, length(text) AS textLen, errorCode FROM synthesis_jobs WHERE taskId = ?").get(hid) as { status: string; textLen: number | null; errorCode: string | null };
      return { status: r.status, textLen: r.textLen, errorCode: r.errorCode };
    } finally {
      db.close();
    }
  };

  // (a) Silero background synthesis: HTTP 504 (plus 408 and 524) stops paid fallback and blocks restart retry
  writeServices([
    sileroRoute("PaidPrimary", `https://127.0.0.1:${port}/v1/speech`),
    sileroRoute("PaidFallback", `https://127.0.0.1:${port}/v1/speech/fallback`),
  ]);
  for (const statusCode of [504, 408, 524] as const) {
    primaryStatus = statusCode;
    receivedPaths.length = 0;
    const job = await makeJob(`Платный запрос Silero HTTP ${statusCode}`);
    const hOut = (await synthTool.execute({ taskId: job.hid }, job.ctx as never)) as { ok: boolean; code: string };
    assert.deepEqual(receivedPaths, ["/v1/speech"], `Silero HTTP ${statusCode} must NOT fall back to second paid route`);
    assert.equal(hOut.ok, false);
    assert.equal(hOut.code, "UNCONFIRMED");
    assert.deepEqual(inspect(job.hid), { status: "uncertain", textLen: null, errorCode: "UNCONFIRMED" });

    const oOut = (await synthTool.execute({ taskId: job.hid }, ownerCtx() as never)) as { ok: boolean; code: string };
    assert.equal(oOut.ok, false);
    assert.equal(oOut.code, "UNCONFIRMED");

    const repOut = (await synthTool.execute({ taskId: job.hid }, job.ctx as never)) as { ok: boolean; code: string };
    assert.equal(repOut.ok, false);
    assert.equal(repOut.code, "UNCONFIRMED");
    assert.deepEqual(receivedPaths, ["/v1/speech"]);

    if (statusCode === 504) {
      // Fresh child-process restart must also refuse retry
      const synthToolPath = resolve(import.meta.dirname, "../sh.iva/extension/tools/synthesize.ts");
      const ordersPath = resolve(import.meta.dirname, "../sh.iva/extension/lib/orders.ts");
      const childCode = `
        import { registerHooks } from "node:module";
        import { readFileSync } from "node:fs";
        import { join } from "node:path";
        const coreDir = ${JSON.stringify(join(ivaRoot, "packages/iva-core"))};
        const pkg = JSON.parse(readFileSync(join(coreDir, "package.json"), "utf8"));
        const map = Object.fromEntries(Object.entries(pkg.exports).map(([k, v]) => [k === "." ? "eve" : "eve/" + k.slice(2), join(coreDir, v.default ?? v)]));
        registerHooks({ resolve(spec, ctx, next) { if (spec in map) return { url: new URL("file://" + map[spec]).href, shortCircuit: true }; return next(spec, ctx); } });
        const { default: synthTool } = await import(${JSON.stringify(pathToFileURL(synthToolPath).href)});
        const { ports } = await import(${JSON.stringify(pathToFileURL(ordersPath).href)});
        const helperStore = await import(${JSON.stringify(pathToFileURL(join(ivaRoot, "agent/lib/helper-store.ts")).href)});
        ports.gate = async () => {};
        ports.rowFor = (id) => helperStore.getHelper(id);
        const out = await synthTool.execute(
          { taskId: ${JSON.stringify(job.hid)} },
          {
            session: {
              id: ${JSON.stringify(`sess-${job.hid}`)},
              turn: { id: "turn-restart" },
              auth: {
                initiator: { authenticator: "iva-bearer", principalType: "service", principalId: "iva-internal-client", attributes: { iva_turn: "helper", iva_helper: ${JSON.stringify(job.hid)} } },
                current: { authenticator: "iva-bearer", principalType: "service", principalId: "iva-internal-client", attributes: { iva_turn: "helper", iva_helper: ${JSON.stringify(job.hid)} } },
              },
            },
          },
        );
        console.log(JSON.stringify(out));
      `;
      const restartOut = await runAsyncNodeScript(childCode, ivaRoot, { ...process.env });
      const parsed = JSON.parse(restartOut) as { ok: boolean; code: string };
      assert.equal(parsed.ok, false);
      assert.equal(parsed.code, "UNCONFIRMED");
      assert.deepEqual(receivedPaths, ["/v1/speech"], "process restart must NOT retry uncertain HTTP 504 job");
    }
    await finish(job.hid, job.firedAt);
  }

  // (b) OpenRouter paid HTTP 504 stops fallback to paid Silero (both background helper & direct owner synthesize)
  openrouterCalls = 0;
  openrouterStatus = 504;
  receivedPaths.length = 0;
  writeServices([
    { type: "openrouter", name: "PaidCloud", scope: "external", cost: "paid", access: "public", timeoutMs: 5000 },
    { ...sileroRoute("PaidSileroFb", `https://127.0.0.1:${port}/v1/speech/fallback`), scope: "external", access: "public" },
  ]);
  const orJob = await makeJob("Платный OpenRouter HTTP 504", { voice: "eve.cloud", scope: "external", access: "public" });
  const orHelper = (await synthTool.execute({ taskId: orJob.hid }, orJob.ctx as never)) as { ok: boolean; code: string };
  assert.equal(openrouterCalls, 1, "OpenRouter must be called exactly once");
  assert.deepEqual(receivedPaths, [], "OpenRouter HTTP 504 must NOT fall back to paid Silero");
  assert.equal(orHelper.ok, false);
  assert.equal(orHelper.code, "UNCONFIRMED");
  assert.deepEqual(inspect(orJob.hid), { status: "uncertain", textLen: null, errorCode: "UNCONFIRMED" });
  const orOwner = (await synthTool.execute({ taskId: orJob.hid }, ownerCtx() as never)) as { ok: boolean; code: string };
  assert.equal(orOwner.ok, false);
  assert.equal(orOwner.code, "UNCONFIRMED");
  await finish(orJob.hid, orJob.firedAt);

  openrouterCalls = 0;
  receivedPaths.length = 0;
  const orSync = (await synthTool.execute(
    { text: "Прямой платный OpenRouter 504", voice: "eve.cloud", cost: "paid", scope: "external", access: "public" },
    ownerCtx("302") as never,
  )) as { ok: boolean; code: string };
  assert.equal(openrouterCalls, 1);
  assert.deepEqual(receivedPaths, []);
  assert.equal(orSync.ok, false);
  assert.equal(orSync.code, "UNCONFIRMED");

  // (c) Ordinary speak (source=new and source=previous) with paid Silero HTTP 504
  primaryStatus = 504;
  writeServices([
    sileroRoute("PaidPrimary", `https://127.0.0.1:${port}/v1/speech`),
    sileroRoute("PaidFallback", `https://127.0.0.1:${port}/v1/speech/fallback`),
  ]);
  for (const [msgId, source] of [["303", "new"], ["304", "previous"]] as const) {
    receivedPaths.length = 0;
    tgCalls.length = 0;
    const sOut = (await speakTool.execute(
      { source, text: "Обычный speak с HTTP 504", voice: "aidar.local", cost: "paid" },
      ownerCtx(msgId, source) as never,
    )) as { ok: boolean; code: string; voiceDelivered: boolean; unavailable: boolean; messageId: string | null };
    assert.deepEqual(receivedPaths, ["/v1/speech"], `speak(${source}) must NOT fall back after paid HTTP 504`);
    assert.equal(sOut.ok, false);
    assert.equal(sOut.code, "UNCONFIRMED");
    assert.equal(sOut.voiceDelivered, false);
    assert.equal(sOut.unavailable, false);
    assert.equal(sOut.messageId, null);
    assert.equal(tgCalls.includes("sendVoice"), false);
  }

  // (d) Safe fallback preserved for definite non-timeout HTTP 429 and ECONNREFUSED pre-dispatch
  primaryStatus = 429;
  receivedPaths.length = 0;
  const fb429Job = await makeJob("Безопасный переход после HTTP 429");
  const fb429Out = (await synthTool.execute({ taskId: fb429Job.hid }, fb429Job.ctx as never)) as { ok: boolean; code: string; audioHandle?: string };
  assert.equal(fb429Out.ok, true, "definite HTTP 429 must preserve fallback");
  assert.equal(fb429Out.code, "SYNTHESIZED");
  assert.match(String(fb429Out.audioHandle), ARTIFACT_HANDLE_RE);
  assert.deepEqual(receivedPaths, ["/v1/speech", "/v1/speech/fallback"]);
  await finish(fb429Job.hid, fb429Job.firedAt, "done");

  receivedPaths.length = 0;
  writeServices([
    sileroRoute("PaidDead", `https://127.0.0.1:${deadPort}/v1/speech`),
    sileroRoute("PaidFallback", `https://127.0.0.1:${port}/v1/speech/fallback`),
  ]);
  const fbDeadJob = await makeJob("Безопасный переход после ECONNREFUSED");
  const fbDeadOut = (await synthTool.execute({ taskId: fbDeadJob.hid }, fbDeadJob.ctx as never)) as { ok: boolean; code: string; audioHandle?: string };
  assert.equal(fbDeadOut.ok, true, "ECONNREFUSED must preserve fallback");
  assert.equal(fbDeadOut.code, "SYNTHESIZED");
  assert.deepEqual(receivedPaths, ["/v1/speech/fallback"]);
  await finish(fbDeadJob.hid, fbDeadJob.firedAt, "done");
});

test("helper lookup respects the 1500 ms deadline and cancellation before dispatch and storage", async (t) => {
  const ivaRoot = resolve(import.meta.dirname, "../../../iva");
  if (!existsSync(join(ivaRoot, "agent/lib/helper-store.ts"))) {
    t.skip("sibling IVA checkout not present");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "iva-tts-lookup-deadline-"));
  const prevEnv = { ...process.env };
  const prevCwd = process.cwd();
  t.after(() => {
    process.chdir(prevCwd);
    process.env = prevEnv;
    rmSync(dir, { recursive: true, force: true });
  });

  process.env.ASSISTANT_DATA_DIR = dir;
  process.env.TELEGRAM_ALLOWED_USER_IDS = "1001";
  process.env.TELEGRAM_BOT_TOKEN = "9900:mock-token";
  const configPath = (process.env.IVA_TTS_NET_CONFIG = join(dir, "services.json"));
  const tls = makeTlsFixture(dir);
  const realAudio = makeRealOggOpus(1);
  writeFileSync(join(dir, "token"), "g".repeat(40));

  let synthCalls = 0;
  let onServerHit: (() => void) | null = null;
  const server = createHttpsServer({ key: readFileSync(tls.key), cert: readFileSync(tls.cert) }, (req, res) => {
    req.resume();
    req.on("end", () => {
      if (req.method === "GET" && req.url === "/health") { res.writeHead(204).end(); return; }
      synthCalls += 1;
      onServerHit?.();
      res.writeHead(200, { "Content-Type": "audio/ogg", "X-Silero-Server-Id": "lookup-deadline-srv" });
      res.end(realAudio);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const port = (server.address() as { port: number }).port;
  writeFileSync(
    configPath,
    JSON.stringify({
      services: [
        { type: "silero", name: "PaidPrimary", url: `https://127.0.0.1:${port}/v1/speech`, login: "iva", tokenFile: join(dir, "token"), caFile: tls.cert, scope: "internal", cost: "paid", access: "private", timeoutMs: 5000 },
        { type: "silero", name: "PaidFallback", url: `https://127.0.0.1:${port}/v1/speech/fallback`, login: "iva", tokenFile: join(dir, "token"), caFile: tls.cert, scope: "internal", cost: "paid", access: "private", timeoutMs: 5000 },
      ],
    }),
  );

  process.chdir(ivaRoot);
  const { default: synthTool } = await import("../sh.iva/extension/tools/synthesize.ts");
  const { ports } = await import("../sh.iva/extension/lib/orders.ts");
  const { openLedger } = await import("../sh.iva/extension/lib/ledger.ts");
  const { dataDir: pluginDataDir } = await import("../sh.iva/extension/lib/voice.ts");
  const helperStore = await import(pathToFileURL(join(ivaRoot, "agent/lib/helper-store.ts")).href);

  const prevGate = ports.gate;
  const prevRowFor = ports.rowFor;
  const prevTick = ports.tick;
  let rowForHook: ((id: string) => Promise<unknown> | unknown) | null = null;
  t.after(() => {
    ports.gate = prevGate;
    ports.rowFor = prevRowFor;
    ports.tick = prevTick;
  });
  ports.gate = async () => {};
  ports.tick = async () => {};
  ports.rowFor = async (id: string) => {
    if (rowForHook) return rowForHook(id);
    return helperStore.getHelper(id);
  };

  const ownerCtx = {
    session: {
      id: "sess-lookup-deadline-owner",
      turn: { id: "turn-lookup-deadline-owner" },
      auth: {
        initiator: { authenticator: "telegram-webhook", principalType: "user", principalId: "telegram:1001", attributes: { chat_id: "1001", user_id: "1001", chat_type: "private", message_id: "51" } },
        current: { authenticator: "telegram-webhook", principalType: "user", principalId: "telegram:1001", attributes: { chat_id: "1001", user_id: "1001", chat_type: "private", message_id: "51" } },
      },
    },
  };
  const makeJob = async (text: string) => {
    const q = (await synthTool.execute({ text, voice: "aidar.local", cost: "paid", background: true }, ownerCtx as never)) as { ok: boolean; job?: string };
    assert.equal(q.ok, true);
    const hid = String(q.job);
    const cl = await helperStore.claimHelper(hid, { ownerStartedAt: Date.now() }, Date.now());
    assert.ok(cl?.run);
    await helperStore.recordHelperSession(hid, cl.run.firedAt, `sess-${hid}`);
    const ctx = {
      session: {
        id: `sess-${hid}`,
        turn: { id: `turn-${hid}` },
        auth: {
          initiator: { authenticator: "iva-bearer", principalType: "service", principalId: "iva-internal-client", attributes: { iva_turn: "helper", iva_helper: hid } },
          current: { authenticator: "iva-bearer", principalType: "service", principalId: "iva-internal-client", attributes: { iva_turn: "helper", iva_helper: hid } },
        },
      },
    };
    return { hid, firedAt: cl.run.firedAt, ctx };
  };
  const finish = async (hid: string, firedAt: number, outcome: "done" | "failed" = "failed") => {
    await helperStore.finalizeHelper(
      hid,
      { kind: "running", firedAt },
      { outcome, summary: outcome === "done" ? "done" : null, reason: outcome === "done" ? null : "test", model: "test", steps: 1, tokens: 1 },
      Date.now(),
    );
  };
  const inspect = (hid: string) => {
    const db = openLedger(pluginDataDir());
    try {
      const r = db.db.prepare("SELECT status, length(text) AS textLen, artifactHandle, errorCode FROM synthesis_jobs WHERE taskId = ?").get(hid) as { status: string; textLen: number | null; artifactHandle: string | null; errorCode: string | null };
      return { status: r.status, textLen: r.textLen, artifactHandle: r.artifactHandle, errorCode: r.errorCode };
    } finally {
      db.close();
    }
  };
  const countArtifacts = () => {
    const artDir = join(pluginDataDir(), "artifacts");
    return existsSync(artDir) ? readdirSync(artDir).filter((f) => f.endsWith(".ogg")).length : 0;
  };

  // (a) Hanging rowFor (1950ms > 1500ms) at before_attempt
  const jA = await makeJob("Зависшее чтение helper до запроса");
  let callA = 0;
  rowForHook = async (id) => {
    callA += 1;
    const row = await helperStore.getHelper(id);
    if (callA === 2) {
      await new Promise((r) => setTimeout(r, 1950));
    }
    return row;
  };
  const t0A = performance.now();
  const resA = (await synthTool.execute({ taskId: jA.hid }, jA.ctx as never)) as { ok: boolean; code: string };
  const elapsedA = performance.now() - t0A;
  rowForHook = null;
  assert.equal(resA.ok, false);
  assert.equal(resA.code, "STORAGE");
  assert.ok(elapsedA < 1850, `before_attempt must enforce 1500ms budget even on hanging Promise, took ${Math.round(elapsedA)}ms`);
  assert.equal(synthCalls, 0);
  // Wait past the late 1950ms resolution and verify work never resumes
  await new Promise((r) => setTimeout(r, 650));
  assert.equal(synthCalls, 0, "late rowFor resolution must not resume synthesis");
  assert.deepEqual(inspect(jA.hid), { status: "failed", textLen: null, artifactHandle: null, errorCode: "STORAGE" });
  assert.equal(countArtifacts(), 0);
  await finish(jA.hid, jA.firedAt);

  // (b) Hanging rowFor (1950ms > 1500ms) at before_store (after HTTP 200)
  const jB = await makeJob("Зависшее чтение helper перед сохранением");
  let hitB = false;
  let delayedB = false;
  onServerHit = () => { hitB = true; };
  rowForHook = async (id) => {
    const row = await helperStore.getHelper(id);
    if (hitB && !delayedB) {
      delayedB = true;
      await new Promise((r) => setTimeout(r, 1950));
    }
    return row;
  };
  const t0B = performance.now();
  const resB = (await synthTool.execute({ taskId: jB.hid }, jB.ctx as never)) as { ok: boolean; code: string };
  const elapsedB = performance.now() - t0B;
  rowForHook = null;
  onServerHit = null;
  assert.equal(delayedB, true);
  assert.equal(resB.ok, false);
  assert.equal(resB.code, "STORAGE");
  assert.ok(elapsedB < 1850, `before_store must enforce 1500ms budget even on hanging Promise, took ${Math.round(elapsedB)}ms`);
  assert.equal(synthCalls, 1, "must not retry or fall back to second paid route");
  await new Promise((r) => setTimeout(r, 650));
  assert.equal(synthCalls, 1);
  assert.deepEqual(inspect(jB.hid), { status: "failed", textLen: null, artifactHandle: null, errorCode: "STORAGE" });
  assert.equal(countArtifacts(), 0, "late rowFor resolution must not store artifact");
  const repB = (await synthTool.execute({ taskId: jB.hid }, jB.ctx as never)) as { ok: boolean; code: string };
  assert.equal(repB.ok, false);
  assert.equal(repB.code, "STORAGE");
  assert.equal(synthCalls, 1);
  await finish(jB.hid, jB.firedAt);

  // (c) Hanging rowFor (2200ms) aborted at 50ms must return promptly without waiting 2200ms
  const jC = await makeJob("Зависшее чтение helper с отменой через 50мс");
  let callC = 0;
  let resolveLateC: ((v: unknown) => void) | null = null;
  let lateTimer: ReturnType<typeof setTimeout> | null = null;
  rowForHook = async (id) => {
    callC += 1;
    const row = await helperStore.getHelper(id);
    if (callC === 2) {
      return await new Promise((resolveLate) => {
        resolveLateC = resolveLate;
        lateTimer = setTimeout(() => resolveLate(row), 2200);
      });
    }
    return row;
  };
  const acC = new AbortController();
  const abortTimer = setTimeout(() => acC.abort(), 50);
  const t0C = performance.now();
  const resC = (await synthTool.execute({ taskId: jC.hid }, { ...jC.ctx, abortSignal: acC.signal } as never)) as { ok: boolean; code: string };
  const elapsedC = performance.now() - t0C;
  clearTimeout(abortTimer);
  rowForHook = null;
  assert.ok(elapsedC < 450, `abort at 50ms must interrupt hanging rowFor promptly, took ${Math.round(elapsedC)}ms`);
  assert.equal(resC.ok, false);
  assert.equal(resC.code, "CANCELLED");
  assert.equal(synthCalls, 1);
  // Explicitly resolve the deferred promise now to confirm late resolution does not resume work
  const latestRowC = await helperStore.getHelper(jC.hid);
  if (lateTimer) clearTimeout(lateTimer);
  resolveLateC?.(latestRowC);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(synthCalls, 1, "late resolution after abort must not resume synthesis");
  await finish(jC.hid, jC.firedAt);

  // (d) Brief transient error (< 1500ms) still recovers
  const jD = await makeJob("Краткий сбой чтения helper восстанавливается");
  let callD = 0;
  rowForHook = (id) => {
    callD += 1;
    if (callD === 2) throw new Error("brief transient EAGAIN");
    return helperStore.getHelper(id);
  };
  const resD = (await synthTool.execute({ taskId: jD.hid }, jD.ctx as never)) as { ok: boolean; code: string; audioHandle?: string };
  rowForHook = null;
  assert.equal(resD.ok, true);
  assert.equal(resD.code, "SYNTHESIZED");
  assert.match(String(resD.audioHandle), ARTIFACT_HANDLE_RE);
  assert.equal(synthCalls, 2);
  await finish(jD.hid, jD.firedAt, "done");
});

test("cancellation before dispatch fails the job while cancellation after dispatch leaves it unconfirmed", async (t) => {
  const ivaRoot = resolve(import.meta.dirname, "../../../iva");
  if (!existsSync(join(ivaRoot, "agent/lib/helper-store.ts"))) {
    t.skip("sibling IVA checkout not present");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "iva-tts-cancel-boundary-"));
  const prevEnv = { ...process.env };
  const prevCwd = process.cwd();
  t.after(() => {
    process.chdir(prevCwd);
    process.env = prevEnv;
    rmSync(dir, { recursive: true, force: true });
  });

  process.env.ASSISTANT_DATA_DIR = dir;
  process.env.TELEGRAM_ALLOWED_USER_IDS = "1001";
  process.env.TELEGRAM_BOT_TOKEN = "9900:mock-token";
  const configPath = (process.env.IVA_TTS_NET_CONFIG = join(dir, "services.json"));
  const tls = makeTlsFixture(dir);
  const realAudio = makeRealOggOpus(1);
  writeFileSync(join(dir, "token"), "h".repeat(40));

  const receivedPaths: string[] = [];
  let holdPrimaryBody = false;
  let signalBodyReceived!: () => void;
  let bodyReceivedPromise = new Promise<void>((r) => { signalBodyReceived = r; });
  const resetBodyBarrier = () => {
    bodyReceivedPromise = new Promise<void>((r) => { signalBodyReceived = r; });
  };
  const server = createHttpsServer({ key: readFileSync(tls.key), cert: readFileSync(tls.cert) }, (req, res) => {
    req.resume();
    req.on("end", () => {
      if (req.method === "GET" && req.url === "/health") { res.writeHead(204).end(); return; }
      const path = req.url ?? "";
      receivedPaths.push(path);
      if (path === "/v1/speech" && holdPrimaryBody) {
        signalBodyReceived();
        return; // hold open with no response after full POST body received
      }
      res.writeHead(200, { "Content-Type": "audio/ogg", "X-Silero-Server-Id": "cancel-boundary-srv" });
      res.end(realAudio);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const port = (server.address() as { port: number }).port;

  const closedServer = createHttpsServer({ key: readFileSync(tls.key), cert: readFileSync(tls.cert) });
  closedServer.listen(0, "127.0.0.1");
  await once(closedServer, "listening");
  const deadPort = (closedServer.address() as { port: number }).port;
  await new Promise<void>((res) => closedServer.close(() => res()));

  const writeServices = (services: unknown[]) => writeFileSync(configPath, JSON.stringify({ services }));
  const sileroRoute = (name: string, url: string) => ({
    type: "silero",
    name,
    url,
    login: "iva",
    tokenFile: join(dir, "token"),
    caFile: tls.cert,
    scope: "internal",
    cost: "paid",
    access: "private",
    timeoutMs: 5000,
  });

  process.chdir(ivaRoot);
  const { default: synthTool } = await import("../sh.iva/extension/tools/synthesize.ts");
  const { ports } = await import("../sh.iva/extension/lib/orders.ts");
  const { openLedger } = await import("../sh.iva/extension/lib/ledger.ts");
  const { dataDir: pluginDataDir } = await import("../sh.iva/extension/lib/voice.ts");
  const helperStore = await import(pathToFileURL(join(ivaRoot, "agent/lib/helper-store.ts")).href);

  const prevGate = ports.gate;
  const prevRowFor = ports.rowFor;
  const prevTick = ports.tick;
  let rowForHook: ((id: string) => Promise<unknown> | unknown) | null = null;
  t.after(() => {
    ports.gate = prevGate;
    ports.rowFor = prevRowFor;
    ports.tick = prevTick;
  });
  ports.gate = async () => {};
  ports.tick = async () => {};
  ports.rowFor = async (id: string) => {
    if (rowForHook) return rowForHook(id);
    return helperStore.getHelper(id);
  };

  const ownerCtx = {
    session: {
      id: "sess-cancel-boundary-owner",
      turn: { id: "turn-cancel-boundary-owner" },
      auth: {
        initiator: { authenticator: "telegram-webhook", principalType: "user", principalId: "telegram:1001", attributes: { chat_id: "1001", user_id: "1001", chat_type: "private", message_id: "61" } },
        current: { authenticator: "telegram-webhook", principalType: "user", principalId: "telegram:1001", attributes: { chat_id: "1001", user_id: "1001", chat_type: "private", message_id: "61" } },
      },
    },
  };
  const makeJob = async (text: string) => {
    const q = (await synthTool.execute({ text, voice: "aidar.local", cost: "paid", background: true }, ownerCtx as never)) as { ok: boolean; job?: string };
    assert.equal(q.ok, true);
    const hid = String(q.job);
    const cl = await helperStore.claimHelper(hid, { ownerStartedAt: Date.now() }, Date.now());
    assert.ok(cl?.run);
    await helperStore.recordHelperSession(hid, cl.run.firedAt, `sess-${hid}`);
    const ctx = {
      session: {
        id: `sess-${hid}`,
        turn: { id: `turn-${hid}` },
        auth: {
          initiator: { authenticator: "iva-bearer", principalType: "service", principalId: "iva-internal-client", attributes: { iva_turn: "helper", iva_helper: hid } },
          current: { authenticator: "iva-bearer", principalType: "service", principalId: "iva-internal-client", attributes: { iva_turn: "helper", iva_helper: hid } },
        },
      },
    };
    return { hid, firedAt: cl.run.firedAt, ctx };
  };
  const finish = async (hid: string, firedAt: number) => {
    await helperStore.finalizeHelper(
      hid,
      { kind: "running", firedAt },
      { outcome: "failed", summary: null, reason: "test", model: "test", steps: 1, tokens: 1 },
      Date.now(),
    );
  };
  const inspect = (hid: string) => {
    const db = openLedger(pluginDataDir());
    try {
      const r = db.db.prepare("SELECT status, length(text) AS textLen, errorCode FROM synthesis_jobs WHERE taskId = ?").get(hid) as { status: string; textLen: number | null; errorCode: string | null };
      return { status: r.status, textLen: r.textLen, errorCode: r.errorCode };
    } finally {
      db.close();
    }
  };

  // (a) Cancel during before_attempt barrier (0 network calls)
  writeServices([
    sileroRoute("PaidPrimary", `https://127.0.0.1:${port}/v1/speech`),
    sileroRoute("PaidFallback", `https://127.0.0.1:${port}/v1/speech/fallback`),
  ]);
  const jA = await makeJob("Отмена до первого запроса по барьеру");
  let callA = 0;
  let signalEnteredA!: () => void;
  const enteredA = new Promise<void>((r) => { signalEnteredA = r; });
  let releaseA!: () => void;
  const releasedA = new Promise<void>((r) => { releaseA = r; });
  rowForHook = async (id) => {
    callA += 1;
    const row = await helperStore.getHelper(id);
    if (callA === 2) {
      signalEnteredA();
      await releasedA;
    }
    return row;
  };
  const acA = new AbortController();
  const pA = synthTool.execute({ taskId: jA.hid }, { ...jA.ctx, abortSignal: acA.signal } as never) as Promise<{ ok: boolean; code: string }>;
  await enteredA;
  assert.deepEqual(receivedPaths, [], "no POST must have occurred at before_attempt barrier");
  const t0A = performance.now();
  acA.abort();
  const safetyA = setTimeout(() => releaseA(), 2500);
  const resA = await pA;
  clearTimeout(safetyA);
  const elapsedA = performance.now() - t0A;
  rowForHook = null;
  assert.ok(elapsedA < 1000, `abort during before_attempt barrier must resolve promptly, took ${Math.round(elapsedA)}ms`);
  assert.equal(resA.ok, false);
  assert.equal(resA.code, "CANCELLED", "cancel during before_attempt must be CANCELLED, not UNCONFIRMED");
  assert.deepEqual(receivedPaths, []);
  assert.deepEqual(inspect(jA.hid), { status: "failed", textLen: null, errorCode: "CANCELLED" });
  const oA = (await synthTool.execute({ taskId: jA.hid }, ownerCtx as never)) as { ok: boolean; code: string };
  assert.equal(oA.ok, false);
  assert.equal(oA.code, "CANCELLED");
  // Release barrier afterwards and confirm no delayed network call
  releaseA();
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(receivedPaths, []);
  assert.deepEqual(inspect(jA.hid), { status: "failed", textLen: null, errorCode: "CANCELLED" });
  await finish(jA.hid, jA.firedAt);

  // (b) Cancel AFTER full POST body received at provider barrier (with 2 paid routes)
  receivedPaths.length = 0;
  resetBodyBarrier();
  holdPrimaryBody = true;
  const jB = await makeJob("Отмена после получения тела запроса провайдером");
  const acB = new AbortController();
  const pB = synthTool.execute({ taskId: jB.hid }, { ...jB.ctx, abortSignal: acB.signal } as never) as Promise<{ ok: boolean; code: string }>;
  await bodyReceivedPromise;
  acB.abort();
  const resB = await pB;
  holdPrimaryBody = false;
  assert.equal(resB.ok, false);
  assert.equal(resB.code, "UNCONFIRMED", "cancel after provider accepted body must remain UNCONFIRMED");
  assert.deepEqual(receivedPaths, ["/v1/speech"]);
  assert.deepEqual(inspect(jB.hid), { status: "uncertain", textLen: null, errorCode: "UNCONFIRMED" });
  const oB = (await synthTool.execute({ taskId: jB.hid }, ownerCtx as never)) as { ok: boolean; code: string };
  assert.equal(oB.ok, false);
  assert.equal(oB.code, "UNCONFIRMED");
  const repB = (await synthTool.execute({ taskId: jB.hid }, jB.ctx as never)) as { ok: boolean; code: string };
  assert.equal(repB.ok, false);
  assert.equal(repB.code, "UNCONFIRMED");
  assert.deepEqual(receivedPaths, ["/v1/speech"]);
  await finish(jB.hid, jB.firedAt);

  // (c) Cancel during route 2's before_attempt after route 1 failed demonstrably pre-dispatch (ECONNREFUSED)
  receivedPaths.length = 0;
  writeServices([
    sileroRoute("PaidDead", `https://127.0.0.1:${deadPort}/v1/speech`),
    sileroRoute("PaidFallback", `https://127.0.0.1:${port}/v1/speech/fallback`),
  ]);
  const jC = await makeJob("Отмена на втором маршруте после ECONNREFUSED первого");
  let callC = 0;
  let signalEnteredC!: () => void;
  const enteredC = new Promise<void>((r) => { signalEnteredC = r; });
  let releaseC!: () => void;
  const releasedC = new Promise<void>((r) => { releaseC = r; });
  rowForHook = async (id) => {
    callC += 1;
    const row = await helperStore.getHelper(id);
    if (callC === 3) {
      // call 1 = pre-claim, call 2 = route 1 before_attempt (ECONNREFUSED), call 3 = route 2 before_attempt
      signalEnteredC();
      await releasedC;
    }
    return row;
  };
  const acC = new AbortController();
  const pC = synthTool.execute({ taskId: jC.hid }, { ...jC.ctx, abortSignal: acC.signal } as never) as Promise<{ ok: boolean; code: string }>;
  await enteredC;
  assert.deepEqual(receivedPaths, []);
  const t0C = performance.now();
  acC.abort();
  const safetyC = setTimeout(() => releaseC(), 2500);
  const resC = await pC;
  clearTimeout(safetyC);
  const elapsedC = performance.now() - t0C;
  rowForHook = null;
  releaseC();
  assert.ok(elapsedC < 1000, `abort during route 2 before_attempt barrier must resolve promptly, took ${Math.round(elapsedC)}ms`);
  assert.equal(resC.ok, false);
  assert.equal(resC.code, "CANCELLED");
  assert.deepEqual(receivedPaths, []);
  assert.deepEqual(inspect(jC.hid), { status: "failed", textLen: null, errorCode: "CANCELLED" });
  await finish(jC.hid, jC.firedAt);
});

test("failed or stalled OpenRouter stream cancellation preserves the provider status without unhandled rejections", async (t) => {
  const ivaRoot = resolve(import.meta.dirname, "../../../iva");
  if (!existsSync(join(ivaRoot, "agent/lib/helper-store.ts"))) {
    t.skip("sibling IVA checkout not present");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "iva-tts-stream-cleanup-"));
  const prevEnv = { ...process.env };
  const prevCwd = process.cwd();
  const prevFetch = globalThis.fetch;
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  t.after(() => {
    process.off("unhandledRejection", onUnhandled);
    globalThis.fetch = prevFetch;
    process.chdir(prevCwd);
    process.env = prevEnv;
    rmSync(dir, { recursive: true, force: true });
  });

  process.env.ASSISTANT_DATA_DIR = dir;
  process.env.TELEGRAM_ALLOWED_USER_IDS = "1001";
  process.env.TELEGRAM_BOT_TOKEN = "9900:mock-token";
  process.env.OPENROUTER_API_KEY = "sk-or-v1-" + "r".repeat(64);
  const configPath = (process.env.IVA_TTS_NET_CONFIG = join(dir, "services.json"));
  writeFileSync(
    configPath,
    JSON.stringify({
      services: [
        { type: "openrouter", name: "PaidOpenRouterPrimary", scope: "external", cost: "paid", access: "public", timeoutMs: 5000 },
        { type: "openrouter", name: "PaidOpenRouterFallback", scope: "external", cost: "paid", access: "public", timeoutMs: 5000 },
      ],
    }),
  );

  let orCalls = 0;
  let orHandler: (callIndex: number) => Response = () => new Response("unset", { status: 500 });
  const tgCalls: string[] = [];
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.includes("openrouter.ai/api/v1/audio/speech")) {
      orCalls += 1;
      return orHandler(orCalls);
    }
    if (u.includes("api.telegram.org")) {
      const method = u.split("/").pop() ?? "";
      tgCalls.push(method);
      if (method === "sendVoice") {
        return new Response(JSON.stringify({ ok: true, result: { message_id: 1001, chat: { id: 1001 }, voice: { duration: 1 } } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1002, chat: { id: 1001 } } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return prevFetch(url, init);
  };

  process.chdir(ivaRoot);
  const { default: synthTool } = await import("../sh.iva/extension/tools/synthesize.ts");
  const { default: speakTool } = await import("../sh.iva/extension/tools/speak.ts");
  const { ports } = await import("../sh.iva/extension/lib/orders.ts");
  const { openLedger } = await import("../sh.iva/extension/lib/ledger.ts");
  const { dataDir: pluginDataDir } = await import("../sh.iva/extension/lib/voice.ts");
  const helperStore = await import(pathToFileURL(join(ivaRoot, "agent/lib/helper-store.ts")).href);

  const prevGate = ports.gate;
  const prevRowFor = ports.rowFor;
  const prevTick = ports.tick;
  t.after(() => {
    ports.gate = prevGate;
    ports.rowFor = prevRowFor;
    ports.tick = prevTick;
  });
  ports.gate = async () => {};
  ports.rowFor = (id: string) => helperStore.getHelper(id);
  ports.tick = async () => {};

  const ownerCtx = (msgId = "401", intent: "new" | "previous" = "new") => ({
    session: {
      id: "sess-stream-cleanup-owner",
      turn: { id: `turn-stream-cleanup-${msgId}` },
      auth: {
        initiator: { authenticator: "telegram-webhook", principalType: "user", principalId: "telegram:1001", attributes: { chat_id: "1001", user_id: "1001", chat_type: "private", message_id: msgId, voice_intent: intent } },
        current: { authenticator: "telegram-webhook", principalType: "user", principalId: "telegram:1001", attributes: { chat_id: "1001", user_id: "1001", chat_type: "private", message_id: msgId, voice_intent: intent } },
      },
    },
  });
  const makeJob = async (text: string) => {
    const q = (await synthTool.execute(
      { text, voice: "eve.cloud", cost: "paid", scope: "external", access: "public", background: true },
      ownerCtx() as never,
    )) as { ok: boolean; job?: string };
    assert.equal(q.ok, true);
    const hid = String(q.job);
    const cl = await helperStore.claimHelper(hid, { ownerStartedAt: Date.now() }, Date.now());
    assert.ok(cl?.run);
    await helperStore.recordHelperSession(hid, cl.run.firedAt, `sess-${hid}`);
    const ctx = {
      session: {
        id: `sess-${hid}`,
        turn: { id: `turn-${hid}` },
        auth: {
          initiator: { authenticator: "iva-bearer", principalType: "service", principalId: "iva-internal-client", attributes: { iva_turn: "helper", iva_helper: hid } },
          current: { authenticator: "iva-bearer", principalType: "service", principalId: "iva-internal-client", attributes: { iva_turn: "helper", iva_helper: hid } },
        },
      },
    };
    return { hid, firedAt: cl.run.firedAt, ctx };
  };
  const finish = async (hid: string, firedAt: number, outcome: "done" | "failed" = "failed") => {
    await helperStore.finalizeHelper(
      hid,
      { kind: "running", firedAt },
      { outcome, summary: outcome === "done" ? "done" : null, reason: outcome === "done" ? null : "test", model: "test", steps: 1, tokens: 1 },
      Date.now(),
    );
  };
  const inspect = (hid: string) => {
    const db = openLedger(pluginDataDir());
    try {
      const r = db.db.prepare("SELECT status, length(text) AS textLen, errorCode FROM synthesis_jobs WHERE taskId = ?").get(hid) as { status: string; textLen: number | null; errorCode: string | null };
      return { status: r.status, textLen: r.textLen, errorCode: r.errorCode };
    } finally {
      db.close();
    }
  };
  const erroredResponse = (status: number) =>
    new Response(new ReadableStream({ start(c) { c.error(new Error("response reset")); } }), { status });

  // (a) Exact verdict reproduction: errored ReadableStream on HTTP 504
  orCalls = 0;
  orHandler = () => erroredResponse(504);
  const jA = await makeJob("OpenRouter 504 с повреждённым потоком");
  const hA = (await synthTool.execute({ taskId: jA.hid }, jA.ctx as never)) as { ok: boolean; code: string };
  assert.equal(orCalls, 1, "errored stream on OpenRouter HTTP 504 must NOT trigger second paid call");
  assert.equal(hA.ok, false);
  assert.equal(hA.code, "UNCONFIRMED");
  assert.deepEqual(inspect(jA.hid), { status: "uncertain", textLen: null, errorCode: "UNCONFIRMED" });
  const oA = (await synthTool.execute({ taskId: jA.hid }, ownerCtx() as never)) as { ok: boolean; code: string };
  assert.equal(oA.ok, false);
  assert.equal(oA.code, "UNCONFIRMED");
  const repA = (await synthTool.execute({ taskId: jA.hid }, jA.ctx as never)) as { ok: boolean; code: string };
  assert.equal(repA.ok, false);
  assert.equal(repA.code, "UNCONFIRMED");
  assert.equal(orCalls, 1);

  // Fresh child-process restart must also refuse retry
  const synthToolPath = resolve(import.meta.dirname, "../sh.iva/extension/tools/synthesize.ts");
  const ordersPath = resolve(import.meta.dirname, "../sh.iva/extension/lib/orders.ts");
  const restartCode = `
    import { registerHooks } from "node:module";
    import { readFileSync } from "node:fs";
    import { join } from "node:path";
    const coreDir = ${JSON.stringify(join(ivaRoot, "packages/iva-core"))};
    const pkg = JSON.parse(readFileSync(join(coreDir, "package.json"), "utf8"));
    const map = Object.fromEntries(Object.entries(pkg.exports).map(([k, v]) => [k === "." ? "eve" : "eve/" + k.slice(2), join(coreDir, v.default ?? v)]));
    registerHooks({ resolve(spec, ctx, next) { if (spec in map) return { url: new URL("file://" + map[spec]).href, shortCircuit: true }; return next(spec, ctx); } });
    const { default: synthTool } = await import(${JSON.stringify(pathToFileURL(synthToolPath).href)});
    const { ports } = await import(${JSON.stringify(pathToFileURL(ordersPath).href)});
    const helperStore = await import(${JSON.stringify(pathToFileURL(join(ivaRoot, "agent/lib/helper-store.ts")).href)});
    ports.gate = async () => {};
    ports.rowFor = (id) => helperStore.getHelper(id);
    const out = await synthTool.execute(
      { taskId: ${JSON.stringify(jA.hid)} },
      {
        session: {
          id: ${JSON.stringify(`sess-${jA.hid}`)},
          turn: { id: "turn-restart" },
          auth: {
            initiator: { authenticator: "iva-bearer", principalType: "service", principalId: "iva-internal-client", attributes: { iva_turn: "helper", iva_helper: ${JSON.stringify(jA.hid)} } },
            current: { authenticator: "iva-bearer", principalType: "service", principalId: "iva-internal-client", attributes: { iva_turn: "helper", iva_helper: ${JSON.stringify(jA.hid)} } },
          },
        },
      },
    );
    console.log(JSON.stringify(out));
  `;
  const restartParsed = JSON.parse(
    await runAsyncNodeScript(restartCode, ivaRoot, { ...process.env }),
  ) as { ok: boolean; code: string };
  assert.equal(restartParsed.ok, false);
  assert.equal(restartParsed.code, "UNCONFIRMED");
  assert.equal(orCalls, 1);
  await finish(jA.hid, jA.firedAt);

  // (b) Control: normal body HTTP 504
  orCalls = 0;
  orHandler = () => new Response("gateway timeout", { status: 504 });
  const jB = await makeJob("OpenRouter 504 с обычным телом");
  const hB = (await synthTool.execute({ taskId: jB.hid }, jB.ctx as never)) as { ok: boolean; code: string };
  assert.equal(orCalls, 1);
  assert.equal(hB.ok, false);
  assert.equal(hB.code, "UNCONFIRMED");
  assert.deepEqual(inspect(jB.hid), { status: "uncertain", textLen: null, errorCode: "UNCONFIRMED" });
  const oB = (await synthTool.execute({ taskId: jB.hid }, ownerCtx() as never)) as { ok: boolean; code: string };
  assert.equal(oB.ok, false);
  assert.equal(oB.code, "UNCONFIRMED");
  await finish(jB.hid, jB.firedAt);

  // (c) Hanging cancel() on HTTP 504 must return promptly without blocking
  orCalls = 0;
  orHandler = () => new Response(new ReadableStream({ cancel() { return new Promise(() => {}); } }), { status: 504 });
  const jC = await makeJob("OpenRouter 504 с зависающей очисткой потока");
  const t0C = performance.now();
  const hC = (await synthTool.execute({ taskId: jC.hid }, jC.ctx as never)) as { ok: boolean; code: string };
  const elapsedC = performance.now() - t0C;
  assert.ok(elapsedC < 500, `hanging cancel() must not block HTTP 504 handling, took ${Math.round(elapsedC)}ms`);
  assert.equal(orCalls, 1);
  assert.equal(hC.ok, false);
  assert.equal(hC.code, "UNCONFIRMED");
  assert.deepEqual(inspect(jC.hid), { status: "uncertain", textLen: null, errorCode: "UNCONFIRMED" });
  await finish(jC.hid, jC.firedAt);

  // (d) Ordinary speak (source=new) with errored-stream HTTP 504
  orCalls = 0;
  tgCalls.length = 0;
  orHandler = () => erroredResponse(504);
  const sD = (await speakTool.execute(
    { source: "new", text: "Обычный speak OpenRouter 504", voice: "eve.cloud", cost: "paid", scope: "external", access: "public" },
    ownerCtx("402", "new") as never,
  )) as { ok: boolean; code: string; voiceDelivered: boolean; unavailable: boolean };
  assert.equal(orCalls, 1);
  assert.equal(sD.ok, false);
  assert.equal(sD.code, "UNCONFIRMED");
  assert.equal(sD.voiceDelivered, false);
  assert.equal(sD.unavailable, false);
  assert.equal(tgCalls.includes("sendVoice"), false);

  const realMp3 = execFileSync(
    "ffmpeg",
    ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=0.2", "-f", "mp3", "pipe:1"],
    { maxBuffer: 1024 * 1024 },
  );
  // (e) Definite rejection HTTP 404 with errored stream body falls back cleanly to route 2
  orCalls = 0;
  orHandler = (idx) => (idx === 1 ? erroredResponse(404) : new Response(realMp3, { status: 200, headers: { "content-type": "audio/mpeg" } }));
  const jE = await makeJob("OpenRouter 404 с повреждённым потоком переходит на резерв");
  const hE = (await synthTool.execute({ taskId: jE.hid }, jE.ctx as never)) as { ok: boolean; code: string; audioHandle?: string };
  assert.equal(orCalls, 2);
  assert.equal(hE.ok, true);
  assert.equal(hE.code, "SYNTHESIZED");
  assert.match(String(hE.audioHandle), ARTIFACT_HANDLE_RE);
  await finish(jE.hid, jE.firedAt, "done");

  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(unhandled, [], "stream cleanup failures must never produce unhandledRejection");
});

test("ambiguous gateway errors stop paid fallback while definite rejections allow another provider", async (t) => {
  const ivaRoot = resolve(import.meta.dirname, "../../../iva");
  if (!existsSync(join(ivaRoot, "agent/lib/helper-store.ts"))) {
    t.skip("sibling IVA checkout not present");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "iva-tts-gateway-reset-"));
  const prevEnv = { ...process.env };
  const prevCwd = process.cwd();
  const prevFetch = globalThis.fetch;
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  t.after(() => {
    process.off("unhandledRejection", onUnhandled);
    globalThis.fetch = prevFetch;
    process.chdir(prevCwd);
    process.env = prevEnv;
    rmSync(dir, { recursive: true, force: true });
  });

  process.env.ASSISTANT_DATA_DIR = dir;
  process.env.TELEGRAM_ALLOWED_USER_IDS = "1001";
  process.env.TELEGRAM_BOT_TOKEN = "9900:mock-token";
  process.env.OPENROUTER_API_KEY = "sk-or-v1-" + "s".repeat(64);
  const configPath = (process.env.IVA_TTS_NET_CONFIG = join(dir, "services.json"));
  const tls = makeTlsFixture(dir);
  const realAudio = makeRealOggOpus(1);
  writeFileSync(join(dir, "token"), "j".repeat(40));

  // Separate local HTTP upstream that drains POST body, counts processing, and resets socket
  let upstreamProcessed = 0;
  const upstream = createHttpServer((req, _res) => {
    req.resume();
    req.on("end", () => {
      upstreamProcessed += 1;
      req.socket.destroy();
    });
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  t.after(() => upstream.close());
  const upstreamPort = (upstream.address() as { port: number }).port;

  // HTTPS gateway for route 1 (either forwards to upstream -> 502 on ECONNRESET, or returns configured status)
  let primaryMode: { kind: "proxy" } | { kind: "status"; code: number } = { kind: "proxy" };
  let fallbackCalls = 0;
  const gwServer = createHttpsServer({ key: readFileSync(tls.key), cert: readFileSync(tls.cert) }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      if (req.method === "GET" && req.url === "/health") { res.writeHead(204).end(); return; }
      const path = req.url ?? "";
      if (path === "/v1/speech/fallback") {
        fallbackCalls += 1;
        res.writeHead(200, { "Content-Type": "audio/ogg", "X-Silero-Server-Id": "stream-cleanup-fb" });
        res.end(realAudio);
        return;
      }
      if (primaryMode.kind === "status") {
        res.writeHead(primaryMode.code, { "Content-Type": "text/plain", "X-Silero-Server-Id": "stream-cleanup-gw" });
        res.end(`HTTP ${primaryMode.code}`);
        return;
      }
      const body = Buffer.concat(chunks);
      const proxyReq = httpRequest(
        {
          host: "127.0.0.1",
          port: upstreamPort,
          path: "/internal/speech",
          method: "POST",
          headers: { "content-type": "application/json", "content-length": body.length },
        },
        (proxyRes) => {
          proxyRes.resume();
          proxyRes.on("end", () => {
            res.writeHead(proxyRes.statusCode ?? 502, { "X-Silero-Server-Id": "stream-cleanup-gw" });
            res.end("upstream reply");
          });
        },
      );
      proxyReq.on("error", () => {
        if (!res.headersSent) {
          res.writeHead(502, { "Content-Type": "text/plain", "X-Silero-Server-Id": "stream-cleanup-gw" });
          res.end("Bad Gateway");
        }
      });
      proxyReq.end(body);
    });
  });
  gwServer.listen(0, "127.0.0.1");
  await once(gwServer, "listening");
  t.after(() => gwServer.close());
  const gwPort = (gwServer.address() as { port: number }).port;

  // Unused local port for ECONNREFUSED pre-dispatch fallback check
  const closedServer = createHttpsServer({ key: readFileSync(tls.key), cert: readFileSync(tls.cert) });
  closedServer.listen(0, "127.0.0.1");
  await once(closedServer, "listening");
  const deadPort = (closedServer.address() as { port: number }).port;
  await new Promise<void>((res) => closedServer.close(() => res()));

  let orCalls = 0;
  let orHandler: (callIndex: number) => Response = () => new Response("unset", { status: 500 });
  const tgCalls: string[] = [];
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.includes("openrouter.ai/api/v1/audio/speech")) {
      orCalls += 1;
      return orHandler(orCalls);
    }
    if (u.includes("api.telegram.org")) {
      const method = u.split("/").pop() ?? "";
      tgCalls.push(method);
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1003, chat: { id: 1001 } } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return prevFetch(url, init);
  };

  const writeServices = (services: unknown[]) => writeFileSync(configPath, JSON.stringify({ services }));
  const sileroRoute = (name: string, url: string) => ({
    type: "silero",
    name,
    url,
    login: "iva",
    tokenFile: join(dir, "token"),
    caFile: tls.cert,
    scope: "internal",
    cost: "paid",
    access: "private",
    timeoutMs: 5000,
  });

  process.chdir(ivaRoot);
  const { default: synthTool } = await import("../sh.iva/extension/tools/synthesize.ts");
  const { default: speakTool } = await import("../sh.iva/extension/tools/speak.ts");
  const { ports } = await import("../sh.iva/extension/lib/orders.ts");
  const { openLedger } = await import("../sh.iva/extension/lib/ledger.ts");
  const { dataDir: pluginDataDir } = await import("../sh.iva/extension/lib/voice.ts");
  const helperStore = await import(pathToFileURL(join(ivaRoot, "agent/lib/helper-store.ts")).href);

  const prevGate = ports.gate;
  const prevRowFor = ports.rowFor;
  const prevTick = ports.tick;
  t.after(() => {
    ports.gate = prevGate;
    ports.rowFor = prevRowFor;
    ports.tick = prevTick;
  });
  ports.gate = async () => {};
  ports.rowFor = (id: string) => helperStore.getHelper(id);
  ports.tick = async () => {};

  const ownerCtx = (msgId = "501", intent: "new" | "previous" = "new") => ({
    session: {
      id: "sess-gateway-reset-owner",
      turn: { id: `turn-gateway-reset-${msgId}` },
      auth: {
        initiator: { authenticator: "telegram-webhook", principalType: "user", principalId: "telegram:1001", attributes: { chat_id: "1001", user_id: "1001", chat_type: "private", message_id: msgId, voice_intent: intent } },
        current: { authenticator: "telegram-webhook", principalType: "user", principalId: "telegram:1001", attributes: { chat_id: "1001", user_id: "1001", chat_type: "private", message_id: msgId, voice_intent: intent } },
      },
    },
  });
  const makeJob = async (text: string, opts: { voice?: string; scope?: "internal" | "external"; access?: "private" | "public" } = {}) => {
    const q = (await synthTool.execute(
      {
        text,
        voice: opts.voice ?? "aidar.local",
        cost: "paid",
        ...(opts.scope ? { scope: opts.scope } : {}),
        ...(opts.access ? { access: opts.access } : {}),
        background: true,
      },
      ownerCtx() as never,
    )) as { ok: boolean; job?: string };
    assert.equal(q.ok, true);
    const hid = String(q.job);
    const cl = await helperStore.claimHelper(hid, { ownerStartedAt: Date.now() }, Date.now());
    assert.ok(cl?.run);
    await helperStore.recordHelperSession(hid, cl.run.firedAt, `sess-${hid}`);
    const ctx = {
      session: {
        id: `sess-${hid}`,
        turn: { id: `turn-${hid}` },
        auth: {
          initiator: { authenticator: "iva-bearer", principalType: "service", principalId: "iva-internal-client", attributes: { iva_turn: "helper", iva_helper: hid } },
          current: { authenticator: "iva-bearer", principalType: "service", principalId: "iva-internal-client", attributes: { iva_turn: "helper", iva_helper: hid } },
        },
      },
    };
    return { hid, firedAt: cl.run.firedAt, ctx };
  };
  const finish = async (hid: string, firedAt: number, outcome: "done" | "failed" = "failed") => {
    await helperStore.finalizeHelper(
      hid,
      { kind: "running", firedAt },
      { outcome, summary: outcome === "done" ? "done" : null, reason: outcome === "done" ? null : "test", model: "test", steps: 1, tokens: 1 },
      Date.now(),
    );
  };
  const inspect = (hid: string) => {
    const db = openLedger(pluginDataDir());
    try {
      const r = db.db.prepare("SELECT status, length(text) AS textLen, errorCode FROM synthesis_jobs WHERE taskId = ?").get(hid) as { status: string; textLen: number | null; errorCode: string | null };
      return { status: r.status, textLen: r.textLen, errorCode: r.errorCode };
    } finally {
      db.close();
    }
  };

  // (a) Exact verdict reproduction: Silero HTTPS gateway -> HTTP upstream reset -> HTTP 502
  writeServices([
    sileroRoute("PaidGateway", `https://127.0.0.1:${gwPort}/v1/speech`),
    sileroRoute("PaidFallback", `https://127.0.0.1:${gwPort}/v1/speech/fallback`),
  ]);
  primaryMode = { kind: "proxy" };
  upstreamProcessed = 0;
  fallbackCalls = 0;
  const jA = await makeJob("Шлюз получил ECONNRESET после обработки и вернул 502");
  const hA = (await synthTool.execute({ taskId: jA.hid }, jA.ctx as never)) as { ok: boolean; code: string };
  assert.equal(upstreamProcessed, 1, "upstream must have processed request once");
  assert.equal(fallbackCalls, 0, "gateway HTTP 502 must NOT fall back to second paid Silero route");
  assert.equal(hA.ok, false);
  assert.equal(hA.code, "UNCONFIRMED");
  assert.deepEqual(inspect(jA.hid), { status: "uncertain", textLen: null, errorCode: "UNCONFIRMED" });
  const oA = (await synthTool.execute({ taskId: jA.hid }, ownerCtx() as never)) as { ok: boolean; code: string };
  assert.equal(oA.ok, false);
  assert.equal(oA.code, "UNCONFIRMED");
  const repA = (await synthTool.execute({ taskId: jA.hid }, jA.ctx as never)) as { ok: boolean; code: string };
  assert.equal(repA.ok, false);
  assert.equal(repA.code, "UNCONFIRMED");
  assert.equal(upstreamProcessed, 1);
  assert.equal(fallbackCalls, 0);

  // Fresh child-process restart must also refuse retry
  const synthToolPath = resolve(import.meta.dirname, "../sh.iva/extension/tools/synthesize.ts");
  const ordersPath = resolve(import.meta.dirname, "../sh.iva/extension/lib/orders.ts");
  const restartCode = `
    import { registerHooks } from "node:module";
    import { readFileSync } from "node:fs";
    import { join } from "node:path";
    const coreDir = ${JSON.stringify(join(ivaRoot, "packages/iva-core"))};
    const pkg = JSON.parse(readFileSync(join(coreDir, "package.json"), "utf8"));
    const map = Object.fromEntries(Object.entries(pkg.exports).map(([k, v]) => [k === "." ? "eve" : "eve/" + k.slice(2), join(coreDir, v.default ?? v)]));
    registerHooks({ resolve(spec, ctx, next) { if (spec in map) return { url: new URL("file://" + map[spec]).href, shortCircuit: true }; return next(spec, ctx); } });
    const { default: synthTool } = await import(${JSON.stringify(pathToFileURL(synthToolPath).href)});
    const { ports } = await import(${JSON.stringify(pathToFileURL(ordersPath).href)});
    const helperStore = await import(${JSON.stringify(pathToFileURL(join(ivaRoot, "agent/lib/helper-store.ts")).href)});
    ports.gate = async () => {};
    ports.rowFor = (id) => helperStore.getHelper(id);
    const out = await synthTool.execute(
      { taskId: ${JSON.stringify(jA.hid)} },
      {
        session: {
          id: ${JSON.stringify(`sess-${jA.hid}`)},
          turn: { id: "turn-restart" },
          auth: {
            initiator: { authenticator: "iva-bearer", principalType: "service", principalId: "iva-internal-client", attributes: { iva_turn: "helper", iva_helper: ${JSON.stringify(jA.hid)} } },
            current: { authenticator: "iva-bearer", principalType: "service", principalId: "iva-internal-client", attributes: { iva_turn: "helper", iva_helper: ${JSON.stringify(jA.hid)} } },
          },
        },
      },
    );
    console.log(JSON.stringify(out));
  `;
  const restartParsed = JSON.parse(
    await runAsyncNodeScript(restartCode, ivaRoot, { ...process.env }),
  ) as { ok: boolean; code: string };
  assert.equal(restartParsed.ok, false);
  assert.equal(restartParsed.code, "UNCONFIRMED");
  assert.equal(upstreamProcessed, 1);
  assert.equal(fallbackCalls, 0);
  await finish(jA.hid, jA.firedAt);

  // (b) Adjacent intermediary/server error statuses (500, 520, 598) on paid Silero
  for (const statusCode of [500, 520, 598] as const) {
    primaryMode = { kind: "status", code: statusCode };
    fallbackCalls = 0;
    const jB = await makeJob(`Платный Silero HTTP ${statusCode}`);
    const hB = (await synthTool.execute({ taskId: jB.hid }, jB.ctx as never)) as { ok: boolean; code: string };
    assert.equal(fallbackCalls, 0, `Silero HTTP ${statusCode} must NOT fall back to second paid route`);
    assert.equal(hB.ok, false);
    assert.equal(hB.code, "UNCONFIRMED");
    assert.deepEqual(inspect(jB.hid), { status: "uncertain", textLen: null, errorCode: "UNCONFIRMED" });
    const oB = (await synthTool.execute({ taskId: jB.hid }, ownerCtx() as never)) as { ok: boolean; code: string };
    assert.equal(oB.ok, false);
    assert.equal(oB.code, "UNCONFIRMED");
    await finish(jB.hid, jB.firedAt);
  }

  // (c) Paid OpenRouter HTTP 502 (errored stream) and 500 (normal body)
  writeServices([
    { type: "openrouter", name: "PaidOpenRouterPrimary", scope: "external", cost: "paid", access: "public", timeoutMs: 5000 },
    { type: "openrouter", name: "PaidOpenRouterFallback", scope: "external", cost: "paid", access: "public", timeoutMs: 5000 },
  ]);
  for (const [label, makeRes] of [
    ["502-errored-stream", () => new Response(new ReadableStream({ start(c) { c.error(new Error("bad gateway reset")); } }), { status: 502 })],
    ["500-normal", () => new Response("internal server error", { status: 500 })],
  ] as const) {
    orCalls = 0;
    orHandler = makeRes;
    const jC = await makeJob(`OpenRouter ${label}`, { voice: "eve.cloud", scope: "external", access: "public" });
    const hC = (await synthTool.execute({ taskId: jC.hid }, jC.ctx as never)) as { ok: boolean; code: string };
    assert.equal(orCalls, 1, `OpenRouter ${label} must stop after 1 paid call`);
    assert.equal(hC.ok, false);
    assert.equal(hC.code, "UNCONFIRMED");
    assert.deepEqual(inspect(jC.hid), { status: "uncertain", textLen: null, errorCode: "UNCONFIRMED" });
    await finish(jC.hid, jC.firedAt);
  }

  // (d) Ordinary speak (source=new and source=previous) with paid Silero HTTP 502
  writeServices([
    sileroRoute("PaidGateway", `https://127.0.0.1:${gwPort}/v1/speech`),
    sileroRoute("PaidFallback", `https://127.0.0.1:${gwPort}/v1/speech/fallback`),
  ]);
  primaryMode = { kind: "status", code: 502 };
  for (const [msgId, source] of [["502", "new"], ["503", "previous"]] as const) {
    fallbackCalls = 0;
    tgCalls.length = 0;
    const sOut = (await speakTool.execute(
      { source, text: "Обычный speak с HTTP 502", voice: "aidar.local", cost: "paid" },
      ownerCtx(msgId, source) as never,
    )) as { ok: boolean; code: string; voiceDelivered: boolean; unavailable: boolean; messageId: string | null };
    assert.equal(fallbackCalls, 0, `speak(${source}) must NOT fall back after paid HTTP 502`);
    assert.equal(sOut.ok, false);
    assert.equal(sOut.code, "UNCONFIRMED");
    assert.equal(sOut.voiceDelivered, false);
    assert.equal(sOut.unavailable, false);
    assert.equal(sOut.messageId, null);
    assert.equal(tgCalls.includes("sendVoice"), false);
  }

  // (e) Safe fallback preserved on ECONNREFUSED and confirmed 4xx contract rejections (401, 403, 429 on Silero; 402 on OpenRouter)
  for (const statusCode of [401, 403, 429] as const) {
    primaryMode = { kind: "status", code: statusCode };
    fallbackCalls = 0;
    const jE = await makeJob(`Безопасный переход после Silero HTTP ${statusCode}`);
    const hE = (await synthTool.execute({ taskId: jE.hid }, jE.ctx as never)) as { ok: boolean; code: string; audioHandle?: string };
    assert.equal(hE.ok, true, `Silero confirmed rejection HTTP ${statusCode} must preserve fallback`);
    assert.equal(hE.code, "SYNTHESIZED");
    assert.equal(fallbackCalls, 1);
    assert.match(String(hE.audioHandle), ARTIFACT_HANDLE_RE);
    await finish(jE.hid, jE.firedAt, "done");
  }

  writeServices([
    sileroRoute("PaidDead", `https://127.0.0.1:${deadPort}/v1/speech`),
    sileroRoute("PaidFallback", `https://127.0.0.1:${gwPort}/v1/speech/fallback`),
  ]);
  fallbackCalls = 0;
  const jDead = await makeJob("Безопасный переход после ECONNREFUSED");
  const hDead = (await synthTool.execute({ taskId: jDead.hid }, jDead.ctx as never)) as { ok: boolean; code: string; audioHandle?: string };
  assert.equal(hDead.ok, true);
  assert.equal(hDead.code, "SYNTHESIZED");
  assert.equal(fallbackCalls, 1);
  await finish(jDead.hid, jDead.firedAt, "done");

  writeServices([
    { type: "openrouter", name: "PaidOpenRouterPrimary", scope: "external", cost: "paid", access: "public", timeoutMs: 5000 },
    { type: "openrouter", name: "PaidOpenRouterFallback", scope: "external", cost: "paid", access: "public", timeoutMs: 5000 },
  ]);
  const realMp3 = execFileSync(
    "ffmpeg",
    ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=0.2", "-f", "mp3", "pipe:1"],
    { maxBuffer: 1024 * 1024 },
  );
  orCalls = 0;
  orHandler = (idx) => (idx === 1 ? new Response("payment required", { status: 402 }) : new Response(realMp3, { status: 200, headers: { "content-type": "audio/mpeg" } }));
  const jOr402 = await makeJob("Безопасный переход после OpenRouter HTTP 402", { voice: "eve.cloud", scope: "external", access: "public" });
  const hOr402 = (await synthTool.execute({ taskId: jOr402.hid }, jOr402.ctx as never)) as { ok: boolean; code: string; audioHandle?: string };
  assert.equal(orCalls, 2);
  assert.equal(hOr402.ok, true);
  assert.equal(hOr402.code, "SYNTHESIZED");
  assert.match(String(hOr402.audioHandle), ARTIFACT_HANDLE_RE);
  await finish(jOr402.hid, jOr402.firedAt, "done");

  assert.deepEqual(unhandled, [], "no unhandledRejection must occur");
});
test("gateway HTTP 503 stops paid fallback even with a Silero server identifier", async (t) => {
  const ivaRoot = resolve(import.meta.dirname, "../../../iva");
  const sileroApiPath = process.env.SILERO_HTTPS_SERVER_DIR
    ? join(process.env.SILERO_HTTPS_SERVER_DIR, "server", "api.mjs")
    : resolve(import.meta.dirname, "../../../../silero-https-server/server/api.mjs");
  if (!existsSync(join(ivaRoot, "agent/lib/helper-store.ts")) || !existsSync(sileroApiPath)) {
    t.skip("sibling IVA or silero-https-server checkout not present");
    return;
  }
  const { createVoiceServer } = (await import(pathToFileURL(sileroApiPath).href)) as {
    createVoiceServer: (opts: {
      cert: Buffer;
      key: Buffer;
      login: string;
      token: string;
      serverId: string;
      worker: { readonly ready: boolean; run(input: { speaker: string; text: string }): Promise<Buffer> };
    }) => ReturnType<typeof createHttpsServer>;
  };

  const dir = mkdtempSync(join(tmpdir(), "iva-tts-gateway-unavailable-"));
  const prevEnv = { ...process.env };
  const prevCwd = process.cwd();
  const prevFetch = globalThis.fetch;
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  t.after(() => {
    process.off("unhandledRejection", onUnhandled);
    globalThis.fetch = prevFetch;
    process.chdir(prevCwd);
    process.env = prevEnv;
    rmSync(dir, { recursive: true, force: true });
  });

  process.env.ASSISTANT_DATA_DIR = dir;
  process.env.TELEGRAM_ALLOWED_USER_IDS = "1001";
  process.env.TELEGRAM_BOT_TOKEN = "9900:mock-token";
  process.env.OPENROUTER_API_KEY = "sk-or-v1-" + "t".repeat(64);
  const configPath = (process.env.IVA_TTS_NET_CONFIG = join(dir, "services.json"));
  const tls = makeTlsFixture(dir);
  const certBuf = readFileSync(tls.cert);
  const keyBuf = readFileSync(tls.key);
  const token = "k".repeat(40);
  writeFileSync(join(dir, "token"), token);
  const realAudio = makeRealOggOpus(1);

  // Real Silero upstream server with controllable ready flag
  let upstreamReady = true;
  let workerRuns = 0;
  const sileroUpstream = createVoiceServer({
    cert: certBuf,
    key: keyBuf,
    login: "iva",
    token,
    serverId: "gateway-unavailable-primary",
    worker: {
      get ready() { return upstreamReady; },
      async run() {
        workerRuns += 1;
        return realAudio;
      },
    },
  });
  sileroUpstream.listen(0, "127.0.0.1");
  await once(sileroUpstream, "listening");
  t.after(() => sileroUpstream.close());
  const upstreamSileroPort = (sileroUpstream.address() as { port: number }).port;

  // Real Silero fallback server
  let fallbackRuns = 0;
  const sileroFallback = createVoiceServer({
    cert: certBuf,
    key: keyBuf,
    login: "iva",
    token,
    serverId: "gateway-unavailable-fallback",
    worker: {
      ready: true,
      async run() {
        fallbackRuns += 1;
        return realAudio;
      },
    },
  });
  sileroFallback.listen(0, "127.0.0.1");
  await once(sileroFallback, "listening");
  t.after(() => sileroFallback.close());
  const fallbackPort = (sileroFallback.address() as { port: number }).port;

  // Local HTTP upstream for ECONNRESET -> gateway 503 test
  let resetUpstreamProcessed = 0;
  const resetUpstream = createHttpServer((req, _res) => {
    req.resume();
    req.on("end", () => {
      resetUpstreamProcessed += 1;
      req.socket.destroy();
    });
  });
  resetUpstream.listen(0, "127.0.0.1");
  await once(resetUpstream, "listening");
  t.after(() => resetUpstream.close());
  const resetPort = (resetUpstream.address() as { port: number }).port;

  // HTTPS gateway in front of sileroUpstream / resetUpstream
  type GwMode = "drop_to_503_plain" | "drop_to_503_spoofed_headers" | "econnreset_to_503";
  let gwMode: GwMode = "drop_to_503_plain";
  let upstreamStatus200Count = 0;
  const { request: httpsRequest } = await import("node:https");
  const gwServer = createHttpsServer({ key: keyBuf, cert: certBuf }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      if (gwMode === "econnreset_to_503") {
        if (req.method === "GET" && req.url === "/health") { res.writeHead(204).end(); return; }
        const proxyReq = httpRequest(
          {
            host: "127.0.0.1",
            port: resetPort,
            path: "/internal/speech",
            method: "POST",
            headers: { "content-type": "application/json", "content-length": body.length },
          },
          (proxyRes) => {
            proxyRes.resume();
            proxyRes.on("end", () => {
              res.writeHead(503, { "Content-Type": "text/plain", "X-Silero-Server-Id": "gateway-unavailable-gw" });
              res.end("Service Unavailable");
            });
          },
        );
        proxyReq.on("error", () => {
          if (!res.headersSent) {
            res.writeHead(503, { "Content-Type": "text/plain", "X-Silero-Server-Id": "gateway-unavailable-gw" });
            res.end("Service Unavailable");
          }
        });
        proxyReq.end(body);
        return;
      }

      // Forward request (POST /v1/speech or GET /health) to real createVoiceServer upstream
      const upReq = httpsRequest(
        {
          host: "127.0.0.1",
          port: upstreamSileroPort,
          path: req.url,
          method: req.method,
          ca: certBuf,
          rejectUnauthorized: true,
          headers: {
            "x-silero-user": String(req.headers["x-silero-user"] ?? ""),
            authorization: String(req.headers.authorization ?? ""),
            ...(body.length ? { "content-type": String(req.headers["content-type"] ?? "application/json"), "content-length": body.length } : {}),
          },
        },
        (upRes) => {
          const upChunks: Buffer[] = [];
          upRes.on("data", (c: Buffer) => upChunks.push(c));
          upRes.on("end", () => {
            if (req.method === "GET" && req.url === "/health") {
              res.writeHead(upRes.statusCode ?? 503, upRes.headers);
              res.end(Buffer.concat(upChunks));
              return;
            }
            if (upRes.statusCode === 200) upstreamStatus200Count += 1;
            if (gwMode === "drop_to_503_spoofed_headers") {
              res.writeHead(503, {
                "X-Silero-Server-Id": "gateway-unavailable-primary",
                "Content-Type": "text/plain; charset=utf-8",
                "Content-Length": "0",
                "Cache-Control": "no-store",
                "X-Content-Type-Options": "nosniff",
                Connection: "close",
              });
              res.end();
              return;
            }
            res.writeHead(503, { "Content-Type": "text/plain" });
            res.end("Service Unavailable");
          });
        },
      );
      upReq.on("error", () => {
        if (!res.headersSent) {
          res.writeHead(503, { "Content-Type": "text/plain" });
          res.end("Service Unavailable");
        }
      });
      if (body.length) upReq.end(body);
      else upReq.end();
    });
  });
  gwServer.listen(0, "127.0.0.1");
  await once(gwServer, "listening");
  t.after(() => gwServer.close());
  const gwPort = (gwServer.address() as { port: number }).port;

  let orCalls = 0;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.includes("openrouter.ai/api/v1/audio/speech")) {
      orCalls += 1;
      return new Response("Service Unavailable", { status: 503, headers: { "content-type": "text/plain" } });
    }
    return prevFetch(url, init);
  };

  const writeServices = (services: unknown[]) => writeFileSync(configPath, JSON.stringify({ services }));
  const sileroRoute = (name: string, url: string) => ({
    type: "silero",
    name,
    url,
    login: "iva",
    tokenFile: join(dir, "token"),
    caFile: tls.cert,
    scope: "internal",
    cost: "paid",
    access: "private",
    timeoutMs: 5000,
  });

  process.chdir(ivaRoot);
  const { default: synthTool } = await import("../sh.iva/extension/tools/synthesize.ts");
  const { ports } = await import("../sh.iva/extension/lib/orders.ts");
  const { openLedger } = await import("../sh.iva/extension/lib/ledger.ts");
  const { dataDir: pluginDataDir } = await import("../sh.iva/extension/lib/voice.ts");
  const helperStore = await import(pathToFileURL(join(ivaRoot, "agent/lib/helper-store.ts")).href);

  const prevGate = ports.gate;
  const prevRowFor = ports.rowFor;
  const prevTick = ports.tick;
  t.after(() => {
    ports.gate = prevGate;
    ports.rowFor = prevRowFor;
    ports.tick = prevTick;
  });
  ports.gate = async () => {};
  ports.rowFor = (id: string) => helperStore.getHelper(id);
  ports.tick = async () => {};

  const ownerCtx = {
    session: {
      id: "sess-gateway-unavailable-owner",
      turn: { id: "turn-gateway-unavailable-owner" },
      auth: {
        initiator: { authenticator: "telegram-webhook", principalType: "user", principalId: "telegram:1001", attributes: { chat_id: "1001", user_id: "1001", chat_type: "private", message_id: "71" } },
        current: { authenticator: "telegram-webhook", principalType: "user", principalId: "telegram:1001", attributes: { chat_id: "1001", user_id: "1001", chat_type: "private", message_id: "71" } },
      },
    },
  };
  const makeJob = async (text: string, opts: { voice?: string; scope?: "internal" | "external"; access?: "private" | "public" } = {}) => {
    const q = (await synthTool.execute(
      {
        text,
        voice: opts.voice ?? "aidar.local",
        cost: "paid",
        ...(opts.scope ? { scope: opts.scope } : {}),
        ...(opts.access ? { access: opts.access } : {}),
        background: true,
      },
      ownerCtx as never,
    )) as { ok: boolean; job?: string };
    assert.equal(q.ok, true);
    const hid = String(q.job);
    const cl = await helperStore.claimHelper(hid, { ownerStartedAt: Date.now() }, Date.now());
    assert.ok(cl?.run);
    await helperStore.recordHelperSession(hid, cl.run.firedAt, `sess-${hid}`);
    const ctx = {
      session: {
        id: `sess-${hid}`,
        turn: { id: `turn-${hid}` },
        auth: {
          initiator: { authenticator: "iva-bearer", principalType: "service", principalId: "iva-internal-client", attributes: { iva_turn: "helper", iva_helper: hid } },
          current: { authenticator: "iva-bearer", principalType: "service", principalId: "iva-internal-client", attributes: { iva_turn: "helper", iva_helper: hid } },
        },
      },
    };
    return { hid, firedAt: cl.run.firedAt, ctx };
  };
  const finish = async (hid: string, firedAt: number, outcome: "done" | "failed" = "failed") => {
    await helperStore.finalizeHelper(
      hid,
      { kind: "running", firedAt },
      { outcome, summary: outcome === "done" ? "done" : null, reason: outcome === "done" ? null : "test", model: "test", steps: 1, tokens: 1 },
      Date.now(),
    );
  };
  const inspect = (hid: string) => {
    const db = openLedger(pluginDataDir());
    try {
      const r = db.db.prepare("SELECT status, length(text) AS textLen, errorCode FROM synthesis_jobs WHERE taskId = ?").get(hid) as { status: string; textLen: number | null; errorCode: string | null };
      return { status: r.status, textLen: r.textLen, errorCode: r.errorCode };
    } finally {
      db.close();
    }
  };

  // (a) Exact verdict repro #1: gateway drops Silero HTTP 200 -> plain HTTP 503
  writeServices([
    sileroRoute("PaidGateway", `https://127.0.0.1:${gwPort}/v1/speech`),
    sileroRoute("PaidFallback", `https://127.0.0.1:${fallbackPort}/v1/speech`),
  ]);
  upstreamReady = true;
  gwMode = "drop_to_503_plain";
  workerRuns = 0;
  fallbackRuns = 0;
  upstreamStatus200Count = 0;
  const jA = await makeJob("Шлюз потерял HTTP 200 от Silero и вернул обычный 503");
  const hA = (await synthTool.execute({ taskId: jA.hid }, jA.ctx as never)) as { ok: boolean; code: string };
  assert.equal(workerRuns, 1);
  assert.equal(upstreamStatus200Count, 1);
  assert.equal(fallbackRuns, 0, "gateway HTTP 503 without Silero confirmation must NOT fall back");
  assert.equal(hA.ok, false);
  assert.equal(hA.code, "UNCONFIRMED");
  assert.deepEqual(inspect(jA.hid), { status: "uncertain", textLen: null, errorCode: "UNCONFIRMED" });
  const oA = (await synthTool.execute({ taskId: jA.hid }, ownerCtx as never)) as { ok: boolean; code: string };
  assert.equal(oA.ok, false);
  assert.equal(oA.code, "UNCONFIRMED");
  const repA = (await synthTool.execute({ taskId: jA.hid }, jA.ctx as never)) as { ok: boolean; code: string };
  assert.equal(repA.ok, false);
  assert.equal(repA.code, "UNCONFIRMED");
  assert.equal(workerRuns, 1);
  assert.equal(fallbackRuns, 0);

  // Fresh child-process restart must also refuse retry
  const synthToolPath = resolve(import.meta.dirname, "../sh.iva/extension/tools/synthesize.ts");
  const ordersPath = resolve(import.meta.dirname, "../sh.iva/extension/lib/orders.ts");
  const restartCode = `
    import { registerHooks } from "node:module";
    import { readFileSync } from "node:fs";
    import { join } from "node:path";
    const coreDir = ${JSON.stringify(join(ivaRoot, "packages/iva-core"))};
    const pkg = JSON.parse(readFileSync(join(coreDir, "package.json"), "utf8"));
    const map = Object.fromEntries(Object.entries(pkg.exports).map(([k, v]) => [k === "." ? "eve" : "eve/" + k.slice(2), join(coreDir, v.default ?? v)]));
    registerHooks({ resolve(spec, ctx, next) { if (spec in map) return { url: new URL("file://" + map[spec]).href, shortCircuit: true }; return next(spec, ctx); } });
    const { default: synthTool } = await import(${JSON.stringify(pathToFileURL(synthToolPath).href)});
    const { ports } = await import(${JSON.stringify(pathToFileURL(ordersPath).href)});
    const helperStore = await import(${JSON.stringify(pathToFileURL(join(ivaRoot, "agent/lib/helper-store.ts")).href)});
    ports.gate = async () => {};
    ports.rowFor = (id) => helperStore.getHelper(id);
    const out = await synthTool.execute(
      { taskId: ${JSON.stringify(jA.hid)} },
      {
        session: {
          id: ${JSON.stringify(`sess-${jA.hid}`)},
          turn: { id: "turn-restart" },
          auth: {
            initiator: { authenticator: "iva-bearer", principalType: "service", principalId: "iva-internal-client", attributes: { iva_turn: "helper", iva_helper: ${JSON.stringify(jA.hid)} } },
            current: { authenticator: "iva-bearer", principalType: "service", principalId: "iva-internal-client", attributes: { iva_turn: "helper", iva_helper: ${JSON.stringify(jA.hid)} } },
          },
        },
      },
    );
    console.log(JSON.stringify(out));
  `;
  const restartParsed = JSON.parse(
    await runAsyncNodeScript(restartCode, ivaRoot, { ...process.env }),
  ) as { ok: boolean; code: string };
  assert.equal(restartParsed.ok, false);
  assert.equal(restartParsed.code, "UNCONFIRMED");
  assert.equal(workerRuns, 1);
  assert.equal(fallbackRuns, 0);
  await finish(jA.hid, jA.firedAt);

  // (b) Spoofed Silero headers on gateway 503 while upstream /health reports 204 (ready=true)
  upstreamReady = true;
  gwMode = "drop_to_503_spoofed_headers";
  workerRuns = 0;
  fallbackRuns = 0;
  upstreamStatus200Count = 0;
  const jB = await makeJob("Шлюз подделал заголовки Silero 503 при ready=true");
  const hB = (await synthTool.execute({ taskId: jB.hid }, jB.ctx as never)) as { ok: boolean; code: string };
  assert.equal(workerRuns, 1);
  assert.equal(upstreamStatus200Count, 1);
  assert.equal(fallbackRuns, 0, "spoofed Silero 503 headers while /health is ready must NOT fall back");
  assert.equal(hB.ok, false);
  assert.equal(hB.code, "UNCONFIRMED");
  assert.deepEqual(inspect(jB.hid), { status: "uncertain", textLen: null, errorCode: "UNCONFIRMED" });
  await finish(jB.hid, jB.firedAt);

  // (c) Upstream ECONNRESET translated by gateway to HTTP 503
  gwMode = "econnreset_to_503";
  resetUpstreamProcessed = 0;
  fallbackRuns = 0;
  const jC = await makeJob("Шлюз преобразовал ECONNRESET в HTTP 503");
  const hC = (await synthTool.execute({ taskId: jC.hid }, jC.ctx as never)) as { ok: boolean; code: string };
  assert.equal(resetUpstreamProcessed, 1);
  assert.equal(fallbackRuns, 0, "ECONNRESET mapped to HTTP 503 must NOT fall back");
  assert.equal(hC.ok, false);
  assert.equal(hC.code, "UNCONFIRMED");
  assert.deepEqual(inspect(jC.hid), { status: "uncertain", textLen: null, errorCode: "UNCONFIRMED" });
  await finish(jC.hid, jC.firedAt);

  // (d) Paid OpenRouter HTTP 503 with 2 paid OpenRouter routes
  writeServices([
    { type: "openrouter", name: "PaidOpenRouterPrimary", scope: "external", cost: "paid", access: "public", timeoutMs: 5000 },
    { type: "openrouter", name: "PaidOpenRouterFallback", scope: "external", cost: "paid", access: "public", timeoutMs: 5000 },
  ]);
  orCalls = 0;
  const jD = await makeJob("Платный OpenRouter HTTP 503", { voice: "eve.cloud", scope: "external", access: "public" });
  const hD = (await synthTool.execute({ taskId: jD.hid }, jD.ctx as never)) as { ok: boolean; code: string };
  assert.equal(orCalls, 1, "paid OpenRouter HTTP 503 must NOT fall back");
  assert.equal(hD.ok, false);
  assert.equal(hD.code, "UNCONFIRMED");
  assert.deepEqual(inspect(jD.hid), { status: "uncertain", textLen: null, errorCode: "UNCONFIRMED" });
  await finish(jD.hid, jD.firedAt);

  // (e) Legitimate control: direct unready Silero (ready=false) preserves safe fallback
  writeServices([
    sileroRoute("PaidUnreadySilero", `https://127.0.0.1:${upstreamSileroPort}/v1/speech`),
    sileroRoute("PaidFallback", `https://127.0.0.1:${fallbackPort}/v1/speech`),
  ]);
  upstreamReady = false;
  workerRuns = 0;
  fallbackRuns = 0;
  const jE = await makeJob("Прямой отказ неготового Silero 503 безопасно переходит на резерв");
  const hE = (await synthTool.execute({ taskId: jE.hid }, jE.ctx as never)) as { ok: boolean; code: string; audioHandle?: string };
  assert.equal(workerRuns, 0, "unready Silero must NOT invoke worker.run");
  assert.equal(fallbackRuns, 1, "confirmed unready Silero 503 must fall back to healthy route");
  assert.equal(hE.ok, true);
  assert.equal(hE.code, "SYNTHESIZED");
  assert.match(String(hE.audioHandle), ARTIFACT_HANDLE_RE);
  await finish(jE.hid, jE.firedAt, "done");

  assert.deepEqual(unhandled, [], "no unhandledRejection must occur");
});
test("paid Silero skips an unready server before dispatch and treats HTTP 503 after dispatch as unconfirmed", async (t) => {
  const ivaRoot = resolve(import.meta.dirname, "../../../iva");
  const sileroApiPath = process.env.SILERO_HTTPS_SERVER_DIR
    ? join(process.env.SILERO_HTTPS_SERVER_DIR, "server", "api.mjs")
    : resolve(import.meta.dirname, "../../../../silero-https-server/server/api.mjs");
  if (!existsSync(join(ivaRoot, "agent/lib/helper-store.ts")) || !existsSync(sileroApiPath)) {
    t.skip("sibling IVA or silero-https-server checkout not present");
    return;
  }
  const { createVoiceServer } = (await import(pathToFileURL(sileroApiPath).href)) as {
    createVoiceServer: (opts: {
      cert: Buffer;
      key: Buffer;
      login: string;
      token: string;
      serverId: string;
      worker: { readonly ready: boolean; run(input: { speaker: string; text: string }): Promise<Buffer> };
    }) => ReturnType<typeof createHttpsServer>;
  };

  const dir = mkdtempSync(join(tmpdir(), "iva-tts-readiness-"));
  const prevEnv = { ...process.env };
  const prevCwd = process.cwd();
  const prevFetch = globalThis.fetch;
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  t.after(() => {
    process.off("unhandledRejection", onUnhandled);
    globalThis.fetch = prevFetch;
    process.chdir(prevCwd);
    process.env = prevEnv;
    rmSync(dir, { recursive: true, force: true });
  });

  process.env.ASSISTANT_DATA_DIR = dir;
  process.env.TELEGRAM_ALLOWED_USER_IDS = "1001";
  process.env.TELEGRAM_BOT_TOKEN = "9900:mock-token";
  const configPath = (process.env.IVA_TTS_NET_CONFIG = join(dir, "services.json"));
  const tls = makeTlsFixture(dir);
  const certBuf = readFileSync(tls.cert);
  const keyBuf = readFileSync(tls.key);
  const token = "m".repeat(40);
  writeFileSync(join(dir, "token"), token);
  const realAudio = makeRealOggOpus(1);

  // Real Silero upstream server with controllable ready state
  let upstreamReady = true;
  let workerRuns = 0;
  const sileroUpstream = createVoiceServer({
    cert: certBuf,
    key: keyBuf,
    login: "iva",
    token,
    serverId: "readiness-primary",
    worker: {
      get ready() { return upstreamReady; },
      async run() {
        workerRuns += 1;
        return realAudio;
      },
    },
  });
  sileroUpstream.listen(0, "127.0.0.1");
  await once(sileroUpstream, "listening");
  t.after(() => sileroUpstream.close());
  const upstreamPort = (sileroUpstream.address() as { port: number }).port;

  // Real Silero fallback server
  let fallbackWorkerRuns = 0;
  const sileroFallback = createVoiceServer({
    cert: certBuf,
    key: keyBuf,
    login: "iva",
    token,
    serverId: "readiness-fallback",
    worker: {
      ready: true,
      async run() {
        fallbackWorkerRuns += 1;
        return realAudio;
      },
    },
  });
  sileroFallback.listen(0, "127.0.0.1");
  await once(sileroFallback, "listening");
  t.after(() => sileroFallback.close());
  const fallbackPort = (sileroFallback.address() as { port: number }).port;

  // Separate counters for client health checks, client POSTs, gateway internal retries, and worker executions
  type GwMode = "retry_after_200_flip_unready" | "swap_200_to_503_and_flip_unready" | "pass_through";
  let gwMode: GwMode = "retry_after_200_flip_unready";
  let clientPrimaryHealthChecks = 0;
  let clientPrimaryPosts = 0;
  let gatewayRetries = 0;
  const { request: httpsRequest } = await import("node:https");

  const forwardUpstream = (
    method: string,
    path: string,
    headers: Record<string, string>,
    body: Buffer,
  ) =>
    new Promise<{ statusCode: number; headers: Record<string, string | string[] | undefined>; body: Buffer }>((resolveResp, rejectResp) => {
      const req = httpsRequest(
        {
          host: "127.0.0.1",
          port: upstreamPort,
          path,
          method,
          ca: certBuf,
          rejectUnauthorized: true,
          headers: {
            ...headers,
            ...(body.length ? { "content-length": String(body.length) } : {}),
          },
        },
        (res) => {
          const out: Buffer[] = [];
          res.on("data", (c: Buffer) => out.push(c));
          res.on("end", () => resolveResp({ statusCode: res.statusCode ?? 502, headers: res.headers, body: Buffer.concat(out) }));
        },
      );
      req.on("error", rejectResp);
      if (body.length) req.end(body);
      else req.end();
    });

  const gwServer = createHttpsServer({ key: keyBuf, cert: certBuf }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", async () => {
      const body = Buffer.concat(chunks);
      const authHeaders: Record<string, string> = {
        "x-silero-user": String(req.headers["x-silero-user"] ?? ""),
        authorization: String(req.headers.authorization ?? ""),
        ...(req.headers["content-type"] ? { "content-type": String(req.headers["content-type"]) } : {}),
      };
      try {
        if (req.method === "GET" && req.url === "/health") {
          clientPrimaryHealthChecks += 1;
          const up = await forwardUpstream("GET", "/health", authHeaders, Buffer.alloc(0));
          res.writeHead(up.statusCode, up.headers);
          res.end(up.body);
          return;
        }
        clientPrimaryPosts += 1;
        const first = await forwardUpstream(req.method ?? "POST", req.url ?? "/v1/speech", authHeaders, body);
        if (gwMode === "pass_through") {
          res.writeHead(first.statusCode, first.headers);
          res.end(first.body);
          return;
        }
        if (gwMode === "retry_after_200_flip_unready" && first.statusCode === 200) {
          // Simulate response loss inside gateway, worker goes unready, gateway retries POST once
          upstreamReady = false;
          gatewayRetries += 1;
          const second = await forwardUpstream(req.method ?? "POST", req.url ?? "/v1/speech", authHeaders, body);
          // Forward genuine Silero 503 unmodified to client
          res.writeHead(second.statusCode, second.headers);
          res.end(second.body);
          return;
        }
        if (gwMode === "swap_200_to_503_and_flip_unready" && first.statusCode === 200) {
          upstreamReady = false;
          res.writeHead(503, {
            "X-Silero-Server-Id": "readiness-primary",
            "Content-Type": "text/plain; charset=utf-8",
            "Content-Length": "0",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            Connection: "close",
          });
          res.end();
          return;
        }
        res.writeHead(first.statusCode, first.headers);
        res.end(first.body);
      } catch {
        if (!res.headersSent) {
          res.writeHead(502, { "Content-Type": "text/plain" });
          res.end("Bad Gateway");
        }
      }
    });
  });
  gwServer.listen(0, "127.0.0.1");
  await once(gwServer, "listening");
  t.after(() => gwServer.close());
  const gwPort = (gwServer.address() as { port: number }).port;

  const tgCalls: string[] = [];
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.includes("api.telegram.org")) {
      const method = u.split("/").pop() ?? "";
      tgCalls.push(method);
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1201, chat: { id: 1001 } } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return prevFetch(url, init);
  };

  writeFileSync(
    configPath,
    JSON.stringify({
      services: [
        { type: "silero", name: "PaidGateway", url: `https://127.0.0.1:${gwPort}/v1/speech`, login: "iva", tokenFile: join(dir, "token"), caFile: tls.cert, scope: "internal", cost: "paid", access: "private", timeoutMs: 5000 },
        { type: "silero", name: "PaidFallback", url: `https://127.0.0.1:${fallbackPort}/v1/speech`, login: "iva", tokenFile: join(dir, "token"), caFile: tls.cert, scope: "internal", cost: "paid", access: "private", timeoutMs: 5000 },
      ],
    }),
  );

  process.chdir(ivaRoot);
  const { default: synthTool } = await import("../sh.iva/extension/tools/synthesize.ts");
  const { default: speakTool } = await import("../sh.iva/extension/tools/speak.ts");
  const { ports } = await import("../sh.iva/extension/lib/orders.ts");
  const { openLedger } = await import("../sh.iva/extension/lib/ledger.ts");
  const { dataDir: pluginDataDir } = await import("../sh.iva/extension/lib/voice.ts");
  const helperStore = await import(pathToFileURL(join(ivaRoot, "agent/lib/helper-store.ts")).href);

  const prevGate = ports.gate;
  const prevRowFor = ports.rowFor;
  const prevTick = ports.tick;
  let rowForHook: ((id: string) => Promise<unknown> | unknown) | null = null;
  t.after(() => {
    ports.gate = prevGate;
    ports.rowFor = prevRowFor;
    ports.tick = prevTick;
  });
  ports.gate = async () => {};
  ports.tick = async () => {};
  ports.rowFor = async (id: string) => {
    if (rowForHook) return rowForHook(id);
    return helperStore.getHelper(id);
  };

  const ownerCtx = (msgId = "81", intent: "new" | "previous" = "new") => ({
    session: {
      id: "sess-readiness-owner",
      turn: { id: `turn-readiness-${msgId}` },
      auth: {
        initiator: { authenticator: "telegram-webhook", principalType: "user", principalId: "telegram:1001", attributes: { chat_id: "1001", user_id: "1001", chat_type: "private", message_id: msgId, voice_intent: intent } },
        current: { authenticator: "telegram-webhook", principalType: "user", principalId: "telegram:1001", attributes: { chat_id: "1001", user_id: "1001", chat_type: "private", message_id: msgId, voice_intent: intent } },
      },
    },
  });
  const makeJob = async (text: string) => {
    const q = (await synthTool.execute({ text, voice: "aidar.local", cost: "paid", background: true }, ownerCtx() as never)) as { ok: boolean; job?: string };
    assert.equal(q.ok, true);
    const hid = String(q.job);
    const cl = await helperStore.claimHelper(hid, { ownerStartedAt: Date.now() }, Date.now());
    assert.ok(cl?.run);
    await helperStore.recordHelperSession(hid, cl.run.firedAt, `sess-${hid}`);
    const ctx = {
      session: {
        id: `sess-${hid}`,
        turn: { id: `turn-${hid}` },
        auth: {
          initiator: { authenticator: "iva-bearer", principalType: "service", principalId: "iva-internal-client", attributes: { iva_turn: "helper", iva_helper: hid } },
          current: { authenticator: "iva-bearer", principalType: "service", principalId: "iva-internal-client", attributes: { iva_turn: "helper", iva_helper: hid } },
        },
      },
    };
    return { hid, firedAt: cl.run.firedAt, ctx };
  };
  const finish = async (hid: string, firedAt: number, outcome: "done" | "failed" = "failed") => {
    await helperStore.finalizeHelper(
      hid,
      { kind: "running", firedAt },
      { outcome, summary: outcome === "done" ? "done" : null, reason: outcome === "done" ? null : "test", model: "test", steps: 1, tokens: 1 },
      Date.now(),
    );
  };
  const inspect = (hid: string) => {
    const db = openLedger(pluginDataDir());
    try {
      const r = db.db.prepare("SELECT status, length(text) AS textLen, errorCode FROM synthesis_jobs WHERE taskId = ?").get(hid) as { status: string; textLen: number | null; errorCode: string | null };
      return { status: r.status, textLen: r.textLen, errorCode: r.errorCode };
    } finally {
      db.close();
    }
  };
  const resetCounters = () => {
    clientPrimaryHealthChecks = 0;
    clientPrimaryPosts = 0;
    gatewayRetries = 0;
    workerRuns = 0;
    fallbackWorkerRuns = 0;
  };

  // (a) Exact verdict repro #1: gateway internal retry after 200 -> genuine Silero 503 + genuine /health 503
  gwMode = "retry_after_200_flip_unready";
  upstreamReady = true;
  resetCounters();
  const jA = await makeJob("Шлюз повторил POST после 200 и вернул подлинный 503 Silero");
  const hA = (await synthTool.execute({ taskId: jA.hid }, jA.ctx as never)) as { ok: boolean; code: string };
  assert.equal(clientPrimaryPosts, 1);
  assert.equal(gatewayRetries, 1);
  assert.equal(workerRuns, 1);
  assert.equal(fallbackWorkerRuns, 0, "post-execution 503 with genuine /health 503 must NOT trigger fallback POST");
  assert.equal(hA.ok, false);
  assert.equal(hA.code, "UNCONFIRMED");
  assert.deepEqual(inspect(jA.hid), { status: "uncertain", textLen: null, errorCode: "UNCONFIRMED" });
  const oA = (await synthTool.execute({ taskId: jA.hid }, ownerCtx() as never)) as { ok: boolean; code: string };
  assert.equal(oA.ok, false);
  assert.equal(oA.code, "UNCONFIRMED");
  const repA = (await synthTool.execute({ taskId: jA.hid }, jA.ctx as never)) as { ok: boolean; code: string };
  assert.equal(repA.ok, false);
  assert.equal(repA.code, "UNCONFIRMED");
  assert.equal(clientPrimaryPosts, 1);
  assert.equal(gatewayRetries, 1);
  assert.equal(workerRuns, 1);
  assert.equal(fallbackWorkerRuns, 0);

  // Fresh child-process restart must also refuse retry
  const synthToolPath = resolve(import.meta.dirname, "../sh.iva/extension/tools/synthesize.ts");
  const ordersPath = resolve(import.meta.dirname, "../sh.iva/extension/lib/orders.ts");
  const restartCode = `
    import { registerHooks } from "node:module";
    import { readFileSync } from "node:fs";
    import { join } from "node:path";
    const coreDir = ${JSON.stringify(join(ivaRoot, "packages/iva-core"))};
    const pkg = JSON.parse(readFileSync(join(coreDir, "package.json"), "utf8"));
    const map = Object.fromEntries(Object.entries(pkg.exports).map(([k, v]) => [k === "." ? "eve" : "eve/" + k.slice(2), join(coreDir, v.default ?? v)]));
    registerHooks({ resolve(spec, ctx, next) { if (spec in map) return { url: new URL("file://" + map[spec]).href, shortCircuit: true }; return next(spec, ctx); } });
    const { default: synthTool } = await import(${JSON.stringify(pathToFileURL(synthToolPath).href)});
    const { ports } = await import(${JSON.stringify(pathToFileURL(ordersPath).href)});
    const helperStore = await import(${JSON.stringify(pathToFileURL(join(ivaRoot, "agent/lib/helper-store.ts")).href)});
    ports.gate = async () => {};
    ports.rowFor = (id) => helperStore.getHelper(id);
    const out = await synthTool.execute(
      { taskId: ${JSON.stringify(jA.hid)} },
      {
        session: {
          id: ${JSON.stringify(`sess-${jA.hid}`)},
          turn: { id: "turn-restart" },
          auth: {
            initiator: { authenticator: "iva-bearer", principalType: "service", principalId: "iva-internal-client", attributes: { iva_turn: "helper", iva_helper: ${JSON.stringify(jA.hid)} } },
            current: { authenticator: "iva-bearer", principalType: "service", principalId: "iva-internal-client", attributes: { iva_turn: "helper", iva_helper: ${JSON.stringify(jA.hid)} } },
          },
        },
      },
    );
    console.log(JSON.stringify(out));
  `;
  const restartParsed = JSON.parse(
    await runAsyncNodeScript(restartCode, ivaRoot, { ...process.env }),
  ) as { ok: boolean; code: string };
  assert.equal(restartParsed.ok, false);
  assert.equal(restartParsed.code, "UNCONFIRMED");
  assert.equal(clientPrimaryPosts, 1);
  assert.equal(gatewayRetries, 1);
  assert.equal(workerRuns, 1);
  assert.equal(fallbackWorkerRuns, 0);
  await finish(jA.hid, jA.firedAt);

  // (b) Exact verdict repro #2: swap 200 -> 503 + flip ready=false without gateway retry
  gwMode = "swap_200_to_503_and_flip_unready";
  upstreamReady = true;
  resetCounters();
  const jB = await makeJob("Шлюз подменил 200 на 503 и перевёл worker в unready");
  const hB = (await synthTool.execute({ taskId: jB.hid }, jB.ctx as never)) as { ok: boolean; code: string };
  assert.equal(clientPrimaryPosts, 1);
  assert.equal(gatewayRetries, 0);
  assert.equal(workerRuns, 1);
  assert.equal(fallbackWorkerRuns, 0);
  assert.equal(hB.ok, false);
  assert.equal(hB.code, "UNCONFIRMED");
  assert.deepEqual(inspect(jB.hid), { status: "uncertain", textLen: null, errorCode: "UNCONFIRMED" });
  const oB = (await synthTool.execute({ taskId: jB.hid }, ownerCtx() as never)) as { ok: boolean; code: string };
  assert.equal(oB.ok, false);
  assert.equal(oB.code, "UNCONFIRMED");
  await finish(jB.hid, jB.firedAt);

  // (c) Control on SAME server: ready=false from start -> skipped via pre-POST GET /health (0 primary POST)
  gwMode = "pass_through";
  upstreamReady = false;
  resetCounters();
  const jC = await makeJob("Исходно неготовый Silero пропускается до POST");
  const hC = (await synthTool.execute({ taskId: jC.hid }, jC.ctx as never)) as { ok: boolean; code: string; audioHandle?: string };
  assert.equal(clientPrimaryHealthChecks, 1);
  assert.equal(clientPrimaryPosts, 0, "unready Silero must be skipped before POST");
  assert.equal(gatewayRetries, 0);
  assert.equal(workerRuns, 0);
  assert.equal(fallbackWorkerRuns, 1);
  assert.equal(hC.ok, true);
  assert.equal(hC.code, "SYNTHESIZED");
  assert.match(String(hC.audioHandle), ARTIFACT_HANDLE_RE);
  await finish(jC.hid, jC.firedAt, "done");

  // (d) Pre-POST skip does NOT mark job as dispatching: barrier cancel on Route 2 before_attempt -> CANCELLED
  gwMode = "pass_through";
  upstreamReady = false;
  resetCounters();
  const jD = await makeJob("Отмена после пропуска неготового маршрута до POST");
  let callD = 0;
  let signalEnteredD!: () => void;
  const enteredD = new Promise<void>((r) => { signalEnteredD = r; });
  let releaseD!: () => void;
  const releasedD = new Promise<void>((r) => { releaseD = r; });
  rowForHook = async (id) => {
    callD += 1;
    const row = await helperStore.getHelper(id);
    if (callD === 3) {
      signalEnteredD();
      await releasedD;
    }
    return row;
  };
  const acD = new AbortController();
  const pD = synthTool.execute({ taskId: jD.hid }, { ...jD.ctx, abortSignal: acD.signal } as never) as Promise<{ ok: boolean; code: string }>;
  await enteredD;
  assert.equal(clientPrimaryPosts, 0);
  const t0D = performance.now();
  acD.abort();
  const safetyD = setTimeout(() => releaseD(), 2500);
  const resD = await pD;
  clearTimeout(safetyD);
  const elapsedD = performance.now() - t0D;
  rowForHook = null;
  releaseD();
  assert.ok(elapsedD < 1000, `abort on route 2 before_attempt must resolve promptly, took ${Math.round(elapsedD)}ms`);
  assert.equal(clientPrimaryPosts, 0);
  assert.equal(workerRuns, 0);
  assert.equal(fallbackWorkerRuns, 0);
  assert.equal(resD.ok, false);
  assert.equal(resD.code, "CANCELLED", "pre-POST skip must NOT mark job as dispatching");
  assert.deepEqual(inspect(jD.hid), { status: "failed", textLen: null, errorCode: "CANCELLED" });
  const oD = (await synthTool.execute({ taskId: jD.hid }, ownerCtx() as never)) as { ok: boolean; code: string };
  assert.equal(oD.ok, false);
  assert.equal(oD.code, "CANCELLED");
  await finish(jD.hid, jD.firedAt);

  // (e) Ordinary speak (source=new) with retry_after_200_flip_unready
  gwMode = "retry_after_200_flip_unready";
  upstreamReady = true;
  resetCounters();
  tgCalls.length = 0;
  const sE = (await speakTool.execute(
    { source: "new", text: "Обычный speak после внутреннего повтора шлюза", voice: "aidar.local", cost: "paid" },
    ownerCtx("82", "new") as never,
  )) as { ok: boolean; code: string; voiceDelivered: boolean; unavailable: boolean };
  assert.equal(clientPrimaryPosts, 1);
  assert.equal(gatewayRetries, 1);
  assert.equal(workerRuns, 1);
  assert.equal(fallbackWorkerRuns, 0);
  assert.equal(sE.ok, false);
  assert.equal(sE.code, "UNCONFIRMED");
  assert.equal(sE.voiceDelivered, false);
  assert.equal(sE.unavailable, false);
  assert.equal(tgCalls.includes("sendVoice"), false);

  assert.deepEqual(unhandled, [], "no unhandledRejection must occur");
});

test("paid Silero rechecks helper grants, routing policy and delivery authorization after the readiness check", async (t) => {
  const ivaRoot = resolve(import.meta.dirname, "../../../iva");
  const sileroApiPath = process.env.SILERO_HTTPS_SERVER_DIR
    ? join(process.env.SILERO_HTTPS_SERVER_DIR, "server", "api.mjs")
    : resolve(import.meta.dirname, "../../../../silero-https-server/server/api.mjs");
  if (!existsSync(join(ivaRoot, "agent/lib/helper-store.ts")) || !existsSync(sileroApiPath)) {
    t.skip("sibling IVA or silero-https-server checkout not present");
    return;
  }
  const { createVoiceServer } = (await import(pathToFileURL(sileroApiPath).href)) as {
    createVoiceServer: (opts: {
      cert: Buffer;
      key: Buffer;
      login: string;
      token: string;
      serverId: string;
      worker: { readonly ready: boolean; run(input: { speaker: string; text: string }): Promise<Buffer> };
    }) => ReturnType<typeof createHttpsServer>;
  };

  const dir = mkdtempSync(join(tmpdir(), "iva-tts-live-permissions-"));
  const prevEnv = { ...process.env };
  const prevCwd = process.cwd();
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  t.after(() => {
    process.off("unhandledRejection", onUnhandled);
    process.chdir(prevCwd);
    process.env = prevEnv;
    rmSync(dir, { recursive: true, force: true });
  });

  process.env.ASSISTANT_DATA_DIR = dir;
  process.env.TELEGRAM_ALLOWED_USER_IDS = "1001";
  process.env.TELEGRAM_BOT_TOKEN = "9900:mock-token";
  const configPath = (process.env.IVA_TTS_NET_CONFIG = join(dir, "services.json"));
  const tls = makeTlsFixture(dir);
  const certBuf = readFileSync(tls.cert);
  const keyBuf = readFileSync(tls.key);
  const token = "n".repeat(40);
  writeFileSync(join(dir, "token"), token);
  const realAudio = makeRealOggOpus(1);

  let primaryWorkerRuns = 0;
  const sileroUpstream = createVoiceServer({
    cert: certBuf,
    key: keyBuf,
    login: "iva",
    token,
    serverId: "live-permissions-primary",
    worker: {
      ready: true,
      async run() {
        primaryWorkerRuns += 1;
        return realAudio;
      },
    },
  });
  sileroUpstream.listen(0, "127.0.0.1");
  await once(sileroUpstream, "listening");
  t.after(() => sileroUpstream.close());
  const upstreamPort = (sileroUpstream.address() as { port: number }).port;

  let fallbackPostCount = 0;
  let fallbackWorkerRuns = 0;
  const sileroFallback = createVoiceServer({
    cert: certBuf,
    key: keyBuf,
    login: "iva",
    token,
    serverId: "live-permissions-fallback",
    worker: {
      ready: true,
      async run() {
        fallbackWorkerRuns += 1;
        return realAudio;
      },
    },
  });
  sileroFallback.listen(0, "127.0.0.1");
  await once(sileroFallback, "listening");
  t.after(() => sileroFallback.close());
  const fallbackPort = (sileroFallback.address() as { port: number }).port;

  let primaryGetCount = 0;
  let primaryPostCount = 0;
  let onHealthBarrier: (() => Promise<void>) | null = null;
  const { request: httpsRequest } = await import("node:https");

  const forward = (
    port: number,
    method: string,
    path: string,
    headers: Record<string, string>,
    body: Buffer,
  ) =>
    new Promise<{ statusCode: number; headers: Record<string, string | string[] | undefined>; body: Buffer }>((resolveResp, rejectResp) => {
      const req = httpsRequest(
        {
          host: "127.0.0.1",
          port,
          path,
          method,
          ca: certBuf,
          rejectUnauthorized: true,
          headers: {
            ...headers,
            ...(body.length ? { "content-length": String(body.length) } : {}),
          },
        },
        (res) => {
          const out: Buffer[] = [];
          res.on("data", (c: Buffer) => out.push(c));
          res.on("end", () => resolveResp({ statusCode: res.statusCode ?? 502, headers: res.headers, body: Buffer.concat(out) }));
        },
      );
      req.on("error", rejectResp);
      if (body.length) req.end(body);
      else req.end();
    });

  const gwServer = createHttpsServer({ key: keyBuf, cert: certBuf }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", async () => {
      const body = Buffer.concat(chunks);
      const authHeaders: Record<string, string> = {
        "x-silero-user": String(req.headers["x-silero-user"] ?? ""),
        authorization: String(req.headers.authorization ?? ""),
        ...(req.headers["content-type"] ? { "content-type": String(req.headers["content-type"]) } : {}),
      };
      try {
        const isFallback = (req.url ?? "").startsWith("/fallback/");
        const targetPort = isFallback ? fallbackPort : upstreamPort;
        const targetPath = isFallback ? (req.url ?? "").slice("/fallback".length) : (req.url ?? "/");
        if (req.method === "GET" && targetPath === "/health") {
          if (!isFallback) {
            primaryGetCount += 1;
            if (onHealthBarrier) await onHealthBarrier();
          }
          const up = await forward(targetPort, "GET", "/health", authHeaders, Buffer.alloc(0));
          res.writeHead(up.statusCode, up.headers);
          res.end(up.body);
          return;
        }
        if (isFallback) fallbackPostCount += 1;
        else primaryPostCount += 1;
        const up = await forward(targetPort, req.method ?? "POST", targetPath, authHeaders, body);
        res.writeHead(up.statusCode, up.headers);
        res.end(up.body);
      } catch {
        if (!res.headersSent) {
          res.writeHead(502, { "Content-Type": "text/plain" });
          res.end("Bad Gateway");
        }
      }
    });
  });
  gwServer.listen(0, "127.0.0.1");
  await once(gwServer, "listening");
  t.after(() => gwServer.close());
  const gwPort = (gwServer.address() as { port: number }).port;

  writeFileSync(
    configPath,
    JSON.stringify({
      services: [
        { type: "silero", name: "PaidPrimary", url: `https://127.0.0.1:${gwPort}/v1/speech`, login: "iva", tokenFile: join(dir, "token"), caFile: tls.cert, scope: "internal", cost: "paid", access: "private", timeoutMs: 5000 },
        { type: "silero", name: "PaidFallback", url: `https://127.0.0.1:${gwPort}/fallback/v1/speech`, login: "iva", tokenFile: join(dir, "token"), caFile: tls.cert, scope: "internal", cost: "paid", access: "private", timeoutMs: 5000 },
      ],
    }),
  );

  process.chdir(ivaRoot);
  const { default: synthTool } = await import("../sh.iva/extension/tools/synthesize.ts");
  const { ports } = await import("../sh.iva/extension/lib/orders.ts");
  const { openLedger } = await import("../sh.iva/extension/lib/ledger.ts");
  const { dataDir: pluginDataDir, synthesizeAudio, synthesizeOrder } = await import("../sh.iva/extension/lib/voice.ts");
  const { VoiceFault } = await import("../sh.iva/extension/lib/diagnostics.ts");
  const helperStore = await import(pathToFileURL(join(ivaRoot, "agent/lib/helper-store.ts")).href);

  const prevGate = ports.gate;
  const prevRowFor = ports.rowFor;
  const prevTick = ports.tick;
  t.after(() => {
    ports.gate = prevGate;
    ports.rowFor = prevRowFor;
    ports.tick = prevTick;
  });
  ports.gate = async () => {};
  ports.rowFor = (id: string) => helperStore.getHelper(id);
  ports.tick = async () => {};

  const ownerCtx = {
    session: {
      id: "sess-live-permissions-owner",
      turn: { id: "turn-live-permissions-owner" },
      auth: {
        initiator: { authenticator: "telegram-webhook", principalType: "user", principalId: "telegram:1001", attributes: { chat_id: "1001", user_id: "1001", chat_type: "private", message_id: "91" } },
        current: { authenticator: "telegram-webhook", principalType: "user", principalId: "telegram:1001", attributes: { chat_id: "1001", user_id: "1001", chat_type: "private", message_id: "91" } },
      },
    },
  };
  const makeJob = async (text: string) => {
    const q = (await synthTool.execute({ text, voice: "aidar.local", cost: "paid", background: true }, ownerCtx as never)) as { ok: boolean; job?: string };
    assert.equal(q.ok, true);
    const hid = String(q.job);
    const cl = await helperStore.claimHelper(hid, { ownerStartedAt: Date.now() }, Date.now());
    assert.ok(cl?.run);
    await helperStore.recordHelperSession(hid, cl.run.firedAt, `sess-${hid}`);
    const ctx = {
      session: {
        id: `sess-${hid}`,
        turn: { id: `turn-${hid}` },
        auth: {
          initiator: { authenticator: "iva-bearer", principalType: "service", principalId: "iva-internal-client", attributes: { iva_turn: "helper", iva_helper: hid } },
          current: { authenticator: "iva-bearer", principalType: "service", principalId: "iva-internal-client", attributes: { iva_turn: "helper", iva_helper: hid } },
        },
      },
    };
    return { hid, firedAt: cl.run.firedAt, ctx };
  };
  const finish = async (hid: string, firedAt: number, outcome: "done" | "failed" = "failed") => {
    await helperStore.finalizeHelper(
      hid,
      { kind: "running", firedAt },
      { outcome, summary: outcome === "done" ? "done" : null, reason: outcome === "done" ? null : "test", model: "test", steps: 1, tokens: 1 },
      Date.now(),
    );
  };
  const inspect = (hid: string) => {
    const db = openLedger(pluginDataDir());
    try {
      const r = db.db.prepare("SELECT status, length(text) AS textLen, errorCode, artifactHandle FROM synthesis_jobs WHERE taskId = ?").get(hid) as { status: string; textLen: number | null; errorCode: string | null; artifactHandle: string | null };
      return { status: r.status, textLen: r.textLen, errorCode: r.errorCode, artifactHandle: r.artifactHandle };
    } finally {
      db.close();
    }
  };
  const countArtifacts = () => {
    const artDir = join(pluginDataDir(), "artifacts");
    return existsSync(artDir) ? readdirSync(artDir).filter((f) => f.endsWith(".ogg")).length : 0;
  };
  const resetCounters = () => {
    primaryGetCount = 0;
    primaryPostCount = 0;
    primaryWorkerRuns = 0;
    fallbackPostCount = 0;
    fallbackWorkerRuns = 0;
    onHealthBarrier = null;
  };

  // (a) Helper stopped durably during GET /health barrier (exact verdict repro)
  resetCounters();
  const artBeforeA = countArtifacts();
  const jA = await makeJob("Задание закрыто во время GET health");
  let sawRunningAtBarrier = false;
  onHealthBarrier = async () => {
    await helperStore.stopHelper(jA.hid, jA.firedAt, "closed");
    const reread = await helperStore.getHelper(jA.hid);
    assert.equal(reread?.stop, "closed");
    sawRunningAtBarrier = inspect(jA.hid).status === "running" && primaryPostCount === 0;
  };
  const hA = (await synthTool.execute({ taskId: jA.hid }, jA.ctx as never)) as { ok: boolean; code: string };
  assert.equal(sawRunningAtBarrier, true, "job must still be running with 0 POSTs at GET /health barrier");
  assert.equal(primaryGetCount, 1);
  assert.equal(primaryPostCount, 0, "stopped helper must NOT send primary POST after GET /health");
  assert.equal(primaryWorkerRuns, 0);
  assert.equal(fallbackPostCount, 0);
  assert.equal(fallbackWorkerRuns, 0);
  assert.equal(countArtifacts(), artBeforeA);
  assert.equal(hA.ok, false);
  assert.equal(hA.code, "JOB_STOPPED");
  assert.deepEqual(inspect(jA.hid), { status: "failed", textLen: null, errorCode: "JOB_STOPPED", artifactHandle: null });
  const oA = (await synthTool.execute({ taskId: jA.hid }, ownerCtx as never)) as { ok: boolean; code: string };
  assert.equal(oA.ok, false);
  assert.equal(oA.code, "JOB_STOPPED");
  await finish(jA.hid, jA.firedAt);

  // (b) synthesizeAudio live policy changes from paid -> free during GET /health barrier
  resetCounters();
  let policyRevoked = false;
  let dispatchMarkCount = 0;
  onHealthBarrier = async () => { policyRevoked = true; };
  await assert.rejects(
    () =>
      synthesizeAudio("Политика изменилась во время GET", "aidar.local", { cost: "paid" }, {
        check: async () => (policyRevoked ? { cost: "free" } : { cost: "paid" }),
        onBeforeDispatch: () => { dispatchMarkCount += 1; },
      }),
    (err: unknown) => err instanceof VoiceFault && err.code === "SYNTHESIS_SCOPE",
  );
  assert.equal(dispatchMarkCount, 0, "onBeforeDispatch must NOT run after policy revocation during GET /health");
  assert.equal(primaryGetCount, 1);
  assert.equal(primaryPostCount, 0);
  assert.equal(primaryWorkerRuns, 0);
  assert.equal(fallbackPostCount, 0);
  assert.equal(fallbackWorkerRuns, 0);

  // (c) synthesizeOrder check() becomes invalid during GET /health barrier
  resetCounters();
  let orderCheckCalls = 0;
  let orderRevoked = false;
  onHealthBarrier = async () => { orderRevoked = true; };
  await assert.rejects(
    () =>
      synthesizeOrder("Заказ отозван во время GET", "aidar.local", { cost: "paid" }, async () => {
        orderCheckCalls += 1;
        if (orderRevoked) throw new VoiceFault("JOB_STOPPED");
      }),
    (err: unknown) => err instanceof VoiceFault && err.code === "JOB_STOPPED",
  );
  assert.equal(orderCheckCalls, 2);
  assert.equal(primaryGetCount, 1);
  assert.equal(primaryPostCount, 0);
  assert.equal(primaryWorkerRuns, 0);
  assert.equal(fallbackPostCount, 0);
  assert.equal(fallbackWorkerRuns, 0);

  // (d) Control: unchanged healthy helper
  resetCounters();
  const jD = await makeJob("Здоровое задание проходит проверку");
  const hD = (await synthTool.execute({ taskId: jD.hid }, jD.ctx as never)) as { ok: boolean; code: string; audioHandle?: string };
  assert.equal(primaryGetCount, 1);
  assert.equal(primaryPostCount, 1);
  assert.equal(primaryWorkerRuns, 1);
  assert.equal(fallbackPostCount, 0);
  assert.equal(fallbackWorkerRuns, 0);
  assert.equal(hD.ok, true);
  assert.equal(hD.code, "SYNTHESIZED");
  assert.match(String(hD.audioHandle), ARTIFACT_HANDLE_RE);
  assert.deepEqual(inspect(jD.hid), { status: "completed", textLen: null, errorCode: null, artifactHandle: String(hD.audioHandle) });
  await finish(jD.hid, jD.firedAt, "done");

  // (e) Control: helper stopped BEFORE execution
  resetCounters();
  const jE = await makeJob("Задание закрыто до запуска");
  await helperStore.stopHelper(jE.hid, jE.firedAt, "closed");
  const hE = (await synthTool.execute({ taskId: jE.hid }, jE.ctx as never)) as { ok: boolean; code: string };
  assert.equal(primaryGetCount, 0);
  assert.equal(primaryPostCount, 0);
  assert.equal(primaryWorkerRuns, 0);
  assert.equal(hE.ok, false);
  assert.equal(hE.code, "JOB_STOPPED");
  await finish(jE.hid, jE.firedAt);

  // (f) Control: AbortSignal aborted during GET /health barrier
  resetCounters();
  const jF = await makeJob("Отмена сигнала во время GET health");
  const acF = new AbortController();
  onHealthBarrier = async () => { acF.abort(); };
  const hF = (await synthTool.execute({ taskId: jF.hid }, { ...jF.ctx, abortSignal: acF.signal } as never)) as { ok: boolean; code: string };
  assert.equal(primaryGetCount, 1);
  assert.equal(primaryPostCount, 0);
  assert.equal(primaryWorkerRuns, 0);
  assert.equal(fallbackPostCount, 0);
  assert.equal(fallbackWorkerRuns, 0);
  assert.equal(hF.ok, false);
  assert.equal(hF.code, "CANCELLED");
  assert.deepEqual(inspect(jF.hid), { status: "failed", textLen: null, errorCode: "CANCELLED", artifactHandle: null });
  await finish(jF.hid, jF.firedAt);

  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(unhandled, [], "no unhandledRejection must occur");
});

test("malformed saved jobs block synthesis without touching providers or artifacts and valid jobs remain replayable", async (t) => {
  const ivaRoot = resolve(import.meta.dirname, "../../../iva");
  const sileroApiPath = process.env.SILERO_HTTPS_SERVER_DIR
    ? join(process.env.SILERO_HTTPS_SERVER_DIR, "server", "api.mjs")
    : resolve(import.meta.dirname, "../../../../silero-https-server/server/api.mjs");
  if (!existsSync(join(ivaRoot, "agent/lib/helper-store.ts")) || !existsSync(sileroApiPath)) {
    t.skip("sibling IVA or silero-https-server checkout not present");
    return;
  }
  const { createVoiceServer } = (await import(pathToFileURL(sileroApiPath).href)) as {
    createVoiceServer: (opts: {
      cert: Buffer;
      key: Buffer;
      login: string;
      token: string;
      serverId: string;
      worker: { readonly ready: boolean; run(input: { speaker: string; text: string }): Promise<Buffer> };
    }) => ReturnType<typeof createHttpsServer>;
  };

  const dir = mkdtempSync(join(tmpdir(), "iva-tts-job-integrity-"));
  const prevEnv = { ...process.env };
  const prevCwd = process.cwd();
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  t.after(() => {
    process.off("unhandledRejection", onUnhandled);
    process.chdir(prevCwd);
    process.env = prevEnv;
    rmSync(dir, { recursive: true, force: true });
  });

  process.env.ASSISTANT_DATA_DIR = dir;
  process.env.TELEGRAM_ALLOWED_USER_IDS = "1001";
  process.env.TELEGRAM_BOT_TOKEN = "9900:mock-token";
  const configPath = (process.env.IVA_TTS_NET_CONFIG = join(dir, "services.json"));
  const tls = makeTlsFixture(dir);
  const certBuf = readFileSync(tls.cert);
  const keyBuf = readFileSync(tls.key);
  const token = "p".repeat(40);
  writeFileSync(join(dir, "token"), token);
  const realAudio = makeRealOggOpus(1);

  let primaryWorkerRuns = 0;
  const sileroUpstream = createVoiceServer({
    cert: certBuf,
    key: keyBuf,
    login: "iva",
    token,
    serverId: "job-integrity-primary",
    worker: {
      ready: true,
      async run() {
        primaryWorkerRuns += 1;
        return realAudio;
      },
    },
  });
  sileroUpstream.listen(0, "127.0.0.1");
  await once(sileroUpstream, "listening");
  t.after(() => sileroUpstream.close());
  const upstreamPort = (sileroUpstream.address() as { port: number }).port;

  let fallbackWorkerRuns = 0;
  const sileroFallback = createVoiceServer({
    cert: certBuf,
    key: keyBuf,
    login: "iva",
    token,
    serverId: "job-integrity-fallback",
    worker: {
      ready: true,
      async run() {
        fallbackWorkerRuns += 1;
        return realAudio;
      },
    },
  });
  sileroFallback.listen(0, "127.0.0.1");
  await once(sileroFallback, "listening");
  t.after(() => sileroFallback.close());
  const fallbackPort = (sileroFallback.address() as { port: number }).port;

  let primaryMode: "pass" | "503" | "429" = "503";
  let primaryGetCount = 0;
  let primaryPostCount = 0;
  let fallbackGetCount = 0;
  let fallbackPostCount = 0;
  const { request: httpsRequest } = await import("node:https");

  const forward = (
    port: number,
    method: string,
    path: string,
    headers: Record<string, string>,
    body: Buffer,
  ) =>
    new Promise<{ statusCode: number; headers: Record<string, string | string[] | undefined>; body: Buffer }>((resolveResp, rejectResp) => {
      const req = httpsRequest(
        {
          host: "127.0.0.1",
          port,
          path,
          method,
          ca: certBuf,
          rejectUnauthorized: true,
          headers: {
            ...headers,
            ...(body.length ? { "content-length": String(body.length) } : {}),
          },
        },
        (res) => {
          const out: Buffer[] = [];
          res.on("data", (c: Buffer) => out.push(c));
          res.on("end", () => resolveResp({ statusCode: res.statusCode ?? 502, headers: res.headers, body: Buffer.concat(out) }));
        },
      );
      req.on("error", rejectResp);
      if (body.length) req.end(body);
      else req.end();
    });

  const primaryGwServer = createHttpsServer({ key: keyBuf, cert: certBuf }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", async () => {
      const body = Buffer.concat(chunks);
      const authHeaders: Record<string, string> = {
        "x-silero-user": String(req.headers["x-silero-user"] ?? ""),
        authorization: String(req.headers.authorization ?? ""),
        ...(req.headers["content-type"] ? { "content-type": String(req.headers["content-type"]) } : {}),
      };
      try {
        if (req.method === "GET" && req.url === "/health") {
          primaryGetCount += 1;
          const up = await forward(upstreamPort, "GET", "/health", authHeaders, Buffer.alloc(0));
          res.writeHead(up.statusCode, up.headers);
          res.end(up.body);
          return;
        }
        primaryPostCount += 1;
        if (primaryMode === "429") {
          res.writeHead(429, { "Content-Type": "text/plain" });
          res.end("Too Many Requests");
          return;
        }
        const up = await forward(upstreamPort, req.method ?? "POST", req.url ?? "/", authHeaders, body);
        if (primaryMode === "503" && up.statusCode === 200) {
          res.writeHead(503, { "Content-Type": "text/plain" });
          res.end("Service Unavailable");
          return;
        }
        res.writeHead(up.statusCode, up.headers);
        res.end(up.body);
      } catch {
        if (!res.headersSent) {
          res.writeHead(502, { "Content-Type": "text/plain" });
          res.end("Bad Gateway");
        }
      }
    });
  });
  primaryGwServer.listen(0, "127.0.0.1");
  await once(primaryGwServer, "listening");
  t.after(() => primaryGwServer.close());
  const primaryGwPort = (primaryGwServer.address() as { port: number }).port;

  const fallbackGwServer = createHttpsServer({ key: keyBuf, cert: certBuf }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", async () => {
      const body = Buffer.concat(chunks);
      const authHeaders: Record<string, string> = {
        "x-silero-user": String(req.headers["x-silero-user"] ?? ""),
        authorization: String(req.headers.authorization ?? ""),
        ...(req.headers["content-type"] ? { "content-type": String(req.headers["content-type"]) } : {}),
      };
      try {
        if (req.method === "GET" && req.url === "/health") {
          fallbackGetCount += 1;
          const up = await forward(fallbackPort, "GET", "/health", authHeaders, Buffer.alloc(0));
          res.writeHead(up.statusCode, up.headers);
          res.end(up.body);
          return;
        }
        fallbackPostCount += 1;
        const up = await forward(fallbackPort, req.method ?? "POST", req.url ?? "/", authHeaders, body);
        res.writeHead(up.statusCode, up.headers);
        res.end(up.body);
      } catch {
        if (!res.headersSent) {
          res.writeHead(502, { "Content-Type": "text/plain" });
          res.end("Bad Gateway");
        }
      }
    });
  });
  fallbackGwServer.listen(0, "127.0.0.1");
  await once(fallbackGwServer, "listening");
  t.after(() => fallbackGwServer.close());
  const fallbackGwPort = (fallbackGwServer.address() as { port: number }).port;
  assert.notEqual(primaryGwPort, fallbackGwPort, "primary and fallback must use distinct listener ports");

  writeFileSync(
    configPath,
    JSON.stringify({
      services: [
        { type: "silero", name: "PaidPrimary", url: `https://127.0.0.1:${primaryGwPort}/v1/speech`, login: "iva", tokenFile: join(dir, "token"), caFile: tls.cert, scope: "internal", cost: "paid", access: "private", timeoutMs: 5000 },
        { type: "silero", name: "PaidFallback", url: `https://127.0.0.1:${fallbackGwPort}/v1/speech`, login: "iva", tokenFile: join(dir, "token"), caFile: tls.cert, scope: "internal", cost: "paid", access: "private", timeoutMs: 5000 },
      ],
    }),
  );

  process.chdir(ivaRoot);
  const { default: synthTool, authorizeHelperSynthesis } = await import("../sh.iva/extension/tools/synthesize.ts");
  const { ports } = await import("../sh.iva/extension/lib/orders.ts");
  const { openLedger } = await import("../sh.iva/extension/lib/ledger.ts");
  const { dataDir: pluginDataDir } = await import("../sh.iva/extension/lib/voice.ts");
  const helperStore = await import(pathToFileURL(join(ivaRoot, "agent/lib/helper-store.ts")).href);

  const prevGate = ports.gate;
  const prevRowFor = ports.rowFor;
  const prevTick = ports.tick;
  t.after(() => {
    ports.gate = prevGate;
    ports.rowFor = prevRowFor;
    ports.tick = prevTick;
  });
  ports.gate = async () => {};
  ports.rowFor = (id: string) => helperStore.getHelper(id);
  ports.tick = async () => {};

  const ownerCtx = {
    session: {
      id: "sess-job-integrity-owner",
      turn: { id: "turn-job-integrity-owner" },
      auth: {
        initiator: { authenticator: "telegram-webhook", principalType: "user", principalId: "telegram:1001", attributes: { chat_id: "1001", user_id: "1001", chat_type: "private", message_id: "95" } },
        current: { authenticator: "telegram-webhook", principalType: "user", principalId: "telegram:1001", attributes: { chat_id: "1001", user_id: "1001", chat_type: "private", message_id: "95" } },
      },
    },
  };
  const makeJob = async (text: string) => {
    const q = (await synthTool.execute({ text, voice: "aidar.local", cost: "paid", background: true }, ownerCtx as never)) as { ok: boolean; job?: string };
    assert.equal(q.ok, true);
    const hid = String(q.job);
    const cl = await helperStore.claimHelper(hid, { ownerStartedAt: Date.now() }, Date.now());
    assert.ok(cl?.run);
    await helperStore.recordHelperSession(hid, cl.run.firedAt, `sess-${hid}`);
    const ctx = {
      session: {
        id: `sess-${hid}`,
        turn: { id: `turn-${hid}` },
        auth: {
          initiator: { authenticator: "iva-bearer", principalType: "service", principalId: "iva-internal-client", attributes: { iva_turn: "helper", iva_helper: hid } },
          current: { authenticator: "iva-bearer", principalType: "service", principalId: "iva-internal-client", attributes: { iva_turn: "helper", iva_helper: hid } },
        },
      },
    };
    return { hid, firedAt: cl.run.firedAt, ctx };
  };
  const finish = async (hid: string, firedAt: number, outcome: "done" | "failed" = "failed") => {
    await helperStore.finalizeHelper(
      hid,
      { kind: "running", firedAt },
      { outcome, summary: outcome === "done" ? "done" : null, reason: outcome === "done" ? null : "test", model: "test", steps: 1, tokens: 1 },
      Date.now(),
    );
  };
  const countArtifacts = () => {
    const artDir = join(pluginDataDir(), "artifacts");
    return existsSync(artDir) ? readdirSync(artDir).filter((f) => f.endsWith(".ogg")).length : 0;
  };
  const snap = () => ({
    primaryGetCount,
    primaryPostCount,
    primaryWorkerRuns,
    fallbackGetCount,
    fallbackPostCount,
    fallbackWorkerRuns,
    artifacts: countArtifacts(),
  });
  const inspectRaw = (hid: string) => {
    const db = openLedger(pluginDataDir());
    try {
      const r = db.db.prepare("SELECT status, artifactHandle FROM synthesis_jobs WHERE taskId = ?").get(hid) as { status: string; artifactHandle: string | null };
      return { status: r.status, artifactHandle: r.artifactHandle };
    } finally {
      db.close();
    }
  };

  // (a) Unrecognized status after uncertain 503
  primaryMode = "503";
  const textA = "Повтор после неизвестного статуса в базе";
  const jA = await makeJob(textA);
  const firstA = (await synthTool.execute({ taskId: jA.hid }, jA.ctx as never)) as { ok: boolean; code: string };
  assert.equal(firstA.ok, false);
  assert.equal(firstA.code, "UNCONFIRMED");
  assert.equal(inspectRaw(jA.hid).status, "uncertain");
  const snapUncertain = snap();
  assert.equal(snapUncertain.primaryGetCount, 1);
  assert.equal(snapUncertain.primaryPostCount, 1);
  assert.equal(snapUncertain.primaryWorkerRuns, 1);
  assert.equal(snapUncertain.fallbackPostCount, 0);
  assert.equal(snapUncertain.fallbackWorkerRuns, 0);

  // Intact uncertain replay with explicit text/voice/cost stays UNCONFIRMED with 0 deltas
  const intactUncertain = (await synthTool.execute(
    { taskId: jA.hid, text: textA, voice: "aidar.local", cost: "paid" },
    jA.ctx as never,
  )) as { ok: boolean; code: string };
  assert.equal(intactUncertain.ok, false);
  assert.equal(intactUncertain.code, "UNCONFIRMED");
  assert.deepEqual(snap(), snapUncertain);

  // Fault-inject unrecognized status into SQLite row
  {
    const db = openLedger(pluginDataDir());
    try {
      db.db.prepare("UPDATE synthesis_jobs SET status = 'corrupt_unknown' WHERE taskId = ?").run(jA.hid);
    } finally {
      db.close();
    }
  }
  const badStatusTaskOnly = (await synthTool.execute({ taskId: jA.hid }, jA.ctx as never)) as { ok: boolean; code: string };
  assert.equal(badStatusTaskOnly.ok, false);
  assert.equal(badStatusTaskOnly.code, "STORAGE");
  assert.deepEqual(snap(), snapUncertain, "unrecognized status taskId-only replay must have zero deltas");
  assert.equal(inspectRaw(jA.hid).status, "corrupt_unknown", "corrupted row must be preserved for diagnosis");

  const badStatusExplicit = (await synthTool.execute(
    { taskId: jA.hid, text: textA, voice: "aidar.local", cost: "paid" },
    jA.ctx as never,
  )) as { ok: boolean; code: string };
  assert.equal(badStatusExplicit.ok, false);
  assert.equal(badStatusExplicit.code, "STORAGE");
  assert.deepEqual(snap(), snapUncertain, "unrecognized status explicit-text replay must have zero deltas");
  assert.equal(inspectRaw(jA.hid).status, "corrupt_unknown");

  const badStatusOwner = (await synthTool.execute({ taskId: jA.hid }, ownerCtx as never)) as { ok: boolean; code: string };
  assert.equal(badStatusOwner.ok, false);
  assert.equal(badStatusOwner.code, "STORAGE");
  assert.deepEqual(snap(), snapUncertain, "unrecognized status owner lookup must have zero deltas");
  assert.equal(inspectRaw(jA.hid).status, "corrupt_unknown");
  await finish(jA.hid, jA.firedAt);

  // (b) Completed job with null artifactHandle
  primaryMode = "pass";
  const textB = "Повтор завершённого задания без audioHandle";
  const jB = await makeJob(textB);
  const firstB = (await synthTool.execute({ taskId: jB.hid }, jB.ctx as never)) as { ok: boolean; code: string; audioHandle?: string };
  assert.equal(firstB.ok, true);
  assert.equal(firstB.code, "SYNTHESIZED");
  assert.match(String(firstB.audioHandle), ARTIFACT_HANDLE_RE);
  const snapDone = snap();
  assert.equal(snapDone.primaryGetCount, snapUncertain.primaryGetCount + 1);
  assert.equal(snapDone.primaryPostCount, snapUncertain.primaryPostCount + 1);
  assert.equal(snapDone.primaryWorkerRuns, snapUncertain.primaryWorkerRuns + 1);
  assert.equal(snapDone.artifacts, snapUncertain.artifacts + 1);

  // Intact completed replay with explicit text/voice/cost reuses handle with 0 deltas
  const intactDone = (await synthTool.execute(
    { taskId: jB.hid, text: textB, voice: "aidar.local", cost: "paid" },
    jB.ctx as never,
  )) as { ok: boolean; replayed?: boolean; audioHandle?: string };
  assert.equal(intactDone.ok, true);
  assert.equal(intactDone.replayed, true);
  assert.equal(intactDone.audioHandle, firstB.audioHandle);
  assert.deepEqual(snap(), snapDone);

  // Fault-inject NULL artifactHandle on completed row
  {
    const db = openLedger(pluginDataDir());
    try {
      db.db.prepare("UPDATE synthesis_jobs SET artifactHandle = NULL WHERE taskId = ?").run(jB.hid);
    } finally {
      db.close();
    }
  }
  const missingHandleTaskOnly = (await synthTool.execute({ taskId: jB.hid }, jB.ctx as never)) as { ok: boolean; code: string };
  assert.equal(missingHandleTaskOnly.ok, false);
  assert.equal(missingHandleTaskOnly.code, "STORAGE");
  assert.deepEqual(snap(), snapDone, "completed/null-handle taskId-only replay must have zero deltas");
  assert.deepEqual(inspectRaw(jB.hid), { status: "completed", artifactHandle: null });

  const missingHandleExplicit = (await synthTool.execute(
    { taskId: jB.hid, text: textB, voice: "aidar.local", cost: "paid" },
    jB.ctx as never,
  )) as { ok: boolean; code: string };
  assert.equal(missingHandleExplicit.ok, false);
  assert.equal(missingHandleExplicit.code, "STORAGE");
  assert.deepEqual(snap(), snapDone, "completed/null-handle explicit-text replay must have zero deltas");
  assert.deepEqual(inspectRaw(jB.hid), { status: "completed", artifactHandle: null });

  const missingHandleOwner = (await synthTool.execute({ taskId: jB.hid }, ownerCtx as never)) as { ok: boolean; code: string };
  assert.equal(missingHandleOwner.ok, false);
  assert.equal(missingHandleOwner.code, "STORAGE");
  assert.deepEqual(snap(), snapDone, "completed/null-handle owner lookup must have zero deltas");
  assert.deepEqual(inspectRaw(jB.hid), { status: "completed", artifactHandle: null });
  await finish(jB.hid, jB.firedAt, "done");

  // (c) Legitimate grant-only synthesis control (no synthesis_jobs row)
  const textC = "Обычный синтез по grant без записи synthesis_jobs";
  const textCSha = sha256Hex(textC);
  let grantOnlyHid = "";
  await helperStore.mutateHelpers((state: unknown) => {
    const inserted = helperStore.insertRow(
      state,
      {
        task: "Выполни синтез по явному разрешению",
        may: "pending",
        goal: null,
        chat: { id: "1001", threadId: null },
      },
      Date.now(),
    );
    assert.equal(inserted.ok, true);
    grantOnlyHid = inserted.row.id;
    inserted.row.may = `iva_tts_net:synthesize:${grantOnlyHid} scope=internal cost=paid access=private textSha256=${textCSha} voice=aidar.local`;
    return { save: true, value: true };
  });
  authorizeHelperSynthesis(ownerCtx, {
    taskId: grantOnlyHid,
    text: textC,
    voice: "aidar.local",
    scope: "internal",
    cost: "paid",
    access: "private",
  });
  const clC = await helperStore.claimHelper(grantOnlyHid, { ownerStartedAt: Date.now() }, Date.now());
  assert.ok(clC?.run);
  await helperStore.recordHelperSession(grantOnlyHid, clC.run.firedAt, `sess-${grantOnlyHid}`);
  const grantCtx = {
    session: {
      id: `sess-${grantOnlyHid}`,
      turn: { id: `turn-${grantOnlyHid}` },
      auth: {
        initiator: { authenticator: "iva-bearer", principalType: "service", principalId: "iva-internal-client", attributes: { iva_turn: "helper", iva_helper: grantOnlyHid } },
        current: { authenticator: "iva-bearer", principalType: "service", principalId: "iva-internal-client", attributes: { iva_turn: "helper", iva_helper: grantOnlyHid } },
      },
    },
  };
  const grantOut = (await synthTool.execute(
    { text: textC, voice: "aidar.local", cost: "paid" },
    grantCtx as never,
  )) as { ok: boolean; code: string; audioHandle?: string };
  assert.equal(grantOut.ok, true, "legitimate grant-only synthesis without synthesis_jobs row must succeed");
  assert.equal(grantOut.code, "SYNTHESIZED");
  assert.match(String(grantOut.audioHandle), ARTIFACT_HANDLE_RE);
  const snapGrant = snap();
  assert.equal(snapGrant.primaryGetCount, snapDone.primaryGetCount + 1);
  assert.equal(snapGrant.primaryPostCount, snapDone.primaryPostCount + 1);
  assert.equal(snapGrant.primaryWorkerRuns, snapDone.primaryWorkerRuns + 1);
  assert.equal(snapGrant.artifacts, snapDone.artifacts + 1);
  await finish(grantOnlyHid, clC.run.firedAt, "done");

  // (d) A primary HTTP 429 triggers distinct fallback health check + POST
  primaryMode = "429";
  const textD = "Контрольный переход на отдельный резервный порт после HTTP 429";
  const jD = await makeJob(textD);
  const resD = (await synthTool.execute({ taskId: jD.hid }, jD.ctx as never)) as { ok: boolean; code: string; audioHandle?: string };
  assert.equal(resD.ok, true);
  assert.equal(resD.code, "SYNTHESIZED");
  assert.match(String(resD.audioHandle), ARTIFACT_HANDLE_RE);
  const snapFb = snap();
  assert.equal(snapFb.primaryGetCount, snapGrant.primaryGetCount + 1);
  assert.equal(snapFb.primaryPostCount, snapGrant.primaryPostCount + 1);
  assert.equal(snapFb.primaryWorkerRuns, snapGrant.primaryWorkerRuns);
  assert.equal(snapFb.fallbackGetCount, snapGrant.fallbackGetCount + 1);
  assert.equal(snapFb.fallbackPostCount, snapGrant.fallbackPostCount + 1);
  assert.equal(snapFb.fallbackWorkerRuns, snapGrant.fallbackWorkerRuns + 1);
  assert.equal(snapFb.artifacts, snapGrant.artifacts + 1);
  const ownerD = (await synthTool.execute({ taskId: jD.hid }, ownerCtx as never)) as { ok: boolean; audioHandle?: string };
  assert.equal(ownerD.ok, true);
  assert.equal(ownerD.audioHandle, resD.audioHandle);
  await finish(jD.hid, jD.firedAt, "done");

  // (e) Unavailable completed artifact: consistent non-looping guidance for owner & helper with 0 deltas
  primaryMode = "pass";
  const textE = "Секретная фраза для проверки недоступного завершённого артефакта";
  const jE = await makeJob(textE);
  const resE = (await synthTool.execute({ taskId: jE.hid }, jE.ctx as never)) as { ok: boolean; code: string; audioHandle?: string };
  assert.equal(resE.ok, true);
  assert.equal(resE.code, "SYNTHESIZED");
  const handleE = String(resE.audioHandle);
  const artFileE = join(pluginDataDir(), "artifacts", `${handleE}.ogg`);
  assert.equal(existsSync(artFileE), true);
  rmSync(artFileE);
  const snapMissingFile = snap();

  const assertUnavailableCompleted = (out: { ok: boolean; code: string; error: string; next: string }) => {
    assert.equal(out.ok, false);
    assert.equal(out.code, "ARTIFACT_INVALID");
    assert.ok(out.error.includes("Аудиоартефакт завершённого синтеза недоступен."));
    assert.ok(!out.error.includes(textE));
    assert.ok(!out.error.includes(pluginDataDir()));
    assert.ok(!out.next.includes("в рамках текущего задания"));
    assert.ok(out.next.includes("не повторяй вызов по этому же taskId"));
    assert.ok(out.next.includes("новое авторизованное задание"));
  };

  const ownerMissing = (await synthTool.execute({ taskId: jE.hid }, ownerCtx as never)) as { ok: boolean; code: string; error: string; next: string };
  const helperMissingId = (await synthTool.execute({ taskId: jE.hid }, jE.ctx as never)) as { ok: boolean; code: string; error: string; next: string };
  const helperMissingText = (await synthTool.execute(
    { taskId: jE.hid, text: textE, voice: "aidar.local", cost: "paid" },
    jE.ctx as never,
  )) as { ok: boolean; code: string; error: string; next: string };
  for (const out of [ownerMissing, helperMissingId, helperMissingText]) {
    assertUnavailableCompleted(out);
  }
  assert.equal(ownerMissing.next, helperMissingId.next);
  assert.equal(ownerMissing.next, helperMissingText.next);
  assert.deepEqual(helperMissingId, ownerMissing);
  assert.deepEqual(helperMissingText, ownerMissing);
  assert.deepEqual(snap(), snapMissingFile, "deleted completed artifact must trigger zero network/worker/artifact deltas");

  // Syntactically valid handle referencing no artifact
  const phantomHandle = `syn_${"0".repeat(32)}`;
  assert.match(phantomHandle, ARTIFACT_HANDLE_RE);
  {
    const db = openLedger(pluginDataDir());
    try {
      assert.equal(db.db.prepare("SELECT 1 FROM artifacts WHERE handle = ?").get(phantomHandle), undefined);
      db.db.prepare("UPDATE synthesis_jobs SET artifactHandle = ? WHERE taskId = ?").run(phantomHandle, jE.hid);
    } finally {
      db.close();
    }
  }
  const ownerPhantom = (await synthTool.execute({ taskId: jE.hid }, ownerCtx as never)) as { ok: boolean; code: string; error: string; next: string };
  const helperPhantomId = (await synthTool.execute({ taskId: jE.hid }, jE.ctx as never)) as { ok: boolean; code: string; error: string; next: string };
  const helperPhantomText = (await synthTool.execute(
    { taskId: jE.hid, text: textE, voice: "aidar.local", cost: "paid" },
    jE.ctx as never,
  )) as { ok: boolean; code: string; error: string; next: string };
  for (const out of [ownerPhantom, helperPhantomId, helperPhantomText]) {
    assertUnavailableCompleted(out);
    assert.ok(!out.error.includes(phantomHandle));
    assert.ok(!out.next.includes(phantomHandle));
  }
  assert.deepEqual(ownerPhantom, ownerMissing);
  assert.deepEqual(helperPhantomId, ownerMissing);
  assert.deepEqual(helperPhantomText, ownerMissing);
  assert.deepEqual(snap(), snapMissingFile, "nonexistent valid handle must trigger zero network/worker/artifact deltas");
  await finish(jE.hid, jE.firedAt, "done");

  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(unhandled, [], "no unhandledRejection must occur");
});
