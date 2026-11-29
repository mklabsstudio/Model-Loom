import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
mock.module('@anthropic-ai/claude-agent-sdk', { namedExports: {
  query: () => { throw new Error('unexpected live model call'); },
  createSdkMcpServer: options => options,
  tool: (name, description, schema, callback) => ({ name, description, schema, callback }),
} });
const { MultiTeam } = await import('../src/multi.js');
const { ToolAccess } = await import('../src/tool-profile.js');
const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const plan = { steps: ['Probe one native library mechanism in the browser'] };
const apiError = (text, status = 503, attempt = 1) => ({ type: 'system', subtype: 'api_error',
  error: { status, message: text }, retryAttempt: attempt, maxRetries: 9, retryInMs: 544 });
function fixture(queryFactory, extra = {}) {
  const events = [];
  const team = new MultiTeam({
    multi: { name: 'Test', members: [
      { provider: 'lead', roles: ['planning', 'code-planning'] },
      { provider: 'worker', roles: ['code'] },
    ] },
    nameOf: id => id, cwd: '/test/project',
    taskOptions: { pollMs: 0, telemetryTimeoutMs: 5, ...(extra.taskOptions || {}) },
    memberEnv: async id => ({ env: {}, model: id, queryFactory, ...(extra.toolAccess ? { toolAccess: extra.toolAccess } : {}) }),
  });
  team.session = { emit: e => events.push(e), askPermission: async () => ({ behavior: 'allow' }) };
  return { team, events, worker: team.multi.members[1] };
}

test('checkpoint server survives real prepare and later lazy-group loading in the worker', async () => {
  let effective;
  const access = new ToolAccess({ groups: {
    browser: async () => ({ servers: { browser: {} }, names: ['browser_navigate'] }),
    remote: async () => ({ servers: { remote: {} }, names: ['bridge_status'] }),
  } });
  const { team, worker } = fixture(({ prompt, options }) => {
    effective = options.mcpServers;
    return {
      setMcpServers: async servers => { effective = servers; return { errors: {} }; },
      getContextUsage: async () => null,
      async *[Symbol.asyncIterator]() {
        await prompt[Symbol.asyncIterator]().next();
        assert.ok(effective.task, 'prepare must preserve the task server');
        let checkpoint = effective.task.tools.find(t => t.name === 'checkpoint');
        const first = await checkpoint.callback({ criterion: 'contact', outcome: 'passed', evidence: 'contact=true' });
        assert.equal(first.isError, undefined);
        await access.enable('remote');
        assert.ok(effective.task, 'subsequent group loading must preserve the task server');
        checkpoint = effective.task.tools.find(t => t.name === 'checkpoint');
        const second = await checkpoint.callback({ criterion: 'suspension', outcome: 'passed', evidence: 'travel=0.1m' });
        assert.equal(second.isError, undefined);
        yield { type: 'result', result: 'probe complete', is_error: false };
      },
    };
  }, { toolAccess: access });
  await team.run(worker, 'browser smoke check', { plan });
  assert.equal(team.tasks.status()[0].lastCheckpoint.criterion, 'suspension');
});

test('API retries are visible but do not advance useful activity, and success clears the retry state', async () => {
  let now = 0;
  const { team, worker, events } = fixture(({ prompt }) => ({
    getContextUsage: async () => null,
    async *[Symbol.asyncIterator]() {
      await prompt[Symbol.asyncIterator]().next();
      yield { type: 'assistant', message: { content: [{ type: 'text', text: 'probing terrain' }] } };
      now = 100;
      yield apiError('engine stopped unexpectedly; next request restarts it');
      let status = team.tasks.status('task-1');
      assert.equal(status.waitingFor, 'server retry');
      assert.equal(status.serverRetrying, true);
      assert.equal(status.lastUsefulActivityAt, 0);
      assert.equal(status.lastActivityAt, 0);
      assert.equal(status.lastServerError.status, 503);
      assert.equal(status.lastServerError.attempt, 1);
      now = 200;
      yield { type: 'user', message: { content: [{ type: 'text', text: 'Please check status' }] } };
      assert.equal(team.tasks.status('task-1').lastUsefulActivityAt, 0, 'queued clarification is not model progress');
      now = 1000;
      yield apiError('temporary upstream failure', 500, 2);
      status = team.tasks.status('task-1');
      assert.equal(status.lastUsefulActivityAt, 0);
      assert.equal(status.lastServerError.attempt, 2);
      now = 1100;
      yield { type: 'assistant', message: { content: [{ type: 'text', text: 'server recovered' }] } };
      status = team.tasks.status('task-1');
      assert.equal(status.serverRetrying, false);
      assert.equal(status.waitingFor, 'model response');
      assert.equal(status.lastUsefulActivityAt, 1100);
      yield { type: 'result', result: 'completed after recovery', is_error: false };
    },
  }), { taskOptions: { now: () => now } });
  await team.run(worker, 'Probe', { plan });
  assert.ok(events.some(e => e.task?.serverRetrying && e.task.lastServerError?.status === 503));
  assert.equal(team.tasks.status()[0].phase, 'completed');
});

test('memory-allocation failure stops futile SDK retries, preserves evidence and locks until exit', async () => {
  const failed = deferred(), release = deferred();
  let executions = 0, nextStarted = false;
  const { team, worker } = fixture(({ prompt, options }) => ({
    getContextUsage: async () => null,
    async *[Symbol.asyncIterator]() {
      executions++;
      await prompt[Symbol.asyncIterator]().next();
      if (executions > 1) { nextStarted = true; yield { type: 'result', result: 'next stage', is_error: false }; return; }
      await options.mcpServers.task.tools[0].callback({ criterion: 'contact', outcome: 'passed', evidence: 'contact=true' });
      yield apiError("prefill: cannot allocate the CPU experts' activations", 500);
      failed.resolve();
      await release.promise;
      assert.equal(options.abortController.signal.aborted, true);
      throw new Error('SDK abort');
    },
  }));
  const run = team.run(worker, 'Probe', { plan });
  const rejected = assert.rejects(run, /cannot allocate.*activations/);
  const next = team.run(worker, 'Next explicit stage', { plan });
  await failed.promise;
  const status = team.tasks.status('task-1');
  assert.equal(status.phase, 'cancelling');
  assert.equal(status.lastServerError.kind, 'resource');
  assert.equal(status.lastCheckpoint.evidence, 'contact=true');
  assert.equal(nextStarted, false);
  release.resolve(); await rejected; await next;
  assert.equal(team.tasks.status('task-1').phase, 'failed');
  assert.match(team.tasks.status('task-1').error, /cannot allocate/);
  assert.equal(team.tasks.status('task-1').lastCheckpoint.evidence, 'contact=true');
  assert.equal(team.tasks.timer, null);
});

test('read-only planner API errors are observable instead of being reported as healthy planning', async () => {
  const ready = deferred(), release = deferred();
  const { team, worker } = fixture(({ prompt, options }) => ({
    getContextUsage: async () => null,
    async *[Symbol.asyncIterator]() {
      if (options.model === 'lead') {
        yield apiError('temporary planner upstream failure', 503, 2);
        ready.resolve(); await release.promise;
        yield { type: 'result', result: 'Use a native wheel joint', is_error: false };
      } else {
        await prompt[Symbol.asyncIterator]().next();
        yield { type: 'result', result: 'core complete', is_error: false };
      }
    },
  }));
  const run = team.run(worker, 'Choose a native mechanism');
  await ready.promise;
  try {
    const child = team.tasks.status().find(t => t.parentId === 'task-1');
    assert.equal(child.serverRetrying, true);
    assert.equal(child.lastServerError.attempt, 2);
    assert.equal(child.waitingFor, 'server retry');
  } finally { release.resolve(); await run; }
});

test('routine monitoring exposes a server retry without feeding another prompt into the failed request', async () => {
  let now = 0;
  const ready = deferred(), release = deferred();
  const { team, worker } = fixture(({ prompt }) => ({
    getContextUsage: async () => null,
    async *[Symbol.asyncIterator]() {
      await prompt[Symbol.asyncIterator]().next();
      yield apiError('temporary server failure', 503);
      ready.resolve(); await release.promise;
      yield { type: 'result', result: 'server recovered', is_error: false };
    },
  }), { taskOptions: { now: () => now } });
  const run = team.run(worker, 'Probe', { plan }); await ready.promise;
  try {
    const job = team.tasks.jobs.get('task-1');
    const notices = [];
    team.tasks.attachUpdates(job, text => notices.push(text));
    now = 500000; team.tasks.checkInactivity();
    assert.equal(notices.length, 0);
    assert.equal(team.tasks.status()[0].lastStatusCheck.serverRetrying, true);
    assert.equal(team.tasks.status()[0].lastUsefulActivityAt, 0);
  } finally { release.resolve(); await run; }
});

test('a resource-failed planning pass returns its error instead of silently starting an unplanned build', async () => {
  let coderStarted = false;
  const { team, worker } = fixture(({ prompt, options }) => ({
    getContextUsage: async () => null,
    async *[Symbol.asyncIterator]() {
      if (options.model === 'lead') {
        yield apiError("prefill: cannot allocate the CPU experts' activations", 500);
        throw new Error('SDK abort');
      } else {
        coderStarted = true;
        await prompt[Symbol.asyncIterator]().next();
        yield { type: 'result', result: 'should not build without a plan', is_error: false };
      }
    },
  }));
  await assert.rejects(team.run(worker, 'Choose a core architecture'), /cannot allocate/);
  assert.equal(coderStarted, false);
  assert.equal(team.tasks.status('task-1').phase, 'failed');
  assert.equal(team.tasks.timer, null);
});
test('ordinary errors about allocating a port are not mistaken for model memory exhaustion', async () => {
  const { team, worker } = fixture(({ prompt, options }) => ({
    getContextUsage: async () => null,
    async *[Symbol.asyncIterator]() {
      await prompt[Symbol.asyncIterator]().next();
      yield apiError('cannot allocate a port', 500);
      assert.equal(options.abortController.signal.aborted, false);
      yield { type: 'assistant', message: { content: [] } };
      yield { type: 'result', result: 'recovered', is_error: false };
    },
  }));
  await team.run(worker, 'Probe', { plan });
  assert.equal(team.tasks.status()[0].phase, 'completed');
});
test('a slow healthy model is never aborted solely because seven minutes passed', async () => {
  let now = 0;
  const ready = deferred(), release = deferred();
  const { team, worker } = fixture(({ prompt, options }) => ({
    getContextUsage: async () => null,
    async *[Symbol.asyncIterator]() {
      await prompt[Symbol.asyncIterator]().next(); ready.resolve(); await release.promise;
      assert.equal(options.abortController.signal.aborted, false);
      yield { type: 'result', result: 'slow but healthy', is_error: false };
    },
  }), { taskOptions: { now: () => now } });
  const run = team.run(worker, 'Slow stage', { plan }); await ready.promise;
  now = 3600000; team.tasks.checkInactivity();
  release.resolve();
  assert.match(await run, /slow but healthy/);
});
