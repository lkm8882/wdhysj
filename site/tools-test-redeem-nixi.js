"use strict";
/** 离线测试：nixishidai 渠道解析/分类/去重/过期过滤（不联网） */
const assert = require("assert");
const { classifyNixiItem, parseNixiItems } = require("./lib/redeemcollect");

const now = Date.parse("2026-12-21T23:15:00+08:00");

assert.strictEqual(classifyNixiItem({ description: "22:19-22:34", create_time: "2026-12-21 22:20:02", expire_time: "2026-12-21 23:59:59" }), "hourly");
assert.strictEqual(classifyNixiItem({ description: "", create_time: "2026-12-21 19:02:02", expire_time: "2026-12-21 23:59:59" }), "hourly"); // 19点码无时段窗
assert.strictEqual(classifyNixiItem({ description: "元宝X50", create_time: "2026-12-16 10:39:30", expire_time: "2026-12-22 23:59:59" }), "weekly");
assert.strictEqual(classifyNixiItem({ description: "暂无描述", create_time: "2026-05-25 11:52:23", expire_time: "2080-05-25 23:59:59" }), "long");

const list = [
  { id: 4176, code: "迎新纳福花送吉祥", description: "22:19-22:34", create_time: "2026-12-21 22:20:02", expire_time: "2026-12-21 23:59:59", is_active: 1 },
  { id: 4102, code: "冬庭拾趣花影从容", description: "元宝X50、加速卡X10、花坊币X10", create_time: "2026-12-16 10:39:30", expire_time: "2026-12-22 23:59:59", is_active: 1 },
  { id: 938, code: "HUA520", description: "暂无描述", create_time: "2026-05-25 11:52:23", expire_time: "2080-05-25 23:59:59", is_active: 1 },
  // 重复码去重
  { id: 4103, code: "冬庭拾趣花影从容", description: "元宝X50", create_time: "2026-12-16 10:39:30", expire_time: "2026-12-22 23:59:59", is_active: 1 },
  // 昨晚小时码：源站过期且过次日中午宽限 → 过滤
  { id: 4000, code: "昨晚整点码示例", description: "22:19-22:34", create_time: "2026-12-20 22:20:02", expire_time: "2026-12-20 23:59:59", is_active: 1 },
  // 已过期周码 → 过滤
  { id: 3900, code: "上周周礼包示例", description: "元宝X50", create_time: "2026-12-09 10:39:30", expire_time: "2026-12-15 23:59:59", is_active: 1 },
  // 未激活 → 过滤
  { id: 3800, code: "未激活码示例一", description: "", create_time: "2026-12-21 20:00:00", expire_time: "2080-01-01 00:00:00", is_active: 0 },
  // 时段未开始的预置小时码 → 暂不入库
  { id: 4200, code: "明晚预置整点码", description: "23:30-23:45", create_time: "2026-12-21 23:00:00", expire_time: "2026-12-21 23:59:59", is_active: 1 },
];
const out = parseNixiItems(list, now);
assert.deepStrictEqual(out.map((e) => [e.code, e.kind]), [
  ["迎新纳福花送吉祥", "hourly"],
  ["冬庭拾趣花影从容", "weekly"],
  ["HUA520", "long"],
]);
assert.ok(out.every((e) => e.source === "nixi" && e.created_at));
// 小时码过期点取次日中午宽限（实测次日上午仍可兑），而非源站当晚 23:59
assert.strictEqual(out[0].expires_at, Date.parse("2026-12-22T12:00:00+08:00"));
assert.strictEqual(out[1].expires_at, Date.parse("2026-12-22T23:59:59+08:00")); // 周码用源站过期
assert.strictEqual(out[2].expires_at, null); // 长期码无过期

// 次日上午仍收昨晚小时码（宽限期内）
const morning = parseNixiItems([list[0]], Date.parse("2026-12-22T09:00:00+08:00"));
assert.strictEqual(morning.length, 1);

console.log("tools-test-redeem-nixi OK");
