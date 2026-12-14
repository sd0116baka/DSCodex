import { existsSync } from "node:fs";
import { join } from "node:path";
import { readRouterConfig, readStoredKey } from "./keys.mjs";

export const gatewayFile = paths => join(paths.stateDir, "function-gateway.json");

export function gatewaySettings(base, model) {
  let url;
  try { url = new URL(base); } catch { /* Reject malformed URLs without logging them. */ }
  if (url?.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new Error("Use an HTTPS gateway base URL without embedded credentials, query or fragment");
  }
  if (typeof model !== "string" || !model.trim() || /\s/.test(model)) throw new Error("Expected a gateway model ID");
  return { base_url: url.href.replace(/\/+$/, ""), model };
}

// Keep the endpoint and credential together, separate from first-party keys.
// A missing or unreadable gateway key must never inherit DEEPSEEK_API_KEY.
export function gatewayOptions(paths) {
  const file = gatewayFile(paths);
  if (!existsSync(file)) return null;
  const config = readRouterConfig(file, { strict: true });
  const { base_url, model } = gatewaySettings(config.base_url, config.model);
  return { deepSeekKey: readStoredKey(file), deepSeekBaseUrl: base_url, functionGatewayModel: model };
}
