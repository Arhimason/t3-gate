import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { share } from "../src/cli.mjs";
import { Bridge } from "../src/bridge.mjs";
import { ApiError } from "../src/errors.mjs";
import { verifyGroup } from "../src/groups.mjs";

const bot = { id: 11, username: "our_bot" };
const chat = { id: -100123, type: "supergroup", title: "Private" };
const group = { id: "shared", token: "session", since: 5000, chat: chat.id, mode: "all" };
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "groups-"));
  const file = join(dir, "bot.sqlite");
  const sent = [], requests = [];
  const api = {
    owner: 42, list: [{...group}], info: chat,
    groups: async () => structuredClone(api.list),
    setMode(route, mode) { api.list[0].mode = mode; },
    async telegram(method, params) {
      if (method === "getMe") return {...bot,can_join_groups:true};
      if (method === "getWebhookInfo") return {};
      if (method === "getChat") return api.info;
      if (method === "getChatMember") return {
        status: params.user_id === 42 ? "creator" : params.user_id === bot.id ? "administrator" :
          params.user_id === 77 ? "left" : "member", can_pin_messages: true,
      };
      sent.push({method,...params});
      return {message_id: 12};
    },
    async session(s,path,key,data) {
      requests.push({id:s.id,path,key,data});
      if (path === "/cancel") api.list = [];
      return { state:"open", agentState:"idle" };
    },
    async receive(s, key, item) { return { id:item.file_id, filename:"a.jpg" }; },
  };
  const open = () => new Bridge(file, [], api, bot);
  let b = open();
  t.after(() => { b.db.close(); rmSync(dir, {recursive:true,force:true}); });
  const next = async () => { b.db.close(); b = open(); await b.syncGroups(); return b; };
  const send = (id,text,author = 55,extra = {}) => b.consume({update_id:id,
    message: {date:6,chat,from:{id:author,first_name:"A",last_name:"B"},text,message_id:id,...extra}});
  return {api,b,next,sent,requests,send};
}

test("rejections reply only to known group messages, throttle all mode and keep the cursor", async t => {
  const { api,b,send,sent,next } = fixture(t);
  await b.syncGroups();
  await send(1, "one");
  await send(2, "two");
  sent.length = 0;
  const refused = (seq, reason, sourceMessageId) => ({ seq, type: "message.rejected",
    data: { reason, sourceMessageId, retryable: false, text: "private reason" } });
  api.session = async () => ({ events: [refused(1,"inbound_suspended","1"),refused(2,"inbound_suspended","2"),
    refused(3,"thread_archived","777"),{seq:4,type:"message.dispatched"},refused(5,"thread_archived","2")] });
  await b.page(b.active()[0]);
  assert.deepEqual(sent.map(m => m.reply_parameters?.message_id), [1,undefined,2]);
  assert.match(sent[0].text, /приостановлен/);
  assert.match(sent[1].text, /архив/);
  assert.doesNotMatch(JSON.stringify(sent), /private reason/);
  const fresh = await next();
  const s = fresh.active()[0];
  assert.equal(s.seq, 5);
  await fresh.page(s);
  assert.equal(sent.length, 3);
});

test("group members, owner commands, mention/reply and restart never spawn or finish a thread", async t => {
  const {api,b,next,sent,requests,send} = fixture(t);
  await b.syncGroups();
  assert.deepEqual(sent.map(m => m.method),["sendMessage","pinChatMessage"]);
  await send(1,"before",55,{date:4});
  await send(2,"anonymous",55,{sender_chat:chat});
  await send(3,"bot",55,{from:{id:11,is_bot:true}});
  await send(4,"former",77);
  await send(5,"/disconnect");
  await send(6,"/mode mention");
  await send(7,"/cancel");
  await send(8,"/finish");
  await send(9,"/new");
  assert.equal(requests.length,0);
  await send(10,"Hello");
  assert.deepEqual(requests[0].data.data.data.author,{id:55,name:"A B"});
  await send(11,"/mode mention",42);
  const fresh = await next();
  assert.equal(sent.filter(m => m.method === "pinChatMessage").length,1);
  assert.equal(fresh.active()[0].id, group.id);
  await send(12,"private conversation");
  await send(13,"@our_bot_2 ignored");
  await send(14,"@OUR_BOT, hello");
  await send(15,"/ask@our_bot test",42);
  await send(16,"reply",55,{reply_to_message:{chat,from:bot,message_id:14,text:"bot"}});
  const messages = requests.filter(r => r.path === "/adapter-messages").map(r => r.data.data.data);
  assert.deepEqual(messages.map(r => r.text),["Hello","@OUR_BOT, hello","test","reply"]);
  assert.deepEqual(messages[2].author, {id:42,name:"A B"});
  assert.deepEqual(requests.filter(r => r.path === "/adapter-messages").map(r => r.data.metadata.sender.role),
    ["member","member","owner","member"]);
  await send(17,"/disconnect",42);
  await send(18,"nothing");
  assert.deepEqual(api.list,[]);
  assert.deepEqual(fresh.active(),[]);
  assert.equal(requests.at(-1).path,"/cancel");
});

test("group albums survive restart and stale readers cannot publish to a new binding", async t => {
  const {api,b,next,send,requests,sent} = fixture(t);
  await b.syncGroups();
  const old = b.active()[0];
  for (const id of [10,11]) await send(id,undefined,55,{
    media_group_id:"a",photo:[{file_id:String(id)}],caption:"pic",
  });
  const fresh = await next();
  await fresh.flushAlbums(undefined,Date.now()+2000);
  assert.equal(requests.at(-1).data.data.data.attachments.length,2);
  api.list = [{...group,id:"new"}];
  await fresh.syncGroups();
  assert.equal(fresh.active()[0].id,"new");
  assert.equal(await fresh.page(old),false);
  assert.equal(sent.filter(m => m.method === "pinChatMessage").length,2);
  api.session = async () => ({events:[{seq:1,type:"message",data:"unread"},{seq:2,type:"session.cancelled"}]});
  assert.equal(await fresh.page(fresh.active()[0]),false);
  assert.ok(!sent.some(m => m.text === "unread"));
});

test("share checks first, creates only once, attach checks owner, private group and bot permissions",async t => {
  const {api} = fixture(t);
  const log = [];
  let current;
  const deps = { api, botId:bot.id, config:{ownerId:42,routes:[]},
    admin: async (action, data) => {
      log.push(action);
      if (action === "list") return current ? [current] : [];
      if (action === "check") return {title:"T",project:"P",runtimeMode:"auto"};
      return current = data;
    },
    create: async (owner,b,id,title,done) => { log.push(done ? "done" : "create"); return chat.id; },
  };
  const first = await share(deps,"thread",{mode:"all",deliveryPolicy:{allowSettled:true}});
  assert.equal(first.chat, chat.id);
  assert.deepEqual(first.deliveryPolicy,{allowSettled:true});
  assert.deepEqual(await share(deps,"thread",{deliveryPolicy:{allowSettled:false}}),first);
  assert.deepEqual(log,["list","check","create","attach","done","list"]);
  await assert.rejects(share(deps,"thread",{chat:-100999}), /already connected/);
  await assert.rejects(verifyGroup(api,bot,55,chat.id), /creator/);
  await assert.rejects(verifyGroup(api,{id:88},42,chat.id), /administrator/);
  api.info = {...chat,username:"public"};
  await assert.rejects(share(deps,"second",{chat:chat.id}), /private/);
  assert.equal(log.filter(a=>a==="create").length,1);
});

test("busy thread rejection precedes any Telegram account operation", async () => {
  const calls = [];
  await assert.rejects(share({
    botId:bot.id, config: { ownerId: 42, routes: [] },
    admin: async action => {
      calls.push(action);
      if (action === "list") return [];
      throw Error("thread_busy");
    },
    create: () => assert.fail("account client must not run"),
    api: { telegram: () => assert.fail("no group should exist") },
  }, "busy", {}), /thread_busy/);
  assert.deepEqual(calls, ["list", "check"]);
});

test("local CLI reports busy before getMe, and accepts a negative chat argument", async t => {
  const dir = mkdtempSync(join(tmpdir(), "tg-cli-"));
  const socket = join(dir, "admin.sock");
  const actions = [];
  const app = createServer(async (req,res) => {
    assert.equal(req.url, "/admin/v1/bindings");
    let body = "";
    for await (const chunk of req) body += chunk;
    const {action, account, server, threadId} = JSON.parse(body);
    assert.match(account,/^[a-f0-9]{64}$/);
    assert.equal(server,"telegram");
    actions.push(action);
    if (action === "list") return res.end("[]");
    assert.equal(threadId,"abc");
    res.writeHead(409);
    res.end(JSON.stringify({error:"thread_busy"}));
  });
  t.after(() => { app.close(); rmSync(dir,{recursive:true,force:true}); });
  app.listen(socket);
  await once(app,"listening");
  const config = join(dir, "config.json");
  writeFileSync(config,JSON.stringify({ownerId:42,routes:[],botTokenFile:"bot.key",
    gate:{profile:"test",adminSocket:socket,grantFile:"grant.key",origin:"http://localhost:9343"}}));
  writeFileSync(join(dir,"bot.key"),"11:fake");
  writeFileSync(join(dir,"grant.key"),"test");
  for (const args of [["share","abc"],["attach","abc","--chat","-100123"]]) {
    await assert.rejects(promisify(execFile)(join(import.meta.dirname, "../t3-tg"),["--config",config,...args],{timeout:5000}),/Тред занят/);
  }
  for (const args of [["share","abc","--settled","yes"],["list","--snoozed","allow"]]) {
    await assert.rejects(promisify(execFile)(join(import.meta.dirname,"../t3-tg"),["--config",config,...args]),/allow\|deny/);
  }
  assert.deepEqual(actions,["list","check","list","check"]);
});

test("group speech runs only after membership and mention checks", async t => {
  const { api, b, send, requests } = fixture(t);
  api.list[0].mode = "mention";
  let calls = 0;
  api.receive = async () => ({id:"original",transcript:"речь " + ++calls});
  await b.syncGroups();
  const voice = {voice:{file_id:"v",duration:1}};
  const reply = {reply_to_message:{chat,from:bot,text:"bot",message_id:12}};
  await send(1,undefined,55,voice);
  await send(2,undefined,77,{...voice,...reply});
  await send(3,undefined,55,{...voice,...reply});
  assert.equal(calls,1);
  assert.equal(requests[0].data.data.data.text,"речь 1");
  assert.equal(requests[0].data.data.data.replyTo.messageId,12);
  await send(4,"/mode all",42);
  await send(5,undefined,55,{video_note:{file_id:"n",duration:10}});
  assert.equal(calls,2);
  assert.equal(requests.at(-1).data.data.data.attachments[0].kind,"video_note");
});

test("missing groups retry on a timer or a new update without dropping their bindings", async t => {
  const { api, b, sent } = fixture(t);
  await b.syncGroups();
  const telegram = api.telegram;
  const start = Date.now();
  let now = start + 61_000, checks = 0;
  t.mock.method(Date,"now",()=>now);
  api.telegram = async (method,params) => {
    if (method === "getChat" && ++checks < 3) throw new ApiError("Telegram",400);
    return telegram(method,params);
  };
  await b.syncGroups();
  assert.deepEqual(b.active(),[]);
  await b.syncGroups([{message:{chat:{id:chat.id-1}}}]);
  assert.equal(checks,1);
  now += 60_000;
  await b.syncGroups();
  assert.equal(checks,2);
  await b.syncGroups([{message:{chat}}]);
  assert.equal(checks,3);
  assert.equal(b.active()[0].id,group.id);
  assert.equal(sent.filter(m=>m.method==="pinChatMessage").length,1);
  assert.equal(b.retryGroups.size,0);
});

test("a paused group resumes the unsent suffix of a multipart reply after restart", async t => {
  const { api, b, next, sent } = fixture(t);
  await b.syncGroups();
  const session = b.active()[0];
  const data = { text: "a".repeat(4000) + "b", format: "plain" };
  api.session = async () => ({ events: [{ seq: 1, type: "message", data }] });
  const telegram = api.telegram;
  api.telegram = async (method, params) => {
    const result = await telegram(method, params);
    if (method === "sendMessage") b.groups.delete(chat.id);
    return result;
  };
  sent.length = 0;
  assert.equal(await b.page(session), false);
  assert.equal(session.seq, 0);
  api.telegram = telegram;
  const fresh = await next();
  assert.equal(await fresh.page(fresh.active()[0]), true);
  assert.equal(fresh.active()[0].seq, 1);
  assert.deepEqual(sent.map(m => m.text), ["a".repeat(4000), "b"]);
});

test("shared thread activity needs no incoming message and stops when the binding changes", async t => {
  const { api, b, sent } = fixture(t);
  await b.syncGroups();
  sent.length = 0;
  const reader = b.active()[0];
  api.session = async (s, path) => path ? { events: [{ seq: 1, type: "agent.started" }] }
    : { state: "open", agentState: "idle", lastSeq: 0 };
  await b.page(reader);
  assert.deepEqual(sent, [{ method: "sendChatAction", chat_id: chat.id, action: "typing" }]);
  api.session = async () => {
    b.forget(reader.id);
    return { events: [{ seq: 2, type: "agent.started" }] };
  };
  assert.equal(await b.page(reader), false);
  assert.equal(sent.length, 1);
});

test("ignored albums are lazy, survive restart, preserve repeats, expire and never cross bindings",async t=>{
  const {api,b,next,send,requests}=fixture(t);
  api.list[0].mode="mention";
  const downloads=[];
  api.receive=async(s,key,item)=>{
    downloads.push(item.file_id);
    return {id:"gate-"+downloads.length};
  };
  await b.syncGroups();
  const piece=id=>({message_id:id,media_group_id:"album",photo:[{file_id:"same"}],
    caption:"photo "+id,forward_origin:{type:"channel",chat:{id:-66,username:"news"},message_id:id}});
  for(let i=1;i<=7;i++) await send(i,undefined,55,piece(i));
  await b.flushAlbums(undefined,Date.now()+2000);
  assert.equal(requests.length,0);
  assert.equal(downloads.length,0);
  const fresh=await next();
  const reply={reply_to_message:{chat,date:6,from:{id:55},...piece(4)}};
  await send(8,"unrelated",42,reply);
  assert.equal(downloads.length,0);
  const original=api.session;
  api.session=async(...args)=>{await original(...args);throw Error("lost");};
  await assert.rejects(send(9,"/ask compare",42,reply),/lost/);
  assert.equal(downloads.length,7);
  const first=requests[0].data.data.data.replyTo;
  assert.equal(first.albumScope,"observed");
  assert.deepEqual(first.attachments.map(f=>f.messageId),[1,2,3,4,5,6,7]);
  assert.equal(first.attachments[2].caption,"photo 3");
  assert.equal(first.attachments[2].forwardedFrom.url,"https://t.me/news/3");
  assert.ok(!JSON.stringify(first).includes("same"));
  api.session=original;
  fresh.db.exec("UPDATE album_cache SET expires=0");
  const restarted=await next();
  await send(9,"/ask compare",42,reply);
  assert.deepEqual(requests[1],requests[0]);
  await send(10,"/ask compare",42,reply);
  assert.equal(requests[2].data.data.data.replyTo.albumScope,"single");
  assert.equal(downloads.length,7);
  assert.equal(restarted.db.prepare("SELECT count(*) n FROM album_cache").get().n,0);
  await send(11,undefined,55,piece(11));
  await restarted.flushAlbums(undefined,Date.now()+2000);
  assert.equal(restarted.db.prepare("SELECT count(*) n FROM album_cache").get().n,1);
  api.list=[{...group,id:"new"}];
  await restarted.syncGroups();
  assert.equal(restarted.db.prepare("SELECT count(*) n FROM album_cache").get().n,0);
});

test("forwarded owner commands cannot change settings, album replies trigger mention mode",async t=>{
  const {api,b,send,requests}=fixture(t);
  await b.syncGroups();
  await send(1,"/disconnect",42,{forward_origin:{type:"user",sender_user:{id:9,first_name:"Other"}}});
  assert.equal(requests[0].path,"/adapter-messages");
  assert.equal(requests[0].data.data.data.forwardedFrom.id,9);
  await send(2,"/mode mention",42);
  await send(3,undefined,55,{media_group_id:"1",photo:[{file_id:"file"}]});
  await send(4,undefined,55,{media_group_id:"1",photo:[{file_id:"file"}],
    reply_to_message:{chat,from:bot,message_id:12,text:"bot"}});
  await b.flushAlbums(undefined,Date.now()+2000);
  assert.equal(requests[1].data.data.data.attachments.length,2);
  assert.equal(requests[1].data.data.data.replyTo.messageId,12);
  assert.equal(api.list.length,1);
});

test("an interrupted reply resumes its original album after cache expiry", async t => {
  const { api, b, send, next, requests } = fixture(t);
  api.list[0].mode = "mention";
  await b.syncGroups();
  const photo = id => ({ media_group_id: "batch", photo: [{ file_id: "file" + id }] });
  for (const id of [1, 2, 3]) await send(id, undefined, 55, photo(id));
  const reply = { reply_to_message: { chat, date: 6, from: { id: 55 }, message_id: 3, ...photo(3) } };
  const uploads = [];
  api.receive = async (s, key, item) => {
    uploads.push([key, item.file_id]);
    if (uploads.length === 2) throw new ApiError("Telegram", 429);
    return { id: "saved-" + item.file_id };
  };
  await assert.rejects(send(4, "/ask compare", 42, reply), { status: 429 });
  b.db.exec("UPDATE album_cache SET expires=0");
  const restarted = await next();
  await send(4, "/ask compare", 42, reply);
  assert.deepEqual(uploads.map(u => u[1]), ["file1", "file2", "file2", "file3"]);
  assert.deepEqual(uploads[1], uploads[2]);
  const result = requests[0].data.data.data.replyTo;
  assert.deepEqual(result.attachments.map(a => a.id), ["saved-file1", "saved-file2", "saved-file3"]);
  assert.equal(restarted.db.prepare("SELECT count(*) n FROM reply_receipts").get().n, 0);
});
