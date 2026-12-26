"use strict";
/* 我的花园世界 · 挂机托管控制台（单套界面，site/public）
 * 信息架构：总览 / 设置 / 日志 / 账号 / 兑换码。
 * 数据全部来自既有后端 API（dashboard 纯读、config 读/存、runs、redeem-codes），
 * 不新增游戏连接；?demo=1 时使用内置演示数据（不发任何请求）。 */
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const DEMO = new URLSearchParams(location.search).get("demo") === "1";
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmt = (n) => (n == null || n === "" ? "—" : Number.isFinite(Number(n)) ? Number(n).toLocaleString("zh-CN") : String(n));
const fmtTime = (t) => {
  if (!t) return "—";
  const d = new Date(typeof t === "number" && t < 1e12 ? t * 1000 : t);
  return Number.isNaN(d.getTime()) ? String(t) : d.toLocaleString("zh-CN", { hour12: false });
};

const state = {
  user: null, accounts: [], accountId: null, view: "overview",
  schema: null, config: null, configSaved: null, dirty: false,
  group: localStorage.getItem("garden-group") || "all",
  search: localStorage.getItem("garden-search") || "", openCards: new Set(),
  onlyEnabled: localStorage.getItem("garden-only-enabled") === "1",
  enabledFirst: localStorage.getItem("garden-enabled-first") !== "0",
  favorites: new Set(JSON.parse(localStorage.getItem("garden-favorites") || "[]")),
  onlyFavorites: false,
  logFilter: localStorage.getItem("garden-log-filter") || "all",
  logSearch: "", logText: "",
  runs: [], runId: null, logTimer: null,
};

/* ---------------- 主题 ---------------- */
const savedTheme = localStorage.getItem("garden-theme");
if (savedTheme) document.documentElement.dataset.theme = savedTheme;
else if (matchMedia("(prefers-color-scheme: dark)").matches) document.documentElement.dataset.theme = "dark";
$("#theme-btn").addEventListener("click", () => {
  const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = next;
  localStorage.setItem("garden-theme", next);
});

/* ---------------- API ---------------- */
async function api(path, opts = {}) {
  if (DEMO) return demoApi(path, opts);
  const r = await fetch(path, {
    headers: { "Content-Type": "application/json" },
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(data.message || `请求失败 (${r.status})`), { status: r.status });
  return data;
}
let toastTimer = null;
function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.remove("hide");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add("hide"), 3200);
}

/* ---------------- 导航 ---------------- */
const NAV = [
  ["overview", "总览", '<path d="M3 11.5 12 4l9 7.5"/><path d="M5.5 10v9.5h13V10"/>'],
  ["settings", "设置", '<circle cx="12" cy="12" r="3.2"/><path d="M12 2.8v3M12 18.2v3M2.8 12h3M18.2 12h3M5.5 5.5l2.1 2.1M16.4 16.4l2.1 2.1M18.5 5.5l-2.1 2.1M7.6 16.4l-2.1 2.1"/>'],
  ["logs", "日志", '<path d="M6 3h9l4 4v14H6z"/><path d="M9 9h6M9 13h6M9 17h4"/>'],
  ["account", "账号", '<circle cx="12" cy="8" r="3.6"/><path d="M4.5 20c1.4-3.4 4.2-5 7.5-5s6.1 1.6 7.5 5"/>'],
  ["redeem", "兑换码", '<path d="M4 8a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v2a2.5 2.5 0 0 0 0 5v1a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-1a2.5 2.5 0 0 0 0-5z"/><path d="M13 6v2M13 11v2M13 16v2"/>'],
];
function renderNav() {
  $("#sidenav").innerHTML = NAV.map(([key, label, paths]) => `
    <button class="nav-item ${state.view === key ? "active" : ""}" data-view="${key}">
      <svg viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>
      <span>${label}</span>
    </button>`).join("");
  $$("#sidenav .nav-item").forEach((b) => b.addEventListener("click", () => switchView(b.dataset.view)));
}
function switchView(view) {
  state.view = view;
  localStorage.setItem("garden-view", view);
  renderNav();
  for (const [key] of NAV) $(`#view-${key}`).classList.toggle("hide", key !== view);
  clearInterval(state.logTimer);
  if (view === "overview") loadOverview();
  if (view === "settings") loadSettings();
  if (view === "logs") loadLogs();
  if (view === "account") loadAccount();
  if (view === "redeem") loadRedeem();
  window.scrollTo({ top: 0 });
}
const accountSelectHtml = () => `
  <select class="account-select" id="account-select" aria-label="选择账号">
    ${state.accounts.map((a) => `<option value="${a.id}" ${a.id === state.accountId ? "selected" : ""}>${esc(a.label || a.gameUser)}</option>`).join("")}
  </select>`;
function bindAccountSelect(root) {
  const sel = $("#account-select", root);
  if (sel) sel.addEventListener("change", () => { state.accountId = Number(sel.value); state.config = null; switchView(state.view); });
}
const currentAccount = () => state.accounts.find((a) => a.id === state.accountId) || null;

const skeletonHtml = (n = 3) => Array.from({ length: n }, () =>
  '<div class="card skeleton" aria-hidden="true"><div class="sk-line w40"></div><div class="sk-line w80"></div><div class="sk-line w60"></div></div>').join("");

/* ---------------- 总览 ---------------- */
const LAND_META = [
  { keys: ["empty", "idle", "0"], label: "空地", color: "#d8c9a3" },
  { keys: ["water", "needWater", "1"], label: "待浇水", color: "#7db8d9" },
  { keys: ["growing", "grow", "2"], label: "生长中", color: "#8fce7a" },
  { keys: ["mature", "ripe", "ready", "3"], label: "已成熟", color: "#e86a92" },
];
function landSummary(land) {
  if (!land) return null;
  if (Array.isArray(land)) {
    const counts = { empty: 0, water: 0, growing: 0, mature: 0 };
    for (const l of land) {
      const s = Number(l?.state ?? l?.status ?? -1);
      if (s === 0) counts.empty++; else if (s === 1) counts.water++;
      else if (s === 2) counts.growing++; else if (s === 3) counts.mature++;
    }
    return { total: land.length, counts };
  }
  const total = Number(land.total ?? land.count ?? 0) ||
    Object.values(land).filter((v) => Number.isFinite(Number(v))).reduce((a, b) => a + Number(b), 0);
  const counts = {};
  for (const m of LAND_META) {
    counts[m.label] = m.keys.reduce((sum, k) => sum + (Number(land[k]) || 0), 0);
  }
  return { total, counts, byLabel: true };
}
async function loadOverview() {
  const el = $("#view-overview");
  if (!state.accounts.length) {
    el.innerHTML = `<div class="view-head"><h1>总览</h1></div>
      <div class="card empty">还没有绑定游戏账号，去「账号」页添加。</div>`;
    return;
  }
  el.innerHTML = `<div class="view-head"><h1>总览</h1><div class="spacer"></div>${accountSelectHtml()}</div>${skeletonHtml(3)}`;
  bindAccountSelect(el);
  let d;
  try { d = await api(`/api/accounts/${state.accountId}/dashboard`); }
  catch (e) { el.innerHTML += `<div class="card error">${esc(e.message)}</div>`; return; }
  const a = d.account || {};
  const running = !!a.activeRun;
  const land = landSummary(d.land);
  const stats = d.statistics?.items || [];
  const today = stats.filter((i) => Number(i.day ?? i.d ?? 0) !== 0).slice(0, 8);
  const res = d.resource && typeof d.resource === "object"
    ? Object.entries(d.resource).filter(([, v]) => v != null && typeof v !== "object").slice(0, 12) : [];
  const enabled = (a.effectiveModules || []).length;
  el.innerHTML = `
    <div class="view-head"><h1>总览</h1>
      <span class="badge ${running ? "badge-ok" : "badge-muted"}">${running ? "托管运行中" : "未运行"}</span>
      ${a.autoStart ? '<span class="badge badge-ok">开机自启</span>' : ""}
      <div class="spacer"></div>${accountSelectHtml()}
    </div>
    ${overviewAlerts(d, a, running, land)}
    <div class="card quick-card"><h2>快捷操作</h2>
      <div class="quick-grid">
        ${running
          ? `<button class="quick-btn quick-danger" id="qa-stop"><span class="quick-ico">⏹</span>停止托管</button>`
          : `<button class="quick-btn quick-primary" id="qa-start"><span class="quick-ico">▶</span>启动托管 · 立即开跑</button>`}
        <button class="quick-btn" id="qa-refresh"><span class="quick-ico">↻</span>刷新状态</button>
        <button class="quick-btn" id="qa-today"><span class="quick-ico">🌸</span>今日收益</button>
        <button class="quick-btn" id="qa-logs"><span class="quick-ico">📜</span>看日志</button>
        <button class="quick-btn" id="qa-settings"><span class="quick-ico">⚙️</span>已启用设置</button>
      </div>
      <div class="quick-foot">
        <label class="row-flex" style="margin:0"><span>开机自启</span>
          <span class="switch"><input type="checkbox" id="ov-autostart" ${a.autoStart ? "checked" : ""}><span class="track"></span></span>
        </label>
        <span class="muted small">总览为纯读取，不会额外登录游戏、不会顶掉托管会话。</span>
      </div>
      ${presetBarHtml()}
    </div>
    <div class="stat-grid">
      <div class="stat-card"><div class="stat-label">账号</div>
        <div class="stat-value" style="font-size:19px">${esc(a.label || a.gameUser || "—")}</div>
        <div class="stat-sub">状态 ${esc(a.status || "—")}${a.lastError ? " · " + esc(a.lastError) : ""}</div></div>
      <div class="stat-card"><div class="stat-label">土地</div>
        <div class="stat-value">${land ? fmt(land.total) : "—"}<span class="small muted"> 块</span></div>
        <div class="stat-sub">${d.available ? "来自当前托管会话" : "会话未就绪，暂无实时数据"}</div></div>
      <div class="stat-card"><div class="stat-label">启用模块</div>
        <div class="stat-value">${fmt(enabled)}</div>
        <div class="stat-sub">在「设置」里开关与调参</div></div>
      <div class="stat-card"><div class="stat-label">本次运行</div>
        <div class="stat-value" style="font-size:19px">${d.run ? "#" + d.run.id : "—"}</div>
        <div class="stat-sub">${d.run ? esc(d.run.status) + " · 开始 " + fmtTime(d.run.startedAt || d.run.createdAt) : "暂无运行记录"}</div></div>
    </div>
    ${land && land.total ? `<div class="card"><h2>土地状态</h2>
      <div class="land-bar">${LAND_META.map((m) => {
        const n = land.byLabel ? land.counts[m.label] : land.counts[{ "空地": "empty", "待浇水": "water", "生长中": "growing", "已成熟": "mature" }[m.label]];
        return n ? `<i style="width:${(n / land.total) * 100}%;background:${m.color}"></i>` : "";
      }).join("")}</div>
      <div class="land-legend">${LAND_META.map((m) => {
        const n = land.byLabel ? land.counts[m.label] : land.counts[{ "空地": "empty", "待浇水": "water", "生长中": "growing", "已成熟": "mature" }[m.label]];
        return `<span><span class="dot" style="background:${m.color}"></span>${m.label} ${fmt(n)}</span>`;
      }).join("")}</div></div>` : ""}
    <div class="card" id="today-card"><h2>今日收益</h2>
      ${today.length ? `<div class="kv-grid">${today.map((i) => `
        <div class="kv"><span class="k">${esc(i.label || i.key)}</span><span class="v">${fmt(i.day ?? i.d)}</span></div>`).join("")}</div>`
        : '<p class="muted small">今天还没有统计到收益（挂机跑完一轮后更新）。</p>'}
    </div>
    ${res.length ? `<div class="card"><h2>资源</h2><div class="kv-grid">
      ${res.map(([k, v]) => `<div class="kv"><span class="k">${esc(k)}</span><span class="v">${fmt(v)}</span></div>`).join("")}
    </div></div>` : ""}
    `;
  bindAccountSelect(el);
  $$("[data-alert-view]", el).forEach((b) => b.addEventListener("click", () => switchView(b.dataset.alertView)));
  $("#qa-refresh")?.addEventListener("click", loadOverview);
  $("#qa-today")?.addEventListener("click", () => $("#today-card")?.scrollIntoView({ behavior: "smooth", block: "start" }));
  $("#qa-logs")?.addEventListener("click", () => switchView("logs"));
  $("#qa-settings")?.addEventListener("click", () => { state.onlyEnabled = true; state.group = "all"; switchView("settings"); });
  bindPresets(el);
  $("#qa-start")?.addEventListener("click", async () => {
    try { await api(`/api/accounts/${state.accountId}/start`, { method: "POST", body: {} }); toast("已启动托管"); refreshAccounts().then(loadOverview); }
    catch (e) { toast(e.message); }
  });
  $("#qa-stop")?.addEventListener("click", async () => {
    if (!confirm("确定停止托管？停止后同时关闭开机自启。")) return;
    try { await api(`/api/runs/${a.activeRun}/stop`, { method: "POST", body: {} }); toast("已停止"); refreshAccounts().then(loadOverview); }
    catch (e) { toast(e.message); }
  });
  $("#ov-autostart")?.addEventListener("change", async (ev) => {
    try { await api(`/api/accounts/${state.accountId}/auto-start`, { method: "POST", body: { autoStart: ev.target.checked } }); toast("开机自启已" + (ev.target.checked ? "开启" : "关闭")); refreshAccounts(); }
    catch (e) { toast(e.message); ev.target.checked = !ev.target.checked; }
  });
}
function overviewAlerts(d, a, running, land) {
  const alerts = [];
  if (a.lastError) alerts.push(["danger", "⚠️ 账号异常：" + a.lastError, "logs", "看日志"]);
  if (!running) alerts.push(["warn", "⏸ 托管未运行，花园不会自动收获/补种。", null, null]);
  else if (!d.available) alerts.push(["warn", "🔌 托管运行中但游戏会话未就绪（可能在重连或频控退避），稍后刷新。", "logs", "看日志"]);
  const mature = land ? (land.byLabel ? land.counts["已成熟"] : land.counts.mature) : 0;
  if (running && mature) alerts.push(["ok", `🌸 有 ${fmt(mature)} 块地已成熟，托管下一轮会收获补种。`, null, null]);
  if (!alerts.length) return "";
  return alerts.map(([kind, text, view, label]) => `<div class="alert alert-${kind}"><span>${esc(text)}</span>${
    view ? `<button class="btn btn-sm" data-alert-view="${view}">${label}</button>` : ""}</div>`).join("");
}
async function refreshAccounts() {
  const d = await api("/api/accounts");
  state.accounts = d.accounts || [];
  if (!state.accounts.some((a) => a.id === state.accountId)) state.accountId = state.accounts[0]?.id ?? null;
}

/* ---------------- 设置 ----------------
 * 分组重规划：日常 / 种植 / 订单 / 社交·公会 / 宠物 / 活动。
 * 卡片与字段来自 config-schema.json（70 卡），开关落 script_modules 或 switchPath。 */
const GROUPS = [
  ["all", "全部"], ["daily", "日常"], ["planting", "种植"], ["orders", "订单"],
  ["social", "社交·公会"], ["pet", "宠物"], ["activity", "活动"],
];
const CARD_GROUP = {
  "mod-zoo": "pet", "mod-friend-steal": "social", "mod-friend-accept": "social",
  "mod-flower-elves": "social", "mod-pearl": "daily",
};
function cardGroup(card) {
  if (CARD_GROUP[card.id]) return CARD_GROUP[card.id];
  if (card.category === "basic") return "daily";
  if (card.category === "guild") return "social";
  return card.category; // planting / orders / activity
}
/* 付费/消耗类字段：明确标注，默认关闭由后端默认值保证，UI 只提示不自动开启 */
const PAID_RE = /元宝|购买|买|加速卡|VIP|付费|礼包|商店.*购|刷新.*(元宝|付费)/;
const isPaidField = (f) => PAID_RE.test(f.label + " " + (f.tooltip || ""));
const getPath = (obj, path) => path.split(".").reduce((o, k) => (o == null ? undefined : o[k]), obj);
function setPath(obj, path, value) {
  const keys = path.split(".");
  let o = obj;
  for (const k of keys.slice(0, -1)) { if (typeof o[k] !== "object" || o[k] == null) o[k] = {}; o = o[k]; }
  o[keys[keys.length - 1]] = value;
}
const clone = (o) => JSON.parse(JSON.stringify(o ?? {}));
function diffPaths(a, b, prefix = "", out = []) {
  const keys = new Set([...Object.keys(a || {}), ...Object.keys(b || {})]);
  for (const k of keys) {
    const path = prefix ? prefix + "." + k : k;
    const va = a?.[k], vb = b?.[k];
    if (va && vb && typeof va === "object" && typeof vb === "object" && !Array.isArray(va) && !Array.isArray(vb)) diffPaths(va, vb, path, out);
    else if (JSON.stringify(va) !== JSON.stringify(vb)) out.push({ path, from: vb, to: va });
  }
  return out;
}
const fieldLabelByPath = (path) => {
  for (const c of state.schema?.cards || []) {
    if (c.moduleKey && path === "script_modules." + c.moduleKey) return c.title + "（开关）";
    const f = c.fields.find((x) => x.path === path);
    if (f) return c.title + " · " + f.label;
  }
  return path;
};
const fmtVal = (v) => v === true ? "开" : v === false ? "关" : Array.isArray(v) ? v.join(",") || "（空）" : v == null ? "（未填）" : String(v);
function markDirty() {
  const diffs = state.config && state.configSaved ? diffPaths(state.config, state.configSaved) : [];
  state.dirty = diffs.length > 0;
  $("#save-bar").classList.toggle("hide", !state.dirty);
  $("#save-bar-text").textContent = state.dirty ? `已改 ${diffs.length} 项` : "设置有未保存的修改";
  const panel = $("#change-panel");
  if (panel) {
    panel.classList.toggle("hide", !state.dirty || !state.showChanges);
    panel.innerHTML = diffs.map((d) =>
      `<div class="change-row"><span>${esc(fieldLabelByPath(d.path))}</span><span class="muted">${esc(fmtVal(d.from))} → <b>${esc(fmtVal(d.to))}</b></span></div>`).join("");
  }
}
async function loadSettings() {
  const el = $("#view-settings");
  if (!state.accounts.length) { el.innerHTML = `<div class="view-head"><h1>设置</h1></div><div class="card empty">还没有绑定游戏账号。</div>`; return; }
  if (!state.schema) state.schema = DEMO ? demoSchema() : await (await fetch("/config-schema.json")).json();
  if (!state.config) {
    el.innerHTML = `<div class="view-head"><h1>设置</h1></div><div class="card empty">加载中…</div>`;
    try {
      const d = await api(`/api/accounts/${state.accountId}/config`);
      state.config = normalizeEngine(d.account_config);
      state.configSaved = clone(state.config);
      state.dirty = false;
    } catch (e) { el.innerHTML = `<div class="card error">${esc(e.message)}</div>`; return; }
  }
  renderSettings();
}
/* _engine 分钟换算：旧配置只有 intervalMs 时换算出 loopIntervalMinutes 显示，
 * 保存时两者同步写回，读/存/生效一致。 */
function normalizeEngine(cfg) {
  cfg = clone(cfg);
  cfg._engine = cfg._engine || {};
  const e = cfg._engine;
  if (e.loopIntervalMinutes == null && e.intervalMs != null) e.loopIntervalMinutes = Math.max(1, Math.round(e.intervalMs / 60000));
  if (e.loopIntervalMinutes == null) e.loopIntervalMinutes = 3;
  if (e.delayMs == null) e.delayMs = 1500;
  e.intervalMs = Math.max(60000, Math.round(Number(e.loopIntervalMinutes) * 60000));
  return cfg;
}
function strategySummary() {
  const c = state.config;
  const mods = c.script_modules || {};
  const on = Object.values(mods).filter(Boolean).length;
  const total = Object.keys(mods).length;
  const mode = { quality: "指定品质", specific: "指定花朵", count: "库存最少优先", restock: "补库存", top_restock: "置顶补库存" }[c.land_plant?.plant_mode] || c.land_plant?.plant_mode || "—";
  return `<div class="summary-strip">
    <span>已启用 <b>${on}/${total}</b> 个模块</span>
    <span>轮询间隔 <b>${fmt(c._engine?.loopIntervalMinutes)} 分钟</b></span>
    <span>种植策略 <b>${esc(mode)}</b></span>
    <span>好友偷花 <b>${mods.friend_steal ? "开" : "关"}</b></span>
    <span>兑换码 <b>${mods.redeem_code ? "开" : "关"}</b></span>
  </div>`;
}

/* ---------------- 一键预设 ----------------
 * 只改 script_modules 开关 + 强制关闭付费/消耗项，走现有 config 保存接口，
 * 保存后回读校验。商店/续投/消耗材料类模块任何预设都不开；自动重连保持不变。 */
const ALL_MODULE_KEYS = ["daily_task","weekly_task","road_grow","main_task","story_main","flower_bounty","mail","video_double","benefit_box","share_reward","first_craft_share","anti_fraud_qa","daily_sign","material_refining","bag_use","redeem_code","random_event","water_bucket","free_water","elf_secret","flower_secret","pearl","shop_giftbag","vip_shop","zoo","friend_accept","land","cultivate","friend_steal","flower_elves","flower_art","flower_market","resident_orders","satin_orders","decorate_orders","customer_orders","court_order","team_orders","peddler","guild_land","guild_build","guild_race","guild_share","guild_shop","guild_touch","guild_redpack","guild_forest","act_yule","act_huayang","act_cabinet","act_silk_flower","act_huajian","act_shihua","act_fengcang","act_qimiao","act_huaxiang","act_xianghui","act_hongbaoyu","act_yingxin","act_weizi","act_yaoqianshu","act_yuexiao","act_tianyuanqiqi","act_cyclic_vase","act_jycall","act_celebrity","act_space","album","shop_cultivate","auto_makeup_sign"];
/* 任何预设都不开启：商店购买 / 续投 / 消耗材料（共 6 个，全自动开 64/70）
 * auto_makeup_sign 已移出：实现只是活动签到+回归签到、无付费参数；
 * shop_giftbag 已移出：shopGiftbag 只 giftAll+share8 免费领取、shopBuy 只 enter 刷新不购买。 */
const PRESET_NEVER_ON = ["vip_shop", "guild_shop", "peddler", "shop_cultivate", "material_refining", "bag_use"];
const PRESETS = {
  full: {
    label: "🌕 全自动",
    on: ALL_MODULE_KEYS.filter((k) => !PRESET_NEVER_ON.includes(k)),
    desc: "开：日常、种植、订单、社交·公会、宠物、活动等常用模块（共 %N 个）。\n关：VIP/公会商店、云游商人续投、材料炼化、背包消耗。\n所有付费/消耗开关（买雇佣书、买猫粮、加速卡、元宝加速/购买等）强制关闭，元宝花费上限清零。",
  },
  planting: {
    label: "🌱 只种花",
    on: ["land", "cultivate", "flower_elves", "water_bucket", "free_water", "daily_sign", "mail", "redeem_code", "daily_task", "benefit_box"],
    desc: "开：种花、培育、花灵、水桶补给、限时水滴 + 签到、邮件、兑换码、每日任务、福利宝箱（共 %N 个）。\n关：订单、社交·公会、宠物、活动及其余全部模块。\n付费/消耗开关强制关闭，元宝花费上限清零。",
  },
  rest: {
    label: "🌙 休息",
    on: ["daily_sign", "mail", "redeem_code"],
    desc: "开：仅自动签到、邮件、兑换码（共 %N 个），自动重连保持不变。\n关：其余全部模块（含种花与订单）。\n付费/消耗开关强制关闭，元宝花费上限清零。",
  },
};
/* 付费/消耗布尔开关：应用任何预设时强制关 */
const PAID_BOOL_PATHS = [
  "pearl.enable_auto_buy_ticket", "zoo.auto_buy_food", "zoo.auto_buy_food_on_demand",
  "land_plant.use_speed_card", "cultivate.yuanbao_speedup", "cultivate.yuanbao_buy_material",
  "friend_steal.buy_attempts", "flower_market.auto_unlock_shelf", "flower_art.auto_unlock_rack",
  "flower_elves.auto_unlock_place", "guild.share_auto_unlock", "guild.race_auto_buy_task",
  "guild.race_use_speed_card", "guild.land_auto_unlock", "guild.shop_auto_unlock",
  "team_order_config.buy_again", "peddler.auto_restart", "activity.huajian.auto_unlock_slot",
  "activity.shihua.auto_buy_gift", "activity.cyclic_vase.auto_buy_gift", "shop_buy.video_gift",
  // 碎玉成瓶商店兑换、公会竞赛元宝/视频刷新、珍珠自动抽取（耗采摘券）：预设强制关
  "activity.cyclic_vase.auto_shop_exchange", "guild.race_auto_refresh", "pearl.enable_auto_draw",
];
/* 元宝花费数值上限：应用预设时清零 */
const PAID_LIMIT_PATHS = [
  "guild.build_yuanbao_count", "guild.race_refresh_yuanbao_max", "guild.race_refresh_yuanbao_limit",
  "flower_market.buy_put_limit", "flower_market.buy_put_count",
];
function presetBarHtml() {
  return `<div class="preset-bar">
    <div class="preset-title">一键预设 <span class="muted small">只改模块开关，不动你的调参；付费项永远默认关</span></div>
    <div class="preset-row">${Object.entries(PRESETS).map(([k, p]) =>
      `<button class="preset-btn" data-preset="${k}">${p.label}<span class="preset-sub">开 ${p.on.length} 个模块</span></button>`).join("")}
    </div></div>`;
}
function bindPresets(root) {
  $$("[data-preset]", root).forEach((b) => b.addEventListener("click", () => applyPreset(b.dataset.preset, b)));
}
async function ensureConfig() {
  if (!state.schema) state.schema = DEMO ? demoSchema() : await (await fetch("/config-schema.json")).json();
  if (!state.config) {
    const d = await api(`/api/accounts/${state.accountId}/config`);
    state.config = normalizeEngine(d.account_config);
    state.configSaved = clone(state.config);
    state.dirty = false;
  }
}
async function applyPreset(key, btn) {
  const preset = PRESETS[key];
  if (!preset || !state.accountId) return;
  btn.disabled = true;
  try {
    await ensureConfig();
    const msg = `应用「${preset.label}」预设？\n\n${preset.desc.replace("%N", preset.on.length)}\n\n只改模块开关与付费项，你的其他调参保留。${state.dirty ? "\n注意：设置页有未保存修改，会一并保存。" : ""}\n保存后下一轮挂机生效。`;
    if (!confirm(msg)) return;
    const next = clone(state.config);
    next.script_modules = next.script_modules || {};
    for (const k of ALL_MODULE_KEYS) next.script_modules[k] = preset.on.includes(k);
    for (const path of PAID_BOOL_PATHS) if (getPath(next, path) !== undefined) setPath(next, path, false);
    for (const path of PAID_LIMIT_PATHS) if (getPath(next, path) !== undefined) setPath(next, path, 0);
    const payload = normalizeEngine(next);
    await api(`/api/accounts/${state.accountId}/config`, { method: "PUT", body: { account_config: payload } });
    // 回读校验：预设开关与付费项必须与预期一致
    const back = await api(`/api/accounts/${state.accountId}/config`);
    const backCfg = normalizeEngine(back.account_config);
    const mods = backCfg.script_modules || {};
    const ok = preset.on.every((k) => mods[k]) &&
      PRESET_NEVER_ON.every((k) => !mods[k]) &&
      PAID_BOOL_PATHS.every((path) => !getPath(backCfg, path));
    state.config = backCfg;
    state.configSaved = clone(backCfg);
    markDirty();
    if (state.view === "settings") renderSettings();
    if (state.view === "overview") loadOverview();
    toast(ok ? `「${preset.label}」已应用并回读确认，下一轮生效` : "已保存，但回读与预设不一致，请到设置页检查");
  } catch (e) { toast("应用预设失败：" + e.message); }
  btn.disabled = false;
}

function fieldControl(card, f) {
  const v = getPath(state.config, f.path);
  const paid = isPaidField(f) ? '<span class="badge badge-paid">付费/消耗 · 默认关</span>' : "";
  let ctrl;
  if (typeof v === "boolean" || (v === undefined && /^(enable|auto|is_|use_|open)/.test(f.path.split(".").pop()))) {
    ctrl = `<div class="field-ctrl narrow"><label class="switch"><input type="checkbox" data-path="${esc(f.path)}" data-type="bool" ${isPaidField(f) ? 'data-paid="1"' : ""} ${v ? "checked" : ""}><span class="track"></span></label></div>`;
  } else if (Array.isArray(v) && f.options?.length) {
    ctrl = `<div class="field-ctrl"><div class="option-chips">${f.options.map((o) => `
      <button type="button" class="chip ${v.map(String).includes(String(o.value)) ? "active" : ""}"
        data-path="${esc(f.path)}" data-type="multi" data-value="${esc(o.value)}">${esc(o.label)}</button>`).join("")}</div></div>`;
  } else if (f.options?.length && !Array.isArray(v)) {
    ctrl = `<div class="field-ctrl"><select data-path="${esc(f.path)}" data-type="${typeof v === "number" ? "number" : "text"}">
      ${f.options.map((o) => `<option value="${esc(o.value)}" ${String(v) === String(o.value) ? "selected" : ""}>${esc(o.label)}</option>`).join("")}
    </select></div>`;
  } else if (Array.isArray(v)) {
    ctrl = `<div class="field-ctrl"><input data-path="${esc(f.path)}" data-type="array" value="${esc(v.join(","))}" placeholder="逗号分隔" /></div>`;
  } else if (typeof v === "number" || v === undefined) {
    ctrl = `<div class="field-ctrl"><input type="number" step="any" min="0" data-path="${esc(f.path)}" data-type="number" value="${v ?? ""}" placeholder="未填写" /></div>`;
  } else {
    ctrl = `<div class="field-ctrl"><input data-path="${esc(f.path)}" data-type="text" value="${esc(v)}" /></div>`;
  }
  return `<div class="field-row">
    <div class="field-info"><div class="field-label">${esc(f.label)}${paid}</div>
    ${f.tooltip ? `<div class="field-tip">${esc(f.tooltip)}</div>` : ""}</div>${ctrl}</div>`;
}
function cardSwitch(card) {
  if (card.switchPath) return { path: card.switchPath, on: !!getPath(state.config, card.switchPath) };
  if (card.moduleKey) return { path: `script_modules.${card.moduleKey}`, on: !!state.config.script_modules?.[card.moduleKey] };
  return null;
}
function renderSettings() {
  const el = $("#view-settings");
  const kw = state.search.trim().toLowerCase();
  const cards = state.schema.cards.filter((c) => {
    if (state.group !== "all" && cardGroup(c) !== state.group) return false;
    if (state.onlyEnabled) { const sw = cardSwitch(c); if (sw && !sw.on) return false; }
    if (state.onlyFavorites && !state.favorites.has(c.id)) return false;
    return !kw || (c.title + c.desc + c.fields.map((f) => f.label).join("")).toLowerCase().includes(kw);
  });
  const byGroup = {};
  for (const c of cards) (byGroup[cardGroup(c)] ||= []).push(c);
  for (const list of Object.values(byGroup))
    list.sort((x, y) =>
      Number(state.favorites.has(y.id)) - Number(state.favorites.has(x.id)) ||
      (state.enabledFirst ? Number(cardSwitch(y)?.on || false) - Number(cardSwitch(x)?.on || false) : 0));
  el.innerHTML = `
    <div class="view-head"><h1>设置</h1><div class="spacer"></div>${accountSelectHtml()}</div>
    <div class="card settings-tools">
      ${strategySummary()}
      <div class="search-box">
        <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>
        <input id="settings-search" placeholder="搜索模块或参数，如：偷花、元宝、加速" value="${esc(state.search)}" />
      </div>
      ${presetBarHtml()}
      <div class="chips">
        <button class="chip ${state.onlyEnabled ? "active" : ""}" id="only-enabled">只看已启用</button>
        <button class="chip ${state.enabledFirst ? "active" : ""}" id="enabled-first">已启用优先</button>
        <button class="chip ${state.onlyFavorites ? "active" : ""}" id="only-favorites">★ 收藏（${state.favorites.size}）</button>
      </div>
      <div class="chips">${GROUPS.map(([k, label]) => `<button class="chip ${state.group === k ? "active" : ""}" data-group="${k}">${label}</button>`).join("")}</div>
      <div class="row-flex">
        <button class="btn btn-ghost btn-sm" id="cfg-export">导出配置</button>
        <label class="btn btn-ghost btn-sm" style="margin:0">导入配置<input type="file" id="cfg-import" accept=".json" class="hide" /></label>
        <button class="btn btn-ghost btn-sm" id="cfg-reset">恢复默认</button>
        <span class="muted small">保存后下一轮挂机生效；带「付费/消耗」标注的选项默认关闭，开启前请确认预算。</span>
      </div>
    </div>
    ${cards.length ? GROUPS.filter(([k]) => k !== "all" && byGroup[k]).map(([k, label]) => `
      <div class="group-title"><span>${label}</span>
        <span class="group-batch">
          <button class="btn btn-ghost btn-sm" data-group-on="${k}">整组全开</button>
          <button class="btn btn-ghost btn-sm" data-group-off="${k}">整组全关</button>
        </span></div>
      ${byGroup[k].map((card) => {
        const sw = cardSwitch(card);
        const open = state.openCards.has(card.id) || !!kw;
        return `<div class="module-card ${sw && !sw.on ? "off" : ""} ${open ? "open" : ""}" data-card="${card.id}">
          <div class="module-head">
            <div class="titles">
              <div class="module-title">${esc(card.title)}
                ${card.fields.some(isPaidField) ? '<span class="badge badge-paid">含付费项</span>' : ""}
              </div>
              ${card.desc ? `<div class="module-desc">${esc(card.desc)}</div>` : ""}
            </div>
            <button class="star-btn ${state.favorites.has(card.id) ? "active" : ""}" data-fav="${card.id}" data-stop title="收藏置顶" aria-label="收藏">${state.favorites.has(card.id) ? "★" : "☆"}</button>
            ${sw ? `<label class="switch" data-stop><input type="checkbox" data-path="${esc(sw.path)}" data-type="bool" data-module-switch ${PRESET_NEVER_ON.includes(card.moduleKey) ? 'data-paid="1"' : ""} ${sw.on ? "checked" : ""}><span class="track"></span></label>` : ""}
            <svg class="chev" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="m6 9 6 6 6-6"/></svg>
          </div>
          <div class="module-body">
            ${card.fields.length ? card.fields.map((f) => fieldControl(card, f)).join("") : '<p class="muted small">此模块无可调参数，开关即全部设置。</p>'}
          </div>
        </div>`;
      }).join("")}`).join("")
    : '<div class="card empty">没有匹配的模块，换个关键词试试。</div>'}`;
  bindAccountSelect(el);
  $("#settings-search").addEventListener("input", (ev) => {
    state.search = ev.target.value;
    localStorage.setItem("garden-search", state.search);
    const pos = ev.target.selectionStart;
    renderSettings();
    const input = $("#settings-search");
    input.focus(); input.setSelectionRange(pos, pos);
  });
  $$("[data-group]", el).forEach((b) => b.addEventListener("click", () => { state.group = b.dataset.group; localStorage.setItem("garden-group", state.group); renderSettings(); }));
  $("#only-favorites").addEventListener("click", () => { state.onlyFavorites = !state.onlyFavorites; renderSettings(); });
  $$("[data-fav]", el).forEach((b) => b.addEventListener("click", () => {
    const id = b.dataset.fav;
    state.favorites.has(id) ? state.favorites.delete(id) : state.favorites.add(id);
    localStorage.setItem("garden-favorites", JSON.stringify([...state.favorites]));
    renderSettings();
  }));
  const batchToggle = (group, on) => {
    // 整组全开同样不碰商店/续投/消耗类模块（与一键预设同一条红线）
    const targets = state.schema.cards.filter((c) => cardGroup(c) === group && cardSwitch(c) &&
      !(on && PRESET_NEVER_ON.includes(c.moduleKey)));
    if (!targets.length) return toast("该组没有可开关的模块");
    if (on && !confirm(`整组全开「${group}」的 ${targets.length} 个模块？商店/消耗类模块与付费参数不会被打开，保存后下一轮生效。`)) return;
    for (const c of targets) setPath(state.config, cardSwitch(c).path, on);
    markDirty(); renderSettings();
    toast(`已${on ? "全开" : "全关"} ${targets.length} 个模块，记得保存`);
  };
  $$("[data-group-on]", el).forEach((b) => b.addEventListener("click", () => batchToggle(b.dataset.groupOn, true)));
  $$("[data-group-off]", el).forEach((b) => b.addEventListener("click", () => batchToggle(b.dataset.groupOff, false)));
  bindPresets(el);
  $("#only-enabled").addEventListener("click", () => { state.onlyEnabled = !state.onlyEnabled; localStorage.setItem("garden-only-enabled", state.onlyEnabled ? "1" : "0"); renderSettings(); });
  $("#enabled-first").addEventListener("click", () => {
    state.enabledFirst = !state.enabledFirst;
    localStorage.setItem("garden-enabled-first", state.enabledFirst ? "1" : "0");
    renderSettings();
  });
  $$(".module-head", el).forEach((h) => h.addEventListener("click", (ev) => {
    if (ev.target.closest("[data-stop]")) return;
    const card = h.closest(".module-card");
    card.classList.toggle("open");
    card.classList.contains("open") ? state.openCards.add(card.dataset.card) : state.openCards.delete(card.dataset.card);
  }));
  $$("[data-path]", el).forEach((input) => {
    const evt = input.dataset.type === "multi" ? "click" : "change";
    input.addEventListener(evt, () => {
      const path = input.dataset.path;
      if (input.dataset.type === "bool" && input.checked && input.dataset.paid &&
          !confirm("这是付费/消耗项，开启后可能消耗元宝/道具，确认开启？保存后下一轮生效。")) {
        input.checked = false; return;
      }
      if (input.dataset.type === "bool") setPath(state.config, path, input.checked);
      else if (input.dataset.type === "number") setPath(state.config, path, input.value === "" ? 0 : Number(input.value));
      else if (input.dataset.type === "array") setPath(state.config, path, input.value.split(/[,，\s]+/).filter(Boolean).map((x) => (Number.isFinite(Number(x)) ? Number(x) : x)));
      else if (input.dataset.type === "multi") {
        const cur = (getPath(state.config, path) || []).map(String);
        const val = input.dataset.value;
        const next = cur.includes(val) ? cur.filter((x) => x !== val) : [...cur, val];
        setPath(state.config, path, next.map((x) => (Number.isFinite(Number(x)) && x.trim() !== "" ? Number(x) : x)));
        input.classList.toggle("active");
      } else setPath(state.config, path, input.value);
      if (path === "_engine.loopIntervalMinutes") state.config = normalizeEngine(state.config);
      markDirty();
      if (input.hasAttribute("data-module-switch")) renderSettings();
    });
  });
  $("#cfg-export").addEventListener("click", () => {
    if (DEMO) return toast("演示模式不导出");
    location.href = `/api/accounts/${state.accountId}/export-config`;
  });
  $("#cfg-import").addEventListener("change", async (ev) => {
    const file = ev.target.files[0];
    if (!file) return;
    try {
      const cfg = JSON.parse(await file.text());
      await api(`/api/accounts/${state.accountId}/import-config`, { method: "POST", body: { account_config: cfg } });
      state.config = null; toast("配置已导入"); loadSettings();
    } catch (e) { toast("导入失败：" + e.message); }
  });
  $("#cfg-reset").addEventListener("click", async () => {
    if (!confirm("恢复默认配置？当前账号的自定义设置将被清空（引擎间隔保留）。")) return;
    try {
      await api(`/api/accounts/${state.accountId}/config`, { method: "DELETE" });
      state.config = null; toast("已恢复默认"); loadSettings();
    } catch (e) { toast(e.message); }
  });
  markDirty();
}
$("#save-bar-text").addEventListener("click", () => { state.showChanges = !state.showChanges; markDirty(); });
$("#save-discard").addEventListener("click", () => {
  state.config = clone(state.configSaved);
  markDirty(); renderSettings(); toast("已放弃未保存的修改");
});
$("#save-apply").addEventListener("click", async () => {
  const btn = $("#save-apply");
  btn.disabled = true; btn.textContent = "保存中…";
  try {
    const payload = normalizeEngine(state.config);
    const r = await api(`/api/accounts/${state.accountId}/config`, { method: "PUT", body: { account_config: payload } });
    // 回读校验：保存后重新读取，确认与提交一致（读/存/生效一致）
    const back = await api(`/api/accounts/${state.accountId}/config`);
    const backCfg = normalizeEngine(back.account_config);
    const loopOk = Number(backCfg._engine.loopIntervalMinutes) === Number(payload._engine.loopIntervalMinutes);
    state.config = backCfg;
    state.configSaved = clone(backCfg);
    markDirty(); renderSettings();
    toast(loopOk ? "设置已保存并回读确认，下一轮生效" : "已保存，但轮询间隔回读不一致，请检查");
  } catch (e) { toast("保存失败：" + e.message); }
  btn.disabled = false; btn.textContent = "保存设置";
});

/* ---------------- 日志 ---------------- */
async function loadLogs() {
  const el = $("#view-logs");
  el.innerHTML = `<div class="view-head"><h1>日志</h1><div class="spacer"></div>
    <button class="btn btn-ghost btn-sm" id="logs-refresh">刷新</button></div>
    <div class="card empty">加载中…</div>`;
  $("#logs-refresh").addEventListener("click", loadLogs);
  let d;
  try { d = await api("/api/runs?limit=30"); }
  catch (e) { el.innerHTML = `<div class="card error">${esc(e.message)}</div>`; return; }
  state.runs = (d.runs || []).filter((r) => !state.accountId || r.accountId === state.accountId);
  if (!state.runs.some((r) => r.id === state.runId)) state.runId = state.runs[0]?.id ?? null;
  const statusBadge = (s) => s === "running" ? '<span class="badge badge-ok">运行中</span>'
    : s === "queued" ? '<span class="badge badge-warn">排队</span>'
    : s === "failed" ? '<span class="badge badge-danger">失败</span>' : '<span class="badge badge-muted">已结束</span>';
  el.innerHTML = `
    <div class="view-head"><h1>日志</h1><div class="spacer"></div>
      <button class="btn btn-ghost btn-sm" id="logs-refresh">刷新</button></div>
    ${state.runs.length ? `
    <div class="card"><h2>运行记录</h2><div class="list">
      ${state.runs.map((r) => `<div class="run-item ${r.id === state.runId ? "active" : ""}" data-run="${r.id}">
        <div class="meta"><b>#${r.id}</b> ${statusBadge(r.status)}
          <span class="muted small">${fmtTime(r.startedAt || r.createdAt)}</span>
          <div class="tail">${esc((r.tail || r.error || "").split("\n").pop())}</div></div>
      </div>`).join("")}
    </div></div>
    <div class="card"><h2 id="log-title">运行日志</h2>
      <div class="chips" style="margin-bottom:8px">
        ${[["all","全部"],["error","只看异常"],["success","只看成功"]].map(([k,label]) =>
          `<button class="chip ${state.logFilter===k?"active":""}" data-log-filter="${k}">${label}</button>`).join("")}
      </div>
      <div class="search-box" style="margin-bottom:8px">
        <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>
        <input id="log-search" placeholder="搜索日志，如：收获、97777、订单" value="${esc(state.logSearch)}" />
      </div>
      <pre class="log-tail" id="log-body">加载中…</pre>
      <p class="muted small" id="log-meta">运行中的日志每 10 秒自动刷新；历史运行为静态记录。</p></div>`
    : '<div class="card empty">暂无运行记录，启动托管后这里会显示日志。</div>'}`;
  $("#logs-refresh").addEventListener("click", loadLogs);
  $$("[data-log-filter]", el).forEach((b) => b.addEventListener("click", () => {
    state.logFilter = b.dataset.logFilter;
    localStorage.setItem("garden-log-filter", state.logFilter);
    $$("[data-log-filter]", el).forEach((x) => x.classList.toggle("active", x === b));
    renderLogBody();
  }));
  $("#log-search")?.addEventListener("input", (ev) => { state.logSearch = ev.target.value; renderLogBody(); });
  $$("[data-run]", el).forEach((item) => item.addEventListener("click", () => {
    state.runId = Number(item.dataset.run);
    loadLogs();
  }));
  if (state.runId) {
    const showLog = async () => {
      try {
        const r = await api(`/api/runs/${state.runId}`);
        const body = $("#log-body");
        if (!body) return;
        $("#log-title").textContent = `运行日志 #${r.run.id}（${r.run.status}）`;
        state.logText = r.run.log || r.run.error || "（暂无日志）";
        renderLogBody();
        if (r.run.status !== "running") clearInterval(state.logTimer);
      } catch (e) { const b = $("#log-body"); if (b) b.textContent = e.message; }
    };
    await showLog();
    clearInterval(state.logTimer);
    state.logTimer = setInterval(showLog, 10000);
  }
}

const LOG_ERROR_RE = /失败|异常|错误|error|97777|频控|被拒|超时|timeout|denied/i;
const LOG_OK_RE = /成功|完成|收获|补种|领取|上架|OK|✓/i;
function renderLogBody() {
  const body = $("#log-body");
  if (!body) return;
  const lines = (state.logText || "").split("\n");
  const kw = state.logSearch.trim().toLowerCase();
  const shown = lines.filter((line) => {
    if (state.logFilter === "error" && !LOG_ERROR_RE.test(line)) return false;
    if (state.logFilter === "success" && !LOG_OK_RE.test(line)) return false;
    return !kw || line.toLowerCase().includes(kw);
  });
  const nearBottom = body.scrollTop + body.clientHeight >= body.scrollHeight - 40;
  body.textContent = shown.length ? shown.join("\n")
    : (state.logFilter === "error" ? "（没有异常日志，很好）" : "（没有匹配的日志行）");
  const meta = $("#log-meta");
  if (meta) meta.textContent = `显示 ${shown.length}/${lines.length} 行 · 运行中的日志每 10 秒自动刷新`;
  if (nearBottom) body.scrollTop = body.scrollHeight;
}

/* ---------------- 账号 ---------------- */
async function loadAccount() {
  const el = $("#view-account");
  el.innerHTML = `<div class="view-head"><h1>账号</h1></div><div class="card empty">加载中…</div>`;
  await refreshAccounts().catch(() => {});
  const a = currentAccount();
  let bundle = null;
  if (a) { try { bundle = await api(`/api/accounts/${a.id}/bundle`); } catch { /* 摘要读取失败不阻断 */ } }
  el.innerHTML = `
    <div class="view-head"><h1>账号</h1><div class="spacer"></div>${accountSelectHtml()}</div>
    <div class="card"><h2>已绑定账号</h2>
      ${state.accounts.length ? `<div class="list">${state.accounts.map((x) => `
        <div class="run-item ${x.id === state.accountId ? "active" : ""}" data-account="${x.id}">
          <div class="meta"><b>${esc(x.label || x.gameUser)}</b>
            <span class="badge ${x.activeRun ? "badge-ok" : "badge-muted"}">${x.activeRun ? "托管中" : esc(x.status || "空闲")}</span>
            ${x.autoStart ? '<span class="badge badge-ok">开机自启</span>' : ""}
            <div class="tail">区服 ${x.server ?? "自动"} · ${x.hasBundle ? "有登录票据缓存" : "无票据缓存"}${x.lastError ? " · " + esc(x.lastError) : ""}</div>
          </div>
          <button class="btn btn-ghost btn-sm" data-delete="${x.id}">删除</button>
        </div>`).join("")}</div>` : '<p class="muted">还没有绑定账号。</p>'}
    </div>
    ${a ? `<div class="card"><h2>登录状态</h2>
      <div class="kv-grid">
        <div class="kv"><span class="k">票据缓存</span><span class="v">${bundle?.hasBundle ? "有" : "无"}</span></div>
        <div class="kv"><span class="k">票据摘要</span><span class="v">${bundle?.summary ? esc(bundle.summary.gsToken) : "—"}</span></div>
        <div class="kv"><span class="k">开机自启</span><span class="v">${a.autoStart ? "开" : "关"}</span></div>
        <div class="kv"><span class="k">启用模块</span><span class="v">${fmt((a.effectiveModules || []).length)}</span></div>
      </div>
      <p class="muted small">票据本体不在界面显示。票据过期时托管会自动全链重新登录；手机上打开游戏可能顶掉托管会话。</p>
    </div>` : ""}
    <form class="card" id="add-account-form"><h2>绑定新账号</h2>
      <label>备注名<input name="label" placeholder="如：大号" /></label>
      <label>游戏账号<input name="gameUser" required autocomplete="off" /></label>
      <label>游戏密码<input name="gamePass" type="password" required autocomplete="new-password" /></label>
      <label>区服序号（留空自动）<input name="serverIndex" type="number" min="0" /></label>
      <button class="btn btn-primary" type="submit">绑定账号</button>
      <p class="muted small">密码只存本地数据库用于托管登录，不会上传到任何第三方。</p>
    </form>
    <form class="card" id="password-form"><h2>修改控制台密码</h2>
      <label>原密码<input name="oldPassword" type="password" required autocomplete="current-password" /></label>
      <label>新密码（至少 6 位）<input name="newPassword" type="password" required autocomplete="new-password" /></label>
      <button class="btn" type="submit">修改密码</button>
      ${state.user?.role === "admin" ? '<p class="muted small">管理员功能在 <a href="/admin.html">管理后台</a>。</p>' : ""}
    </form>`;
  bindAccountSelect(el);
  $$("[data-account]", el).forEach((item) => item.addEventListener("click", (ev) => {
    if (ev.target.closest("[data-delete]")) return;
    state.accountId = Number(item.dataset.account); state.config = null; loadAccount();
  }));
  $$("[data-delete]", el).forEach((b) => b.addEventListener("click", async () => {
    if (!confirm("确定删除这个账号绑定？托管配置一并删除。")) return;
    try { await api(`/api/accounts/${b.dataset.delete}`, { method: "DELETE" }); toast("已删除"); state.config = null; loadAccount(); }
    catch (e) { toast(e.message); }
  }));
  $("#add-account-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const fd = new FormData(ev.target);
    try {
      const r = await api("/api/accounts", { method: "POST", body: {
        label: fd.get("label"), gameUser: fd.get("gameUser"), gamePass: fd.get("gamePass"),
        serverIndex: fd.get("serverIndex") || null,
      } });
      toast("绑定成功：" + (r.probe || ""));
      loadAccount();
    } catch (e) { toast(e.message); }
  });
  $("#password-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const fd = new FormData(ev.target);
    try {
      await api("/api/me/password", { method: "POST", body: { oldPassword: fd.get("oldPassword"), newPassword: fd.get("newPassword") } });
      toast("密码已修改"); ev.target.reset();
    } catch (e) { toast(e.message); }
  });
}

/* ---------------- 兑换码 ---------------- */
async function loadRedeem() {
  const el = $("#view-redeem");
  if (!state.accounts.length) { el.innerHTML = `<div class="view-head"><h1>兑换码</h1></div><div class="card empty">还没有绑定游戏账号。</div>`; return; }
  el.innerHTML = `<div class="view-head"><h1>兑换码</h1><div class="spacer"></div>${accountSelectHtml()}</div>
    <div class="card empty">加载中…</div>`;
  bindAccountSelect(el);
  let d;
  try { d = await api(`/api/accounts/${state.accountId}/redeem-codes`); }
  catch (e) { el.innerHTML = `<div class="card error">${esc(e.message)}</div>`; return; }
  const codes = d.codes || d.items || [];
  const statusOf = (c) => c.status || c.attempt_status || (c.used ? "used" : c.attempted ? "attempted" : "unused");
  const badge = (s) => s === "used" || s === "success" ? '<span class="badge badge-ok">已兑换</span>'
    : s === "unused" ? '<span class="badge badge-warn">待兑换</span>' : `<span class="badge badge-muted">${esc(s)}</span>`;
  el.innerHTML = `
    <div class="view-head"><h1>兑换码</h1><div class="spacer"></div>${accountSelectHtml()}</div>
    <div class="card">
      <p class="muted small" style="margin-top:0">本地码表模式：不调用任何第三方站点。新码在下方手动导入，托管下一轮自动兑换（需开启「兑换码」模块）。</p>
      ${codes.length ? `<div class="table-wrap"><table class="simple">
        <thead><tr><th>兑换码</th><th>状态</th><th></th></tr></thead>
        <tbody>${codes.map((c) => `<tr>
          <td>${esc(c.code)}</td><td>${badge(statusOf(c))}</td>
          <td><button class="btn btn-ghost btn-sm" data-reset-code="${esc(c.code)}">重置尝试</button></td>
        </tr>`).join("")}</tbody></table></div>`
      : '<p class="muted">码表为空，导入新码后托管会自动兑换。</p>'}
    </div>
    ${state.user?.role === "admin" ? `<form class="card" id="redeem-import-form"><h2>导入兑换码（管理员）</h2>
      <label>每行一个码，或粘贴 JSON 数组
        <textarea name="codes" rows="5" placeholder="CODE1&#10;CODE2"></textarea></label>
      <button class="btn btn-primary" type="submit">导入到本地码表</button>
    </form>` : ""}`;
  bindAccountSelect(el);
  $$("[data-reset-code]", el).forEach((b) => b.addEventListener("click", async () => {
    try {
      await api(`/api/accounts/${state.accountId}/redeem-codes/reset`, { method: "POST", body: { code: b.dataset.resetCode } });
      toast("已重置，下一轮重新尝试"); loadRedeem();
    } catch (e) { toast(e.message); }
  }));
  $("#redeem-import-form")?.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const raw = new FormData(ev.target).get("codes").trim();
    let codes;
    try { codes = raw.startsWith("[") ? JSON.parse(raw) : raw.split(/\s+/).filter(Boolean); }
    catch { return toast("JSON 解析失败"); }
    try {
      const r = await api("/api/admin/game-redeem-codes/import", { method: "POST", body: { codes } });
      toast("导入完成"); loadRedeem();
    } catch (e) { toast(e.message); }
  });
}

/* ---------------- 登录 / 启动 ---------------- */
async function boot() {
  if (DEMO) $("#demo-badge").classList.remove("hide");
  try {
    const me = await api("/api/me");
    state.user = me.user;
    $("#user-chip").textContent = me.user.username;
    $("#user-chip").classList.remove("hide");
    $("#logout-btn").classList.remove("hide");
    await refreshAccounts();
    $("#login-view").classList.add("hide");
    $("#main-view").classList.remove("hide");
    switchView(localStorage.getItem("garden-view") || "overview");
  } catch {
    $("#main-view").classList.add("hide");
    $("#login-view").classList.remove("hide");
  }
}
$("#login-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const err = $("#login-error");
  err.classList.add("hide");
  try {
    await api("/api/login", { method: "POST", body: { username: $("#login-user").value, password: $("#login-pass").value } });
    boot();
  } catch (e) {
    err.textContent = e.message;
    err.classList.remove("hide");
  }
});
$("#logout-btn").addEventListener("click", async () => {
  await api("/api/logout", { method: "POST", body: {} }).catch(() => {});
  location.reload();
});
window.addEventListener("beforeunload", (ev) => { if (state.dirty) ev.preventDefault(); });

/* ---------------- 演示数据（?demo=1，不发请求） ---------------- */
function demoSchema() {
  return { categories: [], cards: [
    { id: "mod-loop", title: "挂机大循环间隔", desc: "每轮跑完所有模块后休眠的时长，以及请求节奏。", category: "basic", moduleKey: null,
      fields: [
        { path: "_engine.loopIntervalMinutes", label: "轮询间隔（分钟）", tooltip: "默认 3 分钟；频控频繁时加大到 5-10 分钟。", options: [] },
        { path: "_engine.delayMs", label: "子步骤间隔（毫秒）", tooltip: "同一模块内连续请求的最小间隔，默认 1500。", options: [] }] },
    { id: "mod-land", title: "种花配置", desc: "自动种植、收获和补地。", category: "planting", moduleKey: "land",
      fields: [
        { path: "land_plant.auto_harvest", label: "自动收获", tooltip: "花朵成熟后自动收获", options: [] },
        { path: "land_plant.auto_plant", label: "自动种植", tooltip: "收获后自动种植新花朵", options: [] },
        { path: "land_plant.use_speed_card", label: "使用加速卡", tooltip: "消耗加速卡加速种植", options: [] },
        { path: "land_plant.plant_mode", label: "种植模式", tooltip: "选择种植策略", options: [
          { label: "指定品质", value: "quality" }, { label: "补库存", value: "restock" }, { label: "库存最少优先", value: "count" }] },
        { path: "land_plant.restock_count", label: "补库存数量", tooltip: "所有花朵都补到这个数量", options: [] }] },
    { id: "mod-pearl", title: "珍珠配置", desc: "自动雇佣、收取珍珠、开宝箱。", category: "basic", moduleKey: "pearl",
      fields: [
        { path: "pearl.enable_hire", label: "雇佣劳工", tooltip: "使用雇佣书自动雇佣劳工", options: [] },
        { path: "pearl.enable_auto_buy_ticket", label: "买雇佣书", tooltip: "雇佣券不足时自动用元宝购买雇佣书", options: [] },
        { path: "pearl.buy_ticket_yuanbao_limit", label: "元宝上限", tooltip: "购买雇佣书最多花费的元宝数量", options: [] }] },
    { id: "mod-friend-steal", title: "好友偷花", desc: "自动采摘好友成熟的花。", category: "planting", moduleKey: "friend_steal",
      fields: [{ path: "friend_steal.max_steal_per_cycle", label: "每轮偷花上限", tooltip: "", options: [] }] },
    { id: "mod-zoo", title: "喂猫撸猫", desc: "喵屋喂食、抚摸与事件处理。", category: "basic", moduleKey: "zoo",
      fields: [{ path: "zoo.auto_feed", label: "自动喂食", tooltip: "", options: [] }] },
    { id: "mod-customer-orders", title: "顾客订单", desc: "自动完成顾客订单。", category: "orders", moduleKey: "customer_orders", fields: [] },
    { id: "mod-guild-build", title: "公会建设", desc: "每日公会建设与奖励。", category: "guild", moduleKey: "guild_build", fields: [] },
    { id: "mod-act-yule", title: "鱼乐无穷", desc: "活动小游戏与奖励领取。", category: "activity", moduleKey: "act_yule", fields: [] },
  ] };
}
let demoCfg = null;
function demoApi(path, opts = {}) {
  const now = Date.now();
  if (path === "/api/me") return { user: { id: 1, username: "演示用户", role: "admin" }, running: 1 };
  if (path === "/api/accounts") return { accounts: [{ id: 1, label: "演示花园", gameUser: "demo", server: 1, status: "running", autoStart: true, hasBundle: true, activeRun: 86, effectiveModules: Array(38).fill("m") }] };
  if (path.endsWith("/dashboard")) return {
    account: { id: 1, label: "演示花园", status: "running", autoStart: true, activeRun: 86, effectiveModules: Array(38).fill("m") },
    available: true, land: { total: 64, empty: 0, water: 4, growing: 52, mature: 8 },
    resource: { "金币": 128450, "水滴": 149, "元宝": 320, "友情币": 5620 },
    run: { id: 86, status: "running", startedAt: now - 3600e3 },
    statistics: { items: [
      { key: "gold", label: "金币", day: 45200 }, { key: "exp", label: "经验", day: 3180 },
      { key: "flower", label: "收获花朵", day: 128 }, { key: "order", label: "完成订单", day: 36 }] },
  };
  if (path.endsWith("/config") && (!opts.method || opts.method === "GET")) {
    demoCfg ||= {
      script_modules: { land: true, pearl: false, friend_steal: true, zoo: true, customer_orders: true, guild_build: true, act_yule: true, redeem_code: true },
      _engine: { intervalMs: 180000, delayMs: 1500 },
      land_plant: { auto_harvest: true, auto_plant: true, use_speed_card: false, plant_mode: "restock", restock_count: 1500 },
      pearl: { enable_hire: true, enable_auto_buy_ticket: false, buy_ticket_yuanbao_limit: 25 },
      friend_steal: { max_steal_per_cycle: 50 }, zoo: { auto_feed: true },
    };
    return { account_id: 1, account_config: clone(demoCfg), custom: true };
  }
  if (path.endsWith("/config") && opts.method === "PUT") { demoCfg = clone(opts.body.account_config); return { ok: true, account_config: clone(demoCfg) }; }
  if (path.startsWith("/api/runs?")) return { runs: [
    { id: 86, accountId: 1, status: "running", startedAt: now - 3600e3, tail: "第 2 轮完成：收获 64/64 并补种" },
    { id: 85, accountId: 1, status: "finished", startedAt: now - 86400e3, tail: "正常结束" }] };
  if (/^\/api\/runs\/\d+$/.test(path)) return { run: { id: 86, status: "running",
    log: "[演示日志]\n登录成功，64 个数据块\n第 1 轮：收获 64 块，补种 64 块\n邮件领取完成\n花市上架 9 架\n培育请求被拒 code=301（示例异常）\n第 2 轮完成，等待下一轮…" } };
  if (path.endsWith("/bundle")) return { hasBundle: true, summary: { gsToken: "demo…" } };
  if (path.endsWith("/redeem-codes")) return { codes: [
    { code: "DEMO-CODE-1", status: "used" }, { code: "DEMO-CODE-2", status: "unused" }] };
  return { ok: true };
}
boot();
