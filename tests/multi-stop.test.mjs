import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { markedPids, markedProcessesSync, stopMarkedProcesses } from '../src/multi.js';

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// A job a member detached: its own process group, a shell whose environment macOS hides, and under it a program
// (node here, claude in the real case) that shows the team's mark. The shell would run the next step if left alive.
const idle = `"${process.execPath}" -e "setTimeout(() => {}, 30000)"`;
const detached = (mark) => {
  const child = spawn('/bin/zsh', ['-c', `${idle}; ${idle}`], { detached: true, stdio: 'ignore', env: { ...process.env, MODEL_LOOM_TEAM: mark } });
  child.unref();
  return child.pid;
};

test('Stop ends a detached job of the team, its shell included, and leaves other teams\' jobs running', { skip: process.platform === 'win32' }, async () => {
  const ours = detached('team-a-' + process.pid);
  const theirs = detached('team-b-' + process.pid);
  try {
    await wait(500);
    stopMarkedProcesses('team-a-' + process.pid);
    for (let i = 0; i < 30 && alive(ours); i++) await wait(100);
    assert.equal(alive(ours), false);
    assert.equal(alive(theirs), true);
  } finally {
    for (const pid of [ours, theirs]) try { process.kill(-pid, 'SIGKILL'); } catch { /* gone */ }
  }
});

test('Model Loom\'s own process group is never ended', () => {
  const killed = [];
  const ps = ' 10 1 10 app\n 11 10 10 claude MODEL_LOOM_TEAM=m\n 12 11 10 bash\n 13 1 10 other\n';
  stopMarkedProcesses('m', { run: (_c, _a, _o, done) => done(null, ps), kill: (pid) => killed.push(pid), platform: 'darwin', self: 10 });
  assert.deepEqual(killed.sort(), [11, 12]);
});

test('no mark, no processes stopped', () => {
  let ran = false;
  stopMarkedProcesses('', { run: () => { ran = true; } });
  assert.equal(ran, false);
});

test('quitting finds the jobs of every open team at once, and only theirs', { skip: process.platform === 'win32' }, async () => {
  const a = detached('quit-a-' + process.pid);
  const b = detached('quit-b-' + process.pid);
  const other = detached('quit-c-' + process.pid);
  try {
    await wait(500);
    const found = markedProcessesSync(['quit-a-' + process.pid, 'quit-b-' + process.pid]);
    assert.ok(found.includes(a) && found.includes(b));
    assert.ok(!found.includes(other));
    assert.deepEqual(markedProcessesSync([]), []);
  } finally {
    for (const pid of [a, b, other]) try { process.kill(-pid, 'SIGKILL'); } catch { /* gone */ }
  }
});

test('a process of another team in the listing is not taken', () => {
  const ps = ' 10 1 10 app\n 20 1 20 zsh\n 21 20 20 claude MODEL_LOOM_TEAM=x\n 30 1 30 zsh\n 31 30 30 claude MODEL_LOOM_TEAM=y\n';
  assert.deepEqual(markedPids(['x'], ps, 10).sort(), [20, 21]);
  assert.deepEqual(markedPids(['x', 'y'], ps, 10).sort(), [20, 21, 30, 31]);
});
