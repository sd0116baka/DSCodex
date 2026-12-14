import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { translateRequest, translateResponse, translateStream } from "../src/function-tools.mjs";
import { gatewayFile, gatewayOptions, gatewaySettings } from "../src/function-gateway.mjs";
import { writeStoredKey, deleteStoredKey } from "../src/keys.mjs";
import { createProxyServer } from "../src/proxy.mjs";

const custom = { type: "custom", name: "apply_patch" };
const search = { type: "tool_search", execution: "client", parameters: {
  type: "object", properties: { query: { type: "string" } }, required: ["query"],
} };
const patch = '*** Begin Patch\n*** Add File: hello.txt\n+你好 "🌍"\\\n*** End Patch';
const call = (name, args, id) => ({
  type: "function_call", name, arguments: JSON.stringify(args), call_id: id, id: "item_" + id, status: "completed",
});

test("native patch and client search calls survive replay and nested tool discovery", () => {
  const body = { tools: [custom, search], tool_choice: custom, input: [] };
  const registry = translateRequest(body);
  assert.deepEqual(body.tool_choice, { type: "function", name: "apply_patch" });
  assert.deepEqual(body.tools.map(t => t.type), ["function", "function"]);
  assert.deepEqual(body.tools[0].parameters.required, ["input"]);
  assert.deepEqual(body.tools[1].parameters, search.parameters);
  const calls = [call("apply_patch", { input: patch }, "c"), call("tool_search", { query: "pear" }, "s")];
  const [c, s] = translateResponse({ output: calls }, registry).output;
  assert.equal(c.type, "custom_tool_call");
  assert.equal(c.input, patch);
  assert.equal(s.type, "tool_search_call");
  assert.equal(s.execution, "client");
  assert.deepEqual(s.arguments, { query: "pear" });
  const tools = ["a", "b", "very_long_".repeat(12)].map(name => ({
    type: "namespace", name, tools: [{ type: "function", name: "pear", defer_loading: true, parameters: { type: "object" } }],
  }));
  const result = { type: "tool_search_output", execution: "client", call_id: "s", tools };
  const replay = { tools: [custom, search], input: [c,
    { type: "custom_tool_call_output", call_id: "c", output: "changed" }, s, result, result] };
  const next = translateRequest(replay);
  assert.deepEqual(replay.input.map(i => i.type), [
    "function_call", "function_call_output", "function_call", "function_call_output", "function_call_output",
  ]);
  assert.equal(JSON.parse(replay.input[0].arguments).input, patch);
  const aliases = JSON.parse(replay.input[3].output).tools;
  assert.equal(new Set(aliases).size, 3);
  assert.equal(replay.tools.length, 5);
  assert.ok(replay.tools.every(t => !t.defer_loading && t.name.length <= 64));
  const nsCalls = aliases.map((alias, i) => call(alias, {}, String(i)));
  const output = translateResponse({ output: nsCalls }, next).output;
  assert.deepEqual(output.map(i => i.namespace), tools.map(t => t.name));
  assert.deepEqual(output.map(i => i.name), ["pear", "pear", "pear"]);
  const history = { input: output };
  translateRequest(history);
  assert.deepEqual(history.input, nsCalls);
  assert.deepEqual(translateResponse({ output: nsCalls }, registry).output, nsCalls);
});

test("stream decodes interleaved calls, split UTF-8, CRLF and final response exactly once", async () => {
  const registry = translateRequest({ tools: [custom, search] });
  const items = [call("apply_patch", { input: patch }, "c"), call("tool_search", { query: "梨" }, "s")];
  const events = [
    ...items.map((item, output_index) => ({ type: "response.output_item.added", output_index, item: { ...item, arguments: "" } })),
    { type: "response.function_call_arguments.delta", output_index: 0, delta: '{"input":' },
    { type: "response.output_text.delta", output_index: 2, delta: "你好" },
    ...items.map((item, output_index) => ({ type: "response.function_call_arguments.done", output_index, arguments: item.arguments })),
    ...items.map((item, output_index) => ({ type: "response.output_item.done", output_index, item })),
    { type: "response.completed", response: { output: items, usage: { total_tokens: 22 } } },
  ];
  const bytes = Buffer.from(events.map((e, sequence_number) =>
    "event: " + e.type + "\r\ndata: " + JSON.stringify({ ...e, sequence_number }) + "\r\n\r\n").join("") + "data: [DONE]");
  const chunks = Array.from(bytes, byte => Buffer.from([byte]));
  let text = "";
  for await (const part of translateStream(chunks, registry)) text += part;
  assert.ok(text.endsWith("data: [DONE]\n\n"));
  assert.ok(!text.includes("function_call_arguments"));
  const out = text.split("\n").filter(l => l.startsWith("data: {")).map(l => JSON.parse(l.slice(6)));
  assert.deepEqual(out.map(e => e.sequence_number), out.map((_, i) => i));
  assert.equal(out.find(e => e.type === "response.custom_tool_call_input.delta").delta, patch);
  assert.equal(out.find(e => e.type === "response.custom_tool_call_input.done").input, patch);
  assert.equal(out.find(e => e.type === "response.output_text.delta").delta, "你好");
  const done = out.filter(e => e.type === "response.output_item.done").map(e => e.item);
  assert.deepEqual(done, out.at(-1).response.output);
  assert.equal(done[1].arguments.query, "梨");
  assert.equal(out.at(-1).response.usage.total_tokens, 22);
});

test("invalid arguments and ambiguous tool names cannot execute custom tools", () => {
  const registry = translateRequest({ tools: [custom, search] });
  assert.throws(() => translateResponse({ output: [call("apply_patch", {}, "c")] }, registry), /string/);
  assert.throws(() => translateResponse({ output: [call("tool_search", [], "c")] }, registry), /JSON object/);
  assert.throws(() => translateRequest({ tools: [custom, { type: "function", name: "apply_patch" }] }), /Ambiguous/);
});

test("gateway credentials are scoped to HTTPS and remain separate from native keys", t => {
  const paths = { stateDir: mkdtempSync(join(tmpdir(), "dscodex-gateway-")) };
  t.after(() => rmSync(paths.stateDir, { recursive: true, force: true }));
  assert.equal(gatewayOptions(paths), null);
  for (const base of ["http://example.org", "https://example.org/?key=123", "https://user:pass@example.org"]) {
    assert.throws(() => gatewaySettings(base, "flash"), /HTTPS/);
  }
  writeStoredKey(gatewayFile(paths), "test-key", gatewaySettings("https://example.org/v1/", "flash"));
  assert.deepEqual(gatewayOptions(paths), {
    deepSeekBaseUrl: "https://example.org/v1", functionGatewayModel: "flash", deepSeekKey: "test-key",
  });
  deleteStoredKey(gatewayFile(paths));
  assert.equal(gatewayOptions(paths).deepSeekKey, "");
});

test("gateway and GPT keep separate headers, endpoints, models and response formats", async t => {
  const requests = [];
  const upstream = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ headers: req.headers, url: req.url, body: JSON.parse(Buffer.concat(chunks)) });
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ output: [call("apply_patch", { input: patch }, "p")] }));
  });
  async function listen(server) {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => { server.closeAllConnections(); server.close(); });
    return "http://127.0.0.1:" + server.address().port;
  }
  const url = await listen(upstream);
  const routerToken = "A".repeat(43);
  const proxy = await listen(createProxyServer({
    deepSeekKey: "gateway-test", deepSeekBaseUrl: url + "/v1", functionGatewayModel: "example-flash",
    chatGptBaseUrl: url, routerToken, logger: {},
  }));
  const send = async model => {
    const res = await fetch(proxy + "/" + routerToken + "/v1/responses", {
      method: "POST", headers: { authorization: "Bearer gpt-test", "chatgpt-account-id": "account" },
      body: JSON.stringify({ model, tools: [custom, search], input: "ok" }),
    });
    return (await res.json()).output[0];
  };
  assert.equal((await send("deepseek/deepseek-flash")).input, patch);
  assert.equal((await send("gpt-example")).type, "function_call");
  assert.deepEqual(requests.map(r => [r.url, r.headers.authorization, r.headers["chatgpt-account-id"],
    r.body.model, r.body.tools.map(x => x.type)]), [
    ["/v1/responses", "Bearer gateway-test", undefined, "example-flash", ["function", "function"]],
    ["/responses", "Bearer gpt-test", "account", "gpt-example", ["custom", "tool_search"]],
  ]);
});
