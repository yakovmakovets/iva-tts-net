import assert from "node:assert/strict";
import {test,after} from "node:test";
import {mkdtempSync,writeFileSync,rmSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {tag} from "../host/iva.mjs";
import {eligible,restrict} from "../sh.iva/extension/lib/policy.ts";
import {ownerTurn,mission} from "../sh.iva/extension/lib/authority.ts";
import {openLedger} from "../sh.iva/extension/lib/ledger.ts";
import {dataDir} from "../sh.iva/extension/lib/voice.ts";
import {approve,command,propose,work,outcome} from "../sh.iva/extension/lib/orders.ts";
const dir=mkdtempSync(join(tmpdir(),"iva-voice-test-"));
const config=join(dir,"services.json");
after(()=>rmSync(dir,{recursive:true,force:true}));
Object.assign(process.env,{ASSISTANT_DATA_DIR:dir,IVA_TTS_NET_CONFIG:config,TELEGRAM_ALLOWED_USER_IDS:"11",TELEGRAM_BOT_TOKEN:"99:test"});
const routes=[{name:"K",type:"silero",url:"https://mock.test",login:"test",tokenFile:"test",cost:"free",access:"private",scope:"internal"},{name:"B",type:"openrouter"}];
writeFileSync(config,JSON.stringify({services:routes}));
let seq=100;
const origin=()=>({owner:"11",bot:"99",message:String(++seq),threadId:null});
const text="Тестовая запись";
function rig(){
  let rendered=0;
  const sent:string[]=[],notes:string[]=[];
  let prompt="",row:any;
  const api={
    async gate(){},async notify(o,t,k){ assert.equal(o.owner,"11"); notes.push(t); prompt=String(++seq);return prompt;},
    async rpc(bytes,id){
      if(!id){
        const q=JSON.parse(bytes.toString()).query;
        const peer={"Контакт":"22","@other":"33","Группа":"-44","55":"55"}[q];
        return peer ? {peer,account:"11",name:q,username:q==="@other"?"other":""} : {error:"ambiguous"};
      }
      const db=openLedger(dataDir());
      try{
        const ticket=db.db.prepare("SELECT * FROM tickets WHERE id=?").get(id);
        sent.push(ticket.peer+":"+ticket.kind);
        return {messageId:String(++seq)};
      }finally{db.close()}
    },
    async render(){rendered++;return {audio:Buffer.from("OggS"),source:{serverId:"worker-B",serviceName:"Backup",provider:"silero",model:"Silero",voice:"kseniya.local"}};},
    async owner(chat){sent.push(chat.id+":bot");return {messageId:String(++seq)};},
    async enqueue(o,save){
      const job={id:"h-aabbcc",created:Date.now()};
      row={...mission(o.id),id:job.id,createdAt:job.created,chat:{id:o.owner,threadId:null},goal:null,status:"pending",
        stop:null,outcome:null,finishedAt:null,deliveredAt:null,run:{sessionId:"s",deadlineAtMs:Date.now()+100000}};
      save(job);
    },
    async rowFor(){return row},
  };
  const user={principalType:"service",principalId:"iva-internal-client",authenticator:"iva-bearer",attributes:{iva_turn:"helper",iva_helper:"h-aabbcc"}};
  return {api,sent,notes,rendered:()=>rendered,row:()=>row,ctx:{session:{id:"s",turn:{id:"t"},auth:{current:user,initiator:user}}},
    query:(id,action="l")=>({data:"iva_tts_net:"+action+":"+id,from:{id:"11",isBot:false},message:{chat:{id:"11",type:"private"},from:{id:"99",isBot:true},messageId:prompt}})};
}
test("routing is unrestricted by default, cost, access and provider are independent",()=>{
  function names(t){
    const a=tag({attributes:{}},{text:t,raw:{}}).attributes;
    return routes.filter(r=>eligible(r,restrict({},a))).map(r=>r.name);
  }
  assert.deepEqual(names("Озвучь"),["K","B"]);
  assert.deepEqual(names("Озвучь на приватном сервере"),["K"]);
  assert.deepEqual(names("Озвучь через публичный в интернете сервер"),["B"]);
  assert.deepEqual(names("Используй бесплатный внешний сервис озвучки"),[]);
  assert.deepEqual(names("Платный сервис"),["B"]);
  assert.equal(eligible({...routes[0],scope:"external"},{access:"private",scope:"external"}),true);
  assert.throws(()=>restrict({access:"public"},{voice_access:"private"}));
  assert.throws(()=>restrict({cost:"invalid"},{}));
});
test("private owner /voice verbatim, forwarded and wrong turns refused",async()=>{
  const r=rig(), t="/voice me\n"+text;
  const m={from:{id:"11",isBot:false},chat:{id:"11",type:"private"},messageId:String(++seq),text:t,raw:{text:t}};
  await command({...m,raw:{text:t,forward_origin:{}}},r.api);
  await command({...m,from:{id:"15"}},r.api);
  assert.equal(r.rendered(),0);
  assert.throws(()=>ownerTurn(r.ctx));
  await Promise.all([command(m,r.api),command(m,r.api)]);
  await command(m,r.api);
  assert.deepEqual(r.sent,["11:bot"]);
  assert.equal(r.rendered(),1);
  await command({...m,messageId:String(++seq)},r.api);
  assert.deepEqual(r.sent,["11:bot","11:bot"]);
  assert.equal(r.rendered(),2);
});
test("resolved contact, non-contact and existing dialog each require correct owner, prompt and operation",async()=>{
  for(const [recipient,peer] of [["Контакт","22"],["@other","33"],["Группа","-44"]]){
    const r=rig(),o=origin();
    const p=await propose(o,{recipient,text,intro:"Представление"},false,{},r.api);
    assert.ok(p.pending);
    const again=await propose(o,{recipient,text,intro:"Представление"},false,{},r.api);
    assert.equal(again.code,"PENDING");
    assert.ok(again.replayed);
    assert.equal(again.status,"ожидает подтверждения");
    const q=r.query(p.operation);
    for(const forged of [{...q,from:{id:"22"}},{...q,message:{...q.message,messageId:"5"}},r.query("0".repeat(32))])
      assert.equal((await approve(forged,r.api)).ok,false);
    assert.equal(r.rendered(),0);
    await Promise.all([approve(q,r.api),approve(q,r.api)]);
    const receipt=await propose(o,{recipient,text,intro:"Представление"},false,{},r.api);
    assert.ok(receipt.ok && receipt.messageId && receipt.intro.messageId);
    assert.deepEqual(r.sent,[peer+":intro",peer+":voice"]);
    assert.equal(r.rendered(),1);
    assert.equal(r.notes.length,1);
  }
});
test("ambiguity, cancellation, unmatched policy: no rendering",async()=>{
  const r=rig();
  for (const draft of [{recipient:"Тёзки",text},{recipient:"me",text,scope:"internal",access:"public"},{recipient:"me",text:"a".repeat(8001)}])
    assert.equal((await propose(origin(),draft,false,{},r.api)).ok,false);
  const p=await propose(origin(),{recipient:"me",text},false,{},r.api);
  assert.ok((await approve(r.query(p.operation,"x"),r.api)).cancelled);
  assert.equal((await approve(r.query(p.operation),r.api)).ok,false);
  assert.equal(r.rendered(),0);
});
test("helper checks bound identity, session, subject, task, may, stop, deadline and repeat after re-open",async()=>{
  const r=rig();
  const p=await propose(origin(),{recipient:"55",text,background:true},true,{},r.api);
  const id=p.operation;
  const job=r.row();
  for(const patch of [null,{may:""},{may:undefined},{may:"send"},{task:"send elsewhere"},{chat:{id:"44"}},{stop:"closed"},{status:"finished"},{id:"h-ffffff"},{createdAt:0},{run:{...job.run,sessionId:"x"}},{run:{...job.run,deadlineAtMs:3}}])
    await assert.rejects(work(r.ctx,id,{...r.api,rowFor:async()=>patch?{...job,...patch}:null}));
  await assert.rejects(work({},id,r.api));
  assert.equal((await work(r.ctx,"a".repeat(32),r.api)).ok,false);
  assert.equal(r.rendered(),0);
  await Promise.all([work(r.ctx,id,r.api),work(r.ctx,id,r.api)]);
  const saved=await work(r.ctx,id,r.api);
  assert.ok(saved.messageId && saved.replayed && saved.code==="SENT");
  assert.equal(saved.serverId,"worker-B");
  assert.match(outcome(job),/worker-B/);
  assert.deepEqual(r.sent,["55:voice"]);
  assert.match(outcome(job),/доставлено.*Telegram ID/);
  assert.ok(!outcome(job).includes(text));
  assert.equal(r.rendered(),1);
});
test("cancel during synthesis, synthesis error, rejection, invalid success and lost reply",async()=>{
  for (const mode of ["cancel","tts","reject","fallback","timeout"]){
    const r=rig(),o=origin(),draft={recipient:"me",text,background:true};
    const p=await propose(o,draft,true,{},r.api);
    let count=0;
    const api={...r.api,async render(){
      if(mode==="cancel")r.row().stop="closed";
      if(mode==="tts")throw Error("test");
      return {audio:Buffer.from("OggS"),source:{serverId:"worker-B",serviceName:"Backup",provider:"silero",model:"Silero",voice:"kseniya.local"}};
    },async owner(){
      count++;
      if(mode==="timeout")throw Error("lost");
      return mode==="reject"?"rejected":{ok:true,unavailable:true};
    }};
    const result=await work(r.ctx,p.operation,api);
    assert.equal(result.code,({cancel:"JOB_STOPPED",tts:"SYNTHESIS",reject:"REJECTED",fallback:"UNCONFIRMED",timeout:"UNCONFIRMED"})[mode]);
    assert.ok(result.error && result.next && result.stage);
    const unknown=["timeout","fallback"].includes(mode);
    assert.equal(result.status,unknown?"результат неизвестен":"не доставлено");
    if(mode!=="cancel") assert.equal((await work(r.ctx,p.operation,api)).status,result.status);
    assert.equal(count,["cancel","tts"].includes(mode)?0:1);
  }
});
test("unconfirmed intro receipt stops the voice",async()=>{
  const r=rig(),rpc=r.api.rpc;
  r.api.rpc=async(b,id)=>id?{error:"unknown"}:rpc(b,id);
  const p=await propose(origin(),{recipient:"Контакт",text,intro:"Секретарь"},false,{},r.api);
  const result=await approve(r.query(p.operation),r.api);
  assert.equal(result.status,"не доставлено");
  assert.equal(result.code,"INTRO");
  assert.equal(result.intro.code,"UNCONFIRMED");
  assert.equal(result.intro.status,"результат неизвестен");
  assert.equal(r.sent.length,0);
});
