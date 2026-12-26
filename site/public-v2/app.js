"use strict";
/* 我的花园世界 · 托管控制台 2.0
 * 信息架构：总览（双账号一屏）/ 设置 / 日志 / 活动 / 兑换码 / 账号。
 * 数据走 /api/v2/*（统一信封），总览经 SSE 实时推送，断线自动轮询兜底。
 * ?demo=1 使用内置演示数据（不发请求，用于截图与体验）。 */
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const DEMO = new URLSearchParams(location.search).get("demo") === "1";
const esc = (v) => String(v ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const fmt = (n) => (n == null || n === "" ? "—" : Number.isFinite(Number(n)) ? Number(n).toLocaleString("zh-CN") : String(n));
const fmtTime = (t) => {
  if (!t) return "—";
  const d = new Date(typeof t === "number" && t < 1e12 ? t * 1000 : t);
  return Number.isNaN(d.getTime()) ? String(t)
    : d.toLocaleString("zh-CN", { hour12: false, month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
};
const clone = (o) => JSON.parse(JSON.stringify(o ?? {}));
/* 本地素材小图标（可选）：有图行内辅助识别，无图/加载失败纯文字，不留占位 */
const STAT_ICON = { gld: 11, exp: 2, dmd: 1, speed_up_card: 1001 };
function iconHtml(itemId, cls = "ico", blank = false) {
  const m = state.icons;
  if (!m?.available || itemId == null) return "";
  const url = m.items?.[itemId] || m.flowers?.[itemId] || m.seeds?.[itemId];
  if (url) return `<img class="${cls}" src="${esc(url)}" alt="" loading="lazy" decoding="async" onerror="this.remove()">`;
  return blank ? `<span class="${cls}"></span>` : ""; // 仓库列表对齐用，不显示破图
}
const getPath = (o, p) => p.split(".").reduce((x, k) => (x == null ? undefined : x[k]), o);
function setPath(o, p, v) {
  const ks = p.split(".");
  let x = o;
  for (const k of ks.slice(0, -1)) { if (typeof x[k] !== "object" || x[k] == null) x[k] = {}; x = x[k]; }
  x[ks[ks.length - 1]] = v;
}

const state = {
  user: null, overview: null, accountId: null, view: "overview",
  scheduler: true, presets: [],
  schema: null, config: null, configSaved: null, configAccountId: null,
  group: localStorage.getItem("garden2-group") || "all",
  search: "", openCards: new Set(), onlyEnabled: false, onlyFavorites: false,
  favorites: new Set(JSON.parse(localStorage.getItem("garden2-favorites") || "[]")),
  runs: [], runId: null, logFilter: "all", logSearch: "", logAccount: "all",
  redeemAccountId: null, redeemFilter: "all",
  icons: null, warehouseOpen: new Set(),
  dailyCache: {}, sse: null, pollTimer: null, logTimer: null,
};

/* ------------------------------------------------------------ 主题 */
$("#theme-btn").addEventListener("click", () => {
  const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = next;
  localStorage.setItem("garden2-theme", next);
});

/* ------------------------------------------------------------ API */
async function api(path, opts = {}) {
  if (DEMO) return demoApi(path, opts);
  const r = await fetch(path, {
    headers: { "Content-Type": "application/json" },
    method: opts.method || "GET",
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok || data.ok === false)
    throw Object.assign(new Error(data.error?.message || `请求失败 (${r.status})`), { status: r.status });
  return data.data;
}
let toastTimer = null;
function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.remove("hide");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add("hide"), 3400);
}
const skeletonHtml = (n = 2) => Array.from({ length: n }, () =>
  '<div class="card skeleton" aria-hidden="true"><div class="sk-line w40"></div><div class="sk-line w80"></div><div class="sk-line w60"></div></div>').join("");

/* ------------------------------------------------------------ 导航 */
const NAV = [
  ["overview", "总览", '<path d="M3 11.5 12 4l9 7.5"/><path d="M5.5 10v9.5h13V10"/>'],
  ["settings", "设置", '<circle cx="12" cy="12" r="3.2"/><path d="M12 2.8v3M12 18.2v3M2.8 12h3M18.2 12h3M5.5 5.5l2.1 2.1M16.4 16.4l2.1 2.1M18.5 5.5l-2.1 2.1M7.6 16.4l-2.1 2.1"/>'],
  ["logs", "日志", '<path d="M6 3h9l4 4v14H6z"/><path d="M9 9h6M9 13h6M9 17h4"/>'],
  ["activities", "活动", '<path d="M12 3v3M12 6c-3 0-5 2-5 4.5C7 13 9 14 12 14s5-1 5-3.5C17 8 15 6 12 6z"/><path d="M12 14v7M8 21h8"/>'],
  ["redeem", "兑换码", '<path d="M4 8a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v2a2.5 2.5 0 0 0 0 5v1a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-1a2.5 2.5 0 0 0 0-5z"/><path d="M13 6v2M13 11v2M13 16v2"/>'],
  ["account", "账号", '<circle cx="12" cy="8" r="3.6"/><path d="M4.5 20c1.4-3.4 4.2-5 7.5-5s6.1 1.6 7.5 5"/>'],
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
  localStorage.setItem("garden2-view", view);
  renderNav();
  for (const [key] of NAV) $(`#view-${key}`).classList.toggle("hide", key !== view);
  clearInterval(state.logTimer);
  ({ overview: loadOverview, settings: loadSettings, logs: loadLogs,
     activities: loadActivities, redeem: loadRedeem, account: loadAccount })[view]?.();
  window.scrollTo({ top: 0 });
}
const accounts = () => state.overview?.accounts || [];
const accountById = (id) => accounts().find((a) => a.id === id) || null;
function accountSelectHtml(id, selected) {
  return `<select class="account-select" id="${id}" aria-label="选择账号">
    ${accounts().map((a) => `<option value="${a.id}" ${a.id === selected ? "selected" : ""}>${esc(a.nick || a.gameUser)}</option>`).join("")}
  </select>`;
}

/* ------------------------------------------------------------ 总览 */
const LAND_SEGMENTS = [
  ["ripe", "已成熟", "#e2728c"], ["growing", "生长中", "#7fb069"],
  ["needWater", "待浇水", "#7db8d9"], ["empty", "空地", "#ddd0ae"],
];
function landHtml(a) {
  if (!a.land || !a.land.total)
    return `<div class="land-strip"><div class="muted small">${a.run && !state.scheduler ? "验证模式不持有游戏会话，土地数据在正式端口显示" : a.run ? "游戏会话连接中，土地数据稍后出现…" : "未运行，暂无土地数据"}</div></div>`;
  const total = a.land.total;
  return `<div class="land-strip">
    <div class="land-bar">${LAND_SEGMENTS.map(([k, , color]) => {
      const n = Number(a.land[k]) || 0;
      return n ? `<i style="width:${(n / total) * 100}%;background:${color}"></i>` : "";
    }).join("")}</div>
    <div class="land-legend"><span>共 ${fmt(total)} 块</span>${LAND_SEGMENTS.map(([k, label, color]) =>
      `<span><span class="dot" style="background:${color}"></span>${label} ${fmt(a.land[k] || 0)}</span>`).join("")}</div>
  </div>`;
}
function sparkHtml(accountId) {
  const daily = state.dailyCache[accountId];
  if (!daily || daily.length < 2) return "";
  const vals = daily.map((d) => Number(d.gld) || 0);
  const max = Math.max(...vals, 1);
  const pts = vals.map((v, i) => `${(i / (vals.length - 1)) * 100},${40 - (v / max) * 34}`).join(" ");
  return `<div class="spark" title="近 ${vals.length} 天金币收益">
    <svg viewBox="0 0 100 44" preserveAspectRatio="none">
      <polyline points="${pts}" fill="none" stroke="var(--green)" stroke-width="2" vector-effect="non-scaling-stroke" stroke-linejoin="round"/>
    </svg>
    <div class="muted small">近 ${vals.length} 天金币收益走势</div></div>`;
}
function resourceHtml(a) {
  const r = a.resource;
  if (!r) return "";
  const items = [
    [1, "元宝", r.diamond], [11, "金币", r.gold],
    [7, "水滴", r.water_max ? `${fmt(r.water)}/${fmt(r.water_max)}` : r.water],
    [1001, "加速卡", r.speedup_card],
  ].filter(([, , v]) => v != null);
  if (!items.length) return "";
  return `<div class="res-strip">${items.map(([id, label, v]) =>
    `<span class="res">${iconHtml(id)}<span class="res-k">${label}</span><b>${typeof v === "string" ? v : fmt(v)}</b></span>`).join("")}</div>`;
}
function warehouseHtml(a) {
  const w = a.warehouse;
  if (!w?.items?.length) return "";
  return `<details class="warehouse" data-wh="${a.id}" ${state.warehouseOpen.has(a.id) ? "open" : ""}>
    <summary>仓库物品 · ${fmt(w.totalKinds)} 种（数量前 ${w.items.length}）</summary>
    <div class="wh-grid">${w.items.map((it) =>
      `<div class="wh-item">${iconHtml(it.item_id, "ico ico-lg", true)}<span class="wh-name">${esc(it.name)}</span><span class="wh-count">×${fmt(it.count)}</span></div>`).join("")}</div>
  </details>`;
}
function accountCardHtml(a) {
  const running = !!a.run;
  const today = (a.today || []).slice(0, 6);
  return `<article class="card acct-card" data-acct="${a.id}">
    <div class="acct-head">
      <div class="acct-avatar">${running ? "🌸" : "🌱"}</div>
      <div class="grow">
        <div class="acct-name">${esc(a.nick || a.gameUser)}</div>
        <div class="acct-meta">${esc(a.gameUser)}${a.server ? ` · ${esc(a.server)} 区` : ""} · 模块 ${a.modules.enabled}/${a.modules.total}</div>
        <div class="acct-badges">
          ${running
            ? `<span class="badge badge-ok"><span class="pulse"></span> 托管运行中</span>`
            : '<span class="badge">未运行</span>'}
          ${running && a.sessionReady ? '<span class="badge badge-ok">会话已连接</span>'
            : running && !state.scheduler ? '<span class="badge">验证模式</span>'
            : running ? '<span class="badge badge-warn">连接/重连中</span>' : ""}
          ${a.autoStart ? '<span class="badge badge-blue">开机自启</span>' : ""}
        </div>
      </div>
    </div>
    ${a.lastError ? `<div style="padding:12px 18px 0"><div class="alert alert-danger" style="margin:0"><span>⚠️ ${esc(a.lastError)}</span></div></div>` : ""}
    ${landHtml(a)}
    ${resourceHtml(a)}
    <div class="acct-today">
      <div class="t-title">今日收益</div>
      ${today.length ? `<div class="gain-grid">${today.map((t) => `
        <div class="gain"><div class="k">${iconHtml(STAT_ICON[t.key], "ico ico-sm")}${esc(t.label)}</div>
        <div class="v ${t.day > 0 ? "pos" : ""}">${t.day > 0 ? "+" : ""}${fmt(t.day)}</div></div>`).join("")}</div>`
        : '<div class="muted small">今天还没有统计到收益，跑完一轮后更新。</div>'}
    </div>
    ${sparkHtml(a.id)}
    ${warehouseHtml(a)}
    <div class="acct-actions">
      ${running
        ? `<button class="btn btn-danger btn-sm" data-act="stop" data-id="${a.id}">停止托管</button>`
        : `<button class="btn btn-primary btn-sm" data-act="start" data-id="${a.id}">启动托管</button>`}
      <button class="btn btn-ghost btn-sm" data-act="settings" data-id="${a.id}">设置</button>
      <button class="btn btn-ghost btn-sm" data-act="logs" data-id="${a.id}">日志</button>
      <span class="grow"></span>
      <label class="row-flex" style="margin:0;font-size:13px"><span>自启</span>
        <span class="switch"><input type="checkbox" data-act="autostart" data-id="${a.id}" ${a.autoStart ? "checked" : ""}><span class="track"></span></span>
      </label>
    </div>
  </article>`;
}
function renderOverview() {
  const el = $("#view-overview");
  const d = state.overview;
  if (!d) { el.innerHTML = `<div class="view-head"><h1>总览</h1></div>${skeletonHtml(2)}`; return; }
  const totals = d.todayTotals || [];
  const heroNums = totals.slice(0, 4);
  el.innerHTML = `
    <div class="view-head"><h1>总览</h1>
      <span class="badge ${d.running ? "badge-ok" : "badge-warn"}">${d.running}/${d.accounts.length} 个账号托管中</span>
      <div class="spacer"></div>
      <button class="btn btn-ghost btn-sm" id="ov-refresh">↻ 刷新</button>
    </div>
    ${d.accounts.length ? `
    <div class="hero">
      <div class="hero-title">今日全账号收益</div>
      <div class="hero-nums">${heroNums.length ? heroNums.map((t) => `
        <div class="num"><div class="v">${t.day > 0 ? "+" : ""}${fmt(t.day)}</div><div class="k">${iconHtml(STAT_ICON[t.key], "ico ico-sm")}${esc(t.label)}</div></div>`).join("")
        : '<div class="num"><div class="v">—</div><div class="k">暂无统计</div></div>'}</div>
      <div class="hero-sub">更新于 ${fmtTime(d.at)} · 总览为纯读取，不会额外登录游戏、不会顶掉托管会话</div>
    </div>
    <div class="account-grid">${d.accounts.map(accountCardHtml).join("")}</div>
    <div class="card">
      <h2>一键预设</h2>
      <p class="muted small" style="margin-top:-6px">应用到上方选中的账号（点账号卡的「设置」切换）。任何预设都不开付费/消耗项，元宝上限清零。</p>
      <div class="row-flex" style="margin:0 0 12px">${accountSelectHtml("preset-account", state.accountId)}</div>
      <div class="preset-row">${state.presets.map((p) => `
        <button class="preset-btn" data-preset="${p.key}">${esc(p.label)}
          <span class="preset-sub">开 ${p.modules} 个模块</span></button>`).join("")}</div>
    </div>`
    : '<div class="card empty">还没有绑定游戏账号，去「账号」页添加。</div>'}`;
  $$("details.warehouse", el).forEach((d) => d.addEventListener("toggle", () => {
    const id = Number(d.dataset.wh);
    if (d.open) state.warehouseOpen.add(id); else state.warehouseOpen.delete(id);
  }));
  $("#ov-refresh")?.addEventListener("click", () => refreshOverview(true));
  const sel = $("#preset-account");
  if (sel) sel.addEventListener("change", () => { state.accountId = Number(sel.value); });
  $$("[data-preset]", el).forEach((b) => b.addEventListener("click", () => applyPreset(b.dataset.preset, b)));
  $$("[data-act]", el).forEach((node) => {
    const id = Number(node.dataset.id);
    if (node.dataset.act === "autostart") {
      node.addEventListener("change", async () => {
        try {
          await api(`/api/v2/accounts/${id}/auto-start`, { method: "POST", body: { autoStart: node.checked } });
          toast("开机自启已" + (node.checked ? "开启" : "关闭"));
          refreshOverview();
        } catch (e) { toast(e.message); node.checked = !node.checked; }
      });
      return;
    }
    node.addEventListener("click", async () => {
      if (node.dataset.act === "settings") { state.accountId = id; state.config = null; return switchView("settings"); }
      if (node.dataset.act === "logs") { state.logAccount = String(id); return switchView("logs"); }
      if (node.dataset.act === "stop" && !confirm("确定停止托管？停止后同时关闭开机自启。")) return;
      node.disabled = true;
      try {
        await api(`/api/v2/accounts/${id}/${node.dataset.act}`, { method: "POST", body: {} });
        toast(node.dataset.act === "start" ? "已启动托管" : "已停止托管");
        refreshOverview(true);
      } catch (e) { toast(e.message); node.disabled = false; }
    });
  });
}
async function refreshOverview(manual = false) {
  try {
    state.overview = await api("/api/v2/overview");
    if (!accounts().some((a) => a.id === state.accountId)) state.accountId = accounts()[0]?.id ?? null;
    if (state.view === "overview") renderOverview();
    loadDailySparks();
  } catch (e) {
    if (manual) toast(e.message);
  }
}
async function loadDailySparks() {
  for (const a of accounts()) {
    if (state.dailyCache[a.id]) continue;
    try {
      const d = await api(`/api/v2/accounts/${a.id}/dashboard?days=14`);
      state.dailyCache[a.id] = d.daily || [];
      if (state.view === "overview") renderOverview();
    } catch { /* 走势图失败不阻断 */ }
  }
}
function loadOverview() {
  renderOverview();
  refreshOverview();
}
/* SSE 实时推送 + 轮询兜底 */
function startLive() {
  const dot = $("#live-dot");
  dot.classList.remove("hide");
  if (DEMO) { dot.className = "live-dot on"; return; }
  try {
    const es = new EventSource("/api/v2/events");
    state.sse = es;
    es.addEventListener("overview", (ev) => {
      dot.className = "live-dot on";
      try {
        state.overview = JSON.parse(ev.data);
        if (!accounts().some((a) => a.id === state.accountId)) state.accountId = accounts()[0]?.id ?? null;
        if (state.view === "overview") renderOverview();
      } catch { /* 忽略坏帧 */ }
    });
    es.onerror = () => {
      dot.className = "live-dot off";
      if (!state.pollTimer)
        state.pollTimer = setInterval(() => { if (state.view === "overview") refreshOverview(); }, 15000);
    };
    es.onopen = () => {
      dot.className = "live-dot on";
      if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; }
    };
  } catch {
    dot.className = "live-dot off";
    state.pollTimer = setInterval(() => { if (state.view === "overview") refreshOverview(); }, 15000);
  }
}
async function applyPreset(key, btn) {
  const preset = state.presets.find((p) => p.key === key);
  if (!preset || !state.accountId) return;
  btn.disabled = true;
  try {
    const preview = await api(`/api/v2/accounts/${state.accountId}/preset`, {
      method: "POST", body: { preset: key, dryRun: true },
    });
    const n = preview.changes?.length || 0;
    if (!confirm(`应用「${preset.label}」预设到 ${accountById(state.accountId)?.nick || ""}？\n\n${preset.desc}\n\n将改动 ${n} 项开关，保存后下一轮挂机生效。`)) return;
    const r = await api(`/api/v2/accounts/${state.accountId}/preset`, {
      method: "POST", body: { preset: key },
    });
    state.config = null;
    toast(r.verified ? `「${preset.label}」已应用并回读确认` : "已保存，但回读与预设不一致，请到设置页检查");
    refreshOverview(true);
  } catch (e) { toast("应用预设失败：" + e.message); }
  btn.disabled = false;
}

/* ------------------------------------------------------------ 设置 */
const GROUPS = [
  ["all", "全部"], ["daily", "日常"], ["planting", "种植"], ["orders", "订单"],
  ["social", "社交·公会"], ["pet", "宠物"], ["activity", "活动"],
];
const CARD_GROUP = {
  "mod-zoo": "pet", "mod-friend-steal": "social", "mod-friend-accept": "social",
  "mod-flower-elves": "social", "mod-pearl": "daily",
};
const NEVER_ON_KEYS = ["vip_shop", "guild_shop", "peddler", "shop_cultivate", "material_refining", "bag_use"];
function cardGroup(card) {
  if (CARD_GROUP[card.id]) return CARD_GROUP[card.id];
  if (card.category === "basic") return "daily";
  if (card.category === "guild") return "social";
  return card.category;
}
const PAID_RE = /元宝|购买|买|加速卡|VIP|付费|礼包|商店.*购|刷新.*(元宝|付费)/;
const isPaidField = (f) => PAID_RE.test(f.label + " " + (f.tooltip || ""));
function cardSwitch(card) {
  if (card.switchPath) return { path: card.switchPath, on: !!getPath(state.config, card.switchPath) };
  if (card.moduleKey) return { path: `script_modules.${card.moduleKey}`, on: !!state.config.script_modules?.[card.moduleKey] };
  return null;
}
function normalizeEngine(cfg) {
  cfg = clone(cfg);
  cfg._engine = cfg._engine || {};
  const e = cfg._engine;
  if (e.loopIntervalMinutes == null && e.intervalMs != null)
    e.loopIntervalMinutes = Math.max(1, Math.round(e.intervalMs / 60000));
  if (e.loopIntervalMinutes == null) e.loopIntervalMinutes = 3;
  if (e.delayMs == null) e.delayMs = 1500;
  e.intervalMs = Math.max(60000, Math.round(Number(e.loopIntervalMinutes) * 60000));
  return cfg;
}
async function ensureSchema() {
  if (!state.schema) state.schema = DEMO ? demoSchema() : await (await fetch("/config-schema.json")).json();
}
async function loadSettings() {
  const el = $("#view-settings");
  if (!accounts().length) {
    el.innerHTML = '<div class="view-head"><h1>设置</h1></div><div class="card empty">还没有绑定游戏账号。</div>';
    return;
  }
  await ensureSchema();
  if (!state.config || state.configAccountId !== state.accountId) {
    el.innerHTML = `<div class="view-head"><h1>设置</h1></div>${skeletonHtml(2)}`;
    try {
      const d = await api(`/api/v2/accounts/${state.accountId}/config`);
      state.config = normalizeEngine(d.config);
      state.configSaved = clone(state.config);
      state.configAccountId = state.accountId;
    } catch (e) {
      el.innerHTML = `<div class="card error">${esc(e.message)}</div>`;
      return;
    }
  }
  renderSettings();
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
function fieldControl(card, f) {
  const v = getPath(state.config, f.path);
  const paid = isPaidField(f) ? '<span class="badge badge-warn">付费/消耗 · 默认关</span>' : "";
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
      Number(cardSwitch(y)?.on || false) - Number(cardSwitch(x)?.on || false));
  el.innerHTML = `
    <div class="view-head"><h1>设置</h1><div class="spacer"></div>${accountSelectHtml("settings-account", state.accountId)}</div>
    <div class="card settings-tools">
      ${strategySummary()}
      <div class="search-box">
        <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>
        <input id="settings-search" placeholder="搜索模块或参数，如：偷花、元宝、加速" value="${esc(state.search)}" />
      </div>
      <div class="chips">
        <button class="chip ${state.onlyEnabled ? "active" : ""}" id="only-enabled">只看已启用</button>
        <button class="chip ${state.onlyFavorites ? "active" : ""}" id="only-favorites">★ 收藏（${state.favorites.size}）</button>
      </div>
      <div class="chips">${GROUPS.map(([k, label]) => `<button class="chip ${state.group === k ? "active" : ""}" data-group="${k}">${label}</button>`).join("")}</div>
      <div class="row-flex">
        <button class="btn btn-ghost btn-sm" id="cfg-export">导出配置</button>
        <label class="btn btn-ghost btn-sm" style="margin:0">导入配置<input type="file" id="cfg-import" accept=".json" class="hide" /></label>
        <button class="btn btn-ghost btn-sm" id="cfg-reset">恢复默认</button>
        <span class="muted small">保存后下一轮生效；「付费/消耗」项默认关闭，开启前请确认预算。</span>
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
                ${card.fields.some(isPaidField) ? '<span class="badge badge-warn">含付费项</span>' : ""}
              </div>
              ${card.desc ? `<div class="module-desc">${esc(card.desc)}</div>` : ""}
            </div>
            <button class="star-btn ${state.favorites.has(card.id) ? "active" : ""}" data-fav="${card.id}" data-stop title="收藏置顶" aria-label="收藏">${state.favorites.has(card.id) ? "★" : "☆"}</button>
            ${sw ? `<label class="switch" data-stop><input type="checkbox" data-path="${esc(sw.path)}" data-type="bool" data-module-switch ${NEVER_ON_KEYS.includes(card.moduleKey) ? 'data-paid="1"' : ""} ${sw.on ? "checked" : ""}><span class="track"></span></label>` : ""}
            <svg class="chev" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="m6 9 6 6 6-6"/></svg>
          </div>
          <div class="module-body">
            ${card.fields.length ? card.fields.map((f) => fieldControl(card, f)).join("") : '<p class="muted small">此模块无可调参数，开关即全部设置。</p>'}
          </div>
        </div>`;
      }).join("")}`).join("")
    : '<div class="card empty">没有匹配的模块，换个关键词试试。</div>'}`;
  $("#settings-account").addEventListener("change", (ev) => {
    state.accountId = Number(ev.target.value);
    state.config = null;
    loadSettings();
  });
  $("#settings-search").addEventListener("input", (ev) => {
    state.search = ev.target.value;
    const pos = ev.target.selectionStart;
    renderSettings();
    const input = $("#settings-search");
    input.focus(); input.setSelectionRange(pos, pos);
  });
  $$("[data-group]", el).forEach((b) => b.addEventListener("click", () => {
    state.group = b.dataset.group;
    localStorage.setItem("garden2-group", state.group);
    renderSettings();
  }));
  $("#only-enabled").addEventListener("click", () => { state.onlyEnabled = !state.onlyEnabled; renderSettings(); });
  $("#only-favorites").addEventListener("click", () => { state.onlyFavorites = !state.onlyFavorites; renderSettings(); });
  $$("[data-fav]", el).forEach((b) => b.addEventListener("click", () => {
    const id = b.dataset.fav;
    state.favorites.has(id) ? state.favorites.delete(id) : state.favorites.add(id);
    localStorage.setItem("garden2-favorites", JSON.stringify([...state.favorites]));
    renderSettings();
  }));
  const batchToggle = (group, on) => {
    const targets = state.schema.cards.filter((c) => cardGroup(c) === group && cardSwitch(c) &&
      !(on && NEVER_ON_KEYS.includes(c.moduleKey)));
    if (!targets.length) return toast("该组没有可开关的模块");
    if (on && !confirm(`整组全开 ${targets.length} 个模块？商店/消耗类模块与付费参数不会被打开，保存后下一轮生效。`)) return;
    for (const c of targets) setPath(state.config, cardSwitch(c).path, on);
    markDirty(); renderSettings();
    toast(`已${on ? "全开" : "全关"} ${targets.length} 个模块，记得保存`);
  };
  $$("[data-group-on]", el).forEach((b) => b.addEventListener("click", () => batchToggle(b.dataset.groupOn, true)));
  $$("[data-group-off]", el).forEach((b) => b.addEventListener("click", () => batchToggle(b.dataset.groupOff, false)));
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
    location.href = `/api/v2/accounts/${state.accountId}/config/export`;
  });
  $("#cfg-import").addEventListener("change", async (ev) => {
    const file = ev.target.files[0];
    if (!file) return;
    try {
      const cfg = JSON.parse(await file.text());
      await api(`/api/v2/accounts/${state.accountId}/config/import`, { method: "POST", body: { config: cfg } });
      state.config = null; toast("配置已导入"); loadSettings();
    } catch (e) { toast("导入失败：" + e.message); }
  });
  $("#cfg-reset").addEventListener("click", async () => {
    if (!confirm("恢复默认配置？当前账号的自定义设置将被清空（引擎间隔保留）。")) return;
    try {
      await api(`/api/v2/accounts/${state.accountId}/config`, { method: "DELETE" });
      state.config = null; toast("已恢复默认"); loadSettings();
    } catch (e) { toast(e.message); }
  });
  markDirty();
}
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
const fmtVal = (v) => v === true ? "开" : v === false ? "关" : Array.isArray(v) ? v.join(",") || "（空）" : v == null ? "（未填）" : String(v);
function fieldLabelByPath(path) {
  for (const c of state.schema?.cards || []) {
    if (c.moduleKey && path === "script_modules." + c.moduleKey) return c.title + "（开关）";
    const f = c.fields.find((x) => x.path === path);
    if (f) return c.title + " · " + f.label;
  }
  return path;
}
function markDirty() {
  const diffs = state.config && state.configSaved ? diffPaths(state.config, state.configSaved) : [];
  $("#save-bar").classList.toggle("hide", !diffs.length || state.view !== "settings");
  $("#save-bar-text").textContent = diffs.length ? `已改 ${diffs.length} 项 · 查看` : "设置有未保存的修改";
  const panel = $("#change-panel");
  if (!diffs.length) panel.classList.add("hide");
  panel.innerHTML = diffs.map((d) =>
    `<div class="change-row"><span>${esc(fieldLabelByPath(d.path))}</span><span class="muted">${esc(fmtVal(d.from))} → <b>${esc(fmtVal(d.to))}</b></span></div>`).join("");
}
$("#save-bar-text").addEventListener("click", () => $("#change-panel").classList.toggle("hide"));
$("#save-discard").addEventListener("click", () => {
  state.config = clone(state.configSaved);
  markDirty(); renderSettings(); toast("已放弃未保存的修改");
});
$("#save-apply").addEventListener("click", async () => {
  const btn = $("#save-apply");
  btn.disabled = true; btn.textContent = "保存中…";
  try {
    const payload = normalizeEngine(state.config);
    const back = await api(`/api/v2/accounts/${state.accountId}/config`, {
      method: "PUT", body: { config: payload },
    });
    const backCfg = normalizeEngine(back.config);
    const loopOk = Number(backCfg._engine.loopIntervalMinutes) === Number(payload._engine.loopIntervalMinutes);
    state.config = backCfg;
    state.configSaved = clone(backCfg);
    $("#change-panel").classList.add("hide");
    markDirty(); renderSettings(); refreshOverview();
    toast(loopOk ? "设置已保存并回读确认，下一轮生效" : "已保存，但轮询间隔回读不一致，请检查");
  } catch (e) { toast("保存失败：" + e.message); }
  btn.disabled = false; btn.textContent = "保存设置";
});

/* ------------------------------------------------------------ 日志 */
const RUN_STATUS = {
  running: ["运行中", "badge-ok"], queued: ["排队中", "badge-blue"],
  finished: ["已完成", ""], stopped: ["已停止", "badge-warn"], failed: ["失败", "badge-danger"],
};
async function loadLogs() {
  const el = $("#view-logs");
  el.innerHTML = `<div class="view-head"><h1>日志</h1><div class="spacer"></div>
    <button class="btn btn-ghost btn-sm" id="logs-refresh">↻ 刷新</button></div>${skeletonHtml(2)}`;
  $("#logs-refresh").addEventListener("click", loadLogs);
  try {
    const q = new URLSearchParams({ limit: "30" });
    if (state.logAccount !== "all") q.set("accountId", state.logAccount);
    const d = await api(`/api/v2/runs?${q}`);
    state.runs = d.runs || [];
  } catch (e) {
    el.innerHTML += `<div class="card error">${esc(e.message)}</div>`;
    return;
  }
  renderLogs();
  // 有运行中的任务时自动刷新日志尾巴
  if (state.runs.some((r) => r.status === "running"))
    state.logTimer = setInterval(() => { if (state.view === "logs") loadLogs(); }, 20000);
}
function renderLogs() {
  const el = $("#view-logs");
  const kw = state.logSearch.trim().toLowerCase();
  const runs = state.runs.filter((r) => {
    if (state.logFilter === "error" && !(r.error || r.status === "failed")) return false;
    if (state.logFilter === "running" && r.status !== "running") return false;
    return !kw || JSON.stringify(r).toLowerCase().includes(kw);
  });
  el.innerHTML = `
    <div class="view-head"><h1>日志</h1><div class="spacer"></div>
      <button class="btn btn-ghost btn-sm" id="logs-refresh">↻ 刷新</button></div>
    <div class="card settings-tools">
      <div class="chips" style="margin-top:0">
        <button class="chip ${state.logAccount === "all" ? "active" : ""}" data-log-acct="all">全部账号</button>
        ${accounts().map((a) => `<button class="chip ${state.logAccount === String(a.id) ? "active" : ""}" data-log-acct="${a.id}">${esc(a.nick || a.gameUser)}</button>`).join("")}
      </div>
      <div class="chips">
        ${[["all", "全部"], ["running", "运行中"], ["error", "只看异常"]].map(([k, label]) =>
          `<button class="chip ${state.logFilter === k ? "active" : ""}" data-log-filter="${k}">${label}</button>`).join("")}
      </div>
      <div class="search-box">
        <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>
        <input id="log-search" placeholder="搜索日志关键词" value="${esc(state.logSearch)}" />
      </div>
      <p class="muted small">运行记录保留最近 3 天；点开一条看完整日志。</p>
    </div>
    ${runs.length ? runs.map((r) => {
      const [label, cls] = RUN_STATUS[r.status] || [r.status, ""];
      const acct = accountById(r.accountId);
      return `<button class="run-item ${state.runId === r.id ? "active" : ""}" data-run="${r.id}">
        <div class="run-main">
          <div class="run-title">#${r.id} · ${esc(acct?.nick || acct?.gameUser || ("账号 " + r.accountId))}
            <span class="badge ${cls}">${label}</span>
            <span class="muted small">${fmtTime(r.startedAt || r.createdAt)}${r.finishedAt ? " → " + fmtTime(r.finishedAt) : ""}</span>
          </div>
          ${r.error ? `<div class="run-tail error">${esc(r.error)}</div>` : ""}
          ${(r.tail || []).map((line) => `<div class="run-tail">${esc(line)}</div>`).join("")}
        </div>
        <svg class="chev" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="m9 6 6 6-6 6"/></svg>
      </button>
      ${state.runId === r.id ? '<div id="run-detail"></div>' : ""}`;
    }).join("") : '<div class="card empty">没有匹配的运行记录。</div>'}`;
  $("#logs-refresh").addEventListener("click", loadLogs);
  $$("[data-log-acct]", el).forEach((b) => b.addEventListener("click", () => { state.logAccount = b.dataset.logAcct; loadLogs(); }));
  $$("[data-log-filter]", el).forEach((b) => b.addEventListener("click", () => { state.logFilter = b.dataset.logFilter; renderLogs(); }));
  $("#log-search").addEventListener("input", (ev) => {
    state.logSearch = ev.target.value;
    const pos = ev.target.selectionStart;
    renderLogs();
    const input = $("#log-search");
    input.focus(); input.setSelectionRange(pos, pos);
  });
  $$("[data-run]", el).forEach((b) => b.addEventListener("click", async () => {
    const id = Number(b.dataset.run);
    state.runId = state.runId === id ? null : id;
    renderLogs();
    if (!state.runId) return;
    const detail = $("#run-detail");
    detail.innerHTML = skeletonHtml(1);
    try {
      const d = await api(`/api/v2/runs/${id}`);
      const lines = (d.run.log || "").split("\n").map((line) => {
        const cls = /失败|错误|error|异常|9777/i.test(line) ? "lg-err"
          : /成功|完成|收获|领取/.test(line) ? "lg-ok"
          : /跳过|等待|退避|频控/.test(line) ? "lg-warn" : "";
        return `<span class="${cls}">${esc(line)}</span>`;
      }).join("\n");
      detail.innerHTML = `<div class="card">
        <h2>运行 #${id} 日志 ${d.run.truncated ? '<span class="badge badge-warn">仅显示尾部</span>' : ""}</h2>
        <div class="log-box">${lines || "（暂无日志）"}</div></div>`;
      const box = $(".log-box", detail);
      box.scrollTop = box.scrollHeight;
    } catch (e) {
      detail.innerHTML = `<div class="card error">${esc(e.message)}</div>`;
    }
  }));
}

/* ------------------------------------------------------------ 活动 */
async function loadActivities() {
  const el = $("#view-activities");
  el.innerHTML = `<div class="view-head"><h1>活动</h1></div>${skeletonHtml(2)}`;
  let d;
  try { d = await api("/api/v2/activities"); }
  catch (e) { el.innerHTML = `<div class="card error">${esc(e.message)}</div>`; return; }
  const COVERAGE = {
    dedicated: ["专属模块", "badge-ok"],
    generic: ["通用领取", "badge-blue"],
    review: ["待评估", "badge-warn"],
  };
  el.innerHTML = `
    <div class="view-head"><h1>活动</h1>
      <span class="badge">${d.total} 个进行中</span><div class="spacer"></div>
      <button class="btn btn-ghost btn-sm" id="act-refresh">↻ 刷新</button></div>
    <div class="stat-row">
      <div class="stat-card"><div class="v">${d.dedicated}</div><div class="k">专属模块覆盖</div></div>
      <div class="stat-card"><div class="v">${d.generic}</div><div class="k">通用领取覆盖</div></div>
      <div class="stat-card"><div class="v">${d.review}</div><div class="k">带商店/订单待评估</div></div>
    </div>
    <div class="card">
      <p class="muted small" style="margin-top:0">活动清单由挂机每轮自动探测记录${d.updatedAt ? `（更新于 ${fmtTime(d.updatedAt)}）` : ""}。
      新活动出现会自动标记评估；抽奖商店/礼包等付费玩法不自动购买。</p>
      ${d.activities.length ? d.activities.map((a) => {
        const [label, cls] = COVERAGE[a.coverage] || [a.coverage, ""];
        const parts = [];
        if (a.taskCount) parts.push(`任务 ${a.taskCount}`);
        if (a.boxCount) parts.push(`宝箱 ${a.boxCount}`);
        if (a.shopCount) parts.push(`商店 ${a.shopCount}`);
        if (a.orderCount) parts.push(`订单 ${a.orderCount}`);
        const ends = a.endsAt && new Date(a.endsAt).getFullYear() < 2040 ? ` · 结束 ${fmtTime(a.endsAt)}` : "";
        return `<div class="act-row">
          <div class="grow"><div class="act-name">${esc(a.name)}</div>
          <div class="act-meta">${parts.join(" · ") || "无任务/宝箱"}${ends}</div></div>
          <span class="badge ${cls}">${label}</span>
        </div>`;
      }).join("") : '<div class="empty muted" style="text-align:center;padding:20px">还没有探测到活动，挂机跑一轮后出现。</div>'}
    </div>`;
  $("#act-refresh").addEventListener("click", loadActivities);
}

/* ------------------------------------------------------------ 兑换码 */
const KIND_LABEL = { long: "长期码", weekly: "周码", hourly: "小时码", unknown: "未知" };
async function loadRedeem() {
  const el = $("#view-redeem");
  if (!accounts().length) {
    el.innerHTML = '<div class="view-head"><h1>兑换码</h1></div><div class="card empty">还没有绑定游戏账号。</div>';
    return;
  }
  if (!state.redeemAccountId) state.redeemAccountId = state.accountId;
  el.innerHTML = `<div class="view-head"><h1>兑换码</h1></div>${skeletonHtml(2)}`;
  let d, sync = null;
  try {
    d = await api(`/api/v2/accounts/${state.redeemAccountId}/redeem`);
    sync = await api("/api/v2/redeem/sync-state").catch(() => null);
  } catch (e) {
    el.innerHTML = `<div class="card error">${esc(e.message)}</div>`;
    return;
  }
  const s = d.summary || {};
  const FILTERS = [["all", "全部"], ["valid", "未过期"], ["success", "已兑换"], ["expired", "已过期"]];
  const codes = (d.codes || []).filter((c) => {
    if (state.redeemFilter === "valid") return !c.expired;
    if (state.redeemFilter === "success") return c.attempt_status === "success" || c.attempt_status === "already_used";
    if (state.redeemFilter === "expired") return c.expired;
    return true;
  }).slice().reverse();
  el.innerHTML = `
    <div class="view-head"><h1>兑换码</h1><div class="spacer"></div>
      ${accountSelectHtml("redeem-account", state.redeemAccountId)}</div>
    <div class="stat-row">
      <div class="stat-card"><div class="v">${fmt(s.total)}</div><div class="k">码表总数（双账号共享）</div></div>
      <div class="stat-card"><div class="v">${fmt(s.success)}</div><div class="k">本账号已兑换</div></div>
      <div class="stat-card"><div class="v">${fmt(s.will_retry)}</div><div class="k">待尝试</div></div>
      <div class="stat-card"><div class="v">${fmt(s.expired)}</div><div class="k">已过期（不试）</div></div>
    </div>
    <div class="card">
      <p class="muted small" style="margin-top:0">码表全局共享：任一账号/渠道抓到的码，所有账号自动兑换。
      长期码永不过期；周码（TapTap）约一周；直播小时码次日中午过期。过期自动跳过，不反复试。
      ${sync?.lastSyncAt ? `上次同步 ${fmtTime(sync.lastSyncAt)}。` : ""}</p>
      <div class="chips">${FILTERS.map(([k, label]) =>
        `<button class="chip ${state.redeemFilter === k ? "active" : ""}" data-redeem-filter="${k}">${label}</button>`).join("")}</div>
      ${codes.length ? codes.slice(0, 120).map((c) => {
        const status = c.expired ? '<span class="badge">已过期</span>'
          : c.attempt_status === "success" ? '<span class="badge badge-ok">兑换成功</span>'
          : c.attempt_status === "already_used" ? '<span class="badge badge-blue">已使用</span>'
          : c.attempt_status === "failed" ? `<span class="badge badge-danger">失败${c.will_retry ? " · 将重试" : ""}</span>`
          : '<span class="badge badge-warn">待尝试</span>';
        return `<div class="code-row">
          <div class="grow"><div class="code-text">${esc(c.code)}</div>
          <div class="code-meta">${KIND_LABEL[c.kind] || c.kind}${c.source ? " · " + esc(c.source) : ""}
            ${c.expires_at ? " · 过期 " + fmtTime(c.expires_at) : ""}
            ${c.attempt_message ? " · " + esc(c.attempt_message) : ""}</div></div>
          ${status}
          ${c.attempt_status && !c.expired ? `<button class="btn btn-ghost btn-sm" data-reset-code="${esc(c.code)}">重试</button>` : ""}
        </div>`;
      }).join("") : '<div class="muted" style="text-align:center;padding:20px">这个筛选下没有码。</div>'}
      ${codes.length > 120 ? `<p class="muted small">仅显示最近 120 个（共 ${codes.length} 个）。</p>` : ""}
    </div>
    <div class="card">
      <h2>手动导入</h2>
      <p class="muted small">每行一个码，或粘贴 JSON 数组。长期码用 <code>[{"code":"...","kind":"long"}]</code>。</p>
      <textarea class="code-import" id="code-import" placeholder="每行一个兑换码"></textarea>
      <div class="row-flex"><button class="btn btn-primary btn-sm" id="code-import-btn">导入码表</button></div>
    </div>`;
  $("#redeem-account").addEventListener("change", (ev) => {
    state.redeemAccountId = Number(ev.target.value);
    loadRedeem();
  });
  $$("[data-redeem-filter]", el).forEach((b) => b.addEventListener("click", () => {
    state.redeemFilter = b.dataset.redeemFilter;
    loadRedeem();
  }));
  $$("[data-reset-code]", el).forEach((b) => b.addEventListener("click", async () => {
    try {
      await api(`/api/v2/accounts/${state.redeemAccountId}/redeem/reset`, {
        method: "POST", body: { code: b.dataset.resetCode },
      });
      toast("已重置，下一轮挂机会重新尝试");
      loadRedeem();
    } catch (e) { toast(e.message); }
  }));
  $("#code-import-btn").addEventListener("click", async () => {
    const raw = $("#code-import").value.trim();
    if (!raw) return toast("先粘贴兑换码");
    let codes;
    try {
      codes = raw.startsWith("[") ? JSON.parse(raw)
        : raw.split(/\s+/).filter(Boolean).map((code) => ({ code }));
    } catch { return toast("JSON 解析失败"); }
    try {
      const r = await api("/api/v2/redeem/import", { method: "POST", body: { codes } });
      toast(`导入完成：新增 ${r.summary?.added ?? "?"} 个`);
      loadRedeem();
    } catch (e) { toast("导入失败：" + e.message); }
  });
}

/* ------------------------------------------------------------ 账号 */
function loadAccount() {
  const el = $("#view-account");
  el.innerHTML = `
    <div class="view-head"><h1>账号</h1></div>
    ${accounts().length ? `<div class="account-grid">${accounts().map((a) => `
      <div class="card">
        <h2>${esc(a.nick || a.gameUser)}</h2>
        <div class="kv-grid">
          <div class="kv"><div class="k">游戏账号</div><div class="v">${esc(a.gameUser)}</div></div>
          <div class="kv"><div class="k">区服</div><div class="v">${esc(a.server ?? "—")}</div></div>
          <div class="kv"><div class="k">状态</div><div class="v">${a.run ? "托管中" : esc(a.status || "未运行")}</div></div>
          <div class="kv"><div class="k">开机自启</div><div class="v">${a.autoStart ? "开" : "关"}</div></div>
          <div class="kv"><div class="k">启用模块</div><div class="v">${a.modules.enabled}/${a.modules.total}</div></div>
          <div class="kv"><div class="k">登录票据</div><div class="v">${a.hasBundle ? "已缓存" : "无"}</div></div>
        </div>
        <div class="row-flex">
          <button class="btn btn-ghost btn-sm" data-acct-settings="${a.id}">模块设置</button>
          <button class="btn btn-danger btn-sm" data-acct-delete="${a.id}">删除账号</button>
        </div>
      </div>`).join("")}</div>` : '<div class="card empty">还没有绑定游戏账号。</div>'}
    <div class="card">
      <h2>添加游戏账号</h2>
      <form id="add-account-form">
        <label>备注名（可选）<input name="label" placeholder="如：大号" /></label>
        <label>游戏账号<input name="gameUser" required autocomplete="off" /></label>
        <label>游戏密码<input name="gamePass" type="password" required autocomplete="new-password" /></label>
        <label>区服编号（可选）<input name="serverIndex" type="number" min="0" placeholder="如 1234" /></label>
        <button class="btn btn-primary" type="submit">添加并探测登录</button>
        <p class="muted small">密码只保存在本机数据库，不进仓库。添加后到总览启动托管、选一键预设即可。</p>
      </form>
    </div>
    <div class="card">
      <h2>修改控制台密码</h2>
      <form id="password-form">
        <label>原密码<input name="oldPassword" type="password" required autocomplete="current-password" /></label>
        <label>新密码（至少 6 位）<input name="newPassword" type="password" required autocomplete="new-password" /></label>
        <button class="btn btn-primary" type="submit">修改密码</button>
      </form>
    </div>
    <div class="card">
      <h2>关于 2.0</h2>
      <p class="muted small">协议层复用已验证的 1.x 核心；后端 API 重组（统一信封 + SSE 实时推送），
      并提供 MCP 工具入口（POST /mcp，令牌在本机 data/mcp-token），AI 客户端可直接查总览、看日志、应用预设。
      1.x 控制台保留在 <a href="/legacy/">/legacy/</a> 可回滚对照。</p>
    </div>`;
  $$("[data-acct-settings]", el).forEach((b) => b.addEventListener("click", () => {
    state.accountId = Number(b.dataset.acctSettings);
    state.config = null;
    switchView("settings");
  }));
  $$("[data-acct-delete]", el).forEach((b) => b.addEventListener("click", async () => {
    if (!confirm("确定删除这个游戏账号？托管配置与统计将一并删除。")) return;
    try {
      await api(`/api/v2/accounts/${b.dataset.acctDelete}`, { method: "DELETE" });
      toast("已删除");
      await refreshOverview();
      loadAccount();
    } catch (e) { toast(e.message); }
  }));
  $("#add-account-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const fd = new FormData(ev.target);
    const btn = ev.target.querySelector("button[type=submit]");
    btn.disabled = true; btn.textContent = "探测登录中…";
    try {
      const r = await api("/api/v2/accounts", { method: "POST", body: {
        label: fd.get("label"), gameUser: fd.get("gameUser"),
        gamePass: fd.get("gamePass"), serverIndex: fd.get("serverIndex"),
      } });
      toast("已添加。" + (r.probe || ""));
      await refreshOverview();
      loadAccount();
    } catch (e) { toast(e.message); }
    btn.disabled = false; btn.textContent = "添加并探测登录";
  });
  $("#password-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const fd = new FormData(ev.target);
    try {
      await api("/api/v2/me/password", { method: "POST", body: {
        oldPassword: fd.get("oldPassword"), newPassword: fd.get("newPassword"),
      } });
      toast("密码已修改");
      ev.target.reset();
    } catch (e) { toast(e.message); }
  });
}

/* ------------------------------------------------------------ 演示数据 */
function demoSchema() {
  const card = (id, title, desc, category, moduleKey, fields = []) =>
    ({ id, title, desc, category, moduleKey, switchPath: null, fields });
  const f = (path, label, tooltip = "") => ({ path, label, tooltip, options: [] });
  return {
    categories: [],
    cards: [
      card("mod-land", "种花配置", "收获、补种、浇水", "planting", "land", [
        f("land_plant.restock_count", "补库存数量"), f("land_plant.use_speed_card", "使用加速卡")]),
      card("mod-daily-sign", "自动签到", "每日签到领取", "basic", "daily_sign"),
      card("mod-friend-steal", "好友偷花", "自动偷好友成熟的花", "social", "friend_steal", [
        f("friend_steal.max_steal_per_cycle", "每轮最多偷花数")]),
      card("mod-zoo", "喂猫撸猫", "喵屋日常", "pet", "zoo", [f("zoo.auto_buy_food", "自动买猫粮")]),
      card("mod-redeem", "兑换码", "自动兑换新码", "basic", "redeem_code"),
    ],
  };
}
function demoApi(path, opts = {}) {
  const acct = (id, nick, gameUser, server, gold) => ({
    id, nick, gameUser, server, status: "running", lastError: null,
    autoStart: true, hasBundle: true, run: { id: 100 + id, status: "running", startedAt: Date.now() - 36e5 },
    sessionReady: true, modules: { enabled: 62, total: 70 },
    land: { total: 64, ripe: 8, growing: 44, needWater: 4, empty: 8 },
    today: [
      { key: "gld", label: "金币", day: gold }, { key: "exp", label: "经验", day: 86400 },
      { key: "flower_harvest_num", label: "收花数", day: 512 }, { key: "dmd", label: "钻石", day: 36 },
    ],
  });
  const accountsDemo = [acct(1, "s1234.示例花园", "demo1", 1234, 486200), acct(2, "s5678.示例小院", "demo2", 5678, 312750)];
  if (path === "/api/v2/auth/me") return { user: { id: 1, username: "演示用户", role: "admin" }, version: "2.0.0", scheduler: true };
  if (path === "/api/v2/presets") return { presets: [
    { key: "full", label: "🌕 全自动", desc: "常用模块全开，付费项不开。", modules: 62 },
    { key: "planting", label: "🌱 只种花", desc: "只种花培育。", modules: 10 },
    { key: "rest", label: "🌙 休息", desc: "仅签到/邮件/兑换码。", modules: 3 },
  ] };
  if (path === "/api/v2/icons") return { available: false, items: {}, flowers: {}, seeds: {}, resources: {} };
  if (path === "/api/v2/overview") return {
    at: Date.now(), version: "2.0.0", scheduler: true, running: 2, accounts: accountsDemo,
    todayTotals: [
      { key: "gld", label: "金币", day: 798950 }, { key: "exp", label: "经验", day: 172800 },
      { key: "flower_harvest_num", label: "收花数", day: 1024 }, { key: "dmd", label: "钻石", day: 72 },
    ],
  };
  if (path.includes("/dashboard")) return {
    daily: Array.from({ length: 14 }, (_, i) => ({ stat_date: `2026-12-${i + 7}`, gld: 200000 + i * 26000 + (i % 3) * 40000 })),
  };
  if (path.includes("/config") && (!opts.method || opts.method === "GET")) return {
    accountId: 1, custom: true, revision: "demo", moduleNames: {},
    config: {
      script_modules: { land: true, daily_sign: true, friend_steal: true, zoo: true, redeem_code: true },
      land_plant: { plant_mode: "restock", restock_count: 1500, use_speed_card: false },
      friend_steal: { max_steal_per_cycle: 50 }, zoo: { auto_buy_food: false },
      _engine: { loopIntervalMinutes: 3, intervalMs: 180000, delayMs: 1500 },
    },
  };
  if (path.startsWith("/api/v2/runs?")) return { runs: [
    { id: 102, accountId: 1, status: "running", startedAt: Date.now() - 36e5, finishedAt: null, error: null,
      tail: ["[12:01:03] 收获 24/24 并续种完成", "[12:01:20] 居民订单交付 6 单"] },
    { id: 101, accountId: 2, status: "finished", startedAt: Date.now() - 72e5, finishedAt: Date.now() - 36e5, error: null,
      tail: ["[11:02:44] 每日任务宝箱已领取"] },
  ], nextBefore: null };
  if (path === "/api/v2/activities") return {
    updatedAt: new Date().toISOString(), total: 4, dedicated: 2, generic: 1, review: 1,
    activities: [
      { name: "花之密令第18期", coverage: "dedicated", taskCount: 12, boxCount: 5, shopCount: 0, orderCount: 0, endsAt: null },
      { name: "为紫打call改造", coverage: "dedicated", taskCount: 0, boxCount: 4, shopCount: 1, orderCount: 0, endsAt: null },
      { name: "拾露生花", coverage: "generic", taskCount: 8, boxCount: 5, shopCount: 0, orderCount: 0, endsAt: null },
      { name: "精灵花抽奖商店17期", coverage: "review", taskCount: 0, boxCount: 0, shopCount: 1, orderCount: 0, endsAt: null },
    ],
  };
  if (path.includes("/redeem") && !path.includes("sync")) return {
    summary: { total: 127, success: 31, will_retry: 2, expired: 114 },
    codes: [
      { code: "冬庭拾趣花影从容", kind: "hourly", source: "worldchat", expired: false, attempt_status: "success", attempt_message: null, expires_at: new Date(Date.now() + 36e5).toISOString(), will_retry: false },
      { code: "示例长期码", kind: "long", source: "manual", expired: false, attempt_status: "success", attempt_message: null, expires_at: null, will_retry: false },
      { code: "上周礼包码示例", kind: "weekly", source: "taptap", expired: true, attempt_status: "failed", attempt_message: "已过期", expires_at: new Date(Date.now() - 864e5).toISOString(), will_retry: false },
    ],
  };
  if (path === "/api/v2/redeem/sync-state") return { lastSyncAt: Date.now() - 36e5 };
  if (path.includes("/preset")) return { dryRun: !!opts.body?.dryRun, changes: [], verified: true };
  return { done: true };
}

/* ------------------------------------------------------------ 启动 */
async function boot() {
  if (DEMO) $("#demo-badge").classList.remove("hide");
  let me;
  try {
    me = await api("/api/v2/auth/me");
  } catch {
    $("#login-view").classList.remove("hide");
    return;
  }
  state.user = me.user;
  state.scheduler = me.scheduler !== false;
  if (!state.scheduler) $("#verify-badge").classList.remove("hide");
  const chip = $("#user-chip");
  chip.textContent = me.user.username;
  chip.classList.remove("hide");
  $("#logout-btn").classList.remove("hide");
  $("#login-view").classList.add("hide");
  $("#main-view").classList.remove("hide");
  try { state.presets = (await api("/api/v2/presets")).presets || []; } catch { state.presets = []; }
  try { state.icons = await api("/api/v2/icons"); } catch { state.icons = null; }
  await refreshOverview();
  startLive();
  const saved = localStorage.getItem("garden2-view");
  switchView(NAV.some(([k]) => k === saved) ? saved : "overview");
}
$("#login-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const err = $("#login-error");
  err.classList.add("hide");
  try {
    await api("/api/v2/auth/login", { method: "POST", body: {
      username: $("#login-user").value, password: $("#login-pass").value,
    } });
    boot();
  } catch (e) {
    err.textContent = e.message;
    err.classList.remove("hide");
  }
});
$("#logout-btn").addEventListener("click", async () => {
  await api("/api/v2/auth/logout", { method: "POST", body: {} }).catch(() => {});
  location.reload();
});
boot();
