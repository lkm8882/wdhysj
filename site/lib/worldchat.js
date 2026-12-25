"use strict";
/**
* worldchat.js — 世界频道聊天只读扫描，自动抓直播兑换码。
*
* 协议证据（解码客户端 game.9a3e2.js）：
* - 聊天数据块 imTot = DS 27：{0:imUsr, 1:msgMap, 2:msgList, 4:roomType2Rid}
* - IIMMsg 字段：{0:id,1:roomId,2:sid,6:roomType,7:type,8:content,11:idx,18:senderName}
* - 房间类型：1私聊 2系统 3本服世界(gsWorld) 4跨服世界(crossWorld) 5公会 6频道(channelWorld)
* - 进房拉历史：im.enter {roomId:"<type>:<rid>", lastIdx}，响应带 27 块 msgList
* - 频道房 rid 先 im.getChannelId {} 取得（响应同步 roomType2Rid）
* - 在线推送：notify im_onMsg {msgList:[...]}，网关以 push/event 事件抛出
*
* 只读：不发言（不用 gs.im.send）。进房扫描低频节流，推送实时解析。
* 抓到的疑似码写入本地码表并立即兑换（直播码约 15 分钟过期，等下一轮太慢）。
*
* 2026-12-20 首晚实跑教训：单条 7-8 字中文多为闲聊（19:17 扫 200 条抓了
* 20 个闲聊短语全 331，cap 还把真码挤掉）。真直播码会被大量玩家重复刷，
* 所以非显式候选必须在多条消息里重复出现（频次投票）才入库。
*
* 2026-12-21 第二晚实跑教训（19-22 点 0/4）：跨服房历史窗 idx 自前晚冻结、
* 本服房 0 条、推送累计 0 条，唯一推进的频道房消息稀疏，真码在窗内只出现
* 1 次，频次投票永远凑不满 3 次。且双账号共用全局 channelRid，互相进对方
* 频道房被拒 code=515。故：状态按 session 隔离；另加「探针」层——直播时段
* 新消息（idx 超过落盘水位）里整条 8 字、非闲聊词的候选限量入库直接试兑，
* 兑一次即知真伪（331 永久失败不再试），不再等重复。
*/

const ROOM_TYPES = ["3", "4", "6", "5"]; // 本服世界 / 跨服世界 / 频道 / 公会（成员常转发直播码；系统房2实测进房被拒code=520，不扫）
const CODE_TOKEN_RE = /^[\u4e00-\u9fa5]{7,8}$/; // 已知直播码多为 7-8 字中文短语
const EXPLICIT_RE = /兑换码\s*[:：]?\s*([\u4e00-\u9fa5A-Za-z0-9]{4,20})/g;

/** 北京时间小时（服务器 TZ 可能不是上海，显式换算） */
function beijingHour(now = Date.now()) {
return new Date(now + 8 * 3600 * 1000).getUTCHours();
}
/** 直播时段 19:00-22:59（码约 15 分钟有效，整点后最密集） */
function isLiveWindow(now = Date.now()) {
const h = beijingHour(now);
return h >= 19 && h <= 22;
}

/**
* 从一条聊天文本提取疑似兑换码。
* - 显式「兑换码 XXX」：任何时段都取
* - 整条消息就是 6-10 字中文：任何时段都取（玩家刷码的典型形态）
* - 句子中夹的 7-8 字中文词元：仅直播时段取，降低误抓
*/
function extractCodesFromText(text, { live = isLiveWindow()} = {}) {
const out = [];
if (typeof text!== "string" ||!text) return out;
const clean = text.replace(/<[^>]*>/g, " ").trim();
for (const m of clean.matchAll(EXPLICIT_RE)) out.push(m[1]);
// 整条刷码只在直播时段取：非直播时段世界频道多为闲聊，误抓率高
if (live && CODE_TOKEN_RE.test(clean) && !/[吗呢没]$|码出来|兑换|图纸/.test(clean)) out.push(clean);
if (live) {
for (const tok of clean.split(/[\s，。！？、；：,.!?;:|/\\()（）\[\]"'“”‘’]+/)) {
if (/^[\u4e00-\u9fa5]{7,8}$/.test(tok) && !/[吗呢没]$|码出来|兑换|图纸/.test(tok)) out.push(tok);
}
}
return [...new Set(out)];
}

/** 从 DS 27 块（或任意嵌套对象）收集聊天消息文本与 idx 范围 */
function collectMessages(node, acc = { texts: [], messages: [], maxIdx: 0, minIdx: 0 }, depth = 0) {
if (!node || typeof node!== "object" || depth > 6) return acc;
// IIMMsg 形状：有 content(8) 且有 roomType(6) 或 roomId(1)
if (typeof node["8"] === "string" && (node["6"]!== undefined || node["1"]!== undefined)) {
const rt = String(node["6"]?? "");
if (!rt || ROOM_TYPES.includes(rt)) {
acc.texts.push(node["8"]);
const idx = Number(node["11"]) || 0;
acc.messages.push({ text: node["8"], idx, roomId: node["1"] != null ? String(node["1"]) : rt });
if (idx > acc.maxIdx) acc.maxIdx = idx;
if (idx && (!acc.minIdx || idx < acc.minIdx)) acc.minIdx = idx;
}
return acc;
}
for (const v of Object.values(node)) {
if (v && typeof v === "object") collectMessages(v, acc, depth + 1);
}
return acc;
}

/** 解析任意响应/推送对象，返回疑似兑换码数组 */
function extractCodesFromPayload(payload, opts) {
const { texts} = collectMessages(payload);
const codes = new Set();
for (const t of texts) for (const c of extractCodesFromText(t, opts)) codes.add(c);
return { codes: [...codes], messageCount: texts.length};
}

/** 非显式候选至少要在几条不同消息里重复出现才算疑似直播码 */
const MIN_REPEAT = 3;

/**
* 对一批消息文本做候选频次统计。
* @returns {Array<{code:string,count:number,explicit:boolean}>} 按可信度排序
*   explicit（「兑换码 XXX」）最前，其次重复次数多的。
*/
function rankCandidates(texts, opts) {
const stat = new Map();
for (const item of texts || []) {
// 兼容纯文本与 {text, idx} 消息对象（idx 用于探针按新旧排序）
const t = typeof item === "string" ? item : item?.text;
if (typeof t !== "string") continue;
const idx = typeof item === "object" && item ? Number(item.idx) || 0 : 0;
const clean = t.replace(/<[^>]*>/g, " ").trim();
const explicit = new Set();
for (const m of clean.matchAll(EXPLICIT_RE)) explicit.add(m[1]);
for (const c of extractCodesFromText(t, opts)) {
const s = stat.get(c) || { code: c, count: 0, explicit: false, whole: false, newestIdx: 0 };
s.count++;
if (explicit.has(c)) s.explicit = true;
if (clean === c) s.whole = true; // 整条消息就是这个短语（玩家刷码形态）
if (idx > s.newestIdx) s.newestIdx = idx;
stat.set(c, s);
}
}
return [...stat.values()].sort((a, b) =>
Number(b.explicit) - Number(a.explicit) || b.count - a.count);
}

/**
* 换花广告标记（2026-12-25 实跑）：「花展换四组流萤」「双倍换桃云木香花」
* 这类交易广告会被多人重复刷，频次投票照样放行，入库后回 331 又按
* 小时码规则重试 12 次空烧。已兑换成功的 46 个真码无一含这些词；
* 显式「兑换码 XXX」仍放行，不怕真码撞词。
*/
const TRADE_MARKER_RE = /换|流萤|花展|双倍|每天|架子/;
function isTradeAd(code) {
return TRADE_MARKER_RE.test(String(code || ""));
}

/** 从排名里挑可入库的：显式标注，或重复 >= MIN_REPEAT 次且非换花广告 */
function acceptedCandidates(ranked, { minRepeat = MIN_REPEAT, cap = 5 } = {}) {
return (ranked || []).filter((r) => r.explicit || (r.count >= minRepeat && !isTradeAd(r.code))).slice(0, cap);
}

/**
* 探针层（2026-12-21）：历史窗冻结/消息稀疏时真码只出现 1 次，投票凑不满。
* 已知直播/周码均为 8 字诗意短语；闲聊短语多带人称/疑问/社交词。
* 整条 8 字且不含闲聊词的候选值得直接试兑一次定真伪，限量防误抓刷屏。
*/
const CHAT_MARKER_RE = /我|你|他|她|谁|吗|呢|没|不|别|要|想|求|加|好友|公会|谢谢|姐妹|下车|摸|宝|姐|哥|啊|呀|啦|了|的|是|在|有|花灵|搭子|渠道|区号|小号|大号/;
function isProbeCandidate(r) {
return !!r && r.whole && !r.explicit
&& /^[\u4e00-\u9fa5]{8}$/.test(r.code)
&& !CHAT_MARKER_RE.test(r.code)
&& !isTradeAd(r.code);
}
function probeCandidates(ranked, { cap = 3 } = {}) {
return (ranked || []).filter(isProbeCandidate)
.sort((a, b) => b.newestIdx - a.newestIdx || b.count - a.count)
.slice(0, cap);
}

/* ---------------- 进房扫描（节流） ---------------- */
// 状态必须按 session 隔离：双账号共用全局 channelRid 时会互相进对方的
// 频道房被拒 code=515（2026-12-21 实跑 36 次），全局节流也会让一号跳扫。
const sessionState = new WeakMap();
function stateOf(session) {
let st = sessionState.get(session);
if (!st) {
st = {
lastScanAt: 0,
lastIdxByRoom: new Map(),
channelRid: null,
pushTexts: 0, // 推送收到的聊天条数（诊断：历史窗不推进时推送是唯一实时源）
};
sessionState.set(session, st);
}
return st;
}
const state = { attached: new WeakSet() }; // 仅保留推送监听去重（按 session 对象）

/** 探针水位落盘：每房已处理的最大 idx，重启后只探新消息不探旧窗 */
function loadWatermark(roomId) {
try {
const v = require("./runstate").get(`wcMaxIdx:${roomId}`);
return v && Number(v.idx) ? Number(v.idx) : null;
} catch { return null; }
}
function saveWatermark(roomId, idx) {
try { require("./runstate").set(`wcMaxIdx:${roomId}`, { idx, at: Date.now() }); } catch {}
}

function scanIntervalMs(now = Date.now()) {
return isLiveWindow(now)? 60 * 1000: 15 * 60 * 1000;
}

/**
* 扫描世界频道历史消息并把新码入库。
* @returns {Promise<null|{rooms:number,messages:number,added:string[]}>} null=节流跳过
*/
async function scanWorldChat(session, log = () => {}, { force = false} = {}) {
if (!session?.ready || typeof session.send!== "function") return null;
const st = stateOf(session);
const now = Date.now();
if (!force && now - st.lastScanAt < scanIntervalMs(now)) return null;
st.lastScanAt = now;

const RC = require("./redeemcodes");
const before = new Set(RC.S.allCodes.all().map((c) => c.code));
const roomType2Rid = session.loginData?.["27"]?.["4"] || {};

// 频道房 rid 不在登录块里，先向服务器要（客户端 PChatChannelWorldPanel 同样做法）
// rid 按 session 存：双账号频道房不同，共用会进错房被拒 code=515。
if (!st.channelRid &&!roomType2Rid["6"]) {
try {
const r = await session.send("im.getChannelId", {}, 10000);
const rid = r?.["27"]?.["4"]?.["6"]?? session.loginData?.["27"]?.["4"]?.["6"];
if (rid!= null) st.channelRid = rid;
} catch (e) {
log(`[worldChat] getChannelId 失败（跳过频道房）：${String(e.message || e).slice(0, 80)}`);
}
}

let rooms = 0, maxIdxSeen = 0;
const allTexts = [];
const newMessages = []; // idx 超过落盘水位的消息（探针层只看这些）
for (const type of ROOM_TYPES) {
const rid = type === "6"? (st.channelRid?? roomType2Rid["6"]): roomType2Rid[type];
if (rid == null) continue;
const roomId = `${type}:${rid}`;
try {
// lastIdx 恒传 0 拉完整历史窗：频次投票需要整窗计数；传 maxIdx 时
// 19:34-19:36 三次扫描返回完全相同的 200 条，疑似窗口不推进。
const resp = await session.send("im.enter", { roomId, lastIdx: 0 }, 10000);
rooms++;
const { texts, messages: msgs, maxIdx, minIdx } = collectMessages(resp?.["27"]?? resp);
log(`[worldChat] 房 ${roomId} 历史 ${texts.length} 条 idx ${minIdx}-${maxIdx}`);
allTexts.push(...texts);
const wm = loadWatermark(roomId);
if (wm != null) {
for (const m of msgs) if (m.idx > wm) newMessages.push(m);
} // 首次无水位：只建基线不探旧窗，避免把历史闲聊批量试兑
if (maxIdx) saveWatermark(roomId, Math.max(maxIdx, wm || 0));
if (maxIdx > maxIdxSeen) maxIdxSeen = maxIdx;
if (maxIdx) st.lastIdxByRoom.set(roomId, maxIdx);
} catch (e) {
if (e?.code === "GS_RATE_LIMIT" || e?.code === "GS_SESSION_EXPIRED" || e?.code === "GS_STALE_SESSION") throw e;
log(`[worldChat] 进房 ${roomId} 失败：${String(e.message || e).slice(0, 80)}`);
}
}
const messages = allTexts.length;

// 频次投票：闲聊短语几乎不重复，真直播码会被多人刷。只入库显式标注或重复>=3 的。
const ranked = rankCandidates(allTexts);
const accepted = acceptedCandidates(ranked);
// 探针层：直播时段新消息里整条 8 字非闲聊候选，限量入库直接试兑定真伪。
const probes = isLiveWindow(now)
? probeCandidates(rankCandidates(newMessages)).filter((r) => !before.has(r.code))
: [];
const fresh = [...new Set([
...accepted.map((r) => r.code).filter((c) => !before.has(c)),
...probes.map((r) => r.code),
])];
if (ranked.length) {
const top = ranked.slice(0, 5).map((r) => `${r.code}×${r.count}${r.explicit ? "(显式)" : ""}`).join(" / ");
log(`[worldChat] 候选 ${ranked.length} 个，最高频：${top}`);
}
if (probes.length) {
log(`[worldChat] 探针候选 ${probes.length} 个（新消息 ${newMessages.length} 条）：${probes.map((r) => r.code).join(" / ")}`);
}
if (fresh.length) {
RC.upsertCodes(fresh.map((code) => ({ code, created_at: new Date().toISOString(), kind: "hourly", source: "worldchat" })));
log(`[worldChat] 世界频道抓到 ${fresh.length} 个新疑似兑换码：${fresh.join(" / ")}`);
}
return {
rooms, messages, added: fresh,
accepted: [...new Set([...accepted.map((r) => r.code), ...probes.map((r) => r.code)])],
probes: probes.map((r) => r.code),
ranked: ranked.slice(0, 10), maxIdx: maxIdxSeen, pushTexts: st.pushTexts,
};
}

/* ---------------- 立即兑换 ---------------- */
const REDEEM_CODE_TEXT = {
331: "码无效或不属于本区服",
333: "码不存在 / 未生效",
335: "码已被使用或已过期",
};
const redeeming = new Set();

/** 对刚抓到的新码立即兑换（不等 redeemCode 模块下一轮）。 */
async function redeemCodesNow(session, accountId, codes, log = () => {}) {
const accId = Number(accountId) || 0;
if (!session?.ready || !accId || !codes?.length) return { ok: 0, fail: 0 };
const RC = require("./redeemcodes");
let ok = 0, fail = 0;
for (const code of codes) {
const rkey = `${accId}:${code}`; // 按账号去重，双账号可同时兑同一码
if (redeeming.has(rkey)) continue;
if (typeof RC.shouldTry === "function" && !RC.shouldTry(accId, code)) continue; // 过期/已兑/永久失败不试
redeeming.add(rkey);
try {
await session.send("redeem.useCode", { code }, 15000);
RC.recordAttempt(accId, code, "success", "兑换成功");
ok++;
log(`[worldChat] ${code} → 兑换成功`);
} catch (e) {
const codeNum = Number(e?.detail?.code) || 0;
const hint = REDEEM_CODE_TEXT[codeNum] || "";
RC.recordAttempt(accId, code, "failed",
`${String(e?.message || e).slice(0, 160)}${hint ? " / " + hint : ""}`);
fail++;
log(`[worldChat] ${code} → 兑换失败${codeNum ? ` code=${codeNum}${hint ? " " + hint : ""}` : ""}`);
} finally {
redeeming.delete(rkey);
}
}
return { ok, fail };
}

/**
* 监听网关推送（im_onMsg），实时解析新消息中的兑换码入库并立即兑换。
* 同一 session 只挂一次。只读，不发言。
* 推送是逐条来的：非显式候选在 15 分钟窗口内累积到 MIN_REPEAT 次才入库，
* 避免单条闲聊短语误抓（首晚实跑教训）。
*/
function attachPushListener(session, log = () => {}, onFresh = null) {
if (!session || typeof session.on!== "function" || state.attached.has(session)) return false;
state.attached.add(session);
const seen = new Map(); // code -> {count, lastAt, done}
const handle = (payload) => {
try {
let obj = payload;
// 网关二进制帧以 Buffer 抛出，先按 utf8 JSON 尝试解码
if (Buffer.isBuffer(payload)) { try { obj = JSON.parse(payload.toString("utf8"));} catch { return;}}
else if (typeof payload === "string") { try { obj = JSON.parse(payload);} catch { return;}}
if (!obj || typeof obj!== "object") return;
// 服务端主动请求帧形状 {e:"request", d:{...}}，解包到 d
if (obj.e === "request" && obj.d && typeof obj.d === "object") obj = obj.d;
const { texts} = collectMessages(obj);
if (!texts.length) return;
stateOf(session).pushTexts += texts.length;
const now = Date.now();
const ready = [];
for (const r of rankCandidates(texts)) {
const s = seen.get(r.code) || { count: 0, lastAt: 0, done: false };
if (now - s.lastAt > 15 * 60 * 1000) { s.count = 0; s.done = false; }
s.count += r.count;
s.lastAt = now;
seen.set(r.code, s);
// 探针层：直播时段整条 8 字非闲聊候选出现一次即试兑（见 isProbeCandidate）
const probe = isLiveWindow(now) && isProbeCandidate(r);
if (!s.done && (r.explicit || ((s.count >= MIN_REPEAT || probe) && !isTradeAd(r.code)))) { s.done = true; ready.push(r.code); }
}
if (seen.size > 500) { // 防无限增长：清掉过期项
for (const [k, v] of seen) if (now - v.lastAt > 15 * 60 * 1000) seen.delete(k);
}
if (!ready.length) return;
const RC = require("./redeemcodes");
const before = new Set(RC.S.allCodes.all().map((c) => c.code));
const fresh = ready.filter((c) =>!before.has(c)).slice(0, 5);
if (fresh.length) {
RC.upsertCodes(fresh.map((code) => ({ code, created_at: new Date().toISOString(), kind: "hourly", source: "worldchat" })));
log(`[worldChat] 推送消息抓到 ${fresh.length} 个新疑似兑换码：${fresh.join(" / ")}`);
}
// 码表全局共享：码可能已被另一个账号先入库，本账号还没试过也要立即兑
// （redeemCodesNow 内 shouldTry 按账号状态/过期过滤，已兑的不会重复试）
if (onFresh) Promise.resolve(onFresh(ready.slice(0, 5))).catch(() => {});
} catch { /* 推送解析失败不影响托管 */ }
};
session.on("push", handle);
session.on("event", handle);
return true;
}

/* ---------------- 直播时段后台扫描 ---------------- */
const scannerSessions = new WeakSet();

/**
* 会话一连上就启动后台扫描（不等 redeemCode 模块排到，模块一轮要几分钟，
* 且进程可能中途被重启）。直播时段每 60 秒扫一次 + 推送实时解析，
* 抓到新码立即兑换。同一 session 只启动一次；session 关闭后自停。
*/
function startLiveScanner(session, accountId, log = () => {}) {
if (!session || typeof session.send !== "function" || scannerSessions.has(session)) return false;
scannerSessions.add(session);
let busy = false;
const tick = async () => {
if (busy || session.closed || !session.ready || !isLiveWindow()) return;
busy = true;
try {
const scan = await scanWorldChat(session, log, { force: true });
if (scan) log(`[worldChat] 后台扫描 ${scan.rooms} 个房，消息 ${scan.messages} 条，新码 ${scan.added.length} 个，maxIdx=${scan.maxIdx}，推送累计 ${scan.pushTexts ?? 0} 条`);
if (scan?.accepted?.length) await redeemCodesNow(session, accountId, scan.accepted, log);
} catch (e) {
log(`[worldChat] 后台扫描失败：${String(e?.message || e).slice(0, 80)}`);
} finally { busy = false; }
};
attachPushListener(session, log, (fresh) => redeemCodesNow(session, accountId, fresh, log));
const timer = setInterval(() => {
if (session.closed) { clearInterval(timer); return; }
tick();
}, 60 * 1000);
if (typeof timer.unref === "function") timer.unref();
log("[worldChat] 直播时段后台扫描已启动（19-22 点每 60 秒，抓到即兑）");
// 连上先扫一次不等 60 秒，但延迟 15 秒避开登录/首模块竞态
//（19:33 首扫与会话恢复撞车，getChannelId 被拒 code=5000）。
const first = setTimeout(tick, 15000);
if (typeof first.unref === "function") first.unref();
return true;
}

module.exports = {
ROOM_TYPES, MIN_REPEAT, beijingHour, isLiveWindow,
extractCodesFromText, collectMessages, extractCodesFromPayload,
rankCandidates, acceptedCandidates, isProbeCandidate, probeCandidates, isTradeAd,
scanWorldChat, attachPushListener, redeemCodesNow, startLiveScanner,
_state: state,
};
