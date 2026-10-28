// Claude Code's own skill folders, shown in Settings → Skills next to Model Loom's: the user's (<config>/skills)
// and the project's (.claude/skills). Off moves a skill to the sibling skills-disabled folder, which Claude Code
// does not read, so it is off in Claude Code as well; nothing is deleted.
import fs from 'node:fs';
import path from 'node:path';
import { skillMeta } from './plugins.js';

const roots = ({ configDir, cwd }) => [
  { scope: 'user', root: configDir, group: 'Claude Code: yours' },
  ...(cwd ? [{ scope: 'project', root: path.join(cwd, '.claude'), group: `Claude Code: ${path.basename(cwd)}` }] : []),
];

function readFolder(dir, enabled) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  return entries.filter((entry) => entry.isDirectory() && fs.existsSync(path.join(dir, entry.name, 'SKILL.md'))).map((entry) => {
    const meta = skillMeta(fs.readFileSync(path.join(dir, entry.name, 'SKILL.md'), 'utf8'));
    return { folder: entry.name, name: meta.name || entry.name, description: meta.description, enabled, userOnly: meta.userOnly };
  });
}

// Ids are "<scope>:<folder>"; the Skill tool knows the skill by its name.
export function listClaudeSkills(where) {
  return roots(where).flatMap(({ scope, root, group }) => [
    ...readFolder(path.join(root, 'skills'), true),
    ...readFolder(path.join(root, 'skills-disabled'), false),
  ].sort((a, b) => a.name.localeCompare(b.name)).map(({ folder, ...skill }) => ({
    ...skill, id: `${scope}:${folder}`, group, tool: skill.name, path: path.join(root, skill.enabled ? 'skills' : 'skills-disabled', folder),
  })));
}

export const isClaudeSkill = (id) => /^(user|project):/.test(id || '');

// The folder of a listed skill; ids come from the window, so only a plain folder name in a known scope.
export function claudeSkillFolder(where, id) {
  const [scope, folder] = id.split(/:(.*)/s);
  const place = roots(where).find((item) => item.scope === scope);
  if (!place || !/^[A-Za-z0-9._-]+$/.test(folder || '') || folder.startsWith('.')) throw new Error(`Invalid skill: ${id}`);
  for (const dir of ['skills', 'skills-disabled']) {
    if (fs.existsSync(path.join(place.root, dir, folder, 'SKILL.md'))) return { dir: path.join(place.root, dir, folder), root: place.root, folder };
  }
  throw new Error(`No skill named ${folder}`);
}

export function setClaudeSkillEnabled(where, id, enabled) {
  const { dir, root, folder } = claudeSkillFolder(where, id);
  const to = path.join(root, enabled ? 'skills' : 'skills-disabled', folder);
  if (dir === to) return;
  if (fs.existsSync(to)) throw new Error(`${to} already exists.`);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.renameSync(dir, to);
}

// A new skill in the user's Claude Code folder, so Claude Code has it too. Same template as Model Loom's own.
export function createClaudeSkill({ configDir }, id) {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) throw new Error('Use lowercase letters, digits and dashes for the name.');
  const dir = path.join(configDir, 'skills', id);
  if (fs.existsSync(dir) || fs.existsSync(path.join(configDir, 'skills-disabled', id))) throw new Error(`A skill named ${id} already exists in Claude Code.`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${id}\ndescription: What this skill does and when to use it (the model reads this to decide).\n---\n\n# ${id}\n\nSteps the agent should follow.\n`);
  return `user:${id}`;
}
