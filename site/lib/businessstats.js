"use strict";
/**
 * businessstats.js — 经营统计对外视图
 *
 * 与上游面板 GET /api/accounts/:id/business-statistics 同构，前端可以照抄渲染逻辑。
 * 数据源：account_stats 表（按天一行，由 stats.js 在挂机过程中累加后 flush 写入）。
 *
 * 一次返回四个时间维度（日 / 周 / 月 / 总），和上游一样 —— 上游的 ?range=day 参数
 * 只是缓存键，返回体里四个维度始终齐全，所以这里也忽略 range。
 */
const { db } = require("./db");

/** 指标顺序必须和上游一致，前端按这个顺序渲染表格 */
const ITEMS = [
  ["gld", "金币"],
  ["exp", "经验"],
  ["dmd", "钻石"],
  ["speed_up_card", "加速卡"],
  ["flower_shop_coin", "花坊币"],
  ["flower_harvest_num", "收花数"],
  ["flower_art_sell_num", "花艺品售出"],
  ["order_flower_finish_num", "花艺订单完成"],
  ["order_palace_finish_num", "花神殿订单完成"],
  ["order_customer_finish_num", "顾客订单完成"],
  ["order_satin_finish_num", "缎带订单完成"],
  ["satin", "缎带"],
  ["order_decorate_finish_num", "装饰订单完成"],
  ["wood", "木材"],
];

const pad = (n) => String(n).padStart(2, "0");
/** Date → 'YYYY-MM-DD'（本地时区，stat_date 也是本地日期） */
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** 今天 / 本周（周一起）/ 本月 的日期边界 */
function bounds() {
  const now = new Date();
  const day = ymd(now);
  // getDay(): 0=周日 … 6=周六；换算成「距本周一几天」
  const dow = (now.getDay() + 6) % 7;
  const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - dow);
  const sunday = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + 6);
  const monthFirst = new Date(now.getFullYear(), now.getMonth(), 1);
  const monthLast = new Date(now.getFullYear(), now.getMonth() + 1, 0);
  return {
    day,
    weekStart: ymd(monday),
    weekEnd: ymd(sunday),
    monthStart: ymd(monthFirst),
    monthEnd: ymd(monthLast),
  };
}

/** 一条 SQL 同时算出 14 指标 × 4 维度，避免查四遍。SQL 恒定，预编译一次复用
 * （总览每次打开都走这里，旧写法每次现拼 SQL + prepare）。 */
const aggregateStmt = (() => {
  const cols = ITEMS.map(([k]) => [
    `COALESCE(SUM(CASE WHEN stat_date = ? THEN ${k} ELSE 0 END), 0) AS ${k}_day`,
    `COALESCE(SUM(CASE WHEN stat_date >= ? THEN ${k} ELSE 0 END), 0) AS ${k}_week`,
    `COALESCE(SUM(CASE WHEN stat_date >= ? THEN ${k} ELSE 0 END), 0) AS ${k}_month`,
    `COALESCE(SUM(${k}), 0) AS ${k}_total`,
  ].join(",\n  ")).join(",\n  ");
  return db.prepare(`SELECT\n  ${cols}\nFROM account_stats\nWHERE account_id = ?`);
})();

function aggregate(accountId, b) {
  const params = [];
  for (let i = 0; i < ITEMS.length; i++) params.push(b.day, b.weekStart, b.monthStart);
  params.push(accountId);
  return aggregateStmt.get(...params) || {};
}

/**
 * 某账号的经营统计。
 * @param {object} account accounts 表的一行
 * @returns {{account:object, periods:object, items:object[]}}
 */
function getBusinessStatistics(account) {
  const b = bounds();
  const row = aggregate(account.id, b);
  return {
    account: {
      id: account.id,
      game_user: account.game_user,
      // 游戏内昵称：挂机连上时从登录块 166 字段 4 记下来的（形如 "s1234.示例昵称"）；
      // 没跑过挂机的老账号还没有，回落到备注名
      game_nick: account.game_nick || account.label || account.game_user,
    },
    periods: {
      d: b.day,
      w: `${b.weekStart} ~ ${b.weekEnd}`,
      m: `${b.monthStart} ~ ${b.monthEnd}`,
      t: "全部",
    },
    items: ITEMS.map(([key, label]) => ({
      key,
      label,
      day: Number(row[`${key}_day`] || 0),
      week: Number(row[`${key}_week`] || 0),
      month: Number(row[`${key}_month`] || 0),
      total: Number(row[`${key}_total`] || 0),
    })),
  };
}

const dailyStmt = db.prepare(
  "SELECT * FROM account_stats WHERE account_id = ? ORDER BY stat_date DESC LIMIT ?"
);

/** 原始按天明细（前端画折线图用） */
function getDailySeries(accountId, limit = 30) {
  const rows = dailyStmt.all(accountId, Math.max(1, Math.min(365, Number(limit) || 30)));
  return rows.reverse().map((r) => {
    const o = { stat_date: r.stat_date };
    for (const [k] of ITEMS) o[k] = Number(r[k] || 0);
    return o;
  });
}

module.exports = { ITEMS, getBusinessStatistics, getDailySeries, bounds };
