import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mock, test } from 'node:test';

const runs = [];
mock.module('@anthropic-ai/claude-agent-sdk', { namedExports: {
  query: ({ prompt, options }) => {
    const run = { options, prompt };
    let window = Number(options.env?.CLAUDE_CODE_MAX_CONTEXT_TOKENS) || 100000;
    runs.push(run);
    return {
      close() {},
      async applyFlagSettings({ env }) { window = Number(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS) || window; },
      async getContextUsage() { return { totalTokens: 13000, maxTokens: window, rawMaxTokens: window, percentage: 1300000 / window }; },
      async *[Symbol.asyncIterator]() {
        run.input = (await prompt[Symbol.asyncIterator]().next()).value;
        yield { type: 'system', subtype: 'init', session_id: 'sdk-' + options.model };
        yield { type: 'assistant', message: { content: [] } };
        yield { type: 'result', result: 'done', is_error: false };
      },
    };
  },
  createSdkMcpServer: (options) => options,
  tool: (_name, _description, _schema, callback) => ({ callback }),
} });
const { MultiTeam } = await import('../src/multi.js');
const { AgentSession } = await import('../src/sessions.js');

const fixture = (roles = ['planning', 'text'], custom = '') => new MultiTeam({
  multi: { name: 'Qwen_Nemo_Image', members: [
    { provider: 'qwen', roles: ['code', 'review', 'testing'] },
    { provider: 'nemo', roles, custom },
    { provider: 'image', roles: ['image'] },
  ] },
  nameOf: (id) => ({ qwen: 'Qwen', nemo: 'Nemo', image: 'Image model' })[id],
  modelOf: (id) => id + '-model',
  hasServer: () => true,
  memberEnv: async (id) => ({ env: { ANTHROPIC_MODEL: id + '-model', ANTHROPIC_BASE_URL: 'http://model.test' }, model: id + '-model', rules: 'member rule', instructions: 'member instruction' }),
  plugins: [{ type: 'local', path: '/test/skills', skipMcpDiscovery: true }],
  cwd: '/test/project',
});
const toolInput = (name, file, content = '<img src="assets/img/logo.png">') => ({ tool_name: name, tool_input: { file_path: file, content } });
const denied = (team, input) => team.guardLeadTool(input).hookSpecificOutput?.permissionDecision === 'deny';

test('Planning + Text cannot create even a tiny HTML page, or integrate the logo itself', () => {
  const team = fixture();
  for (const [tool, file] of [['Write', '/test/project/index.html'], ['Edit', '/test/project/index.html'], ['MultiEdit', 'index.html'], ['Write', 'style.css'], ['Edit', 'app.tsx'], ['Write', 'C:\\project\\INDEX.HTML']]) {
    const decision = team.guardLeadTool(toolInput(tool, file));
    assert.equal(decision.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(decision.hookSpecificOutput.permissionDecisionReason, /mcp__multi__delegate/);
    assert.match(decision.hookSpecificOutput.permissionDecisionReason, /Qwen/);
  }
  assert.ok(denied(team, { tool_name: 'NotebookEdit', tool_input: { notebook_path: 'demo.ipynb' } }));
  assert.ok(denied(team, { tool_name: 'Bash', tool_input: { command: 'echo hello > index.html' } }));
  assert.ok(denied(team, { tool_name: 'mcp__filesystem__write_file', tool_input: { path: 'index.html', content: '<html></html>' } }));
  assert.ok(denied(team, { tool_name: 'mcp__rmc_agent_bridge__run_powershell', tool_input: { script: 'Set-Content index.html hello' } }));
  assert.ok(team.leadDisallowedTools().includes('Bash'), 'also excluded when lean tool filtering is off');
});

test('the lead can still inspect files, write prose, delegate and generate images', () => {
  const team = fixture();
  for (const input of [toolInput('Read', 'index.html'), toolInput('Write', 'brief.md'), toolInput('Write', 'copy.txt'), toolInput('Write', 'translations.json'),
    { tool_name: 'Glob', tool_input: { pattern: '*.html' } }, { tool_name: 'mcp__filesystem__read_file', tool_input: { path: 'index.html' } },
    { tool_name: 'mcp__filesystem__write_file', tool_input: { path: 'brief.md', content: 'Brief' } },
    { tool_name: 'mcp__multi__delegate', tool_input: { member: 'Qwen', task: 'Create HTML' } },
    { tool_name: 'mcp__images__generate_image', tool_input: { path: 'assets/img/logo.png' } }]) {
    assert.deepEqual(team.guardLeadTool(input), {});
  }
  assert.deepEqual(team.imageMembers(), ['image']);
});

test('implementation roles, custom ownership and teams without a coder retain their tools', () => {
  for (const roles of [['planning', 'code'], ['planning', 'design'], ['planning', 'testing']]) {
    const team = fixture(roles);
    assert.deepEqual(team.guardLeadTool(toolInput('Write', 'index.html')), {});
    assert.ok(!team.leadDisallowedTools().includes('Bash'));
  }
  assert.deepEqual(fixture(['planning'], 'Owns: SQL migrations').guardLeadTool(toolInput('Write', 'migration.sql')), {});
  assert.deepEqual(fixture(['planning'], 'Owns: all code of the project').guardLeadTool(toolInput('Write', 'index.html')), {});
  assert.ok(!fixture(['planning'], 'Owns: all code of the project').leadDisallowedTools().includes('Bash'));
  const team = fixture();
  team.multi.members = team.multi.members.filter((m) => m.provider !== 'qwen');
  assert.deepEqual(team.guardLeadTool(toolInput('Write', 'index.html')), {});
});

test('the role policy is in PreToolUse for every permission mode; ordinary sessions keep their behavior', async () => {
  const team = fixture();
  for (const permissionMode of ['default', 'acceptEdits', 'bypassPermissions']) {
    const session = new AgentSession({ id: 'lead-' + permissionMode, cwd: '/test/project', env: {}, model: 'nemo-model', permissionMode,
      emit() {}, toolPolicy: (input) => team.guardLeadTool(input) });
    const hook = runs.at(-1).options.hooks.PreToolUse.find((item) => !item.matcher).hooks[0];
    assert.equal((await hook(toolInput('Write', 'index.html'))).hookSpecificOutput.permissionDecision, 'deny');
    assert.equal(session.worked, false, 'a rejected edit does not count as completed work');
    assert.deepEqual(await hook(toolInput('Read', 'index.html')), {});
    session.close();
  }
  const single = new AgentSession({ id: 'single', env: {}, emit() {} });
  const hook = runs.at(-1).options.hooks.PreToolUse.find((item) => !item.matcher).hooks[0];
  assert.deepEqual(await hook(toolInput('Write', 'index.html')), {});
  single.close();
});

test('delegate executes on Qwen with the shared skill plugin, member rules and its own context', async () => {
  const team = fixture();
  const events = [];
  team.session = { emit: (event) => events.push(event), permissionMode: 'bypassPermissions', askPermission() { throw new Error('not used'); } };
  const response = await team.mcpServer().tools[0].callback({ member: 'Qwen', task: 'Create index.html with the returned logo centered. Read skills as needed.' });
  assert.equal(response.isError, undefined);
  const run = runs.at(-1);
  assert.equal(run.options.model, 'qwen-model');
  assert.equal(run.options.env.ANTHROPIC_MODEL, 'qwen-model');
  assert.equal(run.options.env.ENABLE_TOOL_SEARCH, 'false', 'members also receive callable tool schemas');
  assert.deepEqual(run.options.plugins, team.plugins);
  assert.match(run.options.systemPrompt.append, /member rule/);
  assert.match(run.options.systemPrompt.append, /member instruction/);
  assert.match(run.options.systemPrompt.append, /Code generation/);
  assert.doesNotMatch(run.options.systemPrompt.append, /Your roles:\n- Planning/);
  assert.match(run.input.message.content, /Create index.html/);
  const memberHook = run.options.hooks.PreToolUse[0].hooks[0];
  assert.deepEqual(await memberHook(toolInput('Write', 'index.html')), {}, 'the lead-only role policy does not block the coder');
  assert.equal(team.contextUsage(null)[0].usage.totalTokens, 13000);
  assert.ok(events.some((e) => e.type === 'multi_context' && e.provider === 'qwen'));
});

test('team routing and built-in skills have no small-file exception', () => {
  const prompt = fixture().leadPrompt();
  assert.match(prompt, /one-line fix/);
  assert.match(prompt, /WHO does a step/);
  const compact = fs.readFileSync(new URL('../src/builtin-skills/compact-description/SKILL.md', import.meta.url), 'utf8');
  const writing = fs.readFileSync(new URL('../src/builtin-skills/writing/SKILL.md', import.meta.url), 'utf8');
  assert.doesNotMatch(compact, /over ~200 lines/);
  assert.match(compact, /ALL implementation/);
  assert.match(writing, /they integrate it into HTML/);
});

test('lead and delegated queries apply their own context windows before taking snapshots', async () => {
  const nemoInfo = { contextWindow: 30000, maxOutput: 7500, contextSource: 'server' };
  const lead = new AgentSession({ id: 'lead-window', env: {}, emit() {} });
  lead.refreshContextLimits = async () => ({ contextInfo: nemoInfo, env: { CLAUDE_CODE_MAX_CONTEXT_TOKENS: '30000', CLAUDE_CODE_MAX_OUTPUT_TOKENS: '7500' } });
  const leadUsage = await lead.contextUsage();
  assert.equal(leadUsage.rawMaxTokens, 30000);
  assert.equal(leadUsage.contextSource, 'server');
  const team = fixture();
  team.session = { emit() {} };
  team.memberEnv = async () => ({ env: {}, model: 'qwen-model',
    refreshContextLimits: async () => ({ contextInfo: { contextWindow: 64000, maxOutput: 4000, contextSource: 'server' }, env: { CLAUDE_CODE_MAX_CONTEXT_TOKENS: '64000', CLAUDE_CODE_MAX_OUTPUT_TOKENS: '4000' } }),
  });
  await team.run(team.multi.members[0], 'Write HTML');
  const contexts = team.contextUsage(leadUsage);
  assert.equal(contexts.find(item => item.provider === 'qwen').usage.rawMaxTokens, 64000);
  assert.equal(contexts.find(item => item.provider === 'nemo').usage.rawMaxTokens, 30000);
  lead.close();
});

test('custom rules free only the code they name; the HTML page still goes to the coder', () => {
  const sql = fixture(['planning', 'text'], 'Owns: SQL queries and migrations');
  assert.deepEqual(sql.guardLeadTool(toolInput('Write', 'db/migration.sql')), {});
  for (const file of ['index.html', 'style.css', 'app.js']) assert.ok(denied(sql, toolInput('Write', file)), file);
  assert.ok(denied(sql, { tool_name: 'Bash', tool_input: { command: 'psql -f db/migration.sql' } }));
  assert.ok(sql.leadDisallowedTools().includes('Bash'));
  assert.match(sql.leadPrompt(), /except the files your Custom rules name/);
  // Prose in Custom rules is not a code claim.
  assert.ok(denied(fixture(['planning', 'text'], 'Write in a friendly tone, Ukrainian first'), toolInput('Write', 'index.html')));
});

test('svg, yaml, toml and config files are code; translations and other data stay prose', () => {
  const team = fixture();
  for (const file of ['assets/img/logo.svg', '.github/workflows/ci.yml', 'docker-compose.yaml', 'pyproject.toml', 'package.json',
    'tsconfig.app.json', 'web/manifest.json', 'Dockerfile', 'C:\\project\\Makefile']) {
    assert.ok(denied(team, toolInput('Write', file)), file);
  }
  for (const file of ['translations.json', 'locales/uk.json', 'data/products.json', 'notes.md', 'site-manifest.md']) {
    assert.deepEqual(team.guardLeadTool(toolInput('Write', file)), {}, file);
  }
});

test('a lead on a model server gets image paths, not pixels; native Claude may still look', () => {
  const team = fixture();
  for (const file of ['/test/project/assets/logo.png', 'assets/img/hero.JPG', 'photo.webp', 'brief.pdf']) {
    const decision = team.guardLeadTool({ tool_name: 'Read', tool_input: { file_path: file, limit: 5 } });
    assert.equal(decision.hookSpecificOutput?.permissionDecision, 'deny', file);
    assert.match(decision.hookSpecificOutput.permissionDecisionReason, /path is all the next step needs/);
  }
  assert.deepEqual(team.guardLeadTool({ tool_name: 'Read', tool_input: { file_path: 'index.html' } }), {});
  assert.deepEqual(team.guardLeadTool({ tool_name: 'Glob', tool_input: { pattern: '**/*.png' } }), {});
  // Also when the lead implements code itself: the limit is about its context, not its role.
  assert.ok(denied(fixture(['planning', 'code']), { tool_name: 'Read', tool_input: { file_path: 'logo.png' } }));
  const native = fixture();
  native.hasServer = (id) => id !== 'nemo';
  assert.deepEqual(native.guardLeadTool({ tool_name: 'Read', tool_input: { file_path: 'logo.png' } }), {});
});

test('a lead that delegates code does not see the code-building skills', () => {
  const skills = ['agent-desk:web-site', 'agent-desk:code-correctness', 'agent-desk:fix-bug', 'agent-desk:game-visuals',
    'agent-desk:physics-simulation', 'agent-desk:writing', 'agent-desk:compact-description', 'agent-desk:image-generation', 'loom-selected:pdf-1234'];
  assert.deepEqual(fixture().leadSkills(skills), ['agent-desk:writing', 'agent-desk:compact-description', 'agent-desk:image-generation', 'loom-selected:pdf-1234']);
  assert.deepEqual(fixture().leadSkills(['web-site', 'writing']), ['writing'], 'preferred skills are listed by id');
  assert.deepEqual(fixture(['planning', 'code']).leadSkills(skills), skills);
  const solo = fixture();
  solo.multi.members = solo.multi.members.filter((m) => m.provider !== 'qwen');
  assert.deepEqual(solo.leadSkills(skills), skills, 'without a coder the lead builds, so it keeps them');
  assert.equal(fixture().leadSkills(undefined), undefined);
  assert.deepEqual(fixture().leadSkills('all', ['agent-desk:fix-bug', 'local-llm', 'ecc:pdf']), ['local-llm', 'ecc:pdf'], 'standard Claude Code skills: the known ones without code-building');
  assert.equal(fixture(['planning', 'code']).leadSkills('all', ['agent-desk:fix-bug']), 'all', 'a lead that codes keeps every skill');
});

test('the lead prompt keeps what a brief needs and leaves the members\' own contract to them', () => {
  const prompt = fixture().leadPrompt();
  assert.match(prompt, /Code generation: writing and changing code.*Brief: what to build or change/);
  assert.doesNotMatch(prompt, /stays inside the files and scope of the brief/, 'a member\'s Limits are in its own prompt');
  assert.doesNotMatch(prompt, /findings ranked by severity/, 'a member\'s Output is in its own prompt');
  assert.match(prompt, /Image generation: images: illustrations/);
  assert.doesNotMatch(prompt, /Image generation.*Brief:/, 'a media model\'s brief is its tool call');
  assert.match(prompt, /Planning\. Owns: .* Limits: does not do a step/, 'the lead keeps its own full contract');
  assert.match(prompt, /group image_edit/);
  const custom = fixture();
  custom.multi.members[0].custom = 'Owns: only the frontend';
  assert.match(custom.leadPrompt(), /Custom rules:\n {4}Owns: only the frontend/);
  assert.ok(prompt.length < 4200, `lead prompt grew to ${prompt.length} chars`);
});

test('a member repeating one call is refused, then stopped, and its next task starts clean', async () => {
  const team = fixture();
  const events = [];
  team.session = { emit: (event) => events.push(event), permissionMode: 'bypassPermissions', askPermission() { throw new Error('not used'); } };
  await team.mcpServer().tools[0].callback({ member: 'Qwen', task: 'Create index.html' });
  const hook = runs.at(-1).options.hooks.PreToolUse[0].hooks[0];
  const read = { tool_name: 'Read', tool_input: { file_path: 'CLAUDE.md' } };
  assert.deepEqual(await hook(read), {});
  assert.deepEqual(await hook(read), {});
  assert.equal((await hook(read)).hookSpecificOutput.permissionDecision, 'deny');
  assert.match((await hook(read)).hookSpecificOutput.permissionDecisionReason, /say what is missing/);
  await hook(read);
  assert.equal((await hook(read)).continue, false);
  assert.ok(events.some((e) => e.type === 'multi_progress' && /Stopped: Read/.test(e.text)));
  await team.mcpServer().tools[0].callback({ member: 'Qwen', task: 'Fix the page' });
  assert.deepEqual(await runs.at(-1).options.hooks.PreToolUse[0].hooks[0](read), {}, 'a new task has its own count');
});

test('the lead\'s loop refusal points to delegate, and counts calls the role policy refused', async () => {
  const team = fixture();
  const events = [];
  const session = new AgentSession({ id: 'lead-loop', cwd: '/test/project', env: {}, model: 'nemo-model', permissionMode: 'bypassPermissions',
    emit: (event) => events.push(event), toolPolicy: (input) => team.guardLeadTool(input), repeatHint: 'hand it over now with mcp__multi__delegate' });
  const hook = runs.at(-1).options.hooks.PreToolUse.find((item) => !item.matcher).hooks[0];
  const write = toolInput('Write', 'index.html');
  assert.match((await hook(write)).hookSpecificOutput.permissionDecisionReason, /code work assigned to "Qwen"/);
  await hook(write);
  const third = (await hook(write)).hookSpecificOutput.permissionDecisionReason;
  assert.match(third, /exactly this input 2 times/);
  assert.match(third, /mcp__multi__delegate/);
  await hook(write); await hook(write);
  assert.equal((await hook(write)).continue, false);
  assert.ok(events.some((e) => e.type === 'limit_notice' && /same input 6 times/.test(e.text)));
  session.close();
});

test('a member\'s context reaches the panel while it works, and media requests are counted per member', async () => {
  const team = fixture();
  const events = [];
  team.session = { emit: (event) => events.push(event), permissionMode: 'bypassPermissions', askPermission() { throw new Error('not used'); } };
  await team.mcpServer().tools[0].callback({ member: 'Qwen', task: 'Create index.html' });
  const contexts = events.filter((e) => e.type === 'multi_context' && e.provider === 'qwen' && e.context);
  assert.equal(contexts.length, 2, 'one snapshot during the task, one at its end');

  team.countRequest('image', true);
  team.countRequest('image', true);
  team.countRequest('image', false);
  team.countRequest('some-other-ai', true);
  assert.deepEqual(events.filter((e) => e.requests).map((e) => [e.provider, e.requests]),
    [['image', { done: 1, failed: 0 }], ['image', { done: 2, failed: 0 }], ['image', { done: 2, failed: 1 }]]);
  const rows = team.contextUsage(null);
  assert.deepEqual(rows.find((r) => r.provider === 'image').requests, { done: 2, failed: 1 });
  assert.equal(rows.find((r) => r.provider === 'image').mediaOnly, true);
  assert.equal(rows.find((r) => r.provider === 'qwen').requests, null);
});
