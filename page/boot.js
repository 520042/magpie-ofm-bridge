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
// 关于沙箱：Magpie 的插件页 iframe 是
//   sandbox="allow-scripts allow-forms allow-modals allow-popups
//            allow-popups-to-escape-sandbox allow-downloads"
// 没有 allow-same-origin —— 文档是 opaque origin（实测 self.origin === "null"），
// 控制台 SPA 的每个 fetch 都算跨源，0.2.1 时全部 "Failed to fetch" → 侧栏白屏。
// 两处配合解决（0.2.3）：
//   ① 桥页 console.mjs 对沙箱源（null / 回环 / corsOrigins）发 CORS 头并自答 OPTIONS 预检；
//   ② 这一页不导航、不弹窗，而是铺一个全屏 iframe 直接指向桥页 —— 实测「sandbox iframe
//     直接加载 18911」能完整渲染后台，而「从引导页 location.replace 过去」在 headless 下
//     停在 SPA 启动态，所以用内嵌 iframe 这条被验证过的路径。
// 别再走 window.open：实测沙箱里无用户手势时它返回 null，target="_blank" 的点击也被宿主吞。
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

  // 内嵌而不是跳转：铺满侧栏的 iframe 直接指向桥页。
  const frame = document.createElement("iframe");
  frame.id = "ofm-frame";
  frame.setAttribute("allow", "clipboard-write; downloads");
  frame.setAttribute("title", "Our Free Model 控制台");
  const tip = document.getElementById("tip");
  if (tip) tip.replaceChildren(frame);
  frame.src = target;

  // 兜底：iframe 没加载出来（端口没起、服务被重启）时给出可点的重试入口。
  let loaded = false;
  frame.addEventListener("load", () => { loaded = true; });
  setTimeout(() => {
    if (!loaded && msg === null) return;
    if (!loaded) {
      const hint = document.createElement("p");
      hint.className = "sub";
      hint.textContent = `控制台还没就绪（目标 ${target}）。若上游服务刚重启，稍等几秒点下面的按钮重试。`;
      if (tip) tip.insertBefore(hint, frame);
      if (manual) {
        manual.textContent = "重试打开 OFM 控制台 →";
        manual.classList.add("cta");
      }
    }
  }, 3000);
})();
