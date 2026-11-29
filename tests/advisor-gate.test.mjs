// Advisor mode: the coder's first file change waits for its first question; delegate returns "still working" before
// the MCP tool timeout, and mcp__multi__wait collects the report.
import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

const runs = [];
const delays = new Map();   // model → ms before its result
mock.module('@anthropic-ai/claude-agent-sdk', { namedExports: {
  query: ({ prompt, options }) => {
    const run = { prompt, options };
    runs.push(run);
    return {
      close() {},
      async getContextUsage() { return { totalTokens: 1, maxTokens: 100000 }; },
      async *[Symbol.asyncIterator]() {
        const queue = typeof prompt === 'string' ? null : prompt[Symbol.asyncIterator]();
        run.input = queue ? (await queue.next()).value : prompt;
        yield { type: 'system', subtype: 'init', session_id: 'sdk-' + options.model };
        if (delays.get(options.model)) await new Promise((r) => setTimeout(r, delays.get(options.model)));
        yield { type: 'result', result: `report of ${options.model}`, is_error: false };
      },
    };
  },
  createSdkMcpServer: (options) => options,
  tool: (name, _description, _schema, callback) => ({ name, callback }),
} });
mock.module('electron', { namedExports: { app: { getPath: () => '/tmp' }, shell: {}, safeStorage: {} } });
const { MultiTeam } = await import('../src/multi.js');

const team = ({ planMode = 'advisor', delegateWaitMs } = {}) => {
  const t = new MultiTeam({
    reviewReports: false, delegateWaitMs,
    multi: { name: 'T', members: [
      { provider: 'opus', roles: ['planning', 'code-planning'], planMode },
      { provider: 'qwen', roles: ['code'] },
    ] },
    nameOf: (id) => ({ opus: 'Opus', qwen: 'Qwen' })[id],
    memberEnv: async (id) => ({ env: {}, model: id + '-model' }),
    cwd: '/test/project',
  });
  t.session = { emit() {} };
  return t;
};
const tools = (t) => Object.fromEntries(t.mcpServer().tools.map((x) => [x.name, x.callback]));

test('advisor mode: Write and Edit are refused until the coder asked once; Read is not', async () => {
  const t = team();
  const planning = t.planningFor(t.multi.members[1], 'Fix it', 'code');
  assert.match(planning.gate('Write'), /Before your first file change, ask Opus with mcp__planner__ask_code_planner/);
  assert.match(planning.gate('Edit'), /required once per task/);
  assert.equal(planning.gate('Read'), null);
  assert.equal(planning.gate('Bash'), null);
  await planning.tools[0].callback({ question: 'Plan: A or B?' });
  assert.equal(planning.gate('Write'), null);
  assert.match(planning.prompt, /always once, after you have read the task's files and before your first file change/);
});

test('a failed first question still unlocks edits (an unreachable advisor must not block the coder)', async () => {
  const t = team();
  t.memberEnv = async () => { throw new Error('advisor down'); };
  const planning = t.planningFor(t.multi.members[1], 'Fix it', 'code');
  const reply = await planning.tools[0].callback({ question: 'Q' });
  assert.equal(reply.isError, true);
  assert.equal(planning.gate('Edit'), null);
});

test('plan mode has no gate', () => {
  const t = team({ planMode: 'plan' });
  const planning = t.planningFor(t.multi.members[1], 'Fix it', 'code');
  assert.equal(planning.gate, null);
});

test('the coder\'s PreToolUse hook denies Write before the first question', async () => {
  const t = team();
  runs.length = 0;
  await tools(t).delegate({ member: 'Qwen', task: 'Fix cart.js' });
  const coder = runs.find((r) => r.options.mcpServers?.planner);
  const hook = coder.options.hooks.PreToolUse[0].hooks[0];
  const denied = await hook({ tool_name: 'Write', tool_input: { file_path: '/test/project/a.js', content: 'x' } });
  assert.equal(denied.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(denied.hookSpecificOutput.permissionDecisionReason, /ask Opus/);
  const read = await hook({ tool_name: 'Read', tool_input: { file_path: '/test/project/a.js' } });
  assert.notEqual(read.hookSpecificOutput?.permissionDecision, 'deny');
});

test('delegate returns "still working" before the tool timeout; wait collects the report', async () => {
  const t = team({ planMode: 'plan', delegateWaitMs: 40 });
  delays.set('qwen-model', 150);
  const { delegate, wait } = tools(t);
  const first = await delegate({ member: 'Qwen', task: 'Long task', plan: { steps: ['do it'] } });
  assert.ok(!first.isError);
  const id = /mcp__multi__wait with id "([^"]+)"/.exec(first.content[0].text)?.[1];
  assert.ok(id, first.content[0].text);
  assert.match(first.content[0].text, /still working/);
  let reply = await wait({ id });
  while (/still working/.test(reply.content[0].text)) reply = await wait({ id });
  assert.match(reply.content[0].text, /^Report from Qwen( \(the task took \d+ min\))?:\nreport of qwen-model/);
  const again = await wait({ id });
  assert.match(again.content[0].text, /No report is pending/);
  delays.delete('qwen-model');
});

test('a quick task still returns its report directly', async () => {
  const t = team({ planMode: 'plan' });
  const reply = await tools(t).delegate({ member: 'Qwen', task: 'Short', plan: { steps: ['do it'] } });
  assert.match(reply.content[0].text, /^Report from Qwen( \(the task took \d+ min\))?:\nreport of qwen-model/);
});
