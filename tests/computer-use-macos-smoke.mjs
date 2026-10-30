// Reproduce helper startup and the actual ScreenCaptureKit filter/capture path.
// Captures only a disposable window in the test process; no personal app content.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
if (process.platform !== 'darwin') { console.log('macOS capture smoke test requires macOS.'); process.exit(0); }
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-capture-test-'));
const binary = path.join(temporary, 'computer-use-capture-test');
try {
  execFileSync('xcrun', ['swiftc', '-parse-as-library', '-O', '-D', 'COMPUTER_USE_CAPTURE_TEST', '-target', `${process.arch === 'x64' ? 'x86_64' : process.arch}-apple-macosx14.0`,
    '-module-cache-path', path.join(temporary, 'cache'), path.join(root, 'src/native/computer-use.swift'),
    path.join(root, 'tests/native/computer-use-capture-test.swift'), '-o', binary], { stdio: 'inherit' });
  const result = spawnSync(binary, [], { input: JSON.stringify({ action: 'status' }), encoding: 'utf8', timeout: 30_000 });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.signal, null, `Capture helper crashed with ${result.signal}: ${result.stderr}`);
  assert.equal(result.status, 0, result.stdout || result.stderr);
  const state = JSON.parse(result.stdout);
  assert.ok(state.ok || state.skipped, JSON.stringify(state));
  console.log(JSON.stringify(state));
} finally { fs.rmSync(temporary, { recursive: true, force: true }); }
