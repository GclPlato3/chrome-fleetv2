import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const REPO_ROOT = path.resolve(__dirname, '..');
export const EXAMPLE_CONFIG_PATH = path.join(REPO_ROOT, 'config', 'accounts.example.json');

export function getHomeDir() {
  return process.env.USERPROFILE || process.env.HOME || os.homedir();
}

export function getConfigDir() {
  return path.join(getHomeDir(), '.config', 'chrome-fleet');
}

export function getDefaultConfigPath() {
  return path.join(getConfigDir(), 'accounts.json');
}

export function getLastAccountStatePath() {
  return path.join(getConfigDir(), 'last-account.json');
}

export function expandPath(rawPath) {
  if (!rawPath || typeof rawPath !== 'string') return '';
  const home = getHomeDir();
  const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  let expanded = rawPath.trim();

  if (expanded === '~') {
    expanded = home;
  } else if (expanded.startsWith('~/') || expanded.startsWith('~\\')) {
    expanded = path.join(home, expanded.slice(2));
  }

  expanded = expanded.replace(/%([^%]+)%/g, (full, name) => {
    if (name.toUpperCase() === 'LOCALAPPDATA') return localAppData;
    if (name.toUpperCase() === 'USERPROFILE') return home;
    return process.env[name] ?? full;
  });

  expanded = expanded.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (full, braced, bare) => {
    const key = braced || bare;
    if (key === 'HOME') return home;
    if (key === 'LOCALAPPDATA') return localAppData;
    return process.env[key] ?? full;
  });

  return path.normalize(expanded);
}

export function defaultProfileDirForKey(key, platform = process.platform) {
  const home = getHomeDir();
  if (platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    return path.join(localAppData, 'ChromeFleet', key);
  }
  if (platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'ChromeFleet', key);
  }
  const xdgData = process.env.XDG_DATA_HOME || path.join(home, '.local', 'share');
  return path.join(xdgData, 'chrome-fleet', key);
}

function resolveProfileDir(account, platform = process.platform) {
  const platformOverride =
    platform === 'win32'
      ? account.profileDirWin
      : platform === 'darwin'
        ? account.profileDirMac
        : account.profileDirLinux;

  const raw = platformOverride || account.profileDir;
  if (raw && typeof raw === 'string' && raw.trim()) {
    return expandPath(raw);
  }
  return defaultProfileDirForKey(account.key, platform);
}

export function resolveConfigPath(explicitPath = null) {
  if (explicitPath && explicitPath.trim()) {
    const resolved = path.resolve(expandPath(explicitPath));
    if (!fs.existsSync(resolved)) {
      throw new Error(`Config file not found: ${resolved}`);
    }
    return resolved;
  }

  const candidates = [];
  if (process.env.CHROME_FLEET_CONFIG) {
    candidates.push(path.resolve(expandPath(process.env.CHROME_FLEET_CONFIG)));
  }
  candidates.push(
    path.join(process.cwd(), 'accounts.json'),
    path.join(REPO_ROOT, 'config', 'accounts.json'),
    path.join(REPO_ROOT, 'accounts.json'),
    getDefaultConfigPath(),
  );

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  throw new Error(
    `No chrome-fleet config found. Run "node scripts/chrome_cdp.mjs init" to create ${getDefaultConfigPath()}, or set CHROME_FLEET_CONFIG.`
  );
}

export function validateAndNormalizeConfig(raw, sourcePath = null, platform = process.platform) {
  if (!raw || typeof raw !== 'object') {
    throw new Error(`Invalid config object${sourcePath ? ` in ${sourcePath}` : ''}`);
  }
  if (!Array.isArray(raw.accounts) || raw.accounts.length === 0) {
    throw new Error(`Config must contain a non-empty "accounts" array${sourcePath ? ` (${sourcePath})` : ''}`);
  }

  const seenKeys = new Set();
  const seenPorts = new Set();
  const accounts = [];
  const accountMap = {};

  for (const entry of raw.accounts) {
    const key = String(entry?.key || '').trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(key)) {
      throw new Error(`Invalid account key "${entry?.key}". Use lowercase letters, digits, "-" or "_" (1-32 chars).`);
    }
    if (seenKeys.has(key)) {
      throw new Error(`Duplicate account key "${key}".`);
    }
    seenKeys.add(key);

    const port = Number(entry?.port);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      throw new Error(`Invalid port "${entry?.port}" for account "${key}". Expected integer 1024-65535.`);
    }
    if (seenPorts.has(port)) {
      throw new Error(`Duplicate port ${port} for account "${key}".`);
    }
    seenPorts.add(port);

    const normalized = {
      key,
      label: String(entry.label || key),
      subtitle: String(entry.subtitle || ''),
      badge: String(entry.badge || `CDP ${port}`),
      port,
      accent: /^#[0-9a-fA-F]{6}$/.test(entry.accent || '') ? entry.accent : '#1a73e8',
      profileDir: resolveProfileDir({ ...entry, key }, platform),
      extraArgs: Array.isArray(entry.extraArgs) ? entry.extraArgs.map(String) : [],
    };
    accounts.push(normalized);
    accountMap[key] = normalized;
  }

  const requestedDefault = String(raw.defaultAccount || '').trim().toLowerCase();
  const defaultAccount = requestedDefault && accountMap[requestedDefault]
    ? requestedDefault
    : accounts[0].key;

  const doctorRaw = raw.doctor && typeof raw.doctor === 'object' ? raw.doctor : {};
  const proxyRaw = doctorRaw.proxy && typeof doctorRaw.proxy === 'object' ? doctorRaw.proxy : null;
  const proxy = proxyRaw && Number.isInteger(Number(proxyRaw.port)) && Number(proxyRaw.port) > 0
    ? { host: String(proxyRaw.host || '127.0.0.1'), port: Number(proxyRaw.port) }
    : null;

  const ctrlRaw = doctorRaw.proxyController && typeof doctorRaw.proxyController === 'object'
    ? doctorRaw.proxyController
    : null;
  const proxyController = ctrlRaw && typeof ctrlRaw.url === 'string' && ctrlRaw.url.trim()
    ? {
        url: ctrlRaw.url.trim().replace(/\/+$/, ''),
        secretEnv: typeof ctrlRaw.secretEnv === 'string' && ctrlRaw.secretEnv.trim()
          ? ctrlRaw.secretEnv.trim()
          : null,
      }
    : null;

  const batchLockDirs = Array.isArray(doctorRaw.batchLockDirs)
    ? doctorRaw.batchLockDirs.filter((d) => typeof d === 'string' && d.trim()).map((d) => expandPath(d))
    : [];

  const localServices = Array.isArray(doctorRaw.localServices)
    ? doctorRaw.localServices
        .filter((s) => s && Number.isInteger(Number(s.port)) && Number(s.port) > 0)
        .map((s) => ({
          name: String(s.name || `port-${s.port}`),
          host: String(s.host || '127.0.0.1'),
          port: Number(s.port),
        }))
    : [];

  const extRaw = raw.extensions && typeof raw.extensions === 'object' ? raw.extensions : {};

  return {
    sourcePath,
    version: raw.version ?? 1,
    defaultAccount,
    locale: raw.locale === 'zh' ? 'zh' : 'en',
    autoApplyPermissions: raw.autoApplyPermissions !== false,
    chromeBinary: typeof raw.chromeBinary === 'string' && raw.chromeBinary.trim() ? expandPath(raw.chromeBinary) : null,
    accounts,
    accountMap,
    doctor: { proxy, proxyController, batchLockDirs, localServices },
    extensions: {
      pinOnNonDefault: Array.isArray(extRaw.pinOnNonDefault) ? extRaw.pinOnNonDefault.map(String) : [],
      reloadIds: Array.isArray(extRaw.reloadIds) ? extRaw.reloadIds.map(String) : [],
    },
  };
}

export function loadConfig({ configPath = null, platform = process.platform } = {}) {
  const resolved = resolveConfigPath(configPath);
  const raw = JSON.parse(fs.readFileSync(resolved, 'utf8'));
  return validateAndNormalizeConfig(raw, resolved, platform);
}

export function initConfig({ targetPath = null, force = false } = {}) {
  const dest = targetPath ? path.resolve(expandPath(targetPath)) : getDefaultConfigPath();
  if (fs.existsSync(dest) && !force) {
    return { created: false, path: dest, message: 'Config already exists. Pass --force to overwrite.' };
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(EXAMPLE_CONFIG_PATH, dest);
  return { created: true, path: dest };
}

export function resolveAccount(config, nameOrKey) {
  const key = String(nameOrKey || '').trim().toLowerCase();
  const entry = config.accountMap[key];
  if (!entry) {
    throw new Error(`Unknown account "${nameOrKey}". Expected one of: ${config.accounts.map((a) => a.key).join(', ')}`);
  }
  return entry;
}

export function extractConfigFlag(argv) {
  let configPath = null;
  const args = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--config' && argv[i + 1]) {
      configPath = argv[++i];
    } else if (arg.startsWith('--config=')) {
      configPath = arg.slice('--config='.length);
    } else {
      args.push(arg);
    }
  }
  return { configPath, args };
}
