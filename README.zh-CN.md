<p align="center">
  <img src="./assets/hero-banner.png" alt="chrome-fleetv2 — 强化版零弹窗多账号 Chrome 路由与无人值守 CDP 批处理套件" width="100%" />
</p>

<h1 align="center">chrome-fleetv2</h1>

<p align="center">
  <strong>强化版零弹窗多账号 Chrome 路由、无人值守 CDP 批处理 / XHR 被动抓包、自愈巡检与 MCP 懒启动工具箱（Windows &amp; macOS）。</strong><br/>
  <em>Full-power zero-prompt multi-account Chrome automation suite for AI agents (Chrome 136+).</em>
</p>

<p align="center">
  <a href="https://github.com/GclPlato3/chrome-fleetv2/actions"><img src="https://github.com/GclPlato3/chrome-fleetv2/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <img src="https://img.shields.io/badge/Node.js-%E2%89%A522%20(0%20deps)-339933?logo=node.js&logoColor=white" alt="Node.js >= 22" />
  <img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-0284c7" alt="Platforms" />
  <img src="https://img.shields.io/badge/Chrome-136%2B%20Zero--Prompt-4285F4?logo=googlechrome&logoColor=white" alt="Chrome 136+" />
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-f59e0b" alt="MIT License" /></a>
</p>

<p align="center">
  <a href="./README.md">English / 双语主页</a> · <a href="./README.zh-CN.md">简体中文</a> · <a href="./skills/chrome-fleetv2/SKILL.md">Agent SKILL.md</a> · <a href="./templates/AGENTS_RULES.md">AGENTS_RULES.md</a> · <a href="https://github.com/GclPlato3/chrome-fleet">轻量版 (chrome-fleet)</a>
</p>

---

## 相比轻量版 `chrome-fleet` 强化了什么？

只需要多账号选号器、基础 CLI 和 MCP 懒启动请看 [chrome-fleet](https://github.com/GclPlato3/chrome-fleet)；需要**过夜无人值守批处理、断电续跑、XHR 被动抓包、`pending_human` 人工待办分篮与自愈清理**请用本仓库：

- **无人值守批处理引擎 `scripts/batch_fetch.mjs`**（零依赖 Node.js ≥ 22）：
  - `--url` / `--url-file` / `--concurrency` / `--retries`（单条硬超时隔离，不拖垮队列）
  - `--jsonl-out` 每条完成即 `fsync` 落盘，加 `--resume` 自动跳过已完成 `ok: true` 的 URL
  - `--capture` / `--capture-regex` / `--capture-method` / `--save-capture` 被动 XHR/fetch 抓包并按包落盘 JSON + `index.jsonl`
  - `--dialog accept|dismiss` 自动放行弹窗、`--block-static` / `--block-css` 拦截冗余资源、`--console` 捕获控制台异常、`--download-dir` 免对话框直存
  - 遇到登录/人机验证关口时**不做任何绕过**，而是秒级标为 `status: "pending_human"` 收入 `.pending_human.jsonl` 人工待办篮，立即继续跑下一条
- **增强型 CLI `scripts/chrome_cdp.mjs`**：新增 `screenshot [--full-page]`、`pdf`、`wait <selector>`、`dialog accept|dismiss`、`batch`
- **自愈巡检 Doctor v2 `scripts/doctor.mjs`**：
  - 可选 `doctor.proxyController`（通用 Mihomo/Clash REST API，密钥仅从环境变量读取）自动识别 `global` 全局模式并提示 `domestic_safe: false`
  - `doctor.mjs heal [--dry-run]` 安全清理已配置 `batchLockDirs` 中无存活进程占用的僵死 `SingletonLock` / `lockfile` / `parent.lock`
- **可复用 Agent 规则模板**：[skills/chrome-fleetv2/SKILL.md](./skills/chrome-fleetv2/SKILL.md) 与 [templates/AGENTS_RULES.md](./templates/AGENTS_RULES.md)

## 全链路架构

![chrome-fleetv2 全链路架构图](./assets/architecture.png)

## 无人值守分篮流水线与 Doctor v2 预览

![chrome-fleetv2 批处理分篮与自愈巡检预览](./assets/pipeline-preview.png)

---

## 快速开始

```bash
# 1. 初始化配置（~/.config/chrome-fleet/accounts.json，不会提交到 Git）
node scripts/chrome_cdp.mjs init

# 2. 巡检 + 过夜批处理 + 被动抓包 + 断点续跑
node scripts/doctor.mjs status
node scripts/batch_fetch.mjs \
  --account research \
  --url-file urls.txt \
  --concurrency 2 \
  --dialog accept \
  --block-static \
  --capture "/api/" \
  --save-capture out/captures \
  --jsonl-out out/batch.jsonl \
  --resume

# 3. 强化 CLI：截图 / PDF / 等待元素 / 弹窗放行
node scripts/chrome_cdp.mjs screenshot work 0 out/page.png --full-page
node scripts/chrome_cdp.mjs pdf work 0 out/page.pdf
node scripts/chrome_cdp.mjs wait work 0 ".loaded" 15000

# 4. 安全清理批处理僵死锁文件
node scripts/doctor.mjs heal --dry-run
node scripts/doctor.mjs heal
```

### 原生选号路由器
- **Windows**：`powershell -NoProfile -ExecutionPolicy Bypass -File .\windows\build-router.ps1`（也可在 [Actions](https://github.com/GclPlato3/chrome-fleetv2/actions) 下载现成产物）
- **macOS**：`chmod +x macos/install-macos-app.sh macos/chrome-router.py && ./macos/install-macos-app.sh`

## 安全与合规边界

- **默认全开自动化权限（`autoApplyPermissions: true`）**：首次通过 `chrome_cdp.mjs ensure|open`、`batch_fetch.mjs`、`mcp_wrapper.mjs` 拉起某个档案时，会自动一次性配置开发者模式、扩展全权限（`fileAccess` / `incognitoAccess` / `userScriptsAccess` / `ON_ALL_SITES`）与无弹窗站点/下载权限（多下载、剪贴板、弹窗、声音允许，拦截通知，免“另存为”），并写入 `.chrome-fleet-perms.json` 标记避免重复开页；新装扩展后随时可跑 `node scripts/apply_permissions.mjs all` 刷新（无需 `--yes`）。如需关闭，在 `accounts.json` 设 `"autoApplyPermissions": false` 或传 `--no-auto-perms`。**不会**修改系统级密码/生物识别锁。
- **不包含任何打码/人机验证绕过代码**：命中验证关口统一记入 `pending_human` 待人工处理。
- **仅绑定本机回环 `127.0.0.1`**：切勿将 CDP 或代理控制器端口暴露到公网。
- **不跨目录拷贝 Cookies**；各独立档案正常登录一次即可。

## 许可证

[MIT](./LICENSE)
