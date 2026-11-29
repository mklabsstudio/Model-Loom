import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import vm from 'node:vm';
import os from 'node:os';
import path from 'node:path';
import { CodexUsage, codexUsageReport } from '../src/codex-usage.js';

const bucket = (used = 56) => ({ limitId: 'codex', planType: 'plus', primary: { usedPercent: used, windowDurationMins: 300, resetsAt: 1793285222 }, secondary: { usedPercent: 34, windowDurationMins: 10080, resetsAt: 1793778534 } });
const response = used => ({ rateLimits: bucket(99), rateLimitsByLimitId: { codex: bucket(used) } });

test('prefers scoped quotas, whitelists fields, converts reset seconds and preserves real zero usage', () => {
  const report = codexUsageReport({ ...response(0), accessToken: 'secret' });
  assert.equal(report.title, 'Codex · ChatGPT · plus');
  assert.deepEqual(report.windows, [
    { sharedWindow: 'codex:codex:primary', label: '5-hour limit', minutes: 300, percent: 0, resetsAt: 1793285222000 },
    { sharedWindow: 'codex:codex:secondary', label: 'Weekly limit', minutes: 10080, percent: 34, resetsAt: 1793778534000 },
  ]);
  assert.ok(!JSON.stringify(report).includes('secret'));
  assert.equal(codexUsageReport({ rateLimits: bucket(71) }).windows[0].percent, 71);
});

test('keeps independent buckets, ignores missing values rather than showing zero, and clamps percentages', () => {
  const report = codexUsageReport({ rateLimitsByLimitId: {
    codex: { primary: { usedPercent: null }, secondary: { usedPercent: 150 } },
    other: { limitName: 'GPT other', primary: { usedPercent: -10, windowDurationMins: 60, resetsAt: null } },
  } });
  assert.equal(report.windows.length, 2);
  assert.equal(report.windows[0].percent, 100);
  assert.equal(report.windows[1].percent, 0);
  assert.equal(report.windows[1].label, 'GPT other · 60 min');
  assert.equal(report.windows[1].resetsAt, 0);
  assert.equal(codexUsageReport({ rateLimits: { primary: { usedPercent: '20' } } }).windows.length, 0);
  assert.match(codexUsageReport({}).notes[0], /unavailable/);
});

function fixture() {
  let time = 1000, calls = 0, changes = 0, signedIn = true, failed = false;
  const usage = new CodexUsage({ now: () => time, changed: () => changes++, client: () => ({
    status: async () => ({ loggedIn: signedIn, plan: 'plus' }),
    request: async method => { assert.equal(method, 'account/rateLimits/read'); calls++; if (failed) throw Error('secret backend detail'); return response(56); },
  }) });
  return { usage, get calls() { return calls; }, get changes() { return changes; }, advance: () => time += 60_001, signOut: () => signedIn = false, fail: () => failed = true };
}

test('one account request serves simultaneous models and is cached for a minute; forced reads refresh', async () => {
  const f = fixture();
  const values = await Promise.all([f.usage.read(), f.usage.read(), f.usage.read()]);
  assert.equal(f.calls, 1);
  assert.equal(values[0], values[1]);
  await f.usage.read(); assert.equal(f.calls, 1);
  f.advance(); await f.usage.read(); assert.equal(f.calls, 2);
  await f.usage.read(true); assert.equal(f.calls, 3);
});

test('push notifications refresh immediately without a read loop and merge independent buckets', async () => {
  const f = fixture();
  await f.usage.read();
  f.usage.update({ rateLimits: bucket(62) });
  assert.equal(f.changes, 1);
  assert.equal((await f.usage.read()).windows[0].percent, 62);
  assert.equal(f.calls, 1);
  f.usage.update({ rateLimits: bucket(62) });
  assert.equal(f.changes, 1, 'identical notifications must not trigger a refresh loop');
  f.usage.update({ rateLimits: { limitId: 'codex', primary: { usedPercent: 63, windowDurationMins: 300 } } });
  assert.equal((await f.usage.read()).windows.length, 2, 'partial push must preserve the weekly quota');
  f.usage.update({ rateLimits: { limitId: 'other', primary: { usedPercent: 88 } } });
  assert.equal((await f.usage.read()).windows.length, 3);
  f.usage.update({ rateLimitsByLimitId: {} }); // empty optional payload is harmless
});

test('logout clears cached quotas and ignores late responses or notifications', async () => {
  let resolve;
  const usage = new CodexUsage({ client: () => ({ status: async () => ({ loggedIn: true }), request: () => new Promise(done => resolve = done) }) });
  const pending = usage.read();
  await new Promise(done => setImmediate(done));
  usage.accountChanged({ loggedIn: false });
  resolve(response(56));
  assert.equal(await pending, null);
  usage.update({ rateLimits: bucket() });
  assert.equal(usage.value, null);
  const f = fixture(); f.signOut(); assert.equal(await f.usage.read(), null); assert.equal(f.calls, 0);
});

test('initial account notification during status does not discard the first quota read', async () => {
  const status = { loggedIn: true, email: 'test@example.test', plan: 'plus' };
  const usage = new CodexUsage({ client: () => ({
    status: async () => { usage.accountChanged(status); return status; },
    request: async () => response(56),
  }) });
  assert.equal((await usage.read()).windows[0].percent, 56);
  assert.equal((await usage.read()).windows[1].percent, 34);
});

test('initial account notification during the quota RPC still accepts limits for the same account', async () => {
  const status = { loggedIn: true, email: 'test@example.test', plan: 'plus' };
  const usage = new CodexUsage({ client: () => ({
    status: async () => status,
    request: async () => { usage.accountChanged(status); return response(56); },
  }) });
  assert.equal((await usage.read()).windows[0].percent, 56);
});

test('read failures show unavailable without exposing errors or stale percentages, and retry after cache expiry', async () => {
  const f = fixture();
  await f.usage.read(); f.advance(); f.fail();
  const failed = await f.usage.read();
  assert.deepEqual(failed.windows, []);
  assert.match(failed.notes[0], /Could not refresh/);
  assert.ok(!JSON.stringify(failed).includes('secret'));
  await f.usage.read(); assert.equal(f.calls, 2);
  f.advance(); await f.usage.read(); assert.equal(f.calls, 3);
});

test('usage IPC reports Codex quotas automatically for every saved model without an API limits opt-in', async () => {
  const handlers = new Map(), usage = fixture().usage;
  const main = fs.readFileSync(new URL('../src/main.js', import.meta.url), 'utf8');
  const context = vm.createContext({
    settings: { providers: [{ id: 'sol', name: 'GPT Sol', format: 'codex' }, { id: 'astra', name: 'GPT Astra', format: 'codex' }, { id: 'local', name: 'Local', format: 'openai' }] },
    ipcMain: { handle: (name, fn) => handlers.set(name, fn) }, codexUsage: usage,
    isOpenRouter: () => false, openRouterReport: () => null, reportedCache: new Map(),
  });
  vm.runInContext(main.slice(main.indexOf('const limitReporters = ['), main.indexOf('// Check (Settings → AI → Limits)')), context);
  const reports = await handlers.get('usage:reported')();
  assert.deepEqual(Array.from(reports, r => r.id), ['sol', 'astra']);
  assert.ok(reports.every(r => r.source === 'codex' && r.windows.length === 2 && r.title.includes('ChatGPT')));
});

test('reset metadata uses the authoritative count, handles unknown counts and never exposes credit IDs', () => {
  const data = { ...response(50), rateLimitResetCredits: { availableCount: 3, credits: [{ id: 'private-credit-id', resetType: 'codexRateLimits', status: 'available', expiresAt: 1794005182 }, { status: 'redeemed', resetType: 'codexRateLimits' }] } };
  const report = codexUsageReport(data);
  assert.deepEqual(report.resetCredits, { availableCount: 3, credits: [{ expiresAt: 1794005182000 }] });
  assert.ok(!JSON.stringify(report).includes('private-credit-id'));
  assert.deepEqual(codexUsageReport({ rateLimitResetCredits: { availableCount: 0, credits: [] } }).resetCredits, { availableCount: 0, credits: [] });
  assert.equal(codexUsageReport({ rateLimitResetCredits: { availableCount: null } }).resetCredits, null);
  assert.equal(codexUsageReport({}).resetCredits, null);
});

function resetFixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-reset-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let count = options.count ?? 1, signedIn = true, email = 'test@example.test', answer = options.answer || 'reset', unavailable = false;
  const calls = [];
  const client = {
    status: async () => ({ loggedIn: signedIn, email, plan: 'plus' }),
    request: async (method, params) => {
      calls.push({ method, params });
      if (method === 'account/rateLimits/read') {
        if (unavailable) throw Error('network unavailable');
        return { ...response(count ? 90 : 17), rateLimitResetCredits: { availableCount: count, credits: null } };
      }
      assert.equal(method, 'account/rateLimitResetCredit/consume');
      count = 0;
      if (answer === 'throw') throw Error('backend secret error');
      return { outcome: answer };
    },
  };
  const file = path.join(dir, 'attempt.json');
  const make = () => new CodexUsage({ client: () => client, attemptFile: file });
  return { usage: make(), make, file, calls, setCount: n => count = n, setAnswer: value => answer = value, changeAccount: () => email = 'other@example.test', signOut: () => signedIn = false, offline: () => unavailable = true, consumes: () => calls.filter(c => c.method.endsWith('/consume')) };
}

test('consuming a reset requires confirmation, ignores simultaneous clicks, and refreshes actual server quotas', async t => {
  const f = resetFixture(t);
  const cancelled = await f.usage.consumeReset(async () => false);
  assert.equal(cancelled.cancelled, true);
  assert.equal(f.consumes().length, 0);
  assert.equal(fs.existsSync(f.file), false);
  let confirm;
  const request = f.usage.consumeReset(() => new Promise(done => confirm = done));
  await new Promise(done => setImmediate(done));
  assert.match((await f.usage.consumeReset(async () => true)).error, /already in progress/);
  confirm(true);
  const result = await request;
  assert.deepEqual(result, { ok: true, outcome: 'reset' });
  assert.equal(f.consumes().length, 1);
  assert.equal((await f.usage.read()).windows[0].percent, 17, 'must read the server, never fake 0%');
  assert.equal((await f.usage.read()).resetCredits.availableCount, 0);
  assert.equal(fs.existsSync(f.file), false);
});

test('ambiguous reset retries reuse a persisted key after restart, even when no credits remain', async t => {
  const f = resetFixture(t, { answer: 'throw' });
  const result = await f.usage.consumeReset(async () => true);
  assert.equal(result.ok, false);
  assert.match(result.error, /same request/);
  assert.ok(!result.error.includes('secret'));
  const attempt = fs.readFileSync(f.file, 'utf8');
  assert.ok(!attempt.includes('test@example.test'));
  assert.equal(fs.statSync(f.file).mode & 0o777, 0o600);
  const next = f.make();
  assert.equal((await next.read()).resetPending, true);
  f.setAnswer('alreadyRedeemed');
  assert.deepEqual(await next.consumeReset(async ({ retry }) => { assert.equal(retry, true); return true; }), { ok: true, outcome: 'alreadyRedeemed' });
  assert.equal(f.consumes().length, 2);
  assert.equal(f.consumes()[0].params.idempotencyKey, f.consumes()[1].params.idempotencyKey);
  assert.equal(fs.existsSync(f.file), false);
});

test('no credits, signed-out state, changed accounts and persistence failures cannot consume a new reset', async t => {
  const empty = resetFixture(t, { count: 0 });
  assert.match((await empty.usage.consumeReset(() => { throw Error('should not ask'); })).error, /No usage limit resets/);
  assert.equal(empty.consumes().length, 0);
  const signedOut = resetFixture(t); signedOut.signOut();
  assert.match((await signedOut.usage.consumeReset(async () => true)).error, /Sign in/);
  assert.equal(signedOut.consumes().length, 0);
  const changed = resetFixture(t);
  assert.match((await changed.usage.consumeReset(async () => { changed.changeAccount(); return true; })).error, /account changed/);
  assert.equal(changed.consumes().length, 0);
  const failed = resetFixture(t);
  failed.usage.attemptFile = path.join(failed.file, 'missing', 'attempt.json');
  assert.equal((await failed.usage.consumeReset(async () => true)).ok, false);
  assert.equal(failed.consumes().length, 0);
});

test('server outcomes are respected and partial quota pushes preserve the reset summary', async t => {
  for (const answer of ['nothingToReset', 'noCredit']) {
    const f = resetFixture(t, { answer });
    assert.deepEqual(await f.usage.consumeReset(async () => true), { ok: true, outcome: answer });
  }
  const f = resetFixture(t);
  await f.usage.read();
  f.usage.update({ rateLimits: bucket(91) });
  assert.equal((await f.usage.read()).resetCredits.availableCount, 1);
  const pending = resetFixture(t, { answer: 'throw' });
  await pending.usage.consumeReset(async () => true);
  pending.offline();
  assert.equal((await pending.usage.read(true)).resetPending, true, 'a network failure must still allow checking the pending request');
});

test('reset IPC rejects foreign windows and asks in the app window with Cancel as the safe answer', async () => {
  const main = fs.readFileSync(new URL('../src/main.js', import.meta.url), 'utf8');
  const handlers = new Map(), webContents = {}, choices = [];
  let confirmed = 0, answer = false;
  const context = vm.createContext({
    window: { webContents }, settings: { language: 'uk' },
    ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
    askInWindow: async (options) => { choices.push(options); return answer; },
    codexUsage: { consumeReset: async confirm => { const allowed = await confirm({ retry: false }); if (allowed) confirmed++; return { ok: true, cancelled: !allowed }; } },
  });
  vm.runInContext(main.slice(main.indexOf("ipcMain.handle('usage:codex-reset'"), main.indexOf("ipcMain.handle('usage:status'")), context);
  const reset = handlers.get('usage:codex-reset');
  assert.equal((await reset({ sender: {} })).ok, false);
  assert.equal(choices.length, 0);
  assert.equal((await reset({ sender: webContents })).cancelled, true);
  assert.equal(confirmed, 0);
  assert.equal(choices[0].cancel, 'Скасувати');
  assert.equal(choices[0].ok, 'Використати 1 скидання');
  assert.equal(choices[0].danger, false);
  answer = true;
  assert.equal((await reset({ sender: webContents })).cancelled, false);
  assert.equal(confirmed, 1);
});
