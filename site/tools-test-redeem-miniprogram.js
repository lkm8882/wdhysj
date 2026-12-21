"use strict";
/** 离线测试：小程序渠道解析/分类/新鲜度过滤（不联网） */
const assert = require("assert");
const { classifyMiniTitle, parseMiniProgramPosts } = require("./lib/redeemcollect");

const now = Date.parse("2026-12-21T22:50:00+08:00");
const sec = (iso) => Math.floor(Date.parse(iso) / 1000);

// 分类
assert.strictEqual(classifyMiniTitle("12.17-12.23周码(每7天更新)", 2103), "weekly");
assert.strictEqual(classifyMiniTitle("长期有效（全渠道）", 2082), "long");
assert.strictEqual(classifyMiniTitle("21点抖音礼包(21:45-21:59)", 2103), "hourly");
assert.strictEqual(classifyMiniTitle("6.5新增", 2082), "unknown");

// 新鲜小时码/周码保留，过期丢弃，长期码不过期
const posts = [
  { title: "21点抖音礼包", text: "冬庭拾趣花影从容", modified: sec("2026-12-21T21:50:00+08:00") },
  { title: "21点抖音礼包", text: "一花知秋温柔依旧", modified: sec("2026-05-14T18:35:57+08:00") },
  { title: "周码(每7天更新)", text: "花间纳夏静待美好", modified: sec("2026-12-18T10:30:42+08:00") },
  { title: "周码(每7天更新)", text: "过期周码示例文字", modified: sec("2026-06-18T10:30:42+08:00") },
  { title: "长期有效", text: "杨紫666", modified: sec("2026-03-05T13:41:08+08:00") },
  { title: "新增", text: "不是码的长文本内容超过十六个字啊呀", modified: sec("2026-12-21T10:00:00+08:00") },
  { title: "新增", text: "冬庭拾趣花影从容", modified: sec("2026-12-21T10:00:00+08:00") }, // 重复去重
];
const out = parseMiniProgramPosts(posts, 2103, now);
assert.deepStrictEqual(out.map((e) => [e.code, e.kind]), [
  ["冬庭拾趣花影从容", "hourly"],
  ["花间纳夏静待美好", "weekly"],
  ["杨紫666", "long"],
]);
assert.ok(out.every((e) => e.source === "miniprogram" && e.created_at));

console.log("tools-test-redeem-miniprogram OK");
