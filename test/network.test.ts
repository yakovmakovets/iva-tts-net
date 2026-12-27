import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { createServer as createHttpsServer } from "node:https";
import { execFileSync } from "node:child_process";
import { diagnose, say, sayOnce, currentVoice, saveVoice } from "../sh.iva/extension/lib/voice.ts";
import { loadRouting, synthesize } from "../sh.iva/extension/lib/silero.ts";

const chat = { id: "-10001", threadId: "77" };

test("authenticated HTTPS, routing, Telegram status and cleanup", async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "iva-tts-net-test-"));
  const original = { ...process.env };
  const previousFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = previousFetch;
    process.env = original;
    rmSync(temp, { recursive: true });
  });
  process.env.ASSISTANT_DATA_DIR = temp;
  const config = process.env.IVA_TTS_NET_CONFIG = join(temp, "services.json");
  process.env.TELEGRAM_BOT_TOKEN = "test";
  process.env.OPENROUTER_API_KEY = "sk-or-v1-" + "t".repeat(64);
  const cert = join(temp, "test.pem");
  const privateKey = join(temp, "test.key");
  const fixtureOggOpus = execFileSync(
    "ffmpeg",
    ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=0.2",
     "-c:a", "libopus", "-b:a", "24k", "-ar", "48000", "-ac", "1", "-f", "ogg", "pipe:1"],
    { maxBuffer: 1024 * 1024 },
  );
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt",
    "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1", "-subj", "/CN=localhost",
    "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", privateKey, "-out", cert], { stdio: "ignore" });
  const token = "A".repeat(48);
  writeFileSync(join(temp, "token"), token, { mode: 0o600 });
  const actions: string[] = [];
  // Protocol fixture only. The server implementation and authorization tests live
  // in silero-https-server. Exercise the credentials and payload sent by this client.
  const server=createHttpsServer({key:readFileSync(privateKey),cert:readFileSync(cert)},async(req,res)=>{
    const chunks:Buffer[]=[];
    for await (const chunk of req) chunks.push(chunk);
    if(req.method!=="POST" || req.url!=="/v1/speech" || req.headers["x-silero-user"]!=="client" ||
       req.headers.authorization!=="Bearer "+token) {
      res.writeHead(401).end();
      return;
    }
    res.setHeader("X-Silero-Server-Id","worker-2");
    const job=JSON.parse(Buffer.concat(chunks).toString());
    if(job.speaker==="bad") {
      res.writeHead(400).end();
      return;
    }
    actions.push("worker:"+job.speaker);
    res.writeHead(200,{"content-type":"audio/ogg"});
    res.end(fixtureOggOpus);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const port = (server.address() as { port: number }).port;
  const service = { name: "Main", url: 'https://127.0.0.1:' + port + '/v1/speech',
    login: "client", caFile: "test.pem", tokenFile: "token", timeoutMs: 3000 };
  const cloud = {name:"OpenRouter", type:"openrouter"};
  const configFor = (services: unknown[]) =>
    writeFileSync(config, JSON.stringify({ services }));
  const bad = { ...service, login: "invalid" };
  configFor([{ ...service, url: "http://example.org/" }]);
  assert.throws(() => loadRouting(config));
  configFor([service]);
  const valid = loadRouting(config).services[0];
  await assert.rejects(synthesize({ ...valid, caFile: undefined }, "kseniya", "Тест"));
  await assert.rejects(synthesize({ ...valid, login: "invalid" }, "kseniya", "Тест"),{message:"HTTP 401",serverId:null});
  await assert.rejects(synthesize(valid, "bad", "Тест"),{message:"HTTP 400",serverId:"worker-2"});
  assert.deepEqual(actions, []);
  // An older server or a misconfigured proxy must not get a made-up identity.
  let header:string|undefined;
  const legacy=createHttpsServer({key:readFileSync(privateKey),cert:readFileSync(cert)},(req,res)=>{
    req.resume();
    if (header) res.setHeader("X-Silero-Server-Id",header);
    res.setHeader("Content-Type","audio/ogg");
    res.end(fixtureOggOpus);
  });
  legacy.listen(0,"127.0.0.1");
  await once(legacy,"listening");
  t.after(()=>legacy.close());
  const legacyService={...valid,url:"https://127.0.0.1:"+(legacy.address() as {port:number}).port+"/v1/speech"};
  assert.equal((await synthesize(legacyService,"kseniya","Тест")).serverId,null);
  header="invalid server id";
  assert.equal((await synthesize(legacyService,"kseniya","Тест")).serverId,null);
  let delivery = true;
  let cloudUp = false;
  let editWorks = true;
  globalThis.fetch = async (url, init) => {
    const method = new URL(String(url)).pathname.split("/").pop()!;
    if (method === "sendVoice") {
      const form = init?.body as FormData;
      assert.equal(form.get("message_thread_id"), chat.threadId);
      actions.push(method);
      return Response.json({ ok: delivery, result: { message_id: 91, chat, voice: { duration: 4 } } });
    }
    if (method === "speech") {
      actions.push("OpenRouter");
      if (cloudUp) {
        const payload = JSON.parse(String(init?.body));
        assert.equal(payload.response_format, "pcm");
        return new Response(new Uint8Array(4800));
      }
      return Response.json({ error: "test" }, { status: 429 });
    }
    const body = JSON.parse(String(init?.body));
    assert.equal(body.chat_id, chat.id);
    if (method === "sendMessage") assert.equal(body.message_thread_id, chat.threadId);
    else assert.equal(body.message_id, 27);
    actions.push(method + (body.text ? " " + body.text : ""));
    if (!editWorks && method === "editMessageText") return Response.json({ ok: false });
    return Response.json({ ok: true, result: { message_id: 27 } });
  };
  saveVoice("eve.cloud");
  assert.equal(currentVoice(), "kseniya.local");
  configFor([bad, { ...service, name: "Second" }, cloud]);
  const initial = "sendMessage Озвучиваю...";
  const close = "deleteMessage";
  const receipt=await sayOnce("fallback",chat,"Тест",currentVoice());
  assert.equal(receipt.ok,true);
  assert.equal(receipt.serverId,"worker-2");
  assert.equal(receipt.serviceName,"Second");
  assert.equal(receipt.provider,"silero");
  assert.equal(receipt.voice,"kseniya.local");
  configFor([cloud]);
  const saved=await sayOnce("fallback",chat,"Тест",currentVoice());
  assert.ok(saved.replayed && saved.serverId==="worker-2" && saved.serviceName==="Second");
  assert.deepEqual(actions.splice(0), [initial, "editMessageText Озвучиваю... [Second]", "worker:kseniya", "sendVoice", close]);
  configFor([service, { ...service, name: "Second" }, cloud]);
  delivery = false;
  const lost=await sayOnce("no-confirmation",chat,"Тест",currentVoice());
  assert.equal(lost.ok,false);
  assert.equal(lost.serverId,"worker-2");
  assert.equal(lost.messageId,null);
  assert.deepEqual(actions.splice(0), [initial, "worker:kseniya", "sendVoice", close]);
  delivery = true;
  const failed = "editMessageText Сервер озвучки недоступен";
  const second = "editMessageText Озвучиваю... [Second]";
  const fallback = "editMessageText Озвучиваю... [OpenRouter]";
  const broken = [bad, { ...bad, name: "Second" }];
  const unavailable = { ok: true, seconds: null, unavailable: true };
  configFor(broken);
  assert.deepEqual(await say(chat, "Тест", currentVoice()), unavailable);
  assert.deepEqual(actions.splice(0), [initial, second, failed]);
  configFor([...broken, cloud]);
  assert.deepEqual(await say(chat, "Тест", currentVoice()), unavailable);
  assert.deepEqual(actions.splice(0), [initial, second, fallback, "OpenRouter", failed]);
  cloudUp = true;
  saveVoice("erinome.cloud");
  assert.deepEqual(await say(chat, "Тест", currentVoice()), {ok:true, messageId:"91", seconds:4});
  assert.deepEqual(actions.splice(0), [initial, second, fallback, "OpenRouter", "sendVoice", close]);
  assert.deepEqual(await say(chat, "Тест", currentVoice(), {caption:"sample"}), unavailable);
  assert.deepEqual(actions.splice(0), [initial, second, failed]);
  configFor([cloud, service]);
  assert.equal((await say(chat, "Тест", currentVoice())).ok, true);
  assert.deepEqual(actions.splice(0), [initial, "OpenRouter", "sendVoice", close]);
  cloudUp = false;
  assert.equal((await say(chat, "Тест", currentVoice())).ok, true);
  assert.deepEqual(actions.splice(0), [initial, "OpenRouter", "editMessageText Озвучиваю... [Main]", "worker:kseniya", "sendVoice", close]);
  configFor([bad, cloud, {...service,name:"Second"}]);
  assert.equal((await say(chat, "Тест", currentVoice())).ok, true);
  assert.deepEqual(actions.splice(0), [initial, fallback, "OpenRouter", second, "worker:kseniya", "sendVoice", close]);
  delete process.env.OPENROUTER_API_KEY;
  configFor([...broken, cloud]);
  const full = "я".repeat(4068) + "🙂" + "б".repeat(100);
  assert.deepEqual(await say(chat, "Тест", currentVoice(), {fallbackText:full}), unavailable);
  const parts = actions.splice(0).slice(2).map(a => a.slice(a.indexOf(" ")+1));
  assert.equal(parts.join(""), "Сервер озвучки недоступен\n"+full);
  assert.ok(parts.every(s => s.length <= 4096 && s.isWellFormed()));
  assert.deepEqual(await say(chat, "Тест", currentVoice()), unavailable);
  assert.deepEqual(actions.splice(0), [initial, second, failed]);
  editWorks = false;
  process.env.OPENROUTER_API_KEY = "placeholder";
  assert.deepEqual(await say(chat, "Тест", currentVoice()), unavailable);
  assert.deepEqual(actions.splice(0), [initial, second, failed, "sendMessage Сервер озвучки недоступен", close]);
  configFor([service, cloud]);
  assert.equal((await say(chat, "Тест", "eve.cloud")).ok, true);
  assert.deepEqual(actions.splice(0), [initial, "worker:kseniya", "sendVoice", close]);
  const grok = { ...cloud, name:"Grok", model:"x-ai/grok-voice-tts-1.0" };
  const gemini = { ...cloud, name:"Gemini", model:"google/gemini-3.8-flash-tts" };
  configFor([{...grok, model:"unknown"}]);
  assert.throws(() => loadRouting(config));
  configFor([grok, gemini]);
  process.env.OPENROUTER_API_KEY = "sk-or-v1-" + "t".repeat(64);
  const mock = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    if (new URL(String(url)).hostname !== "openrouter.ai") return mock(url,opts);
    const req = JSON.parse(String(opts?.body));
    actions.push(req.model + "/" + req.voice);
    if (req.model === grok.model) return Response.json({error:{message:"No allowed providers are available for the selected model. private"}},{status:404});
    return new Response(new Uint8Array(24000).fill(45));
  };
  const report = await diagnose();
  const attempts = [grok.model+"/eve", gemini.model+"/Erinome"];
  assert.deepEqual(actions.splice(0), attempts);
  assert.match(report[0].error ?? "", /404.*провайдеров/);
  assert.ok(!JSON.stringify(report).includes("private"));
  assert.equal(report[1].ok,true);
  const cloudReceipt=await sayOnce("cloud",chat,"Тест",currentVoice());
  assert.ok(cloudReceipt.ok && cloudReceipt.serverId===null && cloudReceipt.provider==="openrouter");
  assert.equal(cloudReceipt.model,gemini.model);
  assert.equal(cloudReceipt.serviceName,"Gemini");
  assert.deepEqual(actions.splice(0), [initial, attempts[0], "editMessageText Озвучиваю... [Gemini]", attempts[1], "sendVoice", close]);
  const canceled = AbortSignal.abort();
  assert.equal((await say(chat, "Тест", currentVoice(), {}, canceled)).ok, false);
  assert.deepEqual(actions, []);
});
