// electron-builder afterPack hook (macOS): give the packaged Model Loom.app the same Local Network
// identity as the development app (see macos-identity.mjs), then sign it. electron-builder's own
// signing is off (mac.identity: null) so this signature is the one that ships.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { buildComputerUse } from './build-computer-use.mjs';
import { buildNotifyPermission } from './build-notify-permission.mjs';
import { describeIdentity, giveOwnUuid, signingIdentity } from './macos-identity.mjs';

export default async function afterPack({ appOutDir, packager, electronPlatformName }) {
  if (electronPlatformName === 'win32') {
    buildComputerUse({ outDir: path.join(appOutDir, 'resources', 'computer-use'), platform: 'win32', arch: 'x64' });
    return;
  }
  if (electronPlatformName !== 'darwin') return;
  const { productFilename, id } = packager.appInfo;
  const app = path.join(appOutDir, `${productFilename}.app`);

  // node-pty starts shells through spawn-helper, which must be executable ("posix_spawnp failed").
  const pty = path.join(app, 'Contents', 'Resources', 'app.asar.unpacked', 'node_modules', 'node-pty');
  for (const helper of [path.join(pty, 'build', 'Release', 'spawn-helper'), path.join(pty, 'prebuilds', 'darwin-arm64', 'spawn-helper')]) {
    if (fs.existsSync(helper)) fs.chmodSync(helper, 0o755);
  }

  // The same UUID on every build of this app ID, so a rebuild keeps its Local Network grant.
  const uuid = crypto.createHash('sha256').update(`${id} local network`).digest('hex').slice(0, 32);
  giveOwnUuid(path.join(app, 'Contents', 'MacOS', productFilename), path.join(app, 'Contents', 'Resources', 'agent-desk-uuid'), uuid);

  buildComputerUse({ outDir: path.join(app, 'Contents', 'Resources', 'computer-use'), arch: 'arm64' });
  buildNotifyPermission({ outDir: path.join(app, 'Contents', 'Resources', 'notify-permission'), arch: 'arm64' });

  const identity = signingIdentity();
  execFileSync('codesign', ['--force', '--deep', '--sign', identity, app], { stdio: 'inherit' });
  console.log(`Model Loom: packaged app signed ${describeIdentity(identity)}`);
}
