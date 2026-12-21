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
  return { codes: found, hourlyCodes: hourly, errors };
}

module.exports = { OFFICIAL_PAGES, FORUM_PAGES, isLiveWindow, parseCodesFromText, fetchOfficialCodes };
