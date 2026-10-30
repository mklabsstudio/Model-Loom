// Real macOS activation + focus-policy regression checks. No input or app content is read.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
if (process.platform !== 'darwin') { console.log('macOS focus smoke test requires macOS.'); process.exit(0); }
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-focus-test-'));
const binary = path.join(temporary, 'computer-use-focus-test');
try {
  execFileSync('xcrun', ['swiftc', '-parse-as-library', '-O', '-D', 'COMPUTER_USE_FOCUS_TEST', '-target', `${process.arch === 'x64' ? 'x86_64' : process.arch}-apple-macosx14.0`,
    '-module-cache-path', path.join(temporary, 'cache'), path.join(root, 'src/native/computer-use.swift'),
    path.join(root, 'tests/native/computer-use-focus-test.swift'), '-o', binary], { stdio: 'inherit' });
  const result = spawnSync(binary, [], { input: JSON.stringify({ action: 'status' }), encoding: 'utf8', timeout: 30_000 });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.signal, null, result.stderr);
  assert.equal(result.status, 0, result.stdout || result.stderr);
  const state = JSON.parse(result.stdout);
  assert.equal(state.ok, true);
  console.log(JSON.stringify(state));
} finally { fs.rmSync(temporary, { recursive: true, force: true }); }
