#!/usr/bin/env python3
"""
macOS profile picker and frontmost/MRU Chrome router for chrome-fleet.

- No URL arg: opens a native macOS picker dialog (osascript) showing running status
  and pre-selecting the most recently active profile.
- With URL arg: routes the URL to the frontmost/MRU running Chrome Fleet profile via
  CDP (/json/new) so SingletonLock is never triggered, falling back to last-account.json
  and launching an isolated Chrome instance if none is running.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any


def home_dir() -> Path:
    return Path(os.environ.get("HOME") or Path.home())


def config_dir() -> Path:
    return home_dir() / ".config" / "chrome-fleet"


def state_file_path() -> Path:
    return config_dir() / "last-account.json"


def expand_path(raw: str) -> str:
    text = raw.strip()
    if text == "~":
        text = str(home_dir())
    elif text.startswith("~/"):
        text = str(home_dir() / text[2:])
    text = os.path.expandvars(text)
    return os.path.normpath(text)


def find_config_path(explicit: str | None = None) -> Path:
    if explicit:
        p = Path(expand_path(explicit))
        if p.is_file():
            return p
        raise FileNotFoundError(f"Config file not found: {p}")

    repo_root = Path(__file__).resolve().parent.parent
    candidates: list[Path] = []
    if os.environ.get("CHROME_FLEET_CONFIG"):
        candidates.append(Path(expand_path(os.environ["CHROME_FLEET_CONFIG"])))
    candidates.extend([
        Path.cwd() / "accounts.json",
        repo_root / "config" / "accounts.json",
        repo_root / "accounts.json",
        config_dir() / "accounts.json",
    ])
    for c in candidates:
        if c.is_file():
            return c
    raise FileNotFoundError(
        f'No chrome-fleet config found. Run "node scripts/chrome_cdp.mjs init" to create {config_dir() / "accounts.json"}.'
    )


def find_chrome_binary(configured: str | None = None) -> str:
    for candidate in (
        configured,
        os.environ.get("CHROME_FLEET_CHROME"),
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        str(home_dir() / "Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
    ):
        if candidate:
            exp = expand_path(candidate)
            if Path(exp).is_file():
                return exp
    return "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"


def find_chrome_app(chrome_binary: str) -> str:
    p = Path(chrome_binary).resolve()
    for parent in p.parents:
        if parent.suffix == ".app":
            return str(parent)
    if Path("/Applications/Google Chrome.app").exists():
        return "/Applications/Google Chrome.app"
    return str(home_dir() / "Applications/Google Chrome.app")


def load_config(explicit: str | None = None) -> dict[str, Any]:
    path = find_config_path(explicit)
    raw = json.loads(path.read_text(encoding="utf-8"))
    accounts: list[dict[str, Any]] = []
    for entry in raw.get("accounts", []):
        key = str(entry.get("key", "")).strip().lower()
        if not key:
            continue
        port = int(entry["port"])
        raw_dir = entry.get("profileDirMac") or entry.get("profileDir")
        profile_dir = (
            expand_path(raw_dir)
            if raw_dir
            else str(home_dir() / "Library/Application Support/ChromeFleet" / key)
        )
        accounts.append({
            "key": key,
            "label": str(entry.get("label") or key),
            "subtitle": str(entry.get("subtitle") or ""),
            "badge": str(entry.get("badge") or f"CDP {port}"),
            "port": port,
            "profileDir": profile_dir,
            "extraArgs": [str(a) for a in entry.get("extraArgs", [])],
        })
    if not accounts:
        raise ValueError(f"No valid accounts found in {path}")
    default_key = str(raw.get("defaultAccount") or accounts[0]["key"]).strip().lower()
    if not any(a["key"] == default_key for a in accounts):
        default_key = accounts[0]["key"]
    chrome_bin = find_chrome_binary(raw.get("chromeBinary"))
    return {
        "sourcePath": str(path),
        "defaultAccount": default_key,
        "locale": "zh" if raw.get("locale") == "zh" else "en",
        "chromeBinary": chrome_bin,
        "chromeApp": find_chrome_app(chrome_bin),
        "accounts": accounts,
    }


def load_last_account(cfg: dict[str, Any]) -> str:
    sf = state_file_path()
    try:
        if sf.is_file():
            data = json.loads(sf.read_text(encoding="utf-8"))
            val = str(data.get("lastAccount", "")).strip().lower()
            if any(a["key"] == val for a in cfg["accounts"]):
                return val
    except Exception:
        pass
    return cfg["defaultAccount"]


def save_last_account(key: str) -> None:
    try:
        sf = state_file_path()
        sf.parent.mkdir(parents=True, exist_ok=True)
        payload = {"lastAccount": key, "updatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
        sf.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    except Exception:
        pass


def query_chrome_processes() -> dict[int, str]:
    procs: dict[int, str] = {}
    try:
        out = subprocess.check_output(["ps", "-axo", "pid=,command="], text=True, stderr=subprocess.DEVNULL)
        for line in out.splitlines():
            line = line.strip()
            if not line:
                continue
            parts = line.split(None, 1)
            if len(parts) < 2:
                continue
            pid_str, cmd = parts
            if "Google Chrome.app/Contents/MacOS/Google Chrome" not in cmd:
                continue
            if "--type=" in cmd:
                continue
            try:
                procs[int(pid_str)] = cmd
            except ValueError:
                continue
    except Exception:
        pass
    return procs


def query_visible_pid_order() -> list[int]:
    """Return macOS visible process PIDs in front-to-back Z-order via lsappinfo."""
    pids: list[int] = []
    try:
        out = subprocess.check_output(
            ["lsappinfo", "visibleProcessList"], text=True, stderr=subprocess.DEVNULL, timeout=3
        )
        asns = re.findall(r"ASN:0x[0-9a-fA-F-]+:", out)
        for asn in asns:
            try:
                info = subprocess.check_output(
                    ["lsappinfo", "info", "-only", "pid", asn.rstrip(":")],
                    text=True,
                    stderr=subprocess.DEVNULL,
                    timeout=1,
                )
                m = re.search(r'"pid"\s*=\s*(\d+)', info)
                if m:
                    pids.append(int(m.group(1)))
            except Exception:
                continue
    except Exception:
        pass
    return pids


def match_account(cmd: str, accounts: list[dict[str, Any]]) -> dict[str, Any] | None:
    for acc in accounts:
        if acc["profileDir"] and acc["profileDir"] in cmd:
            return acc
        if re.search(rf"--remote-debugging-port={acc['port']}(?:\s|$|\")", cmd):
            return acc
    return None


def scan_profiles(cfg: dict[str, Any]) -> dict[str, Any]:
    procs = query_chrome_processes()
    z_order_pids = query_visible_pid_order()
    ordered_pids = list(z_order_pids)
    for pid in procs:
        if pid not in ordered_pids:
            ordered_pids.append(pid)

    top_pids: dict[str, int] = {}
    counts: dict[str, int] = {}
    open_order: list[str] = []
    mru_open: str | None = None

    for pid in ordered_pids:
        cmd = procs.get(pid)
        if not cmd:
            continue
        acc = match_account(cmd, cfg["accounts"])
        if not acc:
            continue
        key = acc["key"]
        if key not in top_pids:
            top_pids[key] = pid
            open_order.append(key)
        counts[key] = counts.get(key, 0) + 1
        if mru_open is None:
            mru_open = key

    last_saved = load_last_account(cfg)
    resolved = mru_open or last_saved or cfg["defaultAccount"]
    return {
        "configPath": cfg["sourcePath"],
        "mruOpenAccount": mru_open,
        "lastAccount": last_saved,
        "resolvedTarget": resolved,
        "openOrder": open_order,
        "topPids": top_pids,
        "accounts": [
            {
                "key": a["key"],
                "label": a["label"],
                "port": a["port"],
                "open": counts.get(a["key"], 0) > 0,
                "windows": counts.get(a["key"], 0),
            }
            for a in cfg["accounts"]
        ],
    }


def is_cdp_alive(port: int, timeout: float = 1.2) -> bool:
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/json/version", timeout=timeout) as resp:
            return resp.status == 200
    except Exception:
        return False


def open_url_via_cdp(port: int, url: str) -> bool:
    encoded = urllib.parse.quote(url, safe=":/?#[]@!$&'()*+,;=-._~%")
    endpoint = f"http://127.0.0.1:{port}/json/new?{encoded}"
    for method in ("PUT", "GET"):
        req = urllib.request.Request(endpoint, method=method)
        try:
            with urllib.request.urlopen(req, timeout=2.5) as resp:
                return 200 <= resp.status < 300
        except urllib.error.URLError:
            continue
        except Exception:
            continue
    return False


def focus_pid(pid: int) -> None:
    script = f'tell application "System Events" to set frontmost of (first process whose unix id is {pid}) to true'
    try:
        subprocess.run(["osascript", "-e", script], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=3)
    except Exception:
        pass


def launch_chrome(cfg: dict[str, Any], acc: dict[str, Any], url: str | None = None) -> None:
    Path(acc["profileDir"]).mkdir(parents=True, exist_ok=True)
    args = [
        f"--remote-debugging-port={acc['port']}",
        f"--user-data-dir={acc['profileDir']}",
        "--profile-directory=Default",
        "--no-first-run",
        "--no-default-browser-check",
        "--restore-last-session",
        "--disable-background-mode",
        *acc.get("extraArgs", []),
    ]
    if url:
        args.append(url)
    subprocess.Popen(
        ["open", "-na", cfg["chromeApp"], "--args", *args],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
    )


def activate_or_open(cfg: dict[str, Any], scan: dict[str, Any], key: str, url: str | None = None) -> None:
    acc = next((a for a in cfg["accounts"] if a["key"] == key), cfg["accounts"][0])
    save_last_account(acc["key"])
    pid = scan["topPids"].get(acc["key"])

    if url:
        if is_cdp_alive(acc["port"]):
            if open_url_via_cdp(acc["port"], url):
                if pid:
                    focus_pid(pid)
                return
        launch_chrome(cfg, acc, url)
        return

    if pid:
        focus_pid(pid)
        return
    launch_chrome(cfg, acc)


def escape_applescript(text: str) -> str:
    return text.replace("\\", "\\\\").replace('"', '\\"')


def run_picker(cfg: dict[str, Any], scan: dict[str, Any]) -> str | None:
    zh = cfg["locale"] == "zh"
    items: list[str] = []
    item_to_key: dict[str, str] = {}
    default_item = ""
    open_set = {a["key"] for a in scan["accounts"] if a["open"]}

    for acc in cfg["accounts"]:
        status = ("● 已打开" if zh else "● Running") if acc["key"] in open_set else acc["badge"]
        label = f"{acc['label']}  [{status}]  ({acc['port']})"
        items.append(label)
        item_to_key[label] = acc["key"]
        if acc["key"] == scan["resolvedTarget"]:
            default_item = label

    as_items = ", ".join(f'"{escape_applescript(i)}"' for i in items)
    title = "选择 Chrome 档案" if zh else "Chrome Fleet — Choose Profile"
    prompt = (
        f"外部链接将路由到最近操作的档案 ({scan['resolvedTarget']})"
        if zh
        else f"External links route to most recent profile ({scan['resolvedTarget']})"
    )
    default_clause = f' default items {{"{escape_applescript(default_item)}"}}' if default_item else ""
    script = (
        f'set chosen to choose from list {{{as_items}}} '
        f'with title "{escape_applescript(title)}" '
        f'with prompt "{escape_applescript(prompt)}"'
        f'{default_clause}\n'
        'if chosen is false then return ""\n'
        "return item 1 of chosen"
    )
    try:
        out = subprocess.check_output(["osascript", "-e", script], text=True, stderr=subprocess.DEVNULL).strip()
    except subprocess.CalledProcessError:
        return None
    if not out:
        return None
    return item_to_key.get(out)


def main(argv: list[str]) -> int:
    status_mode = False
    self_test = False
    force_picker = False
    explicit_account: str | None = None
    explicit_config: str | None = None
    target_url: str | None = None

    for raw in argv:
        if raw == "--status":
            status_mode = True
        elif raw == "--self-test":
            self_test = True
        elif raw == "--picker":
            force_picker = True
        elif raw.startswith("--account="):
            explicit_account = raw.split("=", 1)[1].strip().lower()
        elif raw.startswith("--config="):
            explicit_config = raw.split("=", 1)[1].strip()
        elif not raw.startswith("--") and target_url is None:
            target_url = raw

    cfg = load_config(explicit_config)
    scan = scan_profiles(cfg)

    if status_mode:
        out = {k: v for k, v in scan.items() if k != "topPids"}
        print(json.dumps(out, indent=2))
        return 0

    if self_test:
        print(json.dumps({"ok": True, "accounts": len(cfg["accounts"]), "resolvedTarget": scan["resolvedTarget"]}))
        return 0

    if explicit_account:
        if not any(a["key"] == explicit_account for a in cfg["accounts"]):
            print(f"Unknown account: {explicit_account}", file=sys.stderr)
            return 1
        activate_or_open(cfg, scan, explicit_account, None)
        return 0

    if target_url and not force_picker:
        activate_or_open(cfg, scan, scan["resolvedTarget"], target_url)
        return 0

    chosen = run_picker(cfg, scan)
    if chosen:
        activate_or_open(cfg, scan, chosen, None)
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
