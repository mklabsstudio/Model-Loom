import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { test } from 'node:test';
import { CodexAccount, codexAccountEnv, officialAuthUrl } from '../src/codex-account.js';

const secureConfig = { cli_auth_credentials_store: 'keyring', forced_login_method: 'chatgpt', chatgpt_base_url: 'https://chatgpt.com' };
function fixture(t, options = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-codex-test-'));
  const calls = [], browsers = [], processes = [];
  let account = options.account || null;
  const spawnProcess = (file, args, spawnOptions) => {
    const child = new EventEmitter();
    processes.push({ file, args, options: spawnOptions, child });
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => { child.killed = true; };
    child.notify = (method, params) => child.stdout.write(`${JSON.stringify({ method, params })}\n`);
    child.stdin = new Writable({ write(chunk, _encoding, done) {
      const message = JSON.parse(chunk.toString());
      calls.push(message);
      if (message.id !== undefined) queueMicrotask(() => {
        const results = {
          initialize: {},
          'config/read': { config: options.config || secureConfig },
          'account/read': { account, accessToken: 'must-never-leave-backend', refreshToken: 'also-private' },
          'account/login/start': { type: 'chatgpt', loginId: 'login-1', authUrl: options.authUrl || 'https://auth.openai.com/oauth/authorize?state=private' },
          'account/login/cancel': {}, 'account/logout': {},
          'model/list': options.pages?.[message.params.cursor || 'first'] || { data: [], nextCursor: null },
        };
        if (message.method === 'account/logout' && !options.logoutFails) account = null;
        const response = options.fail === message.method ? { error: { message: 'private backend token: secret' } } : { result: results[message.method] };
        child.stdout.write(`${JSON.stringify({ id: message.id, ...response })}\n`);
      });
      done();
    } });
    return child;
  };
  const controller = new CodexAccount({ home, executable: '/bundled/codex', spawnProcess, requestTimeout: 500,
    openExternal: async url => { browsers.push(url); if (options.browserFails) throw Error('Browser unavailable'); } });
  t.after(() => { controller.close(); fs.rmSync(home, { recursive: true, force: true }); });
  return { controller, home, calls, browsers, processes, setAccount: value => { account = value; } };
}
const flush = () => new Promise(resolve => setImmediate(resolve));

test('account and runtime clients publish quota notifications to the shared usage reporter', async t => {
  const f = fixture(t);
  await f.controller.connect();
  const limits = [];
  f.controller.on('limits', value => limits.push(value));
  f.processes[0].child.notify('account/rateLimits/updated', { rateLimits: { limitId: 'codex', primary: { usedPercent: 31 } } });
  assert.equal(limits[0].rateLimits.primary.usedPercent, 31);
  f.controller.runtime = true;
  f.processes[0].child.notify('account/rateLimits/updated', { rateLimits: { limitId: 'codex', primary: { usedPercent: 32 } } });
  assert.equal(limits[1].rateLimits.primary.usedPercent, 32);
});

test('a generated image notification of several MB keeps Codex running', async t => {
  const f = fixture(t);
  await f.controller.connect();
  f.controller.runtime = true;
  const items = [];
  f.controller.on('notification', message => items.push(message));
  f.processes[0].child.notify('item/completed', { item: { type: 'imageGeneration', id: 'ig', status: 'completed', result: 'A'.repeat(4 * 1024 * 1024) } });
  await flush();
  assert.equal(f.processes[0].child.killed, undefined);
  assert.equal(items[0]?.params.item.result.length, 4 * 1024 * 1024);
});

test('isolates the account and strips inherited credentials and routing overrides', () => {
  const env = codexAccountEnv('/isolated/loom', { PATH: '/bin', HOME: '/user', OPENAI_API_KEY: 'secret', CODEX_HOME: '/primary', CODEX_AUTH_JSON: 'secret', CODEX_ACCESS_TOKEN: 'secret', OPENAI_BASE_URL: 'https://elsewhere.test' });
  assert.deepEqual(env, { PATH: '/bin', HOME: '/user', CODEX_HOME: '/isolated/loom' });
});

test('only official HTTPS login hosts may open in the system browser', () => {
  assert.match(officialAuthUrl('https://auth.openai.com/authorize?state=one'), /^https:\/\/auth.openai.com\//);
  for (const url of ['http://chatgpt.com', 'https://auth.openai.com.evil.test', 'https://user:secret@chatgpt.com', 'file:///tmp/test', 'https://chatgpt.com:8443', 'https://openai.com.evil.test', 'https://example.test']) {
    assert.throws(() => officialAuthUrl(url));
  }
});

test('enforces native keyring without fallback, checks effective config and whitelists account metadata', async t => {
  const f = fixture(t, { account: { type: 'chatgpt', email: 'test@example.test', planType: 'plus', idToken: 'secret' } });
  const [status, again] = await Promise.all([f.controller.status(), f.controller.status()]);
  assert.equal(f.processes.length, 1);
  assert.deepEqual(status, again);
  assert.equal(status.loggedIn, true);
  assert.equal(status.storage, 'keyring');
  assert.equal(status.email, 'test@example.test');
  assert.doesNotMatch(JSON.stringify(status), /secret|Token/);
  const process = f.processes[0];
  assert.ok(process.args.includes('cli_auth_credentials_store="keyring"'));
  assert.ok(process.args.includes('forced_login_method="chatgpt"'));
  assert.equal(process.options.env.CODEX_HOME, f.home);
  assert.equal(process.options.cwd, f.home);
  assert.deepEqual(f.calls.slice(0, 4).map(c => c.method), ['initialize', 'initialized', 'config/read', 'account/read']);
});

test('refuses insecure or overridden storage before login and does not touch an existing plaintext cache', async t => {
  for (const mode of ['file', 'auto', 'ephemeral', undefined]) {
    const f = fixture(t, { config: { ...secureConfig, cli_auth_credentials_store: mode } });
    await assert.rejects(f.controller.login(), /secure sign-in settings/);
    assert.equal(f.browsers.length, 0);
    assert.ok(!f.calls.some(c => c.method === 'account/login/start'));
  }
  const f = fixture(t);
  fs.writeFileSync(path.join(f.home, 'auth.json'), 'do-not-read-or-rewrite');
  await assert.rejects(f.controller.login(), /plaintext/);
  assert.equal(f.processes.length, 0);
  assert.equal(fs.readFileSync(path.join(f.home, 'auth.json'), 'utf8'), 'do-not-read-or-rewrite');
});

test('starts official browser OAuth, rejects duplicate sign-in and supports cancellation/retry', async t => {
  const f = fixture(t);
  const result = await f.controller.login();
  assert.deepEqual(result, { ok: true, pending: true });
  assert.equal(f.browsers.length, 1);
  assert.deepEqual(f.calls.find(c => c.method === 'account/login/start').params, { type: 'chatgpt' });
  assert.equal((await f.controller.status()).pending, true);
  await assert.rejects(f.controller.login(), /already in progress/);
  await f.controller.cancel();
  assert.equal((await f.controller.status()).pending, false);
  assert.deepEqual(f.calls.find(c => c.method === 'account/login/cancel').params, { loginId: 'login-1' });
  await f.controller.login();
  assert.equal(f.browsers.length, 2);
});

test('successful OAuth completion publishes metadata only; unrelated notifications are ignored', async t => {
  const f = fixture(t), updates = [];
  f.controller.on('changed', status => updates.push(status));
  await f.controller.login();
  f.processes[0].child.notify('account/login/completed', { loginId: 'different-login', success: true });
  await flush();
  assert.equal(updates.length, 0);
  f.setAccount({ type: 'chatgpt', email: 'test@example.test', planType: 'pro' });
  f.processes[0].child.notify('account/login/completed', { loginId: 'login-1', success: true, token: 'secret' });
  await flush();
  assert.equal(updates.at(-1).loggedIn, true);
  assert.equal(updates.at(-1).pending, false);
  assert.doesNotMatch(JSON.stringify(updates), /secret|Token/);
});

test('failed sign-in clears pending state and does not leak backend error details', async t => {
  const f = fixture(t), updates = [];
  f.controller.on('changed', status => updates.push(status));
  await f.controller.login();
  f.processes[0].child.notify('account/login/completed', { loginId: 'login-1', success: false, error: 'token=secret' });
  await flush();
  assert.equal(updates.at(-1).pending, false);
  assert.match(updates.at(-1).error, /failed or was cancelled/);
  assert.doesNotMatch(JSON.stringify(updates), /secret/);
  const failed = fixture(t, { fail: 'account/login/start' });
  await assert.rejects(failed.controller.login(), error => /credential store/.test(error.message) && !/secret/.test(error.message));
});

test('a rejected URL or failed browser launch cancels the callback listener', async t => {
  for (const options of [{ authUrl: 'https://evil.test' }, { browserFails: true }]) {
    const f = fixture(t, options);
    await assert.rejects(f.controller.login());
    assert.ok(f.calls.some(c => c.method === 'account/login/cancel'));
    assert.equal((await f.controller.status()).pending, false);
  }
});

test('logout checks actual account removal and errors do not claim success', async t => {
  const account = { type: 'chatgpt', email: 'test@example.test', planType: 'plus' };
  const f = fixture(t, { account });
  assert.equal((await f.controller.logout()).status.loggedIn, false);
  const failed = fixture(t, { account, logoutFails: true });
  await assert.rejects(failed.controller.logout(), /still signed in/);
});

test('process failure rejects waiting requests; a subsequent operation can reconnect', async t => {
  const f = fixture(t);
  await f.controller.status();
  const first = f.processes[0].child;
  first.emit('exit', 1);
  await f.controller.status();
  assert.equal(f.processes.length, 2);
  // A late error from the first process must not close the replacement.
  first.stdin.emit('error', Error('closed pipe'));
  assert.equal((await f.controller.status()).available, true);
  assert.equal(f.processes.length, 2);
});

test('model discovery requires ChatGPT login and pages the visible catalog without leaking metadata', async t => {
  const signedOut = fixture(t);
  await assert.rejects(signedOut.controller.models(), /Sign in with ChatGPT/);
  assert.ok(!signedOut.calls.some(c => c.method === 'model/list'));
  const f = fixture(t, { account: { type: 'chatgpt' }, pages: {
    first: { data: [
      { id: 'catalog-id', model: 'gpt-fixture-a', displayName: 'GPT fixture A', description: 'For tests', isDefault: true, accessToken: 'secret' },
      { model: 'hidden', hidden: true },
    ], nextCursor: 'page2' },
    page2: { data: [{ model: 'gpt-fixture-a', displayName: 'GPT fixture A' }, { id: 'gpt-fixture-b', displayName: 'GPT fixture B' }], nextCursor: null },
  } });
  const models = await f.controller.models();
  assert.deepEqual(models.map(m => m.value), ['gpt-fixture-a', 'gpt-fixture-b']);
  assert.doesNotMatch(JSON.stringify(models), /secret|Token|hidden/);
  assert.deepEqual(f.calls.filter(c => c.method === 'model/list').map(c => c.params), [
    { limit: 100, includeHidden: false }, { limit: 100, includeHidden: false, cursor: 'page2' },
  ]);
});

test('malformed/looping model catalogs fail instead of returning a partial or endless list', async t => {
  const invalid = fixture(t, { account: { type: 'chatgpt' }, pages: { first: { data: null } } });
  await assert.rejects(invalid.controller.models(), /model list/);
  const loop = fixture(t, { account: { type: 'chatgpt' }, pages: {
    first: { data: [], nextCursor: 'same' }, same: { data: [], nextCursor: 'same' },
  } });
  await assert.rejects(loop.controller.models(), /model list/);
  assert.equal(loop.calls.filter(c => c.method === 'model/list').length, 2);
});
