import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { encodeCredential, decodeCredential, readRouterConfig, writeRouterConfig } from "./keys.mjs";

export const providersPath = paths => join(paths.stateDir, "providers.json");
export const slugFor = (provider, model) => `dsc/${provider.id}/${model.id}`;
export const protocols = ["responses", "chat", "messages"];
export class SettingsError extends Error {}
function check(ok, message) {
  if (!ok) throw new SettingsError(message);
}
function label(s, max = 80) {
  check(typeof s === "string" && s.trim() && s.length <= max && !/[\x00-\x1f\x7f]/.test(s), "请检查名称或模型 ID");
  return s.trim();
}

function endpoint(value, proxy = false) {
  let url;
  try { url = new URL(value); } catch { throw new SettingsError("地址格式无效"); }
  const local = ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
  check(url.protocol === "https:" || (url.protocol === "http:" && (proxy || local)),
    "仅支持 HTTPS 地址和本机 HTTP 地址");
  check(!url.username && !url.password && !url.hash && !url.search && !/[?#]/.test(value),
    "地址不能包含账号、密码、查询参数或片段");
  if (proxy) check(url.pathname === "/", "代理地址只能包含协议、主机和端口");
  return url.href.replace(/\/+$/, "");
}

function normalizedModel(raw) {
  const id = label(raw.id, 180);
  check(/^[a-zA-Z0-9_][a-zA-Z0-9_./:+@-]*$/.test(id), "模型 ID 含有不支持的字符");
  const context = Number(raw.context ?? 128000);
  check(Number.isSafeInteger(context) && context >= 1024 && context <= 10000000, "上下文应在 1,024 到 10,000,000 之间");
  const output = Number(raw.output ?? Math.min(8192, context));
  check(Number.isSafeInteger(output) && output > 0 && output <= context, "最大输出应为正整数且不超过上下文");
  const effort = raw.effort ?? "off";
  check(["off", "low", "medium", "high", "xhigh", "max"].includes(effort), "推理档位无效");
  return { id, name: label(raw.name || id, 180), context, output, effort,
    vision: raw.vision === true, enabled: raw.enabled !== false };
}

function normalize(raw, previous, { loading = false, draft = false } = {}) {
  check(raw && typeof raw === "object" && Array.isArray(raw.models) && raw.models.length <= 2000, "模型列表无效");
  check(protocols.includes(raw.protocol), "未知接口协议");
  const id = previous?.id ?? randomBytes(8).toString("hex");
  check(/^[a-f0-9]{16}$/.test(id), "供应商标识无效");
  const base = endpoint(raw.base);
  const proxy = raw.proxy ? endpoint(raw.proxy, true) : "";
  const models = raw.models.map(normalizedModel);
  check(new Set(models.map(m => m.id)).size === models.length, "模型 ID 重复");
  check(new Set(models.filter(m => m.enabled).map(m => m.name)).size === models.filter(m => m.enabled).length, "已启用的模型显示名称重复");
  const name = label(raw.name || (draft ? new URL(base).hostname : ""));
  // Never reuse credentials for a new endpoint, including preview/test requests.
  const key = typeof raw.key === "string" ? raw.key.trim() : "";
  check(!key || /^[\x21-\x7e]{1,8192}$/.test(key), "API Key 格式无效");
  const credential = key && !loading ? encodeCredential(key) : previous?.base === base ? previous.credential : undefined;
  check(credential, "请填写 API Key。修改接口地址时需重新填写");
  return { id, name, protocol: raw.protocol, base, proxy, credential, models, enabled: raw.enabled !== false };
}

export class ProviderStore {
  constructor(file) {
    this.file = file;
    this.items = [];
    this.legacySlug = null;
    this.error = null;
    this.revision = 0;
    try {
      const { providers = [], legacySlug = null } = readRouterConfig(file, { strict: true });
      check(legacySlug === null || (typeof legacySlug === "string" && legacySlug.startsWith("dsc/")), "旧模型映射无效");
      this.legacySlug = legacySlug;
      this.items = providers.map(p => normalize(p, p, { loading: true }));
      check(new Set(this.items.map(p => p.id)).size === this.items.length, "重复的供应商");
    } catch {
      // Keep native routes alive, but never overwrite an unreadable store.
      this.error = "供应商配置读取失败，请检查 providers.json 后重新启动路由";
    }
  }

  migrateGateway(gateway, name) {
    check(gateway?.deepSeekKey && !this.legacySlug, "没有可迁移的旧网关，或已完成迁移");
    const p = this.prepare({ name: name || new URL(gateway.deepSeekBaseUrl).hostname,
      base: gateway.deepSeekBaseUrl, key: gateway.deepSeekKey, protocol: "responses",
      models: [{ id: gateway.functionGatewayModel, name: "DeepSeek Flash", context: 1048576,
        output: 65536, effort: "max", vision: true }] });
    check(!this.items.some(item => item.name === p.name), "供应商名称重复");
    const providers = [...this.items, p];
    const legacySlug = slugFor(p, p.models[0]);
    writeRouterConfig(this.file, { providers, legacySlug });
    this.items = providers;
    this.legacySlug = legacySlug;
    this.revision++;
    return legacySlug;
  }

  list() {
    return this.items.map(({ credential, ...record }) => structuredClone(record));
  }

  prepare(raw, draft = false) {
    check(!this.error, this.error);
    const previous = raw?.id ? this.items.find(p => p.id === raw.id) : undefined;
    check(!raw?.id || previous, "供应商已不存在，请刷新");
    return normalize(raw, previous, { draft });
  }

  update(raw, revision, remove = false) {
    check(!this.error, this.error);
    check(this.revision === revision, "配置已变更，请刷新后再试");
    const p = remove ? this.items.find(item => item.id === raw.id) : this.prepare(raw);
    check(p, "供应商不存在");
    const providers = this.items.filter(item => item.id !== p.id);
    if (!remove) {
      check(!providers.some(item => item.name === p.name), "供应商名称重复");
      const index = this.items.findIndex(item => item.id === p.id);
      providers.splice(index < 0 ? providers.length : index, 0, p);
    }
    writeRouterConfig(this.file, { providers, legacySlug: this.legacySlug });
    this.items = providers;
    this.revision++;
    return p.id;
  }

  *routes() {
    for (const provider of this.items) {
      if (!provider.enabled) continue;
      for (const model of provider.models) {
        if (model.enabled) yield { provider, model, slug: slugFor(provider, model) };
      }
    }
  }

  resolve(slug) {
    for (const route of this.routes()) if (route.slug === slug) return route;
    return null;
  }
}

export function providerHeaders(provider) {
  const key = decodeCredential(provider.credential);
  if (!key) throw new SettingsError("未设置 API Key");
  return provider.protocol === "messages"
    ? { "x-api-key": key, "anthropic-version": "2023-06-01" }
    : { authorization: "Bearer " + key };
}
