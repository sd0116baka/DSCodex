import { readRouterConfig, writeRouterConfig, writeStoredKey, readStoredKey } from "./keys.mjs";
import { SettingsError } from "./providers.mjs";
import { DEEPSEEK_BASE_URL } from "./constants.mjs";

const catalog = DEEPSEEK_BASE_URL + "/models";
const responses = DEEPSEEK_BASE_URL + "/responses";

export class OfficialDeepSeek {
  constructor(paths, fallback = () => "", load = async () => (await import("../adapters/dsh/index.mjs")).localAccount()) {
    this.paths = paths;
    this.fallback = fallback;
    this.load = load;
    this.source = readRouterConfig(paths.keyFile).official_source ?? "key";
  }

  async account() {
    try {
      this.sdk ??= await this.load();
      return this.sdk;
    } catch {
      throw new SettingsError("未安装 DSH 适配器，请在 DSCodex 目录运行 npm ci --prefix adapters/dsh --ignore-scripts");
    }
  }

  apiKey() {
    const saved = readStoredKey(this.paths.keyFile);
    return this.source === "key" && readRouterConfig(this.paths.keyFile).official_source === "key"
      ? saved || this.fallback() : this.fallback() || saved;
  }

  async status() {
    const key = Boolean(this.apiKey());
    let dsh = "unchecked";
    if (this.source === "dsh") {
      try { dsh = await (await this.account()).configured() ? "stored" : "signed-out"; }
      catch { dsh = "unavailable"; }
    }
    return { source: this.source, key, dsh, ready: this.source === "dsh" ? dsh === "stored" : key };
  }

  async credential(url, source = this.source, key = "") {
    if (url !== responses && url !== catalog) throw new SettingsError("只允许请求 DeepSeek 官方接口");
    if (source === "dsh") {
      const account = await this.account();
      let credential;
      try { credential = await account.forRequest(url); }
      catch { throw new SettingsError("本地 DSH 授权读取失败，请检查 DSH 版本和账号状态"); }
      if (!credential) throw new SettingsError("请先在本机 DeepSeek Harness 登录");
      return credential;
    }
    if (source !== "key") throw new SettingsError("请选择官方认证方式");
    const value = key || this.apiKey();
    if (!value || !/^[\x21-\x7e]{1,8192}$/.test(value)) throw new SettingsError("请填写有效的官方 API Key");
    return { headers: { authorization: "Bearer " + value } };
  }

  async check({ source, key }, save = false) {
    const value = source === "key" && typeof key === "string" ? key.trim() : "";
    const auth = await this.credential(catalog, source, value);
    const result = await fetch(catalog, { headers: auth.headers, redirect: "error",
      signal: AbortSignal.timeout(15000) });
    if (!result.ok) {
      await result.body?.cancel();
      throw new SettingsError("官方模型列表请求失败 (HTTP " + result.status + ")，请检查授权");
    }
    const available = (await result.json()).data?.some(m => m.id === "deepseek-flash");
    if (!available) throw new SettingsError("此账号未返回 deepseek-flash 模型");
    if (save) {
      const settings = { ...readRouterConfig(this.paths.keyFile, { strict: true }), official_source: source };
      if (value) writeStoredKey(this.paths.keyFile, value, settings);
      else writeRouterConfig(this.paths.keyFile, settings);
      this.source = source;
    }
    return { source, available };
  }
}
