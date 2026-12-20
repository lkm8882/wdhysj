"use strict";
/**
 * 第二批 API 路由 — admin 侧：billing/tokens、redeem-codes、invitation、announcements、
 * audit-logs、payment、settings 细化。
 */
const billing = require("./billing");
const audit = require("./audit");
const misc = require("./misc");
const { q, now, getSetting, setSetting } = require("./db");

const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);

module.exports = {
  async handle(req, res, url, p, ctx) {
    const { requireAdmin, send, readJson, HttpError } = ctx;
    const ip = (req.socket?.remoteAddress || "").replace("::ffff:", "");
    // 惰性鉴权：只有命中 admin 路由才校验，避免误伤公开路由
    let _admin = null;
    const admin = () => (_admin ??= requireAdmin(req));
    let m = null;

    /* ================================ admin billing/tokens */
    if (p === "/api/admin/billing/tokens" && req.method === "GET") {
      const search = (url.searchParams.get("search") || "").trim();
      let rows = billing.S.allTokens.all(500);
      if (search) rows = rows.filter((t) => t.name.includes(search) || t.token.includes(search));
      return send(res, 200, {
        tokens: rows.map((t) => ({
          ...billing.view(t),
          username: t.user_id ? q.userById.get(t.user_id)?.username ?? null : null,
        })),
        stats: billing.S.tokenStats.get(),
      }), true;
    }

    if (p === "/api/admin/billing/tokens" && req.method === "POST") {
      const body = await readJson(req);
      const t = billing.createToken({ ...body, createdBy: admin().id });
      audit.writeAudit(admin(), "billing.token.create", { targetType: "token", targetId: t.id, detail: t.name, ip });
      return send(res, 200, { token: billing.view(t) }), true;
    }

    if ((m = p.match(/^\/api\/admin\/billing\/tokens\/(\d+)$/)) && req.method === "PUT") {
      const body = await readJson(req);
      const t = billing.updateToken(Number(m[1]), body, admin().id);
      if (!t) throw new HttpError(404, "代币不存在");
      audit.writeAudit(admin(), "billing.token.update", { targetType: "token", targetId: t.id, detail: JSON.stringify(body), ip });
      return send(res, 200, { token: billing.view(t) }), true;
    }

    if ((m = p.match(/^\/api\/admin\/billing\/tokens\/(\d+)$/)) && req.method === "DELETE") {
      billing.S.deleteToken.run(Number(m[1]));
      audit.writeAudit(admin(), "billing.token.delete", { targetType: "token", targetId: m[1], ip });
      return send(res, 200, { ok: true }), true;
    }

    if ((m = p.match(/^\/api\/admin\/billing\/tokens\/(\d+)\/recharge$/)) && req.method === "POST") {
      const { minutes, reason } = await readJson(req);
      const n = num(minutes);
      if (n <= 0) throw new HttpError(400, "充值分钟必须为正");
      const row = billing.recharge(Number(m[1]), n, reason, admin().id);
      if (!row) throw new HttpError(404, "代币不存在");
      audit.writeAudit(admin(), "billing.token.recharge", { targetType: "token", targetId: m[1], detail: `${n} 分钟`, ip });
      return send(res, 200, { message: `充值成功 +${n} 分钟`, balanceMinutes: row.balance_after }), true;
    }

    if ((m = p.match(/^\/api\/admin\/billing\/tokens\/(\d+)\/adjust$/)) && req.method === "POST") {
      const { minutes, reason } = await readJson(req);
      const row = billing.adjust(Number(m[1]), num(minutes), reason, admin().id);
      if (!row) throw new HttpError(400, "调整后余额不能为负");
      audit.writeAudit(admin(), "billing.token.adjust", { targetType: "token", targetId: m[1], detail: `${minutes} 分钟`, ip });
      return send(res, 200, { message: `调整成功，当前余额：${row.balance_after} 分钟`, balanceMinutes: row.balance_after }), true;
    }

    if ((m = p.match(/^\/api\/admin\/billing\/tokens\/(\d+)\/type$/)) && req.method === "POST") {
      const { billingType } = await readJson(req);
      const t = billing.S.tokenById.get(Number(m[1]));
      if (!t) throw new HttpError(404, "代币不存在");
      billing.updateToken(t.id, { billingType: billingType === "postpaid" ? "postpaid" : "prepaid" }, admin().id);
      audit.writeAudit(admin(), "billing.token.type", { targetType: "token", targetId: m[1], detail: billingType, ip });
      return send(res, 200, { ok: true }), true;
    }

    if ((m = p.match(/^\/api\/admin\/billing\/tokens\/(\d+)\/transactions$/)) && req.method === "GET") {
      const rows = billing.S.txnOfToken.all(Number(m[1]), 200).map((r) => ({
        id: r.id, type: r.type, deltaMinutes: r.delta_minutes, balanceAfter: r.balance_after,
        reason: r.reason, createdAt: r.created_at,
      }));
      return send(res, 200, { transactions: rows }), true;
    }

    if (p === "/api/admin/billing/tokens/batch-adjust" && req.method === "POST") {
      const { lines_text = "", delta_minutes = 0, reason = "", dry_run = false } = await readJson(req);
      const delta = num(delta_minutes);
      const lines = String(lines_text).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      const items = [];
      let canApply = true;
      for (const line of lines) {
        const [key] = line.split(/[,，\s]+/);
        const t = billing.S.allTokens.all(1000).find((x) => x.name === key || x.token === key);
        if (!t) { items.push({ key, ok: false, message: "代币不存在" }); canApply = false; continue; }
        const after = t.balance_minutes + delta;
        if (after < 0) { items.push({ key, ok: false, message: "余额不足" }); canApply = false; continue; }
        items.push({ key, ok: true, tokenId: t.id, after });
        if (!dry_run) billing.adjust(t.id, delta, reason || "批量调整", admin().id);
      }
      if (!dry_run) audit.writeAudit(admin(), "billing.token.batch_adjust", { detail: `${lines.length} 条 × ${delta}`, ip });
      return send(res, 200, { can_apply: canApply, items, dry_run: !!dry_run, message: dry_run ? "预演完成" : "批量调整完成" }), true;
    }

    if (p === "/api/admin/billing/stats" && req.method === "GET") {
      const s = billing.S.tokenStats.get();
      return send(res, 200, {
        tokens: s.tokens, activeTokens: s.active_tokens,
        totalMinutes: s.total_minutes, totalRecharged: s.total_recharged,
        txnCount: billing.S.countTxn.get().c,
      }), true;
    }

    /* ================================ admin 兑换码 */
    if (p === "/api/admin/billing/recharge-codes" && req.method === "GET") {
      const rows = billing.S.allRedeem.all(500).map((r) => ({
        id: r.id, code: r.code, minutes: r.minutes, batch: r.batch, note: r.note,
        status: r.status, usedBy: r.used_by, usedAt: r.used_at, createdAt: r.created_at,
      }));
      return send(res, 200, { codes: rows, byStatus: billing.S.countRedeemByStatus.all() }), true;
    }

    if (p === "/api/admin/billing/recharge-codes/generate" && req.method === "POST") {
      const { minutes, count = 1, batch = "", note = "" } = await readJson(req);
      const rows = billing.createRedeemCodes({ minutes, count, batch, note, createdBy: admin().id });
      audit.writeAudit(admin(), "redeem.generate", { detail: `${rows.length} 个 × ${minutes} 分钟`, ip });
      return send(res, 200, { message: `已生成 ${rows.length} 个兑换码`, codes: rows.map((r) => r.code) }), true;
    }

    if ((m = p.match(/^\/api\/admin\/billing\/recharge-codes\/(\d+)$/)) && req.method === "PUT") {
      const { minutes, note, status } = await readJson(req);
      billing.S.updateRedeem.run(num(minutes), note ?? "", status ?? "unused", Number(m[1]));
      return send(res, 200, { ok: true }), true;
    }

    if ((m = p.match(/^\/api\/admin\/billing\/recharge-codes\/(\d+)$/)) && req.method === "DELETE") {
      billing.S.deleteRedeem.run(Number(m[1]));
      audit.writeAudit(admin(), "redeem.delete", { targetType: "redeem", targetId: m[1], ip });
      return send(res, 200, { ok: true }), true;
    }

    if (p === "/api/admin/redeem-codes" && req.method === "GET") {
      const rows = billing.S.allRedeem.all(500).map((r) => ({
        id: r.id, code: r.code, minutes: r.minutes, batch: r.batch, status: r.status,
        usedBy: r.used_by, createdAt: r.created_at,
      }));
      return send(res, 200, { codes: rows, total: billing.S.countRedeem.get().c }), true;
    }

    if (p === "/api/admin/redeem-codes/cleanup" && req.method === "POST") {
      const { days = 30 } = await readJson(req);
      const before = Date.now() - num(days, 30) * 86400 * 1000;
      const r = require("./db").db.prepare("DELETE FROM redeem_codes WHERE status = 'used' AND used_at < ?").run(before);
      audit.writeAudit(admin(), "redeem.cleanup", { detail: `清理 ${r.changes} 条`, ip });
      return send(res, 200, { message: `已清理 ${r.changes} 条已使用兑换码`, removed: r.changes }), true;
    }

    if (p === "/api/admin/redeem-codes/sync-latest" && req.method === "POST") {
      // 本地库即权威数据源，sync-latest 返回最新 50 条供前端刷新
      const rows = billing.S.allRedeem.all(50).map((r) => ({ id: r.id, code: r.code, minutes: r.minutes, status: r.status }));
      return send(res, 200, { message: "已同步", codes: rows }), true;
    }

    /* ================================ admin 邀请设置 */
    if (p === "/api/admin/settings/invitation" && req.method === "POST") {
      const body = await readJson(req);
      setSetting("invite_enabled", body.enabled ? "1" : "0");
      setSetting("invite_commission_minutes", String(num(body.commissionMinutes, 30)));
      setSetting("invitee_minutes", String(num(body.inviteeMinutes, 60)));
      audit.writeAudit(admin(), "settings.invitation", { detail: JSON.stringify(body), ip });
      return send(res, 200, { ok: true }), true;
    }

    /* ================================ admin 公告 */
    if (p === "/api/admin/announcements" && req.method === "GET") {
      return send(res, 200, { announcements: misc.listAnnouncements(100) }), true;
    }

    if (p === "/api/admin/announcements" && req.method === "POST") {
      const body = await readJson(req);
      const row = misc.createAnnouncement({ ...body, createdBy: admin().id });
      audit.writeAudit(admin(), "announcement.create", { targetType: "announcement", targetId: row.id, detail: row.title, ip });
      return send(res, 200, { announcement: misc.annView(row) }), true;
    }

    if ((m = p.match(/^\/api\/admin\/announcements\/(\d+)$/)) && req.method === "PUT") {
      const body = await readJson(req);
      misc.A.update.run(body.title, body.content ?? "", body.type ?? "info",
        body.isPinned ? 1 : 0, body.isEnabled === false ? 0 : 1, Number(m[1]));
      audit.writeAudit(admin(), "announcement.update", { targetType: "announcement", targetId: m[1], ip });
      return send(res, 200, { ok: true }), true;
    }

    if ((m = p.match(/^\/api\/admin\/announcements\/(\d+)$/)) && req.method === "DELETE") {
      misc.A.remove.run(Number(m[1]));
      audit.writeAudit(admin(), "announcement.delete", { targetType: "announcement", targetId: m[1], ip });
      return send(res, 200, { ok: true }), true;
    }

    /* ================================ admin 审计日志 */
    if (p === "/api/admin/audit-logs" && req.method === "GET") {
      const page = Math.max(1, num(url.searchParams.get("page"), 1));
      const per = Math.max(1, Math.min(200, num(url.searchParams.get("per_page"), 50)));
      const rows = audit.S.listPage.all(per, (page - 1) * per).map(audit.row);
      return send(res, 200, { logs: rows, total: audit.S.count.get().c, page, perPage: per }), true;
    }

    /* ================================ admin 支付 */
    if (p === "/api/admin/payment/products" && req.method === "GET") {
      return send(res, 200, { products: misc.P.allProducts.all().map(misc.prodView) }), true;
    }

    if (p === "/api/admin/payment/products" && req.method === "POST") {
      const body = await readJson(req);
      const id = Number(misc.P.insertProduct.run(
        String(body.name || "未命名"), String(body.description || ""),
        Math.round(num(body.priceYuan) * 100), num(body.minutes), num(body.bonusMinutes),
        body.type || "minutes", body.isEnabled === false ? 0 : 1, num(body.sort), now()
      ).lastInsertRowid);
      audit.writeAudit(admin(), "payment.product.create", { targetType: "product", targetId: id, detail: body.name, ip });
      return send(res, 200, { product: misc.prodView(misc.P.productById.get(id)) }), true;
    }

    if ((m = p.match(/^\/api\/admin\/payment\/products\/(\d+)$/)) && req.method === "PUT") {
      const body = await readJson(req);
      misc.P.updateProduct.run(String(body.name || ""), String(body.description || ""),
        Math.round(num(body.priceYuan) * 100), num(body.minutes), num(body.bonusMinutes),
        body.type || "minutes", body.isEnabled === false ? 0 : 1, num(body.sort), Number(m[1]));
      audit.writeAudit(admin(), "payment.product.update", { targetType: "product", targetId: m[1], ip });
      return send(res, 200, { ok: true }), true;
    }

    if ((m = p.match(/^\/api\/admin\/payment\/products\/(\d+)\/toggle$/)) && req.method === "POST") {
      misc.P.toggleProduct.run(Number(m[1]));
      audit.writeAudit(admin(), "payment.product.toggle", { targetType: "product", targetId: m[1], ip });
      return send(res, 200, { ok: true }), true;
    }

    if ((m = p.match(/^\/api\/admin\/payment\/products\/(\d+)$/)) && req.method === "DELETE") {
      misc.P.deleteProduct.run(Number(m[1]));
      audit.writeAudit(admin(), "payment.product.delete", { targetType: "product", targetId: m[1], ip });
      return send(res, 200, { ok: true }), true;
    }

    if (p === "/api/admin/payment/orders" && req.method === "GET") {
      const rows = misc.P.allOrders.all(500).map((r) => ({
        ...misc.orderView(r),
        username: q.userById.get(r.user_id)?.username ?? null,
      }));
      return send(res, 200, { orders: rows, stats: misc.P.orderStats.get() }), true;
    }

    if ((m = p.match(/^\/api\/admin\/payment\/orders\/(\d+)\/mark-paid$/)) && req.method === "POST") {
      const { trade_no } = await readJson(req);
      const o = misc.P.orderById.get(Number(m[1]));
      if (!o) throw new HttpError(404, "订单不存在");
      const r = misc.markPaid(o.order_no, trade_no || `MANUAL${Date.now()}`);
      if (!r.ok) throw new HttpError(400, r.error);
      audit.writeAudit(admin(), "payment.order.mark_paid", { targetType: "order", targetId: m[1], detail: o.order_no, ip });
      return send(res, 200, { message: "已标记支付并到账", order: misc.orderView(r.order) }), true;
    }

    if (p === "/api/admin/payment/stats" && req.method === "GET") {
      const s = misc.P.orderStats.get();
      return send(res, 200, {
        orders: s.orders, paid: s.paid,
        paidYuan: s.paid_yuan / 100, paidMinutes: s.paid_minutes,
      }), true;
    }

    /* ================================ admin settings 细化 */
    if (p === "/api/admin/settings/general" && req.method === "POST") {
      const body = await readJson(req);
      for (const k of ["web_name", "signup_minutes", "max_running_per_user", "announcement_marquee"]) {
        if (body[k] !== undefined) setSetting(k, String(body[k]));
      }
      audit.writeAudit(admin(), "settings.general", { detail: JSON.stringify(body), ip });
      return send(res, 200, { ok: true }), true;
    }

    if (p === "/api/admin/settings/payment" && req.method === "POST") {
      const body = await readJson(req);
      setSetting("pay_enabled", body.enabled ? "1" : "0");
      setSetting("pay_gateway", String(body.gateway || "https://pay.example.com"));
      audit.writeAudit(admin(), "settings.payment", { detail: JSON.stringify(body), ip });
      return send(res, 200, { ok: true }), true;
    }

    if (p === "/api/admin/settings/transfer" && req.method === "POST") {
      const body = await readJson(req);
      setSetting("transfer_enabled", body.enabled ? "1" : "0");
      setSetting("transfer_fee_minutes", String(num(body.feeMinutes, 0)));
      audit.writeAudit(admin(), "settings.transfer", { detail: JSON.stringify(body), ip });
      return send(res, 200, { ok: true }), true;
    }

    if (p === "/api/admin/settings/manual_redeem" && req.method === "POST") {
      const body = await readJson(req);
      setSetting("manual_redeem_enabled", body.enabled ? "1" : "0");
      setSetting("manual_redeem_contact", String(body.contact || ""));
      audit.writeAudit(admin(), "settings.manual_redeem", { detail: JSON.stringify(body), ip });
      return send(res, 200, { ok: true }), true;
    }

    return false;
  },
};
