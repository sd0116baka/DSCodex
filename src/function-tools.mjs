import { createHash } from "node:crypto";
import { StringDecoder } from "node:string_decoder";

// One registry per Responses request. Never infer a tool type by parsing a
// model-supplied name, or reuse a discovery result from a different thread.
function identity(type, namespace, name) {
  return JSON.stringify([type, namespace ?? "", name]);
}

function wireName(type, namespace, name) {
  const readable = namespace ? `${namespace}__${name}` : name;
  // Keep native names readable for model instructions. Qualify namespaced
  // tools deterministically even when different namespaces share a suffix.
  if (!namespace && /^[A-Za-z0-9_-]{1,64}$/.test(readable)) return readable;
  const hash = createHash("sha256").update(identity(type, namespace, name)).digest("hex").slice(0, 16);
  return readable.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 47) + "_" + hash;
}

function objectArgs(text) {
  try {
    const args = JSON.parse(text);
    if (args && typeof args === "object" && !Array.isArray(args)) return args;
  } catch { /* Never log the model's tool arguments. */ }
  throw new Error("Expected a JSON object for a translated tool call");
}

function restore(item, registry, start = false) {
  if (item?.type !== "function_call") return item;
  const tool = registry.get(item.name);
  if (!tool) return item;
  const { arguments: args, name, ...base } = item;
  const scope = tool.namespace ? { namespace: tool.namespace } : {};
  if (tool.type === "tool_search") {
    return { ...base, type: "tool_search_call", execution: "client", arguments: start ? {} : objectArgs(args) };
  }
  if (tool.type === "custom") {
    const input = start ? "" : objectArgs(args).input;
    if (typeof input !== "string") throw new Error("Expected a string custom tool input");
    return { ...base, ...scope, type: "custom_tool_call", name: tool.name, input };
  }
  return { ...item, ...scope, name: tool.name };
}

export function translateRequest(body) {
  const registry = new Map();
  const functions = new Map();
  function expose(tool, namespace) {
    if (tool.type === "namespace") return tool.tools.flatMap(t => expose(t, tool.name));
    if (tool.type === "tool_search" && tool.execution !== "client") return [];
    if (!["function", "custom", "tool_search"].includes(tool.type)) return [];
    const name = tool.type === "tool_search" ? "tool_search" : tool.name;
    const alias = wireName(tool.type, namespace, name);
    const previous = registry.get(alias);
    if (previous && (previous.name !== name || previous.namespace !== namespace || previous.type !== tool.type)) {
      throw new Error("Ambiguous function tool name");
    }
    registry.set(alias, { type: tool.type, name, namespace });
    const fn = { type: "function", name: alias, description: tool.description ?? "", parameters: tool.parameters };
    if (tool.type === "custom") {
      fn.description += "\nSupply the complete raw tool input in the input string, including line breaks.";
      fn.parameters = { type: "object", properties: { input: { type: "string" } }, required: ["input"], additionalProperties: false };
    } else if (tool.type === "tool_search") {
      fn.parameters ??= { type: "object", properties: { query: { type: "string" } }, required: ["query"] };
    } else if (tool.strict != null) fn.strict = tool.strict;
    functions.set(alias, fn);
    return [alias];
  }

  for (const tool of body.tools ?? []) expose(tool);
  // Codex supplies the definitions only in tool_search_output on later
  // turns. Load them into tools, not just into the text seen by the model.
  if (Array.isArray(body.input)) {
    body.input = body.input.flatMap(item => {
      if (item.type === "tool_search_output" && item.execution === "client") {
        const names = (item.tools ?? []).flatMap(t => expose(t));
        return [{ type: "function_call_output", call_id: item.call_id, output: JSON.stringify({ tools: names }) }];
      }
      if (item.type === "tool_search_call" && item.execution === "client") {
        return [{ type: "function_call", call_id: item.call_id, name: "tool_search", arguments: JSON.stringify(item.arguments) }];
      }
      if (item.type === "custom_tool_call") {
        return [{ type: "function_call", call_id: item.call_id, name: wireName("custom", item.namespace, item.name),
          arguments: JSON.stringify({ input: item.input }) }];
      }
      if (item.type === "custom_tool_call_output") return [{ ...item, type: "function_call_output" }];
      if (item.type === "function_call") {
        const { namespace, ...call } = item;
        return [{ ...call, name: wireName("function", namespace, item.name) }];
      }
      if (item.role || ["message", "reasoning", "function_call_output"].includes(item.type)) return [item];
      return [];
    });
  }
  if (functions.size) body.tools = [...functions.values()];
  else {
    delete body.tools;
    delete body.tool_choice;
  }
  const choice = body.tool_choice;
  if (choice && typeof choice === "object" && ["function", "custom", "tool_search"].includes(choice.type)) {
    body.tool_choice = { type: "function", name: wireName(choice.type, choice.namespace,
      choice.type === "tool_search" ? "tool_search" : choice.name) };
  }
  return registry;
}

export function translateResponse(response, registry) {
  if (!Array.isArray(response?.output)) return response;
  return { ...response, output: response.output.map(item => restore(item, registry)) };
}

// Function argument chunks are fragments of an escaped JSON envelope, not
// fragments of the original patch. Decode only the complete argument value.
function translateEvent(event, registry, pending) {
  const index = event.output_index;
  if (event.type === "response.output_item.added" || event.type === "response.output_item.done") {
    const added = event.type.endsWith(".added");
    const item = restore(event.item, registry, added);
    if (added && ["custom_tool_call", "tool_search_call"].includes(item.type)) pending.set(index, item);
    if (!added) pending.delete(index);
    return [{ ...event, item }];
  }
  if (event.type?.startsWith("response.function_call_arguments.") && pending.has(index)) {
    const item = pending.get(index);
    if (item.type === "tool_search_call" || !event.type.endsWith(".done")) return [];
    const input = objectArgs(event.arguments).input;
    if (typeof input !== "string") throw new Error("Malformed custom tool input");
    const { arguments: args, ...base } = event;
    return [
      { ...base, type: "response.custom_tool_call_input.delta", delta: input },
      { ...base, type: "response.custom_tool_call_input.done", input },
    ];
  }
  return [event.response ? { ...event, response: translateResponse(event.response, registry) } : event];
}

export async function* translateStream(stream, registry) {
  const decoder = new StringDecoder("utf8");
  const pending = new Map();
  let buffer = "";
  let sequence = 0;
  function frame(raw) {
    const lines = raw.split(/\r?\n/);
    const data = lines.filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
    if (!data || data === "[DONE]") return raw + "\n\n";
    let parsed;
    try { parsed = JSON.parse(data); } catch { throw new Error("Invalid Responses stream event"); }
    return translateEvent(parsed, registry, pending).map(event => {
      if (event.sequence_number != null) event.sequence_number = sequence++;
      return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
    }).join("");
  }
  for await (const chunk of stream) {
    buffer += decoder.write(chunk);
    let separator;
    while ((separator = /\r?\n\r?\n/.exec(buffer))) {
      const raw = buffer.slice(0, separator.index);
      buffer = buffer.slice(separator.index + separator[0].length);
      const converted = frame(raw);
      if (converted) yield converted;
    }
    if (buffer.length > 64 * 1024 * 1024) throw new Error("Responses event exceeds buffer limit");
  }
  buffer += decoder.end();
  if (buffer.trim()) yield frame(buffer);
}
