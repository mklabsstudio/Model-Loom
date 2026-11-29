// Work the user sees: the Code planner gives the coder a visual direction (advisor and plan mode), the coder is told to
// follow it and ask before departing, and a brief with the lead's own "Visual direction" block skips the request.
import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

const runs = [];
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
        yield { type: 'result', result: 'Visual direction\nPalette: #0b0d10 background, #e8eaed text.', is_error: false };
      },
    };
  },
  createSdkMcpServer: (options) => options,
  tool: (name, _description, _schema, callback) => ({ name, callback }),
} });
mock.module('electron', { namedExports: { app: { getPath: () => '/tmp' }, shell: {}, safeStorage: {} } });
const { MultiTeam, seenWork, hasDirection } = await import('../src/multi.js');

const team = (planMode = 'advisor') => {
  const t = new MultiTeam({
    reviewReports: false,
    multi: { name: 'T', members: [
      { provider: 'opus', roles: ['planning', 'code-planning'], planMode },
      { provider: 'gpt', roles: ['code'] },
    ] },
    nameOf: (id) => ({ opus: 'Opus', gpt: 'GPT' })[id],
    memberEnv: async (id) => ({ env: {}, model: id + '-model' }),
    cwd: '/test/project',
  });
  t.session = { emit() {} };
  return t;
};
const textOf = (input) => typeof input === 'string' ? input : JSON.stringify(input);

test('seenWork matches UI work, not code-only tasks or the common verify rule', () => {
  for (const text of ['Build a landing page', 'Redesign the settings UI', 'Зроби сайт для кафе', 'Fix the layout of the sidebar', 'SwiftUI row spacing'])
    assert.equal(seenWork(text), true, text);
  for (const text of ['Fix total() in cart.js', 'Add a CSV parser with tests', 'Refactor the build interface types'])
    assert.equal(seenWork(text), false, text);
  assert.equal(hasDirection('Build it.\n\nVisual direction\nPalette: #000'), true);
  assert.equal(hasDirection('Build it.\n## Visual direction: dark'), true);
  assert.equal(hasDirection('Keep the visual direction of the app'), false);
});

test('advisor mode, UI task: the advisor is asked for a visual direction and it goes into the brief', async () => {
  runs.length = 0;
  const t = team();
  const planning = t.planningFor(t.multi.members[1], 'Build a landing page', 'code', '', null, true);
  const brief = await planning.brief();
  assert.equal(runs.length, 1);
  assert.match(textOf(runs[0].input), /give the visual direction it builds to: the concept and mood/);
  assert.match(brief, /# Visual direction from Opus\nBuild the look to these values; ask Opus before you depart from them\.\nVisual direction\nPalette: #0b0d10/);
  assert.match(planning.prompt, /the look follows the Visual direction in your brief: ask Opus before you depart from it/);
  assert.doesNotMatch(planning.prompt, /names, styling, another helper/);
});

test('advisor mode: no request without UI work or when the lead wrote the direction', async () => {
  runs.length = 0;
  const t = team();
  const code = t.planningFor(t.multi.members[1], 'Fix the cart', 'code', '', null, false);
  assert.equal(await code.brief(), 'Fix the cart');
  assert.match(code.prompt, /Small things \(names, styling, another helper\) you decide yourself\./);
  const own = 'Build a landing page\n\nVisual direction\nWarm paper, #f6f1e7.';
  const led = t.planningFor(t.multi.members[1], own, 'code', '', null, true);
  assert.equal(await led.brief(), own);
  assert.equal(runs.length, 0);
});

test('plan mode, UI task: the plan request asks for section 8 and the coder is told the direction is fixed', async () => {
  runs.length = 0;
  const t = team('plan');
  const planning = t.planningFor(t.multi.members[1], 'Build a landing page', 'code', '', null, true);
  const brief = await planning.brief();
  assert.match(textOf(runs[0].input), /end the plan with section 8, Visual direction/);
  assert.match(runs[0].options.systemPrompt.append, /8\. Visual direction, only when the request asks for it/);
  assert.match(brief, /Its Visual direction is fixed too/);
  assert.match(planning.prompt, /- you would depart from the Visual direction in your brief\./);
  assert.doesNotMatch(planning.prompt, /naming or styling within/);
});
