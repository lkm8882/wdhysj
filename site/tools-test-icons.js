"use strict";
/* icons.js 回归：无素材优雅降级、映射结构、静态文件防穿越/只放 png */
const assert = require("node:assert");
const icons = require("./lib/icons");

const m = icons.iconMap();
assert.strictEqual(typeof m.available, "boolean");
for (const k of ["items", "flowers", "seeds", "resources"])
  assert.ok(m[k] && typeof m[k] === "object", k);
if (m.available) {
  assert.ok(Object.keys(m.items).length > 0, "有素材时 items 非空");
  for (const v of Object.values(m.items))
    assert.ok(v.startsWith("/game-assets/") && v.endsWith(".png"), v);
} else {
  assert.deepStrictEqual(m.items, {});
}

const fakeRes = () => ({
  status: null, headers: null, body: null,
  writeHead(s, h) { this.status = s; this.headers = h; },
  end(b) { this.body = b; },
});
// 非 png / 穿越 / 不存在一律不提供
assert.strictEqual(icons.serveAsset(fakeRes(), "/game-assets/apk-catalog.json"), false);
assert.strictEqual(icons.serveAsset(fakeRes(), "/game-assets/../lib/icons.js"), false);
assert.strictEqual(icons.serveAsset(fakeRes(), "/game-assets/%2e%2e/%2e%2e/etc/passwd.png"), false);
assert.strictEqual(icons.serveAsset(fakeRes(), "/game-assets/nope/missing.png"), false);
assert.strictEqual(icons.serveAsset(fakeRes(), "/other/x.png"), false);

if (m.available) {
  const url = m.items[Object.keys(m.items)[0]];
  const res = fakeRes();
  assert.strictEqual(icons.serveAsset(res, url), true);
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.headers["Content-Type"], "image/png");
  assert.match(res.headers["Cache-Control"], /max-age=604800/);
  assert.ok(res.body.length > 0);
}
console.log("icons ok (available=" + m.available + ")");
