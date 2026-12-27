// Run from the IVA root without an env file. No network, working session or live state.
import {registerHooks} from 'node:module';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';
import {install} from '../host/iva.mjs';
import {work,propose,ports,outcome,gate} from '../sh.iva/extension/lib/orders.ts';
import {mission} from '../sh.iva/extension/lib/authority.ts';
const temp=mkdtempSync(join(tmpdir(),'voice-host-'));
const owner='12345';
const config=join(temp,"services.json");
Object.assign(process.env,{ASSISTANT_DATA_DIR:temp,IVA_TTS_NET_CONFIG:config,TELEGRAM_ALLOWED_USER_IDS:owner,TELEGRAM_BOT_TOKEN:'99000:mock'});
writeFileSync(config,JSON.stringify({services:[{type:'openrouter',name:'mock'}]}));
globalThis.fetch=()=>{throw Error("no network")};
try {
  const root=process.cwd();
  const load=(path)=>import(pathToFileURL(resolve(root,path+'.ts')).href);
  registerHooks({resolve(s,c,next){
    try{return next(s,c)} catch(e) { if(s.endsWith('.js') && s.startsWith('.')) return next(s.slice(0,-3)+'.ts',c); throw e; }
  }});
  assert.equal(install(root,true),true);
  const {listPluginSkills}=await load("agent/lib/plugin-skills");
  const listing=await listPluginSkills(new URL("../",import.meta.url).pathname);
  assert.deepEqual(listing.diagnostics,[]);
  assert.ok(listing.skills.some(s=>s.name==="iva-tts-net"));
  const inbound=await load("agent/lib/telegram-inbound");
  const tg=await load("agent/channels/telegram");
  const tick=await load("agent/lib/helper-tick");
  assert.ok(tick.runHelperTick && tg && inbound);
  let literalCount=0;
  globalThis.ivaVoiceCommand=async()=>{literalCount++};
  const message={chat:{id:owner,type:"private"},from:{id:owner,isBot:false},text:"/voice me\nТест",messageId:"77",raw:{text:"/voice me\nТест"}};
  assert.equal(await inbound.runTelegramInbound(message,{}),null);
  assert.equal(literalCount,1);
  const s=await load("agent/lib/helper-store");
  const report=await load("agent/lib/helper-outcome");
  const chat={id:owner,threadId:null};
  await gate("Подтверждение новости 9de765cd10ab5ccfc4062345cb952eff");
  let sent=0;
  const api={...ports,async enqueue(o,save){
    await s.mutateHelpers(state=>{
      const r=s.insertRow(state,{...mission(o.id),goal:null,chat},Date.now());
      assert.ok(r.ok);
      save({id:r.row.id,created:r.row.createdAt});
      return {save:true,value:true};
    });
  },async render(){return {audio:Buffer.from("audio"),source:{serverId:"worker-B",serviceName:"Backup",provider:"silero",model:"Silero",voice:"kseniya.local"}}},async owner(){sent++;return {messageId:"523"}}};
  const r=await propose({owner,bot:'99000',threadId:null,message:"1"},{text:"Проверка",recipient:"me",background:true},true,{},api);
  assert.ok(r.queued);
  const now=Date.now();
  assert.ok(await s.claimHelper(r.job,{ownerStartedAt:now},now));
  assert.ok(await s.recordHelperSession(r.job,now,'session'));
  const user={principalType:"service",principalId:"iva-internal-client",authenticator:"iva-bearer",attributes:{iva_turn:"helper",iva_helper:r.job}};
  const ctx={session:{id:"session",turn:{id:"turn"},auth:{current:user,initiator:user}}};
  const {boundJob}=await import("../sh.iva/extension/lib/orders.ts");
  const {openLedger}=await import("../sh.iva/extension/lib/ledger.ts");
  const {dataDir}=await import("../sh.iva/extension/lib/voice.ts");
  const ledger=openLedger(dataDir());
  try { await boundJob(ledger,ctx,r.operation,api); } finally { ledger.close(); }
  assert.equal((await work(ctx,r.operation,api)).messageId,"523");
  assert.equal((await work(ctx,r.operation,api)).messageId,"523");
  assert.equal(sent,1);
  if (process.argv[2]) {
    const {default:loadExtension}=await import(pathToFileURL(resolve(process.argv[2])).href);
    const {status,speak}=loadExtension({}).tools;
    const guide=await status.execute({},ctx);
    assert.equal(guide.grant.code,"BOUND");
    const saved=await status.execute({operation:r.operation},ctx);
    assert.equal(saved.messageId,"523");
    assert.equal(saved.serverId,"worker-B");
    const custom=await s.addHelper({chat,task:"Подготовь голосовое",may:"Подготовь сводку"},Date.now());
    const started=Date.now();
    await s.claimHelper(custom.row.id,{ownerStartedAt:started},started);
    await s.recordHelperSession(custom.row.id,started,"new-session");
    const customUser={...user,attributes:{...user.attributes,iva_helper:custom.row.id}};
    const ordinary={session:{id:"new-session",turn:{id:"2"},auth:{current:customUser,initiator:customUser}}};
    const info=await status.execute({},ordinary);
    assert.ok(info.ok && info.code==="GUIDE" && info.grant.code==="HELPER_SCOPE" && info.deliveryChecked===false);
    assert.equal((await status.execute({operation:r.operation},ordinary)).code,"HELPER_SCOPE");
    assert.equal((await speak.execute({operation:r.operation},ordinary)).code,"HELPER_SCOPE");
    assert.equal(sent,1);
    console.log("Confirmed helper receipt and ordinary helper guide, with no cross-job lookup or delivery");
  }
  const summary=outcome(await s.getHelper(r.job));
  assert.match(summary,/доставлено.*523/);
  assert.ok(await s.finalizeHelper(r.job,{kind:"running",firedAt:now},{outcome:"done",model:null,steps:1,tokens:1,reason:null,summary},Date.now()));
  const key={sessionId:"chat",turnId:"1"};
  assert.match(await report.readHelperOutcome(r.job,chat,key),/523/);
  await report.finishHelperOutcomes(key,Date.now());
  assert.equal((await s.getHelper(r.job)).deliveredAt,null);
  assert.match(await report.readHelperOutcome(r.job,chat,key),/523/);
  report.noteHelperReply(key,summary);
  await report.finishHelperOutcomes(key,Date.now());
  assert.ok((await s.getHelper(r.job)).deliveredAt);
  assert.ok(!(await report.helperOutcomesMarkdown(chat)).includes(r.job));
  console.log("Host modules, helper lifecycle, single receipt and report acknowledgement passed");
} finally { rmSync(temp,{recursive:true,force:true}); }
