import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

mock.module('electron', { namedExports: { app: { getPath: () => '/tmp' }, shell: {}, safeStorage: {} } });
const { MultiTeam, leadOf, leadPrompt, ruleFits } = await import('../src/multi.js');
const { upsertMulti, chatProviderId } = await import('../src/settings.js');
const { roleTools } = await import('../src/tool-profile.js');

const names = { opus: 'Opus', kat: 'Kat image', qwen: 'Qwen' };
const nameOf = (id) => names[id];
const team = (members) => ({ name: 'Leader team', members });
const leaderTeam = team([
  { provider: 'kat', roles: ['image'] },
  { provider: 'opus', roles: ['leader'] },
]);

test('Leader leads the chat even when it is not the first member', () => {
  assert.equal(leadOf(leaderTeam).provider, 'opus');
  const settings = { providers: [], multis: [{ id: 't', ...leaderTeam }] };
  assert.equal(chatProviderId(settings, 'multi:t'), 'opus');
});

test('Leader prompt: does the work itself, no plan, calls the image model by its tool', () => {
  const prompt = leadPrompt(leaderTeam, nameOf, (id) => id === 'kat');
  assert.match(prompt, /the leader of this team/);
  assert.match(prompt, /no plan up front/);
  assert.match(prompt, /Never hand code, tests/);
  assert.match(prompt, /mcp__images__generate_image` with ai: "Kat image"/);
  // The Planner lead's staging rules for delegating code are not there.
  assert.doesNotMatch(prompt, /Build in 2-4 stages/);
  assert.doesNotMatch(prompt, /You do not implement code/);
});

test('Leader keeps code tools, the shell, the browser and the code skills', () => {
  const lead = new MultiTeam({
    multi: team([{ provider: 'opus', roles: ['leader'] }, { provider: 'qwen', roles: ['code'] }, { provider: 'kat', roles: ['image'] }]),
    nameOf, modelOf: (id) => id, hasServer: () => true, memberEnv: async () => ({}), cwd: '/test',
  });
  assert.ok(!lead.leadDisallowedTools().includes('Bash'));
  assert.ok(lead.leadBrowser());
  assert.deepEqual(lead.guardLeadTool({ tool_name: 'Write', tool_input: { file_path: 'index.html', content: '' } }), {});
  assert.deepEqual(lead.leadSkills(['agent-desk:web-site']), ['agent-desk:web-site']);
  for (const name of ['Write', 'Edit', 'Bash', 'WebSearch']) assert.ok(roleTools({ roles: ['leader'] }, { lead: true }).includes(name), name);
  assert.ok(ruleFits(lead.multi, 'opus')({ roles: ['code'] }), 'code rules reach the Leader');
});

test('one Leader per team, and not together with Planner', () => {
  const providers = [{ id: 'opus', name: 'Opus' }, { id: 'qwen', name: 'Qwen' }, { id: 'kat', name: 'Kat' }];
  const save = (members) => upsertMulti({ providers, multis: [] }, { name: 'T', members });
  assert.throws(() => save([{ provider: 'opus', roles: ['leader'] }, { provider: 'qwen', roles: ['leader'] }]), /Only one AI can be the Leader/);
  assert.throws(() => save([{ provider: 'opus', roles: ['leader'] }, { provider: 'qwen', roles: ['planning'] }]), /choose one of them/);
  const { settings } = save([{ provider: 'kat', roles: ['image'] }, { provider: 'opus', roles: ['leader'] }]);
  assert.deepEqual(settings.multis[0].members.find((m) => m.provider === 'opus').roles, ['leader']);
});
