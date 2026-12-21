"use strict";
/**
 * 自建《我的花园世界》挂机平台 — HTTP 入口
 * 用户侧：注册/登录、绑定账号、启动/停止、余额、流水、日志
 * 管理侧：用户、余额调整、全部账号与运行记录、全局设置
 */
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

const { q, now, getSetting, setSetting, listRunsOfUser, RUN_LOG_MAX_CHARS, cleanupOldLogs, LOG_RETENTION_DAYS } = require("./lib/db");
const auth = require("./lib/auth");
const engine = require("./lib/engine");
const sched = require("./lib/scheduler");
const routes2 = require("./lib/routes2");
const routes2admin = require("./lib/routes2admin");

const PORT = Number(process.env.PORT ?? 8088);
// 默认监听全部网卡，同局域网其它机器可直接用 http://<本机内网IP>:8088 访问。
// 只想本机访问时设 HOST=127.0.0.1。
const HOST = process.env.HOST ?? "0.0.0.0";
const ROOT = __dirname;
let flowersCache = null; // /api/flowers 按 mtime 缓存

/* --------------------------------------------------------------- 工具 */

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const send = (res, code, obj, headers = {}) => {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    ...headers,
  });
  res.end(body);
};

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 1 << 20) throw new HttpError(413, "请求体过大");
    chunks.push(c);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "JSON 解析失败");
  }
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
};

function serveStatic(res, urlPath) {
  let rel = urlPath === "/" ? "/index.html" : urlPath;
  if (rel === "/admin") rel = "/admin.html";
  const file = path.join(ROOT, "public", path.normalize(rel));
  if (!file.startsWith(path.join(ROOT, "public"))) {
    res.writeHead(403).end("forbidden");
    return;
  }
  fs.readFile(file, (err, buf) => {
    if (err) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }).end("not found");
      return;
    }
    res.writeHead(200, {
      "Content-Type": MIME[path.extname(file)] ?? "application/octet-stream",
      "Content-Length": buf.length,
      "Cache-Control": "no-store",
    });
    res.end(buf);
  });
}

/* ------------------------------------------------------------ 鉴权 */

function currentUser(req) {
  const cookies = auth.parseCookies(req.headers.cookie);
  return auth.userFromToken(cookies.sid);
}

function requireUser(req) {
  const u = currentUser(req);
  if (!u) throw new HttpError(401, "请先登录");
  return u;
}

function requireAdmin(req) {
  const u = requireUser(req);
  if (u.role !== "admin") throw new HttpError(403, "需要管理员权限");
  return u;
}

const publicUser = (u) => ({
  id: u.id,
  username: u.username,
  role: u.role,
  minutes: u.minutes,
  isActive: !!u.is_active,
  createdAt: u.created_at,
});

/* ------------------------------------------------------------ 路由 */

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const p = url.pathname;
  // 注意：这里必须是 let —— 下面 `if ((m = p.match(...)))` 会重赋值
  let m = null;

  try {
    // 第二批路由（billing/payment/invitation/announcement/audit/redeem）优先命中
    const ctx = { requireUser, requireAdmin, send, readJson, HttpError };
    if (await routes2.handle(req, res, url, p, ctx)) return;
    if (await routes2admin.handle(req, res, url, p, ctx)) return;

    /* ---------------- 认证 ---------------- */

    if (p === "/api/register" && req.method === "POST") {
      const { username, password } = await readJson(req);
      if (!username || String(username).length < 3) throw new HttpError(400, "用户名至少 3 位");
      if (!password || String(password).length < 6) throw new HttpError(400, "密码至少 6 位");
      if (q.userByName.get(username)) throw new HttpError(409, "用户名已存在");

      const isFirst = q.stats.get().users === 0;
      const id = Number(
        q.insertUser.run(
          String(username),
          auth.hashPassword(String(password)),
          isFirst ? "admin" : "user",
          Number(getSetting("signup_minutes", "60")),
          now()
        ).lastInsertRowid
      );
      q.insertLedger.run(id, Number(getSetting("signup_minutes", "60")), "signup", null, now());
      const token = auth.createSession(id);
      return send(res, 200, { user: publicUser(q.userById.get(id)) }, {
        "Set-Cookie": `sid=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${60 * 60 * 24 * 14}`,
      });
    }

    if (p === "/api/login" && req.method === "POST") {
      const { username, password } = await readJson(req);
      const u = q.userByName.get(String(username ?? ""));
      if (!u || !auth.verifyPassword(String(password ?? ""), u.pass_hash)) {
        throw new HttpError(401, "用户名或密码错误");
      }
      if (!u.is_active) throw new HttpError(403, "账号已被禁用");
      const token = auth.createSession(u.id);
      return send(res, 200, { user: publicUser(u) }, {
        "Set-Cookie": `sid=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${60 * 60 * 24 * 14}`,
      });
    }

    if (p === "/api/logout" && req.method === "POST") {
      const cookies = auth.parseCookies(req.headers.cookie);
      if (cookies.sid) q.deleteSession.run(cookies.sid);
      return send(res, 200, { ok: true }, { "Set-Cookie": "sid=; Path=/; Max-Age=0" });
    }

    if (p === "/api/me" && req.method === "GET") {
      const u = requireUser(req);
      const running = q.runningCountOfUser.get(u.id).c;
      const billing = require("./lib/billing");
      const bal = billing.userBalance(u.id);
      return send(res, 200, {
        user: publicUser(u),
        running,
        balance: { minutes: bal.minutes, tokenMinutes: bal.totalTokenMinutes, tokens: bal.tokens.length },
        modules: engine.listModules(),
        settings: {
          maxRunningPerUser: Number(getSetting("max_running_per_user", "10")),
          webName: getSetting("web_name", "挂机平台"),
        },
      });
    }

    /* ---------------- 花名册（指定花朵多选器用） ---------------- */

    if (p === "/api/flowers" && req.method === "GET") {
      try {
        // 花名册文件基本不变：按 mtime 缓存，免得每次请求都读盘+解析
        const file = path.join(__dirname, "data", "flowers.json");
        const mtime = fs.statSync(file).mtimeMs;
        if (!flowersCache || flowersCache.mtime !== mtime) {
          const raw = JSON.parse(fs.readFileSync(file, "utf8"));
          flowersCache = {
            mtime,
            list: (raw.flowers || []).map((f) => ({
              id: Number(f.flower_id),
              name: f.name,
              quality: Number(f.quality) || 0,
              category: f.category || "",
            })),
          };
        }
        return send(res, 200, { flowers: flowersCache.list });
      } catch (e) {
        return send(res, 200, { flowers: [] });
      }
    }

    /* ---------------- 账号 ---------------- */

    if (p === "/api/accounts" && req.method === "GET") {
      const u = requireUser(req);
      const globalDefault = getSetting("default_modules", '["lazySync","heart"]');
      const rows = q.accountsOf.all(u.id).map((a) => ({
        id: a.id,
        label: a.label,
        gameUser: a.game_user,
        channel: a.channel,
        server: a.server_index,
        status: a.status,
        lastError: a.last_error,
        createdAt: a.created_at,
        hasBundle: !!a.token_bundle,
        autoStart: !!a.auto_start,
        accountModules: engine.parseModuleIds(a.module_ids),
        effectiveModules: engine.effectiveModulesOf(a, globalDefault),
        activeRun: q.activeRunOfAccount.get(a.id)?.id ?? null,
      }));
      return send(res, 200, { accounts: rows });
    }

    if (p === "/api/accounts" && req.method === "POST") {
      const u = requireUser(req);
      const { label, gameUser, gamePass, serverIndex, bundle } = await readJson(req);
      if (!gameUser || !gamePass) throw new HttpError(400, "游戏账号和密码必填");

      // 软探测：v2（weichatapp）登录成功更好；失败不阻断——
      // 安卓渠道账号走 gateway 的 v5 全链，v2 探测本来就不适用。
      let probeNote = "未探测";
      try {
        const probe = await engine.sdkLogin(String(gameUser), String(gamePass));
        probeNote = `v2 登录通过（status=${probe.status}）`;
      } catch (e) {
        probeNote = `v2 探测未通过（${e.message}），将在挂机时走 v5 全链验证`;
      }

      // bundle：抓包得到的登录票据（含一次性 uuid），绑定时一并入库
      let bundleStr = null;
      if (bundle && typeof bundle === "object" && bundle.gsToken) {
        bundleStr = JSON.stringify(bundle);
      }

      const id = Number(
        q.insertAccount.run(
          u.id,
          String(label || gameUser),
          String(gameUser),
          String(gamePass),
          "weichatapp",
          serverIndex == null || serverIndex === "" ? null : Number(serverIndex),
          now()
        ).lastInsertRowid
      );
      if (bundleStr) q.setAccountBundle.run(bundleStr, id);
      return send(res, 200, {
        account: { id, gameUser, status: "idle", hasBundle: !!bundleStr },
        probe: probeNote,
      });
    }

    if ((m = p.match(/^\/api\/accounts\/(\d+)$/)) && req.method === "DELETE") {
      const u = requireUser(req);
      const a = q.accountById.get(Number(m[1]));
      if (!a || a.user_id !== u.id) throw new HttpError(404, "账号不存在");
      if (q.activeRunOfAccount.get(a.id)) throw new HttpError(409, "任务进行中，先停止");
      q.deleteAccount.run(a.id);
      return send(res, 200, { ok: true });
    }

    /* ---------------- 账号级配置：挂机模块 + 参数 ---------------- */

    if ((m = p.match(/^\/api\/accounts\/(\d+)\/modules$/))) {
      const u = requireUser(req);
      const a = q.accountById.get(Number(m[1]));
      if (!a || a.user_id !== u.id) throw new HttpError(404, "账号不存在");
      const globalDefault = getSetting("default_modules", '["lazySync","heart"]');
      let savedOpts = null;
      try {
        if (a.opts) savedOpts = JSON.parse(a.opts);
      } catch {
        /* 配置损坏按无处理 */
      }

      if (req.method === "GET") {
        return send(res, 200, {
          accountId: a.id,
          accountModules: engine.parseModuleIds(a.module_ids), // null = 跟随全局
          globalModules: engine.parseModuleIds(globalDefault),
          effectiveModules: engine.effectiveModulesOf(a, globalDefault),
          modules: engine.listModules(),
          opts: engine.resolveOpts(savedOpts),  // 合并默认值后的生效参数
          savedOpts,                            // 账号实际存的部分
          defaultOpts: engine.DEFAULT_OPTS,
        });
      }
      if (req.method === "PUT") {
        const body = await readJson(req);
        const { moduleIds, opts } = body;
        // 模块：空/null = 跟随全局
        if (moduleIds == null || (Array.isArray(moduleIds) && !moduleIds.length)) {
          q.setAccountModules.run(null, a.id);
        } else {
          if (!Array.isArray(moduleIds)) throw new HttpError(400, "moduleIds 必须是数组或 null");
          const known = new Set(engine.listModules().map((x) => x.id));
          const bad = moduleIds.filter((id) => !known.has(String(id)));
          if (bad.length) throw new HttpError(400, "未知模块：" + bad.join(","));
          q.setAccountModules.run(JSON.stringify(moduleIds.map(String)), a.id);
        }
        // 参数：只收 DEFAULT_OPTS 里的键，过滤脏值
        if (opts != null) {
          if (typeof opts !== "object" || Array.isArray(opts)) throw new HttpError(400, "opts 必须是对象");
          const clean = {};
          for (const k of Object.keys(engine.DEFAULT_OPTS)) {
            const v = opts[k];
            if (v === undefined) continue;
            if (typeof engine.DEFAULT_OPTS[k] === "number") {
              const n = Number(v);
              if (!Number.isFinite(n) || n < 0) throw new HttpError(400, `参数 ${k} 必须是非负数字`);
              clean[k] = n;
            } else if (typeof engine.DEFAULT_OPTS[k] === "boolean") {
              clean[k] = !!v;
            } else if (Array.isArray(engine.DEFAULT_OPTS[k])) {
              if (!Array.isArray(v)) throw new HttpError(400, `参数 ${k} 必须是数组`);
              clean[k] = v.map(Number).filter((n) => Number.isFinite(n));
            }
          }
          q.setAccountOpts.run(JSON.stringify(clean), a.id);
        }
        return send(res, 200, { ok: true });
      }
      throw new HttpError(405, "method not allowed");
    }

    /* ---------------- 账号级配置：登录票据 ---------------- */
    if ((m = p.match(/^\/api\/accounts\/(\d+)\/bundle$/))) {
      const u = requireUser(req);
      const a = q.accountById.get(Number(m[1]));
      if (!a || a.user_id !== u.id) throw new HttpError(404, "账号不存在");

      if (req.method === "GET") {
        let b = null;
        try {
          if (a.token_bundle) b = JSON.parse(a.token_bundle);
        } catch {
          /* 缓存损坏按无处理 */
        }
        return send(res, 200, {
          accountId: a.id,
          hasBundle: !!b,
          // 只回显非敏感摘要，票据本体不外泄
          summary: b
            ? {
                gsToken: String(b.gsToken || "").slice(0, 6) + "…",
                rpToken: b.rpToken ? String(b.rpToken).slice(0, 6) + "…" : null,
                aid: b.aid ?? null,
                gsIdx: b.gsIdx ?? null,
                uuidConsumed: !!b.uuidConsumed,
                fields: Object.keys(b),
              }
            : null,
        });
      }
      if (req.method === "PUT") {
        const { bundle } = await readJson(req);
        if (!bundle || typeof bundle !== "object" || !bundle.gsToken) {
          throw new HttpError(400, "bundle 必须是包含 gsToken 的 JSON 对象");
        }
        q.setAccountBundle.run(JSON.stringify(bundle), a.id);
        return send(res, 200, { ok: true });
      }
      if (req.method === "DELETE") {
        q.setAccountBundle.run(null, a.id);
        return send(res, 200, { ok: true });
      }
      throw new HttpError(405, "method not allowed");
    }

    /* ---------------- 账号挂机配置（与参考站 account_config 同构） ---------------- */

    // 取生效配置：默认 schema ← 账号 opts
    if ((m = p.match(/^\/api\/accounts\/(\d+)\/config$/)) && req.method === "GET") {
      const u = requireUser(req);
      const a = q.accountById.get(Number(m[1]));
      if (!a || (a.user_id !== u.id && u.role !== "admin")) throw new HttpError(404, "账号不存在");
      const AC = require("./lib/accountconfig");
      const cfg = AC.resolveConfig(a.opts);
      // _engine 分钟换算：旧配置只有 intervalMs 时补出 loopIntervalMinutes，
      // 界面按分钟显示，不再是“未填写”。
      cfg._engine = cfg._engine || {};
      if (cfg._engine.loopIntervalMinutes == null && cfg._engine.intervalMs != null) {
        cfg._engine.loopIntervalMinutes = Math.max(1, Math.round(Number(cfg._engine.intervalMs) / 60000) || 1);
      }
      // custom=true 表示该账号存了自己的配置；false 表示跟随全局默认
      // _engine 是旧版扁平引擎参数，不算"自定义配置"
      let custom = false;
      try {
        const raw = a.opts ? JSON.parse(a.opts) : {};
        custom = Object.keys(raw).filter((k) => k !== "config_revision" && k !== "_engine").length > 0;
      } catch { custom = false; }
      return send(res, 200, {
        account_id: a.id,
        account_config: AC.withRevision(cfg),
        config_revision: AC.revision(cfg),
        custom,
        module_names: AC.MODULE_NAMES,
      });
    }

    // 改配置：深合并后回写 opts（保留 _engine 等异形键）
    if ((m = p.match(/^\/api\/accounts\/(\d+)\/config$/)) && req.method === "PUT") {
      const u = requireUser(req);
      const a = q.accountById.get(Number(m[1]));
      if (!a || (a.user_id !== u.id && u.role !== "admin")) throw new HttpError(404, "账号不存在");
      const body = await readJson(req);
      const patch = body.account_config ?? body.config;
      if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new HttpError(400, "account_config 必须是对象");
      const AC = require("./lib/accountconfig");
      let saved = {};
      try { if (a.opts) saved = JSON.parse(a.opts); } catch { /* 损坏按空处理 */ }
      const merged = AC.deepMerge(AC.deepMerge(AC.defaultConfig(), saved), patch);
      // _engine：保存的修改必须生效——patch 里的 _engine 合并到旧值之上，
      // 不能用旧 _engine 覆盖（旧逻辑导致轮询间隔改了不生效）。
      // 分钟与毫秒同步：loopIntervalMinutes 为准，intervalMs 随之换算；
      // 只有 intervalMs 时反推分钟，界面不再显示“未填写”。
      merged._engine = { ...(saved._engine || {}), ...(patch._engine || {}) };
      const eng = merged._engine;
      if (eng.loopIntervalMinutes == null && eng.intervalMs != null) {
        eng.loopIntervalMinutes = Math.max(1, Math.round(Number(eng.intervalMs) / 60000) || 1);
      }
      if (eng.loopIntervalMinutes != null) {
        eng.loopIntervalMinutes = Math.max(1, Number(eng.loopIntervalMinutes) || 3);
        eng.intervalMs = Math.max(60000, Math.round(eng.loopIntervalMinutes * 60000));
      }
      delete merged.config_revision;
      q.setAccountOpts.run(JSON.stringify(merged), a.id);
      return send(res, 200, { ok: true, account_config: AC.withRevision(merged), config_revision: AC.revision(merged) });
    }

    // 取消账号独立配置：清空 opts 回到全局默认（保留 _engine 引擎参数）
    if ((m = p.match(/^\/api\/accounts\/(\d+)\/config$/)) && req.method === "DELETE") {
      const u = requireUser(req);
      const a = q.accountById.get(Number(m[1]));
      if (!a || (a.user_id !== u.id && u.role !== "admin")) throw new HttpError(404, "账号不存在");
      let saved = {};
      try { if (a.opts) saved = JSON.parse(a.opts); } catch { /* 损坏按空处理 */ }
      const keep = saved._engine ? { _engine: saved._engine } : {};
      q.setAccountOpts.run(JSON.stringify(keep), a.id);
      const AC = require("./lib/accountconfig");
      const cfg = AC.resolveConfig(JSON.stringify(keep));
      return send(res, 200, { ok: true, custom: false, account_config: AC.withRevision(cfg), config_revision: AC.revision(cfg) });
    }

    // 导出配置（JSON 文件）
    if ((m = p.match(/^\/api\/accounts\/(\d+)\/export-config$/)) && req.method === "GET") {
      const u = requireUser(req);
      const a = q.accountById.get(Number(m[1]));
      if (!a || (a.user_id !== u.id && u.role !== "admin")) throw new HttpError(404, "账号不存在");
      const AC = require("./lib/accountconfig");
      const cfg = AC.resolveConfig(a.opts);
      const body = JSON.stringify(AC.withRevision(cfg), null, 2);
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": `attachment; filename="config-${a.game_user}.json"`,
      });
      return res.end(body);
    }

    // 导入配置：整份替换（overwrite_config=true）或深合并
    if ((m = p.match(/^\/api\/accounts\/(\d+)\/import-config$/)) && req.method === "POST") {
      const u = requireUser(req);
      const a = q.accountById.get(Number(m[1]));
      if (!a || (a.user_id !== u.id && u.role !== "admin")) throw new HttpError(404, "账号不存在");
      const body = await readJson(req);
      const incoming = body.account_config ?? body.config;
      if (!incoming || typeof incoming !== "object" || Array.isArray(incoming)) throw new HttpError(400, "account_config 必须是对象");
      const AC = require("./lib/accountconfig");
      const base = body.overwrite_config ? AC.defaultConfig() : AC.resolveConfig(a.opts);
      const merged = AC.deepMerge(base, incoming);
      delete merged.config_revision;
      q.setAccountOpts.run(JSON.stringify(merged), a.id);
      return send(res, 200, { ok: true, account_config: AC.withRevision(merged), config_revision: AC.revision(merged) });
    }

    /* ---------------- 经营统计（与上游 /business-statistics 同构） ---------------- */
    /* 数据来自 account_stats：挂机时 stats.js 从每个 op 回包的奖励块里累加，按天落库。
     * 一次返回 日/周/月/总 四个维度，和上游一致。 */

    if ((m = p.match(/^\/api\/accounts\/(\d+)\/business-statistics$/)) && req.method === "GET") {
      const u = requireUser(req);
      const a = q.accountById.get(Number(m[1]));
      if (!a || (a.user_id !== u.id && u.role !== "admin")) throw new HttpError(404, "账号不存在");
      return send(res, 200, require("./lib/businessstats").getBusinessStatistics(a));
    }

    // 按天明细（画趋势图用）
    if ((m = p.match(/^\/api\/accounts\/(\d+)\/business-statistics\/daily$/)) && req.method === "GET") {
      const u = requireUser(req);
      const a = q.accountById.get(Number(m[1]));
      if (!a || (a.user_id !== u.id && u.role !== "admin")) throw new HttpError(404, "账号不存在");
      const limit = Number(url.searchParams.get("limit") ?? 30);
      return send(res, 200, { items: require("./lib/businessstats").getDailySeries(a.id, limit) });
    }

    /* ---------------- 游戏兑换码（redeem.useCode） ---------------- */
    /* 本地码表（管理员手动导入；2026-12-20 起不调用第三方站点）+
     * 每个账号的尝试结果，用于判断「这个号哪些码用过、哪些没用」。 */

    // 某账号的码表 + 该账号的尝试状态
    if ((m = p.match(/^\/api\/accounts\/(\d+)\/redeem-codes$/)) && req.method === "GET") {
      const u = requireUser(req);
      const a = q.accountById.get(Number(m[1]));
      if (!a || (a.user_id !== u.id && u.role !== "admin")) throw new HttpError(404, "账号不存在");
      const RC = require("./lib/redeemcodes");
      return send(res, 200, RC.listForAccount(a.id));
    }

    // 手动重置某码在本账号的尝试记录（下次运行会重新尝试）
    if ((m = p.match(/^\/api\/accounts\/(\d+)\/redeem-codes\/reset$/)) && req.method === "POST") {
      const u = requireUser(req);
      const a = q.accountById.get(Number(m[1]));
      if (!a || (a.user_id !== u.id && u.role !== "admin")) throw new HttpError(404, "账号不存在");
      const body = await readJson(req);
      const code = String(body.code || "").trim();
      if (!code) throw new HttpError(400, "code 必填");
      const RC = require("./lib/redeemcodes");
      RC.clearAttempt(a.id, code);
      return send(res, 200, { ok: true });
    }

    // 管理员：本地码表状态（原第三方同步已移除；区别于 billing 的 /api/admin/redeem-codes）
    if (p === "/api/admin/game-redeem-codes/sync-latest" && req.method === "POST") {
      const u = requireUser(req);
      if (u.role !== "admin") throw new HttpError(403, "需要管理员");
      const RC = require("./lib/redeemcodes");
      const r = await RC.syncLatest();
      return send(res, 200, r);
    }

    // 管理员：直接导入一份码表（粘贴 JSON，或 ["码1","码2"]）
    if (p === "/api/admin/game-redeem-codes/import" && req.method === "POST") {
      const u = requireUser(req);
      if (u.role !== "admin") throw new HttpError(403, "需要管理员");
      const body = await readJson(req);
      const raw = Array.isArray(body) ? body : (body.codes ?? body.data);
      if (!Array.isArray(raw)) throw new HttpError(400, "codes 必须是数组");
      const RC = require("./lib/redeemcodes");
      const summary = RC.upsertCodes(raw);
      return send(res, 200, { ok: true, message: "导入完成", summary });
    }

    // 管理员：码表总览（所有码 + 数据源配置）
    if (p === "/api/admin/game-redeem-codes" && req.method === "GET") {
      const u = requireUser(req);
      if (u.role !== "admin") throw new HttpError(403, "需要管理员");
      const RC = require("./lib/redeemcodes");
      const all = RC.S.allCodes.all();
      return send(res, 200, {
        codes: all.map((c) => ({ id: c.id, code: c.code, source_id: c.source_id, created_at: c.source_created_at, synced_at: c.synced_at,
          kind: c.kind || "unknown", source: c.source || null,
          expires_at: c.expires_at != null ? new Date(Number(c.expires_at)).toISOString() : null,
          expired: RC.isExpiredRow(c) })),
        total: all.length,
        source: RC.sourceConfig(),
        sync: RC.syncState(),
      });
    }

    // 管理员：同步状态（上次同步时间/结果/间隔/开关）
    if (p === "/api/admin/game-redeem-codes/sync-state" && req.method === "GET") {
      const u = requireUser(req);
      if (u.role !== "admin") throw new HttpError(403, "需要管理员");
      return send(res, 200, require("./lib/redeemcodes").syncState());
    }

    // 管理员：改自动同步间隔 / 开关（改完立即重排定时器）
    if (p === "/api/admin/game-redeem-codes/sync-config" && req.method === "POST") {
      const u = requireUser(req);
      if (u.role !== "admin") throw new HttpError(403, "需要管理员");
      const body = await readJson(req);
      const RC = require("./lib/redeemcodes");
      if (body.interval_minutes != null) {
        const n = Math.max(1, Math.min(1440, Number(body.interval_minutes) || 30));
        setSetting("redeem_sync_minutes", String(n));
      }
      if (body.auto_sync != null) setSetting("redeem_auto_sync", body.auto_sync ? "1" : "0");
      RC.stopAutoSync();
      RC.startAutoSync((line) => console.log(line));
      return send(res, 200, { ok: true, sync: RC.syncState() });
    }

    /* ---------------- 配置模板 ---------------- */

    if (p === "/api/config-templates" && req.method === "GET") {
      const u = requireUser(req);
      const rows = u.role === "admin" ? q.allTemplates.all() : q.templatesOfUser.all(u.id);
      return send(res, 200, {
        templates: rows.map((t) => ({
          id: t.id, name: t.name, is_public: !!t.is_public, created_at: t.created_at,
          config: (() => { try { return JSON.parse(t.config); } catch { return null; } })(),
        })),
      });
    }

    if (p === "/api/config-templates" && req.method === "POST") {
      const u = requireUser(req);
      const body = await readJson(req);
      const name = String(body.name || "").trim();
      if (!name) throw new HttpError(400, "模板名必填");
      const cfg = body.config ?? body.account_config;
      if (!cfg || typeof cfg !== "object") throw new HttpError(400, "config 必须是对象");
      const AC = require("./lib/accountconfig");
      const info = q.insertTemplate.run(u.id, name, JSON.stringify(AC.withRevision(AC.deepMerge(AC.defaultConfig(), cfg))), body.is_public ? 1 : 0, now());
      return send(res, 200, { ok: true, id: Number(info.lastInsertRowid) });
    }

    if ((m = p.match(/^\/api\/config-templates\/(\d+)$/)) && req.method === "PUT") {
      const u = requireUser(req);
      const t = q.templateById.get(Number(m[1]));
      if (!t || (t.user_id !== u.id && u.role !== "admin")) throw new HttpError(404, "模板不存在");
      const body = await readJson(req);
      const AC = require("./lib/accountconfig");
      const cfg = AC.deepMerge(AC.defaultConfig(), body.config ?? body.account_config ?? {});
      q.updateTemplate.run(String(body.name || t.name), JSON.stringify(AC.withRevision(cfg)), body.is_public ? 1 : 0, t.id);
      return send(res, 200, { ok: true });
    }

    if ((m = p.match(/^\/api\/config-templates\/(\d+)$/)) && req.method === "DELETE") {
      const u = requireUser(req);
      const t = q.templateById.get(Number(m[1]));
      if (!t || (t.user_id !== u.id && u.role !== "admin")) throw new HttpError(404, "模板不存在");
      q.deleteTemplate.run(t.id);
      return send(res, 200, { ok: true });
    }

    // 应用模板到账号
    if ((m = p.match(/^\/api\/config-templates\/(\d+)\/apply$/)) && req.method === "POST") {
      const u = requireUser(req);
      const t = q.templateById.get(Number(m[1]));
      if (!t || (t.user_id !== u.id && u.role !== "admin")) throw new HttpError(404, "模板不存在");
      const body = await readJson(req);
      const a = q.accountById.get(Number(body.accountId ?? body.account_id));
      if (!a || (a.user_id !== u.id && u.role !== "admin")) throw new HttpError(404, "账号不存在");
      const AC = require("./lib/accountconfig");
      let tcfg = {};
      try { tcfg = JSON.parse(t.config); } catch { throw new HttpError(500, "模板配置损坏"); }
      const merged = AC.deepMerge(AC.defaultConfig(), tcfg);
      // 应用模板不丢引擎节奏：保留账号现有 _engine（模板带了则模板优先）
      let savedOpts = {};
      try { if (a.opts) savedOpts = JSON.parse(a.opts); } catch { /* 损坏按空处理 */ }
      merged._engine = { ...(savedOpts._engine || {}), ...(tcfg._engine || {}) };
      delete merged.config_revision;
      q.setAccountOpts.run(JSON.stringify(merged), a.id);
      return send(res, 200, { ok: true, account_id: a.id });
    }

    /* 总览纯读取：任何情况下都不登录游戏、不 refresh、不改票据或配置。 */
    if ((m = p.match(/^\/api\/accounts\/(\d+)\/dashboard$/)) && req.method === "GET") {
      const u = requireUser(req);
      const a = q.accountById.get(Number(m[1]));
      if (!a || (a.user_id !== u.id && u.role !== "admin")) throw new HttpError(404, "账号不存在");
      const live = sched.getLiveSession(a.id);
      const run = q.activeRunOfAccount.get(a.id) || null;
      const { decode } = require("./lib/statedecode");
      const { decodeAll } = require("./lib/modulestate");
      const views = live ? decodeAll(live.loginData) : null;
      const resource = views ? { ...views.resource } : null;
      // IUsr[51] 是登录渠道，不是魅力值；未验证的标签不进入总览。
      if (resource) delete resource.charm;
      const cultivate = views?.status?.cultivate;
      return send(res, 200, {
        account: {
          id: a.id, label: a.label, gameUser: a.game_user, channel: a.channel,
          server: a.server_index, status: a.status, lastError: a.last_error,
          autoStart: !!a.auto_start, hasBundle: !!a.token_bundle, activeRun: run?.id ?? null,
          effectiveModules: engine.effectiveModulesOf(a, getSetting("default_modules", '["lazySync","heart"]')),
        },
        available: !!live,
        source: live ? "live" : "unavailable",
        at: now(),
        // 当前会话没有独立的最后同步时间，HTTP 响应时间不能冒充游戏同步时间。
        dataUpdatedAt: null,
        unavailableReason: live ? null : "NO_READY_LIVE_SESSION",
        state: live ? decode(live.loginData, null) : null,
        resource,
        land: views?.land ?? null,
        flowers: views?.flowers ?? null,
        warehouse: views?.warehouse ?? null,
        status: views ? {
          // decodeAll 未获得 worker 计数，默认 0 不能当作真实剩余/已用次数。
          bucket: null, gift: null, guild_build: null, elves: null, flower_market: null,
          cultivate: cultivate ? { game_uid: cultivate.game_uid, ids: cultivate.ids, flowers: cultivate.flowers } : null,
        } : null,
        run: run ? {
          id: run.id, status: run.status, startedAt: run.started_at,
          finishedAt: run.finished_at, minutes: run.minutes_used,
          error: run.error, createdAt: run.created_at,
        } : null,
        statistics: require("./lib/businessstats").getBusinessStatistics(a),
      });
    }

    /* ---------------- 账号实时数据解码（连游戏，较慢） ---------------- */

    if ((m = p.match(/^\/api\/accounts\/(\d+)\/state$/)) && req.method === "GET") {
      const u = requireUser(req);
      const a = q.accountById.get(Number(m[1]));
      // 本人或管理员可看（管理员后台要能点开任意账号的数据）
      if (!a || (a.user_id !== u.id && u.role !== "admin")) throw new HttpError(404, "账号不存在");
      const live = sched.getLiveSession(a.id);
      if (live) {
        const { decode } = require("./lib/statedecode");
        return send(res, 200, { accountId: a.id, gameUser: a.game_user,
          state: decode(live.loginData, null), at: now() });
      }
      let bundle = null;
      try { if (a.token_bundle) bundle = JSON.parse(a.token_bundle); } catch {}
      if (!bundle || !bundle.gsToken) throw new HttpError(400, "无缓存票据，无法直连解码（先跑一次挂机或导入票据）");
      const { fetchAccountState } = require("./lib/statedecode");
      const state = await fetchAccountState(a, bundle, (l) => console.log("[state]", l), (nb) => {
        // 全链刷新出的新票据回存，下次直接用
        try { q.setAccountBundle.run(JSON.stringify(nb), a.id); } catch {}
      });
      return send(res, 200, { accountId: a.id, gameUser: a.game_user, state, at: now() });
    }

    /* -------- module-state 视图（与参考站面板同构：resource/warehouse/flowers/status/land/friends） -------- */

    if ((m = p.match(/^\/api\/accounts\/(\d+)\/module-state\/([a-z_]+)$/)) && req.method === "GET") {
      const u = requireUser(req);
      const a = q.accountById.get(Number(m[1]));
      if (!a || (a.user_id !== u.id && u.role !== "admin")) throw new HttpError(404, "账号不存在");
      let bundle = null;
      try { if (a.token_bundle) bundle = JSON.parse(a.token_bundle); } catch {}
      if (!bundle || !bundle.gsToken) throw new HttpError(400, "无缓存票据，无法直连解码（先跑一次挂机或导入票据）");
      const { fetchModuleState, decodeAll, clearStateCache } = require("./lib/modulestate");
      // refresh清理面板缓存；挂机中仍复用当前实时会话，避免另建连接顶号。
      const force = url.searchParams.get("refresh") === "1" || m[2] === "refresh";
      if (force) clearStateCache(a.id);

      // 优先复用挂机中的连接：同账号另开一条 ws 会把挂机那条顶掉，
      // 挂机被迫重连（=又一次登录请求），连环撞 97777。挂机时它的 loginData 本来就是最新的。
      let views = null;
      const live = require("./lib/scheduler").getLiveSession(a.id);
      if (live) {
        views = decodeAll(live.loginData);
        console.log(`[mstate] 账号 ${a.id} 复用挂机会话（不额外登录）`);
      }
      if (!views) {
        const r = await fetchModuleState(a, bundle, (l) => console.log("[mstate]", l), (nb) => {
          try { q.setAccountBundle.run(JSON.stringify(nb), a.id); } catch {}
        }, {}, { force });
        views = r.views;
      }
      const view = m[2];
      if (view === "refresh") {
        // 强制重连刷新（其余视图本身也是实时连游戏取的，保留此端点与参考站对齐）
        return send(res, 200, { ok: true, at: now() });
      }
      if (!(view in views)) throw new HttpError(400, `未知视图 ${view}，可选：${Object.keys(views).join(",")}`);
      return send(res, 200, { state: views[view], last_sync_at: Math.floor(now() / 1000), updated_at: new Date(now()).toISOString() });
    }

    /* 花库单独端点（参考站 /api/accounts/:id/flowers） */
    if ((m = p.match(/^\/api\/accounts\/(\d+)\/flowers$/)) && req.method === "GET") {
      const u = requireUser(req);
      const a = q.accountById.get(Number(m[1]));
      if (!a || (a.user_id !== u.id && u.role !== "admin")) throw new HttpError(404, "账号不存在");
      const live = sched.getLiveSession(a.id);
      if (live) {
        const { decodeAll } = require("./lib/modulestate");
        return send(res, 200, { flowers: decodeAll(live.loginData).flowers,
          last_sync_at: Math.floor(now() / 1000) });
      }
      let bundle = null;
      try { if (a.token_bundle) bundle = JSON.parse(a.token_bundle); } catch {}
      if (!bundle || !bundle.gsToken) throw new HttpError(400, "无缓存票据，无法直连解码（先跑一次挂机或导入票据）");
      const { fetchModuleState } = require("./lib/modulestate");
      const { views } = await fetchModuleState(a, bundle, (l) => console.log("[mstate]", l), (nb) => {
        try { q.setAccountBundle.run(JSON.stringify(nb), a.id); } catch {}
      });
      return send(res, 200, { flowers: views.flowers, last_sync_at: Math.floor(now() / 1000) });    }

    /* ---------------- 个人配置：修改密码 ---------------- */

    if (p === "/api/me/password" && req.method === "POST") {
      const u = requireUser(req);
      const { oldPassword, newPassword } = await readJson(req);
      if (!newPassword || String(newPassword).length < 6) throw new HttpError(400, "新密码至少 6 位");
      if (!auth.verifyPassword(String(oldPassword ?? ""), u.pass_hash)) {
        throw new HttpError(403, "原密码不正确");
      }
      q.setPassword.run(auth.hashPassword(String(newPassword)), u.id);
      return send(res, 200, { ok: true });
    }

    if ((m = p.match(/^\/api\/accounts\/(\d+)\/start$/)) && req.method === "POST") {
      const u = requireUser(req);
      const runId = sched.requestStart(u.id, Number(m[1]), u.role === "admin");
      return send(res, 200, { runId });
    }

    /* 开机自启开关：auto_start=1 时服务重启 / 异常退出后自动重新入队。
       启动账号时自动置 1，手动停止时自动置 0，这里用于单独切换。 */
    if ((m = p.match(/^\/api\/accounts\/(\d+)\/auto-start$/)) && req.method === "POST") {
      const u = requireUser(req);
      const a = q.accountById.get(Number(m[1]));
      if (!a || (a.user_id !== u.id && u.role !== "admin")) throw new HttpError(404, "账号不存在");
      const body = await readJson(req);
      const on = body.autoStart !== false && body.autoStart !== 0 && body.autoStart !== "0";
      q.setAccountAutoStart.run(on ? 1 : 0, a.id);
      return send(res, 200, { ok: true, autoStart: on });
    }

    /* ---------------- 运行 ---------------- */

    if (p === "/api/runs" && req.method === "GET") {
      const u = requireUser(req);
      // limit 必须钳到 [1,100]：SQLite 里 LIMIT -1 是「不限量」，旧写法传负数会把全部历史日志拉出来
      const limit = Math.max(1, Math.min(100, Number(url.searchParams.get("limit")) || 20));
      const beforeId = Number(url.searchParams.get("before")) || null;
      const accountId = Number(url.searchParams.get("accountId")) || null;
      const rows = listRunsOfUser(u.id, { limit, beforeId, accountId }).map((r) => ({
        id: r.id,
        accountId: r.account_id,
        status: r.status,
        startedAt: r.started_at,
        finishedAt: r.finished_at,
        minutes: r.minutes_used,
        error: r.error,
        createdAt: r.created_at,
        // 尾巴来自 run_log_tails 小表，不读 log 本体（历史日志单条可达 2000 万字）
        tail: (r.log_tail || "").split("\n").slice(-3).join("\n"),
      }));
      return send(res, 200, {
        runs: rows,
        nextBefore: rows.length === limit ? rows[rows.length - 1].id : null,
      });
    }

    if ((m = p.match(/^\/api\/runs\/(\d+)$/)) && req.method === "GET") {
      const u = requireUser(req);
      const r = q.runById.get(Number(m[1]));
      if (!r || (r.user_id !== u.id && u.role !== "admin")) throw new HttpError(404, "任务不存在");
      // 日志只回尾巴（默认 512K 字，可用 ?tail= 调，封顶 1M）：历史 run 日志可达 2000 万字，
      // 整条返回既慢又把前端渲染拖死。多取 1 字判断是否截断，截断时从行首对齐。
      const tailChars = Math.max(1000, Math.min(1024 * 1024, Number(url.searchParams.get("tail")) || RUN_LOG_MAX_CHARS));
      let log = q.runLogTail.get(-(tailChars + 1), r.id)?.log || "";
      const truncated = log.length > tailChars;
      if (truncated) {
        log = log.slice(log.length - tailChars);
        const nl = log.indexOf("\n");
        if (nl >= 0 && nl < 500) log = log.slice(nl + 1);
        log = `…（日志过长，仅显示最后 ${tailChars} 字）\n` + log;
      }
      return send(res, 200, {
        run: {
          id: r.id,
          accountId: r.account_id,
          status: r.status,
          startedAt: r.started_at,
          finishedAt: r.finished_at,
          minutes: r.minutes_used,
          error: r.error,
          createdAt: r.created_at,
          log,
          truncated,
        },
      });
    }

    if ((m = p.match(/^\/api\/runs\/(\d+)\/stop$/)) && req.method === "POST") {
      const u = requireUser(req);
      sched.requestStop(u.id, Number(m[1]), u.role === "admin");
      return send(res, 200, { ok: true });
    }

    if (p === "/api/ledger" && req.method === "GET") {
      const u = requireUser(req);
      return send(res, 200, {
        ledger: q.ledgerOf.all(u.id, 50).map((l) => ({
          id: l.id,
          delta: l.delta,
          reason: l.reason,
          runId: l.run_id,
          at: l.created_at,
        })),
      });
    }

    /* ---------------- 管理 ---------------- */

    if (p === "/api/admin/overview" && req.method === "GET") {
      requireAdmin(req);
      const s = q.stats.get();
      return send(res, 200, {
        stats: s,
        settings: {
          max_running_per_user: getSetting("max_running_per_user", "10"),
          signup_minutes: getSetting("signup_minutes", "60"),
          default_modules: getSetting("default_modules", '["lazySync","heart"]'),
          watch_dir: getSetting("watch_dir", "D:/WAI/rea/work/nox"),
        },
      });
    }

    if (p === "/api/admin/users" && req.method === "GET") {
      requireAdmin(req);
      return send(res, 200, {
        users: q.listUsers.all().map((u) => ({
          ...publicUser(u),
          accounts: q.accountsOf.all(u.id).length,
        })),
      });
    }

    if (p === "/api/admin/minutes" && req.method === "POST") {
      requireAdmin(req);
      const { userId, delta, reason } = await readJson(req);
      const u = q.userById.get(Number(userId));
      if (!u) throw new HttpError(404, "用户不存在");
      const d = Number(delta);
      if (!Number.isFinite(d) || d === 0) throw new HttpError(400, "delta 无效");
      q.addMinutes.run(d, u.id);
      q.insertLedger.run(u.id, d, String(reason || "admin-adjust"), null, now());
      return send(res, 200, { user: publicUser(q.userById.get(u.id)) });
    }

    if (p === "/api/admin/users/active" && req.method === "POST") {
      requireAdmin(req);
      const { userId, active } = await readJson(req);
      q.setActive.run(active ? 1 : 0, Number(userId));
      return send(res, 200, { ok: true });
    }

    if (p === "/api/admin/accounts" && req.method === "GET") {
      requireAdmin(req);
      return send(res, 200, {
        accounts: q.allAccounts.all().map((a) => ({
          id: a.id,
          userId: a.user_id,
          label: a.label,
          gameUser: a.game_user,
          status: a.status,
          lastError: a.last_error,
          moduleIds: a.module_ids || null,
          hasBundle: !!a.token_bundle,
        })),
      });
    }

    /* 批量启动 / 停止：并发上限由 settings.max_running_per_user 控制，
     * 超出上限的 run 留在队列里由 dispatch() 按空位依次拉起。 */
    if (p === "/api/admin/accounts/start-all" && req.method === "POST") {
      requireAdmin(req);
      const started = [], skipped = [], failed = [];
      for (const a of q.allAccounts.all()) {
        try {
          const id = sched.requestStart(a.user_id, a.id, true);
          started.push({ accountId: a.id, runId: id, gameUser: a.game_user });
        } catch (e) {
          if (e.status === 409) skipped.push({ accountId: a.id, gameUser: a.game_user, reason: e.message });
          else failed.push({ accountId: a.id, gameUser: a.game_user, reason: e.message });
        }
      }
      return send(res, 200, { started: started.length, skipped, failed, runs: started });
    }

    if (p === "/api/admin/accounts/stop-all" && req.method === "POST") {
      requireAdmin(req);
      const stopped = [];
      for (const run of q.activeRuns.all()) {
        try {
          sched.requestStop(run.user_id, run.id, true);
          stopped.push(run.id);
        } catch { /* 已结束的忽略 */ }
      }
      return send(res, 200, { stopped: stopped.length, runIds: stopped });
    }

    if (p === "/api/admin/runs" && req.method === "GET") {
      requireAdmin(req);
      return send(res, 200, {
        runs: q.recentRuns
          .all(Math.max(1, Math.min(200, Number(url.searchParams.get("limit")) || 100)))
          .map((r) => ({
          id: r.id,
          userId: r.user_id,
          accountId: r.account_id,
          status: r.status,
          minutes: r.minutes_used,
          error: r.error,
          createdAt: r.created_at,
        })),
      });
    }

    if (p === "/api/admin/settings" && req.method === "POST") {
      requireAdmin(req);
      const body = await readJson(req);
      for (const [k, v] of Object.entries(body)) {
        if (["max_running_per_user", "signup_minutes", "default_modules", "watch_dir"].includes(k)) {
          // 数组/对象存 JSON 串，别让 String() 把数组拍成逗号串
          setSetting(k, v !== null && typeof v === "object" ? JSON.stringify(v) : String(v));
        }
      }
      return send(res, 200, { ok: true });
    }

    /* ---------------- 静态 ---------------- */

    if (p.startsWith("/api/")) throw new HttpError(404, "no route");
    return serveStatic(res, p);
  } catch (e) {
    const status = e instanceof HttpError ? e.status : e.status || 500;
    if (!(e instanceof HttpError) && status === 500) console.error(e);
    return send(res, status, { message: e instanceof Error ? e.message : String(e) });
  }
});

/* ------------------------------------------------------------ 启动 */

function bootstrap() {
  if (q.stats.get().users === 0) {
    const pass = process.env.ADMIN_PASS || require("crypto").randomBytes(9).toString("base64url");
    const id = Number(
      q.insertUser.run("admin", auth.hashPassword(pass), "admin", 600, now()).lastInsertRowid
    );
    q.insertLedger.run(id, 600, "bootstrap", null, now());
    console.log("=".repeat(56));
    console.log("  首次启动，已创建管理员");
    console.log("  账号：admin");
    console.log(`  密码：${pass}`);
    console.log("  登录后请立刻修改密码（/admin 页面）");
    console.log("=".repeat(56));
  }
  if (!getSetting("max_running_per_user")) setSetting("max_running_per_user", "10");
  if (!getSetting("signup_minutes")) setSetting("signup_minutes", "60");
  if (!getSetting("default_modules")) setSetting("default_modules", '["lazySync","heart"]');
  if (!getSetting("watch_dir")) setSetting("watch_dir", "D:/WAI/rea/work/nox");
}

bootstrap();
sched.start();

// 日志保留策略：删除 3 天前的运行/审计日志（统计与流水保留）。
// 启动后延迟 30 秒清一次（避开启动登录高峰），之后每天清一次。
function runLogCleanup() {
  try {
    const r = cleanupOldLogs();
    if (r.runsRemoved || r.auditRemoved) {
      console.log(
        `[log-cleanup] 删除 ${LOG_RETENTION_DAYS} 天前运行记录 ${r.runsRemoved} 条` +
        `（日志 ${(r.logCharsRemoved / 1e6).toFixed(1)}M 字）、审计日志 ${r.auditRemoved} 条`
      );
    }
  } catch (e) {
    console.log(`[log-cleanup] 清理失败，下次再试：${e.message}`);
  }
}
setTimeout(runLogCleanup, 30 * 1000).unref();
setInterval(runLogCleanup, 24 * 60 * 60 * 1000).unref();

// 游戏兑换码自动同步：每 N 分钟从上游拉一次码表。
// 码表是全局共享的，账号侧只存自己的尝试结果 —— 所以新码一入库，
// 所有账号的 unusedCodesForAccount() 下一轮就带上它，挂机跑一轮就自动兑了。
try {
  require("./lib/redeemcodes").startAutoSync((line) => console.log(line));
} catch (e) {
  console.log(`[redeem] 自动同步启动失败：${e.message}`);
}

server.listen(PORT, HOST, () => {
  const os = require("node:os");
  const lan = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const it of list || []) {
      if (it.family === "IPv4" && !it.internal) lan.push({ name, addr: it.address });
    }
  }
  console.log(`挂机平台已启动，监听 ${HOST}:${PORT}`);
  console.log(`  本机：    http://127.0.0.1:${PORT}`);
  for (const l of lan) console.log(`  局域网：  http://${l.addr}:${PORT}   (${l.name})`);
  console.log(`  管理后台：http://127.0.0.1:${PORT}/admin.html`);
  if (HOST === "127.0.0.1") console.log("  提示：当前仅本机可访问，去掉 HOST=127.0.0.1 环境变量即可开放局域网");
});
