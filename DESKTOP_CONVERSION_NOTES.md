# Yuuki-Code 桌面端转换记录（DESKTOP_CONVERSION_NOTES）

> 项目：deepseek-harness → **Yuuki-Code**（Windows 桌面端）
> 目标仓库：`https://github.com/Xstly1014/Yuuki-Code-based-on-dsh-.git`
> 应用名：`Yuuki-Code` ｜ 平台：仅 Windows（NSIS）｜ 更新触发：打 `dsh-v*` tag 发 GitHub Release
> 状态：Phase 1/2 已落地并验证可启动（已修复 ELECTRON_RUN_AS_NODE 环境坑）；Phase 3（CI + 远程仓库 + tag）待收尾。

---

## 0. 总原则（最重要）

**本转换对 deepseek-harness 的业务逻辑零改动。** 桌面端只做一件事：把原本
`pnpm dsh web` 启动的 Web 服务，套一层 Electron 窗口，并以「边车进程（sidecar）」
方式在本地 loopback 上加载它。所有新增文件都是 *增量* 的，原 `apps/`、`packages/`
里的源码一行未改。

- 前端页面 = 原仓库 `apps/web`（React + Vite）构建产物 `dist/`，**不重写**。
- 后端服务 = 原仓库 `dsh web`（基于 Cordis 的插件化 harness），**不重写**。
- 桌面层 = 新建 `desktop/` 目录：Electron 主进程 + preload + electron-builder 配置。
- 后端闭包 = 新建 `scripts/build-exe-for-cli.ts` + 闭包包 `desktop/exe-closure`。

---

## 1. 整体修改了什么

新增目录 / 文件（均在原仓库之外的 `desktop/` 与 `scripts/`）：

| 文件 | 作用 | 是否改动原逻辑 |
| --- | --- | --- |
| `desktop/package.json` | Electron 桌面应用包定义（独立于 pnpm workspace） | 否（新建） |
| `desktop/src/main.js` | Electron 主进程：单实例锁、spawn `dsh` 文件夹 sidecar、等端口、建窗、自动更新 | 否（新建） |
| `desktop/src/preload.js` | 仅暴露 `window.yuukiCode.checkForUpdate()` 一座桥 | 否（新建） |
| `desktop/electron-builder.yml` | NSIS 打包 + 把 `dsh-runtime/` 文件夹作为 extraResource + GitHub 发布源 | 否（新建） |
| `desktop/exe-closure/package.json` | sidecar 的「闭包根」包，声明 CLI + web 全家桶的依赖 | 否（新建） |
| `desktop/exe-closure/node.exe` | 随包附带的 Node 22 运行时（87MB） | 否（新建） |
| `scripts/build-exe-for-cli.ts` | 把闭包打成「文件夹 sidecar」（deploy + 回填）或从前的单文件 exe（已弃用） | 否（新建） |
| `.github/workflows/release-desktop.yml` | 打 `dsh-v*` tag 时构建 Win NSIS 并发布 GitHub Release（Phase 3） | 否（新建） |

**没有任何文件**修改 `apps/cli`、`apps/web`、`packages/*` 的源码或构建配置。

---

## 2. 核心修改在哪里

核心在 `desktop/src/main.js` 的 *sidecar 架构*：

1. **单实例锁**（`app.requestSingleInstanceLock`）：避免重复启动多个后端实例抢端口。
2. **挑空闲端口**：`getFreePort()` 在 loopback 上要一个随机端口，避免和已占用的 3080 冲突。
3. **启动后端 sidecar**：`startSidecar(port)` 用 `child_process.spawn` 拉起后端：
   - 打包态（`app.isPackaged`）：spawn 随包发布的文件夹 sidecar
     `resourcesPath/dsh-runtime/node.exe resourcesPath/dsh-runtime/node_modules/@deepseek-ai/dsh/lib/bin.js web --host 127.0.0.1 --port <port>`。
   - 开发态：用仓库本地的 Node + tsx 跑 `apps/cli/src/bin.ts web --port <port>`。
   - 通过 `DSH_HOME` 指向 `userData/dsh-home`，避开系统盘的写权限问题。
4. **等端口就绪**：`waitForPort()` 轮询 TCP，连上了再 `loadURL`。
5. **安全窗口**：`BrowserWindow` 仅允许导航到 loopback 的 sidecar URL（`will-navigate` / `setWindowOpenHandler` 双重拦截），`contextIsolation: true`，`nodeIntegration: false`。
6. **自动更新**：打包态下用 `electron-updater` 检测 GitHub Release，弹窗让用户「点击下载并安装」，下载完「重启安装」。

preload 保持极简：只暴露一个手动检查更新的桥，不向页面泄漏任何 Node 原语。

---

## 3. 技术难点

### 难点 A：web 端本质是「Node HTTP 服务」，不能 file:// 独立跑
原 `apps/web` 只是 React 外壳，**不是独立应用**——它依赖 `dsh web` 注入的
`window.__DSH_BOOT__` 与 `/api`、websocket。直接把 `dist/` 用 `file://` 打开会白屏。
→ 结论：桌面端必须自己起一个后端进程，再在窗口里加载 loopback URL。这就是 sidecar 架构的由来。

### 难点 B：单文件 exe（pkg --sea）在 Windows 上跑不起来
`dsh web` 加载整个 web 插件全家桶，且 Cordis 在**运行时按字符串名字** `import('@deepseek-ai/...')`
动态加载插件。原仓库的 `build-exe-for-python-sdk.ts` 明确把 Windows 列为 pkg 的 non-goal，
且整个 harness 是 100% ESM。实测：`@yao-pkg/pkg@6.21.0 --sea` 能把 `dsh-win32-x64.exe`
（约 210MB）打出来，但运行即报：
```
ERR_MODULE_NOT_FOUND: Cannot find package '@deepseek-ai/cosmokit'
```
pkg 的 SEA vfs 无法解析 ESM 动态裸包导入。**→ 单文件 exe 路线废弃。**

### 难点 C：`pnpm deploy --prod` 会丢弃「运行时才 import 的 devDependency 包」
`--prod` 只装 prod 依赖。但本仓库是开发期 monorepo，许多 `@deepseek-ai/*` 包被声明为
**devDependencies**，却在运行时被 Cordis 按名 import（例如 `@deepseek-ai/cordis-plugin-group`、
`@deepseek-ai/dsh-fs`、`@deepseek-ai/dsh-sandbox`、`@deepseek-ai/dsh-subprocess`、
`@deepseek-ai/dsh-session-persistence-sqlite` 等）。`deploy --prod` 把它们全部 prune 掉，
导致 `dsh web` 启动即 `ERR_MODULE_NOT_FOUND`。
→ 实测有 **55 个** `@deepseek-ai/*` 包因此缺失，已通过「从 workspace 源码目录回填」补齐
（详见难点 D 的解决方案与 `scripts/build-exe-for-cli.ts` 的 `ensureWorkspaceClosure()`）。

### 难点 D：根 `node_modules` 顶层没有 `@deepseek-ai`，真实依赖树藏在 `.pnpm` 里
本仓库用 pnpm，根 `node_modules` 顶层几乎只有 `.pnpm` / `.bin` / `.modules.yaml`，
各 workspace 包以**符号链接**形式指向源码目录（`apps/*`、`packages/*`、`vendor/*`）。
因此「`cp -rL` 根 node_modules」这种朴素做法会复制出一个 44KB 的空壳。
→ 正确做法是 `pnpm deploy`（它会把 workspace 包从源码目录拷进闭包），再回填缺失的
`@deepseek-ai/*`。回填时**必须从 workspace 源码目录扫 `package.json.name` 定位**，而不是
从根 `.pnpm`（根 `.pnpm` 里根本没有 `@deepseek-ai/*` 条目）。

### 难点 E：Windows 环境下构建链路的环境坑
- `HTTP_PROXY` 会让 `curl localhost` 也走代理 → 必须 `curl --noproxy 127.0.0.1`。
- `CI=true` 会触发 pnpm 的 `verify-deps-before-run` → `install --production` →
  根 `lefthook` 的 postinstall 崩溃。脚本里刻意 **不设 CI=true**，并传
  `--config.ignoreScripts=true` / `npm_config_verify_deps_before_run=false`。
- Git Bash 会把 `/e/...` 绝对路径错误转换成 `E:\e\...`（双 `e`），导致 `Cannot find module`。
  因此**启动 sidecar 一律用相对路径或 `process.resourcesPath`**（Electron 给的是原生 Windows 路径，无此问题）。

### 难点 F（致命，已修复）：本机 `ELECTRON_RUN_AS_NODE=1` 让 Electron 变身为 Node → 桌面端「启动即退」
- **现象**：安装 NSIS 后双击 `Yuuki-Code.exe` 立即退出（exit code 0，无进程残留，无报错弹窗，无 boot 日志）。
- **诊断信号**：
  - `Yuuki-Code.exe --version` 打出的是 **Node 版本 `v20.18.3`**（Electron 33 内置 Node 的版本号），而非 Electron 版本——这是 `ELECTRON_RUN_AS_NODE=1` 的招牌症状（该变量令 electron 二进制以**纯 Node 模式**启动）。
  - 在 main 进程里 `require('electron')` 返回的是一个**数组**（keys `0..29`），或直接 `Cannot find module 'electron'`；`app` / `BrowserWindow` 均为 `undefined`。于是 `main.js` 第一行解构 `require('electron')` 后，`app.isPackaged` 抛 `TypeError` → 进程秒退。
  - 用探针确认：去掉该变量后 `require('electron')` 立即返回完整 API（`app`=object、`BrowserWindow`=function）。
- **根因定位**：该变量写在 **Windows 用户环境变量**（`HKCU\Environment`）中，值损坏（`1` 后带异常回车）。任何从该会话派生的进程（含资源管理器双击启动）都会继承它，所以「双击也退」。这是**本机环境误配置，不是代码 / 打包问题**——`Yuuki-Code.exe` 本身就是正确的 Electron 二进制（188,784,128 字节，与 `node_modules/electron/dist/electron.exe` 完全一致）。
- **解决方案**：从用户环境变量删除它：
  ```powershell
  [Environment]::SetEnvironmentVariable("ELECTRON_RUN_AS_NODE", $null, "User")
  ```
  删除后新进程（含双击启动）不再携带该变量，Electron 恢复正常。
  - 验证 1：`unset ELECTRON_RUN_AS_NODE` 后 `electron --version` 仍显示 `v20.18.3`（Electron 33 内置 Node 版本，属正常），但 `require('electron')` 返回完整 API。
  - 验证 2：删除变量后启动 `Yuuki-Code.exe`，boot 日志完整走完
    `main.js loaded (isPackaged=true) → single-instance lock acquired → bootstrap → sidecar ready → window created`，
    且 `curl --noproxy 127.0.0.1` 返回 **HTTP 200**，桌面窗口正常打开。
- **注意**：Bash 工具自身的父进程在删除变量前已继承它，所以从 Bash 直接启动仍需先 `unset`；用户侧真实双击在删除变量 + 重新登录（或重启 explorer）后即恢复正常。`main.js` 已加 `os.tmpdir()` 下的 boot 日志（`yuuki-boot.log`）与该变量无关，仅用于诊断。

---

## 4. 解决方案

### 4.1 最终落地：文件夹 sidecar（node.exe + 完整 node_modules）
放弃 pkg 单文件，改为把 `pnpm deploy` 产出的扁平 `node_modules` 文件夹 + 一个 `node.exe`
作为 extraResource 随 NSIS 发布。Electron 直接 spawn：
```
resourcesPath/dsh-runtime/node.exe \
  resourcesPath/dsh-runtime/node_modules/@deepseek-ai/dsh/lib/bin.js \
  web --host 127.0.0.1 --port <port>
```
纯 Node 跑 ESM，零打包风险；自动更新机制（整包 NSIS 重装）完全不变。

### 4.2 闭包构建流水线（`scripts/build-exe-for-cli.ts`）
- **闭包根** `desktop/exe-closure` 声明 `@deepseek-ai/dsh` + `dsh-base` + `dsh-web-app`
  + 三个 host 包（+ `cosmokit`/`schemastery`，它们以 `link:vendor/*` 形式 vendored）。
- `pnpm deploy --legacy --prod --config.node-linker=hoisted --config.ignoreScripts=true`
  把闭包铺平成无符号链接的单目录（从 `desktop/exe-closure` 目录发起，让验证安装在闭包目录
  而非仓库根，从而绕过根 `lefthook` postinstall 崩溃）。
- `materializeStagedLinks()` 把任何残留符号链接实体化（dereference），保证闭包自包含。
- `ensureWorkspaceClosure()` **从 workspace 源码目录回填**所有「在源码里存在、但被
  `--prod` prune 掉的 `@deepseek-ai/*` 包」（按 `package.json.name` 定位源目录，`cp`
  时 dereference 并排除嵌套 `node_modules`）。这正是补齐那 55 个缺失包的关键。
- `--closure-only` 模式：产出 `dist-exe/dsh-runtime`（最终 sidecar 载荷），并把
  `desktop/exe-closure/node.exe` 一并拷入。

> 关键发现：`dsh web` 的 `web` profile 是**自播种**的——首次启动会在 `$DSH_HOME/profiles/web`
> 生成 workspace（bundles = `dsh-base` + `dsh-web-app`），无需额外磁盘配置。前端 dist 走
> `require.resolve('@deepseek-ai/dsh-web-frontend/dist/index.html')` 解析，因此只要闭包里
> 含 `dsh-web-frontend` 的 `dist/`，页面即可加载。

### 4.3 环境坑的标准化绕过
- 测本地 loopback 必须 `curl --noproxy 127.0.0.1`。
- 启动 sidecar 一律相对路径 / `process.resourcesPath`，避免 Git Bash 路径转换 bug。
- 远程仓库 pnpm 安装：`pnpm install --config.updateNotifier=false --store-dir=C:/Users/Admin/.pnpm-store`。

---

## 5. 是否设计了独特技术架构

**没有发明新架构，而是复用了仓库自身的成熟范式，把它们接到 Windows 桌面端：**

1. **sidecar 架构**（桌面端通用做法）：Electron 主进程 ≠ 业务进程，二者通过 loopback
   HTTP 解耦。好处是 harness 代码零改动，桌面层只管「窗口 + 生命周期 + 更新」。
2. **闭包部署范式**：直接复用 `build-exe-for-python-sdk.ts` 的 `pnpm deploy` 思路，仅把
   目标从 linux/macos 的 SDK runtime 换成 win32 的 `dsh` CLI。

「独特」之处仅在于：**把仓库内部为 Python SDK 设计的单文件 exe 流水线，改造成 Windows
桌面端的「文件夹 sidecar」**，并补上「devDependency 运行时包回填」这一步（这是本仓库
dev-time monorepo 结构带来的特有坑）。这是一次「组合复用 + 一处补丁」，不是新造轮子。

---

## 6. 验证结果（实测）

- 单文件 exe：`@yao-pkg/pkg@6.21.0 --sea` 能产出 210MB `dsh-win32-x64.exe`，但运行即
  `ERR_MODULE_NOT_FOUND: @deepseek-ai/cosmokit` → **废弃**。
- 文件夹 sidecar：
  - `dist-exe/dsh-runtime` 约 **400MB**（含 `node.exe` + 完整 `node_modules`，176 个
    deploy 产出的 `@deepseek-ai/*` + 回填的 55 个 `@deepseek-ai/*` + 252 个第三方包）。
  - 冒烟：`node.exe .../dsh/lib/bin.js web --host 127.0.0.1 --port 3097` →
    `dsh web: http://127.0.0.1:3097`，`curl --noproxy 127.0.0.1` 返回 **HTTP 200**。
  - `desktop/` 目录 `npm run dist:win` 用 electron-builder 打出
    `desktop/dist/Yuuki-Code-Setup-0.1.0-rc.5.exe`（NSIS）。
- 安装该 NSIS 并启动 → Electron 窗口加载 loopback 的 `dsh web`：曾因本机 `ELECTRON_RUN_AS_NODE=1`
  环境变量导致「启动即退」，已从用户环境变量移除，现启动正常、HTTP 200（详见难点 F）。

---

## 7. 待办（Phase 3：CI + 远程仓库 + 自动更新）

- [x] 文件夹 sidecar 构建并冒烟通过（loopback 200）。
- [x] NSIS 安装包产出（`Yuuki-Code-Setup-*.exe`）。
- [x] 修复启动即退：本机 `ELECTRON_RUN_AS_NODE=1` 环境变量使 Electron 变 Node，已从用户环境变量删除（难点 F）。
- [ ] `.github/workflows/release-desktop.yml`：`dsh-v*` tag → NSIS → GitHub Release
      （含 `latest.yml` / blockmap，供 `electron-updater` 消费）。
- [ ] 添加用户远程仓库并推送分支 / `dsh-v*` tag，触发首次 Release。
- [ ] 验证「客户端检测更新 → 点击安装 → 重启生效」闭环。
- [ ] 本文补全收尾版本。
