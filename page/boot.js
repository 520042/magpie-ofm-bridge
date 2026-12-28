// magpie.page 引导页：把侧栏页跳到 OFM 控制台桥页（本插件的 console 代理）。
//
// Magpie 的契约（magpie.page 文档原文）：
//   magpie.service —— 页面本地服务的地址（package.json 的 magpie.page.service），经 magpie 代理。
//   在 magpie web 打开的页面上非空；在应用窗口里是 ""（127.0.0.1 就是服务自己的机器），
//   magpie 版本较旧时同样是 ""。
//
// 所以判定只有两分支：service 非空 → 用它；为空 → 一律当本机，跳 127.0.0.1:<consolePort>。
// 绝不能拿 location.hostname 判断「是不是本机」：桌面 Magpie 用 WebView2 加载插件页时
// hostname 是空字符串，据此判远程会永远停在引导页（0.2.0 的 bug，本机与云端同时中招）。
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

  if (manual) manual.href = target;

  // 唯一确实进不去的情况：页面是 https 打开（magpie web）但 magpie 没给 service ——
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

  if (msg) msg.textContent = "正在打开 OFM 控制台…";
  // 兜底：正常情况 replace 会立刻卸载本页；万一被沙箱/策略拦住，1.2s 后给出实际目标地址。
  setTimeout(() => {
    if (msg && !document.hidden) {
      msg.textContent = `没能自动跳转（目标 ${target}）。点下面的「手动打开」，或在浏览器直接访问该地址。`;
    }
  }, 1200);
  location.replace(target);
})();
