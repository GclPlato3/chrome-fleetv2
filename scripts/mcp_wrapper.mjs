#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { extractConfigFlag, loadConfig, resolveAccount } from '../lib/config.mjs';
import { ensurePermissionsBaseline } from '../lib/permissions.mjs';
import { ensureAccountRunning, ensureAtLeastOneTab, isEndpointAlive } from '../lib/platform.mjs';

function resolveLocalMcpEntry() {
  const candidates = [];
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    candidates.push(path.join(appData, 'npm', 'node_modules'));
  } else {
    candidates.push(
      '/opt/homebrew/lib/node_modules',
      '/usr/local/lib/node_modules',
      '/usr/lib/node_modules',
    );
  }
  try {
    const globalRoot = execFileSync(
      process.platform === 'win32' ? 'npm.cmd' : 'npm',
      ['root', '-g'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 3000 }
    ).trim();
    if (globalRoot) candidates.unshift(globalRoot);
  } catch {
    // npm may not be available on minimal PATH; fall through to known paths / npx.
  }

  for (const root of candidates) {
    try {
      const pkgDir = path.join(root, 'chrome-devtools-mcp');
      const pkgPath = path.join(pkgDir, 'package.json');
      if (!fs.existsSync(pkgPath)) continue;
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      const binRel = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.['chrome-devtools-mcp'];
      if (!binRel) continue;
      const absEntry = path.resolve(pkgDir, binRel);
      if (fs.existsSync(absEntry)) return absEntry;
    } catch {
      // ignore invalid global package dir
    }
  }
  return null;
}

function parseArgs(argv) {
  let port = null;
  let accountKey = null;
  let includeExtensions = true;
  let noAutoPerms = false;
  const passthrough = [];

  for (const arg of argv) {
    if (arg.startsWith('--port=')) {
      const n = Number.parseInt(arg.slice('--port='.length), 10);
      if (Number.isInteger(n) && n >= 1024 && n <= 65535) port = n;
    } else if (arg.startsWith('--account=')) {
      const val = arg.slice('--account='.length).trim();
      if (val) accountKey = val;
    } else if (arg === '--no-extensions') {
      includeExtensions = false;
    } else if (arg === '--no-auto-perms') {
      noAutoPerms = true;
    } else {
      passthrough.push(arg);
    }
  }
  return { port, accountKey, includeExtensions, noAutoPerms, passthrough };
}

const { configPath, args: restArgs } = extractConfigFlag(process.argv.slice(2));
const { port: explicitPort, accountKey: explicitAccount, includeExtensions, noAutoPerms, passthrough } = parseArgs(restArgs);

let config = null;
let targetAccount = null;
let targetPort = explicitPort;

try {
  config = loadConfig({ configPath });
  if (explicitAccount) {
    targetAccount = resolveAccount(config, explicitAccount);
    targetPort = targetPort ?? targetAccount.port;
  } else if (!targetPort) {
    targetAccount = resolveAccount(config, config.defaultAccount);
    targetPort = targetAccount.port;
  }
} catch (err) {
  if (!targetPort) {
    process.stderr.write(`[chrome-fleet-mcp] ${err?.message || err}\n`);
    process.exit(1);
  }
}

const LABEL = targetAccount ? targetAccount.key : `port-${targetPort}`;
const BROWSER_URL = `http://127.0.0.1:${targetPort}`;

let launchingPromise = null;

async function ensureChrome() {
  if (await isEndpointAlive(targetPort, 1200)) {
    await ensureAtLeastOneTab(targetPort);
    if (targetAccount && config && !noAutoPerms) {
      await ensurePermissionsBaseline(targetAccount, config);
    }
    return;
  }
  if (!targetAccount) {
    process.stderr.write(`[chrome-fleet-mcp:${LABEL}] Chrome is not listening on ${BROWSER_URL} and no matching account was configured to auto-launch.\n`);
    return;
  }
  if (launchingPromise) {
    return await launchingPromise;
  }

  launchingPromise = (async () => {
    try {
      await ensureAccountRunning(targetAccount, {
        configuredBinary: config?.chromeBinary ?? null,
        timeoutMs: 15000,
      });
      if (config && !noAutoPerms) {
        await ensurePermissionsBaseline(targetAccount, config);
      }
    } catch (err) {
      process.stderr.write(`[chrome-fleet-mcp:${LABEL}] Warning: ${err?.message ?? err}\n`);
    }
  })();

  try {
    await launchingPromise;
  } finally {
    launchingPromise = null;
  }
}

const localEntryJs = resolveLocalMcpEntry();
const mcpArgs = [`--browser-url=${BROWSER_URL}`];
if (includeExtensions) {
  mcpArgs.push('--categoryExtensions');
}
mcpArgs.push(...passthrough);

const child = localEntryJs
  ? spawn(process.execPath, [localEntryJs, ...mcpArgs], {
      stdio: ['pipe', 'inherit', 'inherit'],
      windowsHide: true,
    })
  : process.platform === 'win32'
    ? spawn(process.env.COMSPEC || 'cmd.exe', ['/c', 'npx', '-y', 'chrome-devtools-mcp@latest', ...mcpArgs], {
        stdio: ['pipe', 'inherit', 'inherit'],
        windowsHide: true,
      })
    : spawn('npx', ['-y', 'chrome-devtools-mcp@latest', ...mcpArgs], {
        stdio: ['pipe', 'inherit', 'inherit'],
      });

let stdinBuffer = '';
let queue = Promise.resolve();

function enqueueLine(rawLine, withNewline) {
  queue = queue
    .then(async () => {
      const trimmed = rawLine.trim();
      if (trimmed.startsWith('{')) {
        try {
          const msg = JSON.parse(trimmed);
          if (msg && msg.method === 'tools/call') {
            await ensureChrome();
          }
        } catch {
          // Forward malformed JSON untouched.
        }
      }
      if (!child.stdin.destroyed && child.stdin.writable) {
        child.stdin.write(withNewline ? `${rawLine}\n` : rawLine);
      }
    })
    .catch((err) => {
      process.stderr.write(`[chrome-fleet-mcp:${LABEL}] stdin queue error: ${err?.message ?? err}\n`);
    });
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  stdinBuffer += chunk;
  while (true) {
    const idx = stdinBuffer.indexOf('\n');
    if (idx === -1) break;
    const rawLine = stdinBuffer.slice(0, idx);
    stdinBuffer = stdinBuffer.slice(idx + 1);
    enqueueLine(rawLine, true);
  }
});

process.stdin.on('end', () => {
  if (stdinBuffer.length > 0) {
    const tail = stdinBuffer;
    stdinBuffer = '';
    enqueueLine(tail, false);
  }
  queue = queue.then(() => {
    if (!child.stdin.destroyed) child.stdin.end();
  });
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    if (!child.killed) {
      try { child.kill(sig); } catch {}
    }
  });
}

child.on('error', (err) => {
  process.stderr.write(`[chrome-fleet-mcp:${LABEL}] Failed to start chrome-devtools-mcp: ${err?.message ?? err}\n`);
  process.exit(1);
});

child.on('exit', (code) => {
  process.exit(code ?? 0);
});
