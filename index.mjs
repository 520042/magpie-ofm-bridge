// magpie-ofm-bridge —— 把上游 Our Free Model（OFM）独立服务桥接成 Magpie 供应商。
//
// 设计（2026-12-24，用户要求「仿照 wbbridge/miraihub 做一个桥，并且要有插件页窗口」）：
//   · **不 vendor 上游代码**：运行时 sparse clone `Ebony-Vinyl/dsh-our-free-model` 的 release tag，
//     用 `node packages/standalone/cli.mjs` 托管（上游零 prod 依赖、前端产物已入库）。
//   · 桥接只按 HTTP 消费：`GET /v1/models`、`POST /v1/chat/completions`（透传含 SSE）、
//     `GET /health`、`GET /api/management/summary`、`GET /api/management/stats`。
//   · `magpie.page.service` 指向本插件的**控制台桥页**（默认 18911）：侧栏页一跳就进 OFM 后台，
//     经 `magpie web` 的公网入口同样可用（原适配插件没有这个页面，还断言「Magpie 没有插件页面接口」）。
//   · 上游发新版：运行时按 `updateIntervalHours`（默认 6h）查 release tag 并 checkout + 重启；
//     另有 `.github/workflows/upstream-sync.yml` 校验接口契约，漂移就开 Issue。
import { getRuntime, probe, readForwardKey } from "./runtime.mjs";
import { createConsoleProxy } from "./console.mjs";

const PROVIDER = "ofm";
const DEFAULT_PORT = 18910;
const DEFAULT_CONSOLE_PORT = 18911;

const ICON =
  "data:image/svg+xml;charset=utf-8," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">' +
      '<rect width="64" height="64" rx="14" fill="#0f172a"/>' +
      '<circle cx="32" cy="30" r="13" fill="none" stroke="#a78bfa" stroke-width="4"/>' +
      '<path d="M32 43v10M24 47l8 6 8-6" fill="none" stroke="#34d399" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/>' +
      '<circle cx="32" cy="30" r="3.4" fill="#fbbf24"/>' +
      "</svg>",
  );

function str(v) {
  return typeof v === "string" ? v.trim() : "";
}
function num(v, d = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
}
function trimBase(v) {
  return str(v).replace(/\/+$/, "");
}

function opts(options) {
  const o = options ?? {};
  return {
    baseURL: trimBase(o.baseURL) || `http://127.0.0.1:${num(o.port, DEFAULT_PORT) || DEFAULT_PORT}`,
    apiKey: str(o.apiKey),
    port: num(o.port, DEFAULT_PORT) || DEFAULT_PORT,
    consolePort: num(o.consolePort, DEFAULT_CONSOLE_PORT) || DEFAULT_CONSOLE_PORT,
    autoStart: o.autoStart !== false,
    autoUpdate: o.autoUpdate !== false,
    updateIntervalHours: Math.max(1, num(o.updateIntervalHours, 6)),
    upstreamRepo: str(o.upstreamRepo) || "Ebony-Vinyl/dsh-our-free-model",
    upstreamRef: str(o.upstreamRef) || "latest",
    nodePath: str(o.nodePath),
    bunPath: str(o.bunPath),
    gitPath: str(o.gitPath),
    dataDir: str(o.dataDir),
    refreshSec: Math.max(30, num(o.creditRefreshSec, 300)),
    /** 控制台公网地址（完整 URL）；空 = 用本机桥页地址。 */
    consoleUrl: str(o.consoleUrl).replace(/\/+$/, ""),
    corsOrigins: str(o.corsOrigins),
  };
}

/** 解析登录时填的 "<base> <key>" / "<key>" / 空（全自动）。 */
export function parseEndpoint(defaultBase, raw) {
  const s = str(raw);
  if (!s) return { base: defaultBase, key: "", manual: false };
  const parts = s.split(/[\s|]+/).filter(Boolean);
  if (parts.length >= 2) {
    const base = /^https?:\/\//i.test(parts[0]) ? parts[0] : `http://${parts[0]}`;
    return { base: trimBase(base), key: parts.slice(1).join(" "), manual: true };
  }
  const only = parts[0] || "";
  if (/^https?:\/\//i.test(only)) return { base: trimBase(only), key: "", manual: true };
  return { base: defaultBase, key: only, manual: false };
}

/** OFM `/v1/models` 一行 → Magpie 模型。 */
export function toMagpieModel(row, base) {
  if (!row || typeof row.id !== "string" || !row.id.trim()) return null;
  const id = row.id.trim().replace(/\//g, "-");
  const ctx = num(row.context_window ?? row.contextWindow, 32768);
  const out = num(row.max_output_tokens ?? row.maxOutput, 8192);
  const caps = Array.isArray(row.x_ofm_capabilities) ? row.x_ofm_capabilities : [];
  const efforts = Array.isArray(row.x_ofm_efforts) ? row.x_ofm_efforts : [];
  const variants = {};
  for (const e of efforts) {
    if (typeof e === "string" && e.trim()) variants[e] = { reasoningEffort: e };
  }
  return {
    id,
    providerID: PROVIDER,
    name: typeof row.name === "string" && row.name.trim() ? row.name : id,
    api: { id, url: base, npm: "@ai-sdk/openai-compatible" },
    limit: { context: Math.max(1024, ctx), output: Math.max(256, out) },
    capabilities: {
      temperature: true,
      reasoning: row.reasoning === true || efforts.length > 0,
      toolcall: caps.length ? caps.includes("chat") || caps.includes("tools") : true,
      attachment: caps.includes("vision"),
      input: { text: true, image: caps.includes("vision"), audio: false, video: false, pdf: false },
      output: { text: true, image: false, audio: false, video: false, pdf: false },
    },
    options: {},
    headers: {},
    variants,
    status: "active",
    release_date: "",
  };
}

function fmt(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return "—";
  return v.toLocaleString("zh-CN", { maximumFractionDigits: 2 });
}

/** summary + stats → Magpie 窗口。amount=已用、limit=总量、aside=只展示不参与路由。 */
export function windowsFromService({ summary, stats, models, sourceTag, version }) {
  const s = summary && typeof summary === "object" ? summary : {};
  const st = stats && typeof stats === "object" ? stats : {};
  const grand = st.grand && typeof st.grand === "object" ? st.grand : {};
  const days = Array.isArray(st.days) ? st.days : [];
  const today = days.length ? days[days.length - 1] : null;
  const todayReqs = num(today?.requests ?? today?.calls, num(st.requests));
  const tokens = num(grand.input) + num(grand.output) + num(grand.reasoning);
  const channels = s.channels && typeof s.channels === "object" ? s.channels : {};
  const accounts = Array.isArray(channels.accounts) ? channels.accounts.length : 0;
  const providers = channels.providers && typeof channels.providers === "object" ? Object.keys(channels.providers).length : 0;
  const eac = s.eacAuth && typeof s.eacAuth === "object" ? s.eacAuth : {};
  const modelCount = Array.isArray(models) ? models.length : 0;
  const windows = [];

  windows.push({ name: "今日请求", amount: todayReqs, unit: "requests", group: true });

  if (tokens > 0) {
    windows.push({ name: "累计 token", balance: tokens, unit: "tokens", aside: true, display: `${fmt(tokens)} tokens`, balanceText: `${fmt(tokens)} tokens` });
  }
  windows.push({
    name: "可调用模型",
    balance: modelCount,
    unit: "models",
    aside: true,
    display: `${fmt(modelCount)} 个`,
    balanceText: `${fmt(modelCount)} 个`,
  });
  windows.push({
    name: "账号渠道",
    balance: accounts,
    unit: "accounts",
    aside: true,
    display: `${fmt(accounts)} 个账号 · ${fmt(providers)} 个渠道`,
    balanceText: `${fmt(accounts)} 个账号 · ${fmt(providers)} 个渠道`,
  });
  windows.push({
    name: "EAC 授权",
    balance: eac.authorized ? 1 : 0,
    unit: "state",
    aside: true,
    display: eac.authorized ? "已授权" : eac.available ? "未授权（去控制台）" : "不可用",
    balanceText: eac.authorized ? "已授权" : eac.available ? "未授权" : "不可用",
  });
  const ver = str(version || s.version) || "?";
  windows.push({
    name: "上游版本",
    balance: 0,
    unit: "info",
    aside: true,
    display: `OFM ${ver}${sourceTag ? ` · ${sourceTag}` : ""}`,
    balanceText: `OFM ${ver}${sourceTag ? ` · ${sourceTag}` : ""}`,
  });
  return windows;
}

async function apiGET(base, key, pathname, ms = 8000) {
  const headers = { accept: "application/json" };
  if (key) headers.authorization = `Bearer ${key}`;
  const res = await fetch(`${trimBase(base)}${pathname}`, { method: "GET", headers, signal: AbortSignal.timeout(ms) });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* HTML 错误页等 */ }
  return { ok: res.ok, status: res.status, json, text };
}

export default async function ofmBridge(input, options = {}) {
  const cfg = opts(options);

  const consoleUrlOf = () => (cfg.consoleUrl ? `${cfg.consoleUrl}/` : `http://127.0.0.1:${cfg.consolePort}/`);

  const runtime = getRuntime(input, {
    dataDir: cfg.dataDir,
    baseURL: cfg.baseURL,
    port: cfg.port,
    autoStart: cfg.autoStart,
    autoUpdate: cfg.autoUpdate,
    updateIntervalHours: cfg.updateIntervalHours,
    upstreamRepo: cfg.upstreamRepo,
    upstreamRef: cfg.upstreamRef,
    nodePath: cfg.nodePath,
    bunPath: cfg.bunPath,
    gitPath: cfg.gitPath,
  });

  /** 桥页代理：端口固定，声明给 magpie.page.service，远程经 magpie web 也能进来。 */
  let proxy = null;
  let proxyErr = "";
  let proxyPromise = null;
  let proxyRetryTimer = null;
  let proxyRetryDelay = 500;
  let proxyDisposed = false;

  // 宿主重启时新旧进程会短暂重叠监听同一端口：只试一次 listen、撞 EADDRINUSE 就放弃，
  // 桥页会永远空着（侧栏报 127.0.0.1 拒绝连接）。这里改为退避重试直到成功：
  // 500ms → 1s → 2s → 5s → 10s → 30s 封顶。
  function scheduleProxyRetry() {
    if (proxyDisposed || proxyRetryTimer) return;
    const delay = proxyRetryDelay;
    proxyRetryDelay = Math.min(Math.round(proxyRetryDelay * 2), 30_000);
    proxyRetryTimer = setTimeout(() => {
      proxyRetryTimer = null;
      ensureProxy().catch(() => {});
    }, delay);
    proxyRetryTimer.unref?.();
  }

  function ensureProxy() {
    if (proxy) return Promise.resolve(proxy);
    if (!proxyPromise) {
      proxyPromise = openProxy()
        .then((p) => {
          if (p) {
            proxyRetryDelay = 500;
            proxyErr = "";
          }
          return p;
        })
        .catch((e) => {
          console.error(`[ofm-bridge] 控制台桥页启动失败（${proxyErr || e?.message || e}），稍后自动重试`);
          throw e;
        })
        .finally(() => {
          if (!proxy) {
            proxyPromise = null;
            scheduleProxyRetry();
          }
        });
    }
    return proxyPromise;
  }
  async function openProxy() {
    if (proxy) return proxy;
    // 上游地址取运行时实际生效的 base（端口被占时上游会自己换端口）
    const p = createConsoleProxy({
      port: cfg.consolePort,
      upstream: runtime.status()?.base || cfg.baseURL,
      getKey: async () => {
        // 优先 managementKey：上游用它换的会话带 privileged 权限，后台全部接口（含 agent-graph）可用；
        // 回退 forwardKey（老会话/旧上游兼容）。
        const fromSettings = runtime.managementKey() || runtime.forwardKey();
        if (fromSettings) return fromSettings;
        const st = runtime.status();
        const r = await apiGET(st?.base || cfg.baseURL, cfg.apiKey, "/api/management/summary", 3000);
        return str(r.json?.settings?.managementKey || r.json?.settings?.forwardKey);
      },
      // 沙箱插件页（opaque origin）取控制台数据要靠桥页发 CORS 头；
      // 除 null 与回环源外，远程入口的源由选项 corsOrigins 追加。
      corsOrigins: cfg.corsOrigins,
      log: () => {},
    });
    try {
      await p.listen();
      proxy = p;
      proxyErr = "";
    } catch (e) {
      proxyErr = e?.code === "EADDRINUSE"
        ? `控制台桥页端口 ${cfg.consolePort} 被占用：改选项 consolePort，或先停掉占用者`
        : `控制台桥页起不来：${e?.message ?? e}`;
      throw e;
    }
    return proxy;
  }

  // 插件加载即异步拉起（不 await）：侧栏页可能在任何钩子之前被点开
  if (cfg.autoStart) {
    runtime.ensure().catch(() => {});
    ensureProxy().catch(() => {});
  }

  let lastKnown = { base: cfg.baseURL, key: cfg.apiKey };

  function endpointFor(auth) {
    const ep = parseEndpoint(cfg.baseURL, auth?.key);
    if (ep.manual) {
      lastKnown = { base: ep.base, key: ep.key };
      return { ...ep, manual: true };
    }
    return { base: lastKnown.base || cfg.baseURL, key: ep.key || lastKnown.key || cfg.apiKey, manual: false };
  }

  /** 确保服务可达：手动地址只探活；托管模式按需拉起 + 读自己的 forwardKey。 */
  async function ensureService(auth) {
    const ep = endpointFor(auth);
    if (ep.manual || cfg.autoStart === false) {
      const alive = await probe(ep.base);
      return alive.online ? { ok: true, base: ep.base, key: ep.key, attached: true } : { ok: false, base: ep.base, key: ep.key, reason: alive.reason };
    }
    try {
      const st = await runtime.ensure();
      const base = st.base || ep.base;
      lastKnown.base = base;
      const key = ep.key || lastKnown.key || cfg.apiKey || runtime.forwardKey();
      lastKnown.key = key;
      return { ok: true, base, key, attached: st.attached, pid: st.pid };
    } catch (e) {
      return { ok: false, base: ep.base, key: ep.key || cfg.apiKey, reason: e?.message ?? String(e), code: e?.code };
    }
  }

  let cache = null;
  const TTL = 120_000;

  async function fetchModels(base, key) {
    if (cache && cache.base === base && Date.now() - cache.at < TTL) return cache.models;
    const r = await apiGET(base, key, "/v1/models");
    if (!r.ok || !Array.isArray(r.json?.data)) {
      throw new Error(
        r.status === 401 || r.status === 403
          ? `OFM 鉴权失败（HTTP ${r.status}）—— 检查数据目录 settings.json 的 forwardKey`
          : `拿不到模型目录（HTTP ${r.status}）`,
      );
    }
    const models = {};
    for (const row of r.json.data) {
      const m = toMagpieModel(row, `${trimBase(base)}/v1`);
      if (m) models[m.id] = m;
    }
    cache = { at: Date.now(), base, models, rows: r.json.data };
    return models;
  }

  return {
    // 只关桥页，不杀服务（服务要跨宿主存活，避免宿主重启造成 502 空窗）
    lifecycle: {
      dispose: async () => {
        proxyDisposed = true;
        if (proxyRetryTimer) {
          clearTimeout(proxyRetryTimer);
          proxyRetryTimer = null;
        }
        try { await proxyPromise; } catch { /* 起不来就算了 */ }
        try { await proxy?.close(); } catch { /* ignore */ }
        proxy = null;
        proxyPromise = null;
      },
    },

    async config(c) {
      c.provider ??= {};
      c.provider[PROVIDER] ??= {
        name: "Our Free Model（本机）",
        npm: "@ai-sdk/openai-compatible",
        api: `${cfg.baseURL}/v1`,
        models: {},
      };
      if (!str(c.provider[PROVIDER].api)) c.provider[PROVIDER].api = `${cfg.baseURL}/v1`;
      c.provider[PROVIDER].keysUrl = consoleUrlOf();
    },

    auth: {
      provider: PROVIDER,
      maxConcurrency: 3,
      icon: ICON,
      keysUrl: consoleUrlOf(),
      methods: [
        {
          type: "api",
          label: "自动拉起 OFM 服务（推荐，免填 Key）",
          labels: { en: "Start OFM automatically (recommended)" },
          placeholder: "留空 = 自动；或填 `http://127.0.0.1:18910 sk-xxx`",
          prompts: [
            {
              type: "password",
              key: "endpoint",
              message: "留空即可（插件会拉源码、起服务并读取本机 Key）；要连别人的实例就填「地址 Key」",
            },
          ],
          async authorize(inputs) {
            const ep = parseEndpoint(cfg.baseURL, inputs?.endpoint);
            let base = ep.base;
            let key = ep.key;
            if (!ep.manual && cfg.autoStart !== false) {
              try {
                const st = await runtime.ensure();
                base = st.base || base;
              } catch { /* 交给下面的探活给出具体原因 */ }
            }
            // Key 兜底顺序：手填 > 插件选项 > 托管数据目录（autoStart 关掉也要能读到）
            key = key || cfg.apiKey || runtime.forwardKey();
            const r = await apiGET(base, key, "/v1/models");
            if (!r.ok) {
              return {
                type: "failed",
                error: `连不上 ${base} 或 Key 无效（HTTP ${r.status}）。\n首次拉源码约 291MB，进度看 ${runtime.logPath}`,
              };
            }
            lastKnown = { base, key };
            ensureProxy().catch(() => {});
            // 只回 Key：Magpie 会把这里返回的字符串直接当 apiKey 塞进 Authorization，
            // 回 "base key" 会变成 `Bearer http://... key` → 上游 401（实测踩到）。
            // 要连远程实例请改插件选项 baseURL，而不是在登录里拼地址。
            return { type: "success", key };
          },
        },
      ],

      async usage(auth) {
        try {
          const gw = await ensureService(auth);
          if (!gw.ok) return { error: gw.reason, signIn: "kept" };
          const [summary, stats, health] = await Promise.all([
            apiGET(gw.base, gw.key, "/api/management/summary").catch(() => null),
            apiGET(gw.base, gw.key, "/api/management/stats").catch(() => null),
            apiGET(gw.base, "", "/health").catch(() => null),
          ]);
          if (!summary?.ok || !summary.json) {
            return { error: summary ? `读取服务概况失败（HTTP ${summary.status}）` : "读取服务概况异常", signIn: "kept" };
          }
          // usage 可能先于 models 被调用：缓存空就现取一次，否则「可调用模型」会显示 0
          let modelRows = cache?.base === gw.base ? cache.rows : [];
          if (!modelRows.length) {
            const m = await apiGET(gw.base, gw.key, "/v1/models").catch(() => null);
            modelRows = Array.isArray(m?.json?.data) ? m.json.data : [];
          }
          const windows = windowsFromService({
            summary: summary.json,
            stats: stats?.json,
            models: modelRows,
            version: health?.json?.version || summary.json.version,
            sourceTag: runtime.sourceState()?.tag,
          });
          ensureProxy().catch(() => {});
          return {
            plan: `OFM 桥接 · 上游 ${runtime.sourceState()?.tag || "?"}${proxyErr ? ` · ${proxyErr}` : ""}；账号/积分/签到在侧栏「OFM 控制台」`,
            windows,
            signIn: "kept",
          };
        } catch (e) {
          return { error: e?.message ?? String(e), signIn: "kept" };
        }
      },
    },

    async loader(getAuth) {
      const auth = (await getAuth()) ?? {};
      const gw = await ensureService(auth);
      const base = trimBase(gw.base);
      const key = gw.key || "";
      return {
        baseURL: `${base}/v1`,
        apiKey: key,
        async fetch(fetchInput, init) {
          const headers = new Headers(init?.headers || (fetchInput instanceof Request ? fetchInput.headers : undefined));
          if (key) headers.set("authorization", `Bearer ${key}`);
          headers.delete("host");
          if (fetchInput instanceof Request) return fetch(new Request(fetchInput, { headers }));
          return fetch(String(fetchInput), { ...init, headers });
        },
      };
    },

    provider: {
      id: PROVIDER,
      async models(provider, ctx) {
        try {
          const auth = ctx?.auth ?? {};
          const gw = await ensureService(auth);
          if (!gw.ok) return provider.models ?? {};
          const models = await fetchModels(gw.base, gw.key);
          return Object.keys(models).length ? models : provider.models ?? {};
        } catch {
          return provider.models ?? {};
        }
      },
    },
  };
}

export { readForwardKey };
