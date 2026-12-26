"use strict";
/**
 * v2/tools.js — 工具化接口层（借鉴 QQ 农场 MCP 的工具设计）
 *
 * 同一份工具注册表，两个入口：
 *  - Web 控制台走 /api/v2/*（见 api.js，预设也从这里取，单一事实源）；
 *  - AI 客户端走 POST /mcp（Streamable HTTP 子集，见 mcp.js），
 *    Bearer 令牌存 data/mcp-token（0600，仅本机）。
 *
 * 与农场项目的取舍：
 *  - 借鉴：精简工具集、overview 多账号汇总、dry_run 安全预览、令牌文件；
 *  - 不借鉴：底层协议裸调用透传（*_call）——花园模块已封装完整业务，
 *    裸调用只会增加误操作与频控风险；工作流引擎——花园已有
 *    「模块开关 + 轮询调度」等价物，预设即工作流模板。
 *
 * 安全红线：任何预设/工具都不开启付费/消耗项，元宝上限清零。
 */
const { q, now, listRunsOfUser } = require("../lib/db");
const AC = require("../lib/accountconfig");
const businessstats = require("../lib/businessstats");

/* ------------------------------------------------------------ 一键预设 */

const ALL_MODULE_KEYS = ["daily_task","weekly_task","road_grow","main_task","story_main","flower_bounty","mail","video_double","benefit_box","share_reward","first_craft_share","anti_fraud_qa","daily_sign","material_refining","bag_use","redeem_code","random_event","water_bucket","free_water","elf_secret","flower_secret","pearl","shop_giftbag","vip_shop","zoo","friend_accept","land","cultivate","friend_steal","flower_elves","flower_art","flower_market","resident_orders","satin_orders","decorate_orders","customer_orders","court_order","team_orders","peddler","guild_land","guild_build","guild_race","guild_share","guild_shop","guild_touch","guild_redpack","guild_forest","act_yule","act_huayang","act_cabinet","act_silk_flower","act_huajian","act_shihua","act_fengcang","act_qimiao","act_huaxiang","act_xianghui","act_hongbaoyu","act_yingxin","act_weizi","act_yaoqianshu","act_yuexiao","act_tianyuanqiqi","act_cyclic_vase","act_jycall","act_celebrity","act_space","album","shop_cultivate","auto_makeup_sign","bestie"];
/* 任何预设都不开启：商店购买 / 续投 / 消耗材料（共 6 个，全自动开 65/71）
 * auto_makeup_sign 已移出：实现只是活动签到+回归签到、无付费参数；
 * shop_giftbag 已移出：shopGiftbag 只 giftAll+share8 免费领取、shopBuy 只 enter 刷新不购买。 */
const PRESET_NEVER_ON = ["vip_shop", "guild_shop", "peddler", "shop_cultivate", "material_refining", "bag_use"];
const PRESETS = {
  full: {
    label: "🌕 全自动",
    on: ALL_MODULE_KEYS.filter((k) => !PRESET_NEVER_ON.includes(k)),
    desc: "日常、种植、订单、社交·公会、宠物、活动等常用模块全开（65/71）；VIP/公会商店、续投、材料炼化、背包消耗不开，付费开关强制关、元宝上限清零。",
  },
  planting: {
    label: "🌱 只种花",
    on: ["land", "cultivate", "flower_elves", "water_bucket", "free_water", "daily_sign", "mail", "redeem_code", "daily_task", "benefit_box"],
    desc: "只种花培育 + 签到/邮件/兑换码/每日任务/福利宝箱；付费开关强制关、元宝上限清零。",
  },
  rest: {
    label: "🌙 休息",
    on: ["daily_sign", "mail", "redeem_code"],
    desc: "仅签到、邮件、兑换码；付费开关强制关、元宝上限清零。",
  },
};
/* 付费/消耗布尔开关：应用任何预设时强制关 */
const PAID_BOOL_PATHS = [
  "pearl.enable_auto_buy_ticket", "zoo.auto_buy_food", "zoo.auto_buy_food_on_demand",
  "land_plant.use_speed_card", "cultivate.yuanbao_speedup", "cultivate.yuanbao_buy_material",
  "friend_steal.buy_attempts", "flower_market.auto_unlock_shelf", "flower_art.auto_unlock_rack",
  "flower_elves.auto_unlock_place", "guild.share_auto_unlock", "guild.race_auto_buy_task",
  "guild.race_use_speed_card", "guild.land_auto_unlock", "guild.shop_auto_unlock", "guild.race_auto_upgrade",
  "team_order_config.buy_again", "peddler.auto_restart", "activity.huajian.auto_unlock_slot",
  "activity.shihua.auto_buy_gift", "activity.cyclic_vase.auto_buy_gift", "shop_buy.video_gift",
  // 碎玉成瓶商店兑换、公会竞赛元宝/视频刷新、珍珠自动抽取（耗采摘券）：预设强制关
  "activity.cyclic_vase.auto_shop_exchange", "guild.race_auto_refresh", "pearl.enable_auto_draw",
];
const PAID_LIMIT_PATHS = [
  "guild.build_yuanbao_count", "guild.race_refresh_yuanbao_max", "guild.race_refresh_yuanbao_limit",
  "flower_market.buy_put_limit", "flower_market.buy_put_count",
];

const getPath = (o, p) => p.split(".").reduce((x, k) => (x == null ? undefined : x[k]), o);
function setPath(o, p, v) {
  const ks = p.split(".");
  let x = o;
  for (const k of ks.slice(0, -1)) { if (typeof x[k] !== "object" || x[k] == null) x[k] = {}; x = x[k]; }
  x[ks[ks.length - 1]] = v;
}

/** 把预设应用到一份生效配置上（纯函数，dry_run 与正式应用共用） */
function applyPresetToConfig(cfg, presetKey) {
  const preset = PRESETS[presetKey];
  if (!preset) throw Object.assign(new Error(`未知预设：${presetKey}`), { status: 400 });
  const next = JSON.parse(JSON.stringify(cfg));
  next.script_modules = next.script_modules || {};
  const changes = [];
  for (const k of ALL_MODULE_KEYS) {
    const want = preset.on.includes(k);
    if (!!next.script_modules[k] !== want) {
      changes.push({ path: `script_modules.${k}`, name: AC.MODULE_NAMES[k] || k, from: !!next.script_modules[k], to: want });
      next.script_modules[k] = want;
    }
  }
  for (const p of PAID_BOOL_PATHS)
    if (getPath(next, p)) { changes.push({ path: p, name: "付费/消耗开关", from: true, to: false }); setPath(next, p, false); }
  for (const p of PAID_LIMIT_PATHS)
    if (Number(getPath(next, p)) > 0) { changes.push({ path: p, name: "元宝上限", from: getPath(next, p), to: 0 }); setPath(next, p, 0); }
  return { config: next, changes, preset };
}

/* ------------------------------------------------------------ 工具注册 */

function operatorUser() {
  // MCP 令牌持有者即本机操作者，按首个管理员身份操作
  const admins = q.listUsers.all().filter((u) => u.role === "admin" && u.is_active);
  if (!admins.length) throw new Error("还没有管理员用户，请先在控制台完成首次登录设置");
  return admins[0];
}
function findAccount(user, ref) {
  const accounts = q.accountsOf.all(user.id);
  const a = accounts.find((x) => String(x.id) === String(ref) || x.game_user === ref || x.label === ref)
    || (ref == null && accounts.length === 1 ? accounts[0] : null);
  if (!a) throw new Error(`找不到账号 ${ref ?? ""}，现有：${accounts.map((x) => `${x.id}:${x.game_user}`).join(", ") || "无"}`);
  return a;
}

function buildTools({ sched = null, overviewData, activitiesData }) {
  const tools = [
    {
      name: "garden_overview",
      description: "多账号托管总览：运行状态、今日收益、土地、启用模块数（只读，不登录游戏）",
      inputSchema: { type: "object", properties: {} },
      run: () => {
        const d = overviewData(operatorUser(), sched);
        return {
          running: d.running,
          todayTotals: d.todayTotals,
          accounts: d.accounts.map((a) => ({
            id: a.id, gameUser: a.gameUser, nick: a.nick, server: a.server,
            status: a.status, running: !!a.run, sessionReady: a.sessionReady,
            autoStart: a.autoStart, lastError: a.lastError,
            modules: a.modules, land: a.land, resource: a.resource, today: a.today,
          })),
        };
      },
    },
    {
      name: "garden_today",
      description: "某账号收益统计（今日/本周/本月/累计）与近 14 天明细",
      inputSchema: {
        type: "object",
        properties: { account: { type: "string", description: "账号 id 或游戏账号名" } },
      },
      run: ({ account } = {}) => {
        const a = findAccount(operatorUser(), account);
        return {
          account: { id: a.id, gameUser: a.game_user, nick: a.game_nick || a.label },
          statistics: businessstats.getBusinessStatistics(a),
          daily: businessstats.getDailySeries(a.id, 14),
        };
      },
    },
    {
      name: "garden_logs",
      description: "最近运行记录与日志尾巴（可按账号过滤）",
      inputSchema: {
        type: "object",
        properties: {
          account: { type: "string", description: "账号 id 或游戏账号名，可选" },
          limit: { type: "number", description: "条数，默认 10，上限 50" },
        },
      },
      run: ({ account, limit } = {}) => {
        const u = operatorUser();
        const accountId = account != null ? findAccount(u, account).id : null;
        const rows = listRunsOfUser(u.id, {
          limit: Math.max(1, Math.min(50, Number(limit) || 10)), accountId,
        });
        return {
          runs: rows.map((x) => ({
            id: x.id, accountId: x.account_id, status: x.status,
            startedAt: x.started_at, finishedAt: x.finished_at, error: x.error,
            tail: (x.log_tail || "").split("\n").filter(Boolean).slice(-5),
          })),
        };
      },
    },
    {
      name: "garden_start",
      description: "启动某账号托管（入队，调度器立即拉起；同时开启开机自启）",
      inputSchema: {
        type: "object",
        properties: { account: { type: "string", description: "账号 id 或游戏账号名" } },
        required: ["account"],
      },
      run: ({ account } = {}) => {
        const u = operatorUser();
        const a = findAccount(u, account);
        if (sched) return { runId: sched.requestStart(u.id, a.id, true), account: a.game_user };
        // 调度器不在本进程：直接入队，正式进程的 dispatch 每 5 秒会拉起。
        if (q.activeRunOfAccount.get(a.id)) throw new Error("该账号已有进行中的任务");
        const id = Number(q.insertRun.run(a.id, u.id, "queued", now()).lastInsertRowid);
        q.setAccountAutoStart.run(1, a.id);
        return { runId: id, account: a.game_user, note: "已入队，正式托管进程将自动拉起" };
      },
    },
    {
      name: "garden_stop",
      description: "停止某账号托管（同时关闭开机自启）",
      inputSchema: {
        type: "object",
        properties: { account: { type: "string", description: "账号 id 或游戏账号名" } },
        required: ["account"],
      },
      run: ({ account } = {}) => {
        const u = operatorUser();
        const a = findAccount(u, account);
        const run = q.activeRunOfAccount.get(a.id);
        if (!run) throw new Error("该账号没有进行中的任务");
        if (!sched) throw new Error("调度器不在本进程，无法跨进程停止会话；请在正式端口的控制台操作");
        sched.requestStop(u.id, run.id, true);
        return { stoppedRunId: run.id, account: a.game_user };
      },
    },
    {
      name: "garden_preset",
      description: "应用一键预设（full 全自动 / planting 只种花 / rest 休息）；dry_run=true 只预览改动不落库。任何预设都不开付费项。",
      inputSchema: {
        type: "object",
        properties: {
          account: { type: "string", description: "账号 id 或游戏账号名" },
          preset: { type: "string", enum: ["full", "planting", "rest"] },
          dry_run: { type: "boolean", description: "true=只预览" },
        },
        required: ["account", "preset"],
      },
      run: ({ account, preset, dry_run } = {}) => {
        const a = findAccount(operatorUser(), account);
        const current = AC.resolveConfig(a.opts);
        const { config, changes } = applyPresetToConfig(current, preset);
        if (dry_run) return { account: a.game_user, preset, dryRun: true, changes };
        const saved = (() => { try { return a.opts ? JSON.parse(a.opts) : {}; } catch { return {}; } })();
        if (saved._engine) config._engine = saved._engine;
        delete config.config_revision;
        q.setAccountOpts.run(JSON.stringify(config), a.id);
        const back = AC.resolveConfig(q.accountById.get(a.id).opts);
        const mods = back.script_modules || {};
        const okCheck = PRESETS[preset].on.every((k) => mods[k])
          && PRESET_NEVER_ON.every((k) => !mods[k])
          && PAID_BOOL_PATHS.every((p) => !getPath(back, p));
        return { account: a.game_user, preset, changes, verified: okCheck };
      },
    },
    {
      name: "garden_redeem_status",
      description: "兑换码码表状态：分类（长期/周/小时）、过期与某账号兑换情况",
      inputSchema: {
        type: "object",
        properties: { account: { type: "string", description: "账号 id 或游戏账号名，可选" } },
      },
      run: ({ account } = {}) => {
        const RC = require("../lib/redeemcodes");
        const out = { sync: RC.syncState() };
        if (account != null) {
          const a = findAccount(operatorUser(), account);
          out.account = a.game_user;
          out.summary = RC.listForAccount(a.id).summary;
        }
        return out;
      },
    },
    {
      name: "garden_activities",
      description: "当前进行中活动清单与自动化覆盖情况（专属模块/通用领取/待评估）",
      inputSchema: { type: "object", properties: {} },
      run: () => activitiesData(),
    },
  ];
  return new Map(tools.map((t) => [t.name, t]));
}

module.exports = {
  PRESETS, PRESET_NEVER_ON, PAID_BOOL_PATHS, PAID_LIMIT_PATHS, ALL_MODULE_KEYS,
  applyPresetToConfig, buildTools,
};
