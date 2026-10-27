// Build session-only plugin views. Source plugins, Claude Code settings, and the editable library stay intact.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const json = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; } };

export function disabledExternalPlugins(configDir, cwd) {
  const ids = new Set(Object.keys(json(path.join(configDir, 'plugins', 'installed_plugins.json')).plugins || {}));
  for (const file of [path.join(configDir, 'settings.json'), path.join(cwd, '.claude', 'settings.json'), path.join(cwd, '.claude', 'settings.local.json')]) {
    for (const id of Object.keys(json(file).enabledPlugins || {})) ids.add(id);
  }
  return { enabledPlugins: Object.fromEntries([...ids].map(id => [id, false])) };
}

function fingerprint(dir) {
  if (!fs.existsSync(dir)) return '';
  return fs.readdirSync(dir, { withFileTypes: true }).sort((a,b) => a.name.localeCompare(b.name)).map(e => {
    const file = path.join(dir, e.name);
    if (e.name === '.DS_Store') return '';
    const stat = fs.statSync(file);
    return `${e.name}:${e.isDirectory() ? fingerprint(file) : `${stat.size}:${stat.mtimeMs}`}`;
  }).join('|');
}

export function runtimePlugins({ root, own, skills, external = [] }) {
  const selected = external.filter(item => fs.existsSync(item.file));
  const signature = 'runtime-view-v1|' + fingerprint(path.join(own, 'skills')) + fingerprint(path.join(own, 'hooks'))
    + selected.map(item => item.file + fingerprint(path.dirname(item.file))).join('|');
  const id = crypto.createHash('sha256').update(signature).digest('hex').slice(0, 20);
  const target = path.join(root, id);
  const ownTarget = path.join(target, 'agent-desk');
  const selectedTarget = path.join(target, 'loom-selected');
  const skillNames = skills.map(s => s.tool);
  if (!fs.existsSync(path.join(target, '.ready'))) {
    fs.mkdirSync(target, { recursive: true });
    const manifest = (dir, name) => {
      fs.mkdirSync(path.join(dir, '.claude-plugin'), { recursive: true });
      fs.writeFileSync(path.join(dir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name, version: '1.0.0' }));
    };
    manifest(ownTarget, 'agent-desk');
    fs.cpSync(path.join(own, 'skills'), path.join(ownTarget, 'skills'), { recursive: true });
    // Preserve existing checks, but the old router must not inject full skills or learn hundreds of triggers.
    if (fs.existsSync(path.join(own, 'hooks'))) {
      fs.cpSync(path.join(own, 'hooks'), path.join(ownTarget, 'hooks'), { recursive: true });
      const file = path.join(ownTarget, 'hooks', 'hooks.json');
      const config = json(file);
      for (const [event, groups] of Object.entries(config.hooks || {})) {
        config.hooks[event] = groups.map(group => ({ ...group, hooks: (group.hooks || []).filter(h => !/\brouter\.mjs\b/.test(h.command || '')) })).filter(group => group.hooks.length);
      }
      fs.writeFileSync(file, JSON.stringify(config));
    }
    if (selected.length) {
      manifest(selectedTarget, 'loom-selected');
      for (const item of selected) {
        const name = externalName(item);
        const dir = path.join(selectedTarget, item.kind === 'agent' ? 'agents' : 'skills');
        fs.mkdirSync(dir, { recursive: true });
        const file = item.kind === 'agent' ? path.join(dir, `${name}.md`) : path.join(dir, name, 'SKILL.md');
        if (item.kind === 'agent') fs.copyFileSync(item.file, file);
        else fs.cpSync(path.dirname(item.file), path.join(dir, name), { recursive: true });
        const text = fs.readFileSync(file, 'utf8').replaceAll('${CLAUDE_PLUGIN_ROOT}', item.sourceRoot || path.dirname(item.file));
        fs.writeFileSync(file, text.replace(/^---\r?\n([\s\S]*?)\r?\n---/, (_all, meta) => `---\n${meta.replace(/^name:[^\r\n]*/m, `name: ${name}`)}\n---`));
      }
    }
    fs.writeFileSync(path.join(target, '.ready'), '1');
  }
  for (const item of selected.filter(i => i.kind !== 'agent')) skillNames.push(`loom-selected:${externalName(item)}`);
  return { plugins: [ownTarget, ...(selected.length ? [selectedTarget] : [])].map(p => ({ type: 'local', path: p, skipMcpDiscovery: true })), skills: skillNames };
}

// Stable and collision-free across plugins with identically named skills.
export function externalName(item) {
  return `${item.name.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 45)}-${crypto.createHash('sha1').update(item.file).digest('hex').slice(0, 8)}`;
}
