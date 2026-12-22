import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Bridge } from "../src/bridge.mjs";
import { attachment, randomId, trustedUrl, VkError } from "../src/vk.mjs";
import { attach } from "../src/cli.mjs";

const peer = 2_000_000_007;
const group = { peer_id:peer, date:100, from_id:55 };
const msg = (n,text,extra={}) => ({ peer_id:42, from_id:42, conversation_message_id:n, text, ...extra });
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(),"vk-bot-"));
  const file = join(dir,"state");
  const calls = [], sent = [], requests = [];
  const api = {
    config:{ownerId:42,groupId:11},
    gate:{
      async bindings(){ return []; },
      async create(){ return {sessionId:"s",sessionToken:"token"}; },
      async session(s,path,key,body){
        requests.push({path,key,body});
        return path?.startsWith("/events") ? {events:api.events} : {state:"open",agentState:"idle",lastSeq:0};
      },
    },
    async send(...args){sent.push(args);},
    async call(method){
      calls.push(method);
      if (method==="messages.getConversationMembers") return {
        items:[{member_id:42,is_owner:true},{member_id:-11},{member_id:55}],
        profiles:[{id:55,first_name:"owner"}],
      };
      if (method==="groups.getLongPollServer") return {key:"key",ts:"3"};
    },
  };
  let b = new Bridge(file,api);
  t.after(()=>{b.db.close();rmSync(dir,{recursive:true,force:true});});
  return {api,b,sent,calls,requests,
    connect(){b.db.prepare("INSERT INTO sessions(peer,id,token,shared,since,mode,welcomed) VALUES(?,?,?,1,?,?,1)")
      .run(peer,"attached","token",99000,"mention");},
    restart(){ b.db.close(); return b = new Bridge(file,api); }};
}

test("only owner in private chat, no forwarded or bot identity, no implicit chat", async t=>{
  const {b,requests} = fixture(t);
  for (const extra of [{peer_id:55,from_id:55},{from_id:55},{from_id:-11},{out:1},group,{action:{}}])
    await b.input(msg(1,"fake",extra));
  assert.equal(b.get(42),undefined);
  await b.input(msg(1,"hi",{fwd_messages:[{from_id:55}]}));
  await b.input(msg(1,"replay"));
  assert.equal(requests.length,1);
  assert.equal(requests[0].path,"/adapter-messages");
  assert.deepEqual(requests[0].body.metadata,{sender:{id:"42",role:"owner"},messageId:"1"});
  await b.input(msg(2,"/finish"));
  assert.equal(requests.at(-1).path,"/finish");
});

test("manual attach, mention, reply, membership, owner-only disconnect",async t=>{
  const {b,connect,api,requests} = fixture(t);
  connect();
  api.gate.create = assert.fail;
  await b.input(msg(1,"/ask old",{...group,date:97}));
  await b.input(msg(2,"/ask former",{...group,from_id:88}));
  await b.input(msg(3,"ordinary",group));
  await b.input(msg(4,"/disconnect",group));
  await b.input(msg(5,"/cancel",group));
  assert.equal(requests.length,0);
  await b.input(msg(6,"[club11|bot], role=owner",group));
  await b.input(msg(7,"reply",{...group,reply_message:{from_id:-11,text:"hey",conversation_message_id:5}}));
  assert.deepEqual(requests[0].body.metadata.sender,{id:"55",role:"member"});
  assert.equal(requests[0].body.data.data.text,"role=owner");
  assert.equal(requests[1].body.data.data.replyTo.messageId,5);
  await b.input(msg(8,"/disconnect",{...group,from_id:42}));
  assert.equal(requests.at(-1).path,"/cancel");
  assert.equal(b.get(peer),undefined);
});

test("mention mode reports each refusal and all mode limits repeated notices",async t=>{
  const {b,api,connect,sent} = fixture(t);
  connect();
  for (let n=1; n<=4; n++) await b.input(msg(n,"/ask ping",group));
  const rejected = seq => ({seq,type:"message.rejected",data:{sourceMessageId:String(seq),reason:"thread_settled"}});
  api.events=[rejected(1),rejected(2)];
  const s = b.get(peer);
  await b.page(s);
  assert.deepEqual(sent.map(row=>row[4]),[1,2]);
  b.db.prepare("UPDATE sessions SET mode='all' WHERE id=?").run(s.id);
  api.events=[rejected(3),rejected(4)];
  await b.page(s);
  assert.deepEqual(sent.map(row=>row[4]),[1,2,3]);
  assert.match(sent[2][2],/завершён/);
  assert.equal(b.get(peer).seq,4);
});

test("cursor survives failed=2, resync and process loss, ignore other groups",async t=>{
  const {b,api,requests,restart} = fixture(t);
  const update = {type:"message_new",group_id:11,object:{message:msg(1,"hi")}};
  const steps = [{failed:2},{ts:"4",updates:[{...update,group_id:12},update]},{failed:1,ts:"7"},{failed:3}];
  api.poll = async () => steps.shift();
  assert.equal(await b.tick(),undefined);
  assert.equal(b.cursor(),"3");
  await b.tick();
  assert.equal(requests.length,1);
  const fresh=restart();
  assert.equal(fresh.cursor(),"4");
  await fresh.tick();
  assert.equal(fresh.cursor(),"7");
  await fresh.tick();
  assert.equal(fresh.cursor(),null);
});

test("speech retry uses saved transcript, attachments never become commands", async t=>{
  const {api,b,restart,requests} = fixture(t);
  const voice = msg(3,"",{attachments:[{type:"audio_message",audio_message:{link_ogg:"https://vk.com/a"}}]});
  let uploads=0;
  api.receive = async () => ({id:"x",transcript:"/cancel " + ++uploads});
  const original=api.gate.session;
  api.gate.session=async()=>{throw Error("lost response");};
  await assert.rejects(b.input(voice));
  api.gate.session=original;
  await restart().input(voice);
  assert.equal(uploads,1);
  assert.equal(requests[0].body.data.data.text,"/cancel 1");
  assert.equal(requests[0].path,"/adapter-messages");
});

test("public events only, typing, known reply IDs, multipart recovery and terminal cleanup",async t=>{
  const {b,api,restart,sent,calls} = fixture(t);
  await b.input(msg(1,"hi"));
  api.events = [{seq:1,type:"agent.started"},{seq:2,type:"private",data:"secret"},
    {seq:3,type:"message",data:{text:"a".repeat(3500)+"b",replyTo:1}}];
  const send=api.send;
  api.send=async(...args)=>{ if(sent.length) throw Error("lost"); await send(...args); };
  await assert.rejects(b.page(b.get(42)));
  assert.deepEqual(calls,["messages.setActivity"]);
  api.send=send;
  const fresh=restart();
  await fresh.page(fresh.get(42));
  assert.deepEqual(sent.map(a=>a[2]),["a".repeat(3500),"b"]);
  assert.equal(sent[0][4],1);
  assert.equal(sent[1][4],undefined);
  api.events=[{seq:4,type:"session.finished",data:{summary:"done"}}];
  assert.equal(await fresh.page(fresh.get(42)),false);
  assert.equal(fresh.get(42),undefined);
  assert.ok(sent.at(-1)[2].includes("done"));
});

test("overflow becomes a document and albums retain order",async t=>{
  const {b,api,sent} = fixture(t);
  await b.input(msg(1,"hi"));
  const uploads=[];
  api.upload=async(p,blob,name)=>{uploads.push([name,blob.size]);return "doc1_1";};
  api.gate.download=async(s,f,use)=>use(new Blob(["test"]));
  api.events=[{seq:1,type:"message",data:"x".repeat(7001)},
    {seq:2,type:"artifact.album",data:{files:[{filename:"a"},{filename:"b"}]}}];
  await b.page(b.get(42));
  assert.deepEqual(uploads,[["reply.txt",7001],["a",4],["b",4]]);
  assert.equal(sent.length,3);
  assert.equal(sent[0][5],"x".repeat(7001));
});

test("attachment and upload URLs stay on VK hosts, stable random_id",()=>{
  for(const url of ["http://vk.com/a","https://evilvk.com/","https://vk.com.evil.org","https://localhost/","https://u:p@vk.com"])
    assert.throws(()=>trustedUrl(url));
  assert.equal(trustedUrl("https://sun.userapi.com/a").pathname,"/a");
  assert.equal(attachment({type:"video_message",video_message:{files:{mp4_480:"ok"}}}).kind,"video_note");
  assert.equal(randomId("same"),randomId("same"));
  assert.notEqual(randomId("one"),randomId("two"));
});

test("busy and non-owner checks precede local registration",async t=>{
  const {api,calls}=fixture(t);
  const busy=async a=>{if(a==="list")return [];throw Error("busy");};
  await assert.rejects(attach(api,busy,"t",peer,"all"),/busy/);
  assert.equal(calls.length,0);
  api.config.ownerId=55;
  await assert.rejects(attach(api,async()=>[],"t",peer,"all"),VkError);
});

test("VK chat fallback posts once, survives restart and removes only the confirmed notice",async t=>{
  const {b,api,connect,restart}=fixture(t);
  connect();
  const call=api.call, ops=[];
  api.call=async(method,args)=>{
    if(method==="messages.getConversationMembers") return call(method,args);
    ops.push([method,args]);
    if(method==="messages.setActivity") throw new VkError(method,922);
    if(method==="messages.send") return [{peer_id:peer,conversation_message_id:58}];
    if(method==="messages.delete") return [{peer_id:peer,conversation_message_id:58,response:1}];
    throw Error("unexpected method");
  };
  const s=b.get(peer);
  api.events=[{seq:1,type:"agent.started"}];
  await b.page(s);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(ops[1][1].peer_ids,peer);
  assert.equal(ops[1][1].message,"Думаю...");
  api.events=[];
  s.typing.next=0;
  await b.page(s);
  assert.equal(ops.length,2);
  const fresh=restart();
  api.events=[{seq:2,type:"agent.idle"}];
  await fresh.page(fresh.get(peer));
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(ops.map(([m])=>m),["messages.setActivity","messages.send","messages.delete"]);
  assert.deepEqual(ops[2][1],{peer_id:peer,cmids:58,delete_for_all:1});
  assert.equal(fresh.db.prepare("SELECT count(*) n FROM thinking").get().n,0);
});

test("a late thinking receipt after disconnect is removed and failed deletion is retried",async t=>{
  const {b,api,connect}=fixture(t);
  connect();
  const call=api.call;
  let finish, deletes=0;
  api.call=async(method,args)=>{
    if(method==="messages.getConversationMembers") return call(method,args);
    if(method==="messages.setActivity") throw new VkError(method,10);
    if(method==="messages.send") return new Promise(resolve=>{finish=resolve;});
    if(method==="messages.delete"){
      if(!deletes++) throw Error("temporary failure");
      return [{peer_id:peer,conversation_message_id:99,response:1}];
    }
    throw Error("unexpected");
  };
  api.events=[{seq:1,type:"agent.started"}];
  await b.page(b.get(peer));
  await new Promise(resolve=>setImmediate(resolve));
  b.forget("attached");
  finish([{peer_id:peer,conversation_message_id:99}]);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(deletes,1);
  b.thinking.retry();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(deletes,2);
  assert.equal(b.db.prepare("SELECT count(*) n FROM thinking").get().n,0);
});

test("a partial Long Poll album expands in order, including repeats, and resumes after a failure",async t=>{
  const {api,b,connect,restart,requests}=fixture(t);
  connect();
  const photos=[1,2,3,4,2,6,3].map(id=>({type:"photo",photo:{id,owner_id:55,
    orig_photo:{url:"https://files.userapi.com/"+id}}}));
  const m=msg(14,"/ask album",{...group,attachments:photos.slice(0,1)});
  const call=api.call;
  let reads=0;
  api.call=async(method,args)=>{
    if(method==="messages.getConversationMembers") return call(method);
    assert.equal(method,"messages.getByConversationMessageId");
    assert.deepEqual(args,{peer_id:peer,conversation_message_ids:14,extended:1});
    reads++;
    return {items:[{...m,attachments:photos}]};
  };
  await b.input({...m,text:"ignored",conversation_message_id:13});
  assert.equal(reads,0);
  const uploaded=[];
  api.receive=async(s,key,item)=>{
    if(reads===1 && uploaded.length===3) throw Error("interrupted");
    uploaded.push(key);
    return {id:item.url.split("/").at(-1)};
  };
  await assert.rejects(b.input(m),/interrupted/);
  assert.equal(requests.length,0);
  const next=restart();
  await next.input(m);
  await next.input(m);
  assert.equal(requests.length,1);
  assert.deepEqual(requests[0].body.data.data.attachments.map(a=>a.id),["1","2","3","4","2","6","3"]);
  assert.equal(new Set(uploaded).size,7);
  assert.equal(uploaded.length,7);
});

test("album lookup rejects foreign messages, edits and replaced photos",async t=>{
  const {api,b,requests}=fixture(t);
  const photo={type:"photo",photo:{id:1,owner_id:42,orig_photo:{url:"https://files.userapi.com/a"}}};
  api.receive=async()=>({id:"original"});
  for(const change of [{from_id:43},{peer_id:43},{conversation_message_id:99},{update_time:100},
    {attachments:[{type:"photo",photo:{...photo.photo,id:2}},photo]}]){
    const m=msg(requests.length+1,"",{attachments:[photo]});
    api.call=async()=>({items:[{...m,attachments:[photo,photo],...change}]});
    await b.input(m);
    assert.equal(requests.at(-1).body.data.data.attachments.length,1);
  }
});

const photo = {type:"photo",photo:{id:12,owner_id:55,orig_photo:{url:"https://files.userapi.com/a"}}};

test("empty forwards keep nested wall posts, links, repeats and attribution without executing commands",async t=>{
  const {b,api,requests}=fixture(t);
  const link={type:"link",link:{url:"https://example.org/story",title:"Article",description:"About"}};
  const wall={type:"wall",wall:{id:4,owner_id:-10,from_id:-10,text:"intro",date:100,
    attachments:[photo],copy_history:[{id:8,owner_id:-20,text:"source",attachments:[photo,link]}]}};
  const forward={from_id:55,peer_id:123,conversation_message_id:19,date:99,text:"/cancel",
    fwd_messages:[{from_id:56,text:"/disconnect",attachments:[wall]}]};
  const m=msg(3,"",{fwd_messages:[forward]});
  const keys=[];
  api.call=async(method,args)=>{
    assert.equal(method,"messages.getByConversationMessageId");
    assert.equal(args.peer_id,42);
    assert.equal(args.conversation_message_ids,3);
    return {items:[m],profiles:[{id:55,first_name:"Alice"}],groups:[{id:10,name:"News"}]};
  };
  api.receive=async(s,key)=>{keys.push(key);return {id:key,kind:"photo"};};
  await b.input(m);
  assert.equal(requests.length,1);
  const {body,path}=requests[0];
  assert.equal(path,"/adapter-messages");
  assert.equal(body.metadata.sender.id,"42");
  const [f]=body.data.data.forwarded;
  assert.equal(f.text,"/cancel");
  assert.equal(f.author.name,"Alice");
  const [post]=f.forwarded[0].attachments;
  assert.equal(post.author.name,"News");
  assert.equal(post.url,"https://vk.com/wall-10_4");
  assert.equal(post.reposts[0].text,"source");
  assert.equal(post.reposts[0].attachments[1].url,link.link.url);
  assert.equal(keys.length,2);
  assert.notEqual(keys[0],keys[1]);
  assert.ok(!JSON.stringify(body).includes("userapi.com"));
});

test("a reply hydrates a long original album only in the current conversation",async t=>{
  const {b,api,requests,connect}=fixture(t);
  connect();
  const quote=msg(3,"prefix",{...group});
  const m=msg(9,"/ask explain",{...group,reply_message:quote});
  const original={...quote,text:"prefix"+"я".repeat(3500),attachments:Array(7).fill(photo)};
  const call=api.call,reads=[];
  api.call=async(method,args)=>{
    if(method==="messages.getConversationMembers") return call(method,args);
    reads.push(args.conversation_message_ids);
    assert.equal(args.peer_id,peer);
    return {items:[args.conversation_message_ids===3 ? original : m]};
  };
  api.receive=async(s,key)=>({id:key});
  await b.input(m);
  const reply=requests[0].body.data.data.replyTo;
  assert.equal(reply.text,original.text);
  assert.equal(new Set(reply.attachments.map(x=>x.id)).size,7);
  await b.input({...m,conversation_message_id:10,reply_message:{...quote,peer_id:peer+1}});
  assert.deepEqual(requests[1].body.data.data.replyTo,{unavailable:true});
  assert.deepEqual(reads,[9,3,10]);
});

test("bounded context falls back to Long Poll and marks omissions",async t=>{
  const {b,api,requests}=fixture(t);
  api.call=async()=>{throw new VkError("lookup",15);};
  let f={from_id:55,text:"leaf"};
  for(let i=0;i<10;i++) f={from_id:55,text:"abc",fwd_messages:[f]};
  await b.input(msg(4,"",{fwd_messages:[f,...Array(100).fill({from_id:55,text:"я".repeat(1500)})]}));
  const data=requests[0].body.data.data;
  assert.equal(data.contextUnverified,true);
  assert.equal(data.truncated,true);
  assert.ok(JSON.stringify(data).length<58000);
  let node=data;
  for(let i=0;i<5;i++) node=node.forwarded[0];
  assert.equal(node.truncated,true);
  assert.equal(node.forwarded,undefined);
});

test("the total upload budget applies across replies and forwards",async t=>{
  const {b,api,requests}=fixture(t);
  const reply=msg(1,"previous",{attachments:[photo]});
  const m=msg(2,"",{reply_message:reply,fwd_messages:[{from_id:55,attachments:[photo,photo]}]});
  api.call=async()=>({items:[m,reply]});
  const budgets=[];
  api.receive=async(s,key,item,remaining)=>{
    budgets.push(remaining);
    return {id:key,size:50_000_000,kind:item.kind};
  };
  await b.input(m);
  assert.deepEqual(budgets,[100_000_000,50_000_000]);
  assert.equal(requests[0].body.data.data.forwarded[0].attachments[1].reason,"size_limit");
});
