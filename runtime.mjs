// runtime.mjs —— 托管上游 Our Free Model 独立服务：拉源码 → 起服务 → 探活 → 跨宿主存活。
//
// 与 miraihub/wbbridge 桥接的区别：上游**没有 Linux 桌面二进制**，但它是一个
// 零运行时依赖的 Node 项目，`packages/standalone/cli.mjs` 可以直接跑，
// 而且构建好的前端产物 `packages/standalone/web` 已在仓库里 —— 所以
// 「sparse git clone + node cli.mjs」就是最省事、跨平台的部署方式，
// 不需要 npm install（实测 291MB / 58s，起服务后 /health 直接 200）。
//
// 所有权与存活：
//   · 本插件 spawn 的进程用 **detached**（Windows 也 detach），并且 dispose 默认**不杀**
//     —— Magpie 插件宿主重启很频繁（实测一天几十次），杀了会留下 ECONNREFUSED 空窗（502）。
//   · 已有实例（用户自己跑的 / 上一代宿主留下的）→ 只 attach，不接管。
//   · 我们起的记 `service.lock`（pid + tag），下次 ensure 先看锁再看探活。
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";

const LOCK_PRODUCT = "ofm-bridge";
const DEFAULT_REPO = "Ebony-Vinyl/dsh-our-free-model";
/** sparse 检出这几项就够跑独立服务（packages/local-hub 也必须带上，standalone 会 import 它）。 */
const SPARSE_DIRS = ["packages", "src", "vendor", "locale"];
const READY_PATH = "/health";

function str(v) {
  return typeof v === "string" ? v.trim() : "";
}
function num(v, d = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
}

export function magpieConfigRoot(input) {
  const given = str(input?.directory) || str(input?.worktree);
  if (given) return path.resolve(given);
  return path.join(process.env.USERPROFILE || process.env.HOME || ".", ".config", "magpie");
}

export function defaultDataDir(input) {
  return path.join(magpieConfigRoot(input), "ofm-bridge");
}

/* ────────────────────────── 探活 ────────────────────────── */

/** 判据：GET /health 且 service 含 our-free-model —— 只看端口 200 会误认别的服务。 */
export async function probe(base, ms = 1500) {
  const url = `${base.replace(/\/+$/, "")}${READY_PATH}`;
  try {
    const res = await fetch(url, { method: "GET", headers: { accept: "application/json" }, signal: AbortSignal.timeout(ms) });
    const text = await res.text().catch(() => "");
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* 非 JSON */ }
    if (res.ok && json && String(json.service || "").includes("our-free-model")) {
      return { online: true, status: res.status, info: json };
    }
    if (res.ok) return { online: false, status: res.status, reason: `${url} 200 但不是 OFM（service=${json?.service ?? "?"}）` };
    return { online: false, status: res.status, reason: `${url} 返回 HTTP ${res.status}` };
  } catch (e) {
    return {
      online: false,
      reason: e?.name === "TimeoutError" ? `连不上 ${base}（超时）` : `连不上 ${base}（${e?.code ?? e?.message ?? "未知错误"}）`,
    };
  }
}

/* ────────────────────────── 可执行文件 ────────────────────────── */

function which(name) {
  const exts = process.platform === "win32" ? ["", ".exe", ".cmd", ".bat"] : [""];
  for (const dir of String(process.env.PATH || "").split(path.delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const p = path.join(dir, name + ext);
      try {
        if (fs.statSync(p).isFile()) return p;
      } catch { /* 下一个 */ }
    }
  }
  return "";
}

export function gitOf(options) {
  return str(options.gitPath) || which("git");
}

/**
 * 找 Node：上游 engines 要求 `^22.19.0 || >=24.0.0`。
 * ⚠️ 不能用 `process.execPath` 兜底 —— Magpie 插件宿主跑在 bun 上，
 * 拿 bun 去跑 OFM 属于换运行时，行为没验证过。找不到 node 就直接报错。
 */
/**
 * 找 Bun：上游 OpenCode 免费车道推理硬性要求本机 Bun（实测报
 * 「OpenCode 免费车道推理需要本机 Bun…或把路径写入 OUR_FREE_MODEL_BUN」）。
 * Magpie 自己就带一份 `~/.cache/magpie/bun/<ver>/magpie-bun.exe`，优先复用它。
 */
export function bunOf(options = {}) {
  const explicit = str(options.bunPath);
  if (explicit) return fs.existsSync(explicit) ? explicit : "";
  const fromPath = which("bun") || which("bun.exe");
  if (fromPath) return fromPath;
  const root = path.join(process.env.USERPROFILE || process.env.HOME || "", ".cache", "magpie", "bun");
  try {
    const dirs = fs.readdirSync(root).filter((d) => /^\d/.test(d)).sort().reverse();
    for (const d of dirs) {
      const p = path.join(root, d, process.platform === "win32" ? "magpie-bun.exe" : "magpie-bun");
      if (fs.existsSync(p)) return p;
    }
  } catch { /* 没有就算了 */ }
  return "";
}

export function nodeOf(options) {
  const explicit = str(options.nodePath);
  if (explicit) return fs.existsSync(explicit) ? explicit : "";
  const cand = which("node") || which("nodejs");
  if (cand) return cand;
  const base = path.basename(process.execPath || "").toLowerCase();
  if (base === "node.exe" || base === "node") return process.execPath;
  return "";
}

/* ────────────────────────── 上游源码 ────────────────────────── */

function statePath(dataDir) {
  return path.join(dataDir, "source-state.json");
}

export function readState(dataDir) {
  try {
    return JSON.parse(fs.readFileSync(statePath(dataDir), "utf8"));
  } catch {
    return {};
  }
}

export function writeState(dataDir, obj) {
  fs.mkdirSync(dataDir, { recursive: true });
  const tmp = `${statePath(dataDir)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n");
  fs.renameSync(tmp, statePath(dataDir));
}

export function sourceReady(dataDir) {
  const src = path.join(dataDir, "src");
  return (
    fs.existsSync(path.join(src, ".git")) &&
    fs.existsSync(path.join(src, "packages", "standalone", "cli.mjs")) &&
    fs.existsSync(path.join(src, "packages", "standalone", "web", "index.html"))
  );
}

/** 上游最新 release tag（`upstreamRef` 给了具体 tag/分支就直接用它，不查 API）。 */
export async function latestTag({ repo = DEFAULT_REPO, ref = "latest", fetchImpl = fetch, tries = 3 } = {}) {
  if (ref && ref !== "latest") return ref;
  let last = "";
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetchImpl(`https://api.github.com/repos/${repo}/releases/latest`, {
        headers: { accept: "application/vnd.github+json", "user-agent": "magpie-ofm-bridge" },
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) {
        last = `HTTP ${res.status}`;
        if (res.status < 500 && res.status !== 429) break;
      } else {
        const json = await res.json();
        const tag = str(json?.tag_name);
        if (!tag) throw new Error("上游 release 没有 tag_name");
        return tag;
      }
    } catch (e) {
      if (String(e?.message || "").includes("没有 tag_name")) throw e;
      last = e?.cause?.code || e?.message || String(e);
    }
    await new Promise((r) => setTimeout(r, 1200 * (i + 1)));
  }
  throw new Error(`查上游 release 失败：${last}`);
}

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", windowsHide: true, timeout: opts.timeoutMs || 600_000, env: { ...process.env, ...(opts.env || {}) }, cwd: opts.cwd });
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  return { code: r.status === null ? -1 : r.status, out, error: r.error ? String(r.error.message ?? r.error) : "" };
}

/**
 * 保证 `<dataDir>/src` 是「目标 tag 的 sparse 检出」。
 * mode=check 只报告；mode=sync 才真的 clone/checkout。
 */
export async function syncSource({
  dataDir,
  repo = DEFAULT_REPO,
  ref = "latest",
  mode = "sync",
  git = gitOf({}),
  now = Date.now(),
  log = () => {},
  runner = run,
  fetchImpl = fetch,
} = {}) {
  if (!git) throw new Error("源码模式需要 git：PATH 里找不到 git（可用选项 gitPath 指定绝对路径）");
  const src = path.join(dataDir, "src");
  const url = `https://github.com/${repo}.git`;
  const state = readState(dataDir);

  if (!fs.existsSync(path.join(src, ".git"))) {
    if (mode !== "sync") return { status: "missing", tag: "", src };
    log(`[source] clone ${url} (${ref === "latest" ? "latest release" : ref}) → ${src}\n`);
    fs.mkdirSync(dataDir, { recursive: true });
    const c = runner(git, ["clone", "--depth", "1", "--filter=blob:none", "--sparse", "--branch", ref === "latest" ? "main" : ref, url, src], { timeoutMs: 900_000, log });
    if (c.code !== 0) throw new Error(`git clone 失败（exit ${c.code}）：${tail(c.out)}`);
    const s = runner(git, ["-C", src, "sparse-checkout", "set", ...SPARSE_DIRS], { timeoutMs: 900_000, log });
    if (s.code !== 0) throw new Error(`sparse-checkout 失败（exit ${s.code}）：${tail(s.out)}`);
    const tag = ref === "latest" ? await latestTag({ repo, fetchImpl }) : ref;
    if (ref === "latest") {
      const t = runner(git, ["-C", src, "fetch", "--depth", "1", "origin", `tag`, tag], { timeoutMs: 600_000, log });
      if (t.code === 0) runner(git, ["-C", src, "checkout", "--detach", `tags/${tag}`], { timeoutMs: 300_000, log });
      else log(`[source] 取 tag ${tag} 失败，退回 main：${tail(t.out)}\n`);
    }
    writeState(dataDir, { ...state, repo, ref, tag, head: headOf(runner, git, src), clonedAt: new Date(now).toISOString(), checkedAt: now });
    return { status: "cloned", tag, src };
  }

  // 上次 clone 可能被宿主重启打断：.git 在、工作树不完整 —— 这里补一次 sparse-checkout
  if (!fs.existsSync(path.join(src, "packages", "standalone", "cli.mjs"))) {
    log("[source] 检出目录不完整（可能被中断），补跑 sparse-checkout\n");
    const fix = runner(git, ["-C", src, "sparse-checkout", "set", ...SPARSE_DIRS], { timeoutMs: 900_000, log });
    if (fix.code !== 0) throw new Error(`补 sparse-checkout 失败（exit ${fix.code}）：${tail(fix.out)}`);
  }

  let target = ref === "latest" ? "" : ref;
  if (ref === "latest") {
    try {
      target = await latestTag({ repo, fetchImpl });
    } catch (e) {
      log(`[source] 查上游 tag 失败（沿用现有源码）：${e?.message ?? e}\n`);
      return { status: "stale", tag: state.tag || "", src };
    }
  }
  if (target && state.tag === target && sourceReady(dataDir)) return { status: "up-to-date", tag: target, src };
  if (mode !== "sync") return { status: "outdated", tag: target, have: state.tag || "", src };

  log(`[source] 更新 ${state.tag || "?"} → ${target}\n`);
  const f = runner(git, ["-C", src, "fetch", "--depth", "1", "origin", "tag", target], { timeoutMs: 600_000, log });
  if (f.code !== 0) throw new Error(`git fetch tag ${target} 失败（exit ${f.code}）：${tail(f.out)}`);
  const co = runner(git, ["-C", src, "checkout", "--detach", `tags/${target}`], { timeoutMs: 300_000, log });
  if (co.code !== 0) throw new Error(`git checkout ${target} 失败（exit ${co.code}）：${tail(co.out)}`);
  // sparse 目录可能被上游改名，重新声明一次（幂等）
  runner(git, ["-C", src, "sparse-checkout", "set", ...SPARSE_DIRS], { timeoutMs: 600_000, log });
  writeState(dataDir, { ...state, repo, ref, tag: target, head: headOf(runner, git, src), checkedAt: now, updatedFrom: state.tag || "" });
  return { status: "updated", tag: target, from: state.tag || "", src };
}

function headOf(runner, git, src) {
  const r = runner(git, ["-C", src, "rev-parse", "HEAD"], { timeoutMs: 30_000 });
  return r.code === 0 ? r.out.trim().split(/\s+/).pop() : "";
}

function tail(text, n = 400) {
  const s = String(text ?? "").trim();
  return s.length > n ? "…" + s.slice(-n) : s;
}

/* ────────────────────────── 锁与进程 ────────────────────────── */

function lockPath(dataDir) {
  return path.join(dataDir, "service.lock");
}
function readLock(dataDir) {
  try {
    const j = JSON.parse(fs.readFileSync(lockPath(dataDir), "utf8"));
    return j && j.product === LOCK_PRODUCT ? j : null;
  } catch { return null; }
}
function writeLock(dataDir, info) {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(lockPath(dataDir), JSON.stringify({ product: LOCK_PRODUCT, ...info, at: new Date().toISOString() }));
  } catch { /* ignore */ }
}
function clearLock(dataDir, pid) {
  try {
    const j = readLock(dataDir);
    if (!j || !pid || j.pid === pid) fs.rmSync(lockPath(dataDir), { force: true });
  } catch { /* ignore */ }
}
function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}
export function killTree(pid) {
  if (!pid) return;
  if (process.platform === "win32") {
    try { spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }); } catch { /* ignore */ }
  } else {
    try { process.kill(-pid, "SIGTERM"); } catch { try { process.kill(pid, "SIGTERM"); } catch { /* ignore */ } }
  }
}

/** 服务自己的 API Key（上游写在数据目录 settings.json 的 forwardKey）。 */
export function readForwardKey(homeDir) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(homeDir, "settings.json"), "utf8"));
    return str(j.forwardKey);
  } catch {
    return "";
  }
}

/** 管理会话 Key：上游用它换的会话带 privileged 权限（forwardKey 换的会话没有，后台 agent-graph 等接口会 403）。 */
export function readManagementKey(homeDir) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(homeDir, "settings.json"), "utf8"));
    return str(j.managementKey);
  } catch {
    return "";
  }
}

/* ────────────────────────── 运行时 ────────────────────────── */

const instances = new Map();

export function getRuntime(input = {}, options = {}) {
  const dataDir = path.resolve(str(options.dataDir) || defaultDataDir(input));
  const existing = instances.get(dataDir);
  if (existing) return existing;
  const rt = createRuntime(dataDir, options);
  instances.set(dataDir, rt);
  return rt;
}

function createRuntime(dataDir, options) {
  const port = num(options.port, 18910) || 18910;
  const homeDir = path.join(dataDir, "home");
  const base = str(options.baseURL) || `http://127.0.0.1:${port}`;
  const logPath = path.join(dataDir, "service.log");
  let state = null; // { base, pid, attached, tag, label }
  let starting = null;
  let syncing = null;

  const appendLog = (s) => {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      fs.appendFileSync(logPath, String(s));
    } catch { /* ignore */ }
  };

  /** 该不该去查上游更新：距上次检查超过 updateIntervalHours 才查。 */
  function updateDue() {
    if (options.autoUpdate === false) return false;
    const hours = Math.max(1, num(options.updateIntervalHours, 6));
    const st = readState(dataDir);
    return !st.checkedAt || Date.now() - Number(st.checkedAt) > hours * 3600_000;
  }

  function ensureSourceSynced() {
    if (syncing) return syncing;
    syncing = syncSource({
      dataDir,
      repo: str(options.upstreamRepo) || DEFAULT_REPO,
      ref: str(options.upstreamRef) || "latest",
      git: gitOf(options),
      log: appendLog,
    })
      .then((r) => {
        appendLog(`[source] ${r.status} tag=${r.tag || "-"}\n`);
        return r;
      })
      .finally(() => { syncing = null; });
    return syncing;
  }

  async function start() {
    const git = gitOf(options);
    if (!git) throw Object.assign(new Error("找不到 git：OFM 桥需要 git 拉上游源码（可设选项 gitPath）"), { code: "no_git" });
    if (!sourceReady(dataDir)) {
      await ensureSourceSynced();
      if (!sourceReady(dataDir)) {
        throw Object.assign(
          new Error(`OFM 源码还没就位（${path.join(dataDir, "src")}）。首次要 clone 约 291MB，进度见 ${logPath}`),
          { code: "provisioning" },
        );
      }
    } else if (updateDue()) {
      // 已在跑就别动它；没在跑才顺手升级，避免打断在途请求
      const p = await probe(base, 900);
      if (!p.online) {
        ensureSourceSynced().catch((e) => appendLog(`[source] 更新失败：${e?.message ?? e}\n`));
      }
    }

    const node = nodeOf(options);
    if (!node) {
      throw Object.assign(
        new Error("找不到 node：上游要求 Node ^22.19.0 || >=24.0.0（可设选项 nodePath）。插件宿主跑在 bun 上，不能拿来跑 OFM。"),
        { code: "no_node" },
      );
    }

    const alive = await probe(base, 1200);
    if (alive.online) {
      state = { base, pid: 0, attached: true, tag: readState(dataDir).tag || "", label: "existing" };
      return state;
    }

    let logFd = "ignore";
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      logFd = fs.openSync(logPath, "a");
    } catch { /* ignore */ }
    const child = spawn(node, [path.join(dataDir, "src", "packages", "standalone", "cli.mjs"), "--port", String(port), "--data-dir", homeDir], {
      cwd: path.join(dataDir, "src"),
      stdio: ["ignore", logFd, logFd],
      windowsHide: true,
      detached: true, // 跨宿主存活：Magpie 插件宿主重启不再带走服务（502 空窗的根因）
      env: {
        ...process.env,
        OFM_HOME: homeDir,
        ...(bunOf(options) ? { OUR_FREE_MODEL_BUN: bunOf(options) } : {}),
      },
    });
    const pid = child.pid;
    try { child.unref(); } catch { /* ignore */ }
    writeLock(dataDir, { pid, base, tag: readState(dataDir).tag || "", node });
    state = { base, pid, attached: false, tag: readState(dataDir).tag || "", label: `node cli.mjs --port ${port}` };

    for (let i = 0; i < 120; i++) {
      await new Promise((r) => setTimeout(r, 250));
      const p = await probe(base, 800);
      if (p.online) return state;
    }
    throw new Error(`OFM 没在 30s 内就绪（${base}）\n命令：node packages/standalone/cli.mjs --port ${port}\n日志：${logPath}`);
  }

  return {
    dataDir,
    homeDir,
    base,
    logPath,
    async ensure() {
      if (options.autoStart === false) {
        const p = await probe(base, 1500);
        if (p.online) return (state = { base, pid: 0, attached: true, tag: "", label: "existing" });
        throw new Error(`OFM 服务没在运行（${base}），且 autoStart 已关闭`);
      }
      if (state) {
        const p = await probe(state.base, 1200);
        if (p.online) return state;
        state = null;
      }
      const lock = readLock(dataDir);
      if (lock?.pid && pidAlive(lock.pid)) {
        const p = await probe(base, 1200);
        if (p.online) return (state = { base, pid: lock.pid, attached: true, tag: lock.tag || "", label: lock.label || "owned-previous-host" });
      }
      if (!starting) starting = start().finally(() => { starting = null; });
      return starting;
    },
    /** 只有显式调用才杀；dispose 默认不杀（keepAlive）。 */
    async stop() {
      if (!state || state.attached || !state.pid) return false;
      killTree(state.pid);
      clearLock(dataDir, state.pid);
      state = null;
      return true;
    },
    status() {
      return state;
    },
    forwardKey() {
      return readForwardKey(homeDir);
    },
    managementKey() {
      return readManagementKey(homeDir);
    },
    sourceState() {
      return readState(dataDir);
    },
  };
}
