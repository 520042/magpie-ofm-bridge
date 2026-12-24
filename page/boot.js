// magpie.page 引导页：把侧栏页跳到 OFM 控制台桥页（本插件的 console 代理）。
//
// 通过 magpie web 远程访问时，window.magpie.service 是 magpie 代理出来的本地服务地址
// （同一个公网入口、带 Magpie 登录态）；桌面窗口里为空，回落 http://127.0.0.1:<consolePort>。
// 桥页自身只监听回环，且只放行控制台路径（不代理 /v1），见 console.mjs 的信任边界说明。
(async () => {
  const fallbackPort = 18911;
  const msg = document.getElementById("msg");
  const manual = document.getElementById("manual");
  let service = "";
  let port = fallbackPort;

  try {
    await window.magpie?.ready;
    if (typeof window.magpie?.service === "string") service = window.magpie.service;
  } catch {}
  try {
    const options = await window.magpie?.options?.get?.();
    const configured = Number(options?.consolePort);
    if (Number.isInteger(configured) && configured >= 1024 && configured <= 65535) port = configured;
  } catch {}

  const loopback = /^(?:127(?:\.\d+){3}|localhost|\[::1\])$/i.test(location.hostname);
  const base = service ? service.replace(/\/+$/, "") : `http://127.0.0.1:${port}`;

  if (manual) manual.href = base + "/";
  if (!service && !loopback) {
    if (msg) {
      msg.textContent =
        "OFM 控制台只监听运行 Magpie 的那台机器。请从 Magpie 的页面入口打开（会走 magpie 代理），" +
        `或先做 SSH 端口转发：ssh -N -L ${port}:127.0.0.1:${port} <user>@${location.hostname}`;
    }
    return;
  }

  if (msg) msg.textContent = "正在打开 OFM 控制台…";
  location.replace(base + "/");
})();
