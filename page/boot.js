// magpie.page 引导页：把侧栏页带到 OFM 控制台桥页（本插件的 console 代理）。
//
// Magpie 的契约（magpie.page 文档原文）：
//   magpie.service —— 页面本地服务的地址（package.json 的 magpie.page.service），经 magpie 代理。
//   在 magpie web 打开的页面上非空；在应用窗口里是 ""（127.0.0.1 就是服务自己的机器），
//   magpie 版本较旧时同样是 ""。
//   注意：必须先由 page/index.html 加载 <script src="_magpie/bridge.js">，window.magpie 才存在。
//
// 地址优先级（0.2.7，实测校正）：
//   ① window.magpie.service 非空（公网/代理入口由 magpie 注入）→ 用它；
//   ② 桌面 Magpie 外壳：WebView2 实际 URL 是 http://wails.localhost/?view=plugin-…，
//      它的 iframe 在 http://wails.localhost/_magpie/plugin/<hash>/page/index.html 下，
//      但 wails.localhost 只服务页面文件、没有 /_magpie/…/_magpie/service/ 代理
//      （0.2.6 把它当相对 service 跳过去 → 404 page not found），必须走回环
//      http://127.0.0.1:<consolePort>；
//   ③ 公网 Web 入口（非回环、非 wails.localhost、无 service）：交接文档 F12 —— 从页面 URL 的
//      /_magpie/plugin/<hash>/ 前缀拼同域相对 service（<前缀>_magpie/service/）；
//   ④ 兜底仍是回环。
//   withTimeout 兜底：bridge.js 没加载 / 宿主不回应时 ready 和 options.get 不能无限挂起。
//
// 关于沙箱与 CSP：
//   · 插件页 iframe 是 sandbox="allow-scripts allow-forms allow-modals allow-popups
//     allow-popups-to-escape-sandbox allow-downloads"，没有 allow-same-origin ——
//     文档是 opaque origin（实测 self.origin === "null"），不能用 location.origin 拼址；
//     SPA 的 fetch 全算跨源，需要桥页 console.mjs 发 CORS 头（0.2.3 起）。
//   · 不能在这一页里再嵌 iframe：Magpie 给插件页的 CSP 带 frame-src 'none'，
//     浏览器直接报「已阻止此内容」。必须同 frame 导航 location.replace。
//   · 也不走 window.open：实测沙箱里无用户手势时返回 null，_blank 点击被宿主吞。
(async () => {
  const fallbackPort = 18911;
  const msg = document.getElementById("msg");
  const manual = document.getElementById("manual");
  let service = "";
  let port = fallbackPort;

  const withTimeout = (p, ms) =>
    new Promise((resolve) => {
      let done = false;
      const t = setTimeout(() => {
        if (!done) {
          done = true;
          resolve(undefined);
        }
      }, ms);
      Promise.resolve(p).then(
        (v) => {
          if (!done) {
            done = true;
            clearTimeout(t);
            resolve(v);
          }
        },
        () => {
          if (!done) {
            done = true;
            clearTimeout(t);
            resolve(undefined);
          }
        },
      );
    });

  try {
    if (window.magpie && window.magpie.ready) await withTimeout(window.magpie.ready, 1500);
    if (typeof window.magpie?.service === "string") service = window.magpie.service.trim();
  } catch {}
  try {
    const options = await withTimeout(window.magpie?.options?.get?.(), 1500);
    const configured = Number(options?.consolePort);
    if (Number.isInteger(configured) && configured >= 1024 && configured <= 65535) port = configured;
  } catch {}

  // 公网/代理入口不注入 magpie.service 时，从 /_magpie/plugin/<hash>/ 前缀推导同域 service。
  function relativeService() {
    const m = location.pathname.match(/^(.*\/_magpie\/plugin\/[^/]+\/)/);
    if (!m) return "";
    try {
      return new URL(m[1] + "_magpie/service/", location.href).href;
    } catch {
      return "";
    }
  }
  const relService = relativeService();
  const local = `http://127.0.0.1:${port}`;
  // 桌面 Magpie 外壳（WebView2 历史实锤 http://wails.localhost/...）没有 _magpie/service 代理，
  // 不能走相对路径（会 404 page not found）——桌面一律回落回环。
  const appShell = /^(?:127(?:\.\d+){3}|localhost|\[::1\]|wails\.localhost)$/i.test(location.hostname);
  const base = (service || (appShell ? local : relService || local)).replace(/\/+$/, "");
  const target = base + "/";

  if (manual) {
    manual.href = target;
    manual.target = "_blank";
    manual.rel = "noopener";
  }

  // 确实进不去的唯一情况：页面是 https 打开却既没有同域相对 service 也没有 magpie.service ——
  // 那是 Magpie 版本旧，浏览器也不允许 https 页面跳 http://127.0.0.1。
  const httpsRemote = location.protocol === "https:" && !service && !appShell && !relService;
  if (httpsRemote) {
    if (msg) {
      msg.textContent =
        "这台 Magpie 没有把 OFM 控制台代理出来（版本较旧）。请升级 Magpie，或在 Magpie 客户端窗口里打开这个页面；" +
        `也可以在本机浏览器直接访问 ${local}/`;
    }
    return;
  }

  // 跳转前探活：宿主重启/端口瞬占时桥页可能还没监听，直接 replace 会看到「拒绝连接」。
  // 用 no-cors GET 探测（不依赖 CORS，只要服务器有回应就算通）。
  async function alive() {
    try {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 2500);
      await fetch(target + "healthz", { mode: "no-cors", cache: "no-store", signal: ac.signal });
      clearTimeout(timer);
      return true;
    } catch {
      return false;
    }
  }

  const go = () => location.replace(target);
  if (msg) msg.textContent = "正在打开 OFM 控制台…";
  if (await alive()) {
    go();
    return;
  }

  if (msg) msg.textContent = "桥页正在启动，稍等…（自动重试中）";
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 800));
    if (await alive()) {
      go();
      return;
    }
  }

  if (msg) msg.textContent = `没能自动进入控制台（目标 ${target}）。点下面的按钮重试。`;
  if (manual) {
    manual.textContent = "重试进入 OFM 控制台 →";
    manual.classList.add("cta");
    manual.addEventListener("click", (e) => {
      e.preventDefault();
      location.href = target;
    });
  }
})();
