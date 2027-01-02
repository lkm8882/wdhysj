"use strict";
/**
 * 离线回归（2026-12-20 遗留模块 B）：
 * 1) 花战打call：候选取活动模板 flowerArtIds（非已制作列表）、已选不重复选、
 *    phase!=2/3 明确跳过、宝箱只领 score 达标且未领的（taskId=boxId）。
 * 2) 喵屋消消乐：默认跳过、不发任何请求、当日只提示一次。
 * 3) 培育 code=301：材料不足汇总当日只提示一次，但每轮仍重试（补齐自动继续）。
 */
// 当日提示标记经 runstate 落盘（2026-12-21）；加载引擎前指向临时文件，
// 保证同日重跑仍 hermetic，也不污染生产 data/runstate.json。
process.env.GARDEN_RUNSTATE_FILE = require("node:path").join(require("node:os").tmpdir(), `runstate-test-flowerbattle-${process.pid}.json`);
const engine = require("./lib/engine");
const captured = {};
const _orig = engine.registerModule;
engine.registerModule = (id, name, run, needs) => { captured[id] = { id, name, run, needs }; return _orig(id, name, run, needs); };
require("./lib/modules3");

let fail = 0;
const ok = (c, m) => { console.log(`  [${c ? "PASS" : "FAIL"}] ${m}`); if (!c) fail++; };
const DAY = 86400000;
const now = Date.now();

function fbSession({ phase = 2, chosen = 0, score = 0, claimed = [], candidates = [300101, 300201], tmpType = 4101 } = {}) {
  const bms = phase <= 1 ? now + DAY : now - DAY;
  const ems = phase >= 3 ? now - 3600e3 : now + DAY;
  const loginData = {
    "23": {
      "0": { 9001: { "0": 9001, "1": 41010, "2": tmpType, "3": 1, "5": bms, "7": ems, "8": 1, "9": 2,
        "11": score, "13": claimed, "14": { "104": { "0": chosen } } } },
      "1": { 41010: { "0": 41010, "1": "为紫打call", "9": [[1, 10], [2, 50], [3, 100]],
        "12": { "102": candidates } } },
      "101": { "3": { 300101: 5, 300201: 99 } },
    },
    // 已制作列表故意放一个不在候选内的 id，旧代码会误选它
    "106": { "0": { "2": [399999] } },
  };
  const calls = [];
  const session = { loginData, async send(op, body) {
    calls.push({ op, body });
    if (op.startsWith("act.")) throw new Error("服务器拒绝请求（code=259 args=[]）");
    return { "23": {} };
  } };
  return { session, calls };
}
const ctx = (session, logs, extra = {}) => ({
  session, account: { id: 7 }, log: (s) => logs.push(s),
  signal: { aborted: false }, opts: engine.resolveOpts({ delayMs: 300 }), cfg: {}, ...extra,
});

(async () => {
  console.log("=== 花战 phase=2 未选：选候选领先方，不选已制作 ===");
  {
    const { session, calls } = fbSession({ score: 60, claimed: [1] });
    const logs = [];
    await captured.actFlowerBattle.run(ctx(session, logs));
    const choose = calls.filter((c) => c.op === "actFlowerBattle.chooseFlowerArt");
    ok(choose.length === 1 && choose[0].body.flowerArtId === 300201,
      `choose 候选 300201（实际 ${JSON.stringify(choose.map((c) => c.body))}）`);
    ok(!calls.some((c) => c.body?.flowerArtId === 399999), "没有误选已制作 399999");
    const boxes = calls.filter((c) => c.op === "actFlowerBattle.recvBoxesPrize").map((c) => c.body.taskId);
    ok(JSON.stringify(boxes) === "[2]", `宝箱只领达标未领的 box2（实际 ${boxes}）`);
    ok(calls.some((c) => c.op === "actFlowerBattle.like"), "选品后有点赞");
  }
  console.log("=== 花战 phase=2 已选：不重复 choose ===");
  {
    const { session, calls } = fbSession({ chosen: 300101 });
    const logs = [];
    await captured.actFlowerBattle.run(ctx(session, logs));
    ok(!calls.some((c) => c.op === "actFlowerBattle.chooseFlowerArt"), "已选不重复选品");
    ok(logs.some((l) => l.includes("已选花艺 300101")), "日志说明已选");
  }
  console.log("=== 花战 phase=1：明确跳过、零请求 ===");
  {
    const { session, calls } = fbSession({ phase: 1 });
    const logs = [];
    await captured.actFlowerBattle.run(ctx(session, logs));
    ok(calls.length === 0, `零请求（实际 ${calls.length}）`);
    ok(logs.some((l) => l.includes("phase=1")), "日志标明阶段跳过");
  }
  console.log("=== 花战 phase=3：只领宝箱 ===");
  {
    const { session, calls } = fbSession({ phase: 3, score: 100, claimed: [] });
    const logs = [];
    await captured.actFlowerBattle.run(ctx(session, logs));
    ok(!calls.some((c) => /chooseFlowerArt|\.like$/.test(c.op)), "结算期不选品/点赞");
    const boxes = calls.filter((c) => c.op === "actFlowerBattle.recvBoxesPrize").map((c) => c.body.taskId);
    ok(JSON.stringify(boxes) === "[1,2,3]", `达标宝箱全领（实际 ${boxes}）`);
  }
  console.log("=== 花战 live tmpType!=4101：按名称+候选仍选品 ===");
  {
    const { session, calls } = fbSession({ tmpType: 6001 });
    const logs = [];
    await captured.actFlowerBattle.run(ctx(session, logs));
    const choose = calls.filter((c) => c.op === "actFlowerBattle.chooseFlowerArt");
    ok(choose.length === 1 && choose[0].body.flowerArtId === 300201,
      `tmpType=6001 仍选候选（实际 ${JSON.stringify(choose.map((c) => c.body))}）`);
  }
  console.log("=== 为紫打call actYzCall(5801)：dailyRecv+draw+节点奖，不发 flowerBattle op ===");
  {
    const loginData = { "7": { "0": { "32": { "1034": 3 } } }, "23": {
      "0": { 7001: { "0": 7001, "1": 58010, "2": 5801, "5": now - DAY, "7": now + DAY, "8": 1, "9": 2,
        "11": 0, "12": { "1034": 3 }, "13": [1], "14": { "119": { "3": now - DAY } } } },
      "1": { 58010: { "0": 58010, "1": "为紫打call", "9": [[1, 100], [2, 500], [3, 99999]] } },
      "103": [{ "0": 7001, "1": 600 }],
    } };
    const calls = [];
    let draws = 0;
    const session = { loginData, async send(op, body) {
      calls.push({ op, body });
      if (op.startsWith("act.")) throw new Error("服务器拒绝请求（code=259 args=[]）");
      if (op === "actYzCall.draw" && ++draws > 3) throw new Error("物品不足（code=301）");
      return { "23": {} };
    } };
    const logs = [];
    await captured.actFlowerBattle.run(ctx(session, logs));
    ok(calls.some((c) => c.op === "actYzCall.enter" && c.body.batchId === 7001), "actYzCall.enter");
    ok(calls.some((c) => c.op === "actYzCall.dailyRecv"), "drTime 非今日 → dailyRecv");
    ok(calls.filter((c) => c.op === "actYzCall.draw").length === 3, "draw 按道具1034余额逐次（3 次，不盲撞不足）");
    const nodes = calls.filter((c) => c.op === "actYzCall.recv").map((c) => c.body.idx);
    ok(JSON.stringify(nodes) === "[2]", `节点奖只领达标未领 idx=2（实际 ${nodes}）`);
    ok(!calls.some((c) => c.op.startsWith("actFlowerBattle")), "不向 5801 批次发 actFlowerBattle op（旧 $dataErr 根因）");
  }
  console.log("=== 消消乐默认跳过 ===");
  {
    const calls = [];
    const session = { loginData: {}, async send(op) { calls.push(op); return {}; } };
    const logs1 = [], logs2 = [];
    await captured.zooGameElim.run(ctx(session, logs1, { cfg: { zoo: {} } }));
    await captured.zooGameElim.run(ctx(session, logs2, { cfg: { zoo: {} } }));
    ok(calls.length === 0, `默认零请求（实际 ${calls.length}）`);
    ok(logs1.some((l) => l.includes("默认跳过")), "首次提示默认跳过");
    ok(logs2.length === 0, "当日第二次不再提示（不刷屏）");
  }
  console.log("=== 培育 301 汇总降噪 + 每轮重试 ===");
  {
    const ids = [23001, 23002];
    const block = { "0": Object.fromEntries(ids.map((id) =>
      [id, { "0": 1, "1": id, "2": 1, "3": now - 3600e3, "4": 0, "7": 1 }])) };
    const calls = [];
    const session = { loginData: { "101": block }, async send(op, body) {
      calls.push({ op, body });
      if (op === "cultivate.enterCultivate") return { "101": block };
      if (op === "cultivate.cultivate") throw new Error("服务器拒绝请求（code=301）");
      return { "1": {} };
    } };
    const logs1 = [], logs2 = [];
    const c = { cultivate: { auto_share_reward: false, flower_upgrade: false } };
    await captured.cultivate.run(ctx(session, logs1, { cfg: c }));
    const first = calls.filter((x) => x.op === "cultivate.cultivate").length;
    await captured.cultivate.run(ctx(session, logs2, { cfg: c }));
    const second = calls.filter((x) => x.op === "cultivate.cultivate").length - first;
    ok(first === 2 && second === 2, `每轮仍重试 2 种（实际 ${first}/${second}，材料补齐自动继续）`);
    ok(logs1.filter((l) => l.includes("code=301")).length === 1, "首轮 301 只汇总一行");
    ok(!logs2.some((l) => l.includes("code=301")), "当日第二轮不再提示 301");
  }
  console.log(`\n==== 结果：${fail === 0 ? "全部通过" : fail + " 项失败"} ====`);
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(2); });
