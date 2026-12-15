import http from "node:http";
import https from "node:https";
import { Readable } from "node:stream";
import { providerHeaders, SettingsError } from "./providers.mjs";
import { completionBody, completionEvents, asSSE } from "./completions.mjs";

export const modelPath = { responses: "/responses", chat: "/chat/completions", messages: "/messages" };

// A dedicated agent prevents pooling across credentials or inheriting GPT's
// environment proxy. No redirects, user-controlled paths or Codex headers.
export async function providerRequest(provider, body, signal) {
  const path = body ? modelPath[provider.protocol] : "/models";
  const url = new URL(provider.base + path);
  const transport = url.protocol === "https:" ? https : http;
  const proxyEnv = provider.proxy ? { HTTP_PROXY: provider.proxy, HTTPS_PROXY: provider.proxy } : {};
  const agent = new transport.Agent({ proxyEnv, keepAlive: false });
  const headers = { ...providerHeaders(provider), accept: body?.stream ? "text/event-stream" : "application/json",
    "accept-encoding": "identity" };
  const payload = body ? Buffer.from(JSON.stringify(body)) : undefined;
  if (payload) {
    headers["content-type"] = "application/json";
    headers["content-length"] = payload.length;
  }
  return new Promise((resolve, reject) => {
    const req = transport.request(url, { headers, method: body ? "POST" : "GET", signal, agent }, res => {
      const type = res.headers["content-type"] ?? "application/json";
      if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300 || res.statusCode === 204) {
        res.destroy();
        reject(new SettingsError("供应商返回 HTTP " + res.statusCode + "，请检查协议、地址、模型和密钥"));
        return;
      }
      resolve(new Response(Readable.toWeb(res), { status: res.statusCode, headers: { "content-type": type } }));
    });
    const timer = setTimeout(() => req.destroy(new Error("Provider connection timed out")), 120000);
    timer.unref();
    req.on("close", () => { clearTimeout(timer); agent.destroy(); });
    req.setTimeout(120000, () => req.destroy(new Error("Provider idle timeout")));
    req.on("response", () => clearTimeout(timer));
    req.on("error", reject);
    req.end(payload);
  });
}

export async function providerModels(provider, signal) {
  const res = await providerRequest(provider, null, signal);
  let size = 0;
  const chunks = [];
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > 16 * 1024 * 1024) throw new SettingsError("模型目录超过 16 MB");
    chunks.push(chunk);
  }
  const json = JSON.parse(Buffer.concat(chunks).toString());
  const data = Array.isArray(json) ? json : json.data ?? json.models;
  if (!Array.isArray(data)) throw new SettingsError("未识别模型目录，请手动填写模型 ID");
  const ids = data.map(m => typeof m === "string" ? m : m?.id).filter(id => typeof id === "string" && /^[\w][\w./:+@-]{0,179}$/.test(id));
  if (!ids.length) throw new SettingsError("模型列表为空，请手动填写模型 ID");
  return [...new Set(ids)].slice(0, 2000);
}

export async function inferProvider({ provider, model, slug }, body, signal) {
  const messages = provider.protocol === "messages";
  const native = provider.protocol === "responses";
  body.model = model.id;
  if (model.effort === "off") delete body.reasoning;
  if (native) {
    body.max_output_tokens = Math.min(body.max_output_tokens || model.output, model.output);
    for (const field of ["include", "prompt_cache_key", "text", "truncation", "client_metadata", "safety_identifier"]) delete body[field];
  }
  const res = await providerRequest(provider, native ? body : completionBody(body, model, messages), signal);
  if (native) return res;
  const events = completionEvents(res, slug, messages);
  if (body.stream) return new Response(Readable.toWeb(Readable.from(asSSE(events), { objectMode: false })), {
    headers: { "content-type": "text/event-stream" },
  });
  let result;
  for await (const event of events) if (event.response) result = event.response;
  return Response.json(result);
}

export async function testProvider(provider, model) {
  const signal = AbortSignal.timeout(35000);
  const res = await inferProvider({ provider, model, slug: model.id }, {
    input: "Reply with OK only.", stream: true, store: false, max_output_tokens: 128,
    reasoning: { effort: model.effort },
  }, signal);
  let content = "";
  for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) {
    content += chunk;
    if (content.length > 2e6) throw new SettingsError("测试结果过大");
  }
  const frames = content.split(/\r?\n/).filter(l => l.startsWith("data:") && l.slice(5).trim() !== "[DONE]");
  const output = frames.length ? frames.map(l => JSON.parse(l.slice(5))).find(e => e.type === "response.completed")?.response : JSON.parse(content);
  if (!output?.output?.some(o => o.type === "message" && o.content?.some(c => c.text?.trim()))) {
    throw new SettingsError("未收到完整文字回复，请检查模型的流式输出支持");
  }
}
