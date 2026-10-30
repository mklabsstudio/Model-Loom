import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock, test } from 'node:test';
import { fileURLToPath } from 'node:url';

let userData;
mock.module('electron', { namedExports: {
  app: { getPath: key => { assert.equal(key, 'userData'); return userData; } },
  shell: {},
} });
const { ensurePlugin, listSkills, readSkill, setSkillEnabled } = await import('../src/skills.js');
const { runtimePlugins } = await import('../src/runtime-plugin.js');
const { CodexTools, skillCatalog } = await import('../src/codex-tools.js');
const { ComputerUseHost, COMPUTER_TOOLS } = await import('../src/computer-use.js');
const { ToolAccess } = await import('../src/tool-profile.js');
const shipped = fs.readFileSync(fileURLToPath(new URL('../src/builtin-skills/computer-use/SKILL.md', import.meta.url)), 'utf8');
const hash = text => crypto.createHash('sha256').update(text).digest('hex');

function fixture(t) {
  userData = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-builtin-computer-'));
  const root = userData;
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, own: ensurePlugin() };
}

function runtime(root, own) {
  return runtimePlugins({ root: path.join(root, 'runtime'), own, skills: listSkills().filter(s => s.enabled) });
}

test('fresh profiles expose the built-in skill to the SDK plugin and Codex Skill tool', async t => {
  const { root, own } = fixture(t);
  const skill = listSkills().find(s => s.id === 'computer-use');
  assert.ok(skill?.enabled);
  assert.equal(skill.tool, 'agent-desk:computer-use');
  assert.equal(readSkill(skill.id), shipped);
  const view = runtime(root, own);
  assert.ok(view.skills.includes(skill.tool), 'the shared SDK skill allow-list includes the built-in skill');
  const catalog = skillCatalog(view.plugins);
  const entry = catalog.find(s => s.slash === skill.tool);
  assert.ok(entry, 'Codex discovers the same skill from the runtime plugin');
  assert.equal(entry.description, skill.description);
  assert.equal(fs.readFileSync(entry.file, 'utf8'), shipped);
  const bridge = new CodexTools({ cwd: root, tools: ['Skill'], skillCatalog: catalog });
  t.after(() => bridge.close());
  const loaded = await bridge.call('Skill', { skill: skill.tool });
  assert.ok(loaded.content.some(item => item.type === 'text' && item.text.includes(shipped)));
});

test('an attached built-in skill loads the real computer MCP schemas without native input', async t => {
  const { root, own } = fixture(t);
  const view = runtime(root, own);
  let nativeCalls = 0;
  const host = new ComputerUseHost({ platform: 'win32', approve: async () => false,
    run: async ({ action }) => {
      nativeCalls++;
      assert.equal(action, 'status');
      return { supported: true, platform: 'win32', interactive: true };
    } });
  const session = host.session();
  const bridge = new CodexTools({ cwd: root, tools: ['Skill'], skillCatalog: skillCatalog(view.plugins) });
  t.after(async () => { await bridge.close(); host.close(); });
  const access = new ToolAccess({ groups: { computer: () => ({ servers: { computer: session.mcpServer() },
    names: COMPUTER_TOOLS.map(name => `mcp__computer__computer_${name}`) }) } });
  access.attach({ setMcpServers: servers => bridge.setServers(servers) });
  await access.prepare('', [{ kind: 'skill', id: 'computer-use' }]);
  assert.ok(access.enabled.has('computer'));
  assert.equal(nativeCalls, 0, 'discovering a skill must not operate the desktop');
  const available = new Set(bridge.schemas().map(schema => schema.name));
  const referenced = new Set(shipped.match(/mcp__(?:computer|tools)__[a-z_]+/g));
  assert.equal(referenced.size, COMPUTER_TOOLS.length + 1);
  for (const name of referenced) assert.ok(available.has(name), `${name} is a callable tool, not an invented API`);
  const result = await bridge.call('mcp__computer__computer_status', {});
  assert.equal(JSON.parse(result.content[0].text).interactive, true);
  assert.equal(nativeCalls, 1);
});

test('disabled and edited built-in skills survive seeding and stay out of both runtime catalogs', t => {
  const { root, own } = fixture(t);
  setSkillEnabled('computer-use', false);
  const folder = path.join(own, 'skills-disabled', 'computer-use');
  const edited = shipped + '\nUser-specific desktop instructions.\n';
  fs.writeFileSync(path.join(folder, 'SKILL.md'), edited);
  const recordFile = path.join(own, '.builtin-skills');
  const record = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
  record['computer-use'] = hash('An older shipped version');
  fs.writeFileSync(recordFile, JSON.stringify(record));
  ensurePlugin();
  assert.equal(readSkill('computer-use'), edited);
  assert.equal(listSkills().find(s => s.id === 'computer-use').enabled, false);
  const view = runtime(root, own);
  assert.ok(!view.skills.includes('agent-desk:computer-use'));
  assert.ok(!skillCatalog(view.plugins).some(s => s.slash === 'agent-desk:computer-use'));
});

test('an unedited previous release upgrades in place without re-enabling the skill', t => {
  const { own } = fixture(t);
  setSkillEnabled('computer-use', false);
  const file = path.join(own, 'skills-disabled', 'computer-use', 'SKILL.md');
  const previous = '---\nname: computer-use\ndescription: Previous release.\n---\n';
  fs.writeFileSync(file, previous);
  const recordFile = path.join(own, '.builtin-skills');
  const record = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
  record['computer-use'] = hash(previous);
  fs.writeFileSync(recordFile, JSON.stringify(record));
  ensurePlugin();
  assert.equal(fs.readFileSync(file, 'utf8'), shipped);
  assert.equal(listSkills().find(s => s.id === 'computer-use').enabled, false);
});
