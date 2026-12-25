#!/usr/bin/env node
/**
 * chrome-fleetv2 apply_permissions.mjs
 *
 * Defaults to enabling the FULL local Chrome automation baseline
 * (Developer Mode, extension permissions, and frictionless site/download prefs).
 * Does NOT touch OS-level password/biometric locks.
 * Set "autoApplyPermissions": false in accounts.json to opt out of auto-apply.
 */
import { extractConfigFlag, loadConfig, resolveAccount } from '../lib/config.mjs';
import { applyPermissionsForAccount } from '../lib/permissions.mjs';

function printHelp() {
  console.log(`chrome-fleetv2 apply-permissions — Full Chrome automation baseline (default: ON)

By default, enables all three automation permission groups on target profile(s):
  1. Developer Mode (chrome://extensions)
  2. Extension access: fileAccess, incognitoAccess, userScriptsAccess, ON_ALL_SITES
     (plus pinning/reloading any IDs listed in config.extensions)
  3. Site & download defaults: allow multiple-downloads, clipboard, popups, sound;
     block notification prompts; disable download "Save As" dialog

Note: Does NOT alter OS-level password/biometric locks.

Usage:
  node scripts/apply_permissions.mjs [all|account] [options]

Options:
  --all                Enable all 3 groups (default when no group flag is passed)
  --dev-mode           Only enable Developer Mode
  --extensions         Only configure extension access flags
  --site-permissions   Only configure site & download defaults
  --dry-run            Print planned actions without touching Chrome
  --config <path>      Optional path to accounts.json
`);
}

async function main() {
  const { configPath, args } = extractConfigFlag(process.argv.slice(2));
  if (args.includes('--help') || args.includes('-h')) {
    printHelp();
    return;
  }

  const targetArg = args.find((a) => !a.startsWith('--')) || 'all';
  const dryRun = args.includes('--dry-run');
  const explicitGroup = args.includes('--dev-mode') || args.includes('--extensions') || args.includes('--site-permissions') || args.includes('--all');
  const allFlag = args.includes('--all') || !explicitGroup;

  const options = {
    devMode: allFlag || args.includes('--dev-mode'),
    extensions: allFlag || args.includes('--extensions'),
    sitePermissions: allFlag || args.includes('--site-permissions'),
  };

  const config = loadConfig({ configPath });
  const targets = targetArg.toLowerCase() === 'all'
    ? config.accounts
    : [resolveAccount(config, targetArg)];

  if (dryRun) {
    console.log(JSON.stringify({
      dry_run: true,
      autoApplyPermissions: config.autoApplyPermissions,
      options,
      targets: targets.map((a) => ({ key: a.key, port: a.port, profileDir: a.profileDir })),
    }, null, 2));
    return;
  }

  const results = [];
  for (const account of targets) {
    results.push(await applyPermissionsForAccount(account, config, options));
  }
  console.log(JSON.stringify(results, null, 2));
}

main().catch((err) => {
  console.error(err?.stack || String(err));
  process.exit(1);
});
