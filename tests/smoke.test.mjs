import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { loadCompletedUrls } from '../scripts/batch_fetch.mjs';
import {
  defaultProfileDirForKey,
  expandPath,
  initConfig,
  loadConfig,
  REPO_ROOT,
  resolveAccount,
  validateAndNormalizeConfig,
} from '../lib/config.mjs';
import { buildChromeLaunchArgs } from '../lib/platform.mjs';

const execFileAsync = promisify(execFile);

test('defaultProfileDirForKey returns OS-native isolated paths', () => {
  assert.match(defaultProfileDirForKey('work', 'win32'), /ChromeFleet[\\/]work$/);
  assert.match(defaultProfileDirForKey('work', 'darwin'), /Library[\\/]Application Support[\\/]ChromeFleet[\\/]work$/);
  assert.match(defaultProfileDirForKey('work', 'linux'), /chrome-fleet[\\/]work$/);
});

test('expandPath expands home cleanly', () => {
  const expanded = expandPath('~/test-profile');
  assert.ok(expanded.endsWith(path.join('test-profile')));
  assert.ok(!expanded.startsWith('~'));
});

test('validateAndNormalizeConfig handles pro doctor fields and rejects duplicates', () => {
  const cfg = validateAndNormalizeConfig({
    defaultAccount: 'research',
    accounts: [
      { key: 'Work', port: 9401, label: 'Work Account' },
      { key: 'research', port: 9402, profileDirMac: '~/custom/mac-research' },
    ],
    doctor: {
      proxyController: { url: 'http://127.0.0.1:9097/', secretEnv: 'TEST_CTRL_SECRET' },
      batchLockDirs: ['~/batch-profiles'],
    },
  }, null, 'darwin');

  assert.equal(cfg.defaultAccount, 'research');
  assert.equal(cfg.autoApplyPermissions, true);
  assert.equal(resolveAccount(cfg, 'work').port, 9401);
  assert.equal(cfg.doctor.proxyController.url, 'http://127.0.0.1:9097');
  assert.equal(cfg.doctor.proxyController.secretEnv, 'TEST_CTRL_SECRET');
  assert.equal(cfg.doctor.batchLockDirs.length, 1);

  const optedOut = validateAndNormalizeConfig({
    autoApplyPermissions: false,
    accounts: [{ key: 'safe', port: 9405 }],
  });
  assert.equal(optedOut.autoApplyPermissions, false);

  assert.throws(() => validateAndNormalizeConfig({
    accounts: [
      { key: 'a', port: 9401 },
      { key: 'b', port: 9401 },
    ],
  }), /Duplicate port/);
});

test('buildChromeLaunchArgs includes isolation and remote debugging flags', () => {
  const args = buildChromeLaunchArgs(
    { key: 'work', port: 9333, profileDir: '/tmp/work', extraArgs: ['--lang=en-US'] },
    { initialUrl: 'https://example.com', newWindow: true }
  );
  assert.ok(args.includes('--remote-debugging-port=9333'));
  assert.ok(args.includes('--user-data-dir=/tmp/work'));
  assert.ok(args.includes('--new-window'));
  assert.equal(args.at(-1), 'https://example.com');
});

test('loadCompletedUrls skips ok=true and retries failures/pending_human', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfp-resume-'));
  const jsonl = path.join(tmpDir, 'batch.jsonl');
  try {
    fs.writeFileSync(jsonl, [
      JSON.stringify({ input_url: 'https://a.example', ok: true, status: 'ok' }),
      JSON.stringify({ input_url: 'https://b.example', ok: false, status: 'pending_human' }),
      JSON.stringify({ input_url: 'https://c.example', ok: false, status: 'error' }),
      '{partial crashed line',
    ].join('\n'));
    const done = loadCompletedUrls(jsonl);
    assert.equal(done.has('https://a.example'), true);
    assert.equal(done.has('https://b.example'), false);
    assert.equal(done.has('https://c.example'), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('CLI, doctor proxyController, doctor heal, and permissions guard work end-to-end', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-fleetv2-test-'));
  const cfgPath = path.join(tmpDir, 'accounts.json');
  const batchRoot = path.join(tmpDir, 'batch-profiles');
  const staleProfile = path.join(batchRoot, 'worker1');
  fs.mkdirSync(staleProfile, { recursive: true });
  fs.writeFileSync(path.join(staleProfile, 'SingletonLock'), '');

  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/json/version') {
      res.end(JSON.stringify({ Browser: 'Chrome/136.0.0.0-mock' }));
      return;
    }
    if (req.url === '/json/list') {
      res.end(JSON.stringify([
        { id: 'tab-1', type: 'page', title: 'Example Dashboard', url: 'https://example.com/app' },
      ]));
      return;
    }
    if (req.url === '/configs') {
      res.end(JSON.stringify({ mode: 'global', tun: { enable: false } }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    assert.equal(initConfig({ targetPath: cfgPath }).created, true);
    fs.writeFileSync(cfgPath, JSON.stringify({
      defaultAccount: 'mock',
      accounts: [{ key: 'mock', label: 'Mock', port }],
      doctor: {
        proxy: null,
        proxyController: { url: `http://127.0.0.1:${port}` },
        batchLockDirs: [batchRoot],
        localServices: [{ name: 'Mock Service', host: '127.0.0.1', port }],
      },
    }));

    const loaded = loadConfig({ configPath: cfgPath });
    assert.equal(loaded.accounts.length, 1);

    const cliPath = path.join(REPO_ROOT, 'scripts', 'chrome_cdp.mjs');
    const batchPath = path.join(REPO_ROOT, 'scripts', 'batch_fetch.mjs');
    const doctorPath = path.join(REPO_ROOT, 'scripts', 'doctor.mjs');
    const permPath = path.join(REPO_ROOT, 'scripts', 'apply_permissions.mjs');

    const { stdout: listRaw } = await execFileAsync(process.execPath, [cliPath, 'list', 'all', '--config', cfgPath]);
    assert.equal(JSON.parse(listRaw)[0].pages[0].title, 'Example Dashboard');

    const { stdout: statusRaw } = await execFileAsync(process.execPath, [doctorPath, 'status', '--config', cfgPath]);
    const status = JSON.parse(statusRaw);
    assert.equal(status.proxy.controller.mode, 'global');
    assert.equal(status.proxy.controller.domestic_safe, false);
    assert.equal(status.stale_batch_locks.length, 1);

    const { stdout: dryRaw } = await execFileAsync(process.execPath, [doctorPath, 'heal', '--dry-run', '--config', cfgPath]);
    assert.equal(JSON.parse(dryRaw).removed_locks.length, 0);
    assert.equal(fs.existsSync(path.join(staleProfile, 'SingletonLock')), true);

    const { stdout: healRaw } = await execFileAsync(process.execPath, [doctorPath, 'heal', '--config', cfgPath]);
    assert.equal(JSON.parse(healRaw).removed_locks.length, 1);
    assert.equal(fs.existsSync(path.join(staleProfile, 'SingletonLock')), false);

    const { stdout: batchHelp } = await execFileAsync(process.execPath, [batchPath, '--help']);
    assert.match(batchHelp, /pending_human/);

    const { stdout: dryPermRaw } = await execFileAsync(process.execPath, [permPath, 'all', '--dry-run', '--config', cfgPath]);
    const dryPerm = JSON.parse(dryPermRaw);
    assert.equal(dryPerm.dry_run, true);
    assert.deepEqual(dryPerm.options, { devMode: true, extensions: true, sitePermissions: true });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
