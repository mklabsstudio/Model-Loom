import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock, test } from 'node:test';

let queryFactory;
mock.module('@anthropic-ai/claude-agent-sdk', { namedExports: {
  query: args => queryFactory(args),
  createSdkMcpServer: options => options,
  tool: (name, _description, _schema, callback) => ({ name, callback }),
} });
const { roleTools, ToolAccess } = await import('../src/tool-profile.js');
const { disabledExternalPlugins, runtimePlugins, externalName } = await import('../src/runtime-plugin.js');
const { AgentSession, guardRepeats } = await import('../src/sessions.js');

test('role profiles exclude unrelated task/monitor tools and preserve implementation ownership', () => {
  const planner = roleTools({ roles: ['planning', 'text'] }, { lead: true, delegatedCode: true });
  assert.deepEqual(planner, ['Read', 'Glob', 'Grep', 'Skill', 'AskUserQuestion']);
  const coder = roleTools({ roles: ['code', 'testing'] });
  for (const name of ['Read', 'Grep', 'Write', 'Edit', 'Bash']) assert.ok(coder.includes(name));
  for (const name of ['Monitor', 'TaskCreate', 'EnterPlanMode', 'NotebookEdit', 'AskUserQuestion', 'Agent']) assert.ok(!coder.includes(name));
  const reviewer = roleTools({ roles: ['review'] });
  assert.ok(!reviewer.includes('Write') && !reviewer.includes('Bash'));
  assert.ok(roleTools({ roles: ['research'] }).includes('WebSearch'));
  assert.ok(roleTools({ roles: ['planning'], custom: 'Owns migrations' }).includes('Bash'));
  assert.ok(roleTools(null, { agents: true }).includes('Agent'));
});

test('optional groups load lazily, direct schemas remain available and updates preserve prior groups', async () => {
  let builds = 0;
  const updates = [];
  const access = new ToolAccess({ servers: { multi: 'delegate' }, groups: {
    images: () => { builds++; return { servers: { images: 'images' }, names: ['mcp__images__generate_image'] }; },
    browser: () => ({ servers: { browser: 'browser' }, names: ['mcp__browser__browser_read'] }),
  } });
  assert.equal(builds, 0);
  assert.equal(access.servers.tools.alwaysLoad, true);
  access.attach({ setMcpServers: async value => { updates.push(value); return { errors: {} }; } });
  await access.prepare('Створи HTML та лого png');
  assert.equal(builds, 1);
  assert.ok(!updates[0].browser && updates[0].multi);
  await Promise.all([access.enable('images'), access.enable('browser')]);
  assert.equal(builds, 1);
  assert.ok(updates.at(-1).images && updates.at(-1).browser && updates.at(-1).multi);
  await assert.rejects(access.enable('video'), /unavailable/);
  const another = new ToolAccess({ groups: { images: () => ({ servers: {}, names: ['generate'] }) } });
  another.attach({ setMcpServers: async () => ({ errors: {} }) });
  const loader = another.servers.tools.tools[0];
  assert.match((await loader.callback({ group: 'images' })).content[0].text, /End this response/);
  assert.match(another.continuation(), /Continue the original user task/);
  assert.equal(another.continuation(), null, 'refresh once, without starting a repeated continuation loop');
  assert.match((await loader.callback({ group: 'images' })).content[0].text, /Tools ready/);
  assert.equal(another.continuation(), null, 'already loaded groups need no continuation');
});

test('failed group connections can be retried', async () => {
  let calls = 0;
  const access = new ToolAccess({ groups: { browser: () => ({ servers: { browser: {} }, names: ['read'] }) } });
  access.attach({ setMcpServers: async () => ({ errors: ++calls === 1 ? { browser: 'offline' } : {} }) });
  await assert.rejects(access.enable('browser'), /offline/);
  await access.enable('browser');
  assert.equal(calls, 2);
});

function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-profile-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
  return { root, write };
}

test('global and project plugin toggles are disabled only in the session overlay', t => {
  const { root, write } = workspace(t);
  const config = path.join(root, 'user'), cwd = path.join(root, 'project');
  const globalFile = path.join(config, 'settings.json');
  write(globalFile, '{"enabledPlugins":{"ecc@ecc":true}}');
  write(path.join(config, 'plugins/installed_plugins.json'), '{"plugins":{"another@plugin":[]}}');
  write(path.join(cwd, '.claude/settings.local.json'), '{"enabledPlugins":{"local@plugin":true}}');
  const before = fs.readFileSync(globalFile, 'utf8');
  assert.deepEqual(disabledExternalPlugins(config, cwd), { enabledPlugins: { 'ecc@ecc': false, 'another@plugin': false, 'local@plugin': false } });
  assert.equal(fs.readFileSync(globalFile, 'utf8'), before);
});

test('runtime views keep resources and checks, omit the injecting router and include only selected external items', t => {
  const { root, write } = workspace(t);
  const own = path.join(root, 'own');
  const body = '---\nname: own\ndescription: Short description\n---\nFULL_SKILL_BODY';
  write(path.join(own, 'skills/own/SKILL.md'), body);
  write(path.join(own, 'skills/own/scripts/check.py'), 'print("resource")');
  write(path.join(own, 'hooks/hooks.json'), JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ command: 'sh run.sh router.mjs prompt' }] }], PostToolUse: [{ hooks: [{ command: 'sh run.sh post-edit' }] }] } }));
  const file = path.join(root, 'ecc/skills/selected/SKILL.md');
  write(file, '---\nname: selected\ndescription: Selected skill\n---\nSELECTED_BODY');
  write(path.join(root, 'ecc/skills/unselected/SKILL.md'), 'UNSELECTED');
  const agentFile = path.join(root, 'ecc/agents/reviewer.md');
  write(agentFile, '---\nname: reviewer\ndescription: Reviews code\n---\nAGENT_BODY');
  const chosen = [{ name: 'selected', file }, { name: 'reviewer', file: agentFile, kind: 'agent' }];
  const result = runtimePlugins({ root: path.join(root, 'views'), own, skills: [{ tool: 'agent-desk:own' }], external: chosen });
  const ownView = result.plugins[0].path, externalView = result.plugins[1].path;
  assert.equal(fs.readFileSync(path.join(ownView, 'skills/own/SKILL.md'), 'utf8'), body);
  assert.ok(fs.existsSync(path.join(ownView, 'skills/own/scripts/check.py')));
  const hooks = JSON.parse(fs.readFileSync(path.join(ownView, 'hooks/hooks.json'), 'utf8')).hooks;
  assert.deepEqual(hooks.UserPromptSubmit, []);
  assert.equal(hooks.PostToolUse[0].hooks[0].command, 'sh run.sh post-edit');
  assert.equal(fs.readdirSync(path.join(externalView, 'skills')).length, 1);
  assert.match(fs.readFileSync(path.join(externalView, 'skills', externalName(chosen[0]), 'SKILL.md'), 'utf8'), new RegExp(`name: ${externalName(chosen[0])}`));
  assert.ok(fs.existsSync(path.join(externalView, 'agents', externalName(chosen[1]) + '.md')));
  assert.equal(fs.readFileSync(file, 'utf8').includes('name: selected\n'), true);
  assert.deepEqual(result.skills, ['agent-desk:own', `loom-selected:${externalName(chosen[0])}`]);
  assert.deepEqual(runtimePlugins({ root: path.join(root, 'views'), own, skills: [{ tool: 'agent-desk:own' }], external: chosen }), result);
});

for (const interrupted of [false, true]) test(`session tool refresh ${interrupted ? 'respects Stop' : 'continues automatically without another image turn'}`, async () => {
  const access = new ToolAccess({ groups: { browser: () => ({ servers: { browser: {} }, names: ['read'] }) } });
  const prompts = [], events = [];
  let session, imageTurns = 0, endedTurns = 0, complete;
  access.endTurn = () => { endedTurns++; };
  const done = new Promise(resolve => { complete = resolve; });
  queryFactory = ({ prompt, options }) => ({
    close() {}, async interrupt() {}, async setMcpServers() { return { errors: {} }; },
    async *[Symbol.asyncIterator]() {
      yield { type: 'system', subtype: 'init', session_id: 'profile-test' };
      const input = prompt[Symbol.asyncIterator]();
      prompts.push((await input.next()).value.message.content);
      await access.servers.tools.tools[0].callback({ group: 'browser' });
      assert.deepEqual(await options.hooks.Stop[0].hooks[0]({ last_assistant_message: "Now I'll continue." }), {});
      if (interrupted) await session.interrupt();
      yield { type: 'result', is_error: false, result: 'Configured tools' };
      if (!interrupted) {
        assert.equal(endedTurns, 0, 'a schema refresh must not hide the active desktop cursor');
        prompts.push((await input.next()).value.message.content);
        yield { type: 'result', is_error: false, result: 'Task complete' };
      }
    },
  });
  session = new AgentSession({ id: 'profile', env: {}, toolAccess: access, mcpServers: access.servers,
    emit: event => { events.push(event); if (event.type === 'ended') complete(); } });
  session.images = { beginTurn() { imageTurns++; }, abort() {} };
  await session.send('Continue the task');
  await done;
  assert.equal(prompts.length, interrupted ? 1 : 2);
  if (!interrupted) assert.match(prompts[1], /Continue the original user task/);
  assert.equal(imageTurns, 1, 'internal continuation keeps successful image deduplication');
  assert.equal(endedTurns, 1, 'only the final task result ends desktop cursor visibility');
  assert.equal(events.filter(event => event.type === 'result').length, 1, 'no premature completion event');
  session.close();
});

test('Stop during initial tool loading does not start the model after the connection finishes', async () => {
  let finish, imageTurns = 0;
  const gate = new Promise(resolve => { finish = resolve; });
  queryFactory = () => ({ close() {}, async interrupt() {}, async *[Symbol.asyncIterator]() {} });
  const session = new AgentSession({ id: 'pending', env: {}, emit() {}, toolAccess: { attach() {}, prepare: () => gate } });
  session.images = { beginTurn() { imageTurns++; }, abort() {} };
  const pending = session.send('Open a remote tool');
  await session.interrupt();
  finish();
  await pending;
  assert.equal(imageTurns, 0);
  assert.equal(session.request, '');
  session.close();
});

test('edit_image loads only for a change to a picture: edit words or an attached image', async () => {
  const loaded = [];
  const make = () => {
    const access = new ToolAccess({ groups: {
      images: () => ({ servers: { images: 'gen' }, names: ['mcp__images__generate_image'] }),
      image_edit: () => ({ servers: { images: 'gen+edit' }, names: ['mcp__images__edit_image'] }),
    } });
    access.attach({ setMcpServers: async () => ({ errors: {} }) });
    return access;
  };
  for (const [text, attachments, expected] of [
    ['Створи HTML та лого png', [], ['images']],
    ['Зроби лого яскравішим', [], ['images', 'image_edit']],
    ['remove the background of the logo', [], ['images', 'image_edit']],
    ['Що на цьому фото?', [{ kind: 'image', data: 'x' }], ['image_edit']],
    ['Подивись', [{ kind: 'file', path: '/p/assets/hero.webp' }], ['image_edit']],
    ['Напиши текст для сторінки', [], []],
  ]) {
    const access = make();
    await access.prepare(text, attachments);
    loaded.push([text, [...access.enabled]]);
    assert.deepEqual([...access.enabled].sort(), expected.sort(), text);
  }
  assert.match(make().prompt(), /images, image_edit/);
});

test('repeat guard: identical calls in a row are refused, anything in between or polling resets, a new message resets', () => {
  const stops = [];
  const guard = guardRepeats({ onStop: (text) => stops.push(text) });
  const call = (name, input) => guard.check({ tool_name: name, tool_input: input });
  const denied = (result) => result.hookSpecificOutput?.permissionDecision === 'deny';
  const read = { file_path: 'CLAUDE.md', limit: 5 };
  assert.deepEqual(call('Read', read), {});
  assert.deepEqual(call('Read', { limit: 5, file_path: 'CLAUDE.md' }), {}, 'key order does not matter');
  assert.ok(denied(call('Read', read)));
  assert.ok(denied(call('Read', read)));
  assert.ok(denied(call('Read', read)));
  const stop = call('Read', read);
  assert.equal(stop.continue, false);
  assert.match(stop.stopReason, /same input 6 times/);
  assert.equal(stops.length, 1);
  guard.reset();
  assert.deepEqual(call('Read', read), {}, 'a new user message starts clean');

  // A test run after an edit is not a repeat.
  for (let i = 0; i < 4; i++) {
    assert.deepEqual(call('Bash', { command: 'npm test' }), {});
    assert.deepEqual(call('Edit', { file_path: 'a.js', old_string: String(i), new_string: String(i + 1) }), {});
  }
  // Different input is a different call.
  for (const file of ['a.js', 'b.js', 'c.js', 'd.js']) assert.deepEqual(call('Read', { file_path: file }), {});
  // Polling tools are never counted, and they reset a run of repeats.
  for (let i = 0; i < 5; i++) assert.deepEqual(call('TaskOutput', { task_id: '1' }), {});
  call('Bash', { command: 'curl localhost:3000' });
  call('Bash', { command: 'curl localhost:3000' });
  assert.match(call('Bash', { command: 'curl localhost:3000' }).hookSpecificOutput.permissionDecisionReason, /until …; do sleep 2; done/);
});


test('desktop group is discoverable in English and Ukrainian and session Stop / close reach its lifecycle', async () => {
  for (const prompt of ['Use Computer Use to open Calculator', 'Керуй програмою TextEdit']) {
    const access = new ToolAccess({ groups: { computer: () => ({ servers: { computer: {} }, names: ['mcp__computer__computer_observe'] }) } });
    access.attach({ setMcpServers: async () => ({ errors: {} }) });
    await access.prepare(prompt);
    assert.ok(access.enabled.has('computer'));
  }
  let aborts = 0, closes = 0;
  queryFactory = () => ({ close() {}, async interrupt() {}, async *[Symbol.asyncIterator]() {} });
  const session = new AgentSession({ id: 'desktop-stop', env: {}, emit() {}, toolAccess: {
    attach() {}, abort() { aborts++; }, close() { closes++; },
  } });
  assert.equal((await session.askPermission('mcp__computer__computer_click', { targetId: 'approved-in-backend' }, {})).behavior, 'allow');
  await session.interrupt();
  assert.equal(aborts, 1);
  session.close();
  assert.ok(closes >= 1);
});
