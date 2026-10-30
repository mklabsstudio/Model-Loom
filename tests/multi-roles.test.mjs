import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock, test } from 'node:test';

const runs = [];
mock.module('@anthropic-ai/claude-agent-sdk', { namedExports: {
  query: ({ prompt, options }) => {
    const run = { options, prompt };
    let window = Number(options.env?.CLAUDE_CODE_MAX_CONTEXT_TOKENS) || 100000;
    runs.push(run);
    return {
      close() {},
      async setMaxThinkingTokens(tokens) { run.thinkingTokens = tokens; },
      async applyFlagSettings({ env, effortLevel }) { if (effortLevel) run.effortLevel = effortLevel; if (!env) return; window = Number(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS) || window; },
      async getContextUsage() { return { totalTokens: 13000, maxTokens: window, rawMaxTokens: window, percentage: 1300000 / window }; },
      async *[Symbol.asyncIterator]() {
        run.input = typeof prompt === 'string' ? prompt : (await prompt[Symbol.asyncIterator]().next()).value;
        yield { type: 'system', subtype: 'init', session_id: 'sdk-' + options.model };
        yield { type: 'assistant', message: { content: [] } };
        yield { type: 'result', result: 'done', is_error: false };
      },
    };
  },
  createSdkMcpServer: (options) => options,
  tool: (_name, _description, _schema, callback) => ({ callback }),
} });
let rulesDir;
mock.module('electron', { namedExports: { app: { getPath: () => rulesDir }, shell: {} } });
const { MultiTeam, ruleFits, instructionFiles, instructionLines } = await import('../src/multi.js');
const { listRules, rulesPrompt, rulesText } = await import('../src/rules.js');
const { AgentSession } = await import('../src/sessions.js');
const { roleTools } = await import('../src/tool-profile.js');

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
  for (const roles of [['planning', 'code'], ['planning', 'design'], ['planning', 'model3d'], ['planning', 'testing']]) {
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

test('a lead without a testing role hands the browser and screenshots to the member that owns the checks', () => {
  const team = fixture();
  assert.equal(team.leadBrowser(), false);
  assert.doesNotMatch(team.leadPrompt(), /review the result in the browser/);
  assert.match(team.leadPrompt(), /screenshots and tests are "Qwen"'s work/);
  const coderOnly = fixture();
  coderOnly.multi.members[0].roles = ['code', 'review'];
  assert.equal(coderOnly.leadBrowser(), false, 'without a tester the coder runs the checks');
  assert.match(coderOnly.leadPrompt(), /screenshots and tests are "Qwen"'s work/);
  for (const roles of [['planning', 'testing'], ['planning', 'code'], ['planning', 'design']]) {
    assert.equal(fixture(roles).leadBrowser(), true, `${roles} checks its own work`);
    assert.doesNotMatch(fixture(roles).leadPrompt(), /'s work: rules and skills that say to verify/);
  }
  const solo = fixture();
  solo.multi.members = solo.multi.members.filter((m) => m.provider !== 'qwen');
  assert.equal(solo.leadBrowser(), true, 'nobody else can check, so the lead does');
});

test('rules with roles go to the AIs that hold them; the lead keeps them only when no member does', (t) => {
  rulesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-rules-'));
  t.after(() => fs.rmSync(rulesDir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(rulesDir, 'rules'));
  const write = (id, text) => fs.writeFileSync(path.join(rulesDir, 'rules', id), text);
  write('01-core.md', '# Core\n\n- Every AI.\n');
  write('02-code.md', '---\nroles: code, design testing\n---\n# Writing code\n\n- Find the callers first.\n');
  write('03-game.md', '---\nroles: code\n---\n# Games\n\n- Read the game guide.\n');
  const code = listRules().find((r) => r.id === '02-code.md');
  assert.deepEqual(code.roles, ['code', 'design', 'testing']);
  assert.equal(code.name, 'Writing code', 'the title comes after the front matter');
  assert.doesNotMatch(code.description, /roles/);
  const always = ['01-core.md', '02-code.md'];
  const { multi } = fixture();
  const lead = rulesPrompt(always, ruleFits(multi, 'nemo'));
  assert.match(lead, /Every AI/);
  assert.doesNotMatch(lead, /Writing code|Games/, 'Planning + Text leaves code rules to the coder, Always or on demand');
  const coder = rulesPrompt(always, ruleFits(multi, 'qwen'));
  assert.match(coder, /Every AI/);
  assert.match(coder, /# Writing code\n\n- Find the callers first/);
  assert.doesNotMatch(coder, /^---|roles:/m, 'front matter never reaches a prompt');
  assert.match(coder, /Games: .*03-game\.md/, 'on-demand rules are routed too');
  const solo = fixture().multi;
  solo.members = solo.members.filter((m) => m.provider !== 'qwen');
  assert.match(rulesPrompt(always, ruleFits(solo, 'nemo')), /Writing code/, 'nobody else codes, so the lead keeps it');
  assert.match(rulesPrompt(always, ruleFits(fixture(['planning', 'design']).multi, 'nemo')), /Writing code/);
  assert.match(rulesPrompt(always, ruleFits(fixture(['planning'], 'Owns: all code of the project').multi, 'nemo')), /Writing code/);
  assert.match(rulesPrompt(always), /Writing code/, 'an ordinary chat gets every rule');
  assert.equal(rulesText(['02-code.md']), '# Writing code\n\n- Find the callers first.', 'a rule chosen for an AI comes without its front matter');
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

test('the lead hands a member the skills and rules for its task, and the router knows it is a member', async () => {
  const team = new MultiTeam({
    multi: fixture().multi,
    nameOf: (id) => ({ qwen: 'Qwen', nemo: 'Nemo', image: 'Image model' })[id],
    hasServer: () => true,
    memberEnv: async () => ({ env: {}, model: 'qwen-model' }),
    cwd: '/test/project',
    library: () => ({
      skills: [{ tool: 'agent-desk:web-site', description: 'Build a website' }, { tool: 'agent-desk:fix-bug', description: 'Fix a bug' }],
      rules: [{ id: 'code-style.md', name: 'Code style', description: '' }],
    }),
    ruleText: (ids) => ids.map((id) => `text of ${id}`).join('\n'),
  });
  team.session = { emit() {}, permissionMode: 'bypassPermissions', askPermission() { throw new Error('not used'); } };
  const prompt = team.leadPrompt();
  assert.match(prompt, /Skills and rules for members/);
  assert.match(prompt, /agent-desk:web-site: Build a website/);
  assert.match(prompt, /code-style\.md: Code style/);
  const response = await team.mcpServer().tools[0].callback({ member: 'Qwen', task: 'Build index.html', skills: ['web-site', 'nope'], rules: ['code-style'] });
  const run = runs.at(-1);
  assert.equal(run.options.env.MODEL_LOOM_MEMBER, '1');
  assert.match(run.input.message.content, /^Build index\.html/);
  assert.match(run.input.message.content, /`agent-desk:web-site`\. Load each with the Skill tool/);
  assert.match(run.input.message.content, /text of code-style\.md/);
  assert.doesNotMatch(run.input.message.content, /fix-bug/);
  assert.match(response.content[0].text, /^Not passed \(no such skill or rule\): nope\./);
});

test('members think at the chat\'s current level unless their own Thinking is set in the team', async () => {
  const team = fixture();
  team.session = { emit() {}, thinking: 'low' };
  await team.run(team.multi.members[0], 'Write HTML');
  assert.equal(runs.at(-1).options.effort, 'low', 'the chat\'s Thinking reaches the member');
  team.multi.members[0].thinking = 'extra';
  await team.run(team.multi.members[0], 'Write HTML');
  assert.equal(runs.at(-1).options.effort, 'xhigh', 'the member\'s own level wins');

  const lead = new AgentSession({ id: 'lead-thinking', env: {}, thinking: 'high', fixedThinking: 'low', emit() {} });
  assert.equal(runs.at(-1).options.effort, 'low');
  await lead.setThinking('medium');
  assert.equal(lead.thinking, 'medium', 'the chat level still reaches the members');
  assert.equal(runs.at(-1).effortLevel, undefined, 'the lead keeps its own level');
  lead.close();
});

test('a no-screenshot tester runs the checks without screenshots or pictures, and the lead knows it', async () => {
  const team = new MultiTeam({
    multi: { name: 'Opus_Qwen', members: [{ provider: 'opus', roles: ['planning'] }, { provider: 'qwen', roles: ['code', 'testing-noshot'] }] },
    nameOf: (id) => ({ opus: 'Opus', qwen: 'Qwen' })[id],
    memberEnv: async () => ({ env: {}, model: 'qwen-model' }),
    cwd: '/test/project',
  });
  team.session = { emit() {} };
  const prompt = team.leadPrompt();
  assert.match(prompt, /without screenshots/);
  assert.doesNotMatch(prompt, /judge its report and the screenshot files/);
  assert.equal(team.leadBrowser(), false, 'the lead does not take over the screenshots');
  await team.run(team.multi.members[1], 'Check the page');
  const { options } = runs.at(-1);
  assert.ok(options.disallowedTools.includes('mcp__browser__browser_screenshot'));
  assert.match(options.systemPrompt.append, /takes no screenshots/);
  const hook = options.hooks.PreToolUse[0].hooks[0];
  const deny = async (call) => (await hook(call)).hookSpecificOutput?.permissionDecision === 'deny';
  assert.ok(await deny({ tool_name: 'Read', tool_input: { file_path: 'shots/home.png' } }));
  assert.ok(await deny({ tool_name: 'Bash', tool_input: { command: 'npx playwright screenshot http://localhost:3000 a.png' } }));
  assert.ok(await deny({ tool_name: 'Bash', tool_input: { command: 'screencapture -x s.png' } }));
  for (const tool of ['observe', 'click', 'press', 'type', 'key', 'scroll']) assert.ok(await deny({ tool_name: `mcp__computer__computer_${tool}`, tool_input: {} }));
  assert.equal(await deny({ tool_name: 'Bash', tool_input: { command: 'npm test' } }), false);
  assert.equal(await deny({ tool_name: 'Read', tool_input: { file_path: 'src/app.js' } }), false);
  assert.ok(roleTools({ roles: ['testing-noshot'] }).includes('Bash'));
});

const planningTeam = (members) => {
  const team = new MultiTeam({
    multi: { name: 'Plan', members },
    nameOf: (id) => ({ nemo: 'Nemo', opus: 'Opus', qwen: 'Qwen' })[id],
    memberEnv: async (id) => ({ env: {}, model: id + '-model' }),
    cwd: '/test/project',
  });
  team.session = { emit() {}, thinking: 'medium' };
  return team;
};

test('Code planning by another member: it plans the coder\'s task first and answers up to 3 questions in one session', async () => {
  const team = planningTeam([{ provider: 'nemo', roles: ['planning'] }, { provider: 'opus', roles: ['code-planning'], thinking: 'low' }, { provider: 'qwen', roles: ['code'] }]);
  assert.match(team.leadPrompt(), /Model Loom has it plan each code task/);
  const start = runs.length;
  await team.run(team.multi.members[2], 'Build the cart');
  const [plan, coder] = runs.slice(start);
  assert.equal(plan.options.model, 'opus-model');
  assert.deepEqual(plan.options.tools, ['Read', 'Glob', 'Grep']);
  assert.deepEqual(plan.options.skills, []);
  assert.equal(plan.options.effort, 'low', 'the planner\'s own thinking');
  assert.match(plan.input, /Build the cart/);
  assert.equal((await plan.options.canUseTool('Write', {})).behavior, 'deny');
  assert.equal(coder.options.model, 'qwen-model');
  assert.match(coder.input.message.content, /# Implementation plan from Opus \(Code planning\)\n[^]*done/);
  assert.match(coder.options.systemPrompt.append, /mcp__planner__ask_code_planner/);
  const ask = coder.options.mcpServers.planner.tools[0].callback;
  for (let i = 0; i < 3; i++) assert.equal((await ask({ question: 'Where does the total go?' })).content[0].text, 'done');
  assert.equal(runs.at(-1).options.resume, 'sdk-opus-model', 'questions continue the planning session');
  assert.ok((await ask({ question: 'One more?' })).isError, 'the fourth question is refused');
});

test('a lead with Code planning keeps a brief that already has a plan; the coder still asks it', async () => {
  const team = planningTeam([{ provider: 'opus', roles: ['planning', 'code-planning'] }, { provider: 'qwen', roles: ['code'] }]);
  assert.match(team.leadPrompt(), /Model Loom runs a separate planning session of yours/);
  const start = runs.length;
  await team.run(team.multi.members[1], 'Build the cart\n\n**Implementation plan:**\n1. Start in src/cart.js');
  assert.equal(runs.length - start, 1, 'no separate planning run');
  const ask = runs.at(-1).options.mcpServers.planner.tools[0].callback;
  await ask({ question: 'Which file?' });
  assert.equal(runs.at(-1).options.model, 'opus-model');
  assert.match(runs.at(-1).input, /# The task you plan for\nBuild the cart[^]*# Question from Qwen\nWhich file\?/);
});

test('a brief only counts as planned when the heading is followed by real steps', async () => {
  const planned = (brief) => {
    const team = planningTeam([{ provider: 'opus', roles: ['planning', 'code-planning'] }, { provider: 'qwen', roles: ['code'] }]);
    const start = runs.length;
    return team.run(team.multi.members[1], brief).then(() => runs.length - start === 1);
  };
  assert.equal(await planned('Build the cart\n\nImplementation plan:\n1. Start in src/cart.js'), true, 'numbered step after the heading');
  assert.equal(await planned('Build the cart\n\n**Implementation plan:**\n- start in src/cart.js'), true, 'bullet after the heading');
  assert.equal(await planned('Build the cart.\n\nImplementation plan: none yet'), false, '"none yet" is not a plan');
  assert.equal(await planned('Build the cart.\n\nImplementation plan is missing'), false, 'no colon, no plan');
});

test('a lead with Code planning gets a separate planning run when its brief has no plan', async () => {
  const team = planningTeam([{ provider: 'opus', roles: ['planning', 'code-planning'] }, { provider: 'qwen', roles: ['code'] }]);
  const start = runs.length;
  await team.run(team.multi.members[1], 'Fix the cart total in src/cart.js');
  const [plan, coder] = runs.slice(start);
  assert.equal(runs.length - start, 2, 'a planning run, then the coder');
  assert.equal(plan.options.model, 'opus-model');
  assert.deepEqual(plan.options.tools, ['Read', 'Glob', 'Grep']);
  assert.match(coder.input.message.content, /# Implementation plan from Opus \(Code planning\)/);
  const ask = coder.options.mcpServers.planner.tools[0].callback;
  await ask({ question: 'Where does the total go?' });
  assert.equal(runs.at(-1).options.resume, 'sdk-opus-model', 'the question resumes the planning session');
});

test('3D planner plans before modeling, resumes its session, limits questions and resets for the next task', async () => {
  const team = planningTeam([{ provider: 'nemo', roles: ['planning'] }, { provider: 'opus', roles: ['model3d-planning'] }, { provider: 'qwen', roles: ['model3d'] }]);
  assert.match(team.leadPrompt(), /3D model planning[^]*ask_3d_model_planner/);
  const start = runs.length;
  await team.run(team.multi.members[2], 'Build a rally bike as assets/bike.glb');
  const [plan, modeler] = runs.slice(start);
  assert.equal(runs.length - start, 2);
  assert.match(plan.input, /Plan this 3D modeling task/);
  assert.match(plan.options.systemPrompt.append, /silhouette and proportions/);
  const guidance = plan.options.systemPrompt.append;
  for (const section of ['1. Reference and style:', '2. Shape contract:', '3. Construction:', '4. Surface and materials:', '5. Visual checkpoints:', '6. Delivery:']) {
    assert.ok(guidance.includes(section), section);
  }
  assert.match(guidance, /Do not assume photos from the parent chat are visible/);
  assert.match(guidance, /host-local anchors/);
  assert.match(guidance, /autonomous work checkpoints, not user approval gates/);
  assert.match(team.leadPrompt(), /explicit reference manifest/);
  assert.deepEqual(plan.options.tools, ['Read', 'Glob', 'Grep']);
  for (const tool of ['Write', 'Bash']) assert.equal((await plan.options.canUseTool(tool, {})).behavior, 'deny');
  assert.match(modeler.input.message.content, /Implementation plan from Opus \(3D model planning\)/);
  assert.ok(roleTools({ roles: ['model3d'] }).includes('Bash'));
  assert.ok(!roleTools({ roles: ['model3d-planning'] }).includes('Write'));
  const ask = modeler.options.mcpServers.planner.tools[0].callback;
  for (let i = 0; i < 3; i++) assert.equal((await ask({ question: 'How should the wheel topology change?' })).isError, undefined);
  assert.equal(runs.at(-1).options.resume, 'sdk-opus-model');
  const before = runs.length;
  assert.ok((await ask({ question: 'Fourth?' })).isError);
  assert.equal(runs.length, before);
  await team.run(team.multi.members[2], 'Build a helmet');
  const nextModeler = runs.at(-1);
  assert.equal((await nextModeler.options.mcpServers.planner.tools[0].callback({ question: 'Which construction?' })).isError, undefined);
  const nextPlan = runs[before];
  assert.equal(nextPlan.options.resume, undefined, 'a new task starts a fresh planning session');
});

test('3D planning always uses a separate session even for a planning lead; no self-consultation', async () => {
  const team = planningTeam([{ provider: 'opus', roles: ['planning', 'model3d-planning'] }, { provider: 'qwen', roles: ['model3d'] }]);
  const start = runs.length;
  await team.run(team.multi.members[1], 'Make a bike\nImplementation plan:\n1. Build wheels');
  assert.equal(runs.length - start, 2);
  assert.equal(runs[start].options.model, 'opus-model');
  assert.equal(team.planningFor(team.multi.members[0], 'test', 'model3d'), null);
  team.multi.members[1].roles = ['code'];
  assert.equal(team.planningFor(team.multi.members[1], 'test'), null);
});

test('code and 3D planners keep separate sessions, plans and question budgets for a dual-role member', async () => {
  const team = planningTeam([{ provider: 'nemo', roles: ['planning', 'code-planning'] }, { provider: 'opus', roles: ['model3d-planning'] }, { provider: 'qwen', roles: ['code', 'model3d'] }]);
  const start = runs.length;
  await team.run(team.multi.members[2], 'Create a procedural bike asset');
  const [codePlan, modelPlan, worker] = runs.slice(start);
  assert.equal(codePlan.options.model, 'nemo-model');
  assert.equal(modelPlan.options.model, 'opus-model');
  assert.match(worker.input.message.content, /Code planning[^]*3D model planning/);
  const tools = worker.options.mcpServers.planner.tools;
  assert.equal(tools.length, 2);
  for (let i = 0; i < 3; i++) await tools[0].callback({ question: 'Code structure?' });
  assert.ok((await tools[0].callback({ question: 'Fourth code question?' })).isError);
  assert.equal((await tools[1].callback({ question: 'Improve silhouette?' })).isError, undefined);
  assert.equal(runs.at(-1).options.resume, 'sdk-opus-model');
});

test('every brief names the instruction files, so a member does not search the disk for them', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-home-'));
  const project = path.join(home, 'Documents', 'Game');
  fs.mkdirSync(path.join(project, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(home, '.claude'));
  for (const file of [path.join(home, '.claude', 'CLAUDE.md'), path.join(home, 'Documents', 'AGENTS.md'), path.join(project, 'AGENTS.md'), path.join(project, '.claude', 'CLAUDE.md')]) fs.writeFileSync(file, 'x');
  const files = instructionFiles(project, home);
  assert.deepEqual(files, [path.join(home, '.claude', 'CLAUDE.md'), path.join(home, 'Documents', 'AGENTS.md'), path.join(project, 'AGENTS.md'), path.join(project, '.claude', 'CLAUDE.md')]);
  assert.match(instructionLines(project, home), /do not search for AGENTS\.md/);
  const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-bare-'));
  assert.match(instructionLines(bare, bare), /has no AGENTS\.md or CLAUDE\.md/);
  fs.rmSync(bare, { recursive: true, force: true });
  const { brief } = fixture().assigned('Build the page');
  assert.match(brief, /^Build the page[^]*# Instruction files[^]*do not search outside the project folder/);
  fs.rmSync(home, { recursive: true, force: true });
});
