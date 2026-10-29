// A cross-build must contain the Windows optional packages, not only the host's binaries.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractFile } from '@electron/asar';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const packaged = process.argv[2] ? path.resolve(process.argv[2]) : null;
const archive = packaged && path.join(packaged, 'resources', 'app.asar');
const read = file => archive ? extractFile(archive, file) : fs.readFileSync(path.join(root, file));
const json = file => JSON.parse(read(file));
const expectedVersion = json('package.json').version;
if (archive) assert.equal(expectedVersion, JSON.parse(fs.readFileSync(path.join(root, 'package.json'))).version, 'Packaged application version differs');
const targets = [
  { parent: '@anthropic-ai/claude-agent-sdk', name: '@anthropic-ai/claude-agent-sdk-win32-x64', executable: 'claude.exe' },
  { parent: '@openai/codex', name: '@openai/codex-win32-x64', executable: 'vendor/x86_64-pc-windows-msvc/bin/codex.exe' },
];
for (const target of targets) {
  const parent = json('node_modules/' + target.parent + '/package.json');
  const required = parent.optionalDependencies[target.name];
  const expected = required.startsWith('npm:') ? required.slice(required.lastIndexOf('@') + 1) : required;
  const native = json('node_modules/' + target.name + '/package.json');
  assert.equal(native.version, expected, target.name + ' version differs from its parent');
  const binary = read('node_modules/' + target.name + '/' + target.executable);
  assert.equal(binary.subarray(0, 2).toString(), 'MZ', target.name + ' is not a Windows executable');
  console.log(target.name + ' ' + native.version + ': Windows executable verified');
}
console.log((archive ? 'Packaged' : 'Source') + ' Windows runtimes verified for Model Loom ' + expectedVersion);
