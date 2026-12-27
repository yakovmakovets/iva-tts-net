// IVA 0.5.27 bridge. Exact source anchors; never rewrite an installed release.
// Only the main server process loads these changes. No network listener.
import { registerHooks } from "node:module";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export function tag(auth,message) {
  if (!auth || !message?.raw) return auth;
  const a=auth.attributes;
  const raw=message.raw;
  if (raw.via_bot || raw.iva_peer_bot_from || raw.iva_buffered || raw.forward_origin ||
      raw.forward_from || raw.forward_from_chat || raw.edit_date) {
    a.untrusted_source="true";
    return auth;
  }
  const t=(message.text||"").trim().toLowerCase();
  if (raw.iva_button_tap && /^озвучь(?:\n|$)/iu.test(t)) a.voice_button="1";
  const pick = raw.iva_button_tap && /^голос ([a-z]+[.](?:local|cloud))(?:\n|$)/iu.exec(t);
  if (pick) a.voice_pick = pick[1];
  if (a.untrusted_source || raw.iva_button_tap) return auth;
  if (/^(?:ива[,! ]+)?(?:пожалуйста[, ]+)?(озвучь|прочитай вслух|скажи голосом)(?:[!., ]|$)/iu.test(t)) a.voice_intent="previous";
  if (/^(?:ива[,! ]+)?(?:пожалуйста[, ]+)?(ответь голосом|дай голосовой ответ)(?:[!., :]|$)/iu.test(t)) a.voice_intent="new";
  if (/^(проверь серверы озвучки|диагностика озвучки)[.! ]*$/iu.test(t)) a.voice_diagnose="1";
  if (/^(отвечай|пиши|говори) (мне )?(только )?(голосом|голосовыми|текстом)[.! ]*$/iu.test(t))
    a.voice_mode=t.includes("текстом")?"text":"voice";
  if (/^(голос |поставь голос |смени голос|какие есть голоса|покажи (образцы )?голос)/iu.test(t))
    a.voice_samples=t.includes("openrouter")||/(?:^| )(eve|charon|iapetus|erinome)(?:\.cloud)?[.! ]*$/iu.test(t)?"cloud":"local";
  // Classify only explicit routing phrases. News and quotations are not preferences.
  const phrases=t.match(/(?:без\s+|не\s+)?(?:внутренн|внешн|публичн|приватн|открыт|закрыт|бесплатн|платн)[а-яё]*(?:\s+в интернете)?(?:\s+(?:и\s+)?(?:платн|бесплатн|приватн|публичн|внутренн|внешн)[а-яё]*)?\s+(?:сервер|сервис|озвучк|провайдер|движ|аккаунт)[а-яё]*/giu) ?? [];
  for (const phrase of phrases) for (const [pattern,field,value] of [
    [/внутренн/iu,"voice_scope","internal"],[/внешн/iu,"voice_scope","external"],
    [/приватн|закрыт/iu,"voice_access","private"],[/публичн|открыт/iu,"voice_access","public"],
    [/бесплатн/iu,"voice_cost","free"],[/(?:^|[^\p{L}])платн/iu,"voice_cost","paid"],
  ]) if (pattern.test(phrase)) a[field]=/^(?:без|не) /iu.test(phrase) || a[field] && a[field]!==value?"conflict":value;
  return auth;
}

const adapters = {
  "agent/lib/telegram-media.ts": [
    ['    return { kind: "context", context };',`    const spoken = transcript ? sanitizeInbound(transcript) : null;
    return { kind:"context", context, voiceRequest:spoken && !hasInboundAttackSignal(spoken) ? spoken.text : undefined };`],
  ],
  "agent/lib/telegram-inbound.ts": [
    ["    return withPre({ auth: auth(), context: result.context });",`    const voiceAuth = auth();
    if (raw.voice && result.voiceRequest && !message.caption && !message.text)
      globalThis.ivaVoiceTag(voiceAuth,{raw,text:result.voiceRequest});
    return withPre({auth:voiceAuth,context:result.context});`],
    ["  const partsRaw = messageParts(raw);",`  if (/^\\/voice(?:_helper)?(?:\\s|$)/.test(message.text || "")) {
    if (!effects.botId && !peerOrigin) await globalThis.ivaVoiceCommand(message);
    return null;
  }
  const partsRaw = messageParts(raw);`],
    ["buildAuth(message, effects.botId, peerOrigin, untrustedSource);",
     "globalThis.ivaVoiceTag(buildAuth(message, effects.botId, peerOrigin, untrustedSource),message);"]
  ],
  "agent/channels/telegram.ts": [
    ["    onCallbackQuery: async (ctx, query) => {",`    onCallbackQuery: async (ctx, query) => {
      if (query.data?.startsWith("iva_tts_net:")) {
        if (!colleagueBotIdOf(activeTelegramBot(getEnv()))) await globalThis.ivaVoiceTap(query);
        return;
      }`],
  ],
  "agent/lib/helper-tick.ts": [
    ["    const { text, model, steps, tokens } = state;",`    const { model, steps, tokens } = state;
    const text = row.may.startsWith("iva_tts_net:send:") ?
      (await globalThis.ivaVoiceOutcome(row)) : state.text;`],
  ],
};

export function install(root, verify=false) {
  const lib=join(root,"plugins/iva-tts-net/sh.iva/extension/lib/orders.ts");
  if (!verify && (!existsSync(lib) || !existsSync(join(root,"agent/extensions/iva_tts_net.ts")))) return false;
  const module=()=>import(pathToFileURL(lib).href);
  const sources=new Map();
  for(const [path,changes] of Object.entries(adapters)) {
    const url=pathToFileURL(join(root,path));
    let source=readFileSync(url,"utf8");
    for(const [a,b] of changes) {
      if(source.split(a).length!==2) throw Error("Unsupported IVA voice adapter: "+path);
      source=source.replace(a,()=>b);
    }
    sources.set(url.href,source);
  }
  globalThis.ivaVoiceTag=tag;
  globalThis.ivaVoiceCommand=async message=>{
    try { await (await module()).command(message); }
    catch { console.warn("[voice] command incomplete; check ledger"); }
  };
  globalThis.ivaVoiceOutcome=async row=>{
    try { return (await module()).outcome(row) ?? "Не доставлено"; }
    catch { return "Результат неизвестен. Не повторять отправку."; }
  };
  globalThis.ivaVoiceTap=async query=>{
    try { await (await module()).tap(query); }
    catch { console.warn("[voice] check the operation before proceeding"); }
  };
  registerHooks({load(url,context,next) {
    if (!sources.has(url)) return next(url,context);
    if (!verify) console.info("[voice] attached "+url.split("/").pop());
    return {format:"module-typescript",source:sources.get(url),shortCircuit:true};
  }});
  return true;
}
if (process.argv[1]?.endsWith("/bin/eve.js") && process.argv[2]==="start") {
  try {
    if (install(realpathSync(process.cwd()))) console.info("[voice] IVA adapter active");
  } catch { console.error("[voice] incompatible host; approval adapter disabled"); }
}
