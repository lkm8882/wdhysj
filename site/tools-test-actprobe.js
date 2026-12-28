"use strict";
/* 离线测试：活动探测 diff/新活动识别/未覆盖玩法提示 */
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { probe, diffActs, isKnown, capDetail } = require("./lib/actprobe");

const acts = [
  { batchId: 1, tmpType: 10, name: "莳花纪闻", ems: Date.now() + 86400000, taskCount: 5, boxCount: 2, shopCount: 0, orderCount: 0 },
  { batchId: 2, tmpType: 99, name: "全新节日活动", ems: Date.now() + 86400000, taskCount: 3, boxCount: 1, shopCount: 4, orderCount: 2 },
  { batchId: 3, tmpType: 20, name: "普通任务活动", ems: 0, taskCount: 2, boxCount: 0, shopCount: 0, orderCount: 0 },
];

assert.strictEqual(isKnown(acts[0]), true);
assert.strictEqual(isKnown(acts[1]), false);
assert.strictEqual(isKnown({ name: "花灵双倍加成二轮六期第1周" }), true, "4401双倍加成已被花灵派遣通用覆盖");

const first = diffActs(acts, {});
assert.strictEqual(first.fresh.length, 3, "首次全部为新活动");
assert.strictEqual(first.uncovered.length, 1, "带商店/订单的未覆盖活动 1 个");
assert.strictEqual(first.uncovered[0].name, "全新节日活动");

const second = diffActs(acts, first.nextSeen);
assert.strictEqual(second.fresh.length, 0, "第二轮无新活动");

const logs = [];
const file = path.join(os.tmpdir(), `act-probe-test-${process.pid}.json`);
probe(acts, (l) => logs.push(l), file);
assert.ok(logs.some((l) => l.includes("进行中 3 个")), "清单日志");
assert.ok(logs.some((l) => l.includes("🆕 新活动「全新节日活动」")), "新活动日志");
const saved = JSON.parse(fs.readFileSync(file, "utf8"));
assert.strictEqual(saved.current.length, 3);
assert.strictEqual(Object.keys(saved.seen).length, 3);
logs.length = 0;
probe(acts, (l) => logs.push(l), file);
assert.ok(!logs.some((l) => l.includes("🆕")), "重复探测不重复报新");
assert.ok(logs.some((l) => l.includes("⚠️ 未覆盖玩法")), "未覆盖玩法持续提示");
fs.unlinkSync(file);

// 未覆盖活动留 desc+模板明细（商店价格评估），已覆盖活动不留；超大明细截断
const withDetail = diffActs([
  { batchId: 9, tmpType: 6801, name: "二合活动跨服", ems: Date.now() + 86400000, taskCount: 1, boxCount: 4, shopCount: 1, orderCount: 0, desc: "合成玩法", tpl: { shops: [{ 0: 1, 1: 100 }] } },
  { batchId: 10, tmpType: 10, name: "莳花纪闻", ems: Date.now() + 86400000, taskCount: 1, boxCount: 0, shopCount: 1, orderCount: 0, desc: "x", tpl: { shops: [1] } },
], {});
assert.strictEqual(withDetail.snapshot[0].desc, "合成玩法");
assert.deepStrictEqual(withDetail.snapshot[0].detail, { shops: [{ 0: 1, 1: 100 }] });
assert.strictEqual(withDetail.snapshot[1].detail, undefined, "已覆盖活动不留明细");
assert.ok(capDetail({ shops: "x".repeat(5000) }).truncated.length === 4000, "超大明细截断");
assert.strictEqual(capDetail(undefined), undefined);

console.log("actprobe tests passed");
