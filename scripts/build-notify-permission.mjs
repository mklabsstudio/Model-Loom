// Compile the macOS notification-permission addon (src/native/notify-permission.mm) into a .node file.
// It uses only Node-API, which is ABI-stable, so Node's own headers (shipped with this Node) build it for
// Electron too; `-undefined dynamic_lookup` binds the napi_* symbols when Electron loads it.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function nodeHeaders() {
  const candidates = [
    path.join(path.dirname(path.dirname(process.execPath)), 'include', 'node'),
    path.join(process.env.HOME || '', '.electron-gyp', process.versions.electron || '', 'include', 'node'),
    path.join(process.env.HOME || '', 'Library', 'Caches', 'node-gyp', process.versions.node, 'include', 'node'),
  ];
  const found = candidates.find((dir) => fs.existsSync(path.join(dir, 'node_api.h')));
  if (!found) throw new Error(`node_api.h not found (looked in ${candidates.join(', ')})`);
  return found;
}

export function buildNotifyPermission({ outDir, arch = process.arch, platform = process.platform } = {}) {
  if (platform !== 'darwin' || process.platform !== 'darwin') return null;
  const source = path.join(root, 'src', 'native', 'notify-permission.mm');
  const digest = crypto.createHash('sha256').update(fs.readFileSync(source)).update(`${platform}-${arch}-v1`).digest('hex');
  const directory = path.join(root, 'build', 'notify-permission', `${platform}-${arch}`);
  const binary = path.join(directory, 'notify-permission.node');
  const marker = `${binary}.sha256`;
  if (!(fs.existsSync(binary) && fs.existsSync(marker) && fs.readFileSync(marker, 'utf8') === digest)) {
    fs.mkdirSync(directory, { recursive: true });
    execFileSync('xcrun', ['clang++', '-std=c++17', '-fobjc-arc', '-O2', '-bundle', '-undefined', 'dynamic_lookup',
      '-target', `${arch === 'x64' ? 'x86_64' : arch}-apple-macosx14.0`, '-DNODE_GYP_MODULE_NAME=notify_permission',
      '-I', nodeHeaders(), '-framework', 'Foundation', '-framework', 'UserNotifications', source, '-o', binary], { stdio: 'inherit' });
    execFileSync('codesign', ['--force', '--sign', '-', binary], { stdio: 'inherit' });
    fs.writeFileSync(marker, digest);
  }
  if (!outDir) return binary;
  fs.mkdirSync(outDir, { recursive: true });
  const destination = path.join(outDir, path.basename(binary));
  fs.copyFileSync(binary, destination);
  return destination;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) console.log(buildNotifyPermission() || 'skipped (not macOS)');
