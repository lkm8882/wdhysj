"use strict";
/**
 * 兼容入口：模块注册、配置解析和旧调用 API。
 * 实际运行由 engine-v2.js 管理，网关实现为 gateway-v2.js。
 * sdkLogin 保留给账号绑定流程使用。
 */
const { createGateway } = require("./gateway-v2");

const SDK = {
  loginUrl: "https://moac.babigame.cn/account/login/username/v2",
  platform: "weichatapp",
  packageName: "wx47e577dc5b3fde6f",
  version: "1.3.3",
};

class EngineError extends Error {
  constructor(code, message, detail) {
    super(message);
    this.code = code;
    this.detail = detail;
  }
}

/* ------------------------------------------------------------ SDK 登录 */

async function sdkLogin(username, password, { timeoutMs = 25000 } = {}) {
  const body = {
    name: username,
    value: password,
    platform: SDK.platform,
    version: SDK.version,
    packageName: SDK.packageName,
  };

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let res, text;
  try {
    res = await fetch(SDK.loginUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    text = await res.text();
  } catch (e) {
    throw new EngineError("SDK_NETWORK", `连接账号服务器失败：${e.message}`);
  } finally {
    clearTimeout(timer);
  }

  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new EngineError("SDK_BAD_RESPONSE", `账号服务器返回非 JSON（HTTP ${res.status}）`, text.slice(0, 200));
  }

  if (data.status === 4018) {
    const wait = Number(data?.data?.limitTime ?? 60);
    throw new EngineError("SDK_RATE_LIMIT", `登录过于频繁，${wait} 秒后重试`, data);
  }
  if (data.status === 4002) {
    throw new EngineError("SDK_BAD_CREDENTIAL", "游戏账号或密码错误", data);
  }
  if (!data.success && data.status !== 0 && data.status !== 1) {
    throw new EngineError("SDK_REJECTED", data.msg || `账号服务器拒绝（status=${data.status}）`, data);
  }
  return data;
}

/* ------------------------------------------------------------- 网关 */

/**
 * 网关契约：
 *   connect({ account, log, bundle, watchDir }) -> session
 *     account : { game_user, game_pass, server_index }
 *     bundle  : 账号缓存的登录票据（gsToken/rpToken/uuid/aid/gsIdx…），可空
 *     session : { send(op, payload), close(), ready, connect(), bundle }
 *
 * 默认实现是 gateway-v2.js 的 createGateway（完整 v5 链 + gs WebSocket）；
 * setGateway 可整体替换（测试用）。
 */
let gatewayFactory = null;

function setGateway(factory) {
  gatewayFactory = factory;
}

async function connectGateway(params) {
  if (gatewayFactory) return gatewayFactory(params);
  return createGateway(params);
}

/** Keep legacy imports on the replacement runtime without changing module registration APIs. */
async function runEngineCompat(options) {
  const runner = require("./engine-v2");
  runner.setGateway(gatewayFactory);
  return runner.runEngine(options);
}

/* --------------------------------------------------------- 功能模块 */

/** 模块表：id → { name, needs: [], run(ctx) }。ctx = { session, account, log, signal } */
const modules = new Map();

function registerModule(id, name, run, needs = []) {
  modules.set(id, { id, name, run, needs });
}

function listModules() {
  return [...modules.values()].map((m) => ({ id: m.id, name: m.name, needs: m.needs }));
}

/**
 * 模块 id 列表解析：容忍 JSON 数组、逗号串、单个 id。
 * 账号级 module_ids 优先；为空回落到全局 default_modules。
 */
function parseModuleIds(raw) {
  if (!raw) return null;
  if (Array.isArray(raw)) return raw.map(String).filter(Boolean);
  const s = String(raw).trim();
  if (!s) return null;
  try {
    const j = JSON.parse(s);
    if (Array.isArray(j)) return j.map(String).filter(Boolean);
    if (typeof j === "string" && j.trim()) return [j.trim()];
  } catch {
    /* 不是 JSON，按逗号串处理 */
  }
  if (s.includes(",")) return s.split(",").map((x) => x.trim()).filter(Boolean);
  return [s];
}

/** 解析某账号最终生效的模块列表（引擎侧唯一口径） */
function resolveModules(account, globalDefault) {
  const acc = parseModuleIds(account?.module_ids);
  if (acc && acc.length) return acc;
  return parseModuleIds(globalDefault) ?? ["heart"];
}

/**
 * 面板显示用的「生效模块」——必须和 scheduler.startRun 同一口径。
 *
 * 实际运行时的优先级是：script_modules 开关 → module_ids → 全局默认。
 * 但面板以前只调 resolveModules（只看 module_ids），账号只要没存 module_ids
 * 就显示 effectiveModules=[]，看起来像「一个模块都没开」，
 * 实际挂机时按 script_modules 跑了 34 个模块。两处口径不一致会误导排查。
 */
function effectiveModulesOf(account, globalDefault) {
  let cfg = null;
  try {
    const AC = require("./accountconfig");
    cfg = AC.resolveConfig(account?.opts ? JSON.parse(account.opts) : null);
  } catch {
    cfg = null;
  }
  return resolveModulesFromConfig(cfg) || resolveModules(account, globalDefault);
}

/** 账号级挂机参数默认值（配置页可改，db accounts.opts 覆盖） */
const DEFAULT_OPTS = {
  loopIntervalMinutes: 3,    // 大循环间隔（分钟）：每轮挂机跑完所有模块后休眠的时长
  intervalMs: 180000,        // 每轮挂机间隔（毫秒）；优先由 loopIntervalMinutes 换算，保留旧字段兼容
  delayMs: 1500,       // 模块子步骤间隔（反外挂，别调太小）
  stealLimit: 30,      // 好友偷花人数上限
  orderRounds: 3,      // 顾客订单每轮完成次数
  adSpeedup: true,     // 土地看广告一键加速
  feedPets: true,      // 喵屋喂食
  strokePets: true,    // 喵屋撸猫
  collectTypes: [1, 2, 3], // 能量森林收取类型
  freeWaterIdx: [0, 1], // 免费水滴档位（客户端从0起）
  plantFlowerId: 0,         // 补种花种 id；0=自动识别（跟账号当前作物），填具体 id 则固定种该花
};

/** 合并账号配置与默认值。
 *  新 schema（account_config）下扁平引擎参数在 _engine 里；旧版扁平 opts 直接兼容。 */
function resolveOpts(opts) {
  const o = { ...DEFAULT_OPTS };
  if (opts && typeof opts === "object") {
    const src = opts._engine && typeof opts._engine === "object" ? opts._engine : opts;
    for (const k of Object.keys(DEFAULT_OPTS)) {
      if (src[k] !== undefined && src[k] !== null) o[k] = src[k];
    }
    // 分钟配置优先于毫秒，避免沿用 60000 的旧默认值导致循环过密
    if (src.loopIntervalMinutes != null) {
      const mins = Number(src.loopIntervalMinutes);
      if (Number.isFinite(mins) && mins > 0) o.intervalMs = Math.max(60000, Math.round(mins * 60000));
    }
  }
  if (!o.intervalMs || o.intervalMs < 60000) o.intervalMs = Math.max(60000, (o.loopIntervalMinutes || 3) * 60000);
  return o;
}

/** 开关 → 模块 id 映射（script_modules 的每个 true 落到具体模块）。
 *  同一个模块被多个开关指向时按首次命中去重，不会重复跑。
 *  没有专门实现的玩法统一走 actGeneric（活动通用领取：refreshTask + recv + recvBoxes + recvTLAward）。 */
const TOGGLE_MODULES = {
  // land = 种花配置：单模块内完成 收获→解锁→按策略种植→加速→浇水，
  // 参数全部来自 account_config.land_plant（23 项）
  land: ["landPlant"],
  zoo: ["zooFull", "zooGameElim"],
  mail: ["mail"],
  friend_steal: ["friendStealFull"],
  friend_accept: ["friendAccept"],
  free_water: ["waterDropsFull"],
  water_bucket: ["waterDropsFull"],
  benefit_box: ["benefitBox"],
  daily_sign: ["dailySign"],
  // salary 每日工资、achTask 成就任务无独立开关，随每日任务跑（均为免费领取）
  daily_task: ["tasks", "dailyDigest", "salary", "achTask"],
  weekly_task: ["weeklyTask"],
  random_event: ["randomEvent"],
  satin_orders: ["satinOrders"],
  decorate_orders: ["decorateOrders"],
  customer_orders: ["customerOrders"],
  court_order: ["courtOrder"],
  team_orders: ["teamOrders"],
  resident_orders: ["residentOrders"],
  flower_bounty: ["flowerBounty"],
  flower_elves: ["flowerElves"],
  elf_secret: ["elfSecret"],
  guild_build: ["guildBuild"],
  guild_land: ["guildLand"],
  guild_forest: ["forest"],
  guild_race: ["guildRace"],
  guild_share: ["guildShare"],
  guild_touch: ["guildFlowerShow"],
  guild_redpack: ["guildRedpack"],
  guild_shop: ["guildShop"],
  story_main: ["storyMain"],
  main_task: ["mainTask"],
  road_grow: ["roadGrow"],
  cultivate: ["cultivate"],
  share_reward: ["shareReward"],
  video_double: ["videoDouble"],
  anti_fraud_qa: ["antiFraudQa"],
  redeem_code: ["redeemCode"],
  material_refining: ["materialRefining"],
  bag_use: ["bagUse"],
  album: ["album"],
  pearl: ["pearl"],
  shop_giftbag: ["shopGiftbag", "shopBuy"],
  shop_cultivate: ["shopCultivate"],
  vip_shop: ["vipShop"],
  flower_secret: ["flowerSecret"],
  flower_market: ["flowerMarketFull"],
  flower_art: ["flowerArt"],
  peddler: ["peddler"],
  auto_makeup_sign: ["autoMakeupSign", "playerBack"],
  first_craft_share: ["firstCraftShare"],
  // 活动：有专门玩法的走专属模块，其余走通用领取
  act_yule: ["actYule"],
  act_weizi: ["actFlowerBattle"],
  // actHoney 百花成蜜、actStarryGarden 星耀花园无独立开关，随活动通用开关跑（免费领取/点赞）
  // bestie 挚友暂不接：实现含 bestie.unlockSlot 解锁位（疑似付费/消耗）且自动同意挚友申请，待确认后再接
  // moneyTree 摇钱树不接：与 act_yaoqianshu 的 actGeneric 通用领取重叠
  act_jycall: ["actGeneric", "actHoney", "actStarryGarden"],
  act_qimiao: ["actGeneric"],
  act_shihua: ["actShihua"],
  act_huajian: ["actHuajian"],
  act_huayang: ["actGeneric"],
  act_yingxin: ["actGeneric"],
  act_yuexiao: ["actGeneric"],
  act_fengcang: ["actGeneric"],
  act_huaxiang: ["actGeneric"],
  act_xianghui: ["actGeneric"],
  act_hongbaoyu: ["actGeneric"],
  act_yaoqianshu: ["actGeneric"],
  act_cyclic_vase: ["actCyclicVase"],
  act_silk_flower: ["actSilkFlower"],
  act_tianyuanqiqi: ["actMerge2"],
  act_cabinet: ["actCabinet"],
  act_celebrity: ["actCelebrity"],
  act_space: ["actSpace"],
};

/** 从 account_config 的 script_modules 开关解析出模块 id 列表（去重保序） */
function resolveModulesFromConfig(cfg) {
  const sm = cfg && cfg.script_modules;
  if (!sm || typeof sm !== "object") return null;
  const out = [];
  for (const [toggle, ids] of Object.entries(TOGGLE_MODULES)) {
    if (sm[toggle]) for (const id of ids) if (!out.includes(id)) out.push(id);
  }
  // 礼仪分监控没有独立开关（配置页是 basic 分类的单卡片），monitor_reputation 为真时随行
  if (cfg.monitor_reputation && !out.includes("monitorReputation")) out.push("monitorReputation");
  return out.length ? out : null;
}

/* --------------------------------------------------------- 每日跳过机制 */

/** 模块触发每日上限时登记 key（账号:模块），当天不再执行，0 点自动恢复 */
const dailySkips = new Map(); // key -> { until, reason }

function nextMidnight() {
  const d = new Date();
  d.setHours(24, 0, 0, 0);
  return d.getTime();
}

function markDailySkip(key, reason) {
  const entry = { until: nextMidnight(), reason: String(reason || "已达上限").slice(0, 40) };
  dailySkips.set(key, entry);
  // 落盘：整机约 15 分钟被平台替换一次，内存标记丢失会让已达上限的
  // 模块每轮重发注定失败的 op（2026-12-21 实查）。
  try { require("./runstate").set(`dailySkip:${key}`, entry); } catch {}
}

function isDailySkipped(key) {
  let s = dailySkips.get(key);
  if (!s) {
    try { s = require("./runstate").get(`dailySkip:${key}`); } catch {}
    if (s) dailySkips.set(key, s);
  }
  if (!s) return null;
  if (Date.now() > s.until) {
    dailySkips.delete(key);
    try { require("./runstate").del(`dailySkip:${key}`); } catch {}
    return null;
  }
  return s;
}

/** 判断业务拒绝是否「每日上限」类（当日不再试） */
function isDailyLimitMsg(msg) {
  const s = String(msg || "");
  return /开通VIP解锁特权|已达上限|次数已用完|今日已|今天已|已领取完|领完了|明日再来|次数用完/.test(s);
}

/**
 * 当日一次性模块：成功跑完一次就标记「今日完成」，当天不再发命令，0 点自动恢复。
 * 这类玩法服务端是每天限次/限领取的，每轮 60s 重发只会在软限流窗口里多撞几发 97777，
 * 没必要。成功(未抛错)才算完成——抛错说明没跑成，下轮继续，不误标。
 */
const ONCE_PER_DAY = new Set([
  "dailySign",      // 每日签到：一天一次
  "dailyTask",      // 每日任务：领完当天奖励即止
  "weeklyTask",     // 每周任务：周级领取
  "benefitBox",     // 福利宝箱：每日领取
  "shareReward",    // 分享奖励：每日领取
  "antiFraudQa",    // 防骗问答：每日一次
  "salary",         // 每日工资：每日领取
  "mail",           // 邮件领取：每日收件
  "redeemCode",     // 兑换码：兑换码一天只该兑一次
  "firstCraftShare",// 花艺首做分享：一次性奖励
  "autoMakeupSign", // 自动签到：每天一次
  "playerBack",     // 回归签到：每天一次
]);

/** 判断某模块是否「当日一次性」 */
function isOncePerDay(id) {
  return ONCE_PER_DAY.has(String(id));
}

function isSessionExpired(err) {
  if (!err) return false;
  if (err.code === "GS_SESSION_EXPIRED" || err.code === "GS_STALE_SESSION") return true;
  const s = typeof err === "string" ? err : String(err.message || "");
  return /会话已过期|请重新登录|重新登录|登录已失效|会话失效|登录失效|session not ready|被顶号|账号已在别处登录/i.test(s);
}

/* --------------------------------------------------------- 重连策略 */

/** 断线原因分类：顺序即优先级，命中即返回 */
const RECONNECT_TYPES = [
  ["kicked", /被顶号|别处登录|顶号|踢下线|踢出|kicked|another (?:device|login)/i],
  ["account_restricted", /账号受限|封禁|禁止登录|冻结|restricted|banned|frozen/i],
  ["rate_limit", /频控|操作频繁|请求频繁|稍后再试|too often|9777\d/i],
  ["session_not_ready", /session not ready|会话未就绪|not ready/i],
  ["network", /timeout|timed out|ECONN|ETIMEDOUT|ENOTFOUND|EPIPE|socket|ws closed|ws error|network|连接失败/i],
];

function classifyReconnect(err) {
  if (err?.code === "GS_RATE_LIMIT") return "rate_limit";
  const s = String(err?.message || err || "");
  for (const [type, re] of RECONNECT_TYPES) if (re.test(s)) return type;
  return "unknown";
}

/** 把 account_config.reconnect 展开成统一结构（每种断线原因一份配置） */
function reconnectConfigOf(conf) {
  const c = conf || {};
  const pick = (t) => ({
    enabled: t?.enabled,
    delay_minutes: t?.delay_minutes,
    max_retries: t?.max_retries,
  });
  return {
    enabled: c.enabled,
    delay_minutes: c.delay_minutes,
    max_retries: c.max_retries,
    types: {
      kicked: pick(c.types?.kicked),
      network: pick(c.types?.network),
      session_not_ready: pick(c.types?.session_not_ready),
      account_restricted: pick(c.types?.account_restricted),
      rate_limit: pick(c.types?.rate_limit),
      unknown: pick(c.types?.unknown),
    },
  };
}

/**
 * 按 account_config.reconnect 重连：
 *   { enabled, delay_minutes, max_retries,
 *     types: { kicked|network|session_not_ready|account_restricted|unknown:
 *              { enabled, delay_minutes, max_retries } } }
 * 类型级配置优先于全局配置；重试耗尽才抛错让调度器记失败。
 */
async function reconnectWithPolicy(session, conf, log, signal) {
  const base = reconnectConfigOf(conf);
  let attempt = 0;
  for (;;) {
    try {
      await session.connect();
      if (attempt) log(`[engine] 第 ${attempt} 次重试成功`);
      return;
    } catch (e) {
      // 频控不走策略：策略是「隔 N 分钟重登」，而每次重登都在给封禁续期。
      // 直接抛回上层，由 waitRateLimit 按服务端给的解禁时间戳干等。
      if (e.code === "GS_RATE_LIMIT") throw e;
      const type = classifyReconnect(e);
      const t = base.types[type] || {};
      const enabled = t.enabled ?? base.enabled ?? true;
      const maxRetries = Math.max(0, Number(t.max_retries ?? base.max_retries ?? 3));
      const delayMin = Math.max(0, Number(t.delay_minutes ?? base.delay_minutes ?? 1));

      if (!enabled) {
        throw Object.assign(new Error(`重连已禁用（${type}）：${e.message}`), { code: "RECONNECT_DISABLED" });
      }
      if (attempt >= maxRetries) {
        throw Object.assign(new Error(`重连 ${maxRetries} 次仍失败（${type}）：${e.message}`), { code: "RECONNECT_EXHAUSTED" });
      }
      attempt++;
      log(`[engine] 重连失败（${type}），${delayMin} 分钟后第 ${attempt}/${maxRetries} 次重试`);
      await sleep(Math.max(1000, delayMin * 60000), signal);
      if (signal?.aborted) throw Object.assign(new Error("已停止"), { code: "ABORTED" });
    }
  }
}

/* ------------------------------------------------------------- 执行 */

/** 可中断 sleep：signal.abort 时立即返回 */
function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        resolve();
      },
      { once: true }
    );
  });
}

/** 单次等待频控解禁的上限：超过就别干耗着，交回调度器稍后重试 */
const RATE_LIMIT_MAX_WAIT = 20 * 60 * 1000;

/**
 * 等频控解禁。
 *
 * 只处理「账号级封禁」（scope=login，带 args[0] 解禁时间戳）：照时间戳干等，期间一个请求都不发。
 *
 * 「单接口限流」（scope=op，不带时间戳）不走这里——连接是好的，等整轮毫无意义，
 * 而且会把还能跑的其它模块一起拖停。那种情况由 gateway 的 op 冷却表短路，模块跳过该步继续。
 *
 * @returns {boolean} true=可以继续尝试，false=等待超上限/被中断
 */
async function waitRateLimit(e, log, signal) {
  if (e && e.scope === "op") return false; // op 级限流不等待，交回模块跳过
  const until = Number(e.until) || 0;
  let ms = until ? until - Date.now() + 3000 : 120000;
  if (ms < 1000) ms = 1000;
  if (ms > RATE_LIMIT_MAX_WAIT) {
    log(`[engine] 频控解禁还需 ${Math.ceil(ms / 1000)}s，超过单次等待上限，先退出交给调度器`);
    return false;
  }
  log(`[engine] 服务端频控，等待 ${Math.ceil(ms / 1000)}s 到解禁时间再登录（重登会续期，期间不做任何请求）`);
  await sleep(ms, signal);
  return !signal?.aborted;
}

/**
 * 跑一次挂机（长跑模型）。调用方（调度器）负责计费与状态；
 * 这里只负责：登录 → 循环执行模块 → 断线重连 → 票据回存。
 *
 * @param {object} o
 * @param {object} o.account  { id, game_user, game_pass, server_index }
 * @param {string[]} o.moduleIds
 * @param {(line:string)=>void} o.log
 * @param {AbortSignal} o.signal
 * @param {object} [o.bundle]      账号缓存的登录票据（db.token_bundle）
 * @param {string} [o.watchDir]    mitm 抓包目录，游戏在跑时热更新 token
 * @param {(bundle:object)=>void} [o.onBundle]  票据刷新回调（调度器回存 db）
 * @param {(op:string, v:object)=>void} [o.onOp]  每个 op 的响应回调（经营统计用）
 * @param {object} [o.opts]        账号级挂机参数（见 DEFAULT_OPTS）
 * @param {number} [o.intervalMs] 每轮间隔，默认取 opts.intervalMs（60000）
 * @param {number} [o.maxRounds]  最大轮数，默认无限（跑到停止为止）
 */
async function runEngine({
  account,
  moduleIds,
  log,
  signal,
  bundle = null,
  watchDir = null,
  onBundle = null,
  onOp = null,
  /** 连接建立后把 session 交出去（面板查状态直接复用，避免同账号再开一条连接被顶号） */
  onSession = null,
  opts = null,
  intervalMs,
  maxRounds = Infinity,
}) {
  log(`[engine] 账号 ${account.game_user} 开始，模块：${moduleIds.join(",") || "(无)"}`);
  const o = resolveOpts(opts);
  // 完整账号配置（script_modules + 各模块参数）。
  // 必须和默认值合并：账号 opts 为空（新账号 / 只存了部分字段）时，
  // 旧写法 `opts.script_modules ? opts : null` 会把 cfg 置 null，
  // 模块里 `cfg?.pearl || {}` 拿到空对象，所有默认开关（enable_hire 等）全部失效——
  // 表现为「珍珠配了要雇人但一个都不雇」。
  const cfg = require("./accountconfig").resolveConfig(opts);
  const roundMsBase = Number(intervalMs ?? o.intervalMs) || 60000;
  // 自适应大循环：本轮吃到频控就把下一轮间隔加倍（封顶 20 分钟），
  // 整轮没有任何频控就逐步回落回基准值。避免固定 60s 一轮把账号打进 97777 软限流。
  const MAX_ROUND_MS = 20 * 60 * 1000;
  let roundMs = roundMsBase;

  // 频控(code 97777/97778)时连接会被直接拒。这时不能重登——重登会续期封禁，
  // 只能按服务端给的解禁时间戳干等，等到了再连一次。
  let session;
  for (let attempt = 0; ; attempt++) {
    try {
      session = await connectGateway({ account, log, bundle, watchDir });
      break;
    } catch (e) {
      if (e.code === "GS_RATE_LIMIT" && attempt < 3 && (await waitRateLimit(e, log, signal))) continue;
      throw e;
    }
  }
  log("[engine] 网关已连接");
  if (onSession) { try { onSession(session); } catch { /* 回调异常不影响挂机 */ } }

  // 经营统计：代理 session.send，把每个 op 的响应交给收集器（不影响主流程）
  if (onOp) {
    const rawSend = session.send.bind(session);
    session.send = (op, body, timeoutMs) =>
      rawSend(op, body, timeoutMs).then((v) => {
        try { onOp(op, v); } catch { /* 统计失败不阻塞 */ }
        return v;
      });
  }

  const saveBundle = () => {
    if (!onBundle) return;
    try {
      if (session && session.bundle) onBundle({ ...session.bundle });
    } catch {
      /* 回存失败不阻塞挂机 */
    }
  };

  const stop = () => session.close?.();
  signal?.addEventListener("abort", stop, { once: true });

  try {
    let round = 0;
    while (!signal?.aborted && round < maxRounds) {
      round++;
      // 本轮是否吃过频控：判定在循环尾部决定下一轮间隔加不加倍
      let rateLimitedThisRound = false;

      // 断线重连：ws 被服务端踢了就用当前票据重新 index.login，
      // 失败按 reconnect 配置分类重试（kicked/network/session_not_ready/account_restricted/unknown）
      if (!session.ready) {
        log("[engine] 会话未就绪，尝试重连");
        try {
          await reconnectWithPolicy(session, cfg?.reconnect, log, signal);
          log("[engine] 重连成功");
          saveBundle();
        } catch (e) {
          // 频控：不是票据问题，策略重试只会把封禁窗口一直续下去
          if (e.code === "GS_RATE_LIMIT" && (await waitRateLimit(e, log, signal))) {
            try {
              await session.connect();
              log("[engine] 解禁后重连成功");
              saveBundle();
            } catch (e2) {
              log(`[engine] 解禁后重连失败：${e2.message}`);
              throw e2;
            }
          } else {
            log(`[engine] 重连失败：${e.message}`);
            throw e; // 重试耗尽，交给调度器记失败；下次启动会全链刷新
          }
        }
      }

      log(`[engine] 第 ${round} 轮`);
      for (const id of moduleIds) {
        if (signal?.aborted) break;
        const m = modules.get(id);
        if (!m) {
          log(`[engine] 跳过未知模块 ${id}`);
          continue;
        }
      log(`[engine] 执行模块 ${m.name}`);
      // 今日已上限的模块直接跳过（0 点自动恢复）
      const skip = isDailySkipped(`${account.id}:${id}`);
      if (skip) { log(`[engine] ${m.name} 今日已上限（${skip.reason}），跳过`); continue; }
        try {
          await m.run({ session, account, log, signal, opts: o, cfg });
          // 当日一次性模块：成功跑完即标「今日完成」，本轮之后不再发命令；0 点自动恢复。
          // 只有干净返回才算成功（抛错的没跑成，下轮再试）。
          if (isOncePerDay(id)) {
            markDailySkip(`${account?.id}:${id}`, "当日仅需一次");
          }
        } catch (e) {
          // 会话级失效：后续每个 op 都会拿到同一句拒绝，继续跑只是刷屏，
          // 立刻中断本轮，回到循环顶部走 session.connect() 重连（含全链刷新票据）
          if (isSessionExpired(e)) {
            log(`[engine] 会话已失效（${String(e.message).slice(0, 40)}），中断本轮并重连`);
            break;
          }
          // 频控分两种，处理方式相反：
          //   账号级封禁（scope=login，带解禁时间戳）→ 整轮停手干等，重发只会续期
          //   账号软限流（scope=op，97777 无时间戳）→ 连接还好着，但实测是账号级全拒，
          //     静默期内 gateway 已经把请求拦下来了。静默期短就继续跑后面的模块
          //     （个别 op 被限不影响别的），静默期长就整轮收工，省得每个模块都刷一条跳过。
          if (e.code === "GS_RATE_LIMIT") {
            rateLimitedThisRound = true;
            if (e.scope === "op") {
              const left = session?.softLimit ? session.softLimit.until - Date.now() : 0;
              if (left > 30000) {
                log(`[engine] ${e.message}；静默期较长，本轮提前结束，等下一轮`);
                break;
              }
              log(`[engine] ${e.message}（连接保留，继续下一个模块）`);
              continue;
            }
            log(`[engine] ${e.message}`);
            if (await waitRateLimit(e, log, signal)) {
              try { await session.connect(); } catch (e2) { log(`[engine] 解禁后重连失败：${e2.message}`); }
            }
            break;
          }
          // 单模块失败不中断挂机（反外挂 5000 之类下轮自动重试）
          log(`[engine] 模块 ${id} 异常：${e.message}`);
          // 服务端限流（「操作频繁」/ 97777 全局频控）：整轮暂停 90s，别再连续触发反外挂
          if (/操作频繁|请求频繁|稍后重试|too often|9777\d/i.test(String(e.message))) {
            log("[engine] 触发服务端限流，暂停 90 秒");
            await sleep(90000, signal);
          }
        }
      }
      saveBundle();

      if (signal?.aborted || round >= maxRounds) break;
      // 自适应限流：本轮吃过频控 → 下一轮间隔翻倍（上限 20 分钟）；
      // 连续三轮平稳 → 间隔回落，向基准值收拢（只减不减，别一次性跳回 60s）。
      if (rateLimitedThisRound) {
        roundMs = Math.min(MAX_ROUND_MS, Math.max(roundMs * 2, roundMsBase));
        log(`[engine] 本轮触发频控，下一轮间隔调整为 ${Math.round(roundMs / 60000)} 分钟`);
      } else if (roundMs > roundMsBase) {
        roundMs = Math.max(roundMsBase, Math.round(roundMs * 0.5 / 60000) * 60000);
      }
      await sleep(roundMs, signal);
    }
    log("[engine] 挂机结束");
  } finally {
    signal?.removeEventListener("abort", stop);
    saveBundle();
    stop();
  }
}

module.exports = {
  SDK,
  DEFAULT_OPTS,
  EngineError,
  sdkLogin,
  setGateway,
  connectGateway,
  registerModule,
  getModule: (id) => modules.get(id),
  listModules,
  parseModuleIds,
  resolveModules,
  resolveModulesFromConfig,
  effectiveModulesOf,
  TOGGLE_MODULES,
  markDailySkip,
  isDailySkipped,
  isDailyLimitMsg,
  isOncePerDay,
  isSessionExpired,
  resolveOpts,
  runEngine: runEngineCompat,
};
