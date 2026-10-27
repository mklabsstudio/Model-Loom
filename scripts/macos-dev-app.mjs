// macOS only: give the development Electron.app its own identity and a Local Network usage string.
// Without NSLocalNetworkUsageDescription macOS never asks for Local Network access and silently
// blocks connections to LAN addresses (EHOSTUNREACH), e.g. a model server on 192.168.x.x.
// Runs after npm install; safe to run again.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describeIdentity, giveOwnUuid, signingIdentity } from './macos-identity.mjs';

if (process.platform !== 'darwin') process.exit(0);

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

// node-pty's prebuilt spawn-helper is unpacked without the execute bit ("posix_spawnp failed").
for (const arch of ['darwin-arm64', 'darwin-x64']) {
  const helper = path.join(root, 'node_modules', 'node-pty', 'prebuilds', arch, 'spawn-helper');
  if (fs.existsSync(helper)) fs.chmodSync(helper, 0o755);
}
const app = path.join(root, 'node_modules', 'electron', 'dist', 'Electron.app');
const plist = path.join(app, 'Contents', 'Info.plist');
if (!fs.existsSync(plist)) process.exit(0);

const set = (key, value) => execFileSync('plutil', ['-replace', key, '-string', value, plist]);
set('CFBundleIdentifier', 'dev.modelloom.app');
set('CFBundleName', 'Model Loom');
set('CFBundleDisplayName', 'Model Loom');
set('NSLocalNetworkUsageDescription', 'Model Loom connects to the model server you set as Base URL, which can be on your local network.');
giveOwnUuid(path.join(app, 'Contents', 'MacOS', 'Electron'), path.join(app, 'Contents', 'agent-desk-uuid'));
// Model Loom's icon in the Dock and the app switcher.
const icon = path.join(root, 'build', 'icon.icns');
if (fs.existsSync(icon)) fs.copyFileSync(icon, path.join(app, 'Contents', 'Resources', 'electron.icns'));

// The edits break the signature, so sign again (see signingIdentity for which certificate).
const identity = signingIdentity();
execFileSync('codesign', ['--force', '--deep', '--sign', identity, app], { stdio: 'inherit' });
console.log(`Model Loom: development app prepared for Local Network access (signed ${describeIdentity(identity)})`);
