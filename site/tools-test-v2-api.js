"use strict";
/**
 * tools-test-v2-api.js — 2.0 后端离线回归（不登录游戏、不启动调度器）
 * 起一个验证模式子进程（随机端口），校验：
 *  - 统一信封与错误格式、未登录 401、错误密码 401
 *  - 静态首页与 /legacy/ 可达、config-schema 可达
 *  - MCP：无令牌 401；有令牌 initialize/tools/list/tools/call(overview 只读)
 *  - 预设纯函数：付费项强制关、never-on 不开、dry_run 改动清单
 * 只读断言，不写业务数据（MCP 令牌文件除外，属运行数据）。
 */
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const PORT = 18089;
const BASE = `http://127.0.0.1:${PORT}`;
let passed = 0;
function check(name, cond, extra = "") {
  if (!cond) throw new Error(`FAIL ${name} ${extra}`);
  passed++;
  console.log(`  ✓ ${name}`);
}

async function main() {
  /* 预设纯函数（不依赖服务） */
  const { applyPresetToConfig, PRESETS, PRESET_NEVER_ON, PAID_BOOL_PATHS } = require("./v2/tools");
  const AC = require("./lib/accountconfig");
  const dirty = AC.defaultConfig();
  dirty.script_modules.shop_giftbag = true;
  dirty.zoo.auto_buy_food = true;
  dirty.guild.build_yuanbao_count = 5;
  const { config, changes } = applyPresetToConfig(dirty, "full");
  check("预设 full 开启 62 个模块", PRESETS.full.on.length === 62, `got ${PRESETS.full.on.length}`);
  check("never-on 模块不开", PRESET_NEVER_ON.every((k) => !config.script_modules[k]));
  check("付费开关强制关", PAID_BOOL_PATHS.every((p) =>
    p.split(".").reduce((o, k) => o?.[k], config) !== true));
  check("元宝上限清零", config.guild.build_yuanbao_count === 0);
  check("改动清单非空", changes.length > 0);
  const rest = applyPresetToConfig(AC.defaultConfig(), "rest").config;
  check("休息预设只开 3 个", Object.entries(rest.script_modules).filter(([, v]) => v).length === 3);

  /* 起验证模式服务 */
  const child = spawn(process.execPath, [path.join(__dirname, "v2", "server.js")], {
    env: { ...process.env, PORT: String(PORT), HOST: "127.0.0.1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let bootLog = "";
  child.stdout.on("data", (d) => (bootLog += d));
  child.stderr.on("data", (d) => (bootLog += d));
  try {
    let up = false;
    for (let i = 0; i < 50 && !up; i++) {
      try {
        const r = await fetch(`${BASE}/api/v2/health`);
        up = r.ok;
      } catch { await new Promise((r) => setTimeout(r, 200)); }
    }
    check("验证模式服务启动", up, bootLog.slice(-400));

    const health = await (await fetch(`${BASE}/api/v2/health`)).json();
    check("health 信封", health.ok === true && health.data.version === "2.0.0" && health.data.scheduler === false);

    const unauth = await fetch(`${BASE}/api/v2/overview`);
    const unauthBody = await unauth.json();
    check("未登录 401 + 错误信封", unauth.status === 401 && unauthBody.ok === false && unauthBody.error.code === "UNAUTHORIZED");

    const badLogin = await fetch(`${BASE}/api/v2/auth/login`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "nobody", password: "wrong-password" }),
    });
    check("错误密码 401", badLogin.status === 401);

    const home = await (await fetch(`${BASE}/`)).text();
    check("2.0 首页", home.includes("托管控制台") && home.includes("2.0"));
    const legacy = await fetch(`${BASE}/legacy/`);
    check("1.x 控制台保留", legacy.ok);
    const schema = await (await fetch(`${BASE}/config-schema.json`)).json();
    check("config-schema 70 卡", schema.cards.length === 70, `got ${schema.cards.length}`);
    const noRoute = await fetch(`${BASE}/api/v2/nope`);
    check("未知 API 404 信封", noRoute.status === 404 && (await noRoute.json()).error.code === "NOT_FOUND");

    /* MCP */
    const noToken = await fetch(`${BASE}/mcp`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    check("MCP 无令牌 401", noToken.status === 401);
    const token = fs.readFileSync(path.join(__dirname, "data", "mcp-token"), "utf8").trim();
    const mcp = async (method, params) => {
      const r = await fetch(`${BASE}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      return r.json();
    };
    const init = await mcp("initialize", {});
    check("MCP initialize", init.result.serverInfo.name === "garden-world-idle");
    const list = await mcp("tools/list");
    const names = list.result.tools.map((t) => t.name);
    check("MCP 工具清单", names.includes("garden_overview") && names.includes("garden_preset") && names.length === 8, names.join(","));
    const call = await mcp("tools/call", { name: "garden_overview", arguments: {} });
    check("MCP overview 只读调用", call.result.isError === false && typeof call.result.structuredContent.running === "number");
    const dry = await mcp("tools/call", { name: "garden_activities", arguments: {} });
    check("MCP activities 调用", dry.result.isError === false && typeof dry.result.structuredContent.total === "number");

    console.log(`\nv2 API 离线回归全部通过（${passed} 项）`);
  } finally {
    child.kill("SIGTERM");
  }
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
