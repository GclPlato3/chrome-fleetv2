#!/usr/bin/env node
/**
 * chrome-fleetv2 batch_fetch.mjs
 *
 * Zero-dependency unattended CDP batch fetch, passive XHR/fetch capture,
 * dialog auto-handling, crash-safe JSONL checkpointing (--resume), and
 * human-in-the-loop escalation (pending_human dead-letter queue).
 *
 * Note: This tool does NOT bypass CAPTCHAs or anti-bot challenges. When a
 * verification gate is detected, the item is cleanly flagged as
 * status="pending_human" (and recorded to the human TODO JSONL) so the rest
 * of the batch keeps running without hanging.
 */
import fs from 'node:fs';
import path from 'node:path';
import { openCdpSession } from '../lib/cdp.mjs';
import { extractConfigFlag, loadConfig, resolveAccount } from '../lib/config.mjs';
import { ensurePermissionsBaseline } from '../lib/permissions.mjs';
import { ensureAccountRunning, fetchJson, isEndpointAlive, sleep } from '../lib/platform.mjs';

const STATIC_URL_PATTERNS = [
  '*.png', '*.jpg', '*.jpeg', '*.gif', '*.webp', '*.avif', '*.svg', '*.ico', '*.bmp',
  '*.mp4', '*.webm', '*.mp3', '*.ogg', '*.wav', '*.woff', '*.woff2', '*.ttf', '*.otf',
];
const CSS_URL_PATTERNS = ['*.css'];

const GATE_DETECT_JS = `(() => {
  const title = (document.title || '').toLowerCase();
  const body = (document.body?.innerText || '').slice(0, 1200).toLowerCase();
  const checks = [
    ['cloudflare_turnstile', () => Boolean(document.querySelector('iframe[src*="challenges.cloudflare.com"], input[name="cf-turnstile-response"]'))],
    ['cf_challenge_page', () => title.includes('just a moment') || title.includes('attention required') || body.includes('checking your browser before accessing')],
    ['recaptcha', () => Boolean(document.querySelector('iframe[src*="recaptcha/api2"], iframe[src*="recaptcha/enterprise"], .g-recaptcha'))],
    ['hcaptcha', () => Boolean(document.querySelector('iframe[src*="hcaptcha.com"], .h-captcha'))],
    ['geetest', () => Boolean(document.querySelector('.geetest_holder, .geetest_captcha'))],
  ];
  for (const [name, fn] of checks) {
    try { if (fn()) return name; } catch {}
  }
  return null;
})()`;

function printHelp() {
  console.log(`chrome-fleetv2 batch — Unattended CDP batch fetch & passive XHR capture

Usage:
  node scripts/batch_fetch.mjs [options]

Target options:
  --account <key>          Configured profile key (default: config.defaultAccount)
  --port <port>            Attach directly to an already-running CDP port
  --config <path>          Optional path to accounts.json
  --url <url>              Target URL (repeatable)
  --url-file <file>        File with one URL per line (# comments ignored)

Execution & resilience:
  --concurrency <n>        Max concurrent tabs (default: 2)
  --wait <ms>              Extra settle wait after load (default: 600)
  --timeout <ms>           Per-URL navigation timeout (default: 25000)
  --retries <n>            Retries on transient failure (default: 1, max: 2)
  --jsonl-out <file>       Append per-URL result JSONL immediately (crash-safe)
  --human-queue <file>     Separate JSONL for pending_human items
  --resume                 Skip URLs already recorded ok=true in --jsonl-out
  --on-gate continue|stop  When a CAPTCHA/verification gate is hit (default: continue)
  --dialog accept|dismiss  Auto-handle alert/confirm/prompt/beforeunload
  --dialog-text <text>     Optional prompt reply text for --dialog accept
  --keep-tabs              Keep opened tabs alive after finishing
  --no-auto-perms          Skip automatic full permission baseline on first boot

Capture & filtering:
  --capture <substr>       Capture XHR/fetch responses whose URL includes substr (repeatable)
  --capture-regex <re>     Capture responses matching regex
  --capture-method <verb>  Filter captured method (e.g. GET, POST)
  --capture-all            Capture all XHR/Fetch responses
  --save-capture <dir>     Write every captured packet JSON + index.jsonl
  --max-capture <n>        Max captured packets embedded in stdout summary (default: 20)
  --header "Name: Value"   Extra HTTP request header (repeatable)
  --block <pattern>        URL block pattern (repeatable)
  --block-static           Block images, media, and fonts
  --block-css              Block stylesheets
  --console                Capture console.* calls and uncaught exceptions
  --download-dir <dir>     Allow downloads directly into dir (no Save-As dialog)

Extraction:
  --selector <css>         Extract innerText of matching element
  --wait-selector <css>    Wait until selector appears before extracting
  --js <expr>              Evaluate JS expression and store return value
  --screenshot-dir <dir>   Save a PNG screenshot per URL
  --quiet                  Suppress progress logs on stderr

Exit codes:
  0  all URLs succeeded
  1  fatal configuration/runtime error
  2  human gate encountered with --on-gate stop
  3  partial failures or pending_human items present
`);
}

function parseArgs(argv) {
  const opts = {
    account: null,
    port: null,
    urls: [],
    urlFile: null,
    concurrency: 2,
    waitMs: 600,
    timeoutMs: 25000,
    retries: 1,
    jsonlOut: null,
    humanQueue: null,
    resume: false,
    onGate: 'continue',
    dialog: null,
    dialogText: '',
    keepTabs: false,
    noAutoPerms: false,
    captureSubstrs: [],
    captureRegex: null,
    captureMethod: null,
    captureAll: false,
    saveCaptureDir: null,
    maxCapture: 20,
    headers: {},
    blockPatterns: [],
    blockStatic: false,
    blockCss: false,
    captureConsole: false,
    downloadDir: null,
    selector: null,
    waitSelector: null,
    jsExpr: null,
    screenshotDir: null,
    quiet: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${a}`);
      return argv[++i];
    };
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--account') opts.account = next();
    else if (a === '--port') opts.port = Number.parseInt(next(), 10);
    else if (a === '--url') opts.urls.push(next());
    else if (a === '--url-file') opts.urlFile = next();
    else if (a === '--concurrency') opts.concurrency = Math.max(1, Number.parseInt(next(), 10) || 1);
    else if (a === '--wait') opts.waitMs = Math.max(0, Number.parseInt(next(), 10) || 0);
    else if (a === '--timeout') opts.timeoutMs = Math.max(2000, Number.parseInt(next(), 10) || 25000);
    else if (a === '--retries') opts.retries = Math.min(2, Math.max(0, Number.parseInt(next(), 10) || 0));
    else if (a === '--jsonl-out') opts.jsonlOut = path.resolve(next());
    else if (a === '--human-queue') opts.humanQueue = path.resolve(next());
    else if (a === '--resume') opts.resume = true;
    else if (a === '--on-gate') opts.onGate = next().toLowerCase() === 'stop' ? 'stop' : 'continue';
    else if (a === '--dialog') {
      const mode = next().toLowerCase();
      opts.dialog = mode === 'dismiss' ? 'dismiss' : 'accept';
    } else if (a === '--dialog-text') opts.dialogText = next();
    else if (a === '--keep-tabs') opts.keepTabs = true;
    else if (a === '--no-auto-perms') opts.noAutoPerms = true;
    else if (a === '--capture') opts.captureSubstrs.push(next());
    else if (a === '--capture-regex') opts.captureRegex = new RegExp(next());
    else if (a === '--capture-method') opts.captureMethod = next().toUpperCase();
    else if (a === '--capture-all') opts.captureAll = true;
    else if (a === '--save-capture') opts.saveCaptureDir = path.resolve(next());
    else if (a === '--max-capture') opts.maxCapture = Math.max(0, Number.parseInt(next(), 10) || 20);
    else if (a === '--header') {
      const raw = next();
      const idx = raw.indexOf(':');
      if (idx > 0) opts.headers[raw.slice(0, idx).trim()] = raw.slice(idx + 1).trim();
    } else if (a === '--block') opts.blockPatterns.push(next());
    else if (a === '--block-static') opts.blockStatic = true;
    else if (a === '--block-css') opts.blockCss = true;
    else if (a === '--console') opts.captureConsole = true;
    else if (a === '--download-dir') opts.downloadDir = path.resolve(next());
    else if (a === '--selector') opts.selector = next();
    else if (a === '--wait-selector') opts.waitSelector = next();
    else if (a === '--js') opts.jsExpr = next();
    else if (a === '--screenshot-dir') opts.screenshotDir = path.resolve(next());
    else if (a === '--quiet') opts.quiet = true;
    else if (!a.startsWith('--')) opts.urls.push(a);
    else throw new Error(`Unknown option: ${a}`);
  }
  return opts;
}

function safeSlug(text) {
  return String(text || 'item')
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64) || 'item';
}

function appendJsonl(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const fd = fs.openSync(filePath, 'a');
  try {
    fs.writeSync(fd, `${JSON.stringify(obj)}\n`, null, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function loadCompletedUrls(jsonlPath) {
  const done = new Set();
  if (!jsonlPath || !fs.existsSync(jsonlPath)) return done;
  for (const line of fs.readFileSync(jsonlPath, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line);
      if (rec?.ok === true) {
        const key = rec.input_url || rec.url;
        if (key) done.add(key);
      }
    } catch {
      // Ignore partial trailing line after hard crash.
    }
  }
  return done;
}

function readUrls(opts) {
  const all = [...opts.urls];
  if (opts.urlFile) {
    const raw = fs.readFileSync(path.resolve(opts.urlFile), 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const t = line.trim();
      if (t && !t.startsWith('#')) all.push(t);
    }
  }
  return all;
}

function shouldCaptureResponse(meta, opts) {
  const wantAny = opts.captureAll || opts.captureSubstrs.length > 0 || opts.captureRegex;
  if (!wantAny) return false;
  if (opts.captureMethod && String(meta.method || '').toUpperCase() !== opts.captureMethod) {
    return false;
  }
  if (opts.captureAll) return true;
  if (opts.captureSubstrs.some((s) => meta.url.includes(s))) return true;
  if (opts.captureRegex && opts.captureRegex.test(meta.url)) return true;
  return false;
}

async function openBlankTarget(port) {
  const endpoint = `http://127.0.0.1:${port}/json/new?about:blank`;
  try {
    return await fetchJson(endpoint, { method: 'PUT' }, 4000);
  } catch {
    return await fetchJson(endpoint, { method: 'GET' }, 4000);
  }
}

async function closeTarget(port, id) {
  try {
    await fetch(`http://127.0.0.1:${port}/json/close/${encodeURIComponent(id)}`, {
      signal: AbortSignal.timeout(2500),
    });
  } catch {
    // ignore if already gone
  }
}

async function fetchSingle(port, inputUrl, seq, opts) {
  const startedAt = new Date().toISOString();
  const tab = await openBlankTarget(port);
  if (!tab?.id || !tab?.webSocketDebuggerUrl) {
    throw new Error(`Failed to open tab on 127.0.0.1:${port}`);
  }

  let cdp = null;
  const dialogs = [];
  const consoleEvents = [];
  const requestMeta = new Map();
  const pendingCaptures = [];
  const captured = [];

  try {
    cdp = await openCdpSession(tab.webSocketDebuggerUrl, 6000);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');

    if (Object.keys(opts.headers).length > 0) {
      await cdp.send('Network.setExtraHTTPHeaders', { headers: opts.headers });
    }

    const blocked = [
      ...(opts.blockStatic ? STATIC_URL_PATTERNS : []),
      ...(opts.blockCss ? CSS_URL_PATTERNS : []),
      ...opts.blockPatterns,
    ];
    if (blocked.length > 0) {
      await cdp.send('Network.setBlockedURLs', { urls: blocked });
    }

    if (opts.downloadDir) {
      fs.mkdirSync(opts.downloadDir, { recursive: true });
      await cdp.send('Page.setDownloadBehavior', {
        behavior: 'allow',
        downloadPath: opts.downloadDir,
      }).catch(() => {});
    }

    if (opts.dialog) {
      cdp.on('Page.javascriptDialogOpening', (params) => {
        dialogs.push({ type: params.type, message: String(params.message || '').slice(0, 200) });
        const payload = { accept: opts.dialog === 'accept' };
        if (opts.dialog === 'accept' && params.type === 'prompt' && opts.dialogText) {
          payload.promptText = opts.dialogText;
        }
        cdp.send('Page.handleJavaScriptDialog', payload).catch(() => {});
      });
    }

    if (opts.captureConsole) {
      cdp.on('Runtime.consoleAPICalled', (params) => {
        const text = (params.args || []).map((a) => a.value ?? a.description ?? a.type).join(' ');
        consoleEvents.push({ kind: 'console', type: params.type, text: String(text).slice(0, 400) });
      });
      cdp.on('Runtime.exceptionThrown', (params) => {
        const msg = params.exceptionDetails?.exception?.description || params.exceptionDetails?.text || 'exception';
        consoleEvents.push({ kind: 'exception', text: String(msg).slice(0, 400) });
      });
    }

    const captureEnabled = opts.captureAll || opts.captureSubstrs.length > 0 || opts.captureRegex;
    if (captureEnabled) {
      cdp.on('Network.requestWillBeSent', (params) => {
        requestMeta.set(params.requestId, {
          url: params.request?.url || '',
          method: params.request?.method || '',
          resourceType: params.type || '',
        });
      });
      cdp.on('Network.responseReceived', (params) => {
        const meta = requestMeta.get(params.requestId) || {
          url: params.response?.url || '',
          method: 'GET',
          resourceType: params.type || '',
        };
        const info = {
          requestId: params.requestId,
          url: params.response?.url || meta.url,
          method: meta.method,
          resourceType: params.type || meta.resourceType,
          status: params.response?.status ?? null,
          mimeType: params.response?.mimeType || '',
        };
        if (!shouldCaptureResponse(info, opts)) return;
        pendingCaptures.push((async () => {
          let body = null;
          let responseJson = null;
          try {
            const b = await cdp.send('Network.getResponseBody', { requestId: params.requestId }, 5000);
            body = b?.base64Encoded ? null : (b?.body ?? null);
            if (body && /json/i.test(info.mimeType || '')) {
              try { responseJson = JSON.parse(body); } catch {}
            }
          } catch {
            // Body may be evicted for redirects/streams.
          }
          const packet = {
            ...info,
            ...(responseJson !== null ? { response_json: responseJson } : { body_preview: body ? body.slice(0, 1200) : null }),
          };
          captured.push(packet);
          if (opts.saveCaptureDir) {
            fs.mkdirSync(opts.saveCaptureDir, { recursive: true });
            let host = 'host';
            try { host = new URL(info.url).hostname; } catch {}
            const fname = `${seq}_${captured.length}_${safeSlug(host)}.json`;
            fs.writeFileSync(path.join(opts.saveCaptureDir, fname), JSON.stringify(packet, null, 2), 'utf8');
            appendJsonl(path.join(opts.saveCaptureDir, 'index.jsonl'), {
              seq,
              file: fname,
              url: info.url,
              method: info.method,
              status: info.status,
              mimeType: info.mimeType,
            });
          }
        })());
      });
    }

    let loadResolve;
    const loadPromise = new Promise((resolve) => { loadResolve = resolve; });
    cdp.on('Page.loadEventFired', () => loadResolve(true));

    const nav = await cdp.send('Page.navigate', { url: inputUrl }, opts.timeoutMs);
    if (nav?.errorText) {
      throw new Error(`Navigation error: ${nav.errorText}`);
    }

    await Promise.race([loadPromise, sleep(opts.timeoutMs)]);
    if (opts.waitMs > 0) await sleep(opts.waitMs);

    if (opts.waitSelector) {
      const deadline = Date.now() + opts.timeoutMs;
      const selJson = JSON.stringify(opts.waitSelector);
      while (Date.now() < deadline) {
        const found = await cdp.send('Runtime.evaluate', {
          expression: `Boolean(document.querySelector(${selJson}))`,
          returnByValue: true,
        });
        if (found?.result?.value) break;
        await sleep(250);
      }
    }

    if (pendingCaptures.length > 0) {
      await Promise.allSettled(pendingCaptures);
    }

    const pageInfoRes = await cdp.send('Runtime.evaluate', {
      expression: `({ url: location.href, title: document.title || '', gate: ${GATE_DETECT_JS} })`,
      returnByValue: true,
    });
    const pageInfo = pageInfoRes?.result?.value || { url: inputUrl, title: '', gate: null };

    if (pageInfo.gate) {
      return {
        ok: false,
        status: 'pending_human',
        gate: pageInfo.gate,
        input_url: inputUrl,
        url: pageInfo.url,
        title: pageInfo.title,
        port,
        started_at: startedAt,
        finished_at: new Date().toISOString(),
        dialogs,
      };
    }

    let extractedText = null;
    if (opts.selector) {
      const selJson = JSON.stringify(opts.selector);
      const ex = await cdp.send('Runtime.evaluate', {
        expression: `document.querySelector(${selJson})?.innerText ?? null`,
        returnByValue: true,
      });
      extractedText = ex?.result?.value ?? null;
    }

    let jsResult = null;
    if (opts.jsExpr) {
      const ev = await cdp.send('Runtime.evaluate', {
        expression: opts.jsExpr,
        awaitPromise: true,
        returnByValue: true,
      });
      if (ev?.exceptionDetails) {
        throw new Error(`JS eval error: ${ev.exceptionDetails.text || 'exception'}`);
      }
      jsResult = ev?.result?.value ?? null;
    }

    let screenshotFile = null;
    if (opts.screenshotDir) {
      fs.mkdirSync(opts.screenshotDir, { recursive: true });
      const shot = await cdp.send('Page.captureScreenshot', { format: 'png' }, 15000);
      if (shot?.data) {
        let host = 'page';
        try { host = new URL(pageInfo.url).hostname; } catch {}
        screenshotFile = path.join(opts.screenshotDir, `${seq}_${safeSlug(host)}.png`);
        fs.writeFileSync(screenshotFile, Buffer.from(shot.data, 'base64'));
      }
    }

    return {
      ok: true,
      status: 'ok',
      input_url: inputUrl,
      url: pageInfo.url,
      title: pageInfo.title,
      started_at: startedAt,
      finished_at: new Date().toISOString(),
      ...(opts.selector ? { selector_text: extractedText } : {}),
      ...(opts.jsExpr ? { js_result: jsResult } : {}),
      ...(captureEnabled ? { capture_count: captured.length, captures: captured.slice(0, opts.maxCapture) } : {}),
      ...(opts.captureConsole ? { console: consoleEvents } : {}),
      ...(dialogs.length > 0 ? { dialogs } : {}),
      ...(screenshotFile ? { screenshot: screenshotFile } : {}),
    };
  } finally {
    if (cdp) cdp.close();
    if (!opts.keepTabs) {
      await closeTarget(port, tab.id);
    }
  }
}

async function runWithRetries(port, inputUrl, seq, opts) {
  let lastErr = null;
  for (let attempt = 0; attempt <= opts.retries; attempt++) {
    try {
      const res = await fetchSingle(port, inputUrl, seq, opts);
      return { ...res, attempts: attempt + 1 };
    } catch (err) {
      lastErr = err;
      if (attempt < opts.retries) {
        await sleep(500 * (attempt + 1));
      }
    }
  }
  return {
    ok: false,
    status: 'error',
    input_url: inputUrl,
    error: lastErr?.message || String(lastErr),
    attempts: opts.retries + 1,
    finished_at: new Date().toISOString(),
  };
}

async function main() {
  const { configPath, args } = extractConfigFlag(process.argv.slice(2));
  const opts = parseArgs(args);
  if (opts.help) {
    printHelp();
    return;
  }

  const allUrls = readUrls(opts);
  if (allUrls.length === 0) {
    throw new Error('Provide at least one --url <url> or --url-file <file>. Run with --help for usage.');
  }

  let port = opts.port;
  let accountLabel = port ? `port-${port}` : null;
  if (!port) {
    const config = loadConfig({ configPath });
    const account = resolveAccount(config, opts.account || config.defaultAccount);
    port = account.port;
    accountLabel = account.key;
    await ensureAccountRunning(account, { configuredBinary: config.chromeBinary });
    if (!opts.noAutoPerms) {
      await ensurePermissionsBaseline(account, config);
    }
  } else {
    const alive = await isEndpointAlive(port);
    if (!alive) {
      throw new Error(`No CDP endpoint listening on 127.0.0.1:${port}`);
    }
  }

  const completed = opts.resume && opts.jsonlOut ? loadCompletedUrls(opts.jsonlOut) : new Set();
  const queue = allUrls
    .map((url, idx) => ({ url, seq: idx + 1 }))
    .filter((item) => !completed.has(item.url));

  const humanQueuePath = opts.humanQueue
    || (opts.jsonlOut ? `${opts.jsonlOut}.pending_human.jsonl` : null);

  if (!opts.quiet) {
    process.stderr.write(`[batch_fetch] target=${accountLabel} (${port}) total=${allUrls.length} skipped=${allUrls.length - queue.length} pending=${queue.length} concurrency=${opts.concurrency}\n`);
  }

  if (queue.length === 0) {
    console.log(JSON.stringify({ ok: true, resumed: true, skipped_completed: completed.size, results: [] }, null, 2));
    return;
  }

  const results = [];
  let stopNow = false;
  let gateTriggered = false;
  let cursor = 0;

  const worker = async () => {
    while (!stopNow) {
      const idx = cursor++;
      if (idx >= queue.length) break;
      const item = queue[idx];
      const rec = await runWithRetries(port, item.url, item.seq, opts);
      rec.account = accountLabel;
      results.push(rec);

      if (opts.jsonlOut) appendJsonl(opts.jsonlOut, rec);
      if (rec.status === 'pending_human') {
        gateTriggered = true;
        if (humanQueuePath) appendJsonl(humanQueuePath, rec);
        if (opts.onGate === 'stop') stopNow = true;
      }
      if (!opts.quiet) {
        process.stderr.write(`[batch_fetch] [${item.seq}/${allUrls.length}] ${rec.status} ${item.url}\n`);
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(opts.concurrency, queue.length) }, () => worker())
  );

  const okCount = results.filter((r) => r.ok).length;
  const humanCount = results.filter((r) => r.status === 'pending_human').length;
  const errCount = results.filter((r) => r.status === 'error').length;

  console.log(JSON.stringify({
    ok: errCount === 0 && humanCount === 0,
    account: accountLabel,
    port,
    total: allUrls.length,
    skipped_completed: completed.size,
    ok_count: okCount,
    pending_human_count: humanCount,
    error_count: errCount,
    ...(humanCount > 0 && humanQueuePath ? { human_queue_file: humanQueuePath } : {}),
    results,
  }, null, 2));

  if (gateTriggered && opts.onGate === 'stop') process.exit(2);
  if (errCount > 0 || humanCount > 0) process.exit(3);
}

// Run CLI only when executed directly (so unit tests can import loadCompletedUrls safely).
const isDirectRun = process.argv[1] && path.basename(process.argv[1]) === 'batch_fetch.mjs';
if (isDirectRun) {
  main().catch((err) => {
    console.error(err?.stack || String(err));
    process.exit(1);
  });
}
