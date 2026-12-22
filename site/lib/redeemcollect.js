"use strict";
/**
 * redeemcollect.js — 官方兑换码自有收集（替代第三方聚合站）
 *
 * 官方渠道（2026-12-20 核实）：
 *  1. TapTap 官方账号「花园周礼包」：每周三发 8 字中文码，有效期约 7 天
 *     （例：2026-12-16 发码，有效期至 12-22 23:59，元宝50/加速卡10/花坊币10）。
 *     官方帖子公开可读：https://www.taptap.cn/app/739104/topic?type=official
 *  2. 官方每日直播 19:00-22:00：每个整点时段一个码，19 点码有效期较长，
 *     20/21/22 点码仅约 15 分钟。直播口播码无公开页面可抓，只能人工
 *     （看直播或游戏世界频道）拿到后经后台/聊天手动导入本地码表。
 *  3. 游戏内长期码（设置→兑换码）：一次性导入即可，码表已有。
 *
 * 本模块抓 TapTap 官方公开页（周码）+ 直播时段论坛最新帖（玩家转发小时码，只认显式标注），解析
 * 「兑换码：<中文/字母数字>」并入库；不抓任何第三方聚合站，
 * 不绕过登录/付费墙。抓取失败不影响挂机，下一周期重试。
 *
 * 4. 「我花园攻略」微信小程序（用户 2026-12-21 提供接口）：mid=2082 花园礼包区
 *    （长期/通用码）、mid=2103 花园整点礼包（周码+各整点直播码，帖子原地更新）。
 *    实测 2026-12-21：接口可达，但内容最新停在 2026-06（疑似停更），故只导入
 *    未过期条目（长期码除外）；若恢复更新，直播时段自动高频抓取。
 * 5. 419g 小程序 game_codes 接口（用户 2026-12-21 提供，id=2216）：实测当晚
 *    整点码实时更新（条目带 create_time/overdue_time/时段窗），是目前最及时的
 *    小时码渠道。openid 为用户个人标识，只存本地 site/data/.419g-openid
 *    （chmod 600，不入库），代码运行时从文件读；文件不存在则跳过该渠道。
 * 6. nixishidai 小程序 codes.php 接口（用户 2026-12-21 提供，channel=official/
 *    alipay/douyin）：实测当晚三渠道均实时更新、无需鉴权（无 openid/签名），
 *    整点码在时段开始后约 1 分钟上架（419g 为提前约 45 分钟预置，两者互为
 *    备份；当晚 official 缺 20 点码而 419g 有）。默认只收 official（全渠道），
 *    alipay/douyin 专属码对微信账号回 331，REDEEM_NIXI_ALL_CHANNELS=1 才收。
 */

const OFFICIAL_PAGES = [
  "https://www.taptap.cn/app/739104/topic?type=official",
  "https://www.taptap.cn/app/739104/topic?type=official&page=2",
];
// 论坛最新帖（含玩家帖）：直播时段玩家可能转发小时码，只认显式「兑换码：XXX」
const FORUM_PAGES = ["https://www.taptap.cn/app/739104/topic"];
function isLiveWindow(now = Date.now()) {
  const h = new Date(now + 8 * 3600 * 1000).getUTCHours();
  return h >= 19 && h <= 22;
}

/** 从官方帖子 HTML/文本中提取兑换码。只认「兑换码：XXX」明确标注，避免误抓正文。 */
function parseCodesFromText(text) {
  const out = [];
  const seen = new Set();
  const clean = String(text || "")
    .replace(/\\u002F/g, "/")
    .replace(/&quot;/g, '"')
    .replace(/\\n/g, "\n");
  // 兑换码：冬庭拾趣花影从容 / 兑换码: XXX（中文 5-12 字或字母数字 4-20）
  const re = /兑换码\s*[:：]\s*([一-鿿]{5,12}|[A-Za-z0-9]{4,20})/g;
  let m;
  while ((m = re.exec(clean)) !== null) {
    const code = m[1].trim();
    // 排除「兑换码：选项」这类 UI 文案误抓
    if (["选项", "输入", "确认", "领取"].includes(code)) continue;
    if (!seen.has(code)) { seen.add(code); out.push(code); }
  }
  return out;
}

/* ---------------- 「我花园攻略」小程序渠道（用户提供） ---------------- */
const MINIPROGRAM_API = "https://ap.561gm.top/SFreeMetas/selectContents";
const MINIPROGRAM_MIDS = [2082, 2103]; // 2082 礼包区（长期/通用） 2103 整点礼包（周码/小时码）
const MINIPROGRAM_HEADERS = {
  "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 27_2_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.80(0x18005022) NetType/WIFI Language/zh_CN",
  referer: "https://servicewechat.com/wx9193680b3da7f5cb/2/page-frame.html",
  "content-type": "application/x-www-form-urlencoded",
};
// 请求克制：整点分类直播时段 ≥60s 一次、平时 ≥30 分钟；礼包区 ≥6 小时
const miniLastFetch = new Map();
function miniThrottleMs(mid, nowMs) {
  if (mid === 2103) return isLiveWindow(nowMs) ? 60 * 1000 : 30 * 60 * 1000;
  return 6 * 3600 * 1000;
}

function classifyMiniTitle(title, mid) {
  const t = String(title || "");
  if (/周码|周礼包/.test(t)) return "weekly";
  if (/长期/.test(t)) return "long";
  if (mid === 2103) return "hourly"; // 整点/抖音/支付宝/全渠道礼包均为时段码
  return "unknown"; // 礼包区「新增/通用」：按 30 天有效试兑
}

/** 解析小程序帖子 → [{code,kind,source,created_at}]；过期条目直接丢弃（长期码除外） */
function parseMiniProgramPosts(posts, mid, nowMs = Date.now()) {
  const out = [];
  const seen = new Set();
  for (const p of Array.isArray(posts) ? posts : []) {
    const code = String(p && p.text || "").trim();
    if (!/^[一-鿿A-Za-z0-9]{4,16}$/.test(code) || seen.has(code)) continue;
    const kind = classifyMiniTitle(p.title, mid);
    const modifiedMs = Number(p.modified) > 0 ? Number(p.modified) * 1000 : nowMs;
    const ageMs = nowMs - modifiedMs;
    if (kind === "hourly" && ageMs > 36 * 3600 * 1000) continue; // 小时码次日中午过期
    if (kind === "weekly" && ageMs > 7 * 24 * 3600 * 1000) continue;
    if (kind === "unknown" && ageMs > 30 * 24 * 3600 * 1000) continue;
    seen.add(code);
    out.push({ code, kind, source: "miniprogram", created_at: new Date(modifiedMs).toISOString() });
  }
  return out;
}

async function fetchMiniProgramCodes({ timeoutMs = 15000, mids = MINIPROGRAM_MIDS, nowMs = Date.now() } = {}) {
  const entries = [];
  const errors = [];
  if (process.env.REDEEM_MINIPROGRAM === "0") return { entries, errors };
  for (const mid of mids) {
    if (nowMs - (miniLastFetch.get(mid) || 0) < miniThrottleMs(mid, nowMs)) continue;
    miniLastFetch.set(mid, nowMs);
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), timeoutMs);
      const resp = await fetch(MINIPROGRAM_API, {
        method: "POST",
        signal: ctrl.signal,
        headers: MINIPROGRAM_HEADERS,
        body: new URLSearchParams({
          searchParams: JSON.stringify({ mid }), limit: "10", page: "1", order: "created",
        }),
      });
      if (!resp.ok) { clearTimeout(t); errors.push(`miniprogram mid=${mid} HTTP ${resp.status}`); continue; }
      const json = await resp.json().finally(() => clearTimeout(t));
      entries.push(...parseMiniProgramPosts(json && json.data, mid, nowMs));
    } catch (e) {
      errors.push(`miniprogram mid=${mid} ${e.message}`);
    }
  }
  return { entries, errors };
}

/* ---------------- 419g 小程序渠道（用户提供，整点码实时更新） ---------------- */
const GAME419_API = "https://www.419g.com/api/index/game_codes";
const GAME419_HEADERS = {
  "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 27_2_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.81(0x18005130) NetType/WIFI Language/zh_CN",
  referer: "https://servicewechat.com/wx42b1b157a850f5c8/72/page-frame.html",
  "content-type": "application/x-www-form-urlencoded",
};
// 请求克制：直播时段 ≥60s 一次、平时 ≥30 分钟（与 syncIfStale 的 90s 节流叠加）
let game419LastFetch = 0;

/** 419g 条目分类：overdue=0 无过期设置→长期；带时段窗/点礼包→小时；其余期礼包→周码 */
function classify419Item(item) {
  if (!item || Number(item.overdue) !== 1) return "long";
  if (/\d{1,2}:\d{2}/.test(String(item.text || "")) || /点礼包/.test(String(item.title || ""))) return "hourly";
  return "weekly";
}

/**
 * 时段窗起始时刻（北京时间当日 → epoch ms）；无窗返回 null。
 * text 形如 "19:00-20:00" 取窗首；但 2026-12-22 实测全渠道「7点礼包」
 * text 只有一个 "23:59"（那是过期时刻而非窗首），误判会整晚不入库。
 * 故：区间取首时刻；单时刻若与过期时刻同钟点则不是窗首；
 * 标题「N点礼包」可推窗首（6点=18:00、7点=19:00…10点=22:00）。
 */
function windowStartMs(text, nowMs, title = "", overdueMs = null) {
  const bj = new Date(nowMs + 8 * 3600 * 1000);
  const at = (h, min) => Date.UTC(bj.getUTCFullYear(), bj.getUTCMonth(), bj.getUTCDate(), h, min) - 8 * 3600 * 1000;
  const s = String(text || "");
  const range = /(\d{1,2}):(\d{2})\s*[-~至]\s*\d{1,2}:\d{2}/.exec(s);
  if (range) return at(Number(range[1]), Number(range[2]));
  const tm = /(\d{1,2})点礼包/.exec(String(title || ""));
  if (tm) { const n = Number(tm[1]); return at(n < 12 ? n + 12 : n, 0); }
  const m = /(\d{1,2}):(\d{2})/.exec(s);
  if (!m) return null;
  if (overdueMs) {
    const ob = new Date(overdueMs + 8 * 3600 * 1000);
    if (ob.getUTCHours() === Number(m[1]) && ob.getUTCMinutes() === Number(m[2])) return null;
  }
  return at(Number(m[1]), Number(m[2]));
}

/**
 * 解析 419g list → [{code,kind,source,created_at,expires_at}]。
 * 实测规律（2026-12-21 晚）：整点码在时段开始前约 45 分钟就出现在列表，
 * 提前试兑回 333 且烧失败次数，故时段未开始的小时码先不入库（下一轮轮询再收）；
 * 抖音服/支付宝服专属码对微信账号回 331 不属于本区服，默认只收全渠道
 * （REDEEM_419G_ALL_PLATFORMS=1 收全部）；过期时刻用源站 overdue_time。
 */
function parse419Items(list, nowMs = Date.now()) {
  const byCode = new Map();
  for (const it of Array.isArray(list) ? list : []) {
    const code = String(it && it.code || "").trim();
    if (!/^[一-鿿A-Za-z0-9]{4,16}$/.test(code)) continue;
    if (process.env.REDEEM_419G_ALL_PLATFORMS !== "1" && it.platformtitle && it.platformtitle !== "全渠道") continue;
    const overdueMs = Number(it.overdue_time) > 0 ? Number(it.overdue_time) * 1000 : null;
    if (Number(it.overdue) === 1 && overdueMs && overdueMs <= nowMs) continue; // 源站标注已过期
    if (classify419Item(it) === "hourly") {
      const ws = windowStartMs(it.text, nowMs, it.title, overdueMs);
      if (ws && ws > nowMs) continue; // 时段未开始，暂不入库避免提前试兑烧次数
    }
    const prev = byCode.get(code);
    const score = (x) => (x.platformtitle === "全渠道" ? 2 : 0) + (Number(x.create_time) || 0) / 1e12;
    if (!prev || score(it) > score(prev)) byCode.set(code, it);
  }
  return [...byCode.values()]
    .sort((a, b) => (Number(b.create_time) || 0) - (Number(a.create_time) || 0))
    .map((it) => {
      const kind = classify419Item(it);
      const createdMs = (Number(it.create_time) || nowMs / 1000) * 1000;
      const ws = kind === "hourly" ? windowStartMs(it.text, nowMs, it.title, Number(it.overdue_time) > 0 ? Number(it.overdue_time) * 1000 : null) : null;
      return {
        code: String(it.code).trim(),
        kind,
        source: "419g",
        // 小时码条目常提前数小时预置，入库时间取时段起始，避免按预置时间算过期
        created_at: new Date(ws && ws > createdMs ? ws : createdMs).toISOString(),
        expires_at: Number(it.overdue) === 1 && Number(it.overdue_time) > 0 ? Number(it.overdue_time) * 1000 : null,
      };
    });
}

function read419Openid() {
  try {
    const fs = require("fs");
    const path = require("path");
    const p = path.join(__dirname, "..", "data", ".419g-openid");
    const v = fs.readFileSync(p, "utf8").trim();
    return v || null;
  } catch { return null; }
}

async function fetch419Codes({ timeoutMs = 15000, nowMs = Date.now(), openid = undefined } = {}) {
  const entries = [];
  const errors = [];
  if (process.env.REDEEM_419G === "0") return { entries, errors };
  const oid = openid !== undefined ? openid : read419Openid();
  if (!oid) return { entries, errors }; // 未配置 openid 文件则静默跳过
  const throttleMs = isLiveWindow(nowMs) ? 60 * 1000 : 30 * 60 * 1000;
  if (nowMs - game419LastFetch < throttleMs) return { entries, errors };
  game419LastFetch = nowMs;
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    const resp = await fetch(GAME419_API, {
      method: "POST",
      signal: ctrl.signal,
      headers: GAME419_HEADERS,
      body: new URLSearchParams({ id: "2216", openid: oid }),
    });
    if (!resp.ok) { clearTimeout(t); errors.push(`419g HTTP ${resp.status}`); return { entries, errors }; }
    const json = await resp.json().finally(() => clearTimeout(t));
    entries.push(...parse419Items(json && json.data && json.data.list, nowMs));
  } catch (e) {
    errors.push(`419g ${e.message}`);
  }
  return { entries, errors };
}

/* ---------------- nixishidai 小程序渠道（用户提供，无需鉴权） ---------------- */
const NIXI_API = "https://hysj.nixishidai.cn/admin/api/codes.php";
const NIXI_HEADERS = {
  "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 27_2_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.81(0x18005131) NetType/WIFI Language/zh_CN",
  referer: "https://servicewechat.com/wx2e964158173b387e/57/page-frame.html",
  "content-type": "application/json",
};
// 请求克制：直播时段 ≥60s 一次、平时 ≥30 分钟（与 syncIfStale 的 90s 节流叠加）
let nixiLastFetch = 0;

/** nixi 时间串 "2026-12-21 22:20:02"（北京时间）→ epoch ms；解析失败 null */
function parseBjTime(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(String(s || ""));
  if (!m) return null;
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) - 8 * 3600 * 1000;
}

/**
 * nixi 条目分类：按 expire-create 跨度——整点码当晚 23:59 过期（<2 天）、
 * 周码约 7 天、长期码过期年份为 2030/2056/2080。无过期时刻时看时段窗。
 */
function classifyNixiItem(item) {
  const c = parseBjTime(item && item.create_time);
  const e = parseBjTime(item && item.expire_time);
  if (c && e && e > c) {
    const span = e - c;
    if (span <= 2 * 24 * 3600 * 1000) return "hourly";
    if (span <= 14 * 24 * 3600 * 1000) return "weekly";
    return "long";
  }
  if (/\d{1,2}:\d{2}/.test(String(item && item.description || ""))) return "hourly";
  return "unknown";
}

/** 小时码有效过期点：源站标当晚 23:59，但实测次日上午仍可兑，取次日 12:00（北京时间） */
function hourlyGraceExpiryMs(createdMs) {
  const bj = new Date(createdMs + 8 * 3600 * 1000);
  const addDay = bj.getUTCHours() >= 12 ? 1 : 0;
  return Date.UTC(bj.getUTCFullYear(), bj.getUTCMonth(), bj.getUTCDate() + addDay, 12, 0, 0) - 8 * 3600 * 1000;
}

/**
 * 解析 nixi 列表 → [{code,kind,source,created_at,expires_at}]。
 * 过滤：is_active!=1、已过有效过期点、时段窗未开始的预置小时码（防提前试兑烧次数）。
 */
function parseNixiItems(list, nowMs = Date.now()) {
  const out = [];
  const seen = new Set();
  for (const it of Array.isArray(list) ? list : []) {
    const code = String(it && it.code || "").trim();
    if (!/^[一-鿿A-Za-z0-9]{4,16}$/.test(code) || seen.has(code)) continue;
    if (it.is_active != null && Number(it.is_active) !== 1) continue;
    const kind = classifyNixiItem(it);
    const createdMs = parseBjTime(it.create_time) || nowMs;
    const srcExpireMs = parseBjTime(it.expire_time);
    let expiresAt = null;
    if (kind === "hourly") expiresAt = Math.max(srcExpireMs || 0, hourlyGraceExpiryMs(createdMs));
    else if (kind !== "long") expiresAt = srcExpireMs;
    if (expiresAt && expiresAt <= nowMs) continue; // 已过期不入库
    if (kind === "hourly") {
      const ws = windowStartMs(it.description, nowMs, "", srcExpireMs);
      // 时段未开始（今晚稍后）暂不收；次日上午昨晚码的窗在今晚属误判，不拦
      if (ws && ws > nowMs && ws - nowMs <= 6 * 3600 * 1000) continue;
    }
    seen.add(code);
    out.push({
      code, kind, source: "nixi",
      created_at: new Date(createdMs).toISOString(),
      expires_at: expiresAt,
    });
  }
  return out.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
}

async function fetchNixiCodes({ timeoutMs = 15000, nowMs = Date.now(), channels = null } = {}) {
  const entries = [];
  const errors = [];
  if (process.env.REDEEM_NIXI === "0") return { entries, errors };
  // 默认只收 official（全渠道）；alipay/douyin 专属码对微信账号回 331 不试
  const chans = channels || (process.env.REDEEM_NIXI_ALL_CHANNELS === "1"
    ? ["official", "alipay", "douyin"] : ["official"]);
  const throttleMs = isLiveWindow(nowMs) ? 60 * 1000 : 30 * 60 * 1000;
  if (nowMs - nixiLastFetch < throttleMs) return { entries, errors };
  nixiLastFetch = nowMs;
  const seen = new Set();
  for (const ch of chans) {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), timeoutMs);
      const resp = await fetch(`${NIXI_API}?channel=${encodeURIComponent(ch)}`, {
        signal: ctrl.signal,
        headers: NIXI_HEADERS,
      });
      if (!resp.ok) { clearTimeout(t); errors.push(`nixi ${ch} HTTP ${resp.status}`); continue; }
      const json = await resp.json().finally(() => clearTimeout(t));
      for (const e of parseNixiItems(json, nowMs)) {
        if (!seen.has(e.code)) { seen.add(e.code); entries.push(e); }
      }
    } catch (e) {
      errors.push(`nixi ${ch} ${e.message}`);
    }
  }
  return { entries, errors };
}

async function fetchOfficialCodes({ timeoutMs = 15000, pages = OFFICIAL_PAGES, forumPages = FORUM_PAGES } = {}) {
  const found = [];
  const hourly = [];
  const errors = [];
  const jobs = [
    ...pages.map((url) => ({ url, hourly: false })),
    // 论坛页只在直播时段抓（小时码 15 分钟窗口），非直播时段不增加请求
    ...(isLiveWindow() ? forumPages.map((url) => ({ url, hourly: true })) : []),
  ];
  for (const { url, hourly: isHourly } of jobs) {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), timeoutMs);
      const resp = await fetch(url, {
        signal: ctrl.signal,
        headers: { "user-agent": "Mozilla/5.0 (compatible; garden-redeem-collector/1.0)" },
      });
      if (!resp.ok) { clearTimeout(t); errors.push(`${url} HTTP ${resp.status}`); continue; }
      // 正文读取也受同一超时约束（此前 clearTimeout 太早，text() 可无限挂）
      const html = await resp.text().finally(() => clearTimeout(t));
      for (const c of parseCodesFromText(html)) {
        if (isHourly) { if (!hourly.includes(c) && !found.includes(c)) hourly.push(c); }
        else if (!found.includes(c)) found.push(c);
      }
    } catch (e) {
      errors.push(`${url} ${e.message}`);
    }
  }
  const mini = await fetchMiniProgramCodes({ timeoutMs });
  errors.push(...mini.errors);
  const g419 = await fetch419Codes({ timeoutMs });
  errors.push(...g419.errors);
  const nixi = await fetchNixiCodes({ timeoutMs });
  errors.push(...nixi.errors);
  return { codes: found, hourlyCodes: hourly, entries: [...g419.entries, ...nixi.entries, ...mini.entries], errors };
}

module.exports = {
  OFFICIAL_PAGES, FORUM_PAGES, isLiveWindow, parseCodesFromText, fetchOfficialCodes,
  MINIPROGRAM_MIDS, classifyMiniTitle, parseMiniProgramPosts, fetchMiniProgramCodes,
  classify419Item, parse419Items, fetch419Codes,
  classifyNixiItem, parseNixiItems, fetchNixiCodes,
};
