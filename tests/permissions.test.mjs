import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { mock, test } from 'node:test';

const runs = [];
mock.module('@anthropic-ai/claude-agent-sdk', { namedExports: {
  query: ({ prompt, options }) => {
    const run = { options, mode: options.permissionMode, rejectMode: false, turns: [] };
    runs.push(run);
    return {
      async setPermissionMode(mode) {
        if (run.rejectMode || (mode === 'bypassPermissions' && !options.allowDangerouslySkipPermissions)) {
          throw new Error('Bypass permissions is not available');
        }
        run.mode = mode;
      },
      async interrupt() {},
      close() {},
      async *[Symbol.asyncIterator]() {
        for await (const message of prompt) {
          run.turns.push({ message, mode: run.mode });
          yield { type: 'result', is_error: false };
        }
      },
    };
  },
} });
const { AgentSession } = await import('../src/sessions.js');
const tick = () => new Promise(resolve => setImmediate(resolve));
const sessionOf = () => new AgentSession({ id: 'permissions', cwd: '/test', env: {}, permissionMode: 'default', emit() {} });

test('a chat started in default mode can enable full access, stop, continue, and return to default', async () => {
  const session = sessionOf();
  const run = runs.at(-1);
  try {
    assert.equal(run.mode, 'default', 'making bypass available must not select it');
    await session.setPermissionMode('bypassPermissions');
    session.send('Continue');
    await tick();
    await session.interrupt();
    session.send('Continue after stopping');
    await tick();
    assert.deepEqual(run.turns.map(turn => turn.mode), ['bypassPermissions', 'bypassPermissions']);
    await session.setPermissionMode('default');
    assert.equal(session.permissionMode, 'default');
    assert.equal(run.mode, 'default');
  } finally { session.close(); }
});

test('a rejected SDK change leaves the session in its actual permission mode', async () => {
  const session = sessionOf();
  const run = runs.at(-1);
  run.rejectMode = true;
  try {
    await assert.rejects(session.setPermissionMode('bypassPermissions'), /not available/);
    assert.equal(session.permissionMode, 'default');
    assert.equal(run.mode, 'default');
  } finally { session.close(); }
});

const app = fs.readFileSync(new URL('../src/renderer/app.js', import.meta.url), 'utf8');
function composerFixture(setMode) {
  const session = { id: 'chat', mode: 'default' };
  const select = { value: 'bypassPermissions', disabled: false };
  const toasts = [];
  const context = vm.createContext({
    $: () => select, active: () => session,
    state: { draft: { mode: 'default' } },
    window: { desk: { setMode } },
    showToast: message => toasts.push(message),
  });
  vm.runInContext(app.slice(app.indexOf("  $('mode-select').onchange"), app.indexOf("  $('thinking-select').onchange")), context);
  return { session, select, toasts, change: () => select.onchange({ target: select }) };
}

test('the composer confirms mode changes only after the backend accepts them', async () => {
  let accept;
  const f = composerFixture(() => new Promise(resolve => { accept = resolve; }));
  const pending = f.change();
  assert.equal(f.session.mode, 'default');
  assert.equal(f.select.disabled, true);
  accept();
  await pending;
  assert.equal(f.session.mode, 'bypassPermissions');
  assert.equal(f.select.disabled, false);
});

test('the composer restores the actual mode and reports an SDK rejection', async () => {
  const f = composerFixture(async () => { throw new Error('Bypass permissions is not available'); });
  await f.change();
  assert.equal(f.session.mode, 'default');
  assert.equal(f.select.value, 'default');
  assert.equal(f.select.disabled, false);
  assert.match(f.toasts[0], /not available/);
});
