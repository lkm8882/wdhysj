"use strict";
/**
 * 第二批表结构：把参考站 165 个 API 背后的数据模型补齐。
 * 板块：billing（代币/分钟计费）、redeem（兑换码）、payment（支付）、
 *       invitation（邀请）、announcements（公告）、audit（审计）、
 *       market（花市）、proxy_pool（代理池）、workers（worker 监管）、
 *       transfer（分钟转账码）。
 * 与 db.js 同库（node:sqlite），幂等可重复执行。
 */
const { db } = require("./db");

db.exec(`
/* ------------------------------------------------ billing：访问代币 */
CREATE TABLE IF NOT EXISTS billing_tokens (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id          INTEGER REFERENCES users(id) ON DELETE SET NULL,
  name             TEXT NOT NULL,
  token            TEXT NOT NULL UNIQUE,
  balance_minutes  INTEGER NOT NULL DEFAULT 0,
  total_recharged  INTEGER NOT NULL DEFAULT 0,
  billing_type     TEXT NOT NULL DEFAULT 'prepaid',   -- prepaid 预扣 / postpaid 后付
  is_enabled       INTEGER NOT NULL DEFAULT 1,
  invite_enabled   INTEGER NOT NULL DEFAULT 1,
  cloudview_enabled INTEGER NOT NULL DEFAULT 0,
  note             TEXT,
  created_by       INTEGER,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS billing_transactions (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  token_id      INTEGER REFERENCES billing_tokens(id) ON DELETE SET NULL,
  user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type          TEXT NOT NULL,          -- recharge/adjust/consume/refund/redeem/transfer_in/transfer_out/signup
  delta_minutes INTEGER NOT NULL,
  balance_after INTEGER NOT NULL,
  reason        TEXT NOT NULL DEFAULT '',
  operator_id   INTEGER,
  run_id        INTEGER,
  created_at    INTEGER NOT NULL
);

/* ------------------------------------------------ redeem：兑换码 */
CREATE TABLE IF NOT EXISTS redeem_codes (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  code       TEXT NOT NULL UNIQUE,
  minutes    INTEGER NOT NULL,
  batch      TEXT NOT NULL DEFAULT '',
  note       TEXT,
  status     TEXT NOT NULL DEFAULT 'unused',   -- unused/used/disabled
  created_by INTEGER,
  used_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  used_at    INTEGER,
  created_at INTEGER NOT NULL
);

/* ------------------------------------------------ payment：支付 */
CREATE TABLE IF NOT EXISTS payment_products (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  price_yuan  INTEGER NOT NULL,               -- 分为单位，避免浮点
  minutes     INTEGER NOT NULL,
  bonus_minutes INTEGER NOT NULL DEFAULT 0,
  type        TEXT NOT NULL DEFAULT 'minutes', -- minutes/vip
  is_enabled  INTEGER NOT NULL DEFAULT 1,
  sort        INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS payment_orders (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  order_no    TEXT NOT NULL UNIQUE,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  product_id  INTEGER REFERENCES payment_products(id) ON DELETE SET NULL,
  product_name TEXT NOT NULL DEFAULT '',
  amount_yuan INTEGER NOT NULL,
  minutes     INTEGER NOT NULL,
  status      TEXT NOT NULL DEFAULT 'pending', -- pending/paid/cancelled/expired
  channel     TEXT NOT NULL DEFAULT 'alipay',
  pay_url     TEXT,
  trade_no    TEXT,
  remark      TEXT,
  paid_at     INTEGER,
  expired_at  INTEGER,
  created_at  INTEGER NOT NULL
);

/* ------------------------------------------------ invitation：邀请 */
CREATE TABLE IF NOT EXISTS invitations (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  code              TEXT NOT NULL UNIQUE,
  owner_user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name              TEXT NOT NULL DEFAULT '',
  commission_minutes INTEGER NOT NULL DEFAULT 0,  -- 每邀请 1 人奖励分钟
  invitee_minutes    INTEGER NOT NULL DEFAULT 0,  -- 被邀请人注册奖励分钟
  total_invited     INTEGER NOT NULL DEFAULT 0,
  is_enabled        INTEGER NOT NULL DEFAULT 1,
  created_at        INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS invite_records (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  invitation_id INTEGER NOT NULL REFERENCES invitations(id) ON DELETE CASCADE,
  invitee_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reward_minutes INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL
);

/* ------------------------------------------------ announcements：公告 */
CREATE TABLE IF NOT EXISTS announcements (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  title      TEXT NOT NULL,
  content    TEXT NOT NULL DEFAULT '',
  type       TEXT NOT NULL DEFAULT 'info',   -- info/update/maintenance
  is_pinned  INTEGER NOT NULL DEFAULT 0,
  is_enabled INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER,
  created_at INTEGER NOT NULL
);

/* ------------------------------------------------ audit：审计日志 */
CREATE TABLE IF NOT EXISTS audit_logs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     INTEGER,
  action      TEXT NOT NULL,
  target_type TEXT NOT NULL DEFAULT '',
  target_id   TEXT NOT NULL DEFAULT '',
  detail      TEXT NOT NULL DEFAULT '',
  ip          TEXT NOT NULL DEFAULT '',
  created_at  INTEGER NOT NULL
);

/* ------------------------------------------------ market：花市 */
CREATE TABLE IF NOT EXISTS market_flowers (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  flower_id  INTEGER NOT NULL UNIQUE,     -- 游戏内花 id（23000+）
  name       TEXT NOT NULL,
  rarity     INTEGER NOT NULL DEFAULT 0,
  base_price INTEGER NOT NULL DEFAULT 0,  -- 基准价（花坊币）
  is_enabled INTEGER NOT NULL DEFAULT 1,
  note       TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS market_sell_entries (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  seller_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  account_id   INTEGER REFERENCES accounts(id) ON DELETE SET NULL,
  flower_id    INTEGER NOT NULL,
  qty          INTEGER NOT NULL,
  remain_qty   INTEGER NOT NULL,
  unit_price   INTEGER NOT NULL,
  status       TEXT NOT NULL DEFAULT 'open',  -- open/closed/sold_out
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS market_orders (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  order_no    TEXT NOT NULL UNIQUE,
  buyer_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  seller_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  entry_id    INTEGER REFERENCES market_sell_entries(id) ON DELETE SET NULL,
  flower_id   INTEGER NOT NULL,
  qty         INTEGER NOT NULL,
  unit_price  INTEGER NOT NULL,
  total_price INTEGER NOT NULL,
  fee         INTEGER NOT NULL DEFAULT 0,
  status      TEXT NOT NULL DEFAULT 'pending', -- pending/paid/delivered/cancelled/refunded
  created_at  INTEGER NOT NULL,
  paid_at     INTEGER,
  delivered_at INTEGER
);

/* ------------------------------------------------ transfer：分钟转账码 */
CREATE TABLE IF NOT EXISTS transfer_codes (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  code       TEXT NOT NULL UNIQUE,
  from_user  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  minutes    INTEGER NOT NULL,
  status     TEXT NOT NULL DEFAULT 'unused',   -- unused/used/expired
  used_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  used_at    INTEGER,
  expired_at INTEGER NOT NULL
);

/* ------------------------------------------------ proxy_pool：代理池 */
CREATE TABLE IF NOT EXISTS proxy_pool (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  type       TEXT NOT NULL DEFAULT 'http',   -- http/socks5
  host       TEXT NOT NULL,
  port       INTEGER NOT NULL,
  username   TEXT NOT NULL DEFAULT '',
  password   TEXT NOT NULL DEFAULT '',
  region     TEXT NOT NULL DEFAULT '',
  status     TEXT NOT NULL DEFAULT 'idle',   -- idle/in_use/dead
  fail_count INTEGER NOT NULL DEFAULT 0,
  use_count  INTEGER NOT NULL DEFAULT 0,
  account_id INTEGER REFERENCES accounts(id) ON DELETE SET NULL,
  note       TEXT,
  created_at INTEGER NOT NULL
);

/* ------------------------------------------------ workers：worker 监管 */
CREATE TABLE IF NOT EXISTS workers (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  server         TEXT NOT NULL DEFAULT 'local',
  worker_key     TEXT NOT NULL,
  account_id     INTEGER REFERENCES accounts(id) ON DELETE SET NULL,
  user_id        INTEGER REFERENCES users(id) ON DELETE SET NULL,
  pid            INTEGER,
  status         TEXT NOT NULL DEFAULT 'idle',  -- idle/running/exited/error
  last_heartbeat INTEGER,
  started_at     INTEGER,
  note           TEXT,
  UNIQUE(server, worker_key)
);

/* ------------------------------------------------ 游戏兑换码（游戏内 redeem.useCode） */
/* 与 billing 的 redeem_codes 不同：这里是游戏里的兑换码（码本身给游戏内奖励），
 * 不是用来充值分钟的。数据源直接取上游面板的 /api/accounts/:id/redeem-codes。 */
CREATE TABLE IF NOT EXISTS game_redeem_codes (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  code              TEXT NOT NULL UNIQUE,
  source_id         INTEGER,              -- 上游 redeem_codes.id
  source_created_at TEXT,                 -- 上游 created_at
  synced_at         INTEGER NOT NULL
);

/* 每个账号对每个码的尝试结果（attempt_status 语义与上游一致） */
CREATE TABLE IF NOT EXISTS game_redeem_attempts (
  account_id   INTEGER NOT NULL,
  code         TEXT NOT NULL,
  status       TEXT NOT NULL,             -- success / already_used / failed
  message      TEXT,
  attempted_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, code)
);

CREATE INDEX IF NOT EXISTS idx_btx_token   ON billing_transactions(token_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_btx_user    ON billing_transactions(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_pay_user    ON payment_orders(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_pay_status  ON payment_orders(status, created_at);
CREATE INDEX IF NOT EXISTS idx_mkt_entries ON market_sell_entries(status, flower_id);
CREATE INDEX IF NOT EXISTS idx_mkt_orders  ON market_orders(buyer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit       ON audit_logs(created_at DESC);
`);

/* ------------------------------------------------ 增量迁移（幂等） */
/* SQLite 的 ADD COLUMN 没有 IF NOT EXISTS，先查表结构再决定加不加。 */
function hasColumn(table, col) {
  try {
    return db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col);
  } catch {
    return false;
  }
}

/* fail_count：某个码在本账号连续失败次数。
 * 没有这一列时，一个对该账号永久无效的码（服务端回 333/335）会每轮都重试一次，
 * 每轮白撞一次服务端、白记一条日志，永远不会自己停。 */
if (!hasColumn("game_redeem_attempts", "fail_count")) {
  db.exec("ALTER TABLE game_redeem_attempts ADD COLUMN fail_count INTEGER NOT NULL DEFAULT 0");
}

/* kind/source/expires_at：兑换码按有效期分类（long 长期 / weekly 周码 /
 * hourly 直播小时码 / unknown 未知），过期码不再试（见 redeemcodes.js）。 */
for (const [col, ddl] of [
  ["kind", "ALTER TABLE game_redeem_codes ADD COLUMN kind TEXT"],
  ["source", "ALTER TABLE game_redeem_codes ADD COLUMN source TEXT"],
  ["expires_at", "ALTER TABLE game_redeem_codes ADD COLUMN expires_at INTEGER"],
]) {
  if (!hasColumn("game_redeem_codes", col)) db.exec(ddl);
}

module.exports = {};
