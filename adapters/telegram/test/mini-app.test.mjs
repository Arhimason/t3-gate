import assert from "node:assert/strict";
import test from "node:test";
import { Delivery } from "../src/delivery.mjs";
import { ApiError } from "../src/errors.mjs";

const bot = { id: 7, username: "test_bot", has_main_web_app: true };
const miniAppBase = "https://example.org:9543/a/";
const token = "_-X" + "b".repeat(40);
const link = miniAppBase + token + "/";
const group = { chat: -42, topic: 8 };

test("Mini App works for group replies, owner messages and long documents without changing the link", async () => {
  const sent = [];
  const delivery = new Delivery(null, { telegram: (...args) => sent.push(args) }, { miniAppBase }, bot);
  await delivery.dispatch(group, { text: "Test\n" + link, replyTo: 9 });
  await delivery.dispatch({chat:7,silent:true}, { markdown: "**Title**\n" + link + "\n\n" + link });
  await delivery.dispatch(group, { content: link, filename:"reply.txt" });
  assert.deepEqual(sent.map(([method])=>method),["sendMessage","sendRichMessage","sendDocument"]);
  assert.equal(sent[0][1].reply_parameters.message_id,9);
  assert.equal(sent[0][1].message_thread_id,8);
  assert.equal(sent[0][1].text, "Test\n"+link);
  assert.equal(sent[1][1].disable_notification,true);
  assert.equal(await sent[2][2].blob.text(),link);
  for (const [,p] of sent) assert.deepEqual(p.reply_markup.inline_keyboard,
    [[{ text: "Открыть в Telegram", url: "https://t.me/test_bot?startapp="+token }]]);
});

test("Mini App only accepts the configured origin and path, with opt-in and active main app", async () => {
  const api = { telegram: (method,p) => method==="getMe" ? {...bot,has_main_web_app:false} : p };
  const send = (settings,b,text) => new Delivery(null,api,settings,b).dispatch(group,{text});
  for (const text of [link+"?q",link+"r1/page.html",link.replace("example.org","example.org.evil"), "https://evil.example/"+link])
    assert.equal((await send({miniAppBase},bot,text)).reply_markup,undefined);
  assert.equal((await send({},bot,link)).reply_markup,undefined);
  assert.equal((await send({miniAppBase},{...bot,has_main_web_app:false},link)).reply_markup,undefined);
  const two=await send({miniAppBase},bot,link+"\n"+link.replace("_-X","123"));
  assert.equal(two.reply_markup.inline_keyboard.length,2);
});

test("activation picked up after startup, rejected keyboard falls back, transport errors propagate", async () => {
  const requests=[];
  const delivery=new Delivery(null,{telegram(method,p){
    if(method==="getMe") return bot;
    requests.push(p);
    if(p.reply_markup) throw new ApiError("Telegram",400);
  }},{miniAppBase},{...bot,has_main_web_app:false});
  await delivery.dispatch(group,{text:link});
  assert.equal(requests.length,2);
  assert.ok(requests[0].reply_markup);
  assert.equal(requests[1].reply_markup,undefined);
  assert.equal(requests[1].text,link);
  let count=0;
  delivery.api.telegram=()=>{ count++; throw Error("timeout"); };
  await assert.rejects(delivery.dispatch(group,{text:link}),/timeout/);
  assert.equal(count,1);
});
