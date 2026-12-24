# magpie-ofm-bridge

> 把上游 [Our Free Model](https://github.com/Ebony-Vinyl/dsh-our-free-model)（OFM）独立服务桥接成 Magpie 供应商：
> **插件自己拉源码并托管服务、模型接入、用量总览、侧栏「OFM 控制台」页**。
>
> 不 vendor 上游代码（对比 `mu-zi-lee/magpie-our-free-model` 的做法：它把上游快照 + 16 个补丁搬进仓库，
> 代价是 pin 在上游 2.2.0 而上游已到 3.2.6）。这里改成**运行时 sparse clone 上游 release tag**，
> 上游发新版就跟着走，仓库里不存源码。

```sh
magpie plugin add github:520042/magpie-ofm-bridge
```

| 项 | 值 |
|---|---|
| 包名 | `magpie-ofm-bridge` |
| provider id | `ofm` |
| 上游 | `Ebony-Vinyl/dsh-our-free-model`（MIT；release 里有 `.tgz`/exe/dmg，**无 Linux 包**） |
| 服务端口 | `18910`（可改；与适配插件默认的 18900 **错开**，避免抢端口） |
| 控制台桥页端口 | `18911`（`magpie.page.service` 声明它） |
| 数据目录 | `<magpie 配置>/ofm-bridge/{src,home,source-state.json,service.lock,service.log}` |

## 为什么能「只 clone 不 build」

实测（2026-12-24，上游 v3.2.6）：

| 事实 | 结果 |
|---|---|
| 运行时依赖 | `packages/standalone/package.json` 只有 devDependencies（react/vite，仅用于构建 UI），**跑服务零 npm install** |
| 前端产物 | `packages/standalone/web/`（构建好的 hash 资源）**已入库** |
| 起服务 | `node packages/standalone/cli.mjs --port 18910 --data-dir <home>`，`--data-dir` 可用 `OFM_HOME` 覆盖 |
| 探活 | `GET /health` → `{"ok":true,"service":"our-free-model-standalone","version":"3.2.6"}`（免鉴权） |
| 模型 | `GET /v1/models`（Bearer `<home>/settings.json` 的 `forwardKey`）→ 26 个模型，行里带 `context_window` / `max_output_tokens` / `x_ofm_efforts` / `x_ofm_capabilities` |
| 用量 | `GET /api/management/stats` → `requests` / `days[]` / `grand{input,output}` |
| 服务概况 | `GET /api/management/summary` → `channels.accounts` / `eacAuth` / `version` |
| 控制台会话 | `POST /api/management/session {key}` → `set-cookie`（浏览器会话，Key 不进 URL） |
| 首次拉取成本 | sparse clone（`packages src vendor locale`）= **291MB / 58 秒**（走代理实测） |

## 侧栏页（magpie.page）：真·窗口页

原适配插件没有 `magpie.page`，README 还写着「Magpie 没有插件自定义页面接口」——这句不成立。

本插件声明 `magpie.page {file: page/index.html, service: {port: 18911, option: "consolePort"}}`：

1. 点侧栏「Our Free Model」→ `page/boot.js` 读 `window.magpie.service`（`magpie web` 远程访问时有值）→ 跳到桥页；
2. 桥页（`console.mjs`）只监听 `127.0.0.1:18911`：首屏给「进入控制台」按钮，`POST /enter` 用
   `forwardKey` 换上游会话 cookie（**Key 不进浏览器**），之后把 `/`、`/assets/**`、`/api/management/**`
   反代到 18910；
3. 远程（手机/公网）走 `magpie web` 同一入口，不需要 cloudflared 临时隧道。

**信任边界**：桥页只监听回环；只放行控制台路径，**不代理 `/v1/**`**（推理走 Magpie 供应商通道），
上游 `set-cookie` 一律不转发给浏览器；`frame-ancestors` 被剥掉只为能嵌进 Magpie 侧栏。

## 托管与自动更新

- 插件启动时异步 `runtime.ensure()`：没有源码就后台 clone（进度写 `service.log`），有源码就探活，
  没在跑就 `node cli.mjs` 拉起；进程 **detached**，Magpie 插件宿主重启不会带走服务（避 502 空窗）。
- `autoUpdate`（默认开）+ `updateIntervalHours`（默认 6）：到点查上游 `releases/latest`，
  tag 变了就 `git fetch --depth 1 origin tag <tag>` + `checkout` + 重启。
- CI 侧：`.github/workflows/upstream-sync.yml` 每 6 小时比对 `upstream.lock.json` 的契约
  （`cli.mjs` 参数、`forwardKey` 位置、管理会话接口、web 产物是否入库），漂移开 Issue；
  `verify.yml` 在 ubuntu + windows 跑语法与 25 项测试。
- 想钉版本：`upstreamRef` 填具体 tag（如 `v3.2.6`），不再跟随 latest。

## 插件选项

| 键 | 默认 | 说明 |
|---|---|---|
| `autoStart` | `true` | 插件加载/刷新时按需拉起服务 |
| `autoUpdate` | `true` | 跟随上游 release tag |
| `updateIntervalHours` | `6` | 查更新的最小间隔（小时） |
| `upstreamRepo` | `Ebony-Vinyl/dsh-our-free-model` | 换 fork 用 |
| `upstreamRef` | `latest` | 填 tag 即钉版本 |
| `port` | `18910` | 服务端口 |
| `consolePort` | `18911` | 控制台桥页端口（`magpie.page.service` 用它） |
| `baseURL` | `http://127.0.0.1:18910` | 默认网关地址 |
| `apiKey` | `""` | 兜底 Key（通常自动从 `home/settings.json` 读） |
| `nodePath` | `""` | 指定 node（上游要求 `^22.19.0 \|\| >=24.0.0`；**不能用 bun**） |
| `gitPath` | `""` | 指定 git |
| `dataDir` | `""` | 覆盖数据目录 |
| `creditRefreshSec` | `300` | 用量刷新间隔 |
| `consoleUrl` | `""` | 控制台公网地址（走反代时填） |

## 登录

供应商卡片只有一个入口：**留空即可**——插件拉起服务、从数据目录读 `forwardKey` 并验活；
要连别人的实例就填 `http://host:port sk-xxx`。

## 数据目录

```
<magpie 配置>/ofm-bridge/
├── src/                 # sparse clone 的上游源码（291MB）
├── home/                # OFM 自己的数据：settings.json(forwardKey)、channel-credentials.json、channel-pack/、eac-user.json
├── source-state.json    # 当前 tag / HEAD / 上次检查时间
├── service.lock         # 本插件起的进程 pid
└── service.log          # clone/pip/启动日志
```

账号凭据在 `home/` 里（明文，与上游一致）；从别的 OFM 实例迁移请用上游后台的「供应商与备份」导入导出。

## 测试

```sh
node --test tools/*.test.mjs        # 25 项：钩子映射 / 托管+更新 / 桥页代理 / 页面约束
node tools/check-upstream.mjs       # 契约比对（有漂移 exit 20，marker 丢失 exit 21）
```

## 已知限制

- 上游只发 Windows/macOS 桌面安装包，**Linux 只能源码跑**——本插件正好是源码托管，三端一致（要求 Node 22.19+）。
- 首次 clone 291MB；`packages/standalone/web` 若哪天不再入库，就要在插件里补一步前端构建（CI 的 `web-built` 契约会先报出来）。
- 与 `magpie-our-free-model`（mu-zi-lee）**不能同时启**：它固定 18900 + `~/.config/magpie/our-free-model`，
  数据与端口都独立，但同一台机器上是两套服务；建议只留一套。
- 控制台桥页不代理 `/v1/**`，第三方工具要直连 `http://127.0.0.1:18910/v1` + `forwardKey`。
- 未逐家验证 13 个账号渠道的登录与额度（那是上游的事）。

MIT License.
