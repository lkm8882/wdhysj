"use strict";
/**
 * runstate.js — 跨进程重启的模块运行状态（site/data/runstate.json，不入库）。
 *
 * 背景（2026-12-21 实查）：平台约每 15 分钟替换整机，进程内状态
 * （每日跳过、失效好友、模块游标、节流时间戳）全部丢失，导致：
 *  - 已达每日上限的模块每轮重发注定失败的 op；
 *  - 关系失效好友每轮重复查询（24h 155 次「不是好友」）；
 *  - 模块表尾部（活动类）永远排不到（头部 187 次 vs 尾部 30 次）。
 * 这里把这类状态落盘，重启后直接恢复。只存时间戳/标记，不存凭据。
 */
const fs = require("fs");
const path = require("path");

const FILE = process.env.GARDEN_RUNSTATE_FILE
  || path.join(__dirname, "..", "data", "runstate.json");

let cache = null;
function load() {
  if (cache) return cache;
  try { cache = JSON.parse(fs.readFileSync(FILE, "utf8")); } catch { cache = {}; }
  if (!cache || typeof cache !== "object") cache = {};
  // 清掉已过期条目，避免文件无限长
  const now = Date.now();
  for (const [k, v] of Object.entries(cache)) {
    if (v && typeof v === "object" && Number(v.until) && v.until < now) delete cache[k];
  }
  return cache;
}
function save() {
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    const tmp = FILE + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(cache));
    fs.renameSync(tmp, FILE);
  } catch { /* 落盘失败不阻断托管，下次再试 */ }
}

function get(key) {
  const v = load()[key];
  if (v && typeof v === "object" && Number(v.until) && v.until < Date.now()) {
    delete cache[key]; save(); return null;
  }
  return v ?? null;
}
function set(key, value) { load()[key] = value; save(); }
function del(key) { delete load()[key]; save(); }

/** 节流：距上次 mark 未满 ttlMs 返回 true（应跳过）；force 时不记录 */
function throttled(key, ttlMs) {
  const v = get(key);
  return !!(v && Date.now() - Number(v.at || 0) < ttlMs);
}
function mark(key) { set(key, { at: Date.now() }); }

/** 当日标记（按本地日期）：isToday / markToday */
function todayStr() { const d = new Date(); return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`; }
function isToday(key) { const v = get(key); return !!v && v.day === todayStr(); }
function markToday(key) { set(key, { day: todayStr(), at: Date.now() }); }

module.exports = { get, set, del, throttled, mark, isToday, markToday, _file: FILE };
