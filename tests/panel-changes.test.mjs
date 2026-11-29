import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';

const source = fs.readFileSync(new URL('../src/renderer/panel.js', import.meta.url), 'utf8');
function fixture() {
  const nodes = new Map();
  const requests = [];
  const listeners = {};
  const timers = new Map();
  let timerId = 0;
  const c = vm.createContext({
    dir: '/a', panel: { open: true, pane: 'changes' }, renders: [],
    folder: () => c.dir,
    $: (id) => {
      if (!nodes.has(id)) nodes.set(id, {});
      return nodes.get(id);
    },
    window: { desk: { gitChanges: (dir, base) => new Promise((resolve) => requests.push({ dir, base, resolve })) } },
    renderChangesCard() { c.card = c.panel.uncommitted; },
    renderChanges() { c.renders.push(c.panel.changes); },
    chat: { active: () => null },
    showPane() {},
    document: { addEventListener: (name, fn) => { listeners[name] = fn; } },
    clearTimeout: (id) => timers.delete(id),
    setTimeout: (fn, ms) => { timers.set(++timerId, { fn, ms }); return timerId; },
  });
  vm.runInContext(source.slice(source.indexOf('  let changesTimer'), source.indexOf('  async function renderChanges')), c);
  vm.runInContext(source.slice(source.indexOf("  document.addEventListener('desk:session'"), source.indexOf("  for (const row of document.querySelectorAll('.env-row'))")), c);
  return { c, nodes, requests, listeners, timers };
}
const result = (added) => ({ isRepo: true, added, removed: 0, files: [] });
const flush = () => new Promise(setImmediate);

test('session switch immediately restores cache or clears old values, then fetches in parallel', async () => {
  const { c, nodes, requests, listeners, timers } = fixture();
  listeners['desk:session']();
  assert.equal(requests.length, 2);
  assert.equal(timers.size, 0);
  requests[0].resolve(result(3));
  requests[1].resolve(result(1));
  await flush();
  assert.equal(nodes.get('changes-added').textContent, '+3');
  c.dir = '/b';
  listeners['desk:session']();
  assert.equal(nodes.get('changes-badge').hidden, true);
  assert.equal(c.card, null);
  assert.equal(c.renders.at(-1), null);
  c.dir = '/a';
  listeners['desk:session']();
  assert.equal(nodes.get('changes-added').textContent, '+3');
  assert.equal(c.card.added, 1);
  assert.equal(c.renders.at(-1).added, 3);
  // The older folder finishes after switching back.
  requests[2].resolve(result(99));
  requests[3].resolve(result(99));
  await flush();
  assert.equal(nodes.get('changes-added').textContent, '+3');
});

test('newer fetch wins even in the same folder; activity alone is debounced', async () => {
  const { c, nodes, requests, listeners, timers } = fixture();
  const old = c.refreshChanges();
  const latest = c.refreshChanges();
  requests[2].resolve(result(8));
  requests[3].resolve(result(2));
  await latest;
  requests[0].resolve(result(99));
  requests[1].resolve(result(99));
  await old;
  assert.equal(nodes.get('changes-added').textContent, '+8');
  listeners['desk:activity']({ detail: null });
  listeners['desk:activity']({ detail: null });
  assert.equal(timers.size, 1);
  assert.equal([...timers.values()][0].ms, 400);
  assert.equal(requests.length, 4);
  vm.runInContext("compareBase.set('/a', '')", c);
  const single = c.refreshChanges();
  assert.equal(timers.size, 0);
  assert.equal(requests.length, 5);
  requests[4].resolve(result(4));
  await single;
  assert.equal(c.card.added, 4);
});
