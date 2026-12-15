import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { createServer } from "node:http";
import { pathsFor, OFFICIAL_FLASH } from "../src/constants.mjs";
import { OfficialDeepSeek } from "../src/official.mjs";
import { ProviderStore, providersPath } from "../src/providers.mjs";
import { writeRouterConfig, readStoredKey } from "../src/keys.mjs";
import { buildCatalog, mergeProviderModels, isCatalogReady } from "../src/catalog.mjs";
import { createProxyServer } from "../src/proxy.mjs";
import { issueSession, sessionFile } from "../src/admin.mjs";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "ds-account-"));
  t.after(() => rmSync(dir, { recursive: true, force:true }));
  const paths = pathsFor(dir);
  writeRouterConfig(paths.keyFile, { router_token:"keep-this" });
  return { paths, store:new ProviderStore(providersPath(paths)) };
}
async function serve(t, server) {
  server.listen(0, "127.0.0.1");
  await once(server,"listening");
  t.after(() => {server.closeAllConnections(); server.close();});
  return "http://127.0.0.1:" + server.address().port;
}
const native = { models:[{slug:"gpt-example",visibility:"list",display_name:"Test"}] };
const fakeGateway = {deepSeekKey:"sample-gateway", deepSeekBaseUrl:"https://third.example/v1", functionGatewayModel:"old-flash"};

test("migration separates old threads from the new official model even after delete and restart", t => {
  const {paths,store}=fixture(t);
  const slug=store.migrateGateway(fakeGateway);
  const catalog = mergeProviderModels(buildCatalog(native).models,store);
  assert.ok(isCatalogReady({models:catalog}));
  assert.deepEqual(catalog.map(m=>m.slug),[OFFICIAL_FLASH,"gpt-example",slug]);
  assert.deepEqual(mergeProviderModels(catalog,store).map(m=>m.slug), catalog.map(m=>m.slug));
  assert.doesNotMatch(JSON.stringify(store.list()),/sample-gateway/);
  assert.throws(()=>store.migrateGateway(fakeGateway));
  const [provider]=store.list();
  store.update({...provider,name:"Renamed"},1);
  assert.equal(store.resolve(slug).provider.name,"Renamed");
  store.update(provider,2,true);
  const fresh=new ProviderStore(providersPath(paths));
  assert.equal(fresh.legacySlug,slug);
  assert.equal(fresh.resolve(slug),null);
  assert.deepEqual(mergeProviderModels(catalog,fresh).map(m=>m.slug),[OFFICIAL_FLASH,"gpt-example"]);
});

test("authentication changes are immediate, fail closed and never persist the DSH grant", async t => {
  const {paths}=fixture(t);
  let logged=true;
  const load=async()=>({configured:async()=>logged,forRequest:async()=>logged ? {headers:{"x-dsh-auth-token":"mock-login"}} : undefined});
  const official=new OfficialDeepSeek(paths,()=>"",load);
  const request=globalThis.fetch;
  t.after(()=>{globalThis.fetch=request;});
  globalThis.fetch=async(url,options)=>{
    assert.equal(url,"https://api.deepseek.com/models");
    assert.equal(options.redirect,"error");
    if(options.headers.authorization==="Bearer bad")return new Response("",{status:401});
    return Response.json({data:[{id:"deepseek-flash"}]});
  };
  await official.check({source:"key",key:"sample-official"},true);
  await official.check({source:"dsh"},true);
  assert.equal(readStoredKey(paths.keyFile),"sample-official");
  const saved=readFileSync(paths.keyFile,"utf8");
  assert.match(saved,/keep-this/);
  assert.doesNotMatch(saved,/mock-login/);
  const reloaded=new OfficialDeepSeek(paths,()=>"",load);
  assert.equal(reloaded.source,"dsh");
  await assert.rejects(reloaded.credential("https://third.example/responses"));
  await assert.rejects(reloaded.credential("https://api.deepseek.com/responses?a=1"));
  await assert.rejects(reloaded.check({source:"key",key:"bad"},true));
  assert.equal(reloaded.source,"dsh");
  logged=false;
  await assert.rejects(reloaded.credential("https://api.deepseek.com/responses"),/登录/);
  await reloaded.check({source:"key"},true);
  assert.equal((await reloaded.credential("https://api.deepseek.com/responses")).headers.authorization,"Bearer sample-official");
});

test("only the official route receives DSH auth, a 402 never goes to the gateway", async t => {
  const {paths,store}=fixture(t);
  const localFetch=globalThis.fetch;
  const seen=[];
  const gateway=await serve(t,createServer((req,res)=>{
    seen.push(req.headers);
    req.resume();
    res.setHeader("content-type","application/json");
    res.end(JSON.stringify({output:[]}));
  }));
  const slug=store.migrateGateway({...fakeGateway,deepSeekBaseUrl:gateway});
  const official=new OfficialDeepSeek(paths,()=>"",async()=>({
    configured:async()=>true, forRequest:async()=>({headers:{"x-dsh-auth-token":"fake-session"}}),
  }));
  official.source="dsh";
  let officialCalls=0;
  t.after(()=>{globalThis.fetch=localFetch;});
  globalThis.fetch=async(url,options)=>{
    assert.equal(String(url),"https://api.deepseek.com/responses");
    assert.equal(options.headers.get("x-dsh-auth-token"),"fake-session");
    assert.equal(options.headers.get("authorization"),null);
    assert.equal(JSON.parse(options.body.toString()).model,"deepseek-flash");
    assert.equal(options.redirect,"manual");
    officialCalls++;
    return Response.json({error:{message:"insufficient balance"}},{status:402});
  };
  const routerToken="Q".repeat(43);
  const root=await serve(t,createProxyServer({routerToken,providers:store,official,logger:{},adminFile:sessionFile(paths),models:buildCatalog(native).models}));
  const post=model=>localFetch(root+"/"+routerToken+"/v1/responses",{method:"POST",headers:{authorization:"Bearer gpt"},body:JSON.stringify({model,input:"ok"})});
  assert.equal((await post(OFFICIAL_FLASH)).status,402);
  assert.equal(seen.length,0);
  for (const model of [slug,"deepseek/deepseek-flash"]) assert.ok((await post(model)).ok);
  assert.equal(seen.length,2);
  for(const headers of seen){
    assert.equal(headers.authorization,"Bearer sample-gateway");
    assert.equal(headers["x-dsh-auth-token"],undefined);
  }
  store.update(store.list()[0],1,true);
  assert.equal((await post("deepseek/deepseek-flash")).status,404);
  assert.equal(officialCalls,1);
  const url=new URL(issueSession(sessionFile(paths),new URL(root).port));
  const state=await (await localFetch(root+"/manage/api/state",{headers:{authorization:"Bearer "+url.hash.slice(1)}})).json();
  assert.equal(state.official.source,"dsh");
  assert.doesNotMatch(JSON.stringify(state),/fake-session|sample-gateway/);
});

test("optional Harness adapter is read-only and rejects non-official destinations", async t => {
  const {paths}=fixture(t);
  let localAccount;
  try { ({localAccount}=await import("../adapters/dsh/index.mjs")); }
  catch(error){if(error.code==="ERR_MODULE_NOT_FOUND")return t.skip("Install optional DSH packages");throw error;}
  const account=localAccount(paths.stateDir);
  assert.equal(await account.configured(),false);
  assert.equal(await account.forRequest("https://api.deepseek.com/models"),undefined);
  await assert.rejects(account.forRequest("https://example.org/responses"));
  assert.equal(existsSync(join(paths.stateDir,".credentials.yaml")),false);
});
