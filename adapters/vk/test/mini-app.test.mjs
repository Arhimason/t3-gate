import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { miniApp } from "../src/mini-app.mjs";
import { client, randomId } from "../src/vk.mjs";

const base = "https://example.org:9543/a/";
const options = { base, appId: 12345678 };
const hash = "_-X" + "a".repeat(40);
const link = base + hash + "/";

test("VK buttons use only dedicated publisher links and a configured app", () => {
  assert.equal(miniApp(undefined), undefined);
  for (const config of [{ base }, { ...options, appId: -1 }, { ...options, base: "http://example.org/" }])
    assert.throws(() => miniApp(config));
  const keyboard = miniApp(options);
  for (const text of [link+"?q", link+"r1/page.html", link.replace("example.org","example.org.evil"), "https://evil.example/"+link, link.slice(1)])
    assert.equal(keyboard(text), undefined);
  const one = JSON.parse(keyboard("Результат\n"+link+"\r\n"+link));
  assert.deepEqual(one, { inline:true, buttons:[[{action:{
    type:"open_app",app_id:12345678,owner_id:0,hash,label:"Открыть в ВК",
  }}]] });
  const two = JSON.parse(keyboard(link+"\n"+link.replace("_-X","abc")));
  assert.equal(two.buttons.length, 2);
  assert.equal(two.buttons[1][0].action.hash,hash.replace("_-X","abc"));
  const many = Array.from({length: 7}, (_, i) => link.replace("_-X", "id" + i));
  assert.equal(JSON.parse(keyboard(many.join("\n"))).buttons.length, 6);
});

test("VK delivery keeps the group, reply and file on keyboard rejection and propagates ambiguous failures", async t => {
  const cwd=process.cwd();
  const dir=mkdtempSync(join(tmpdir(),"vk-app-"));
  t.after(()=>{process.chdir(cwd);rmSync(dir,{recursive:true,force:true});});
  for (const f of ["bot","grant"]) writeFileSync(join(dir,f),"test");
  writeFileSync(join(dir,"config.json"),JSON.stringify({
    groupId:11,ownerId:42,botTokenFile:"bot",miniApp:options,
    gate:{origin:"http://127.0.0.1:1234",profile:"vk",grantFile:"grant"},
  }));
  const api=client(join(dir,"config.json"));
  const calls=[];
  let reject=911;
  t.mock.method(globalThis,"fetch",async (url,{body})=>{
    assert.equal(url,"https://api.vk.com/method/messages.send");
    const params=Object.fromEntries(body);
    calls.push(params);
    if(reject==="timeout") throw Error("timeout");
    return Response.json(params.keyboard && reject ? {error:{error_code:reject}} : {response:123});
  });
  await api.send(2000000001,"part","summary",["doc1_2"],41,"text\n"+link);
  assert.equal(calls.length,2);
  const {keyboard,...plain}=calls[0];
  assert.equal(JSON.parse(keyboard).buttons[0][0].action.hash,hash);
  assert.deepEqual(plain,calls[1]);
  assert.equal(plain.attachment,"doc1_2");
  assert.equal(plain.random_id,String(randomId("part")));
  assert.equal(JSON.parse(plain.forward).conversation_message_ids[0],41);
  reject=null;
  await api.send(42,"key",link);
  assert.ok(calls[2].keyboard);
  assert.equal(calls[2].message,link);
  reject="timeout";
  await assert.rejects(api.send(42,"key2",link),/timeout/);
  assert.equal(calls.length,4);
  for (reject of [2, 15, 38, 100, 912]) {
    await api.send(42,"key"+reject,link);
    const {keyboard, ...args} = calls.at(-2);
    assert.ok(keyboard);
    assert.deepEqual(calls.at(-1), args);
  }
});
