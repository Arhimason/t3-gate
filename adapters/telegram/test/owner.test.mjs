import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { join } from "node:path";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { Bridge } from "../src/bridge.mjs";
import { client } from "../src/api.mjs";
import { deliverNotification } from "../src/owner.mjs";
import { ApiError } from "../src/errors.mjs";

test("VK binding -> private queue -> Telegram, retry from first unsent part after restart", {
  skip: !process.env.TEST_GATE, timeout: 30000,
}, async t => {
  const { Store } = await import("../../../gate/src/store.ts");
  const { Sessions } = await import("../../../gate/src/sessions.ts");
  const { server } = await import("../../../gate/src/http.ts");
  const root = mkdtempSync(join(tmpdir(), "owner-"));
  const store = new Store(join(root, "gate.sqlite"));
  const profile = { mode:"session", session:{notify:true} };
  const config = { profiles:{vk:profile},listen:{},sessionToken:()=>"secret",
    ownerNotifications:{normal:{grant:"tg",destination:"n"},urgent:{grant:"tg",destination:"u"},maxFileSizeMB:1},
    authorize: auth => ({id:auth==="Bearer test"?"tg":"other"}) };
  const audit = {write(){}};
  const sessions = new Sessions(store, config, audit);
  const s = sessions.bindings.create({id:"vk", limits:{}},profile,
    {threadId:"t",server:"vk",profile:"vk",account:"acct",destination:"chat",route:"local"},
    {root,projectId:"p",env:"env",signature:"test",previous:null});
  const app = server(config,{sessions,audit});
  app.listen(0,"127.0.0.1");
  await once(app,"listening");
  const origin = "http://127.0.0.1:"+app.address().port;
  let bridge;
  t.after(()=>{
    bridge?.db.close(); app.close(); app.closeAllConnections(); sessions.close(); store.close();
    rmSync(root,{recursive:true,force:true});
  });
  writeFileSync(join(root,"bot"),"11:token");
  writeFileSync(join(root,"key"),"test");
  const api = client({ botTokenFile:join(root,"bot"),routes:[],ownerId:1,
    gate:{ origin, grantFile:join(root,"key"),profile:"tg" },
    notificationDestinations:{n:{chat:1,silent:true},u:{chat:2,silent:false}} });
  const open = () => new Bridge(join(root,"tg.sqlite"),[],api,{id:11});
  bridge = open();
  const received=[];
  api.telegram = async (method,params,upload) => {
    received.push([method,params.chat_id,params.disable_notification]);
    if (method==="sendMessage") assert.match(params.text,/vk.*\n+private/u);
    if (method==="sendMediaGroup") {
      assert.deepEqual(await Promise.all(upload.map(u=>u.blob.text())),["one","two"]);
      if(received.length===2) throw new ApiError("Telegram",429);
    }
    return {message_id:12};
  };
  const notify = data => sessions.agent("t","notify_owner",data,undefined,s.id);
  for(const name of ["one","two","three"]) writeFileSync(join(root,name),name);
  await notify({text:"**urgent**",priority:"urgent",attachments:[
    {path:"one",presentation:"image"},{path:"two",presentation:"video"},{path:"three"}]});
  assert.equal((await fetch(origin+"/v1/sessions/owner/next",{headers:{authorization:"Bearer other"}})).status,403);
  const deliver = () => deliverNotification(api,bridge.delivery);
  await assert.rejects(deliver(),{status:429});
  bridge.db.close();
  bridge=open();
  await deliver();
  await notify({text:"private"});
  const complete = api.completeNotification;
  api.completeNotification = async (...args) => { await complete(...args); throw Error("lost receipt"); };
  await assert.rejects(deliver(),/lost receipt/);
  bridge.db.close();
  bridge=open();
  api.completeNotification=complete;
  await deliver();
  assert.equal(bridge.db.prepare("SELECT count(*) n FROM deliveries").get().n,0);
  assert.equal(await deliver(),false);
  assert.deepEqual(received,[["sendRichMessage",2,false],["sendMediaGroup",2,false],
    ["sendMediaGroup",2,false],["sendDocument",2,false],["sendMessage",1,true]]);
  assert.equal(bridge.db.prepare("SELECT count(*) n FROM message_refs").get().n,0);
  assert.equal(sessions.snapshot(s.id).lastSeq,1);
  sessions.disconnect(s.id);
  assert.throws(()=>notify({text:"late"}), /binding_disconnected/);
});
