/**
 * check-upstream.mjs —— 上游 OFM 契约校验与基线推进
 *
 * 为什么需要：本插件**不 vendor 上游代码**，运行时直接 sparse clone 上游 tag。
 * 上游一改接口形状（`/health` 字段、`forwardKey` 位置、`cli.mjs` 参数、
 * `/api/management/session`），插件不会编译报错，而是静默起不来或 401。
 * 所以把「我们依赖的上游事实」钉进 `upstream.lock.json`，由 CI 定时比对。
 *
 * 判据两层：
 *   1. **blob sha**（取自 commit → tree，一次拿全量）→ 内容变了，提示复核；
 *   2. **marker 存在性**（取自 raw.githubusercontent 原文）→ 关键字还在不在，
 *      这才是「会不会坏」的硬判据。marker 缺了 = 破坏性漂移，`--bump` 拒绝推进。
 *
 * 为什么不用 contents API 读文本：`service.mjs` / `management.mjs` 体积大，
 * contents API 会把整份 base64 塞回来，直连实测 45s 超时。tree + raw 快得多。
 *
 * 用法：
 *   node tools/check-upstream.mjs                 # 只检查（CI 定时跑）
 *   node tools/check-upstream.mjs --json          # 机器输出（workflow 用）
 *   node tools/check-upstream.mjs --bump          # 复核通过后把基线推到最新 tag
 *
 * 退出码：0 = 无漂移；20 = 有漂移（marker 仍在）；21 = 破坏性漂移（marker 丢了）；1 = 取不到上游
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LOCK = path.join(HERE, "..", "upstream.lock.json");
const UA = "magpie-ofm-bridge-check-upstream";

function readLock() {
  return JSON.parse(fs.readFileSync(LOCK, "utf8"));
}

function authHeaders() {
  return {
    "user-agent": UA,
    ...(process.env.GITHUB_TOKEN ? { authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}),
  };
}

async function gh(url, fetchImpl = fetch, tries = 3) {
  let last = "";
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetchImpl(url, {
        headers: { accept: "application/vnd.github+json", ...authHeaders() },
        signal: AbortSignal.timeout(45_000),
      });
      if (res.ok) return res.json();
      last = `HTTP ${res.status}` + (res.status === 403 || res.status === 429 ? "（限流：CI 里务必传 GITHUB_TOKEN）" : "");
      if (res.status < 500 && res.status !== 429) break; // 4xx 重试没意义
    } catch (e) {
      last = String(e?.message ?? e);
    }
    await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
  }
  throw new Error(`GET ${url} 失败：${last}`);
}

async function rawText(repo, ref, filePath, fetchImpl = fetch, tries = 3) {
  const url = `https://raw.githubusercontent.com/${repo}/${ref}/${filePath}`;
  let last = "";
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetchImpl(url, { headers: { "user-agent": UA }, signal: AbortSignal.timeout(45_000) });
      if (res.ok) return res.text();
      last = `HTTP ${res.status}`;
    } catch (e) {
      last = String(e?.message ?? e);
    }
    await new Promise((r) => setTimeout(r, 1200 * (i + 1)));
  }
  throw new Error(`GET ${url} 失败：${last}`);
}

/** 一次拿到该 ref 的整棵树（path → blob sha），避免逐文件拉 contents（大文件会超时）。 */
async function treeAt(repo, ref, fetchImpl) {
  const commit = await gh(`https://api.github.com/repos/${repo}/commits/${encodeURIComponent(ref)}`, fetchImpl);
  const treeSha = commit?.commit?.tree?.sha;
  if (!treeSha) throw new Error(`取不到 ${ref} 的 tree sha`);
  const tree = await gh(`https://api.github.com/repos/${repo}/git/trees/${treeSha}?recursive=1`, fetchImpl);
  const map = new Map();
  for (const e of tree?.tree || []) if (e.type === "blob") map.set(e.path, e.sha);
  return { commit: commit.sha, map };
}

export async function checkUpstream({ mode = "check", fetchImpl = fetch, log = console } = {}) {
  const lock = readLock();
  const out = (m) => {
    if (mode !== "json") log.log(m);
  };

  const release = await gh(`https://api.github.com/repos/${lock.repo}/releases/latest`, fetchImpl);
  const tag = String(release.tag_name || "");
  out(`上游最新：${tag}（${String(release.published_at || "").slice(0, 10)}）`);
  out(`基线锁定：${lock.tag}（${lock.lockedAt}）`);

  const tree = await treeAt(lock.repo, tag, fetchImpl);

  const rows = [];
  for (const c of lock.contracts || []) {
    const have = tree.map.get(c.path) || "";
    let text = "";
    let error = "";
    try {
      text = await rawText(lock.repo, tag, c.path, fetchImpl);
    } catch (e) {
      error = String(e?.message ?? e);
    }
    const missing = error ? [] : (c.markers || []).filter((m) => !text.includes(m));
    const same = !!have && have === c.blob;
    rows.push({ id: c.id, path: c.path, same, have, missing, error });
    if (error) {
      out(`  ! ${c.id} 取不到原文：${error}`);
      continue;
    }
    const mark = missing.length ? "✗ 关键字丢失" : same ? "· 未变" : "↑ 内容有变";
    out(`  ${mark}  ${c.id}  ${c.path}`);
    if (missing.length) out(`      缺：${missing.join(", ")}`);
  }

  const errored = rows.filter((r) => r.error);
  const broken = rows.filter((r) => r.missing.length);
  const drifted = tag !== lock.tag || rows.some((r) => !r.same);
  // 取不到 ≠ 上游改坏了：分开报，免得 CI 误报「要改代码」
  const status = broken.length ? "broken" : errored.length ? "error" : drifted ? "drift" : "clean";

  if (mode === "bump") {
    if (broken.length) {
      const msg = `marker 丢失，拒绝推进基线：${broken.map((b) => b.id).join(", ")}`;
      log.error(`\n✗ ${msg}`);
      return { status: "refused", error: msg, tag, rows };
    }
    if (errored.length) {
      const msg = `有文件取不到，拒绝推进基线：${errored.map((b) => b.id).join(", ")}`;
      log.error(`\n✗ ${msg}`);
      return { status: "refused", error: msg, tag, rows };
    }
    const next = {
      ...lock,
      lockedAt: new Date().toISOString(),
      tag,
      contracts: (lock.contracts || []).map((c) => ({ ...c, blob: rows.find((r) => r.id === c.id)?.have || c.blob })),
    };
    const tmp = `${LOCK}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n");
    fs.renameSync(tmp, LOCK);
    out(`\n✓ 基线已推进到 ${tag}（commit ${String(tree.commit).slice(0, 8)}）`);
    return { status: "bumped", tag, rows };
  }

  out(
    `\n结论：${
      status === "clean" ? "无漂移"
        : status === "drift" ? "上游有改动，需复核桥接映射"
        : status === "broken" ? "破坏性漂移，插件要改代码"
        : "有文件取不到（网络/限流），稍后重跑"
    }`,
  );
  if (mode === "json") log.log(JSON.stringify({ status, tag, base: lock.tag, commit: tree.commit, rows }));
  return { status, tag, base: lock.tag, rows, commit: tree.commit };
}

async function main() {
  const argv = process.argv.slice(2);
  const mode = argv.includes("--bump") ? "bump" : argv.includes("--json") ? "json" : "check";
  try {
    const r = await checkUpstream({ mode });
    if (r.status === "broken" || r.status === "refused") process.exitCode = 21;
    else if (r.status === "drift") process.exitCode = 20;
    else if (r.status === "error") process.exitCode = 1;
  } catch (e) {
    if (mode === "json") console.log(JSON.stringify({ status: "error", error: e?.message ?? String(e) }));
    else console.error(`\n✗ ${e?.message ?? e}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();