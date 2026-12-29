// modules.js — 挂机模块集（对照挂机站 worker 的模块清单，接口名与参数均从游戏客户端 JS 提取）
// 每个模块: async ({ session, account, log, signal, opts }) => void
// session.send(op, payload) → Promise<响应v>（DS 编码对象，数字 key）
// opts: 账号级配置，见 engine.DEFAULT_OPTS
const engine = require("./engine");
const { registerModule } = engine;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 调度控制信号不应被模块按普通业务拒绝吞掉。 */
function rethrowControlError(error) {
  if (error?.code === "GS_RATE_LIMIT" || error?.code === "GATEWAY_ABORTED" || error?.code === "ABORTED" || engine.isSessionExpired(error)) {
    throw error;
  }
}

/** 子步骤间隔：读账号配置的模块延迟（反外挂） */
const stepDelay = (opts) => Math.max(300, Number(opts?.delayMs ?? 1500));

/** DS 响应里找「id → 对象」映射（taskDly 的任务表：v["22"]["1"]["1"]） */
function findIdMap(v, minKeys = 3) {
  const stack = [v];
  while (stack.length) {
    const cur = stack.pop();
    if (!cur || typeof cur !== "object") continue;
    if (!Array.isArray(cur)) {
      const keys = Object.keys(cur);
      const numeric = keys.filter((k) => /^\d+$/.test(k));
      if (numeric.length >= minKeys && numeric.length === keys.length &&
          numeric.every((k) => cur[k] && typeof cur[k] === "object")) {
        return numeric;
      }
      for (const k of keys) stack.push(cur[k]);
    } else {
      for (const it of cur) stack.push(it);
    }
  }
  return [];
}

/** DS 响应里找好友 uid 列表（frd.enter → v["24"]["0"]["5"] 是 uid 数组）。
 *  uid 约 2.6e13（14 位），别用 1e15 阈值；只收「数组元素里的大数字」，避开对象里的时间戳。 */
function findFriendUids(v, limit = 100, ownUid = 0) {
  const out = [];
  const walk = (cur, depth) => {
    if (out.length >= limit || depth > 6 || !cur || typeof cur !== "object") return;
    if (Array.isArray(cur)) {
      for (const it of cur) {
        if (typeof it === "number") { if (it > 1e12 && it !== ownUid) out.push(it); }
        else walk(it, depth + 1);
      }
    } else {
      for (const k of Object.keys(cur)) walk(cur[k], depth + 1);
    }
  };
  walk(v, 0);
  return [...new Set(out)];
}

/** 宠物id只读IZooTot.petMap，排除小游戏记录。 */
const { findPetIds } = require("./statedecode");

/** 从土地数据里识别一个已种花种 id（补种时自动跟随账号当前作物） */
function detectFlowerId(node) {
  if (!node || typeof node !== "object") return 0;
  if (!Array.isArray(node)) {
    const ks = Object.keys(node);
    if (ks.includes("0") && typeof node["0"] === "number" && node["0"] > 0 && ks.length >= 4) return node["0"];
    for (const k of ks) { const r = detectFlowerId(node[k]); if (r) return r; }
  }
  return 0;
}

/** DS 响应里找数字 id 列表（宠物档位、随机事件 id 等：{5:...,14:...,23:...}） */
function findNumericIds(v, minVal = 1) {
  const out = [];
  const walk = (cur, depth) => {
    if (depth > 5 || !cur || typeof cur !== "object" || Array.isArray(cur)) return;
    const keys = Object.keys(cur);
    if (keys.length && keys.every((k) => /^\d+$/.test(k))) {
      for (const k of keys) {
        const n = Number(k);
        if (n >= minVal) out.push(n);
      }
      return;
    }
    for (const k of keys) walk(cur[k], depth + 1);
  };
  walk(v, 0);
  return out;
}

/* ---------------------------------------------------------------- 主线 */

registerModule("lazySync", "数据同步", async ({ session, log }) => {
  const v = await session.send("usr.lazySync", {});
  log(`[lazySync] 同步完成，数据块 ${Object.keys(v).length}`);
});

registerModule("butler", "管家结算", async ({ session, log }) => {
  const v = await session.send("butler.execCal", {});
  log(`[butler] 结算请求已发送（返回 ${Object.keys(v).length} 块）`);
});

// 注意：土地操作用 usrLand.*OneKey，不要用 butler.*OneKey——
// butler 是「管家」付费功能，未聘用时恒返回 {}（0 块），usrLand 才是直接土地接口。
registerModule("harvest", "一键收获", async ({ session, log, opts }) => {
  try {
    const v = await session.send("usrLand.harvestOneKey", {});
    const n = Object.keys(v).length;
    log(`[harvest] 收获 → ${n ? n + " 块奖励" : "暂无成熟作物"}`);
  } catch (e) {
    // 「当前没有可收获的花朵」属正常空态，别抛成模块异常
    rethrowControlError(e);
    log(`[harvest] 跳过：${String(e.message).slice(0, 30)}`);
  }
  await sleep(stepDelay(opts));
});

registerModule("water", "一键浇水", async ({ session, log, opts }) => {
  const v = await session.send("usrLand.waterOneKey", {});
  log(`[water] 浇水 → ${Object.keys(v).length} 块`);
  await sleep(stepDelay(opts));
});

// 补种：plantOneKey 不带 flowerId 恒返回 0。花种优先取账号配置 plantFlowerId；
// 未配置（0）则从当前已种土地自动识别，跟着账号现有作物种，不用手动填花种 id。
registerModule("plant", "一键种花", async ({ session, log, opts }) => {
  let flowerId = Number(opts?.plantFlowerId || 0);
  if (!flowerId) {
    try { flowerId = detectFlowerId(await session.send("usrLand.refresh", {})) || 0; } catch (e) { rethrowControlError(e); }
  }
  if (!flowerId) { log("[plant] 未配置花种且无已种土地可识别，跳过补种"); return; }
  const v = await session.send("usrLand.plantOneKey", { flowerId });
  log(`[plant] 种花(${flowerId}) → ${Object.keys(v).length} 块`);
  await sleep(stepDelay(opts));
});

registerModule("landSpeedup", "土地加速", async ({ session, log, signal, opts }) => {
  // speedUpFree = 免费加速（服务端整包处理，不扣道具）
  // speedUpOneKey = 道具加速，每块生长中的地扣 1 张加速卡(1001)，卡不足回 301 {iid:1001}。
  // 以前这里默认就调，等于无条件烧卡；现在必须两个开关都显式打开才调。
  const free = await session.send("usrLand.speedUpFree", {});
  log(`[landSpeedup] 免费加速 → ${Object.keys(free).length} 块`);
  await sleep(stepDelay(opts));
  if (signal?.aborted) return;
  if (opts?.adSpeedup === true && opts?.useSpeedCard === true) {
    try {
      const v = await session.send("usrLand.speedUpOneKey", {});
      log(`[landSpeedup] 加速卡一键加速 → ${Object.keys(v).length} 块`);
    } catch (e) {
      rethrowControlError(e);
      const s = String(e.message || "");
      log(`[landSpeedup] 加速卡一键加速失败：${s.includes('"iid":1001') ? "加速卡不足" : s.slice(0, 60)}`);
    }
  }
});

/* ---------------------------------------------------------------- 社交 */

registerModule("friendSteal", "好友偷花", async ({ session, log, signal, opts, account }) => {
  const limit = Math.max(1, Number(opts?.stealLimit ?? 30));
  const frd = await session.send("frd.enter", { needBlackList: 0, needApplyList: 0, needFriendList: 1 });
  const uids = findFriendUids(frd, limit, Number(session.b?.aid || 0)).slice(0, limit);
  log(`[friendSteal] 好友 ${uids.length} 个（上限 ${limit}），开始偷花`);
  let ok = 0;
  let dailyDone = false;
  for (const uid of uids) {
    if (signal?.aborted || dailyDone) return;
    try {
      await session.send("frdSteal.stealOneKey", { frdUid: uid });
      ok++;
    } catch (e) {
      rethrowControlError(e);
      log(`[friendSteal] ${uid} 失败：${e.message}`);
      // 「开通VIP解锁特权」= 当日偷花次数已用完：登记每日跳过，今天不再试
      if (engine.isDailyLimitMsg(e.message)) {
        engine.markDailySkip(`${account?.id}:friendSteal`, e.message);
        dailyDone = true;
      }
    }
    await sleep(stepDelay(opts));
  }
  log(`[friendSteal] 完成 ${ok}/${uids.length}${dailyDone ? "（当日次数已用完，明天继续）" : ""}`);
});

registerModule("friendVisit", "好友遍历", async ({ session, log, signal, opts }) => {
  const frd = await session.send("frd.enter", { needBlackList: 0, needApplyList: 0, needFriendList: 1 });
  const uids = findFriendUids(frd, 100, Number(session.b?.aid || 0)).slice(0, Math.max(1, Number(opts?.stealLimit ?? 30)));
  log(`[friendVisit] 遍历 ${uids.length} 个好友家园`);
  for (const uid of uids) {
    if (signal?.aborted) return;
    try {
      await session.send("frdHome.getFrdHomeInfo", { frdUid: uid });
    } catch (e) {
      rethrowControlError(e);
      log(`[friendVisit] ${uid} 失败：${e.message}`);
    }
    await sleep(600);
  }
});

/* ------------------------------------------------------------ 活动奖励 */

registerModule("forest", "能量森林", async ({ session, log, signal, opts }) => {
  await session.send("fmlForest.enter", {});
  const types = Array.isArray(opts?.collectTypes) && opts.collectTypes.length
    ? opts.collectTypes.map(Number)
    : [1, 2, 3];
  for (const type of types) {
    if (signal?.aborted) return;
    try {
      const v = await session.send("fmlForest.collectEnergy", { type });
      log(`[forest] 收取能量 type=${type} → ${Object.keys(v).length} 块`);
    } catch (e) {
      rethrowControlError(e);
      log(`[forest] type=${type} 失败：${e.message}`);
    }
    await sleep(stepDelay(opts));
  }
});

registerModule("waterwheel", "水车水桶", async ({ session, log, opts }) => {
  try {
    await session.send("waterwheel.enter", {});
    const v = await session.send("waterwheel.recv", {});
    log(`[waterwheel] 领取 → ${Object.keys(v).length} 块`);
  } catch (e) {
    rethrowControlError(e);
    log(`[waterwheel] 跳过：${String(e.message).slice(0, 30)}`);
  }
  await sleep(stepDelay(opts));
});

registerModule("orders", "顾客订单", async ({ session, log, signal, opts }) => {
  await session.send("orderPalace.enter", {});
  const rounds = Math.max(1, Number(opts?.orderRounds ?? 3));
  let done = 0;
  for (let i = 0; i < rounds; i++) {
    if (signal?.aborted) return;
    try {
      const v = await session.send("orderPalace.finishOrder", {});
      if (!Object.keys(v).length) break; // 没有待完成订单
      done++;
      log(`[orders] 完成订单 → ${Object.keys(v).length} 块`);
    } catch (e) {
      rethrowControlError(e);
      log(`[orders] 失败：${e.message}`);
      break;
    }
    await sleep(2000);
  }
  if (!done) {
    // 没单可交时刷新一轮，等下一轮挂机再收
    try { await session.send("orderPalace.refreshOrder", {}); } catch (e) { rethrowControlError(e); }
  }
  log(`[orders] 本轮完成 ${done} 单`);
});

registerModule("dailySign", "每日签到", async ({ session, log, opts }) => {
  // 真实接口是 sign.enterSign → sign.sign{patchDay}（旧写的 signDaily.dailySign 不存在）
  try {
    await session.send("sign.enterSign", {}, 10000);
    const day = new Date().getDate();
    const v = await session.send("sign.sign", { patchDay: day }, 10000);
    log(`[dailySign] 签到 → ${Object.keys(v).length} 块`);
  } catch (e) {
    rethrowControlError(e);
    log(`[dailySign] 跳过：${String(e.message).slice(0, 40)}`);
  }
  await sleep(stepDelay(opts));
});

registerModule("tasks", "每日任务", async ({ session, log, signal, opts, cfg }) => {
  // daily_task.auto_execute=false → 只统计不领取
  const autoExec = cfg?.daily_task?.auto_execute !== false;
  // ITaskItem 的键是完整 taskId；progress/recvMap 用 type，recv 必须传 taskId。
  const enter = await session.send("taskDly.enter", {});
  const dly = session.loginData?.["22"]?.["1"] || enter?.["22"]?.["1"] || {};
  const cfgMap = dly["100"] || {};
  const prog = dly["1"] || {};
  const recvMap = dly["3"] || {};
  const rows = [];
  for (const [cfgKey, c] of Object.entries(cfgMap)) {
    if (!c || typeof c !== "object") continue;
    const id = Number(cfgKey);
    const target = Number(c["1"] ?? 0);
    const type = Math.floor(id / 10000);
    const done = Number(prog[type] ?? c["2"] ?? 0);
    if (Number.isSafeInteger(id) && id > 0 && target > 0 && done >= target && !recvMap[type] && !recvMap[cfgKey]) {
      rows.push({ id, type, done, target });
    }
  }
  log(`[tasks] 可领任务 ${rows.length} 个${autoExec ? "" : "（auto_execute=false，只统计不领取）"}`);
  if (!autoExec) return;
  for (const r of rows) {
    if (signal?.aborted) return;
    if (session.loginData?.["22"]?.["1"]?.["3"]?.[r.type]) continue;
    try {
      const v = await session.send("taskDly.recv", { id: r.id });
      log(`[tasks] 领取 ${r.id}（${r.done}/${r.target}）→ ${Object.keys(v).length} 块`);
    } catch (e) {
      rethrowControlError(e);
      log(`[tasks] 任务 ${r.id} 失败：${e.message}`);
    }
    await sleep(stepDelay(opts));
  }
  // cfg35 c_task_dly.$boxes：30/60/100 积分，客户端 recvBox 下标从 0 开始。
  for (const [idx, required] of [[0, 30], [1, 60], [2, 100]]) {
    if (signal?.aborted) return;
    const latest = session.loginData?.["22"]?.["1"] || dly;
    if (latest["5"]?.[idx]) { log(`[tasks] 宝箱 ${idx} 已领取`); continue; }
    const score = Number(latest["4"] || 0);
    if (score < required) { log(`[tasks] 宝箱 ${idx} 积分不足（${score}/${required}）`); continue; }
    try {
      const v = await session.send("taskDly.recvBox", { idx });
      if (Object.keys(v).length) log(`[tasks] 宝箱 ${idx} → ${Object.keys(v).length} 块`);
    } catch (e) {
      rethrowControlError(e);
      log(`[tasks] 宝箱 ${idx} 跳过：${String(e.message).slice(0, 40)}`);
    }
    await sleep(500);
  }
});

registerModule("mail", "邮件领取", async ({ session, log, opts }) => {
  try {
    const list = await session.send("mail.getList", {});
    const v = await session.send("mail.pickOneKey", {});
    log(`[mail] 一键领取 → ${Object.keys(v).length} 块（列表 ${Object.keys(list).length} 块）`);
  } catch (e) {
    // 「不存在可以领取的邮件」属正常空态
    rethrowControlError(e);
    log(`[mail] 跳过：${String(e.message).slice(0, 30)}`);
  }
  await sleep(stepDelay(opts));
});

registerModule("freeWater", "免费水滴", async ({ session, log, opts, signal }) => {
  // freeWater 没有 enter 接口（服务端对不存在 iface 回 90003「路由参数有误」）。
  // 只有 freeWater.recv{idx}，逐个档位尝试，按回包文案判定是否已领/不在时段。
  const indices = Array.isArray(opts?.freeWaterIdx) ? opts.freeWaterIdx : [0, 1];
  const received = session.loginData?.[117]?.[1];
  const claimed = new Set(Array.isArray(received) ? received.map(Number) : []);
  for (const idx of [...new Set(indices.map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n <= 1))]) {
    if (signal?.aborted) return;
    if (claimed.has(idx)) continue;
    try {
      const v = await session.send("freeWater.recv", { idx });
      log(`[freeWater] idx=${idx} → ${Object.keys(v).length} 块`);
    } catch (e) {
      rethrowControlError(e);
      log(`[freeWater] idx=${idx} 跳过：${String(e.message).slice(0, 30)}`);
    }
    await sleep(stepDelay(opts));
  }
});

// 块 129 = IRandomEventTot{randomEvent:0:IRandomEvent{uid:0,eventMap:1:{[eventId]:IRandomEventInfo
// {eventId:0,posIdx:1,dialogId:2}},lraTime:2}}。旧实现 findNumericIds(enter,1000) 在根全数字键
// （块号 129 等，均 <1000）处就停、根本到不了 eventMap，恒报 0 个；须锁定 129.0.1 取行 eventId。
registerModule("randomEvent", "随机事件", async ({ session, log, signal, opts, account }) => {
  const enter = await session.send("randomEvent.enter", {});
  // enter 回包带 129 段就以它为准（哪怕 eventMap 为空）；没带才用登录态
  const fromEnter = enter?.["129"]?.["0"]?.["1"];
  const eventMap = (fromEnter && typeof fromEnter === "object")
    ? fromEnter
    : session.loginData?.["129"]?.["0"]?.["1"];
  // 事件签名带 posIdx/dialogId：同一 eventId 一天可多次刷新（实测 6004
  // 2026-12-29 同日成功 2 次、间隔约 9 小时），不能按 id 当日封死；
  // 不同位置/对话的新事件签名不同，不会被旧标记误挡。
  const entries = (eventMap && typeof eventMap === "object" && !Array.isArray(eventMap))
    ? [...new Map(Object.entries(eventMap).map(([k, row]) => {
      const r = row && typeof row === "object" ? row : {};
      const id = Number(r["0"] ?? k);
      const sig = `${id}:${r["1"] ?? ""}:${r["2"] ?? ""}`;
      return [sig, { id, sig }];
    }).filter(([, e]) => Number.isFinite(e.id) && e.id > 0)).values()]
    : [];
  const ids = entries.map((e) => e.id);
  log(`[randomEvent] 事件 ${ids.length} 个`);
  if (!ids.length && (!eventMap || typeof eventMap !== "object" || Object.keys(eventMap).length)) {
    // 解析不到（无 eventMap，或有行但取不到 eventId）：打一行结构键名便于定位，
    // 只打键名不打值（脱敏），且一天一次不刷屏
    const rs = require("./runstate");
    const diagKey = `randomEventDiag:${account?.id || ""}`;
    if (!rs.isToday(diagKey)) {
      rs.markToday(diagKey);
      const keysOf = (o) => (o && typeof o === "object" ? Object.keys(o).join(",") : "-");
      log(`[randomEvent] 未解析到事件，结构键名 enter:[${keysOf(enter)}] 129:[${keysOf(enter?.["129"])}]`
        + ` 129.0:[${keysOf(enter?.["129"]?.["0"])}] eventMap:[${keysOf(eventMap)}]`
        + ` 登录态129.0:[${keysOf(session.loginData?.["129"]?.["0"])}]`);
    }
    return;
  }
  // 处理成功后 loginData 深合并不会删掉 eventMap 旧行，enter 又不带 129 段
  // 时每轮回退到这份残留数据重发 doAffair、回 $dataErr（2026-12-29 双号
  // 21 次，单事件最长连探约 50 分钟直到会话重启）。成功或 $dataErr 的
  // 事件签名记 2 小时（runstate 落盘、按账号隔离，模式同顾客旧单），
  // 期间不再重探；事件刷新间隔实测数小时，2 小时后同签名新事件仍可处理。
  // 其他临时错误不标记，下一轮照常重试。
  const rs = require("./runstate");
  const doneKey = (sig) => account?.id ? `randomEventDone:${account.id}:${sig}` : null;
  const isDone = (sig) => {
    const k = doneKey(sig);
    return k ? !!rs.get(k) : (session.__randomEventDone || new Set()).has(sig);
  };
  const markDone = (sig) => {
    const k = doneKey(sig);
    if (k) rs.set(k, { at: Date.now(), until: Date.now() + 2 * 3600 * 1000 });
    else (session.__randomEventDone ||= new Set()).add(sig);
  };
  for (const { id, sig } of entries) {
    if (signal?.aborted) return;
    if (isDone(sig)) continue;
    try {
      const v = await session.send("randomEvent.doAffair", { eventId: id });
      markDone(sig);
      log(`[randomEvent] 处理 ${id} → ${Object.keys(v).length} 块`);
    } catch (e) {
      rethrowControlError(e);
      if (/\$dataErr/.test(String(e.message))) markDone(sig);
      log(`[randomEvent] ${id} 失败：${e.message}`);
    }
    await sleep(stepDelay(opts));
  }
});

registerModule("pets", "喵屋喂猫", async ({ session, log, signal, opts }) => {
  let petIds = [];
  try {
    const zoo = await session.send("zoo.enterZoo", {});
    petIds = findPetIds(zoo);
  } catch (e) {
    rethrowControlError(e);
    log(`[pets] enterZoo 失败：${e.message}`);
  }
  log(`[pets] 宠物 ${petIds.length} 只：${petIds.join(",")}`);
  if (opts?.feedPets !== false && petIds.length) {
    try {
      const v = await session.send("zoo.feedPets", { petIdList: petIds });
      log(`[pets] 喂食 → ${Object.keys(v).length} 块`);
    } catch (e) {
      rethrowControlError(e);
      log(`[pets] 喂食失败：${e.message}`);
    }
    await sleep(stepDelay(opts));
  }
  if (opts?.strokePets !== false) {
    for (const pid of petIds) {
      if (signal?.aborted) return;
      try {
        await session.send("zoo.strokePet", { petId: pid });
        log(`[pets] 撸猫 ${pid}`);
      } catch (e) {
        rethrowControlError(e);
        log(`[pets] 撸猫 ${pid} 失败：${e.message}`);
      }
      await sleep(800);
    }
  }
});

/* 每日工资：usr.getSalary（原模块清单漏了，实测有返回）。
 * 实测每号每天只成功 1 次，其余每轮回 code=571（2026-12-27 当天
 * 双号失败 220 次 vs 成功 2 次）。成功或 571 后当日标记，不再每轮重发。 */
registerModule("salary", "每日工资", async ({ session, log, opts, account }) => {
  const rs = require("./runstate");
  const key = account?.id ? `salaryDone:${account.id}` : null;
  if (key && rs.isToday(key)) return;
  try {
    const v = await session.send("usr.getSalary", {});
    if (key) rs.markToday(key);
    log(`[salary] 领取工资 → ${Object.keys(v).length} 块`);
  } catch (e) {
    rethrowControlError(e);
    if (key && /code=571\b/.test(String(e.message))) rs.markToday(key);
    log(`[salary] 失败：${e.message}`);
  }
  await sleep(stepDelay(opts));
});

/* 以下模块由 modules2.js 注册（配置开关全量对齐参考站） */
require("./modules2");
/* 第三批：活动/花市/培育/珍珠/喵屋/订单等全参数落地（同 id 覆盖 modules2 的实现） */
require("./modules3");

/* ---------------------------------------------------------------- 心跳 */

registerModule("heart", "在线心跳", async ({ session, log }) => {
  const v = await session.send("usr.heartTick", {});
  const st = v["7"];
  if (st && st["1"] && st["1"]["8"]) {
    log(`[heart] 在线时长 ${(st["1"]["8"] / 3600000).toFixed(2)}h`);
  } else {
    log(`[heart] tick → ${Object.keys(v).length} 块`);
  }
});
