"use strict";
/**
 * gamestate.js — 模块共用的「登录态解析 + 时间/背包/时段」工具
 *
 * 服务端下发的是 DS 编码对象（数字键），所有结构定义来自游戏 bundle 的
 * mo.DS.setSingle("G.xxx", {...})，块号来自 isSyncData 索引表：
 *   7 IUsrTot   23 IActTot   25 IFmlTot   32 IBattlePassTot   34 IThirdPartyTot
 *   35 IMiniGameTot   100 IUsrLandTot   101 ICultivateTot   104 IFlowerRackTot
 *   105 IOrderFlowerTot  107 IOrderTeamTot  108 IOrderPalaceTot  109 IOrderCustomerTot
 *   110 IFrdExtTot  111 IFrdStealTot  115 IPearlTot  127 IFlowerMarketTot
 *   132 IFlowerElvesTot  133 IFrdHomeTot  139 IBestieTot
 */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 步骤间隔（反外挂下限 300ms） */
const stepDelay = (opts) => Math.max(300, Number(opts?.delayMs ?? 1500));

/** 取登录态数据块 */
function block(session, id) {
  const d = session?.loginData || {};
  return d[String(id)] ?? d[id] ?? null;
}

/** 取 Tot 块内层 map：{0:{[k]:X}} → {[k]:X} */
function totMap(blk) {
  const m = blk && (blk["0"] ?? blk[0]);
  return m && typeof m === "object" && !Array.isArray(m) ? m : {};
}

/** 数字键集合 → 数字数组（过滤 0/NaN） */
function numKeys(obj) {
  if (!obj || typeof obj !== "object") return [];
  return Object.keys(obj)
    .map(Number)
    .filter((n) => Number.isFinite(n) && n > 0);
}

/** usr.share 被拒 code=5201（issue #3，支付宝小游戏渠道实测）：
 * 客户端 UT.share 对 hasVideo 的分享先走 SDK playVideo，回调带 token 后
 * 才发 usr.share{ext:{opType,token}}；服务端在部分小游戏渠道校验该 token，
 * 无 token 直接被拒（5201 不在客户端 c_msgCode 表内，无文案）。
 * Android 原生渠道实测不校验、无 token 可领。本项目没有真实看视频的
 * token，也不伪造；遇到 5201 只明确提示渠道差异，不盲目改版本号重试。 */
const SHARE_VIDEO_TOKEN_HINT =
  "疑似该渠道服务端校验激励视频 token（客户端 playVideo 回调的 ext.token），"
  + "无真实看视频 token 时 usr.share 会被拒；本项目不伪造 token，"
  + "该渠道的视频奖励需手动进游戏观看领取";
function isShareVideoTokenRefusal(op, message) {
  return op === "usr.share" && /code=5201\b/.test(String(message || ""));
}

/** 安全执行一步：业务拒绝只记日志不中断；会话失效直接抛出去让引擎重连 */
async function step(session, log, op, body = {}, tag = "", timeoutMs = 12000) {
  try {
    const v = await session.send(op, body, timeoutMs);
    if (session) session.__lastStepError = null;
    const n = v ? Object.keys(v).length : 0;
    log(`${tag || op} → ${n ? n + " 段" : "空"}`);
    return v;
  } catch (e) {
    if (session) session.__lastStepError = String(e?.message || e);
    // 调度控制信号不是业务拒绝：交给引擎统一停轮、取消或重连。
    if (e?.code === "GS_RATE_LIMIT" || e?.code === "GATEWAY_ABORTED" || e?.code === "ABORTED") throw e;
    if (require("./engine").isSessionExpired(e)) throw e;
    if (require("./engine").isDailyLimitMsg(e?.message)) throw e;
    log(`${tag || op} 跳过：${String(e.message).slice(0, 60)}`
      + (isShareVideoTokenRefusal(op, e.message) ? `；${SHARE_VIDEO_TOKEN_HINT}` : ""));
    return null;
  }
}

/* ------------------------------------------------------------ 土地 */

/** 块 100 = IUsrLandTot{usrLand:0:{uid:0, landMap:1:{[landId]:ILand}}} → landMap */
function landMapOf(blk) {
  const m = blk && (blk["0"] ?? blk[0]);
  const map = m && (m["1"] ?? m[1]);
  return map && typeof map === "object" ? map : {};
}

/**
 * ILand{flowerId:0, state:1, lvl:2, harvestCnt:3, stealUids:4, nextTime:5, elvesId:6, plantTime:7, elvesStealUids:8, skills:9}
 *
 * state 实测三态（两次快照 + usrLand.refresh 对照）：
 *   1 = 刚种下，nextTime 还是 null（服务端还没算成熟时间）
 *   2 = 生长中，nextTime 有值
 *   3 = 成熟可收，nextTime 被服务端清空
 *
 * 旧判据「nextTime=0 且 flowerId>0 也是成熟」会把 state=1 刚种下的地块全判成熟。
 * 后果不是少收，是多收：一轮下来对几十块还没熟的地发 usrLand.harvest，
 * 而服务端对 usrLand.harvest 的频控是 [3,70]（最小间隔 3 秒），
 * 几发就被 97777 打回，模块直接抛错中断 —— 收获没做成，种植也没轮到，
 * 地就空在那里。所以这里改成 state 优先，nextTime 只做补充判据。
 */
function classifyLands(map, now = Date.now()) {
  const empty = [], mature = [], growing = [];
  for (const [k, L] of Object.entries(map || {})) {
    const landId = Number(k);
    if (!Number.isFinite(landId)) continue;
    const flowerId = Number(L?.["0"] ?? 0);
    const nextTime = Number(L?.["5"] ?? 0);
    const state = Number(L?.["1"] ?? -1);
    const row = {
      landId,
      flowerId,
      nextTime,
      state,
      lvl: Number(L?.["2"] ?? 0),
      harvestCnt: Number(L?.["3"] ?? 0),
      elvesId: Number(L?.["6"] ?? 0),
    };
    if (!flowerId) empty.push(row);
    else if (state === 3) mature.push(row);                       // 服务端说熟了
    else if (nextTime > 0 && nextTime <= now) mature.push(row);   // 到点没刷新 state 的兜底
    else if (state === 1 || state === 2) growing.push(row);       // 明确在长
    else mature.push(row);                                        // state 未知：沿用旧判据（不熟不收会漏收）
  }
  const byId = (a, b) => a.landId - b.landId;
  return { empty: empty.sort(byId), mature: mature.sort(byId), growing: growing.sort(byId) };
}

/* ------------------------------------------------------------ 背包 */

/** 块 7.0.32 = {[itemId]:count} */
function bagOf(session) {
  return block(session, 7)?.["0"]?.["32"] || {};
}

/** 背包数量 */
function bagCount(session, iid) {
  return Number(bagOf(session)[String(iid)] ?? 0);
}

/** IUsr货币与背包资源；数字键保留旧模块约定，非服务器DS字段号。 */
function resOf(session) {
  const player = block(session, 7)?.["0"] || {};
  const bag = bagOf(session);
  const gold = Number(player[44] || 0);
  const yuanbao = Number(player[41] || 0);
  const water = Number(bag[7] || 0);
  const flowerShopCoin = Number(bag[1002] || 0);
  return { 1: yuanbao, 2: gold, 3: water, 5: yuanbao, 11: flowerShopCoin,
    gold, yuanbao, water, flowerShopCoin };
}

/* ------------------------------------------------------------ 身份/时段 */

/** 自己的游戏 uid：块 7.0.0 */
function myGameUid(session) {
  const v = block(session, 7)?.["0"]?.["0"];
  if (v) return Number(v);
  return Number(session?.b?.aid || 0);
}

/** "HH:MM" 时段判断，支持跨零点；两端都空表示不限 */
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
  return a <= b ? cur >= a && cur <= b : cur >= a || cur <= b;
}

/* ------------------------------------------------------------ 活动（块 23） */

/**
 * 块 23 = IActTot{map:0:{[batchId]:IActInfo}, tmpMap:1:{[tmpId]:IActTmp}, taskRcdMap:3, ...}
 * IActInfo{batchId:0, tmpId:1, tmpType:2, status:3, effType:4, bms:5, bdms:6, ems:7, ...}
 * IActTmp{id:0, name:1, desc:2, type:3, ..., tasks:6, shops:8, boxes:9, orders:15}
 * 活动「进行中」判据：bms <= now < ems（bms 缺失视为已开始）。
 */
function activeActs(session, now = Date.now()) {
  const b = block(session, 23);
  if (!b) return [];
  const map = b["0"] || {};
  const tmp = b["1"] || {};
  const out = [];
  for (const [bid, info] of Object.entries(map)) {
    if (!info || typeof info !== "object") continue;
    const tid = String(info["1"]);
    const t = tmp[tid] || {};
    const bms = Number(info["5"] || 0);
    const ems = Number(info["7"] || 0);
    const running = (bms === 0 || bms <= now) && ems > now;
    if (!running) continue;
    out.push({
      batchId: Number(bid),
      tmpId: Number(tid),
      tmpType: Number(info["2"] || 0),
      name: String(t["1"] || ""),
      desc: String(t["2"] || ""),
      // 模板明细（任务/商店/宝箱/订单/礼包/扩展原始结构）供活动探测与
      // 通用领取判断免费礼包/商店兑换；礼包价格字段2、充值价字段3。
      tpl: { tasks: t["6"], shops: t["8"], boxes: t["9"], gift: t["10"], ext: t["12"], orders: t["15"] },
      // IActInfo: score=11 进度、bag=12 活动背包（活动货币余额在此，
      // 不在用户背包块7）、boxes=13 已领宝箱、ext=14、giftRcd=15 已购礼包。
      // 2027-01-02 实测：打call道具1034/花笺1107/冬序1808 均只在活动背包，
      // 查用户背包恒0导致免费玩法从未执行。
      score: Number(info["11"] || 0),
      bag: info["12"] && typeof info["12"] === "object" ? info["12"] : {},
      claimedBoxes: Array.isArray(info["13"]) ? info["13"].map(Number) : [],
      ext: info["14"] && typeof info["14"] === "object" ? info["14"] : {},
      giftRcd: info["15"] && typeof info["15"] === "object" ? info["15"] : {},
      status: Number(info["3"] || 0),
      bms, ems,
      taskCount: Array.isArray(t["6"]) ? t["6"].length : 0,
      shopCount: Array.isArray(t["8"]) ? t["8"].length : 0,
      boxCount: Array.isArray(t["9"]) ? t["9"].length : 0,
      orderCount: Array.isArray(t["15"]) ? t["15"].length : 0,
    });
  }
  return out;
}

/**
 * 按中文名关键字找进行中的活动 batchId。
 * 活动批次名带期数后缀（如「花游太空」「星耀花园2」），用 includes 匹配。
 * @returns {{batchId:number,name:string,tmpType:number}|null}
 */
function findAct(session, ...keywords) {
  const acts = activeActs(session);
  for (const kw of keywords) {
    const hit = acts.find((a) => a.name.includes(kw));
    if (hit) return hit;
  }
  // 名字对不上时再按描述兜底：如二合活动跨服批次名不带「田园」，
  // 玩法名只出现在 desc（田园奇趣）里，只查名字会每轮误报未开放。
  for (const kw of keywords) {
    const hit = acts.find((a) => a.desc && a.desc.includes(kw));
    if (hit) return hit;
  }
  return null;
}

/** 活动任务记录：块 23.3 = {[`${batchId}|${taskIdx}`]: IActTaskRcd{0:uid,1:batchId,2:idx,3:progressMap,4:rcdMap,5:recvMap}} */
function actTaskRcds(session, batchId) {
  const rcd = block(session, 23)?.["3"] || {};
  const out = [];
  for (const [k, v] of Object.entries(rcd)) {
    const [bid, idx] = String(k).split("|").map(Number);
    if (bid !== Number(batchId)) continue;
    out.push({
      key: k,
      idx: Number.isFinite(idx) ? idx : Number(v?.["2"] ?? 0),
      progress: v?.["3"] || {},
      rcd: v?.["4"] || {},
      recv: v?.["5"] || {},
    });
  }
  return out;
}

/* ------------------------------------------------------------ 杂项 */

/** 数字键对象转 [{id, ...}] */
function numEntries(obj) {
  if (!obj || typeof obj !== "object") return [];
  return Object.entries(obj)
    .map(([k, v]) => ({ id: Number(k), v }))
    .filter((x) => Number.isFinite(x.id) && x.id > 0);
}

/** 从数组/对象里取大数 uid（>1e10），用于好友 uid 提取 */
function pickUids(arr) {
  const out = [];
  const walk = (x, d) => {
    if (d > 4 || !x || typeof x !== "object") return;
    if (Array.isArray(x)) { for (const it of x) walk(it, d + 1); return; }
    for (const k of Object.keys(x)) {
      const v = x[k];
      if (typeof v === "number" && v > 1e10) out.push(v);
      else walk(v, d + 1);
    }
  };
  walk(arr, 0);
  return [...new Set(out)];
}

module.exports = {
  sleep, stepDelay, step, isShareVideoTokenRefusal, SHARE_VIDEO_TOKEN_HINT,
  block, totMap, numKeys, numEntries, pickUids,
  landMapOf, classifyLands,
  bagOf, bagCount, resOf,
  myGameUid, inTimeRange,
  activeActs, findAct, actTaskRcds,
};
