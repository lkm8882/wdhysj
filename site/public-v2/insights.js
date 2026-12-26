"use strict";
/* 报表页：简报 / 收益 / 土地仓库 / 健康 / 活动日历 / 兑换分析 / 种植参考。
 * 自注入导航项与页面，不改 app.js 结构；数据走 /api/v2/insights/* 只读接口。 */
(function () {
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const esc = (v) => String(v ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const fmt = (n) => (n == null || n === "" ? "—" : Number.isFinite(Number(n)) ? Number(n).toLocaleString("zh-CN") : String(n));
  const DEMO = new URLSearchParams(location.search).get("demo") === "1";

  async function api(path) {
    const r = await fetch(path, { headers: { "Content-Type": "application/json" } });
    const data = await r.json().catch(() => ({}));
    if (!r.ok || data.ok === false) throw new Error(data.error?.message || `请求失败 (${r.status})`);
    return data.data;
  }

  const TABS = [
    ["briefing", "每日简报"], ["report", "收益报表"], ["garden", "土地仓库"],
    ["health", "模块健康"], ["calendar", "活动日历"], ["redeem", "兑换分析"],
    ["planting", "种植参考"],
  ];
  const st = {
    tab: "briefing", accounts: [], accountId: null, icons: null,
    report: null, metric: "gld", garden: null, whSearch: "", whSort: "count", whPage: 0,
    health: null, healthBadOnly: false, plotSel: null,
  };

  function iconHtml(itemId) {
    const m = st.icons;
    if (!m?.available || itemId == null) return "";
    const url = m.items?.[itemId] || m.flowers?.[itemId] || m.seeds?.[itemId];
    return url ? `<img class="ico" src="${esc(url)}" alt="" loading="lazy" decoding="async" onerror="this.remove()">` : "";
  }

  /* ---------------------------------------------------------- 注入导航/页面 */
  function ensureDom() {
    const content = $("#content");
    if (!content) return false;
    if (!$("#view-insights")) {
      const sec = document.createElement("section");
      sec.id = "view-insights";
      sec.className = "view hide";
      content.appendChild(sec);
    }
    const nav = $("#sidenav");
    if (nav && !nav.querySelector('[data-view="insights"]')) {
      const b = document.createElement("button");
      b.className = "nav-item";
      b.dataset.view = "insights";
      b.innerHTML = `<svg viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20V10M10 20V4M16 20v-8M22 20H2"/></svg><span>报表</span>`;
      b.addEventListener("click", show);
      nav.appendChild(b);
    }
    return true;
  }
  function hideInsights() {
    $("#view-insights")?.classList.add("hide");
    $('#sidenav [data-view="insights"]')?.classList.remove("active");
  }
  async function show() {
    $$("#content .view").forEach((v) => v.classList.toggle("hide", v.id !== "view-insights"));
    $$("#sidenav .nav-item").forEach((b) => b.classList.toggle("active", b.dataset.view === "insights"));
    localStorage.setItem("garden2-view", "insights");
    window.scrollTo({ top: 0 });
    await load();
  }
  // app.js 每次 renderNav 会重写导航 innerHTML，观察并补回报表项；
  // 点其他导航时隐藏报表页（app.js 不认识它）
  const mo = new MutationObserver(() => { ensureDom(); });
  function watch() {
    const nav = $("#sidenav");
    if (!nav) return setTimeout(watch, 300);
    ensureDom();
    mo.observe(nav, { childList: true });
    nav.addEventListener("click", (ev) => {
      const b = ev.target.closest(".nav-item");
      if (b && b.dataset.view !== "insights") hideInsights();
    });
    if (localStorage.getItem("garden2-view") === "insights" && !$("#main-view").classList.contains("hide"))
      show();
  }

  /* ---------------------------------------------------------- 通用渲染 */
  function shell(body) {
    return `<div class="view-head"><h2 style="margin:0">报表</h2><span class="muted small">只读数据，不影响托管</span></div>
      <div class="ins-tabs">${TABS.map(([k, label]) =>
        `<button class="chip ins-tab ${st.tab === k ? "active" : ""}" data-ins-tab="${k}">${label}</button>`).join("")}</div>
      ${body}`;
  }
  function accountSelect() {
    return `<select id="ins-account" aria-label="选择账号">${st.accounts.map((a) =>
      `<option value="${a.id}" ${a.id === st.accountId ? "selected" : ""}>${esc(a.nick)}</option>`).join("")}</select>`;
  }
  function bindCommon(el) {
    $$("[data-ins-tab]", el).forEach((b) => b.addEventListener("click", () => { st.tab = b.dataset.insTab; load(); }));
    $("#ins-account", el)?.addEventListener("change", (ev) => {
      st.accountId = Number(ev.target.value); st.whPage = 0; st.plotSel = null; load();
    });
  }
  const errHtml = (e) => `<div class="card empty">加载失败：${esc(e.message)}</div>`;

  async function load() {
    const el = $("#view-insights");
    if (!el) return;
    if (DEMO) { el.innerHTML = shell('<div class="card empty">演示模式不加载报表数据</div>'); bindCommon(el); return; }
    el.innerHTML = shell('<div class="card skeleton" aria-hidden="true"><div class="sk-line w40"></div><div class="sk-line w80"></div></div>');
    bindCommon(el);
    try {
      if (!st.accounts.length) {
        const ov = await api("/api/v2/overview");
        st.accounts = ov.accounts.map((a) => ({ id: a.id, nick: a.nick }));
        st.accountId = st.accounts[0]?.id ?? null;
        api("/api/v2/icons").then((m) => { st.icons = m; }).catch(() => {});
      }
      const render = { briefing: vBriefing, report: vReport, garden: vGarden,
        health: vHealth, calendar: vCalendar, redeem: vRedeem, planting: vPlanting }[st.tab];
      el.innerHTML = shell(await render());
      bindCommon(el);
      bindTab(el);
    } catch (e) {
      el.innerHTML = shell(errHtml(e));
      bindCommon(el);
    }
  }

  /* ---------------------------------------------------------- 每日简报 */
  async function vBriefing() {
    const d = await api("/api/v2/insights/briefing");
    const cards = d.accounts.map((a) => `<div class="card">
      <h3 style="margin-top:0">${esc(a.nick)} · 昨日收益</h3>
      ${a.yesterday.length ? `<div class="ins-kv">${a.yesterday.map((i) =>
        `<span>${esc(i.label)} <b>${fmt(i.value)}</b></span>`).join("")}</div>`
        : '<p class="muted">昨日暂无统计（托管未运行或数据未同步）</p>'}
      <p class="small muted" style="margin-bottom:0">昨夜小时码候选 ${fmt(a.nightRedeem.codes)} 个（含世界频道误报），
        本号成功兑换 <b>${fmt(a.nightRedeem.success)}</b> 个</p>
    </div>`).join("");
    const soon = d.endingSoon.length
      ? `<div class="card"><h3 style="margin-top:0">即将结束的活动</h3>${d.endingSoon.map((a) =>
          `<p style="margin:4px 0">${esc(a.name)} <span class="badge badge-warn">${a.daysLeft === 0 ? "今天结束" : `${a.daysLeft} 天后结束`}</span></p>`).join("")}</div>`
      : "";
    const fresh = d.newActivities.length
      ? `<div class="card"><h3 style="margin-top:0">近 7 天新活动</h3>${d.newActivities.map((a) =>
          `<p style="margin:4px 0">${esc(a.name)} <span class="muted small">${esc(String(a.firstSeen).slice(0, 10))} 首见</span></p>`).join("")}</div>`
      : "";
    return `<p class="muted small">昨日（${esc(d.yesterday)}）收益与昨夜 19:00–22:00 直播码结果，早上打开即可看。</p>
      <div class="ins-grid2">${cards}</div>${soon}${fresh}`;
  }

  /* ---------------------------------------------------------- 收益报表 */
  async function vReport() {
    const d = await api("/api/v2/insights/report?days=14");
    st.report = d;
    const shortNick = (n) => esc(String(n).split(".").pop());
    const head = `<tr><th>指标</th>${d.accounts.map((a) => `<th title="${esc(a.nick)}">${shortNick(a.nick)}今日</th>`).join("")}
      <th>合计今日</th><th>合计本周</th><th>合计本月</th><th>合计累计</th></tr>`;
    const rows = d.totals.map((t) => `<tr><td>${esc(t.label)}</td>
      ${d.accounts.map((a) => `<td>${fmt(a.statistics.items.find((i) => i.key === t.key)?.day)}</td>`).join("")}
      <td><b>${fmt(t.day)}</b></td><td>${fmt(t.week)}</td><td>${fmt(t.month)}</td><td>${fmt(t.total)}</td></tr>`).join("");
    const metricOpts = d.totals.map((t) =>
      `<option value="${t.key}" ${t.key === st.metric ? "selected" : ""}>${esc(t.label)}</option>`).join("");
    // 近 14 天合计柱状图（双账号相加）
    const dates = [...new Set(d.accounts.flatMap((a) => a.daily.map((r) => r.stat_date)))].sort().slice(-14);
    const vals = dates.map((dt) => d.accounts.reduce((s, a) =>
      s + Number(a.daily.find((r) => r.stat_date === dt)?.[st.metric] || 0), 0));
    const max = Math.max(1, ...vals);
    const bars = dates.map((dt, i) => `<div class="ins-bar" title="${dt} ${fmt(vals[i])}">
      <i style="height:${Math.max(2, (vals[i] / max) * 84)}px"></i><span>${dt.slice(5)}</span></div>`).join("");
    return `<div class="card"><div class="ins-toolbar"><b>双账号对比</b>
        <span class="muted small">${esc(d.periods?.d || "")} · 本周 ${esc(d.periods?.w || "")}</span>
        <span style="flex:1"></span><button class="btn btn-ghost btn-sm" id="ins-csv">导出 CSV</button></div>
      <div class="ins-table-wrap"><table class="ins-table">${head}${rows}</table></div></div>
      <div class="card"><div class="ins-toolbar"><b>近 14 天趋势（双账号合计）</b>
        <select id="ins-metric">${metricOpts}</select></div>
        <div class="ins-bars">${bars || '<span class="muted">暂无数据</span>'}</div></div>`;
  }

  /* ---------------------------------------------------------- 土地仓库 */
  const plotClass = (p) => p.flower_id <= 0 ? "empty" : p.ripe ? "ripe" : p.state === 1 ? "need-water" : "growing";
  const plotLabel = (p) => p.flower_id <= 0 ? "空地" : p.ripe ? "已成熟" : p.state === 1 ? "待浇水" : "生长中";
  function countdown(p) {
    if (!p.ripe_at) return "";
    const ms = p.ripe_at - Date.now();
    if (ms <= 0) return "已成熟";
    const h = Math.floor(ms / 3600e3), m = Math.floor((ms % 3600e3) / 60e3);
    return h ? `${h} 小时 ${m} 分后成熟` : `${m} 分钟后成熟`;
  }
  async function vGarden() {
    const d = await api(`/api/v2/accounts/${st.accountId}/garden`);
    st.garden = d;
    if (!d.sessionReady)
      return `<div class="ins-toolbar">${accountSelect()}</div>
        <div class="card empty">该账号会话未连接，土地/仓库数据在托管运行时显示</div>`;
    const plots = d.land?.plots || [];
    const next = plots.filter((p) => p.flower_id > 0 && !p.ripe && p.ripe_at > Date.now())
      .sort((a, b) => a.ripe_at - b.ripe_at)[0];
    const sel = plots.find((p) => p.idx === st.plotSel);
    const landCard = `<div class="card"><h3 style="margin-top:0">土地地图
        <span class="muted small">共 ${fmt(d.land?.total)} 块 · 成熟 ${fmt(d.land?.ripe)} · 空地 ${fmt(d.land?.empty)}
        ${next ? `· 下一批 ${esc(countdown(next))}` : ""}</span></h3>
      <div class="ins-land-grid">${plots.map((p) => `<button class="ins-plot ${plotClass(p)} ${p.idx === st.plotSel ? "sel" : ""}"
        data-plot="${p.idx}" title="${esc(p.flower_name || "空地")}">${iconHtml(p.flower_id) || esc(p.flower_id > 0 ? p.flower_name.slice(0, 4) : "空")}</button>`).join("")}</div>
      <p class="small" style="margin-bottom:0">${sel
        ? `地块 ${sel.idx}：${esc(sel.flower_name || "空地")} · ${plotLabel(sel)}${sel.flower_id > 0 ? ` · ${esc(countdown(sel))}` : ""}`
        : '<span class="muted">点地块看花名与成熟倒计时；粉=成熟 绿=生长 蓝=待浇水</span>'}</p></div>`;
    const wh = filteredWarehouse();
    const pageSize = 60;
    const pages = Math.max(1, Math.ceil(wh.length / pageSize));
    st.whPage = Math.min(st.whPage, pages - 1);
    const items = wh.slice(st.whPage * pageSize, (st.whPage + 1) * pageSize);
    const whCard = `<div class="card"><h3 style="margin-top:0">仓库
        <span class="muted small">${fmt((d.warehouse || []).length)} 种 · 花库 ${fmt((d.flowers || []).length)} 种</span></h3>
      <div class="ins-toolbar">
        <input type="search" id="ins-wh-search" placeholder="搜物品名" value="${esc(st.whSearch)}">
        <select id="ins-wh-sort">
          <option value="count" ${st.whSort === "count" ? "selected" : ""}>按数量</option>
          <option value="name" ${st.whSort === "name" ? "selected" : ""}>按名称</option>
          <option value="id" ${st.whSort === "id" ? "selected" : ""}>按编号</option>
        </select></div>
      <div class="ins-wh-grid">${items.map((i) => `<div class="ins-wh-item">${iconHtml(i.item_id)}
        <span class="nm" title="${esc(i.name)}">${esc(i.name)}</span><b>${fmt(i.count)}</b></div>`).join("")
        || '<span class="muted">没有匹配物品</span>'}</div>
      ${pages > 1 ? `<div class="ins-toolbar" style="margin-top:10px">
        <button class="btn btn-ghost btn-sm" id="ins-wh-prev" ${st.whPage === 0 ? "disabled" : ""}>上一页</button>
        <span class="muted small">${st.whPage + 1} / ${pages}</span>
        <button class="btn btn-ghost btn-sm" id="ins-wh-next" ${st.whPage >= pages - 1 ? "disabled" : ""}>下一页</button></div>` : ""}
    </div>`;
    const cul = d.cultivate?.flowers || [];
    const culCard = `<div class="card"><h3 style="margin-top:0">培育与伙伴</h3>
      <p class="small">已培育花种 ${fmt(cul.length)} 种 · 好友 ${fmt((d.friends || []).length)} 人
      ${d.resource ? `· 等级 ${fmt(d.resource.level)}` : ""}</p>
      ${cul.length ? `<div class="ins-wh-grid">${cul.slice(0, 60).map((f) => `<div class="ins-wh-item">${iconHtml(f.flower_id)}
        <span class="nm">${esc(f.name)}</span><span class="muted small">Lv.${fmt(f.level)}</span></div>`).join("")}</div>` : ""}
      ${d.lastLines?.length ? `<p class="small muted" style="margin-bottom:0">最近动态：<br>${d.lastLines.map(esc).join("<br>")}</p>` : ""}
    </div>`;
    return `<div class="ins-toolbar">${accountSelect()}
      <span class="muted small">${d.run ? `运行中（任务 #${d.run.id}）` : "未运行"}</span></div>
      ${landCard}${whCard}${culCard}`;
  }
  function filteredWarehouse() {
    const list = [...(st.garden?.warehouse || [])];
    const q = st.whSearch.trim();
    const out = q ? list.filter((i) => i.name.includes(q) || String(i.item_id) === q) : list;
    if (st.whSort === "count") out.sort((a, b) => b.count - a.count);
    else if (st.whSort === "name") out.sort((a, b) => a.name.localeCompare(b.name, "zh"));
    else out.sort((a, b) => a.item_id - b.item_id);
    return out;
  }

  /* ---------------------------------------------------------- 模块健康 */
  async function vHealth() {
    const d = await api(`/api/v2/accounts/${st.accountId}/module-health`);
    st.health = d;
    const badge = { ok: '<span class="badge badge-ok">正常</span>',
      capped: '<span class="badge badge-blue">今日上限</span>',
      backoff: '<span class="badge badge-danger">退避中</span>',
      idle: '<span class="badge badge-warn">未执行</span>',
      off: '<span class="badge">已关闭</span>' };
    const mods = d.modules.filter((m) => !st.healthBadOnly || m.status === "backoff" || m.status === "idle");
    return `<div class="ins-toolbar">${accountSelect()}
        <span class="muted small">采样最近 ${fmt(d.sampledRuns.length)} 次运行日志</span>
        <span style="flex:1"></span>
        <button class="chip ${st.healthBadOnly ? "active" : ""}" id="ins-health-bad">只看异常</button></div>
      <div class="chips">
        <span class="chip">正常 ${fmt(d.summary.ok)}</span><span class="chip">今日上限 ${fmt(d.summary.capped)}</span>
        <span class="chip">退避 ${fmt(d.summary.backoff)}</span><span class="chip">开启未执行 ${fmt(d.summary.idle)}</span>
        <span class="chip">已关闭 ${fmt(d.summary.off)}</span></div>
      <div class="card"><div class="ins-table-wrap"><table class="ins-table">
        <tr><th>模块</th><th>状态</th><th>执行次数</th><th>上限跳过</th><th>退避次数</th></tr>
        ${mods.map((m) => `<tr><td>${esc(m.name)}</td><td>${badge[m.status]}</td>
          <td>${fmt(m.runs)}</td><td>${fmt(m.capped)}</td><td>${fmt(m.backoff)}</td></tr>`).join("")}
      </table></div>
      <p class="small muted" style="margin-bottom:0">「开启未执行」可能是节流/轮次未排到，也可能是漏做，连续多日出现值得查。改开关去「设置」页。</p></div>`;
  }

  /* ---------------------------------------------------------- 活动日历 */
  async function vCalendar() {
    const d = await api("/api/v2/insights/activities-calendar");
    const cov = { dedicated: '<span class="badge badge-ok">专属模块</span>',
      generic: '<span class="badge badge-blue">通用领取</span>',
      review: '<span class="badge badge-warn">待评估</span>' };
    const upd = d.updatedAt ? new Date(d.updatedAt).toLocaleString("zh-CN", { hour12: false, month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "—";
    return `<p class="muted small">按结束时间排序（探测更新 ${esc(upd)}）</p>
      <div class="card"><div class="ins-table-wrap"><table class="ins-table">
      <tr><th>活动</th><th>覆盖</th><th>剩余</th><th>任务</th><th>宝箱</th><th>商店</th></tr>
      ${d.activities.map((a) => `<tr><td>${esc(a.name)}</td><td>${cov[a.coverage]}</td>
        <td>${a.daysLeft == null ? '<span class="muted">常驻</span>'
          : a.daysLeft <= 2 ? `<span class="badge badge-danger">${a.daysLeft === 0 ? "今天结束" : a.daysLeft + " 天"}</span>`
          : `${a.daysLeft} 天`}</td>
        <td>${fmt(a.taskCount)}</td><td>${fmt(a.boxCount)}</td><td>${fmt(a.shopCount)}</td></tr>`).join("")}
      </table></div></div>`;
  }

  /* ---------------------------------------------------------- 兑换分析 */
  async function vRedeem() {
    const d = await api("/api/v2/insights/redeem-analysis");
    const kind = { hourly: "小时码", weekly: "周码", long: "长期码", unknown: "未知" };
    return `<div class="chips">
        <span class="chip">码表 ${fmt(d.totals.codes)} 个</span>
        <span class="chip">小时码 ${fmt(d.totals.hourly)}</span>
        <span class="chip">已过期 ${fmt(d.totals.expired)}</span>
        <span class="chip">兑换成功 ${fmt(d.attempts.success || 0)} 次</span>
        <span class="chip">失败 ${fmt(d.attempts.failed || 0)} 次</span></div>
      <div class="card"><div class="ins-table-wrap"><table class="ins-table">
      <tr><th>渠道</th><th>类型</th><th>码数</th><th>成功</th><th>失败</th><th>成功率</th><th>入库→兑换</th></tr>
      ${d.bySource.map((r) => {
        const tot = r.success + r.failed;
        return `<tr><td>${esc(r.source)}</td><td>${kind[r.kind] || esc(r.kind)}</td>
          <td>${fmt(r.codes)}</td><td>${fmt(r.success)}</td><td>${fmt(r.failed)}</td>
          <td>${tot ? Math.round((r.success / tot) * 100) + "%" : "—"}</td>
          <td>${r.avgDelaySec == null ? "—" : r.avgDelaySec < 120 ? r.avgDelaySec + " 秒" : Math.round(r.avgDelaySec / 60) + " 分钟"}</td></tr>`;
      }).join("")}
      </table></div>
      <p class="small muted" style="margin-bottom:0">成功/失败按双账号尝试次数计；「入库→兑换」为成功兑换距码入库的平均时延，越小说明渠道越及时。</p></div>`;
  }

  /* ---------------------------------------------------------- 种植参考 */
  async function vPlanting() {
    const d = await api(`/api/v2/accounts/${st.accountId}/planting-advice`);
    if (!d.available)
      return `<div class="ins-toolbar">${accountSelect()}</div><div class="card empty">${esc(d.reason)}</div>`;
    return `<div class="ins-toolbar">${accountSelect()}<span class="muted small">${esc(d.scope)} · 前 20</span></div>
      <div class="card"><div class="ins-table-wrap"><table class="ins-table">
      <tr><th>花种</th><th>售价区间</th><th>售价中位</th><th>收获经验</th><th>收获金币</th></tr>
      ${d.flowers.map((f) => `<tr><td>${iconHtml(f.flower_id)}${esc(f.name)}</td>
        <td>${f.sellRange ? f.sellRange.map(fmt).join(" / ") : "—"}</td>
        <td><b>${fmt(f.sellMid)}</b></td><td>${fmt(f.exp)}</td><td>${fmt(f.gld)}</td></tr>`).join("")}
      </table></div><p class="small muted" style="margin-bottom:0">${esc(d.note)}</p></div>`;
  }

  /* ---------------------------------------------------------- 页签内事件 */
  function bindTab(el) {
    $("#ins-metric", el)?.addEventListener("change", (ev) => { st.metric = ev.target.value; load(); });
    $("#ins-csv", el)?.addEventListener("click", () => {
      const d = st.report;
      if (!d) return;
      const lines = [["指标", ...d.accounts.map((a) => a.nick + "今日"), "合计今日", "合计本周", "合计本月", "合计累计"].join(",")];
      for (const t of d.totals)
        lines.push([t.label, ...d.accounts.map((a) => a.statistics.items.find((i) => i.key === t.key)?.day ?? 0),
          t.day, t.week, t.month, t.total].join(","));
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob(["\ufeff" + lines.join("\n")], { type: "text/csv" }));
      a.download = "garden-report.csv";
      a.click();
      URL.revokeObjectURL(a.href);
    });
    $$("[data-plot]", el).forEach((b) => b.addEventListener("click", () => {
      st.plotSel = Number(b.dataset.plot); load();
    }));
    $("#ins-wh-search", el)?.addEventListener("input", (ev) => {
      st.whSearch = ev.target.value; st.whPage = 0;
      clearTimeout(st._whT); st._whT = setTimeout(load, 350);
    });
    $("#ins-wh-sort", el)?.addEventListener("change", (ev) => { st.whSort = ev.target.value; st.whPage = 0; load(); });
    $("#ins-wh-prev", el)?.addEventListener("click", () => { st.whPage--; load(); });
    $("#ins-wh-next", el)?.addEventListener("click", () => { st.whPage++; load(); });
    $("#ins-health-bad", el)?.addEventListener("click", () => { st.healthBadOnly = !st.healthBadOnly; load(); });
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", watch);
  else watch();
})();
