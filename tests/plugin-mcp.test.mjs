import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pluginMcpServers } from '../src/plugins.js';

function fixture() {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-plugins-'));
  const install = (name, mcp) => {
    const root = path.join(configDir, 'plugins', 'cache', name);
    fs.mkdirSync(path.join(root, '.claude-plugin'), { recursive: true });
    fs.writeFileSync(path.join(root, '.claude-plugin', 'plugin.json'), JSON.stringify({ name }));
    fs.writeFileSync(path.join(root, '.mcp.json'), JSON.stringify({ mcpServers: mcp }));
    return root;
  };
  const docs = install('docs', {
    search: { command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/server.js'], env: { DATA: '${CLAUDE_PLUGIN_ROOT}/data' } },
    playwright: { command: 'npx', args: ['@playwright/mcp'] },
  });
  const off = install('off', { tool: { command: 'off' } });
  fs.writeFileSync(path.join(configDir, 'plugins', 'installed_plugins.json'), JSON.stringify({ plugins: {
    'docs@market': [{ installPath: docs }], 'off@market': [{ installPath: off }],
  } }));
  fs.writeFileSync(path.join(configDir, 'settings.json'), JSON.stringify({ enabledPlugins: { 'off@market': false } }));
  return { configDir, docs };
}

test('enabled plugins bring their MCP servers under Claude Code names, with the plugin root filled in', () => {
  const { configDir, docs } = fixture();
  assert.deepEqual(pluginMcpServers({ cwd: '', configDir }), {
    plugin_docs_search: { command: 'node', args: [`${docs}/server.js`], env: { DATA: `${docs}/data` } },
  }, 'browser servers and disabled plugins stay out');
  fs.rmSync(configDir, { recursive: true, force: true });
});
