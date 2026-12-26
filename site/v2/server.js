"use strict";
/**
 * v2/server.js — 2.0 入口
 *
 *   node v2/server.js                      验证模式：只读控制台 + API，
 *                                          不启动调度器，不打断正式托管
 *   GARDEN_V2_SCHEDULER=1 node v2/server.js 正式模式：调度器 + 兑换码同步
 *                                          + 日志清理，与 1.x server.js 等价接管
 *
 * 环境变量：PORT（默认 8088）、HOST（默认 127.0.0.1，仅本机）。
 * 路由：
 *   /            2.0 控制台（public-v2）
 *   /legacy/     1.x 控制台（public，回滚/对照用；其 API 需 1.x 进程）
 *   /api/v2/*    2.0 API（统一信封）
 *   /mcp         MCP 工具入口（Bearer 令牌 data/mcp-token）
 * 协议层与业务模块全部复用 lib/，未重写。
 */
const http = require("node:http");
const path = require("node:path");

const { ApiError, sendJson, readJson, serveStatic } = require("./http");
const { buildRouter, overviewData, activitiesData, VERSION } = require("./api");
const { buildTools } = require("./tools");
const { makeMcpHandler } = require("./mcp");

const PORT = Number(process.env.PORT ?? 8088);
const HOST = process.env.HOST ?? "127.0.0.1";
const SCHEDULER = process.env.GARDEN_V2_SCHEDULER === "1";

const SITE_ROOT = path.join(__dirname, "..");
const PUBLIC_V2 = path.join(SITE_ROOT, "public-v2");
const PUBLIC_V1 = path.join(SITE_ROOT, "public");

let sched = null;
if (SCHEDULER) {
  sched = require("../lib/scheduler");
}

const router = buildRouter({ sched });
const tools = buildTools({ sched, overviewData, activitiesData });
const handleMcp = makeMcpHandler({ tools, version: VERSION });

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "127.0.0.1"}`);
  const p = url.pathname;
  try {
    if (p === "/mcp" && req.method === "POST") return await handleMcp(req, res, readJson);
    if (p.startsWith("/api/v2/")) {
      if (await router.handle(req, res, url)) return;
      throw new ApiError(404, "NOT_FOUND", "no route");
    }
    if (p.startsWith("/api/")) throw new ApiError(404, "NOT_FOUND", "1.x API 未在此进程提供，请用 /api/v2/*");
    if (p.startsWith("/game-assets/")) {
      // 可选本地素材图标（不进仓库）；无素材回 404，前端自动隐藏图标
      if (require("../lib/icons").serveAsset(res, p)) return;
      throw new ApiError(404, "NOT_FOUND", "no asset");
    }
    if (p === "/config-schema.json") {
      if (serveStatic(res, PUBLIC_V1, "/config-schema.json")) return;
    }
    if (p === "/legacy" || p.startsWith("/legacy/")) {
      const rel = p.slice("/legacy".length) || "/";
      if (serveStatic(res, PUBLIC_V1, rel)) return;
      throw new ApiError(404, "NOT_FOUND", "not found");
    }
    if (serveStatic(res, PUBLIC_V2, p)) return;
    // SPA 回退：未知路径回首页（前端按 hash 路由）
    if (serveStatic(res, PUBLIC_V2, "/index.html")) return;
    throw new ApiError(404, "NOT_FOUND", "not found");
  } catch (e) {
    const status = e instanceof ApiError ? e.status : e.status || 500;
    if (status === 500) console.error(e);
    if (!res.headersSent)
      sendJson(res, status, {
        ok: false,
        error: { code: e.code || "INTERNAL", message: e instanceof Error ? e.message : String(e) },
      });
    else res.end();
  }
});

function bootstrapFormal() {
  const { q, getSetting, setSetting, cleanupOldLogs, LOG_RETENTION_DAYS } = require("../lib/db");
  const auth = require("../lib/auth");
  const { now } = require("../lib/db");
  if (q.stats.get().users === 0) {
    const pass = process.env.ADMIN_PASS || "admin";
    const id = Number(q.insertUser.run("admin", auth.hashPassword(pass), "admin", 600, now()).lastInsertRowid);
    q.insertLedger.run(id, 600, "bootstrap", null, now());
    console.log("=".repeat(56));
    console.log(`  首次启动，已创建管理员 admin，密码：${pass}`);
    console.log("  登录后请立刻修改密码");
    console.log("=".repeat(56));
  }
  if (!getSetting("max_running_per_user")) setSetting("max_running_per_user", "10");
  if (!getSetting("signup_minutes")) setSetting("signup_minutes", "60");
  if (!getSetting("default_modules")) setSetting("default_modules", '["lazySync","heart"]');
  if (!getSetting("watch_dir")) setSetting("watch_dir", "D:/WAI/rea/work/nox");

  sched.start();
  const runLogCleanup = () => {
    try {
      const r = cleanupOldLogs();
      if (r.runsRemoved || r.auditRemoved)
        console.log(`[log-cleanup] 删除 ${LOG_RETENTION_DAYS} 天前运行记录 ${r.runsRemoved} 条、审计日志 ${r.auditRemoved} 条`);
    } catch (e) {
      console.log(`[log-cleanup] 清理失败，下次再试：${e.message}`);
    }
  };
  setTimeout(runLogCleanup, 30 * 1000).unref();
  setInterval(runLogCleanup, 24 * 60 * 60 * 1000).unref();
  try {
    require("../lib/redeemcodes").startAutoSync((line) => console.log(line));
  } catch (e) {
    console.log(`[redeem] 自动同步启动失败：${e.message}`);
  }
}

if (SCHEDULER) bootstrapFormal();

server.listen(PORT, HOST, () => {
  console.log(`花园托管 2.0（v${VERSION}）已启动：http://${HOST}:${PORT}`);
  console.log(`  模式：${SCHEDULER ? "正式（调度器运行中）" : "验证（只读，不打断正式托管）"}`);
  console.log(`  MCP 工具入口：POST http://${HOST}:${PORT}/mcp（令牌 data/mcp-token）`);
  console.log(`  1.x 控制台：http://${HOST}:${PORT}/legacy/`);
});
