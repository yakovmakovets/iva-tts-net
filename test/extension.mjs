// Usage: node test/extension.mjs <built dist/index.mjs> [services.json]
// No Telegram messages, no paid requests, no writes to the active IVA data directory.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";

const dir = mkdtempSync(join(tmpdir(), "voice-extension-"));
try {
  process.env.ASSISTANT_DATA_DIR = dir;
  process.env.TELEGRAM_BOT_TOKEN = "99:mock";
  process.env.TELEGRAM_ALLOWED_USER_IDS = "1";
  delete process.env.OPENROUTER_API_KEY;
  const config = process.env.IVA_TTS_NET_CONFIG = join(dir, "services.json");
  const responses = [];
  globalThis.fetch = async (url, opts) => {
    const endpoint = new URL(url);
    assert.equal(endpoint.hostname, "api.telegram.org");
    const method = endpoint.pathname.split("/").pop();
    if (method === "sendVoice") {
      const ogg = Buffer.from(await opts.body.get("voice").arrayBuffer());
      execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-xerror", "-i", "pipe:0", "-f", "null", "-"], {input:ogg});
      responses.push(method);
    } else {
      const body = JSON.parse(opts.body);
      assert.equal(body.chat_id, "1");
      responses.push(body.text || method);
    }
    return Response.json({ok:true, result:{message_id:7,chat:{id:"1"},voice:{}}});
  };
  const { default: load } = await import(pathToFileURL(resolve(process.argv[2])).href);
  const extension = load({});
  const { speak, voice } = extension.tools;
  assert.equal(speak.__eveKind, "tool");
  assert.equal(voice.__eveKind, "tool");
  const a={chat_id:"1",user_id:"1",message_id:"10",chat_type:"private",voice_intent:"previous",voice_diagnose:"1",voice_mode:"voice"};
  const principal={principalId:"telegram:1",authenticator:"telegram-webhook",principalType:"user",attributes:a};
  const ctx={session:{id:"s",turn:{id:"t"},auth:{current:principal,initiator:principal}}};
  const hint = () => extension.responseStyleHint({turnKind:"chat"});
  assert.match(hint(), /текстовые/);
  await voice.execute({mode:"voice"}, ctx);
  assert.match(hint(), /голосовые/);
  assert.ok(hint().length<=1000 && hint().includes("числа в text словами"));
  a.voice_mode="text";
  await voice.execute({mode:"text"}, ctx);
  assert.match(hint(), /текстовые/);
  assert.equal(extension.responseStyleHint({turnKind:"schedule"}), "");
  const query = {source:"previous", text:"Температура двадцать три целых восемь десятых градуса Цельсия. Влажность пятьдесят пять процентов."};
  assert.equal((await speak.execute(query, {})).ok, false);
  assert.deepEqual(responses, []);
  const offline = ["A","B"].map(name => ({
    name, login:"test", tokenFile:"missing.token", url:"https://127.0.0.1/v1/speech",
  }));
  writeFileSync(config, JSON.stringify({ services: [...offline, { type:"openrouter", name:"OpenRouter" }] }));
  const servers=await extension.tools.status.execute({},ctx);
  assert.equal(servers.services.length,3);
  assert.equal(servers.services[2].access,"public");
  assert.ok(!JSON.stringify(servers).includes("token"));
  assert.ok(hint().length<=1000 && hint().includes("Не создавай helper вручную"));
  const helperHint=extension.responseStyleHint({turnKind:"helper"});
  assert.ok(helperHint.length<=1000 && helperHint.includes("iva_tts_net__status"));
  for (const line of [hint(),helperHint]) assert.match(line,/навык iva-tts-net.*числа в text словами/);
  assert.ok(servers.rules.some(r=>r.includes("двадцать три целых восемь десятых")));
  const h={authenticator:"iva-bearer",principalId:"iva-internal-client",principalType:"service",attributes:{iva_turn:"helper",iva_helper:"h-123456"}};
  const helper={session:{id:"helper",turn:{id:"turn"},auth:{current:h,initiator:h}}};
  const status=extension.tools.status;
  const guide=await status.execute({},helper);
  assert.ok(guide.ok && guide.role==="helper" && guide.rules.length>=8 && !guide.deliveryChecked);
  assert.equal(guide.code,"GUIDE");
  assert.equal(guide.grant.code,"JOB_MISSING");
  assert.equal((await status.execute({operation:"h-123456"},helper)).code,"BAD_ID");
  assert.equal((await status.execute({operation:"1".repeat(32)},helper)).code,"HELPER_SCOPE");
  assert.equal((await status.execute({operation:"1".repeat(32)},ctx)).code,"NOT_FOUND");
  assert.equal((await speak.execute({recipient:"me",text:"Проверка"},helper)).code,"HELPER_SCOPE");
  assert.equal((await speak.execute({operation:"1".repeat(32),text:"Проверка"},helper)).code,"HELPER_ARGUMENTS");
  assert.equal((await speak.execute({operation:"1".repeat(32)},helper)).code,"HELPER_SCOPE");
  assert.equal((await speak.execute({source:"new",text:"Проверка"},ctx)).code,"INTENT");
  assert.equal((await speak.execute({recipient:"me",text:"Проверка",access:"private"},ctx)).code,"NO_ROUTE");
  assert.deepEqual(responses,[]);
  const checks = await extension.tools.diagnose.execute({}, ctx);
  assert.equal(checks.results.length,3);
  assert.match(checks.results[2].error,/ключа/);
  assert.deepEqual(responses,[]);
  const failure = await speak.execute(query, ctx);
  assert.equal(failure.unavailable, true);
  assert.equal(failure.voiceDelivered,false);
  assert.equal(failure.code,"SYNTHESIS");
  assert.match(failure.error,/ENOENT/);
  assert.match(failure.error,/нет ключа OpenRouter/);
  assert.ok(!failure.error.includes("missing.token"));
  assert.equal((await speak.execute(query,ctx)).replayed,true);
  const stored=await status.execute({operation:failure.operation},ctx);
  assert.equal(stored.messageId,null);
  assert.equal(stored.error,failure.error);
  assert.equal(stored.status,"не доставлено");
  assert.deepEqual(responses.splice(0), ["Озвучиваю...", "Озвучиваю... [B]", "Сервер озвучки недоступен"]);
  a.message_id="11"; a.voice_intent="new";
  const fresh = await speak.execute({source:"new",text:"Полный **ответ**."}, ctx);
  assert.equal(fresh.unavailable, true);
  assert.deepEqual(responses.splice(0), ["Озвучиваю...", "Озвучиваю... [B]", "Сервер озвучки недоступен\nПолный **ответ**."]);
  console.log("Built extension loaded, voice mode and missing-key response verified");
  if (process.argv[3]) {
    const path = resolve(process.argv[3]);
    const settings = JSON.parse(readFileSync(path, "utf8"));
    settings.services = settings.services.filter(s => s.type !== "openrouter");
    const services = settings.services.map(s => ({ ...s, tokenFile: resolve(dirname(path), s.tokenFile),
      caFile: s.caFile && resolve(dirname(path), s.caFile) }));
    for (const [i, service] of services.entries()) {
      const chain = services.slice(0, i).map(s => ({ ...s, login: "wrong-login" }));
      writeFileSync(config, JSON.stringify({services:[...chain,service]}));
      a.message_id=String(i+12); a.voice_intent="previous";
      const result = await speak.execute(query, ctx);
      assert.equal(result.ok, true);
      assert.deepEqual(responses.splice(0), ["Озвучиваю...", ...services.slice(1,i+1).map(s =>
        "Озвучиваю... [" + s.name + "]"), "sendVoice", "deleteMessage"]);
      const receipt=await status.execute({operation:result.operation},ctx);
      assert.equal(receipt.serviceName,service.name);
      assert.equal(receipt.serverId,result.serverId);
      assert.equal(receipt.provider,"silero");
      if(process.env.CHECK_SERVER_IDS==="1") assert.equal(receipt.serverId,service.name);
      console.log("Decoded voice via",service.name,"reported serverId",receipt.serverId);
    }
  }
} finally {
  rmSync(dir,{recursive:true, force:true});
}
