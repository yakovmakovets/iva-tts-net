// Run explicitly against services.json. Telegram is simulated and paid TTS is disabled.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { execFileSync } from "node:child_process";
import { say } from "../sh.iva/extension/lib/voice.ts";

const config = resolve(process.argv[2]);
const dir = mkdtempSync(join(tmpdir(), "voice-live-"));
try {
  const settings = JSON.parse(readFileSync(config, "utf8"));
  settings.services = settings.services.filter((s: any) => s.type !== "openrouter");
  const index = Number(process.argv[3] ?? 0);
  const service = settings.services[index];
  const regular = process.argv[4] === "normal";
  const longText = process.argv[5] === "long";
  const live = { ...service, tokenFile: resolve(dirname(config), service.tokenFile),
    caFile: service.caFile && resolve(dirname(config), service.caFile) };
  const services = regular ? [live] : [...settings.services.slice(0, index).map((s: any) => ({
    ...s, login: "wrong-login", tokenFile: resolve(dirname(config), s.tokenFile),
    caFile: s.caFile && resolve(dirname(config), s.caFile),
  })), live];
  if (!regular && index === 0) services.unshift({ ...live, name: "Bad login", login: "wrong-login" });
  process.env.IVA_TTS_NET_CONFIG = join(dir, "test.json");
  writeFileSync(process.env.IVA_TTS_NET_CONFIG, JSON.stringify({ services }));
  process.env.TELEGRAM_BOT_TOKEN = "mock";
  delete process.env.OPENROUTER_API_KEY;
  const events: string[] = [];
  globalThis.fetch = async (url, opts) => {
    const endpoint = new URL(String(url));
    assert.equal(endpoint.hostname, "api.telegram.org");
    const method = endpoint.pathname.split("/").pop();
    if (method === "sendVoice") {
      const file = (opts?.body as FormData).get("voice") as File;
      const ogg = Buffer.from(await file.arrayBuffer());
      execFileSync("ffmpeg", ["-nostdin", "-loglevel", "error", "-xerror", "-i", "pipe:0", "-f", "null", "-"], { input: ogg });
      events.push("voice");
      console.log("Decoded Opus bytes:", ogg.length);
      return Response.json({ok:true, result:{message_id:8,chat:{id:"1"},voice:{}}});
    }
    const body = JSON.parse(String(opts?.body));
    events.push(body.text ?? method);
    return Response.json({ok:true, result:{message_id:7,chat:{id:"1"},voice:{}}});
  };
  const text = longText ? "Сегодня мы проверяем, как звучит длинное сообщение. В конце каждой фразы есть короткая пауза. ".repeat(13).slice(0,1095) : "Проверка голосового ответа.";
  const start = Date.now();
  const result = await say({id: "1", threadId: null}, text, "kseniya.local");
  console.log("Characters:", text.length, "elapsed ms:", Date.now() - start);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(events, ["Озвучиваю...", ...services.slice(1).map((s: any) => "Озвучиваю... [" + s.name + "]"), "voice", "deleteMessage"]);
  console.log("Verified", events);
} finally {
  rmSync(dir, {recursive:true, force:true});
}
