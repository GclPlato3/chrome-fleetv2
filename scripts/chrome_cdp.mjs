#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openCdpSession } from '../lib/cdp.mjs';
import {
  extractConfigFlag,
  initConfig,
  loadConfig,
  resolveAccount,
} from '../lib/config.mjs';
import { ensurePermissionsBaseline } from '../lib/permissions.mjs';
import {
  ensureAccountRunning,
  fetchJson,
  isEndpointAlive,
  openUrlViaCdp,
  sleep,
} from '../lib/platform.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function printHelp() {
  console.log(`chrome-fleetv2 — Zero-prompt multi-account Chrome CDP CLI (Windows / macOS / Linux)

Usage:
  node scripts/chrome_cdp.mjs init [--force] [--config <path>]
  node scripts/chrome_cdp.mjs list [all|<account>] [--config <path>]
  node scripts/chrome_cdp.mjs ensure <account> [--config <path>]
  node scripts/chrome_cdp.mjs open <account> <url> [--config <path>]
  node scripts/chrome_cdp.mjs eval <account> <tabIndexOrId> <jsExpression> [--config <path>]
  node scripts/chrome_cdp.mjs wait <account> <tabIndexOrId> <cssSelector> [timeoutMs] [--config <path>]
  node scripts/chrome_cdp.mjs upload <account> <tabIndexOrId> <selectorOrAuto> <file1> [file2 ...] [--config <path>]
  node scripts/chrome_cdp.mjs screenshot <account> <tabIndexOrId> <out.png> [--full-page] [--config <path>]
  node scripts/chrome_cdp.mjs pdf <account> <tabIndexOrId> <out.pdf> [--config <path>]
  node scripts/chrome_cdp.mjs dialog <account> <tabIndexOrId> accept|dismiss [promptText] [--config <path>]
  node scripts/chrome_cdp.mjs close <account> <tabIndexOrId> [--config <path>]
  node scripts/chrome_cdp.mjs find-tab <keyword> [--config <path>]
  node scripts/chrome_cdp.mjs batch [batch_fetch.mjs flags...]
`);
}

async function listAccount(account) {
  const ver = await isEndpointAlive(account.port);
  if (!ver) {
    return {
      account: account.key,
      label: account.label,
      port: account.port,
      running: false,
      pages: [],
    };
  }
  const targets = await fetchJson(`http://127.0.0.1:${account.port}/json/list`);
  const pages = targets
    .filter((t) => t.type === 'page')
    .map((t, index) => ({ index, id: t.id, title: t.title, url: t.url }));
  return {
    account: account.key,
    label: account.label,
    port: account.port,
    running: true,
    browser: ver.Browser,
    pages,
  };
}

async function resolveTab(config, accountName, tabSelector) {
  const account = resolveAccount(config, accountName);
  await ensureAccountRunning(account, { configuredBinary: config.chromeBinary });
  const targets = await fetchJson(`http://127.0.0.1:${account.port}/json/list`);
  const pages = targets.filter((t) => t.type === 'page');

  let tab = null;
  if (/^\d+$/.test(tabSelector)) {
    tab = pages[Number.parseInt(tabSelector, 10)] || null;
  } else {
    tab = pages.find((t) => t.id === tabSelector || t.id.startsWith(tabSelector)) || null;
  }
  if (!tab || !tab.webSocketDebuggerUrl) {
    throw new Error(`Page tab "${tabSelector}" not found on ${account.key}:${account.port}`);
  }
  return { account, port: account.port, tab };
}

async function evalOnTab(config, accountName, tabSelector, expression) {
  const { tab } = await resolveTab(config, accountName, tabSelector);
  const cdp = await openCdpSession(tab.webSocketDebuggerUrl);
  try {
    const result = await cdp.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result?.exceptionDetails) {
      return { ok: false, exception: result.exceptionDetails };
    }
    return { ok: true, value: result?.result?.value };
  } finally {
    cdp.close();
  }
}

async function waitForSelector(config, accountName, tabSelector, selector, timeoutMs = 15000) {
  const { tab } = await resolveTab(config, accountName, tabSelector);
  const cdp = await openCdpSession(tab.webSocketDebuggerUrl);
  try {
    const selJson = JSON.stringify(selector);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const res = await cdp.send('Runtime.evaluate', {
        expression: `Boolean(document.querySelector(${selJson}))`,
        returnByValue: true,
      });
      if (res?.result?.value) {
        return { ok: true, selector, found: true };
      }
      await sleep(250);
    }
    return { ok: false, selector, found: false, timeoutMs };
  } finally {
    cdp.close();
  }
}

async function captureScreenshot(config, accountName, tabSelector, outPath, fullPage = false) {
  const absOut = path.resolve(outPath);
  fs.mkdirSync(path.dirname(absOut), { recursive: true });
  const { tab } = await resolveTab(config, accountName, tabSelector);
  const cdp = await openCdpSession(tab.webSocketDebuggerUrl);
  try {
    const shot = await cdp.send('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: Boolean(fullPage),
    }, 20000);
    if (!shot?.data) throw new Error('Empty screenshot payload returned by Chrome.');
    const buf = Buffer.from(shot.data, 'base64');
    fs.writeFileSync(absOut, buf);
    return { ok: true, path: absOut, bytes: buf.length, fullPage: Boolean(fullPage) };
  } finally {
    cdp.close();
  }
}

async function exportPdf(config, accountName, tabSelector, outPath) {
  const absOut = path.resolve(outPath);
  fs.mkdirSync(path.dirname(absOut), { recursive: true });
  const { tab } = await resolveTab(config, accountName, tabSelector);
  const cdp = await openCdpSession(tab.webSocketDebuggerUrl);
  try {
    const res = await cdp.send('Page.printToPDF', { printBackground: true }, 30000);
    if (!res?.data) throw new Error('Empty PDF payload returned by Chrome.');
    const buf = Buffer.from(res.data, 'base64');
    fs.writeFileSync(absOut, buf);
    return { ok: true, path: absOut, bytes: buf.length };
  } finally {
    cdp.close();
  }
}

async function handleDialog(config, accountName, tabSelector, action, promptText = '') {
  const accept = action.toLowerCase() !== 'dismiss';
  const { tab } = await resolveTab(config, accountName, tabSelector);
  const cdp = await openCdpSession(tab.webSocketDebuggerUrl);
  try {
    await cdp.send('Page.enable');
    const payload = { accept };
    if (accept && promptText) payload.promptText = promptText;
    await cdp.send('Page.handleJavaScriptDialog', payload, 5000);
    return { ok: true, accept, ...(promptText ? { promptText } : {}) };
  } finally {
    cdp.close();
  }
}

async function closeTab(config, accountName, tabSelector) {
  const account = resolveAccount(config, accountName);
  const alive = await isEndpointAlive(account.port);
  if (!alive) {
    throw new Error(`Account "${account.key}" Chrome is not running on 127.0.0.1:${account.port}`);
  }
  const targets = await fetchJson(`http://127.0.0.1:${account.port}/json/list`);
  const pages = targets.filter((t) => t.type === 'page');
  let targetId = tabSelector;
  if (/^\d+$/.test(tabSelector)) {
    const tab = pages[Number.parseInt(tabSelector, 10)];
    if (!tab) throw new Error(`Page index "${tabSelector}" not found on ${account.key}:${account.port}`);
    targetId = tab.id;
  } else {
    const tab = pages.find((t) => t.id === tabSelector || t.id.startsWith(tabSelector));
    if (tab) targetId = tab.id;
  }
  const res = await fetch(`http://127.0.0.1:${account.port}/json/close/${encodeURIComponent(targetId)}`, {
    signal: AbortSignal.timeout(2500),
  });
  const text = (await res.text()).trim();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} closing tab ${targetId}: ${text}`);
  }
  return { ok: true, closed: targetId, message: text };
}

function guessMimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const map = {
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
    '.gif': 'image/gif', '.bmp': 'image/bmp', '.svg': 'image/svg+xml', '.pdf': 'application/pdf',
    '.txt': 'text/plain', '.csv': 'text/csv', '.json': 'application/json', '.zip': 'application/zip',
    '.mp4': 'video/mp4',
  };
  return map[ext] || 'application/octet-stream';
}

function buildFindUploadElementExpr(selector) {
  const selJson = JSON.stringify(selector);
  return `(() => {
    const sel = ${selJson};
    const isAuto = sel.trim().toLowerCase() === 'auto';
    const collectRoots = (root, out = []) => {
      if (!root || out.includes(root)) return out;
      out.push(root);
      const all = root.querySelectorAll ? root.querySelectorAll('*') : [];
      for (const el of all) {
        if (el.shadowRoot) collectRoots(el.shadowRoot, out);
        if (el.tagName === 'IFRAME') {
          try { if (el.contentDocument) collectRoots(el.contentDocument, out); } catch {}
        }
      }
      return out;
    };
    const roots = collectRoots(document);
    const isFileInput = (el) => el && el.tagName === 'INPUT' && (el.type || '').toLowerCase() === 'file';
    const resolveToFileInput = (el) => {
      if (!el) return null;
      if (isFileInput(el)) return el;
      const nested = el.querySelector ? el.querySelector('input[type="file"]') : null;
      if (nested) return nested;
      if (el.tagName === 'LABEL') {
        if (el.control && isFileInput(el.control)) return el.control;
        const fid = el.getAttribute('for');
        if (fid) {
          for (const r of roots) {
            const target = r.getElementById ? r.getElementById(fid) : null;
            if (isFileInput(target)) return target;
          }
        }
      }
      return null;
    };
    if (isAuto) {
      const candidates = [];
      for (const r of roots) {
        if (!r.querySelectorAll) continue;
        for (const inp of r.querySelectorAll('input[type="file"]')) {
          if (!inp.disabled) candidates.push(inp);
        }
      }
      if (candidates.length === 0) return null;
      return candidates.find((el) => {
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      }) || candidates[0];
    }
    for (const r of roots) {
      if (!r.querySelector) continue;
      const match = r.querySelector(sel);
      if (match) return resolveToFileInput(match) || match;
    }
    return null;
  })()`;
}

async function uploadToTab(config, accountName, tabSelector, selectorOrAuto, filePaths) {
  if (!selectorOrAuto || filePaths.length === 0) {
    throw new Error('Usage: upload <account> <tabIndexOrId> <selectorOrAuto> <filePath1> [filePath2 ...]');
  }
  const absPaths = filePaths.map((p) => {
    const resolved = path.resolve(p);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      throw new Error(`Upload file not found or not a regular file: ${resolved}`);
    }
    return resolved;
  });

  const { tab } = await resolveTab(config, accountName, tabSelector);
  const cdp = await openCdpSession(tab.webSocketDebuggerUrl);
  try {
    await cdp.send('DOM.enable');
    await cdp.send('Runtime.enable');

    const evalRes = await cdp.send('Runtime.evaluate', {
      expression: buildFindUploadElementExpr(selectorOrAuto),
      returnByValue: false,
    });
    if (evalRes?.exceptionDetails) {
      throw new Error(`Selector evaluation failed: ${evalRes.exceptionDetails.text || JSON.stringify(evalRes.exceptionDetails)}`);
    }
    const objectId = evalRes?.result?.objectId;
    if (!objectId) throw new Error(`Upload target not found for selector "${selectorOrAuto}"`);

    const inspectRes = await cdp.send('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: `function() {
        const isFile = this.tagName === 'INPUT' && (this.type || '').toLowerCase() === 'file';
        if (isFile) {
          window.__cdpUploadProbe = { inputFired: false, changeFired: false };
          this.addEventListener('input', () => { if (window.__cdpUploadProbe) window.__cdpUploadProbe.inputFired = true; }, { once: true });
          this.addEventListener('change', () => { if (window.__cdpUploadProbe) window.__cdpUploadProbe.changeFired = true; }, { once: true });
        }
        return { isFile, tagName: this.tagName, id: this.id || '' };
      }`,
      returnByValue: true,
    });

    const targetInfo = inspectRes?.result?.value || {};
    if (targetInfo.isFile) {
      await cdp.send('DOM.setFileInputFiles', { objectId, files: absPaths });
      const verifyRes = await cdp.send('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: `function() {
          const probe = window.__cdpUploadProbe || {};
          delete window.__cdpUploadProbe;
          if (!probe.inputFired) this.dispatchEvent(new Event('input', { bubbles: true }));
          if (!probe.changeFired) this.dispatchEvent(new Event('change', { bubbles: true }));
          return {
            files: Array.from(this.files || []).map((f) => ({ name: f.name, size: f.size, type: f.type || '' })),
            dispatched: { input: !probe.inputFired, change: !probe.changeFired },
          };
        }`,
        returnByValue: true,
      });
      const val = verifyRes?.result?.value || {};
      return { ok: true, mode: 'DOM.setFileInputFiles', selector: selectorOrAuto, files: val.files || [], dispatched: val.dispatched || {} };
    }

    const filePayloads = absPaths.map((absPath) => ({
      name: path.basename(absPath),
      type: guessMimeType(absPath),
      base64: fs.readFileSync(absPath).toString('base64'),
    }));
    const dropRes = await cdp.send('Runtime.callFunctionOn', {
      objectId,
      arguments: [{ value: filePayloads }],
      functionDeclaration: `function(payloads) {
        const dt = new DataTransfer();
        for (const item of payloads) {
          const bin = atob(item.base64);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          dt.items.add(new File([bytes], item.name, { type: item.type, lastModified: Date.now() }));
        }
        for (const type of ['dragenter', 'dragover', 'drop']) {
          const evt = new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt });
          if (!evt.dataTransfer) Object.defineProperty(evt, 'dataTransfer', { value: dt });
          this.dispatchEvent(evt);
        }
        return Array.from(dt.files).map((f) => ({ name: f.name, size: f.size, type: f.type || '' }));
      }`,
      returnByValue: true,
    });
    if (dropRes?.exceptionDetails) {
      throw new Error(`DataTransfer.drop failed: ${dropRes.exceptionDetails.text || JSON.stringify(dropRes.exceptionDetails)}`);
    }
    return {
      ok: true,
      mode: 'DataTransfer.drop',
      selector: selectorOrAuto,
      target: { tagName: targetInfo.tagName, id: targetInfo.id },
      files: dropRes?.result?.value || [],
    };
  } finally {
    cdp.close();
  }
}

async function findTabs(config, keyword) {
  const query = String(keyword || '').trim().toLowerCase();
  if (!query) throw new Error('Usage: find-tab <keyword>');
  const accounts = await Promise.all(config.accounts.map(listAccount));
  const matches = [];
  for (const acc of accounts) {
    if (!acc.running) continue;
    for (const page of acc.pages) {
      if ((page.title || '').toLowerCase().includes(query) || (page.url || '').toLowerCase().includes(query)) {
        matches.push({ account: acc.account, label: acc.label, port: acc.port, index: page.index, id: page.id, title: page.title, url: page.url });
      }
    }
  }
  return { keyword, match_count: matches.length, matches };
}

async function main() {
  const rawArgs = process.argv.slice(2);
  if (rawArgs[0] === 'batch') {
    const batchScript = path.join(__dirname, 'batch_fetch.mjs');
    const res = spawnSync(process.execPath, [batchScript, ...rawArgs.slice(1)], { stdio: 'inherit' });
    process.exit(res.status ?? 1);
  }

  const { configPath, args } = extractConfigFlag(rawArgs);
  const [cmd = 'help', ...rest] = args;

  if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
    printHelp();
    return;
  }
  if (cmd === 'init') {
    console.log(JSON.stringify(initConfig({ targetPath: configPath, force: rest.includes('--force') }), null, 2));
    return;
  }

  const config = loadConfig({ configPath });

  if (cmd === 'list') {
    const target = (rest[0] || 'all').toLowerCase();
    const list = target === 'all' ? config.accounts : [resolveAccount(config, target)];
    console.log(JSON.stringify(await Promise.all(list.map(listAccount)), null, 2));
    return;
  }
  if (cmd === 'ensure') {
    if (!rest[0]) throw new Error('Usage: ensure <account> [--no-auto-perms]');
    const account = resolveAccount(config, rest[0]);
    const info = await ensureAccountRunning(account, { configuredBinary: config.chromeBinary });
    const perms = rest.includes('--no-auto-perms')
      ? { skipped: true, reason: 'cli_flag' }
      : await ensurePermissionsBaseline(account, config);
    console.log(JSON.stringify({ account: account.key, port: account.port, ...info, permissions: perms }, null, 2));
    return;
  }
  if (cmd === 'open') {
    if (!rest[0] || !rest[1]) throw new Error('Usage: open <account> <url> [--no-auto-perms]');
    const account = resolveAccount(config, rest[0]);
    await ensureAccountRunning(account, { configuredBinary: config.chromeBinary });
    if (!rest.includes('--no-auto-perms')) {
      await ensurePermissionsBaseline(account, config);
    }
    console.log(JSON.stringify(await openUrlViaCdp(account.port, rest[1]), null, 2));
    return;
  }
  if (cmd === 'eval') {
    if (!rest[0] || !rest[1] || rest.length < 3) throw new Error('Usage: eval <account> <tabIndexOrId> <jsExpression>');
    console.log(JSON.stringify(await evalOnTab(config, rest[0], rest[1], rest.slice(2).join(' ')), null, 2));
    return;
  }
  if (cmd === 'wait') {
    if (!rest[0] || !rest[1] || !rest[2]) throw new Error('Usage: wait <account> <tabIndexOrId> <cssSelector> [timeoutMs]');
    const timeoutMs = rest[3] ? Number.parseInt(rest[3], 10) || 15000 : 15000;
    const out = await waitForSelector(config, rest[0], rest[1], rest[2], timeoutMs);
    console.log(JSON.stringify(out, null, 2));
    if (!out.ok) process.exit(1);
    return;
  }
  if (cmd === 'upload') {
    if (!rest[0] || !rest[1] || !rest[2] || rest.length < 4) {
      throw new Error('Usage: upload <account> <tabIndexOrId> <selectorOrAuto> <filePath1> [filePath2 ...]');
    }
    console.log(JSON.stringify(await uploadToTab(config, rest[0], rest[1], rest[2], rest.slice(3)), null, 2));
    return;
  }
  if (cmd === 'screenshot') {
    if (!rest[0] || !rest[1] || !rest[2]) throw new Error('Usage: screenshot <account> <tabIndexOrId> <out.png> [--full-page]');
    console.log(JSON.stringify(await captureScreenshot(config, rest[0], rest[1], rest[2], rest.includes('--full-page')), null, 2));
    return;
  }
  if (cmd === 'pdf') {
    if (!rest[0] || !rest[1] || !rest[2]) throw new Error('Usage: pdf <account> <tabIndexOrId> <out.pdf>');
    console.log(JSON.stringify(await exportPdf(config, rest[0], rest[1], rest[2]), null, 2));
    return;
  }
  if (cmd === 'dialog') {
    if (!rest[0] || !rest[1] || !rest[2]) throw new Error('Usage: dialog <account> <tabIndexOrId> accept|dismiss [promptText]');
    console.log(JSON.stringify(await handleDialog(config, rest[0], rest[1], rest[2], rest.slice(3).join(' ')), null, 2));
    return;
  }
  if (cmd === 'close') {
    if (!rest[0] || !rest[1]) throw new Error('Usage: close <account> <tabIndexOrId>');
    console.log(JSON.stringify(await closeTab(config, rest[0], rest[1]), null, 2));
    return;
  }
  if (cmd === 'find-tab') {
    console.log(JSON.stringify(await findTabs(config, rest.join(' ')), null, 2));
    return;
  }

  throw new Error(`Unknown command "${cmd}". Run with --help for usage.`);
}

main().catch((err) => {
  console.error(err?.stack || String(err));
  process.exit(1);
});
