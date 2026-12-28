import { test } from "node:test";
import assert from "node:assert/strict";
import { createConsoleProxy, isAllowedPath, rewriteCookieForOurSide } from "../console.mjs";
import { FAKE_KEY, startFakeOfm } from "./fake-ofm.mjs";

test("isAllowedPath：只放行控制台路径，挡掉 /v1 与换会话接口", () => {
  assert.equal(isAllowedPath("/"), true);
  assert.equal(isAllowedPath("/assets/app.js"), true);
  assert.equal(isAllowedPath("/_ofm-shared-client-FvbbT4U0.js"), true);
  assert.equal(isAllowedPath("/api/management/summary"), true);
  assert.equal(isAllowedPath("/api/management/channels/rpc"), true);
  assert.equal(isAllowedPath("/favicon.ico"), true);
  assert.equal(isAllowedPath("/v1/chat/completions"), false, "推理不该经桥页");
  assert.equal(isAllowedPath("/api/management/session"), false, "换会话只能代理自己做");
  assert.equal(isAllowedPath("/../../etc/passwd"), false);
});

test("rewriteCookieForOurSide：只留键值并补安全属性", () => {
  assert.equal(
    rewriteCookieForOurSide("ofmb=abc; Path=/; HttpOnly; Secure", { secure: false }),
    "ofmb=abc; Path=/; HttpOnly; SameSite=Lax; Max-Age=28800",
  );
  const s = rewriteCookieForOurSide("ofmb=abc", { secure: true });
  assert.ok(s.includes("SameSite=None") && s.includes("Secure"));
  assert.equal(rewriteCookieForOurSide("", { secure: false }), "");
});

async function withProxy(getKey, extra = {}) {
  const fake = await startFakeOfm();
  const proxy = createConsoleProxy({ port: 0, upstream: fake.url, getKey, ...extra });
  const { address } = await proxy.listen();
  return { fake, proxy, address };
}

function cookieOf(res) {
  const raw = res.headers.getSetCookie ? res.headers.getSetCookie()[0] : res.headers.get("set-cookie");
  return String(raw || "").split(";")[0];
}

test("桥页流程：无 cookie 直达控制台 → /enter 换会话 → 代理并剥掉 frame-ancestors", async () => {
  const { fake, proxy, address } = await withProxy(async () => FAKE_KEY);
  try {
    // 0.2.0 起：无浏览器 cookie 时直接复用默认上游管理会话（公网代理会剥 Set-Cookie/303），
    // 所以点开侧栏即进后台，不再先给一个「进入控制台」按钮。
    const direct = await fetch(`${address}/`);
    assert.equal(direct.status, 200);
    assert.match(await direct.text(), /OFM 控制台/, "无 cookie 应直达后台");

    const enter = await fetch(`${address}/enter`, { method: "POST", redirect: "manual" });
    assert.equal(enter.status, 303);
    assert.equal(enter.headers.get("location"), "/");
    const cookie = cookieOf(enter);
    assert.match(cookie, /^ofmb=/);
    await enter.body?.cancel?.();

    const home = await fetch(`${address}/`, { headers: { cookie } });
    assert.equal(home.status, 200);
    assert.match(await home.text(), /OFM 控制台/);
    assert.equal(home.headers.get("set-cookie"), null, "上游 cookie 不许漏给浏览器");
    // Magpie 把桥页嵌在侧栏 iframe 里，SAMEORIGIN 会让整页空白，所以必须是 ALLOWALL
    assert.equal(home.headers.get("x-frame-options"), "ALLOWALL");
    assert.doesNotMatch(String(home.headers.get("content-security-policy") || ""), /frame-ancestors/);

    const asset = await fetch(`${address}/assets/app.js`, { headers: { cookie } });
    assert.equal(asset.status, 200);
    assert.match(await asset.text(), /console\.log/);

    const inference = await fetch(`${address}/v1/models`, { headers: { cookie } });
    assert.equal(inference.status, 404);
    const session = await fetch(`${address}/api/management/session`, { method: "POST", headers: { cookie }, body: "{}" });
    assert.equal(session.status, 404);
  } finally {
    await proxy.close();
    await fake.close();
  }
});

test("一次性 /open/<token>：用过即废；Key 不对时报可读错误", async () => {
  const { fake, proxy, address } = await withProxy(async () => FAKE_KEY);
  try {
    const ticket = proxy.ticket();
    assert.match(ticket, /^\/open\/[\w-]+$/);
    const first = await fetch(`${address}${ticket}`, { redirect: "manual" });
    assert.equal(first.status, 303);
    assert.match(cookieOf(first), /^ofmb=/);
    await first.body?.cancel?.();
    const again = await fetch(`${address}${ticket}`, { redirect: "manual" });
    assert.equal(again.status, 401, "票据必须一次性");

    const bogus = await fetch(`${address}/open/nope`);
    assert.equal(bogus.status, 401);
  } finally {
    await proxy.close();
    await fake.close();
  }

  const bad = await withProxy(async () => "");
  try {
    const r = await fetch(`${bad.address}/enter`, { method: "POST" });
    assert.equal(r.status, 502);
    assert.match(await r.text(), /管理密钥/);
  } finally {
    await bad.proxy.close();
    await bad.fake.close();
  }
});

test("/remote/close 清掉自己的会话；/healthz 报上游与在线会话数", async () => {
  const { fake, proxy, address } = await withProxy(async () => FAKE_KEY);
  try {
    const enter = await fetch(`${address}/enter`, { method: "POST", redirect: "manual" });
    const cookie = cookieOf(enter);
    await enter.body?.cancel?.();
    assert.equal((await fetch(`${address}/`, { headers: { cookie } })).status, 200);

    const closed = await fetch(`${address}/remote/close`, { method: "POST", headers: { cookie } });
    assert.equal(closed.status, 200);
    // 关掉的只是桥页这一层会话；默认上游会话仍可复用，所以再打开还是直达后台（不是白屏）
    const after = await fetch(`${address}/`, { headers: { cookie } });
    assert.equal(after.status, 200);
    assert.match(await after.text(), /OFM 控制台/);

    const health = await (await fetch(`${address}/healthz`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.upstream, fake.url);
    assert.equal(typeof health.sessions, "number");
  } finally {
    await proxy.close();
    await fake.close();
  }
});

test("CORS：沙箱源 null 拿得到跨源许可，陌生源拿不到，OPTIONS 由桥页自答", async () => {
  const { fake, proxy, address } = await withProxy(async () => FAKE_KEY);
  try {
    const pre = await fetch(`${address}/assets/app.js`, {
      method: "OPTIONS",
      headers: { origin: "null", "access-control-request-method": "GET", "access-control-request-headers": "content-type" },
    });
    assert.equal(pre.status, 204, "预检必须桥页自己答（上游不认 OPTIONS）");
    assert.equal(pre.headers.get("access-control-allow-origin"), "null");
    assert.equal(pre.headers.get("access-control-allow-credentials"), "true");
    assert.match(String(pre.headers.get("access-control-allow-headers") || ""), /content-type/i);

    const get = await fetch(`${address}/assets/app.js`, { headers: { origin: "null", accept: "*/*" } });
    assert.equal(get.status, 200);
    assert.equal(get.headers.get("access-control-allow-origin"), "null", "沙箱（opaque origin）必须能取控制台数据");

    const hz = await fetch(`${address}/healthz`, { headers: { origin: "null" } });
    assert.equal(hz.headers.get("access-control-allow-origin"), "null");

    const lb = await fetch(`${address}/assets/app.js`, { headers: { origin: "http://127.0.0.1:8802" } });
    assert.equal(lb.headers.get("access-control-allow-origin"), "http://127.0.0.1:8802", "回环源放行");

    const evil = await fetch(`${address}/assets/app.js`, { headers: { origin: "https://evil.example" } });
    assert.notEqual(evil.headers.get("access-control-allow-origin"), "https://evil.example", "陌生源不许放行");
  } finally {
    await proxy.close();
    await fake.close();
  }
});

test("CORS：corsOrigins 选项可追加远程入口的源", async () => {
  const { fake, proxy, address } = await withProxy(async () => FAKE_KEY, { corsOrigins: "https://magpie.example.com" });
  try {
    const r = await fetch(`${address}/api/management/summary`, { headers: { origin: "https://magpie.example.com", accept: "application/json" } });
    assert.equal(r.headers.get("access-control-allow-origin"), "https://magpie.example.com");
  } finally {
    await proxy.close();
    await fake.close();
  }
});
