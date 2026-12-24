// 假 OFM 独立服务：只实现桥接插件真正依赖的那几个接口。
// 判据与上游 3.2.6 实测一致（/health 的 service 字段、/v1/models 的 x_ofm_* 字段、
// /api/management/summary 与 /stats 需要 Bearer、/api/management/session 用 key 换 cookie）。
import http from "node:http";

export const FAKE_KEY = "sk-fake-ofm-key";
/** 上游控制台会话 cookie（桥页代理要原样转发它） */
export const UPSTREAM_COOKIE = "ofm_console=upstream-session-1";

const MODELS = [
  {
    id: "big-pickle",
    object: "model",
    owned_by: "our-free-model",
    max_output_tokens: 131072,
    reasoning: true,
    context_window: 262144,
    x_ofm_efforts: ["light", "balanced", "deep"],
    x_ofm_effort_default: "balanced",
    x_ofm_capabilities: ["chat", "vision"],
  },
  {
    id: "deepseek-v4.1-flash-free",
    object: "model",
    owned_by: "our-free-model",
    max_output_tokens: 65536,
    reasoning: false,
    context_window: 131072,
    x_ofm_efforts: [],
    x_ofm_capabilities: ["chat"],
  },
];

const SUMMARY = {
  product: "our-free-model-standalone",
  version: "3.2.6",
  dataDir: "/tmp/ofm-home",
  baseUrl: "http://127.0.0.1:18910",
  capabilities: { anonymous: true, kilo: true, eac: true, accountChannels: true, webUi: true },
  catalog: MODELS.map((m) => ({ id: m.id, name: m.id, channel: "anonymous", routable: true })),
  channels: { state: "ready", error: "", accounts: [{ id: "a1" }, { id: "a2" }], providers: { trae: { needsReauth: false }, cline: { needsReauth: false } } },
  eacAuth: { available: true, authorized: false, login: "" },
  settings: { forwardKey: FAKE_KEY },
};

const STATS = {
  requests: 7,
  turns: 5,
  days: [{ date: "2026-12-23", requests: 2 }, { date: "2026-12-24", requests: 5 }],
  grand: { input: 1200, output: 800, reasoning: 0, calls: 7, failed: 1 },
  savings: { percent: 0 },
  health: { 7: null, 14: null, 30: null },
};

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(body) });
  res.end(body);
}

export function startFakeOfm({ port = 0, key = FAKE_KEY } = {}) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || "127.0.0.1"}`);
    const auth = String(req.headers.authorization || "");
    const bearer = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    const p = url.pathname;

    if (p === "/health") {
      return json(res, 200, { ok: true, service: "our-free-model-standalone", product: "standalone", version: "3.2.6", capabilities: SUMMARY.capabilities });
    }
    if (p === "/api/management/session" && req.method === "POST") {
      let raw = "";
      req.on("data", (d) => (raw += d));
      req.on("end", () => {
        let body = {};
        try { body = JSON.parse(raw || "{}"); } catch { /* 坏 body */ }
        if (body.key !== key) return json(res, 403, { error: "bad key" });
        res.writeHead(204, { "set-cookie": `${UPSTREAM_COOKIE}; Path=/; HttpOnly; SameSite=Lax` });
        return res.end();
      });
      return;
    }
    // 控制台路径走 cookie 会话（真上游如此），推理与管理接口走 Bearer
    if (p === "/" || p === "/assets/app.js") {
      if (!String(req.headers.cookie || "").includes(UPSTREAM_COOKIE)) {
        return json(res, 401, { error: "需要管理会话 cookie" });
      }
      if (p === "/assets/app.js") {
        res.writeHead(200, { "content-type": "text/javascript; charset=utf-8" });
        return res.end("console.log('ofm');");
      }
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": "default-src 'self'; frame-ancestors 'none'",
        "x-frame-options": "DENY",
      });
      return res.end("<!doctype html><html><body><div id=app>OFM 控制台</div></body></html>");
    }
    if (!bearer || bearer !== key) return json(res, 401, { error: { message: "unauthorized" } });

    if (p === "/v1/models") return json(res, 200, { object: "list", data: MODELS });
    if (p === "/api/management/summary") return json(res, 200, SUMMARY);
    if (p === "/api/management/stats") return json(res, 200, STATS);
    if (p === "/v1/chat/completions" && req.method === "POST") {
      let raw = "";
      req.on("data", (d) => (raw += d));
      req.on("end", () => {
        let body = {};
        try { body = JSON.parse(raw || "{}"); } catch { /* 坏 body */ }
        return json(res, 200, {
          id: "chatcmpl-fake",
          object: "chat.completion",
          model: body.model,
          choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        });
      });
      return;
    }
    return json(res, 404, { detail: "Not Found" });
  });

  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => {
      const real = server.address().port;
      resolve({
        url: `http://127.0.0.1:${real}`,
        port: real,
        key,
        close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r(true)); }),
      });
    });
  });
}
