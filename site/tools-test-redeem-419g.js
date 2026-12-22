"use strict";
/** 离线测试：419g 渠道解析/分类/去重/过期过滤（不联网） */
const assert = require("assert");
const { classify419Item, parse419Items } = require("./lib/redeemcollect");

const now = Date.parse("2026-12-21T23:05:00+08:00");
const sec = (iso) => Math.floor(Date.parse(iso) / 1000);

assert.strictEqual(classify419Item({ overdue: 1, title: "10点礼包", text: "22:19-22:34" }), "hourly");
assert.strictEqual(classify419Item({ overdue: 1, title: "12.21期礼包04", text: "20:30-21:30" }), "hourly");
assert.strictEqual(classify419Item({ overdue: 1, title: "12.16期礼包", text: "" }), "weekly");
assert.strictEqual(classify419Item({ overdue: 0, title: "代言人礼包04", text: "" }), "long");

const list = [
  { code: "迎新纳福花送吉祥", title: "10点礼包", text: "22:19-22:34", platformtitle: "全渠道", overdue: 1, overdue_time: sec("2026-12-21T23:59:59+08:00"), create_time: sec("2026-12-21T21:42:00+08:00") },
  { code: "冬庭拾趣花影从容", title: "12.16期礼包（抖）", text: "", platformtitle: "抖音服", overdue: 1, overdue_time: sec("2026-12-22T23:59:59+08:00"), create_time: sec("2026-12-16T09:11:00+08:00") },
  { code: "冬庭拾趣花影从容", title: "12.16期礼包", text: "", platformtitle: "全渠道", overdue: 1, overdue_time: sec("2026-12-22T23:59:59+08:00"), create_time: sec("2026-12-16T09:10:00+08:00") },
  { code: "杨紫666", title: "代言人礼包04", text: "", platformtitle: "全渠道", overdue: 0, overdue_time: 57599, create_time: sec("2026-02-14T08:37:00+08:00") },
  { code: "过期小时码示例", title: "8点礼包", text: "20:03-20:18", platformtitle: "全渠道", overdue: 1, overdue_time: sec("2026-12-20T23:59:59+08:00"), create_time: sec("2026-12-20T19:33:00+08:00") },
  { code: "不是码的长文本内容超过十六个字啊呀", title: "x", text: "", platformtitle: "全渠道", overdue: 0, overdue_time: 0, create_time: sec("2026-12-21T10:00:00+08:00") },
  // 抖音服专属码默认过滤（微信账号 331）
  { code: "远客归来花引清柔", title: "9点礼包", text: "21:48-22:03", platformtitle: "抖音服", overdue: 1, overdue_time: sec("2026-12-21T23:59:59+08:00"), create_time: sec("2026-12-21T21:05:00+08:00") },
  // 时段未开始的预置码暂不入库（提前试兑 333 烧次数）
  { code: "明晚预置整点码", title: "10点礼包", text: "23:30-23:45", platformtitle: "全渠道", overdue: 1, overdue_time: sec("2026-12-21T23:59:59+08:00"), create_time: sec("2026-12-21T22:40:00+08:00") },
];
const out = parse419Items(list, now);
assert.deepStrictEqual(out.map((e) => [e.code, e.kind]), [
  ["迎新纳福花送吉祥", "hourly"],
  ["冬庭拾趣花影从容", "weekly"],
  ["杨紫666", "long"],
]);
assert.ok(out.every((e) => e.source === "419g" && e.created_at));
assert.strictEqual(out[0].expires_at, Date.parse("2026-12-21T23:59:59+08:00")); // 源站过期时刻
assert.strictEqual(out[2].expires_at, null); // 长期码无过期

// 2026-12-22 实测：全渠道「7点礼包」text 只有过期时刻 "23:59"，窗首须由标题推 19:00
const tonight = [{ code: "今晚七点整点码", title: "7点礼包", text: "23:59", platformtitle: "全渠道", overdue: 1, overdue_time: sec("2026-12-22T23:59:59+08:00"), create_time: sec("2026-12-22T09:23:00+08:00") }];
assert.strictEqual(parse419Items(tonight, Date.parse("2026-12-22T18:40:00+08:00")).length, 0); // 时段未开始暂缓
const at19 = parse419Items(tonight, Date.parse("2026-12-22T19:01:00+08:00"));
assert.strictEqual(at19.length, 1);
assert.strictEqual(at19[0].kind, "hourly");
assert.strictEqual(at19[0].created_at, new Date(Date.parse("2026-12-22T19:00:00+08:00")).toISOString());

console.log("tools-test-redeem-419g OK");
