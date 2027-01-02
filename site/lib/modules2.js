// modules2.js — 配置开关全量对齐参考站的其余模块（op 名来自 APK 内游戏 bundle 提取）
// 每个模块: async ({ session, account, log, signal, opts, cfg }) => void
// cfg: 完整 account_config（script_modules + 各模块参数）；opts: 扁平引擎参数
const engine = require("./engine");
const { registerModule } = engine;
const oputil = require("./oputil");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stepDelay = (opts) => Math.max(300, Number(opts?.delayMs ?? 1500));
const isCriticalSessionError = (e) => engine.isSessionExpired(e)
  || e?.code === "GS_RATE_LIMIT"
  || e?.code === "GATEWAY_ABORTED"
  || e?.code === "ABORTED";

/** 安全执行一步：普通业务拒绝记日志并跳过；会话失效、限流和 abort 上抛
 *  注意：回包里的「段数」是 DS 数据段（7=usr、100=土地、23=活动…），不是业务数量，
 *  日志统一写「段」，避免被读成「几块地/几个东西」。 */
async function step(session, log, op, body = {}, tag = "") {
  try {
    const v = await session.send(op, body);
    if (session) session.__lastStepError = null;
    const n = Object.keys(v || {}).length;
    log(`${tag || op} → ${n ? n + " 段" : "空"}`);
    return v;
  } catch (e) {
    if (session) session.__lastStepError = String(e?.message || e);
    // 会话失效往上抛，让引擎中断本轮去重连（继续跑只会刷满同样的拒绝）
    if (isCriticalSessionError(e)) throw e;
    if (engine.isDailyLimitMsg(e?.message)) throw e;
    const gs = require("./gamestate");
    log(`${tag || op} 跳过：${String(e.message).slice(0, 60)}`
      + (gs.isShareVideoTokenRefusal(op, e.message) ? `；${gs.SHARE_VIDEO_TOKEN_HINT}` : ""));
    return null;
  }
}

/** 服务端「道具不足」判定。
 *  301 是通用业务拒绝，param.iid 指明缺哪个物品：
 *    {"code":301,"param":{"iid":1001}} → 加速卡不够
 *  message 是原始 JSON 串（gateway 把 detail 拼进去的），直接按子串匹配最省事。 */
function isItemShort(e, iid) {
  const s = String((e && e.message) || "");
  if (s.includes(`"iid":${iid}`)) return true;
  const d = e && e.detail;
  return Number(d && d.code) === 301 && Number(d && d.param && d.param.iid) === iid;
}

/** 分享状态块 31.0[shareId]：recvCnt=3、recvTime=4、uTime=6。
 *  日切按中国时区零点：uTime 不是今天则今日已领次数按 0 计
 *  （与珍珠 share10、双倍金币 share11 同一判断）。 */
function shareState(session, shareId) {
  return session?.loginData?.["31"]?.["0"]?.[String(shareId)] || {};
}
function shareRecvCnt(session, shareId) {
  const s = shareState(session, shareId);
  const today = Math.floor((Date.now() + 8 * 3600000) / 86400000) * 86400000 - 8 * 3600000;
  return Number(s["6"] ?? 0) >= today ? Number(s["3"] ?? 0) : 0;
}

/* ---------------------------------------------------------------- 订单系 */

// 宫廷特供：enter 看板 → finishOrder 交单 → 没单刷新
registerModule("courtOrder", "宫廷特供", async ({ session, log, signal, opts }) => {
  await step(session, log, "orderPalace.enter", {}, "[courtOrder] 看板");
  const cfgRounds = Math.max(1, Number(opts?.orderRounds ?? 3));
  for (let i = 0; i < cfgRounds; i++) {
    if (signal?.aborted) return;
    const v = await step(session, log, "orderPalace.finishOrder", {}, "[courtOrder] 交单");
    if (!v || !Object.keys(v).length) break;
    await sleep(stepDelay(opts));
  }
  await step(session, log, "orderPalace.refreshOrder", {}, "[courtOrder] 刷新");
});

// 顾客订单：块 109 = IOrderCustomerTot{0:IOrderCustomer{uid:0, orderMap:1:{[npcId]:ICustomerOrder}}}
// 客户端 finishOrder(npcId, getVisitNpcIds())：第二参是「当前所有到访 NPC」列表，不是空数组
registerModule("customerOrders", "顾客订单", async ({ session, log, signal, opts, cfg }) => {
  const conf = cfg?.customer_orders || {};

  // 从块 109 取 orderMap（键就是 npcId）
  const orderMapOf = (v) => {
    const tot = v?.["109"];
    if (!tot) return null;
    const cust = Array.isArray(tot) ? tot[0] : tot["0"];
    const map = cust?.["1"];
    return map && typeof map === "object" ? map : null;
  };

  let map = orderMapOf(session.loginData) || {};
  // 没有到访订单就先拉一个
  if (!Object.keys(map).length) {
    const gen = await step(session, log, "orderCustomer.genOrder", { guestNpcIdList: [] }, "[customerOrders] 生成");
    map = orderMapOf(gen) || {};
  }

  const npcIds = Object.keys(map).map(Number).filter((n) => Number.isFinite(n) && n > 0);
  if (!npcIds.length) { log("[customerOrders] 没有到访顾客"); return; }
  log(`[customerOrders] 到访顾客 ${npcIds.length} 个：${npcIds.slice(0, 6).join(",")}`);

  for (const npcId of npcIds.slice(0, 10)) {
    if (signal?.aborted) return;
    const v = await step(session, log, "orderCustomer.finishOrder",
      { npcId, guestNpcIdList: npcIds }, `[customerOrders] 完成 ${npcId}`);
    if (!v || !Object.keys(v).length) {
      if (conf.auto_reject) {
        await step(session, log, "orderCustomer.rejectOrder",
          { npcId, guestNpcIdList: npcIds }, `[customerOrders] 拒绝 ${npcId}`);
      }
    }
    await sleep(stepDelay(opts));
  }
});

// 绸缎订单
registerModule("satinOrders", "绸缎订单", async ({ session, log, signal, opts, cfg }) => {
  const limit = Math.max(1, Number(cfg?.satin_orders?.satin_finish_limit ?? 120));
  let done = 0;
  while (done < limit && !signal?.aborted) {
    const v = await step(session, log, "orderFlower.finishSatinOrder", {}, "[satinOrders] 交单");
    if (!v || !Object.keys(v).length) break;
    done++;
    await sleep(stepDelay(opts));
  }
  log(`[satinOrders] 本轮 ${done} 单（上限 ${limit}）`);
});

// 建材订单
registerModule("decorateOrders", "建材订单", async ({ session, log, signal, opts, cfg }) => {
  const limit = Math.max(1, Number(cfg?.decorate_orders?.decorate_finish_limit ?? 120));
  let done = 0;
  while (done < limit && !signal?.aborted) {
    const v = await step(session, log, "orderFlower.finishDecorateOrder", {}, "[decorateOrders] 交单");
    if (!v || !Object.keys(v).length) break;
    done++;
    await sleep(stepDelay(opts));
  }
  log(`[decorateOrders] 本轮 ${done} 单（上限 ${limit}）`);
});

// 组团订单：takeOrder{isAgree,isCost} 接单 → submitOrder 提交 → recvRwd 领奖
// isAgree=1 同意组团条款；isCost=0 不花钻石（免费接单）
registerModule("teamOrders", "组团订单", async ({ session, log, signal, opts }) => {
  await step(session, log, "orderTeam.refreshOrder", {}, "[teamOrders] 刷新");
  const take = await step(session, log, "orderTeam.takeOrder", { isAgree: 1, isCost: 0 }, "[teamOrders] 接单");
  if (take && Object.keys(take).length) {
    await sleep(stepDelay(opts));
    await step(session, log, "orderTeam.submitOrder", {}, "[teamOrders] 提交");
    await step(session, log, "orderTeam.recvRwd", {}, "[teamOrders] 领奖");
  }
});

/* ---------------------------------------------------------------- 任务系 */

// 任务数据源：登录态块 22（taskTot）。每周/成就没有 enter op，只能从登录态算
function taskTotOf(session) {
  const full = session?.loginData || {};
  return full["22"] || null;
}

// 每周任务：id = 8 位 cfgKey（实测 recvMap 用 8 位键）
registerModule("weeklyTask", "每周任务", async ({ session, log, signal, opts }) => {
  const tot = taskTotOf(session);
  const rows = oputil.taskSlots(tot).week || [];
  if (!rows.length) { log("[weeklyTask] 没有可领任务"); return; }
  log(`[weeklyTask] 可领 ${rows.length} 个`);
  for (const r of rows) {
    if (signal?.aborted) return;
    await step(session, log, "taskWeek.recv", { id: r.id }, `[weeklyTask] 领取 ${r.id}（${r.done}/${r.target}）`);
    await sleep(stepDelay(opts));
  }
});

// cfg35.text/c_task_main 的 value，id=(数组下标+1)*10000+1；客户端以 curValue>=value 且未领取判定。
const MAIN_TASK_TARGETS = [
  4, 1, 1, 1, 8, 8, 1, 1, 8, 1, 8, 1, 8, 3, 8, 1, 3, 1, 4, 3, 12, 12, 4, 3, 4, 1, 12, 6, 4, 16, 2, 6, 1, 6, 10, 16, 4, 8, 16, 5, 1, 7, 7, 20, 3, 20, 5, 1, 1, 20,
  15000, 2, 8, 20, 6, 12, 12, 22, 9, 9, 24, 15, 20, 8, 3, 10, 2, 10, 12, 2, 34, 60, 10, 4, 11, 12, 25, 3, 12, 18, 30, 80, 14, 12, 40, 4, 16, 11, 1, 40, 14, 24, 16, 3, 6, 13, 100, 16, 30, 20,
  18, 12, 30, 3, 2, 6, 14, 120, 18, 36, 25, 20, 40, 3, 13, 1, 28, 6, 16, 20, 36, 30, 22, 50, 6, 20, 9, 18, 160, 15, 22, 36, 35, 3, 60, 7, 3, 9, 20, 1, 24, 48, 40, 26, 70, 8, 18, 32, 9, 22,
  200, 3, 48, 45, 28, 75, 8, 30, 12, 24, 220, 19, 28, 48, 50, 30, 80, 9, 1, 12, 26, 240, 5, 60, 55, 32, 85, 10, 21, 36, 12, 28, 260, 32, 60, 60, 34, 90, 10, 40, 15, 30, 280, 5, 60, 65, 36, 23, 95, 11,
  1, 15, 32, 300, 36, 70, 70, 38, 100, 11, 24, 40, 15, 36, 320, 5, 70, 80, 40, 105, 12, 50, 25, 15, 40, 340, 40, 70, 85, 42, 110, 12, 15, 360, 5, 80, 90, 44, 115, 13, 26, 15, 380, 44, 80, 95, 46, 120, 13, 60,
  27, 15, 400, 46, 80, 100, 48, 125, 14, 15, 420, 48, 90, 105, 50, 130, 14, 28, 18, 440, 50, 90, 110, 52, 140, 15, 70, 29, 18, 460, 52, 90, 115, 54, 145, 16, 18, 480, 54, 100, 120, 56, 150, 16, 30, 1, 500, 56, 100, 125,
  58, 160, 3, 80, 31, 18, 520, 58, 100, 130, 60, 165, 18, 18, 540, 60, 110, 135, 62, 170, 18, 32, 18, 560, 62, 110, 140, 64, 180, 19, 90, 33, 18, 580, 64, 110, 145, 66, 185, 20, 18, 600, 66, 120, 150, 68, 190, 20, 34, 18,
  620, 68, 120, 155, 70, 200, 21, 100, 35, 20, 640, 70, 120, 160, 72, 205, 22, 20, 660, 72, 130, 165, 74, 210, 22, 36, 20, 680, 74, 130, 170, 76, 220, 23, 110, 37, 20, 700, 76, 130, 175, 78, 225, 24, 20, 720, 78, 140, 180, 80,
  230, 24, 38, 20, 740, 80, 140, 185, 82, 240, 25, 120, 39, 20, 760, 82, 140, 190, 84, 245, 26, 20, 780, 84, 150, 195, 86, 250, 26, 40, 20, 800, 86, 150, 200, 88, 260, 27, 130, 41, 20, 820, 88, 150, 205, 90, 265, 28, 20, 840,
  90, 160, 210, 92, 270, 28, 42, 20, 860, 92, 160, 215, 94, 280, 29, 140, 43, 20, 880, 94, 160, 220, 96, 285, 30, 20, 900, 96, 170, 225, 98, 290, 30, 44, 20, 920, 98, 170, 230, 100, 300, 31, 150, 45, 20, 940, 100, 170, 235, 102,
  305, 32, 20, 960, 102, 180, 240, 104, 310, 32, 46, 20, 980, 104, 180, 245, 106, 320, 33, 160, 47, 20, 1000, 106, 180, 250, 108, 325, 34, 20, 1020, 108, 190, 255, 110, 330, 34, 48, 20, 1040, 110, 190, 260, 112, 340, 35, 170, 49, 20, 1060,
  112, 190, 265, 114, 345, 36, 20, 1080, 114, 200, 270, 116, 350, 36, 50, 20, 1100, 116, 200, 275, 118, 360, 37, 180, 51, 20, 1120, 118, 200, 280, 120, 365, 38, 20, 1140, 120, 210, 285, 122, 370, 38, 52, 20, 1160, 122, 210, 290, 124, 380, 39,
  190, 53, 20, 1180, 124, 210, 295, 126, 385, 40, 20, 1200, 126, 220, 300, 128, 390, 40, 54, 20, 1220, 128, 220, 305, 130, 400, 41, 200, 55, 20, 1240, 130, 220, 310, 132, 405, 42, 20, 1260, 132, 230, 315, 134, 410, 42, 56, 20, 1280, 134, 230,
  320, 136, 420, 43, 210, 57, 20, 1300, 136, 230, 325, 138, 425, 44, 20, 1320, 138, 240, 330, 140, 430, 44, 58, 20, 1340, 140, 240, 335, 142, 440, 45, 220, 59, 20, 1360, 142, 240, 340, 144, 445, 46, 20, 1380, 144, 250, 345, 146, 450, 46, 60,
];

// 主线任务：taskMain.recv 无参；PMainTask._refTask 只允许领取已完成且未领取的当前任务。
registerModule("mainTask", "主线任务", async ({ session, log, signal, opts, cfg }) => {
  if (signal?.aborted) return;
  if (cfg?.main_task?.auto_execute === false) { log("[mainTask] 自动领取已关闭"); return; }
  const state = taskTotOf(session)?.["0"], id = Number(state?.["1"] || 0);
  if (!id) { log("[mainTask] 无当前主线任务状态"); return; }
  if (id > 6940001) { log("[mainTask] 当前客户端主线已完成"); return; }
  const target = MAIN_TASK_TARGETS[(id - 1) / 10000 - 1], done = Number(state["2"] || 0);
  if (!Number.isFinite(target)) { log(`[mainTask] 当前任务 ${id} 不在客户端任务表，未猜测领奖条件`); return; }
  if (Number(state["4"]?.[String(id)] || 0) > 0) { log(`[mainTask] 任务 ${id} 奖励已领取`); return; }
  if (done < target) { log(`[mainTask] 任务 ${id} 未完成（${done}/${target}）`); return; }
  await step(session, log, "taskMain.recv", {}, "[mainTask] 领取");
  await sleep(stepDelay(opts));
});

// 成就任务：id = type（recvMap 用 1-2 位键）
registerModule("achTask", "成就任务", async ({ session, log, signal, opts }) => {
  const tot = taskTotOf(session);
  const rows = oputil.taskSlots(tot).ach || [];
  if (!rows.length) { log("[achTask] 没有可领成就"); return; }
  log(`[achTask] 可领 ${rows.length} 个`);
  for (const r of rows) {
    if (signal?.aborted) return;
    await step(session, log, "taskAch.recv", { id: r.id }, `[achTask] 领取 ${r.id}（${r.done}/${r.target}）`);
    await sleep(stepDelay(opts));
  }
});

// 来自客户端 cfg35.text 的 c_task_roadGrow：[任务 id, 开放日, 完成阈值]。
// 解码规则见 mo.d3eb7.js 的 D.register/f；进度键为 floor(id/10000)，不是任务 id。
const ROAD_GROW_TASKS = [
  [20001, 1, 6], [20002, 2, 9], [20003, 3, 12], [20004, 4, 14],
  [20005, 5, 16], [20006, 6, 18], [20007, 7, 20], [40001, 3, 100], [40002, 7, 300],
  [10000001, 1, 1], [10000002, 2, 2], [10000003, 3, 3], [10000004, 4, 4],
  [10000005, 5, 5], [10000006, 6, 6], [10000007, 7, 7],
  [10010001, 1, 5], [10010002, 3, 10], [10010003, 5, 15],
  [10060001, 1, 3], [10060002, 3, 10], [10060003, 5, 20], [10060004, 7, 30],
  [10080001, 1, 20], [10090001, 1, 10], [10110001, 5, 3], [10110002, 7, 5],
  [20010001, 3, 1], [20020001, 2, 1], [20020002, 7, 5], [20030001, 5, 3000],
  [20040001, 3, 1], [20050001, 4, 100], [20070001, 4, 5], [20080001, 7, 1],
  [20090001, 7, 1], [20100001, 5, 3], [20110001, 5, 1], [20120001, 4, 1],
  [30020001, 6, 60], [30060001, 4, 20], [30060002, 6, 20], [30070001, 1, 12],
  [30100001, 2, 5], [30110001, 1, 12], [30110002, 6, 28], [30120001, 6, 2],
  [30150001, 2, 12], [30170001, 2, 1], [30170002, 6, 6], [30180001, 2, 1],
  [30200001, 6, 10000], [30230001, 3, 2], [30240001, 2, 10], [30280001, 4, 100],
  [30450001, 7, 1], [30460001, 3, 5], [30470001, 5, 1], [30500001, 1, 100],
  [30510001, 3, 1], [30510002, 4, 2], [30510003, 6, 3], [30520001, 2, 1], [35240001, 4, 20],
];
const ROAD_GROW_GRADES = [10, 25, 60, 100];

// 合并本模块关心的 DS 数据块：测试会话和只返回增量的传输也能读取最新状态。
function mergeModuleState(target, patch) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return target;
  for (const [key, value] of Object.entries(patch)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const previous = target[key];
      target[key] = mergeModuleState(previous && typeof previous === "object" && !Array.isArray(previous) ? previous : {}, value);
    } else target[key] = Array.isArray(value) ? value.slice() : value;
  }
  return target;
}

// 块119 = IRoadGrow{progress:1,recvMap:3,score:4,gradeRecord:5,cTime:7}。
// RoadGrowCtrl/getTasksByDay 和 RoadGrowDlg：只领取已开放、完成、尚未领取的任务/宝箱。
registerModule("roadGrow", "成长之路", async ({ session, log, signal, opts, cfg }) => {
  const state = mergeModuleState({}, session.loginData?.["119"]);
  if (!Object.keys(state).length) { log("[roadGrow] 无成长之路状态，跳过"); return; }
  if (cfg?.road_grow?.claim_vip_rewards) {
    log("[roadGrow] 客户端成长之路没有独立 VIP 领奖参数，按实际任务与宝箱状态领取");
  }
  const createdAt = Number(state["7"] || 0);
  // 国服每日零点开放下一日，与客户端 getSensoryDays 的日历日判据一致。
  const dayNumber = (ms) => Math.floor((ms + 8 * 60 * 60 * 1000) / 86400000);
  const openDays = createdAt > 0 ? Math.max(1, dayNumber(Date.now()) - dayNumber(createdAt) + 1) : Infinity;
  let submitted = 0;
  for (const [id, day, target] of ROAD_GROW_TASKS) {
    if (signal?.aborted) return;
    if (day > openDays || Number(state["3"]?.[String(id)] || 0) > 0) continue;
    const progress = Number(state["1"]?.[String(Math.floor(id / 10000))] || 0);
    if (progress < target) continue;
    const v = await step(session, log, "roadGrow.recv", { id }, `[roadGrow] 任务 ${id}（${progress}/${target}）`);
    if (v) { mergeModuleState(state, v["119"]); submitted++; }
    await sleep(stepDelay(opts));
  }
  for (let idx = 0; idx < ROAD_GROW_GRADES.length; idx++) {
    if (signal?.aborted) return;
    if (Number(state["4"] || 0) < ROAD_GROW_GRADES[idx]) continue;
    if (Array.isArray(state["5"]) && state["5"].map(Number).includes(idx)) continue;
    const v = await step(session, log, "roadGrow.recvBox", { idx }, `[roadGrow] 宝箱 ${idx}`);
    if (v) mergeModuleState(state, v["119"]);
    await sleep(stepDelay(opts));
  }
  log(`[roadGrow] 已提交 ${submitted} 个可领取任务，宝箱按积分核对`);
});

// 主线剧情
registerModule("storyMain", "主线剧情", async ({ session, log, signal, opts, cfg, account }) => {
  // 按账号持久化：旧实现是双账号共享的内存变量，整机重启即失效、
  // 且一个账号材料不足会误挡另一个账号（2026-12-21 实查）。
  const rs = require("./runstate");
  const blockedKey = `storyBlocked:${account?.id || ""}`;
  if (rs.isToday(blockedKey)) { log("[storyMain] 解锁材料不足，今日不再重试"); return; }
  await step(session, log, "storyMain.enter", {}, "[storyMain] 看板");
  const maxUnlock = Number(cfg?.story_main_config?.max_unlocks_per_day ?? 0);
  const maxCycles = maxUnlock > 0 ? Math.min(50, Math.max(1, Math.floor(maxUnlock))) : 50;
  for (let i = 0; i < maxCycles; i++) {
    if (signal?.aborted) return;
    const v = await step(session, log, "storyMain.unlock", {}, "[storyMain] 解锁");
    if (!v || !Object.keys(v).length) { rs.markToday(blockedKey); break; }
    if (i + 1 === maxCycles) log(`[storyMain] 达到单轮保护上限 ${maxCycles} 次`);
    await sleep(stepDelay(opts));
  }
});

/* ---------------------------------------------------------------- 福利系 */

// 福利宝箱：块116.0 的 drawCnt=1、resetCntTime=2；c_benefitBox.$boxMax=8、$boxCd=3600秒。
// 免费次数抽完/无次数时另有分享抽：usr.share{shareId:12,ext:{opType:2}}，每天 1 次，
// 今日已领看分享块 31.0[12] 的 recvCnt（日切判断见 shareRecvCnt）。
registerModule("benefitBox", "福利宝箱", async ({ session, log, signal, opts }) => {
  if (signal?.aborted) return;
  const entered = await step(session, log, "benefitBox.enterBox", { point: [9, 0] }, "[benefitBox] 看板");
  if (!entered) return;
  const state = mergeModuleState(mergeModuleState({}, session.loginData?.["116"]?.["0"]), entered["116"]?.["0"]);
  if (!Object.prototype.hasOwnProperty.call(state, "1")) { log("[benefitBox] 未收到福利箱次数状态"); return; }
  const now = Date.now(), reset = Number(state["2"] || 0), count = Math.max(0, Number(state["1"] || 0));
  const restored = reset > 0 && now >= reset ? Math.floor((now - reset) / 3600000) : 0;
  const available = Math.min(8, count + restored);
  if (!available) {
    const wait = reset > 0 ? Math.max(0, Math.ceil((reset + 3600000 - now) / 60000)) : null;
    log(`[benefitBox] 当前无免费次数${wait === null ? "，等待次数恢复" : `，约 ${wait} 分钟后恢复`}`);
  }
  for (let i = 0; i < available; i++) {
    if (signal?.aborted) return;
    const v = await step(session, log, "benefitBox.draw", {}, "[benefitBox] 抽奖");
    if (!v || !Object.keys(v).length) break;
    await sleep(stepDelay(opts));
  }
  // 分享抽（每天 1 次）：无免费次数时也不能提前 return 漏掉它
  if (signal?.aborted) return;
  if (shareRecvCnt(session, 12) >= 1) {
    if (!available) log("[benefitBox] 今日分享抽已用");
    return;
  }
  const shared = await step(session, log, "usr.share", { shareId: 12, ext: { opType: 2 } }, "[benefitBox] 分享抽");
  if (shared && Object.keys(shared).length && !signal?.aborted) {
    await sleep(stepDelay(opts));
    await step(session, log, "benefitBox.draw", {}, "[benefitBox] 分享后抽奖");
  }
});

/* 签到错误码（实测，sign / signType / playerBack 三套共用）：
 *   453  = 每日签到：今日已签
 *   454  = 每日签到：patchDay 是非法的补签日期
 *   3503 = 参数非法（signType 的 type 是必填，缺了直接 3503）
 *   3500 = 活动签到：当前无可签（活动未开 / 今日已签）
 *   3501 = 活动签到：暂无可领
 *   259  = 回归签到：今日奖励已领
 * 这几条都是「今天没事可做」，不是接口错，不能刷成异常把整轮打断。
 */
const SIGN_CODE_TEXT = {
  453: "今日已签到",
  454: "补签日期非法（只能补已过且未签的日期）",
  3500: "当前无可签（活动未开启或今日已签）",
  3501: "暂无可领取奖励",
  3503: "参数非法（type 必填）",
  259: "今日奖励已领取",
};

/** 签到类 op 调用：把业务码翻成人话，会话失效/频控继续往上抛 */
async function signCall(session, log, op, body, tag) {
  try {
    const v = await session.send(op, body);
    const n = Object.keys(v || {}).length;
    log(`${tag} → ${n ? n + " 段" : "空"}`);
    return v;
  } catch (e) {
    if (isCriticalSessionError(e)) throw e;
    const c = e.detail && e.detail.code;
    log(`${tag} 跳过：${SIGN_CODE_TEXT[c] || String(e.message).slice(0, 50)}`);
    return null;
  }
}

// 每日签到：sign.enterSign 看板 → sign.sign{patchDay:0}=今日签到；patchDay>0 是补签（已过日期报 454）
registerModule("dailySign", "每日签到", async ({ session, log, signal, opts }) => {
  if (signal?.aborted) return;
  const enter = await signCall(session, log, "sign.enterSign", {}, "[dailySign] 看板");
  if (!enter || signal?.aborted) return;
  const state = mergeModuleState(mergeModuleState({}, session.loginData?.["7"]?.["8"]), enter["7"]?.["8"]);
  const day = (ms) => Math.floor((ms + 8 * 3600000) / 86400000);
  if (Number(state["6"] || 0) > 0 && day(Number(state["6"])) === day(Date.now())) log("[dailySign] 今日已签到");
  else {
    const signed = await signCall(session, log, "sign.sign", { patchDay: 0 }, "[dailySign] 签到");
    if (signed) mergeModuleState(state, signed["7"]?.["8"]);
  }
  if (signal?.aborted) return;
  // SignCtrl.getInfo 与 Red_signDaily.logic_totRwd：当前周期签到+补签达到7/14/21/28天才领对应零基索引。
  if (!Object.prototype.hasOwnProperty.call(state, "4")) { log("[dailySign] 未收到签到累计状态，未猜测阶梯奖索引"); return; }
  const base = Number(state["3"] || session.loginData?.["7"]?.["0"]?.["17"] || 0);
  const passedDays = base > 0 ? day(Date.now()) - day(base) + 1 : 0;
  const rolled = passedDays > 30 * (Number(state["2"] || 0) + 1);
  const count = rolled ? 0 : Number(state["4"] || 0) + (Array.isArray(state["5"]) ? state["5"].length : 0);
  const claimed = new Set((Array.isArray(state["13"]) ? state["13"] : []).map(Number));
  let eligible = 0;
  for (const [gradeIdx, target] of [7, 14, 21, 28].entries()) {
    if (signal?.aborted) return;
    if (count < target || claimed.has(gradeIdx)) continue;
    eligible++;
    await signCall(session, log, "sign.recvGradeRwd", { gradeIdx }, `[dailySign] 阶梯奖 ${gradeIdx}（${count}/${target}天）`);
    await sleep(stepDelay(opts));
  }
  if (!eligible) log(`[dailySign] 本周期累计 ${count} 天，暂无未领阶梯奖`);
});

// 分享奖励：客户端 UT.share 完成后仅调用 usr.share{shareId,ext}。
// 默认 shareId=1 是培育分享，必须带 ext:{opType:2,id:培育花id}，裸发 {shareId:1,ext:{}} 参数错。
// 培育状态块 101.0 = {[flowerId]:ICultivate{flowerId:1,status:4}}，status=1 为培育中；
// 逐朵发、每轮上限 5 朵，靠状态判断（分享成功后该花状态由服务端更新）。
// 配置 share_reward.share_id（或 ext.id）显式覆盖时走旧逻辑，但 ext 补默认 opType:2。
registerModule("shareReward", "分享奖励", async ({ session, log, signal, opts, cfg }) => {
  if (signal?.aborted) return;
  const conf = cfg?.share_reward || {};
  if (conf.share_id != null || conf.ext?.id != null) {
    const shareId = Number(conf.share_id ?? 1);
    const ext = { opType: 2, ...(conf.ext || {}) };
    await step(session, log, "usr.share", { shareId, ext }, `[shareReward] 分享 ${shareId}`);
    await sleep(stepDelay(opts));
    return;
  }
  const map = session.loginData?.["101"]?.["0"] || {};
  const flowerIds = [...new Set(Object.entries(map)
    .filter(([, v]) => v && typeof v === "object" && Number(v["4"] ?? 0) === 1)
    .map(([k, v]) => Number(v["1"] ?? k))
    .filter((n) => Number.isFinite(n) && n > 0))].slice(0, 5);
  if (!flowerIds.length) {
    log("[shareReward] 无培育中的花（status=1），跳过培育分享");
    await levelShare(session, log, signal, opts);
    return;
  }
  for (const flowerId of flowerIds) {
    if (signal?.aborted) return;
    const v = await step(session, log, "usr.share",
      { shareId: 1, ext: { opType: 2, id: flowerId } }, `[shareReward] 培育分享 ${flowerId}`);
    if (!v) break; // 被拒（多半今日已分享）就停，不逐朵刷失败
    await sleep(stepDelay(opts));
  }
  await levelShare(session, log, signal, opts);
});

/** 等级分享 share4：客户端升级弹窗 UT.share(4,{opType:2,id:lvl})，
 * 奖水滴5+元宝5+金币1000，每等级一生一次；已领等级表在块 7.0.100。
 * 实测账号1 id=43 成功回奖且 100 表追加 43。补领所有未领等级（每轮上限10）。 */
async function levelShare(session, log, signal, opts) {
  // 等级只认块 7.0.34（166[62] 实测不是本号等级，曾误读 53 导致越级补领被拒）
  const lvl = Number(session.loginData?.["7"]?.["0"]?.["34"] ?? 0);
  if (!lvl) return;
  const claimed = new Set((session.loginData?.["7"]?.["0"]?.["100"] || []).map(Number));
  const missing = [];
  for (let i = 1; i <= lvl; i++) if (!claimed.has(i)) missing.push(i);
  if (!missing.length) return;
  log(`[shareReward] 等级分享未领 ${missing.length} 级（当前 ${lvl} 级），本轮补领 ${Math.min(missing.length, 10)} 级`);
  for (const id of missing.slice(0, 10)) {
    if (signal?.aborted) return;
    const v = await step(session, log, "usr.share",
      { shareId: 4, ext: { opType: 2, id } }, `[shareReward] 等级分享 ${id} 级`);
    if (!v) break;
    await sleep(stepDelay(opts));
  }
}

// 客户端 PVideoDouble._tap_btn_video → UT.share(11,{opType:1}) → usr.share。
// 块 118 = IVideoDouble{uid:0,videoCnt:1,eTime:2,uTime:3,cTime:4}；eTime 是双倍结束毫秒。
// c_share[11] 为每日上限 999 次；分享状态块 31.0[11] 的 recvCnt=3、uTime=6。
// issue #3：支付宝小游戏渠道 usr.share{shareId:11} 回 code=5201——该渠道
// 服务端校验 playVideo 回调 token（ext.token），无真实看视频 token 必被拒，
// 每轮重试只会刷失败。5201 后当日标记退避，次日再试一次确认是否仍拒。
registerModule("videoDouble", "双倍金币", async ({ session, log, signal, opts, account }) => {
  if (signal?.aborted) return;
  const rs = require("./runstate");
  const refusedKey = account?.id ? `shareVideo5201:${account.id}:11` : null;
  if (refusedKey && rs.isToday(refusedKey)) {
    log("[videoDouble] 今日已被服务端以 code=5201 拒绝（疑似渠道校验视频 token），今日不再重试");
    return;
  }
  const state = session.loginData?.["118"];
  if (!state || typeof state !== "object") { log("[videoDouble] 无双倍金币状态，跳过"); return; }
  const now = Date.now();
  const end = Number(state["2"] ?? 0);
  if (end > now) { log(`[videoDouble] 双倍金币生效中，剩余 ${Math.ceil((end - now) / 60000)} 分钟`); return; }
  const share = session.loginData?.["31"]?.["0"]?.["11"] || {};
  const today = Math.floor((now + 8 * 3600000) / 86400000) * 86400000 - 8 * 3600000;
  const recvCnt = Number(share["6"] ?? 0) >= today ? Number(share["3"] ?? 0) : 0;
  if (recvCnt >= 999) { log("[videoDouble] 今日双倍金币次数已满，跳过"); return; }
  const v = await step(session, log, "usr.share", { shareId: 11, ext: { opType: 1 } }, "[videoDouble] 开启双倍金币");
  if (!v) {
    if (refusedKey && /code=5201\b/.test(String(session.__lastStepError || ""))) rs.markToday(refusedKey);
    return;
  }
  const updatedEnd = Number(v["118"]?.["2"] ?? session.loginData?.["118"]?.["2"] ?? 0);
  if (updatedEnd > Date.now()) log(`[videoDouble] 双倍金币已开启，剩余 ${Math.ceil((updatedEnd - Date.now()) / 60000)} 分钟`);
  else log("[videoDouble] 请求已返回，未收到双倍到期时间更新");
  await sleep(stepDelay(opts));
});

// 块7.13.1.104：0未答题、1答题完成待领奖、2奖励已领；客户端领奖弹窗在状态1直接recv。
registerModule("antiFraudQa", "防骗问答", async ({ session, log, signal, opts }) => {
  if (signal?.aborted) return;
  const state = mergeModuleState({}, session.loginData?.["7"]?.["13"]?.["1"]);
  if (Number(state["104"]) === 2) { log("[antiFraudQa] 防骗问答奖励已领取"); return; }
  const entered = await step(session, log, "preventScams.enterPs", { point: [10, 0] }, "[antiFraudQa] 进入");
  if (!entered || signal?.aborted) return;
  mergeModuleState(state, entered["7"]?.["13"]?.["1"]);
  if (Number(state["104"]) === 2) { log("[antiFraudQa] 防骗问答奖励已领取"); return; }
  if (Number(state["104"] || 0) !== 1) {
    if (!await step(session, log, "usrExtra.updateAntiFraudQAStatus", {}, "[antiFraudQa] 答题")) return;
  }
  if (signal?.aborted) return;
  await step(session, log, "usrExtra.recvAntiFraudQARwd", {}, "[antiFraudQa] 领奖");
  await sleep(stepDelay(opts));
});

// 兑换码（游戏内 redeem.useCode）
// 码表由上游自动同步（lib/redeemcodes.js 的定时器 + 这里的节流拉取），
// 每个账号的尝试结果写入 game_redeem_attempts —— 用来判断「这个号哪些码用过、哪些没用」。
// 只尝试「没试过 / 失败次数还没到上限」的码，成功的和已领过的直接跳过，不重复刷服务端。
//
// redeem.useCode 的失败码（实测）：
//   331 / 333 / 335 都是业务拒绝，回包不带文案，只有数字。
//   目前无法从服务端拿到它们的准确含义（游戏前端 i18n 在 bundle 里，没解出来），
//   所以这里按「码对该账号不可用」统一归类，靠 fail_count 上限止损，不再无限重撞。
const REDEEM_CODE_TEXT = {
  331: "码无效或不属于本区服",
  333: "码不存在 / 未生效",
  335: "码已被使用或已过期",
};

registerModule("redeemCode", "兑换码", async ({ session, log, signal, opts, cfg, account }) => {
  await step(session, log, "redeem.getInfo", {}, "[redeemCode] 信息");

  let RC;
  try { RC = require("./redeemcodes"); } catch (e) { log(`[redeemCode] 码表模块不可用：${e.message}`); return; }

  // 世界频道只读扫描先行：直播码约 15 分钟过期，不能被 TapTap 同步堵在后面
  // （2026-12-20 19:02 首晚：同步/进程中断导致 19 点码整轮没扫到）。
  // 后台扫描器已在会话连接时启动（engine-v2），这里再补扫一次并本轮兑换。
  try {
    const WC = require("./worldchat");
    WC.startLiveScanner(session, account?.id, log);
    const scan = await WC.scanWorldChat(session, log);
    if (scan) log(`[worldChat] 扫描 ${scan.rooms} 个世界频道房，消息 ${scan.messages} 条，新码 ${scan.added.length} 个`);
    // 码表全局共享：另一个账号先入库的码本账号也要试（shouldTry 按本账号状态过滤）
    if (scan?.accepted?.length) await WC.redeemCodesNow(session, account?.id, scan.accepted, log);
  } catch (e) {
    if (isCriticalSessionError(e)) throw e;
    log(`[worldChat] 扫描失败（不影响兑换）：${String(e.message || e).slice(0, 80)}`);
  }

  // 再补一次 TapTap 官方收集（5 分钟节流，20 秒超时不堵兑换）
  try {
    const r = await Promise.race([
      RC.syncIfStale(5 * 60 * 1000),
      new Promise((resolve) => setTimeout(() => resolve(null), 20000)),
    ]);
    if (r && r.ok && r.added && r.added.length) log(`[redeemCode] 拉到 ${r.added.length} 个新码：${r.added.slice(0, 3).join(" / ")}${r.added.length > 3 ? " …" : ""}`);
    else if (r && !r.ok) log(`[redeemCode] 上游同步失败（不影响用本地码表）：${String(r.message).slice(0, 60)}`);
  } catch { /* 同步失败不影响用已有码表 */ }

  const accId = Number(account?.id ?? 0);
  const maxFail = Number(cfg?.redeem_code?.max_fail ?? RC.DEFAULT_MAX_FAIL) || RC.DEFAULT_MAX_FAIL;
  const allPending = accId ? RC.unusedCodesForAccount(accId, maxFail) : [];
  // 每轮上限：新账号首次面对整张历史码表时逐个试会触发会话失效/登录频控
  // （2026-12-20 account2 首轮试 127 码后 code=5000）。码表已按新→旧排序，
  // 每轮只试最新一批，剩下的下轮继续。
  const perRound = Math.max(1, Number(cfg?.redeem_code?.max_per_round ?? 15) || 15);
  const pending = allPending.slice(0, perRound);
  if (!pending.length) {
    const view = accId ? RC.listForAccount(accId).summary : null;
    log(`[redeemCode] 无待兑换码${view ? `（码表 ${view.total} 个：成功 ${view.success} / 已领过 ${view.already_used} / 失败 ${view.failed} / 已过期不试 ${view.expired}）` : "（码表为空）"}`);
    return;
  }
  log(`[redeemCode] 待兑换 ${allPending.length} 个码，本轮试最新 ${pending.length} 个`);

  let okN = 0, usedN = 0, failN = 0;
  const errStat = new Map(); // 错误码 → 次数，跑完汇总一行，便于一眼看出是不是整批码都无效
  for (const c of pending) {
    if (signal?.aborted) return;
    try {
      await session.send("redeem.useCode", { code: c.code }, 15000);
      if (accId) RC.recordAttempt(accId, c.code, "success", "兑换成功");
      okN++;
      log(`[redeemCode] ${c.code} → 兑换成功`);
    } catch (e) {
      if (isCriticalSessionError(e)) throw e;
      const msg = String(e.message || "");
      const codeNum = Number(e.detail && e.detail.code) || 0;
      const hint = REDEEM_CODE_TEXT[codeNum] || "";
      // 服务端对「已领过」和「无效/过期」是两种回包，这里按文案归类
      const already = /已领取|已使用|已兑换|重复领取|already/i.test(msg);
      if (accId) RC.recordAttempt(accId, c.code, already ? "already_used" : "failed", `${msg.slice(0, 160)}${hint ? " / " + hint : ""}`);
      if (already) usedN++; else failN++;
      if (codeNum) errStat.set(codeNum, (errStat.get(codeNum) || 0) + 1);
      log(`[redeemCode] ${c.code} → ${already ? "已领过" : "失败"}${codeNum ? ` code=${codeNum}${hint ? " " + hint : ""}` : ""}`);
    }
    await sleep(stepDelay(opts));
  }
  const errLine = [...errStat.entries()].map(([c, n]) => `${c}×${n}`).join(" ");
  log(`[redeemCode] 完成：成功 ${okN} / 已领过 ${usedN} / 失败 ${failN}${errLine ? `（错误码 ${errLine}）` : ""}；失败的累计 ${maxFail} 次后不再重试`);
});

// 水桶奖励（免费时段水滴）
registerModule("waterBucket", "水桶奖励", async ({ session, log, opts }) => {
  await step(session, log, "waterwheel.enter", {}, "[waterBucket] 看板");
  await step(session, log, "waterwheel.recv", {}, "[waterBucket] 领取");
  await sleep(stepDelay(opts));
});

/* ---------------------------------------------------------------- 花灵系 */

// 花灵系统：块 132 = IFlowerElvesTot{
//   0:bookMap{[bookId]:IFlowerElvesBook{uid:0,bookId:1,lvl:2}},
//   2:placeMap{[placeId]:IFlowerElvesPlace{uid:0,placeId:1,elvesId:2,elvesNum:3,
//                                          dispEndTime:4,gainMulti:7,iid:8}}}
// op 参数已实测：flowerElvesPlace.recv{placeId} 对 placeId 1/2/3 均返回业务拒绝「栏位空闲」
// → placeId 直接取 placeMap 的键，不再依赖配置。
// elvesId = bookId + 10000（bundle: bookId2ElvesId），iid 为派遣消耗的花灵币道具 id。
registerModule("flowerElves", "花灵系统", async ({ session, log, signal, opts, cfg }) => {
  const conf = cfg?.flower_elves || {};
  await step(session, log, "flowerElvesPass.enterFlowerElvesPass", { point: [18, 0] }, "[flowerElves] 密令");
  await step(session, log, "flowerElvesPlace.recvAllReward", {}, "[flowerElves] 一键收取");

  // 工位表：键即 placeId
  const placeMap = session.loginData?.["132"]?.["2"] || {};
  const places = Object.keys(placeMap).map(Number).filter((n) => Number.isFinite(n) && n > 0);
  if (!places.length) { log("[flowerElves] 无工位数据，跳过"); return; }

  const now = Date.now();
  for (const placeId of places) {
    if (signal?.aborted) return;
    const p = placeMap[String(placeId)] || {};
    const endAt = Number(p["4"] ?? 0);
    const dispatched = endAt > 0;
    if (!dispatched) continue;
    // 已到期 → 收；未到期 → 按配置加速
    if (endAt <= now) {
      await step(session, log, "flowerElvesPlace.recv", { placeId }, `[flowerElves] 收工位${placeId}`);
    } else if (conf.auto_speed_dispatch) {
      await step(session, log, "flowerElvesPlace.speedUp", { placeId }, `[flowerElves] 加速${placeId}`);
    }
    await sleep(stepDelay(opts));
  }

  // 派遣：elvesId 由 bookMap 已解锁图鉴反推（bookId+10000）；
  // iid 是消耗的花灵币道具，服务端校验严格，未配置就跳过（瞎派会烧掉花灵币）。
  if (!conf.auto_dispatch) return;
  const bag = session.loginData?.["7"]?.["0"]?.["32"] || {};
  const bookMap = session.loginData?.["132"]?.["0"] || {};
  const moneyIid = Number(conf.dispatch_item_id ?? 0);
  if (!moneyIid) { log("[flowerElves] 未配置 dispatch_item_id（花灵币道具），跳过派遣"); return; }

  // 背包里按 elvesId2BookId(iid)=iid-10000 命中 bookMap 的才是花灵道具
  const owned = Object.keys(bag)
    .map(Number)
    .filter((iid) => Number(bag[String(iid)] ?? 0) > 0 && bookMap[String(iid - 10000)]);
  const elfId = Number(conf.dispatch_elves_id ?? 0) || owned[0] || 0;
  if (!elfId) { log("[flowerElves] 背包无花灵道具，跳过派遣"); return; }

  const free = places.find((id) => Number(placeMap[String(id)]?.["4"] ?? 0) === 0);
  if (!free) { log("[flowerElves] 工位已满，跳过派遣"); return; }
  await step(session, log, "flowerElvesPlace.dispatch",
    { placeId: free, elvesId: elfId, elvesNum: 1, iid: moneyIid },
    `[flowerElves] 派遣工位${free}`);
});

// cfg35.text：c_flowerPassTask/c_flowerElvesPassTask，[id,taskType,type,value]。
// 任务进度键为 type + "_" + param（这两表的 param 默认为0）。
const FLOWER_PASS_TASKS = {
  flowerPass: [
    [1001, 1, 2010, 3], [1002, 1, 2009, 2], [1003, 1, 3006, 50],
    [1004, 1, 3016, 15], [1005, 1, 3015, 48], [1006, 1, 3024, 50],
    [1007, 1, 3018, 1], [1008, 1, 3001, 60], [1009, 1, 3002, 60], [1011, 1, 3052, 1],
    [2001, 2, 3044, 12], [2002, 2, 3035, 100], [2003, 2, 1003, 300],
    [2004, 2, 1005, 180], [2005, 2, 3023, 300],
  ],
  flowerElvesPass: [
    [1001, 1, 3006, 50], [1002, 1, 3016, 15], [1003, 1, 3015, 48],
    [1004, 1, 3018, 1], [1005, 1, 3001, 60], [1006, 1, 3002, 60],
    [1007, 1, 3037, 5], [1008, 1, 3040, 3], [1009, 1, 3041, 3], [1011, 1, 3052, 1],
    [2001, 2, 3037, 215], [2002, 2, 3040, 60], [2003, 2, 3041, 60],
    [2004, 2, 3045, 12], [2005, 2, 3047, 100],
  ],
};

// game.18280.js 的 FlowerPassBaseMgr/FlowerPassTaskBaseMgr 动态拼接接口名。
// enterXXX{point} 仅是信誉埋点；真正刷新与领取为 .enter/.refreshTask/.taskDone/.recvOneKey。
async function collectFlowerPass({ session, log, signal, opts }, family) {
  const elves = family === "flowerElvesPass";
  const blockId = elves ? "132" : "131";
  const passKey = elves ? "3" : "0";
  const taskKey = elves ? "4" : "1";
  const point = elves ? 18 : 17;
  const tag = elves ? "[花灵密令]" : "[花之密令]";
  if (signal?.aborted) return;
  if (!await step(session, log, `${family}.${elves ? "enterFlowerElvesPass" : "enterFlowerPass"}`,
    { point: [point, 0] }, `${tag} 入口`)) return;
  await sleep(stepDelay(opts));
  if (signal?.aborted) return;
  const enter = await step(session, log, `${family}.enter`, {}, `${tag} 刷新看板`);
  if (!enter) return;
  const state = mergeModuleState(mergeModuleState({}, session.loginData?.[blockId]), enter[blockId]);
  const activityBlock = session.loginData?.["23"];
  const tmpType = elves ? 4601 : 4501;
  const activeBids = require("./gamestate").activeActs(session)
    .filter((a) => a.tmpType === tmpType)
    .map((a) => Number(activityBlock?.["1"]?.[String(a.tmpId)]?.["12"]?.["106"] || 0))
    .filter((bid) => Number.isSafeInteger(bid) && bid > 0);
  // 有活动总表时只处理进行中的真实 termId；无活动总表时才使用服务端返回的 passMap。
  const bids = [...new Set(activityBlock ? activeBids : Object.keys(state[passKey] || {}).map(Number))]
    .filter((bid) => Number.isSafeInteger(bid) && bid > 0);
  if (!bids.length) { log(`${tag} 当前无可领取的密令批次`); return; }
  for (const bid of bids) {
    if (signal?.aborted) return;
    await sleep(stepDelay(opts));
    const refreshed = await step(session, log, `${family}.refreshTask`, { bid }, `${tag} 刷新任务 ${bid}`);
    mergeModuleState(state, refreshed?.[blockId]);
    for (const [taskId, taskType, type, target] of FLOWER_PASS_TASKS[family]) {
      if (signal?.aborted) return;
      const row = state[taskKey]?.[String(bid)] || {};
      if (taskType === 1 && !(row["5"] || []).map(Number).includes(taskId)) continue;
      const progress = Number(row[taskType === 1 ? "6" : "2"]?.[`${type}_0`] || 0);
      if (progress < target || Number(row[taskType === 1 ? "8" : "4"]?.[String(taskId)] || 0) > 0) continue;
      await sleep(stepDelay(opts));
      const done = await step(session, log, `${family}.taskDone`, { bid, taskId }, `${tag} 任务 ${taskId}（${progress}/${target}）`);
      mergeModuleState(state, done?.[blockId]);
    }
    if (signal?.aborted) return;
    await sleep(stepDelay(opts));
    const rewards = await step(session, log, `${family}.recvOneKey`, { bid }, `${tag} 领取等级奖励 ${bid}`);
    mergeModuleState(state, rewards?.[blockId]);
  }
}

registerModule("elfSecret", "花灵密令", async (context) => collectFlowerPass(context, "flowerElvesPass"));

/* ---------------------------------------------------------------- 培育/花市 */

// 鲜花培育：块 101 = ICultivateTot{cultivateMap:0:{[k]:ICultivate{uid:0, flowerId:1, status:4}}}
// recv/cultivate/upgrade 都要 {flowerId}（flowerId 在 v["1"]，不是 map 键）
registerModule("cultivate", "鲜花培育", async ({ session, log, signal, opts, cfg }) => {
  const conf = cfg?.cultivate || {};
  const enter = await step(session, log, "cultivate.enterCultivate", {}, "[cultivate] 苗圃");
  let flowerIds = oputil.fieldValues(session.loginData?.["101"], "1");
  if (!flowerIds.length) flowerIds = oputil.fieldValues(enter?.["101"], "1");
  flowerIds = [...new Set(flowerIds)].slice(0, 20);
  if (!flowerIds.length) { log("[cultivate] 苗圃无数据，跳过"); return; }
  log(`[cultivate] 花种 ${flowerIds.length} 个`);

  for (const flowerId of flowerIds) {
    if (signal?.aborted) return;
    await step(session, log, "cultivate.recv", { flowerId }, `[cultivate] 收获 ${flowerId}`);
    await sleep(stepDelay(opts));
  }
  if (conf.auto_cultivate !== false) {
    for (const flowerId of flowerIds.slice(0, 5)) {
      if (signal?.aborted) return;
      await step(session, log, "cultivate.cultivate", { flowerId }, `[cultivate] 培育 ${flowerId}`);
      await sleep(stepDelay(opts));
    }
  }
  if (conf.flower_upgrade) {
    for (const flowerId of flowerIds.slice(0, 5)) {
      if (signal?.aborted) return;
      await step(session, log, "cultivate.upgrade", { flowerId }, `[cultivate] 升级 ${flowerId}`);
      await sleep(stepDelay(opts));
    }
  }
});

// 花市（好友花店）：上架/收取
registerModule("flowerMarket", "花市", async ({ session, log, signal, opts, cfg }) => {
  const conf = cfg?.flower_market || {};
  await step(session, log, "flowerMarket.enter", {}, "[flowerMarket] 进入");
  await step(session, log, "flowerMarket.harvestIncome", {}, "[flowerMarket] 收收益");
  if (conf.recv_income) await step(session, log, "flowerMarket.recvIncome", {}, "[flowerMarket] 领收入");
  await sleep(stepDelay(opts));
});

// 块104.0：rackId=1、iid=2、num=3、sellStartTime=4。
// FlowerRackMgr.getRackState：出售num件需 num*c_flowerRack.$sellTime(240秒)，只有状态2才能收款。
registerModule("flowerBounty", "花坊悬赏", async ({ session, log, signal, opts, cfg }) => {
  if (signal?.aborted) return;
  const standId = Number(cfg?.flower_bounty?.stand_id || 0);
  const stands = { 1: [1, 2], 2: [3, 4], 3: [5, 6] }; // c_flowerRack.rack
  if (standId && !stands[standId]) { log(`[flowerBounty] 未知花架组 ${standId}，未猜测花架编号`); return; }
  const rackMap = session.loginData?.["104"]?.["0"] || session.loginData?.["104"]?.[0] || {};
  const ready = [], now = Date.now();
  let selling = 0, idle = 0;
  for (const [key, v] of Object.entries(rackMap)) {
    if (!v || typeof v !== "object") continue;
    const rackId = Number(v["1"] ?? key), num = Number(v["3"] || 0), start = Number(v["4"] || 0);
    if (!rackId || (standId && !stands[standId].includes(rackId))) continue;
    if (!start) idle++;
    else if (now - start < num * 240000) selling++;
    else ready.push(rackId);
  }
  log(`[flowerBounty] 可收款 ${ready.length} 架 / 出售中 ${selling} 架 / 空闲 ${idle} 架`);
  // 已在架上的货不是待上架库存，不能拿当前rackMap重发sellOneKey；花艺模块负责制作与上架。
  for (const rackId of [...new Set(ready)]) {
    if (signal?.aborted) return;
    await step(session, log, "flowerRack.recvSellMoney", { rackId }, `[flowerBounty] 售款 rack=${rackId}`);
    await sleep(stepDelay(opts));
  }
});

// 花艺：真实签名 flowerArt.makeFlowerArt{vaseId,flowersIds,num}；上架 op 名待标定先只做制作
registerModule("flowerArt", "花艺", async ({ session, log, opts, cfg }) => {
  const conf = cfg?.flower_art || {};
  if (conf.auto_make) {
    // vaseId 花瓶 id 默认 1；flowersIds 空数组=用默认花材；num=1
    await step(session, log, "flowerArt.makeFlowerArt",
      { vaseId: Number(conf.vase_id ?? 1), flowersIds: conf.flowers_ids ?? [], num: 1 },
      "[flowerArt] 制作");
  }
  await sleep(stepDelay(opts));
});

/* ---------------------------------------------------------------- 公会系 */

// 公会建设：fml.bld({id:2})=金币建设 {id:3}=元宝建设（签名来自游戏 bundle）
registerModule("guildBuild", "公会建设", async ({ session, log, signal, opts, cfg }) => {
  const conf = cfg?.guild || {};
  const goldCnt = Math.max(0, Number(conf.build_gold_count ?? 4));
  const dmdCnt = Math.max(0, Number(conf.build_yuanbao_count ?? 0));
  for (let i = 0; i < goldCnt; i++) {
    if (signal?.aborted) return;
    const v = await step(session, log, "fml.bld", { id: 2 }, "[guildBuild] 金币建设");
    if (!v || !Object.keys(v).length) break;
    await sleep(stepDelay(opts));
  }
  for (let i = 0; i < dmdCnt; i++) {
    if (signal?.aborted) return;
    const v = await step(session, log, "fml.bld", { id: 3 }, "[guildBuild] 元宝建设");
    if (!v || !Object.keys(v).length) break;
    await sleep(stepDelay(opts));
  }
});

// 公会土地：enter → harvestAll 一键收
registerModule("guildLand", "公会土地", async ({ session, log, signal, opts }) => {
  await step(session, log, "fml.enter", {}, "[guildLand] 看板");
  await step(session, log, "fmlLand.harvestAll", {}, "[guildLand] 一键收获");
  await sleep(stepDelay(opts));
});

// 公会鲜花分享：块 25(IFmlTot)[107] = IFmlFlowerShare{uid:0, slotMap:1:{[slotId]:slot}}
// take{dstUid, slotId} 收取 + recvRwd{slotIds} 领奖
registerModule("guildShare", "公会分享", async ({ session, log, signal, opts, cfg }) => {
  const dstUid = Number(cfg?.guild?.share_dst_uid ?? 0);
  const share = session.loginData?.["25"]?.["107"] || {};
  const slotMap = share["1"] || {};
  const slotIds = Object.keys(slotMap).map(Number).filter(Boolean);
  if (!slotIds.length) { log("[guildShare] 没有可收取的分享位"); return; }
  for (const slotId of slotIds.slice(0, 10)) {
    if (signal?.aborted) return;
    await step(session, log, "fmlFlowerShare.take", { dstUid, slotId }, `[guildShare] 收取 slot=${slotId}`);
    await sleep(stepDelay(opts));
  }
  await step(session, log, "fmlFlowerShare.recvRwd", { slotIds }, "[guildShare] 领奖");
  await sleep(stepDelay(opts));
});

// 公会竞赛：块 25(IFmlTot)[110] = fmlRaceUsrRcdMap{[batchId]:IFmlRaceUsrRcd}
// takeTaskData(字段7) = IFmlRaceTakeTask{taskMsId:0, taskId:1, targetCnt:2, finishCnt:3}
registerModule("guildRace", "公会竞赛", async ({ session, log, signal, opts }) => {
  await step(session, log, "fmlRace.enter", {}, "[guildRace] 看板");
  const rcdMap = session.loginData?.["25"]?.["110"] || {};
  const tasks = [];
  for (const [batchId, rcd] of Object.entries(rcdMap)) {
    if (!rcd || typeof rcd !== "object") continue;
    const t = rcd["7"];
    if (t && typeof t === "object" && Number(t["0"]) > 0) {
      tasks.push({ batchId: Number(batchId), taskMsId: Number(t["0"]), done: Number(t["3"] ?? 0), target: Number(t["2"] ?? 0) });
    }
  }
  if (!tasks.length) { log("[guildRace] 没有进行中的竞赛任务"); return; }
  for (const t of tasks) {
    if (signal?.aborted) return;
    await step(session, log, "fmlRace.takeTask", { taskMsId: t.taskMsId }, `[guildRace] 接任务 ${t.taskMsId}`);
    await sleep(stepDelay(opts));
    if (t.done >= t.target && t.target > 0) {
      await step(session, log, "fmlRace.finishTask", { taskMsId: t.taskMsId }, `[guildRace] 完成 ${t.taskMsId}`);
      await sleep(stepDelay(opts));
    }
    await step(session, log, "fmlRace.recvRwd", {}, "[guildRace] 领奖");
    await sleep(stepDelay(opts));
  }
});

// 公会红包：actFmlRedEnvelope.enter{batchId} 看板 → list 红包 → pick{batchId,id} 领取
registerModule("guildRedpack", "公会红包", async ({ session, log, signal, opts, cfg }) => {
  const batchId = Number(cfg?.guild?.redpack_batch_id ?? 1);
  await step(session, log, "actFmlRedEnvelope.enter", { batchId }, "[guildRedpack] 看板");
  const list = await step(session, log, "actFmlRedEnvelope.list", { batchId }, "[guildRedpack] 列表");
  const ids = oputil.idsFromObjects(list, "id").slice(0, 10);
  for (const id of ids) {
    if (signal?.aborted) return;
    await step(session, log, "actFmlRedEnvelope.pick", { batchId, id }, `[guildRedpack] 领取 ${id}`);
    await sleep(stepDelay(opts));
  }
  if (!ids.length) log("[guildRedpack] 无可领红包");
});

/* ---------------------------------------------------------------- 商店系 */

// 商店礼包（免费礼包）：商城免费元宝礼包

// usr.share{shareId:8,ext:{opType:1,id:1}}，dLimit=4/天、间隔 2 小时。
// 今日已领看分享块 31.0[8] recvCnt（日切见 shareRecvCnt），上次成功看 recvTime=4（缺失用 uTime=6）；
// 每轮最多领 1 次，间隔没到不盲发。
registerModule("shopGiftbag", "商店礼包", async ({ session, log, signal, opts }) => {
  if (signal?.aborted) return;
  await step(session, log, "shopGiftbag.enter", {}, "[shopGiftbag] 看板");
  if (signal?.aborted) return;
  // shop.giftAll 只是客户端红点逻辑名、非游戏 op，发送恒回「路由参数有误」，
  // 且 c_shop_giftbag 其余礼包均为付费充值包；免费项只有 share8，已在下方领取。
  const recvCnt = shareRecvCnt(session, 8);
  if (recvCnt >= 4) { log("[shopGiftbag] 商城免费元宝礼包今日已领满 4/4"); return; }
  const s = shareState(session, 8);
  const last = Number(s["4"] || s["6"] || 0);
  const waitMs = last > 0 ? last + 2 * 3600000 - Date.now() : 0;
  if (waitMs > 0) {
    log(`[shopGiftbag] 商城免费元宝礼包今日 ${recvCnt}/4，约 ${Math.ceil(waitMs / 60000)} 分钟后可再领`);
    return;
  }
  await sleep(stepDelay(opts));
  if (signal?.aborted) return;
  await step(session, log, "usr.share", { shareId: 8, ext: { opType: 1, id: 1 } },
    `[shopGiftbag] 商城免费元宝礼包 ${recvCnt + 1}/4`);
  await sleep(stepDelay(opts));
});

// 培育商店
registerModule("shopCultivate", "培育商店", async ({ session, log, opts }) => {
  await step(session, log, "shopCultivate.enter", {}, "[shopCultivate] 看板");
  await sleep(stepDelay(opts));
});

// VIP 商店
registerModule("vipShop", "VIP 商店", async ({ session, log, opts }) => {
  await step(session, log, "shop.vip", {}, "[vipShop] 看板");
  await sleep(stepDelay(opts));
});

/* ---------------------------------------------------------------- 其他 */

// 喵屋扩展： souvenir 纪念品 + decorate 装饰
registerModule("zooExtra", "喵屋扩展", async ({ session, log, opts }) => {
  await step(session, log, "zoo.petSouvenirEnter", {}, "[zooExtra] 纪念品");
  await step(session, log, "zoo.decorateEnter", {}, "[zooExtra] 装饰");
  await sleep(stepDelay(opts));
});

// 珍珠：hire 雇佣 + draw{count} 采摘
registerModule("pearl", "珍珠", async ({ session, log, signal, opts, cfg }) => {
  const conf = cfg?.pearl || {};
  await step(session, log, "pearl.enter", {}, "[pearl] 看板");
  if (conf.enable_free_pearl !== false) {
    await step(session, log, "pearl.freeDraw", {}, "[pearl] 免费采摘");
  }
  if (conf.enable_auto_draw) {
    await step(session, log, "pearl.draw", { count: 1 }, "[pearl] 采摘");
  }
  await sleep(stepDelay(opts));
});

// 图鉴：collectFlower 收集 + artReward 领奖
registerModule("album", "图鉴", async ({ session, log, opts }) => {
  await step(session, log, "album.all", {}, "[album] 看板");
  await step(session, log, "album.artReward", {}, "[album] 领奖");
  await sleep(stepDelay(opts));
});

// 摇钱树
registerModule("moneyTree", "摇钱树", async ({ session, log, opts }) => {
  await step(session, log, "moneyTree.enter", {}, "[moneyTree] 看板");
  await step(session, log, "moneyTree.recv", {}, "[moneyTree] 领取");
  await sleep(stepDelay(opts));
});

// 货郎（peddler）：invest 投资
registerModule("peddler", "货郎", async ({ session, log, opts }) => {
  await step(session, log, "peddler.enter", {}, "[peddler] 看板");
  await step(session, log, "peddler.invest", {}, "[peddler] 投资");
  await sleep(stepDelay(opts));
});

// 材料精炼：bag.combine{iid,num}（真实签名，iid=物品id num=数量）
registerModule("materialRefining", "材料精炼", async ({ session, log, signal, opts, cfg }) => {
  const rules = cfg?.material_refining?.item_rules || {};
  for (const [id, rule] of Object.entries(rules)) {
    if (signal?.aborted) return;
    if (!rule || !rule.enabled) continue;
    const v = await step(session, log, "bag.combine", { iid: Number(id), num: 1 }, `[materialRefining] 精炼 ${id}`);
    if (v && Object.keys(v).length) await sleep(stepDelay(opts));
  }
});

// 好友申请一键处理：frd.handleApplyBatch{agree,uids}（uids=[] 表示全部）
registerModule("friendAccept", "好友申请", async ({ session, log, opts }) => {
  await step(session, log, "frd.handleApplyBatch", { agree: 1, uids: [] }, "[friendAccept] 同意全部");
  await sleep(stepDelay(opts));
});

// 居民订单（op 待标定，先记录不中断）
registerModule("residentOrders", "居民订单", async ({ session, log }) => {
  log("[residentOrders] op 名待标定，跳过");
});

// 鱼乐无穷（娱乐城小游戏）：块 35 = IMiniGameTot{map:0:{[k]:IMiniGame{uid:0, type:1, rcdMap:2:{[copyId]:...}}}}
// 每个小游戏按 type 进 → 按 copyId 开始/结束
registerModule("actYule", "鱼乐无穷", async ({ session, log, signal, opts, cfg }) => {
  const conf = cfg?.activity?.yule || {};
  const games = oputil.entriesOf(session.loginData?.["35"]);
  if (!games.length) { log("[actYule] 没有可玩小游戏"); return; }
  for (const g of games) {
    if (signal?.aborted) return;
    const type = Number(g["1"] ?? 0);
    if (!type) continue;
    const copyIds = Object.keys(g["2"] || {}).map(Number).filter(Boolean);
    const enter = await step(session, log, "miniGame.enterMiniGame", { type }, `[actYule] 进入小游戏 type=${type}`);
    const copyId = copyIds[0] || oputil.numByKey(enter, "copyId") || 0;
    if (!copyId) { log(`[actYule] type=${type} 无 copyId，跳过`); continue; }
    await sleep(stepDelay(opts));
    await step(session, log, "miniGame.startMiniGame", { copyId, type }, `[actYule] 开始 ${copyId}`);
    await sleep(stepDelay(opts));
    await step(session, log, "miniGame.endMiniGame", { copyId, type }, `[actYule] 结束 ${copyId}`);
    await sleep(stepDelay(opts));
  }
  log(`[actYule] 小游戏 ${games.length} 个轮完（open_box=${!!conf.open_box} fast=${!!conf.fast_game}）`);
});

// 花之密令与花灵密令采用各自的 DS 块、活动 tmpType 与任务表。
registerModule("flowerSecret", "花之密令", async (context) => collectFlowerPass(context, "flowerPass"));

// 公会抚摸（op 待标定）
registerModule("guildTouch", "公会抚摸", async ({ session, log }) => {
  log("[guildTouch] op 名待标定，跳过");
});

/* 签到码表与 signCall 定义在文件前部（dailySign 之前），此处直接复用 */

// 自动签到（活动签到）：signType 的 type 是必填参数。
// 实测只有 type=1 合法（2..24 全回 3503），enter 回空包表示当前没有进行中的活动签到。
registerModule("autoMakeupSign", "自动签到", async ({ session, log, opts }) => {
  const type = 1;
  await signCall(session, log, "signType.enter", { type }, "[autoMakeupSign] 活动看板");
  await sleep(stepDelay(opts));
  await signCall(session, log, "signType.sign", { type }, "[autoMakeupSign] 活动签到");
  await sleep(stepDelay(opts));
  await signCall(session, log, "signType.recv", { type }, "[autoMakeupSign] 活动领奖");
  await sleep(stepDelay(opts));
});

// 回归签到（playerBack 三件套）：sign 幂等（已签过回空包），signRecv 领完报 259。
// 实测首轮产出：块 148 状态 0→1→2，并掉奖励（块 7 的 33/7 计数增加）。
registerModule("playerBack", "回归签到", async ({ session, log, opts }) => {
  await signCall(session, log, "playerBack.signEnter", {}, "[playerBack] 看板");
  await sleep(stepDelay(opts));
  await signCall(session, log, "playerBack.sign", {}, "[playerBack] 签到");
  await sleep(stepDelay(opts));
  await signCall(session, log, "playerBack.signRecv", {}, "[playerBack] 领奖");
  await sleep(stepDelay(opts));
});

/* ---------------------------------------------------------------- 种花（land 配置全参数落地） */

// 块 100 = IUsrLandTot{usrLand:0:{uid:0, landMap:1:{[landId]:ILand}}}
// ILand{flowerId:0, state:1, lvl:2, harvestCnt:3, stealUids:4, nextTime:5, elvesId:6, plantTime:7}
// 实测语义（state 优先，与 gamestate.classifyLands 一致）：flowerId=0 → 空地；
// state=1 刚种下/待浇水（nextTime 为 null）、state=2 生长中、state=3 成熟可收。
// 旧判据只看 nextTime 会把 state=1 误判成熟，逐块 harvest 触发 97777 频控。
function landMapOf(block) {
  const m = block && (block["0"] || block[0]);
  const map = m && (m["1"] || m[1]);
  return map && typeof map === "object" ? map : {};
}

function latestLandMap(session, response) {
  const live = landMapOf(session?.loginData?.["100"]);
  return Object.keys(live).length ? live : landMapOf(response?.["100"]);
}

/** 把 landMap 拆成 {empty:[], mature:[], growing:[]}，元素 {landId, flowerId, nextTime} */
function classifyLands(map, now) {
  const empty = [], mature = [], growing = [];
  for (const [k, L] of Object.entries(map)) {
    const landId = Number(k);
    if (!Number.isFinite(landId)) continue;
    const flowerId = Number(L?.["0"] ?? 0);
    const nextTime = Number(L?.["5"] ?? 0);
    const state = Number(L?.["1"] ?? -1);
    const row = { landId, flowerId, nextTime, state };
    if (!flowerId) empty.push(row);
    else if (state === 3) mature.push(row);
    else if (nextTime > now) growing.push(row);
    else if (nextTime > 0 && nextTime <= now) mature.push(row);
    else if (state === 1 || state === 2) growing.push(row);
    else mature.push(row);
  }
  const byId = (a, b) => a.landId - b.landId;
  return { empty: empty.sort(byId), mature: mature.sort(byId), growing: growing.sort(byId) };
}

/**
 * 已培育花种集合（块 101 = ICultivateTot{0:{[flowerId]:ICultivate{flowerId:1,status:4}}}）。
 * 服务端只允许种「培育成功」的花，否则回「花朵培育尚未成功」。
 * 实测：549 种花种在背包里，只有 195 种在培育表里 → 不滤会挑到不能种的。
 * 只取 status=2（已培育成功）；status=0 待培育 / 1 培育中都不进种植池。
 * 培育表无数据时返回 null（不做过滤，保持原行为）；有表但无一朵培育成功时
 * 返回空集（种植池随之为空、跳过种植），不能返回 null 把未培育花放进来。
 */
function cultivatedSet(session) {
  const blk = session?.loginData?.["101"] ?? session?.loginData?.[101];
  const m = blk && (blk["0"] ?? blk[0]);
  if (!m || typeof m !== "object" || !Object.keys(m).length) return null;
  const ids = Object.entries(m)
    .filter(([, v]) => v && typeof v === "object" && Number(v["4"] ?? 0) === 2)
    .map(([k, v]) => Number(v["1"] ?? k))
    .filter((n) => Number.isFinite(n) && n > 0);
  return new Set(ids);
}

/* 单批地块上限：一次 plantBatch 失败只损失这么多块，不会整场清零 */
const PLANT_MAX_PER_BATCH = 8;

/** 花种按库存升序（库存最少优先） */
function byStockAsc(pool) {
  return pool.slice().sort((a, b) => a.count - b.count || a.flower_id - b.flower_id);
}

/**
 * 轮流填 n 个位置。
 * 同一种花连续取 PLANT_MAX_PER_BATCH 块（而不是每块换一个花），
 * 这样 planPlanting 合并同花时能凑满整批，少发 HTTP 请求。
 */
function cycleFill(ids, n) {
  return chunkedCycle(ids, n, PLANT_MAX_PER_BATCH);
}

/**
 * 连续取同一个 id 的块，让相邻同花能合并成批（单批上限 PLANT_MAX_PER_BATCH）。
 */
function chunkedCycle(ids, n, chunk = PLANT_MAX_PER_BATCH) {
  const out = [];
  if (!ids.length || n <= 0) return out;
  let i = 0;
  while (out.length < n) {
    const id = ids[i % ids.length];
    const take = Math.min(chunk, n - out.length);
    for (let j = 0; j < take; j++) out.push(id);
    i++;
  }
  return out;
}

/**
 * 按缺口从大到小填充，但限制单朵占比。
 * 旧实现 take=min(need, 剩余) → 缺口最大的一朵直接吃掉整片地（need=1491 时 64 块全是它），
 * 这朵花一旦不可种（服务端回「花朵培育尚未成功」），整场 0 块。
 * 现在用「注水法」平分：缺口小的先按需满足，剩下的在缺口大的花之间均分，
 * 单一朵最多拿 quota 块，剩余槽位用 fallbackIds 分块轮换补齐。
 */
function gapFill(gaps, n, fallbackIds) {
  if (!gaps.length) return chunkedCycle(fallbackIds, n);
  // 参与本轮的花种数：n/8 → 至少 8 块，避免一株通吃
  const K = Math.max(1, Math.min(gaps.length, Math.ceil(n / PLANT_MAX_PER_BATCH)));
  const picked = gaps.slice(0, K).map((g) => ({ id: g.flower_id, need: Math.max(1, g.need), alloc: 0 }));
  // 注水：缺口小的先按需满足，剩余在缺口大的之间均分（每朵上限 quota）
  const quota = Math.max(1, Math.ceil(n / K));
  const asc = picked.slice().sort((a, b) => a.need - b.need || a.id - b.id);
  let rem = n;
  for (let i = 0; i < asc.length; i++) {
    const it = asc[i];
    const fair = Math.floor(rem / (asc.length - i)); // 剩余花之间的公平份额
    const take = Math.min(it.need, quota, fair);
    it.alloc = take;
    rem -= take;
  }
  const out = [];
  for (const p of picked) for (let i = 0; i < p.alloc; i++) out.push(p.id);
  if (out.length < n) for (const id of chunkedCycle(fallbackIds, n - out.length)) out.push(id);
  return out;
}

/** 特需花朵归一化：[{flower_id,target_count}] 或旧版 [id...] → [{flower_id,need,target}] */
function normCustomFlowers(raw, pool) {
  const byId = new Map(pool.map((p) => [p.flower_id, p]));
  const out = [];
  if (!Array.isArray(raw)) return out;
  for (const it of raw) {
    if (it && typeof it === "object") {
      const id = Number(it.flower_id ?? it.id ?? 0);
      if (!byId.has(id)) continue;
      const target = Number(it.target_count ?? 0);
      const have = byId.get(id).count;
      const need = target > 0 ? target - have : 1;
      if (need > 0) out.push({ flower_id: id, need, target });
    } else {
      const id = Number(it);
      if (byId.has(id)) out.push({ flower_id: id, need: 1, target: 0 });
    }
  }
  return out;
}

/**
 * 按 plant_mode 生成「每块地种什么」的序列（长度 = n）。
 * 参考站 5 种模式语义：
 *   quality      — 指定品质（pool 已在 flowers.filter 按品质滤过），按库存均衡轮换
 *   specific     — 指定花朵，只在 specific_flower_ids 里轮换
 *   count        — 库存最少优先
 *   restock      — 补到 restock_count，缺口大的优先
 *   top_restock  — 只对置顶花补到 top_restock_count
 *   demand       — 按实际消耗补种：conf._demandRates 为 Map<flowerId,日消耗>，
 *                  库存可撑天数 < demand_cover_days（默认7）的花优先，
 *                  缺口 = 日消耗×目标天数 − 库存；无消耗数据/已覆盖时退回 restock
 */
function pickSequence(n, pool, conf) {
  const mode = String(conf.plant_mode || "restock");
  const byId = new Map(pool.map((p) => [p.flower_id, p]));
  const pick = (ids) => (ids || []).map(Number).filter((id) => byId.has(id));
  const asc = byStockAsc(pool).map((p) => p.flower_id);
  if (!asc.length) return [];

  if (mode === "specific") {
    const ids = pick(conf.specific_flower_ids);
    // 指定花朵为空或全都不可种时，退回库存最少优先，避免直接不种
    return cycleFill(ids.length ? ids : asc, n);
  }
  if (mode === "quality" || mode === "count") {
    return cycleFill(asc, n);
  }
  if (mode === "top_restock") {
    const top = pick(conf.specific_flower_ids);
    const t = Number(conf.top_restock_count ?? 0) || Number(conf.restock_count ?? 0);
    const sub = top.length ? pool.filter((p) => top.includes(p.flower_id)) : pool;
    const gaps = sub
      .map((p) => ({ ...p, need: t > 0 ? t - p.count : 1 }))
      .filter((p) => p.need > 0)
      .sort((a, b) => b.need - a.need || a.flower_id - b.flower_id);
    const subAsc = byStockAsc(sub).map((p) => p.flower_id);
    return gaps.length ? gapFill(gaps, n, subAsc) : cycleFill(subAsc, n);
  }

  if (mode === "demand") {
    const rates = conf._demandRates instanceof Map ? conf._demandRates : new Map();
    const coverDays = Math.max(1, Number(conf.demand_cover_days ?? 7) || 7);
    const minRate = Math.max(0, Number(conf.demand_min_rate ?? 1) || 0);
    const gaps = pool
      .map((p) => {
        const rate = Number(rates.get(p.flower_id) || 0);
        return { ...p, rate, need: rate >= minRate ? Math.ceil(rate * coverDays) - p.count : 0 };
      })
      .filter((p) => p.need > 0)
      // 可撑天数少的先补；同天数消耗大的先补
      .sort((a, b) => (a.count / a.rate) - (b.count / b.rate) || b.rate - a.rate || a.flower_id - b.flower_id);
    if (gaps.length) return gapFill(gaps, n, asc);
    // 无消耗数据或高消耗花库存已覆盖目标天数：退回 restock 逻辑（下方）
  }

  // restock（默认）
  const t = Number(conf.restock_count ?? 0);
  const gaps = pool
    .map((p) => ({ ...p, need: t > 0 ? t - p.count : 1 }))
    .filter((p) => p.need > 0)
    .sort((a, b) => b.need - a.need || a.flower_id - b.flower_id);
  if (gaps.length) return gapFill(gaps, n, asc);
  // 全部已达目标库存：库存最少优先轮换。
  // 旧实现取「库存最多」那一朵铺满全场 → 64 块地全种同一朵，还可能是不能种的。
  return cycleFill(asc, n);
}

/** 把批次拆到单批上限以内 */
function splitBatches(batches) {
  const out = [];
  for (const b of batches) {
    for (let i = 0; i < b.landIds.length; i += PLANT_MAX_PER_BATCH) {
      out.push({ flowerId: b.flowerId, landIds: b.landIds.slice(i, i + PLANT_MAX_PER_BATCH) });
    }
  }
  return out;
}

/** 按 plant_mode 把空地分配给花种，返回 [{flowerId, landIds}] */
function planPlanting(emptyLands, pool, conf) {
  if (!emptyLands.length || !pool.length) return [];
  const landIds = emptyLands.map((x) => x.landId);
  const batches = [];

  // 特需定制：前 N 块地优先种特需花，满足 target_count 后自动让位给常规策略
  let restLands = landIds;
  if (conf.custom_plant_enabled && Number(conf.custom_plant_lands) > 0) {
    const n = Math.min(Number(conf.custom_plant_lands), landIds.length);
    const specs = normCustomFlowers(conf.custom_plant_flowers, pool);
    if (n > 0 && specs.length) {
      const take = landIds.slice(0, n);
      const ordered = specs.slice().sort((a, b) => b.need - a.need || a.flower_id - b.flower_id);
      let cursor = 0;
      for (const s of ordered) {
        if (cursor >= take.length) break;
        const cnt = Math.min(s.need, take.length - cursor);
        batches.push({ flowerId: s.flower_id, landIds: take.slice(cursor, cursor + cnt) });
        cursor += cnt;
      }
      restLands = landIds.slice(n);
    }
  }
  if (!restLands.length) return splitBatches(batches);

  const seq = pickSequence(restLands.length, pool, conf);

  // 规整种植：每 plant_group_size 块同一种花，任何种植模式都生效
  const groupSize = Number(conf.plant_group_size ?? 0);
  if (conf.grouped_plant_enabled && groupSize > 1) {
    const distinct = [...new Set(seq)];
    if (distinct.length) {
      for (let i = 0, gi = 0; i < seq.length; i += groupSize, gi++) {
        const f = distinct[gi % distinct.length];
        for (let j = i; j < Math.min(i + groupSize, seq.length); j++) seq[j] = f;
      }
    }
  }

  // 连续同花合并成批
  let curF = 0;
  let curL = [];
  for (let i = 0; i < seq.length; i++) {
    const f = seq[i];
    if (f !== curF) {
      if (curL.length) batches.push({ flowerId: curF, landIds: curL });
      curF = f;
      curL = [];
    }
    curL.push(restLands[i]);
  }
  if (curL.length) batches.push({ flowerId: curF, landIds: curL });
  return splitBatches(batches);
}

// 种花配置（script_modules.land）：收获 → 解锁 → 按策略种植 → 加速 → 浇水
registerModule("landPlant", "种花配置", async ({ session, log, signal, opts, cfg, account }) => {
  const conf = cfg?.land_plant || {};
  const flowers = require("./flowers");

  // 1) 刷新地块
  let blk = null;
  try { blk = await session.send("usrLand.refresh", {}); } catch (e) { if (isCriticalSessionError(e)) throw e; /* 失败用登录态 */ }
  let map = latestLandMap(session, blk);
  if (!Object.keys(map).length) { log("[landPlant] 无地块数据，跳过"); return; }

  let now = Date.now();
  let { empty, mature } = classifyLands(map, now);
  log(`[landPlant] 地块 ${Object.keys(map).length}：空 ${empty.length} / 成熟 ${mature.length}`);
  const harvestDelay = Number(conf.harvest_delay_minutes ?? 0);
  const delayAfterHarvest = conf.auto_harvest !== false && mature.length > 0 && Number.isFinite(harvestDelay) && harvestDelay > 0;

  // 2) 收获 —— 回包「N 段」是数据段数（7/23/100/119/124），不是地块数。
  //    真实收了几块只能靠前后 diff：原本成熟、现在变空地 = 清空；原本成熟、现在 nextTime>now = 续种下一轮。
  if (conf.auto_harvest !== false && mature.length) {
    const beforeMature = new Set(mature.map((x) => x.landId));
    const v = await step(session, log, "usrLand.harvestOneKey", {}, "[landPlant] 一键收获");
    if (v && Object.keys(v).length) {
      await sleep(stepDelay(opts));
      try {
        const r = await session.send("usrLand.refresh", {});
        const fresh = latestLandMap(session, r);
        if (Object.keys(fresh).length) map = fresh;
      } catch (e) { if (isCriticalSessionError(e)) throw e; /* 刷新失败沿用旧数据 */ }
      now = Date.now();
      const afterHarvest = classifyLands(map, now);
      ({ empty, mature } = afterHarvest);
      const nowEmpty = new Set(empty.map((x) => x.landId));
      const nowGrowing = new Set(afterHarvest.growing.map((x) => x.landId));
      const cleared = [...beforeMature].filter((id) => nowEmpty.has(id)).length;
      const regrown = [...beforeMature].filter((id) => nowGrowing.has(id)).length;
      log(`[landPlant] 收获 ${cleared + regrown}/${beforeMature.size} 块（清空 ${cleared} / 续种下一轮 ${regrown}）→ 现空 ${empty.length} 成熟 ${mature.length}`);
    }
    // 单块兜底：抓包实测客户端收花是逐块发 usrLand.harvest{landId}（一次会话 64 次），
    // 一键收获对部分地块（VIP 地、活动地、刚成熟）会静默漏收，漏了就地补，别指望下一轮。
    if (mature.length) {
      // 服务端对 usrLand.harvest 的频控是 [3,70]（最小间隔 3 秒、窗口内 70 次）。
      // 旧实现 400ms 一块、一次最多 64 块，几发就被 97777 打回。
      // 现在按频控间隔、单轮上限执行；会话失效、限流和显式 abort 会上抛给引擎处理。
      const PER_PLOT_GAP = Math.max(3000, stepDelay(opts));
      const MAX_PER_PLOT = 20;
      const todo = mature.slice(0, MAX_PER_PLOT);
      log(`[landPlant] 一键收获后仍有 ${mature.length} 块成熟，逐块补收 ${todo.length} 块（间隔 ${PER_PLOT_GAP}ms）`);
      let got = 0;
      for (const m of todo) {
        if (signal?.aborted) return;
        try {
          const r = await session.send("usrLand.harvest", { landId: m.landId }, 10000);
          if (r && Object.keys(r).length) got++;
        } catch (e) {
          if (isCriticalSessionError(e)) throw e;
          log(`[landPlant] 收 ${m.landId} 跳过：${String(e.message).slice(0, 40)}`);
        }
        await sleep(PER_PLOT_GAP);
      }
      log(`[landPlant] 逐块收获完成 ${got}/${todo.length}`);
      try {
        const r = await session.send("usrLand.refresh", {});
        const fresh = latestLandMap(session, r);
        if (Object.keys(fresh).length) map = fresh;
      } catch (e) { if (isCriticalSessionError(e)) throw e; /* 刷新失败沿用旧数据 */ }
      now = Date.now();
      ({ empty, mature } = classifyLands(map, now));
      log(`[landPlant] 补收后 → 空 ${empty.length} 成熟 ${mature.length}`);
    }
  }

  // 延迟必须发生在收获后、种植前；按配置等待完整时长，并允许停止信号中断。
  if (delayAfterHarvest) {
    const waitMs = Math.floor(harvestDelay * 60000);
    const deadline = Date.now() + waitMs;
    log(`[landPlant] 收获后按配置等待 ${harvestDelay} 分钟再种植`);
    while (!signal?.aborted && Date.now() < deadline) {
      await sleep(Math.min(1000, deadline - Date.now()));
    }
    if (signal?.aborted) return;
  }

  // 3) 解锁新土地；c_farmLand 只定义1001..1064，满64块后不得请求不存在的1065。
  if (conf.unlock_land) {
    const ids = Object.keys(map).map(Number).filter(Number.isFinite);
    const nextId = ids.length ? Math.max(...ids) + 1 : 0;
    if (nextId >= 1001 && nextId <= 1064) {
      const v = await step(session, log, "usrLand.unlockLand", { landId: nextId }, `[landPlant] 解锁 ${nextId}`);
      if (v && Object.keys(v).length) await sleep(stepDelay(opts));
    } else if (nextId > 1064) log("[landPlant] 已解锁客户端全部64块土地");
  }

  // 4) 种植
  if (conf.auto_plant !== false && empty.length) {
    const bag = session.loginData?.["7"]?.["0"]?.["32"] || {};
    const mode = String(conf.plant_mode || "restock");
    // 指定花朵只在 specific 模式下当白名单；其他模式下它是「置顶花朵」，不能拿来过滤池子
    let pool = flowers.filter(flowers.fromBag(bag), {
      qualityFilter: conf.quality_filter,
      flowerIds: mode === "specific" ? conf.specific_flower_ids : undefined,
      excludeIds: conf.plant_blacklist,
      levelMin: conf.flower_level_min,
      levelMax: conf.flower_level_max,
    });

    // 只留「培育成功」的花：否则服务端回「花朵培育尚未成功」，整批全废
    const cultivated = cultivatedSet(session);
    if (cultivated) {
      const raw = pool.length;
      pool = pool.filter((f) => cultivated.has(f.flower_id));
      if (pool.length !== raw) log(`[landPlant] 花种池 ${raw} → ${pool.length} 种（滤掉未培育）`);
    }

    // 持久回避实测不可种的花：培育表 status=2 仍有少数花服务端回
    // 「花朵培育尚未成功」（一号实测 4 种、每轮白试一整批），
    // 硬失败后记入 runstate 回避 7 天，培育成功后自动重试。
    const rsPlant = require("./runstate");
    const badKey = `plantBad:${account?.id || ""}`;
    const badUntil = rsPlant.get(badKey) || {};
    const nowMs = Date.now();
    const knownBad = new Set(Object.entries(badUntil)
      .filter(([, until]) => Number(until) > nowMs).map(([id]) => Number(id)));
    if (knownBad.size && mode !== "specific") {
      const raw = pool.length;
      pool = pool.filter((f) => !knownBad.has(f.flower_id));
      if (pool.length !== raw) log(`[landPlant] 回避实测不可种 ${raw - pool.length} 种（7天后重试）`);
    }

    if (!pool.length) {
      // specific 是用户显式白名单，不可擅自替换成别的花；其余模式过滤后为空时，
      // 回退到「背包里且已培育」的全部花种，避免账户因 quality 配太窄而长期空地。
      const explicitOnly = mode === "specific";
      const fb = flowers.filter(flowers.fromBag(bag), {});
      const fallback = cultivated ? fb.filter((f) => cultivated.has(f.flower_id)) : fb;
      if (explicitOnly || !fallback.length) {
        log(`[landPlant] 花种池为空（模式 ${mode} / 品质 ${JSON.stringify(conf.quality_filter || [])} / 指定 ${JSON.stringify(conf.specific_flower_ids || [])}）${explicitOnly ? "，指定花朵均不可种，尊重设置不替换" : "，且背包无可种花"}，跳过种植`);
      } else {
        log(`[landPlant] 花种池为空，回退到 ${fallback.length} 种已培育花种继续种植`);
        pool = fallback;
      }
    }

    if (pool.length) {
      // task_priority：按任务需求排序花种（主任务/日常/居民订单谁在前就先种谁）
      const prio = Object.keys(conf.task_priority || {}).filter((k) => conf.task_priority[k]);
      let orderedPool = pool;
      if (prio.length) {
        orderedPool = pool.slice().sort((a, b) => {
          const ia = prio.findIndex((k) => k.includes(String(a.flower_id)) || k.includes(a.name));
          const ib = prio.findIndex((k) => k.includes(String(b.flower_id)) || k.includes(b.name));
          return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib);
        });
        log(`[landPlant] 任务优先级 ${prio.join(" > ")}`);
      }
      // demand 模式：注入近 3 天实际消耗率，按库存可撑天数补种
      const planConf = mode === "demand"
        ? { ...conf, _demandRates: require("./demand").rates(account?.id, 3) }
        : conf;
      if (mode === "demand") {
        const coverDays = Math.max(1, Number(conf.demand_cover_days ?? 7) || 7);
        const urgent = orderedPool
          .map((p) => ({ ...p, rate: Number(planConf._demandRates.get(p.flower_id) || 0) }))
          .filter((p) => p.rate >= Math.max(0, Number(conf.demand_min_rate ?? 1) || 0)
            && p.count < p.rate * coverDays)
          .sort((a, b) => (a.count / a.rate) - (b.count / b.rate))
          .slice(0, 5);
        log(urgent.length
          ? `[landPlant] 按消耗补种（目标覆盖 ${coverDays} 天）：${urgent.map((p) => `${p.name} 日耗${p.rate.toFixed(1)} 库存${p.count} 可撑${(p.count / p.rate).toFixed(1)}天`).join("；")}`
          : `[landPlant] 按消耗补种：高消耗花库存均已覆盖 ${coverDays} 天，退回补库存轮换`);
      }
      const firstPlan = planPlanting(empty, orderedPool, planConf);
      log(`[landPlant] 种植计划 ${firstPlan.length} 批（模式 ${mode}，可用花种 ${orderedPool.length}）`);

      // 弹性种植：
      //  - 硬失败（培育未成功/未解锁/未开放）→ 该花本轮回避，剩余地块交给其它花重排；
      //  - 软失败（操作频繁/超时/网络）→ 不退避整场、不拉黑，记录后继续，整轮无进展时退避重试；
      //  - 旧实现只要一轮碰上「限频」就 !progress 直接 break，导致账户偶发 0 种植、留下空地。
      const isHard = (msg) => /培育|未解锁|未开放|无法种植|不可种植/.test(msg);

      const bad = new Set();
      const done = new Set();
      let pending = empty.map((x) => x.landId);
      let guard = 0;
      const MAX_ROUNDS = 30;
      let backoff = 800;
      while (pending.length && guard++ < MAX_ROUNDS) {
        if (signal?.aborted) return;
        const availPool = orderedPool.filter((p) => !bad.has(p.flower_id));
        if (!availPool.length) { log("[landPlant] 可用花种已全部不可种，停止"); break; }
        const rounds = planPlanting(pending.map((landId) => ({ landId })), availPool, planConf);
        if (!rounds.length) break;
        let roundProgress = false;
        let roundBlacklisted = false;
        for (const b of rounds) {
          if (signal?.aborted) return;
          if (bad.has(b.flowerId)) continue;
          const nm = flowers.name(b.flowerId);
          try {
            const v = await session.send("usrLand.plantBatch", { landIds: b.landIds, flowerId: b.flowerId }, 15000);
            const segs = v && typeof v === "object" ? Object.keys(v).length : 0;
            log(`[landPlant] 种 ${nm}×${b.landIds.length}块 → ${segs ? segs + " 段" : "空"}`);
            for (const id of b.landIds) done.add(id);
            roundProgress = true;
            await sleep(stepDelay(opts));
          } catch (e) {
            if (isCriticalSessionError(e)) throw e;
            const msg = String(e.message || "");
            if (isHard(msg)) {
              // 这朵花本身不可种：本轮回避并持久记录 7 天，下轮用其它花重排（不放弃整场）
              bad.add(b.flowerId);
              const cur = rsPlant.get(badKey) || {};
              cur[String(b.flowerId)] = Date.now() + 7 * 86400000;
              rsPlant.set(badKey, cur);
              roundBlacklisted = true;
              log(`[landPlant] 花 ${nm} 不可种（${msg.slice(0, 24)}），本轮回避`);
              break;
            }
            // 软失败：不拉黑、不放弃，记录后继续尝试后续批次；整轮无进展会统一退避重试
            log(`[landPlant] 种 ${nm}×${b.landIds.length}块 软失败：${msg.slice(0, 36)}`);
          }
        }
        const nextPending = pending.filter((id) => !done.has(id));
        if (nextPending.length === 0) { pending = []; break; }
        if (roundProgress || roundBlacklisted) {
          // 有进展 或 只是拉黑了不可种的花（换花即可）→ 立刻重排，不必退避
          pending = nextPending;
          backoff = 800;
        } else if (availPool.length) {
          // 整轮无进展且地块没动：疑似限频/网络 → 退避后重试整组，而不是放弃
          log(`[landPlant] 本轮无进展（疑似限频/网络），退避 ${backoff}ms 后重试`);
          await sleep(backoff);
          backoff = Math.min(backoff * 2, 15000);
        } else {
          break;
        }
      }
      let planted = done.size;
      let actualUnplanted = null;

      // 收尾核对：刷新地块，按真实状态统计剩余空地（服务端部分失败也会暴露，下轮继续补种）
      if (planted > 0 || pending.length) {
        try {
          const rf = await session.send("usrLand.refresh", {});
          const rm = latestLandMap(session, rf);
          if (Object.keys(rm).length) {
            const r2 = classifyLands(rm, Date.now());
            const remainingIds = new Set(r2.empty.map((x) => x.landId));
            actualUnplanted = empty.filter((x) => remainingIds.has(x.landId)).length;
            planted = empty.length - actualUnplanted;
            if (r2.empty.length > 0) log(`[landPlant] 核对：当前真实空地 ${r2.empty.length} 块（下轮补种）`);
          }
        } catch (e) { if (isCriticalSessionError(e)) throw e; /* 核对失败不阻塞 */ }
      }
      const badNames = [...bad].map((id) => flowers.name(id)).join("、");
      const outcome = actualUnplanted == null ? `请求成功 ${done.size} 块，真实结果未核对` : `实际种下 ${planted} 块`;
      const unplanted = actualUnplanted ?? pending.length;
      log(`[landPlant] 本轮计划 ${empty.length} 块，${outcome}${bad.size ? `，跳过不可种花：${badNames}` : ""}${unplanted ? `，仍空 ${unplanted} 块` : ""}`);
    }
  }

  // 5) 免费加速 / 加速卡
  //
  // 踩过的坑：这里原来调 usrLand.speedUpOneKey，名字像「一键免费加速」，实际是道具加速 ——
  // 服务端按每块生长中的地扣 1 张加速卡（物品 1001），卡不够回 301 {iid:1001}。
  // 64 块地一轮就吃 64 张，账号 5 的 10477 张就是这么被跑光的；而配置里
  // use_speed_card 明明是 false —— 那个开关只管下面 speedUpBatch 那条分支，管不到这里。
  // 真正的免费加速是 usrLand.speedUpFree（无参数，服务端自己决定加速哪几块）。
  if (conf.video_speed) {
    const freeMin = Number(conf.free_speedup_threshold ?? 0);
    // speedUpFree 是整包一键处理，没有 landIds 参数，这个阈值只能当记录用
    if (freeMin > 0) log(`[landPlant] 免费加速（阈值 ${freeMin} 分钟，服务端整包处理）`);
    const v = await step(session, log, "usrLand.speedUpFree", {}, "[landPlant] 免费加速");
    if (v && Object.keys(v).length) await sleep(stepDelay(opts));
    // 养花视频加速：usr.share{shareId:3,ext:{opType:1}}，6 次/天；
    // 今日已领看分享块 31.0[3] recvCnt（日切见 shareRecvCnt）。
    // 每轮最多补满剩余次数，回包空/被拒（无进展）即停，不盲刷。
    for (let i = shareRecvCnt(session, 3); i < 6; i++) {
      if (signal?.aborted) return;
      if (shareRecvCnt(session, 3) >= 6) break;
      const sv = await step(session, log, "usr.share", { shareId: 3, ext: { opType: 1 } },
        `[landPlant] 养花视频加速 ${i + 1}/6`);
      if (!sv || !Object.keys(sv).length) break;
      await sleep(stepDelay(opts));
    }
  }
  if (conf.use_speed_card) {
    const limit = Math.max(1, Number(conf.speed_limit ?? 20));
    const cardMin = Number(conf.speed_card_threshold ?? 0);
    const t0 = Date.now();
    const g = classifyLands(map, t0).growing
      // speed_card_threshold：只在「剩余时间 ≤ N 分钟」的地块上用卡，避免浪费
      .filter((x) => !cardMin || (x.nextTime - t0) <= cardMin * 60000);
    const use = g.slice(0, limit);
    if (cardMin) log(`[landPlant] 加速卡阈值 ${cardMin} 分钟内，命中 ${use.length} 块`);
    if (use.length) {
      try {
        const v = await session.send("usrLand.speedUpBatch", { landIds: use.map((x) => x.landId) }, 15000);
        const n = Object.keys(v || {}).length;
        log(`[landPlant] 加速卡×${use.length} → ${n ? n + " 段" : "空"}`);
        if (n) await sleep(stepDelay(opts));
      } catch (e) {
        if (isCriticalSessionError(e)) throw e;
        // 卡不足不是错误，是没货了：说清楚，别让它看起来像网络问题
        if (isItemShort(e, 1001)) log("[landPlant] 加速卡不足，本轮跳过用卡（配置 use_speed_card=true）");
        else log(`[landPlant] 加速卡×${use.length} 跳过：${String(e.message).slice(0, 60)}`);
      }
    }
  }

  // 6) 浇水（保留水滴：keep_water 只作为是否浇水的开关语义）
  if (Number(conf.keep_water ?? 0) >= 0) {
    const v = await step(session, log, "usrLand.waterOneKey", {}, "[landPlant] 一键浇水");
    if (v && Object.keys(v).length) {
      await sleep(stepDelay(opts));
    } else {
      // 一键浇水没浇到任何地：改用客户端真实用法 usrLand.waterBatch{landIds}，
      // 抓包实测客户端是 3 块一批发的（{"landIds":[1022,1023,1024]}）。
      const ids = classifyLands(map, Date.now()).growing.map((x) => x.landId);
      if (ids.length) {
        let done = 0;
        for (let i = 0; i < ids.length; i += 3) {
          const batch = ids.slice(i, i + 3);
          try {
            const r = await session.send("usrLand.waterBatch", { landIds: batch }, 10000);
            if (r && Object.keys(r).length) done += batch.length;
          } catch (e) {
            if (isCriticalSessionError(e)) throw e;
            log(`[landPlant] 浇水 ${batch.join(",")} 跳过：${String(e.message).slice(0, 40)}`);
            break;
          }
          await sleep(Math.min(stepDelay(opts), 400));
        }
        log(`[landPlant] 批量浇水 ${done}/${ids.length} 块`);
      }
    }
  }
});

/* ---------------------------------------------------------------- 好友偷花（friend_steal 全参数） */

// 数据来源（实测）：
//   好友列表   frd.enter → 块 110.0 = [{0:frdUid, 1:myUid, 2:[]}]
//   可偷状态   frdSteal.getStealStateByUids{uids} → 块 111.4 = {frdUid: 0|1}（1=可偷）
//   好友家园   frdHome.getFrdHomeInfo{frdUid} → 块 133.0.1 = landMap{[landId]:ILand}
//   ILand{0:flowerId, 1:state, 2:lvl, 3:harvestCnt, 4:stealUids[], 5:nextTime, 6:elvesId, 7:plantTime}
//   偷花       frdSteal.steal{frdUid, landId, stealElves}  ← 单块精确偷
//   买次数     frdExt.buyStealCnt{frdUid, buyCnt}
function myGameUid(session) {
  const v = session?.loginData?.["7"]?.["0"]?.["0"];
  if (v) return Number(v);
  return Number(session?.b?.aid || 0);
}

/** 时段判断："HH:MM" 起止，跨零点也支持；空表示不限 */
function inTimeRange(start, end, d = new Date()) {
  if (!start && !end) return true;
  const cur = d.getHours() * 60 + d.getMinutes();
  const toMin = (s) => {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || ""));
    return m ? Number(m[1]) * 60 + Number(m[2]) : null;
  };
  const a = toMin(start), b = toMin(end);
  if (a === null && b === null) return true;
  if (a === null) return cur <= b;
  if (b === null) return cur >= a;
  return a <= b ? cur >= a && cur <= b : cur >= a || cur <= b; // 跨零点
}

// 关系失效好友：持久化 7 天。旧实现只存内存，整机约 15 分钟重启一次，
// 24h 重复查询「不是好友」155 次（2026-12-21 实查）。
const stealBadFriends = {
  has(uid) { return !!require("./runstate").get(`stealBad:${uid}`); },
  add(uid) { require("./runstate").set(`stealBad:${uid}`, { until: Date.now() + 7 * 86400e3 }); },
};
registerModule("friendStealFull", "好友偷花", async ({ session, log, signal, opts, cfg, account }) => {
  const conf = cfg?.friend_steal || {};
  const flowers = require("./flowers");

  // 1) 禁止时段
  if (!inTimeRange(conf.forbidden_start, conf.forbidden_end)) {
    log(`[steal] 处于禁止时段 ${conf.forbidden_start || "-"}~${conf.forbidden_end || "-"}，跳过`);
    return;
  }

  const me = myGameUid(session);
  const maxFriends = Math.max(1, Number(conf.max_friends_per_cycle ?? 20));
  const maxSteal = Math.max(1, Number(conf.max_steal_per_cycle ?? 50));
  // 时间预算：逐块精确偷每块一次请求+间隔，好友多/目标多时单轮可拖过引擎
  // 5 分钟模块超时，触发换会话+重连等待+整轮中断（2027-01-02 实查：账号2
  // 每轮目标中位 110 块、成功中位 0，1.7 天超时 23 次全在此模块）。
  // 预算内没偷完就正常收尾，剩余好友靠下面的轮转游标下轮继续。
  const budgetMs = Math.min(240000, Math.max(1000,
    Number(conf.time_budget_ms ?? (Number(conf.time_budget_seconds ?? 150) * 1000)) || 150000));
  const startedAt = Date.now();
  const overBudget = () => Date.now() - startedAt >= budgetMs;
  const qf = (conf.target_qualities || []).map(Number).filter(Boolean);
  const onlyIds = new Set((conf.target_flower_ids || []).map(Number).filter(Boolean));
  const excIds = new Set((conf.exclude_flower_ids || []).map(Number).filter(Boolean));

  // 2) 好友列表
  const frd = await step(session, log, "frd.enter",
    { needBlackList: 0, needApplyList: 0, needFriendList: 1 }, "[steal] 好友列表");
  const rel = frd?.["110"]?.["0"] || [];
  const knownNames = new Map(require("./modulestate").decodeFriends(session.loginData || {})
    .map((f) => [Number(f.uid), String(f.name || "").trim()]));
  let friends = (Array.isArray(rel) ? rel : [])
    .map((x) => {
      const uid = Number(x?.["0"] ?? 0);
      return { uid, name: knownNames.get(uid) || "" };
    })
    .filter((f) => f.uid > 1e10);

  // 指定/排除好友（uid 与名字两种写法都支持）
  const pickUids = new Set((conf.friend_uids || []).map(Number).filter(Boolean));
  const pickNames = (conf.target_steal_friend_names || []).map(String).filter(Boolean);
  const banNames = (conf.exclude_steal_friend_names || []).map(String).filter(Boolean);
  const normalizedName = (name) => String(name || "").trim().toLocaleLowerCase();
  const selectedNames = new Set(pickNames.map(normalizedName));
  const excludedNames = new Set(banNames.map(normalizedName));
  if (pickUids.size || pickNames.length) {
    friends = friends.filter((f) => pickUids.has(f.uid) || selectedNames.has(normalizedName(f.name)));
  }
  if (banNames.length) friends = friends.filter((f) => !excludedNames.has(normalizedName(f.name)));

  // 花灵地专项目标：mode = normal（只偷花）/ elves（只偷花灵）/ both
  const mode = String(conf.mode || "both");
  const stealNormal = mode !== "elves";
  // mode=exclude 是好友排除模式，不是偷花灵模式
  const stealElvesMode = mode === "elves" || mode === "both" || !!conf.steal_elves;
  const elfPickNames = (conf.target_elf_friend_names || []).map(String).filter(Boolean);
  const elfBanNames = (conf.exclude_elf_friend_names || []).map(String).filter(Boolean);
  if (elfPickNames.length) friends = friends.filter((f) => elfPickNames.some((n) => normalizedName(f.name) === normalizedName(n)));
  if (elfBanNames.length) friends = friends.filter((f) => !elfBanNames.some((n) => normalizedName(f.name) === normalizedName(n)));
  log(`[steal] 模式 ${mode}（普通=${stealNormal} 花灵=${stealElvesMode}）`);

  friends = friends.filter((f) => !stealBadFriends.has(f.uid));
  // 好友轮转：好友数超过每轮上限时固定取前 N 个会让后面的好友永远轮不到，
  // 用持久化游标每轮换一批（整机重启不丢）。
  if (friends.length > maxFriends) {
    const rs = require("./runstate");
    const key = `stealCursor:${account?.id ?? 0}`;
    const offset = ((Number(rs.get(key)?.offset) || 0) % friends.length + friends.length) % friends.length;
    friends = friends.slice(offset).concat(friends.slice(0, offset));
    try { rs.set(key, { offset: (offset + maxFriends) % friends.length }); } catch {}
  }
  friends = friends.slice(0, maxFriends);
  if (!friends.length) { log("[steal] 无可偷好友，跳过"); return; }

  // 3) 批量查可偷状态
  const uids = friends.map((f) => f.uid);
  let stealable = new Set();
  const st = await step(session, log, "frdSteal.getStealStateByUids", { uids }, "[steal] 可偷状态");
  const stateMap = st?.["111"]?.["4"] || {};
  for (const [uid, v] of Object.entries(stateMap)) if (Number(v) === 1) stealable.add(Number(uid));
  if (!stealable.size) {
    // 服务端没回状态就保守全试（一键偷会自动跳过没花的）
    log("[steal] 无可偷状态数据，按全部好友尝试");
    stealable = new Set(uids);
  }
  log(`[steal] 好友 ${friends.length} 个，可偷 ${stealable.size} 个`);

  let done = 0;
  let dailyDone = false;
  let limitHits = 0;
  // 夜间模式：配置 use_remaining_at_night 且已到 22 点后 → 不再限制「花灵优先」，剩余次数也偷普通花
  const hour = new Date().getHours();
  const nightMode = !!conf.use_remaining_at_night && (hour >= 22 || hour < 6);
  if (nightMode) log(`[steal] 夜间模式（${hour} 点），剩余次数也用于普通花`);

  for (const f of friends) {
    if (signal?.aborted || dailyDone || done >= maxSteal) return;
    if (overBudget()) {
      log(`[steal] 本轮时间预算 ${Math.round(budgetMs / 1000)} 秒已用完，剩余好友下轮轮转继续（已偷 ${done} 次）`);
      return;
    }
    if (!stealable.has(f.uid)) continue;

    // 4) 取好友家园，按品质筛地块
    let home = null;
    try {
      home = await session.send("frdHome.getFrdHomeInfo", { frdUid: f.uid }, 8000);
      const n = Object.keys(home || {}).length;
      log(`[steal] ${f.uid} 家园 → ${n ? n + " 块" : "空"}`);
    } catch (e) {
      if (isCriticalSessionError(e)) throw e;
      log(`[steal] ${f.uid} 家园查询失败：${String(e.message).slice(0, 40)}`);
      if (/不是好友/.test(String(e.message || ""))) stealBadFriends.add(f.uid);
      await sleep(stepDelay(opts));
      continue;
    }
    const landMap = home?.["133"]?.["0"]?.["1"] || {};
    const now = Date.now();
    const targets = [];
    const elfTargets = [];
    for (const [landId, L] of Object.entries(landMap)) {
      const flowerId = Number(L?.["0"] ?? 0);
      if (!flowerId) continue;
      const nextTime = Number(L?.["5"] ?? 0);
      if (nextTime > now) continue;                       // 未成熟
      const stolenBy = (L?.["4"] || []).map(Number);
      if (me && stolenBy.includes(me)) continue;          // 我已偷过
      const elvesId = Number(L?.["6"] ?? 0);
      // avoid_elf_land 只避开带花灵的地（上一行已处理）；普通地不能连带跳过，
      // 旧逻辑在这里无条件 continue，avoid=true 时目标恒为 0、偷花长期零产出。
      if (elvesId > 0) { if (stealElvesMode) elfTargets.push(Number(landId)); continue; }
      // 品质 / 花朵过滤
      if (onlyIds.size && !onlyIds.has(flowerId)) continue;
      if (excIds.has(flowerId)) continue;
      if (qf.length && !qf.includes(flowers.quality(flowerId))) continue;
      targets.push({ landId: Number(landId), flowerId });
    }
    log(`[steal] ${f.uid} 目标 ${targets.length} 块 / 花灵 ${elfTargets.length} 块`);

    // 花灵没偷满前先不偷普通花（disable_normal_steal_until_elves_full）
    const holdNormal = !!conf.disable_normal_steal_until_elves_full && !nightMode &&
      elfTargets.length > 0 && stealNormal;
    if (holdNormal) log(`[steal] ${f.uid} 有 ${elfTargets.length} 块花灵地，先偷花灵再偷普通花`);

    // 5) 无筛选条件时直接一键偷（快）；有品质/花朵/花灵筛选才逐块精确偷
    const needPrecise = qf.length || onlyIds.size || excIds.size || stealElvesMode;
    if (!needPrecise && stealNormal && !holdNormal) {
      try {
        const v = await session.send("frdSteal.stealOneKey", { frdUid: f.uid }, 10000);
        if (v && Object.keys(v).length) { done++; log(`[steal] ${f.uid} 一键偷成功（累计 ${done}）`); }
      } catch (e) {
        if (isCriticalSessionError(e)) throw e;
        const msg = String(e.message || "");
        if (engine.isDailyLimitMsg(msg)) {
          engine.markDailySkip(`${account?.id}:friendSteal`, msg);
          log(`[steal] 当日偷花次数已用完（${msg.slice(0, 20)}），今天不再偷`);
          dailyDone = true;
        } else {
          log(`[steal] ${f.uid} 一键偷失败：${msg.slice(0, 50)}`);
        }
      }
      await sleep(stepDelay(opts));
      continue;
    }

    // 6) 逐块精确偷
    // 连续失败熔断：目标地块多半已被别人偷过/不可偷时逐块试完几十块纯耗
    // 时间（失败此前静默无日志）。连续 8 次无成功就换下一个好友，
    // 首个失败原因记一条日志便于诊断；成功即清零。
    let failStreak = 0;
    for (const t of targets) {
      if (signal?.aborted || dailyDone || done >= maxSteal) return;
      if (overBudget()) {
        log(`[steal] 本轮时间预算 ${Math.round(budgetMs / 1000)} 秒已用完，剩余目标下轮轮转继续（已偷 ${done} 次）`);
        return;
      }
      try {
        const v = await session.send("frdSteal.steal", { frdUid: f.uid, landId: t.landId, stealElves: 0 }, 8000);
        if (v && Object.keys(v).length) {
          done++;
          failStreak = 0;
          log(`[steal] ${f.uid} 地${t.landId} ${flowers.name(t.flowerId)} 成功（累计 ${done}）`);
        } else {
          failStreak++;
        }
      } catch (e) {
        if (isCriticalSessionError(e)) throw e;
        const msg = String(e.message || "");
        if (engine.isDailyLimitMsg(msg)) {
          engine.markDailySkip(`${account?.id}:friendSteal`, msg);
          log(`[steal] 当日次数已用完：${msg.slice(0, 40)}`);
          dailyDone = true;
          break;
        }
        if (/次数不足|购买/.test(msg) && conf.buy_attempts) {
          const n = Math.max(1, Number(conf.buy_count ?? 1));
          await step(session, log, "frdExt.buyStealCnt", { frdUid: f.uid, buyCnt: n }, "[steal] 买次数");
        } else {
          if (failStreak === 0) log(`[steal] ${f.uid} 偷取失败（首例）：${msg.slice(0, 50)}`);
          failStreak++;
        }
      }
      if (failStreak >= 8) {
        log(`[steal] ${f.uid} 连续失败 ${failStreak} 次，跳过该好友剩余目标`);
        break;
      }
      await sleep(Math.min(stepDelay(opts), 800));
    }

    // 6) 偷花灵
    if (stealElvesMode && elfTargets.length) {
      const wantElf = new Set((conf.steal_elf_ids || []).map(Number).filter(Boolean));
      for (const landId of elfTargets) {
        if (signal?.aborted || dailyDone || done >= maxSteal) return;
        if (overBudget()) {
          log(`[steal] 本轮时间预算 ${Math.round(budgetMs / 1000)} 秒已用完，剩余花灵目标下轮轮转继续（已偷 ${done} 次）`);
          return;
        }
        const L = landMap[String(landId)] || {};
        const elvesId = Number(L?.["6"] ?? 0);
        if (wantElf.size && !wantElf.has(elvesId)) continue;
        try {
          const v = await session.send("frdSteal.steal", { frdUid: f.uid, landId, stealElves: 1 }, 8000);
          if (v && Object.keys(v).length) { done++; log(`[steal] ${f.uid} 地${landId} 偷花灵成功`); }
        } catch (e) {
          if (isCriticalSessionError(e)) throw e;
          if (engine.isDailyLimitMsg(String(e.message || ""))) { dailyDone = true; break; }
        }
        await sleep(stepDelay(opts));
      }
    }

    // 没偷到就试一键偷（兜底）；有品质/花朵筛选时不兜底，避免偷到不想要的花。
    // 单个好友回日限文案不终止整轮（可能是该好友已被偷满），连续 3 个才判当日用完。
    if (stealNormal && !holdNormal && !needPrecise && !targets.length && !elfTargets.length) {
      try {
        const v = await session.send("frdSteal.stealOneKey", { frdUid: f.uid }, 8000);
        if (v && Object.keys(v).length) { done++; log(`[steal] ${f.uid} 一键偷成功`); }
      } catch (e) {
        if (isCriticalSessionError(e)) throw e;
        if (engine.isDailyLimitMsg(String(e.message || ""))) {
          limitHits++;
          if (limitHits >= 3) dailyDone = true;
          else log(`[steal] ${f.uid} 一键偷回日限文案（${limitHits}/3），换下一个好友`);
        }
      }
      await sleep(stepDelay(opts));
    }
  }

  log(`[steal] 本轮结束：偷取 ${done} 次${dailyDone ? "（当日次数已用完，明天继续）" : ""}`);
});

// 供离线测试直接验证种植计划（不改变运行行为）
module.exports = { _pickSequence: pickSequence, _planPlanting: planPlanting };
