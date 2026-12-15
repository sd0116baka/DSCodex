import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProxyServer } from "../src/proxy.mjs";
import { ProviderStore, slugFor } from "../src/providers.mjs";
import { buildCatalog, mergeProviderModels } from "../src/catalog.mjs";
import { issueSession } from "../src/admin.mjs";
import { WebSocket } from "ws";

const native = { models: [{ slug: "gpt-example", visibility: "list", display_name: "Example", base_instructions: "" }] };
const defaultModel = { id:"shared-1", name:"Shared", context:32000, vision:true };
const draft = (base, protocol = "responses") => ({ base, protocol, key:"fake-" + protocol, models:[defaultModel], name:protocol });
const token = "T".repeat(43);
function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), "dsc-providers-"));
  t.after(() => rmSync(dir, { recursive:true, force:true }));
  return { providers:new ProviderStore(join(dir, "providers.json")), adminFile:join(dir, "admin.json") };
}
async function listen(t, server) {
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  return "http://127.0.0.1:" + server.address().port;
}
async function start(t, handler) {
  const requests = [];
  const url = await listen(t, createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : {};
    const r = { headers:req.headers, url:req.url, body };
    requests.push(r);
    res.setHeader("content-type", "application/json");
    if (req.url === "/models") return res.end(JSON.stringify(native));
    if (req.url === "/responses") return res.end(JSON.stringify({ ok:true }));
    if (handler) return handler(r, res);
    if (req.url === "/v1/models") return res.end(JSON.stringify({data:[{id:"shared-1"}]}));
    if (req.url === "/v1/responses") return res.end(JSON.stringify({output:[{type:"message",content:[{type:"output_text",text:"R"}]}]}));
    if (req.url === "/v1/chat/completions") return res.end(JSON.stringify({choices:[{message:{content:"C"}, finish_reason:"stop"}]}));
    res.end(JSON.stringify({content:[{type:"text",text:"M"}],stop_reason:"end_turn"}));
  }));
  const options = temp(t);
  const settings = { ...options, routerToken:token, models:buildCatalog(native).models, chatGptBaseUrl:url, logger:{} };
  const root = await listen(t,createProxyServer(settings));
  const base = root + "/" + token + "/v1";
  const admin = new URL(issueSession(options.adminFile, Number(new URL(root).port))).hash.slice(1);
  const api = (cmd, payload, headers = {}) => fetch(root + "/manage/api/" + cmd, {
    method:payload ? "POST" : "GET", headers:{authorization:"Bearer " + admin, "content-type":"application/json", ...headers},
    body:payload ? JSON.stringify(payload) : undefined,
  });
  const post = (model, extras = {}) => fetch(base + "/responses", {
    method:"POST", headers:{authorization:"Bearer GPT_TOKEN", "chatgpt-account-id":"account", "x-codex-turn-state":"private"},
    body:JSON.stringify({model, input:"Hello", ...extras}),
  });
  return { ...options, base, url:url + "/v1", requests, api, post };
}

test("same model ID on separate providers: independent credentials, catalog and fail closed after delete", async t => {
  const { base, url, requests, providers, post } = await start(t);
  for (const protocol of ["responses","chat","messages"]) providers.update(draft(url, protocol),providers.revision);
  const catalog = await (await fetch(base + "/models")).json();
  const custom = catalog.models.filter(m => m.slug.startsWith("dsc/"));
  assert.equal(new Set(custom.map(m => m.slug)).size,3);
  assert.equal(custom[1].display_name,"Shared · chat");
  assert.equal(custom[1].context_window,32000);
  assert.equal(custom[1].prefer_websockets,false);
  const answers = await Promise.all(custom.map(async m => (await (await post(m.slug)).json()).output[0].content[0].text));
  assert.deepEqual(answers, ["R","C","M"]);
  for (const r of requests.slice(1)) {
    assert.equal(r.headers["chatgpt-account-id"],undefined);
    assert.equal(r.headers["x-codex-turn-state"],undefined);
    assert.equal(r.body.model,"shared-1");
    if (r.url.endsWith("/messages")) {
      assert.equal(r.headers["x-api-key"], "fake-messages");
      assert.equal(r.headers.authorization,undefined);
    } else assert.equal(r.headers.authorization, r.url.endsWith("/responses")?"Bearer fake-responses":"Bearer fake-chat");
  }
  const [a,b] = providers.list();
  providers.update(a,3,true);
  providers.update({...b,enabled:false},4);
  for (const slug of [custom[0].slug,custom[1].slug,"dsc/unknown/missing"]) assert.equal((await post(slug)).status,404);
  assert.equal(requests.length,4);
  assert.equal(mergeProviderModels(catalog.models,providers).length,3);
  assert.ok((await post("gpt-example")).ok);
  assert.equal(requests.at(-1).headers.authorization,"Bearer GPT_TOKEN");
  assert.equal(requests.at(-1).headers["chatgpt-account-id"],"account");
});

test("management API denies other origins, protects credentials, tests, discovers and atomically edits", async t => {
  const { url, api, providers, requests } = await start(t);
  assert.equal((await api("state",null,{authorization:"Bearer "+token})).status,401);
  assert.equal((await api("state",null,{origin:"https://example.com"})).status,403);
  const provider = draft(url);
  assert.deepEqual((await (await api("discover",{provider})).json()).ids,["shared-1"]);
  assert.ok((await api("test",{provider,model:"shared-1"})).ok);
  const result = await (await api("save",{provider,revision:0})).json();
  assert.doesNotMatch(JSON.stringify(result),/fake-responses|credential/);
  assert.equal((await api("save",{provider,revision:0})).status,400);
  const saved = result.providers[0];
  const count = requests.length;
  for (const action of ["save","test","discover"]) {
    const bad = {provider:{...saved,base:url+"/other"},revision:1,model:"shared-1"};
    assert.equal((await api(action,bad)).status,400);
  }
  assert.equal(requests.length,count);
  assert.equal((await api("save",{provider:{...saved,name:"Renamed"},revision:1})).status,200);
  assert.equal((await api("test",{provider:saved,model:"shared-1"})).status,200);
  assert.equal(new ProviderStore(providers.file).list()[0].name,"Renamed");
  if (process.platform !== "win32") assert.equal(statSync(providers.file).mode & 0o777,0o600);
  assert.ok((await api("delete",{provider:saved,revision:2})).ok);
  assert.equal(providers.list().length,0);
});

test("provider outage, wrong schema or malformed store do not break GPT", async t => {
  const { url, providers, post, requests } = await start(t, (_,res) => {
    res.writeHead(503); res.end("sensitive upstream details");
  });
  providers.update(draft(url),0);
  const error = await post([...providers.routes()][0].slug);
  assert.equal(error.status,502);
  assert.doesNotMatch(await error.text(),/sensitive/);
  assert.equal(requests.length,1);
  assert.ok((await post("gpt-example")).ok);
  for (const base of ["http://example.org", "https://secret@example.org/", "https://example.org/#x"]) {
    assert.throws(() => providers.update(draft(base),1));
  }
  writeFileSync(providers.file, "{bad");
  const corrupt = new ProviderStore(providers.file);
  assert.ok(corrupt.error);
  assert.throws(() => corrupt.update(draft(url),0));
  assert.equal([...corrupt.routes()].length,0);
});

test("chat and messages stream fragmented tool arguments back into a native patch", async t => {
  const patch = "*** Begin Patch\n*** Add File: example\n+你好\n*** End Patch";
  const args = JSON.stringify({input:patch});
  const { url, providers, post, requests } = await start(t, ({url},res) => {
    res.setHeader("content-type","text/event-stream");
    const emit = obj => res.write("data: "+JSON.stringify(obj)+"\r\n\r\n");
    if (url.endsWith("/messages")) {
      emit({type:"message_start",message:{usage:{input_tokens:5}}});
      emit({type:"content_block_start",index:0,content_block:{type:"tool_use",id:"c",name:"apply_patch",input:{}}});
      for (const partial_json of [args.slice(0,8),args.slice(8)]) emit({type:"content_block_delta",index:0,delta:{type:"input_json_delta",partial_json}});
      emit({type:"message_delta",delta:{stop_reason:"tool_use"},usage:{output_tokens:9}});
      emit({type:"message_stop"});
    } else {
      emit({choices:[{delta:{tool_calls:[{index:0,id:"c",function:{name:"apply_patch",arguments:args.slice(0,8)}}]}}]});
      emit({choices:[{delta:{tool_calls:[{index:0,function:{arguments:args.slice(8)}}]},finish_reason:"tool_calls"}]});
    }
    res.end();
  });
  for (const protocol of ["chat","messages"]) {
    providers.update(draft(url,protocol),providers.revision);
    const p = providers.items.at(-1);
    const result = await post(slugFor(p,defaultModel),{stream:true,tools:[{type:"custom",name:"apply_patch"}]});
    const events = (await result.text()).split("\n").filter(l=>l.startsWith("data: ")).map(l=>JSON.parse(l.slice(6)));
    assert.equal(events.at(-1).type,"response.completed");
    assert.equal(events.at(-1).response.output[0].input,patch);
    assert.equal(events.at(-1).response.output[0].type,"custom_tool_call");
    assert.equal(events.at(-1).response.output[0].call_id,"c");
    assert.equal(requests.at(-1).body.tools[0].function?.name ?? requests.at(-1).body.tools[0].name,"apply_patch");
  }
});

test("stale and valid third-party WebSocket hints fall back before connecting to GPT", async t => {
  const {base,requests} = await start(t);
  const ws = new WebSocket(base.replace("http:", "ws:") + "/responses",{headers:{"x-codex-routing-hint":"model=dsc/removed/old;tier=default"}});
  const [,res] = await once(ws,"unexpected-response");
  assert.equal(res.statusCode,426);
  res.resume();
  assert.equal(requests.length,0);
});

test("local HTTP proxy stays scoped to the selected provider", async t => {
  const { url, providers, post, requests } = await start(t);
  const proxied = [];
  const proxy = await listen(t, createServer((req, res) => {
    proxied.push(req.url);
    req.resume();
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ output: [] }));
  }));
  providers.update({ ...draft(url), proxy },0);
  const provider = providers.items[0];
  assert.ok((await post(slugFor(provider, defaultModel))).ok);
  assert.ok((await post("gpt-example")).ok);
  assert.deepEqual(proxied,[url + "/responses"]);
  assert.deepEqual(requests.map(r=>r.url),["/responses"]);
});

test("previous custom routes cannot survive catalog refresh as native GPT models", async t => {
  const { url, providers } = await start(t);
  providers.update(draft(url), 0);
  const models = mergeProviderModels(buildCatalog(native).models, providers);
  assert.equal(buildCatalog({ models }).models.length, 2);
  const [provider] = providers.list();
  providers.update({ ...provider, models:[{ ...defaultModel, enabled:false }] }, 1);
  assert.equal(mergeProviderModels(models, providers).length, 2);
});
