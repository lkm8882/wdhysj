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
  return { codes: found, hourlyCodes: hourly, entries: mini.entries, errors };
}

module.exports = {
  OFFICIAL_PAGES, FORUM_PAGES, isLiveWindow, parseCodesFromText, fetchOfficialCodes,
  MINIPROGRAM_MIDS, classifyMiniTitle, parseMiniProgramPosts, fetchMiniProgramCodes,
};
