"use strict";
/**
 * 数据层：node:sqlite 内置，零依赖。
 * 表结构就是挂机站的骨架：用户 → 余额 → 账号 → 运行记录 → 流水。
 */
const { DatabaseSync } = require("node:sqlite");
const path = require("node:path");
const fs = require("node:fs");

const DATA_DIR = path.join(__dirname, "..", "data");
fs.mkdirSync(DATA_DIR, { recursive: true });

// 库文件放在 data/db/ 子目录：WAL/SHM 与库同目录，独立一层便于整体搬迁与备份，
// 也避免和抓包/配置类 json 混在一起被外部工具（杀软、索引器）扫到而占用句柄。
const DB_DIR = path.join(DATA_DIR, "db");
fs.mkdirSync(DB_DIR, { recursive: true });
const DB_PATH = path.join(DB_DIR, "app.db");

// 旧位置 data/app.db 存在且新位置为空时，自动迁移一次（迁移后旧文件保留作备份）
const LEGACY_DB = path.join(DATA_DIR, "app.db");
if (!fs.existsSync(DB_PATH) && fs.existsSync(LEGACY_DB)) {
  fs.copyFileSync(LEGACY_DB, DB_PATH);
}

const db = new DatabaseSync(DB_PATH);

// 进程被强杀后 WAL 句柄可能短暂被外部进程占用，PRAGMA 会报 disk I/O error。
// 这种是瞬时锁，退避重试即可，不要因此让整个服务起不来。
function execWithRetry(sql, tries = 6) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try { db.exec(sql); return; }
    catch (e) {
      lastErr = e;
      if (!/disk I\/O error|locked|busy/i.test(String(e.message))) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
    }
  }
  throw lastErr;
}

execWithRetry("PRAGMA journal_mode = WAL");
db.exec("PRAGMA foreign_keys = ON");
// 性能：node:sqlite 是同步 API，查询慢 = 整个事件循环停摆（面板所有接口一起卡）。
// WAL + NORMAL 免去每次写日志都 fsync；大 page cache 让历史大日志的溢出页少走磁盘；
// busy_timeout 让并发写（计费/日志/统计）排队而不是直接抛 SQLITE_BUSY。
db.exec(`
PRAGMA busy_timeout = 5000;
PRAGMA synchronous = NORMAL;
PRAGMA cache_size = -16384;
PRAGMA temp_store = MEMORY;
PRAGMA mmap_size = 134217728;
PRAGMA wal_autocheckpoint = 512;
`);

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  username     TEXT NOT NULL UNIQUE,
  pass_hash    TEXT NOT NULL,
  role         TEXT NOT NULL DEFAULT 'user',
  minutes      INTEGER NOT NULL DEFAULT 0,
  is_active    INTEGER NOT NULL DEFAULT 1,
  created_at   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token      TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS accounts (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  label         TEXT NOT NULL,
  game_user     TEXT NOT NULL,
  game_pass     TEXT NOT NULL,
  channel       TEXT NOT NULL DEFAULT 'weichatapp',
  server_index  INTEGER,
  status        TEXT NOT NULL DEFAULT 'idle',
  last_error    TEXT,
  created_at    INTEGER NOT NULL,
  UNIQUE(user_id, game_user)
);

CREATE TABLE IF NOT EXISTS runs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id  INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status      TEXT NOT NULL DEFAULT 'queued',
  started_at  INTEGER,
  finished_at INTEGER,
  minutes_used INTEGER NOT NULL DEFAULT 0,
  error       TEXT,
  log         TEXT NOT NULL DEFAULT '',
  created_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ledger (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  delta      INTEGER NOT NULL,
  reason     TEXT NOT NULL,
  run_id     INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS config_templates (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  config     TEXT NOT NULL,
  is_public  INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS account_stats (
  account_id              INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  stat_date               TEXT NOT NULL,
  gld                     INTEGER NOT NULL DEFAULT 0,
  exp                     INTEGER NOT NULL DEFAULT 0,
  dmd                     INTEGER NOT NULL DEFAULT 0,
  speed_up_card           INTEGER NOT NULL DEFAULT 0,
  flower_shop_coin        INTEGER NOT NULL DEFAULT 0,
  flower_harvest_num      INTEGER NOT NULL DEFAULT 0,
  flower_art_sell_num     INTEGER NOT NULL DEFAULT 0,
  order_flower_finish_num INTEGER NOT NULL DEFAULT 0,
  order_palace_finish_num INTEGER NOT NULL DEFAULT 0,
  order_customer_finish_num INTEGER NOT NULL DEFAULT 0,
  order_satin_finish_num  INTEGER NOT NULL DEFAULT 0,
  satin                   INTEGER NOT NULL DEFAULT 0,
  order_decorate_finish_num INTEGER NOT NULL DEFAULT 0,
  wood                    INTEGER NOT NULL DEFAULT 0,
  last_synced_run_id      INTEGER,
  updated_at              INTEGER NOT NULL,
  PRIMARY KEY (account_id, stat_date)
);

CREATE INDEX IF NOT EXISTS idx_runs_user ON runs(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_runs_account ON runs(account_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ledger_user ON ledger(user_id, created_at DESC);
-- 列表/调度都按 id DESC 取最近几条：复合索引让它走 covering index，不再 temp b-tree 排序，
-- 也不用为了排序把带大日志的整行读出来。
CREATE INDEX IF NOT EXISTS idx_runs_user_id ON runs(user_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_runs_account_status ON runs(account_id, status, id DESC);
CREATE INDEX IF NOT EXISTS idx_runs_status_id ON runs(status, id DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

-- 运行日志尾巴（最后 ~800 字）单独存一张小表：列表页只要最后几行，
-- 但 runs.log 历史上能长到几千万字，substr(log,-800) 也要把整条溢出链读一遍
-- （实测 30 条列表 3.8~7.6s）。尾巴表让列表查询完全不碰 log 列。
CREATE TABLE IF NOT EXISTS run_log_tails (
  run_id INTEGER PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
  tail   TEXT NOT NULL DEFAULT ''
);
`);

/* 历史 run 的日志尾巴一次性回填（只读 log、只写小表，不重写 runs 整行）。
 * 之后 appendRunLog 增量维护。回填量 = 全部历史日志读一遍，约几百 ms，仅首次启动。 */
try {
  const tails = db.prepare("SELECT COUNT(*) AS c FROM run_log_tails").get().c;
  if (!tails) {
    db.exec(
      "INSERT OR IGNORE INTO run_log_tails(run_id, tail) SELECT id, substr(log, -800) FROM runs WHERE log <> ''"
    );
  }
} catch { /* 回填失败只是列表尾巴为空，不阻断启动 */ }

/* 幂等加列：账号级 token 缓存（gsToken/rpToken/uuid 等）与模块配置 */
{
  const cols = db.prepare("PRAGMA table_info(accounts)").all();
  if (!cols.some((c) => c.name === "token_bundle")) {
    db.exec("ALTER TABLE accounts ADD COLUMN token_bundle TEXT");
  }
  if (!cols.some((c) => c.name === "module_ids")) {
    db.exec("ALTER TABLE accounts ADD COLUMN module_ids TEXT");
  }
  if (!cols.some((c) => c.name === "opts")) {
    db.exec("ALTER TABLE accounts ADD COLUMN opts TEXT");
  }
  // 游戏内昵称（登录块 166 字段 4，形如 "s1234.示例昵称"）。经营统计接口要显示，
  // 挂机连上时顺手记一次，省得每次查都去登录取。
  if (!cols.some((c) => c.name === "game_nick")) {
    db.exec("ALTER TABLE accounts ADD COLUMN game_nick TEXT");
  }
  // 开机自启：1 = 服务重启后自动恢复挂机。
  // 没有这列时，进程重启只把残留的 running 标记成「服务重启，运行已中断」就完事，
  // 账号一直躺着不跑 —— 表现就是「地里花都熟了，没人收也没人种」。
  if (!cols.some((c) => c.name === "auto_start")) {
    db.exec("ALTER TABLE accounts ADD COLUMN auto_start INTEGER NOT NULL DEFAULT 0");
  }
}

const now = () => Date.now();

/* ------------------------------------------------------------- settings */

function getSetting(key, fallback = null) {
  const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(key);
  return row ? row.value : fallback;
}

function setSetting(key, value) {
  db.prepare(
    "INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  ).run(key, String(value));
}

/* ----------------------------------------------------------------- users */

// runs 的元数据列（不含 log 本体，见下方 run 查询注释）
const RUN_COLS =
  "id, account_id, user_id, status, started_at, finished_at, minutes_used, error, created_at";
// 单条 run 日志保留上限（字）：约 5000~8000 行，面板筛选/搜索足够；再长只会拖慢一切
const RUN_LOG_MAX_CHARS = 512 * 1024;

const q = {
  userByName: db.prepare("SELECT * FROM users WHERE username = ?"),
  userById: db.prepare("SELECT * FROM users WHERE id = ?"),
  insertUser: db.prepare(
    "INSERT INTO users(username, pass_hash, role, minutes, created_at) VALUES(?, ?, ?, ?, ?)"
  ),
  addMinutes: db.prepare("UPDATE users SET minutes = minutes + ? WHERE id = ?"),
  setMinutes: db.prepare("UPDATE users SET minutes = ? WHERE id = ?"),
  setPassword: db.prepare("UPDATE users SET pass_hash = ? WHERE id = ?"),
  setActive: db.prepare("UPDATE users SET is_active = ? WHERE id = ?"),
  listUsers: db.prepare("SELECT * FROM users ORDER BY id"),

  insertSession: db.prepare("INSERT INTO sessions(token, user_id, expires_at) VALUES(?, ?, ?)"),
  sessionByToken: db.prepare("SELECT * FROM sessions WHERE token = ?"),
  deleteSession: db.prepare("DELETE FROM sessions WHERE token = ?"),
  purgeSessions: db.prepare("DELETE FROM sessions WHERE expires_at < ?"),

  insertAccount: db.prepare(
    `INSERT INTO accounts(user_id, label, game_user, game_pass, channel, server_index, created_at)
     VALUES(?, ?, ?, ?, ?, ?, ?)`
  ),
  accountsOf: db.prepare("SELECT * FROM accounts WHERE user_id = ? ORDER BY id"),
  accountById: db.prepare("SELECT * FROM accounts WHERE id = ?"),
  allAccounts: db.prepare("SELECT * FROM accounts ORDER BY id"),
  // 调度器每 5s 扫一遍账号判重/自启，只要这几列；SELECT * 会把 opts(十几 KB)+票据一起拉出来
  allAccountsLite: db.prepare(
    "SELECT id, user_id, label, game_user, status, auto_start FROM accounts ORDER BY id"
  ),
  setAccountStatus: db.prepare("UPDATE accounts SET status = ?, last_error = ? WHERE id = ?"),
  setAccountNick: db.prepare("UPDATE accounts SET game_nick = ? WHERE id = ?"),
  setAccountServer: db.prepare("UPDATE accounts SET server_index = ? WHERE id = ?"),
  setAccountBundle: db.prepare("UPDATE accounts SET token_bundle = ? WHERE id = ?"),
  setAccountModules: db.prepare("UPDATE accounts SET module_ids = ? WHERE id = ?"),
  setAccountAutoStart: db.prepare("UPDATE accounts SET auto_start = ? WHERE id = ?"),
  setAccountOpts: db.prepare("UPDATE accounts SET opts = ? WHERE id = ?"),
  deleteAccount: db.prepare("DELETE FROM accounts WHERE id = ?"),

  insertRun: db.prepare(
    "INSERT INTO runs(account_id, user_id, status, created_at) VALUES(?, ?, ?, ?)"
  ),
  // 注意：以下 run 查询一律不带 log 列。log 历史上单条可达 2000 万字，
  // SELECT * 会把整条溢出链读进内存（同步 API = 事件循环停摆数秒），
  // 而调用方（列表/总览/调度/计费）根本不用 log 本体。需要日志走 runLogTail。
  runById: db.prepare(`SELECT ${RUN_COLS} FROM runs WHERE id = ?`),
  activeRunOfAccount: db.prepare(
    `SELECT ${RUN_COLS} FROM runs WHERE account_id = ? AND status IN ('queued','running') ORDER BY id DESC LIMIT 1`
  ),
  activeRuns: db.prepare(
    `SELECT ${RUN_COLS} FROM runs WHERE status IN ('queued','running') ORDER BY id DESC`
  ),
  runningRunsOfUser: db.prepare(
    `SELECT ${RUN_COLS} FROM runs WHERE user_id = ? AND status = 'running'`
  ),
  runningCountOfUser: db.prepare(
    "SELECT COUNT(*) AS c FROM runs WHERE user_id = ? AND status = 'running'"
  ),
  queuedRuns: db.prepare(`SELECT ${RUN_COLS} FROM runs WHERE status = 'queued' ORDER BY id`),
  lastRunOfAccount: db.prepare(
    `SELECT ${RUN_COLS} FROM runs WHERE account_id = ? ORDER BY id DESC LIMIT 1`
  ),
  runsOfUser: db.prepare(
    `SELECT ${RUN_COLS.split(", ").map((c) => "runs." + c).join(", ")}, COALESCE(t.tail, '') AS log_tail
     FROM runs LEFT JOIN run_log_tails t ON t.run_id = runs.id
     WHERE runs.user_id = ? ORDER BY runs.id DESC LIMIT ?`
  ),
  recentRuns: db.prepare(`SELECT ${RUN_COLS} FROM runs ORDER BY id DESC LIMIT ?`),
  // 只取日志尾巴（参数为负数长度，如 -524289 表示最后 524289 字，多取 1 字判截断）
  runLogTail: db.prepare("SELECT substr(log, ?) AS log FROM runs WHERE id = ?"),
  updateRun: db.prepare(
    `UPDATE runs SET status = ?, started_at = ?, finished_at = ?, minutes_used = ?, error = ?, log = ?
     WHERE id = ?`
  ),
  // 状态流转专用：不碰 log 列，避免把几 MB 日志整行重写一遍
  updateRunMeta: db.prepare(
    `UPDATE runs SET status = ?, started_at = ?, finished_at = ?, minutes_used = ?, error = ?
     WHERE id = ?`
  ),
  // 日志封顶保留最后 512K 字：长跑 run 不再无限长大（旧实现每行都 log=log||? 整列重写，
  // 日志越长每行越贵，O(n²) 把面板和挂机一起拖慢）。日常使用走 appendRunLog（连尾巴表一起维护）。
  appendLog: db.prepare(`UPDATE runs SET log = substr(log || ?, ${-RUN_LOG_MAX_CHARS}) WHERE id = ?`),
  appendLogTail: db.prepare(
    `INSERT INTO run_log_tails(run_id, tail) VALUES(?, substr(?, -800))
     ON CONFLICT(run_id) DO UPDATE SET tail = substr(tail || excluded.tail, -800)`
  ),

  insertLedger: db.prepare(
    "INSERT INTO ledger(user_id, delta, reason, run_id, created_at) VALUES(?, ?, ?, ?, ?)"
  ),
  ledgerOf: db.prepare("SELECT * FROM ledger WHERE user_id = ? ORDER BY id DESC LIMIT ?"),

  insertTemplate: db.prepare(
    "INSERT INTO config_templates(user_id, name, config, is_public, created_at) VALUES(?, ?, ?, ?, ?)"
  ),
  templateById: db.prepare("SELECT * FROM config_templates WHERE id = ?"),
  templatesOfUser: db.prepare("SELECT * FROM config_templates WHERE user_id = ? OR is_public = 1 ORDER BY id DESC"),
  allTemplates: db.prepare("SELECT * FROM config_templates ORDER BY id DESC"),
  updateTemplate: db.prepare("UPDATE config_templates SET name = ?, config = ?, is_public = ? WHERE id = ?"),
  deleteTemplate: db.prepare("DELETE FROM config_templates WHERE id = ?"),

  statByDay: db.prepare("SELECT * FROM account_stats WHERE account_id = ? AND stat_date = ?"),
  statsOfAccount: db.prepare("SELECT * FROM account_stats WHERE account_id = ? ORDER BY stat_date DESC LIMIT ?"),
  upsertStat: db.prepare(`
    INSERT INTO account_stats(account_id, stat_date, gld, exp, dmd, speed_up_card, flower_shop_coin,
      flower_harvest_num, flower_art_sell_num, order_flower_finish_num, order_palace_finish_num,
      order_customer_finish_num, order_satin_finish_num, satin, order_decorate_finish_num, wood,
      last_synced_run_id, updated_at)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(account_id, stat_date) DO UPDATE SET
      gld = excluded.gld, exp = excluded.exp, dmd = excluded.dmd, speed_up_card = excluded.speed_up_card,
      flower_shop_coin = excluded.flower_shop_coin, flower_harvest_num = excluded.flower_harvest_num,
      flower_art_sell_num = excluded.flower_art_sell_num, order_flower_finish_num = excluded.order_flower_finish_num,
      order_palace_finish_num = excluded.order_palace_finish_num, order_customer_finish_num = excluded.order_customer_finish_num,
      order_satin_finish_num = excluded.order_satin_finish_num, satin = excluded.satin,
      order_decorate_finish_num = excluded.order_decorate_finish_num, wood = excluded.wood,
      last_synced_run_id = excluded.last_synced_run_id, updated_at = excluded.updated_at
  `),

  stats: db.prepare(`
    SELECT
      (SELECT COUNT(*) FROM users)                          AS users,
      (SELECT COUNT(*) FROM accounts)                       AS accounts,
      (SELECT COUNT(*) FROM runs WHERE status = 'running')   AS running,
      (SELECT COALESCE(SUM(minutes),0) FROM users)           AS minutes,
      (SELECT COUNT(*) FROM runs WHERE status = 'failed')    AS failed
  `),
};

/** 追加运行日志：正文封顶 + 尾巴表同步维护，一次事务。调用方应批量攒行再调（见 scheduler）。 */
function appendRunLog(runId, text) {
  if (!text) return;
  db.exec("BEGIN");
  try {
    q.appendLog.run(text, runId);
    q.appendLogTail.run(runId, text);
    db.exec("COMMIT");
  } catch (e) {
    try { db.exec("ROLLBACK"); } catch { /* 已回滚 */ }
    throw e;
  }
}

/**
 * 用户运行记录分页列表（不带 log 本体，带尾巴）。
 * beforeId 为游标（只看比它旧的），accountId 可选过滤；limit 内部封顶 100。
 */
const listRunsStmts = new Map();
function listRunsOfUser(userId, { limit = 20, beforeId = null, accountId = null } = {}) {
  const key = `${beforeId ? 1 : 0}${accountId ? 1 : 0}`;
  let stmt = listRunsStmts.get(key);
  if (!stmt) {
    stmt = db.prepare(
      `SELECT ${RUN_COLS.split(", ").map((c) => "runs." + c).join(", ")}, COALESCE(t.tail, '') AS log_tail
       FROM runs LEFT JOIN run_log_tails t ON t.run_id = runs.id
       WHERE runs.user_id = ?${beforeId ? " AND runs.id < ?" : ""}${accountId ? " AND runs.account_id = ?" : ""}
       ORDER BY runs.id DESC LIMIT ?`
    );
    listRunsStmts.set(key, stmt);
  }
  const params = [userId];
  if (beforeId) params.push(Number(beforeId));
  if (accountId) params.push(Number(accountId));
  params.push(Math.max(1, Math.min(100, Number(limit) || 20)));
  return stmt.all(...params);
}

/**
 * 日志保留策略：删除 3 天前的运行记录（含 log 本体，run_log_tails 级联删除）
 * 与审计日志。只删日志类数据：account_stats 每日统计、ledger 流水一律保留，
 * 今日收益统计不受影响。queued/running 的运行记录永不删（哪怕创建时间再早）。
 * 空间回收：增量 vacuum 分批释放空闲页 + WAL checkpoint，不长时间阻塞托管；
 * 老库 auto_vacuum=0 时先切到 INCREMENTAL 并 VACUUM 一次完成转换（仅首次）。
 */
const LOG_RETENTION_DAYS = 3;
function cleanupOldLogs(retentionDays = LOG_RETENTION_DAYS) {
  const cutoff = now() - retentionDays * 24 * 60 * 60 * 1000;
  const before = db.prepare(
    "SELECT COUNT(*) AS runs, COALESCE(SUM(LENGTH(log)),0) AS chars FROM runs WHERE created_at < ? AND status NOT IN ('queued','running')"
  ).get(cutoff);
  let auditRemoved = 0;
  db.exec("BEGIN");
  try {
    // 尾巴表先显式删（不只依赖外键级联，防历史库 FK 状态不一致留孤儿行）
    db.prepare(
      `DELETE FROM run_log_tails WHERE run_id IN
         (SELECT id FROM runs WHERE created_at < ? AND status NOT IN ('queued','running'))`
    ).run(cutoff);
    const r = db.prepare(
      "DELETE FROM runs WHERE created_at < ? AND status NOT IN ('queued','running')"
    ).run(cutoff);
    try {
      auditRemoved = Number(
        db.prepare("DELETE FROM audit_logs WHERE created_at < ?").run(cutoff).changes
      );
    } catch { /* audit_logs 由 schema2 建表，未建时跳过 */ }
    db.exec("COMMIT");
    var runsRemoved = Number(r.changes);
  } catch (e) {
    try { db.exec("ROLLBACK"); } catch { /* 已回滚 */ }
    throw e;
  }
  // 空间回收：分批增量 vacuum（每批 2000 页 ≈ 8MB），避免一次全量重写久占事件循环
  let vacuumed = false;
  try {
    const autoVacuum = db.prepare("PRAGMA auto_vacuum").get().auto_vacuum;
    const freelist = db.prepare("PRAGMA freelist_count").get().freelist_count;
    if (freelist > 0) {
      if (autoVacuum === 0) {
        // 转换到增量模式必须 VACUUM 一次；之后每日清理只做增量释放
        db.exec("PRAGMA auto_vacuum = INCREMENTAL");
        db.exec("VACUUM");
        vacuumed = true;
      } else {
        db.exec("PRAGMA incremental_vacuum(2000)");
        vacuumed = true;
      }
    }
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } catch { /* 回收失败不影响清理结果，下次再试 */ }
  return {
    cutoff,
    runsRemoved,
    logCharsRemoved: Number(before.chars),
    auditRemoved,
    vacuumed,
  };
}

module.exports = { db, q, getSetting, setSetting, now, appendRunLog, listRunsOfUser, RUN_LOG_MAX_CHARS, cleanupOldLogs, LOG_RETENTION_DAYS };
