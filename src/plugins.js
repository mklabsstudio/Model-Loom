// What Claude Code loads into a session besides Model Loom's own skills: the project's .claude folder, the
// user's ~/.claude/skills and the installed Claude Code plugins that are enabled. Read-only, for the Plugins
// tab in Settings; each skill also says where the skill router (plugin/hooks/router.mjs) gets its trigger words.
import fs from 'node:fs';
import path from 'node:path';

const readJson = (file) => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
};

// name and description from SKILL.md, including a description written as a folded block (description: >).
export function skillMeta(text) {
  const block = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] || '';
  const field = (key) => {
    const match = new RegExp(`^${key}:[ \\t]*(.*)$`, 'm').exec(block);
    if (!match) return '';
    let value = match[1].trim();
    if (/^[>|][-+]?$/.test(value)) {
      const lines = [];
      for (const line of block.slice(match.index + match[0].length).split('\n').slice(1)) {
        if (/^\s+\S/.test(line) || !line.trim()) lines.push(line.trim());
        else break;
      }
      value = lines.join(' ').trim();
    }
    return value.replace(/^(['"])([\s\S]*)\1$/, '$2');
  };
  return { name: field('name'), description: field('description'), userOnly: field('disable-model-invocation') === 'true' };
}

function readSkills(dir) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  return entries.filter((entry) => entry.isDirectory()).flatMap((entry) => {
    const file = path.join(dir, entry.name, 'SKILL.md');
    let text;
    let mtime;
    try { text = fs.readFileSync(file, 'utf8'); mtime = fs.statSync(file).mtimeMs; } catch { return []; }
    const meta = skillMeta(text);
    return [{ name: meta.name || entry.name, description: meta.description, userOnly: meta.userOnly, file, mtime }];
  }).sort((a, b) => a.name.localeCompare(b.name));
}

function countHooks(settingsFile) {
  const hooks = readJson(settingsFile)?.hooks || {};
  return Object.values(hooks).flat().reduce((sum, group) => sum + (group?.hooks?.length || 0), 0);
}

export function listPlugins({ cwd, configDir, pluginDir }) {
  const hooksDir = path.join(pluginDir, 'hooks');
  const own = readJson(path.join(hooksDir, 'skill-triggers.json')) || {};
  const learned = readJson(path.join(hooksDir, 'skill-triggers.auto.json')) || {};
  const projectTriggers = cwd ? readJson(path.join(cwd, '.claude', 'skill-triggers.json')) || {} : {};
  const excluded = new Set([...(own.exclude || []), ...(projectTriggers.exclude || [])]);

  // Where the router gets this skill's trigger words; the same order of precedence as router.mjs.
  const triggers = (skill) => {
    if (excluded.has(skill.name) || /^not for the local model/i.test(skill.description || '')) return 'excluded';
    if (projectTriggers.skills?.[skill.name]) return 'project';
    if (own.skills?.[skill.name]) return 'agent-desk';
    const known = learned[skill.file];
    if (known?.stems && known.mtime === skill.mtime) return 'learned';
    return 'description';
  };
  const shape = (skills, prefix) => skills.map((skill) => ({
    name: skill.name, file: skill.file, description: skill.description, slash: prefix ? `${prefix}:${skill.name}` : skill.name, triggers: triggers(skill), userOnly: !!skill.userOnly,
  }));

  const sources = [];
  if (cwd) {
    const claudeDir = path.join(cwd, '.claude');
    let agents = 0;
    try { agents = fs.readdirSync(path.join(claudeDir, 'agents')).filter((file) => file.endsWith('.md')).length; } catch { /* none */ }
    sources.push({
      kind: 'project',
      title: path.basename(cwd),
      dir: claudeDir,
      skills: shape(readSkills(path.join(claudeDir, 'skills')), ''),
      agents,
      hooks: countHooks(path.join(claudeDir, 'settings.json')),
      claudeMd: fs.existsSync(path.join(cwd, 'CLAUDE.md')),
      triggerFile: Object.keys(projectTriggers.skills || {}).length,
    });
  }
  sources.push({ kind: 'user', title: 'Your Claude Code', dir: path.join(configDir, 'skills'), skills: shape(readSkills(path.join(configDir, 'skills')), '') });

  const enabled = {
    ...readJson(path.join(configDir, 'settings.json'))?.enabledPlugins,
    ...(cwd ? readJson(path.join(cwd, '.claude', 'settings.json'))?.enabledPlugins : null),
    ...(cwd ? readJson(path.join(cwd, '.claude', 'settings.local.json'))?.enabledPlugins : null),
  };
  const installed = readJson(path.join(configDir, 'plugins', 'installed_plugins.json'))?.plugins || {};
  for (const [key, value] of Object.entries(installed)) {
    for (const install of [value].flat()) {
      if (!install?.installPath) continue;
      const name = key.split('@')[0];
      sources.push({
        kind: 'plugin',
        title: key,
        dir: install.installPath,
        version: install.version || '',
        enabled: enabled[key] !== false,
        skills: shape(readSkills(path.join(install.installPath, 'skills')), name),
        agentItems: readAgents(path.join(install.installPath, 'agents')),
      });
    }
  }

  const ownSkills = readSkills(path.join(pluginDir, 'skills'));
  return { folder: cwd || '', sources, agentDesk: { count: ownSkills.length } };
}

function readAgents(dir) {
  try {
    return fs.readdirSync(dir).filter(name => name.endsWith('.md')).map(name => {
      const file = path.join(dir, name);
      const meta = skillMeta(fs.readFileSync(file, 'utf8'));
      return { file, name: meta.name || name.slice(0, -3), description: meta.description };
    });
  } catch { return []; }
}

export function configuredMcpServers({ cwd, configDir, claudeJson }) {
  const config = readJson(claudeJson) || {};
  const all = { ...config.mcpServers, ...config.projects?.[cwd]?.mcpServers,
    ...readJson(path.join(configDir, '.mcp.json'))?.mcpServers, ...readJson(path.join(cwd, '.mcp.json'))?.mcpServers };
  return Object.fromEntries(Object.entries(all).filter(([name, value]) => value && !browserServers({ [name]: value }).length)
    .map(([name, value]) => [name, { ...value, alwaysLoad: true }]));
}

// Browser automation from the user's own Claude Code setup (a plugin's chrome-devtools, Playwright or Puppeteer
// server, an MCP server of their own) opens Chrome in a window of its own. Model Loom's agents have the side-panel
// browser (browser.js) instead, so these servers are denied by name, which denies all their tools.
const OUTSIDE_BROWSER = /chrome|playwright|puppeteer|browserbase|browser-?use|agent-browser|selenium/i;
const browserServers = (servers) => Object.entries(servers || {})
  .filter(([name, server]) => OUTSIDE_BROWSER.test(`${name} ${server?.command || ''} ${(server?.args || []).join(' ')} ${server?.url || ''}`))
  .map(([name]) => name);
export function outsideBrowserTools({ cwd, configDir, claudeJson }) {
  const rules = ['mcp__claude-in-chrome'];
  const user = readJson(claudeJson) || {};
  for (const name of browserServers(user.mcpServers)) rules.push(`mcp__${name}`);
  if (cwd) {
    for (const name of browserServers(user.projects?.[cwd]?.mcpServers)) rules.push(`mcp__${name}`);
    for (const name of browserServers(readJson(path.join(cwd, '.mcp.json'))?.mcpServers)) rules.push(`mcp__${name}`);
  }
  for (const { key, servers } of installedPluginServers(configDir)) {
    for (const name of browserServers(servers)) rules.push(`mcp__plugin_${key.split('@')[0]}_${name}`);
  }
  return [...new Set(rules)];
}

// The MCP servers each installed plugin declares (.mcp.json, or mcpServers in its manifest).
function installedPluginServers(configDir) {
  const installed = readJson(path.join(configDir, 'plugins', 'installed_plugins.json'))?.plugins || {};
  return Object.entries(installed).flatMap(([key, value]) => [value].flat().filter(install => install?.installPath).map(install => {
    const manifest = readJson(path.join(install.installPath, '.claude-plugin', 'plugin.json'))?.mcpServers;
    const servers = {
      ...readJson(path.join(install.installPath, '.mcp.json'))?.mcpServers,
      ...(typeof manifest === 'string' ? readJson(path.join(install.installPath, manifest))?.mcpServers : manifest),
    };
    return { key, root: install.installPath, servers };
  }));
}

// Sessions run with strictMcpConfig, so the enabled plugins' own servers come in through Model Loom, under the
// names Claude Code gives them (mcp__plugin_<plugin>_<server>__*) so a plugin's skills find their tools.
export function pluginMcpServers({ cwd, configDir }) {
  const enabled = {
    ...readJson(path.join(configDir, 'settings.json'))?.enabledPlugins,
    ...(cwd ? readJson(path.join(cwd, '.claude', 'settings.json'))?.enabledPlugins : null),
    ...(cwd ? readJson(path.join(cwd, '.claude', 'settings.local.json'))?.enabledPlugins : null),
  };
  const withRoot = (value, root) => (typeof value === 'string' ? value.replaceAll('${CLAUDE_PLUGIN_ROOT}', root)
    : Array.isArray(value) ? value.map(item => withRoot(item, root))
      : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, withRoot(v, root)])) : value);
  const all = {};
  for (const { key, root, servers } of installedPluginServers(configDir)) {
    if (enabled[key] === false) continue;
    const own = Object.fromEntries(Object.entries(servers).filter(([name, value]) => value && !browserServers({ [name]: value }).length));
    for (const [name, value] of Object.entries(own)) all[`plugin_${key.split('@')[0]}_${name}`] = withRoot(value, root);
  }
  return all;
}
