import test from 'node:test';
import assert from 'node:assert/strict';
import { coalesce } from '../src/coalesce.js';

test('a burst of calls runs the work twice and every caller gets a result from after its call', async () => {
  let runs = 0;
  let release;
  const list = coalesce(() => { runs++; const n = runs; return n === 1 ? new Promise((r) => { release = () => r(n); }) : n; });
  const first = list();
  await Promise.resolve();
  const later = [list(), list(), list()];
  release();
  assert.equal(await first, 1);
  assert.deepEqual(await Promise.all(later), [2, 2, 2]);
  assert.equal(runs, 2);
  assert.equal(await list(), 3);
});

test('a failed run fails only its own callers', async () => {
  let runs = 0;
  const list = coalesce(async () => { runs++; if (runs === 1) throw new Error('boom'); return runs; });
  const first = list();
  const second = list();
  await assert.rejects(first, /boom/);
  assert.equal(await second, 2);
});
