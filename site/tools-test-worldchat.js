"use strict";
/* worldchat 离线回归：频次投票过滤闲聊误抓（2026-12-20 首晚实跑教训） */
const assert = require("assert");
const WC = require("./lib/worldchat");

const live = { live: true };

// 首晚 19:17 实抓的闲聊短语：各出现一次，不应入库
const junk = [
  "最近应该热不起来", "我下面是个帅哥", "我也以为你小号", "我准备来问你的",
  "会不会是渠道服", "不知道怎么弄的", "渠道服的区号靠前", "佛系不摆烂公会",
];
let ranked = WC.rankCandidates(junk, live);
assert.strictEqual(WC.acceptedCandidates(ranked).length, 0, "单次闲聊短语不应入库");

// 真直播码被多人重复刷：应入库且排第一
const withCode = [...junk,
  "冬庭拾趣花影从容", "冬庭拾趣花影从容 快兑", "冬庭拾趣花影从容",
  "有人知道吗", "冬庭拾趣花影从容！！",
];
ranked = WC.rankCandidates(withCode, live);
const accepted = WC.acceptedCandidates(ranked);
assert.strictEqual(accepted.length, 1);
assert.strictEqual(accepted[0].code, "冬庭拾趣花影从容");
assert.ok(accepted[0].count >= 3);

// 显式「兑换码 XXX」出现一次即可入库
ranked = WC.rankCandidates(["兑换码：深秋谁为花添衣", ...junk], live);
assert.ok(WC.acceptedCandidates(ranked).some((r) => r.code === "深秋谁为花添衣"));

// 只重复 2 次不够
ranked = WC.rankCandidates(["秋花灼灼映篱墙", "秋花灼灼映篱墙", ...junk], live);
assert.strictEqual(WC.acceptedCandidates(ranked).length, 0);

// 非直播时段：整条刷码不取（显式仍取）
assert.deepStrictEqual(WC.extractCodesFromText("冬庭拾趣花影从容", { live: false }), []);
assert.ok(WC.extractCodesFromText("兑换码 冬庭拾趣花影从容", { live: false }).length >= 1);

// 北京时间换算
assert.strictEqual(WC.beijingHour(Date.UTC(2026, 11, 20, 11, 0)), 19);
assert.strictEqual(WC.isLiveWindow(Date.UTC(2026, 11, 20, 11, 0)), true);
assert.strictEqual(WC.isLiveWindow(Date.UTC(2026, 11, 20, 3, 0)), false);

console.log("tools-test-worldchat: all passed");
