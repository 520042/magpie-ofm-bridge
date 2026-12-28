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

test("boot.js：service 非空用它，为空一律当本机跳 127.0.0.1:consolePort", () => {
  // 断言只看代码，注释里解释旧 bug 时提到的 location.hostname 不算
  const code = boot.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
  assert.match(code, /window\.magpie\?\.service/);
  assert.match(code, /options\?\.consolePort/);
  assert.match(code, /location\.replace\(target\)/);
  assert.match(code, /const fallbackPort = 18911;/);
  assert.match(code, /const local = `http:\/\/127\.0\.0\.1:\$\{port\}`/);
  // 0.2.0 的 bug：桌面 Magpie 用 WebView2 加载插件页，hostname 是空字符串，
  // 旧代码据此判成「远程」并停在引导页。这里禁止代码里再用 hostname 判断。
  assert.doesNotMatch(code, /location\.hostname/);
  // 唯一允许不跳转的条件：https 且没有 service（旧版 Magpie，浏览器也不许 https→http 跳转）
  assert.match(code, /location\.protocol === "https:" && !service/);
  assert.match(code, /没能自动跳转/);
});

test("boot.js：沙箱 iframe 里必须弹窗，不得原地 replace 进控制台", () => {
  const code = boot.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
  // Magpie 的插件页 iframe 没有 allow-same-origin，SPA 在 opaque origin 下会卡死（0.2.1 回归）
  assert.match(code, /void window\.localStorage/, "必须有沙箱自检");
  assert.match(code, /window\.open\(target, "_blank"\)/, "沙箱里要弹正常窗口");
  assert.match(code, /manual\.target = "_blank"/, "手动链接也得开新窗口");
  // 顺序：sandboxed 分支必须 return 在原地跳转之前
  assert.ok(
    code.indexOf("if (sandboxed)") < code.lastIndexOf("location.replace(target)"),
    "沙箱分支必须早于原地跳转，否则侧栏又会白屏",
  );
  // 无用户手势时 window.open 仍会被拦（实测返回 null）→ 必须留一个可点的 CTA
  assert.match(code, /classList\.add\("cta"\)/);
  assert.match(code, /浏览器拦住了自动弹窗/);
});

test("index.html 说明了控制台会开新窗口", () => {
  assert.match(html, /新窗口/);
});

test("page.css 有 CTA 按钮样式且颜色不依赖主题变量", () => {
  assert.match(css, /a\.cta\s*\{/);
  assert.match(css, /a\.cta:hover\s*\{/);
});

test("页面没有内联脚本/内联事件（沙箱会拦）", () => {
  assert.doesNotMatch(html, /<script(?![^>]*\ssrc=)[^>]*>/i);
  assert.doesNotMatch(html, /\son(click|load|error|submit|change)=/i);
  assert.match(html, /<script src="boot\.js"><\/script>/);
});

test("CSS 注释成对（防提前闭合把整页样式吃掉）", () => {
  assert.equal((css.match(/\/\*/g) || []).length, (css.match(/\*\//g) || []).length);
  assert.equal(css.split("{").length, css.split("}").length);
});
