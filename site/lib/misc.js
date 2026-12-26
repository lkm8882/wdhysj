"use strict";
/**
 * 周边板块公共逻辑：公告、邀请、花市。计费/支付已去除（开源自托管）。
 * 每个子系统的表都在 schema2.js；这里只放 server 路由直接调用的函数。
 */
const crypto = require("node:crypto");
const { db, now, getSetting } = require("./db");
require("./schema2");

const rand = (n) => crypto.randomBytes(Math.ceil(n / 2)).toString("hex").slice(0, n);

/* ---------------------------------------------------------------- 公告 */

const A = {
  insert: db.prepare(
    "INSERT INTO announcements(title, content, type, is_pinned, is_enabled, created_by, created_at) VALUES(?, ?, ?, ?, ?, ?, ?)"
  ),
  byId: db.prepare("SELECT * FROM announcements WHERE id = ?"),
  enabled: db.prepare("SELECT * FROM announcements WHERE is_enabled = 1 ORDER BY is_pinned DESC, id DESC LIMIT ?"),
  all: db.prepare("SELECT * FROM announcements ORDER BY id DESC LIMIT ?"),
  update: db.prepare("UPDATE announcements SET title = ?, content = ?, type = ?, is_pinned = ?, is_enabled = ? WHERE id = ?"),
  remove: db.prepare("DELETE FROM announcements WHERE id = ?"),
};

const annView = (r) => ({
  id: r.id, title: r.title, content: r.content, type: r.type,
  isPinned: !!r.is_pinned, isEnabled: !!r.is_enabled, createdAt: r.created_at,
});

function createAnnouncement({ title, content = "", type = "info", isPinned = false, createdBy = null }) {
  const id = Number(A.insert.run(String(title || "无标题"), String(content || ""), String(type || "info"),
    isPinned ? 1 : 0, 1, createdBy, now()).lastInsertRowid);
  return A.byId.get(id);
}

function listAnnouncements(limit = 50, onlyEnabled = false) {
  return (onlyEnabled ? A.enabled : A.all).all(limit).map(annView);
}

/* ---------------------------------------------------------------- 邀请 */

const I = {
  insert: db.prepare(
    `INSERT INTO invitations(code, owner_user_id, name, commission_minutes, invitee_minutes, total_invited, is_enabled, created_at)
     VALUES(?, ?, ?, ?, ?, 0, 1, ?)`
  ),
  byId: db.prepare("SELECT * FROM invitations WHERE id = ?"),
  byCode: db.prepare("SELECT * FROM invitations WHERE code = ?"),
  ofOwner: db.prepare("SELECT * FROM invitations WHERE owner_user_id = ? ORDER BY id DESC"),
  all: db.prepare("SELECT * FROM invitations ORDER BY id DESC LIMIT ?"),
  update: db.prepare("UPDATE invitations SET name = ?, commission_minutes = ?, invitee_minutes = ?, is_enabled = ? WHERE id = ?"),
  incInvited: db.prepare("UPDATE invitations SET total_invited = total_invited + 1 WHERE id = ?"),
  remove: db.prepare("DELETE FROM invitations WHERE id = ?"),
  insertRecord: db.prepare(
    "INSERT INTO invite_records(invitation_id, invitee_id, reward_minutes, created_at) VALUES(?, ?, ?, ?)"
  ),
  recordsOf: db.prepare("SELECT * FROM invite_records WHERE invitation_id = ? ORDER BY id DESC LIMIT ?"),
};

function createInvitation(user, { name = "" } = {}) {
  const code = rand(8).toUpperCase();
  // commission/invitee 分钟列为旧库兼容保留，恒写 0（计费已去除，无邀请奖励）
  const id = Number(I.insert.run(code, user.id, String(name || ""), 0, 0, now()).lastInsertRowid);
  return I.byId.get(id);
}

const invView = (r) => ({
  id: r.id, code: r.code, ownerUserId: r.owner_user_id, name: r.name,
  totalInvited: r.total_invited, isEnabled: !!r.is_enabled, createdAt: r.created_at,
});

function invitationsOf(user) {
  return I.ofOwner.all(user.id).map((r) => ({
    ...invView(r),
    records: I.recordsOf.all(r.id, 50).map((x) => ({
      id: x.id, inviteeId: x.invitee_id, createdAt: x.created_at,
    })),
  }));
}

/** 注册时被邀请：只计数留痕，无分钟奖励（计费已去除） */
function applyInvite(code, invitee) {
  const inv = I.byCode.get(String(code || "").trim().toUpperCase());
  if (!inv || !inv.is_enabled || inv.owner_user_id === invitee.id) return 0;
  I.incInvited.run(inv.id);
  I.insertRecord.run(inv.id, invitee.id, 0, now());
  return 0;
}

/* ---------------------------------------------------------------- 花市 */

const M = {
  insertFlower: db.prepare(
    "INSERT INTO market_flowers(flower_id, name, rarity, base_price, is_enabled, note, created_at) VALUES(?, ?, ?, ?, 1, ?, ?)"
  ),
  flowers: db.prepare("SELECT * FROM market_flowers WHERE is_enabled = 1 ORDER BY flower_id"),
  flowerById: db.prepare("SELECT * FROM market_flowers WHERE id = ?"),
  flowerByGameId: db.prepare("SELECT * FROM market_flowers WHERE flower_id = ?"),
  updateFlower: db.prepare("UPDATE market_flowers SET name = ?, rarity = ?, base_price = ?, is_enabled = ?, note = ? WHERE id = ?"),
  deleteFlower: db.prepare("DELETE FROM market_flowers WHERE id = ?"),

  insertEntry: db.prepare(
    "INSERT INTO market_sell_entries(seller_id, account_id, flower_id, qty, remain_qty, unit_price, status, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?, 'open', ?, ?)"
  ),
  entryById: db.prepare("SELECT * FROM market_sell_entries WHERE id = ?"),
  openEntries: db.prepare("SELECT * FROM market_sell_entries WHERE status = 'open' AND remain_qty > 0 ORDER BY updated_at DESC LIMIT ?"),
  entriesOfSeller: db.prepare("SELECT * FROM market_sell_entries WHERE seller_id = ? ORDER BY id DESC LIMIT ?"),
  allEntries: db.prepare("SELECT * FROM market_sell_entries ORDER BY id DESC LIMIT ?"),
  decRemain: db.prepare("UPDATE market_sell_entries SET remain_qty = remain_qty - ?, status = CASE WHEN remain_qty - ? <= 0 THEN 'sold_out' ELSE status END, updated_at = ? WHERE id = ?"),
  closeEntry: db.prepare("UPDATE market_sell_entries SET status = 'closed', updated_at = ? WHERE id = ?"),

  insertOrder: db.prepare(
    `INSERT INTO market_orders(order_no, buyer_id, seller_id, entry_id, flower_id, qty, unit_price, total_price, fee, status, created_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`
  ),
  orderByNo: db.prepare("SELECT * FROM market_orders WHERE order_no = ?"),
  orderById: db.prepare("SELECT * FROM market_orders WHERE id = ?"),
  ordersOfBuyer: db.prepare("SELECT * FROM market_orders WHERE buyer_id = ? ORDER BY id DESC LIMIT ?"),
  ordersOfSeller: db.prepare("SELECT * FROM market_orders WHERE seller_id = ? ORDER BY id DESC LIMIT ?"),
  allOrders: db.prepare("SELECT * FROM market_orders ORDER BY id DESC LIMIT ?"),
  payOrder: db.prepare("UPDATE market_orders SET status = 'paid', paid_at = ? WHERE id = ?"),
  deliverOrder: db.prepare("UPDATE market_orders SET status = 'delivered', delivered_at = ? WHERE id = ?"),
  cancelOrder: db.prepare("UPDATE market_orders SET status = 'cancelled' WHERE id = ?"),
  failOrder: db.prepare("UPDATE market_orders SET status = 'refunded' WHERE id = ?"),
  marketStats: db.prepare(`
    SELECT
      (SELECT COUNT(*) FROM market_sell_entries WHERE status = 'open')     AS open_entries,
      (SELECT COUNT(*) FROM market_orders)                                  AS orders,
      (SELECT COUNT(*) FROM market_orders WHERE status = 'delivered')        AS delivered,
      (SELECT COALESCE(SUM(total_price), 0) FROM market_orders WHERE status = 'delivered') AS gmv,
      (SELECT COUNT(*) FROM market_flowers)                                  AS flowers
  `),
};

const flowerView = (r) => ({
  id: r.id, flowerId: r.flower_id, name: r.name, rarity: r.rarity,
  basePrice: r.base_price, isEnabled: !!r.is_enabled, note: r.note,
});

const entryView = (r) => ({
  id: r.id, sellerId: r.seller_id, accountId: r.account_id, flowerId: r.flower_id,
  qty: r.qty, remainQty: r.remain_qty, unitPrice: r.unit_price, status: r.status,
  createdAt: r.created_at, updatedAt: r.updated_at,
});

const mktOrderView = (r) => ({
  id: r.id, orderNo: r.order_no, buyerId: r.buyer_id, sellerId: r.seller_id, entryId: r.entry_id,
  flowerId: r.flower_id, qty: r.qty, unitPrice: r.unit_price, totalPrice: r.total_price,
  fee: r.fee, status: r.status, createdAt: r.created_at, paidAt: r.paid_at, deliveredAt: r.delivered_at,
});

/** 挂牌卖花；unitPrice 为花坊币单价 */
function sell(user, { accountId = null, flowerId, qty, unitPrice }) {
  const fid = Number(flowerId);
  const qtyN = Math.max(1, Number(qty) || 0);
  const price = Math.max(1, Number(unitPrice) || 0);
  if (!M.flowerByGameId.get(fid)) return { ok: false, error: "花种未在市场登记" };
  const t = now();
  const id = Number(M.insertEntry.run(user.id, accountId, fid, qtyN, qtyN, price, t, t).lastInsertRowid);
  return { ok: true, entry: entryView(M.entryById.get(id)) };
}

/** 下单购买：扣买方花坊币（挂机产出 flower_shop_coin，简化用 users.minutes 记账不适用，这里走内部账） */
function buy(buyer, entryId, qty) {
  const e = M.entryById.get(entryId);
  if (!e || e.status !== "open" || e.remain_qty <= 0) return { ok: false, error: "挂牌不存在或已售罄" };
  if (e.seller_id === buyer.id) return { ok: false, error: "不能购买自己的挂牌" };
  const qtyN = Math.min(Math.max(1, Number(qty) || 1), e.remain_qty);
  const total = qtyN * e.unit_price;
  const feeRate = Number(getSetting("market_fee_rate", "5")) / 100;
  const fee = Math.round(total * feeRate);
  const orderNo = `MKT${Date.now()}${rand(6).toUpperCase()}`;
  const id = Number(M.insertOrder.run(orderNo, buyer.id, e.seller_id, e.id, e.flower_id, qtyN, e.unit_price, total, fee, now()).lastInsertRowid);
  return { ok: true, order: mktOrderView(M.orderById.get(id)) };
}

module.exports = {
  A, annView, createAnnouncement, listAnnouncements,
  I, invView, createInvitation, invitationsOf, applyInvite,
  M, flowerView, entryView, mktOrderView, sell, buy,
};
