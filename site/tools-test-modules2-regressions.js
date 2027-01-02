"use strict";

// runstate 隔离到临时文件，测试不写生产状态
process.env.GARDEN_RUNSTATE_FILE = require("node:path").join(
  require("node:os").tmpdir(), `runstate-test-modules2-${process.pid}.json`);

const assert = require("node:assert/strict");
require("./lib/modules");
const engine = require("./lib/engine");

function fixture(loginData = {}, respond = async () => ({})) {
  const calls = [], logs = [];
  return {
    calls, logs,
    context: {
      session: {
        loginData,
        async send(op, body) {
          calls.push({ op, body });
          return respond(op, body);
        },
      },
      log: (s) => logs.push(s), signal: new AbortController().signal,
      opts: { delayMs: 0 }, cfg: {},
    },
  };
}

const run = (id, f) => engine.getModule(id).run(f.context);

function activity(tmpType, termId, active = true) {
  return {
    0: { 501: { 1: 801, 2: tmpType, 5: Date.now() - 60000, 7: Date.now() + (active ? 3600000 : -1) } },
    1: { 801: { 12: { 106: termId } } },
  };
}

async function testRoadGrow() {
  const f = fixture({ 119: {
    1: { 2: 12 }, 3: { 20001: 1, 20002: 1 }, 4: 9, 5: [], 7: Date.now() - 10 * 86400000,
  } }, async (op, body) => {
    if (op === "roadGrow.recv") return { 119: { 3: { [body.id]: 1 }, 4: 10 } };
    if (op === "roadGrow.recvBox") return { 119: { 5: [body.idx] } };
    return {};
  });
  await run("roadGrow", f);
  assert.deepEqual(f.calls, [
    { op: "roadGrow.recv", body: { id: 20003 } },
    { op: "roadGrow.recvBox", body: { idx: 0 } },
  ], "成长之路应从真实表领取已完成、未领的任务，再用新积分领取零基宝箱");

  const boxes = fixture({ 119: { 1: {}, 3: {}, 4: 100, 5: [0, 2] } });
  await run("roadGrow", boxes);
  assert.deepEqual(boxes.calls.map((c) => c.body.idx), [1, 3], "只领未领取且达到积分的真实宝箱索引");

  const notOpen = fixture({ 119: { 1: { 2: 20 }, 3: {}, 4: 0, 5: [], 7: Date.now() } });
  await run("roadGrow", notOpen);
  assert.deepEqual(notOpen.calls.map((c) => c.body.id), [20001], "未开放日的任务不得请求");

  const missing = fixture();
  await run("roadGrow", missing);
  assert.equal(missing.calls.length, 0, "缺少成长状态不得盲试任务或宝箱");
}

async function testPass(family) {
  const elves = family === "flowerElvesPass";
  const blockId = elves ? "132" : "131";
  const passKey = elves ? "3" : "0", taskKey = elves ? "4" : "1";
  const moduleId = elves ? "elfSecret" : "flowerSecret";
  const tmpType = elves ? 4601 : 4501;
  const taskRow = elves ? {
    1: 9, 5: [1007, 1008],
    6: { "3037_0": 5, "3040_0": 3, "3015_0": 48 },
    8: { 1008: 1 }, 2: { "3045_0": 12, "3047_0": 99 }, 4: {},
  } : {
    1: 9, 5: [1001, 1002, 1005],
    6: { "2010_0": 3, "2009_0": 1, "3015_0": 48, "3002_0": 60 },
    8: { 1005: 1 }, 2: { "3044_0": 12, "3035_0": 99 }, 4: {},
  };
  const state = {
    [passKey]: { 9: { 1: 9, 2: 1 }, 16: { 1: 16, 2: 30 } },
    [taskKey]: { 9: taskRow, 16: taskRow },
  };
  const f = fixture({ 23: activity(tmpType, 9) }, async (op, body) => {
    if (op === `${family}.enter`) return { [blockId]: state };
    if (op === `${family}.refreshTask`) return { [blockId]: { [taskKey]: { 9: taskRow } } };
    if (op === `${family}.taskDone`) {
      const recvKey = body.taskId < 2000 ? "8" : "4";
      return { [blockId]: { [taskKey]: { 9: { [recvKey]: { [body.taskId]: 1 } } } } };
    }
    return {};
  });
  await run(moduleId, f);
  assert.equal(f.calls[0].op, `${family}.${elves ? "enterFlowerElvesPass" : "enterFlowerPass"}`);
  assert.deepEqual(f.calls[0].body.point, [elves ? 18 : 17, 0]);
  assert(f.calls.some((c) => c.op === `${family}.enter`), "埋点之后必须调用真实看板入口");
  assert.deepEqual(f.calls.filter((c) => c.op === `${family}.taskDone`).map((c) => c.body), elves
    ? [{ bid: 9, taskId: 1007 }, { bid: 9, taskId: 2004 }]
    : [{ bid: 9, taskId: 1001 }, { bid: 9, taskId: 2001 }],
  "两套密令须用各自任务表，只提交当前批次中完成且未领的任务");
  assert.deepEqual(f.calls.filter((c) => c.op === `${family}.recvOneKey`).map((c) => c.body), [{ bid: 9 }]);
  assert(!f.calls.some((c) => c.body.bid === 16), "不得领取历史密令批次");

  const expired = fixture({ 23: activity(tmpType, 9, false), [blockId]: state });
  await run(moduleId, expired);
  assert(!expired.calls.some((c) => /\.(?:refreshTask|taskDone|recvOneKey)$/.test(c.op)), "已结束活动不得发领奖请求");

  const unknown = fixture();
  await run(moduleId, unknown);
  assert(!unknown.calls.some((c) => /\.(?:refreshTask|taskDone|recvOneKey)$/.test(c.op)), "没有真实bid不得猜参数");
}

async function testEntryAndControlErrors() {
  const benefit = fixture();
  await run("benefitBox", benefit);
  assert.deepEqual(benefit.calls[0], { op: "benefitBox.enterBox", body: { point: [9, 0] } });
  const anti = fixture();
  await run("antiFraudQa", anti);
  assert.deepEqual(anti.calls[0], { op: "preventScams.enterPs", body: { point: [10, 0] } });

  for (const id of ["benefitBox", "antiFraudQa"]) {
    const refused = fixture({}, async () => { throw Object.assign(new Error("ordinary business refusal"), { code: "BUSINESS_REFUSAL" }); });
    await run(id, refused);
    assert.equal(refused.calls.length, 1, `${id}入口被拒后不应继续依赖步骤`);
  }
  for (const code of ["GS_RATE_LIMIT", "GS_SESSION_EXPIRED", "GATEWAY_ABORTED", "ABORTED"]) {
    const f = fixture({}, async () => { throw Object.assign(new Error(`control ${code}`), { code }); });
    await assert.rejects(run("benefitBox", f), (e) => e.code === code);
    assert.equal(f.calls.length, 1);
    const pass = fixture({ 23: activity(4601, 9) }, async (op) => {
      if (op === "flowerElvesPass.refreshTask") throw Object.assign(new Error(`control ${code}`), { code });
      return {};
    });
    await assert.rejects(run("elfSecret", pass), (e) => e.code === code, `密令任务刷新应传播 ${code}`);
    assert(!pass.calls.some((c) => c.op === "flowerElvesPass.recvOneKey"));
  }
}

async function testVideoDoubleAndShare() {
  const now = Date.now();
  const expected = { op: "usr.share", body: { shareId: 11, ext: { opType: 1 } } };
  const enabled = fixture({ 118: { 2: now - 1 } }, async () => ({ 118: { 2: now + 14400000 } }));
  await run("videoDouble", enabled);
  assert.deepEqual(enabled.calls, [expected], "视频双倍应仅调用真实分享入口，不能误发boost或afterShare");
  assert(enabled.logs.some((s) => s.includes("双倍金币已开启")), "服务端返回新的118到期时间才应记录开启成功");

  const active = fixture({ 118: { 2: now + 3600000 } });
  await run("videoDouble", active);
  assert.equal(active.calls.length, 0, "双倍仍生效时不重复续领");
  const missing = fixture();
  await run("videoDouble", missing);
  assert.equal(missing.calls.length, 0, "没有双倍状态时不猜功能是否开放");
  const limited = fixture({ 118: { 2: 0 }, 31: { 0: { 11: { 3: 999, 6: now } } } });
  await run("videoDouble", limited);
  assert.equal(limited.calls.length, 0, "遵守真实c_share[11]每日999次上限");
  const yesterday = fixture({ 118: { 2: 0 }, 31: { 0: { 11: { 3: 999, 6: now - 86400000 } } } });
  await run("videoDouble", yesterday);
  assert.deepEqual(yesterday.calls, [expected], "前一日次数应按中国时区日界重置");
  assert(!yesterday.logs.some((s) => s.includes("双倍金币已开启")), "没有118到期更新时不得假报开启成功");
  const cancelled = fixture({ 118: { 2: 0 } });
  const stop = new AbortController(); stop.abort(); cancelled.context.signal = stop.signal;
  await run("videoDouble", cancelled);
  assert.equal(cancelled.calls.length, 0, "取消后不得发分享请求");
  for (const code of ["GS_RATE_LIMIT", "GS_SESSION_EXPIRED", "GATEWAY_ABORTED", "ABORTED"]) {
    const f = fixture({ 118: { 2: 0 } }, async () => { throw Object.assign(new Error(code), { code }); });
    await assert.rejects(run("videoDouble", f), (e) => e.code === code, `双倍金币应传播 ${code}`);
  }
  // issue #3：支付宝等渠道校验视频 token，usr.share 回 code=5201。
  // 应明确提示渠道差异且当日退避，不每轮重试、不伪造 token。
  const refused = fixture({ 118: { 2: 0 } }, async () => {
    throw new Error("服务器拒绝请求（code=5201 args=[]）");
  });
  refused.context.account = { id: "test-5201" };
  await run("videoDouble", refused);
  assert.deepEqual(refused.calls, [expected], "5201 前只发一次真实 share 请求");
  assert(refused.logs.some((s) => s.includes("code=5201") && s.includes("不伪造")),
    "5201 应明确提示渠道校验视频 token");
  await run("videoDouble", refused);
  assert.equal(refused.calls.length, 1, "5201 后当日退避，不再重试");
  assert(refused.logs.some((s) => s.includes("今日不再重试")), "退避应说明原因");
  const share = fixture({ 101: { 0: { 1001: { 1: 1001, 4: 1 }, 1002: { 1: 1002, 4: 2 } } } });
  await run("shareReward", share);
  assert.deepEqual(share.calls, [{ op: "usr.share", body: { shareId: 1, ext: { opType: 2, id: 1001 } } }], "培育分享只发培育中花且带opType/id，不得裸发或追加afterShare");
  const noCult = fixture();
  await run("shareReward", noCult);
  assert.equal(noCult.calls.length, 0, "无培育中花不裸发shareId=1");
  const custom = fixture(); custom.context.cfg = { share_reward: { share_id: 7, ext: { test: 1 } } };
  await run("shareReward", custom);
  assert.deepEqual(custom.calls, [{ op: "usr.share", body: { shareId: 7, ext: { opType: 2, test: 1 } } }], "保留已配置分享参数并补opType");
}

async function testHarvestActualCount() {
  const now = Date.now(), before = {}, after = {};
  for (let id = 1; id <= 64; id++) {
    before[id] = { 0: 1, 5: now - 1000 };
    after[id] = { 0: 1, 5: id <= 56 ? now + 3600000 : now - 1000 };
  }
  let refreshes = 0;
  const f = fixture({}, async (op) => {
    if (op === "usrLand.refresh") return { 100: { 0: { 1: ++refreshes === 1 ? before : after } } };
    if (op === "usrLand.harvestOneKey") return { 100: { 0: { 1: after } } };
    throw new Error(`unexpected request ${op}`);
  });
  const stop = new AbortController();
  f.context.signal = stop.signal;
  f.context.cfg = { land_plant: { auto_plant: false } };
  f.context.log = (s) => { f.logs.push(s); if (s.startsWith("[landPlant] 收获 ")) stop.abort(); };
  await run("landPlant", f);
  assert(f.logs.some((s) => s.includes("收获 56/64 块（清空 0 / 续种下一轮 56）→ 现空 0 成熟 8")),
    "64成熟中只有56变为生长，仍成熟的8块不得计入收获或续种成功");
  assert.equal(f.calls.filter((c) => c.op === "usrLand.harvest").length, 0, "计数回归应离线取消单块兜底，不改变种植策略");
}

async function testMainTaskEligibility() {
  for (const [value, claimed, expected] of [[53, false, 0], [54, false, 1], [54, true, 0]]) {
    const f = fixture({ 22: { 0: { 1: 6190001, 2: value, 4: claimed ? { 6190001: 1 } : {} } } });
    await run("mainTask", f);
    assert.equal(f.calls.length, expected, `真实619号任务应按等级54及领奖记录判断，当前${value}级`);
  }
  const disabled = fixture({ 22: { 0: { 1: 10001, 2: 4, 4: {} } } });
  disabled.context.cfg = { main_task: { auto_execute: false } };
  await run("mainTask", disabled); assert.equal(disabled.calls.length, 0);
  for (const id of [0, 1234567, 6950001]) {
    const f = fixture({ 22: { 0: { 1: id, 2: 1000000, 4: {} } } });
    await run("mainTask", f); assert.equal(f.calls.length, 0, "无状态/未知任务/客户端结束后的任务不得盲领");
  }
}

async function testBenefitAvailability() {
  const now = Date.now();
  for (const [count, elapsed, expected] of [[0, 1000, 0], [0, 7200001, 2], [3, 1000, 3], [7, 7200001, 8]]) {
    const f = fixture({ 116: { 0: { 1: count, 2: now - elapsed } } }, async (op) => op.endsWith("enterBox") ? {} : ({ 116: { 0: { 1: 0, 2: now } } }));
    await run("benefitBox", f);
    assert.equal(f.calls.filter((c) => c.op === "benefitBox.draw").length, expected + 1, "福利箱免费次数按真实每小时恢复、最多8次，另加share12分享抽1次");
    assert.equal(f.calls.filter((c) => c.op === "usr.share" && c.body.shareId === 12).length, 1, "福利宝箱分享抽每天补发1次");
  }
  const entered = fixture({ 116: { 0: { 1: 0, 2: now } } }, async (op) => op.endsWith("enterBox") ? { 116: { 0: { 1: 1 } } } : {});
  await run("benefitBox", entered);
  assert.equal(entered.calls.filter((c) => c.op === "benefitBox.draw").length, 1, "使用入口返回的最新增量次数");
}

async function testDailySignGrades() {
  const now = Date.now();
  const daily = (count, claimed = [], patches = []) => ({ 7: { 8: { 2: 0, 3: now - 20 * 86400000, 4: count, 5: patches, 6: now, 13: claimed } } });
  const below = fixture(daily(6)); await run("dailySign", below);
  assert.deepEqual(below.calls.map((c) => c.op), ["sign.enterSign"], "已签到且不足7天不得重复签到或盲领索引0");
  const eligible = fixture(daily(13, [0], [8])); await run("dailySign", eligible);
  assert.deepEqual(eligible.calls.filter((c) => c.op === "sign.recvGradeRwd").map((c) => c.body.gradeIdx), [1], "签到加补签达14天只领未领索引1");
  const allClaimed = fixture(daily(28, [0, 1, 2, 3])); await run("dailySign", allClaimed);
  assert.equal(allClaimed.calls.length, 1, "全部阶梯已领只查看看板");
  const fresh = daily(6); fresh[7][8][6] = now - 86400000;
  const signed = fixture(fresh, async (op) => op === "sign.sign" ? { 7: { 8: { 4: 7, 6: now } } } : {});
  await run("dailySign", signed);
  assert.deepEqual(signed.calls.map((c) => c.op), ["sign.enterSign", "sign.sign", "sign.recvGradeRwd"], "今日签到增量达到7天应继续领奖");
  const stale = daily(28); stale[7][8][3] = now - 40 * 86400000;
  const rolled = fixture(stale); await run("dailySign", rolled);
  assert.equal(rolled.calls.filter((c) => c.op === "sign.recvGradeRwd").length, 0, "跨过30天周期不能拿旧累计天数领奖");
  const refused = fixture({}, async () => { throw new Error("board refused"); });
  await run("dailySign", refused); assert.equal(refused.calls.length, 1, "签到看板失败后不应继续签到或领奖");
}

async function testAntiFraudStatuses() {
  for (const [status, operations] of [
    [0, ["preventScams.enterPs", "usrExtra.updateAntiFraudQAStatus", "usrExtra.recvAntiFraudQARwd"]],
    [1, ["preventScams.enterPs", "usrExtra.recvAntiFraudQARwd"]],
    [2, []],
  ]) {
    const f = fixture({ 7: { 13: { 1: { 104: status } } } });
    await run("antiFraudQa", f);
    assert.deepEqual(f.calls.map((c) => c.op), operations, `防骗状态${status}应遵循真实答题/待领/已领状态`);
  }
  const updated = fixture({ 7: { 13: { 1: { 104: 0 } } } }, async () => ({ 7: { 13: { 1: { 104: 2 } } } }));
  await run("antiFraudQa", updated); assert.equal(updated.calls.length, 1, "入口更新为已领取时不再答题领奖");
}

async function testRackSaleState() {
  const now = Date.now(), rack = (id, count, start) => ({ 1: id, 2: 123, 3: count, 4: start });
  const data = { 104: { 0: { 1: rack(1, 2, now - 480001), 2: rack(2, 12, now - 1000), 3: rack(3, 0, 0), 4: rack(4, 1, now - 240001) } } };
  const f = fixture(data); await run("flowerBounty", f);
  assert.deepEqual(f.calls, [1, 4].map((rackId) => ({ op: "flowerRack.recvSellMoney", body: { rackId } })), "只收出售num*240秒已完成的花架，不能重卖在架货或重复一键/逐架收款");
  assert(f.logs.some((s) => s.includes("可收款 2 架 / 出售中 1 架 / 空闲 1 架")));
  const stand = fixture(data); stand.context.cfg = { flower_bounty: { stand_id: 1 } }; await run("flowerBounty", stand);
  assert.deepEqual(stand.calls.map((c) => c.body.rackId), [1], "明确配置花架组时用真实[1,2]/[3,4]/[5,6]映射");
  const waiting = fixture({ 104: { 0: { 1: rack(1, 12, now - 1000) } } }); await run("flowerBounty", waiting);
  assert.equal(waiting.calls.length, 0, "仍出售中的花架应等待，不发送必然被拒的请求");
}

async function testLandUnlockBound() {
  const now = Date.now();
  for (const [last, expected] of [[1063, [1064]], [1064, []]]) {
    const map = {};
    for (let id = 1001; id <= last; id++) map[id] = { 0: 23001, 1: 2, 5: now + 3600000 };
    const f = fixture({ 100: { 0: { 1: map } } });
    f.context.cfg = { land_plant: { auto_plant: false, auto_harvest: false, unlock_land: true, keep_water: -1 } };
    await run("landPlant", f);
    assert.deepEqual(f.calls.filter((c) => c.op === "usrLand.unlockLand").map((c) => c.body.landId), expected, "真实土地配置终止于1064，不能请求1065");
  }
}

async function testSkipAuditControls() {
  const cases = [
    ["mainTask", { 22: { 0: { 1: 6190001, 2: 54 } } }],
    ["benefitBox", { 116: { 0: { 1: 1, 2: Date.now() } } }],
    ["dailySign", {}], ["antiFraudQa", {}],
    ["flowerBounty", { 104: { 0: { 1: { 1: 1, 3: 1, 4: Date.now() - 300000 } } } }],
  ];
  for (const [id, data] of cases) {
    const cancelled = fixture(data), stop = new AbortController(); stop.abort(); cancelled.context.signal = stop.signal;
    await run(id, cancelled); assert.equal(cancelled.calls.length, 0, `${id}取消后不得发请求`);
    for (const code of ["GS_RATE_LIMIT", "GS_SESSION_EXPIRED", "GATEWAY_ABORTED", "ABORTED"]) {
      const f = fixture(data, async () => { throw Object.assign(new Error(code), { code }); });
      await assert.rejects(run(id, f), (e) => e.code === code, `${id}应传播${code}`);
    }
  }
}

async function testFriendStealBudgetFuseRotation() {
  const landMap = (n) => Object.fromEntries(
    Array.from({ length: n }, (_, i) => [String(i + 1), { 0: 23001, 4: [], 5: 0, 6: 0 }]));
  const mk = (friends, home, steal, conf = {}) => {
    const f = fixture({}, async (op, body) => {
      if (op === "frd.enter") return { 110: { 0: friends.map((uid) => ({ 0: uid })) } };
      if (op === "frdSteal.getStealStateByUids") {
        return { 111: { 4: Object.fromEntries(body.uids.map((u) => [u, 1])) } };
      }
      if (op === "frdHome.getFrdHomeInfo") return { 133: { 0: { 1: home } } };
      if (op === "frdSteal.steal") return steal(op, body);
      return {};
    });
    f.context.account = { id: 987001 };
    f.context.cfg = { friend_steal: { mode: "normal", steal_elves: false, target_flower_ids: [23001], ...conf } };
    return f;
  };
  const uid = 20000000001;

  // 连续失败熔断：30 个目标全失败，只试 8 次就换人，不逐块耗完
  const fuse = mk([uid], landMap(30), async () => { throw new Error("已被偷过"); });
  await run("friendStealFull", fuse);
  assert.equal(fuse.calls.filter((c) => c.op === "frdSteal.steal").length, 8,
    "偷花连续失败 8 次应熔断跳过该好友剩余目标");
  assert.ok(fuse.logs.some((l) => l.includes("连续失败")), "熔断应记日志");

  // 时间预算：预算 1 秒、每块间隔 300ms，成功也应在预算内正常收尾而非拖到模块超时
  const budget = mk([uid], landMap(30), async () => ({ 1: {} }), { time_budget_ms: 1000 });
  await run("friendStealFull", budget);
  const budgetCalls = budget.calls.filter((c) => c.op === "frdSteal.steal").length;
  assert.ok(budgetCalls >= 2 && budgetCalls <= 6, `时间预算应截断逐块偷取，实际 ${budgetCalls} 次`);
  assert.ok(budget.logs.some((l) => l.includes("时间预算")), "预算收尾应记日志");

  // 好友轮转：25 个好友每轮取 20，第二轮应从第 21 个开始，后面的好友不被饿死
  const many = Array.from({ length: 25 }, (_, i) => 20000000000 + i + 1);
  const first = mk(many, {}, async () => ({}));
  await run("friendStealFull", first);
  const second = mk(many, {}, async () => ({}));
  await run("friendStealFull", second);
  const uidsOf = (f) => f.calls.find((c) => c.op === "frdSteal.getStealStateByUids").body.uids;
  assert.equal(uidsOf(first)[0], many[0], "第一轮从好友列表开头取");
  assert.equal(uidsOf(second)[0], many[20], "第二轮应轮转到第 21 个好友");
}

(async () => {
  await testRoadGrow();
  await testFriendStealBudgetFuseRotation();
  await testPass("flowerPass");
  await testPass("flowerElvesPass");
  await testEntryAndControlErrors();
  await testVideoDoubleAndShare();
  await testHarvestActualCount();
  await testMainTaskEligibility();
  await testBenefitAvailability();
  await testDailySignGrades();
  await testAntiFraudStatuses();
  await testRackSaleState();
  await testLandUnlockBound();
  await testSkipAuditControls();
  console.log("PASS: road growth; friend-steal budget/fuse/rotation; flower passes; entry/control errors; video-double/share; harvest counts; main-task eligibility; benefit recharge; sign grades; anti-fraud statuses; rack selling/ready/idle; land unlock bound; audit cancellation/control errors.");
})().catch((error) => { console.error(error); process.exitCode = 1; });
