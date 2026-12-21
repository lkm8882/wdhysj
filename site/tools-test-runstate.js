"use strict";
// runstate 持久化 + 模块轮换/节流离线测试（2026-12-21 运行数据优化）
process.env.GARDEN_RUNSTATE_FILE = require("path").join(require("os").tmpdir(), `runstate-test-${process.pid}.json`);
const assert = require("assert");
const rs = require("./lib/runstate");

// 节流
assert.strictEqual(rs.throttled("k1", 60000), false);
rs.mark("k1");
assert.strictEqual(rs.throttled("k1", 60000), true);
assert.strictEqual(rs.throttled("k1", 0), false);

// 当日标记
assert.strictEqual(rs.isToday("d1"), false);
rs.markToday("d1");
assert.strictEqual(rs.isToday("d1"), true);
rs.set("d2", { day: "2000-1-1" });
assert.strictEqual(rs.isToday("d2"), false);

// 过期条目
rs.set("exp", { until: Date.now() - 1000 });
assert.strictEqual(rs.get("exp"), null);
rs.set("alive", { until: Date.now() + 60000, v: 1 });
assert.strictEqual(rs.get("alive").v, 1);

// 每日跳过落盘后新进程可读（同文件重读）
const engine = require("./lib/engine");
engine.markDailySkip("999:testMod", "今日已上限");
delete require.cache[require.resolve("./lib/runstate")];
const rs2 = require("./lib/runstate");
assert.ok(rs2.get("dailySkip:999:testMod"), "dailySkip persisted");

// 模块轮换：头部优先，其余从游标开始
const ev2 = require("./lib/engine-v2");
const ids = ["landPlant", "zooFull", "mail", "actGeneric", "actMerge", "residentOrders"];
let ordered = ev2.orderedModuleIds(999, ids);
assert.deepStrictEqual(ordered.slice(0, 3), ["landPlant", "residentOrders", "mail"]);
rs2.set("cursor:999", { next: "actMerge" });
ordered = ev2.orderedModuleIds(999, ids);
assert.deepStrictEqual(ordered, ["landPlant", "residentOrders", "mail", "actMerge", "zooFull", "actGeneric"]);
assert.ok(ev2.MODULE_THROTTLE_MS.actGeneric >= 10 * 60 * 1000);

console.log("runstate tests passed");
