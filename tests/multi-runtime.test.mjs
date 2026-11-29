import test, { mock } from 'node:test';
import assert from 'node:assert/strict';

mock.module('@anthropic-ai/claude-agent-sdk', { namedExports: {
  query: () => { throw new Error('unexpected live model call'); },
  createSdkMcpServer: options => options,
  tool: (name, description, schema, callback) => ({ name, description, schema, callback }),
} });
const { MultiTeam } = await import('../src/multi.js');

const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
};
function fixture({ queryFactory, planner = false, dual = false, telemetryTimeoutMs = 5 } = {}) {
  const events = [], runs = [];
  const defaultQuery = ({ prompt, options }) => {
    const run = { prompt, options };
    runs.push(run);
    return {
      getContextUsage: async () => ({ totalTokens: 10, maxTokens: 100000 }),
      async *[Symbol.asyncIterator]() {
        run.input = typeof prompt === 'string' ? prompt : (await prompt[Symbol.asyncIterator]().next()).value.message.content;
        yield { type: 'system', subtype: 'init', session_id: options.model + '-session' };
        yield { type: 'assistant', message: { content: [] } };
        yield { type: 'result', result: 'observed output', is_error: false };
      },
    };
  };
  const team = new MultiTeam({
    multi: { name: 'Test', members: [
      { provider: 'lead', roles: ['planning', ...(planner ? ['code-planning', 'model3d-planning'] : [])] },
      { provider: 'worker', roles: ['code', ...(dual ? ['model3d'] : [])] },
    ] },
    nameOf: id => id,
    cwd: '/test/project',
    taskOptions: { pollMs: 0, telemetryTimeoutMs },
    memberEnv: async id => ({ env: {}, model: id, queryFactory: queryFactory || defaultQuery }),
  });
  team.session = { emit: e => events.push(e), askPermission: async () => ({ behavior: 'allow' }) };
  return { team, member: team.multi.members[1], events, runs };
}

test('explicit supplied plan skips only code planning; placeholders still consult', async () => {
  const { team, member, runs } = fixture({ planner: true });
  await team.run(member, 'Change cart', { plan: '1. Read cart callers. 2. Update total and test checkout.', stage: 'core', verification: 'checkout total' });
  assert.equal(runs.length, 1);
  assert.match(runs[0].input, /Supplied implementation plan\nThis is the skeleton: [^\n]*do it your way/);
  assert.match(runs[0].input, /Current stage\ncore/);
  assert.match(runs[0].input, /Required verification\ncheckout total/);
  await team.run(member, 'Change cart', { plan: 'none yet' });
  assert.equal(runs.length, 3);
  assert.equal(runs[1].options.model, 'lead');
});

test('legacy inline plan avoids a duplicate call; explicit code domain excludes unrelated 3D planning', async () => {
  const { team, member, runs } = fixture({ planner: true, dual: true });
  await team.run(member, 'Change cart. Implementation plan: 1. Read cart. 2. Fix total.', { domain: 'code' });
  assert.equal(runs.length, 1);
  await team.run(member, 'Build tent mesh', { domain: 'model3d' });
  assert.equal(runs.length, 3);
  assert.match(runs[1].input, /3D modeling task/);
});

test('structured delegate plan reaches worker without consulting the planner', async () => {
  const { team, runs } = fixture({ planner: true });
  const delegate = team.mcpServer().tools.find(t => t.name === 'delegate');
  const result = await delegate.callback({member:'worker', task:'Build the physical core',
    plan:{steps:['Measure engine units', 'Implement suspension'],checks:['Finite state']},stage:'core'});
  assert.equal(result.isError, undefined);
  assert.equal(runs.length, 1);
  assert.match(runs[0].input, /1\. Measure engine units/);
  assert.match(runs[0].input, /Finite state/);
});
test('benchmark bare-number plan does not trigger another planner', async () => {
  const { team, member, runs } = fixture({ planner: true });
  await team.run(member, 'Build simulation. Implementation plan: 1 establish physics. 2 Build renderer.');
  assert.equal(runs.length, 1);
});

test('never-resolving optional context telemetry cannot prevent a report', { timeout: 1000 }, async () => {
  const { team, member } = fixture({ queryFactory: ({ prompt }) => ({
    getContextUsage: () => new Promise(() => {}),
    async *[Symbol.asyncIterator]() {
      await prompt[Symbol.asyncIterator]().next();
      yield { type: 'assistant', message: { content: [] } };
      yield { type: 'result', result: 'actual completed result', is_error: false };
    },
  }) });
  assert.match(await team.run(member, 'Do one stage'), /actual completed result/);
  assert.equal(team.tasks.status()[0].phase, 'completed');
  assert.equal(team.tasks.timer, null);
});

test('status/cancel tools cancel queued delegates without running a second model', async () => {
  const gate = deferred();
  let calls = 0;
  const { team, member } = fixture({ queryFactory: ({ prompt }) => {
    calls++;
    return {
      getContextUsage: async () => null,
      async *[Symbol.asyncIterator]() {
        await prompt[Symbol.asyncIterator]().next();
        await gate.promise;
        yield { type: 'result', result: 'done', is_error: false };
      },
    };
  } });
  const first = team.run(member, 'first');
  const second = team.run(member, 'second');
  const rejected = assert.rejects(second, /cancelled/);
  await tick();
  const tools = team.mcpServer().tools;
  const status = tools.find(t => t.name === 'status');
  const cancel = tools.find(t => t.name === 'cancel');
  const list = JSON.parse((await status.callback({})).content[0].text);
  assert.deepEqual(list.map(j => j.phase), ['running', 'queued']);
  await cancel.callback({ id: list[1].id });
  await rejected;
  assert.equal(calls, 1);
  gate.resolve(); await first;
});

test('permission and real tool-result state remain distinct from test success', async () => {
  const { team, member, events } = fixture({ queryFactory: ({ prompt, options }) => ({
    getContextUsage: async () => null,
    async *[Symbol.asyncIterator]() {
      await prompt[Symbol.asyncIterator]().next();
      yield { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', id: 'tool-1', input: { command: 'npm test' } }] } };
      await options.canUseTool('Bash', {}, {});
      yield { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tool-1', is_error: true, content: 'exit 1' }] } };
      yield { type: 'result', result: 'tests failed; needs work', is_error: false };
    },
  }) });
  await team.run(member, 'Check');
  assert.ok(events.some(e => e.task?.waitingFor === 'permission'));
  const task = team.tasks.status()[0];
  assert.equal(task.lastTool, 'Bash');
  assert.equal(task.lastToolResult.id, 'tool-1');
  assert.equal(task.lastToolResult.isError, true);
  assert.equal(task.lastToolResult.exitCode, 1);
  assert.equal(task.lastCommandResult.summary, 'exit 1');
  assert.match(task.result, /tests failed/);
});

test('parallel tool results retain command identity and wait for remaining tools', async () => {
  const { team, member, events } = fixture({ queryFactory: ({prompt}) => ({
    getContextUsage: async () => null,
    async *[Symbol.asyncIterator]() {
      await prompt[Symbol.asyncIterator]().next();
      yield {type:'assistant',message:{content:[
        {type:'tool_use',name:'Bash',id:'cmd',input:{command:'npm test'}},
        {type:'tool_use',name:'Read',id:'read',input:{file_path:'/test/source.js'}}]}};
      yield {type:'user',message:{content:[{type:'tool_result',tool_use_id:'cmd',content:'FAIL checkout\nExit: 1',is_error:false}]}};
      yield {type:'user',message:{content:[{type:'tool_result',tool_use_id:'read',content:'source text'}]}};
      yield {type:'result',result:'reported command failure',is_error:false};
    }
  })});
  await team.run(member,'Check independent tools');
  const during=events.find(e=>e.task?.lastCommandResult?.exitCode===1);
  assert.equal(during.task.waitingFor,'tool');
  const done=team.tasks.status()[0];
  assert.equal(done.lastCommand,'npm test');
  assert.equal(done.lastCommandResult.exitCode,1);
  assert.equal(done.lastToolResult.tool,'Read');
});

test('a planner waits for an existing context compression on its provider', async () => {
  const { team, member, runs } = fixture({ planner: true });
  const gate = deferred();
  team.fitting.set('lead', gate.promise);
  const run = team.run(member, 'Plan the cart');
  await tick();
  assert.equal(runs.length, 0);
  gate.resolve();
  await run;
  assert.equal(runs.length, 2);
});

test('cancelling during planning aborts consultation and never launches the coder', async () => {
  const models = [];
  const { team, member } = fixture({ planner: true, queryFactory: ({ options }) => {
    models.push(options.model);
    return {
      async *[Symbol.asyncIterator]() {
        await new Promise(resolve => {
          if (options.abortController.signal.aborted) resolve();
          else options.abortController.signal.addEventListener('abort', resolve, { once: true });
        });
        throw new Error('aborted planner');
      },
    };
  } });
  const run = team.run(member, 'Implement a cart');
  const rejected = assert.rejects(run, /cancelled/);
  await tick();
  team.tasks.cancel('task-1');
  await rejected;
  assert.deepEqual(models, ['lead']);
  assert.ok(team.tasks.status().every(t => t.phase === 'cancelled'));
});

test('multi diagnostics need no approval while ordinary tools keep their permission gate', async () => {
  const { AgentSession } = await import('../src/sessions.js');
  const events = [];
  const session = { pendingPermissions: new Map(), emit: e => events.push(e) };
  for (const tool of ['mcp__multi__delegate', 'mcp__multi__status', 'mcp__multi__cancel', 'mcp__multi__update_task', 'mcp__task__checkpoint']) {
    const result = await AgentSession.prototype.askPermission.call(session, tool, {}, {});
    assert.equal(result.behavior, 'allow');
  }
  const pending = AgentSession.prototype.askPermission.call(session, 'Bash', { command: 'npm test' }, {});
  assert.equal(events[0].type, 'permission_request');
  assert.equal(session.pendingPermissions.size, 1);
  session.pendingPermissions.values().next().value({ behavior: 'deny' });
  assert.equal((await pending).behavior, 'deny');
});

test('workflow keeps early integration and full final acceptance explicit', () => {
  const { team } = fixture();
  const guidance = team.mcpServer().tools.find(t => t.name === 'delegate').description;
  assert.match(guidance, /One bounded stage per call/);
  assert.match(guidance, /minimal integration/);
  assert.match(guidance, /finite HUD values/);
  assert.match(guidance, /Keep final acceptance checks/);
  assert.match(guidance, /queue, not update active work/);
});
