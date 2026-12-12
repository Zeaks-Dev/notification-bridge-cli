import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_SERVER_URL = 'https://notify.zeaks.com';

export function environmentWebhookUrl() {
  return process.env.NB_WEBHOOK_URL?.trim() || process.env.NOTIFICATION_BRIDGE_WEBHOOK_URL?.trim() || '';
}

export function getConfigPath() {
  const override = (process.env.NB_CONFIG_PATH || '').trim();
  if (override) return path.resolve(override);
  return path.join(os.homedir(), '.notification-bridge', 'config.json');
}

export function loadConfig() {
  const cfgPath = getConfigPath();
  if (!fs.existsSync(cfgPath)) return null;
  try {
    const raw = fs.readFileSync(cfgPath, 'utf-8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function saveConfig(next) {
  const cfgPath = getConfigPath();
  const dir = path.dirname(cfgPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(cfgPath, `${JSON.stringify(next, null, 2)}\n`, {
    encoding: 'utf-8',
    mode: 0o600,
  });
  try {
    fs.chmodSync(cfgPath, 0o600);
  } catch {
    // Best-effort on Windows
  }
  return cfgPath;
}

export function clearConfig() {
  const cfgPath = getConfigPath();
  if (fs.existsSync(cfgPath)) {
    fs.rmSync(cfgPath, { force: true });
    return true;
  }
  return false;
}
