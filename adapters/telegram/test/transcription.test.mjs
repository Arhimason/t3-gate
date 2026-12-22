import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { client } from "../src/api.mjs";
import { Bridge } from "../src/bridge.mjs";
import { transcriber } from "../../shared/transcription.mjs";

const bot = { id: 11, username: "test_bot" };
const routes = [{ chat: 42, users: [42] }];
const update = (id, kind, duration) => ({ update_id: id, message: {
  message_id: id, from: { id: 42, first_name: "A" }, chat: { id: 42 },
  [kind]: { file_id: kind, duration },
} });
const media = ["ffmpeg", "ffprobe"].every(bin => spawnSync(bin, ["-version"]).status === 0);

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), "tg-speech-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("voice results survive an ambiguous Gate response and do not execute bot commands", async t => {
  const db = join(temp(t), "local.sqlite");
  let received = 0;
  const posted = [];
  const api = {
    create: async () => ({sessionId:"a",sessionToken:"secret"}),
    async receive() { return {id:"original", transcript: ++received === 1 ? "/cancel" : "changed"}; },
    async session(s, path, key, body) {
      posted.push({path,key,body});
      if (posted.length === 1) throw Error("lost response");
    },
  };
  let bridge = new Bridge(db, routes, api, bot);
  t.after(() => bridge.db.close());
  const message = update(1,"voice",10);
  await assert.rejects(bridge.consume(message), /lost response/);
  bridge.db.close();
  bridge = new Bridge(db, routes, api, bot);
  await bridge.consume(message);
  assert.equal(received,1);
  assert.deepEqual(posted[0],posted[1]);
  assert.equal(posted[0].path,"/messages");
  assert.equal(posted[0].body.data.text,"/cancel");
  assert.equal(bridge.db.prepare("SELECT count(*) AS n FROM speech_receipts").get().n,0);
  api.receive = async () => ({id:"big",transcript:"x".repeat(60000)});
  await bridge.consume(update(2,"video_note",12));
  assert.equal(posted[2].body.data.attachments[0].transcribed,false);
  assert.equal(posted[2].body.data.text,"");
});

test("speech is optional, private by default, limited to Telegram notes and 20 minutes", async () => {
  assert.equal(transcriber(undefined),undefined);
  assert.equal(transcriber({enabled:false}),undefined);
  const config = {enabled:true,baseUrl:"https://example.invalid/openai/v1"};
  assert.throws(() => transcriber({...config,baseUrl:"http://example.invalid"}));
  assert.throws(() => transcriber({...config,baseUrl:"https://user@example.invalid"}));
  const recognize = transcriber(config);
  for (const kind of ["audio","video","document","animation"])
    assert.equal(await recognize("missing",{kind},false),undefined);
  assert.equal(await recognize("missing",{kind:"voice"},true),undefined);
  assert.equal(await recognize("missing",{kind:"video_note",duration:1201},false),null);
});

test("voice and round video upload unchanged, STT receives only audio, failures preserve attachments", {
  skip: !media, timeout: 30000,
}, async t => {
  const dir = temp(t);
  const files = {};
  for (const [kind, ext, codec] of [["voice","ogg","libopus"],["video_note","mp4","aac"]]) {
    const path = join(dir,kind+"."+ext);
    execFileSync("ffmpeg", ["-loglevel","error","-f","lavfi","-i","sine=frequency=400:duration=0.3",
      ...(ext === "mp4" ? ["-f","lavfi","-i","color=size=64x64:duration=0.3","-c:v","mpeg4"] : []),
      "-metadata","title=PRIVATE_TITLE","-c:a",codec,path]);
    files[kind] = readFileSync(path);
  }
  const uploads = [], recognitions = [], messages = [];
  let status = 200, suspended = false, downloads = 0;
  const server = createServer(async (req,res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    if (req.url === "/openai/v1/audio/transcriptions") {
      const form = await new Response(body,{headers:{"Content-Type":req.headers["content-type"]}}).formData();
      const audio = Buffer.from(await form.get("file").arrayBuffer());
      recognitions.push({auth:req.headers.authorization, fields:[...form.keys()],
        model:form.get("model"),language:form.get("language"),
        format:audio.toString("ascii",0,4),private:audio.includes("PRIVATE_TITLE")});
      res.writeHead(status, { Location: "/other" });
      res.end(JSON.stringify({text:" распознано "}));
      return;
    }
    if (req.url === "/v1/sessions/a") {
      assert.equal(req.method,"GET");
      assert.equal(req.headers.authorization,"Bearer token");
      res.end(JSON.stringify({inboundSuspended:suspended,threadDeleted:false}));
    } else if (req.url === "/v1/sessions/a/artifacts") {
      uploads.push(body);
      res.end(JSON.stringify({id:"file-"+uploads.length, size:body.length}));
    } else if (req.url === "/v1/sessions/a/messages") {
      messages.push(JSON.parse(body).data);
      res.end("{}");
    } else if (req.url === "/v1/sessions") res.end(JSON.stringify({sessionId:"a",sessionToken:"token"}));
    else assert.fail("unexpected request");
  }).listen(0,"127.0.0.1");
  await once(server,"listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  const origin = "http://127.0.0.1:" + server.address().port;
  writeFileSync(join(dir,"bot"),"11:test");
  writeFileSync(join(dir,"grant"),"test");
  writeFileSync(join(dir,"speech"),"separate-key\n");
  const api = client({ routes, botTokenFile: join(dir,"bot"),
    gate:{origin,grantFile:join(dir,"grant"),profile:"telegram"},
    transcription:{enabled:true,baseUrl:origin+"/openai/v1/",keyFile:join(dir,"speech")} });
  const replies = [];
  api.telegram = async (method,data) => {
    if (method === "sendMessage") {
      replies.push(data.text);
      return {message_id:100};
    }
    assert.equal(method,"getFile");
    downloads++;
    return {file_path:data.file_id};
  };
  t.mock.method(globalThis,"fetch",async url => new Response(files[url.split("/").at(-1)]));
  const bridge = new Bridge(join(dir,"db"),routes,api,bot);
  t.after(() => bridge.db.close());
  const voice = update(1,"voice",1200);
  voice.message.caption = "Подпись";
  await bridge.consume(voice);
  await bridge.consume(update(2,"video_note",1));
  status = 302;
  await bridge.consume(update(3,"voice",1));
  status = 401;
  await bridge.consume(update(4,"voice",1));
  await bridge.consume(update(5,"voice",1201));
  suspended = true;
  await bridge.consume(update(6,"voice",1));
  assert.equal(downloads,5);
  assert.equal(replies.length,1);
  assert.match(replies[0],/приостановлен/i);
  assert.equal(recognitions.length,4);
  for (const item of recognitions) assert.deepEqual(item,{
    auth:"Bearer separate-key",fields:["model","language","file"],model:"gigaam-v4-rnnt",
    language:"ru",format:"fLaC",private:false,
  });
  assert.deepEqual(messages.map(m=>m.text),["Подпись\n\nраспознано","распознано","","",""]);
  assert.deepEqual(messages.map(m=>m.attachments[0].transcribed),[true,true,false,false,false]);
  assert.equal(uploads.length,5);
  for (const [i,m] of messages.entries()) {
    assert.equal(m.attachments[0].id,"file-"+(i+1));
    assert.deepEqual(uploads[i],files[m.attachments[0].kind]);
  }
});
