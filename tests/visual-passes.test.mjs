import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { VisualPasses, BATCH_NOW, REPORT_NOW, newestChange } from '../src/visual-passes.js';

const visual = (call) => call.tool_name === 'mcp__page__page_check';
const look = { tool_name: 'mcp__page__page_check', tool_input: {} };
const grep = { tool_name: 'Bash', tool_input: { command: 'grep -n haze js/main.js' } };

// A project whose files change only when edit() is called.
function project() {
  let stamp = 1;
  return { stamp: () => stamp, edit: () => { stamp++; } };
}

test('the Jeep polish loop (one fix per look, 16 looks) stops at 3 rounds + one batch + a final look', () => {
  const p = project();
  const v = new VisualPasses({ visual, stamp: p.stamp });
  const answers = [];
  for (let i = 0; i < 16; i++) { p.edit(); answers.push(v.check(look)); }
  assert.deepEqual(answers.slice(0, 3), [null, null, null]);
  assert.equal(answers[3], BATCH_NOW(3));
  assert.equal(answers[4], null, 'the look after the batch is the final one');
  assert.ok(answers.slice(5).every(a => a === REPORT_NOW));
  assert.equal(v.rounds, 4);
});

test('commands that change no file (grep, tests, a server) do not make a round: the required views stay open', () => {
  const p = project();
  const v = new VisualPasses({ visual, stamp: p.stamp });
  for (let i = 0; i < 3; i++) { p.edit(); assert.equal(v.check(look), null); }
  p.edit();
  assert.equal(v.check(look), BATCH_NOW(3));
  p.edit();
  assert.equal(v.check(look), null, 'final look after the batch');
  // The Jeep case: a grep, then the debug, failure and mobile views.
  assert.equal(v.check(grep), null);
  for (let i = 0; i < 3; i++) assert.equal(v.check(look), null);
  assert.equal(v.rounds, 4);
});

test('after the final look a change refuses the next look, and a retry with no new change is refused too', () => {
  const p = project();
  const v = new VisualPasses({ visual, stamp: p.stamp });
  for (let i = 0; i < 3; i++) { p.edit(); v.check(look); }
  p.edit(); v.check(look);
  p.edit(); v.check(look);
  p.edit();
  assert.equal(v.check(look), REPORT_NOW);
  assert.equal(v.check(look), REPORT_NOW);
});

test('right after the batch notice a look needs a change first; a new brief starts the count again', () => {
  const p = project();
  const v = new VisualPasses({ visual, stamp: p.stamp });
  for (let i = 0; i < 3; i++) { p.edit(); v.check(look); }
  p.edit();
  assert.equal(v.check(look), BATCH_NOW(3));
  assert.equal(v.check(look), BATCH_NOW(3), 'looking again without the batch is refused');
  p.edit();
  assert.equal(v.check(look), null);
  v.reset();
  assert.equal(v.check(look), null);
  assert.equal(v.rounds, 1);
});

test('the stamp follows the project\'s own files, not its screenshots, logs or dependencies', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stamp-'));
  const at = (rel, ms) => {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'x');
    fs.utimesSync(file, new Date(ms), new Date(ms));
  };
  try {
    at('js/main.js', 1_000_000);
    at('screenshots/start.png', 9_000_000);
    at('server.log', 9_000_000);
    at('node_modules/dep/index.js', 9_000_000);
    assert.equal(newestChange(dir), 1_000_000);
    at('js/world.js', 2_000_000);
    assert.equal(newestChange(dir), 2_000_000);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
