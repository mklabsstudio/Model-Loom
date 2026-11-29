// Probes of the Code planner advisor (planMode 'advisor'): edge cases of answers, errors and the activity log.
import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

const runs = [];
const scripted = new Map();
// Per model: what each run ends with, in order: a string (a normal result) or { is_error, result, subtype, noInit }.
const endings = new Map();
mock.module('@anthropic-ai/claude-agent-sdk', { namedExports: {
  query: ({ prompt, options }) => {
    const run = { options, prompt };
    runs.push(run);
    const end = () => {
      const next = endings.get(options.model)?.shift() ?? 'done';
      if (typeof next === 'string') return { type: 'result', result: next, is_error: false };
      const { throwAfterResult, ...result } = next;
      return { type: 'result', ...result };
    };
    return {
      close() {},
      async stopTask() {},
      async setMaxThinkingTokens() {},
      async applyFlagSettings() {},
      async getContextUsage() { return { totalTokens: 1000, maxTokens: 100000, rawMaxTokens: 100000, percentage: 1 }; },
      async *[Symbol.asyncIterator]() {
        const queue = typeof prompt === 'string' ? null : prompt[Symbol.asyncIterator]();
        run.input = queue ? (await queue.next()).value : prompt;
        run.inputs = [run.input];
        const script = scripted.get(options.model);
        const messages = typeof script === 'function' ? script(run) : script;
        const ending = endings.get(options.model)?.[0];
        if (!(ending && typeof ending === 'object' && ending.noInit)) yield { type: 'system', subtype: 'init', session_id: 'sdk-' + options.model };
        yield { type: 'assistant', message: { content: [] } };
        for (const message of messages || []) yield message;
        yield end();
        if (ending?.throwAfterResult) throw ending.throwAfterResult;
        while (queue) {
          const next = await queue.next();
          if (next.done) break;
          run.inputs.push(next.value);
          yield end();
        }
      },
    };
  },
  createSdkMcpServer: (options) => options,
  tool: (_name, _description, _schema, callback) => ({ callback }),
} });
mock.module('electron', { namedExports: { app: { getPath: () => '/tmp' }, shell: {}, safeStorage: {} } });
const { MultiTeam } = await import('../src/multi.js');

const team = ({ reviewReports = true, usage } = {}) => {
  const t = new MultiTeam({
    reviewReports, usage,
    multi: { name: 'Adv', members: [
      { provider: 'nemo', roles: ['planning'] },
      { provider: 'opus', roles: ['code-planning'], planMode: 'advisor' },
      { provider: 'qwen', roles: ['code'] },
    ] },
    nameOf: (id) => ({ nemo: 'Nemo', opus: 'Opus', qwen: 'Qwen' })[id],
    memberEnv: async (id) => ({ env: {}, model: id + '-model' }),
    cwd: '/test/project',
  });
  t.session = { emit() {}, thinking: 'medium' };
  return t;
};
const coderRun = () => runs.findLast((run) => run.options.mcpServers?.planner);
const reviews = (from) => runs.slice(from).filter((run) => String(run.input).includes('# Review before the report'));
const toolCall = (id, name, input) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } });
const toolResult = (id, text) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: text }] } });

test('P1 review: a REVISE verdict after a short preamble still sends the coder back', async () => {
  const t = team();
  endings.set('opus-model', ['I read src/cart.js and the test.\n\nVERDICT: REVISE\n1. total() still returns NaN for an empty cart.']);
  endings.set('qwen-model', ['Done: cart fixed.', 'Fixed the empty cart too.']);
  const start = runs.length;
  const out = await t.run(t.multi.members[2], 'Fix the cart total');
  assert.equal(reviews(start).length, 1, 'one review ran');
  assert.equal(coderRun().inputs.length, 2, 'the coder got the REVISE back');
  assert.doesNotMatch(JSON.stringify(out), /accepted it/, JSON.stringify(out).slice(-300));
});

test('P2 review: a markdown-bold verdict (**VERDICT: REVISE**) is read as REVISE', async () => {
  const t = team();
  endings.set('opus-model', ['**VERDICT: REVISE**\n1. The mobile layout overflows.']);
  endings.set('qwen-model', ['Done.', 'Fixed.']);
  await t.run(t.multi.members[2], 'Build the page');
  assert.equal(coderRun().inputs.length, 2, 'the coder got the REVISE back');
});

test('P3 advisor runs out of turns (error_max_turns, no result text): the coder gets a useful message', async () => {
  const t = team();
  scripted.set('qwen-model', [toolCall('t1', 'Read', { file_path: 'SPEC.md' }), toolResult('t1', 'spec text')]);
  endings.set('qwen-model', ['Done.']);
  try { await t.run(t.multi.members[2], 'Implement the spec'); } finally { scripted.delete('qwen-model'); }
  endings.set('opus-model', [{ is_error: true, subtype: 'error_max_turns' }, 'Follow the spec.']);
  const ask = coderRun().options.mcpServers.planner.tools[0].callback;
  const answer = await ask({ question: 'Follow the spec or native behaviour?' });
  const text = answer.content[0].text;
  assert.doesNotMatch(text, /could not answer: no answer/, `uninformative error: ${text}`);
  assert.ok(!answer.isError, text);
  assert.equal(text, 'Follow the spec.\n…[answered at the turn limit]');
});

for (const [marker, revise] of [
  ['VERDICT — REVISE', true],
  ['VERDICT - REVISE', true],
  ['Verdict – accept', false],
  ['VERDICT = REVISE', true],
  ['**VERDICT**: REVISE', true],
  ['VERDICT: **REVISE**', true],
]) {
  test(`review reads ${marker} and preserves surrounding text`, async () => {
    const t = team();
    const review = t.planningFor(t.multi.members[2], 'Fix the cart').review;
    const rest = 'The total needs checking.\n' + (revise ? 'VERDICT: ACCEPT' : 'VERDICT: REVISE');
    endings.set('opus-model', ['I read the cart code.\n' + marker + '\n' + rest]);
    assert.deepEqual(await review('Done.'), { revise, text: 'I read the cart code.\n\n' + rest });
  });
}

test('review preserves text without a verdict line', async () => {
  const t = team();
  const review = t.planningFor(t.multi.members[2], 'Fix the cart').review;
  const text = 'I read the cart code.\nThe VERDICT: REVISE text is in a fixture.';
  endings.set('opus-model', [text]);
  assert.deepEqual(await review('Done.'), { revise: false, text });
});

for (const outcome of ['answer', 'error', 'empty', 'no session', 'cancel', 'usage limit']) {
  test('advisor turn-limit result followed by SDK throw: ' + outcome, async () => {
    let counted = 0;
    const t = team({ reviewReports: false, usage: {
      blocked: () => '',
      count: () => ++counted === 3 && outcome === 'usage limit',
    } });
    const [, planner, coder] = t.multi.members;
    endings.set('opus-model', [{
      subtype: 'error_max_turns',
      is_error: true,
      num_turns: 2,
      noInit: outcome === 'no session',
      throwAfterResult: new Error('Claude Code returned an error result: Reached maximum number of turns (1)'),
    }, outcome === 'empty' ? '  ' : 'Keep the native behavior.']);
    scripted.set('opus-model', (run) => {
      if (run.options.maxTurns === 1 && run.options.tools.length === 0) {
        if (outcome === 'error') throw new Error('SDK failed');
        if (outcome === 'cancel') t.abort();
        return [];
      }
      return [{ type: 'assistant', message: { content: [{ type: 'text', text: 'Reading SPEC now.' }] } }];
    });
    const start = runs.length;
    try {
      const answer = t.consult(planner, coder, 'Follow the spec or native behaviour?', {}, 'code', undefined, { turns: 1 });
      if (outcome === 'answer') {
        assert.equal(await answer, 'Keep the native behavior.\n…[answered at the turn limit]');
        assert.equal(counted, 3);
      } else {
        const message = outcome === 'cancel' ? 'Task cancelled'
          : outcome === 'usage limit' ? 'Opus reached its usage limit'
            : 'Opus reached its turn limit (1 turns) before answering';
        await assert.rejects(answer, { message });
      }
      const [first, followup, ...unexpected] = runs.slice(start);
      assert.equal(first.options.maxTurns, 1);
      assert.equal(unexpected.length, 0);
      if (outcome === 'no session') {
        assert.equal(followup, undefined);
      } else {
        assert.equal(followup.prompt, 'You have no turns left to read files. Answer the question now from what you have read; say what you could not check.');
        assert.deepEqual(followup.options, { ...first.options, resume: 'sdk-opus-model', tools: [], maxTurns: 1 });
        assert.equal(followup.options.abortController.signal.aborted, ['cancel', 'usage limit'].includes(outcome));
      }
    } finally {
      scripted.delete('opus-model');
      endings.delete('opus-model');
    }
  });
}

test('P4 a failed question does not lose the coder\'s activity log for the next question', async () => {
  let blockOnce = true;
  const t = team({ reviewReports: false, usage: { blocked: (id) => (id === 'opus' && blockOnce ? (blockOnce = false, 'Opus reached its usage limit') : ''), count: () => false } });
  scripted.set('qwen-model', [toolCall('t1', 'Bash', { command: 'npm test' }), toolResult('t1', 'FAIL: total is NaN')]);
  try { await t.run(t.multi.members[2], 'Fix the cart total'); } finally { scripted.delete('qwen-model'); }
  const ask = coderRun().options.mcpServers.planner.tools[0].callback;
  const first = await ask({ question: 'Q1' });
  assert.ok(first.isError, 'the first question fails (usage limit)');
  await ask({ question: 'Q2' });
  assert.match(String(runs.at(-1).input), /npm test[^]*FAIL: total is NaN/, 'the second question carries the log the first one never delivered');
});

test('P5 a failed question does not use up one of the 3 questions', async () => {
  let fails = 1;
  const t = team({ reviewReports: false, usage: { blocked: (id) => (id === 'opus' && fails-- > 0 ? 'limit' : ''), count: () => false } });
  await t.run(t.multi.members[2], 'Task');
  const ask = coderRun().options.mcpServers.planner.tools[0].callback;
  await ask({ question: 'Q1' });
  for (const q of ['Q2', 'Q3']) await ask({ question: q });
  const fourth = await ask({ question: 'Q4' });
  assert.ok(!fourth.isError, 'three answered questions; the failed one should not count');
});

test('P6 a run that fails before init: the next question still sends the task', async () => {
  const t = team({ reviewReports: false });
  await t.run(t.multi.members[2], 'Unique task text 42');
  endings.set('opus-model', [{ is_error: true, result: 'API overloaded', noInit: true }, 'ok']);
  const ask = coderRun().options.mcpServers.planner.tools[0].callback;
  await ask({ question: 'Q1' });
  await ask({ question: 'Q2' });
  assert.match(String(runs.at(-1).input), /Unique task text 42/);
});

test('P7 a review that throws: the report still reaches the lead, marked as not reviewed', async () => {
  const t = team();
  endings.set('opus-model', [{ is_error: true, result: 'boom' }]);
  endings.set('qwen-model', ['Done: cart fixed.']);
  const out = await t.run(t.multi.members[2], 'Fix the cart total');
  assert.match(JSON.stringify(out), /could not review the result: boom/);
});

test('P8 the review sees a long report (> 3000 chars) verdict and does not cut the VERDICT', async () => {
  const t = team();
  endings.set('opus-model', ['VERDICT: ACCEPT\n' + 'ok '.repeat(2000)]);
  endings.set('qwen-model', ['Done.']);
  const out = await t.run(t.multi.members[2], 'Task');
  assert.equal(coderRun().inputs.length, 1, 'accepted, no second round');
  assert.match(JSON.stringify(out), /accepted it/);
});

test('P9 a REVISE with no problems listed is not silently treated as an accept', async () => {
  const t = team();
  endings.set('opus-model', ['VERDICT: REVISE']);
  endings.set('qwen-model', ['Done.', 'Again.']);
  const out = await t.run(t.multi.members[2], 'Task');
  assert.doesNotMatch(JSON.stringify(out), /accepted it/, 'a REVISE verdict reported to the lead as accepted');
});

test('C1 control: a plain "VERDICT: REVISE" first line sends the coder back', async () => {
  const t = team();
  endings.set('opus-model', ['VERDICT: REVISE\n1. total() returns NaN.']);
  endings.set('qwen-model', ['Done.', 'Fixed.']);
  const out = await t.run(t.multi.members[2], 'Task');
  assert.equal(coderRun().inputs.length, 2);
  assert.match(JSON.stringify(out), /asked for changes/);
});
