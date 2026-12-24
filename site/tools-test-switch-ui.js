"use strict";
/* 离线测试：设置开关可点击（issue #1 付费/消耗开关灰色点不动）
 * 根因：开关曾是 <span class="switch"> 包 0 尺寸 checkbox + 轨道，
 * 点轨道不会切换 checkbox；必须是 <label class="switch">。
 * 付费/消耗项默认关、预设永不开，但用户可手动开启（开启时确认）。 */
const assert = require("assert");
const fs = require("fs");
const path = require("path");

for (const rel of ["public-v2/app.js", "public/app.js"]) {
  const src = fs.readFileSync(path.join(__dirname, rel), "utf8");
  // 模块开关与字段开关都必须是 label（自启开关外层已有 label，允许 span）
  assert.ok(src.includes('<label class="switch" data-stop><input type="checkbox" data-path='),
    `${rel} 模块开关应为 label`);
  assert.ok(src.includes('<label class="switch"><input type="checkbox" data-path='),
    `${rel} 字段开关应为 label`);
  assert.ok(!src.includes('<span class="switch" data-stop>'), `${rel} 不应再有 span 模块开关`);
  assert.ok(!src.includes('<span class="switch"><input type="checkbox" data-path='),
    `${rel} 不应再有 span 字段开关`);
  // 付费项手动开启需确认，取消则回退
  assert.ok(src.includes('data-paid="1"'), `${rel} 付费开关应带 data-paid`);
  assert.ok(src.includes("付费/消耗项，开启后可能消耗元宝/道具"), `${rel} 付费开启应确认`);
  assert.ok(src.includes("input.checked = false; return;"), `${rel} 取消确认应回退开关`);
}

// 预设红线不变：付费/消耗模块与开关不由任何预设开启
const tools = fs.readFileSync(path.join(__dirname, "v2/tools.js"), "utf8");
assert.ok(tools.includes('const PRESET_NEVER_ON = ["shop_giftbag", "vip_shop", "guild_shop", "peddler", "shop_cultivate", "material_refining", "bag_use", "auto_makeup_sign"]'),
  "预设永不开清单不变");
assert.ok(tools.includes("on: ALL_MODULE_KEYS.filter((k) => !PRESET_NEVER_ON.includes(k))"),
  "全自动预设仍排除付费/消耗模块");

console.log("switch-ui tests passed");
