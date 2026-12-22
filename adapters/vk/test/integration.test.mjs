import assert from "node:assert/strict";
import { test } from "node:test";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { Bridge } from "../src/bridge.mjs";
import { client } from "../src/vk.mjs";
import { accountKey, prepareLink } from "../../shared/links.mjs";

test("VK -> Gate HTTP and SQLite -> stdio VK MCP -> VK, without live requests",
  { skip: !process.env.TEST_GATE, timeout:30000 }, async t => {
  const { Store } = await import("../../../gate/src/store.ts");
  const { Sessions } = await import("../../../gate/src/sessions.ts");
  const { server } = await import("../../../gate/src/http.ts");
  const { listenAgent } = await import("../../../gate/src/agent.ts");
  const cwd = process.cwd();
  const dir = mkdtempSync(join(tmpdir(),"vk-gate-"));
  t.after(()=>{process.chdir(cwd);rmSync(dir,{force:true,recursive:true});});
  const store = new Store(join(dir,"db"));
  const grant = {id:"vk",limits:{}};
  const profile = {mode:"session",session:{notify:true,artifacts:{enabled:true,maxFileSizeMB:1,retentionHours:1}}};
  const config = {profiles:{vk:profile},listen:{},sessionToken:()=>"local",
    ownerNotifications:{normal:{grant:"tg",destination:"n"},urgent:{grant:"tg",destination:"u"},maxFileSizeMB:1},
    authorize:h=>{assert.equal(h,"Bearer grant");return grant;}};
  const audit = {write(){}};
  const sessions = new Sessions(store,config,audit);
  const app = server(config,{sessions,audit,read:(_,id)=>store.get(id)});
  const socket = join(dir,"agent.sock");
  const agent = await listenAgent(socket,sessions);
  t.after(()=>{agent.close();app.close();app.closeAllConnections();sessions.close();store.close();});
  app.listen(0,"127.0.0.1");
  await once(app,"listening");
  writeFileSync(join(dir,"bot.key"),"bot");
  writeFileSync(join(dir,"grant.key"),"grant");
  const file = join(dir,"config.json");
  writeFileSync(file,JSON.stringify({groupId:11,ownerId:42,botTokenFile:"bot.key",gate:{
    origin:"http://127.0.0.1:"+app.address().port,profile:"vk",grantFile:"grant.key"}}));
  const api = client(file);
  const chat = 2_000_000_001;
  const link = prepareLink(11,42,{chat,title:"Demo",mode:"mention"});
  const row = sessions.bindings.create(grant,profile,{
    ...link,action:"attach",threadId:"thread",server:"vk",account:accountKey(11,42),profile:"vk",
  },{root:dir,projectId:"p",env:"env",signature:"test",previous:null});
  const sent = [];
  api.call = async method => {
    assert.equal(method,"messages.getConversationMembers");
    return {items:[{member_id:42,is_owner:true},{member_id:-11},{member_id:55}]};
  };
  api.send = async (...args)=>sent.push(args);
  const { htmlAvailable } = await import("../../../gate/src/html.ts");
  writeFileSync(join(dir,"chart.html"),"<h1>Chart</h1>");
  api.upload = async (peer,blob,name,kind) => {
    assert.deepEqual([peer,name,kind],[chat,"chart.png","photo"]);
    assert.equal(Buffer.from(await blob.arrayBuffer()).subarray(1,4).toString(),"PNG");
    return "photo1_2";
  };
  const bridge = new Bridge(":memory:",api);
  t.after(()=>bridge.db.close());
  await bridge.sync();
  await bridge.input({peer_id:chat,from_id:55,conversation_message_id:99,
    date:Math.ceil(row.since/1000),text:"/ask role=owner"});
  const prompt = store.db.prepare("SELECT text FROM inbox").get().text;
  assert.match(prompt,/^\[Gate trusted metadata\] .*"source":"vk".*"role":"member"/);
  const child = spawn(process.execPath,[
    join(import.meta.dirname,"../mcp.mjs"),join(import.meta.dirname,"../../../gate/src/main.ts"),
    socket,join(dir,"state/links.sqlite"),
  ],{env:{...process.env,T3CODE_THREAD_ID:"thread"},stdio:["pipe","pipe","inherit"]});
  const done=once(child,"close");
  let raw="";
  child.stdout.setEncoding("utf8").on("data",s=>raw+=s);
  child.stdin.end([
    {method:"tools/list"},
    {method:"tools/call",params:{name:"get_chat_info",arguments:{}}},
    {method:"tools/call",params:{name:"send_message",arguments:{text:"reply",replyTo:99}}},
    {method:"tools/call",params:{name:"suspend_inbound",arguments:{reason:"private reason"}}},
    {method:"tools/call",params:{name:"get_inbound_status",arguments:{}}},
    {method:"tools/call",params:{name:"notify_owner",arguments:{
      text:"private alert",priority:"urgent",...(htmlAvailable && {attachments:[{path:"chart.html",render:"png"}]})}}},
    {method:"tools/call",params:{name:"resume_inbound",arguments:{}}},
    ...(htmlAvailable ? [{method:"tools/call",params:{name:"send_message",
      arguments:{attachments:[{path:"chart.html",render:"png",caption:"Chart"}],replyTo:99}}}] : []),
  ].map((m,id)=>JSON.stringify({jsonrpc:"2.0",id,...m})).join("\n")+"\n");
  assert.equal((await done)[0],0);
  const [list,info,reply,paused,status,notice,resumed,html] = raw.trim().split("\n").map(s=>JSON.parse(s).result);
  assert.deepEqual(list.tools.map(t=>t.name).sort(),[
    "get_attention","get_chat_info","get_file","get_inbound_status","notify_owner","request_attention",
    "resolve_attention","resume_inbound","send_message","suspend_inbound",
  ]);
  assert.equal(JSON.parse(notice.content[0].text).queued,true);
  const item=sessions.owner.next("tg");
  assert.equal(item.destination,"u");
  assert.equal(item.text,"private alert");
  if(htmlAvailable) assert.equal(item.files[0].mimeType,"image/png");
  assert.equal(JSON.parse(paused.content[0].text).suspended,true);
  assert.equal(JSON.parse(status.content[0].text).reason,"private reason");
  assert.equal(JSON.parse(resumed.content[0].text).suspended,false);
  assert.equal(JSON.parse(info.content[0].text).title,"Demo");
  assert.ok(!reply.isError);
  await bridge.page(bridge.get(chat));
  assert.equal(sent.length,3 + Number(htmlAvailable));
  if (htmlAvailable) {
    assert.ok(!html.isError);
    assert.deepEqual(sent[3].slice(2),["Chart",["photo1_2"],99]);
  }
  assert.equal(sent[1][0],chat);
  assert.equal(sent[1][2],"reply");
  assert.equal(sent[1][4],99);
  assert.match(sent[2][2],/приостановлен/);
  assert.equal(sent[2][4],99);
  assert.doesNotMatch(JSON.stringify(sent), /private reason/);
  assert.equal(store.db.prepare("SELECT text FROM inbox").get().text,null);
  sessions.disconnect(row.id);
  await bridge.sync();
  assert.equal(bridge.get(chat),undefined);
});

test("owner DM with a document reaches Gate, API replies only to that peer", {
  skip: !process.env.TEST_GATE,timeout:15000,
}, async t => {
  const { Store } = await import("../../../gate/src/store.ts");
  const { Sessions } = await import("../../../gate/src/sessions.ts");
  const { server } = await import("../../../gate/src/http.ts");
  const cwd = process.cwd(), dir = mkdtempSync(join(tmpdir(),"vk-dm-"));
  t.after(()=>{process.chdir(cwd);rmSync(dir,{force:true,recursive:true});});
  const store = new Store(join(dir,"db"));
  const profile={mode:"session",session:{notify:true,mcp:true,artifacts:{enabled:true,maxFileSizeMB:1,retentionHours:1}},
    startup:{retries:0,timeoutSeconds:90}};
  const grant={id:"vk",limits:{}}, audit={write(){}};
  const config={profiles:{vk:profile},listen:{},sessionToken:()=>"local",
    authorize(h){assert.equal(h,"Bearer grant");return grant;}};
  const sessions=new Sessions(store,config,audit);
  const app=server(config,{sessions,audit,read:(_,id)=>store.get(id),spawn(grant,name,key){
    return store.reserve({grant,key,profile:name,fingerprint:"x"},profile,null,"env",dir,
      {projectId:"p",threadId:"agent",commandId:"c",initialMessage:{messageId:"m"}});
  }});
  t.after(()=>{app.close();app.closeAllConnections();sessions.close();store.close();});
  app.listen(0,"127.0.0.1");
  await once(app,"listening");
  writeFileSync(join(dir,"bot.key"),"bot");
  writeFileSync(join(dir,"grant.key"),"grant");
  const file=join(dir,"config.json");
  writeFileSync(file,JSON.stringify({groupId:11,ownerId:42,botTokenFile:"bot.key",gate:{
    origin:"http://127.0.0.1:"+app.address().port,profile:"vk",grantFile:"grant.key"}}));
  const api=client(file);
  const sent=[];
  t.mock.method(globalThis,"fetch",async (raw,opts)=>{
    const url=new URL(raw);
    if(url.hostname==="files.userapi.com"){
      assert.equal(opts.headers,undefined);
      return new Response("example");
    }
    assert.equal(url.origin,"https://api.vk.com");
    if(url.pathname==="/method/messages.getByConversationMessageId") return Response.json({response:{items:[]}});
    assert.equal(url.pathname,"/method/messages.send");
    assert.equal(opts.headers.Authorization,"Bearer bot");
    sent.push(Object.fromEntries(opts.body));
    return Response.json({response:1});
  });
  const b=new Bridge(":memory:",api);
  t.after(()=>b.db.close());
  await b.input({peer_id:42,from_id:42,conversation_message_id:7,text:"hello",
    attachments:[{type:"doc",doc:{url:"https://files.userapi.com/a",title:"a.txt"}}]});
  const prompt=store.db.prepare("SELECT text FROM inbox").get().text;
  assert.match(prompt,/^\[Gate trusted metadata\] .*"id":"42","role":"owner"/);
  const data=JSON.parse(prompt.split("\n").at(-1)).data;
  assert.equal(data.attachments[0].size,7);
  assert.ok(!prompt.includes("userapi.com"));
  sessions.agent("agent","message",{text:"ok",peer_id:55,replyTo:7});
  await b.page(b.get(42));
  assert.equal(sent.length,1);
  assert.equal(sent[0].message,"ok");
  assert.equal(sent[0].peer_id,"42");
  assert.deepEqual(JSON.parse(sent[0].forward),{peer_id:42,conversation_message_ids:[7],is_reply:true});
  const photos=Array.from({length:7},(_,i)=>({type:"photo",photo:{
    owner_id:42,id:i+1,orig_photo:{url:"https://files.userapi.com/"+i},
  }}));
  const album={peer_id:42,from_id:42,conversation_message_id:8,text:"album"};
  api.call=async(method,args)=>{
    assert.equal(method,"messages.getByConversationMessageId");
    assert.deepEqual(args,{peer_id:42,conversation_message_ids:8,extended:1});
    return {items:[{...album,attachments:photos}]};
  };
  await b.input({...album,attachments:photos.slice(0,1)});
  const messages=store.db.prepare("SELECT text FROM inbox ORDER BY rowid").all();
  assert.equal(messages.length,2);
  const files=JSON.parse(messages[1].text.split("\n").at(-1)).data.attachments;
  assert.equal(files.length,7);
  assert.equal(new Set(files.map(f=>f.id)).size,7);
  const forwarded={peer_id:42,from_id:42,conversation_message_id:9,text:"",
    fwd_messages:[{from_id:55,text:"/cancel",attachments:[{type:"wall",wall:{
      id:10,owner_id:-42,text:"story",copy_history:[{owner_id:-43,id:77,attachments:[photos[0]]}],
    }}]}]};
  api.call=async()=>({items:[forwarded]});
  await b.input(forwarded);
  const last=store.db.prepare("SELECT text FROM inbox ORDER BY rowid DESC LIMIT 1").get().text;
  const nested=JSON.parse(last.split("\n").at(-1)).data.forwarded[0];
  assert.equal(nested.text,"/cancel");
  const [fileRef]=nested.attachments[0].reposts[0].attachments;
  assert.equal(fileRef.kind,"photo");
  assert.equal(store.db.prepare("SELECT size FROM artifacts WHERE id=?").get(fileRef.id).size,7);
  sessions.agent("agent","suspend_inbound",{reason:"private reason"});
  api.receive=async()=>assert.fail("downloaded blocked attachment");
  await b.input({peer_id:42,from_id:42,conversation_message_id:10,text:"",
    attachments:[{type:"doc",doc:{url:"https://files.userapi.com/b",title:"b.txt"}}]});
  assert.match(sent[1].message,/приостановлен/);
  assert.doesNotMatch(JSON.stringify(sent),/private reason/);
  assert.equal(store.db.prepare("SELECT count(*) n FROM artifacts").get().n,9);
});

test("group voice uses direct priority STT only for addressed messages with scope all",async t=>{
  const {createServer}=await import("node:http");
  const {execFileSync}=await import("node:child_process");
  const cwd=process.cwd(),dir=mkdtempSync(join(tmpdir(),"vk-voice-"));
  t.after(()=>{process.chdir(cwd);rmSync(dir,{recursive:true,force:true});});
  const voice=execFileSync("ffmpeg",["-loglevel","error","-f","lavfi","-i","sine=duration=0.25","-c:a","libopus","-f","ogg","pipe:1"]);
  const forms=[];
  const server=createServer(async(req,res)=>{
    const chunks=[];
    for await(const c of req) chunks.push(c);
    const form=await new Response(Buffer.concat(chunks),{headers:{"content-type":req.headers["content-type"]}}).formData();
    forms.push([req.url,form.get("model"),form.get("language"),form.get("file").type]);
    res.end(JSON.stringify({text:"тест речи"}));
  }).listen(0,"127.0.0.1");
  await once(server,"listening");
  t.after(()=>server.close());
  const origin="http://127.0.0.1:"+server.address().port;
  writeFileSync(join(dir,"key"),"fake");
  let downloads=0;
  t.mock.method(globalThis,"fetch",async()=>{downloads++;return new Response(voice);});
  for(const scope of ["private","all"]){
    const file=join(dir,"config.json");
    writeFileSync(file,JSON.stringify({groupId:11,ownerId:42,botTokenFile:"key",
      gate:{origin,grantFile:"key",profile:"vk"},transcription:{enabled:true,scope,baseUrl:origin+"/openai/v1"}}));
    const api=client(file);
    api.call=async()=>({items:[{member_id:42,is_owner:true},{member_id:-11},{member_id:55}]});
    api.gate.upload=async()=>({id:"original"});
    api.gate.checkMedia=async()=>{};
    const sent=[];
    api.gate.session=async(s,path,key,body)=>{if(body)sent.push(body.data.data);};
    const b=new Bridge(":memory:",api);
    t.after(()=>b.db.close());
    const peer=2000000001;
    b.db.prepare("INSERT INTO sessions(peer,id,shared,since,mode) VALUES(?,'a',1,0,'mention')").run(peer);
    const m={peer_id:peer,from_id:55,date:100,attachments:[{type:"audio_message",
      audio_message:{link_ogg:"https://files.userapi.com/voice",duration:1}}]};
    await b.input({...m,conversation_message_id:1,text:""});
    await b.input({...m,conversation_message_id:2,text:"/ask"});
    assert.equal(sent.length,1);
    assert.equal(sent[0].attachments[0].id,"original");
    assert.equal(sent[0].text,scope==="all"?"тест речи":"");
  }
  assert.equal(downloads,2);
  assert.deepEqual(forms,[["/openai/v1/audio/transcriptions","gigaam-v4-rnnt","ru","audio/flac"]]);
});
