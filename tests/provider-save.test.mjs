import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { mock, test } from 'node:test';

let dataDir;
mock.module('electron', { namedExports: {
  app: { getPath: () => dataDir },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: value => Buffer.from(value),
    decryptString: value => value.toString(),
  },
} });
const { loadSettings, saveSettings, upsertProvider } = await import('../src/settings.js');
const main = fs.readFileSync(new URL('../src/main.js', import.meta.url), 'utf8');
const app = fs.readFileSync(new URL('../src/renderer/app.js', import.meta.url), 'utf8');
const pending = () => new Promise(() => {});

function backend(t, { mediaKind = pending, chatModelProblem = pending } = {}) {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-save-'));
  const dir = dataDir;
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const handlers = new Map();
  const context = vm.createContext({
    settings: loadSettings(), saveSettings, upsertProvider,
    providerById: (settings, id) => settings.providers.find(p => p.id === id),
    mediaKind, chatModelProblem, applyMaxThinking: () => {},
    ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
  });
  vm.runInContext(main.slice(main.indexOf("ipcMain.handle('providers:save'"), main.indexOf("ipcMain.handle('providers:remove'")), context);
  return { context, handlers, save: provider => handlers.get('providers:save')(null, provider) };
}
const ai = { id: 'local', name: 'Local AI', baseUrl: 'http://unreachable.test/v1', model: 'local-model', format: 'openai' };

test('switching to OpenAI saves and returns without waiting for an unreachable model server', async t => {
  let requests = 0;
  const b = backend(t, { mediaKind: () => { requests++; return pending(); }, chatModelProblem: () => { requests++; return pending(); } });
  await b.save({ ...ai, format: 'anthropic' });
  const result = await Promise.race([b.save(ai), new Promise(resolve => setImmediate(() => resolve('still waiting')))]);
  assert.notEqual(result, 'still waiting');
  assert.equal(result.settings.providers.find(p => p.id === ai.id).format, 'openai');
  assert.equal(loadSettings().providers.find(p => p.id === ai.id).format, 'openai');
  assert.equal(requests, 0, 'Save must not depend on remote diagnostics');
});

test('local validation still reports invalid settings without writing them', async t => {
  const b = backend(t);
  const result = await b.save({ ...ai, baseUrl: '' });
  assert.match(result.error, /needs its address/);
  assert.equal(loadSettings().providers.length, 0);
});

test('separate diagnostics preserve chat warnings and Multi AI media advice', async t => {
  const b = backend(t, { mediaKind: async () => null, chatModelProblem: async () => 'This model cannot use tools.' });
  await b.save(ai);
  const check = b.handlers.get('providers:check-model');
  assert.equal(typeof check, 'function');
  assert.equal((await check(null, { id: ai.id })).warning, 'This model cannot use tools.');
  b.context.mediaKind = async () => 'image';
  b.context.chatModelProblem = async () => { throw Error('Must not diagnose an image model as chat'); };
  assert.match((await check(null, { id: ai.id })).note, /image model.*Multi AI/);
  assert.equal(Object.keys(await check(null, { id: 'deleted' })).length, 0);
});

test('a failed remote check does not undo a saved configuration or report a save error', async t => {
  const b = backend(t, { mediaKind: async () => { throw Error('Server offline'); } });
  const saved = await b.save(ai);
  const advice = await b.handlers.get('providers:check-model')(null, { id: ai.id });
  assert.equal(Object.keys(advice).length, 0);
  assert.equal(saved.error, undefined);
  assert.equal(loadSettings().providers[0].format, 'openai');
});

function frontend() {
  let finish;
  const toasts = [];
  const context = vm.createContext({
    state: { settings: { providers: [{ ...ai }] } },
    window: { desk: { checkProviderModel: () => new Promise(resolve => { finish = resolve; }) }, i18n: { t: value => value } },
    showToast: (message, options) => toasts.push({ message, options }),
  });
  const source = app.slice(app.indexOf('  function checkSavedProvider('), app.indexOf('  function openAiEditor('));
  vm.runInContext(source, context);
  return { context, toasts, finish: result => finish(result), check: () => context.checkSavedProvider(ai.id) };
}

test('background checks return immediately and surface model advice when it arrives', async () => {
  const f = frontend();
  assert.equal(f.check(), undefined);
  assert.equal(f.toasts.length, 0);
  f.finish({ warning: 'The model has no tools.' });
  await new Promise(resolve => setImmediate(resolve));
  assert.match(f.toasts[0].message, /Local AI.*no tools/);
});

test('late diagnostics are ignored after editing or deleting the AI', async () => {
  for (const change of ['format', 'model', 'baseUrl', 'apiKey', 'deleted']) {
    const f = frontend();
    f.check();
    if (change === 'deleted') f.context.state.settings.providers = [];
    else f.context.state.settings.providers[0] = { ...ai, [change]: 'changed' };
    f.finish({ warning: 'Old warning' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.toasts.length, 0, change);
  }
});

test('Anthropic settings skip OpenAI model diagnostics', () => {
  const f = frontend();
  f.context.state.settings.providers[0] = { ...ai, format: 'anthropic' };
  f.context.window.desk.checkProviderModel = () => { throw Error('Unexpected remote check'); };
  assert.equal(f.check(), undefined);
  assert.equal(f.toasts.length, 0);
});

test('"Send only the latest step\'s reasoning" is saved for a Messages API AI, survives a reload, and not for OpenAI', () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'old-thinking-'));
  try {
    const base = loadSettings();
    const local = upsertProvider(base, { name: 'InkLing', baseUrl: 'http://192.168.0.254:8080', format: 'anthropic', dropOldThinking: true });
    saveSettings(local.settings);
    assert.equal(loadSettings().providers.find((p) => p.id === local.id).dropOldThinking, true);
    const off = upsertProvider(local.settings, { id: local.id, name: 'InkLing', baseUrl: 'http://192.168.0.254:8080', format: 'anthropic' });
    assert.equal('dropOldThinking' in off.settings.providers.find((p) => p.id === local.id), false, 'unticked: no field left');
    const openai = upsertProvider(base, { name: 'LM', baseUrl: 'http://192.168.0.254:1234/v1', model: 'qwen', format: 'openai', dropOldThinking: true });
    assert.equal('dropOldThinking' in openai.settings.providers.find((p) => p.id === openai.id), false);
  } finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
});
