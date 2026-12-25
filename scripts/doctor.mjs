#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { extractConfigFlag, loadConfig } from '../lib/config.mjs';
import { checkTcp, fetchJson } from '../lib/platform.mjs';

const LOCK_FILENAMES = ['SingletonLock', 'lockfile', 'parent.lock'];

async function inspectChromeAccount(account) {
  try {
    const ver = await fetchJson(`http://127.0.0.1:${account.port}/json/version`, {}, 1800);
    const targets = await fetchJson(`http://127.0.0.1:${account.port}/json/list`, {}, 1800);
    const pages = targets
      .filter((t) => t.type === 'page')
      .map((t, index) => ({
        index,
        id: t.id,
        title: t.title || '',
        url: t.url || '',
      }));
    return {
      account: account.key,
      label: account.label,
      port: account.port,
      profileDir: account.profileDir,
      running: true,
      browser: ver.Browser || '',
      pages,
    };
  } catch {
    return {
      account: account.key,
      label: account.label,
      port: account.port,
      profileDir: account.profileDir,
      running: false,
      pages: [],
    };
  }
}

function scanBrowserProcesses(platform = process.platform) {
  const entries = [];
  try {
    if (platform === 'win32') {
      const psScript = [
        '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
        "$procs = @(Get-CimInstance Win32_Process -Filter \"Name='chrome.exe' OR Name='firefox.exe'\" | Select-Object ProcessId, Name, CommandLine)",
        "if ($procs.Count -eq 0) { '[]' } else { ConvertTo-Json -InputObject $procs -Compress }",
      ].join('; ');
      const raw = execFileSync('powershell.exe', ['-NoProfile', '-Command', psScript], {
        encoding: 'utf8',
        windowsHide: true,
        maxBuffer: 10 * 1024 * 1024,
      }).trim();
      const parsed = raw ? JSON.parse(raw) : [];
      const list = Array.isArray(parsed) ? parsed : [parsed];
      for (const p of list) {
        entries.push({ pid: Number(p.ProcessId), name: String(p.Name || ''), cmd: String(p.CommandLine || '') });
      }
      return entries;
    }

    const raw = execFileSync('ps', ['-axo', 'pid=,command='], {
      encoding: 'utf8',
      maxBuffer: 10 * 1024 * 1024,
    });
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const spaceIdx = trimmed.indexOf(' ');
      if (spaceIdx === -1) continue;
      const pid = Number.parseInt(trimmed.slice(0, spaceIdx), 10);
      const cmd = trimmed.slice(spaceIdx + 1);
      if (Number.isInteger(pid) && pid > 0) {
        entries.push({ pid, name: cmd.split(' ')[0] || '', cmd });
      }
    }
  } catch {
    // Non-fatal in restricted sandboxes.
  }
  return entries;
}

function extractUnportedChromePids(procs, platform = process.platform) {
  const out = [];
  for (const p of procs) {
    const cmd = p.cmd.toLowerCase();
    const isChrome = platform === 'win32'
      ? p.name.toLowerCase() === 'chrome.exe'
      : (p.cmd.includes('Google Chrome.app/Contents/MacOS/Google Chrome') || /\b(google-chrome|chromium)(-stable|-browser)?\b/.test(p.cmd));
    if (isChrome && !cmd.includes('--type=') && !cmd.includes('--remote-debugging-port=')) {
      out.push(p.pid);
    }
  }
  return out;
}

async function inspectProxyController(controllerCfg) {
  if (!controllerCfg?.url) return null;
  const headers = {};
  if (controllerCfg.secretEnv) {
    const secret = process.env[controllerCfg.secretEnv];
    if (secret) headers.Authorization = `Bearer ${secret}`;
  }
  try {
    const res = await fetch(`${controllerCfg.url}/configs`, {
      headers,
      signal: AbortSignal.timeout(1200),
    });
    if (!res.ok) {
      return { url: controllerCfg.url, reachable: false, error: `HTTP ${res.status}` };
    }
    const data = await res.json();
    const mode = data?.mode ? String(data.mode).toLowerCase() : null;
    const domesticSafe = mode === null ? null : mode !== 'global';
    return {
      url: controllerCfg.url,
      reachable: true,
      mode,
      tun_enabled: typeof data?.tun?.enable === 'boolean' ? data.tun.enable : null,
      domestic_safe: domesticSafe,
      ...(mode === 'global'
        ? { warning: 'Proxy controller is in GLOBAL mode. Switch to RULE mode before using domestic logged-in profiles.' }
        : {}),
    };
  } catch (err) {
    return { url: controllerCfg.url, reachable: false, error: err?.message || String(err) };
  }
}

function findStaleLocks(batchLockDirs, procs) {
  const stale = [];
  for (const root of batchLockDirs || []) {
    if (!fs.existsSync(root)) continue;
    let items = [];
    try {
      items = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of items) {
      if (!entry.isDirectory()) continue;
      const profilePath = path.join(root, entry.name);
      const lowerPath = profilePath.toLowerCase();
      const inUse = procs.some((p) => p.cmd.toLowerCase().includes(lowerPath));
      if (inUse) continue;
      for (const lockName of LOCK_FILENAMES) {
        const lockPath = path.join(profilePath, lockName);
        try {
          fs.lstatSync(lockPath);
          stale.push({ profileDir: profilePath, path: lockPath });
        } catch {
          // lock absent
        }
      }
    }
  }
  return stale;
}

async function checkLocalServices(config, portsOverride = null) {
  const known = new Map(config.doctor.localServices.map((s) => [s.port, s]));
  const targets = portsOverride && portsOverride.length > 0
    ? portsOverride.map((port) => known.get(port) || { name: `port-${port}`, host: '127.0.0.1', port })
    : config.doctor.localServices;

  return await Promise.all(
    targets.map(async (svc) => {
      const probe = await checkTcp(svc.host || '127.0.0.1', svc.port, 900);
      return {
        name: svc.name,
        host: svc.host || '127.0.0.1',
        port: svc.port,
        reachable: probe.reachable,
        latency_ms: probe.latency_ms,
        ...(probe.error ? { error: probe.error } : {}),
      };
    })
  );
}

async function cmdStatus(config) {
  const procs = scanBrowserProcesses();
  const [proxyConn, proxyController, localServices, accounts] = await Promise.all([
    config.doctor.proxy ? checkTcp(config.doctor.proxy.host, config.doctor.proxy.port, 1200) : Promise.resolve(null),
    inspectProxyController(config.doctor.proxyController),
    checkLocalServices(config),
    Promise.all(config.accounts.map(inspectChromeAccount)),
  ]);
  const staleLocks = findStaleLocks(config.doctor.batchLockDirs, procs);

  return {
    platform: process.platform,
    config_path: config.sourcePath,
    proxy: proxyConn || proxyController ? { ...(proxyConn || {}), ...(proxyController ? { controller: proxyController } : {}) } : null,
    local_services: localServices,
    chrome_accounts: accounts,
    unported_chrome_pids: extractUnportedChromePids(procs),
    stale_batch_locks: staleLocks,
  };
}

async function cmdFindTab(config, keyword) {
  const query = String(keyword || '').trim().toLowerCase();
  if (!query) throw new Error('Usage: find-tab <keyword>');
  const accounts = await Promise.all(config.accounts.map(inspectChromeAccount));
  const matches = [];
  for (const acc of accounts) {
    if (!acc.running) continue;
    for (const page of acc.pages) {
      if (page.title.toLowerCase().includes(query) || page.url.toLowerCase().includes(query)) {
        matches.push({ account: acc.account, label: acc.label, port: acc.port, index: page.index, id: page.id, title: page.title, url: page.url });
      }
    }
  }
  return { keyword, match_count: matches.length, matches };
}

function cmdHeal(config, dryRun = false) {
  const procs = scanBrowserProcesses();
  const stale = findStaleLocks(config.doctor.batchLockDirs, procs);
  const removed = [];
  const errors = [];

  if (!dryRun) {
    for (const lock of stale) {
      try {
        fs.rmSync(lock.path, { force: true });
        removed.push(lock);
      } catch (err) {
        errors.push({ ...lock, error: err?.message || String(err) });
      }
    }
  }
  return {
    ok: errors.length === 0,
    dry_run: dryRun,
    configured_batch_lock_dirs: config.doctor.batchLockDirs,
    stale_found: stale.length,
    stale_locks: stale,
    removed_locks: removed,
    errors,
  };
}

function printHelp() {
  console.log(`chrome-fleetv2 doctor — Self-healing health check & cross-profile tab finder

Usage:
  node scripts/doctor.mjs status [--config <path>]
  node scripts/doctor.mjs find-tab <keyword> [--config <path>]
  node scripts/doctor.mjs check-ports <port1> [port2 ...] [--config <path>]
  node scripts/doctor.mjs heal [--dry-run] [--config <path>]
`);
}

async function main() {
  const { configPath, args } = extractConfigFlag(process.argv.slice(2));
  const [cmd = 'status', ...rest] = args;
  if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
    printHelp();
    return;
  }

  const config = loadConfig({ configPath });

  if (cmd === 'status') {
    console.log(JSON.stringify(await cmdStatus(config), null, 2));
    return;
  }
  if (cmd === 'find-tab') {
    console.log(JSON.stringify(await cmdFindTab(config, rest.join(' ')), null, 2));
    return;
  }
  if (cmd === 'check-ports') {
    const ports = rest.map((s) => Number.parseInt(s, 10)).filter((n) => Number.isInteger(n) && n > 0 && n <= 65535);
    console.log(JSON.stringify(await checkLocalServices(config, ports), null, 2));
    return;
  }
  if (cmd === 'heal') {
    console.log(JSON.stringify(cmdHeal(config, rest.includes('--dry-run')), null, 2));
    return;
  }
  throw new Error(`Unknown command "${cmd}". Expected: status | find-tab <keyword> | check-ports [port...] | heal [--dry-run]`);
}

main().catch((err) => {
  console.error(err?.stack || String(err));
  process.exit(1);
});
