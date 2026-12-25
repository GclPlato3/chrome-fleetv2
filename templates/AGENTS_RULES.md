# Unattended Browser Autonomy Rules (Drop-in Template)

Paste or adapt these rules into your project's `AGENTS.md` / `CLAUDE.md` to pair with `chrome-fleetv2`:

## 1. Sample First, Then Run Full Batch
- For batch collection, inspection, or overnight tasks, validate 1–3 sample items first. Once the path works, run the full queue to completion and spot-check outputs before reporting back.

## 2. Preflight & Cross-Window Recovery
- Run `node "<chrome-fleetv2>/scripts/doctor.mjs" status` before starting a workflow to confirm profile ports, optional proxy mode (`domestic_safe`), and local services.
- When asked about an already-open tab, run `doctor.mjs find-tab "<keyword>"` across all configured accounts before reporting it missing.
- Keep sensitive logged-in personal/work profiles strictly isolated from high-volume exploration/batch profiles.

## 3. Never Block on Dialogs or Human Gates
- Always enable `--dialog accept` (or `dismiss`), hard `--timeout`, and crash-safe `--jsonl-out <file> --resume` on unattended batches.
- Never trigger native OS file picker dialogs — always use `chrome_cdp.mjs upload` (or MCP `upload_file` with `filePaths`).
- When a single item hits a hard human gate (payment, irreversible action, login/2FA, or CAPTCHA/verification check), mark it `pending_human` in the separate human TODO JSONL queue and continue processing the remaining items immediately.

## 4. Context-Efficient Agent Loops
- Never automate lists, tables, or paginated feeds with one-by-one click + snapshot loops. Inspect the DOM structure once, run a single `eval` / batch script to save compact JSON/CSV to disk, and read only the summary.
- If the same exploration step fails 5 consecutive times without converging, stop retrying blindly and switch strategy or report the blocker.
