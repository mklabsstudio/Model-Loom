// Rules: Markdown files appended to the system prompt of every Model Loom session. Kept in the app's
// data folder; a disabled rule moves to rules-disabled/, nothing is deleted.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { app, shell } from 'electron';

const enabledDir = () => path.join(app.getPath('userData'), 'rules');
const disabledDir = () => path.join(app.getPath('userData'), 'rules-disabled');

const DEFAULT_RULES = {
  'long-running-commands.md': `# Long-running commands (builds, tests, servers)

- Start anything that may take longer than about a minute (a build, a test suite, a publish, a server)
  with the Bash tool's \`run_in_background: true\`. You are notified when it ends; meanwhile do other
  useful work, or stop and wait for that notification.
- Never wait with a fixed \`sleep\`. To wait for a condition, poll it and stop as soon as it holds:
  \`until grep -q "Build succeeded\\|error" build.log; do sleep 5; done\`. For a stream of events use the
  Monitor tool.
- To check progress, read the end of the output (\`tail -n 30 <file>\`) once, then decide. Do not
  re-run the same check in a loop of tool calls.
- Size a foreground \`timeout\` to the command's real duration, not to a guess of the maximum.
`,
};

export function ensureRules() {
  if (!fs.existsSync(enabledDir())) {
    fs.mkdirSync(enabledDir(), { recursive: true });
    for (const [name, text] of Object.entries(DEFAULT_RULES)) fs.writeFileSync(path.join(enabledDir(), name), text);
  }
  fs.mkdirSync(disabledDir(), { recursive: true });
}

const title = (text, file) => /^#\s+(.+)$/m.exec(text)?.[1].trim() || file.replace(/\.md$/, '');
const summary = (text) => text.replace(/^#.*$/gm, '').replace(/[*`_>-]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 220);
// Optional front matter `roles: code, testing`: in a Multi AI team the rule goes to the AIs with those roles
// (multi.js ruleFits). Without it a rule reaches every AI. The front matter itself never reaches a prompt.
const FRONT = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;
const bodyOf = (text) => text.replace(FRONT, '');
const rolesOf = (text) => (/^roles:\s*(.*)$/m.exec(FRONT.exec(text)?.[1] || '')?.[1] || '').split(/[\s,]+/).filter(Boolean);

function readFolder(dir, enabled) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((file) => file.endsWith('.md')).map((file) => {
    const text = fs.readFileSync(path.join(dir, file), 'utf8');
    const body = bodyOf(text);
    return { id: file, name: title(body, file), description: summary(body), roles: rolesOf(text), enabled };
  });
}

export function listRules() {
  ensureRules();
  return [...readFolder(enabledDir(), true), ...readFolder(disabledDir(), false)].sort((a, b) => a.id.localeCompare(b.id));
}

// Rule file names come from the window: only plain .md names, never a path.
function fileOf(id) {
  if (!/^[A-Za-z0-9._-]+\.md$/.test(id) || id.startsWith('.')) throw new Error(`Invalid rule name: ${id}`);
  for (const dir of [enabledDir(), disabledDir()]) if (fs.existsSync(path.join(dir, id))) return path.join(dir, id);
  throw new Error(`No rule named ${id}`);
}

export function setRuleEnabled(id, enabled) {
  const from = fileOf(id);
  const to = path.join(enabled ? enabledDir() : disabledDir(), id);
  if (from !== to) fs.renameSync(from, to);
  return listRules();
}

export const readRule = (id) => fs.readFileSync(fileOf(id), 'utf8');

export function saveRule(id, text) {
  fs.writeFileSync(fileOf(id), text);
  return listRules();
}

export function createRule(name) {
  ensureRules();
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) throw new Error('Use lowercase letters, digits and dashes for the name.');
  const id = `${name}.md`;
  if (fs.existsSync(path.join(enabledDir(), id)) || fs.existsSync(path.join(disabledDir(), id))) throw new Error(`A rule named ${name} already exists.`);
  fs.writeFileSync(path.join(enabledDir(), id), `# ${name}\n\n- What the agent should always do or avoid.\n`);
  return listRules();
}

export async function removeRule(id) {
  await shell.trashItem(fileOf(id));
  return listRules();
}

// Cline's global rules (Documents/Cline/Rules) and the current folder's .clinerules files.
export function importClineRules(projectFolder) {
  ensureRules();
  const sources = [path.join(os.homedir(), 'Documents', 'Cline', 'Rules')];
  if (projectFolder) sources.push(path.join(projectFolder, '.clinerules'));
  const imported = [];
  const skipped = [];
  for (const source of sources) {
    if (!fs.existsSync(source) || !fs.statSync(source).isDirectory()) continue;
    for (const file of fs.readdirSync(source).filter((f) => /\.(md|txt)$/.test(f))) {
      const id = file.replace(/\.txt$/, '.md');
      if (fs.existsSync(path.join(enabledDir(), id)) || fs.existsSync(path.join(disabledDir(), id))) {
        skipped.push(id);
        continue;
      }
      fs.copyFileSync(path.join(source, file), path.join(enabledDir(), id));
      imported.push(id);
    }
  }
  return { imported, skipped, items: listRules() };
}

// What goes after the Claude Code system prompt. Rules marked "always" go in whole; the other enabled
// rules only by name, description and path, for the agent to read when a task touches them.
// fits(rule): whether this AI gets the rule at all (a Multi AI team routes rules by role, multi.js ruleFits).
export function rulesPrompt(always = [], fits = () => true) {
  ensureRules();
  const rules = readFolder(enabledDir(), true).filter(fits).sort((a, b) => a.id.localeCompare(b.id));
  const whole = rules.filter((rule) => always.includes(rule.id))
    .map((rule) => bodyOf(fs.readFileSync(path.join(enabledDir(), rule.id), 'utf8')).trim());
  const onDemand = rules.filter((rule) => !always.includes(rule.id))
    .map((rule) => `- ${rule.name}: ${rule.description.slice(0, 160)} (${path.join(enabledDir(), rule.id)})`);
  if (onDemand.length) {
    whole.push(['# Rules to read when relevant', 'These rules are not loaded. When a task touches one of them, read its file with the Read tool first and follow it.', ...onDemand].join('\n'));
  }
  return whole.join('\n\n');
}

// The whole text of the given rules, On or off in the library: a Multi AI member's own rules (multi.js).
// A rule deleted since it was chosen is skipped.
export function rulesText(ids = []) {
  return ids.flatMap((id) => {
    try {
      return [bodyOf(readRule(id)).trim()];
    } catch {
      return [];
    }
  }).join('\n\n');
}

export const openRulesFolder = () => shell.openPath(enabledDir());
