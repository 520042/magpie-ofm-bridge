import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sourceReady, readForwardKey, latestTag, syncSource, probe, readState } from "../runtime.mjs";
import { startFakeOfm } from "./fake-ofm.mjs";

function fakeSrc(dir) {
  mkdirSync(join(dir, "src", ".git"), { recursive: true });
  mkdirSync(join(dir, "src", "packages", "standalone", "web"), { recursive: true });
  writeFileSync(join(dir, "src", "packages", "standalone", "cli.mjs"), "");
  writeFileSync(join(dir, "src", "packages", "standalone", "web", "index.html"), "<html></html>");
}

test("sourceReady：必须同时有 .git、cli.mjs 与已构建前端", () => {
  const dir = mkdtempSync(join(tmpdir(), "ofm-rt-"));
  assert.equal(sourceReady(dir), false);
  fakeSrc(dir);
  assert.equal(sourceReady(dir), true);
});

test("readForwardKey：从服务数据目录的 settings.json 取", () => {
  const dir = mkdtempSync(join(tmpdir(), "ofm-home-"));
  assert.equal(readForwardKey(dir), "");
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ forwardKey: " sk-abc " }));
  assert.equal(readForwardKey(dir), "sk-abc");
});

test("probe：只有 service 含 our-free-model 才算在线", async () => {
  const fake = await startFakeOfm();
  const ok = await probe(fake.url);
  assert.equal(ok.online, true);
  assert.equal(ok.info.version, "3.2.6");
  const bad = await probe("http://127.0.0.1:1");
  assert.equal(bad.online, false);
  assert.match(bad.reason, /连不上/);
  await fake.close();
});

test("latestTag：latest 查 API，指定 tag 直接返回", async () => {
  const t = await latestTag({
    repo: "a/b",
    ref: "latest",
    fetchImpl: async () => ({ ok: true, json: async () => ({ tag_name: "v3.2.6" }) }),
  });
  assert.equal(t, "v3.2.6");
  const pinned = await latestTag({ ref: "v3.1.0", fetchImpl: async () => { throw new Error("不该查 API"); } });
  assert.equal(pinned, "v3.1.0");
  await assert.rejects(
    () => latestTag({ ref: "latest", fetchImpl: async () => ({ ok: false, status: 403, json: async () => ({}) }) }),
    /HTTP 403/,
  );
});

test("syncSource：首次 clone 走 sparse，并写下 state", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ofm-sync-"));
  const calls = [];
  const runner = (git, args) => {
    calls.push(args.join(" "));
    if (args[0] === "clone") fakeSrc(dir);
    if (args.includes("rev-parse")) return { code: 0, out: "abc123\n" };
    return { code: 0, out: "" };
  };
  const r = await syncSource({
    dataDir: dir,
    ref: "v3.2.6",
    git: "git",
    runner,
    fetchImpl: async () => ({ ok: true, json: async () => ({ tag_name: "v3.2.6" }) }),
  });
  assert.equal(r.status, "cloned");
  assert.equal(r.tag, "v3.2.6");
  assert.ok(calls.some((c) => c.includes("--sparse") && c.includes("--filter=blob:none")));
  assert.ok(calls.some((c) => c.includes("sparse-checkout set") && c.includes("packages")));
  const st = readState(dir);
  assert.equal(st.tag, "v3.2.6");
  assert.equal(st.head, "abc123");
});

test("syncSource：tag 没变就 up-to-date；mode=check 只报 outdated 不动仓库", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ofm-sync2-"));
  fakeSrc(dir);
  writeFileSync(join(dir, "source-state.json"), JSON.stringify({ tag: "v3.2.6", ref: "v3.2.6", checkedAt: Date.now() }));
  let touched = 0;
  const runner = () => { touched++; return { code: 0, out: "" }; };
  const same = await syncSource({ dataDir: dir, ref: "v3.2.6", git: "git", runner });
  assert.equal(same.status, "up-to-date");

  touched = 0;
  const chk = await syncSource({
    dataDir: dir,
    ref: "latest",
    git: "git",
    mode: "check",
    runner: () => { touched++; return { code: 0, out: "" }; },
    fetchImpl: async () => ({ ok: true, json: async () => ({ tag_name: "v9.9.9" }) }),
  });
  assert.equal(chk.status, "outdated");
  assert.equal(chk.have, "v3.2.6");
  assert.equal(touched, 0, "check 模式不该跑 git");
});

test("syncSource：没有 git 直接报可读错误", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ofm-sync3-"));
  await assert.rejects(() => syncSource({ dataDir: dir, git: "" }), /需要 git/);
});

test("state 文件是原子写的（不留 .tmp）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ofm-sync4-"));
  fakeSrc(dir);
  await syncSource({
    dataDir: dir,
    ref: "v1.2.3",
    git: "git",
    runner: (git, args) => (args.includes("rev-parse") ? { code: 0, out: "def456\n" } : { code: 0, out: "" }),
  });
  const raw = readFileSync(join(dir, "source-state.json"), "utf8");
  assert.equal(JSON.parse(raw).tag, "v1.2.3");
  assert.equal(existsSync(join(dir, "source-state.json.tmp")), false, "原子写不该留下临时文件");
});
