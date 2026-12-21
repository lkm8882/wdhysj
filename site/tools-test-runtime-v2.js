"use strict";

// Entirely offline: synthetic tickets, in-memory sessions, and a mocked socket.
// Daily-skip marks persist via runstate (2026-12-21); point it at a temp file
// before loading the engine so reruns stay hermetic and production state in
// data/runstate.json is never polluted with synthetic account ids.
process.env.GARDEN_RUNSTATE_FILE = require("node:path").join(require("node:os").tmpdir(), `runstate-test-runtime-v2-${process.pid}.json`);
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const engine = require("./lib/engine-v2");
const gateway = require("./lib/gateway-v2");
const { MiniWS } = require("./lib/miniws");
const protocol = require("./lib/proto");
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const ticket = { gsToken: "offline-test-token", aid: 1, gsIdx: 1, deviceId: "offline-test-device", gsHost: "127.0.0.1", gsPort: 12345 };
const failure = (message, code = "GS_REJECT", detail) => Object.assign(new Error(message), { code, detail });
let checks = 0;

function fakeSession(send = async () => ({})) {
  return {
    ready: true, closed: false, bundle: { ...ticket }, connectCount: 0, closeCount: 0,
    async send(...args) { return send(...args); },
    async connect() { this.connectCount++; this.ready = true; },
    close() { this.closeCount++; this.closed = true; this.ready = false; },
  };
}

async function runModule(id, accountId, session, options = {}) {
  engine.setGateway(async () => session);
  const logs = [];
  await engine.runEngine({ account: { id: accountId }, moduleIds: [id], maxRounds: 1, log: (line) => logs.push(line), ...options });
  return logs;
}

async function testDailyLimits() {
  const compositeId = "_runtimeCompositeLimit";
  let calls = 0;
  engine.registerModule(compositeId, "composite daily limit", async ({ session }) => { calls++; await session.send("land.adLimit"); });
  for (let n = 0; n < 2; n++) await runModule(compositeId, 900001, fakeSession(async () => { throw failure("今日次数已用完"); }));
  assert.equal(calls, 2, "a child operation's cap must not disable a composite module all day");
  checks++;

  const originalSign = engine.getModule("dailySign");
  try {
    for (const message of ["今日签到尚未开放", "今日领取条件不足", "今日次数不足", "今日活动已开启"]) {
      calls = 0;
      const accountId = 900100 + checks;
      engine.registerModule("dailySign", "synthetic sign", async ({ session }) => { calls++; await session.send("sign.test"); });
      for (let n = 0; n < 2; n++) await runModule("dailySign", accountId, fakeSession(async () => { throw failure(message); }));
      assert.equal(calls, 2, `a date reference alone is not daily exhaustion: ${message}`);
      checks++;
    }

    calls = 0;
    engine.registerModule("dailySign", "synthetic sign", async ({ session }) => { calls++; await session.send("sign.test"); });
    for (let n = 0; n < 2; n++) await runModule("dailySign", 900200, fakeSession(async () => { throw failure("already signed", "GS_REJECT", { code: 453 }); }));
    assert.equal(calls, 1, "verified daily sign code 453 suppresses subsequent daily sign attempts");
    checks++;

    engine.registerModule("dailySign", "caught cap then expired", async ({ session }) => {
      try { await session.send("sign.test"); } catch {}
      await session.send("expired.test");
    });
    const expired = fakeSession(async (op) => {
      if (op === "sign.test") throw failure("今日已签到", "GS_REJECT", { code: 453 });
      throw failure("会话已过期", "GS_SESSION_EXPIRED");
    });
    await runModule("dailySign", 900201, expired);
    assert.equal(expired.connectCount, 1, "a caught cap cannot mask later session expiration");
    checks++;

    const limited = fakeSession(async (op) => {
      if (op === "sign.test") throw failure("今日已签到", "GS_REJECT", { code: 453 });
      throw Object.assign(failure("今日已达上限：operation limited", "GS_RATE_LIMIT"), { scope: "op" });
    });
    const log = await runModule("dailySign", 900202, limited);
    assert(log.some((line) => line.includes("operation limited")), "a caught cap cannot mask a later rate limit");
    assert.equal(engine.isDailySkipped("900202:dailySign"), null);
    checks++;
  } finally {
    if (originalSign) engine.registerModule(originalSign.id, originalSign.name, originalSign.run, originalSign.needs);
  }
}

function wireSession(rateLimitStateFile = null) {
  const session = new gateway.GsSession(ticket, () => {}, { rateLimitStateFile });
  const sent = [];
  session.ready = true;
  session.loginData = {};
  session.ws = { send: (value) => sent.push(value), close() {} };
  return { session, sent };
}

function respond(session, message, value, hasValue = true) {
  const key = [...session.pending.keys()][0];
  assert(key, "test response needs a pending request");
  session._onMessage(Buffer.from(JSON.stringify({ e: "response", d: { k: key, ...(message === undefined ? {} : { m: message }), ...(hasValue ? { v: value } : {}) } })), false);
}

async function testGatewayReplies() {
  {
    const { session } = wireSession();
    const result = session.send("sign.test");
    respond(session, { code: 453, msg: "今日已签到" }, null, false);
    await assert.rejects(result, (error) => error.code === "GS_REJECT" && error.detail.code === 453 && error.message.includes("今日已签到") && error.message.includes("code=453"));
    session.close(); checks++;
  }
  {
    const { session } = wireSession();
    const result = session.send("business.test");
    respond(session, { code: 999, msg: "材料不足" }, null, false);
    await assert.rejects(result, (error) => error.code === "GS_REJECT" && error.detail.code === 999 && error.message.includes("材料不足"));
    session.close(); checks++;
  }
  {
    const { session } = wireSession();
    const result = session.send("bad.test");
    respond(session, { code: { malformed: true } }, null, false);
    await assert.rejects(result, (error) => error.code === "GS_BAD_RESPONSE" && /错误码格式/.test(error.message));
    const missing = session.send("missing.test");
    respond(session, undefined, null, false);
    await assert.rejects(missing, (error) => error.code === "GS_BAD_RESPONSE");
    session.close(); checks++;
  }
  for (const hasValue of [true, false]) {
    const { session } = wireSession();
    const result = session.send("mail.pickOneKey");
    // Exact error shape observed in the local captured game traffic.
    respond(session, { code: "$mail_nonToPick", msg: "不存在可以领取的邮件", args: [] }, {}, hasValue);
    await assert.rejects(result, (error) => error.code === "GS_REJECT"
      && error.detail.code === "$mail_nonToPick" && error.message.includes("不存在可以领取的邮件")
      && error.message.includes("code=$mail_nonToPick") && error.message.includes("args=[]"));
    assert.equal(session.ready, true, "a symbolic business refusal does not expire the connection");
    session.close(); checks++;
  }
  {
    const { session } = wireSession();
    const result = session.send("business.symbolic");
    const secret = "secret-session-ticket-for-test";
    respond(session, { code: "$business_unknown", args: [2, false, null, secret, { token: secret }] }, null, false);
    await assert.rejects(result, (error) => error.code === "GS_REJECT"
      && error.detail.args[3] === secret && error.message.includes("$business_unknown")
      && error.message.includes("2,false,null") && error.message.includes("[string:") && !error.message.includes(secret));
    const unnumbered = session.send("business.unnumbered");
    respond(session, { msg: "尚未满足条件" }, {});
    await assert.rejects(unnumbered, (error) => error.code === "GS_REJECT" && error.message.includes("尚未满足条件"));
    session.close(); checks++;
  }
  {
    const { session, sent } = wireSession();
    const result = session.send("limit.test");
    respond(session, { code: 97777 }, null, false);
    await assert.rejects(result, (error) => error.code === "GS_RATE_LIMIT" && error.scope === "op");
    await assert.rejects(session.send("unsent.test"), (error) => error.code === "GS_RATE_LIMIT");
    assert.equal(sent.length, 1, "quiet-period operations must not reach the socket");
    assert.equal(session.ready, true, "an operation cap keeps the connection alive");
    session.softLimit.until = 0;
    const next = session.send("success.test");
    respond(session, undefined, { 7: { 0: { 32: { 23001: 9 } } } });
    await next;
    assert.equal(session.loginData[7][0][32][23001], 9);
    assert.equal(session.softLimit.strikes, 1, "a single successful request does not erase repeated-limit history");
    session.close(); checks++;
  }
  for (const [code, expected] of [[90000, "GS_SESSION_EXPIRED"], [5000, "GS_STALE_SESSION"]]) {
    const { session } = wireSession();
    const first = session.send("expired.first");
    const second = session.send("expired.second");
    respond(session, { code }, null, false);
    await assert.rejects(first, (error) => error.code === expected);
    await assert.rejects(second, (error) => error.code === expected);
    assert.equal(session.ready, false);
    assert.equal(session.pending.size, 0);
    session.close(); checks++;
  }
  {
    const { session } = wireSession();
    const pending = Array.from({ length: 128 }, () => session.send("pending.test").catch((error) => error.code));
    assert.equal(new Set(session.pending.keys()).size, 128, "request ids remain unique within one timestamp");
    await assert.rejects(session.send("overflow.test"), (error) => error.code === "GS_BACKPRESSURE");
    session.close();
    assert((await Promise.all(pending)).every((code) => code === "GS_SESSION_EXPIRED"));
    assert.equal(session.pending.size, 0);
    checks++;
  }
}

async function testCancellationAndStats() {
  const already = new AbortController();
  already.abort();
  let factoryCalls = 0;
  engine.setGateway(async () => { factoryCalls++; return fakeSession(); });
  await engine.runEngine({ account: { id: 900300 }, moduleIds: [], signal: already.signal, maxRounds: 1 });
  assert.equal(factoryCalls, 0); checks++;

  const late = fakeSession();
  engine.setGateway(async () => { await pause(40); return late; });
  const cancel = new AbortController();
  const running = engine.runEngine({ account: { id: 900301 }, moduleIds: [], signal: cancel.signal, maxRounds: 1 });
  await pause(5); cancel.abort(); await running; await pause(55);
  assert.equal(late.closeCount, 1, "a late connection is closed after cancellation"); checks++;

  const statsSession = fakeSession(async (op) => {
    if (op === "business.refused") throw failure("ordinary refusal");
    if (op === "session.expired") throw failure("会话已过期", "GS_SESSION_EXPIRED");
    return { 7: {} };
  });
  const stats = [];
  const exposed = [];
  engine.registerModule("_runtimeStats", "stats", async ({ session }) => {
    await session.send("success.first");
    try { await session.send("business.refused"); } catch {}
    await session.send("session.expired");
  });
  await runModule("_runtimeStats", 900302, statsSession, { onOp: (op) => stats.push(op), onSession: (session) => exposed.push(session) });
  assert.deepEqual(stats, ["success.first"], "stats only include successfully completed operations");
  assert.equal(exposed.length, 3, "session hook receives initial connection, reconnect, and null cleanup");
  assert.equal(exposed.at(-1), null); checks++;

  let moduleAborted = false;
  engine.registerModule("_runtimeNever", "never resolves", async ({ signal }) => {
    signal.addEventListener("abort", () => { moduleAborted = true; }, { once: true });
    await new Promise(() => {});
  });
  const timed = fakeSession();
  const timeoutLogs = await runModule("_runtimeNever", 900303, timed, { opts: { _engine: { moduleTimeoutMs: 1000 } } });
  assert(moduleAborted, "module timeout aborts the module signal");
  assert.equal(timed.closeCount, 1);
  assert(timeoutLogs.some((line) => line.includes("超时")));
  checks++;

  const oldConnect = MiniWS.prototype.connect;
  const oldClose = MiniWS.prototype.close;
  let mockReject;
  let closes = 0;
  MiniWS.prototype.connect = function () { return new Promise((_, reject) => { mockReject = reject; }); };
  MiniWS.prototype.close = function () { closes++; mockReject?.(failure("mock socket closed", "GS_SESSION_EXPIRED")); };
  try {
    const controller = new AbortController();
    const start = Date.now();
    const pending = gateway.createGateway({ account: { id: 900304 }, bundle: ticket, signal: controller.signal });
    await pause(5); controller.abort();
    await assert.rejects(pending, (error) => error.code === "GATEWAY_ABORTED");
    assert(Date.now() - start < 1000, "gateway socket login cancels promptly");
    assert(closes > 0);
    checks++;
  } finally {
    MiniWS.prototype.connect = oldConnect;
    MiniWS.prototype.close = oldClose;
  }
}

async function testGameStateSync() {
  const { session } = wireSession();
  session.loginData = { 7: { 0: { 32: { 7: 10531, 23001: 5, 303001: 4 }, 41: 1, 35: 2, 37: 3, 44: 4 } },
    100: { 0: { 1: { 1001: { 0: 23001, 1: 2, 2: 3, 5: 12345, 7: 4567 }, 1002: { 0: 23002, 1: 3 } } } } };

  // Captured sign.recvGradeRwd shape: bd gives the final water count, not +10591.
  const sign = { 7: { 2: { 0: { 7: 60 }, 2: { 7: 10591 } } } };
  const signOriginal = JSON.stringify(sign);
  const response = session.send("sign.recvGradeRwd");
  respond(session, undefined, sign);
  assert.deepEqual(await response, sign, "raw response stays available to operation consumers");
  assert.equal(JSON.stringify(sign), signOriginal, "sync does not rewrite the incoming packet");
  assert.equal(session.loginData[7][0][32][7], 10591);
  assert.equal(session.loginData[7][0][32][23001], 5, "unmentioned inventory stays intact");
  checks++;

  // Captured flowerArt/order shape: a consumed item with bd=0 is removed.
  session._applyBlocks({ 7: { 2: { 0: { 23001: 2 }, 1: { 303001: 4 }, 2: { 23001: 7, 303001: 0 } } } });
  assert.equal(session.loginData[7][0][32][23001], 7);
  assert.equal(Object.hasOwn(session.loginData[7][0][32], 303001), false);
  session._applyBlocks({ 7: { 2: { 0: { 23001: 99 }, 1: { 7: 50 } } } });
  assert.equal(session.loginData[7][0][32][23001], 7, "bi alone is a notification and is not applied a second time");
  assert.equal(session.loginData[7][0][32][7], 10591, "old bd is not replayed when absent from the new packet");
  checks++;

  session._applyBlocks({ 7: { 2: { 2: { 1: 100, 2: 200, 3: 300, 11: 400 } } } });
  assert.deepEqual([session.loginData[7][0][41], session.loginData[7][0][35], session.loginData[7][0][37], session.loginData[7][0][44]], [100, 200, 300, 400]);
  assert.equal(Object.hasOwn(session.loginData[7][0][32], 11), false, "mapped currencies live in IUsr resource fields");
  checks++;

  session._applyBlocks({ 7: { 0: { 32: { 23002: 3 } } } });
  assert.deepEqual(session.loginData[7][0][32], { 23002: 3 }, "an explicit bag snapshot replaces the previous bag");
  checks++;

  session._applyBlocks({ 100: { 1: { 1001: { 0: 0, 1: 0, 2: 3, 5: null } } } });
  assert.deepEqual(session.loginData[100][0][1][1001], { 0: 0, 1: 0, 2: 3, 5: null }, "chgLandMap replaces a full plot, clearing omitted stale fields");
  assert.equal(session.loginData[100][0][1][1002][0], 23002, "other plots stay intact");
  session._applyBlocks({ 100: { 0: { 1: { 1003: { 0: 23003, 1: 1 } } } } });
  assert.deepEqual(Object.keys(session.loginData[100][0][1]), ["1003"], "an explicit land map snapshot replaces the old map");
  checks++;

  session._applyBlocks({ 33: { 7: { 1: { 5: 123 } } } });
  session._applyBlocks({ 33: { 7: { 1: { 5: null } } } });
  assert.equal(session.loginData[33][7][1][5], null, "explicit null clears the old field value");
  session.close(); checks++;
}

async function testPersistentRateLimits() {
  const unknownArgs = gateway.rateLimitError({ code: 97778, args: [Date.now() + 600000, "private"] }, "business.test");
  assert.equal(unknownArgs.until, 0, "unknown numeric args are not assumed to be server retry timestamps");
  assert.equal(unknownArgs.scope, "op", "a refused business operation keeps its existing session");
  assert(!unknownArgs.message.includes("private")); checks++;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "huayuan-rate-test-"));
  const filename = path.join(directory, "cooldowns.json");
  try {
    const first = wireSession(filename);
    const denied = first.session.send("rate.test");
    const secret = "private-session-arg";
    respond(first.session, { code: 97777, args: [12, secret] }, null, false);
    let limit;
    await assert.rejects(denied, (error) => { limit = error; return error.code === "GS_RATE_LIMIT"; });
    assert.equal(limit.localWaitMs, 10 * 60 * 1000);
    assert(limit.until > Date.now() + 599000);
    assert(limit.message.includes("args=[12]") && !limit.message.includes(secret));
    const savedText = fs.readFileSync(filename, "utf8");
    assert(!savedText.includes(ticket.gsToken) && !savedText.includes(ticket.deviceId) && !savedText.includes(secret));
    first.session.close(); checks++;

    const second = wireSession(filename);
    assert.equal(second.session.softLimit.strikes, 1, "a new session restores the account's previous strikes");
    await assert.rejects(second.session.send("quiet.test"), (error) => error.code === "GS_RATE_LIMIT" && error.until === limit.until);
    assert.equal(second.sent.length, 0, "restored quiet period blocks the wire before sending");
    const childSource = `const {GsSession}=require(${JSON.stringify(path.join(__dirname, "lib", "gateway-v2.js"))});const s=new GsSession(${JSON.stringify(ticket)},()=>{},{rateLimitStateFile:${JSON.stringify(filename)}});console.log(JSON.stringify({strikes:s.softLimit.strikes,until:s.softLimit.until}));`;
    const child = JSON.parse(execFileSync(process.execPath, ["-e", childSource], { encoding: "utf8" }));
    assert.equal(child.strikes, 1, "the persisted cooldown also survives a process restart");
    assert.equal(child.until, limit.until); checks++;

    second.session.softLimit.until = 0; // simulate passage of the local cooldown
    const again = second.session.send("rate.again");
    respond(second.session, { code: 97777, args: [] }, null, false);
    await assert.rejects(again, (error) => error.localWaitMs === 20 * 60 * 1000);
    assert.equal(second.session.softLimit.strikes, 2);
    second.session.close();
    const third = wireSession(filename);
    assert.equal(third.session.softLimit.strikes, 2);
    third.session.softLimit.until = 0;
    const success = third.session.send("healthy.first");
    respond(third.session, undefined, {});
    await success;
    assert.equal(third.session.softLimit.strikes, 2);
    third.session.softLimit.lastLimitedAt = Date.now() - 31 * 60 * 1000;
    const stable = third.session.send("healthy.stable");
    respond(third.session, undefined, {});
    await stable;
    assert.equal(third.session.softLimit.strikes, 0, "a successful operation after the healthy window clears the strike history");
    third.session.close(); checks++;
  } finally {
    if (fs.existsSync(filename)) fs.unlinkSync(filename);
    fs.rmdirSync(directory);
  }

  const controller = new AbortController();
  const session = fakeSession();
  session.softLimit = { until: Date.now() + 600000 };
  let executed = 0;
  engine.registerModule("_runtimeQuiet", "quiet", async () => { executed++; });
  engine.setGateway(async () => session);
  const pending = engine.runEngine({ account: { id: 900400 }, moduleIds: ["_runtimeQuiet"], signal: controller.signal, maxRounds: 1 });
  await pause(5); controller.abort(); await pending;
  assert.equal(executed, 0, "engine waits out a restored quiet period before starting any module");
  assert.equal(session.connectCount, 0, "a quiet session is retained without reconnecting");
  assert(session.closed); checks++;
}

async function testTicketPriority() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "huayuan-ticket-test-"));
  const wsFile = path.join(directory, "gs-ws.jsonl");
  const loginFile = path.join(directory, "game-login.jsonl");
  const cached = { ...ticket, gsToken: "cached-offline-ticket", rpToken: "cached-offline-rp" };
  const watched = "watched-offline-ticket";
  const originalConnect = gateway.GsSession.prototype.connect;
  const originalHttpRequest = protocol.https.request;
  const account = { id: 900500, game_user: "offline-test-account", game_pass: "offline-test-password" };
  let attempts;
  let httpCalls;
  let errors;
  let duringFirstAttempt;
  const writeWatch = (aid = cached.aid, token = watched) => {
    fs.writeFileSync(wsFile, JSON.stringify({ event: "ws_msg", from_client: true,
      text: protocol.wsPacket("index.login", { aid, token }, null, "offline-request") }) + "\n");
    fs.writeFileSync(loginFile, JSON.stringify({ url: "https://offline.invalid/game/login/test",
      resp_body: "https://offline.invalid/?token=watched-offline-rp" }) + "\n");
  };
  const reset = (entries = []) => { attempts = []; httpCalls = 0; errors = new Map(entries); duringFirstAttempt = null; writeWatch(); };
  const create = (bundle = cached) => gateway.createGateway({ account, bundle, watchDir: directory });
  const rejected = () => failure("mock expired ticket", "GS_SESSION_EXPIRED");
  gateway.GsSession.prototype.connect = async function () {
    attempts.push(this.b.gsToken);
    if (attempts.length === 1) duringFirstAttempt?.();
    if (errors.has(this.b.gsToken)) throw errors.get(this.b.gsToken);
    this.ready = true;
    this.loginData = { 7: {}, 100: {}, 166: {} };
    return this.loginData;
  };
  protocol.https.request = () => { httpCalls++; throw failure("offline full-chain sentinel", "OFFLINE_HTTP_SENTINEL"); };
  try {
    reset();
    const usable = await create();
    assert.deepEqual(attempts, [cached.gsToken], "a usable cached ticket is attempted before any historical capture");
    assert.equal(usable.b.gsToken, cached.gsToken);
    assert.equal(usable.b.rpToken, cached.rpToken, "watch rpToken cannot overwrite a usable cache either");
    assert.equal(httpCalls, 0); usable.close(); checks++;

    reset([[cached.gsToken, rejected()]]);
    const fallback = await create();
    assert.deepEqual(attempts, [cached.gsToken, watched]);
    assert.equal(fallback.b.gsToken, watched);
    assert.equal(httpCalls, 0); fallback.close(); checks++;

    reset([[cached.gsToken, rejected()]]); writeWatch(cached.aid + 1);
    await assert.rejects(create(), (error) => error.code === "OFFLINE_HTTP_SENTINEL");
    assert.deepEqual(attempts, [cached.gsToken], "another account's capture is never used");
    assert.equal(httpCalls, 1); checks++;

    reset();
    const incomplete = { ...cached }; delete incomplete.gsToken;
    const filled = await create(incomplete);
    assert.deepEqual(attempts, [watched], "same-account capture may fill an incomplete cache before connecting");
    assert.equal(httpCalls, 0); filled.close(); checks++;

    for (const code of ["GS_RATE_LIMIT", "GATEWAY_ABORTED", "ABORTED"]) {
      reset([[cached.gsToken, failure("mock control error", code)]]);
      await assert.rejects(create(), (error) => error.code === code);
      assert.deepEqual(attempts, [cached.gsToken], `${code} cannot trigger another candidate login`);
      assert.equal(httpCalls, 0); checks++;
    }

    reset([[cached.gsToken, rejected()], [watched, rejected()]]);
    await assert.rejects(create(), (error) => error.code === "OFFLINE_HTTP_SENTINEL");
    assert.deepEqual(attempts, [cached.gsToken, watched], "full chain is reached only after cache and distinct capture fail");
    assert.equal(httpCalls, 1); checks++;

    reset([[cached.gsToken, rejected()]]); writeWatch(cached.aid, cached.gsToken);
    await assert.rejects(create(), (error) => error.code === "OFFLINE_HTTP_SENTINEL");
    assert.deepEqual(attempts, [cached.gsToken], "an identical captured gsToken is not retried");
    assert.equal(httpCalls, 1); checks++;

    reset([[cached.gsToken, rejected()]]);
    duringFirstAttempt = () => writeWatch(cached.aid, "newly-captured-offline-ticket");
    const refreshed = await create();
    assert.deepEqual(attempts, [cached.gsToken, "newly-captured-offline-ticket"], "fallback reads captures updated during the failed cache attempt");
    assert.equal(httpCalls, 0); refreshed.close(); checks++;
  } finally {
    gateway.GsSession.prototype.connect = originalConnect;
    protocol.https.request = originalHttpRequest;
    for (const file of [wsFile, loginFile]) if (fs.existsSync(file)) fs.unlinkSync(file);
    fs.rmdirSync(directory);
  }
}

(async () => {
  try {
    await testDailyLimits();
    await testGatewayReplies();
    await testCancellationAndStats();
    await testGameStateSync();
    await testPersistentRateLimits();
    await testTicketPriority();
    console.log(`PASS: ${checks} offline runtime/gateway cases (daily limits, error detail, expiration, rate limits, backpressure, cancellation, timeout, stats, inventory/land sync).`);
  } finally { engine.setGateway(null); }
})().catch((error) => { console.error(error); process.exitCode = 1; });
