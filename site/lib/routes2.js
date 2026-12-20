"use strict";
/**
 * 第二批 API 路由：billing / announcements / audit / redeem / invitation / payment。
 * server.js 在 try 块顶部委派：const handled = await routes2.handle(...); if (handled) return;
 * 返回值 true = 已响应请求；false = 未命中，继续主路由链。
 */
const billing = require("./billing");
const audit = require("./audit");
const misc = require("./misc");
const { q, now, getSetting } = require("./db");

const view = (r) => ({
  id: r.id, tokenId: r.token_id, userId: r.user_id, type: r.type,
  deltaMinutes: r.delta_minutes, balanceAfter: r.balance_after,
  reason: r.reason, runId: r.run_id, createdAt: r.created_at,
});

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
  view, usageOfAccount, minuteBitmap,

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

    /* ================================ billing 用户侧 */
    if (p === "/api/billing/info" && req.method === "GET") {
      const u = requireUser(req);
      const bal = billing.userBalance(u.id);
      return send(res, 200, {
        minutes: bal.minutes,
        totalTokenMinutes: bal.totalTokenMinutes,
        tokens: bal.tokens,
        inviteEnabled: getSetting("invite_enabled", "1") === "1",
        transferEnabled: getSetting("transfer_enabled", "1") === "1",
        redeemEnabled: getSetting("redeem_enabled", "1") === "1",
        pricePerMinuteYuan: Number(getSetting("price_per_minute_yuan", "0")) / 100,
      }), true;
    }

    if (p === "/api/billing/redeem-code" && req.method === "POST") {
      const u = requireUser(req);
      const { code } = await readJson(req);
      const r = billing.redeemCode(u, code);
      if (!r.ok) throw new HttpError(400, r.error);
      const bal = billing.userBalance(u.id);
      return send(res, 200, { message: `兑换成功，+${r.minutes} 分钟`, balanceMinutes: bal.totalTokenMinutes || bal.minutes, minutes: r.minutes }), true;
    }

    if (p === "/api/billing/transactions" && req.method === "GET") {
      const u = requireUser(req);
      const limit = Math.max(1, Math.min(500, Number(url.searchParams.get("limit")) || 100));
      const rows = billing.S.txnOfUser.all(u.id, limit).map(view);
      return send(res, 200, { transactions: rows }), true;
    }

    if (p === "/api/billing/transfer-codes" && req.method === "GET") {
      const u = requireUser(req);
      const rows = billing.S.transfersOfUser.all(u.id, 100).map((r) => ({
        id: r.id, code: r.code, minutes: r.minutes, status: r.status,
        usedBy: r.used_by, createdAt: r.created_at, expiredAt: r.expired_at,
      }));
      return send(res, 200, { codes: rows }), true;
    }

    if (p === "/api/billing/transfer-codes" && req.method === "POST") {
      const u = requireUser(req);
      const { minutes } = await readJson(req);
      const n = Math.max(1, Number(minutes) || 0);
      // 扣款：先扣代币再扣 users.minutes
      const tokens = billing.S.tokensOfUser.all(u.id).filter((t) => t.is_enabled);
      const t = tokens.find((x) => x.balance_minutes >= n);
      if (t) {
        const ok = billing.txn({ tokenId: t.id, userId: u.id, type: "transfer_out", delta: -n, reason: "生成转账码" });
        if (!ok) throw new HttpError(400, "余额不足");
      } else {
        const me = q.userById.get(u.id);
        if (!me || me.minutes < n) throw new HttpError(400, "余额不足");
        q.addMinutes.run(-n, u.id);
        q.insertLedger.run(u.id, -n, "transfer_out", null, now());
      }
      const row = billing.createTransferCode(u, n);
      return send(res, 200, { code: row.code, minutes: row.minutes, expiredAt: row.expired_at }), true;
    }

    if (p === "/api/billing/transfer-out" && req.method === "POST") {
      const u = requireUser(req);
      const { code, username, minutes } = await readJson(req);
      if (username) {
        // 直接转给用户名
        const target = q.userByName.get(String(username));
        if (!target) throw new HttpError(404, "目标用户不存在");
        if (target.id === u.id) throw new HttpError(400, "不能转给自己");
        const n = Math.max(1, Number(minutes) || 0);
        const tokens = billing.S.tokensOfUser.all(u.id).filter((t) => t.is_enabled);
        const t = tokens.find((x) => x.balance_minutes >= n);
        if (t) billing.txn({ tokenId: t.id, userId: u.id, type: "transfer_out", delta: -n, reason: `转出给 ${target.username}` });
        else {
          const me = q.userById.get(u.id);
          if (!me || me.minutes < n) throw new HttpError(400, "余额不足");
          q.addMinutes.run(-n, u.id);
        }
        q.addMinutes.run(n, target.id);
        q.insertLedger.run(target.id, n, "transfer_in", null, now());
        audit.writeAudit(u, "billing.transfer_out", { targetType: "user", targetId: target.id, detail: `${n} 分钟`, ip });
        return send(res, 200, { message: `已转出 ${n} 分钟给 ${target.username}` }), true;
      }
      const r = billing.useTransferCode(u, code);
      if (!r.ok) throw new HttpError(400, r.error);
      return send(res, 200, { message: `兑换成功，+${r.minutes} 分钟`, minutes: r.minutes }), true;
    }

    if (p === "/api/billing/usage" && req.method === "GET") {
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

    if ((m = p.match(/^\/api\/billing\/usage\/minute-bitmap$/)) && req.method === "GET") {
      const u = requireUser(req);
      const accountId = Number(url.searchParams.get("game_account_id"));
      const date = url.searchParams.get("date") || new Date().toISOString().slice(0, 10);
      const acc = q.accountById.get(accountId);
      if (!acc || (acc.user_id !== u.id && u.role !== "admin")) throw new HttpError(404, "账号不存在");
      return send(res, 200, { date, minutes: minuteBitmap(accountId, date) }), true;
    }

    if ((m = p.match(/^\/api\/billing\/runtime-days\/(\d+)$/)) && req.method === "GET") {
      const u = requireUser(req);
      const acc = q.accountById.get(Number(m[1]));
      if (!acc || (acc.user_id !== u.id && u.role !== "admin")) throw new HttpError(404, "账号不存在");
      const days = usageOfAccount(acc.id, 365);
      return send(res, 200, { accountId: acc.id, totalDays: days.length, days }), true;
    }

    /* ================================ 兑换码（用户查自己的） */
    if (p === "/api/redeem-codes" && req.method === "GET") {
      const u = requireUser(req);
      const rows = require("./db").db
        .prepare("SELECT * FROM redeem_codes WHERE used_by = ? ORDER BY id DESC LIMIT 100")
        .all(u.id)
        .map((r) => ({ id: r.id, code: r.code, minutes: r.minutes, status: r.status, usedAt: r.used_at }));
      return send(res, 200, { codes: rows }), true;
    }

    /* ================================ invitation 用户侧 */
    if (p === "/api/invitation/status" && req.method === "GET") {
      const u = requireUser(req);
      return send(res, 200, {
        enabled: getSetting("invite_enabled", "1") === "1",
        commissionMinutes: Number(getSetting("invite_commission_minutes", "30")),
        inviteeMinutes: Number(getSetting("invitee_minutes", "60")),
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
        valid: true, inviteeMinutes: inv.invitee_minutes,
        ownerName: owner ? owner.username : null,
      }), true;
    }

    if ((m = p.match(/^\/api\/invite\/([A-Za-z0-9]+)\/register$/)) && req.method === "POST") {
      const { username, password } = await readJson(req);
      if (!username || String(username).length < 3) throw new HttpError(400, "用户名至少 3 位");
      if (!password || String(password).length < 6) throw new HttpError(400, "密码至少 6 位");
      if (q.userByName.get(String(username))) throw new HttpError(409, "用户名已存在");
      const auth = require("./auth");
      const base = Number(getSetting("invitee_minutes", "60"));
      const id = Number(q.insertUser.run(String(username), auth.hashPassword(String(password)), "user", base, now()).lastInsertRowid);
      q.insertLedger.run(id, base, "signup", null, now());
      misc.applyInvite(m[1], { id });
      const token = auth.createSession(id);
      return send(res, 200, { user: { id, username: String(username), role: "user", minutes: base } }, {
        "Set-Cookie": `sid=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${60 * 60 * 24 * 14}`,
      }), true;
    }

    /* ================================ payment 用户侧 */
    if (p === "/api/payment/products" && req.method === "GET") {
      const rows = misc.P.products.all().map(misc.prodView);
      return send(res, 200, { products: rows, payEnabled: getSetting("pay_enabled", "0") === "1" }), true;
    }

    if (p === "/api/payment/orders" && req.method === "GET") {
      const u = requireUser(req);
      const rows = misc.P.ordersOfUser.all(u.id, 100).map(misc.orderView);
      return send(res, 200, { orders: rows }), true;
    }

    if (p === "/api/payment/orders" && req.method === "POST") {
      const u = requireUser(req);
      if (getSetting("pay_enabled", "0") !== "1") throw new HttpError(403, "支付未开放");
      const { productId, channel } = await readJson(req);
      const row = misc.createOrder(u, Number(productId), channel);
      if (!row) throw new HttpError(400, "商品不存在或已下架");
      return send(res, 200, { order: misc.orderView(row), payUrl: row.pay_url }), true;
    }

    if ((m = p.match(/^\/api\/payment\/orders\/(\d+)$/)) && req.method === "GET") {
      const u = requireUser(req);
      const o = misc.P.orderById.get(Number(m[1]));
      if (!o || o.user_id !== u.id) throw new HttpError(404, "订单不存在");
      return send(res, 200, { order: misc.orderView(o), payUrl: o.pay_url }), true;
    }

    if (p === "/api/payment/notify" && req.method === "POST") {
      const body = await readJson(req);
      const r = misc.markPaid(body.out_trade_no || body.order_no, body.trade_no);
      if (!r.ok) throw new HttpError(400, r.error);
      return send(res, 200, { code: 0, message: "success" }), true;
    }

    return false;
  },
};
