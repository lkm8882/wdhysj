"use strict";
/** tools-test-insights.js — 报表页接口离线回归（纯函数 + 路由注册形状，不写业务数据） */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

let passed = 0;
function check(name, cond, extra = "") {
  if (!cond) throw new Error(`FAIL ${name} ${extra}`);
  passed++;
  console.log(`  ✓ ${name}`);
}

const ins = require("./v2/insights");

/* 模块健康度解析 */
const log = [
  "[16:00:01] [engine-v2] 执行模块 种花配置",
  "[16:00:02] [engine-v2] 执行模块 种花配置",
  "[16:00:03] [engine-v2] 每日任务 今日已上限（已完成），跳过",
  "[16:00:04] [engine-v2] 培育配置 连续异常 3 次，退避中（42 分钟后重试），跳过",
  "[16:00:05] [engine-v2] 执行模块 珍珠配置",
].join("\n");
const health = ins.parseModuleHealth(log, {
  "种花配置": true, "每日任务": true, "培育配置": true, "珍珠配置": true,
  "好友偷花": true, "礼包与材料商店": false,
});
const byName = Object.fromEntries(health.map((m) => [m.name, m]));
check("执行次数计数", byName["种花配置"].runs === 2 && byName["种花配置"].status === "ok");
check("今日上限状态", byName["每日任务"].status === "capped" && byName["每日任务"].capped === 1);
check("退避状态与分钟数", byName["培育配置"].status === "backoff" && byName["培育配置"].lastBackoffMin === 42);
check("开启未执行为 idle", byName["好友偷花"].status === "idle");
check("关闭模块为 off", byName["礼包与材料商店"].status === "off");
check("异常排前面", health[0].status === "backoff");

/* 昨夜直播码窗口 */
const win = ins.lastNightWindow(new Date(2026, 11, 26, 9, 0, 0));
check("窗口为昨18点到今1点",
  new Date(win.start).getDate() === 25 && new Date(win.start).getHours() === 18 &&
  new Date(win.end).getDate() === 26 && new Date(win.end).getHours() === 1);

/* 活动日历：常驻占位日期不当截止、按剩余天数排序 */
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "actprobe-"));
const probeFile = path.join(tmp, "act-probe.json");
const now = Date.now();
fs.writeFileSync(probeFile, JSON.stringify({
  updatedAt: new Date(now).toISOString(),
  current: [
    { name: "常驻活动", tmpType: 1, endsAt: "2054-03-12T16:00:00.000Z", known: true },
    { name: "明天结束", tmpType: 2, endsAt: new Date(now + 86400e3).toISOString(), known: false, shopCount: 1 },
    { name: "下周结束", tmpType: 3, endsAt: new Date(now + 7 * 86400e3).toISOString(), known: false },
  ],
  seen: { "2|明天结束": { name: "明天结束", firstSeen: new Date(now - 86400e3).toISOString() } },
}));
process.env.ACT_PROBE_FILE = probeFile;
const cal = ins.activitiesCalendar(now);
check("常驻活动 daysLeft 为 null", cal.activities.find((a) => a.name === "常驻活动").daysLeft === null);
check("即将结束排第一", cal.activities[0].name === "明天结束" && cal.activities[0].daysLeft === 1);
check("带商店未覆盖为 review", cal.activities[0].coverage === "review");
check("近7天新活动", cal.newRecent.length === 1 && cal.newRecent[0].name === "明天结束");
delete process.env.ACT_PROBE_FILE;

/* 路由注册形状 */
const routes = [];
ins.registerInsights(
  { get: (p) => routes.push(p) },
  { sched: null, requireUser: () => {}, ownedAccount: () => {}, ok: () => {}, clampInt: (v, lo, hi, d) => d }
);
check("注册 7 条只读路由", routes.length === 7 && routes.every((p) => p.startsWith("/api/v2/")), routes.join(","));

/* 只读数据形状（真实库只读查询，不写） */
const analysis = ins.redeemAnalysis();
check("兑换分析形状", typeof analysis.totals.codes === "number" && Array.isArray(analysis.bySource));

console.log(`insights 测试通过 ${passed} 项`);
