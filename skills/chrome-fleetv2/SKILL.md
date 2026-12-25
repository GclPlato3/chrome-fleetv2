---
name: chrome-fleetv2
description: >-
  Full-power zero-prompt multi-account Chrome routing, unattended CDP batch fetch
  with crash-safe JSONL --resume, passive XHR capture, pending_human escalation,
  self-healing doctor, and lazy MCP automation on Windows and macOS (Chrome 136+).
---

# chrome-fleetv2 Agent Playbook

Use this skill for multi-account browser automation and unattended batch workflows on Windows and macOS without `SingletonLock` clashes, OS file picker hangs, or lost progress.

## Recommended Workflow (Sample → Full Batch → Spot Check)

1. **Preflight health check**:
   ```bash
   node "<repo>/scripts/doctor.mjs" status
   ```
   Verify target profile ports, optional proxy mode (`domestic_safe`), and local services.
2. **Locate existing tabs before assuming missing**:
   ```bash
   node "<repo>/scripts/doctor.mjs" find-tab "<keyword>"
   ```
3. **Smoke test 1–3 URLs, then run the full unattended batch with `--resume`**:
   ```bash
   node "<repo>/scripts/batch_fetch.mjs" \
     --account research \
     --url-file urls.txt \
     --concurrency 2 \
     --dialog accept \
     --capture "/api/" \
     --save-capture out/captures \
     --jsonl-out out/batch.jsonl \
     --resume
   ```
4. **Never hang on human gates or dialogs**:
   - Always pass `--dialog accept` (or `dismiss`) for unattended runs.
   - Verification/CAPTCHA gates are **never bypassed**; `batch_fetch.mjs` flags them as `status: "pending_human"`, appends them to `<jsonl-out>.pending_human.jsonl`, and continues the rest of the queue.
5. **No native OS file dialogs**:
   - Always upload via `chrome_cdp.mjs upload <account> <tab> auto /abs/path/to/file.png` (dual-path `DOM.setFileInputFiles` + `DataTransfer.drop`).
6. **Batch extraction over click loops**:
   - Extract structured JSON in a single `chrome_cdp.mjs eval` call rather than repeated click/snapshot loops.
   - If the same exploration step fails 5 times without converging, switch strategy or escalate.
7. **Full automation permissions (default ON in Pro)**:
   - `autoApplyPermissions` defaults to `true`, applying Developer Mode, extension access flags, and frictionless site/download defaults once per profile on first launch (stamped in `.chrome-fleet-perms.json`). Run `node "<repo>/scripts/apply_permissions.mjs" all` after installing new extensions, or set `"autoApplyPermissions": false` / pass `--no-auto-perms` to opt out.
8. **Stale lock cleanup (safe scope only)**:
   ```bash
   node "<repo>/scripts/doctor.mjs" heal --dry-run
   node "<repo>/scripts/doctor.mjs" heal
   ```
