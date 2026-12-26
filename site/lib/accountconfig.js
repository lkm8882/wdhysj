"use strict";
/**
 * accountconfig.js — 账号级挂机配置 schema，与参考站面板 account_config 完全同构。
 * 默认值取自参考站 账号（s1234.示例昵称）的实测生效配置。
 *
 * 结构：script_modules（71 个功能开关）+ 每个模块的参数对象。
 * 存储：accounts.opts 列（JSON），config_revision 为内容哈希，用于导入导出比对。
 */
const crypto = require("node:crypto");

/* 功能开关默认值（= 参考站 生效配置） */
const SCRIPT_MODULES = {
  material_refining: false, zoo: true, land: true, mail: true, album: false, pearl: false,
  act_yule: true, act_weizi: false, cultivate: true, main_task: true, road_grow: true,
  act_jycall: false, act_qimiao: false, act_shihua: false, daily_sign: true, daily_task: true,
  elf_secret: true, flower_art: false, free_water: true, guild_land: true, guild_race: false,
  story_main: true, act_huajian: false, act_huayang: false, act_yingxin: false, act_yuexiao: false,
  benefit_box: true, court_order: true, guild_build: true, guild_share: false, guild_touch: false,
  redeem_code: true, team_orders: true, weekly_task: true, act_fengcang: false, act_huaxiang: false,
  act_xianghui: false, flower_elves: true, friend_steal: true, guild_forest: true, random_event: true,
  satin_orders: true, share_reward: true, shop_giftbag: false, video_double: true, water_bucket: true,
  act_hongbaoyu: false, anti_fraud_qa: true, flower_bounty: true, flower_market: false, flower_secret: true,
  guild_redpack: false, act_yaoqianshu: false, shop_cultivate: false, act_cyclic_vase: false,
  act_silk_flower: false, customer_orders: true, decorate_orders: true, resident_orders: false,
  act_tianyuanqiqi: false, auto_makeup_sign: true, first_craft_share: false, vip_shop: false,
  // 参考站配置页有、早期遗漏的 5 个模块（表单 268 项 diff 得出）
  guild_shop: false, peddler: false, act_cabinet: false, act_celebrity: false, act_space: false,
  // 有卡片但漏在开关表里（moduleKey 存在 → 配置页能开，引擎必须能跑）
  bag_use: false, friend_accept: false, bestie: true,
};

/* 模块中文名 —— 逐字对齐参考站配置页卡片标题（tools-cfgaudit 会校验一致性） */
const MODULE_NAMES = {
  material_refining: "材料炼化", zoo: "喂猫撸猫", land: "种花配置", mail: "邮件配置", album: "图鉴",
  pearl: "珍珠配置", act_yule: "鱼乐无穷", act_weizi: "为紫打call", cultivate: "培育配置",
  main_task: "主线任务", road_grow: "成长之路", act_jycall: "助力家业", act_qimiao: "奇妙泡泡",
  act_shihua: "莳花纪闻", daily_sign: "自动签到", daily_task: "每日任务", elf_secret: "花灵密令",
  flower_art: "花艺上架", free_water: "限时水滴", guild_land: "公会土地", guild_race: "公会竞赛",
  story_main: "主线剧情", act_huajian: "花笺集芳", act_huayang: "花漾物语", act_yingxin: "迎新接福",
  act_yuexiao: "元宵灯谜", benefit_box: "福利宝箱", court_order: "宫廷订单", guild_build: "公会建设",
  guild_share: "公会分享", guild_touch: "公会摸花", redeem_code: "兑换码", team_orders: "组团订单",
  weekly_task: "每周任务", act_fengcang: "丰仓鱼干", act_huaxiang: "花香满园", act_xianghui: "香卉甜糕",
  flower_elves: "花灵", friend_steal: "好友偷花", guild_forest: "能量森林", random_event: "随机事件",
  satin_orders: "绸缎订单", share_reward: "分享奖励", shop_giftbag: "礼包与材料商店", video_double: "双倍金币",
  water_bucket: "水桶补给", act_hongbaoyu: "红包雨", anti_fraud_qa: "防骗宝箱", flower_bounty: "花坊悬赏",
  flower_market: "花贸市场", flower_secret: "花之密令", guild_redpack: "公会红包", act_yaoqianshu: "摇钱树",
  shop_cultivate: "培育商店", act_cyclic_vase: "碎玉成瓶", act_silk_flower: "梳丝引线",
  customer_orders: "顾客订单", decorate_orders: "建材订单", resident_orders: "居民订单",
  act_tianyuanqiqi: "田园奇趣", auto_makeup_sign: "自动签到", first_craft_share: "花艺首做",
  vip_shop: "VIP商店购买", bag_use: "背包材料", friend_accept: "好友通过",
  guild_shop: "公会商店", peddler: "云游商人", act_cabinet: "喵铺消消", bestie: "挚友",
  act_celebrity: "荣誉殿", act_space: "花游太空",
};

/** 物品规则默认项：材料精炼 1401-1437、背包使用 954-958/1383 */
function itemRules(ids, enabled = false) {
  const o = {};
  for (const id of ids) o[id] = { enabled, keep_stock: 100, priority: 0 };
  return o;
}

/** 完整默认配置（= 参考站 的 account_config） */
function defaultConfig() {
  return {
    script_modules: { ...SCRIPT_MODULES },
    monitor_reputation: false,
    reputation_threshold: 80,
    friend_steal: {
      mode: "exclude", buy_count: 0, friend_uids: [], steal_elves: false, buy_attempts: true,
      forbidden_end: null, steal_elf_ids: [], avoid_elf_land: true, forbidden_start: null,
      target_qualities: [], target_flower_ids: [], exclude_flower_ids: [], max_steal_per_cycle: 50,
      max_friends_per_cycle: 20, target_elf_friend_names: [], target_steal_friend_names: [],
      disable_normal_steal_until_elves_full: false, exclude_elf_friend_names: [],
      exclude_steal_friend_names: [], use_remaining_at_night: false,
    },
    friend_accept: {
      reject_all_on_startup: false, max_friend_count: 0, auto_delete_minutes: 0,
      auto_delete_inactive_days: 0,
    },
    reconnect: {
      // initial_delay_minutes：掉线/会话失效后首次重连前等待分钟数，0=即时重连（默认）；
      // delay_minutes 是重连失败后的重试间隔。
      enabled: true, initial_delay_minutes: 0, delay_minutes: 1, max_retries: 10,
      types: {
        kicked: { enabled: true, delay_minutes: 1, max_retries: 10 },
        network: { enabled: true, delay_minutes: 1, max_retries: 10 },
        session_not_ready: { enabled: true, delay_minutes: 1, max_retries: 10 },
        account_restricted: { enabled: true, delay_minutes: 1, max_retries: 10 },
        unknown: { enabled: false, delay_minutes: 1, max_retries: 10 },
      },
    },
    zoo: {
      auto_feed: true, auto_recall: true, auto_stroke: true, auto_buy_food: true,
      auto_handle_event: true, auto_buy_food_on_demand: false,
    },
    pearl: {
      enable_hire: true, hire_source: ["friend", "recommend", "enemy"], enable_protect: false,
      hire_level_max: 0, hire_level_min: 0, enable_auto_draw: true, enable_free_pearl: true,
      enable_video_pearl: true,
      hire_ticket_limit: 0, enable_auto_buy_ticket: false, buy_ticket_yuanbao_limit: 25,
      hire_reserve_count: 0, hire_book_tier: 0,
    },
    shop_buy: { gold_limit: 0, video_gift: false, free_refresh: false, material_shop: false, refresh_wait_minutes: 0 },
    vip_shop: {
      water_daily_purchase_limit: 0, speed_card_daily_purchase_limit: 0, flower_coin_reserve: 0,
    },
    flower_market: {
      auto_put: false, password: null, strategy: "most_stock", put_count: 25, friend_shop: false,
      recv_income: false, min_duration: 0, buy_put_count: 0, shop_password: null, shop_strategy: "all",
      price_strategy: "medium", auto_unlock_shelf: false, buy_put_max_count: 0, target_flower_ids: [],
      shop_target_qualities: [], shop_target_flower_ids: [], shop_exclude_flower_ids: [],
      shop_continuous_duration: 0, shop_target_friend_names: [], shop_exclude_friend_names: [],
      only_cultivated: false, target_qualities: [], exclude_flower_ids: [], buy_put_limit: 0,
    },
    flower_elves: {
      auto_dispatch: false, auto_plant_elf: false, plant_time_end: "23:59", auto_draw_elves: false,
      specified_elves: [], auto_recv_assist: false, elves_main_count: 4, plant_time_start: "00:00",
      auto_unlock_place: false, auto_upgrade_book: false, max_assist_friend: 3, auto_assist_friend: false,
      auto_request_assist: false, auto_speed_dispatch: false, harvest_delay_minutes: 0,
      auto_recv_dispatch_reward: false,
      // 派遣细化：指定花灵 / 只派双倍 / 每槽数量
      selected_elves_id: [], dispatch_double_only: false, dispatch_elves_count: 1,
    },
    flower_art: {
      auto_put: false, auto_make: false, put_count: 12, album_reward: false, sort_strategy: "price",
      flower_art_exp: false, specified_arts: [], auto_unlock_rack: false,
    },
    first_craft_share: [],
    resident_orders: { quality_filter: [], execute_time_end: "23:59", daily_finish_limit: 1200, execute_time_start: "00:00" },
    satin_orders: { satin_finish_limit: 120, execute_time_start: "00:00" },
    decorate_orders: { decorate_finish_limit: 120, execute_time_start: "00:00" },
    customer_orders: {
      auto_reject: true, cultivable_only: true, daily_finish_limit: 0,
      flower_shop_coin_amounts: [], execute_time_start: "00:00",
    },
    court_order: { auto_complete: true, quality_filter: [], free_refresh_on_filtered: false },
    team_order_config: {
      buy_again: false, quality_filter: [], only_cultivated: false, execute_time_end: "23:59",
      exclude_flower_ids: [], execute_time_start: "00:00", skip_submit_flower: false,
      min_bag_reserve: 0,
    },
    guild: {
      race_box: true, take_mode: "quality", land_plant: false, plant_mode: "quality",
      share_auto: true, share_mode: "most_stock", share_take: true, build_video: true,
      land_harvest: true, redpack_auto: true, energy_forest: true,
      race_priority: {
        vip_shop: 0, cultivate: 3, flower_art: 2, pearl_hire: 3, court_order: 2, flower_rack: 2,
        friend_steal: 3, land_harvest: 1, pet_interact: 3, material_shop: 3, customer_order: 2,
        flower_upgrade: 3, resident_order: 2,
      },
      quality_filter: [4], race_auto_take: true, plant_blacklist: [], race_take_delay: 0,
      take_flower_ids: [], build_gold_count: 4, flower_level_max: 0, flower_level_min: 0,
      race_auto_finish: true, share_flower_ids: [], race_auto_do_task: true, race_auto_upgrade: false,
      race_buy_task_max: 0, race_upgrade_uids: [], race_auto_buy_task: false, build_yuanbao_count: 0,
      race_use_speed_card: false, specific_flower_ids: [], take_quality_filter: [],
      land_plant_flower_id: 0, share_quality_filter: [], race_delete_low_score: false,
      race_delete_score_max: 0, race_delete_score_min: 0,
      race_min_score_config: {
        normal: { max: 0, min: 0 }, origin_gold: { max: 0, min: 0 }, self_upgraded: { max: 0, min: 1 },
        other_upgraded: { max: 0, min: 0 }, e: { max: 0, min: 0 },
      },
      race_avoid_in_progress: true, race_delete_flower_ids: [], race_land_harvest_mode: "all",
      race_land_harvest_exclude_ids: [], race_land_harvest_include_ids: [], race_speed_card_clear_non_task: false,
      // 公会商店（模块 guild_shop）
      shop_coin_reserve: 0, shop_auto_unlock: false, shop_unlock_target: 0,
      shop_refresh_mode: "none", shop_paid_refresh_limit: 0, shop_item_rules: {},
      // 公会土地 / 分享槽位
      land_auto_upgrade: false, land_auto_unlock: false, share_auto_unlock: false,
      take_member_targets: [],
      // 竞赛刷新（元宝/视频刷新刷料任务）
      race_auto_refresh: false, race_refresh_take_score_min: 0, race_refresh_use_ad: false,
      race_refresh_yuanbao_idx: 0, race_refresh_yuanbao_max: 0, race_refresh_yuanbao_limit: 0,
      race_refresh_yuanbao_keep: 0, race_refresh_stop_origin_gold_score: 0,
      race_refresh_give_up: false, race_refresh_give_up_upgrade_flower_ids: [],
      // 升级后放弃 / 删除规则
      race_upgrade_give_up: false, race_upgrade_give_up_mode: "all",
      race_upgrade_give_up_flower_ids: [], race_keep_origin_gold: false,
      race_keep_upgraded: false, race_delete_vip_shop: false, race_delete_time_start: "00:00",
    },
    cultivate: {
      video_speed: true, auto_harvest: true, target_level: 10, yuanbao_limit: 0, auto_cultivate: true,
      flower_upgrade: true, yuanbao_speedup: false, auto_share_reward: true, target_flower_ids: [],
      yuanbao_buy_material: false, yuanbao_target_flower_ids: [],
    },
    material_refining: { item_rules: itemRules(Array.from({ length: 37 }, (_, i) => 1401 + i)) },
    water_drops: {
      water_bucket_mode: "normal", free_water_threshold: 0, water_bucket_fallback: true,
      water_bucket_threshold: 0, water_bucket_fallback_time: "",
    },
    land_plant: {
      auto_plant: true, keep_water: 0, plant_mode: "restock", speed_limit: 20, unlock_land: true,
      video_speed: true, auto_harvest: true, restock_count: 1500, task_priority: true,
      quality_filter: [], use_speed_card: false, plant_blacklist: [], flower_level_max: 0,
      flower_level_min: 0, plant_group_size: 1, custom_plant_lands: 0, specific_flower_ids: [],
      custom_plant_enabled: false, custom_plant_flowers: [], speed_card_threshold: 5,
      harvest_delay_minutes: 0, free_speedup_threshold: 1,
      // 规整种植：按地块分组种同一种花；置顶花朵单独补库存数量
      grouped_plant_enabled: false, top_restock_count: 0,
    },
    activity: {
      yule: {
        open_box: true, fast_game: true, game_speed: "1倍速", show_result: true, fail_restart: true,
        stamina_collect: true, auto_progress_box: true,
      },
      weizi: [], jycall: [], qimiao: [],
      shihua: { auto_buy_gift: false, fragment_limit: 0 },
      huajian: { auto_do_task: true, auto_unlock_slot: false, max_unlock_slot: 0, task_priority: {} },
      huayang: { game_speed: "1倍速", stamina_collect: true, auto_play: true, auto_progress_box: true },
      yingxin: [], yuexiao: [],
      fengcang: { fast_game: false, show_result: false, fail_restart: false },
      huaxiang: [],
      xianghui: { auto_play: true, game_speed: "普通", auto_reward: true, stamina_collect: true, auto_progress_box: true },
      hongbaoyu: [], yaoqianshu: [],
      cyclic_vase: { auto_buy_gift: false, auto_shop_exchange: false },
      tianyuanqiqi: {
        auto_merge: true, game_speed: "1倍速", auto_reward: true, task_driven: true,
        stamina_collect: true, auto_progress_box: true, refresh_low_orders: false,
      },
      // 喵铺消消（模块 act_cabinet）
      cabinet: {
        auto_play: true, stamina_collect: true, auto_box: true, auto_progress_box: true,
        solve_mode: "fast", game_speed: "普通（1体力/步）",
      },
      // 梳丝引线（模块 act_silk_flower）
      silk_flower: {
        auto_play: true, stamina_collect: true, auto_box: true, auto_progress_box: true,
        auto_skill: true, auto_rise: false, keep_board_on_exit: true, game_speed: "普通（1体力/次）",
      },
      celebrity: [], space: [],
    },
    story_main_config: { max_unlocks_per_day: 0 },
    main_task: { auto_execute: true, task_priority: {} },
    daily_task: { auto_execute: true, task_priority: {} },
    road_grow: { claim_vip_rewards: false },
    peddler: {
      profit_strategy: "max_profit", auto_restart: false, yuanbao_reserve: 0,
    },
    bag_use: { item_rules: itemRules([954, 955, 956, 957, 958, 1383]) },
  };
}

/* ------------------------------------------------------------ 合并与哈希 */

/** 深合并：用户配置覆盖默认值，缺省字段补默认；不认识的 key 原样保留（前向兼容） */
function deepMerge(base, patch) {
  if (patch === null || patch === undefined) return base;
  if (Array.isArray(base) || typeof base !== "object") return patch;
  if (typeof patch !== "object" || Array.isArray(patch)) return patch;
  const out = { ...base };
  for (const k of Object.keys(patch)) {
    out[k] = k in base ? deepMerge(base[k], patch[k]) : patch[k];
  }
  return out;
}

/** 账号最终生效配置：默认 ← 账号 opts */
function resolveConfig(opts) {
  const base = defaultConfig();
  if (!opts) return base;
  let patch = opts;
  if (typeof opts === "string") {
    try { patch = JSON.parse(opts); } catch { return base; }
  }
  // 兼容旧版扁平 opts（intervalMs/delayMs 等引擎参数）：包进 _engine，不污染 schema
  const engineKeys = ["intervalMs", "loopIntervalMinutes", "delayMs", "stealLimit", "orderRounds", "adSpeedup", "feedPets", "strokePets", "collectTypes", "freeWaterIdx", "plantFlowerId"];
  const legacy = {};
  for (const k of engineKeys) if (patch[k] !== undefined) legacy[k] = patch[k];
  const merged = deepMerge(base, patch);
  if (Object.keys(legacy).length) merged._engine = { ...(merged._engine || {}), ...legacy };
  return merged;
}

/** config_revision：内容 sha256（排除 revision 字段自身） */
function revision(cfg) {
  const { config_revision, ...rest } = cfg || {};
  return crypto.createHash("sha256").update(JSON.stringify(rest)).digest("hex");
}

/** 导出用：补齐 revision */
function withRevision(cfg) {
  return { ...cfg, config_revision: revision(cfg) };
}

module.exports = {
  SCRIPT_MODULES,
  MODULE_NAMES,
  defaultConfig,
  deepMerge,
  resolveConfig,
  revision,
  withRevision,
};
