import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { mock, test } from 'node:test';

let dataDir;
mock.module('electron', { namedExports: {
  app: { getPath: () => dataDir },
  safeStorage: { isEncryptionAvailable: () => true, encryptString: value => Buffer.from(value), decryptString: value => value.toString() },
} });
const { addCodexModels, cleanLimits, upsertProvider, loadSettings, saveSettings, knownProvider, pruneMultis } = await import('../src/settings.js');
const main = fs.readFileSync(new URL('../src/main.js', import.meta.url), 'utf8');
const catalog = [{ value: 'gpt-fixture-a', name: 'GPT fixture A' }, { value: 'gpt-fixture-b', name: 'GPT fixture B' }];
function initial(t) {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-models-'));
  const dir = dataDir;
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let settings = loadSettings();
  settings = upsertProvider(settings, { id: 'claude', name: 'Claude', model: 'opus' }).settings;
  return settings;
}

test('selected Codex models persist with their engine, stay independent from matching API models, and do not duplicate', t => {
  let settings = initial(t);
  settings = upsertProvider(settings, { name: 'API model', model: 'gpt-fixture-a', format: 'openai', baseUrl: 'https://api.openai.com/v1' }).settings;
  const result = addCodexModels(settings, catalog, ['gpt-fixture-a', 'gpt-fixture-b', 'gpt-fixture-a']);
  assert.equal(result.added.length, 2);
  assert.equal(result.settings.activeProvider, 'claude');
  saveSettings(result.settings);
  const saved = loadSettings();
  const codex = saved.providers.filter(p => p.format === 'codex');
  assert.equal(codex.length, 2);
  assert.deepEqual(codex.map(p => p.model), ['gpt-fixture-a', 'gpt-fixture-b']);
  assert.ok(codex.every(p => p.limits?.compactPercent === 80), 'new GPT models compact at 80% of their window');
  assert.ok(codex.every(p => !p.apiKey && !p.baseUrl));
  assert.equal(addCodexModels(saved, catalog, ['gpt-fixture-a']).added.length, 0);
  const edited = upsertProvider(saved, { ...codex[0], name: 'Renamed GPT', instructions: 'Use Ukrainian' }).settings;
  assert.equal(edited.providers.find(p => p.id === codex[0].id).format, 'codex');
});

test('invalid or stale selections fail atomically; first Codex AI becomes default in an empty installation', t => {
  const settings = initial(t);
  const before = JSON.stringify(settings);
  for (const selection of [[], null, ['unknown'], ['gpt-fixture-a', 'unknown'], [42]]) {
    assert.throws(() => addCodexModels(settings, catalog, selection));
    assert.equal(JSON.stringify(settings), before);
  }
  const first = addCodexModels({ ...settings, providers: [], activeProvider: '' }, catalog, ['gpt-fixture-a']);
  assert.equal(first.settings.activeProvider, first.added[0]);
  assert.throws(() => upsertProvider(settings, { name: 'GPT', format: 'codex' }), /Choose a model/);
  assert.throws(() => upsertProvider(settings, { name: 'GPT', format: 'codex', model: 'gpt-fixture-a', apiKey: 'secret' }), /without a server address or API key/);
});

test('compactPercent is a whole percent 1-100: kept and rounded, anything else dropped', () => {
  assert.equal(cleanLimits({ compactPercent: 80 }).compactPercent, 80);
  assert.equal(cleanLimits({ compactPercent: '75' }).compactPercent, 75);
  assert.equal(cleanLimits({ compactPercent: 79.6 }).compactPercent, 80);
  assert.equal(cleanLimits({ compactPercent: 1 }).compactPercent, 1);
  assert.equal(cleanLimits({ compactPercent: 100 }).compactPercent, 100);
  for (const bad of [0, 150, -5, 'abc', null, undefined]) assert.equal(cleanLimits({ compactPercent: bad }), null, `${bad} dropped`);
});

function backend(t) {
  const handlers = new Map(), notifications = [];
  let available = catalog;
  const webContents = {};
  const context = vm.createContext({
    settings: initial(t), addCodexModels, saveSettings, knownProvider, pruneMultis,
    sessions: new Map(), codexRuntime: undefined,
    ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
    window: { webContents }, send: (channel, value) => notifications.push({ channel, value }),
    getCodexAccount: () => ({ models: async () => available, logout: async () => ({ ok: true, status: { loggedIn: false } }) }),
  });
  vm.runInContext(main.slice(main.indexOf('for (const [channel, method] of'), main.indexOf('// Sign out (Settings → AI):')), context);
  return { context, notifications, handlers, event: { sender: webContents }, setCatalog: value => { available = value; } };
}

test('model picker IPC validates the live catalog, saves atomically, and rejects other windows', async t => {
  const b = backend(t);
  const add = b.handlers.get('codex:add-models');
  assert.match((await add({ sender: {} }, ['gpt-fixture-a'])).error, /main window/);
  const result = await add(b.event, ['gpt-fixture-a', 'gpt-fixture-b']);
  assert.equal(result.added.length, 2);
  assert.equal(loadSettings().providers.filter(p => p.format === 'codex').length, 2);
  b.setCatalog([catalog[1]]);
  const stale = await add(b.event, ['gpt-fixture-a']);
  assert.match(stale.error, /model list changed/);
  assert.equal(loadSettings().providers.filter(p => p.format === 'codex').length, 2);
});

test('Anthropic logout retains Codex; Codex logout retains Anthropic and prunes affected teams', async t => {
  const b = backend(t);
  await b.handlers.get('codex:add-models')(b.event, ['gpt-fixture-a', 'gpt-fixture-b']);
  const codex = b.context.settings.providers.filter(p => p.format === 'codex');
  vm.runInContext('removeAccountAis()', b.context);
  assert.equal(b.context.settings.providers.length, 2, 'Anthropic logout must not remove Codex AIs');
  b.context.settings = upsertProvider(b.context.settings, { id: 'claude', name: 'Claude', model: 'opus' }).settings;
  b.context.settings.multis = [{ id: 'team', members: [{ provider: 'claude', roles: ['planning'] }, { provider: codex[0].id, roles: ['code'] }] }];
  const result = await b.handlers.get('codex:logout')(b.event);
  assert.equal(result.removed, 2);
  assert.equal(result.settings.providers.length, 1);
  assert.equal(result.settings.providers[0].id, 'claude');
  assert.equal(result.settings.activeProvider, 'claude');
  assert.equal(result.settings.multis.length, 0);
  assert.equal(b.notifications.at(-1).value.settings.providers[0].id, 'claude');
});

test('Codex providers select their native runtime without initializing Claude', async () => {
  const factory = () => {};
  const context = vm.createContext({
    settings: {}, chatProviderId: (_settings, id) => id, providerById: () => ({ format: 'codex', model: 'gpt-fixture' }),
    codexAccountEnv: (_home, env) => env, parseEnvText: () => ({}), process: { env: {} }, path,
    app: { getPath: () => '/app-data' }, getCodexRuntime: () => ({}), getCodexHistory: () => ({}), codexQueryFactory: () => factory,
    agentEnv: () => { throw Error('Claude must not be initialized'); },
  });
  const start = main.indexOf('async function providerRun(');
  vm.runInContext(main.slice(start, main.indexOf('  const env = { ...agentEnv(providerId)', start)) + '}', context);
  const result = await context.providerRun('codex-ai');
  assert.equal(result.queryFactory, factory);
  assert.equal(result.model, 'gpt-fixture');
});
