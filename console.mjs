// console.mjs —— OFM 控制台的「本机桥页」代理：让 Magpie 侧栏页能直接开出上游后台。
//
// 为什么需要它：上游的控制台只认自己发的 HttpOnly 会话 cookie，而换会话要
// `POST /api/management/session {key}` —— key 在服务的数据目录里，浏览器不该拿到。
// mu-zi-lee 的适配插件为此专门起了一个一次性链接服务；我们更进一步：
// 这个代理固定监听 `127.0.0.1:<consolePort>`，并声明成 `magpie.page.service`，
// 于是 `magpie web` 的公网入口会把侧栏页的请求转进来，手机/远程也能进后台。
//
// 信任边界（重要）：
//   · 只监听回环；对外可达性完全由 Magpie 自己的 web 鉴权决定（不是匿名公网服务）。
//   · 只放行控制台需要的路径（`/`、`/assets/**`、`/static/**`、顶层 hash 资源、
//     `/api/management/**`），**不代理 `/v1/**`** —— 推理走 Magpie 供应商通道，
//     免得这个口变成第二个免鉴权网关。
//   · 上游响应里的 `set-cookie` 一律剥掉（会话由本代理管理），
//     `frame-ancestors` / `X-Frame-Options` 剥掉（否则嵌不进 Magpie 侧栏页）。
import http from "node:http";
import crypto from "node:crypto";

const COOKIE = "ofmb";
const SESSION_MS = 8 * 3600_000;
const TICKET_MS = 10 * 60_000;
const MAX_SESSIONS = 32;
const MAX_TICKETS = 64;

const ALLOW = [
  /^\/$/,
  /^\/index\.html$/,
  /^\/favicon\.ico$/,
  /^\/assets\/[\w./-]+$/,
  /^\/static\/[\w./-]+$/,
  /^\/[\w.-]+\.(?:js|css|svg|png|jpg|webp|ico|woff2?|json|html)$/i,
  /^\/api\/management\/[\w./-]+$/,
];
// 这些上游接口不该经桥页调用（换会话只能由代理自己做）
const DENY = new Set(["/api/management/session"]);

function str(v) {
  return typeof v === "string" ? v.trim() : "";
}

export function isAllowedPath(pathname) {
  if (DENY.has(pathname)) return false;
  return ALLOW.some((re) => re.test(pathname));
}

/** 上游 set-cookie → 我们自己的会话 cookie 时需要的最小改写。 */
export function rewriteCookieForOurSide(raw, { secure }) {
  const pair = String(raw || "").split(";")[0];
  if (!pair || !pair.includes("=")) return "";
  const attrs = ["Path=/", "HttpOnly", `SameSite=${secure ? "None" : "Lax"}`, `Max-Age=${Math.floor(SESSION_MS / 1000)}`];
  if (secure) attrs.push("Secure");
  return `${pair}; ${attrs.join("; ")}`;
}

export function createConsoleProxy({
  port = 0,
  upstream,
  getKey,
  host = "127.0.0.1",
  log = () => {},
  sessionMs = SESSION_MS,
  server = http,
  corsOrigins = [],
} = {}) {
  const up = new URL(String(upstream).replace(/\/+$/, "") + "/");
  const sessions = new Map(); // id -> { cookie, until }
  const tickets = new Map(); // token -> until
  let defaultSession = null; // { cookie, until } —— 供代理链剥掉 Set-Cookie 时复用
  let closed = false;

  const prune = () => {
    const now = Date.now();
    for (const [k, v] of sessions) if (v.until <= now) sessions.delete(k);
    for (const [k, until] of tickets) if (until <= now) tickets.delete(k);
  };

  function cookieOf(req) {
    const raw = str(req.headers.cookie);
    for (const part of raw.split(/;\s*/)) {
      if (part.startsWith(`${COOKIE}=`)) return part.slice(COOKIE.length + 1);
    }
    return "";
  }

  function send(res, code, headers, body) {
    res.writeHead(code, { "cache-control": "no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff", ...headers });
    res.end(body);
  }

  const fail = (res, code, msg) => send(res, code, { "content-type": "text/plain; charset=utf-8" }, msg);

  // Magpie 把插件页放进 sandbox="allow-scripts …"（没有 allow-same-origin）的 iframe，
  // 文档是 opaque origin（实测 self.origin === "null"），此时控制台 SPA 的每个 fetch
  // 都算跨源：没有 CORS 许可就全部 "Failed to fetch"（实测），侧栏只剩白屏。
  // 所以桥页必须自己发 CORS 头 —— 会话仍由本代理在服务端注入，浏览器不需要拿到 cookie。
  // 只放行沙箱（null）、回环源与选项里显式加的源，别把它开成任意网页可读的本地接口。
  const extraOrigins = new Set((Array.isArray(corsOrigins) ? corsOrigins : String(corsOrigins).split(","))
    .map((x) => String(x).trim().replace(/\/+$/, "")).filter(Boolean));
  const LOOPBACK_ORIGIN = /^https?:\/\/(?:127(?:\.\d+){3}|localhost|\[::1\])(?::\d{1,5})?$/i;
  function corsHeaders(req) {
    const o = str(req.headers.origin);
    if (!o) return {};
    const allowed = o === "null" || LOOPBACK_ORIGIN.test(o) || extraOrigins.has(o.replace(/\/+$/, ""));
    if (!allowed) return { vary: "Origin" };
    const h = {
      "access-control-allow-origin": o,
      "access-control-allow-credentials": "true",
      "access-control-allow-methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
      "access-control-max-age": "600",
      vary: "Origin",
    };
    const rh = str(req.headers["access-control-request-headers"]);
    if (rh) h["access-control-allow-headers"] = rh;
    return h;
  }

  async function upstreamSession() {
    const key = str(typeof getKey === "function" ? await getKey() : getKey);
    if (!key) throw new Error("拿不到 OFM 的管理密钥（服务数据目录 settings.json）");
    const res = await fetch(`${up.origin}/api/management/session`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: up.origin },
      body: JSON.stringify({ key }),
      redirect: "error",
      signal: AbortSignal.timeout(6000),
    }).catch((e) => {
      throw new Error(`建立管理会话失败：${e?.message ?? e}`);
    });
    const cookie = str(res.headers.get("set-cookie")).split(";")[0];
    await res.body?.cancel?.().catch(() => {});
    if (!res.ok || !cookie) throw new Error(`建立管理会话被拒（HTTP ${res.status}）`);
    return { cookie, until: Date.now() + sessionMs };
  }

  async function mintSession() {
    const s = await upstreamSession();
    if (sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
    const id = crypto.randomBytes(24).toString("base64url");
    sessions.set(id, s);
    return id;
  }

  // 公网经过 Magpie 的 /_magpie/service 代理时，外层会把 Set-Cookie 与 Location 剥掉，
  // 浏览器侧拿不到 ofmb cookie，导致每次请求都像「无会话」。这里缓存一个默认上游管理会话，
  // 无 cookie 时直接复用，保证点开侧栏即直达后台（本地桌面与公网行为一致）。
  async function defaultUpstreamSession() {
    if (defaultSession && defaultSession.until > Date.now()) return defaultSession;
    defaultSession = await upstreamSession();
    return defaultSession;
  }

  const INTERSTITIAL = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>进入 OFM 控制台</title>
<style>body{font:14px/1.7 system-ui,sans-serif;margin:28px;color:#111}button{font:inherit;padding:8px 16px;cursor:pointer}</style>
</head><body><h3>Our Free Model 控制台</h3><p>点击下方按钮，用本机服务的管理会话进入后台（账号、渠道、积分、日志都在这里）。</p>
<form method="post" action="/enter"><button type="submit">进入控制台</button></form>
<p><sub>桥页只监听回环地址；对外可达性由 Magpie 自身的访问控制决定。</sub></p></body></html>`;

  const proxy = (req, res, session, secure) => {
    const target = new URL(req.url, `http://${req.headers.host || "127.0.0.1"}`);
    if (!isAllowedPath(target.pathname)) return fail(res, 404, "桥页只提供 OFM 管理控制台（/v1 推理请走 Magpie 供应商）");
    const headers = {
      host: up.host,
      origin: up.origin,
      referer: `${up.origin}/`,
      "sec-fetch-site": "same-origin",
      cookie: session.cookie,
    };
    for (const name of ["content-type", "accept", "accept-language", "user-agent", "content-length"]) {
      if (req.headers[name]) headers[name] = req.headers[name];
    }
    const upUrl = new URL(target.pathname + target.search, up.origin);
    upUrl.searchParams.delete("ofmb");
    const out = http.request(upUrl, { method: req.method, headers }, (back) => {
      const passed = {};
      for (const name of ["content-type", "content-length", "x-content-type-options", "content-security-policy"]) {
        const v = back.headers[name];
        if (!v) continue;
        passed[name] = name === "content-security-policy"
          ? String(v).split(";").filter((d) => !/^\s*(frame-ancestors|base-uri)\s/i.test(d)).join(";")
          : v;
      }
      passed["cache-control"] = "no-store";
      Object.assign(passed, corsHeaders(req));
      // 上游 CSP 的 frame-ancestors 已在上面剥掉；这里不能再设 X-Frame-Options: SAMEORIGIN，
      // 否则桌面窗口里侧栏 iframe 从 8802 域加载 18911（跨域）会被浏览器拒绝。
      // 桥页只监听回环、只放行控制台路径，对外可达性由 Magpie web 鉴权决定。
      passed["x-frame-options"] = "ALLOWALL";
      // 注意：这里不能走 send()——send 会立刻 res.end，把上游 body 截成空
      res.writeHead(back.statusCode || 502, passed);
      back.pipe(res);
    });
    out.on("error", (e) => {
      log(`[console] 上游请求失败：${e?.message ?? e}\n`);
      if (!res.headersSent) fail(res, 502, "OFM 服务不可达（可能刚被重启），请稍后重试");
      else res.end();
    });
    if (req.method !== "GET" && req.method !== "HEAD") req.pipe(out);
    else out.end();
  };

  const handle = async (req, res) => {
    if (closed) return fail(res, 503, "桥页已关闭");
    prune();
    const secure = req.headers["x-forwarded-proto"] === "https" || String(req.headers["forwarded"] || "").includes("proto=https");
    const target = new URL(req.url, `http://${req.headers.host || "127.0.0.1"}`);

    // 跨源预检由桥页自己答，别投给上游（上游不认识 OPTIONS，会 405）
    if (req.method === "OPTIONS") {
      req.resume();
      return send(res, 204, corsHeaders(req), "");
    }

    if (target.pathname === "/healthz") {
      return send(res, 200, { "content-type": "application/json", ...corsHeaders(req) }, JSON.stringify({ ok: true, upstream: up.origin, sessions: sessions.size }));
    }
    if (target.pathname === "/enter" && req.method === "POST") {
      try {
        const id = await mintSession();
        req.resume();
        return send(res, 303, { location: "/", "set-cookie": rewriteCookieForOurSide(`${COOKIE}=${id}`, { secure }), ...corsHeaders(req) }, "");
      } catch (e) {
        return send(res, 502, { "content-type": "text/plain; charset=utf-8", ...corsHeaders(req) }, String(e?.message ?? e));
      }
    }
    if (target.pathname.startsWith("/open/") && req.method === "GET") {
      const token = target.pathname.slice(6);
      const until = tickets.get(token);
      tickets.delete(token);
      if (!until || until <= Date.now()) return send(res, 401, { "content-type": "text/plain; charset=utf-8", ...corsHeaders(req) }, "管理链接已失效，请回 Magpie 重新打开");
      try {
        const id = await mintSession();
        return send(res, 303, { location: "/", "set-cookie": rewriteCookieForOurSide(`${COOKIE}=${id}`, { secure }), ...corsHeaders(req) }, "");
      } catch (e) {
        return send(res, 502, { "content-type": "text/plain; charset=utf-8", ...corsHeaders(req) }, String(e?.message ?? e));
      }
    }
    if (target.pathname === "/remote/close" && req.method === "POST") {
      sessions.delete(cookieOf(req));
      return send(res, 200, { "content-type": "text/plain; charset=utf-8", "set-cookie": `${COOKIE}=; Path=/; Max-Age=0`, ...corsHeaders(req) }, "已退出桥页会话");
    }

    const id = cookieOf(req);
    let session = id ? sessions.get(id) : null;
    if (!session) {
      // 点开侧栏即直达后台（与老插件 /ofm-admin 效果一致）：无浏览器 cookie 时直接复用
      // 默认上游管理会话，不依赖 Set-Cookie / 303 跳转——公网 /_magpie/service 代理会剥掉
      // 这两个头，若靠它们浏览器侧永远拿不到会话。Key 始终留在桥页，不进浏览器。
      try {
        session = await defaultUpstreamSession();
      } catch (e) {
        log(`[console] 自动建会话失败：${e?.message ?? e}\n`);
        const hint = String(e?.message ?? e);
        if (target.pathname === "/" && req.method === "GET") {
          return send(res, 200, { "content-type": "text/html; charset=utf-8" },
            INTERSTITIAL.replace("点击下方按钮，用本机服务的管理会话进入后台（账号、渠道、积分、日志都在这里）。",
              `后台尚未就绪：${hint}。等上游服务启动后刷新本页即可自动进入。`));
        }
        return fail(res, 401, `请先从 Magpie 的「OFM 控制台」页进入（${hint}）`);
      }
    }
    session.until = Date.now() + sessionMs;
    return proxy(req, res, session, secure);
  };

  const srv = server.createServer((req, res) => {
    handle(req, res).catch((e) => {
      log(`[console] 处理失败：${e?.message ?? e}\n`);
      if (!res.headersSent) fail(res, 500, "桥页内部错误");
      else res.end();
    });
  });

  return {
    server: srv,
    listen: () => new Promise((resolve, reject) => {
      srv.once("error", reject);
      srv.listen(port, host, () => {
        const real = srv.address()?.port ?? port;
        resolve({ address: `http://${host}:${real}`, port: real });
      });
    }),
    /** 给侧栏页/keysUrl 用的一次性链接（免点按钮）。 */
    ticket() {
      prune();
      if (tickets.size >= MAX_TICKETS) tickets.delete(tickets.keys().next().value);
      const token = crypto.randomBytes(24).toString("base64url");
      tickets.set(token, Date.now() + TICKET_MS);
      return `/open/${token}`;
    },
    sessions: () => sessions.size,
    close: () => new Promise((resolve) => {
      closed = true;
      sessions.clear();
      tickets.clear();
      srv.closeAllConnections?.();
      srv.close(() => resolve(true));
    }),
  };
}
