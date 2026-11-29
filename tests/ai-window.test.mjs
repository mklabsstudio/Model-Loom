import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';

// aiWindow, claudeWindow and liveWindow from main.js, run against stubs: compression aims at the selected model's
// window, read before it starts, never remembered or guessed.
const main = fs.readFileSync(new URL('../src/main.js', import.meta.url), 'utf8');
const source = main.slice(main.indexOf('// The window Claude Code itself gives a model'), main.indexOf('const compressions = new Map();'));

function backend({ reported = 0, server = null, codex = 0 } = {}) {
  const asked = [];
  const codexWindows = new Map([['gpt-5', 999]]);   // an earlier report, not to be trusted
  const context = vm.createContext({
    providerRun: async (id) => ({ env: {}, model: id === 'default' ? '' : 'claude-opus-5-5' }),
    query: ({ options }) => {
      asked.push(options.model);
      return { getContextUsage: async () => { if (!reported) throw Error('no CLI'); return { maxTokens: reported, rawMaxTokens: reported }; }, close: () => {} };
    },
    claudeBinary: () => 'claude', app: { getPath: () => '/home' },
    detectContext: async () => server,
    askCodex: async (ai) => { asked.push(ai.model); if (codex) codexWindows.set(ai.model, codex); },
    codexWindows, setTimeout, Promise, Number, Error,
  });
  vm.runInContext(`${source}\nthis.aiWindow = aiWindow; this.liveWindow = liveWindow;`, context);
  return { aiWindow: context.aiWindow, liveWindow: context.liveWindow, asked };
}

test('a Claude model\'s window is asked of Claude Code before every compression', async () => {
  const b = backend({ reported: 1_000_000 });
  assert.equal(await b.aiWindow({ id: 'claude', model: 'claude-opus-5-5' }), 1_000_000);
  assert.equal(await b.aiWindow({ id: 'claude', model: 'claude-opus-5-5' }), 1_000_000);
  assert.deepEqual(b.asked, ['claude-opus-5-5', 'claude-opus-5-5'], 'asked each time, nothing kept');
  assert.equal(await backend({ reported: 200_000 }).aiWindow({ id: 'claude', model: 'claude-opus-4-6[1m]' }), 200_000, 'no guess from the name');
});

test('a window that cannot be read is 0, never a guess', async () => {
  assert.equal(await backend().aiWindow({ id: 'claude', model: 'claude-opus-4-6[1m]' }), 0);
  assert.equal(await backend().aiWindow({ id: 'local', baseUrl: 'http://lan:8080' }), 0);
  assert.equal(await backend().aiWindow({ id: 'gpt', model: 'gpt-5', format: 'codex' }), 0, 'an earlier report is not reused');
});

test('the AI\'s own limit wins; servers and Codex are asked now', async () => {
  assert.equal(await backend({ reported: 1_000_000 }).aiWindow({ id: 'a', limits: { contextWindow: 300_000 } }), 300_000);
  assert.equal(await backend({ server: 131_072 }).aiWindow({ id: 'local', baseUrl: 'http://lan:8080' }), 131_072);
  const gpt = backend({ codex: 475_000 });
  assert.equal(await gpt.aiWindow({ id: 'gpt', model: 'gpt-5', format: 'codex' }), 475_000);
  assert.deepEqual(gpt.asked, ['gpt-5']);
});

test('a running chat compresses for the model it runs on now', async () => {
  const b = backend();
  assert.equal(await b.liveWindow({ contextUsage: async () => ({ maxTokens: 1_000_000 }) }), 1_000_000);
  assert.equal(await b.liveWindow({ limitsOf: () => ({ contextWindow: 128_000 }), contextUsage: async () => ({ maxTokens: 1_000_000 }) }), 128_000);
  assert.equal(await b.liveWindow({ contextUsage: async () => { throw Error('closed'); } }), 0, 'then aiWindow asks the engine');
  assert.match(main, /const contextWindow = await liveWindow\(session\);[\s\S]*forceCompression: true, contextWindow,[^}]*\bsignal\b/);
  assert.match(main, /const targetWindow = contextWindow \|\| await aiWindow\(ai\);/);
});
