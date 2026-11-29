import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { changedSince, interruptedReport } from '../src/interrupted-report.js';

test('files changed since the task started are listed newest first, without dependencies and old files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'interrupted-'));
  try {
    const write = (rel, ageMs) => {
      const file = path.join(dir, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'x');
      const t = new Date(Date.now() - ageMs);
      fs.utimesSync(file, t, t);
    };
    write('old.js', 3600000);
    write('js/render.js', 1000);
    write('js/main.js', 5000);
    write('node_modules/dep/index.js', 1000);
    write('.git/HEAD', 1000);
    assert.deepEqual(changedSince(dir, Date.now() - 60000), ['js/render.js', 'js/main.js']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the report says what the task data shows and that none of it is verified', () => {
  const text = interruptedReport({ name: 'InkLing 2 mini', minutes: 87, note: 'Trees are too big; fixing scale.',
    task: { stage: 'full build', visualRounds: 16, lastCheckpoint: { outcome: 'passed', criterion: 'physics', evidence: '5 seeds SUCCEEDED' },
      lastCommand: 'node sim.js', lastCommandResult: { summary: 'ok\nall 5 passed' } },
    files: ['js/render.js', 'js/main.js'] });
  assert.match(text, /InkLing 2 mini's task was stopped before its report/);
  assert.match(text, /worked 87 min/);
  assert.match(text, /passed: physics \(5 seeds SUCCEEDED\)/);
  assert.match(text, /node sim\.js\n {2}→ ok \/ all 5 passed/);
  assert.match(text, /rounds: 16/);
  assert.match(text, /- js\/render\.js\n {2}- js\/main\.js/);
  assert.match(text, /Nothing of this is verified/);
});
