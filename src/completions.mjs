// Transcode the common text, image and client-side function subset. Native
// Responses calls bypass this codec. Namespace and patch conversion happens
// outside it, so the same function registry works for all three transports.
import { randomUUID } from "node:crypto";
import { SettingsError } from "./providers.mjs";

function parts(content, anthropic, vision) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return JSON.stringify(content ?? "");
  return content.flatMap(block => {
    if (block.type === "input_image") {
      if (!vision) throw new SettingsError("模型未启用图片输入，请开启图片支持或另开纯文字会话");
      const url = block.image_url;
      if (!anthropic) return [{ type: "image_url", image_url: { url } }];
      const data = /^data:(image\/[\w.+-]+);base64,(.*)$/s.exec(url);
      return [{ type: "image", source: data ? { type: "base64", media_type: data[1], data: data[2] } : { type: "url", url } }];
    }
    if (block.type === "input_file") throw new SettingsError("该协议暂不支持文件附件");
    return block.text ? [{ type: "text", text: block.text }] : [];
  });
}

export function completionBody(body, model, anthropic) {
  const messages = [];
  const system = body.instructions ? [body.instructions] : [];
  const items = Array.isArray(body.input) ? body.input : [{ role: "user", content: body.input }];
  let reasoning = "";
  for (const item of items) {
    if (item.type === "reasoning") {
      reasoning = item.content?.filter(b => b.type === "reasoning_text").map(b => b.text).join("") ?? "";
    } else if (item.type === "function_call") {
      const { name, call_id: id, arguments: args } = item;
      if (anthropic) {
        messages.push({ role: "assistant", content: [{ type: "tool_use", id, name, input: JSON.parse(args || "{}") }] });
      } else {
        const call = { id, type: "function", function: { name, arguments: args || "{}" } };
        messages.push({ role: "assistant", content: null, tool_calls: [call],
          ...(reasoning ? { reasoning_content: reasoning } : {}) });
      }
      reasoning = "";
    } else if (item.type === "function_call_output") {
      const output = parts(item.output, anthropic, model.vision);
      if (anthropic) {
        messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: item.call_id, content: output }] });
      } else {
        const images = Array.isArray(output) ? output.filter(b => b.type === "image_url") : [];
        const content = Array.isArray(output) ? output.map(b => b.text ?? "").join("\n") : output;
        messages.push({ role: "tool", tool_call_id: item.call_id, content: content || (images.length ? "Image follows" : "") });
        if (images.length) messages.push({ role: "user", content: images });
      }
    } else if (item.role) {
      const content = parts(item.content, anthropic, model.vision);
      if (!content.length) continue;
      if (["system", "developer"].includes(item.role)) {
        system.push(typeof content === "string" ? content : content.map(b => b.text).join("\n"));
      } else {
        if (item.role === "user") reasoning = "";
        messages.push({ role: item.role, content });
      }
    }
  }
  const result = { model: model.id, messages, stream: body.stream === true, max_tokens: model.output };
  if (system.length) {
    if (anthropic) result.system = system.join("\n\n");
    else messages.unshift({ role: "system", content: system.join("\n\n") });
  }
  if (model.effort !== "off") {
    if (anthropic) result.output_config = { effort: body.reasoning.effort };
    else result.reasoning_effort = body.reasoning.effort;
  }
  if (body.tools?.length) {
    result.tools = body.tools.map(({ name, description, parameters = { type: "object", properties: {} } }) =>
      anthropic ? { name, description, input_schema: parameters } : { type: "function", function: { name, description, parameters } });
    const choice = body.tool_choice;
    if (choice?.name) result.tool_choice = anthropic ? { type: "tool", name: choice.name } : { type: "function", function: { name: choice.name } };
    else if (typeof choice === "string") result.tool_choice = anthropic ? { type: choice === "required" ? "any" : choice } : choice;
  }
  return result;
}

async function* records(response) {
  if (!response.headers.get("content-type")?.includes("text/event-stream")) {
    yield await response.json();
    return;
  }
  let buffer = "";
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    buffer += chunk;
    let end;
    while ((end = /\r?\n\r?\n/.exec(buffer))) {
      const data = buffer.slice(0, end.index).split(/\r?\n/).filter(l => l.startsWith("data:")).map(l => l.slice(5).trimStart()).join("\n");
      buffer = buffer.slice(end.index + end[0].length);
      if (data === "[DONE]") return;
      if (data) yield JSON.parse(data);
    }
    if (buffer.length > 16777216) throw new Error("Oversized stream frame");
  }
  if (buffer.trim().startsWith("data:") && buffer.trim() !== "data: [DONE]") yield JSON.parse(buffer.trim().slice(5));
}

function uid(prefix) { return prefix + "_" + randomUUID().replaceAll("-", ""); }

export async function* completionEvents(response, slug, anthropic) {
  const output = [];
  const envelope = { id: uid("resp"), object: "response", created_at: Math.floor(Date.now() / 1000),
    model: slug, status: "in_progress", output };
  let number = 0;
  const event = (type, data) => ({ type: "response." + type, sequence_number: number++, ...data });
  yield event("created", { response: { ...envelope, output: [] } });
  const calls = new Map();
  let message, reason, finish, input = 0, generated = 0;
  function* append(text) {
    if (!text) return;
    if (!message) {
      message = { type: "message", role: "assistant", id: uid("msg"), status: "in_progress", content: [] };
      output.push(message);
      yield event("output_item.added", { output_index: 0, item: { ...message, content: [] } });
      message.content.push({ type: "output_text", text: "", annotations: [] });
      yield event("content_part.added", { output_index: 0, item_id: message.id, content_index: 0, part: { ...message.content[0] } });
    }
    message.content[0].text += text;
    yield event("output_text.delta", { output_index: 0, item_id: message.id, content_index: 0, delta: text });
  }
  function tool(index, id, name, args) {
    let call = calls.get(index);
    if (!call) {
      call = { type: "function_call", id: uid("fc"), name: "", arguments: "", call_id: "", status: "completed" };
      calls.set(index, call);
    }
    if (id) call.call_id = id;
    if (name) call.name += name;
    call.arguments += args ?? "";
  }
  for await (const r of records(response)) {
    if (r.error || r.type === "error") throw new Error("Upstream reported a stream error");
    const usage = r.usage ?? r.message?.usage ?? {};
    input = usage.input_tokens ?? usage.prompt_tokens ?? input;
    generated = usage.output_tokens ?? usage.completion_tokens ?? generated;
    if (!anthropic) {
      const c = r.choices?.[0];
      const delta = c?.delta ?? c?.message;
      if (delta?.reasoning_content) reason = (reason ?? "") + delta.reasoning_content;
      yield* append(delta?.content);
      for (const [i, t] of (delta?.tool_calls ?? []).entries()) tool(t.index ?? i, t.id, t.function?.name, t.function?.arguments);
      finish = c?.finish_reason ?? finish;
    } else {
      for (const [i, b] of (r.content ?? []).entries()) {
        if (b.type === "text") yield* append(b.text);
        if (b.type === "tool_use") tool(i, b.id, b.name, JSON.stringify(b.input));
      }
      const b = r.content_block;
      if (b?.type === "tool_use") tool(r.index, b.id, b.name, Object.keys(b.input ?? {}).length ? JSON.stringify(b.input) : "");
      if (b?.type === "text") yield* append(b.text);
      if (r.delta?.type === "text_delta") yield* append(r.delta.text);
      if (r.delta?.type === "input_json_delta") tool(r.index, null, null, r.delta.partial_json);
      finish = r.stop_reason ?? r.delta?.stop_reason ?? finish;
    }
  }
  if (!finish) throw new Error("Upstream closed before a finish reason");
  if (message) {
    const position = { output_index: 0, item_id: message.id, content_index: 0 };
    message.status = "completed";
    yield event("output_text.done", { ...position, text: message.content[0].text });
    yield event("content_part.done", { ...position, part: message.content[0] });
    yield event("output_item.done", { output_index: 0, item: message });
  }
  const truncated = ["length", "max_tokens", "content_filter", "refusal"].includes(finish);
  if (reason && calls.size && !truncated) {
    const item = { id: uid("rs"), type: "reasoning", summary: [], content: [{ type: "reasoning_text", text: reason }] };
    yield event("output_item.added", { output_index: output.length, item: { ...item, content: [] } });
    yield event("output_item.done", { output_index: output.length, item });
    output.push(item);
  }
  if (!truncated) for (const item of calls.values()) {
    item.arguments ||= "{}";
    if (!item.name || !item.call_id) throw new Error("Incomplete tool metadata");
    JSON.parse(item.arguments);
    const position = { output_index: output.length, item_id: item.id };
    yield event("output_item.added", { output_index: output.length, item: { ...item, status: "in_progress", arguments: "" } });
    yield event("function_call_arguments.delta", { ...position, delta: item.arguments });
    yield event("function_call_arguments.done", { ...position, arguments: item.arguments });
    yield event("output_item.done", { output_index: output.length, item });
    output.push(item);
  }
  envelope.status = truncated ? "incomplete" : "completed";
  if (truncated) envelope.incomplete_details = { reason: finish === "content_filter" ? "content_filter" : "max_output_tokens" };
  envelope.usage = { input_tokens: input, output_tokens: generated, total_tokens: input + generated };
  yield event(envelope.status, { response: envelope });
}

export async function* asSSE(events) {
  for await (const event of events) yield Buffer.from(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
}
