"use strict";
/**
 * v2/http.js — 2.0 后端 HTTP 基础层
 * 小型声明式路由 + 统一响应信封 + 统一错误格式，零依赖。
 *
 * 成功：{ ok: true,  data: ... }
 * 失败：{ ok: false, error: { code, message } }（HTTP 状态码同步）
 */
const fs = require("node:fs");
const path = require("node:path");

class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
const badRequest = (msg) => new ApiError(400, "BAD_REQUEST", msg);
const unauthorized = (msg = "请先登录") => new ApiError(401, "UNAUTHORIZED", msg);
const forbidden = (msg = "无权限") => new ApiError(403, "FORBIDDEN", msg);
const notFound = (msg = "不存在") => new ApiError(404, "NOT_FOUND", msg);
const conflict = (msg) => new ApiError(409, "CONFLICT", msg);

function sendJson(res, status, obj, headers = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    ...headers,
  });
  res.end(body);
}
const ok = (res, data, headers) => sendJson(res, 200, { ok: true, data }, headers);

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 1 << 20) throw new ApiError(413, "TOO_LARGE", "请求体过大");
    chunks.push(c);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw badRequest("JSON 解析失败");
  }
}

/**
 * 路由表：route("GET", "/api/v2/accounts/:id/config", handler)
 * handler(ctx) 其中 ctx = { req, res, url, params, query, body(), user }
 */
class Router {
  constructor() {
    this.routes = [];
  }
  add(method, pattern, handler) {
    const keys = [];
    const re = new RegExp(
      "^" +
        pattern.replace(/:[^/]+/g, (m) => {
          keys.push(m.slice(1));
          return "([^/]+)";
        }) +
        "$"
    );
    this.routes.push({ method, pattern, re, keys, handler });
    return this;
  }
  get(p, h) { return this.add("GET", p, h); }
  post(p, h) { return this.add("POST", p, h); }
  put(p, h) { return this.add("PUT", p, h); }
  delete(p, h) { return this.add("DELETE", p, h); }

  /** 命中返回 true；未命中返回 false 交给静态文件等后续处理 */
  async handle(req, res, url) {
    const p = url.pathname;
    let pathMatched = false;
    for (const r of this.routes) {
      const m = p.match(r.re);
      if (!m) continue;
      pathMatched = true;
      if (r.method !== req.method) continue;
      const params = {};
      r.keys.forEach((k, i) => (params[k] = decodeURIComponent(m[i + 1])));
      const ctx = {
        req, res, url, params,
        query: url.searchParams,
        body: () => readJson(req),
      };
      await r.handler(ctx);
      return true;
    }
    if (pathMatched) throw new ApiError(405, "METHOD_NOT_ALLOWED", "method not allowed");
    return false;
  }
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

/** 从 root 目录提供静态文件；relPath 已去掉挂载前缀。防目录穿越。 */
function serveStatic(res, root, relPath) {
  const rel = relPath === "/" || relPath === "" ? "/index.html" : relPath;
  const file = path.join(root, path.normalize(rel));
  if (!file.startsWith(root)) {
    res.writeHead(403).end("forbidden");
    return true;
  }
  let buf;
  try {
    buf = fs.readFileSync(file);
  } catch {
    return false;
  }
  res.writeHead(200, {
    "Content-Type": MIME[path.extname(file)] ?? "application/octet-stream",
    "Content-Length": buf.length,
    "Cache-Control": "no-store",
  });
  res.end(buf);
  return true;
}

module.exports = {
  ApiError, badRequest, unauthorized, forbidden, notFound, conflict,
  sendJson, ok, readJson, Router, serveStatic,
};
