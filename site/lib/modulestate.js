"use strict";
/**
 * modulestate.js — 从 index.login 全量状态解码出面板的 module-state 视图。
 * 与参考站面板同构：resource / warehouse / flowers / status / land。
 *
 * 数据块位置（2026-10-25 对 s1234.示例昵称 实测标定）：
 *   7[0]          玩家主档：0=uid 34=等级 35=经验 41=钻石 44=金币 32=仓库{id:count}
 *   7[0][32][7]   水滴当前值（水滴是物品 7）
 *   166           系统状态平铺数组：23=水滴上限 62=等级 29=培育花种id数组
 *   101.0[花id]   花种详情：{1:花id, 2:等级, 4:阶, 7:是否培育中}
 *   6.5[2].2.9   等级属性表：key=属性id 值=自当前等级起的数组，取[0]；22=水滴上限 33=声望
 *
 * 关于 7[0][20]：以前这里标成 vip，是错的。两个非 VIP 账号该字段都是 2，
 * 而且参考站面板从头到尾没有 VIP 这个字段（bundle 里搜不到 vip_exp / vipLevel）。
 * 服务端确实有 gs.vip.recv，但登录块里没有对应的 VIP 等级/经验槽位，
 * 所以这里不再输出 vip —— 显示一个恒等于 2 的假 V2 比不显示更糟。
 */
const { findLandMap, findPetIds } = require("./statedecode");
const IN = require("./itemnames");

/* ------------------------------------------------------------- resource */

function decodeResource(full) {
  const p = (full[7] && full[7][0]) || {};
  const wh = p[32] || {};
  const t = full[6] && full[6][5] && full[6][5][2] && full[6][5][2][2] && full[6][5][2][2][9];
  const lv = Number(p[34]) || 0;
  const attr = (idx) => (t && Array.isArray(t[idx]) ? t[idx][0] : undefined);
  return {
    uid: p[0] ?? null,
    name: p[5] ?? null,
    level: lv,
    level_exp: p[35] ?? null,
    gold: p[44] ?? null,
    diamond: p[41] ?? null,
    water: wh[7] ?? 0,                 // 水滴是物品 7
    speedup_card: wh[1001] ?? 0,       // 加速卡是物品 1001
    water_max: attr(22) ?? full[166]?.[23] ?? 0,
    reputation: attr(33) ?? 0,
    charm: p[51] ?? 0,                 // 人气/爱心（待确认语义，原样透传）
    created_at: p[17] ?? null,
  };
}

/* ------------------------------------------------------------ warehouse */

/** 仓库：7.0.32 = {物品id: 数量}。名称走 itemnames（配置表 6641 条，实测全覆盖） */
function decodeWarehouse(full) {
  const wh = (full[7] && full[7][0] && full[7][0][32]) || {};
  return Object.entries(wh)
    .map(([id, count]) => {
      const itemId = Number(id);
      return {
        item_id: itemId,
        name: IN.label(itemId),
        count: Number(count),
        is_flower: IN.isFlower(itemId),
      };
    })
    .filter((x) => Number.isFinite(x.item_id) && x.count > 0)
    .sort((a, b) => a.item_id - b.item_id);
}

/** 花库：物品 id 23000-23999 段（字段名与参考站对齐：flower_id/count，另补 name） */
function decodeFlowers(full) {
  return decodeWarehouse(full)
    .filter((x) => x.item_id >= 23000 && x.item_id < 24000)
    .map((x) => ({ flower_id: x.item_id, name: x.name, count: x.count }));
}

/* -------------------------------------------------------------- status */

/** 鲜花培育：166[29] 是已培育花种 id 数组；101.0[花id] 是每花详情 */
function decodeCultivate(full) {
  const ids = (full[166] && Array.isArray(full[166][29])) ? full[166][29].map(Number) : [];
  const detail = (full[101] && full[101][0]) || {};
  const flowers = ids.map((id) => {
    const d = detail[id] || {};
    return { flower_id: id, name: IN.label(id), level: d[2] ?? 0, tier: d[4] ?? 0, active: d[7] ?? 0 };
  });
  return {
    busy: 0,
    game_uid: (full[7] && full[7][0] && full[7][0][0]) ?? null,
    ids,
    flowers,
    pending_reward: 0,
    ready: ids.length ? 1 : 0,
  };
}

/** 花灵密令（elves）与工会建设（guild_build）不在登录态里，
 *  由挂机 worker 跑对应模块时跟踪回填；上限取参考站常量。 */
function decodeElves(full, worker = {}) {
  return {
    picked: worker.elves_picked ?? 0,
    picked_max: 4,
    planted: worker.elves_planted ?? 0,
    planted_max: 18,
  };
}

function decodeGuildBuild(full, worker = {}) {
  return {
    gold_yuanbao: worker.guild_gold ?? 0,
    video: worker.guild_video ?? 0,
  };
}

/** 水桶（waterwheel）与福利宝箱（gift）的剩余次数由挂机 worker 跟踪，
 *  登录态里没有可靠字段；此处返回 worker 回填部分 + 登录态可解部分。 */
function decodeStatus(full, worker = {}) {
  return {
    bucket: { remaining: worker.bucket_remaining ?? 0, today_used: worker.bucket_used ?? 0, today_max: 60 },
    gift: { remaining: worker.gift_remaining ?? 0 },
    guild_build: decodeGuildBuild(full, worker),
    elves: decodeElves(full, worker),
    flower_market: worker.flower_market ?? { hist_income: 0, hist_spend: 0, shelf_total: 9, shelf_used: 0, trade_records: [] },
    cultivate: decodeCultivate(full),
  };
}

/* ---------------------------------------------------------------- land */

/** 土地：100.0.1 才是地块表。字段（与 gamestate.classifyLands 同一套 ILand 定义）：
 *   0=花id 1=state 2=土地等级 3=已收次数 5=成熟时间戳 7=种植时间
 *
 *  state 实测三态（两次快照对照）：
 *   1 = 刚种下，nextTime 还是 null（成熟时间服务端还没算）
 *   2 = 生长中，nextTime 有值（例如种下 8 小时后成熟）
 *   3 = 成熟可收
 *
 *  两个坑：
 *  1. 以前用 findLandMap 全树找「有 0/1 数字字段的 map」，会误命中 101.0（花种培育表，
 *     0 是 uid、1 是花 id，195 条），地块页显示成「花名 #10000000000001」。改成直取 100.0.1。
 *  2. state=1 的地块 nextTime 是 null，只按 nextTime 判会把这批全标成「成熟」。
 *     这里 state 优先，nextTime 只做补充判据。
 */
function landMap(full) {
  const direct = full[100] && full[100][0] && full[100][0][1];
  if (direct && typeof direct === "object" && !Array.isArray(direct) && Object.keys(direct).length >= 4) return direct;
  return findLandMap(full) || {};
}

function decodeLand(full) {
  const map = landMap(full);
  const now = Date.now();
  const plots = Object.entries(map).map(([k, v]) => {
    const flowerId = Number(v[0]) || 0;
    const state = Number(v[1]) || 0;
    const ripeAt = Number(v[5]) || 0;
    const ripe = flowerId > 0 && (state === 3 || (ripeAt > 0 && ripeAt <= now));
    return {
      idx: Number(k),
      flower_id: flowerId,
      flower_name: flowerId > 0 ? IN.label(flowerId) : "",
      state,
      level: Number(v[2]) || 0,
      harvest_cnt: Number(v[3]) || 0,
      ripe_at: ripeAt,
      planted_at: Number(v[7]) || 0,
      ripe,
    };
  }).sort((a, b) => a.idx - b.idx);
  const planted = plots.filter((p) => p.flower_id > 0).length;
  return {
    total: plots.length,
    planted,
    empty: plots.length - planted,
    ripe: plots.filter((p) => p.ripe).length,
    plots,
  };
}

/* ------------------------------------------------------------ friends */

/** 好友列表：frd.enter 响应里 uid 约 2.6e13；登录态块 24 也有好友数据 */
function decodeFriends(full) {
  const b = full[24];
  const out = [];
  const walk = (n, d) => {
    if (!n || typeof n !== "object" || d > 4) return;
    if (!Array.isArray(n)) {
      const ks = Object.keys(n);
      if (ks.length >= 3 && ks.every((k) => /^\d+$/.test(k) && n[k] && typeof n[k] === "object")) {
        for (const k of ks) {
          const v = n[k];
          const uid = v[0] ?? v[5];
          if (typeof uid === "number" && uid > 1e12) out.push({ uid, name: v[1] ?? v[6] ?? "", level: v[2] ?? 0 });
        }
      }
      for (const k of ks) walk(n[k], d + 1);
    } else {
      for (const it of n) walk(it, d + 1);
    }
  };
  walk(b, 0);
  const seen = new Set();
  return out.filter((f) => !seen.has(f.uid) && seen.add(f.uid));
}

/* ------------------------------------------------------------- 取数入口 */

const { fetchFullState } = require("./statedecode");

/**
 * 取数缓存。
 *
 * 为什么必须有：面板每刷一次账号详情页 / 花库页，fetchModuleState 就会新建一条 ws
 * 登录一次游戏。前端轮询或用户来回点几下，同一个账号几分钟内就登录十几次，
 * 服务端直接 97777 限流，接下来挂机整轮的业务 op 全被拒 —— 表现就是
 * 「刚才还好好的，点了几下页面之后账号就不干活了」。
 *
 * 策略：同账号 60 秒内复用上次结果；并发请求合并成一次（单飞）。
 */
const CACHE_TTL_MS = 60 * 1000;
const cache = new Map(); // accountId → { at, promise, result }

function clearStateCache(accountId) {
  if (accountId == null) cache.clear();
  else cache.delete(Number(accountId));
}

/** 从一份全量数据块直接解出所有视图（不连游戏）—— 挂机中的账号复用其 loginData 用 */
function decodeAll(full, worker = {}) {
  return {
    resource: decodeResource(full),
    warehouse: decodeWarehouse(full),
    flowers: decodeFlowers(full),
    status: decodeStatus(full, worker),
    land: decodeLand(full),
    friends: decodeFriends(full),
  };
}

/**
 * 连游戏取全量态并解码出全部 module-state 视图。
 * worker: 挂机 worker 跟踪的运行时计数（bucket/gift/flower_market 等），可空。
 * @param {object} [opts] { ttlMs, force } — force=true 跳过缓存
 * @returns {Promise<{resource:object, warehouse:array, flowers:array, status:object, land:object, friends:array}>}
 */
async function fetchModuleState(account, bundle, log = () => {}, onBundle = null, worker = {}, opts = {}) {
  const id = Number(account?.id ?? 0);
  const ttl = Number(opts.ttlMs ?? CACHE_TTL_MS);
  const force = !!opts.force;

  if (id && !force) {
    const c = cache.get(id);
    if (c) {
      if (c.promise) return c.promise;               // 并发合并：同时进来的请求共用一次登录
      if (Date.now() - c.at < ttl) {
        log(`[mstate] 命中缓存（${Math.round((Date.now() - c.at) / 1000)}s 前取的，TTL ${Math.round(ttl / 1000)}s）`);
        return c.result;
      }
    }
  }

  const p = (async () => {
    const { full, refresh } = await fetchFullState(account, bundle, log, onBundle);
    // land 优先用 refresh 回包（含最新地块），其余用全量包
    const views = decodeAll(full, worker);
    if (refresh) views.land = decodeLand(refresh);
    return { views, full };
  })();

  if (id) cache.set(id, { at: Date.now(), promise: p, result: null });
  try {
    const r = await p;
    if (id) cache.set(id, { at: Date.now(), promise: null, result: r });
    return r;
  } catch (e) {
    if (id) cache.delete(id); // 失败不缓存，下次重试
    throw e;
  }
}

module.exports = {
  fetchModuleState,
  decodeAll,
  clearStateCache,
  decodeResource,
  decodeWarehouse,
  decodeFlowers,
  decodeCultivate,
  decodeElves,
  decodeGuildBuild,
  decodeStatus,
  decodeLand,
  decodeFriends,
};
