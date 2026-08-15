# Yuuki-Code Desktop — DeepSeek Harness 桌面端封装

把 [DeepseekHarness-](https://github.com/Xstly1014/DeepseekHarness-) 的 `dsh web` 包装成 **Windows 桌面应用**（Electron），**不改动任何 harness 逻辑**——桌面层只负责窗口、生命周期与自动更新，Web 内容完全由未改动的 harness HTTP 服务托管。

> 本仓库是**独立的桌面封装仓库**：你 clone 它 + clone harness，按下面的步骤即可把自己的 DeepseekHarness- 转成桌面端。自动更新、CI 发布都发生在本仓库（打 `dsh-v*` tag 触发）。

---

## 目录结构

```
DeepseekHarness-Desktop/
├── README.md                     # 你正在看的文件
├── DESKTOP_CONVERSION_NOTES.md  # 重大修改记录（难点 / 解决方案 / 架构）
├── setup.mjs                     # 一键把 desktop/ 接入 harness 的辅助脚本
├── .github/workflows/
│   └── release.yml               # 打 dsh-v* tag → 构建 NSIS → 发布 GitHub Release
└── desktop/                      # Electron 壳（复制到 harness 根目录后构建）
    ├── package.json
    ├── electron-builder.yml
    ├── src/main.js               # 主进程：spawn dsh web sidecar + BrowserWindow
    ├── src/preload.js
    ├── assets/                   # 鲸鱼图标（DeepSeek 蓝圆角方块 + 白色鲸鱼）
    │   ├── gen-icon.mjs          # 图标生成脚本（可重跑）
    │   ├── icon.svg / icon.png / icon.ico
    └── scripts/
        └── build-closure.ts      # 闭包构建：把 harness 的 node_modules 铺平成 dsh-runtime
```

---

## 前置依赖

- **Node.js 22**（建议 22.19+，与 harness `engines` 一致）
- **pnpm 9+**（或 `corepack enable && corepack prepare pnpm@11.7.0 --activate`）
- **Git**
- **Windows**（NSIS 安装包仅 Windows 构建；本机需 Windows 10/11）

---

## 从零本地构建（Windows）

### 方案 A：用辅助脚本（推荐）

```powershell
# 1. 克隆 harness（你的 DeepseekHarness- 副本）
git clone https://github.com/Xstly1014/DeepseekHarness- DeepseekHarness-

# 2. 克隆本仓库
git clone https://github.com/Xstly1014/DeepseekHarness-Desktop

# 3. 一键把 desktop/ 复制进 harness 并把 desktop/exe-closure 注册进 harness 的 pnpm-workspace.yaml
cd DeepseekHarness-Desktop
node setup.mjs <DeepseekHarness- 的绝对路径>
```

脚本完成后，继续在 **harness 根目录** 执行：

```powershell
cd <DeepseekHarness->
pnpm install --config.verify-deps-before-run=false
pnpm run build
pnpm exec tsx desktop/scripts/build-closure.ts --closure-only --skip-build
cd desktop
npm install
npm run dist:win
```

安装包产出在 `DeepseekHarness-/desktop/dist/Yuuki-Code-Setup-<version>.exe`。

### 方案 B：手动

```powershell
# 1-2. 克隆两个仓库（同上）
# 3. 把本仓库的 desktop/ 整个复制进 harness 根目录
Copy-Item -Recurse DeepseekHarness-Desktop\desktop DeepseekHarness-\desktop
# 4. 编辑 DeepseekHarness-/pnpm-workspace.yaml，在 packages: 下加一行：
#      - desktop/exe-closure
# 5. 同方案 A 的 harness 根目录命令链
```

---

## 开发模式（不构建闭包也能跑）

```powershell
cd DeepseekHarness-Desktop\desktop   # 或 harness\desktop
npm install
npm start
```

`npm start` 会用仓库里的 `dsh` CLI 直接起 sidecar（Electron 从本地 Node + tsx 启动 harness），无需先生成 `dsh-runtime` 闭包。方便改 Electron 壳 / 图标后快速预览。

---

## 自动更新 / CI

在本仓库打 `dsh-v*` tag 并推送，GitHub Actions（`release.yml`）会自动：

1. 克隆本仓库 + 克隆 `DeepseekHarness-`
2. 把 `desktop/` 复制进 harness、注册 `desktop/exe-closure`
3. `pnpm install` → `pnpm run build` → `build-closure.ts --closure-only` 生成 `dsh-runtime`
4. `cd desktop && npm install && npm run dist:win --publish always` 构建 NSIS 并发布 **本仓库** 的 GitHub Release
5. 桌面端的 `electron-updater` 读取该 Release 的 `latest.yml` 检测更新 → 用户点击安装

> 更新数据源是本仓库（DeepseekHarness-Desktop）的 Release，与 `electron-builder.yml` 里的 `publish.repo` 一致。harness 仓库本身不需要任何改动。

---

## 已知坑（详见 DESKTOP_CONVERSION_NOTES.md）

- **pnpm `deploy --prod` 会丢弃 55 个运行时按名 import 的 `@deepseek-ai/*` 包**（它们被声明为 devDependencies）。因此不用 deploy，而是用 `build-closure.ts` 复制已链接的根 `node_modules` 并回填缺失包。
- **本机若有用户环境变量 `ELECTRON_RUN_AS_NODE=1`**，Electron 会以纯 Node 模式启动 → 桌面端秒退。需删除该变量后重登/重启资源管理器。
- **Git Bash 下绝对路径要加 `MSYS_NO_PATHCONV=1`**，否则 `/e/...` 会被错转成 `e:\e\...`。
- **安装包图标**：`electron-builder.yml` 的 `icon` 相对 desktop 项目根目录（`assets/icon.ico`）。

---

## 想换图标？

`desktop/assets/gen-icon.mjs` 复用了 harness 官方 `apps/web/public/favicon.svg` 的鲸鱼路径。改完 Whale 颜色/背景后重跑：

```powershell
cd DeepseekHarness-Desktop\desktop
npm install @resvg/resvg-js --no-save   # 仅本机生成用，不会写进 package.json
node assets/gen-icon.mjs
```
