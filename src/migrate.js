// Model Loom was called Agent Desk. Its data lived in ~/Library/Application Support/Agent Desk and its API keys were
// encrypted with a key in the macOS keychain under "Agent Desk Safe Storage"; under the new name Electron uses a new
// folder and a new keychain key. On the first start as Model Loom the data is copied over (caches are rebuilt, the
// old folder stays as it was) and the API keys are encrypted again with the new key.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const LEGACY_NAME = 'Agent Desk';
const SKIP = new Set(['Cache', 'Code Cache', 'GPUCache', 'DawnGraphiteCache', 'DawnWebGPUCache', 'GPUPersistentCache', 'GraphiteDawnCache',
  'Shared Dictionary', 'blob_storage', 'VideoDecodeStats', 'Crashpad', 'SingletonLock', 'SingletonSocket', 'SingletonCookie',
  'DevToolsActivePort', 'Local State', 'bin']);

// Before the app is ready: copies what is not there yet. Returns true when there was something to copy.
export function copyLegacyData(app) {
  const target = app.getPath('userData');
  const source = path.join(app.getPath('appData'), LEGACY_NAME);
  if (source === target || !fs.existsSync(path.join(source, 'settings.json')) || fs.existsSync(path.join(target, 'settings.json'))) return false;
  fs.mkdirSync(target, { recursive: true });
  for (const name of fs.readdirSync(source)) {
    if (SKIP.has(name)) continue;
    fs.cpSync(path.join(source, name), path.join(target, name), {
      recursive: true, force: false, errorOnExist: false, verbatimSymlinks: true,
      filter: (src) => !SKIP.has(path.basename(src)),
    });
  }
  fs.writeFileSync(path.join(target, 'migrated-from.json'), JSON.stringify({ from: source, at: new Date().toISOString(), keys: 'pending' }));
  return true;
}

// Chromium's encryption on macOS (OSCrypt), which Electron's safeStorage uses: "v10" + AES-128-CBC, the key derived
// with PBKDF2-SHA1 from the keychain password, salt "saltysalt", 1003 rounds, an IV of 16 spaces.
export function decryptLegacy(encrypted, password) {
  const data = Buffer.from(encrypted, 'base64');
  if (data.subarray(0, 3).toString() !== 'v10') throw new Error('not v10');
  const key = crypto.pbkdf2Sync(password, 'saltysalt', 1003, 16, 'sha1');
  const decipher = crypto.createDecipheriv('aes-128-cbc', key, Buffer.alloc(16, ' '));
  return Buffer.concat([decipher.update(data.subarray(3)), decipher.final()]).toString('utf8');
}

// After the app is ready (safeStorage works then): the copied settings still hold keys encrypted with the old key.
// The old keychain password is asked for once (macOS asks the user to allow it); each key is decrypted with it and
// encrypted again with the new one. Keys that cannot be read are left out, to be entered again in Settings → AI.
export function migrateLegacyKeys(app, safeStorage) {
  const userData = app.getPath('userData');
  const marker = path.join(userData, 'migrated-from.json');
  let state;
  try { state = JSON.parse(fs.readFileSync(marker, 'utf8')); } catch { return null; }
  if (state.keys !== 'pending') return null;
  const file = path.join(userData, 'settings.json');
  const settings = JSON.parse(fs.readFileSync(file, 'utf8'));
  const providers = settings.providers || [];
  const locked = providers.filter((p) => p.apiKeyEncrypted && !canDecrypt(safeStorage, p.apiKeyEncrypted));
  let password = null;
  if (locked.length) {
    try {
      password = execFileSync('security', ['find-generic-password', '-s', `${LEGACY_NAME} Safe Storage`, '-a', `${LEGACY_NAME} Key`, '-w'], { encoding: 'utf8' }).trim();
    } catch { /* not allowed, or no such item */ }
  }
  let moved = 0;
  const lost = [];
  for (const provider of locked) {
    try {
      if (!password) throw new Error('no password');
      provider.apiKeyEncrypted = safeStorage.encryptString(decryptLegacy(provider.apiKeyEncrypted, password)).toString('base64');
      moved++;
    } catch {
      delete provider.apiKeyEncrypted;
      lost.push(provider.name);
    }
  }
  fs.writeFileSync(file, JSON.stringify(settings, null, 2));
  fs.writeFileSync(marker, JSON.stringify({ ...state, keys: 'done', moved, lost }));
  return { moved, lost };
}

function canDecrypt(safeStorage, encrypted) {
  try {
    safeStorage.decryptString(Buffer.from(encrypted, 'base64'));
    return true;
  } catch {
    return false;
  }
}
