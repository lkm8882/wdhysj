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

// 探针层（2026-12-21 第二晚 0/4）：真码只出现 1 次也要能试兑，闲聊词过滤
const probeMsgs = [
  { text: "折叶为舟载香而去", idx: 100 },
  { text: "冬至将临精灵花信", idx: 101 },
  { text: "不进公会别加好友", idx: 102 },
  { text: "谢谢宝摸满下车啦", idx: 103 },
  { text: "是啥啊姐妹们", idx: 104 },
  { text: "求冬至花灵搭子", idx: 105 },
  { text: "咏花成诗情满冬日", idx: 106 },
];
ranked = WC.rankCandidates(probeMsgs, live);
const probes = WC.probeCandidates(ranked);
assert.deepStrictEqual(
  probes.map((r) => r.code).sort(),
  ["冬至将临精灵花信", "咏花成诗情满冬日", "折叶为舟载香而去"].sort(),
  "探针应只取整条 8 字非闲聊候选",
);
// 句子中夹的 8 字词元不是整条刷码，不探针
ranked = WC.rankCandidates([{ text: "快兑 冬庭拾趣花影从容 谢谢", idx: 200 }], live);
assert.strictEqual(WC.probeCandidates(ranked).length, 0, "非整条消息不探针");
// 探针限量且按新旧排序
ranked = WC.rankCandidates([
  { text: "春风十里不如花开", idx: 1 },
  { text: "夏雨初晴荷香满塘", idx: 2 },
  { text: "秋月无边桂子飘香", idx: 3 },
  { text: "冬雪初融梅影横窗", idx: 4 },
], live);
const capped = WC.probeCandidates(ranked);
assert.strictEqual(capped.length, 3);
assert.strictEqual(capped[0].code, "冬雪初融梅影横窗");

// 换花广告（2026-12-25 实跑）：重复刷也不入库，显式标注仍放行
const ads = ["花展换四组流萤", "双倍换桃云木香花", "谁有流萤我换点", "每天有满满花灵摸"];
ranked = WC.rankCandidates([...ads, ...ads, ...ads, ...ads], live);
assert.strictEqual(WC.acceptedCandidates(ranked).length, 0, "换花广告重复刷不应入库");
assert.strictEqual(WC.probeCandidates(ranked).length, 0, "换花广告不应探针");
ranked = WC.rankCandidates(["兑换码：花展换四组流萤"], live);
assert.ok(WC.acceptedCandidates(ranked).some((r) => r.code === "花展换四组流萤"), "显式标注仍放行");
// 真码形态不受影响
ranked = WC.rankCandidates(["一枝春信潜到篱门", "一枝春信潜到篱门", "一枝春信潜到篱门"], live);
assert.strictEqual(WC.acceptedCandidates(ranked).length, 1);

console.log("tools-test-worldchat: all passed");
