"use strict";
/**
 * actprobe.js — 活动探测：持续记录进行中活动清单，识别新活动。
 *
 * 数据源：DS 块 23（gamestate.activeActs）。每轮 actGeneric 运行时调用 probe()：
 *  - 把当前活动快照（名称/批次/类型/结束时间/任务·宝箱·商店·订单数）写入
 *    site/data/act-probe.json（运行数据，不入库）；
 *  - 与历史记录比对，首次出现的活动（按 tmpType+名称）标记为新活动并返回，
 *    由调用方打日志提示评估开发；
 *  - 已有专属模块覆盖的活动（KNOWN_KEYWORDS）与仅靠通用领取覆盖的活动分开标注，
 *    带商店/订单玩法的未覆盖活动单独提示（可能需要专属逻辑，付费购买不自动做）。
 */
const fs = require("fs");
const path = require("path");

const PROBE_FILE = process.env.ACT_PROBE_FILE
  || path.join(__dirname, "..", "data", "act-probe.json");

// 已有专属模块的活动关键词（modules3 runActByName 及独立活动模块）
const KNOWN_KEYWORDS = [
  "喵铺", "消消", "花游太空", "田园", "奇趣", "奇奇", "循环花瓶", "绢花", "梳丝",
  "石画", "百花成蜜", "成蜜", "花笺", "集芳", "碎玉", "莳花", "纪闻",
  "鱼乐", "花战", "打call", "荣誉殿", "星空花园", "花灵密令", "花之密令",
  // 花灵双倍加成(4401)：被动加成无任务/商店，花灵派遣已按 tmpType 通用解析双倍花灵并优先派遣
  "双倍加成",
];

function actKey(a) {
  return `${a.tmpType}|${a.name}`;
}

function isKnown(a) {
  return KNOWN_KEYWORDS.some((k) => a.name && a.name.includes(k));
}

/** 模板明细截断记录：只读留档，判断商店价格/货币与玩法结构，超限只留前缀 */
function capDetail(tpl) {
  if (!tpl || typeof tpl !== "object") return undefined;
  try {
    const s = JSON.stringify(tpl);
    if (!s || s === "{}") return undefined;
    return s.length <= 4000 ? JSON.parse(s) : { truncated: s.slice(0, 4000) };
  } catch { return undefined; }
}

/** 纯函数：比对历史记录，返回 {snapshot, fresh, uncovered} */
function diffActs(acts, seen, now = Date.now()) {
  const snapshot = acts.map((a) => {
    const known = isKnown(a);
    const entry = {
      key: actKey(a),
      name: a.name || "(未命名)",
      batchId: a.batchId,
      tmpType: a.tmpType,
      endsAt: a.ems ? new Date(a.ems).toISOString() : null,
      taskCount: a.taskCount || 0,
      boxCount: a.boxCount || 0,
      shopCount: a.shopCount || 0,
      orderCount: a.orderCount || 0,
      // 活动进度与活动背包余额（审计免费缺口用，如商店币是否会过期浪费）
      score: a.score || 0,
      bag: a.bag && Object.keys(a.bag).length ? a.bag : undefined,
      claimedBoxes: a.claimedBoxes?.length ? a.claimedBoxes : undefined,
      known,
    };
    // 未覆盖活动留描述+模板明细（价格/货币/奖励结构），供评估是否免费可做；
    // 已有专属模块的活动不留，控制探测文件体积。
    if (!known) {
      if (a.desc) entry.desc = String(a.desc).slice(0, 500);
      const detail = capDetail(a.tpl);
      if (detail !== undefined) entry.detail = detail;
    }
    return entry;
  });
  const fresh = snapshot.filter((s) => !seen[s.key]);
  const uncovered = snapshot.filter(
    (s) => !s.known && (s.shopCount > 0 || s.orderCount > 0),
  );
  const nextSeen = { ...seen };
  for (const s of snapshot) {
    if (!nextSeen[s.key]) nextSeen[s.key] = { firstSeen: new Date(now).toISOString(), name: s.name };
    nextSeen[s.key].lastSeen = new Date(now).toISOString();
  }
  return { snapshot, fresh, uncovered, nextSeen };
}

function loadSeen(file = PROBE_FILE) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    return raw && typeof raw.seen === "object" ? raw.seen : {};
  } catch {
    return {};
  }
}

/**
 * 记录一轮活动快照并返回探测结果。写文件失败不影响挂机。
 * @returns {{snapshot, fresh, uncovered}}
 */
function probe(acts, log, file = PROBE_FILE) {
  const seen = loadSeen(file);
  const { snapshot, fresh, uncovered, nextSeen } = diffActs(acts, seen);
  const names = snapshot.map((s) => `${s.name}${s.known ? "" : "(通用)"}`).join("、");
  log(`[活动探测] 进行中 ${snapshot.length} 个：${names}`);
  for (const f of fresh) {
    log(`[活动探测] 🆕 新活动「${f.name}」类型${f.tmpType} 任务${f.taskCount}/宝箱${f.boxCount}/商店${f.shopCount}/订单${f.orderCount} 结束${f.endsAt || "-"}${f.known ? "（已有专属模块）" : "（通用领取覆盖，待评估专属玩法）"}`);
  }
  for (const u of uncovered) {
    if (!fresh.includes(u)) {
      log(`[活动探测] ⚠️ 未覆盖玩法「${u.name}」商店${u.shopCount}/订单${u.orderCount}，通用领取已覆盖任务奖励，专属玩法待评估`);
    }
  }
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({
      updatedAt: new Date().toISOString(),
      current: snapshot,
      seen: nextSeen,
    }, null, 2));
  } catch { /* 运行数据写失败不阻断挂机 */ }
  return { snapshot, fresh, uncovered };
}

module.exports = { probe, diffActs, isKnown, actKey, capDetail, KNOWN_KEYWORDS, PROBE_FILE };
