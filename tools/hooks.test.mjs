import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ofmBridge, { parseEndpoint, toMagpieModel, windowsFromService } from "../index.mjs";
import { FAKE_KEY, startFakeOfm } from "./fake-ofm.mjs";

const rndPort = () => 21000 + Math.floor(Math.random() * 3000);

test("parseEndpoint：留空 / 只填 Key / 地址+Key", () => {
  assert.deepEqual(parseEndpoint("http://127.0.0.1:18910", ""), { base: "http://127.0.0.1:18910", key: "", manual: false });
  const only = parseEndpoint("http://127.0.0.1:18910", "sk-abc");
  assert.equal(only.manual, false);
  assert.equal(only.key, "sk-abc");
  const two = parseEndpoint("http://127.0.0.1:18910", "1.2.3.4:9 sk-abc");
  assert.equal(two.base, "http://1.2.3.4:9");
  assert.equal(two.key, "sk-abc");
  assert.equal(two.manual, true);
});

test("toMagpieModel：上下文/输出/思考档位/视觉能力按上游字段取", () => {
  const m = toMagpieModel(
    {
      id: "big-pickle",
      context_window: 262144,
      max_output_tokens: 131072,
      reasoning: true,
      x_ofm_efforts: ["light", "balanced", "deep"],
      x_ofm_capabilities: ["chat", "vision"],
    },
    "http://x/v1",
  );
  assert.equal(m.id, "big-pickle");
  assert.equal(m.providerID, "ofm");
  assert.equal(m.limit.context, 262144);
  assert.equal(m.limit.output, 131072);
  assert.equal(m.capabilities.attachment, true);
  assert.equal(m.capabilities.input.image, true);
  assert.deepEqual(Object.keys(m.variants).sort(), ["balanced", "deep", "light"]);
  assert.equal(m.api.url, "http://x/v1");

  // 斜杠转义 + 缺字段兜底
  const m2 = toMagpieModel({ id: "a/b" }, "http://x/v1");
  assert.equal(m2.id, "a-b");
  assert.equal(m2.limit.context, 32768);
  assert.equal(m2.capabilities.input.image, false);
  assert.equal(toMagpieModel(null, "http://x/v1"), null);
});

test("windowsFromService：主窗口是已用量，展示窗口一律 aside", () => {
  const windows = windowsFromService({
    summary: { channels: { accounts: [{ id: 1 }, { id: 2 }], providers: { a: {}, b: {} } }, eacAuth: { available: true, authorized: false } },
    stats: { requests: 7, days: [{ date: "d1", requests: 2 }, { date: "d2", requests: 5 }], grand: { input: 1200, output: 800, reasoning: 0 } },
    models: [{ id: "x" }, { id: "y" }],
    version: "3.2.6",
    sourceTag: "v3.2.6",
  });
  const main = windows.find((w) => w.group);
  assert.equal(main.name, "今日请求");
  assert.equal(main.amount, 5, "amount 必须是已用量（取最后一天）");
  assert.equal(main.limit, undefined, "无上限就别硬塞 limit");
  for (const w of windows.filter((x) => x !== main)) assert.equal(w.aside, true, "展示窗口要 aside");
  const tokens = windows.find((w) => w.name === "累计 token");
  assert.equal(tokens.balance, 2000);
  assert.equal(windows.find((w) => w.name === "可调用模型").display, "2 个");
  assert.equal(windows.find((w) => w.name === "账号渠道").display, "2 个账号 · 2 个渠道");
  assert.equal(windows.find((w) => w.name === "EAC 授权").display, "未授权（去控制台）");
  assert.match(windows.find((w) => w.name === "上游版本").display, /3\.2\.6/);
});

test("windowsFromService：字段缺失也不崩，token 为 0 时不塞空窗口", () => {
  const windows = windowsFromService({ summary: null, stats: null, models: null, version: "", sourceTag: "" });
  assert.equal(windows.find((w) => w.name === "累计 token"), undefined);
  assert.equal(windows.find((w) => w.name === "今日请求").amount, 0);
});

test("插件钩子：config / usage / loader / models 全部对着假服务跑通", async () => {
  const fake = await startFakeOfm();
  const dir = mkdtempSync(join(tmpdir(), "ofm-bridge-"));
  writeFileSync(join(dir, "settings.json"), "{}");
  const plugin = await ofmBridge(
    { directory: dir },
    { autoStart: false, baseURL: fake.url, apiKey: FAKE_KEY, consolePort: rndPort(), dataDir: join(dir, "run") },
  );

  const conf = {};
  await plugin.config(conf);
  assert.equal(conf.provider.ofm.api, `${fake.url}/v1`);
  assert.match(conf.provider.ofm.keysUrl, /^http:\/\/127\.0\.0\.1:\d+\/$/);

  const usage = await plugin.auth.usage({ key: `${fake.url} ${FAKE_KEY}` });
  assert.ok(Array.isArray(usage.windows) && usage.windows.length >= 4, JSON.stringify(usage));
  assert.equal(usage.windows.find((w) => w.group).amount, 5);
  assert.equal(usage.signIn, "kept");

  const loaded = await plugin.loader(async () => ({ key: `${fake.url} ${FAKE_KEY}` }));
  assert.equal(loaded.baseURL, `${fake.url}/v1`);
  const res = await loaded.fetch(`${fake.url}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "big-pickle", messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.choices[0].message.content, "ok");

  const models = await plugin.provider.models({ models: {} }, { auth: { key: `${fake.url} ${FAKE_KEY}` } });
  assert.ok(models["big-pickle"], "应发现上游模型");
  assert.equal(models["big-pickle"].limit.context, 262144);

  await plugin.lifecycle.dispose();
  await fake.close();
});

test("服务没起来时 usage 报可读原因，而不是抛异常", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ofm-bridge-dead-"));
  const plugin = await ofmBridge({ directory: dir }, {
    autoStart: false,
    baseURL: "http://127.0.0.1:21999",
    apiKey: "",
    consolePort: rndPort(),
    dataDir: join(dir, "run"),
  });
  const usage = await plugin.auth.usage({ key: "" });
  assert.match(usage.error, /连不上|没在运行/);
  assert.equal(usage.signIn, "kept");
  await plugin.lifecycle.dispose();
});

test("authorize：留空也能自动读托管 Key 并验活", async () => {
  const fake = await startFakeOfm();
  const dir = mkdtempSync(join(tmpdir(), "ofm-bridge-auth-"));
  const plugin = await ofmBridge({ directory: dir }, {
    autoStart: false,
    baseURL: fake.url,
    apiKey: FAKE_KEY,
    consolePort: rndPort(),
    dataDir: join(dir, "run"),
  });
  try {
    const method = plugin.auth.methods[0];
    const r = await method.authorize({ endpoint: "" });
    assert.equal(r.type, "success", r.error || "");
    // 只回 Key，不能回 "base key"（否则 Magpie 会拼出 `Bearer http://... key`）
    assert.equal(r.key, FAKE_KEY);
    assert.doesNotMatch(r.key, /^https?:\/\//);
  } finally {
    await plugin.lifecycle.dispose();
    await fake.close();
  }
});
