"use strict";
/**
 * v2/api.js — 2.0 控制台 API（/api/v2/*）
 *
 * 设计：
 *  - 协议层与业务模块全部复用 lib/（已实跑验证），这里只做 API 层重组；
 *  - 统一信封 { ok, data } / { ok:false, error:{code,message} }；
 *  - 总览一次返回全部账号（双账号一屏看清），SSE 每 5 秒推送同一快照；
 *  - 配置读写做校验 + 回读，付费项不由任何预设开启（预设逻辑在前端，
 *    后端只校验结构）；
 *  - schedulerEnabled=false 时为「验证模式」：只读 + 配置写入，
 *    启动/停止返回 409，绝不与正式进程抢同一账号会话。
 */
const fs = require("node:fs");
const path = require("node:path");

const { q, now, getSetting, listRunsOfUser, RUN_LOG_MAX_CHARS } = require("../lib/db");
const auth = require("../lib/auth");
const engine = require("../lib/engine");
const AC = require("../lib/accountconfig");
const businessstats = require("../lib/businessstats");
const {
  ApiError, badRequest, unauthorized, forbidden, notFound, conflict, ok, Router,
} = require("./http");

const VERSION = "2.0.0";

/* ------------------------------------------------------------------ 工具 */

const publicUser = (u) => ({
  id: u.id, username: u.username, role: u.role,
  minutes: u.minutes, isActive: !!u.is_active, createdAt: u.created_at,
});

function requireUser(ctx) {
  const cookies = auth.parseCookies(ctx.req.headers.cookie);
  const u = auth.userFromToken(cookies.sid);
  if (!u) throw unauthorized();
  ctx.user = u;
  return u;
}
function requireAdmin(ctx) {
  const u = requireUser(ctx);
  if (u.role !== "admin") throw forbidden("需要管理员权限");
  return u;
}
/** 取账号并校验归属（本人或管理员） */
function ownedAccount(ctx, id) {
  const u = requireUser(ctx);
  const a = q.accountById.get(Number(id));
  if (!a || (a.user_id !== u.id && u.role !== "admin")) throw notFound("账号不存在");
  return a;
}

const clampInt = (v, lo, hi, dflt) => {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : dflt;
};

/* ------------------------------------------------------------ 账号视图 */

function accountView(a, sched) {
  const run = q.activeRunOfAccount.get(a.id) || null;
  let cfg = null;
  try { cfg = AC.resolveConfig(a.opts); } catch { /* 配置损坏按空 */ }
  const mods = cfg?.script_modules || {};
  const live = sched ? sched.getLiveSession(a.id) : null;
  let land = null;
  let resource = null;
  let warehouse = null;
  if (live) {
    try {
      const { decodeAll } = require("../lib/modulestate");
      const views = decodeAll(live.loginData);
      if (views.land) {
        const { plots, ...summary } = views.land;
        land = {
          ...summary,
          needWater: (plots || []).filter((p) => p.flower_id > 0 && p.state === 1).length,
          growing: (plots || []).filter((p) => p.flower_id > 0 && p.state === 2 && !p.ripe).length,
        };
      }
      if (views.resource) {
        resource = { ...views.resource };
        delete resource.charm; // IUsr[51] 是登录渠道不是魅力值，不展示未验证标签
      }
      if (Array.isArray(views.warehouse) && views.warehouse.length) {
        // 只带数量最多的 30 种，总览折叠区展示用，不撑大 SSE 快照
        warehouse = {
          totalKinds: views.warehouse.length,
          items: [...views.warehouse].sort((x, y) => y.count - x.count).slice(0, 30),
        };
      }
    } catch { /* 解码失败不阻断总览 */ }
  }
  const stats = businessstats.getBusinessStatistics(a);
  return {
    id: a.id,
    label: a.label,
    gameUser: a.game_user,
    nick: a.game_nick || a.label || a.game_user,
    channel: a.channel,
    server: a.server_index,
    status: a.status,
    lastError: a.last_error,
    autoStart: !!a.auto_start,
    hasBundle: !!a.token_bundle,
    createdAt: a.created_at,
    run: run
      ? { id: run.id, status: run.status, startedAt: run.started_at, createdAt: run.created_at }
      : null,
    sessionReady: !!live,
    modules: {
      enabled: Object.values(mods).filter(Boolean).length,
      total: Object.keys(mods).length,
    },
    land,
    resource,
    warehouse,
    today: stats.items
      .filter((i) => i.day !== 0)
      .map((i) => ({ key: i.key, label: i.label, day: i.day })),
    statistics: stats,
  };
}

function overviewData(user, sched) {
  const accounts = q.accountsOf.all(user.id).map((a) => accountView(a, sched));
  const totals = {};
  for (const a of accounts)
    for (const t of a.today) {
      totals[t.key] = totals[t.key] || { key: t.key, label: t.label, day: 0 };
      totals[t.key].day += t.day;
    }
  return {
    at: now(),
    version: VERSION,
    scheduler: !!sched,
    running: accounts.filter((a) => a.run).length,
    accounts,
    todayTotals: Object.values(totals).sort((x, y) => Math.abs(y.day) - Math.abs(x.day)),
  };
}

/* ------------------------------------------------------------ 配置校验 */

/** _engine 分钟/毫秒同步（与 1.x 语义一致：分钟为准） */
function normalizeEngine(merged, saved, patch) {
  merged._engine = { ...(saved?._engine || {}), ...(patch?._engine || {}) };
  const eng = merged._engine;
  if (eng.loopIntervalMinutes == null && eng.intervalMs != null)
    eng.loopIntervalMinutes = Math.max(1, Math.round(Number(eng.intervalMs) / 60000) || 1);
  if (eng.loopIntervalMinutes != null) {
    eng.loopIntervalMinutes = clampInt(eng.loopIntervalMinutes, 1, 1440, 3);
    eng.intervalMs = Math.max(60000, Math.round(eng.loopIntervalMinutes * 60000));
  }
  if (eng.delayMs != null) eng.delayMs = clampInt(eng.delayMs, 0, 60000, 1500);
  return merged;
}

function validateConfigPatch(patch) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch))
    throw badRequest("account_config 必须是对象");
  const mods = patch.script_modules;
  if (mods != null) {
    if (typeof mods !== "object" || Array.isArray(mods))
      throw badRequest("script_modules 必须是对象");
    const known = new Set(Object.keys(AC.MODULE_NAMES));
    // 兼容配置里已有的历史键：只拦完全陌生的键，防止拼写错误静默失效
    const defaults = AC.defaultConfig().script_modules;
    for (const [k, v] of Object.entries(mods)) {
      if (!known.has(k) && !(k in defaults)) throw badRequest(`未知模块开关：${k}`);
      if (typeof v !== "boolean") throw badRequest(`模块开关 ${k} 必须是布尔值`);
    }
  }
  // 数值型上限类参数不允许负数（元宝上限、次数上限等）
  const walk = (obj, prefix) => {
    for (const [k, v] of Object.entries(obj || {})) {
      const p = prefix ? `${prefix}.${k}` : k;
      if (v && typeof v === "object" && !Array.isArray(v)) walk(v, p);
      else if (typeof v === "number" && /(limit|count|max|reserve|threshold)$/i.test(k) && v < 0)
        throw badRequest(`参数 ${p} 不能为负数`);
    }
  };
  walk(patch, "");
}

function readSavedOpts(a) {
  try { return a.opts ? JSON.parse(a.opts) : {}; } catch { return {}; }
}
function configResponse(a) {
  const cfg = AC.resolveConfig(a.opts);
  cfg._engine = cfg._engine || {};
  if (cfg._engine.loopIntervalMinutes == null && cfg._engine.intervalMs != null)
    cfg._engine.loopIntervalMinutes = Math.max(1, Math.round(Number(cfg._engine.intervalMs) / 60000) || 1);
  const raw = readSavedOpts(a);
  const custom = Object.keys(raw).filter((k) => k !== "config_revision" && k !== "_engine").length > 0;
  return {
    accountId: a.id,
    config: AC.withRevision(cfg),
    revision: AC.revision(cfg),
    custom,
    moduleNames: AC.MODULE_NAMES,
  };
}

/* ------------------------------------------------------------ 活动视图 */

function activitiesData() {
  const file = process.env.ACT_PROBE_FILE ||
    path.join(__dirname, "..", "data", "act-probe.json");
  let raw = null;
  try { raw = JSON.parse(fs.readFileSync(file, "utf8")); } catch { /* 还没探测过 */ }
  const current = (raw?.current || []).map((a) => ({
    name: a.name,
    batchId: a.batchId,
    tmpType: a.tmpType,
    endsAt: a.endsAt,
    taskCount: a.taskCount || 0,
    boxCount: a.boxCount || 0,
    shopCount: a.shopCount || 0,
    orderCount: a.orderCount || 0,
    // coverage: dedicated 专属模块 / generic 通用领取 / review 待评估（带商店或订单的未覆盖）
    coverage: a.known ? "dedicated"
      : (a.shopCount > 0 || a.orderCount > 0) ? "review" : "generic",
  }));
  return {
    updatedAt: raw?.updatedAt || null,
    total: current.length,
    dedicated: current.filter((a) => a.coverage === "dedicated").length,
    generic: current.filter((a) => a.coverage === "generic").length,
    review: current.filter((a) => a.coverage === "review").length,
    activities: current,
  };
}

/* ---------------------------------------------------------------- 路由 */

function buildRouter({ sched = null } = {}) {
  const r = new Router();
  const requireScheduler = () => {
    if (!sched) throw conflict("当前为验证模式（调度器未在本进程运行），启动/停止请在正式端口操作");
  };

  r.get("/api/v2/health", (ctx) =>
    ok(ctx.res, { version: VERSION, scheduler: !!sched, at: now() }));

  /* 认证（与 1.x 共用 sessions 表与 sid cookie，切换版本不掉登录） */
  r.post("/api/v2/auth/login", async (ctx) => {
    const { username, password } = await ctx.body();
    const u = q.userByName.get(String(username ?? ""));
    if (!u || !auth.verifyPassword(String(password ?? ""), u.pass_hash))
      throw unauthorized("用户名或密码错误");
    if (!u.is_active) throw forbidden("账号已被禁用");
    const token = auth.createSession(u.id);
    ok(ctx.res, { user: publicUser(u) }, {
      "Set-Cookie": `sid=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${60 * 60 * 24 * 14}`,
    });
  });
  r.post("/api/v2/auth/logout", (ctx) => {
    const cookies = auth.parseCookies(ctx.req.headers.cookie);
    if (cookies.sid) q.deleteSession.run(cookies.sid);
    ok(ctx.res, { done: true }, { "Set-Cookie": "sid=; Path=/; Max-Age=0" });
  });
  r.get("/api/v2/auth/me", (ctx) => {
    const u = requireUser(ctx);
    ok(ctx.res, {
      user: publicUser(u),
      version: VERSION,
      scheduler: !!sched,
      settings: { webName: getSetting("web_name", "挂机平台") },
    });
  });
  r.post("/api/v2/me/password", async (ctx) => {
    const u = requireUser(ctx);
    const { oldPassword, newPassword } = await ctx.body();
    if (!newPassword || String(newPassword).length < 6) throw badRequest("新密码至少 6 位");
    if (!auth.verifyPassword(String(oldPassword ?? ""), u.pass_hash))
      throw forbidden("原密码不正确");
    q.setPassword.run(auth.hashPassword(String(newPassword)), u.id);
    ok(ctx.res, { done: true });
  });

  /* 总览 + SSE 实时推送 */
  r.get("/api/v2/overview", (ctx) => {
    const u = requireUser(ctx);
    ok(ctx.res, overviewData(u, sched));
  });
  r.get("/api/v2/events", (ctx) => {
    const u = requireUser(ctx);
    const res = ctx.res;
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    const push = () => {
      try {
        res.write(`event: overview\ndata: ${JSON.stringify(overviewData(u, sched))}\n\n`);
      } catch { /* 连接已断 */ }
    };
    push();
    const timer = setInterval(push, 5000);
    const heartbeat = setInterval(() => { try { res.write(": ping\n\n"); } catch {} }, 25000);
    ctx.req.on("close", () => { clearInterval(timer); clearInterval(heartbeat); });
  });

  /* 账号 */
  r.get("/api/v2/accounts/:id/dashboard", (ctx) => {
    const a = ownedAccount(ctx, ctx.params.id);
    const view = accountView(a, sched);
    view.daily = businessstats.getDailySeries(a.id, clampInt(ctx.query.get("days"), 1, 90, 14));
    ok(ctx.res, view);
  });
  r.post("/api/v2/accounts", async (ctx) => {
    const u = requireUser(ctx);
    const { label, gameUser, gamePass, serverIndex } = await ctx.body();
    if (!gameUser || !gamePass) throw badRequest("游戏账号和密码必填");
    let probeNote = "未探测";
    try {
      const probe = await engine.sdkLogin(String(gameUser), String(gamePass));
      probeNote = `v2 登录通过（status=${probe.status}）`;
    } catch (e) {
      probeNote = `v2 探测未通过（${e.message}），将在挂机时走 v5 全链验证`;
    }
    const id = Number(q.insertAccount.run(
      u.id, String(label || gameUser), String(gameUser), String(gamePass),
      "weichatapp",
      serverIndex == null || serverIndex === "" ? null : Number(serverIndex),
      now()
    ).lastInsertRowid);
    ok(ctx.res, { account: { id, gameUser, status: "idle" }, probe: probeNote });
  });
  r.delete("/api/v2/accounts/:id", (ctx) => {
    const a = ownedAccount(ctx, ctx.params.id);
    if (q.activeRunOfAccount.get(a.id)) throw conflict("任务进行中，先停止");
    q.deleteAccount.run(a.id);
    ok(ctx.res, { done: true });
  });
  r.post("/api/v2/accounts/:id/start", (ctx) => {
    const u = requireUser(ctx);
    requireScheduler();
    const runId = sched.requestStart(u.id, Number(ctx.params.id), u.role === "admin");
    ok(ctx.res, { runId });
  });
  r.post("/api/v2/accounts/:id/stop", (ctx) => {
    const u = requireUser(ctx);
    requireScheduler();
    const a = ownedAccount(ctx, ctx.params.id);
    const run = q.activeRunOfAccount.get(a.id);
    if (!run) throw conflict("该账号没有进行中的任务");
    sched.requestStop(u.id, run.id, u.role === "admin");
    ok(ctx.res, { done: true, runId: run.id });
  });
  r.post("/api/v2/accounts/:id/auto-start", async (ctx) => {
    const a = ownedAccount(ctx, ctx.params.id);
    const body = await ctx.body();
    const on = body.autoStart !== false && body.autoStart !== 0 && body.autoStart !== "0";
    q.setAccountAutoStart.run(on ? 1 : 0, a.id);
    ok(ctx.res, { autoStart: on });
  });

  /* 配置 */
  r.get("/api/v2/accounts/:id/config", (ctx) => {
    ok(ctx.res, configResponse(ownedAccount(ctx, ctx.params.id)));
  });
  r.put("/api/v2/accounts/:id/config", async (ctx) => {
    const a = ownedAccount(ctx, ctx.params.id);
    const body = await ctx.body();
    const patch = body.config ?? body.account_config;
    validateConfigPatch(patch);
    const saved = readSavedOpts(a);
    const merged = normalizeEngine(
      AC.deepMerge(AC.deepMerge(AC.defaultConfig(), saved), patch), saved, patch);
    delete merged.config_revision;
    q.setAccountOpts.run(JSON.stringify(merged), a.id);
    // 回读校验：返回落库后重新解析的生效配置，前端据此确认
    ok(ctx.res, configResponse(q.accountById.get(a.id)));
  });
  r.delete("/api/v2/accounts/:id/config", (ctx) => {
    const a = ownedAccount(ctx, ctx.params.id);
    const saved = readSavedOpts(a);
    const keep = saved._engine ? { _engine: saved._engine } : {};
    q.setAccountOpts.run(JSON.stringify(keep), a.id);
    ok(ctx.res, configResponse(q.accountById.get(a.id)));
  });
  r.get("/api/v2/accounts/:id/config/export", (ctx) => {
    const a = ownedAccount(ctx, ctx.params.id);
    const cfg = AC.resolveConfig(a.opts);
    const body = JSON.stringify(AC.withRevision(cfg), null, 2);
    ctx.res.writeHead(200, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": `attachment; filename="garden-config-${a.id}.json"`,
    });
    ctx.res.end(body);
  });
  r.post("/api/v2/accounts/:id/config/import", async (ctx) => {
    const a = ownedAccount(ctx, ctx.params.id);
    const body = await ctx.body();
    const incoming = body.config ?? body.account_config;
    validateConfigPatch(incoming);
    const base = body.overwrite ? AC.defaultConfig() : AC.resolveConfig(a.opts);
    const merged = AC.deepMerge(base, incoming);
    delete merged.config_revision;
    q.setAccountOpts.run(JSON.stringify(merged), a.id);
    ok(ctx.res, configResponse(q.accountById.get(a.id)));
  });

  /* 一键预设（定义在 tools.js，与 MCP garden_preset 同一事实源） */
  r.get("/api/v2/presets", (ctx) => {
    requireUser(ctx);
    const { PRESETS } = require("./tools");
    ok(ctx.res, {
      presets: Object.entries(PRESETS).map(([key, p]) => ({
        key, label: p.label, desc: p.desc, modules: p.on.length,
      })),
    });
  });
  r.post("/api/v2/accounts/:id/preset", async (ctx) => {
    const a = ownedAccount(ctx, ctx.params.id);
    const { preset, dryRun } = await ctx.body();
    const { applyPresetToConfig, PRESETS, PRESET_NEVER_ON, PAID_BOOL_PATHS } = require("./tools");
    let result;
    try {
      result = applyPresetToConfig(AC.resolveConfig(a.opts), String(preset || ""));
    } catch (e) {
      throw badRequest(e.message);
    }
    if (dryRun) return ok(ctx.res, { dryRun: true, preset, changes: result.changes });
    const saved = readSavedOpts(a);
    if (saved._engine) result.config._engine = saved._engine;
    delete result.config.config_revision;
    q.setAccountOpts.run(JSON.stringify(result.config), a.id);
    const back = AC.resolveConfig(q.accountById.get(a.id).opts);
    const mods = back.script_modules || {};
    const getP = (o, p) => p.split(".").reduce((x, k) => (x == null ? undefined : x[k]), o);
    const verified = PRESETS[preset].on.every((k) => mods[k])
      && PRESET_NEVER_ON.every((k) => !mods[k])
      && PAID_BOOL_PATHS.every((p) => !getP(back, p));
    ok(ctx.res, { preset, changes: result.changes, verified });
  });

  /* 运行日志（游标分页 + 尾部截取，与 1.x 同口径） */
  r.get("/api/v2/runs", (ctx) => {
    const u = requireUser(ctx);
    const limit = clampInt(ctx.query.get("limit"), 1, 100, 20);
    const beforeId = Number(ctx.query.get("before")) || null;
    const accountId = Number(ctx.query.get("accountId")) || null;
    const rows = listRunsOfUser(u.id, { limit, beforeId, accountId }).map((x) => ({
      id: x.id, accountId: x.account_id, status: x.status,
      startedAt: x.started_at, finishedAt: x.finished_at,
      minutes: x.minutes_used, error: x.error, createdAt: x.created_at,
      tail: (x.log_tail || "").split("\n").filter(Boolean).slice(-3),
    }));
    ok(ctx.res, { runs: rows, nextBefore: rows.length === limit ? rows[rows.length - 1].id : null });
  });
  r.get("/api/v2/runs/:id", (ctx) => {
    const u = requireUser(ctx);
    const run = q.runById.get(Number(ctx.params.id));
    if (!run || (run.user_id !== u.id && u.role !== "admin")) throw notFound("任务不存在");
    const tailChars = clampInt(ctx.query.get("tail"), 1000, 1024 * 1024, RUN_LOG_MAX_CHARS);
    let log = q.runLogTail.get(-(tailChars + 1), run.id)?.log || "";
    const truncated = log.length > tailChars;
    if (truncated) {
      log = log.slice(log.length - tailChars);
      const nl = log.indexOf("\n");
      if (nl >= 0 && nl < 500) log = log.slice(nl + 1);
    }
    ok(ctx.res, {
      run: {
        id: run.id, accountId: run.account_id, status: run.status,
        startedAt: run.started_at, finishedAt: run.finished_at,
        minutes: run.minutes_used, error: run.error, createdAt: run.created_at,
        log, truncated,
      },
    });
  });

  /* 兑换码（码表全局共享，状态按账号） */
  r.get("/api/v2/accounts/:id/redeem", (ctx) => {
    const a = ownedAccount(ctx, ctx.params.id);
    ok(ctx.res, require("../lib/redeemcodes").listForAccount(a.id));
  });
  r.post("/api/v2/accounts/:id/redeem/reset", async (ctx) => {
    const a = ownedAccount(ctx, ctx.params.id);
    const { code } = await ctx.body();
    if (!String(code || "").trim()) throw badRequest("code 必填");
    require("../lib/redeemcodes").clearAttempt(a.id, String(code).trim());
    ok(ctx.res, { done: true });
  });
  r.post("/api/v2/redeem/import", async (ctx) => {
    requireAdmin(ctx);
    const body = await ctx.body();
    const raw = Array.isArray(body) ? body : (body.codes ?? body.data);
    if (!Array.isArray(raw)) throw badRequest("codes 必须是数组");
    const summary = require("../lib/redeemcodes").upsertCodes(raw);
    ok(ctx.res, { summary });
  });
  r.get("/api/v2/redeem/sync-state", (ctx) => {
    requireUser(ctx);
    ok(ctx.res, require("../lib/redeemcodes").syncState());
  });

  /* 本地素材图标映射（无素材时 available=false，前端纯文字降级） */
  r.get("/api/v2/icons", (ctx) => {
    requireUser(ctx);
    ok(ctx.res, require("../lib/icons").iconMap());
  });

  /* 活动 */
  r.get("/api/v2/activities", (ctx) => {
    requireUser(ctx);
    ok(ctx.res, activitiesData());
  });

  /* 报表页（只读数据视图：简报/收益/土地仓库/健康/日历/兑换分析/种植参考） */
  require("./insights").registerInsights(r, { sched, requireUser, ownedAccount, ok, clampInt });

  return r;
}

module.exports = { buildRouter, overviewData, activitiesData, VERSION };
