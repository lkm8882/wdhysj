"use strict";
/** 审计日志：admin 侧所有写操作过一遍 writeAudit */
const { db, now } = require("./db");

const S = {
  insert: db.prepare(
    "INSERT INTO audit_logs(user_id, action, target_type, target_id, detail, ip, created_at) VALUES(?, ?, ?, ?, ?, ?, ?)"
  ),
  list: db.prepare("SELECT * FROM audit_logs ORDER BY id DESC LIMIT ?"),
  listPage: db.prepare("SELECT * FROM audit_logs ORDER BY id DESC LIMIT ? OFFSET ?"),
  byUser: db.prepare("SELECT * FROM audit_logs WHERE user_id = ? ORDER BY id DESC LIMIT ?"),
  count: db.prepare("SELECT COUNT(*) AS c FROM audit_logs"),
};

function writeAudit(user, action, { targetType = "", targetId = "", detail = "", ip = "" } = {}) {
  const id = Number(S.insert.run(
    user?.id ?? null, String(action),
    String(targetType), String(targetId),
    typeof detail === "string" ? detail : JSON.stringify(detail),
    String(ip || ""), now()
  ).lastInsertRowid);
  return id;
}

const row = (r) => ({
  id: r.id,
  userId: r.user_id,
  action: r.action,
  targetType: r.target_type,
  targetId: r.target_id,
  detail: r.detail,
  ip: r.ip,
  createdAt: r.created_at,
});

module.exports = { S, writeAudit, row };
