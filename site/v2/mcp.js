"use strict";
/**
 * v2/mcp.js — MCP（Model Context Protocol）Streamable HTTP 子集
 *
 * 借鉴 QQ 农场项目的双入口设计：Web 控制台给人用，MCP 工具给 AI 客户端用。
 * 实现 initialize / ping / tools/list / tools/call（无状态 JSON-RPC，
 * 不做 SSE 会话流——工具均为短请求，够用且简单）。
 *
 * 鉴权：Authorization: Bearer <令牌>，令牌首次启动生成到
 * data/mcp-token（权限 0600），与农场项目 data/token 同一做法。
 * 服务只绑 127.0.0.1，令牌不进仓库、不打日志。
 */
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const TOKEN_FILE = process.env.GARDEN_MCP_TOKEN_FILE ||
  path.join(__dirname, "..", "data", "mcp-token");

function loadOrCreateToken() {
  try {
    const t = fs.readFileSync(TOKEN_FILE, "utf8").trim();
    if (t) return t;
  } catch { /* 首次生成 */ }
  const token = crypto.randomBytes(24).toString("hex");
  fs.mkdirSync(path.dirname(TOKEN_FILE), { recursive: true });
  fs.writeFileSync(TOKEN_FILE, token + "\n", { mode: 0o600 });
  try { fs.chmodSync(TOKEN_FILE, 0o600); } catch { /* Windows 无权限位 */ }
  return token;
}

const PROTOCOL_VERSION = "2025-03-26";

function makeMcpHandler({ tools, version }) {
  const token = loadOrCreateToken();
  const rpcError = (id, code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });
  const rpcResult = (id, result) => ({ jsonrpc: "2.0", id, result });

  return async function handleMcp(req, res, readJsonBody) {
    const authz = String(req.headers.authorization || "");
    const given = authz.replace(/^Bearer\s+/i, "");
    const a = Buffer.from(given);
    const b = Buffer.from(token);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      res.writeHead(401, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(rpcError(null, -32001, "unauthorized: 需要 Bearer 令牌（见 data/mcp-token）")));
      return;
    }
    let msg;
    try {
      msg = await readJsonBody(req);
    } catch {
      res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(rpcError(null, -32700, "parse error")));
      return;
    }
    const send = (obj, status = 200) => {
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(obj));
    };
    // 通知（无 id）直接 202
    if (msg.id == null && typeof msg.method === "string" && msg.method.startsWith("notifications/")) {
      res.writeHead(202).end();
      return;
    }
    const id = msg.id ?? null;
    try {
      switch (msg.method) {
        case "initialize":
          return send(rpcResult(id, {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: { name: "garden-world-idle", version },
          }));
        case "ping":
          return send(rpcResult(id, {}));
        case "tools/list":
          return send(rpcResult(id, {
            tools: [...tools.values()].map((t) => ({
              name: t.name, description: t.description, inputSchema: t.inputSchema,
            })),
          }));
        case "tools/call": {
          const tool = tools.get(msg.params?.name);
          if (!tool) return send(rpcError(id, -32602, `unknown tool: ${msg.params?.name}`));
          try {
            const out = await tool.run(msg.params?.arguments || {});
            return send(rpcResult(id, {
              content: [{ type: "text", text: JSON.stringify(out, null, 2) }],
              structuredContent: out,
              isError: false,
            }));
          } catch (e) {
            return send(rpcResult(id, {
              content: [{ type: "text", text: `错误：${e.message}` }],
              isError: true,
            }));
          }
        }
        default:
          return send(rpcError(id, -32601, `method not found: ${msg.method}`));
      }
    } catch (e) {
      return send(rpcError(id, -32603, e.message), 500);
    }
  };
}

module.exports = { makeMcpHandler, TOKEN_FILE };
