import test from 'node:test';
import assert from 'node:assert/strict';
import { MultiTasks } from '../src/multi-tasks.js';
const tick = () => new Promise(resolve => setImmediate(resolve));
function fixture(options = {}) {
  let now = 0, job, finish;
  const events = [];
  const gate = new Promise(resolve => { finish = resolve; });
  const queue = new MultiTasks({ now: () => now, pollMs: 0, emit: e => events.push(e), ...options });
  const run = queue.run('local', ['code'], j => {
    job = j; queue.activity(j, { phase: 'running', waitingFor: 'model response' }); return gate;
  });
  return { queue, run, events, finish, get job() { return job; }, at(t) { now = t; } };
}

test('the default seven-minute check is advisory, repeats at most once per interval, and never cancels slow work', async () => {
  const f = fixture(); await tick();
  const messages = [];
  f.queue.attachUpdates(f.job, message => messages.push(message));
  f.at(419999); f.queue.checkInactivity();
  assert.equal(messages.length, 0);
  assert.equal(f.queue.status(f.job.id).inactivity, false);
  f.at(420000); f.queue.checkInactivity();
  assert.equal(messages.length, 1);
  assert.equal(f.queue.status(f.job.id).lastStatusCheck.at, 420000);
  f.at(421000); f.queue.checkInactivity();
  assert.equal(messages.length, 1);
  f.at(840000); f.queue.checkInactivity();
  assert.equal(messages.length, 2);
  f.at(3600000); f.queue.checkInactivity();
  assert.equal(messages.length, 3, 'missed intervals must not produce a notification burst');
  assert.equal(f.job.controller.signal.aborted, false);
  assert.equal(f.queue.status(f.job.id).phase, 'running');
  f.finish('long stage completed'); assert.equal(await f.run, 'long stage completed');
});

test('real progress does not prevent the routine status check or cause a restart', async () => {
  const f = fixture(); await tick();
  f.at(400000);
  f.queue.checkpoint(f.job, { criterion: 'build', outcome: 'passed', evidence: 'build exit=0' });
  f.at(420000); f.queue.checkInactivity();
  const status = f.queue.status(f.job.id);
  assert.equal(status.lastStatusCheck.at, 420000);
  assert.equal(status.lastCheckpoint.criterion, 'build');
  assert.equal(f.queue.status().length, 1);
  assert.equal(f.job.controller.signal.aborted, false);
  f.finish('done'); await f.run;
});

test('two or more failed checks record evidence without forcing a handoff or abort', async () => {
  const f = fixture(); await tick();
  const messages = [];
  f.queue.attachUpdates(f.job, text => messages.push(text));
  for (let i = 0; i < 3; i++)
    f.queue.checkpoint(f.job, { criterion: 'route', outcome: 'failed', evidence: 'attempt ' + i + ': stuck' });
  assert.equal(f.queue.status(f.job.id).failedAttempts, 3);
  assert.equal(messages.length, 0);
  f.at(1200000); f.queue.checkInactivity();
  assert.equal(f.job.controller.signal.aborted, false);
  f.finish('recovered'); await f.run;
});

test('legacy budget options cannot cancel a task or release its writing lock', async () => {
  const f = fixture({ budgetMs: 1, progressMs: 1, reviewGraceMs: 1 }); await tick();
  let nextStarted = false;
  const next = f.queue.run('local', ['code'], () => { nextStarted = true; return 'next'; });
  f.at(1000000); f.queue.checkInactivity();
  f.at(2000000); f.queue.checkInactivity();
  assert.equal(f.job.controller.signal.aborted, false);
  assert.equal(nextStarted, false);
  f.finish('finished normally'); await f.run; await next;
  assert.equal(nextStarted, true);
});

test('permission and planner waits do not consume the routine active-work check interval', async () => {
  const f = fixture(); await tick();
  f.at(100000); f.queue.activity(f.job, { waitingFor: 'permission' });
  f.at(1000000); f.queue.checkInactivity();
  assert.equal(f.queue.status(f.job.id).lastStatusCheck, null);
  f.queue.activity(f.job, { waitingFor: 'planner response' });
  f.at(2000000); f.queue.checkInactivity();
  assert.equal(f.queue.status(f.job.id).lastStatusCheck, null);
  f.queue.activity(f.job, { waitingFor: 'model response' });
  // Seven minutes of model response after the last activity: active time and silence both reach the interval.
  f.at(2420000); f.queue.checkInactivity();
  assert.equal(f.queue.status(f.job.id).lastStatusCheck.at, 2420000);
  f.finish(); await f.run;
});

test('the real monitor requests status without aborting the worker and cleans up after completion', { timeout: 1000 }, async () => {
  const queue = new MultiTasks({ checkIntervalMs: 10, pollMs: 2 });
  let timer;
  const run = queue.run('coder', ['code'], job => {
    queue.activity(job, { phase: 'running', waitingFor: 'model response' });
    return new Promise(resolve => queue.attachUpdates(job, () => {
      assert.equal(job.controller.signal.aborted, false);
      resolve('still healthy');
    }));
  });
  try {
    assert.equal(await Promise.race([run, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('monitor never fired')), 500);
    })]), 'still healthy');
    assert.equal(queue.status()[0].phase, 'completed');
    assert.equal(queue.timer, null);
  } finally { clearTimeout(timer); queue.abort(); }
});

test('routine checks do not add instructions after the final report is accepted', async () => {
  const f = fixture(); await tick();
  f.job.acceptingUpdates = false;
  f.at(420000); f.queue.checkInactivity();
  assert.equal(f.queue.status(f.job.id).pendingUpdates, 0);
  assert.equal(f.job.controller.signal.aborted, false);
  f.finish(); await f.run;
});

test('a member at work gets no status check; one silent for seven minutes does', async () => {
  const f = fixture(); await tick();
  const messages = [];
  f.queue.attachUpdates(f.job, message => messages.push(message));
  // A tool result at 6 min: at 7 min the member has been quiet for only 1 min.
  f.at(360000); f.queue.activity(f.job, { phase: 'running', waitingFor: 'model response' });
  f.at(420000); f.queue.checkInactivity();
  assert.equal(messages.length, 0);
  // Silent from 6 min to 13 min: asked once.
  f.at(780000); f.queue.checkInactivity();
  assert.equal(messages.length, 1);
  assert.match(messages[0], /Routine status check/);
  f.finish('done'); await f.run;
});
