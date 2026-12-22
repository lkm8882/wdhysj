"use strict";
/**
 * redeemcodes.js — 游戏兑换码（游戏内 redeem.useCode）
 *
 * 与 billing.js 的 redeem_codes 完全无关：
 *   billing 的码 = 充值分钟；这里的码 = 游戏内兑换奖励。
 *
 * 数据源：本地码表。2026-12-20 起移除第三方站点同步，改为自有收集：
 * TapTap 官方「花园周礼包」公开帖自动抓取（redeemcollect.js，低频），
 * 世界频道只读扫描抓直播码（worldchat.js），也可后台手动导入。
 *
 * 按有效期分类（kind），过期码不再试（2026-12-20 用户要求）：
 *   long    长期码：游戏内长期有效，expires_at = NULL，永不过期
 *   weekly  周码：TapTap 周礼包（周三发码），有效期至发布日 +6 天 23:59（北京时间）
 *   hourly  小时码：直播码（每晚 19-22 点）。官方说法 20/21/22 点码约 15 分钟、
 *           19 点码较长；但实测记录里 19-22 点码次日上午仍兑换成功过
 *           （2026-10-25 晚间 4 个码次日 09:15 全部成功），次日中午后则全回 333。
 *           故过期点取「抓取次日北京时间 12:00」：不漏兑，又不拿过期码反复试。
 *   unknown 未知：手动导入/历史遗留无法判定的，抓取/导入后 30 天过期。
 * 历史码表按来源与入库时间推断分类（见 classifyLegacy），
 * 有「入库 7 天后仍兑换成功」实证的直接判 long。
 *
 * 本模块只负责「码表 + 每个账号的尝试结果」的持久化与查询；
 * 真正调用游戏 redeem.useCode 在 modules2.js 的 redeemCode 模块里。
 */
const { db, now, getSetting, setSetting } = require("./db");
require("./schema2"); // 确保 game_redeem_codes / game_redeem_attempts 已建表（含 kind/source/expires_at 迁移）

/* ---------------- 本地码表（无第三方数据源） ---------------- */
const DEFAULT_SYNC_MINUTES = 360;
/** 同一个码对同一个账号连续失败几次后放弃（服务端回 333 这类可能未生效的码） */
const DEFAULT_MAX_FAIL = 3;
const KINDS = ["long", "weekly", "hourly", "unknown"];
const UNKNOWN_TTL_MS = 30 * 24 * 3600 * 1000;

function sourceConfig() {
  return { base: "https://www.taptap.cn/app/739104/topic?type=official", account: "TapTap官方", token: "", local: false, official: true };
}

/* ---------------- 北京时间工具（服务器 TZ 可能不是上海，显式换算） ---------------- */
const BJ_OFFSET = 8 * 3600 * 1000;
function beijingParts(ms) {
  const d = new Date(ms + BJ_OFFSET);
  return { y: d.getUTCFullYear(), mo: d.getUTCMonth(), day: d.getUTCDate(), h: d.getUTCHours(), dow: d.getUTCDay() };
}
/** 北京时间某日某时 -> epoch ms */
function beijingTime(y, mo, day, h, mi = 0, s = 0) {
  return Date.UTC(y, mo, day, h, mi, s) - BJ_OFFSET;
}

/** 按分类算过期时刻（epoch ms）；long 返回 null（永不过期） */
function expiryFor(kind, createdMs) {
  if (kind === "long") return null;
  const t = Number.isFinite(createdMs) ? createdMs : now();
  if (kind === "weekly") {
    // 周三发码、有效期至下周二 23:59（例 12-16 发码至 12-22）：发布日 +6 天日终
    const p = beijingParts(t);
    return beijingTime(p.y, p.mo, p.day + 6, 23, 59, 59);
  }
  if (kind === "hourly") {
    // 直播码：抓取次日北京时间 12:00 过期（上午抓到的算当日 12:00）
    const p = beijingParts(t);
    return beijingTime(p.y, p.mo, p.day + (p.h >= 12 ? 1 : 0), 12, 0, 0);
  }
  return t + UNKNOWN_TTL_MS; // unknown
}

/**
 * 推断分类。显式 kind 优先；其次来源（taptap=周码、worldchat=小时码）；
 * 历史遗留码（第三方导入/手动）按入库时间推断：
 *   北京时间 19-22 点入库 -> 直播小时码（历史码表 105/122 在此时段，与直播节奏吻合）
 *   周三 9-12 点入库     -> TapTap 周礼包周码（实测周三约 10:30 发码）
 *   其余                 -> unknown
 */
function classifyCode({ kind = null, source = null, createdMs = null } = {}) {
  if (KINDS.includes(kind)) return kind;
  if (source === "taptap") return "weekly";
  if (source === "worldchat") return "hourly";
  if (Number.isFinite(createdMs)) {
    const p = beijingParts(createdMs);
    if (p.h >= 19 && p.h <= 22) return "hourly";
    if (p.dow === 3 && p.h >= 9 && p.h <= 12) return "weekly";
  }
  return "unknown";
}

function isExpiredRow(row, atMs = now()) {
  return row != null && row.expires_at != null && Number(row.expires_at) <= atMs;
}

/* ---------------- 预处理语句 ---------------- */
const S = {
  upsertCode: db.prepare(`
    INSERT INTO game_redeem_codes(code, source_id, source_created_at, synced_at, kind, source, expires_at)
    VALUES(?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(code) DO UPDATE SET
      source_id = COALESCE(game_redeem_codes.source_id, excluded.source_id),
      source_created_at = COALESCE(game_redeem_codes.source_created_at, excluded.source_created_at),
      synced_at = excluded.synced_at,
      kind = CASE WHEN excluded.kind = 'long' THEN 'long'
                  WHEN game_redeem_codes.kind IS NULL OR game_redeem_codes.kind = 'unknown'
                  THEN excluded.kind ELSE game_redeem_codes.kind END,
      source = COALESCE(game_redeem_codes.source, excluded.source),
      expires_at = CASE WHEN excluded.kind = 'long' THEN NULL
                        WHEN game_redeem_codes.kind = 'long' THEN NULL
                        WHEN excluded.source IN ('419g', 'nixi') AND excluded.expires_at IS NOT NULL
                        THEN MAX(COALESCE(game_redeem_codes.expires_at, 0), excluded.expires_at)
                        WHEN game_redeem_codes.kind IS NULL OR game_redeem_codes.kind = 'unknown'
                        THEN excluded.expires_at ELSE game_redeem_codes.expires_at END
  `),
  codeByCode: db.prepare("SELECT * FROM game_redeem_codes WHERE code = ?"),
  allCodes: db.prepare("SELECT * FROM game_redeem_codes ORDER BY COALESCE(source_created_at, '') DESC, id DESC"),
  countCodes: db.prepare("SELECT COUNT(*) AS n FROM game_redeem_codes"),
  setClassification: db.prepare("UPDATE game_redeem_codes SET kind = ?, source = COALESCE(source, ?), expires_at = ? WHERE code = ?"),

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
  // 某码「入库 7 天后仍兑换成功」的实证（长期码判定）
  lateSuccess: db.prepare(`
    SELECT COUNT(*) AS n FROM game_redeem_attempts a
    JOIN game_redeem_codes c ON c.code = a.code
    WHERE a.code = ? AND a.status = 'success' AND a.account_id < 999990
      AND c.source_created_at IS NOT NULL
      AND a.attempted_at - CAST(strftime('%s', c.source_created_at) AS INTEGER) * 1000 > 7 * 24 * 3600 * 1000
  `),
};

/* ---------------- 历史码表分类回填 / 清理统计 ---------------- */
/**
 * 给 kind 为空的历史码补分类与过期时刻；已分类但缺 expires_at 的补齐。
 * 有晚成功实证的判 long。幂等，可重复跑。返回统计。
 */
function backfillClassification(atMs = now()) {
  let filled = 0;
  for (const row of S.allCodes.all()) {
    const createdMs = Date.parse(row.source_created_at || "");
    const created = Number.isFinite(createdMs) ? createdMs : Number(row.synced_at) || atMs;
    if (!row.kind) {
      let kind = classifyCode({ source: row.source, createdMs: created });
      if (kind !== "long" && S.lateSuccess.get(row.code).n > 0) kind = "long";
      S.setClassification.run(kind, row.source_id != null ? "legacy" : "manual", expiryFor(kind, created), row.code);
      filled++;
    } else if (row.kind !== "long" && row.expires_at == null) {
      S.setClassification.run(row.kind, row.source, expiryFor(row.kind, created), row.code);
      filled++;
    }
  }
  return { filled, ...codeStats(atMs) };
}

/** 码表分类/过期统计 */
function codeStats(atMs = now()) {
  const byKind = { long: 0, weekly: 0, hourly: 0, unknown: 0 };
  let expired = 0;
  const rows = S.allCodes.all();
  for (const r of rows) {
    if (byKind[r.kind] != null) byKind[r.kind]++;
    if (isExpiredRow(r, atMs)) expired++;
  }
  return { total: rows.length, by_kind: byKind, expired, active: rows.length - expired };
}

// 模块加载即回填一次（历史码表清理：过期码从此不再被试）
try { backfillClassification(); } catch { /* 回填失败不阻塞托管，下次加载重试 */ }

/* ---------------- 归一化 / 去重 ---------------- */
const CODE_RE = /^[\u4e00-\u9fa5A-Za-z0-9]{2,40}$/; // 中文/字母/数字，2-40 字

/**
 * 把上游 / 粘贴进来的数组归一化为 [{code, sourceId, createdAt, kind, source}]。
 * 支持：{id, code, created_at, kind, source} 对象数组，或纯字符串数组。
 * 手动导入长期码请带 kind:"long"，直播码 kind:"hourly"，周码 kind:"weekly"。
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
    let kind = null;
    let source = null;
    let expiresAt = null;
    if (typeof it === "string") {
      code = it.trim();
    } else if (it && typeof it === "object") {
      code = String(it.code ?? it.cdkey ?? "").trim();
      sourceId = it.id != null ? Number(it.id) : null;
      createdAt = it.created_at ?? it.createdAt ?? null;
      kind = KINDS.includes(it.kind) ? it.kind : null;
      source = typeof it.source === "string" && it.source ? it.source.slice(0, 32) : null;
      expiresAt = Number.isFinite(Number(it.expires_at)) && Number(it.expires_at) > 0 ? Number(it.expires_at) : null;
    }
    if (!code || !CODE_RE.test(code)) { invalid++; continue; }
    if (seen.has(code)) { dup++; continue; }
    seen.add(code);
    out.push({ code, sourceId, createdAt, kind, source, expiresAt });
  }
  return { list: out, invalid, dup };
}

/** 批量写入码表（自动分类+算过期；已存在的码保留最早入库时间与既有分类），返回统计 */
function upsertCodes(raw) {
  const { list, invalid, dup } = normalizeCodes(raw);
  const t = now();
  let created = 0;
  let updated = 0;
  for (const c of list) {
    const exists = S.codeByCode.get(c.code);
    const createdMs = Date.parse(c.createdAt || "");
    const baseMs = Number.isFinite(createdMs) ? createdMs : t;
    const kind = classifyCode({ kind: c.kind, source: c.source, createdMs: baseMs });
    S.upsertCode.run(
      c.code, c.sourceId, c.createdAt, t,
      kind, c.source || (c.sourceId != null ? "legacy" : "manual"), c.expiresAt != null ? c.expiresAt : expiryFor(kind, baseMs),
    );
    if (exists) updated++;
    else created++;
  }
  return { created, updated, skipped_duplicate: dup, skipped_invalid: invalid };
}

/* ---------------- 官方渠道自有收集（TapTap 官方周礼包） ---------------- */
/**
 * 从 TapTap 官方公开帖抓「兑换码：XXX」入库（kind=weekly）。
 * 低频调用（定时器 6 小时，模块内 syncIfStale 节流）。REDEEM_COLLECT=0 可关闭。
 * 抓取失败不抛错：报告本地码表状态，下一周期重试。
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
    const { codes, hourlyCodes = [], entries = [], errors } = await fetchOfficialCodes();
    const before = new Set(S.allCodes.all().map((c) => c.code));
    const summary = upsertCodes([
      ...codes.map((code) => ({
        code, created_at: new Date().toISOString(), kind: "weekly", source: "taptap",
      })),
      ...hourlyCodes.map((code) => ({
        code, created_at: new Date().toISOString(), kind: "hourly", source: "taptap-forum",
      })),
      ...entries, // 小程序渠道自带 kind/source/created_at（过期条目已在收集器过滤）
    ]);
    const added = [...codes, ...hourlyCodes, ...entries.map((e) => e.code)].filter((c) => !before.has(c));
    const r = {
      ok: errors.length === 0 || codes.length + hourlyCodes.length + entries.length > 0,
      message: `官方收集：抓到 ${codes.length + hourlyCodes.length + entries.length} 个码（论坛小时码 ${hourlyCodes.length}，小程序/419g/nixi ${entries.length}），新增 ${added.length} 个，码表共 ${S.countCodes.get().n} 个`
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

async function syncIfStale(maxAgeMs = 5 * 60 * 1000) {
  // 直播时段论坛小时码窗口仅约 15 分钟，节流收紧到 90 秒
  const h = new Date(Date.now() + 8 * 3600 * 1000).getUTCHours();
  if (h >= 19 && h <= 22) maxAgeMs = Math.min(maxAgeMs, 90 * 1000);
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
    codes: codeStats(),
  };
}

/* ---------------- 自动同步（定时从上游拉，新码自动进码表 → 各账号下轮自动兑换） ---------------- */
let autoTimer = null;
let autoFirstTimer = null;
let lastAutoResult = null;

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
  log(`[redeem] 官方收集已启动：TapTap 官方周礼包，每 ${minutes} 分钟检查一次；直播码由世界频道扫描自动抓`);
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

/** 小时码回 331 的重试上限（轮次约 15 分钟一轮，12 次约覆盖 3 小时） */
const HOURLY_331_MAX_FAIL = 12;

const is331 = (attempt) => /code[=:]?\s*331\b/.test(String(attempt?.message || ""));

/**
 * 失败是否永久（该账号不用再试）：335 已被使用或已过期恒永久；
 * 331 码无效/不属于本区服对长期/周码永久（渠道专属码），但小时码例外——
 * 2026-12-22 实测官方 21 点全渠道码临时无效回 331，源站随后标注「可用了、
 * 延长至 23:59」，判永久会整晚漏兑。故小时码 331 在过期前持续重试（有上限）。
 */
function isPermanentFail(attempt, kind = null) {
  if (!attempt || attempt.status !== "failed") return false;
  if (/code[=:]?\s*335\b|已过期|已被使用/.test(String(attempt.message || ""))) return true;
  return is331(attempt) && kind !== "hourly";
}

/** failed 记录现在还值不值得重试（永久失败不试；小时码 331 用更高上限） */
function failRetryable(attempt, kind, maxFail = DEFAULT_MAX_FAIL) {
  if (!attempt || attempt.status !== "failed" || isPermanentFail(attempt, kind)) return false;
  const cap = kind === "hourly" && is331(attempt) ? Math.max(maxFail, HOURLY_331_MAX_FAIL) : maxFail;
  return Number(attempt.fail_count || 0) < cap;
}

/** 某账号对某码现在还值不值得试（过期/成功/已领/永久失败/失败到上限都不试） */
function shouldTry(accountId, code, maxFail = DEFAULT_MAX_FAIL, atMs = now()) {
  const row = S.codeByCode.get(code);
  if (!row || isExpiredRow(row, atMs)) return false;
  const a = S.attemptOf.get(accountId, code);
  if (!a) return true;
  if (a.status === "success" || a.status === "already_used") return false;
  if (a.status === "failed") return failRetryable(a, row.kind, maxFail);
  return true;
}

/**
 * 某账号的码表视图：每个码附带分类、过期时刻与该账号的尝试状态。
 * attempt_status: null=未尝试 / success=兑换成功 / already_used=已领过 / failed=失败
 */
function listForAccount(accountId, atMs = now()) {
  const codes = S.allCodes.all();
  const att = new Map(S.attemptsOfAccount.all(accountId).map((a) => [a.code, a]));
  const rows = codes.map((c) => {
    const a = att.get(c.code);
    const expired = isExpiredRow(c, atMs);
    return {
      id: c.id,
      code: c.code,
      kind: c.kind || "unknown",
      source: c.source || null,
      created_at: c.source_created_at || null,
      expires_at: c.expires_at != null ? new Date(Number(c.expires_at)).toISOString() : null,
      expired,
      attempt_status: a ? normStatus(a.status) : null,
      attempt_message: a ? a.message : null,
      attempted_at: a ? new Date(a.attempted_at).toISOString() : null,
      fail_count: a ? Number(a.fail_count || 0) : 0,
      will_retry: !expired && (!a || failRetryable(a, c.kind)),
    };
  });
  const summary = {
    total: rows.length,
    unused: rows.filter((r) => !r.expired && (!r.attempt_status || r.attempt_status === "failed")).length,
    success: rows.filter((r) => r.attempt_status === "success").length,
    already_used: rows.filter((r) => r.attempt_status === "already_used").length,
    failed: rows.filter((r) => r.attempt_status === "failed").length,
    expired: rows.filter((r) => r.expired).length,
    will_retry: rows.filter((r) => r.will_retry).length,
    by_kind: codeStats(atMs).by_kind,
  };
  return { codes: rows, summary };
}

/**
 * 某账号还值得尝试的码（新→旧）：
 *   过期（expires_at 已过）        → 不试
 *   success / already_used        → 永不再试
 *   failed 且永久失败（335；非小时码 331）→ 不再试
 *   failed 且连续失败 < 上限       → 试（333 未生效、小时码 331 临时无效都可能
 *                                   之后生效，过期后自动停；小时码 331 上限更高）
 *   从没试过                       → 试（仅未过期码，新账号不再逐个试历史过期码）
 */
function unusedCodesForAccount(accountId, maxFail = DEFAULT_MAX_FAIL, atMs = now()) {
  const att = new Map(S.attemptsOfAccount.all(accountId).map((a) => [a.code, a]));
  return S.allCodes.all()
    .filter((c) => {
      if (isExpiredRow(c, atMs)) return false;
      const a = att.get(c.code);
      if (!a) return true;
      if (a.status === "success" || a.status === "already_used") return false;
      if (a.status === "failed") return failRetryable(a, c.kind, maxFail);
      return true;
    })
    .map((c) => ({ code: c.code, kind: c.kind || "unknown", expires_at: c.expires_at }));
}

/**
 * 记录一次尝试。
 * failed 会累加 fail_count（到上限后不再重试）；永久失败直接拉满计数
 * （小时码 331 非永久，只累加不拉满，见 isPermanentFail）；
 * success / already_used 把计数清零。
 */
function recordAttempt(accountId, code, status, message) {
  const prev = S.attemptOf.get(accountId, code);
  // 已成功/已领过不被后续失败覆盖（后台扫描与模块可能并发兑同一码）
  if (prev && (prev.status === "success" || prev.status === "already_used") && status === "failed") return;
  const prevFail = Number(prev?.fail_count || 0);
  let failCount = status === "failed" ? prevFail + 1 : 0;
  const kind = S.codeByCode.get(code)?.kind || null;
  if (status === "failed" && isPermanentFail({ status, message }, kind)) {
    failCount = Math.max(failCount, DEFAULT_MAX_FAIL);
  }
  S.upsertAttempt.run(accountId, code, status, String(message || "").slice(0, 300), now(), failCount);
}

function clearAttempt(accountId, code) {
  S.deleteAttempt.run(accountId, code);
}

module.exports = {
  S, sourceConfig, normalizeCodes, upsertCodes, syncLatest, syncIfStale,
  listForAccount, unusedCodesForAccount, recordAttempt, clearAttempt,
  syncState, startAutoSync, stopAutoSync,
  classifyCode, expiryFor, isExpiredRow, isPermanentFail, shouldTry,
  backfillClassification, codeStats,
  DEFAULT_SYNC_MINUTES, DEFAULT_MAX_FAIL, KINDS,
};
