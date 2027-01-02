"use strict";

const assert = require("node:assert/strict");
require("./lib/modules");
const engine = require("./lib/engine");
const RealDate = Date;
const testNow = new RealDate();
testNow.setHours(18, 0, 0, 0);
global.Date = class extends RealDate {
  constructor(...args) { super(...(args.length ? args : [testNow.getTime()])); }
  static now() { return testNow.getTime(); }
};

async function run() {
  const calls = [];
  const session = {
    loginData: {
      33: { 1: {
        1: { 1: 101, 2: 20, 3: 80, 5: 0, 6: "", 9: 0, 14: 1 },
        2: { 1: 102, 2: 40, 3: 70, 5: 0, 6: "", 9: 0, 14: 1 },
        3: { 1: 103, 2: 60, 3: 50, 5: 0, 6: "", 9: 0, 14: 1 },
      }, 7: { 1: { 1: 999, 2: 1, 3: 2, 4: 0, 5: {}, 6: 1000, 14: Date.now() } } },
      35: { 0: { 1: { 0: 1, 1: "wx_1002", 2: { 7: { 0: 1 } } } } },
      24: { 1: { 0: 10000000000001, 1: "Alice Peach", 2: 10 },
        2: { 0: 10000000000002, 1: "Bob Garden", 2: 10 },
        3: { 0: 10000000000003, 1: "Carol Flower", 2: 10 } },
      104: { 0: {
        1: { 1: 1, 2: 0, 3: 0 },
        2: { 1: 2, 2: 0, 3: 0 },
      } },
      7: { 0: { 32: { 23001: 4, 23002: 4, 23003: 4, 300101: 17 } } },
    },
    async send(op, body) {
      calls.push({ op, body });
      if (op === "miniGame.enterMiniGame") return { copyId: 8 };
      if (op === "flowerMarket.getFriendList") return { 110: { 0: [
        { 0: 10000000000001 }, { 0: 10000000000002 }, { 0: 10000000000003 },
      ] } };
      if (op === "flowerArt.makeFlowerArt") return { 106: {} };
      if (op === "flowerRack.sell") return { 104: {} };
      return {};
    },
  };
  const logs = [];
  const ctx = { session, log: (s) => logs.push(s), signal: new AbortController().signal, opts: { delayMs: 300 }, cfg: {} };

  await engine.getModule("zooFull").run({ ...ctx, cfg: { zoo: {
    auto_feed: false, auto_stroke: false, auto_handle_event: false, auto_recall: false,
    auto_buy_food: false, auto_buy_food_on_demand: false,
  } } });
  assert(logs.some((s) => s.includes("宠物 3 只")), "喵屋应读取schema明确的33.1直接宠物表，不能把33.7小游戏记录当宠物");

  calls.length = 0;
  const zooSession = { loginData: {
    7: { 0: { 41: 20, 32: { 1002: 10000 } } },
    20: { 0: { 9: { 3: Date.now(), 12: { 90001: 30 } } } },
    33: { 0: { 3: [1, 2, 3, 4, 5, 6, 7], 9: [1001], 13: [1] },
      1: {
        1: { 1: 1, 2: 85, 3: 106, 4: Array(16).fill(1501), 5: 8 },
        2: { 1: 2, 2: 20, 3: 50, 4: [1501], 5: 2, 12: Date.now() + 60000 },
        3: { 1: 3, 2: 20, 3: 50, 4: [1501], 5: 7 },
        4: { 1: 4, 2: 20, 3: 50, 4: [], 5: 2 },
        5: { 1: 5, 2: 20, 3: 50, 4: [1501], 5: 10, 14: Date.now() - 1000 },
        6: { 1: 6, 2: 20, 3: 50, 4: [], 5: 5, 14: Date.now() - 1000 },
        7: { 1: 7, 2: 20, 3: 50, 4: [], 5: 6 },
      },
      2: {
        pending: { 1: 5, 2: 12, 5: 3012, 7: 0, 11: { 3: { 1: 3 } }, 13: Date.now() },
        expired: { 1: 5, 2: 13, 5: 3013, 7: 0, 11: { 3: { 1: 3 } }, 13: Date.now() - 721 * 60000 },
        returned: { 1: 7, 2: 14, 5: 5001, 7: 0, 11: { 5: true } },
      },
      4: { 1: { 1: 1 }, 2: { 1: 2 }, 3: { 1: 3 } },
    },
  }, async send(op, body) { calls.push({ op, body }); return {}; } };
  await engine.getModule("zooFull").run({ ...ctx, session: zooSession, cfg: { zoo: {
    auto_feed: true, auto_stroke: true, auto_handle_event: true, auto_recall: true,
    auto_buy_food: true, auto_buy_food_on_demand: true,
  } } });
  assert.deepEqual(calls.find((c) => c.op === "zoo.refreshPetStatus")?.body, { petIdList: [5] }, "状态刷新必须带到期且未走失的真实petIdList");
  assert.deepEqual(calls.find((c) => c.op === "zoo.feedPets")?.body, { petIdList: [2, 5] }, "只喂可进食、有猫粮且未饱的猫，不能饿猫列表为空就喂全体");
  assert.deepEqual(calls.filter((c) => c.op === "zoo.strokePet").map((c) => c.body.petId), [4, 5], "满心情、外出与撸猫冷却中的宠物不得盲发");
  assert.deepEqual(calls.find((c) => c.op === "zoo.handleEvent")?.body, { petId: 5, tableId: 12, agree: 1, isShareVideo: 0 }, "事件必须使用真实日志idx作tableId且跳过到期事件");
  assert.deepEqual(calls.find((c) => c.op === "zoo.findPet")?.body, { petId: 6, isShareVideo: 0 }, "普通走失宠物应使用findPet");
  assert.deepEqual(calls.filter((c) => c.op === "zoo.findPetByUsrBack").map((c) => c.body.petId), [7], "回归寻回只发给有回归日志且走失的宠物");
  assert.deepEqual(calls.find((c) => c.op === "zoo.recvSouvenirRwd")?.body, { idxList: [2, 3] }, "纪念品奖励只发真实已达且未领取的idxList");
  assert(!calls.some((c) => c.op === "zoo.getGuideEventRwd" || c.op === "zoo.addFoodstuff" || c.op === "shop.buy"), "已过引导、没背包粮且当日购买满额时不得发缺参或重复请求");

  calls.length = 0;
  const buyZoo = { loginData: {
    7: { 0: { 32: { 1002: 10000 } } },
    20: { 0: { 9: { 3: Date.now(), 12: { 90001: 20 } } } },
    33: { 0: { 9: [1001] }, 1: { 1: { 1: 1, 2: 85, 3: 106, 4: Array(28).fill(1501), 5: 8 } } },
  }, async send(op, body) {
    calls.push({ op, body });
    if (op === "shop.buy") {
      this.loginData[7][0][32][1501] = body.count;
      this.loginData[20][0][9][12][90001] += body.count;
    }
    if (op === "zoo.addFoodstuff") {
      this.loginData[33][1][1][4].push(...body.foodstuffIds);
      this.loginData[7][0][32][1501] -= body.foodstuffIds.length;
    }
    return {};
  } };
  const buyZooCfg = { zoo: { auto_feed: true, auto_stroke: false, auto_handle_event: false,
    auto_recall: false, auto_buy_food: true, auto_buy_food_on_demand: true } };
  await engine.getModule("zooFull").run({ ...ctx, session: buyZoo, cfg: buyZooCfg });
  assert.deepEqual(calls.find((c) => c.op === "shop.buy")?.body, { tempId: 9, itemId: 90001, count: 2 }, "自动买粮走真实商店9商品90001，按需只买猫盆空位且遵守日限");
  assert.deepEqual(calls.find((c) => c.op === "zoo.addFoodstuff")?.body, { petId: 1, foodstuffIds: [1501, 1501] }, "补粮必须传宠物与背包里的真实foodstuffIds");
  calls.length = 0;
  await engine.getModule("zooFull").run({ ...ctx, session: buyZoo, cfg: buyZooCfg });
  assert.deepEqual(calls.map((c) => c.op), ["zoo.enterZoo"], "满盆满心情的常规轮次不再重复喂食/买粮/领奖");

  calls.length = 0;
  await engine.getModule("actYule").run(ctx);
  const enter = calls.find((c) => c.op === "miniGame.enterMiniGame");
  assert.equal(enter?.body?.type, "wx_1002", "鱼乐小游戏 type 应保留客户端字符串");
  assert(calls.some((c) => c.op === "miniGame.startMiniGame" && c.body.copyId === 8));
  assert(calls.some((c) => c.op === "miniGame.endMiniGame" && c.body.copyId === 8));

  calls.length = 0;
  await engine.getModule("guildLand").run({ ...ctx, cfg: { guild: {
    land_harvest: false, land_plant: false, land_auto_unlock: false, land_auto_upgrade: false,
  } } });
  assert(calls.some((c) => c.op === "fml.enter"), "公会土地必须走真实公会入口 fml.enter");
  assert(!calls.some((c) => c.op === "fmlLand.enter"), "不得调用不存在的 fmlLand.enter");

  calls.length = 0;
  session.loginData[25] = { 102: { 1: {
    1: { 0: 0, 1: 23001, 3: 4 },
    2: { 0: 1, 1: 23002, 3: 9 },
    3: { 0: 2, 1: 0, 3: 0 },
  } }, 120: [{ 1: 99 }] };
  await engine.getModule("guildLand").run({ ...ctx, cfg: { guild: {
    land_harvest: true, land_plant: true, land_plant_flower_id: 23003,
    land_auto_unlock: false, land_auto_upgrade: false,
    race_land_harvest_mode: "include", race_land_harvest_include_ids: [23002],
  } } });
  assert(!calls.some((c) => c.op === "fmlLand.harvestAll"), "筛选收获不能先一键收完所有花");
  assert.deepEqual(calls.find((c) => c.op === "fmlLand.harvest")?.body, { landIds: [2] });
  assert.deepEqual(calls.find((c) => c.op === "fmlLand.plant")?.body, { landIds: [3], flwId: 23003 });

  calls.length = 0;
  await engine.getModule("flowerMarketFull").run({ ...ctx, cfg: { flower_market: {
    friend_shop: true, shop_target_friend_names: ["ali"], shop_exclude_friend_names: [],
    buy_put_max_count: 10, shop_continuous_duration: 0,
  } } });
  const shops = calls.filter((c) => c.op === "flowerMarket.getFriend").map((c) => c.body.frdUid);
  assert.deepEqual(shops, [10000000000001], "花市昵称筛选应匹配登录态姓名且允许部分匹配");

  calls.length = 0;
  await engine.getModule("flowerArt").run({ ...ctx, cfg: { flower_art: {
    auto_put: true, auto_make: false, put_count: 12, sort_strategy: "stock", specified_arts: [3001],
  } } });
  const sale = calls.find((c) => c.op === "flowerRack.sell");
  assert.deepEqual(sale?.body, { rackId: 1, iid: 300101, num: 12 }, "花艺应以花架销售接口从库存上架");
  assert.deepEqual(calls.filter((c) => c.op === "flowerRack.sell").map((c) => c.body.num), [12, 5], "put_count是每架数量，库存可继续上下一空架");
  assert(!calls.some((c) => c.op === "collectRwd.recvArtCreateRwd"), "不能把制作奖励接口冒充上架");

  calls.length = 0;
  session.loginData["7"]["0"]["32"]["300101"] = 0;
  await engine.getModule("flowerArt").run({ ...ctx, cfg: { flower_art: {
    auto_put: true, auto_make: true, put_count: 1, sort_strategy: "stock", specified_arts: [300101],
  } } });
  assert(calls.some((c) => c.op === "flowerArt.makeFlowerArt" && c.body.vaseId === 3001
    && c.body.flowersIds.join(",") === "23001,23002,23003"), "自动制作应由配方表生成正确 vaseId 和材料");
  assert(calls.some((c) => c.op === "flowerRack.sell" && c.body.iid === 300101), "制作后应可上架新花艺");

  calls.length = 0;
  const updateSession = { loginData: {
    104: { 0: { 1: { 1: 1, 2: 0, 3: 0 }, 2: { 1: 2, 2: 0, 3: 0 } } },
    7: { 0: { 32: { 23001: 2, 23002: 2, 23003: 2, 300101: 0, 300201: 99 } } },
  }, async send(op, body) {
    calls.push({ op, body });
    if (op === "flowerArt.makeFlowerArt") {
      this.loginData[7][0][32][300101] += body.num;
      return { 7: {} };
    }
    if (op === "flowerRack.sell") {
      assert(body.num <= this.loginData[7][0][32][body.iid], "服务端合并后的制作库存不能再双计");
      this.loginData[7][0][32][body.iid] -= body.num;
      return { 104: {} };
    }
    return {};
  } };
  await engine.getModule("flowerArt").run({ ...ctx, session: updateSession, cfg: { flower_art: {
    auto_put: true, auto_make: true, put_count: 12, specified_arts: [300101],
  } } });
  assert.deepEqual(calls.filter((c) => c.op === "flowerRack.sell").map((c) => [c.body.iid, c.body.num]), [[300101, 2]], "指定花艺应同时过滤上架库存且不双计制作增量");

  calls.length = 0;
  const waterSession = { loginData: {
    114: { 0: 12345, 1: 99 }, 117: { 0: 12345, 1: [0], 2: Date.now() },
    7: { 0: { 32: { 7: 5 }, 2: { 3: 99999 } } },
  }, async send(op, body) {
    calls.push({ op, body });
    if (op === "waterwheel.recv") throw new Error("今日已达到领取上限");
    return op === "freeWater.recv" ? { 117: {} } : {};
  } };
  await engine.getModule("waterDropsFull").run({ ...ctx, session: waterSession, cfg: { water_drops: {
    water_bucket_mode: "threshold", water_bucket_threshold: 10,
    water_bucket_fallback_time: "", free_water_threshold: 10,
  } } });
  assert(calls.some((c) => c.op === "waterwheel.recv"), "水桶阈值应比较bag[7]的水滴，而非已领取次数");
  assert.deepEqual(calls.filter((c) => c.op === "freeWater.recv").map((c) => c.body.idx), [1], "桶已满不影响限时水滴，且只请求未领的0起始档位");
  calls.length = 0;
  waterSession.loginData[7][0][32][7] = 20;
  await engine.getModule("waterDropsFull").run({ ...ctx, session: waterSession, cfg: { script_modules: {
    water_bucket: false, free_water: true,
  }, water_drops: { free_water_threshold: 10 } } });
  assert(!calls.some((c) => c.op === "freeWater.recv"), "免费水滴阈值应比较真实bag[7]");

  calls.length = 0;
  const courtSession = { loginData: {
    108: { 0: { 1: 23001, 2: 5, 3: 0 } },
    7: { 4: { 106: { 2: 1, 4: Date.now() } } },
  }, async send(op, body) { calls.push({ op, body }); return {}; } };
  await engine.getModule("courtOrder").run({ ...ctx, session: courtSession, cfg: { court_order: {
    auto_complete: false,
  } } });
  assert.equal(calls.length, 0, "宫廷自动完成关闭时不得交单/刷新");
  const excludedQuality = require("./lib/flowers").quality(23001);
  await engine.getModule("courtOrder").run({ ...ctx, session: courtSession, cfg: { court_order: {
    quality_filter: [excludedQuality], free_refresh_on_filtered: true,
  } } });
  assert(!calls.some((c) => c.op === "orderPalace.finishOrder"), "宫廷品质列表是排除列表");
  assert(!calls.some((c) => c.op === "orderPalace.refreshOrder"), "免费刷新已用完时不得再发付费刷新");
  courtSession.loginData[7][4][106][2] = 0;
  await engine.getModule("courtOrder").run({ ...ctx, session: courtSession, cfg: { court_order: {
    quality_filter: [excludedQuality], free_refresh_on_filtered: true,
  } } });
  assert(calls.some((c) => c.op === "orderPalace.refreshOrder"), "仍有当天第1次免费刷新时允许更换排除品质订单");

  calls.length = 0;
  const artSession = { loginData: {
    7: { 0: { 34: 10, 44: 20000, 32: { 300101: 1, 300102: 1 } } },
    104: { 0: { 1: { 1: 1, 2: 0, 3: 0 }, 2: { 1: 2, 2: 300101, 3: 1 } } },
    106: { 0: { 2: [300101, 300102] } },
    103: { 0: { 13: { 1: 13, 2: 0, 3: 10, 4: [], 7: [300101] } } },
  }, async send(op, body) {
    calls.push({ op, body });
    if (op === "collectRwd.recvArtCreateRwd") this.loginData[103][0][13][7].push(body.flowerArtId);
    if (op === "collectRwd.recv") this.loginData[103][0][13][4] = [130001];
    return op === "flowerRack.recvAll" ? {} : { changed: true };
  } };
  await engine.getModule("flowerArt").run({ ...ctx, session: artSession, cfg: { flower_art: {
    auto_put: true, auto_make: false, put_count: 1, sort_strategy: "price", flower_art_exp: true, album_reward: true,
  } } });
  assert.equal(calls.find((c) => c.op === "flowerRack.sell")?.body.iid, 300102, "售价优先应按真实配置143>131排序，不按ID升序");
  assert.deepEqual(calls.filter((c) => c.op === "collectRwd.recvArtCreateRwd").map((c) => c.body.flowerArtId), [300102], "花艺经验仅领取已制作且未领的真实配方");
  assert(calls.some((c) => c.op === "collectRwd.recv" && c.body.type === 13), "已达真实图鉴阈值时领取type13图鉴奖励");

  calls.length = 0;
  artSession.loginData[104][0][1] = { 1: 1, 2: 300101, 3: 1 };
  artSession.send = async function(op, body) { calls.push({ op, body }); return {}; };
  await engine.getModule("flowerArt").run({ ...ctx, session: artSession, cfg: { flower_art: { auto_unlock_rack: true } } });
  assert.deepEqual(calls.find((c) => c.op === "flowerRack.unlockStand")?.body, { standId: 2 }, "rack1/2属于stand1，下组应解锁stand2而非rack3");
  calls.length = 0;
  for (let i = 1; i <= 6; i++) artSession.loginData[104][0][i] = { 1: i, 2: 300101, 3: 1 };
  await engine.getModule("flowerArt").run({ ...ctx, session: artSession, cfg: { flower_art: { auto_unlock_rack: true } } });
  assert(!calls.some((c) => c.op === "flowerRack.unlockStand"), "真实三组花架已全开时不得构造stand7");

  calls.length = 0;
  const hireSession = { loginData: {
    7: { 0: { 0: 10000000001, 32: { 1003: 3 } } },
    24: { 1: [{ 0: 10000000001, 1: 10000000002 }, { 0: 10000000003, 1: 10000000001 }] },
    115: { 0: { 1: { 1: 1, 2: 0 }, 2: { 1: 2, 2: 0 }, 3: { 1: 3, 2: 0 } }, 1: { 5: { 10000000005: Date.now() } } },
  }, async send(op, body) {
    calls.push({ op, body });
    if (op === "pearl.getRecommendList") return { 115: { 6: [10000000004] } };
    if (op === "pearl.getHireStateByUids") return { 115: { 5: {} } };
    if (op === "oppt.getDetailOppts") return { 28: { 5: [
      { 0: 10000000002, 4: 50 }, { 0: 10000000003, 4: 20 },
      { 0: 10000000004, 4: 18 }, { 0: 10000000005, 4: 15 },
    ] } };
    if (op === "pearlPlace.hire") return { 115: {} };
    return {};
  } };
  await engine.getModule("pearl").run({ ...ctx, session: hireSession, cfg: { pearl: {
    enable_free_pearl: false, enable_hire: true, enable_auto_draw: false,
    hire_source: ["friend", "enemy", "recommend"], hire_level_min: 10, hire_level_max: 25, hire_reserve_count: 1,
  } } });
  assert.deepEqual(calls.filter((c) => c.op === "pearlPlace.hire").map((c) => c.body.dstUid), [10000000003, 10000000005], "按好友→冤家→推荐排序、过滤等级，3张雇佣书保留1张应雇2人");

  async function buyHireBooks(overrides = {}, state = {}) {
    calls.length = 0;
    const bookSession = { loginData: {
      7: { 0: { 0: 10000000001, 41: state.yuanbao ?? 300, 32: { 1003: state.books ?? 0 } } },
      21: { 5: { 1: state.card || {} } },
      115: { 0: { 1: { 1: 1, 2: 0 } } },
    }, async send(op, body) {
      calls.push({ op, body });
      if (op === "pearl.getRecommendList") return { 115: { 6: state.noCandidates ? [] : [10000000002] } };
      if (op === "pearl.getHireStateByUids") return { 115: { 5: {} } };
      if (op === "shop.buy") {
        if (state.controlError) throw Object.assign(new Error("test rate limit"), { code: "GS_RATE_LIMIT" });
        if (state.rejectItem === body.itemId) throw new Error("该商品不可购买");
        bookSession.loginData[7][0][32][1003] += { 3001: 5, 3002: 20, 3003: 50 }[body.itemId];
      }
      return {};
    } };
    await engine.getModule("pearl").run({ ...ctx, session: bookSession, cfg: { pearl: {
      enable_free_pearl: false, enable_hire: true, enable_auto_draw: false,
      enable_auto_buy_ticket: true, hire_source: ["recommend"], hire_book_tier: "large",
      buy_ticket_yuanbao_limit: 80, ...overrides,
    } } });
    return calls.filter((c) => c.op === "shop.buy").map((c) => c.body);
  }
  assert.deepEqual(await buyHireBooks(), [{ tempId: 4, itemId: 3002, count: 1 }], "大包雇佣书应按客户端购买shop4/3002，一次空成功包不应继续降档购买");
  assert.equal(calls.filter((c) => c.op === "shop.enter").length, 1, "购买前只进入一次珍珠商店");
  assert(!calls.some((c) => c.op.startsWith("shopCultivate.")), "雇佣书不得从培养商店购买");
  for (const tier of [0, 1, 2, "0", "1", "2"]) {
    assert.deepEqual(await buyHireBooks({ hire_book_tier: tier, buy_ticket_yuanbao_limit: 160 }, { card: { 2: 1 } }), [
      { tempId: 4, itemId: 3001 + Number(tier), count: 1 },
    ], `数字或数字字符串档位${JSON.stringify(tier)}应按小/大/VIP顺序购买`);
  }
  assert.deepEqual(await buyHireBooks({ hire_book_tier: "vip", buy_ticket_yuanbao_limit: 160 }), [{ tempId: 4, itemId: 3002, count: 1 }], "没有有效月卡时VIP档应回退可买的大包");
  assert.deepEqual(await buyHireBooks({ hire_book_tier: "vip", buy_ticket_yuanbao_limit: 160 }, { card: { 5: Date.now() + 60000 } }), [{ tempId: 4, itemId: 3003, count: 1 }], "未到期月卡允许购买真实VIP档3003");
  assert.deepEqual(await buyHireBooks({ hire_book_tier: "vip", buy_ticket_yuanbao_limit: 160 }, { card: { 2: 1 }, rejectItem: 3003 }), [
    { tempId: 4, itemId: 3003, count: 1 }, { tempId: 4, itemId: 3002, count: 1 },
  ], "客户端认可的主卡状态允许VIP档，业务拒绝后按价格降档");
  assert.equal(calls.filter((c) => c.op === "shop.enter").length, 1, "降档时复用已进入的珍珠商店");
  assert.deepEqual(await buyHireBooks({ hire_book_tier: "small", buy_ticket_yuanbao_limit: 24 }), [], "预算不足最小25元宝档时不购买");
  assert.deepEqual(await buyHireBooks({}, { yuanbao: 24 }), [], "实际元宝不足最小档时不购买");
  assert.deepEqual(await buyHireBooks({}, { books: 1 }), [], "现有雇佣书足够本轮候选人时不购买");
  assert.deepEqual(await buyHireBooks({}, { noCandidates: true }), [], "没有可雇候选人时不购买");
  await assert.rejects(buyHireBooks({}, { controlError: true }), (e) => e.code === "GS_RATE_LIMIT");
  assert.equal(calls.filter((c) => c.op === "shop.buy").length, 1, "退避控制错误必须中断，不能继续试低档");

  calls.length = 0;
  await engine.getModule("pearl").run({ ...ctx, session: { loginData: {}, async send(op, body) {
    calls.push({ op, body }); return { 115: {} };
  } }, cfg: { pearl: { enable_free_pearl: false, enable_hire: false, enable_auto_draw: true, hire_ticket_limit: 9 } } });
  assert.deepEqual(calls.filter((c) => c.op === "pearl.draw").map((c) => c.body), [{ count: 1 }], "每日雇佣券上限不是采摘次数，不得因此采摘9次");

  for (const code of ["GS_RATE_LIMIT", "GATEWAY_ABORTED", "ABORTED", "GS_SESSION_EXPIRED"]) {
    const blocked = { loginData: { 101: { 0: { 23001: { 1: 23001, 2: 1, 3: 0, 4: 1 } } } }, async send(op) {
      if (op === "cultivate.recv") throw Object.assign(new Error(`test ${code}`), { code });
      return {};
    } };
    await assert.rejects(engine.getModule("cultivate").run({ ...ctx, session: blocked }), (e) => e.code === code);
    await assert.rejects(engine.getModule("waterDropsFull").run({ ...ctx, session: {
      loginData: {}, async send(op) {
        if (op === "freeWater.recv") throw Object.assign(new Error(`test ${code}`), { code });
        return {};
      },
    }, cfg: { script_modules: { water_bucket: false, free_water: true } } }), (e) => e.code === code);
  }
  // --- 2026-12-26 在线探针补全回归 ---
  const mk = (loginData, handler) => ({ loginData, async send(op, body) {
    calls.push({ op, body });
    return handler ? handler(op, body, this) : { 1: {} };
  } });
  // 居民视频订单 share5 + 普通单 finishOrder
  calls.length = 0;
  await engine.getModule("residentOrders").run({ ...ctx, session: mk({
    105: { 0: { 1: { 1: { 0: 8, 3: 1 }, 2: { 0: 1, 2: [[23001, 5]], 3: 0 } } } },
    31: { 0: {} },
  }), cfg: { resident_orders: {} } });
  assert(calls.some((c) => c.op === "usr.share" && c.body.shareId === 5 && c.body.ext.id === 1), "视频居民单应走 share5{id:boxId}");
  assert(calls.some((c) => c.op === "orderFlower.finishOrder" && c.body.boxId === 2), "普通居民单应 finishOrder");
  // 花市批量上架 putFlowerBatch
  calls.length = 0;
  await engine.getModule("flowerMarketFull").run({ ...ctx, account: { id: 99 }, session: mk({
    127: { 1: { 1: { 1: {}, 2: {}, 3: {} } } },
    7: { 0: { 32: { 23001: 100 } } },
    101: { 0: { 23001: { 1: 23001, 4: 2 } } },
  }), cfg: { flower_market: { auto_put: true, put_count: 25, price_strategy: "medium", only_cultivated: false } } });
  const put = calls.find((c) => c.op === "flowerMarket.putFlowerBatch");
  assert(put && put.body.shelfIds.length === 3 && put.body.count === 25 && put.body.password === "", "花市应 putFlowerBatch 批量上架空密码");
  assert(!calls.some((c) => c.op === "flowerMarket.putFlower"), "不得再发不存在的 putFlower");
  // 顾客不可交付单拒绝+生成
  calls.length = 0;
  await engine.getModule("customerOrders").run({ ...ctx, session: mk({
    109: { 0: { 1: { 6: { 1: 302525, 2: 2 } } } },
    7: { 0: { 32: {} } },
  }, (op) => op === "orderCustomer.genOrder" ? { 109: { 0: { 1: { 7: { 1: 300101, 2: 1 } } } } } : { 1: {} }),
    cfg: { customer_orders: { auto_reject: true, cultivable_only: true } } });
  assert(calls.some((c) => c.op === "orderCustomer.rejectOrder" && c.body.npcId === 6), "不可交付顾客单应拒绝解卡");
  assert(calls.some((c) => c.op === "orderCustomer.genOrder"), "拒绝后应生成新单");
  // 公会竞赛接可接任务、不付费升级
  calls.length = 0;
  await engine.getModule("guildRace").run({ ...ctx, session: mk({
    7: { 0: { 0: 10000000000009 } },
    25: { 114: [
      { 0: 111, 1: 1, 4: 4023, 6: [], 7: 60, 8: 32, 10: 24, 12: 10000000000001 },
      { 0: 222, 1: 2, 4: 4010, 6: [23001], 7: 280, 8: 0, 10: 23, 12: 0 },
      { 0: 333, 1: 3, 4: 4012, 6: [23002], 7: 300, 8: 0, 10: 28, 12: 0 },
    ] },
  }), cfg: { guild: { race_auto_take: true, race_auto_upgrade: true, race_avoid_in_progress: true } } });
  assert(calls.some((c) => c.op === "fmlRace.takeTask" && c.body.taskMsId === 333), "竞赛应接分数最高的可接任务");
  assert(!calls.some((c) => c.op === "fmlRace.upgradeTask"), "竞赛升级花元宝不得自动发");
  // 公会分享按成员槽位收取
  calls.length = 0;
  await engine.getModule("guildShare").run({ ...ctx, account: { id: 99 }, session: mk({
    7: { 0: { 0: 10000000000009, 32: {} } },
    25: { 107: { 1: { 1: { 0: 23001, 1: 180, 2: 0, 3: Date.now() } }, 2: 0 },
      108: [{ 0: 10000000000001, 1: { 1: { 0: 23002, 1: 180, 2: 45 }, 2: { 0: 23003, 1: 180, 2: 180 } } }] },
    101: { 0: {} },
  }), cfg: { guild: { share_auto: false, share_take: true } } });
  const takes = calls.filter((c) => c.op === "fmlFlowerShare.take");
  assert(takes.length === 1 && takes[0].body.slotId === 1, "公会分享只收未满的成员槽位");
  // 挚友不解锁付费槽
  calls.length = 0;
  await engine.getModule("bestie").run({ ...ctx, session: mk({
    139: { 0: { 1: 1, 4: 0 }, 1: [], 2: [{ 0: 10000000000001 }] },
  }) });
  assert(calls.some((c) => c.op === "bestie.handleApply"), "挚友有空槽应同意申请");
  assert(!calls.some((c) => c.op === "bestie.unlockSlot"), "挚友 unlockSlot 付费不得自动发");

  // --- 2026-12-27 数据分析修复回归 ---
  // 顾客旧单 dataErr：完成失败后不再补发拒绝，下一轮不再重试同一单
  calls.length = 0;
  const custSession = mk({
    109: { 0: { 1: { 3: { 1: 300101, 2: 1 } } } },
    7: { 0: { 32: { 300101: 5 } } },
  }, (op) => {
    if (op === "orderCustomer.finishOrder") throw new Error("数据有误（code=$dataErr args=[]）");
    return { 1: {} };
  });
  await engine.getModule("customerOrders").run({ ...ctx, session: custSession, cfg: { customer_orders: { auto_reject: true, cultivable_only: true } } });
  assert(calls.filter((c) => c.op === "orderCustomer.finishOrder").length === 1, "顾客旧单应尝试完成一次");
  assert(!calls.some((c) => c.op === "orderCustomer.rejectOrder"), "dataErr 后不得再补发拒绝（只会再回 dataErr）");
  calls.length = 0;
  await engine.getModule("customerOrders").run({ ...ctx, session: custSession, cfg: { customer_orders: { auto_reject: true, cultivable_only: true } } });
  assert(!calls.some((c) => c.op === "orderCustomer.finishOrder" || c.op === "orderCustomer.rejectOrder"), "已标记的旧单下一轮不得重试完成/拒绝");
  // salary 571 当日只探一次
  calls.length = 0;
  const salarySession = mk({}, () => { throw new Error("服务器拒绝请求（code=571 args=[]）"); });
  await engine.getModule("salary").run({ ...ctx, account: { id: 987001 }, session: salarySession });
  await engine.getModule("salary").run({ ...ctx, account: { id: 987001 }, session: salarySession });
  assert(calls.filter((c) => c.op === "usr.getSalary").length === 1, "salary 回 571 后当日不得每轮重发");
  // 花艺坏花瓶缓存：第一轮失败的花瓶第二轮直接跳过
  calls.length = 0;
  const vaseSession = mk({
    104: { 0: { 1: { 1: 1, 2: 0, 3: 0 } } },
    7: { 0: { 32: Object.fromEntries(Array.from({ length: 80 }, (_, i) => [23001 + i, 50])) } },
  }, (op) => {
    if (op === "flowerArt.makeFlowerArt") throw new Error("尚未获得花瓶（code=flowerArt_tips1 args=[]）");
    return { 1: {} };
  });
  const vaseCfg = { flower_art: { auto_put: true, auto_make: true, put_count: 12 } };
  await engine.getModule("flowerArt").run({ ...ctx, account: { id: 987002 }, session: vaseSession, cfg: vaseCfg });
  const firstVases = new Set(calls.filter((c) => c.op === "flowerArt.makeFlowerArt").map((c) => c.body.vaseId));
  assert(firstVases.size > 0, "花艺应尝试制作");
  calls.length = 0;
  await engine.getModule("flowerArt").run({ ...ctx, account: { id: 987002 }, session: vaseSession, cfg: vaseCfg });
  assert(!calls.some((c) => c.op === "flowerArt.makeFlowerArt" && firstVases.has(c.body.vaseId)), "坏花瓶缓存后第二轮不得重试同一花瓶");

  // --- 2026-12-29 残留 dataErr 修复回归（randomEvent / 花笺） ---
  // randomEvent：成功后同签名下一轮不再重探（loginData 残留旧行），
  // 同 eventId 换 posIdx 是新事件、照常处理
  calls.length = 0;
  const reSession = mk({ 129: { 0: { 1: { 6004: { 0: 6004, 1: 2, 2: 11 } } } } },
    (op) => (op === "randomEvent.enter" ? {} : { 1: {} }));
  await engine.getModule("randomEvent").run({ ...ctx, account: { id: 987003 }, session: reSession });
  await engine.getModule("randomEvent").run({ ...ctx, account: { id: 987003 }, session: reSession });
  assert(calls.filter((c) => c.op === "randomEvent.doAffair").length === 1, "randomEvent 成功后同签名不得每轮重探");
  reSession.loginData[129][0][1][6004][1] = 3;
  await engine.getModule("randomEvent").run({ ...ctx, account: { id: 987003 }, session: reSession });
  assert(calls.filter((c) => c.op === "randomEvent.doAffair").length === 2, "randomEvent 同号换位置是新事件应处理");
  // 花笺无任务记录：回退猜 1/2/3 号 dataErr 后当日只探一轮，且不补发直领
  calls.length = 0;
  const hjAct = (bid, rcds) => ({ 23: {
    0: { [bid]: { 1: 8801, 5: 0, 7: Date.now() + 86400000 } },
    1: { 8801: { 1: "花笺集芳", 2: "" } },
    ...(rcds ? { 3: rcds } : {}),
  } });
  const hjGuessSession = mk(hjAct(777001), (op) => {
    if (op.startsWith("actCyclicNote.")) throw new Error("数据有误（code=$dataErr args=[]）");
    return {};
  });
  await engine.getModule("actHuajian").run({ ...ctx, account: { id: 987004 }, session: hjGuessSession, cfg: {} });
  await engine.getModule("actHuajian").run({ ...ctx, account: { id: 987004 }, session: hjGuessSession, cfg: {} });
  assert(calls.filter((c) => c.op === "actCyclicNote.recvTaskRwd").length === 3, "花笺猜测号 dataErr 后当日不得每轮重探");
  assert(!calls.some((c) => c.op === "actCyclicNote.directRecvTaskRwd"), "花笺 recv 回 dataErr 后不得补发直领");
  // 花笺真实任务号：dataErr 标记期内不重探；code=259 照旧走直领且不标记
  calls.length = 0;
  const hjRealSession = mk(hjAct(777002, { "777002|1": { 3: { 2003: 1, 2005: 1 }, 5: {} } }), (op, body) => {
    if (op === "actCyclicNote.recvTaskRwd" && body.taskId === 2003) throw new Error("数据有误（code=$dataErr args=[]）");
    if (op === "actCyclicNote.recvTaskRwd") throw new Error("服务器拒绝请求（code=259 args=[]）");
    if (op === "actCyclicNote.directRecvTaskRwd") return { 1: {} };
    return {};
  });
  await engine.getModule("actHuajian").run({ ...ctx, account: { id: 987005 }, session: hjRealSession, cfg: {} });
  await engine.getModule("actHuajian").run({ ...ctx, account: { id: 987005 }, session: hjRealSession, cfg: {} });
  assert(calls.filter((c) => c.op === "actCyclicNote.recvTaskRwd" && c.body.taskId === 2003).length === 1, "花笺真实任务 dataErr 后标记期内不得重探");
  assert(!calls.some((c) => c.op === "actCyclicNote.directRecvTaskRwd" && c.body.taskId === 2003), "花笺真实任务 dataErr 后不得补发直领");
  assert(calls.filter((c) => c.op === "actCyclicNote.directRecvTaskRwd" && c.body.taskId === 2005).length === 2, "花笺 code=259 应每轮照旧走直领（不标记）");


  // 活动免费礼包/商店到期收尾（2027-01-02 审计补齐）
  const { freeActGifts, planActShopExchange } = require("./lib/modules3");
  assert.deepEqual(freeActGifts({ tpl: { gift: [
    { 0: 1, 2: 0, 6: 1, 7: "1,30" },        // 免费邀请函式
    { 0: 2, 2: 160, 7: "1107,20" },          // 元宝礼包不碰
    { 0: 3, 3: 202, 7: "1,60" },             // 充值礼包不碰
    { 0: 4, 2: 0, 6: 1, 7: "1,10" },         // 已领满
  ] }, giftRcd: { 4: [1, 1, 0] } }), [1], "只领价格0未领满的免费礼包");
  const shopAct = { ems: Date.now() + 86400000, bag: { 1107: 137 }, tpl: { shops: [{ 5: [
    [1, "1001,6", "1107,3"], [2, "7,6", "1107,3"], [3, "1002,6", "1107,3"], [4, "11,2000", "1107,1"],
    [5, "21772,1", "1107,25", 1], // 限购种子行不碰
    [6, "1,300", "1,50"],         // 通用货币行不碰
  ] }] } };
  const plan = planActShopExchange(shopAct);
  assert.equal(plan.length, 1, "每种活动货币只计划一行");
  assert.equal(plan[0].shopItemId, 1, "优先换加速卡行");
  assert.equal(plan[0].count, 45, "137/3 向下取整一次换完");
  assert.deepEqual(planActShopExchange({ ...shopAct, ems: Date.now() + 10 * 86400000 }), [], "到期窗口外不提前花活动币");
  assert.deepEqual(planActShopExchange({ ...shopAct, bag: {} }), [], "无活动币余额不兑换");

  process.stdout.write("PASS: real zoo schema, miniGame type, guild land schema/filter, market names, flower art inventory, water schemas/thresholds, court guards, pearl hire shop/tier guards, control errors\n");
}

run().catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => { global.Date = RealDate; });
