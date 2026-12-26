"use strict";
/**
 * 第二批 API 路由：announcements / usage（运行时长统计）/ invitation。
 * 计费系统已去除（开源自托管）：无余额、无充值、无支付。
 * server.js 在 try 块顶部委派：const handled = await routes2.handle(...); if (handled) return;
 * 返回值 true = 已响应请求；false = 未命中，继续主路由链。
 */
const audit = require("./audit");
const misc = require("./misc");
const { q, now, getSetting } = require("./db");

/* 按天聚合某账号分钟消耗（runs.minutes_used）。
 * 只取需要的列并预编译：旧写法 SELECT * LIMIT 500 会把 500 条 run 的日志本体
 * （历史单条可达 2000 万字）全读进内存，同步 API 直接卡死事件循环数秒。 */
const usageStmt = require("./db").db.prepare(
  "SELECT started_at, created_at, minutes_used FROM runs WHERE account_id = ? AND minutes_used > 0 ORDER BY id DESC LIMIT 500"
);
function usageOfAccount(accountId, days = 30) {
  const runs = usageStmt.all(accountId);
  const byDay = new Map();
  for (const r of runs) {
    const day = new Date(r.started_at || r.created_at).toISOString().slice(0, 10);
    byDay.set(day, (byDay.get(day) || 0) + r.minutes_used);
  }
  return [...byDay.entries()]
    .sort((a, b) => (a[0] < b[0] ? 1 : -1))
    .slice(0, days)
    .map(([date, minutes]) => ({ date, minutes }));
}

const bitmapStmt = require("./db").db.prepare(
  "SELECT started_at, finished_at FROM runs WHERE account_id = ? AND started_at IS NOT NULL ORDER BY id DESC LIMIT 200"
);

/* 某账号某日的 1440 格分钟位图（从 run 区间铺开） */
function minuteBitmap(accountId, dateStr) {
  const dayStart = new Date(`${dateStr}T00:00:00`).getTime();
  const dayEnd = dayStart + 86400 * 1000;
  const buckets = new Array(1440).fill(0);
  const runs = bitmapStmt.all(accountId);
  for (const r of runs) {
    const s = Math.max(r.started_at, dayStart);
    const e = Math.min(r.finished_at || Date.now(), dayEnd);
    if (e <= s) continue;
    const from = Math.floor((s - dayStart) / 60000);
    const to = Math.min(1439, Math.ceil((e - dayStart) / 60000));
    for (let i = from; i <= to; i++) buckets[i] += 1;
  }
  return buckets;
}

module.exports = {
  usageOfAccount, minuteBitmap,

  /**
   * @returns {Promise<boolean>} true=已处理
   */
  async handle(req, res, url, p, ctx) {
    const { requireUser, requireAdmin, send, readJson, HttpError } = ctx;
    const ip = (req.socket?.remoteAddress || "").replace("::ffff:", "");
    let m = null;

    /* ================================ 公告（公开读） */
    if (p === "/api/announcements" && req.method === "GET") {
      return send(res, 200, { announcements: misc.listAnnouncements(50, true) }), true;
    }

    /* ================================ 运行时长统计 */
    if (p === "/api/usage" && req.method === "GET") {
      const u = requireUser(req);
      const accountId = Number(url.searchParams.get("game_account_id")) || null;
      const days = Math.max(1, Math.min(90, Number(url.searchParams.get("days")) || 30));
      let list;
      if (accountId) {
        const acc = q.accountById.get(accountId);
        if (!acc || (acc.user_id !== u.id && u.role !== "admin")) throw new HttpError(404, "账号不存在");
        list = usageOfAccount(accountId, days);
      } else {
        const accs = q.accountsOf.all(u.id);
        list = accs.map((a) => ({ accountId: a.id, label: a.label, days: usageOfAccount(a.id, days) }));
      }
      return send(res, 200, { usage: list }), true;
    }

    if ((m = p.match(/^\/api\/usage\/minute-bitmap$/)) && req.method === "GET") {
      const u = requireUser(req);
      const accountId = Number(url.searchParams.get("game_account_id"));
      const date = url.searchParams.get("date") || new Date().toISOString().slice(0, 10);
      const acc = q.accountById.get(accountId);
      if (!acc || (acc.user_id !== u.id && u.role !== "admin")) throw new HttpError(404, "账号不存在");
      return send(res, 200, { date, minutes: minuteBitmap(accountId, date) }), true;
    }

    if ((m = p.match(/^\/api\/usage\/runtime-days\/(\d+)$/)) && req.method === "GET") {
      const u = requireUser(req);
      const acc = q.accountById.get(Number(m[1]));
      if (!acc || (acc.user_id !== u.id && u.role !== "admin")) throw new HttpError(404, "账号不存在");
      const days = usageOfAccount(acc.id, 365);
      return send(res, 200, { accountId: acc.id, totalDays: days.length, days }), true;
    }

    /* ================================ invitation 用户侧 */
    if (p === "/api/invitation/status" && req.method === "GET") {
      const u = requireUser(req);
      return send(res, 200, {
        enabled: getSetting("invite_enabled", "1") === "1",
        links: misc.invitationsOf(u),
      }), true;
    }

    if (p === "/api/invitation/links" && req.method === "GET") {
      const u = requireUser(req);
      return send(res, 200, { links: misc.invitationsOf(u) }), true;
    }

    if (p === "/api/invitation/links" && req.method === "POST") {
      const u = requireUser(req);
      const body = await readJson(req);
      const row = misc.createInvitation(u, body);
      audit.writeAudit(u, "invitation.create", { targetType: "invitation", targetId: row.id, ip });
      return send(res, 200, { link: misc.invView(row) }), true;
    }

    if ((m = p.match(/^\/api\/invitation\/links\/(\d+)\/toggle$/)) && req.method === "POST") {
      const u = requireUser(req);
      const inv = misc.I.byId.get(Number(m[1]));
      if (!inv || inv.owner_user_id !== u.id) throw new HttpError(404, "邀请链接不存在");
      misc.I.update.run(inv.name, inv.commission_minutes, inv.invitee_minutes, inv.is_enabled ? 0 : 1, inv.id);
      return send(res, 200, { ok: true }), true;
    }

    if ((m = p.match(/^\/api\/invite\/([A-Za-z0-9]+)$/)) && req.method === "GET") {
      const inv = misc.I.byCode.get(m[1].toUpperCase());
      if (!inv || !inv.is_enabled) throw new HttpError(404, "邀请链接无效");
      const owner = q.userById.get(inv.owner_user_id);
      return send(res, 200, {
        valid: true,
        ownerName: owner ? owner.username : null,
      }), true;
    }

    if ((m = p.match(/^\/api\/invite\/([A-Za-z0-9]+)\/register$/)) && req.method === "POST") {
      const { username, password } = await readJson(req);
      if (!username || String(username).length < 3) throw new HttpError(400, "用户名至少 3 位");
      if (!password || String(password).length < 6) throw new HttpError(400, "密码至少 6 位");
      if (q.userByName.get(String(username))) throw new HttpError(409, "用户名已存在");
      const auth = require("./auth");
      const id = Number(q.insertUser.run(String(username), auth.hashPassword(String(password)), "user", 0, now()).lastInsertRowid);
      misc.applyInvite(m[1], { id });
      const token = auth.createSession(id);
      return send(res, 200, { user: { id, username: String(username), role: "user" } }, {
        "Set-Cookie": `sid=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${60 * 60 * 24 * 14}`,
      }), true;
    }

    return false;
  },
};
