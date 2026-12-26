"use strict";
/**
 * v2/insights.js — 报表页接口（对挂机有益的数据视图，全部只读）
 *
 * 收益报表+双账号对比 / 每日简报 / 土地地图+仓库+培育伙伴 /
 * 执行检查表（模块健康度）/ 活动日历 / 兑换码渠道分析 / 种植参考。
 * 数据全部来自现成来源：account_stats、act-probe.json、兑换码表、
 * 挂机中账号的 loginData 解码、最近运行日志。不新增游戏协议请求，
 * 不改变任何托管行为，付费项与此无关。
 */
const fs = require("node:fs");
const path = require("node:path");

const { db, q, now } = require("../lib/db");
const AC = require("../lib/accountconfig");
const businessstats = require("../lib/businessstats");

const pad = (n) => String(n).padStart(2, "0");
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const dayOffset = (base, n) => new Date(base.getFullYear(), base.getMonth(), base.getDate() + n);

/* ------------------------------------------------------------ 收益报表 */

function reportData(user, days) {
  const accounts = q.accountsOf.all(user.id).map((a) => ({
    id: a.id,
    nick: a.game_nick || a.label || a.game_user,
    statistics: businessstats.getBusinessStatistics(a),
    daily: businessstats.getDailySeries(a.id, days),
  }));
  // 双账号合计（同指标相加），前端对比表与合计行共用
  const totals = businessstats.ITEMS.map(([key, label]) => {
    const t = { key, label, day: 0, week: 0, month: 0, total: 0 };
    for (const a of accounts) {
      const i = a.statistics.items.find((x) => x.key === key);
      if (i) for (const p of ["day", "week", "month", "total"]) t[p] += i[p];
    }
    return t;
  });
  return { at: now(), days, accounts, totals, periods: accounts[0]?.statistics.periods || null };
}

/* ------------------------------------------------------------ 每日简报 */

/** 昨夜直播码窗口：昨天 18:00 ~ 今天 01:00 入库的小时码 */
function lastNightWindow(at = new Date()) {
  const start = new Date(at.getFullYear(), at.getMonth(), at.getDate() - 1, 18, 0, 0);
  const end = new Date(at.getFullYear(), at.getMonth(), at.getDate(), 1, 0, 0);
  return { start: start.getTime(), end: end.getTime() };
}

function briefingData(user) {
  const today = new Date();
  const yesterday = ymd(dayOffset(today, -1));
  const win = lastNightWindow(today);
  const accounts = q.accountsOf.all(user.id);
  const statStmt = db.prepare("SELECT * FROM account_stats WHERE account_id = ? AND stat_date = ?");
  const nightCodes = db.prepare(
    "SELECT code FROM game_redeem_codes WHERE kind = 'hourly' AND synced_at >= ? AND synced_at < ?"
  ).all(win.start, win.end).map((r) => r.code);
  const attemptStmt = db.prepare(
    "SELECT status, COUNT(*) AS n FROM game_redeem_attempts WHERE account_id = ? AND code IN (SELECT code FROM game_redeem_codes WHERE kind = 'hourly' AND synced_at >= ? AND synced_at < ?) GROUP BY status"
  );
  const perAccount = accounts.map((a) => {
    const row = statStmt.get(a.id, yesterday) || {};
    const items = businessstats.ITEMS
      .map(([key, label]) => ({ key, label, value: Number(row[key] || 0) }))
      .filter((i) => i.value !== 0);
    const att = Object.fromEntries(attemptStmt.all(a.id, win.start, win.end).map((r) => [r.status, r.n]));
    return {
      id: a.id,
      nick: a.game_nick || a.label || a.game_user,
      yesterday: items,
      nightRedeem: { codes: nightCodes.length, success: att.success || 0, failed: att.failed || 0 },
    };
  });
  const cal = activitiesCalendar();
  return {
    at: now(),
    yesterday,
    accounts: perAccount,
    nightCodes: nightCodes.length,
    endingSoon: cal.activities.filter((a) => a.daysLeft != null && a.daysLeft <= 2),
    newActivities: cal.newRecent,
  };
}

/* ------------------------------------------------------------ 活动日历 */

function readActProbe() {
  const file = process.env.ACT_PROBE_FILE || path.join(__dirname, "..", "data", "act-probe.json");
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}

function activitiesCalendar(at = Date.now()) {
  const raw = readActProbe();
  const activities = (raw?.current || []).map((a) => {
    const ends = a.endsAt ? Date.parse(a.endsAt) : NaN;
    // 2054 年那种是常驻活动占位日期，不当真实截止
    const real = Number.isFinite(ends) && ends - at < 366 * 86400e3;
    return {
      name: a.name,
      tmpType: a.tmpType,
      endsAt: real ? a.endsAt : null,
      daysLeft: real ? Math.max(0, Math.ceil((ends - at) / 86400e3)) : null,
      taskCount: a.taskCount || 0,
      boxCount: a.boxCount || 0,
      shopCount: a.shopCount || 0,
      orderCount: a.orderCount || 0,
      coverage: a.known ? "dedicated" : (a.shopCount > 0 || a.orderCount > 0) ? "review" : "generic",
    };
  }).sort((x, y) => (x.daysLeft ?? 1e9) - (y.daysLeft ?? 1e9) || x.name.localeCompare(y.name, "zh"));
  const seen = raw?.seen || {};
  const newRecent = Object.values(seen)
    .filter((s) => s.firstSeen && at - Date.parse(s.firstSeen) < 7 * 86400e3)
    .map((s) => ({ name: s.name, firstSeen: s.firstSeen }))
    .sort((x, y) => Date.parse(y.firstSeen) - Date.parse(x.firstSeen));
  return { updatedAt: raw?.updatedAt || null, activities, newRecent };
}

/* ------------------------------------------------------------ 兑换分析 */

function redeemAnalysis() {
  const bySource = db.prepare(`
    SELECT c.source AS source, c.kind AS kind, COUNT(DISTINCT c.code) AS codes,
      SUM(CASE WHEN a.status = 'success' THEN 1 ELSE 0 END) AS success,
      SUM(CASE WHEN a.status = 'failed' THEN 1 ELSE 0 END) AS failed,
      AVG(CASE WHEN a.status = 'success' AND a.attempted_at >= c.synced_at
               THEN (a.attempted_at - c.synced_at) / 1000.0 END) AS avgDelaySec
    FROM game_redeem_codes c
    LEFT JOIN game_redeem_attempts a ON a.code = c.code
    GROUP BY c.source, c.kind
    ORDER BY codes DESC`).all();
  const totals = db.prepare(`
    SELECT COUNT(*) AS codes,
      SUM(CASE WHEN kind = 'hourly' THEN 1 ELSE 0 END) AS hourly,
      SUM(CASE WHEN expires_at IS NOT NULL AND expires_at < ? THEN 1 ELSE 0 END) AS expired
    FROM game_redeem_codes`).get(now());
  const attempts = db.prepare(
    "SELECT status, COUNT(*) AS n FROM game_redeem_attempts GROUP BY status").all();
  return {
    at: now(),
    totals,
    attempts: Object.fromEntries(attempts.map((r) => [r.status, r.n])),
    bySource: bySource.map((r) => ({
      source: r.source || "unknown", kind: r.kind || "unknown", codes: r.codes,
      success: r.success || 0, failed: r.failed || 0,
      avgDelaySec: r.avgDelaySec == null ? null : Math.round(r.avgDelaySec),
    })),
  };
}

/* ------------------------------------------------------- 土地/仓库/伙伴 */

function gardenData(account, sched) {
  const run = q.activeRunOfAccount.get(account.id) || null;
  const live = sched ? sched.getLiveSession(account.id) : null;
  const out = {
    id: account.id,
    nick: account.game_nick || account.label || account.game_user,
    sessionReady: !!live,
    run: run ? { id: run.id, status: run.status, startedAt: run.started_at } : null,
    land: null, warehouse: null, flowers: null, cultivate: null,
    friends: null, resource: null, lastLines: [],
  };
  if (run) {
    try {
      const tail = q.runLogTail.get(-4001, run.id)?.log || "";
      out.lastLines = tail.split("\n").filter(Boolean).slice(-5);
    } catch { /* 尾巴读不到不阻断 */ }
  }
  if (live) {
    try {
      const views = require("../lib/modulestate").decodeAll(live.loginData);
      out.land = views.land;
      out.warehouse = views.warehouse;
      out.flowers = views.flowers;
      out.cultivate = views.status?.cultivate || null;
      out.friends = (views.friends || []).slice(0, 200);
      if (views.resource) {
        out.resource = { ...views.resource };
        delete out.resource.charm;
        delete out.resource.uid;
      }
    } catch { /* 解码失败按无数据 */ }
  }
  return out;
}

/* ------------------------------------------------------------ 模块健康度 */

/**
 * 从运行日志解析每模块状态。日志锚点（engine-v2）：
 *   [engine-v2] 执行模块 <中文名>
 *   [engine-v2] <中文名> 今日已上限（…），跳过 / 今日达到限制
 *   [engine-v2] <中文名> 连续异常 N 次，退避中（M 分钟后重试），跳过
 * 中文名有重名（自动签到×2），按名聚合，开关状态取任一开启。
 */
function parseModuleHealth(logText, enabledByName) {
  const stats = new Map();
  const get = (name) => {
    if (!stats.has(name)) stats.set(name, { name, runs: 0, capped: 0, backoff: 0, lastBackoffMin: null });
    return stats.get(name);
  };
  for (const line of String(logText || "").split("\n")) {
    let m = line.match(/\[engine-v2\] 执行模块 (.+)$/);
    if (m) { get(m[1].trim()).runs++; continue; }
    m = line.match(/\[engine-v2\] (.+?) 今日(?:已上限|达到限制)/);
    if (m) { get(m[1].trim()).capped++; continue; }
    m = line.match(/\[engine-v2\] (.+?) 连续异常 \d+ 次，退避中（(\d+) 分钟后重试）/);
    if (m) { const s = get(m[1].trim()); s.backoff++; s.lastBackoffMin = Number(m[2]); }
  }
  const names = new Set([...Object.keys(enabledByName || {}), ...stats.keys()]);
  return [...names].map((name) => {
    const s = stats.get(name) || { name, runs: 0, capped: 0, backoff: 0, lastBackoffMin: null };
    const enabled = !!(enabledByName || {})[name];
    const status = !enabled ? "off"
      : s.backoff > 0 && s.runs === 0 ? "backoff"
      : s.runs > 0 ? "ok"
      : s.capped > 0 ? "capped"
      : "idle";
    return { ...s, enabled, status };
  }).sort((a, b) => {
    const rank = { backoff: 0, idle: 1, capped: 2, ok: 3, off: 4 };
    return rank[a.status] - rank[b.status] || a.name.localeCompare(b.name, "zh");
  });
}

const healthCache = new Map(); // accountId -> {at, data}
function moduleHealth(account) {
  const cached = healthCache.get(account.id);
  if (cached && Date.now() - cached.at < 60e3) return cached.data;
  let cfg = null;
  try { cfg = AC.resolveConfig(account.opts); } catch { /* 空 */ }
  const mods = cfg?.script_modules || {};
  const enabledByName = {};
  for (const [key, name] of Object.entries(AC.MODULE_NAMES))
    enabledByName[name] = enabledByName[name] || !!mods[key];
  // 最近 8 次运行的日志尾部：整机约 15 分钟替换一次、模块轮转执行，
  // 采样太少会把「还没轮到」误报成未执行。只读不写。
  const runs = db.prepare(
    "SELECT id, status, created_at, substr(log, -200000) AS log FROM runs WHERE account_id = ? ORDER BY id DESC LIMIT 8"
  ).all(account.id);
  const text = runs.map((r) => r.log || "").join("\n");
  const modules = parseModuleHealth(text, enabledByName);
  const data = {
    id: account.id,
    nick: account.game_nick || account.label || account.game_user,
    sampledRuns: runs.map((r) => ({ id: r.id, status: r.status, createdAt: r.created_at })),
    summary: {
      ok: modules.filter((m) => m.status === "ok").length,
      capped: modules.filter((m) => m.status === "capped").length,
      backoff: modules.filter((m) => m.status === "backoff").length,
      idle: modules.filter((m) => m.status === "idle").length,
      off: modules.filter((m) => m.status === "off").length,
    },
    modules,
  };
  healthCache.set(account.id, { at: Date.now(), data });
  return data;
}

/* ------------------------------------------------------------ 种植参考 */

/** 花种经济数据（本地可选文件，由 tools-extract-flower-economy.js 生成，不入库） */
function flowerEconomy() {
  const file = process.env.FLOWER_ECONOMY_FILE ||
    path.join(__dirname, "..", "data", "flower-economy.json");
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    return Array.isArray(raw.flowers) ? raw : null;
  } catch { return null; }
}

function plantingAdvice(account, sched) {
  const eco = flowerEconomy();
  if (!eco) return { available: false, reason: "本地还没有花种经济数据（售价/经验），运行 tools-extract-flower-economy.js 生成后可用" };
  let cultivated = null;
  const live = sched ? sched.getLiveSession(account.id) : null;
  if (live) {
    try {
      const views = require("../lib/modulestate").decodeAll(live.loginData);
      cultivated = new Set((views.status?.cultivate?.ids || []).map(Number));
    } catch { /* 按全部 */ }
  }
  const rows = eco.flowers
    .filter((f) => !cultivated || cultivated.has(f.flower_id))
    .map((f) => ({ ...f, sellMid: f.sellRange?.length ? f.sellRange[Math.floor(f.sellRange.length / 2)] : null }))
    .filter((f) => f.sellMid != null)
    .sort((a, b) => b.sellMid - a.sellMid)
    .slice(0, 20);
  return {
    available: true,
    scope: cultivated ? "已培育花种" : "全部花种（会话未连接，未按培育过滤）",
    note: "按单株售价中位排序；配置表无生长时长，算不了金币/小时，仅供选种参考，实际种植仍按现有模块策略",
    flowers: rows,
  };
}

/* ---------------------------------------------------------------- 路由 */

function registerInsights(r, { sched, requireUser, ownedAccount, ok, clampInt }) {
  r.get("/api/v2/insights/report", (ctx) => {
    const u = requireUser(ctx);
    ok(ctx.res, reportData(u, clampInt(ctx.query.get("days") ?? 14, 7, 90, 14)));
  });
  r.get("/api/v2/insights/briefing", (ctx) => {
    const u = requireUser(ctx);
    ok(ctx.res, briefingData(u));
  });
  r.get("/api/v2/insights/activities-calendar", (ctx) => {
    requireUser(ctx);
    ok(ctx.res, activitiesCalendar());
  });
  r.get("/api/v2/insights/redeem-analysis", (ctx) => {
    requireUser(ctx);
    ok(ctx.res, redeemAnalysis());
  });
  r.get("/api/v2/accounts/:id/garden", (ctx) => {
    ok(ctx.res, gardenData(ownedAccount(ctx, ctx.params.id), sched));
  });
  r.get("/api/v2/accounts/:id/module-health", (ctx) => {
    ok(ctx.res, moduleHealth(ownedAccount(ctx, ctx.params.id)));
  });
  r.get("/api/v2/accounts/:id/planting-advice", (ctx) => {
    ok(ctx.res, plantingAdvice(ownedAccount(ctx, ctx.params.id), sched));
  });
}

module.exports = {
  registerInsights, reportData, briefingData, activitiesCalendar,
  redeemAnalysis, gardenData, moduleHealth, parseModuleHealth,
  plantingAdvice, lastNightWindow,
};
