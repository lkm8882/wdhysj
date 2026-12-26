"use strict";

/**
 * Replacement game runtime. This module deliberately shares the existing
 * gateway and module registry so it can be reviewed alongside engine.js
 * before the scheduler is switched over.
 *
 * Public API and module/config conventions stay compatible with engine.js.
 */

const legacy = require("./engine");
require("./modules"); // populate the shared registry when this file is used directly

const { createGateway } = require("./gateway-v2");

const SDK = legacy.SDK;
const DEFAULT_OPTS = legacy.DEFAULT_OPTS;
const EngineError = legacy.EngineError;
const MAX_ROUND_MS = 20 * 60 * 1000;
const RATE_LIMIT_MAX_WAIT = 65 * 60 * 1000;
const DEFAULT_MODULE_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_MODULE_TIMEOUT_MS = 30 * 60 * 1000;
// 异常模块退避：同一模块连续抛普通异常达到阈值后停一段时间再试，
// 避免坏模块每轮都发一串注定失败的 op（刷日志 + 往 97777 软限流上撞）。
// 不是当日停用：停 60 分钟后自动恢复试一次，成功即清零计数。
const MODULE_FAIL_LIMIT = 3;
const MODULE_FAIL_COOLDOWN_MS = 60 * 60 * 1000;

// 2026-12-21 运行数据优化：平台约每 15 分钟替换整机，一轮 51 个模块
// 经常跑不完，尾部活动模块 24h 只执行 30 次、头部 187 次。对策：
//  1) 高价值/时效模块（土地、订单、每日、兑换码）每轮优先；
//  2) 其余模块按持久化游标轮换起点，重启后从上次断点继续；
//  3) 慢且低频收益的模块节流（活动通用领取单轮平均 102 秒、
//     花游太空 60 秒、荣誉殿 22 秒），把窗口让给土地与订单。
const PRIORITY_HEAD = [
  "landPlant", "residentOrders", "satinOrders", "decorateOrders",
  "customerOrders", "courtOrder", "dailySign", "tasks", "mail",
  "waterDropsFull", "benefitBox", "redeemCode",
];
const MODULE_THROTTLE_MS = {
  actGeneric: 20 * 60 * 1000,
  actSpace: 6 * 60 * 60 * 1000,
  actCelebrity: 6 * 60 * 60 * 1000,
  actCabinet: 60 * 60 * 1000,
  actShihua: 60 * 60 * 1000,
  actHuajian: 60 * 60 * 1000,
  actCyclicVase: 60 * 60 * 1000,
  actSilkFlower: 60 * 60 * 1000,
  actMerge2: 60 * 60 * 1000,
  actYule: 60 * 60 * 1000,
  teamOrders: 60 * 60 * 1000,
  guildFlowerShow: 12 * 60 * 60 * 1000,
};

/** 本轮模块顺序：优先头部 + 其余从持久化游标处轮换 */
function orderedModuleIds(accountId, ids) {
  const head = PRIORITY_HEAD.filter((id) => ids.includes(id));
  const rest = ids.filter((id) => !head.includes(id));
  if (!rest.length) return head;
  let start = 0;
  try {
    const cursor = require("./runstate").get(`cursor:${accountId}`);
    const idx = rest.indexOf(cursor?.next);
    if (idx > 0) start = idx;
  } catch {}
  return [...head, ...rest.slice(start), ...rest.slice(0, start)];
}

let gatewayFactory = null;

function setGateway(factory) {
  if (factory != null && typeof factory !== "function") {
    throw new TypeError("gateway factory must be a function or null");
  }
  gatewayFactory = factory || null;
}

function connectGateway(params) {
  if (gatewayFactory) return gatewayFactory(params);
  return createGateway(params);
}

const ONCE_PER_DAY = new Set([
  "dailySign",
  "shareReward",
  "antiFraudQa",
  "salary",
  "firstCraftShare",
  "autoMakeupSign",
  "playerBack",
]);

const DAILY_ID_ALIASES = {
  tasks: ["dailyTask"],
  dailyTask: ["tasks"],
  friendStealFull: ["friendSteal"],
  friendSteal: ["friendStealFull"],
};

const RECONNECT_TYPES = [
  ["kicked", /被顶号|别处登录|顶号|踢下线|踢出|kicked|another (?:device|login)/i],
  ["account_restricted", /账号受限|封禁|禁止登录|冻结|restricted|banned|frozen/i],
  ["rate_limit", /频控|操作频繁|请求频繁|稍后再试|too often|9777\d/i],
  ["session_not_ready", /session not ready|会话未就绪|not ready/i],
  ["network", /timeout|timed out|ECONN|ETIMEDOUT|ENOTFOUND|EPIPE|socket|ws closed|ws error|network|连接失败/i],
];

function abortedError() {
  return Object.assign(new Error("已停止"), { code: "ABORTED" });
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw abortedError();
}

/** A cancellable timer which removes its listener on both completion paths. */
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortedError());

    let settled = false;
    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (err) reject(err);
      else resolve();
    };
    const onAbort = () => finish(abortedError());
    const timer = setTimeout(() => finish(), Math.max(0, Number(ms) || 0));
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

/** Race an operation against stop, while still consuming its eventual result. */
function withAbort(promise, signal, onLateValue = null) {
  if (!signal) return Promise.resolve(promise);
  if (signal.aborted) {
    Promise.resolve(promise).then((value) => onLateValue?.(value), () => {});
    return Promise.reject(abortedError());
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const clean = () => signal.removeEventListener("abort", onAbort);
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clean();
      reject(abortedError());
    };

    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(promise).then(
      (value) => {
        if (settled || signal.aborted) {
          clean();
          try { onLateValue?.(value); } catch {}
          return;
        }
        settled = true;
        clean();
        resolve(value);
      },
      (error) => {
        if (settled || signal.aborted) {
          clean();
          return;
        }
        settled = true;
        clean();
        reject(error);
      }
    );
  });
}

function closeQuietly(session) {
  try { session?.close?.(); } catch {}
}

/** Invalidate the current transport but keep the session object reconnectable. */
function invalidateForReconnect(session) {
  if (!session) return;
  try { session.ready = false; } catch {}
  try { session.ws?.close?.(); } catch {}
}

function classifyReconnect(error) {
  if (error?.code === "GS_RATE_LIMIT") return "rate_limit";
  const message = String(error?.message || error || "");
  for (const [type, pattern] of RECONNECT_TYPES) {
    if (pattern.test(message)) return type;
  }
  return "unknown";
}

function reconnectConfig(conf) {
  const c = conf || {};
  const pick = (type) => ({
    enabled: c.types?.[type]?.enabled,
    delay_minutes: c.types?.[type]?.delay_minutes,
    max_retries: c.types?.[type]?.max_retries,
  });
  return {
    enabled: c.enabled,
    delay_minutes: c.delay_minutes,
    max_retries: c.max_retries,
    types: Object.fromEntries(
      ["kicked", "network", "session_not_ready", "account_restricted", "rate_limit", "unknown"]
        .map((type) => [type, pick(type)])
    ),
  };
}

function typeReconnectConfig(conf, type) {
  const base = reconnectConfig(conf);
  const selected = base.types[type] || {};
  const enabled = selected.enabled ?? base.enabled ?? true;
  const maxRetries = Math.max(0, Number(selected.max_retries ?? base.max_retries ?? 3));
  const delayMinutes = Math.max(0, Number(selected.delay_minutes ?? base.delay_minutes ?? 1));
  return { enabled, maxRetries, delayMinutes };
}

async function waitRateLimit(error, log, signal) {
  if (error?.scope === "op") return false;
  const until = Number(error?.until) || 0;
  let ms = until ? until - Date.now() + 3000 : 120000;
  ms = Math.max(1000, ms);
  if (ms > RATE_LIMIT_MAX_WAIT) {
    log(`[engine-v2] 频控解禁还需 ${Math.ceil(ms / 1000)}s，超过等待上限`);
    return false;
  }
  log(`[engine-v2] 服务端频控，等待 ${Math.ceil(ms / 1000)}s 后再连接`);
  await sleep(ms, signal);
  return !signal?.aborted;
}

async function connectGatewayCancelable(params, signal) {
  throwIfAborted(signal);
  const attempt = Promise.resolve().then(() => {
    throwIfAborted(signal);
    return connectGateway({ ...params, signal });
  });
  return withAbort(attempt, signal, closeQuietly);
}

async function connectInitial(params, log, signal) {
  for (let attempt = 0; ; attempt++) {
    throwIfAborted(signal);
    try {
      return await connectGatewayCancelable(params, signal);
    } catch (error) {
      if (signal?.aborted) throw abortedError();
      if (error?.code !== "GS_RATE_LIMIT" || attempt >= 3) throw error;
      if (!(await waitRateLimit(error, log, signal))) throw error;
    }
  }
}

/** 掉线后首次重连前等待（reconnect.initial_delay_minutes，默认 0=即时） */
function initialReconnectDelayMinutes(conf) {
  const n = Number(conf?.initial_delay_minutes ?? 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

async function waitBeforeReconnect(conf, log, signal) {
  const minutes = initialReconnectDelayMinutes(conf);
  if (!minutes) return;
  log(`[engine-v2] 掉线后等待 ${minutes} 分钟再重连（initial_delay_minutes）`);
  await sleep(minutes * 60000, signal);
}

async function reconnect(session, conf, log, signal) {
  await waitBeforeReconnect(conf, log, signal);
  let retries = 0;
  for (;;) {
    throwIfAborted(signal);
    try {
      await withAbort(Promise.resolve().then(() => session.connect()), signal, closeQuietly);
      if (retries) log(`[engine-v2] 第 ${retries} 次重连成功`);
      return;
    } catch (error) {
      if (signal?.aborted) throw abortedError();
      if (error?.code === "GS_RATE_LIMIT") {
        // An op-level limit is recoverable without reconnecting only when the
        // transport still reports a live session. A failed index.login is not.
        if (error.scope === "op" && session?.ready) return;
        const policy = typeReconnectConfig(conf, "rate_limit");
        if (!policy.enabled) throw error;
        if (retries >= policy.maxRetries) {
          throw Object.assign(new Error(`重连 ${policy.maxRetries} 次仍受频控：${error.message}`), { code: "RECONNECT_EXHAUSTED", cause: error });
        }
        retries++;
        const wait = Number(error.until) > Date.now()
          ? Number(error.until) - Date.now() + 3000
          : 120000;
        if (wait > RATE_LIMIT_MAX_WAIT) throw error;
        log(`[engine-v2] 登录频控，等待 ${Math.ceil(wait / 1000)}s 后第 ${retries}/${policy.maxRetries} 次重连`);
        await sleep(Math.max(1000, wait), signal);
        continue;
      }

      const type = classifyReconnect(error);
      const policy = typeReconnectConfig(conf, type);
      if (!policy.enabled) {
        throw Object.assign(new Error(`重连已禁用（${type}）：${error.message}`), { code: "RECONNECT_DISABLED", cause: error });
      }
      if (retries >= policy.maxRetries) {
        throw Object.assign(new Error(`重连 ${policy.maxRetries} 次仍失败（${type}）：${error.message}`), { code: "RECONNECT_EXHAUSTED", cause: error });
      }

      retries++;
      log(`[engine-v2] 重连失败（${type}），${policy.delayMinutes} 分钟后第 ${retries}/${policy.maxRetries} 次重试`);
      await sleep(Math.max(1000, policy.delayMinutes * 60000), signal);
    }
  }
}

function dailyKeys(accountId, moduleId) {
  const id = String(moduleId);
  const ids = [id, ...(DAILY_ID_ALIASES[id] || [])];
  return [...new Set(ids)].map((name) => `${accountId}:${name}`);
}

function moduleDailySkip(accountId, moduleId) {
  for (const key of dailyKeys(accountId, moduleId)) {
    const value = legacy.isDailySkipped(key);
    if (value && isExplicitDailyLimitMessage(value.reason)) return value;
  }
  return null;
}

function markModuleDailySkip(accountId, moduleId, reason) {
  // A limit on one child operation (land ad speedup, task box, pet feeding,
  // etc.) must not disable the rest of that composite module until midnight.
  if (!ONCE_PER_DAY.has(String(moduleId))) return false;
  for (const key of dailyKeys(accountId, moduleId)) legacy.markDailySkip(key, reason);
  return true;
}

function moduleIdsFor(account, moduleIds) {
  const parsed = Array.isArray(moduleIds)
    ? moduleIds.map(String).filter(Boolean)
    : moduleIds != null
      ? (legacy.parseModuleIds(moduleIds) || [])
      : legacy.resolveModules(account, ["lazySync", "heart"]);
  return [...new Set(parsed)];
}

function isExplicitDailyLimitMessage(value) {
  const text = String(value || "");
  return /明日再来|次日再来|(?:今日|今天|每日|每天|当天|本日).{0,18}(?:(?:已(?:经)?(?:达(?:到)?|超过)?|达到).{0,6}(?:上限|限制)|(?:次数|机会|额度).{0,6}(?:已(?:经)?|全部)?(?:用完|耗尽)|已(?:经)?(?:领取|签到|完成)|(?:没有|无)(?:剩余)?(?:次数|机会))|(?:已(?:经)?(?:达(?:到)?|超过)|达到).{0,12}(?:今日|今天|每日|每天|当天|本日).{0,8}(?:上限|限制)/i.test(text);
}

function isExplicitDailyLimit(error) {
  if (["GS_RATE_LIMIT", "GS_SESSION_EXPIRED", "GS_STALE_SESSION", "MODULE_TIMEOUT", "ABORTED", "GATEWAY_ABORTED"].includes(error?.code)) return false;
  const detail = error?.detail;
  const code = Number(detail?.code ?? detail?.m?.code ?? detail?.error?.code);
  if (code === 453) return true; // documented server response: already signed in today
  const detailText = detail && typeof detail === "object" ? JSON.stringify(detail) : "";
  return isExplicitDailyLimitMessage(`${error?.message || error || ""} ${detailText}`);
}

function moduleTimeoutMs(opts) {
  const raw = opts?._engine?.moduleTimeoutMs ?? opts?.moduleTimeoutMs;
  const value = Number(raw ?? DEFAULT_MODULE_TIMEOUT_MS);
  return Math.min(MAX_MODULE_TIMEOUT_MS, Math.max(1000, Number.isFinite(value) ? value : DEFAULT_MODULE_TIMEOUT_MS));
}

async function runBoundedModule(module, context, timeoutMs, parentSignal, onTimeout) {
  const controller = new AbortController();
  const cascadeAbort = () => controller.abort(parentSignal?.reason);
  if (parentSignal?.aborted) cascadeAbort();
  else parentSignal?.addEventListener("abort", cascadeAbort, { once: true });

  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = Object.assign(new Error(`模块执行超过 ${Math.ceil(timeoutMs / 1000)} 秒`), { code: "MODULE_TIMEOUT" });
      controller.abort(error);
      try { onTimeout?.(error); } catch {}
      reject(error);
    }, timeoutMs);
  });
  const execution = Promise.resolve().then(() => module.run({ ...context, signal: controller.signal }));
  try {
    return await withAbort(Promise.race([execution, timeout]), parentSignal);
  } finally {
    clearTimeout(timer);
    parentSignal?.removeEventListener("abort", cascadeAbort);
  }
}

async function runEngine({
  account,
  moduleIds,
  log = () => {},
  signal,
  bundle = null,
  watchDir = null,
  onBundle = null,
  onOp = null,
  onSession = null,
  opts = null,
  intervalMs,
  maxRounds = Infinity,
} = {}) {
  if (!account || typeof account !== "object") throw new EngineError("ENGINE_ARGUMENT", "缺少账号信息");
  const ids = moduleIdsFor(account, moduleIds);
  const options = legacy.resolveOpts(opts);
  const cfg = require("./accountconfig").resolveConfig(opts);
  const roundMsBase = Math.max(60000, Number(intervalMs ?? options.intervalMs) || 60000);
  let roundMs = roundMsBase;
  let session = null;
  let savedBundle = bundle;
  const perModuleTimeoutMs = moduleTimeoutMs(opts);
  const instrumentedSessions = new WeakSet();
  let activeModuleDailyLimit = null;
  const moduleFailures = new Map(); // moduleId -> { count, until }

  const exposeSession = (value) => {
    if (typeof value?.send === "function" && !instrumentedSessions.has(value)) {
      const rawSend = value.send.bind(value);
      value.send = (op, body, timeoutMs) => {
        const moduleState = value === session ? activeModuleDailyLimit : null;
        return Promise.resolve().then(() => rawSend(op, body, timeoutMs)).then(
          (result) => {
            try { onOp?.(op, result); } catch {}
            return result;
          },
          (error) => {
            if (moduleState && !moduleState.error && isExplicitDailyLimit(error)) {
              moduleState.error = error;
            }
            throw error;
          }
        );
      };
      instrumentedSessions.add(value);
    }
    // 直播兑换码后台扫描：会话一连上就启动，不等 redeemCode 模块排到
    // （一轮模块要几分钟，20 点后的码约 15 分钟过期）。
    if (value && typeof value.send === "function" && ids.includes("redeemCode")) {
      try { require("./worldchat").startLiveScanner(value, account.id, log); } catch {}
    }
    try { onSession?.(value); } catch {}
  };

  log(`[engine-v2] 账号 ${account.game_user || account.id} 开始，模块：${ids.join(",") || "(无)"}`);

  const saveBundle = () => {
    if (typeof onBundle !== "function") return;
    try {
      if (session?.bundle) {
        savedBundle = { ...session.bundle };
        onBundle({ ...savedBundle });
      }
    } catch {}
  };

  const closeOnAbort = () => closeQuietly(session);
  signal?.addEventListener("abort", closeOnAbort, { once: true });

  try {
    throwIfAborted(signal);
    session = await connectInitial({ account, log, bundle: savedBundle, watchDir }, log, signal);
    throwIfAborted(signal);
    log("[engine-v2] 网关已连接");
    exposeSession(session);

    let round = 0;
    while (!signal?.aborted && round < maxRounds) {
      round++;
      let rateLimitedThisRound = false;
      let quietUntil = 0;

      const savedQuietUntil = Number(session?.softLimit?.until) || 0;
      if (savedQuietUntil > Date.now()) {
        log(`[engine-v2] 账号仍在本地静默期，保留会话等待 ${Math.ceil((savedQuietUntil - Date.now()) / 1000)}s`);
        await sleep(savedQuietUntil - Date.now() + 1000, signal);
      }

      if (!session?.ready) {
        log("[engine-v2] 会话未就绪，尝试重连");
        await reconnect(session, cfg?.reconnect, log, signal);
        throwIfAborted(signal);
        log("[engine-v2] 重连成功");
        saveBundle();
      }

      log(`[engine-v2] 第 ${round} 轮`);
      let reconnectAfterRound = false;
      const roundIds = orderedModuleIds(account.id, ids);
      for (const id of roundIds) {
        // 游标推进到下一个非头部模块：整机被替换后从断点继续，
        // 尾部模块不再永远排不到。
        if (!PRIORITY_HEAD.includes(id)) {
          try {
            const rest = ids.filter((x) => !PRIORITY_HEAD.includes(x));
            const next = rest[(rest.indexOf(id) + 1) % rest.length];
            require("./runstate").set(`cursor:${account.id}`, { next });
          } catch {}
        }
        const throttleMs = MODULE_THROTTLE_MS[id];
        if (throttleMs) {
          try {
            const rs = require("./runstate");
            const key = `throttle:${account.id}:${id}`;
            if (rs.throttled(key, throttleMs)) continue;
            rs.mark(key);
          } catch {}
        }
        throwIfAborted(signal);
        const module = legacy.getModule(id);
        if (!module) {
          log(`[engine-v2] 跳过未知模块 ${id}`);
          continue;
        }

        const skipped = moduleDailySkip(account.id, id);
        if (skipped) {
          log(`[engine-v2] ${module.name} 今日已上限（${skipped.reason}），跳过`);
          continue;
        }

        const failure = moduleFailures.get(id);
        if (failure && failure.until > Date.now()) {
          log(`[engine-v2] ${module.name} 连续异常 ${failure.count} 次，退避中（${Math.ceil((failure.until - Date.now()) / 60000)} 分钟后重试），跳过`);
          continue;
        }

        log(`[engine-v2] 执行模块 ${module.name}`);
        activeModuleDailyLimit = { moduleId: id, error: null };
        try {
          await runBoundedModule(
            module,
            { session, account, log, opts: options, cfg },
            perModuleTimeoutMs,
            signal,
            () => invalidateForReconnect(session)
          );
          moduleFailures.delete(id);
          if (activeModuleDailyLimit.error) {
            const limitError = activeModuleDailyLimit.error;
            const dailyCode = Number(limitError?.detail?.code ?? limitError?.detail?.m?.code ?? limitError?.detail?.error?.code);
            const reason = dailyCode === 453 ? "今日已签到（服务器 code 453）" : (limitError?.message || "今日服务器返回限制");
            if (markModuleDailySkip(account.id, id, reason)) {
              log(`[engine-v2] ${module.name} 今日达到限制，本日跳过后续轮次`);
            }
          }
        } catch (error) {
          if (signal?.aborted || error?.code === "ABORTED" || error?.code === "GATEWAY_ABORTED") throw abortedError();

          // A previously caught child-operation cap cannot hide a later
          // timeout, expired session, or rate limit from the runtime.
          const limitError = error;
          if (isExplicitDailyLimit(limitError)) {
            const dailyCode = Number(limitError?.detail?.code ?? limitError?.detail?.m?.code ?? limitError?.detail?.error?.code);
            const reason = dailyCode === 453 ? "今日已签到（服务器 code 453）" : (limitError?.message || "今日服务器返回限制");
            if (markModuleDailySkip(account.id, id, reason)) {
              log(`[engine-v2] ${module.name} 今日达到限制，本日跳过后续轮次`);
            } else {
              log(`[engine-v2] ${module.name} 子操作达到今日限制，后续轮次仍检查其余操作`);
            }
            continue;
          }

          if (error?.code === "MODULE_TIMEOUT") {
            saveBundle();
            const oldBundle = session?.bundle || savedBundle;
            closeQuietly(session); // detach timed-out module work from the next session
            session = null;
            if (round < maxRounds && !signal?.aborted) {
              await waitBeforeReconnect(cfg?.reconnect, log, signal);
              session = await connectInitial({ account, log, bundle: oldBundle, watchDir }, log, signal);
              exposeSession(session);
              saveBundle();
            }
            log(`[engine-v2] 模块 ${id} 超时，${session ? "已替换会话" : "关闭会话"}并停止本轮`);
            break;
          }

          if (legacy.isSessionExpired(error)) {
            log(`[engine-v2] 会话已失效（${String(error.message).slice(0, 50)}），中断本轮并重连`);
            invalidateForReconnect(session);
            reconnectAfterRound = true;
            break;
          }

          if (error?.code === "GS_RATE_LIMIT") {
            rateLimitedThisRound = true;
            quietUntil = Number(error.until) || Number(session?.softLimit?.until) || 0;
            log(`[engine-v2] ${error.message}`);
            if (error.scope !== "op") {
              const waited = await waitRateLimit(error, log, signal);
              if (!waited && !signal?.aborted) throw error;
              reconnectAfterRound = !signal?.aborted;
            }
            break;
          }

          const prev = moduleFailures.get(id) || { count: 0, until: 0 };
          const count = prev.count + 1;
          const until = count >= MODULE_FAIL_LIMIT ? Date.now() + MODULE_FAIL_COOLDOWN_MS : 0;
          moduleFailures.set(id, { count, until });
          log(`[engine-v2] 模块 ${id} 异常（连续 ${count} 次）：${String(error?.message || error).slice(0, 160)}`);
          if (until) log(`[engine-v2] 模块 ${id} 连续异常 ${count} 次，停用 60 分钟后自动重试`);
          if (/操作频繁|请求频繁|稍后重试|too often|9777\d/i.test(String(error?.message || error))) {
            rateLimitedThisRound = true;
            log("[engine-v2] 检测到限流，暂停 90 秒");
            await sleep(90000, signal);
            break;
          }
        } finally {
          activeModuleDailyLimit = null;
        }
      }

      saveBundle();
      if (reconnectAfterRound && !signal?.aborted) {
        log("[engine-v2] 正在恢复会话");
        await reconnect(session, cfg?.reconnect, log, signal);
        exposeSession(session);
        saveBundle();
      }
      if (signal?.aborted || round >= maxRounds) break;

      if (rateLimitedThisRound) {
        roundMs = Math.min(MAX_ROUND_MS, Math.max(roundMs * 2, roundMsBase));
        log(`[engine-v2] 本轮触发频控，下一轮间隔 ${Math.round(roundMs / 60000)} 分钟`);
      } else if (roundMs > roundMsBase) {
        roundMs = Math.max(roundMsBase, Math.round(roundMs * 0.5 / 60000) * 60000);
      }
      const waitMs = Math.max(roundMs, quietUntil - Date.now() + 1000);
      if (waitMs > roundMs) log(`[engine-v2] 保留会话，等待本地静默结束（约 ${Math.ceil(waitMs / 1000)}s）`);
      await sleep(waitMs, signal);
    }

    log("[engine-v2] 挂机结束");
  } catch (error) {
    if (signal?.aborted || error?.code === "ABORTED" || error?.code === "GATEWAY_ABORTED") {
      log("[engine-v2] 已停止");
      return;
    }
    throw error;
  } finally {
    signal?.removeEventListener("abort", closeOnAbort);
    saveBundle();
    closeQuietly(session);
    try { onSession?.(null); } catch {}
  }
}

module.exports = {
  SDK,
  DEFAULT_OPTS,
  EngineError,
  sdkLogin: legacy.sdkLogin,
  setGateway,
  connectGateway,
  registerModule: legacy.registerModule,
  getModule: legacy.getModule,
  listModules: legacy.listModules,
  parseModuleIds: legacy.parseModuleIds,
  resolveModules: legacy.resolveModules,
  resolveModulesFromConfig: legacy.resolveModulesFromConfig,
  effectiveModulesOf: legacy.effectiveModulesOf,
  TOGGLE_MODULES: legacy.TOGGLE_MODULES,
  markDailySkip: legacy.markDailySkip,
  isDailySkipped: legacy.isDailySkipped,
  isDailyLimitMsg: legacy.isDailyLimitMsg,
  isOncePerDay: (id) => ONCE_PER_DAY.has(String(id)),
  isSessionExpired: legacy.isSessionExpired,
  resolveOpts: legacy.resolveOpts,
  orderedModuleIds,
  MODULE_THROTTLE_MS,
  initialReconnectDelayMinutes,
  runEngine,
};
