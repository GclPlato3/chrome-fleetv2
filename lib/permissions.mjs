import fs from 'node:fs';
import path from 'node:path';
import { openCdpSession } from './cdp.mjs';
import { ensureAccountRunning, fetchJson, sleep } from './platform.mjs';

export const PERMS_BASELINE_VERSION = 1;
export const PERMS_STAMP_FILE = '.chrome-fleet-perms.json';

export function getStampPath(account) {
  return path.join(account.profileDir, PERMS_STAMP_FILE);
}

export function isBaselineApplied(account) {
  try {
    const p = getStampPath(account);
    if (!fs.existsSync(p)) return false;
    const data = JSON.parse(fs.readFileSync(p, 'utf8'));
    return data?.version === PERMS_BASELINE_VERSION;
  } catch {
    return false;
  }
}

function writeStamp(account, options) {
  try {
    fs.mkdirSync(account.profileDir, { recursive: true });
    fs.writeFileSync(
      getStampPath(account),
      JSON.stringify({
        version: PERMS_BASELINE_VERSION,
        appliedAt: new Date().toISOString(),
        options,
      }, null, 2),
      'utf8'
    );
  } catch {
    // Non-fatal: permission state is already persisted inside Chrome.
  }
}

async function openBlankTab(port) {
  const endpoint = `http://127.0.0.1:${port}/json/new?about:blank`;
  try {
    return await fetchJson(endpoint, { method: 'PUT' }, 5000);
  } catch {
    return await fetchJson(endpoint, { method: 'GET' }, 5000);
  }
}

async function closeTab(port, tabId) {
  try {
    await fetch(`http://127.0.0.1:${port}/json/close/${encodeURIComponent(tabId)}`, {
      signal: AbortSignal.timeout(3000),
    });
  } catch {
    // ignore if already closed
  }
}

async function evalValue(cdp, expression) {
  const res = await cdp.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  }, 20000);
  if (res?.exceptionDetails) {
    const detail = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'JS exception';
    throw new Error(detail);
  }
  return res?.result?.value;
}

async function waitUntilReady(cdp, checkExpression, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const ok = await evalValue(cdp, checkExpression);
      if (ok) return;
    } catch {
      // retry while frame navigates
    }
    await sleep(250);
  }
  throw new Error(`Timed out waiting for readiness: ${checkExpression}`);
}

async function configureExtensionsOnPage(cdp, accountKey, config, options) {
  const pinIdsJson = JSON.stringify(config.extensions?.pinOnNonDefault || []);
  const reloadIdsJson = JSON.stringify(config.extensions?.reloadIds || []);
  const isNonDefault = accountKey !== config.defaultAccount;

  return await evalValue(cdp, `(async () => {
    const pinIds = new Set(${pinIdsJson});
    const reloadIds = new Set(${reloadIdsJson});
    const isNonDefault = ${JSON.stringify(isNonDefault)};
    const doDevMode = ${JSON.stringify(options.devMode)};
    const doExts = ${JSON.stringify(options.extensions)};
    const warnings = [];

    if (typeof chrome === 'undefined' || !chrome.developerPrivate) {
      throw new Error('chrome.developerPrivate is unavailable on this page');
    }

    if (doDevMode) {
      await chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true });
    }

    const reloaded = [];
    if (doExts) {
      const exts = await chrome.developerPrivate.getExtensionsInfo();
      for (const ext of exts) {
        if (ext.state !== 'ENABLED' || ext.location === 'COMPONENT') continue;

        const patches = [];
        if (ext.fileAccess && !ext.fileAccess.isActive) {
          patches.push(['fileAccess', { extensionId: ext.id, fileAccess: true }]);
        }
        if (ext.incognitoAccess && !ext.incognitoAccess.isActive) {
          patches.push(['incognitoAccess', { extensionId: ext.id, incognitoAccess: true }]);
        }
        if (ext.userScriptsAccess && !ext.userScriptsAccess.isActive) {
          patches.push(['userScriptsAccess', { extensionId: ext.id, userScriptsAccess: true }]);
        }
        if (
          ext.permissions?.runtimeHostPermissions?.hasAllHosts &&
          ext.permissions.runtimeHostPermissions.hostAccess !== 'ON_ALL_SITES'
        ) {
          patches.push(['hostAccess', { extensionId: ext.id, hostAccess: 'ON_ALL_SITES' }]);
        }
        if (isNonDefault && ext.pinnedToToolbar === false && pinIds.has(ext.id)) {
          patches.push(['pinnedToToolbar', { extensionId: ext.id, pinnedToToolbar: true }]);
        }

        for (const [label, payload] of patches) {
          try {
            await chrome.developerPrivate.updateExtensionConfiguration(payload);
          } catch (err) {
            warnings.push(ext.id + '.' + label + ': ' + (err?.message || String(err)));
          }
        }

        if (reloadIds.has(ext.id)) {
          try {
            await chrome.developerPrivate.reload(ext.id, { failQuietly: true });
            reloaded.push(ext.id);
          } catch (err) {
            warnings.push(ext.id + '.reload: ' + (err?.message || String(err)));
          }
        }
      }
    }

    const afterProf = await chrome.developerPrivate.getProfileConfiguration();
    const afterExts = await chrome.developerPrivate.getExtensionsInfo();
    return {
      inDeveloperMode: Boolean(afterProf?.inDeveloperMode),
      reloaded,
      warnings,
      extensions: afterExts
        .filter((e) => e.state === 'ENABLED' && e.location !== 'COMPONENT')
        .map((e) => ({
          id: e.id,
          name: e.name,
          fileAccess: e.fileAccess?.isActive ?? null,
          incognitoAccess: e.incognitoAccess?.isActive ?? null,
          userScriptsAccess: e.userScriptsAccess?.isActive ?? null,
          hostAccess: e.permissions?.runtimeHostPermissions?.hostAccess ?? null,
          pinned: e.pinnedToToolbar ?? null,
        })),
    };
  })()`);
}

async function configureSettingsOnPage(cdp) {
  return await evalValue(cdp, `(async () => {
    if (typeof chrome === 'undefined' || !chrome.settingsPrivate) {
      throw new Error('chrome.settingsPrivate is unavailable on this page');
    }
    const lazy = await import('chrome://settings/lazy_load.js');
    const siteProxy =
      lazy?.SiteSettingsPrefsBrowserProxyImpl?.getInstance?.() ||
      lazy?.SiteSettingsBrowserProxyImpl?.getInstance?.();
    if (!siteProxy || typeof siteProxy.setDefaultValueForContentType !== 'function') {
      throw new Error('SiteSettingsBrowserProxyImpl.setDefaultValueForContentType is unavailable');
    }

    const desiredContent = [
      ['multiple-automatic-downloads', 'allow'],
      ['clipboard', 'allow'],
      ['popups', 'allow'],
      ['notifications', 'block'],
      ['sound', 'allow'],
    ];

    const applied = {};
    for (const [ct, setting] of desiredContent) {
      try {
        siteProxy.setDefaultValueForContentType(ct, setting);
        const cur = await siteProxy.getDefaultValueForContentType(ct);
        applied[ct] = cur?.setting ?? cur;
      } catch (err) {
        applied[ct] = { error: err?.message || String(err) };
      }
    }

    const all = await chrome.settingsPrivate.getAllPrefs();
    const map = new Map(all.map((p) => [p.key, p]));
    const desiredPrefs = [
      ['download.prompt_for_download', false],
      ['generated.notification', 2],
    ];
    for (const [k, v] of desiredPrefs) {
      if (map.has(k)) {
        const ok = await chrome.settingsPrivate.setPref(k, v);
        const check = await chrome.settingsPrivate.getPref(k);
        applied[k] = { setOk: ok, value: check?.value };
      } else {
        applied[k] = 'KEY_NOT_IN_SETTINGS_PRIVATE';
      }
    }
    return applied;
  })()`);
}

export async function applyPermissionsForAccount(
  account,
  config,
  options = { devMode: true, extensions: true, sitePermissions: true }
) {
  await ensureAccountRunning(account, { configuredBinary: config.chromeBinary });
  const tempTab = await openBlankTab(account.port);
  if (!tempTab?.id || !tempTab?.webSocketDebuggerUrl) {
    throw new Error(`Failed to open temporary tab on ${account.key}:${account.port}`);
  }

  let cdp = null;
  try {
    cdp = await openCdpSession(tempTab.webSocketDebuggerUrl, 8000);
    await cdp.send('Page.enable');

    let extResult = null;
    if (options.devMode || options.extensions) {
      await cdp.send('Page.navigate', { url: 'chrome://extensions/' });
      await waitUntilReady(
        cdp,
        "typeof chrome !== 'undefined' && Boolean(chrome.developerPrivate?.updateProfileConfiguration) && Boolean(chrome.developerPrivate?.getExtensionsInfo)"
      );
      extResult = await configureExtensionsOnPage(cdp, account.key, config, options);
    }

    let settingsResult = null;
    if (options.sitePermissions) {
      await cdp.send('Page.navigate', { url: 'chrome://settings/content' });
      await waitUntilReady(
        cdp,
        "typeof chrome !== 'undefined' && Boolean(chrome.settingsPrivate?.getAllPrefs) && Boolean(chrome.settingsPrivate?.setPref)"
      );
      settingsResult = await configureSettingsOnPage(cdp);
    }

    writeStamp(account, options);

    return {
      account: account.key,
      label: account.label,
      port: account.port,
      ok: true,
      ...(extResult ? { extensions: extResult } : {}),
      ...(settingsResult ? { settings: settingsResult } : {}),
    };
  } finally {
    if (cdp) {
      try { cdp.close(); } catch {}
    }
    await closeTab(account.port, tempTab.id);
  }
}

/**
 * Automatically applies the full Chrome automation baseline once per profile
 * when config.autoApplyPermissions is true (the default in chrome-fleetv2).
 * Errors are logged to stderr and never block the caller (nor corrupt MCP stdio).
 */
export async function ensurePermissionsBaseline(account, config, { force = false } = {}) {
  if (!config?.autoApplyPermissions && !force) return { skipped: true, reason: 'disabled_in_config' };
  if (!force && isBaselineApplied(account)) return { skipped: true, reason: 'already_applied' };
  try {
    const res = await applyPermissionsForAccount(account, config, {
      devMode: true,
      extensions: true,
      sitePermissions: true,
    });
    return { skipped: false, ...res };
  } catch (err) {
    process.stderr.write(`[chrome-fleetv2:permissions:${account.key}] Warning: auto-apply failed: ${err?.message || err}\n`);
    return { skipped: false, ok: false, error: err?.message || String(err) };
  }
}
