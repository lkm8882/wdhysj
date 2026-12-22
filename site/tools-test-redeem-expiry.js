"use strict";
/**
 * 兑换码分类/过期/双账号共享离线测试（不发游戏请求）。
 * 用临时账号 id + 唯一测试码，测后清理，不污染真实账号/码表。
 */
const RC = require("./lib/redeemcodes");
const { db } = require("./lib/db");

const ACC_A = 999991;
const ACC_B = 999992;
const TAG = "测试码过期分类";
const codes = {
  longOld: `${TAG}长期旧码`,
  weeklyOld: `${TAG}周码旧码`,
  weeklyNew: `${TAG}周码新码`,
  hourlyOld: `${TAG}小时旧码`,
  hourlyNew: `${TAG}小时新码`,
  unknownOld: `${TAG}未知旧码`,
  shared: `${TAG}共享新码`,
};
let fail = 0;
const ok = (c, m) => { console.log(`  [${c ? "PASS" : "FAIL"}] ${m}`); if (!c) fail++; };

function cleanup() {
  for (const code of Object.values(codes)) {
    db.prepare("DELETE FROM game_redeem_attempts WHERE code = ?").run(code);
    db.prepare("DELETE FROM game_redeem_codes WHERE code = ?").run(code);
  }
}

cleanup();
const nowMs = Date.now();
const iso = (ms) => new Date(ms).toISOString();
RC.upsertCodes([
  { code: codes.longOld, kind: "long", source: "manual", created_at: iso(nowMs - 90 * 86400e3) },
  { code: codes.weeklyOld, kind: "weekly", source: "taptap", created_at: iso(nowMs - 10 * 86400e3) },
  { code: codes.weeklyNew, kind: "weekly", source: "taptap", created_at: iso(nowMs) },
  { code: codes.hourlyOld, kind: "hourly", source: "worldchat", created_at: iso(nowMs - 3 * 86400e3) },
  { code: codes.hourlyNew, kind: "hourly", source: "worldchat", created_at: iso(nowMs) },
  { code: codes.unknownOld, created_at: iso(nowMs - 40 * 86400e3) },
  { code: codes.shared, kind: "hourly", source: "worldchat", created_at: iso(nowMs) },
]);

// 分类推断（历史码）：晚间入库=小时码、周三上午=周码
ok(RC.classifyCode({ createdMs: Date.parse("2026-12-19T20:01:37+08:00") }) === "hourly", "19-22点入库推断为小时码");
ok(RC.classifyCode({ createdMs: Date.parse("2026-12-02T10:34:54+08:00") }) === "weekly", "周三上午入库推断为周码");
ok(RC.expiryFor("long", nowMs) === null, "长期码永不过期");

// 过期判断
const row = (c) => RC.S.codeByCode.get(c);
ok(!RC.isExpiredRow(row(codes.longOld)), "90天前的长期码未过期");
ok(RC.isExpiredRow(row(codes.weeklyOld)), "10天前的周码已过期");
ok(!RC.isExpiredRow(row(codes.weeklyNew)), "新周码未过期");
ok(RC.isExpiredRow(row(codes.hourlyOld)), "3天前的小时码已过期");
ok(!RC.isExpiredRow(row(codes.hourlyNew)), "新小时码未过期");
ok(RC.isExpiredRow(row(codes.unknownOld)), "40天前的未知码已过期");

// 新账号只试未过期码
const pendingA = RC.unusedCodesForAccount(ACC_A).map((c) => c.code);
for (const c of [codes.longOld, codes.weeklyNew, codes.hourlyNew, codes.shared]) {
  ok(pendingA.includes(c), `新账号待试含未过期码 ${c}`);
}
for (const c of [codes.weeklyOld, codes.hourlyOld, codes.unknownOld]) {
  ok(!pendingA.includes(c), `新账号待试不含过期码 ${c}`);
}

// 双账号共享：A 兑成功后 B 仍可试；B 兑成功后两人都不再试
RC.recordAttempt(ACC_A, codes.shared, "success", "兑换成功");
ok(!RC.shouldTry(ACC_A, codes.shared), "A 成功后不再试共享码");
ok(RC.shouldTry(ACC_B, codes.shared), "B 仍可试 A 已兑的共享码（码表全局共享、状态按账号）");
RC.recordAttempt(ACC_B, codes.shared, "success", "兑换成功");
ok(!RC.shouldTry(ACC_B, codes.shared), "B 成功后不再试共享码");

// 永久失败（335）不再重试；333 未生效在过期前可重试
RC.recordAttempt(ACC_A, codes.weeklyNew, "failed", "服务器拒绝请求（code=335 args=[]） / 码已被使用或已过期");
ok(!RC.shouldTry(ACC_A, codes.weeklyNew), "335 永久失败不再重试");
ok(RC.shouldTry(ACC_B, codes.weeklyNew), "A 的 335 不影响 B 试同一码");
RC.recordAttempt(ACC_A, codes.hourlyNew, "failed", "服务器拒绝请求（code=333 args=[]） / 码不存在 / 未生效");
ok(RC.shouldTry(ACC_A, codes.hourlyNew), "333 未生效在过期前可重试");

// 小时码 331 临时无效可重试（2026-12-22 官方 21 点码实测：先 331 后可用并延长）；
// 长期码 331（渠道专属）与小时码 335 仍永久
RC.recordAttempt(ACC_B, codes.hourlyNew, "failed", "服务器拒绝请求（code=331 args=[]） / 码无效或不属于本区服");
ok(RC.shouldTry(ACC_B, codes.hourlyNew), "小时码 331 在过期前可重试");
db.prepare("UPDATE game_redeem_attempts SET fail_count = 3 WHERE account_id = ? AND code = ?").run(ACC_B, codes.hourlyNew);
ok(RC.shouldTry(ACC_B, codes.hourlyNew), "小时码 331 旧记录 fail_count 已拉满仍可重试");
RC.recordAttempt(ACC_A, codes.longOld, "failed", "服务器拒绝请求（code=331 args=[]） / 码无效或不属于本区服");
ok(!RC.shouldTry(ACC_A, codes.longOld), "长期码 331 永久失败不再重试");
const hourly335 = `${TAG}小时335码`;
RC.upsertCodes([{ code: hourly335, kind: "hourly", source: "worldchat", created_at: iso(nowMs) }]);
RC.recordAttempt(ACC_B, hourly335, "failed", "服务器拒绝请求（code=335 args=[]） / 码已被使用或已过期");
ok(!RC.shouldTry(ACC_B, hourly335), "小时码 335 永久失败不再重试");
db.prepare("DELETE FROM game_redeem_attempts WHERE code = ?").run(hourly335);
db.prepare("DELETE FROM game_redeem_codes WHERE code = ?").run(hourly335);

// 视图含分类与过期统计
const view = RC.listForAccount(ACC_A);
const sharedRow = view.codes.find((c) => c.code === codes.shared);
ok(sharedRow.kind === "hourly" && sharedRow.expired === false, "视图含 kind/expired");
ok(view.summary.expired >= 3, `视图过期计数 ${view.summary.expired} >= 3`);

cleanup();
console.log(`\n==== 结果：${fail === 0 ? "全部通过" : fail + " 项失败"} ====`);
process.exit(fail === 0 ? 0 : 1);
