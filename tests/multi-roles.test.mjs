import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock, test } from 'node:test';

const runs = [];
// Messages a run with this model streams before its result, as a coder's tool calls would.
const scripted = new Map();
const beforeResult = new Map();
// Results a model gives, in order (then 'done').
const answers = new Map();
// The runs of a task without the code planner's review of its report.
const work = (list) => list.filter((run) => !String(run.input).includes('# Review before the report'));
const lastCoder = () => runs.findLast((run) => run.options.mcpServers?.planner);
mock.module('@anthropic-ai/claude-agent-sdk', { namedExports: {
  query: ({ prompt, options }) => {
    const run = { options, prompt };
    let window = Number(options.env?.CLAUDE_CODE_MAX_CONTEXT_TOKENS) || 100000;
    runs.push(run);
    return {
      close() {},
      async stopTask(id) { (run.stoppedTasks ||= []).push(id); },
      async setMaxThinkingTokens(tokens) { run.thinkingTokens = tokens; },
      async applyFlagSettings({ env, effortLevel }) { if (effortLevel) run.effortLevel = effortLevel; if (!env) return; window = Number(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS) || window; },
      async getContextUsage() { return { totalTokens: 13000, maxTokens: window, rawMaxTokens: window, percentage: 1300000 / window }; },
      async *[Symbol.asyncIterator]() {
        const queue = typeof prompt === 'string' ? null : prompt[Symbol.asyncIterator]();
        run.input = queue ? (await queue.next()).value : prompt;
        run.inputs = [run.input];
        yield { type: 'system', subtype: 'init', session_id: 'sdk-' + options.model };
        yield { type: 'assistant', message: { content: [] } };
        for (const message of scripted.get(options.model) || []) yield message;
        await beforeResult.get(options.model)?.(run);
        yield { type: 'result', result: answers.get(options.model)?.shift() ?? 'done', is_error: false };
        // A queued prompt may get more messages after a result (a review sent back); each gets its own result.
        while (queue) {
          const next = await queue.next();
          if (next.done) break;
          run.inputs.push(next.value);
          yield { type: 'result', result: answers.get(options.model)?.shift() ?? 'done', is_error: false };
        }
      },
    };
  },
  createSdkMcpServer: (options) => options,
  tool: (name, _description, schema, callback) => ({ name, schema, callback }),
} });
let rulesDir;
mock.module('electron', { namedExports: { app: { getPath: () => rulesDir }, shell: {}, safeStorage: {} } });
const { MultiTeam, ruleFits, instructionFiles, instructionLines, visualStage, noImageInput, markNoImageInput } = await import('../src/multi.js');
const { upsertMulti } = await import('../src/settings.js');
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

test('Planner + Text cannot create even a tiny HTML page, or integrate the logo itself', () => {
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

test('a resumed chat renders its system prompt fresh, so a switch to a Multi AI reaches the lead', () => {
  const fresh = new AgentSession({ id: 'fresh', env: {}, emit() {}, rules: 'lead of this team' });
  assert.equal(runs.at(-1).options.systemPrompt.snapshot, undefined);
  fresh.close();
  const resumed = new AgentSession({ id: 'resumed', env: {}, emit() {}, resume: 'old-chat', rules: 'lead of this team' });
  assert.equal(runs.at(-1).options.systemPrompt.snapshot, false);
  assert.match(runs.at(-1).options.systemPrompt.append, /lead of this team/);
  resumed.close();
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
  assert.match(run.options.systemPrompt.append, /Code generator/);
  assert.doesNotMatch(run.options.systemPrompt.append, /Your roles:\n- Planner/);
  assert.match(run.options.systemPrompt.append, /stop early and report the alternative instead of building it/);
  assert.match(run.options.systemPrompt.append, /only searches your new source for the lines you wrote proves nothing/);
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
  const saved = [];
  team.saveWindow = (provider, usage) => saved.push([provider, usage.rawMaxTokens]);
  team.memberEnv = async () => ({ env: {}, model: 'qwen-model',
    refreshContextLimits: async () => ({ contextInfo: { contextWindow: 64000, maxOutput: 4000, contextSource: 'server' }, env: { CLAUDE_CODE_MAX_CONTEXT_TOKENS: '64000', CLAUDE_CODE_MAX_OUTPUT_TOKENS: '4000' } }),
  });
  await team.run(team.multi.members[0], 'Write HTML');
  const contexts = team.contextUsage(leadUsage);
  assert.equal(contexts.find(item => item.provider === 'qwen').usage.rawMaxTokens, 64000);
  assert.equal(contexts.find(item => item.provider === 'nemo').usage.rawMaxTokens, 30000);
  // The window the member's model reported corrects the one Model Loom remembers for it.
  assert.deepEqual(saved.at(-1), ['qwen', 64000]);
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
  assert.match(prompt, /Code generator: writing and changing code.*Brief: what to build or change/);
  assert.doesNotMatch(prompt, /stays inside the files and scope of the brief/, 'a member\'s Limits are in its own prompt');
  assert.doesNotMatch(prompt, /findings ranked by severity/, 'a member\'s Output is in its own prompt');
  assert.match(prompt, /Image generator: images: illustrations/);
  assert.doesNotMatch(prompt, /Image generator.*Brief:/, 'a media model\'s brief is its tool call');
  assert.match(prompt, /Planner\. Owns: .* Limits: does not do a step/, 'the lead keeps its own full contract');
  assert.match(prompt, /group image_edit/);
  const custom = fixture();
  custom.multi.members[0].custom = 'Owns: only the frontend';
  assert.match(custom.leadPrompt(), /Custom rules:\n {4}Owns: only the frontend/);
  assert.match(prompt, /smallest fix you see\. A mechanism the user suggests/);
  assert.match(prompt, /never brief "finish the half-done work"/);
  assert.match(prompt, /check a visible or runtime change in the running result/);
  assert.match(prompt, /"Not verified" is only for when no tool can run it, and then it is not fixed/);
  assert.match(prompt, /get data from the running result before the next brief/);
  assert.match(prompt, /a fix that worked once as general advice/);
  assert.match(prompt, /small batches and check each/);
  // +500 for the three planning lines above (brief the goal, rethink after a failure, look at visible changes).
  // +300 for checking in the running result and not passing on one fix as general advice.
  assert.match(prompt, /ONE delegation per stage/);
  assert.match(prompt, /a stage stuck on one problem gets update_task/);
  assert.match(prompt, /at most ~15% over the coder alone/);
  assert.match(prompt, /add no numeric targets the user did not ask for/);
  // +250 for no numeric targets the user did not ask for (a tuning loop cost 45 of 67 min).
  // +350 for one delegation per coder, the time budget and one fix round (a 34-min task took 4 h in three stages).
  // +200 for the fix round: missing required checks first, smallest fixes, no redesign (a Jeep fix stage redesigned
  // the scenery, a new leaf hid the car, and four required views were never checked).
  assert.match(prompt, /A fix round: first the required checks still missing/);
  assert.match(prompt, /verify each required view\/state on one revision/);
  // +250 for the visual direction of work the user sees (Opus leading, GPT coding: the brief covered the code only,
  // GPT chose the look and the lead redid it).
  assert.match(prompt, /add a block starting "Visual direction"/);
  // +200 for building in stages and reading the status every 15 min (one 2 h 45 min delegation gave no result).
  assert.ok(prompt.length < 6250, `lead prompt grew to ${prompt.length} chars`);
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
  assert.doesNotMatch(lead, /Writing code|Games/, 'Planner + Text leaves code rules to the coder, Always or on demand');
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

const planningTeam = (members, { reviewReports = false } = {}) => {
  const team = new MultiTeam({
    reviewReports,
    multi: { name: 'Plan', members },
    nameOf: (id) => ({ nemo: 'Nemo', opus: 'Opus', qwen: 'Qwen' })[id],
    memberEnv: async (id) => ({ env: {}, model: id + '-model' }),
    cwd: '/test/project',
  });
  team.session = { emit() {}, thinking: 'medium' };
  return team;
};

test('Code planner by another member: it plans the coder\'s task first and answers up to 3 questions in one session', async () => {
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
  assert.match(coder.input.message.content, /# Implementation plan from Opus \(Code planner\)\n[^]*done/);
  // The plan is a skeleton: the coder builds the inside of each part its own way.
  assert.match(coder.input.message.content, /This is the skeleton: [^\n]*Everything inside the parts is yours to build/);
  assert.match(plan.options.systemPrompt.append || plan.options.systemPrompt, /skeleton of the work[^]*no algorithms spelled out, formulas, constants/);
  assert.match(coder.options.systemPrompt.append, /mcp__planner__ask_code_planner/);
  const ask = coder.options.mcpServers.planner.tools[0].callback;
  for (let i = 0; i < 3; i++) assert.equal((await ask({ question: 'Where does the total go?' })).content[0].text, 'done');
  assert.equal(runs.at(-1).options.resume, 'sdk-opus-model', 'questions continue the planning session');
  assert.ok((await ask({ question: 'One more?' })).isError, 'the fourth question is refused');
});

test('a question to the planner carries what the coder did since it started, then only what is new', async () => {
  const team = planningTeam([{ provider: 'nemo', roles: ['planning'] }, { provider: 'opus', roles: ['code-planning'] }, { provider: 'qwen', roles: ['code'] }]);
  const assistant = (content) => ({ type: 'assistant', message: { content } });
  const results = (...content) => ({ type: 'user', message: { content } });
  scripted.set('qwen-model', [
    assistant([{ type: 'text', text: 'Running the tests first.' }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test' } }]),
    results({ type: 'tool_result', tool_use_id: 't1', is_error: true, content: [{ type: 'text', text: 'FAIL cart.test.js: total is NaN' }] }),
    assistant([{ type: 'tool_use', id: 'q1', name: 'mcp__planner__ask_code_planner', input: { question: 'old' } }]),
    results({ type: 'tool_result', tool_use_id: 'q1', content: 'the planner answer' }),
  ]);
  try {
    await team.run(team.multi.members[2], 'Build the cart');
  } finally { scripted.delete('qwen-model'); }
  const ask = lastCoder().options.mcpServers.planner.tools[0].callback;
  await ask({ question: 'Parse prices as cents or floats?' });
  const first = runs.at(-1).input;
  assert.ok(first.includes('Long notes, calls and results are shortened in this log only; do not treat a shortened entry as something the coder missed.'));
  assert.match(first, /# What Qwen did since it started[^]*Note: Running the tests first\.\nCall Bash: \{"command":"npm test"\}\nResult \(error\): FAIL cart\.test\.js: total is NaN\n\n# Question from Qwen\nParse prices/);
  assert.doesNotMatch(first, /the planner answer|"old"/, 'its own planner calls are not in the log');
  assert.match(first, /read a file only when/);
  await ask({ question: 'And rounding?' });
  assert.doesNotMatch(runs.at(-1).input, /# What Qwen did|npm test/, 'nothing new since the last question, nothing resent');
});

test('Code planner as an advisor: no plan up front, short answers that may read files, with the activity log', async () => {
  const team = planningTeam([{ provider: 'nemo', roles: ['planning'] }, { provider: 'opus', roles: ['code-planning'], planMode: 'advisor' }, { provider: 'qwen', roles: ['code'] }]);
  assert.match(team.leadPrompt(), /as the advisor: Model Loom makes no implementation plan up front/);
  scripted.set('qwen-model', [
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'src/cart.js' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'export const total = (items) => items.reduce(add)' }] } },
  ]);
  const start = runs.length;
  try {
    await team.run(team.multi.members[2], 'Fix the cart total');
  } finally { scripted.delete('qwen-model'); }
  const [coder] = work(runs.slice(start));
  assert.equal(work(runs.slice(start)).length, 1, 'no planning run before the coder');
  assert.match(coder.input.message.content, /^Fix the cart total/);
  assert.doesNotMatch(coder.input.message.content, /Implementation plan/, 'the brief has no plan');
  assert.match(coder.options.systemPrompt.append, /Code planner: advisor[^]*reviews your result automatically before your report reaches the lead/);
  const ask = coder.options.mcpServers.planner.tools[0].callback;
  await ask({ question: 'reduce without an initial value: add 0?' });
  const advice = runs.at(-1);
  assert.equal(advice.options.model, 'opus-model');
  assert.deepEqual(advice.options.tools, ['Read', 'Glob', 'Grep'], 'reads the task\'s files the shortened log does not show');
  assert.ok(advice.options.maxTurns > 1 && advice.options.maxTurns <= 6, 'a few turns to read, not a planning session');
  assert.equal((await advice.options.canUseTool('Read', {})).behavior, 'allow');
  assert.equal((await advice.options.canUseTool('Bash', {})).behavior, 'deny');
  assert.equal((await advice.options.canUseTool('Edit', {})).behavior, 'deny');
  assert.equal(typeof advice.options.systemPrompt, 'string', 'its own short prompt, not Claude Code\'s');
  assert.match(advice.options.systemPrompt, /You can read files \(Read, Glob, Grep\), nothing else[^]*the requirements decide, never the log[^]*At most about 150 words/);
  assert.match(advice.input, /# The task Qwen works on\nFix the cart total[^]*Call Read: \{"file_path":"src\/cart\.js"\}\nResult: export const total[^]*# Question from Qwen\nreduce without/);
  await ask({ question: 'Next?' });
  assert.equal(runs.at(-1).options.resume, 'sdk-opus-model', 'later questions continue the advisor conversation');
  assert.match(advice.options.systemPrompt, /You run nothing[^]*a probe the coder runs before relying on it, never as a decision[^]*probe the reference itself on edge cases: no items or empty output/);
  // A plan the lead still sends is an outline in advisor mode, not a fixed contract.
  const before = runs.length;
  scripted.set('qwen-model', [{ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't2', name: 'Read', input: { file_path: 'src/cart.js' } }] } }]);
  try {
    await team.run(team.multi.members[2], 'Fix the cart total', { plan: { steps: ['Run the reference command from the spec.'], checks: ['test every rule'] } });
  } finally { scripted.delete('qwen-model'); }
  const coder2 = work(runs.slice(before))[0];
  assert.match(coder2.input.message.content, /# Supplied outline from the lead\nA suggestion, not a contract[^]*Probe any command or check it names[^]*1\. Run the reference command/);
  assert.doesNotMatch(coder2.input.message.content, /checks are fixed/);
});

test('a long advice is cut to its limit', async () => {
  const team = planningTeam([{ provider: 'nemo', roles: ['planning'] }, { provider: 'opus', roles: ['code-planning'], planMode: 'advisor' }, { provider: 'qwen', roles: ['code'] }]);
  await team.run(team.multi.members[2], 'Fix the cart total');
  const ask = lastCoder().options.mcpServers.planner.tools[0].callback;
  team.memberEnv = async (id) => ({ env: {}, model: id + '-model', queryFactory: () => ({
    async *[Symbol.asyncIterator]() { yield { type: 'result', result: 'x'.repeat(5000), is_error: false }; } }) });
  const text = (await ask({ question: 'Long?' })).content[0].text;
  assert.match(text, /^x{3000}\n…\[advice cut at 3000 characters\]$/);
});

test('settings keep the advisor mode only on the Code planner member', async () => {
  const { upsertMulti } = await import('../src/settings.js');
  const settings = { providers: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }], multis: [] };
  const saved = (members) => upsertMulti(settings, { name: 'T', members }).settings.multis[0].members;
  const [lead, advisor] = saved([{ provider: 'a', roles: ['planning'], planMode: 'advisor' }, { provider: 'b', roles: ['code', 'code-planning'], planMode: 'advisor' }]);
  assert.equal(lead.planMode, undefined, 'no Code planner, no mode');
  assert.equal(advisor.planMode, 'advisor');
  assert.equal(saved([{ provider: 'a', roles: ['planning'] }, { provider: 'b', roles: ['code-planning'], planMode: 'other' }])[1].planMode, undefined);
});

test('the activity trail keeps the newest entries within its limit and both ends of a long result', async () => {
  const { activityTrail } = await import('../src/multi.js');
  const trail = activityTrail(300);
  const long = 'start ' + 'x'.repeat(3000) + ' Error: at the end';
  trail.observe({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'a', content: long }] } });
  assert.match(trail.since().text, /^Result: start [^]*chars not shown in this log; the coder saw the full text[^]*Error: at the end$/);
  for (let i = 0; i < 20; i++) trail.observe({ type: 'assistant', message: { content: [{ type: 'text', text: `step ${i}` }] } });
  const { text, dropped } = trail.since();
  assert.ok(text.length <= 300, 'within the limit');
  assert.match(text, /step 19$/);
  assert.equal(dropped, true);
  assert.equal(trail.since(trail.count).text, '');
});

test('a lead with Code planner keeps a brief that already has a plan; the coder still asks it', async () => {
  const team = planningTeam([{ provider: 'opus', roles: ['planning', 'code-planning'] }, { provider: 'qwen', roles: ['code'] }]);
  assert.match(team.leadPrompt(), /Model Loom runs a separate planning session of yours/);
  const start = runs.length;
  await team.run(team.multi.members[1], 'Build the cart\n\n**Implementation plan:**\n1. Start in src/cart.js');
  assert.equal(work(runs.slice(start)).length, 1, 'no separate planning run');
  const ask = lastCoder().options.mcpServers.planner.tools[0].callback;
  await ask({ question: 'Which file?' });
  assert.equal(runs.at(-1).options.model, 'opus-model');
  assert.match(runs.at(-1).input, /# The task you plan for\nBuild the cart[^]*# Question from Qwen\nWhich file\?/);
});

test('a brief only counts as planned when the heading is followed by real steps', async () => {
  const planned = (brief) => {
    const team = planningTeam([{ provider: 'opus', roles: ['planning', 'code-planning'] }, { provider: 'qwen', roles: ['code'] }]);
    const start = runs.length;
    return team.run(team.multi.members[1], brief).then(() => work(runs.slice(start)).length === 1);
  };
  assert.equal(await planned('Build the cart\n\nImplementation plan:\n1. Start in src/cart.js'), true, 'numbered step after the heading');
  assert.equal(await planned('Build the cart\n\n**Implementation plan:**\n- start in src/cart.js'), true, 'bullet after the heading');
  assert.equal(await planned('Build the cart.\n\nImplementation plan: none yet'), false, '"none yet" is not a plan');
  assert.equal(await planned('Build the cart.\n\nImplementation plan is missing'), false, 'no colon, no plan');
});

test('a lead with Code planner gets a separate planning run when its brief has no plan', async () => {
  const team = planningTeam([{ provider: 'opus', roles: ['planning', 'code-planning'] }, { provider: 'qwen', roles: ['code'] }]);
  const start = runs.length;
  await team.run(team.multi.members[1], 'Fix the cart total in src/cart.js');
  const [plan, coder] = work(runs.slice(start));
  assert.equal(work(runs.slice(start)).length, 2, 'a planning run, then the coder');
  assert.equal(plan.options.model, 'opus-model');
  assert.deepEqual(plan.options.tools, ['Read', 'Glob', 'Grep']);
  assert.match(coder.input.message.content, /# Implementation plan from Opus \(Code planner\)/);
  const ask = coder.options.mcpServers.planner.tools[0].callback;
  await ask({ question: 'Where does the total go?' });
  assert.equal(runs.at(-1).options.resume, 'sdk-opus-model', 'the question resumes the planning session');
});

test('3D planner plans before modeling, resumes its session, limits questions and resets for the next task', async () => {
  const team = planningTeam([{ provider: 'nemo', roles: ['planning'] }, { provider: 'opus', roles: ['model3d-planning'] }, { provider: 'qwen', roles: ['model3d'] }]);
  assert.match(team.leadPrompt(), /3D model planner[^]*ask_3d_model_planner/);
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
  assert.match(modeler.input.message.content, /Implementation plan from Opus \(3D model planner\)/);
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
  assert.match(worker.input.message.content, /Code planner[^]*3D model planner/);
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

test('a member whose chat outgrows its window is compressed: before each task, and once after an overflow mid-task', async () => {
  const runsHere = [];
  const answers = ['Prompt is too long', 'built'];
  const queryFactory = ({ prompt, options }) => {
    const run = { options };
    runsHere.push(run);
    return {
      close() {},
      async getContextUsage() { return null; },
      async *[Symbol.asyncIterator]() {
        run.input = (await prompt[Symbol.asyncIterator]().next()).value;
        yield { type: 'system', subtype: 'init', session_id: options.resume || 'qwen-chat' };
        const answer = answers.shift() || 'done';
        yield { type: 'result', result: answer, is_error: /too long/.test(answer) };
      },
    };
  };
  const fits = [];
  const team = new MultiTeam({
    multi: { name: 'Opus_Qwen', members: [{ provider: 'opus', roles: ['planning'] }, { provider: 'qwen', roles: ['code'] }] },
    nameOf: (id) => ({ opus: 'Opus', qwen: 'Qwen' })[id],
    memberEnv: async () => ({ env: {}, model: 'qwen-model', queryFactory }),
    fitMember: async (provider, sessionId, { force }) => { fits.push({ provider, sessionId, force }); return `${sessionId}-fit${fits.length}`; },
    cwd: '/test/project',
  });
  const progress = [];
  team.session = { emit: (event) => progress.push(event.text) };
  team.memberSessions.set('qwen', 'qwen-chat');
  const report = await team.run(team.multi.members[1], 'Build the cart');
  assert.match(report, /Report from Qwen( \(the task took \d+ min\))?:\nbuilt/);
  await team.fitting.get('qwen');
  assert.deepEqual(fits.map(({ sessionId, force }) => [sessionId, force]), [
    ['qwen-chat', false],                 // checked before the task
    ['qwen-chat-fit1', true],             // compressed after the overflow
    ['qwen-chat-fit1-fit2', false],       // compressed in the background after the report
  ]);
  assert.equal(runsHere[0].options.resume, 'qwen-chat-fit1', 'the task resumes the checked chat');
  assert.equal(runsHere[1].options.resume, 'qwen-chat-fit1-fit2', 'after the overflow, the compressed chat');
  assert.match(runsHere[1].input.message.content, /outgrew the context window[^]*Continue that task/);
  assert.equal(team.memberSessions.get('qwen'), 'qwen-chat-fit1-fit2-fit3', 'the next task resumes the chat compressed after the report');
  assert.ok(!team.fitting.has('qwen'));

  answers.push('Prompt is too long', 'Prompt is too long');
  await assert.rejects(team.run(team.multi.members[1], 'Build the checkout'), /Prompt is too long/, 'a second overflow in one task is reported');

  const failing = new MultiTeam({
    multi: team.multi, nameOf: team.nameOf, cwd: '/test/project',
    memberEnv: async () => ({ env: {}, model: 'qwen-model', queryFactory }),
    fitMember: async (_provider, _id, { force }) => { if (force) throw new Error('the window is unknown'); return null; },
  });
  failing.session = { emit() {} };
  failing.memberSessions.set('qwen', 'qwen-chat');
  answers.push('Prompt is too long');
  await assert.rejects(failing.run(failing.multi.members[1], 'Build it'), /could not compress Qwen's chat: the window is unknown/);
  assert.equal(failing.memberSessions.get('qwen'), 'qwen-chat', 'a check that compresses nothing keeps the chat');
});

test('an overflow the SDK throws ("Claude Code returned an error result: Prompt is too long") is compressed and the task goes on', async () => {
  for (const withResult of [true, false]) {
    const runsHere = [];
    const answers = ['Prompt is too long', 'built'];
    const queryFactory = ({ prompt, options }) => {
      const run = { options };
      runsHere.push(run);
      return {
        close() {},
        async getContextUsage() { return null; },
        async *[Symbol.asyncIterator]() {
          run.input = (await prompt[Symbol.asyncIterator]().next()).value;
          yield { type: 'system', subtype: 'init', session_id: options.resume || 'ink-chat' };
          const answer = answers.shift() || 'done';
          if (!/too long/.test(answer)) { yield { type: 'result', result: answer, is_error: false }; return; }
          if (withResult) yield { type: 'result', result: answer, is_error: true };
          throw new Error(`Claude Code returned an error result: ${answer}`);
        },
      };
    };
    const fits = [];
    const team = new MultiTeam({
      multi: { name: 'Opus_Ink', members: [{ provider: 'opus', roles: ['planning'] }, { provider: 'ink', roles: ['code'] }] },
      nameOf: (id) => ({ opus: 'Opus', ink: 'Ink' })[id],
      memberEnv: async () => ({ env: {}, model: 'ink-model', queryFactory }),
      fitMember: async (provider, sessionId, { force }) => { fits.push({ sessionId, force }); return `${sessionId}-fit${fits.length}`; },
      cwd: '/test/project',
    });
    team.session = { emit() {} };
    team.memberSessions.set('ink', 'ink-chat');
    const report = await team.run(team.multi.members[1], 'Build the jeep');
    assert.match(report, /Report from Ink( \(the task took \d+ min\))?:\nbuilt/, `withResult=${withResult}`);
    assert.ok(fits.some(({ force }) => force), 'compressed after the overflow');
    assert.match(runsHere[1].input.message.content, /outgrew the context window/);
    await team.fitting.get('ink');
  }
});

test("a member's next task waits for the compression after its last one; the lead and planner size tasks to its window", async () => {
  let release;
  const fits = [];
  const team = new MultiTeam({
    multi: { name: 'Plan', members: [{ provider: 'opus', roles: ['planning'] }, { provider: 'nemo', roles: ['code-planning'] }, { provider: 'qwen', roles: ['code'] }] },
    nameOf: (id) => ({ opus: 'Opus', nemo: 'Nemo', qwen: 'Qwen' })[id],
    memberEnv: async (id) => ({ env: {}, model: id + '-model' }),
    contextWindow: async (id) => ({ qwen: 200000, nemo: 1000000 })[id] || 0,
    fitMember: async (provider, sessionId, { force }) => {
      fits.push([provider, sessionId, force]);
      if (fits.length === 1) await new Promise((resolve) => { release = resolve; });
      return null;
    },
    cwd: '/test/project',
  });
  team.session = { emit() {} };
  await team.loadWindows();
  const prompt = team.leadPrompt();
  assert.match(prompt, /Member "Qwen"[^]*Context window: 200k tokens\. Model Loom compresses its chat inside a task[^]*split a build into stages by its parts/);
  assert.doesNotMatch(prompt, /about half of it/);
  assert.match(prompt, /Member "Nemo"[^]*Context window: 1000k/);
  const start = runs.length;
  const first = await team.run(team.multi.members[2], 'Build the cart');
  assert.match(runs[start].options.systemPrompt.append, /"Qwen" has a context window of 200k tokens[^]*plan the whole task as one/, 'the code planner plans for the coder\'s window');
  assert.match(first, /Qwen's context after this task: 13k of 100k tokens/);
  assert.deepEqual(fits, [['qwen', 'sdk-qwen-model', false]], 'compressed in the background after the report');
  let second = false;
  const next = team.run(team.multi.members[2], 'Build the checkout').then(() => { second = true; });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(second, false, 'the next task waits for that compression');
  release();
  await next;
  assert.deepEqual(fits.slice(1, 2), [['qwen', 'sdk-qwen-model', false]], 'then it is checked again before the task');
});

test('a coder whose server takes no images restarts its task once in a new chat, with pictures off', async () => {
  for (const thrown of [true, false]) {
    const provider = `ink-noimg-${thrown}`;
    const runsHere = [];
    const answers = ['API Error: 400 this server was started without image input (--vision), so it cannot read images', 'built'];
    const queryFactory = ({ prompt, options }) => {
      const run = { options };
      runsHere.push(run);
      return {
        close() {},
        async getContextUsage() { return null; },
        async *[Symbol.asyncIterator]() {
          run.input = (await prompt[Symbol.asyncIterator]().next()).value;
          yield { type: 'system', subtype: 'init', session_id: options.resume || `chat-${runsHere.length}` };
          const answer = answers.shift() || 'done';
          if (!/image input/.test(answer)) { yield { type: 'result', result: answer, is_error: false }; return; }
          if (!thrown) { yield { type: 'result', result: answer, is_error: true }; return; }
          throw new Error(`Claude Code returned an error result: ${answer}`);
        },
      };
    };
    const team = new MultiTeam({
      multi: { name: 'Opus_Ink', members: [{ provider: 'opus', roles: ['planning'] }, { provider, roles: ['code'] }] },
      nameOf: (id) => (id === 'opus' ? 'Opus' : 'Ink'),
      memberEnv: async () => ({ env: {}, model: 'ink-model', queryFactory }),
      cwd: '/test/project',
    });
    team.session = { emit() {} };
    const member = team.multi.members[1];
    team.memberSessions.set(provider, 'ink-chat');
    const report = await team.run(member, 'Draw the jungle');
    assert.match(report, /Report from Ink( \(the task took \d+ min\))?:\nbuilt/, `thrown=${thrown}`);
    assert.equal(runsHere.length, 2);
    assert.equal(runsHere[1].options.resume, undefined, 'the retry starts a new chat: the old one holds the picture');
    assert.match(runsHere[1].input.message.content, /Draw the jungle[^]*# Restarted by Model Loom[^]*takes no image input/);
    assert.ok(noImageInput(member));
    assert.match(runsHere[1].options.systemPrompt.append, /Screenshots and images are not your work here/);
    const hook = runsHere[1].options.hooks.PreToolUse[0].hooks[0];
    assert.equal((await hook({ tool_name: 'Read', tool_input: { file_path: '/p/shots/a.png' } }))?.hookSpecificOutput?.permissionDecision, 'deny');
    assert.notEqual((await hook({ tool_name: 'Bash', tool_input: { command: 'chrome --headless --screenshot=shots/a.png index.html' } }))?.hookSpecificOutput?.permissionDecision, 'deny', 'it may still save PNGs for the lead');
  }
});

test('the code planner plans for what the coder sees, checks each required mechanism, builds the harness first and opens images only with a looking role', async () => {
  const team = new MultiTeam({
    multi: { name: 'Plan', members: [{ provider: 'opus', roles: ['planning'] }, { provider: 'nemo-p', roles: ['code-planning'] }, { provider: 'qwen-blind', roles: ['code'] }] },
    nameOf: (id) => ({ opus: 'Opus', 'nemo-p': 'Nemo', 'qwen-blind': 'Qwen' })[id],
    memberEnv: async (id) => ({ env: {}, model: id + '-model' }),
    cwd: '/test/project',
  });
  team.session = { emit() {} };
  markNoImageInput('qwen-blind');
  let start = runs.length;
  await team.run(team.multi.members[2], 'Build the jeep sim');
  const plan = runs[start];
  assert.match(plan.input, /^Plan this code task/);
  assert.equal(plan.options.maxTurns, 12);
  const append = plan.options.systemPrompt.append;
  assert.match(append, /"Qwen" sees no pictures \(its AI server takes no image input[^]*Never plan for it to open a screenshot/);
  assert.match(append, /Open no images/);
  assert.match(append, /one check of the mechanism itself, not only of its outcome/);
  assert.doesNotMatch(append, /no checks, test hooks or numbers of your own/);
  assert.match(append, /checking harness every later round reuses/);
  assert.match(append, /screen rectangles of the subject and the goal/);
  assert.match(append, /For a game, simulation or canvas scene[^]*what must be in frame and uncovered/);
  assert.match(append, /For each visual fault[^]*never proves a visual fault alone/);
  const hook = plan.options.hooks.PreToolUse[0].hooks[0];
  assert.equal((await hook({ tool_name: 'Read', tool_input: { file_path: '/p/tests/shots/c_mud.PNG' } })).hookSpecificOutput.permissionDecision, 'deny');
  start = runs.length;
  await team.run(team.multi.members[2], '1. The mud is invisible in c_mud.png.', { stage: 'visuals fix round 2' });
  assert.match(runs[start].input, /^Plan this fix round for Qwen[^]*At most about 200 words/);
  assert.match(runs[start].input, /A color or pixel count passes while the subject is cut off or covered/, 'a visual fault is checked by what is visible, not by a pixel count');
  assert.equal(runs[start].options.maxTurns, 5, 'a fix round gets a short plan');
  for (const [roles, looks] of [[['code-planning', 'testing'], true], [['code-planning', 'visual-checks'], true], [['code-planning', 'testing-noshot'], false]]) {
    team.multi.members[1].roles = roles;
    start = runs.length;
    await team.run(team.multi.members[2], 'Build the jeep sim');
    const options = runs[start].options;
    assert.match(options.systemPrompt.append, looks ? /Open a screenshot only when/ : /Open no images/, roles.join());
    const decision = (await options.hooks.PreToolUse[0].hooks[0]({ tool_name: 'Read', tool_input: { file_path: '/p/a.png' } })).hookSpecificOutput?.permissionDecision;
    assert.equal(decision, looks ? undefined : 'deny', roles.join());
  }
});

test('a member whose chat is half full or more counts as crowded, so a delegation that leaves out fresh starts a new chat', () => {
  const team = fixture();
  const qwen = team.multi.members[0];
  assert.equal(team.crowded(qwen), false, 'no chat yet');
  team.memberSessions.set('qwen', 'chat');
  team.memberContexts.set('qwen', { totalTokens: 40000, maxTokens: 100000 });
  assert.equal(team.crowded(qwen), false);
  team.memberContexts.set('qwen', { totalTokens: 50000, maxTokens: 100000 });
  assert.equal(team.crowded(qwen), true);
});

test('a fresh task starts a new member chat: the compression of the old one is stopped, not waited for', async () => {
  const runsHere = [];
  const queryFactory = ({ prompt, options }) => {
    runsHere.push(options);
    return {
      close() {},
      async getContextUsage() { return null; },
      async *[Symbol.asyncIterator]() {
        await prompt[Symbol.asyncIterator]().next();
        yield { type: 'system', subtype: 'init', session_id: options.resume || `chat-${runsHere.length}` };
        yield { type: 'result', result: 'done', is_error: false };
      },
    };
  };
  const fits = [];
  const team = new MultiTeam({
    multi: { name: 'Fresh', members: [{ provider: 'opus', roles: ['planning'] }, { provider: 'qwen', roles: ['code'] }] },
    nameOf: (id) => ({ opus: 'Opus', qwen: 'Qwen' })[id],
    memberEnv: async () => ({ env: {}, model: 'qwen-model', queryFactory }),
    // The compression after a task runs until it is stopped.
    fitMember: async (provider, sessionId, { signal }) => {
      fits.push(sessionId);
      if (fits.length === 1) return null;
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('stopped'))));
    },
    cwd: '/test/project',
  });
  team.session = { emit() {} };
  team.memberSessions.set('qwen', 'old-chat');
  await team.run(team.multi.members[1], 'Build the cart');
  assert.equal(runsHere[0].resume, 'old-chat');
  assert.ok(team.fitting.has('qwen'), 'the old chat is being compressed');
  await team.run(team.multi.members[1], 'Draw the camp', { fresh: true });
  assert.equal(runsHere[1].resume, undefined, 'a new chat');
  assert.equal(team.memberSessions.get('qwen'), 'chat-2', 'its next tasks go on in the new chat');
  assert.deepEqual(fits.slice(0, 2), ['old-chat', 'old-chat'], 'the new chat is not checked before its task');
  const delegate = fs.readFileSync(new URL('../src/multi.js', import.meta.url), 'utf8');
  assert.match(delegate, /fresh: z\.boolean\(\)\.optional\(\)/);
});

const visualTeam = (visualOn) => {
  const team = new MultiTeam({
    multi: { name: 'Opus_Qwen', members: [
      { provider: 'opus', roles: ['planning', ...(visualOn === 'opus' ? ['visual-checks'] : [])] },
      { provider: 'qwen', roles: ['code', 'testing', ...(visualOn === 'qwen' ? ['visual-checks'] : [])] },
    ] },
    nameOf: (id) => ({ opus: 'Opus', qwen: 'Qwen' })[id],
    memberEnv: async () => ({ env: {}, model: 'qwen-model' }),
    cwd: '/test/project',
  });
  team.session = { emit() {} };
  return team;
};
const deniedFor = async (options, call) => (await options.hooks.PreToolUse[0].hooks[0](call)).hookSpecificOutput?.permissionDecision === 'deny';

test('Visual checks on the lead: only the lead looks, the coder checks by numbers', async () => {
  const team = visualTeam('opus');
  assert.match(team.leadPrompt(), /The Visual checker role is yours and only yours/);
  assert.equal(team.leadBrowser(), true, 'the lead keeps the browser, though the coder has Testing');
  await team.run(team.multi.members[1], 'Build the scene');
  const { options } = runs.at(-1);
  assert.match(options.systemPrompt.append, /Screenshots and images are not your work here/);
  assert.ok(options.disallowedTools.includes('mcp__browser__browser_screenshot'));
  assert.ok(await deniedFor(options, { tool_name: 'Read', tool_input: { file_path: 'tests/shots/a.png' } }));
  assert.equal(await deniedFor(options, { tool_name: 'Read', tool_input: { file_path: 'js/render.js' } }), false);
});

test('Visual checks on a member: that member looks, the lead delegates the look to it', async () => {
  const team = visualTeam('qwen');
  assert.match(team.leadPrompt(), /Looking at the result is "Qwen"'s work and only its/);
  assert.equal(team.leadBrowser(), false);
  await team.run(team.multi.members[1], 'Check the scene');
  const { options } = runs.at(-1);
  assert.match(options.systemPrompt.append, /You do the team's visual checks, and nobody else does/);
  assert.equal(await deniedFor(options, { tool_name: 'Read', tool_input: { file_path: 'tests/shots/a.png' } }), false);
});

test('without Visual checks nothing changes: a tester takes its screenshots', async () => {
  const team = visualTeam(null);
  assert.doesNotMatch(team.leadPrompt(), /The Visual checker role is yours|Looking at the result is/);
  await team.run(team.multi.members[1], 'Check the scene');
  assert.equal(await deniedFor(runs.at(-1).options, { tool_name: 'Read', tool_input: { file_path: 'a.png' } }), false);
});

test('only one AI of a team has Visual checks', () => {
  const settings = { providers: [{ id: 'opus', name: 'Opus' }, { id: 'qwen', name: 'Qwen' }], multis: [] };
  assert.throws(() => upsertMulti(settings, { name: 'T', members: [{ provider: 'opus', roles: ['planning', 'visual-checks'] }, { provider: 'qwen', roles: ['code', 'visual-checks'] }] }), /Only one AI can be the Visual checker/);
});

test('a visual stage starts the member afresh unless the lead says otherwise', () => {
  assert.equal(visualStage('2 - camera fix, vehicle art, jungle environment layers'), true);
  assert.equal(visualStage('Lighting and headlights'), true);
  assert.equal(visualStage('1 - physics core, terrain, NPC, headless test'), false);
  assert.equal(visualStage(undefined), undefined);
});

test('background commands a member left running are stopped when it reports, and the lead is told', async () => {
  const team = visualTeam(null);
  scripted.set('qwen-model', [
    { type: 'system', subtype: 'task_started', task_id: 't1', description: 'headless Chrome on port 9223' },
    { type: 'system', subtype: 'task_started', task_id: 't2', description: 'npm run build' },
    { type: 'system', subtype: 'task_notification', task_id: 't2', status: 'completed', output_file: '', summary: '' },
  ]);
  try {
    const report = await team.run(team.multi.members[1], 'Check the page');
    assert.deepEqual(runs.at(-1).stoppedTasks, ['t1']);
    assert.match(report, /Model Loom stopped what it left running in the background when it reported: headless Chrome on port 9223\./);
  } finally { scripted.delete('qwen-model'); }
});

test('a failed Edit is answered with the file\'s current lines; a command failing again with a request for its cause', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hint-'));
  const file = path.join(dir, 'art.js');
  fs.writeFileSync(file, ['// art', 'J.PALETTE = {', "  body: '#c8b27a',", "  bodyDark: '#8a7a50',", '};', 'function sprite() {}'].join('\n'));
  const team = visualTeam(null);
  await team.run(team.multi.members[1], 'Change the colours');
  const failed = runs.at(-1).options.hooks.PostToolUseFailure[0].hooks[0];
  const edit = await failed({ tool_name: 'Edit', tool_input: { file_path: file, old_string: "  const body = '#5a6b46', bodyDark = '#3d4a30';", new_string: 'x' }, error: 'String to replace not found in file.' });
  const text = edit.hookSpecificOutput.additionalContext;
  assert.match(text, /No one else edits this file while you work/);
  assert.match(text, /\s3\t {2}body: '#c8b27a',/);
  const bash = (command) => failed({ tool_name: 'Bash', tool_input: { command }, error: 'Exit code 1' });
  assert.deepEqual(await bash('"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless=new --remote-debugging-port=9223'), {});
  const again = await bash('"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless=new --remote-allow-origins=*');
  assert.match(again.hookSpecificOutput.additionalContext, /"Google Chrome" has now failed 2 times/);
  assert.deepEqual(await bash('npm test'), {}, 'another command has its own count');
});

const advisedTeam = () => {
  const team = new MultiTeam({
    multi: { name: 'Claude+Qwen', members: [
      { provider: 'opus', roles: ['planning', 'code-planning', 'visual-checks'], planMode: 'advisor' },
      { provider: 'qwen', roles: ['code', 'testing'] },
    ] },
    nameOf: (id) => ({ opus: 'Opus', qwen: 'Qwen' })[id],
    memberEnv: async (id) => ({ env: {}, model: id + '-model' }),
    cwd: '/test/project',
  });
  team.session = { emit() {} };
  return team;
};

test('the advisor reviews the coder\'s report before the lead gets it, and a REVISE goes back to the coder once', async () => {
  const team = advisedTeam();
  answers.set('qwen-model', ['Jungle done, see shots/a.png', 'Fixed the trees: draws 31, shots/b.png']);
  answers.set('opus-model', ['VERDICT: REVISE\n1. shots/a.png: the trees are flat ovals; draw crowns from several blobs.']);
  try {
    const before = runs.length;
    const report = await team.run(team.multi.members[1], 'Build the jungle layers');
    const mine = runs.slice(before);
    const coder = mine.find((run) => run.options.model === 'qwen-model');
    const review = mine.find((run) => run.options.model === 'opus-model');
    assert.match(review.input, /# Review before the report\nQwen is about to report this to the lead:\nJungle done, see shots\/a\.png/);
    assert.match(review.input, /pass counts show only agreement with that harness[\s\S]*empty output or zero items, the error path, and the first and last element[\s\S]*VERDICT: REVISE with the exact inputs[\s\S]*raw harness output and the solution's output for each input/);
    assert.match(review.input, /Open the screenshots it saved \(Read the PNG paths in its report or log\), at most 4/, 'the advisor holds Visual checks, so it looks itself');
    assert.deepEqual(await review.options.hooks.PreToolUse[0].hooks[0]({ tool_name: 'Read', tool_input: { file_path: '/p/shots/a.png' } }), {}, 'and may open them');
    assert.equal(review.options.maxTurns, 14);
    assert.equal(coder.inputs.length, 2, 'the review went back to the coder');
    assert.match(coder.inputs[1].message.content, /# Review from Opus before your report reaches the lead[\s\S]*the trees are flat ovals/);
    assert.match(report, /Fixed the trees: draws 31/);
    assert.match(report, /Opus reviewed the first report and asked for changes:\n1\. shots\/a\.png: the trees are flat ovals/);
    assert.equal(mine.filter((run) => run.options.model === 'opus-model').length, 1, 'one review per task');
  } finally { answers.clear(); }
});

test('an accepted result goes to the lead with the advisor\'s note; an advisor without Visual checks is told not to open images', async () => {
  const team = advisedTeam();
  team.multi.members[0].roles = ['planning', 'code-planning'];
  team.multi.members[1].roles = ['code', 'testing', 'visual-checks'];
  answers.set('qwen-model', ['Physics done: 10/10 seeds']);
  answers.set('opus-model', ['VERDICT: ACCEPT\nThe spring and damper are real; 10/10 matches the brief.']);
  try {
    const before = runs.length;
    const report = await team.run(team.multi.members[1], 'Build the physics');
    const review = runs.slice(before).find((run) => run.options.model === 'opus-model');
    assert.match(review.input, /Do not open images/);
    const hook = review.options.hooks.PreToolUse[0].hooks[0];
    assert.equal((await hook({ tool_name: 'Read', tool_input: { file_path: '/p/shots/a.png' } })).hookSpecificOutput.permissionDecision, 'deny', 'nor can it');
    assert.deepEqual(await hook({ tool_name: 'Read', tool_input: { file_path: '/p/js/render.js' } }), {});
    assert.match(report, /Opus reviewed the result and accepted it: The spring and damper are real/);
  } finally { answers.clear(); }
});

test('delegate accepts non-blank verification commands', () => {
  const delegate = advisedTeam().mcpServer().tools.find(({ name }) => name === 'delegate');
  assert.equal(delegate.schema.verifyCommands.safeParse(['node --version']).success, true);
  assert.equal(delegate.schema.verifyCommands.safeParse(['']).success, false);
  assert.equal(delegate.schema.verifyCommands.safeParse(['  ']).success, false);
});

test('failed verification goes back to the coder twice and reaches the lead without review', async () => {
  const team = advisedTeam();
  team.cwd = process.cwd();
  team.reviewReports = false;
  const delegate = team.mcpServer().tools.find(({ name }) => name === 'delegate');
  const command = 'node -e "console.error(12345); process.exit(3)"';
  const reply = await delegate.callback({ member: 'Qwen', task: 'Check failure', verifyCommands: [command] });
  assert.equal(reply.isError, undefined);
  const coder = lastCoder();
  assert.equal(coder.inputs.length, 3);
  for (const retry of coder.inputs.slice(1)) {
    assert.ok(retry.message.content.includes(command));
    assert.match(retry.message.content, /exit 3[^]*12345/);
  }
  assert.match(reply.content[0].text, /Checks Model Loom ran[^]*exit 3[^]*12345/);
});

test('the fresh review sees the brief, activity sent to the advisor, and successful commands', async (t) => {
  const team = advisedTeam();
  team.cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'loom-verify-')));
  t.after(() => fs.rmSync(team.cwd, { recursive: true, force: true }));
  const before = runs.length;
  scripted.set('qwen-model', [{ type: 'assistant', message: { content: [{ type: 'text', text: 'Measured the cart before changing it.' }] } }]);
  beforeResult.set('qwen-model', async (run) => {
    await run.options.mcpServers.planner.tools[0].callback({ question: 'Which cart invariant matters?' });
  });
  try {
    const report = await team.run(team.multi.members[1], 'Check the cart totals', {
      verifyCommands: [
        "node -e \"setTimeout(() => require('node:fs').writeFileSync('ready', process.cwd()), 30)\"",
        "node -p \"require('node:fs').readFileSync('ready', 'utf8')\"",
      ],
    });
    const [advice, review] = runs.slice(before).filter(({ options }) => options.model === 'opus-model');
    assert.match(advice.input, /Measured the cart/);
    assert.equal(review.options.resume, undefined);
    assert.match(review.input, /# The task Qwen worked on\nCheck the cart totals[^]*Measured the cart/);
    assert.match(review.input, /Checks Model Loom ran[^]*exit 0[^]*do not re-verify/i);
    assert.ok(review.input.includes(team.cwd));
    assert.equal((review.input.match(/→ exit 0/g) || []).length, 2);
    assert.match(report, /Checks Model Loom ran[^]*exit 0/);
  } finally {
    beforeResult.delete('qwen-model');
    scripted.delete('qwen-model');
  }
});

test('cancelling a running verification stops it and skips subsequent commands', async (t) => {
  const team = advisedTeam();
  team.cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-verify-cancel-'));
  t.after(() => fs.rmSync(team.cwd, { recursive: true, force: true }));
  let jobId;
  const task = team.run(team.multi.members[1], 'Cancel during verification', {
    onJob: (id) => { jobId = id; },
    verifyCommands: [
      "node -e \"require('node:fs').writeFileSync('started', 'yes'); setTimeout(() => {}, 15000)\"",
      "node -e \"require('node:fs').writeFileSync('unexpected', 'yes')\"",
    ],
  });
  const rejected = assert.rejects(task, /Task cancelled/);
  const started = path.join(team.cwd, 'started');
  const deadline = Date.now() + 3000;
  while (!fs.existsSync(started) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  team.tasks.cancel(jobId);
  await rejected;
  assert.ok(fs.existsSync(started), 'the first command started');
  assert.ok(Date.now() < deadline, 'cancellation did not wait for the command to finish');
  assert.equal(fs.existsSync(path.join(team.cwd, 'unexpected')), false);
});

test("a building member gets the user's request word for word once per chat; the lead's brief follows it", async () => {
  const inputs = [];
  const queryFactory = ({ prompt, options }) => ({
    close() {},
    async getContextUsage() { return null; },
    async *[Symbol.asyncIterator]() {
      inputs.push((await prompt[Symbol.asyncIterator]().next()).value.message.content);
      yield { type: 'system', subtype: 'init', session_id: options.resume || 'ink-chat' };
      yield { type: 'result', result: 'built', is_error: false };
    },
  });
  const team = new MultiTeam({
    multi: { name: 'Opus_Ink', members: [{ provider: 'opus', roles: ['planning'] }, { provider: 'ink', roles: ['code'] }, { provider: 'kat', roles: ['image'] }] },
    nameOf: (id) => ({ opus: 'Opus', ink: 'Ink', kat: 'Kat' })[id],
    memberEnv: async () => ({ env: {}, model: 'm', queryFactory }),
    cwd: '/test/project',
  });
  team.session = { emit() {} };
  const request = `Build a 2D jungle driving simulation. ${'Requirement. '.repeat(60)}`.trim();
  team.userRequest(request);
  const [ink, kat] = [team.multi.members[1], team.multi.members[2]];
  const first = team.withRequest(ink, 'Plan: physics first.');
  assert.match(first, /^# The user's request, word for word[^]*Build a 2D jungle[^]*# The lead's brief\nPlan: physics first\.$/);
  await team.run(ink, first);
  assert.ok(inputs[0].includes(request));
  assert.equal(team.withRequest(ink, 'Fix the camp.'), 'Fix the camp.', 'the same chat already has it');
  assert.match(team.withRequest(ink, 'Visual stage.', { fresh: true }), /word for word/, 'a fresh chat gets it again');
  assert.equal(team.withRequest(kat, 'A jungle backdrop.'), 'A jungle backdrop.', 'a member that does not build gets the brief');
  assert.equal(team.withRequest(ink, `Here it is: ${request}`, { fresh: true }), `Here it is: ${request}`, 'a brief that quotes it is not doubled');
  team.userRequest('go on');
  assert.equal(team.withRequest(ink, 'Continue.', { fresh: true }), 'Continue.', 'a short message is not a request to repeat');
});
