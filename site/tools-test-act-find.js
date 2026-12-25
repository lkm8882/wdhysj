"use strict";

// findAct 回归：活动批次名与玩法名不一致时按 desc 兜底，
// 如「二合活动跨服第*期(每日新)」desc=田园奇趣()，田园奇趣模块此前每轮误报未开放。
const assert = require("node:assert/strict");
const { findAct } = require("./lib/gamestate");

const now = Date.now();
function sessionWith(acts) {
  const map = {};
  const tmp = {};
  acts.forEach((a, i) => {
    const bid = 1000 + i;
    const tid = 2000 + i;
    map[bid] = { 0: bid, 1: tid, 2: a.tmpType || 0, 5: now - 1000, 7: now + 86400000 };
    tmp[tid] = { 0: tid, 1: a.name, 2: a.desc || "", 3: a.tmpType || 0 };
  });
  return { loginData: { 23: { 0: map, 1: tmp } } };
}

const s = sessionWith([
  { name: "二合活动跨服第*期(每日新)", desc: "田园奇趣()", tmpType: 6801 },
  { name: "星辉映礼", desc: "26圣诞付费抽奖(12.24-1.3)", tmpType: 5321 },
  { name: "田园奇趣第9期", desc: "", tmpType: 6801 },
]);

// 名字命中优先于 desc 命中（同关键字两处都有时取名字命中的批次）
assert.equal(findAct(s, "田园").name, "田园奇趣第9期");
// 只有 desc 命中的活动也能找到
const s2 = sessionWith([{ name: "二合活动跨服第*期(每日新)", desc: "田园奇趣()", tmpType: 6801 }]);
assert.equal(findAct(s2, "田园", "奇趣", "奇奇", "二合").tmpType, 6801);
assert.equal(findAct(s2, "田园").tmpType, 6801);
// 无命中仍返回 null
assert.equal(findAct(s, "不存在的活动"), null);

console.log("act-find ok");
