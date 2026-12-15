const $ = id => document.getElementById(id);
const token = location.hash.slice(1) || sessionStorage.getItem("session");
if (token) sessionStorage.setItem("session", token);
history.replaceState(null, "", location.pathname);
$("host").textContent = location.host;
const esc = s => String(s ?? "").replace(/[&<>"']/g, ch => "&#" + ch.charCodeAt(0) + ";");
const icons = {
  stack: "m3 7 9-5 9 5-9 5-9-5 M3 12l9 5 9-5 M3 17l9 5 9-5",
  add: "M12 4v16M4 12h16",
  grid: "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z",
  box: "M3 4h18v7H3zM3 14h18v6H3zM7 7h1M7 17h1",
  cloud: "M6 18a4 4 0 0 1-1-8 7 7 0 0 1 14 0 4 4 0 0 1-1 8z",
  refresh: "M4 10a8 8 0 0 1 14-4l2 3m0-6v6h-6M20 14a8 8 0 0 1-14 4l-2-3m0 6v-6h6",
  remove: "M3 6h18M6 6l1 15h10l1-15M9 6V3h6v3M10 10v7M14 10v7",
};
const icon = name => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${icons[name]}"/></svg>`;
const protocols = { responses:"OpenAI Responses", chat:"OpenAI Chat Completions", messages:"Anthropic Messages" };
const number = n => n ? Number(n).toLocaleString("en-US") : "—";
const checked = b => b ? "checked" : "";
const options = (list, selected) => Object.entries(list).map(([value, title]) =>
  `<option value="${value}" ${value === selected ? "selected" : ""}>${esc(title)}</option>`).join("");
let state, selected, draft, dirty = false, busy = false, query = "", open = -1, timer;
const labels = { gpt: "ChatGPT", ds: "DeepSeek 官方" };
const builtins = id => state.builtins.filter(m => id === "ds" ? m.deepseek : !m.deepseek);
function flash(message, error = false) {
  clearTimeout(timer);
  $("notice").hidden = false;
  $("notice").textContent = message;
  $("notice").className = error ? "error" : "";
  timer = setTimeout(() => $("notice").hidden = true, error ? 6500 : 3500);
}
async function api(action, payload) {
  const res = await fetch("/manage/api/" + action, {
    method: payload ? "POST" : "GET",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: payload ? JSON.stringify(payload) : undefined,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || "操作失败");
  return data;
}
function confirmAction(title, body, label) {
  const d = $("confirm");
  d.querySelector("h2").textContent = title;
  d.querySelector("p").textContent = body;
  $("yes").textContent = label;
  $("yes").onclick = () => d.close("yes");
  $("no").onclick = () => d.close("no");
  d.returnValue = "";
  d.showModal();
  return new Promise(resolve => d.onclose = () => resolve(d.returnValue === "yes"));
}
function navigate(id) {
  selected = id;
  labels.ds = state.official ? "DeepSeek 官方" : "DeepSeek 网关";
  query = "";
  open = -1;
  dirty = false;
  draft = id === "new" ? { name:"", protocol:"responses", base:"", proxy:"", enabled:true, models:[] }
    : structuredClone(state.providers.find(p => p.id === id));
  const item = (id, label, pic, count = "") => `<button data-nav="${id}" class="${id === selected ? "selected" : ""} ${id === "new" ? "new" : ""}">${icon(pic)}<span>${esc(label)}</span><small>${count}</small></button>`;
  $("nav").innerHTML = item("all", "全部模型", "grid", allModels().length) +
    '<h3>现有连接</h3>' + item("gpt", "ChatGPT", "cloud", builtins("gpt").length) + item("ds", labels.ds, "stack", builtins("ds").length) +
    '<h3>自定义供应商</h3>' + state.providers.map(p => item(p.id, p.name, "box", p.enabled ? p.models.filter(m => m.enabled).length : "已停用")).join("") +
    item("new", "添加供应商", "add");
  render();
  window.scrollTo(0, 0);
}
function allModels() {
  return [...state.builtins.map(m => ({ ...m, builtin:m.deepseek ? "ds" : "gpt", provider: labels[m.deepseek ? "ds" : "gpt"] })),
    ...state.providers.filter(p => p.enabled).flatMap(p => p.models.filter(m => m.enabled).map(m => ({ ...m, provider:p.name })))];
}
function officialSettings() {
  const auth = state.official;
  if (!auth || selected !== "ds") return "";
  const dsh = auth.source === "dsh";
  const status = auth.ready ? (dsh ? "已检测到 DSH 登录" : "已配置 API Key") :
    (dsh ? "未检测到可用的 DSH 登录" : "待配置");
  return `<section class="panel">
    <div class="line"><h2>官方连接</h2><span class="tag">${status}</span></div>
    <p>api.deepseek.com · ${dsh ? "当前使用本地 DSH 账号" : "当前使用官方 API Key"}</p>
    <div class="fields">
      <label>认证方式<select id="official-source">${options({dsh:"本地 DSH 账号", key:"官方 API Key"},auth.source)}</select></label>
      <label id="official-secret" ${dsh ? "hidden" : ""}>官方 API Key<input type="password" autocomplete="new-password" id="official-key" placeholder="${auth.key ? "留空沿用现有密钥" : "输入 DeepSeek 官方密钥"}"></label>
    </div>
    <p id="dsh-note" ${dsh ? "" : "hidden"}>登录和退出在本机 DeepSeek Harness 中进行。每次请求使用当前登录，DSCodex 不保存 DSH 登录令牌。</p>
    <p>验证授权只查询官方模型列表。余额不足时可在 Codex 菜单手动选择第三方线路。</p>
    <div class="line official-actions"><span id="auth-result" role="status"></span><div class="bar">
    <button data-action="official-check">验证授权</button><button class="primary" data-action="official-save">保存认证方式</button>
    </div></div>
  </section>`;
}
function render() {
  const count = allModels().length;
  const title = draft ? (draft.id ? draft.name : "添加供应商") : labels[selected] || "全部模型";
  let note = selected === "all" ? `${state.providers.filter(p => p.enabled).length + 2} 个连接 · ${count} 个菜单模型` :
    selected === "gpt" ? "沿用 Codex 的 ChatGPT 订阅登录，登录和默认模型在 Codex 中管理。" :
    state.official ? "此设置只影响 DeepSeek 官方模型，第三方线路在左侧单独管理。" :
    "正在使用旧版网关。请先运行 dscodex gateway migrate 完成迁移。";
  if (draft) note = "每个供应商单独保存密钥。只将所选模型的请求发送到该地址。";
  $("view").innerHTML = `<div class="heading"><div><h1>${esc(title)}</h1><p>${note}</p></div>
  ${draft ? '<label class="switch-label"><input type="checkbox" data-field="enabled" ' + checked(draft.enabled) + '>启用供应商</label>' :
    '<button class="primary" data-nav="new">' + icon("add") + '添加供应商</button>'}</div>
  ${officialSettings()}
  ${state.warning ? '<p class="danger">' + esc(state.warning) + '</p>' : ""}
  ${draft ? `<section class="panel"><div class="line"><h2>连接设置</h2><span class="caption">密钥仅保存在本机</span></div>
    <div class="fields">
    <label>供应商名称<input data-field="name" value="${esc(draft.name)}" maxlength="80" placeholder="如 工作账号"></label>
    <label>接口协议<select data-field="protocol">${options(protocols, draft.protocol)}</select></label>
    <label class="wide">基础地址 · Base URL<input data-field="base" value="${esc(draft.base)}" placeholder="https://api.example.com/v1" spellcheck="false"></label>
    <label>API Key<input type="password" autocomplete="new-password" data-field="key" placeholder="${draft.id ? "已保存，留空保留原密钥" : "输入供应商密钥"}"></label>
    <label>独立代理 · 选填<input data-field="proxy" value="${esc(draft.proxy)}" placeholder="留空直连，或填 http://127.0.0.1:端口"></label>
    </div><p id="path"></p></section>
    <div class="line"><h2>模型 <span id="total" class="count"></span></h2>
    <div class="bar"><button data-action="manual">${icon("add")}手动添加</button><button data-action="discover">${icon("refresh")}获取模型</button></div></div>` : ""}
  <div class="line toolbar"><input id="query" type="search" placeholder="搜索模型或 ID" aria-label="搜索模型或 ID">
    ${draft ? '<div class="bar"><button class="flat" data-action="enable">启用筛选结果</button><button class="flat" data-action="disable">停用筛选结果</button></div>' :
    '<span class="caption" id="total"></span>'}</div>
  <div class="list" id="list"></div>
  ${draft ? `<div class="line savebar">
    ${draft.id ? '<button class="flat danger" data-action="delete">删除供应商</button>' : ""}
    <p>切换模型会将对话上下文发给所选供应商。</p><div class="bar">
    <button data-action="test">测试连接</button>
    <button class="primary" data-action="save">保存配置</button></div></div>` : ""}
  <p>保存后路由立即生效。若 Codex 菜单未刷新，请重启桌面端并新建对话。</p>`;
  updatePath();
  renderList();
}
function updatePath() {
  if (!draft) return;
  const part = { chat:"/chat/completions", responses:"/responses", messages:"/messages" }[draft.protocol];
  $("path").textContent = "请求路径 " + (draft.base.replace(/\/+$/, "") || "基础地址") + part + " · 获取模型会请求 /models";
}
function matches(m) {
  return [m.name, m.id, m.provider, m.upstream].join(" ").toLowerCase().includes(query.toLowerCase());
}
function renderList() {
  const list = draft ? draft.models : allModels().filter(m => selected === "all" || m.builtin === selected);
  const visible = list.map((m, i) => ({ m, i })).filter(({m}) => matches(m));
  $("total").textContent = draft ? `已启用 ${list.filter(m=>m.enabled).length} / ${list.length}` : `${visible.length} 个模型`;
  const heading = (draft ? ["名称 / ID", "上下文", "启用", "操作"] : ["名称 / ID", "供应商", "上下文", "输入"]).map((s,i) =>
    `<div class="${i===3?"right":""}">${s}</div>`).join("");
  $("list").innerHTML = visible.length ? '<div class="table-row top ' + (draft ? 'editable' : '') + '">' + heading + '</div>' +
    visible.map(({m,i}) => {
      const name = `<div><strong>${esc(m.name || m.id || "新模型")}</strong><small>${esc(m.upstream || m.id)}</small></div>`;
      if (!draft) return `<div class="entry"><div class="table-row">${name}<div><span class="tag">${esc(m.provider)}</span></div><span>${number(m.context)}</span><span class="right">${m.vision ? "图文" : "文本"}</span></div></div>`;
      return `<div class="entry" data-index="${i}"><div class="table-row editable">${name}<span>${number(m.context)}</span>
        <input data-model="enabled" type="checkbox" aria-label="启用 ${esc(m.id)}" ${checked(m.enabled)}>
        <div class="right bar"><button class="flat" data-action="edit">${open===i?"收起":"设置"}</button>
        <button class="flat danger icon" data-action="remove" aria-label="移除模型">${icon("remove")}</button></div></div>
        ${open===i ? `<div class="options"><div class="fields">
        <label>模型 ID<input data-model="id" value="${esc(m.id)}" placeholder="填写上游模型 ID"></label>
        <label>菜单显示名<input data-model="name" value="${esc(m.name)}" placeholder="默认使用模型 ID"></label>
        <label>上下文窗口<input data-model="context" type="number" min="1024" value="${m.context}"></label>
        <label>最大输出 Token<input data-model="output" type="number" min="1" value="${m.output}"></label>
        <label>默认推理强度<select data-model="effort">${options({ off:"使用上游默认", low:"Low", medium:"Medium", high:"High", xhigh:"Extra High", max:"Max" },m.effort)}</select></label>
        <div><label class="switch-label"><input data-model="vision" type="checkbox" ${checked(m.vision)}>支持图片输入</label>
        <button class="flat" data-action="test-one">测试此模型</button></div></div></div>` : ""}</div>`;
    }).join("") : `<div class="empty">${query ? "没有匹配的模型" : "获取供应商的模型列表，或手动填写模型 ID"}</div>`;
}
function newModel(id="") { return {id, name:"", enabled:!id, context:128000, output:8192, effort:"off", vision:false}; }
document.addEventListener("input", ({target:t}) => {
  if (t.id === "official-source" || t.id === "official-key") {
    const dsh = $("official-source").value === "dsh";
    $("official-secret").hidden = dsh;
    $("dsh-note").hidden = !dsh;
    if (dsh) $("official-key").value = "";
    $("auth-result").textContent = "";
    dirty = true;
    return;
  }
  if (t.id === "query") { query = t.value; renderList(); return; }
  if (!draft) return;
  const value = t.type === "checkbox" ? t.checked : t.value.trim();
  if (t.dataset.field) draft[t.dataset.field] = value;
  if (t.dataset.model) {
    const field = t.dataset.model;
    draft.models[t.closest(".entry").dataset.index][field] = t.type === "number" ? Number(value) : value;
    if (field === "enabled") $("total").textContent = `已启用 ${draft.models.filter(m=>m.enabled).length} / ${draft.models.length}`;
  }
  dirty = true;
  updatePath();
});
async function act(b) {
  const { nav, action } = b.dataset;
  if (nav) {
    if (!dirty || await confirmAction("放弃未保存的更改？", "离开后将丢弃当前编辑。", "放弃")) navigate(nav);
    return;
  }
  if (action === "official-check" || action === "official-save") {
    const source = $("official-source").value;
    const key = source === "key" ? $("official-key").value.trim() : "";
    $("auth-result").textContent = "正在验证官方授权…";
    try {
      const result = await api(action, { source, key });
      if (action === "official-save") {
        state = result;
        navigate("ds");
      }
      $("auth-result").textContent = (action === "official-save" ? "已保存 · " : "") + "模型列表验证通过，未检查余额";
    } catch (error) { $("auth-result").textContent = error.message; }
    return;
  }
  const i = Number(b.closest(".entry")?.dataset.index);
  const payload = { provider:draft, revision:state.revision };
  if (action === "edit") open = i === open ? -1 : i;
  if (action === "manual") {
    query = $("query").value = "";
    draft.models.unshift(newModel()); open = 0; dirty = true;
  }
  if (action === "remove") { draft.models.splice(i,1); open = -1; dirty = true; }
  if (action === "enable" || action === "disable") {
    draft.models.filter(matches).forEach(m => m.enabled = action === "enable"); dirty = true;
  }
  if (action === "discover") {
    const {ids} = await api(action, payload);
    const fresh = ids.filter(id => !draft.models.some(m => m.id === id));
    draft.models.push(...fresh.map(id => newModel(id)));
    dirty ||= !!fresh.length;
    query = $("query").value = "";
    flash(`获取 ${ids.length} 个模型，新增 ${fresh.length} 个。按需启用后保存。`);
  }
  if (action === "test" || action === "test-one") {
    const m = action === "test-one" ? draft.models[i] : draft.models.find(m => m.enabled) || draft.models[0];
    if (!m?.id) throw new Error("请先获取模型或填写模型 ID");
    if (!await confirmAction("测试 " + m.id, "向该模型发送一次简短测试请求，可能产生 API 费用。", "开始测试")) return;
    const result = await api("test", { ...payload, model:m.id });
    flash("连接正常 · " + m.id + " · " + result.elapsed + " ms"); return;
  }
  if (action === "save" || action === "delete") {
    if (action === "delete" && !await confirmAction("删除 " + draft.name + "？", "将移除本地配置和密钥。已有对话记录不受影响。", "确认删除")) return;
    state = await api(action, payload);
    navigate(action === "delete" ? "all" : state.id);
    flash(action === "delete" ? "已删除供应商" : "已保存，路由已更新"); return;
  }
  renderList();
  if (action === "manual") document.querySelector('[data-model="id"]').focus();
}
document.addEventListener("click", async e => {
  const b = e.target.closest("button[data-action], button[data-nav]");
  if (!b || busy) return;
  busy = true;
  b.disabled = true;
  const title = b.innerHTML;
  if (b.dataset.action === "discover") b.textContent = "正在获取…";
  if (b.dataset.action?.startsWith("test")) b.textContent = "正在测试…";
  try { await act(b); } catch(err) { flash(err.message, true); }
  finally { busy = false; b.disabled = false; b.innerHTML = title; }
});
window.onbeforeunload = e => { if (dirty) { e.preventDefault(); e.returnValue = true; } };
try { state = await api("state"); navigate("all"); } catch(e) { $("view").textContent = e.message; }
