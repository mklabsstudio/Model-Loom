// Opt-in native storage check. Writes a random, invalid test API credential to a
// temporary Codex keyring namespace, reads it in a new process, then removes it.
// No ChatGPT account, real API key or inference request is used.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { codexAccountEnv, codexExecutable } from '../src/codex-account.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'model-loom-keyring-check-'));
const executable = codexExecutable();
const env = codexAccountEnv(home);
const run = (args, input) => spawnSync(executable, ['-c', 'cli_auth_credentials_store="keyring"', ...args], {
  cwd: home, env, input, encoding: 'utf8', timeout: 30_000, windowsHide: true,
});
let cleanup;
try {
  const stored = run(['login', '--with-api-key'], `sk-model-loom-storage-test-${crypto.randomUUID()}\n`);
  assert.equal(stored.status, 0, 'Native keyring write failed; no plaintext fallback is allowed.');
  assert.equal(fs.existsSync(path.join(home, 'auth.json')), false, 'Credentials were written to a plaintext file.');
  const reloaded = run(['login', 'status']);
  assert.equal(reloaded.status, 0, 'A fresh Codex process could not reload the test credential from the keyring.');
  cleanup = run(['logout']);
  assert.equal(cleanup.status, 0, 'Could not remove the temporary keyring credential.');
  assert.equal(run(['login', 'status']).status, 1, 'The test credential survived logout.');
  assert.equal(fs.existsSync(path.join(home, 'auth.json')), false, 'A plaintext credential cache was created.');
  console.log(JSON.stringify({ nativeKeyringWrite: true, reloadInNewProcess: true, logoutRemovesCredential: true, plaintextAuthFile: false }));
} finally {
  // Attempt removal even after a failed assertion. Never print CLI output/tokens.
  if (cleanup?.status !== 0) cleanup = run(['logout']);
  if (cleanup.status === 0) fs.rmSync(home, { recursive: true, force: true });
  else console.error(`Temporary keyring cleanup failed; retry Codex logout with CODEX_HOME set to ${home}.`);
}
