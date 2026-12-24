const {test} = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const {webcrypto, createHmac} = require("node:crypto");
const read = name => fs.readFileSync(name, "utf8");

function worker() {
  const listener = {addListener() {}};
  const storage = {set() {}, async get() {return {};}, setAccessLevel() {}};
  const context = vm.createContext({
    chrome: {
      storage: {local:storage, session:storage, onChanged:listener},
      alarms: {create() {}, onAlarm:listener},
      runtime: {onMessage:listener, async sendMessage() {}},
      webRequest: new Proxy({}, {get:() => listener}),
    }, TextEncoder, URL, crypto:webcrypto, console,
    importScripts(...files) {
      for (const file of files) vm.runInContext(read("extension/"+file), context);
    },
  });
  const manifest = JSON.parse(read("extension/manifest.json"));
  assert(!manifest.permissions.includes("cookies"));
  vm.runInContext(read("extension/"+manifest.background.service_worker), context);
  return context;
}

test("extension validates server and signs the client challenge", async () => {
  const w = worker(), key = "c".repeat(64), client = "a".repeat(64), nonce = "b".repeat(64);
  const mac = side => createHmac("sha256",key)
    .update(`xhs-v1:${side}:extension:${client}:${nonce}`).digest("hex");
  assert.equal(await w.bridgeHandshake(key, client, {nonce,proof:mac("server")}), mac("client"));
  await assert.rejects(w.bridgeHandshake(key, client, {nonce,proof:mac("client")}));
});

test("diagnostic storage excludes secrets and is cleared on disable", () => {
  const w = worker();
  w.netlogSetEnabled(true);
  const sample = {url:"https://www.xiaohongshu.com/path?xsec_token=secret",
    reqHeaders:{cookie:"secret"},respHeaders:{"set-cookie":"secret"},reqBody:"secret",
    respBody:"secret",signals:["redirect:secret"],method:"POST",host:"www.xiaohongshu.com"};
  w._netlogPush(sample);
  assert(!JSON.stringify(w.netlogGetAll()).includes("secret"));
  assert(!JSON.stringify(w.safeBlock(sample)).includes("secret"));
  w.netlogSetEnabled(false);
  assert.equal(w.netlogGetAll().length, 0);
  assert.equal(w.isXhsUrl("https://www.xiaohongshu.com.example.org/"),false);
});

function browser() {
  const title = {value:"title"}, button = {getAttribute:()=>null,
    classList:{contains:()=>false}, dispatchEvent() {button.clicked=true;}};
  const context = vm.createContext({
    URL, location:new URL("https://creator.xiaohongshu.com/publish"),
    document:{
      querySelector: s => s.startsWith("xhs-publish-btn") ? button :
        s === "div.d-input input" ? title : null,
      querySelectorAll: () => [],
    },
    XMLHttpRequest:class {}, CustomEvent:class {}, setTimeout() {},
    async fetch() {return {status:200,clone:()=>({json:async()=>({code:0,data:{note_id:"note"}})})};},
  });
  context.window = context;
  const run = vm.runInContext("("+read("scripts/xhs/submit.js")+")", context);
  const action = (action, id="test") => run({action, id, kind:"image"});
  return {context,title,button,action};
}
test("changed preview or unrelated id cannot publish", () => {
  const {action,title,button} = browser();
  assert.equal(action("preview"),true);
  assert.equal(action("publish","another"),"stale");
  title.value="new";
  assert.equal(action("publish"),"stale");
  assert(!button.clicked);
});
test("one use only, unrelated responses ignored and hooks restored", async () => {
  const {action,context,button} = browser();
  const initial = context.fetch;
  action("preview");
  assert.equal(action("publish"),"fired");
  assert(button.clicked);
  assert.equal(action("publish"),"stale");
  await context.fetch("https://creator.xiaohongshu.com/other",{method:"POST"});
  await new Promise(setImmediate);
  assert.equal(context.__xhsReceipt,null);
  await context.fetch("https://creator.xiaohongshu.com/api/note/publish",{method:"POST"});
  await new Promise(setImmediate);
  assert.equal(context.__xhsReceipt.ref,"note");
  assert.equal(context.fetch,initial);
});
