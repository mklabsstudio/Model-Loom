import test, { mock } from 'node:test';
import assert from 'node:assert/strict';

mock.module('@anthropic-ai/claude-agent-sdk', { namedExports: {
  query: () => { throw new Error('unexpected live model call'); },
  createSdkMcpServer: options => options,
  tool: (name, description, schema, callback) => ({ name, description, schema, callback }),
} });
const { MultiTasks } = await import('../src/multi-tasks.js');
const { MultiTeam } = await import('../src/multi.js');
const { guardRepeats } = await import('../src/sessions.js');
const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };

function queueFixture(options = {}) {
  let now = 0;
  const events = [], gate = deferred();
  const queue = new MultiTasks({ now: () => now, pollMs: 0, checkIntervalMs: 60,
    emit: e => events.push(e), ...options });
  let job;
  const run = queue.run('coder', ['code'], j => { job = j; queue.activity(j, { phase: 'running', waitingFor: 'model response' }); return gate.promise; });
  return { queue, events, gate, run, get job() { return job; }, at(t) { now = t; } };
}

test('repeated Multi AI status polling stays allowed while repeated writes are refused', () => {
  const guard = guardRepeats();
  for (const name of ['mcp__multi__status', 'mcp__task__checkpoint']) {
    for (let i = 0; i < 8; i++) assert.deepEqual(guard.check({ tool_name: name, tool_input: { id: 'task-1' } }), {});
  }
  const write = { tool_name: 'Edit', tool_input: { file_path: '/p.js', old_string: 'a', new_string: 'b' } };
  guard.check(write); guard.check(write);
  assert.equal(guard.check(write).hookSpecificOutput.permissionDecision, 'deny');
});











test('permission waits do not consume active monitoring time', async () => {
  const f = queueFixture(); await tick();
  f.at(40); f.queue.activity(f.job, { waitingFor: 'permission' });
  f.at(1000); f.queue.checkInactivity();
  assert.equal(f.queue.status(f.job.id).lastStatusCheck, null);
  f.queue.activity(f.job, { waitingFor: 'tool' });
  f.at(1010); f.queue.checkInactivity();
  assert.equal(f.queue.status(f.job.id).activeMs, 50);
  f.gate.resolve(); await f.run;
});

test('queued updates are delivered in order, never create another worker, and terminal jobs reject updates', async () => {
  const f = queueFixture(); await tick();
  const other = f.queue.run('coder', ['code'], j => {
    const received = [];
    f.queue.attachUpdates(j, message => received.push(message));
    return received;
  });
  assert.equal(f.queue.updateTask('task-2', 'Keep mobile jeep visible').delivery, 'pending');
  assert.equal(f.queue.updateTask('task-2', 'Do not rerun desktop journey').delivery, 'pending');
  const live = [];
  f.queue.attachUpdates(f.job, message => live.push(message));
  assert.equal(f.queue.updateTask('task-1', 'Return current measurements').delivery, 'delivered');
  assert.deepEqual(live, ['Return current measurements']);
  assert.equal(f.queue.status().length, 2);
  f.gate.resolve(); await f.run;
  assert.deepEqual(await other, ['Keep mobile jeep visible', 'Do not rerun desktop journey']);
  assert.equal(f.queue.updateTask('task-1', 'late').accepted, false);
  assert.equal(f.queue.updateTask('missing', 'late').accepted, false);
});

test('planner waits and queue time are excluded from active monitoring time', async () => {
  const f = queueFixture(); await tick();
  f.at(20); f.queue.activity(f.job, { phase: 'tool', waitingFor: 'planner response' });
  f.at(1000); f.queue.checkInactivity();
  assert.equal(f.queue.status(f.job.id).lastStatusCheck, null);
  f.queue.activity(f.job, { phase: 'running', waitingFor: 'model response' });
  f.at(1010); f.queue.checkInactivity();
  assert.equal(f.queue.status(f.job.id).activeMs, 30);
  f.gate.resolve(); await f.run;
});

test('cancelled jobs discard pending clarifications and cannot be revived by updates', async () => {
  const f = queueFixture(); await tick();
  const rejected = assert.rejects(f.run, /cancelled/);
  f.queue.updateTask(f.job.id, 'pending instruction');
  f.queue.cancel(f.job.id);
  assert.equal(f.queue.updateTask(f.job.id, 'late instruction').accepted, false);
  f.gate.resolve(); await rejected;
  assert.equal(f.queue.status(f.job.id).pendingUpdates, 0);
});



function teamFixture(queryFactory, options = {}) {
  const team = new MultiTeam({
    multi: { name: 'Test', members: [
      { provider: 'lead', roles: ['planning', 'code-planning'] },
      { provider: 'worker', roles: ['code'] },
    ] },
    nameOf: id => id, cwd: '/test/project', taskOptions: { pollMs: 0, telemetryTimeoutMs: 5, ...options },
    memberEnv: async id => ({ env: {}, model: id, queryFactory }),
  });
  team.session = { emit() {}, askPermission: async () => ({ behavior: 'allow' }) };
  return team;
}

test('update_task reaches the active SDK input and checkpoint records the current worker evidence', async () => {
  const ready = deferred(), release = deferred();
  let inputs = [], options;
  const team = teamFixture(({ prompt, options: opts }) => {
    options = opts;
    return { getContextUsage: async () => null, async *[Symbol.asyncIterator]() {
      const iter = prompt[Symbol.asyncIterator]();
      inputs.push((await iter.next()).value.message.content);
      ready.resolve();
      await release.promise;
      inputs.push((await iter.next()).value.message.content);
      const checkpoint = opts.mcpServers.task.tools.find(t => t.name === 'checkpoint');
      assert.ok(checkpoint);
      const result = await checkpoint.callback({ criterion: 'suspension', outcome: 'passed', evidence: 'measured travel 0.08m' });
      assert.equal(result.isError, undefined);
      yield { type: 'result', result: 'bounded stage complete', is_error: false };
    } };
  });
  const run = team.run(team.multi.members[1], 'Build physics only', { plan: { steps: ['Use native wheel joints'] } });
  await ready.promise;
  const update = team.mcpServer().tools.find(t => t.name === 'update_task');
  assert.ok(update, 'lead must have a non-queuing update tool');
  const sent = await update.callback({ id: 'task-1', message: 'Inspect mobile before more artwork' });
  assert.equal(JSON.parse(sent.content[0].text).delivery, 'delivered');
  release.resolve(); await run;
  assert.match(inputs[0], /Build physics only/);
  assert.match(inputs[1], /Inspect mobile before more artwork/);
  assert.equal(team.tasks.status().length, 1);
  assert.equal(team.tasks.status()[0].lastCheckpoint.evidence, 'measured travel 0.08m');
  const late = await options.mcpServers.task.tools[0].callback({ criterion: 'late', outcome: 'passed', evidence: 'late result' });
  assert.equal(late.isError, true);
});

test('a clarification is rejected once the final report is accepted, even while telemetry is finishing', async () => {
  const ready = deferred(), release = deferred();
  const team = teamFixture(({ prompt }) => ({
    getContextUsage() { ready.resolve(); return release.promise; },
    async *[Symbol.asyncIterator]() {
      await prompt[Symbol.asyncIterator]().next();
      yield { type: 'result', result: 'stage finished', is_error: false };
    },
  }), { telemetryTimeoutMs: 1000 });
  const run = team.run(team.multi.members[1], 'One stage', { plan: { steps: ['Read one file'] } });
  await ready.promise;
  try {
    const update = team.tasks.updateTask('task-1', 'This message cannot be consumed now');
    assert.equal(update.accepted, false);
  } finally { release.resolve(null); await run; }
});

test('a worker consulting the planner pauses only its own monitoring clock', async () => {
  let now = 0;
  const team = teamFixture(({ prompt, options }) => ({
    getContextUsage: async () => null,
    async *[Symbol.asyncIterator]() {
      if (options.model === 'lead') {
        const parent = team.tasks.status('task-1');
        assert.equal(parent.waitingFor, 'planner response');
        now = 1000; team.tasks.checkInactivity();
        assert.equal(team.tasks.status('task-1').lastStatusCheck, null);
        yield { type: 'result', result: 'Use native wheel joints', is_error: false };
      } else {
        await prompt[Symbol.asyncIterator]().next();
        const answer = await options.mcpServers.planner.tools[0].callback({ question: 'Which built-in joint fits suspension?' });
        assert.equal(answer.isError, undefined, answer.content[0].text);
        assert.match(answer.content[0].text, /Use native wheel joints/);
        assert.equal(team.tasks.status('task-1').waitingFor, 'model response');
        yield { type: 'result', result: 'decision received', is_error: false };
      }
    },
  }), { now: () => now, checkIntervalMs: 100 });
  await team.run(team.multi.members[1], 'Build physics', { plan: { steps: ['Use native vehicle joints'] } });
  assert.equal(team.tasks.status('task-1').activeMs, 0);
});



test('a slow SDK worker receives an advisory status message and completes without restart', async () => {
  let now = 0;
  const ready = deferred(), release = deferred();
  let instruction;
  const team = teamFixture(({ prompt, options }) => ({
    getContextUsage: async () => null,
    async *[Symbol.asyncIterator]() {
      const input = prompt[Symbol.asyncIterator]();
      await input.next(); ready.resolve(); await release.promise;
      instruction = (await input.next()).value.message.content;
      assert.equal(options.abortController.signal.aborted, false);
      yield { type: 'result', result: 'slow stage completed normally', is_error: false };
    },
  }), { now: () => now, checkIntervalMs: 60 });
  const run = team.run(team.multi.members[1], 'Slow stage', { plan: { steps: ['Use native joints'] } });
  await ready.promise;
  now = 61; team.tasks.checkInactivity();
  now = 1000; team.tasks.checkInactivity();
  release.resolve();
  assert.match(await run, /slow stage completed normally/);
  assert.match(instruction, /Routine status check/);
  assert.equal(team.tasks.status().length, 1);
  assert.equal(team.tasks.status()[0].phase, 'completed');
  assert.equal(team.running.size, 0);
  assert.equal(team.tasks.timer, null);
});

test('the selected skill reference is available to a read-only planner without a Skill tool', async () => {
  const runs = [];
  const team = teamFixture(({ prompt, options }) => ({
    getContextUsage: async () => null,
    async *[Symbol.asyncIterator]() {
      runs.push({ input: typeof prompt === 'string' ? prompt : (await prompt[Symbol.asyncIterator]().next()).value.message.content, options });
      yield { type: 'result', result: 'one stage planned', is_error: false };
    },
  }));
  team.library = () => ({ skills: [{ tool: 'physics', path: '/test/skills/physics' }], rules: [] });
  const { brief } = team.assigned('Probe native wheel joints', { skills: ['physics'] });
  await team.run(team.multi.members[1], brief);
  assert.match(runs[0].input, /\/test\/skills\/physics\/SKILL\.md/);
  assert.deepEqual(runs[0].options.tools, ['Read', 'Glob', 'Grep']);
  assert.deepEqual(runs[0].options.skills, []);
  assert.match(runs[1].input, /\/test\/skills\/physics\/SKILL\.md/);
});



test('a member\'s streamed reply reaches its task status; a subagent\'s stream does not', async () => {
  let options, seen;
  const team = teamFixture(({ prompt, options: opts }) => {
    options = opts;
    return { getContextUsage: async () => null, async *[Symbol.asyncIterator]() {
      await prompt[Symbol.asyncIterator]().next();
      yield { type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: {} } };
      yield { type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', name: 'Write' } } };
      yield { type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"file_path":"/test/project/src/render.js","content":"abc' } } };
      yield { type: 'stream_event', parent_tool_use_id: 'sub-1', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', name: 'Bash' } } };
      seen = team.tasks.status()[0].stream;
      yield { type: 'result', result: 'done', is_error: false };
    } };
  });
  await team.run(team.multi.members[1], 'Write the renderer', { plan: { steps: ['one'] } });
  assert.equal(options.includePartialMessages, true);
  assert.equal(seen.tool, 'Write');
  assert.equal(seen.target, 'render.js');
  assert.equal(seen.maxOutput, 32000);
  assert.equal(team.tasks.status()[0].stream, null, 'a finished task shows no stream');
});

test('a member\'s fix-and-look rounds are limited through its PreToolUse hook and shown in its task', async () => {
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'looks-'));
  const decisions = [];
  let rounds;
  const team = teamFixture(({ prompt, options: opts }) => ({ getContextUsage: async () => null, async *[Symbol.asyncIterator]() {
    await prompt[Symbol.asyncIterator]().next();
    const hook = opts.hooks.PreToolUse[0].hooks[0];
    for (let i = 0; i < 6; i++) {
      // A real edit of a project file between looks (its time moves on), and a grep that changes nothing.
      fs.writeFileSync(path.join(dir, 'main.js'), `// ${i}`);
      const t = new Date(Date.now() + i * 1000); fs.utimesSync(path.join(dir, 'main.js'), t, t);
      await hook({ tool_name: 'Bash', tool_input: { command: 'grep -n x main.js' } });
      const out = await hook({ tool_name: 'mcp__page__page_check', tool_input: { url: dir + '/index.html' } });
      decisions.push(out?.hookSpecificOutput?.permissionDecision || 'allow');
    }
    rounds = team.tasks.status()[0].visualRounds;
    yield { type: 'result', result: 'done', is_error: false };
  } }));
  team.cwd = dir;
  try {
    await team.run(team.multi.members[1], 'Polish the visuals', { plan: { steps: ['one'] } });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  assert.deepEqual(decisions, ['allow', 'allow', 'allow', 'deny', 'allow', 'deny']);
  assert.equal(rounds, 4);
});

test('a task stopped from outside leaves a report for the lead\'s next message, once; one the lead cancels does not', async () => {
  const started = deferred();
  const team = teamFixture(({ prompt, options: opts }) => ({ getContextUsage: async () => null, async *[Symbol.asyncIterator]() {
    await prompt[Symbol.asyncIterator]().next();
    yield { type: 'assistant', message: { content: [{ type: 'text', text: 'Physics passes; now the renderer.' }] } };
    started.resolve();
    await new Promise((resolve) => opts.abortController.signal.addEventListener('abort', resolve, { once: true }));
    throw new Error('aborted');
  } }));
  const run = team.run(team.multi.members[1], 'Build it', { plan: { steps: ['one'] } });
  await started.promise;
  team.abort();
  await assert.rejects(run, /Task cancelled/);
  const [report, ...rest] = team.takeInterrupted();
  assert.equal(rest.length, 0);
  assert.match(report, /worker's task was stopped before its report/);
  assert.match(report, /Its last note: Physics passes; now the renderer\./);
  assert.deepEqual(team.takeInterrupted(), [], 'given once');

  const again = deferred();
  const team2 = teamFixture(({ prompt, options: opts }) => ({ getContextUsage: async () => null, async *[Symbol.asyncIterator]() {
    await prompt[Symbol.asyncIterator]().next();
    again.resolve();
    await new Promise((resolve) => opts.abortController.signal.addEventListener('abort', resolve, { once: true }));
    throw new Error('aborted');
  } }));
  const run2 = team2.run(team2.multi.members[1], 'Build it', { plan: { steps: ['one'] } });
  await again.promise;
  const cancel = team2.mcpServer().tools.find((t) => t.name === 'cancel');
  await cancel.callback({ id: 'task-1' });
  await assert.rejects(run2, /Task cancelled/);
  assert.deepEqual(team2.takeInterrupted(), []);
});

test('the coder\'s instructions carry the units, local-page and (on macOS) timeout rules', async () => {
  let append;
  const team = teamFixture(({ prompt, options: opts }) => ({ getContextUsage: async () => null, async *[Symbol.asyncIterator]() {
    append = opts.systemPrompt.append;
    await prompt[Symbol.asyncIterator]().next();
    yield { type: 'result', result: 'done', is_error: false };
  } }));
  await team.run(team.multi.members[1], 'Build it', { plan: { steps: ['one'] } });
  assert.match(append, /never multiply a pixel size by the pixels-per-unit scale/);
  assert.match(append, /Before expanding the scene, render one representative frame/);
  assert.match(append, /capture all required states, modes and viewport sizes as one final batch/);
  assert.match(append, /batch edits for one hypothesis and run one focused check/);
  assert.match(append, /Open a local page with mcp__page__page_check by its file path/);
  if (process.platform === 'darwin') assert.match(append, /there is no `timeout` command/);
});

test('a member\'s 4th one-off probe of its code gets the one-script hint through its PostToolUse hook', async () => {
  const contexts = [];
  let append;
  const team = teamFixture(({ prompt, options: opts }) => ({ getContextUsage: async () => null, async *[Symbol.asyncIterator]() {
    append = opts.systemPrompt.append;
    await prompt[Symbol.asyncIterator]().next();
    const hook = opts.hooks.PostToolUse[0].hooks[0];
    for (let i = 0; i < 5; i++) {
      const out = await hook({ tool_name: 'Bash', tool_input: { command: `node -e "const P=require('./js/physics.js'); console.log(P.step(${i}))"` }, tool_response: {} });
      contexts.push(out?.hookSpecificOutput?.additionalContext || null);
    }
    yield { type: 'result', result: 'done', is_error: false };
  } }));
  await team.run(team.multi.members[1], 'Build it', { plan: { steps: ['one'] } });
  assert.deepEqual(contexts.map(Boolean), [false, false, false, true, false]);
  assert.match(contexts[3], /ONE script with arguments/);
  assert.match(append, /Probing your own code: from the second look at the same part, put the setup in one script/);
});
