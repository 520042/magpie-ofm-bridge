import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const html = readFileSync(join(ROOT, "page", "index.html"), "utf8");
const boot = readFileSync(join(ROOT, "page", "boot.js"), "utf8");
const css = readFileSync(join(ROOT, "page", "page.css"), "utf8");

test("package.json 的 page 声明指向真实文件", () => {
  const page = pkg.magpie.page;
  assert.ok(page, "必须有 magpie.page");
  assert.equal(page.file, "page/index.html");
  assert.equal(page.icon, "page/icon.svg");
  assert.ok(existsSync(join(ROOT, page.file)));
  assert.ok(existsSync(join(ROOT, page.icon)));
  assert.ok(existsSync(join(ROOT, page.file.replace("index.html", "boot.js"))));
});

test("page.service 的端口与 options.consolePort 默认值一致", () => {
  const svc = pkg.magpie.page.service;
  assert.equal(svc.option, "consolePort");
  assert.equal(svc.port, pkg.magpie.options.consolePort, "service.port 必须等于 consolePort 默认值，否则远程桥页端口对不上");
  assert.equal(pkg.magpie.options.port, 18910);
  assert.notEqual(pkg.magpie.options.port, pkg.magpie.options.consolePort, "服务端口与桥页端口不能相同");
});

test("boot.js：service 非空用它，为空一律当本机 127.0.0.1:consolePort", () => {
  const code = boot.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
  assert.match(code, /window\.magpie\?\.service/);
  assert.match(code, /options\?\.consolePort/);
  assert.match(code, /const fallbackPort = 18911;/);
  assert.ok(code.includes("const local = `http://127.0.0.1:${port}`"), "本机回落必须写死回环地址");
  // 0.2.0 的 bug 是「hostname 不在回环白名单就 return」；现在 hostname 只用来识别桌面外壳
  // （wails.localhost），不再拿它当「远程/本机」的拦截条件。
  assert.match(code, /const appShell = .*location\.hostname/);
  assert.doesNotMatch(code, /loopback\s*&&\s*!loopback/);
  // 唯一允许放弃的条件：https 且既没有同域相对 service 也没有 magpie.service（旧版 Magpie）
  assert.match(code, /location\.protocol === "https:" && !service && !appShell && !relService/);
});

test("boot.js：地址优先级 = 同域相对 service → magpie.service → 回环；ready/options 有超时", () => {
  const code = boot.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
  // F12：公网入口不注入 service，从 /_magpie/plugin/<hash>/ 前缀推导 _magpie/service/
  assert.match(code, /_magpie\\\/plugin/, "必须匹配 /_magpie/plugin/<hash>/ 前缀");
  assert.match(code, /"_magpie\/service\/"/, "拼出相对 service 路径");
  assert.match(code, /\(service \|\| \(appShell \? local : relService \|\| local\)\)/, "优先级：service → 桌面外壳走 local → 公网走 relService → local");
  assert.match(code, /wails\\.localhost/, "桌面外壳 wails.localhost 必须识别（0.2.6 曾把它当公网跳相对 service → 404）");
  // F13：bridge.js 缺失或宿主不回应时，ready 与 options.get 不能无限挂起
  assert.match(code, /const withTimeout =/, "必须带 withTimeout");
  assert.match(code, /withTimeout\(window\.magpie\.ready, 1500\)/);
  assert.match(code, /withTimeout\(window\.magpie\?\.options\?\.get\?\.\(\), 1500\)/);
  // 跳转前探活（no-cors GET /healthz）+ 30s 内每 800ms 重试
  assert.match(code, /fetch\(target \+ "healthz", \{ mode: "no-cors"/);
  assert.match(code, /await new Promise\(\(r\) => setTimeout\(r, 800\)\)/);
});

test("boot.js：同 frame 导航进桥页（不嵌 iframe、不弹窗）", () => {
  const code = boot.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
  assert.match(code, /location\.replace\(target\)/, "必须同 frame 导航");
  assert.match(code, /manual\.target = "_blank"/);
  assert.match(code, /classList\.add\("cta"\)/, "导航被拦时要有可点的兜底按钮");
  assert.match(code, /没能自动进入控制台/);
  assert.doesNotMatch(code, /window\.open\(/, "0.2.2 的弹窗路线实测无效");
  assert.doesNotMatch(code, /createElement\("iframe"\)/, "Magpie 插件页 CSP frame-src 'none' 会拦内嵌 iframe");
});

test("index.html 说明了控制台在本页打开", () => {
  assert.match(html, /在本页直接打开/);
});

test("page.css 保留 CTA 按钮样式", () => {
  assert.match(css, /a\.cta\s*\{/);
  assert.doesNotMatch(css, /#ofm-frame/, "内嵌 iframe 方案已被否决，样式同步移除");
});

test("页面没有内联脚本/内联事件（沙箱会拦）", () => {
  assert.doesNotMatch(html, /<script(?![^>]*\ssrc=)[^>]*>/i);
  assert.doesNotMatch(html, /\son(click|load|error|submit|change)=/i);
  assert.match(html, /<script src="boot\.js"><\/script>/);
});

test("必须先加载 Magpie 宿主桥 _magpie/bridge.js（否则 window.magpie 恒为 undefined）", () => {
  assert.match(html, /<script src="_magpie\/bridge\.js"><\/script>/);
  const bridgeAt = html.indexOf('src="_magpie/bridge.js"');
  const bootAt = html.indexOf('src="boot.js"');
  assert.ok(bridgeAt >= 0 && bootAt > bridgeAt, "bridge.js 必须在 boot.js 之前加载");
});

test("CSS 注释成对（防提前闭合把整页样式吃掉）", () => {
  assert.equal((css.match(/\/\*/g) || []).length, (css.match(/\*\//g) || []).length);
  assert.equal(css.split("{").length, css.split("}").length);
});
