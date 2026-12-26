"use strict";
/**
 * 第二批 API 路由 — admin 侧：invitation、announcements、audit-logs、settings 细化。
 * 计费系统已去除（开源自托管）：无代币、无充值码、无支付。
 */
const audit = require("./audit");
const misc = require("./misc");
const { setSetting } = require("./db");

const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);

module.exports = {
  async handle(req, res, url, p, ctx) {
    const { requireAdmin, send, readJson, HttpError } = ctx;
    const ip = (req.socket?.remoteAddress || "").replace("::ffff:", "");
    // 惰性鉴权：只有命中 admin 路由才校验，避免误伤公开路由
    let _admin = null;
    const admin = () => (_admin ??= requireAdmin(req));
    let m = null;

    /* ================================ admin 邀请设置 */
    if (p === "/api/admin/settings/invitation" && req.method === "POST") {
      const body = await readJson(req);
      setSetting("invite_enabled", body.enabled ? "1" : "0");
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

    /* ================================ admin settings 细化 */
    if (p === "/api/admin/settings/general" && req.method === "POST") {
      const body = await readJson(req);
      for (const k of ["web_name", "max_running_per_user", "announcement_marquee"]) {
        if (body[k] !== undefined) setSetting(k, String(body[k]));
      }
      audit.writeAudit(admin(), "settings.general", { detail: JSON.stringify(body), ip });
      return send(res, 200, { ok: true }), true;
    }




    return false;
  },
};
