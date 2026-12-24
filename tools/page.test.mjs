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

test("boot.js：优先 magpie.service，桌面回落 127.0.0.1:consolePort，跳桥页根路径", () => {
  assert.match(boot, /window\.magpie\?\.service/);
  assert.match(boot, /options\?\.consolePort/);
  assert.match(boot, /location\.replace\(base \+ "\/"\)/);
  assert.match(boot, /const fallbackPort = 18911;/);
  // 非回环且没有 service 时必须给 SSH 提示而不是白屏
  assert.match(boot, /ssh -N -L/);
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
