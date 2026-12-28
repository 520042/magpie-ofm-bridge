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
  // 桌面 Magpie 用 WebView2 加载插件页，hostname 是空字符串，禁止再用它判远程（0.2.0 的 bug）
  assert.doesNotMatch(code, /location\.hostname/);
  // 唯一允许不内嵌的条件：https 且没有 service（旧版 Magpie，浏览器也不许 https 里开 http）
  assert.match(code, /location\.protocol === "https:" && !service/);
});

test("boot.js：侧栏里内嵌全屏 iframe 指向桥页，不导航也不弹窗", () => {
  const code = boot.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
  assert.match(code, /document\.createElement\("iframe"\)/, "必须内嵌 iframe");
  assert.match(code, /frame\.src = target/);
  assert.match(code, /id = "ofm-frame"/);
  assert.doesNotMatch(code, /window\.open\(/, "0.2.2 的弹窗路线实测无效");
  assert.doesNotMatch(code, /location\.replace\(/, "导航版实测停在 SPA 启动态，改用内嵌");
  assert.match(code, /addEventListener\("load"/, "要有未加载出来的兜底提示");
});

test("index.html 说明控制台内嵌在本页", () => {
  assert.match(html, /内嵌在本页/);
});

test("page.css 有全屏 iframe 样式", () => {
  assert.match(css, /#ofm-frame\s*\{/);
  assert.ok(css.includes("position: fixed"), "iframe 必须铺满侧栏");
  assert.match(css, /a\.cta\s*\{/);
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
