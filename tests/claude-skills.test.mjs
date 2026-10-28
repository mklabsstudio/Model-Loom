import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { claudeSkillFolder, createClaudeSkill, isClaudeSkill, listClaudeSkills, setClaudeSkillEnabled } from '../src/claude-skills.js';

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-claude-skills-'));
  const configDir = path.join(home, '.claude');
  const cwd = path.join(home, 'game');
  const skill = (dir, folder, meta) => {
    fs.mkdirSync(path.join(dir, folder), { recursive: true });
    fs.writeFileSync(path.join(dir, folder, 'SKILL.md'), `---\n${meta}\n---\n\nBody.\n`);
  };
  skill(path.join(configDir, 'skills'), 'tdd', 'name: test-driven-development\ndescription: >\n  Tests first,\n  then code.');
  skill(path.join(configDir, 'skills-disabled'), 'old', 'name: old\ndescription: Off.');
  fs.mkdirSync(path.join(configDir, 'skills', 'synced', 'abc'), { recursive: true });   // no SKILL.md: not listed
  skill(path.join(cwd, '.claude', 'skills'), 'level-art', 'name: level-art\ndescription: Level art.');
  return { home, where: { configDir, cwd } };
}

test('Claude Code skills are listed by group, with folded descriptions and their Skill tool names', () => {
  const { home, where } = fixture();
  const list = listClaudeSkills(where);
  assert.deepEqual(list.map(({ id, group, tool, enabled, description }) => ({ id, group, tool, enabled, description })), [
    { id: 'user:old', group: 'Claude Code: yours', tool: 'old', enabled: false, description: 'Off.' },
    { id: 'user:tdd', group: 'Claude Code: yours', tool: 'test-driven-development', enabled: true, description: 'Tests first, then code.' },
    { id: 'project:level-art', group: 'Claude Code: game', tool: 'level-art', enabled: true, description: 'Level art.' },
  ]);
  assert.equal(listClaudeSkills({ configDir: where.configDir, cwd: '' }).length, 2, 'without a folder, only yours');
  fs.rmSync(home, { recursive: true, force: true });
});

test('turning a Claude Code skill off moves it to skills-disabled and back; ids cannot leave the skill folders', () => {
  const { home, where } = fixture();
  setClaudeSkillEnabled(where, 'project:level-art', false);
  assert.ok(fs.existsSync(path.join(where.cwd, '.claude', 'skills-disabled', 'level-art', 'SKILL.md')));
  assert.equal(listClaudeSkills(where).find((s) => s.id === 'project:level-art').enabled, false);
  setClaudeSkillEnabled(where, 'project:level-art', true);
  assert.ok(fs.existsSync(path.join(where.cwd, '.claude', 'skills', 'level-art', 'SKILL.md')));
  for (const id of ['user:../x', 'user:.hidden', 'other:tdd', 'user:', 'user:missing']) assert.throws(() => claudeSkillFolder(where, id));
  assert.equal(isClaudeSkill('user:tdd'), true);
  assert.equal(isClaudeSkill('web-site'), false, "Model Loom's own ids stay plain");
  fs.rmSync(home, { recursive: true, force: true });
});

test('a new skill can go to Claude Code\'s own folder, and never over an existing one', () => {
  const { home, where } = fixture();
  assert.equal(createClaudeSkill(where, 'level-polish'), 'user:level-polish');
  assert.match(fs.readFileSync(path.join(where.configDir, 'skills', 'level-polish', 'SKILL.md'), 'utf8'), /^---\nname: level-polish\ndescription: /);
  assert.ok(listClaudeSkills(where).some((s) => s.id === 'user:level-polish' && s.enabled));
  assert.throws(() => createClaudeSkill(where, 'level-polish'), /already exists/);
  assert.throws(() => createClaudeSkill(where, 'old'), /already exists/, 'a disabled one counts too');
  assert.throws(() => createClaudeSkill(where, '../x'));
  fs.rmSync(home, { recursive: true, force: true });
});
