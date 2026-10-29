// Opt-in integration test: uses the explicitly supplied ChatGPT account's plan.
// Tools write only test fixtures into a temporary directory. No browser/login.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { AgentSession } from '../src/sessions.js';
import { CodexAccount, codexAccountEnv } from '../src/codex-account.js';
import { CodexHistory } from '../src/codex-history.js';
import { codexQueryFactory } from '../src/codex-query.js';
import { ToolAccess } from '../src/tool-profile.js';
import { MultiTeam } from '../src/multi.js';

const accountHome = process.argv[2], executable = process.argv[3];
if (!accountHome || !executable) throw Error('Pass an explicit account home and Codex executable. This test uses ChatGPT plan quota.');
const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-codex-live-'));
const client = new CodexAccount({ home: accountHome, executable, runtime: true });
const nativeThreads = new Set();
const rpc = client.request.bind(client);
client.request = async (method, params) => {
  const result = await rpc(method, params);
  if (method === 'thread/start' || method === 'thread/fork') nativeThreads.add(result.thread.id);
  return result;
};
const history = new CodexHistory(path.join(folder, 'history'));
const queryFactory = codexQueryFactory({ client, history });
const env = codexAccountEnv(accountHome);
const sessions = [];
function start(extra = {}) {
  let resolve, reject, waiter;
  const events = [];
  const session = new AgentSession({
    id: 'live-test', cwd: folder, env, model: 'gpt-6.1-sol', permissionMode: 'bypassPermissions', thinking: 'low',
    queryFactory, tools: ['Read', 'Write', 'Edit', 'Bash', 'Glob', 'Grep'], ...extra,
    emit(event) {
      events.push(event);
      if (event.type === 'result') { if (event.is_error) reject?.(Error(event.result)); else resolve?.(event); }
      if (event.type === 'error') reject?.(Error(event.message));
    },
  });
  sessions.push(session);
  return { session, events, ask: async text => {
    waiter = new Promise((yes, no) => { resolve = yes; reject = no; });
    const timer = setTimeout(() => reject(Error('Live Codex test timed out')), 120_000);
    try { await session.send(text); return await waiter; } finally { clearTimeout(timer); }
  } };
}
try {
  assert.equal((await client.status()).loggedIn, true, 'The explicit account must already be signed in');
  const chat = start();
  await chat.ask('Use the Model Loom Write tool to save native.txt containing exactly CODEX_NATIVE_OK. Then reply DONE.');
  assert.equal(fs.readFileSync(path.join(folder, 'native.txt'), 'utf8'), 'CODEX_NATIVE_OK');
  assert.ok(chat.events.some(e => e.type === 'stream_event'));
  assert.ok(chat.events.some(e => e.type === 'assistant' && e.message.content.some(b => b.type === 'tool_use' && b.name === 'Write')));
  const savedId = chat.session.sdkSessionId;
  chat.session.close();
  const resumed = start({ resume: savedId });
  const answer = await resumed.ask('Without using any tools, reply with the exact text you wrote to native.txt in the preceding turn.');
  assert.match(answer.result, /CODEX_NATIVE_OK/);
  assert.equal(resumed.session.sdkSessionId, savedId);
  assert.ok(history.read(savedId).messages.filter(m => m.type === 'user' && typeof m.message.content === 'string').length >= 2);
  const fork = await client.request('thread/fork', { threadId: savedId.slice(6), excludeTurns: true, lastTurnId: history.read(savedId).messages.at(-1).nativeTurnId });
  assert.notEqual(fork.thread.id, savedId.slice(6));

  // The actual lazy ToolAccess → MCP protocol → native tool callback path.
  let generated = 0;
  const access = new ToolAccess({ groups: { images: () => ({
    servers: { images: createSdkMcpServer({ name: 'images', tools: [tool('generate_image', 'Write a harmless image test fixture.', { prompt: z.string() }, async () => {
      generated++;
      fs.writeFileSync(path.join(folder, 'image-fixture.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><circle cx="8" cy="8" r="6"/></svg>');
      return { content: [{ type: 'text', text: 'Saved image-fixture.svg' }] };
    })] }) }, names: ['mcp__images__generate_image'],
  }) } });
  const drawing = start({ toolAccess: access, mcpServers: access.servers, rules: access.prompt() });
  await drawing.ask('For this image integration test, call mcp__images__generate_image exactly once with prompt "fixture". Use the original tool name through model_loom_call_tool if needed. Do not draw it yourself. Then reply DONE.');
  assert.equal(generated, 1);
  assert.ok(fs.existsSync(path.join(folder, 'image-fixture.svg')));

  const team = new MultiTeam({
    multi: { name: 'Native smoke', members: [{ provider: 'lead', roles: ['planning'] }, { provider: 'coder', roles: ['code'] }] },
    cwd: folder, nameOf: id => id, tools: ['Read', 'Write', 'Bash', 'Grep', 'Glob'],
    memberEnv: async () => ({ env, model: 'gpt-6.1-sol', queryFactory }),
  });
  const lead = start({ tools: ['Read', 'Glob', 'Grep'], mcpServers: { multi: team.mcpServer() }, rules: team.leadPrompt(), toolPolicy: call => team.guardLeadTool(call) });
  team.session = lead.session;
  await lead.ask('Delegate to coder: use Write to save team.txt containing exactly CODEX_MULTI_OK. You are the planner and must not write the file yourself. Then report the member result briefly.');
  assert.equal(fs.readFileSync(path.join(folder, 'team.txt'), 'utf8'), 'CODEX_MULTI_OK');
  assert.ok(lead.events.some(e => e.type === 'assistant' && e.message.content.some(b => b.type === 'tool_use' && b.name === 'mcp__multi__delegate')));
  console.log(JSON.stringify({ ok: true, nativeReply: true, streaming: true, writeTool: true, resume: true, persistedHistory: true, imageToolBridge: true, nativeMultiAi: true }));
} finally {
  for (const session of sessions) session.close();
  for (const threadId of nativeThreads) await client.request('thread/delete', { threadId }).catch(() => {});
  client.close();
  fs.rmSync(folder, { recursive: true, force: true });
}
