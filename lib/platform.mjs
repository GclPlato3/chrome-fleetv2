import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { getHomeDir } from './config.mjs';

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function findChromeBinary(configuredBinary = null, platform = process.platform) {
  if (configuredBinary) {
    if (fs.existsSync(configuredBinary)) return configuredBinary;
    throw new Error(`Configured chromeBinary does not exist: ${configuredBinary}`);
  }
  if (process.env.CHROME_FLEET_CHROME) {
    if (fs.existsSync(process.env.CHROME_FLEET_CHROME)) return process.env.CHROME_FLEET_CHROME;
    throw new Error(`CHROME_FLEET_CHROME does not exist: ${process.env.CHROME_FLEET_CHROME}`);
  }

  const home = getHomeDir();
  const candidates = [];

  if (platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    candidates.push(
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    );
  } else if (platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      path.join(home, 'Applications', 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'),
    );
  } else {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/snap/bin/chromium',
    );
  }

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(`Could not locate Google Chrome binary on ${platform}. Set "chromeBinary" in accounts.json or CHROME_FLEET_CHROME.`);
}

export async function fetchJson(url, options = {}, timeoutMs = 2500) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), ...options });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} from ${url}`);
  }
  return await res.json();
}

export async function isEndpointAlive(port, timeoutMs = 1500) {
  try {
    return await fetchJson(`http://127.0.0.1:${port}/json/version`, {}, timeoutMs);
  } catch {
    return null;
  }
}

export function buildChromeLaunchArgs(account, { initialUrl = '', newWindow = false } = {}) {
  const args = [
    `--remote-debugging-port=${account.port}`,
    `--user-data-dir=${account.profileDir}`,
    '--profile-directory=Default',
    '--no-first-run',
    '--no-default-browser-check',
    '--restore-last-session',
    '--disable-background-mode',
  ];
  if (Array.isArray(account.extraArgs) && account.extraArgs.length > 0) {
    args.push(...account.extraArgs);
  }
  if (newWindow) {
    args.push('--new-window');
  }
  if (initialUrl) {
    args.push(initialUrl);
  }
  return args;
}

export async function ensureAtLeastOneTab(port) {
  try {
    const targets = await fetchJson(`http://127.0.0.1:${port}/json/list`, {}, 1500);
    const hasPage = Array.isArray(targets) && targets.some((t) => t && t.type === 'page');
    if (hasPage) return;
    const url = `http://127.0.0.1:${port}/json/new?about:blank`;
    try {
      await fetchJson(url, { method: 'PUT' }, 1500);
    } catch {
      await fetchJson(url, { method: 'GET' }, 1500);
    }
  } catch {
    // Non-fatal: caller may still attach to CDP endpoint.
  }
}

export async function openUrlViaCdp(port, targetUrl) {
  const encoded = encodeURI(targetUrl);
  const endpoint = `http://127.0.0.1:${port}/json/new?${encoded}`;
  try {
    return await fetchJson(endpoint, { method: 'PUT' }, 2500);
  } catch {
    return await fetchJson(endpoint, { method: 'GET' }, 2500);
  }
}

export function launchDetachedChrome(account, { configuredBinary = null, initialUrl = '', newWindow = false, platform = process.platform } = {}) {
  fs.mkdirSync(account.profileDir, { recursive: true });
  const args = buildChromeLaunchArgs(account, { initialUrl, newWindow });

  if (platform === 'darwin') {
    const appPath = configuredBinary
      ? path.resolve(configuredBinary, '..', '..', '..')
      : fs.existsSync('/Applications/Google Chrome.app')
        ? '/Applications/Google Chrome.app'
        : path.join(getHomeDir(), 'Applications', 'Google Chrome.app');

    const child = fs.existsSync(appPath) && appPath.endsWith('.app')
      ? spawn('open', ['-na', appPath, '--args', ...args], {
          detached: true,
          stdio: 'ignore',
        })
      : spawn(findChromeBinary(configuredBinary, platform), args, {
          detached: true,
          stdio: 'ignore',
        });
    child.unref();
    return { pid: child.pid ?? null, mode: 'darwin-open' };
  }

  const chromeExe = findChromeBinary(configuredBinary, platform);
  const child = spawn(chromeExe, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
  });
  child.unref();
  return { pid: child.pid ?? null, mode: 'direct-spawn' };
}

export async function ensureAccountRunning(account, { configuredBinary = null, initialUrl = '', timeoutMs = 15000 } = {}) {
  const existing = await isEndpointAlive(account.port);
  if (existing) {
    await ensureAtLeastOneTab(account.port);
    return { ...existing, alreadyRunning: true };
  }

  launchDetachedChrome(account, { configuredBinary, initialUrl });

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const info = await isEndpointAlive(account.port, 1200);
    if (info) {
      await ensureAtLeastOneTab(account.port);
      return { ...info, alreadyRunning: false };
    }
    await sleep(300);
  }

  throw new Error(`Account "${account.key}" launched but 127.0.0.1:${account.port} did not respond within ${Math.round(timeoutMs / 1000)}s.`);
}

export function checkTcp(host, port, timeoutMs = 1200) {
  return new Promise((resolve) => {
    const start = Date.now();
    const sock = net.createConnection({ host, port });
    let settled = false;
    const finish = (reachable, error = null) => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch {}
      resolve({
        host,
        port,
        reachable,
        latency_ms: Date.now() - start,
        ...(error ? { error } : {}),
      });
    };
    sock.setTimeout(timeoutMs);
    sock.on('connect', () => finish(true));
    sock.on('timeout', () => finish(false, 'timeout'));
    sock.on('error', (err) => finish(false, err?.code || err?.message || 'error'));
  });
}
