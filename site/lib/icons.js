"use strict";
/**
 * icons.js — 可选的本地游戏素材图标（物品/花/种子/资源）。
 *
 * 仓库内带小图标子集 site/assets/game-assets/（映射引用的 334 张 PNG，
 * 约 1.7MB；图标为游戏素材，版权归游戏方，仅供个人学习/自托管显示），
 * 克隆下来开箱即有图标。本地有全量采集素材时优先用
 *   <项目根>/console-v2/public/game-assets/apk-catalog.json（全量 124MB，
 *   .gitignore 排除不入库）
 * 也可把素材目录放到 site/data/game-assets/，或用环境变量
 * GARDEN_ASSETS_DIR 指定目录（目录内需有 apk-catalog.json）。
 * 没有素材时 available=false，前端纯文字显示，不留破图占位。
 *
 * 只暴露映射里的小图标（items/flowers/seeds/resources），不提供目录浏览；
 * 静态文件只允许 .png 且防目录穿越，带长缓存（文件名带哈希）。
 */
const fs = require("node:fs");
const path = require("node:path");

const SITE_ROOT = path.join(__dirname, "..");
const CANDIDATE_DIRS = [
  process.env.GARDEN_ASSETS_DIR,
  path.join(SITE_ROOT, "..", "console-v2", "public", "game-assets"),
  path.join(SITE_ROOT, "assets", "game-assets"),
  path.join(SITE_ROOT, "data", "game-assets"),
].filter(Boolean);

let cache = null; // { dir, map } | { dir: null, map: null }

function load() {
  if (cache) return cache;
  for (const dir of CANDIDATE_DIRS) {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(dir, "apk-catalog.json"), "utf8"));
      const m = raw.mappings || {};
      const pick = (obj) => {
        const out = {};
        for (const [k, v] of Object.entries(obj || {}))
          if (typeof v === "string" && v.startsWith("/game-assets/") && v.endsWith(".png"))
            out[k] = v;
        return out;
      };
      cache = {
        dir,
        map: {
          items: pick(m.items),
          flowers: pick(m.flowers),
          seeds: pick(m.seeds),
          resources: pick(m.resources),
        },
      };
      return cache;
    } catch { /* 这个目录没有素材，试下一个 */ }
  }
  cache = { dir: null, map: null };
  return cache;
}

/** 图标映射（无素材时 available=false，map 为空） */
function iconMap() {
  const { dir, map } = load();
  return dir
    ? { available: true, ...map }
    : { available: false, items: {}, flowers: {}, seeds: {}, resources: {} };
}

/**
 * 提供 /game-assets/* 静态文件。命中并已响应返回 true；
 * 无素材/不存在/非法路径返回 false（调用方回 404，前端 onerror 隐藏图标）。
 */
function serveAsset(res, urlPath) {
  const { dir } = load();
  if (!dir || !urlPath.startsWith("/game-assets/")) return false;
  const rel = decodeURIComponent(urlPath.slice("/game-assets/".length));
  if (!rel.endsWith(".png")) return false;
  const file = path.join(dir, path.normalize(rel));
  if (!file.startsWith(dir + path.sep)) return false;
  let buf;
  try {
    buf = fs.readFileSync(file);
  } catch {
    return false;
  }
  res.writeHead(200, {
    "Content-Type": "image/png",
    "Content-Length": buf.length,
    "Cache-Control": "public, max-age=604800, immutable",
  });
  res.end(buf);
  return true;
}

module.exports = { iconMap, serveAsset, _resetCache: () => { cache = null; } };
