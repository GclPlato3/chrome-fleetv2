<p align="center">
  <img src="./assets/hero-banner.png" alt="chrome-fleetv2 — Unattended multi-account Chrome automation & passive XHR capture suite" width="100%" />
</p>

<h1 align="center">chrome-fleetv2</h1>

<p align="center">
  <strong>Full-power zero-prompt multi-account Chrome router, unattended CDP batch &amp; XHR capture engine, self-healing doctor, and lazy MCP suite for Windows &amp; macOS.</strong><br/>
  <strong>强化版零弹窗多账号 Chrome 路由、无人值守 CDP 批处理 / XHR 被动抓包、自愈巡检与 MCP 懒启动全套工具箱。</strong>
</p>

<p align="center">
  <a href="https://github.com/GclPlato3/chrome-fleetv2/actions"><img src="https://github.com/GclPlato3/chrome-fleetv2/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <img src="https://img.shields.io/badge/Node.js-%E2%89%A522%20(0%20deps)-339933?logo=node.js&logoColor=white" alt="Node.js >= 22" />
  <img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-0284c7" alt="Platforms" />
  <img src="https://img.shields.io/badge/Chrome-136%2B%20Zero--Prompt-4285F4?logo=googlechrome&logoColor=white" alt="Chrome 136+" />
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-f59e0b" alt="MIT License" /></a>
</p>

<p align="center">
  <a href="./README.md">English</a> · <a href="./README.zh-CN.md">简体中文完整版</a> · <a href="./skills/chrome-fleetv2/SKILL.md">Agent SKILL.md</a> · <a href="./templates/AGENTS_RULES.md">AGENTS_RULES.md</a> · <a href="https://github.com/GclPlato3/chrome-fleet">Lite 版 (chrome-fleet)</a>
</p>

---

## Lite vs Pro / 基础版 vs 强化版对比

Looking for just the lightweight picker/CLI/MCP? Check out [chrome-fleet](https://github.com/GclPlato3/chrome-fleet). Need **overnight unattended batching, passive XHR capture, crash-safe `--resume`, human-gate dead-letter queuing, and self-healing diagnostics**? You are in the right repo:

| Capability / 能力 | `chrome-fleet` (Lite) | `chrome-fleetv2` |
| :--- | :---: | :---: |
| Windows Win32 Z-Order Picker &amp; macOS `.app` Router | ✅ | ✅ |
| Zero-dep CDP CLI (`list` / `ensure` / `open` / `eval` / `upload` / `find-tab`) | ✅ | ✅ |
| Lazy `chrome-devtools-mcp` wrapper | ✅ | ✅ |
| Extension/site automation baseline (Dev Mode, userScripts, no-prompt downloads) | Opt-in (`--yes`) | **Default ON (`autoApplyPermissions: true`)** |
| **`screenshot` / `pdf` / `wait` / `dialog` CDP commands** | — | ✅ |
| **Unattended `batch_fetch.mjs` (`--url-file`, `--concurrency`, `--retries`)** | — | ✅ |
| **Crash-safe JSONL checkpointing (`--jsonl-out`, `--resume`)** | — | ✅ |
| **Passive XHR/Fetch packet capture (`--capture`, `--save-capture`, `--block-static`)** | — | ✅ |
| **Auto dialog handling (`--dialog accept\|dismiss`) &amp; download dir** | — | ✅ |
| **Human-gate escalation (`pending_human` dead-letter JSONL, zero bypass)** | — | ✅ |
| **Doctor v2: `proxyController` `domestic_safe` check + `heal` stale locks** | — | ✅ |
| **Drop-in `templates/AGENTS_RULES.md` unattended autonomy playbook** | — | ✅ |

## Architecture / 全链路架构

![chrome-fleetv2 architecture diagram](./assets/architecture.png)

## Three-Basket Batch Pipeline &amp; Doctor v2 / 无人值守分篮流水线

![chrome-fleetv2 batch pipeline and doctor preview](./assets/pipeline-preview.png)

---

## Quick Start / 快速开始

### 1. Initialize config / 初始化配置 (Node.js ≥ 22, zero `npm install`)

```bash
node scripts/chrome_cdp.mjs init
```

Edit `~/.config/chrome-fleet/accounts.json` (template: [config/accounts.example.json](./config/accounts.example.json)). Optional Pro fields in `doctor`:
- `proxyController`: `{ "url": "http://127.0.0.1:9097", "secretEnv": "PROXY_CTRL_SECRET" }` (generic Mihomo/Clash REST API; token read strictly from env var)
- `batchLockDirs`: array of dedicated batch profile root folders safe to clean with `doctor.mjs heal`

### 2. Unattended batch + passive XHR capture / 无人值守批量抓包

```bash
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
```

- Every completed item flushes immediately via `fs.fsyncSync` — crash or Ctrl+C safe.
- Re-running with `--resume` skips `ok: true` URLs and retries only failed/unfinished items.
- Verification/CAPTCHA gates are **never bypassed**; they are flagged `status: "pending_human"`, appended to `out/batch.jsonl.pending_human.jsonl`, and skipped so the rest of the queue completes cleanly (pass `--on-gate stop` to exit `2` immediately instead).

### 3. Enhanced CLI &amp; Doctor v2 / 强化命令与自愈巡检

```bash
# Screenshot, PDF export, wait for selector, and manual dialog control
node scripts/chrome_cdp.mjs screenshot work 0 out/page.png --full-page
node scripts/chrome_cdp.mjs pdf work 0 out/page.pdf
node scripts/chrome_cdp.mjs wait work 0 ".loaded" 15000
node scripts/chrome_cdp.mjs dialog work 0 accept

# Self-healing diagnostics (proxy mode conflict, local services, stale locks)
node scripts/doctor.mjs status
node scripts/doctor.mjs heal --dry-run
node scripts/doctor.mjs heal
node scripts/doctor.mjs find-tab "github"
```

### 4. Native Routers / 原生选号路由器

- **Windows**: `powershell -NoProfile -ExecutionPolicy Bypass -File .\windows\build-router.ps1` (prebuilt artifact also available on [GitHub Actions](https://github.com/GclPlato3/chrome-fleetv2/actions))
- **macOS**: `chmod +x macos/install-macos-app.sh macos/chrome-router.py && ./macos/install-macos-app.sh`

### 5. MCP Integration / MCP 懒启动

```json
{
  "mcpServers": {
    "chrome-work": {
      "command": "node",
      "args": ["/absolute/path/to/chrome-fleetv2/scripts/mcp_wrapper.mjs", "--account=work"]
    },
    "chrome-research": {
      "command": "node",
      "args": ["/absolute/path/to/chrome-fleetv2/scripts/mcp_wrapper.mjs", "--account=research"]
    }
  }
}
```

## Security &amp; Ethics / 安全与合规边界

- **Default-on full automation permissions / 默认全开自动化权限**: In `chrome-fleetv2`, `autoApplyPermissions` defaults to `true`. On each profile's first launch via `chrome_cdp.mjs ensure|open`, `batch_fetch.mjs`, or `mcp_wrapper.mjs` (or anytime via `node scripts/apply_permissions.mjs all`), it automatically enables Developer Mode, extension access flags (`fileAccess`, `incognitoAccess`, `userScriptsAccess`, `ON_ALL_SITES`), allows multiple downloads / clipboard / popups / sound, blocks notification prompts, and disables download "Save As" dialogs — writing a `.chrome-fleet-perms.json` stamp so it runs only once per profile. Set `"autoApplyPermissions": false` in `accounts.json` or pass `--no-auto-perms` to disable. It **never** touches OS password/biometric locks.
- **No CAPTCHA / anti-bot bypass**: This repository intentionally contains **no** CAPTCHA solvers or Cloudflare/Turnstile bypass code. Verification gates escalate cleanly to `pending_human`.
- **Loopback only (`127.0.0.1`)**: Never expose CDP ports or proxy controller endpoints to untrusted networks.
- **No cookie copying** across profile directories; sign in once per isolated profile.

## License

[MIT](./LICENSE)
