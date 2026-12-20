"use strict";
/**
 * billing 体系：访问代币（billing_tokens）+ 分钟余额 + 流水。
 * 参考站计费模型：token 持 balance_minutes，挂机按分钟扣，管理员充值/调整，
 * 用户可用兑换码、转账码、支付订单充值。所有余额变动必须过 txn() 落流水。
 */
const crypto = require("node:crypto");
const { db, q, now } = require("./db");
require("./schema2");

const rand = (n) => crypto.randomBytes(Math.ceil(n / 2)).toString("hex").slice(0, n);
const genToken = () => `pt_${rand(24)}`;
const genCode = (prefix) => `${prefix}${rand(10).toUpperCase()}`;

const S = {
  tokenById: db.prepare("SELECT * FROM billing_tokens WHERE id = ?"),
  tokenByKey: db.prepare("SELECT * FROM billing_tokens WHERE token = ?"),
  tokensOfUser: db.prepare("SELECT * FROM billing_tokens WHERE user_id = ? ORDER BY id DESC"),
  allTokens: db.prepare("SELECT * FROM billing_tokens ORDER BY id DESC LIMIT ?"),
  insertToken: db.prepare(
    `INSERT INTO billing_tokens(user_id, name, token, balance_minutes, total_recharged, billing_type,
       is_enabled, invite_enabled, cloudview_enabled, note, created_by, created_at, updated_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ),
  updateToken: db.prepare(
    `UPDATE billing_tokens SET name = ?, balance_minutes = ?, billing_type = ?, is_enabled = ?,
       invite_enabled = ?, cloudview_enabled = ?, note = ?, user_id = ?, updated_at = ? WHERE id = ?`
  ),
  addBalance: db.prepare("UPDATE billing_tokens SET balance_minutes = balance_minutes + ?, updated_at = ? WHERE id = ?"),
  addRecharged: db.prepare("UPDATE billing_tokens SET total_recharged = total_recharged + ? WHERE id = ?"),
  deleteToken: db.prepare("DELETE FROM billing_tokens WHERE id = ?"),

  insertTxn: db.prepare(
    `INSERT INTO billing_transactions(token_id, user_id, type, delta_minutes, balance_after, reason, operator_id, run_id, created_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ),
  txnOfToken: db.prepare("SELECT * FROM billing_transactions WHERE token_id = ? ORDER BY id DESC LIMIT ?"),
  txnOfUser: db.prepare("SELECT * FROM billing_transactions WHERE user_id = ? ORDER BY id DESC LIMIT ?"),
  allTxn: db.prepare("SELECT * FROM billing_transactions ORDER BY id DESC LIMIT ?"),
  countTxn: db.prepare("SELECT COUNT(*) AS c FROM billing_transactions"),
  txnById: db.prepare("SELECT * FROM billing_transactions WHERE id = ?"),

  insertRedeem: db.prepare(
    "INSERT INTO redeem_codes(code, minutes, batch, note, status, created_by, created_at) VALUES(?, ?, ?, ?, 'unused', ?, ?)"
  ),
  redeemByCode: db.prepare("SELECT * FROM redeem_codes WHERE code = ?"),
  redeemById: db.prepare("SELECT * FROM redeem_codes WHERE id = ?"),
  allRedeem: db.prepare("SELECT * FROM redeem_codes ORDER BY id DESC LIMIT ?"),
  countRedeem: db.prepare("SELECT COUNT(*) AS c FROM redeem_codes"),
  countRedeemByStatus: db.prepare("SELECT status, COUNT(*) AS c FROM redeem_codes GROUP BY status"),
  updateRedeem: db.prepare("UPDATE redeem_codes SET minutes = ?, note = ?, status = ? WHERE id = ?"),
  deleteRedeem: db.prepare("DELETE FROM redeem_codes WHERE id = ?"),
  useRedeem: db.prepare("UPDATE redeem_codes SET status = 'used', used_by = ?, used_at = ? WHERE id = ?"),

  insertTransfer: db.prepare(
    "INSERT INTO transfer_codes(code, from_user, minutes, status, created_at, expired_at) VALUES(?, ?, ?, 'unused', ?, ?)"
  ),
  transferByCode: db.prepare("SELECT * FROM transfer_codes WHERE code = ?"),
  transfersOfUser: db.prepare("SELECT * FROM transfer_codes WHERE from_user = ? ORDER BY id DESC LIMIT ?"),
  useTransfer: db.prepare("UPDATE transfer_codes SET status = 'used', used_by = ?, used_at = ? WHERE id = ?"),

  tokenStats: db.prepare(`
    SELECT
      (SELECT COUNT(*) FROM billing_tokens)                                   AS tokens,
      (SELECT COUNT(*) FROM billing_tokens WHERE is_enabled = 1)               AS active_tokens,
      (SELECT COALESCE(SUM(balance_minutes), 0) FROM billing_tokens)           AS total_minutes,
      (SELECT COALESCE(SUM(total_recharged), 0) FROM billing_tokens)           AS total_recharged
  `),
};

const view = (t) => ({
  id: t.id,
  userId: t.user_id,
  name: t.name,
  token: t.token,
  balanceMinutes: t.balance_minutes,
  totalRecharged: t.total_recharged,
  billingType: t.billing_type,
  isEnabled: !!t.is_enabled,
  inviteEnabled: !!t.invite_enabled,
  cloudviewEnabled: !!t.cloudview_enabled,
  note: t.note ?? null,
  createdAt: t.created_at,
  updatedAt: t.updated_at,
});

/* ------------------------------------------------------------ 代币 CRUD */

function createToken({ userId = null, name, balanceMinutes = 0, billingType = "prepaid", note = "", createdBy = null, inviteEnabled = true, cloudviewEnabled = false }) {
  const t = now();
  const id = Number(S.insertToken.run(
    userId, name || "未命名", genToken(), Math.max(0, Number(balanceMinutes) || 0),
    Math.max(0, Number(balanceMinutes) || 0), billingType || "prepaid", 1,
    inviteEnabled ? 1 : 0, cloudviewEnabled ? 1 : 0, note || null, createdBy, t, t
  ).lastInsertRowid);
  if (Number(balanceMinutes) > 0) {
    S.insertTxn.run(id, userId, "recharge", Number(balanceMinutes), Number(balanceMinutes), "创建代币初始余额", createdBy, null, t);
  }
  return S.tokenById.get(id);
}

function updateToken(id, patch, operatorId = null) {
  const t = S.tokenById.get(id);
  if (!t) return null;
  S.updateToken.run(
    patch.name ?? t.name,
    patch.balanceMinutes ?? t.balance_minutes,
    patch.billingType ?? t.billing_type,
    patch.isEnabled === undefined ? t.is_enabled : patch.isEnabled ? 1 : 0,
    patch.inviteEnabled === undefined ? t.invite_enabled : patch.inviteEnabled ? 1 : 0,
    patch.cloudviewEnabled === undefined ? t.cloudview_enabled : patch.cloudviewEnabled ? 1 : 0,
    patch.note ?? t.note,
    patch.userId === undefined ? t.user_id : patch.userId,
    now(), id
  );
  // 直接改余额属于调整，落流水
  if (patch.balanceMinutes !== undefined && Number(patch.balanceMinutes) !== t.balance_minutes) {
    S.insertTxn.run(id, t.user_id, "adjust", Number(patch.balanceMinutes) - t.balance_minutes,
      Number(patch.balanceMinutes), patch.reason || "管理员调整余额", operatorId, null, now());
  }
  return S.tokenById.get(id);
}

/**
 * 余额变动唯一入口：加/减分钟并落流水。
 * 返回交易行；余额不足返回 null（调用方决定是否抛错）。
 */
function txn({ tokenId, userId, type, delta, reason = "", operatorId = null, runId = null }) {
  const t = S.tokenById.get(tokenId);
  if (!t) return null;
  const after = t.balance_minutes + Number(delta);
  if (after < 0) return null;
  const ts = now();
  S.addBalance.run(Number(delta), ts, tokenId);
  if (type === "recharge" || type === "redeem" || type === "transfer_in") {
    S.addRecharged.run(Math.max(0, Number(delta)), tokenId);
  }
  const id = Number(S.insertTxn.run(tokenId, t.user_id ?? userId, type, Number(delta), after, reason, operatorId, runId, ts).lastInsertRowid);
  return S.txnById.get(id);
}

const recharge = (tokenId, minutes, reason, operatorId) =>
  txn({ tokenId, type: "recharge", delta: minutes, reason: reason || "管理员充值", operatorId });

const adjust = (tokenId, minutes, reason, operatorId) =>
  txn({ tokenId, type: "adjust", delta: minutes, reason: reason || "管理员调整", operatorId });

/* 挂机扣费：优先扣账号所属用户的默认代币，无代币退回 users.minutes 旧模型 */
function consumeForUser(userId, minutes, runId, reason = "挂机扣费") {
  const tokens = S.tokensOfUser.all(userId).filter((t) => t.is_enabled && t.balance_minutes > 0);
  const t = tokens[0];
  if (t) return txn({ tokenId: t.id, userId, type: "consume", delta: -Math.abs(minutes), reason, runId });
  q.addMinutes.run(-Math.abs(minutes), userId);
  q.insertLedger.run(userId, -Math.abs(minutes), reason, runId ?? null, now());
  return null;
}

/* ------------------------------------------------------------ 兑换码 */

function createRedeemCodes({ minutes, count = 1, batch = "", note = "", createdBy = null }) {
  const out = [];
  const n = Math.min(200, Math.max(1, Number(count) || 1));
  for (let i = 0; i < n; i++) {
    const id = Number(S.insertRedeem.run(genCode("CD"), Math.max(1, Number(minutes) || 1), batch || "", note || null, createdBy, now()).lastInsertRowid);
    out.push(S.redeemById.get(id));
  }
  return out;
}

/** 用户兑换：返回 { ok, minutes } 或 { ok:false, error } */
function redeemCode(user, code) {
  const c = String(code || "").trim().toUpperCase();
  if (!c) return { ok: false, error: "兑换码不能为空" };
  const row = S.redeemByCode.get(c);
  if (!row) return { ok: false, error: "兑换码不存在" };
  if (row.status === "used") return { ok: false, error: "兑换码已被使用" };
  if (row.status === "disabled") return { ok: false, error: "兑换码已禁用" };
  S.useRedeem.run(user.id, now(), row.id);
  // 充值优先给用户自己的代币；没有代币就建一个默认代币
  let token = S.tokensOfUser.all(user.id).find((t) => t.is_enabled);
  if (!token) token = createToken({ userId: user.id, name: "默认代币", balanceMinutes: 0, createdBy: user.id });
  txn({ tokenId: token.id, userId: user.id, type: "redeem", delta: row.minutes, reason: `兑换码 ${row.code}` });
  return { ok: true, minutes: row.minutes, tokenId: token.id };
}

/* ------------------------------------------------------------ 转账码 */

function createTransferCode(user, minutes) {
  const m = Math.max(1, Number(minutes) || 0);
  const fee = Math.max(0, Number(require("./db").getSetting("transfer_fee_minutes", "0")) || 0);
  const total = m + fee;
  // 余额检查在路由层做（users.minutes 或代币），这里只发码
  const code = genCode("TF");
  const expired = Date.now() + 7 * 86400 * 1000;
  const id = Number(S.insertTransfer.run(code, user.id, m, now(), expired).lastInsertRowid);
  return S.transferByCode.get(code);
}

function useTransferCode(user, code) {
  const row = S.transferByCode.get(String(code || "").trim().toUpperCase());
  if (!row) return { ok: false, error: "转账码不存在" };
  if (row.status !== "unused") return { ok: false, error: "转账码已被使用或已过期" };
  if (row.from_user === user.id) return { ok: false, error: "不能使用自己的转账码" };
  if (row.expired_at < Date.now()) return { ok: false, error: "转账码已过期" };
  S.useTransfer.run(user.id, now(), row.id);
  let token = S.tokensOfUser.all(user.id).find((t) => t.is_enabled);
  if (!token) token = createToken({ userId: user.id, name: "默认代币", balanceMinutes: 0, createdBy: user.id });
  txn({ tokenId: token.id, userId: user.id, type: "transfer_in", delta: row.minutes, reason: `转账码 ${row.code}` });
  return { ok: true, minutes: row.minutes };
}

/* ------------------------------------------------------------ 查询 */

function userBalance(userId) {
  const tokens = S.tokensOfUser.all(userId);
  const u = q.userById.get(userId);
  return {
    minutes: u?.minutes ?? 0,
    tokens: tokens.map(view),
    totalTokenMinutes: tokens.reduce((s, t) => s + t.balance_minutes, 0),
  };
}

module.exports = {
  S, view, createToken, updateToken, txn, recharge, adjust, consumeForUser,
  createRedeemCodes, redeemCode, createTransferCode, useTransferCode,
  userBalance, genToken,
};
