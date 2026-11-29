import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';

// SDK pin sanity: the app talks to @anthropic-ai/claude-agent-sdk through a small set of public APIs.
// After an SDK update, these checks catch a broken import, a version drift between package.json / lockfile
// / notices, or a platform binary that cannot be resolved — before the app is launched.

const SDK = '@anthropic-ai/claude-agent-sdk';

const APP_EXPORTS = [
  'query', 'forkSession', 'getSessionInfo', 'getSessionMessages', 'listSessions',
  'renameSession', 'tagSession', 'createSdkMcpServer', 'tool',
];

test('SDK exports every function the app imports', async () => {
  const sdk = await import(SDK);
  for (const name of APP_EXPORTS) {
    assert.equal(typeof sdk[name], 'function', `missing export: ${name}`);
  }
});

test('the SDK version is consistent across package.json, the lockfile and the notices', async () => {
  const installed = JSON.parse(fs.readFileSync(new URL(`../node_modules/${SDK}/package.json`, import.meta.url), 'utf8'));
  const root = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(root.dependencies?.[SDK], installed.version, 'package.json pin must match the installed SDK');
  const lock = JSON.parse(fs.readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));
  assert.equal(lock.packages[`node_modules/${SDK}`].version, installed.version, 'lockfile must match the installed SDK');
  const notices = fs.readFileSync(new URL('../THIRD_PARTY_NOTICES.md', import.meta.url), 'utf8');
  const licenses = JSON.parse(fs.readFileSync(new URL('../src/licenses.json', import.meta.url), 'utf8'));
  assert.ok(notices.includes(`${SDK} ${installed.version}`), 'THIRD_PARTY_NOTICES.md must name the SDK version');
  assert.ok(licenses.packages.some(entry => entry.name === SDK && entry.version === installed.version), 'licenses.json must name the SDK version');
});

test('the platform Claude Code binary resolves and is executable', () => {
  const binary = process.platform === 'win32' ? 'claude.exe' : 'claude';
  const file = createRequire(import.meta.url).resolve(`${SDK}-${process.platform}-${process.arch}/${binary}`);
  const stat = fs.statSync(file);
  assert.ok(stat.isFile() && stat.size > 0, 'platform binary must be a non-empty file');
  if (process.platform !== 'win32') {
    assert.ok(stat.mode & 0o111, 'platform binary must be executable');
  }
});

test('createSdkMcpServer and tool build a server the app can hand to query()', async () => {
  const { z } = await import('zod');
  const sdk = await import(SDK);
  let called = '';
  const server = sdk.createSdkMcpServer({
    name: 'smoke',
    version: '1.0.0',
    alwaysLoad: true,
    tools: [sdk.tool('smoke_tool', 'smoke', { value: z.string() }, async ({ value }) => {
      called = value;
      return { content: [{ type: 'text', text: value }] };
    })],
  });
  assert.equal(server.type, 'sdk');
  assert.equal(server.name, 'smoke');
  assert.ok(server.instance && typeof server.instance === 'object', 'server must carry a live instance');
});

test('the app imports cleanly against the SDK', async () => {
  // SDK consumers that do not need Electron at import time.
  const sessions = await import('../src/sessions.js');
  const toolProfile = await import('../src/tool-profile.js');
  assert.equal(typeof sessions.MessageQueue, 'function');
  assert.equal(typeof toolProfile.roleTools, 'function');
  assert.equal(typeof toolProfile.ToolAccess, 'function');
});
