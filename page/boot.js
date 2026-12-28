// magpie.page 引导页：把侧栏页带到 OFM 控制台桥页（本插件的 console 代理）。
//
// Magpie 的契约（magpie.page 文档原文）：
//   magpie.service —— 页面本地服务的地址（package.json 的 magpie.page.service），经 magpie 代理。
//   在 magpie web 打开的页面上非空；在应用窗口里是 ""（127.0.0.1 就是服务自己的机器），
//   magpie 版本较旧时同样是 ""。
//
// 判定只有两分支：service 非空 → 用它；为空 → 一律当本机，跳 127.0.0.1:<consolePort>。
// 不能拿 location.hostname 判「是不是本机」：桌面 Magpie 用 WebView2 加载插件页时它是空
// 字符串，据此判远程会永远停在引导页（0.2.0 的 bug，本机与云端同时中招）。
//
// 也不能原地 replace 进控制台：Magpie 的插件页 iframe 是
//   sandbox="allow-scripts allow-forms allow-modals allow-popups
//            allow-popups-to-escape-sandbox allow-downloads"
// 没有 allow-same-origin —— 文档是 opaque origin，控制台 SPA 的每个 fetch 都变成跨源请求，
// 页面直接卡死（0.2.1 的回归：侧栏显示「此页面已停止工作」）。沙箱留的干净正门是弹窗：
// allow-popups + allow-popups-to-escape-sandbox 开出来的新窗口不带沙箱，SPA 正常跑。
(async () => {
  const fallbackPort = 18911;
  const msg = document.getElementById("msg");
  const manual = document.getElementById("manual");
  let service = "";
  let port = fallbackPort;

  try {
    await window.magpie?.ready;
    if (typeof window.magpie?.service === "string") service = window.magpie.service.trim();
  } catch {}
  try {
    const options = await window.magpie?.options?.get?.();
    const configured = Number(options?.consolePort);
    if (Number.isInteger(configured) && configured >= 1024 && configured <= 65535) port = configured;
  } catch {}

  const local = `http://127.0.0.1:${port}`;
  const base = (service || local).replace(/\/+$/, "");
  const target = base + "/";

  if (manual) {
    manual.href = target;
    manual.target = "_blank";
    manual.rel = "noopener";
  }

  // 确实进不去的唯一情况：页面是 https 打开（magpie web）却没拿到 service ——
  // 那是 Magpie 版本旧，浏览器也不允许 https 页面跳 http://127.0.0.1。
  const httpsRemote = location.protocol === "https:" && !service;
  if (httpsRemote) {
    if (msg) {
      msg.textContent =
        "这台 Magpie 没有把 OFM 控制台代理出来（版本较旧）。请升级 Magpie，或在 Magpie 客户端窗口里打开这个页面；" +
        `也可以在本机浏览器直接访问 ${local}/`;
    }
    return;
  }

  // 沙箱 iframe（读 storage 抛 SecurityError 即缺 allow-same-origin）→ 弹正常窗口。
  let sandboxed = false;
  try {
    void window.localStorage;
  } catch {
    sandboxed = true;
  }

  if (sandboxed) {
    let win = null;
    try {
      win = window.open(target, "_blank");
    } catch {}
    if (win) {
      if (msg) msg.textContent = "已在新窗口打开 OFM 控制台，这一页可以关掉。";
    } else if (msg) {
      // 没有用户手势时浏览器照样拦弹窗（实测 sandbox 下 window.open 返回 null）。
      // 退回到一次点击：#manual 是 target="_blank" 的真链接，点了必开。
      msg.textContent = "浏览器拦住了自动弹窗，点下面的按钮开新窗口进后台。";
      if (manual) {
        manual.textContent = "进入 OFM 控制台 →";
        manual.classList.add("cta");
      }
    }
    return;
  }

  if (msg) msg.textContent = "正在打开 OFM 控制台…";
  // 兜底：正常情况 replace 会立刻卸载本页；万一被策略拦住，1.2s 后给出实际目标地址。
  setTimeout(() => {
    if (msg && !document.hidden) {
      msg.textContent = `没能自动跳转（目标 ${target}）。点下面的「手动打开」，或在浏览器直接访问该地址。`;
    }
  }, 1200);
  location.replace(target);
})();
