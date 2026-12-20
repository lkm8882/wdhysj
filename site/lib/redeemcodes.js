"use strict";
/**
 * redeemcodes.js — 游戏兑换码（游戏内 redeem.useCode）
 *
 * 与 billing.js 的 redeem_codes 完全无关：
 *   billing 的码 = 充值分钟；这里的码 = 游戏内兑换奖励。
 *
 * 数据源：本地码表。2026-12-20 起移除第三方站点同步，改为自有收集：
 * TapTap 官方「花园周礼包」公开帖自动抓取（redeemcollect.js，低频），
 * 直播口播码（每晚 19-22 点、约 15 分钟有效）无公开页，人工导入。
 *
 * 本模块只负责「码表 + 每个账号的尝试结果」的持久化与查询；
 * 真正调用游戏 redeem.useCode 在 modules2.js 的 redeemCode 模块里。
 */
const { db, now, getSetting, setSetting } = require("./db");
require("./schema2"); // 确保 game_redeem_codes / game_redeem_attempts 已建表

/* ---------------- 本地码表（无第三方数据源） ---------------- */
const DEFAULT_SYNC_MINUTES = 360;
/** 同一个码对同一个账号连续失败几次后放弃（服务端回 333/335 这类永久无效码） */
const DEFAULT_MAX_FAIL = 3;

function sourceConfig() {
  return { base: "https://www.taptap.cn/app/739104/topic?type=official", account: "TapTap官方", token: "", local: false, official: true };
}

/* ---------------- 预处理语句 ---------------- */
const S = {
  upsertCode: db.prepare(`
    INSERT INTO game_redeem_codes(code, source_id, source_created_at, synced_at)
    VALUES(?, ?, ?, ?)
    ON CONFLICT(code) DO UPDATE SET
      source_id = COALESCE(excluded.source_id, game_redeem_codes.source_id),
      source_created_at = COALESCE(excluded.source_created_at, game_redeem_codes.source_created_at),
      synced_at = excluded.synced_at
  `),
  codeByCode: db.prepare("SELECT * FROM game_redeem_codes WHERE code = ?"),
  allCodes: db.prepare("SELECT * FROM game_redeem_codes ORDER BY COALESCE(source_created_at, '') DESC, id DESC"),
  countCodes: db.prepare("SELECT COUNT(*) AS n FROM game_redeem_codes"),

  upsertAttempt: db.prepare(`
    INSERT INTO game_redeem_attempts(account_id, code, status, message, attempted_at, fail_count)
    VALUES(?, ?, ?, ?, ?, ?)
    ON CONFLICT(account_id, code) DO UPDATE SET
      status = excluded.status,
      message = excluded.message,
      attempted_at = excluded.attempted_at,
      fail_count = excluded.fail_count
  `),
  attemptsOfAccount: db.prepare("SELECT * FROM game_redeem_attempts WHERE account_id = ?"),
  attemptOf: db.prepare("SELECT * FROM game_redeem_attempts WHERE account_id = ? AND code = ?"),
  deleteAttempt: db.prepare("DELETE FROM game_redeem_attempts WHERE account_id = ? AND code = ?"),
  clearAccountAttempts: db.prepare("DELETE FROM game_redeem_attempts WHERE account_id = ?"),
};

/* ---------------- 归一化 / 去重 ---------------- */
const CODE_RE = /^[\u4e00-\u9fa5A-Za-z0-9]{2,40}$/; // 中文/字母/数字，2-40 字

/**
 * 把上游 / 粘贴进来的数组归一化为 [{code, sourceId, createdAt}]。
 * 支持：{id, code, created_at} 对象数组，或纯字符串数组。
 */
function normalizeCodes(raw) {
  const out = [];
  const seen = new Set();
  let invalid = 0;
  let dup = 0;
  if (!Array.isArray(raw)) return { list: out, invalid: 1, dup: 0 };
  for (const it of raw) {
    let code = "";
    let sourceId = null;
    let createdAt = null;
    if (typeof it === "string") {
      code = it.trim();
    } else if (it && typeof it === "object") {
      code = String(it.code ?? it.cdkey ?? "").trim();
      sourceId = it.id != null ? Number(it.id) : null;
      createdAt = it.created_at ?? it.createdAt ?? null;
    }
    if (!code || !CODE_RE.test(code)) { invalid++; continue; }
    if (seen.has(code)) { dup++; continue; }
    seen.add(code);
    out.push({ code, sourceId, createdAt });
  }
  return { list: out, invalid, dup };
}

/** 批量写入码表，返回 {created, updated, skipped_duplicate, skipped_invalid} */
function upsertCodes(raw) {
  const { list, invalid, dup } = normalizeCodes(raw);
  const t = now();
  let created = 0;
  let updated = 0;
  for (const c of list) {
    const exists = S.codeByCode.get(c.code);
    S.upsertCode.run(c.code, c.sourceId, c.createdAt, t);
    if (exists) updated++;
    else created++;
  }
  return { created, updated, skipped_duplicate: dup, skipped_invalid: invalid };
}

/* ---------------- 官方渠道自有收集（TapTap 官方周礼包） ---------------- */
/**
 * 从 TapTap 官方公开帖抓「兑换码：XXX」入库。低频调用（定时器 6 小时，
 * 模块内 syncIfStale 节流）。REDEEM_COLLECT=0 可关闭（测试/离线）。
 * 抓取失败不抛错：报告本地码表状态，下一周期重试。
 * 直播口播码无公开页，仍走 /api/admin/game-redeem-codes/import 人工导入。
 */
async function syncLatest() {
  if (process.env.REDEEM_COLLECT === "0") {
    const r = { ok: true, message: `本地码表 ${S.countCodes.get().n} 个（官方收集已关闭）`,
      summary: { created: 0, updated: 0, skipped_duplicate: 0, skipped_invalid: 0 }, added: [] };
    saveSyncState(r);
    return r;
  }
  try {
    const { fetchOfficialCodes } = require("./redeemcollect");
    const { codes, errors } = await fetchOfficialCodes();
    const before = new Set(S.allCodes.all().map((c) => c.code));
    const summary = upsertCodes(codes.map((code) => ({ code, created_at: new Date().toISOString() })));
    const added = codes.filter((c) => !before.has(c));
    const r = {
      ok: errors.length === 0 || codes.length > 0,
      message: `官方收集：抓到 ${codes.length} 个码，新增 ${added.length} 个，码表共 ${S.countCodes.get().n} 个`
        + (errors.length ? `（部分页面失败：${errors.join("; ")}）` : ""),
      summary, added,
    };
    saveSyncState(r);
    return r;
  } catch (e) {
    const r = { ok: false, message: `官方收集失败：${e.message}（码表 ${S.countCodes.get().n} 个，稍后重试）`,
      summary: { created: 0, updated: 0, skipped_duplicate: 0, skipped_invalid: 0 }, added: [] };
    saveSyncState(r);
    return r;
  }
}

/* ---------------- 节流同步（模块每轮跑之前调，保证新码立刻能兑） ---------------- */
let lastFetchAt = 0;
let inflight = null;

/**
 * 距上次拉取超过 maxAgeMs 才真去拉，且同一时刻只有一个请求在飞。
 *
 * 为什么需要：定时器是 30 分钟一次，但上游可能刚放码。
 * 每个账号开跑前都拉一次上游太浪费（N 账号 × 每轮），所以节流 + 单飞。
 * @returns {Promise<object|null>} null = 刚拉过，跳过
 */
async function syncIfStale(maxAgeMs = 5 * 60 * 1000) {
  if (inflight) return inflight;
  if (Date.now() - lastFetchAt < maxAgeMs) return null;
  lastFetchAt = Date.now();
  inflight = syncLatest().finally(() => { inflight = null; });
  return inflight;
}

/** 同步状态落 settings，前端 / 运维能直接看到上次同步时间和结果 */
function saveSyncState(r) {  try {
    setSetting("redeem_last_sync_at", String(now()));
    setSetting("redeem_last_sync_ok", r.ok ? "1" : "0");
    setSetting("redeem_last_sync_msg", String(r.message || "").slice(0, 300));
    setSetting("redeem_last_sync_added", String((r.added || []).length));
  } catch { /* 写 settings 失败不影响同步本身 */ }
}

function syncState() {
  return {
    last_sync_at: Number(getSetting("redeem_last_sync_at", "0")) || null,
    last_sync_ok: getSetting("redeem_last_sync_ok", "") === "1",
    last_sync_message: getSetting("redeem_last_sync_msg", ""),
    last_sync_added: Number(getSetting("redeem_last_sync_added", "0")) || 0,
    interval_minutes: Number(getSetting("redeem_sync_minutes", String(DEFAULT_SYNC_MINUTES))) || DEFAULT_SYNC_MINUTES,
    auto_sync: process.env.REDEEM_COLLECT !== "0",
    source: sourceConfig(),
  };
}

/* ---------------- 自动同步（定时从上游拉，新码自动进码表 → 各账号下轮自动兑换） ---------------- */
let autoTimer = null;
let autoFirstTimer = null;
let lastAutoResult = null;

/**
 * 启动自动同步。
 *
 * 「推送到每个账户」不需要逐个下发：码表是全局共享的，账号侧只存自己的尝试结果，
 * 所以码一入库，所有账号的 unusedCodesForAccount() 下一轮就会带上它 —— 挂机跑一轮就兑了。
 *
 * @param {(line:string)=>void} [log]
 */
function startAutoSync(log = () => {}) {
  stopAutoSync();
  if (process.env.REDEEM_COLLECT === "0") {
    log("[redeem] 本地码表模式：官方收集已关闭（REDEEM_COLLECT=0）");
    return { stop: stopAutoSync };
  }
  const minutes = Math.max(60, Number(getSetting("redeem_sync_minutes", "360")) || 360);
  const run = async () => {
    const r = await syncLatest();
    lastAutoResult = r;
    log(`[redeem] ${r.message}`);
  };
  // 启动后 1 分钟先收一次（周礼包周三发码，7 天有效，不必高频），之后每 interval 分钟
  autoFirstTimer = setTimeout(run, 60 * 1000);
  autoTimer = setInterval(run, minutes * 60 * 1000);
  log(`[redeem] 官方收集已启动：TapTap 官方周礼包，每 ${minutes} 分钟检查一次；直播码请人工导入`);
  return { stop: stopAutoSync };
}

function stopAutoSync() {
  if (autoTimer) { clearInterval(autoTimer); autoTimer = null; }
  if (autoFirstTimer) { clearTimeout(autoFirstTimer); autoFirstTimer = null; }
}

/* ---------------- 账号视图 ---------------- */
const normStatus = (s) => {
  if (s === "success") return "success";
  if (s === "already_used") return "already_used";
  if (s === "failed") return "failed";
  return null;
};

/**
 * 某账号的码表视图：每个码附带该账号的尝试状态。
 * attempt_status: null=未尝试 / success=兑换成功 / already_used=已领过 / failed=失败
 */
function listForAccount(accountId) {
  const codes = S.allCodes.all();
  const att = new Map(S.attemptsOfAccount.all(accountId).map((a) => [a.code, a]));
  const rows = codes.map((c) => {
    const a = att.get(c.code);
    return {
      id: c.id,
      code: c.code,
      created_at: c.source_created_at || null,
      attempt_status: a ? normStatus(a.status) : null,
      attempt_message: a ? a.message : null,
      attempted_at: a ? new Date(a.attempted_at).toISOString() : null,
      fail_count: a ? Number(a.fail_count || 0) : 0,
      // 这个账号还会不会去试：success/already_used 永不再试，failed 到上限也放弃
      will_retry: !a
        || (a.status === "failed" && Number(a.fail_count || 0) < DEFAULT_MAX_FAIL),
    };
  });
  const summary = {
    total: rows.length,
    unused: rows.filter((r) => !r.attempt_status || r.attempt_status === "failed").length,
    success: rows.filter((r) => r.attempt_status === "success").length,
    already_used: rows.filter((r) => r.attempt_status === "already_used").length,
    failed: rows.filter((r) => r.attempt_status === "failed").length,
    will_retry: rows.filter((r) => r.will_retry).length,
  };
  return { codes: rows, summary };
}

/**
 * 某账号还值得尝试的码。
 *
 *   success / already_used → 永不再试（用户要求：已经使用的下次就不使用了）
 *   从没试过              → 试
 *   failed               → 连续失败 < maxFail 才试，超了就放弃
 *
 * 为什么要 maxFail：服务端对「该账号永久无效」的码回 333/335，
 * 没有上限的话每轮都重撞一次，白费请求还刷日志。
 */
function unusedCodesForAccount(accountId, maxFail = DEFAULT_MAX_FAIL) {
  const att = new Map(S.attemptsOfAccount.all(accountId).map((a) => [a.code, a]));
  return S.allCodes.all()
    .filter((c) => {
      const a = att.get(c.code);
      if (!a) return true;
      if (a.status === "success" || a.status === "already_used") return false;
      if (a.status === "failed") return Number(a.fail_count || 0) < maxFail;
      return true;
    })
    .map((c) => ({ code: c.code }));
}

/**
 * 记录一次尝试。
 * failed 会累加 fail_count（到上限后不再重试）；success / already_used 把计数清零。
 */
function recordAttempt(accountId, code, status, message) {
  const prev = S.attemptOf.get(accountId, code);
  // 已成功/已领过不被后续失败覆盖（后台扫描与模块可能并发兑同一码）
  if (prev && (prev.status === "success" || prev.status === "already_used") && status === "failed") return;
  const prevFail = Number(prev?.fail_count || 0);
  const failCount = status === "failed" ? prevFail + 1 : 0;
  S.upsertAttempt.run(accountId, code, status, String(message || "").slice(0, 300), now(), failCount);
}

function clearAttempt(accountId, code) {
  S.deleteAttempt.run(accountId, code);
}

module.exports = {
  S, sourceConfig, normalizeCodes, upsertCodes, syncLatest, syncIfStale,
  listForAccount, unusedCodesForAccount, recordAttempt, clearAttempt,
  syncState, startAutoSync, stopAutoSync,
  DEFAULT_SYNC_MINUTES, DEFAULT_MAX_FAIL,
};
