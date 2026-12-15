import { randomBytes, createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readRouterConfig, writeRouterConfig } from "./keys.mjs";
import { SettingsError } from "./providers.mjs";
import { providerModels, testProvider } from "./provider-http.mjs";

const assets = new Map([
  ["/manage/", ["index.html", "text/html"]],
  ["/manage/app.js", ["app.js", "text/javascript"]],
  ["/manage/app.css", ["app.css", "text/css"]],
]);
export const sessionFile = paths => join(paths.stateDir, "admin-session.json");
const digest = value => createHash("sha256").update(value).digest("hex");

export function issueSession(file, port) {
  const secret = randomBytes(32).toString("base64url");
  writeRouterConfig(file, { hash: digest(secret), expires: Date.now() + 8 * 3600000 });
  return `http://127.0.0.1:${port}/manage/#${secret}`;
}

function authorized(request, file) {
  const auth = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.authorization ?? "");
  if (!auth) return false;
  const { hash, expires } = readRouterConfig(file);
  return expires > Date.now() && typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash)
    && timingSafeEqual(Buffer.from(hash), Buffer.from(digest(auth[1])));
}

export async function handleAdmin(req, res, { pathname, store, file, official, getBuiltins, changed, readBody, json }) {
  const host = "127.0.0.1:" + req.socket.localPort;
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
  if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== "http://" + host)) {
    return json(res, 403, { error: "仅允许本机管理页请求" });
  }
  if (req.method === "GET" && assets.has(pathname)) {
    const [name, type] = assets.get(pathname);
    const bytes = readFileSync(new URL("./ui/" + name, import.meta.url));
    res.writeHead(200, { "content-type": type + "; charset=utf-8" });
    return res.end(bytes);
  }
  if (!authorized(req, file)) return json(res, 401, { error: "请在终端运行 dscodex ui 重新打开管理页" });
  const state = async () => ({ official: await official?.status(), providers: store.list(), revision: store.revision, builtins: getBuiltins(), warning: store.error });
  if (req.method === "GET" && pathname === "/manage/api/state") return json(res, 200, await state());
  if (req.method !== "POST" || req.headers["content-type"] !== "application/json") return json(res, 405, {});
  const start = Date.now();
  try {
    const data = JSON.parse(await readBody(req, 2 * 1024 * 1024));
    if (official && ["/manage/api/official-check", "/manage/api/official-save"].includes(pathname)) {
      const save = pathname.endsWith("-save");
      await official.check(data, save);
      return json(res, 200, save ? await state() : { available: true });
    }
    const { provider, revision } = data;
    if (pathname === "/manage/api/save" || pathname === "/manage/api/delete") {
      const id = store.update(provider, revision, pathname.endsWith("delete"));
      changed();
      return json(res, 200, { ...await state(), id });
    }
    const draft = store.prepare(provider, true);
    if (pathname === "/manage/api/discover") {
      const ids = await providerModels(draft, AbortSignal.timeout(18000));
      return json(res, 200, { ids });
    }
    if (pathname === "/manage/api/test") {
      const model = draft.models.find(m => m.id === data.model);
      if (!model) throw new SettingsError("请选择一个模型");
      await testProvider(draft, model);
      return json(res, 200, { elapsed: Date.now() - start });
    }
    return json(res, 404, {});
  } catch (error) {
    const message = error instanceof SettingsError ? error.message : "操作失败，请检查接口地址、网络和本地文件权限";
    return json(res, 400, { error: message });
  }
}
