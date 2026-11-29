import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { CodexQuery, codexInput, imageFolder, saveGenerated, claudeMemory } from '../src/codex-query.js';
import { CodexHistory } from '../src/codex-history.js';
import { CodexTools, skillCatalog } from '../src/codex-tools.js';
import { MessageQueue } from '../src/sessions.js';

class Runtime extends EventEmitter {
  constructor(run) { super(); this.run = run; this.requests = []; this.responses = []; this.pending = new Map(); this.id = crypto.randomUUID(); this.turnId = 'turn-1'; this.counter = 0; this.cancelled = new Set(); }
  async connect() {}
  async status() { return { loggedIn: true }; }
  async request(method, params) {
    this.requests.push({ method, params });
    if (method === 'thread/start' || method === 'thread/resume') { this.threadParams = params; return { thread: { id: params.threadId || this.id } }; }
    if (method === 'turn/start') {
      const turnId = this.turnId = `turn-${++this.counter}`;
      queueMicrotask(async () => {
        this.note('turn/started', { turn: { id: turnId } });
        await this.run?.(this, turnId);
        if (this.cancelled.has(turnId)) return;
        this.note('item/agentMessage/delta', { itemId: 'message-1', delta: 'Hello' });
        this.note('item/completed', { item: { type: 'agentMessage', id: 'message-1', text: 'Hello' } });
        this.note('thread/tokenUsage/updated', { tokenUsage: this.usage || { total: { inputTokens: 120, outputTokens: 10, cachedInputTokens: 20 }, last: { totalTokens: 130 }, modelContextWindow: 1000 } });
        this.note('turn/completed', { turn: { id: this.turnId, status: 'completed' } });
      });
      return { turn: { id: this.turnId } };
    }
    if (method === 'thread/compact/start') {
      this.compacts = (this.compacts || 0) + 1;
      if (this.compactMode === 'error') throw new Error('compact refused');
      // Like the real Codex: thread/compacted lands later, asynchronously; "hold" lets a test deliver it by hand.
      if (this.compactMode !== 'hold') setTimeout(() => this.note('thread/compacted', {}), this.compactDelay ?? 0);
      return {};
    }
    if (method === 'turn/steer') { this.onSteer?.(); return { turnId: this.turnId }; }
    if (method === 'turn/interrupt') {
      this.cancelled.add(params.turnId);
      this.note('turn/completed', { turn: { id: params.turnId, status: 'interrupted' } });
      this.onInterrupt?.();
    }
    return {};
  }
  note(method, params) { this.emit('notification', { method, params: { threadId: this.id, turnId: this.turnId, ...params } }); }
  call(toolName, args) {
    const id = crypto.randomUUID();
    return new Promise(resolve => {
      this.pending.set(id, resolve);
      this.emit('request', { id, method: 'item/tool/call', params: { threadId: this.id, turnId: this.turnId, callId: id, tool: toolName, arguments: args } });
    });
  }
  write(message) { this.responses.push(message); this.pending.get(message.id)?.(message.result); this.pending.delete(message.id); }
}
function fixture(t, run, options = {}, prompt = 'Hello') {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-query-test-'));
  const history = new CodexHistory(path.join(cwd, 'history'));
  const client = new Runtime(run);
  const query = new CodexQuery({ prompt, options: { cwd, model: 'gpt-fixture', tools: [], ...options } }, { client, history });
  t.after(() => { query.close(); fs.rmSync(cwd, { recursive: true, force: true }); });
  return { cwd, history, client, query, events: async () => { const result = []; for await (const event of query) result.push(event); return result; } };
}

test('a string system prompt reaches Codex developer instructions', async t => {
  const f = fixture(t, undefined, { systemPrompt: 'MARK', tools: ['Read', 'Glob', 'Grep'] });
  await f.events();
  assert.equal(f.client.threadParams.developerInstructions.split('\n\n')[0], 'MARK');
});

const limitMessage = calls => `Tool limit reached for this answer (${calls} calls). Answer now from what you have read; say what you could not check.`;

test('maxTurns reserves one model turn for a normal final answer', async t => {
  const f = fixture(t, async runtime => {
    for (let i = 0; i < 3; i++) await runtime.call('Glob', { pattern: '*.txt' });
  }, { tools: ['Glob'], maxTurns: 3 });
  const events = await f.events();
  assert.deepEqual(f.client.responses.map(({ result }) => result.success), [true, true, false]);
  const { id, result } = f.client.responses.at(-1);
  assert.deepEqual(result.contentItems, [{ type: 'inputText', text: limitMessage(2) }]);
  const blocks = events.flatMap(event => event.message?.content || []);
  assert.ok(blocks.some(block => block.type === 'tool_use' && block.id === id));
  assert.ok(blocks.some(block => block.type === 'tool_result' && block.tool_use_id === id && block.is_error));
  assert.equal(events.at(-1).subtype, 'success');
  assert.equal(events.at(-1).result, 'Hello');
});

test('three refused calls interrupt the turn and allow a final answer on the same thread', async t => {
  const f = fixture(t, async runtime => {
    for (let i = 0; i < 5; i++) await runtime.call('Glob', { pattern: '*.txt' });
  }, { tools: ['Glob'], maxTurns: 3 });
  const events = await f.events();
  assert.deepEqual(f.client.responses.map(({ result }) => result.success), [true, true, false, false, false]);
  assert.deepEqual(f.client.requests.filter(request => request.method === 'turn/interrupt'), [
    { method: 'turn/interrupt', params: { threadId: f.client.id, turnId: 'turn-1' } },
  ]);
  const final = events.at(-1);
  assert.equal(final.type, 'result');
  assert.equal(final.subtype, 'error_max_turns');
  assert.equal(final.is_error, true);
  assert.equal(final.num_turns, 2);
  assert.equal('result' in final, false);

  const client = new Runtime(runtime => runtime.call('Glob', { pattern: '*.txt' }));
  client.id = f.client.id;
  const query = new CodexQuery({ prompt: 'Answer now', options: {
    cwd: f.cwd, model: 'gpt-fixture', resume: final.session_id, tools: [], maxTurns: 1,
  } }, { client, history: f.history });
  t.after(() => query.close());
  const resumed = [];
  for await (const event of query) resumed.push(event);
  assert.equal(client.requests[0].method, 'thread/resume');
  assert.equal(client.requests[0].params.threadId, f.client.id);
  assert.deepEqual(resumed.find(event => event.subtype === 'init').tools, []);
  assert.deepEqual(client.responses[0].result, {
    success: false, contentItems: [{ type: 'inputText', text: limitMessage(0) }],
  });
  assert.equal(resumed.at(-1).session_id, final.session_id);
  assert.equal(resumed.at(-1).subtype, 'success');
  assert.equal(resumed.at(-1).result, 'Hello');
});

test('a new user turn gets a fresh tool budget', async t => {
  const prompt = new MessageQueue();
  t.after(() => prompt.close());
  const f = fixture(t, async runtime => {
    for (let i = 0; i < 3; i++) await runtime.call('Glob', { pattern: '*.txt' });
  }, { tools: ['Glob'], maxTurns: 3 }, prompt);
  const results = [];
  prompt.push({ message: { content: 'First task' }, loomEpoch: 0 });
  for await (const event of f.query) {
    if (event.type !== 'result') continue;
    results.push(event.subtype);
    if (results.length === 1) prompt.push({ message: { content: 'Second task' }, loomEpoch: 0 });
    else prompt.close();
  }
  assert.deepEqual(results, ['success', 'success']);
  assert.deepEqual(f.client.responses.map(({ result }) => result.success), [true, true, false, true, true, false]);
});

test('omitting maxTurns allows all ten calls', async t => {
  const f = fixture(t, async runtime => {
    for (let i = 0; i < 10; i++) await runtime.call('Glob', { pattern: '*.txt' });
  }, { tools: ['Glob'] });
  const events = await f.events();
  assert.deepEqual(f.client.responses.map(({ result }) => result.success), Array(10).fill(true));
  assert.equal(events.at(-1).subtype, 'success');
});

test('native threads stream SDK-compatible messages, persist history, and report measured usage', async t => {
  const f = fixture(t);
  const events = await f.events();
  const init = events.find(e => e.type === 'system');
  assert.match(init.session_id, /^codex-/);
  assert.equal(f.client.threadParams.sandbox, 'read-only');
  assert.equal(f.client.threadParams.allowProviderModelFallback, false);
  assert.ok(f.client.threadParams.dynamicTools.every(tool => !tool.name.startsWith('mcp__')));
  assert.ok(events.some(e => e.type === 'stream_event'));
  assert.equal(events.at(-1).result, 'Hello');
  assert.equal(events.at(-1).subtype, 'success');
  const saved = f.history.read(init.session_id);
  assert.equal(saved.messages[0].message.content, 'Hello');
  assert.equal(saved.messages.at(-1).message.content[0].text, 'Hello');
  assert.equal(f.history.list().length, 1);
  const usage = await f.query.getContextUsage();
  assert.equal(usage.totalTokens, 130);
  assert.equal(usage.maxTokens, 1000);
  assert.equal(usage.percentage, 13);
  assert.equal(usage.isAutoCompactEnabled, true);
  assert.equal(usage.autoCompactThreshold, 800, '80% of the 1000-token window');
});

test('every message the window can fork at is a saved one with its Codex turn', async t => {
  const f = fixture(t);
  const events = await f.events();
  const saved = f.history.read(events.find(e => e.type === 'system').session_id);
  const ids = new Map(saved.messages.map(m => [m.uuid, m]));
  const usage = events.find(e => e.message?.id?.startsWith('codex-usage-'));
  assert.ok(usage, 'the turn reports its usage');
  assert.equal(usage.uuid, undefined, 'the unsaved usage message names no fork point');
  for (const e of events.filter(e => e.uuid)) assert.ok(ids.get(e.uuid)?.nativeTurnId, `${e.type} ${e.uuid} is saved with its turn`);
});

test('over-limit GPT usage never requests native compaction from the application', async t => {
  const f = fixture(t);
  f.client.usage = { total: { inputTokens: 900, outputTokens: 20, cachedInputTokens: 0 }, last: { totalTokens: 900 }, modelContextWindow: 1000 };
  await f.events();
  assert.ok(!f.client.requests.some(r => r.method === 'thread/compact/start'));
  assert.equal(f.client.threadParams.config.model_auto_compact_token_limit, undefined);
  assert.equal(f.client.threadParams.config.model_post_turn_compact_threshold_percent, 0);
});

test('a resumed GPT chat reports its application threshold without setting a native threshold', async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-resume-compact-'));
  const history = new CodexHistory(path.join(cwd, 'history'));
  const client = new Runtime();
  client.usage = { total: { inputTokens: 500, outputTokens: 10, cachedInputTokens: 0 }, last: { totalTokens: 500 }, modelContextWindow: 2000 };
  const id = `codex-${client.id}`;
  history.append(id, cwd, { type: 'user', message: { content: 'Earlier task' } });
  history.update(id, { tokenUsage: { total: { inputTokens: 500 }, last: { totalTokens: 500 }, modelContextWindow: 2000 } });
  const query = new CodexQuery({ prompt: 'Go on', options: { cwd, model: 'gpt-fixture', tools: [], resume: id } }, { client, history, compactPercent: 50 });
  t.after(() => { query.close(); fs.rmSync(cwd, { recursive: true, force: true }); });
  const events = [];
  for await (const event of query) events.push(event);
  assert.equal(client.threadParams.config.model_auto_compact_token_limit, undefined);
  assert.equal((await query.getContextUsage()).autoCompactThreshold, 1000);
});

test('an unsolicited Codex safeguard compaction is still recorded', async t => {
  const f = fixture(t, async client => { client.note('thread/compacted', {}); });
  const events = await f.events();
  assert.ok(events.some(e => e.message?.content?.startsWith?.('This session is being continued')));
  assert.ok(!f.client.requests.some(r => r.method === 'thread/compact/start'));
});

test('Write actions require user approval in default mode and preserve the file on denial', async t => {
  let response, permissions = 0;
  const f = fixture(t, async client => { response = await client.call('Write', { file_path: 'secret.txt', content: 'must not be written' }); }, {
    tools: ['Write'], canUseTool: async () => { permissions++; return { behavior: 'deny', message: 'Denied by user' }; },
  });
  await f.events();
  assert.equal(permissions, 1);
  assert.equal(response.success, false);
  assert.match(response.contentItems[0].text, /Denied by user/);
  assert.equal(fs.existsSync(path.join(f.cwd, 'secret.txt')), false);
});

test('full access executes tools but still enforces role hooks', async t => {
  let response;
  const f = fixture(t, async client => { response = await client.call('Write', { file_path: 'code.js', content: 'blocked' }); }, {
    tools: ['Write'], permissionMode: 'bypassPermissions', hooks: { PreToolUse: [{ hooks: [async () => ({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: 'Delegate code to the coder' } })] }] },
  });
  await f.events();
  assert.equal(response.success, false);
  assert.match(response.contentItems[0].text, /Delegate/);
  assert.equal(fs.existsSync(path.join(f.cwd, 'code.js')), false);
});

test('post-tool guard warnings reach Codex through the tool result', async t => {
  let answer;
  const f = fixture(t, async client => {
    answer = await client.call('Read', { file_path: 'sample.txt' });
  }, { tools: ['Read'], hooks: { PostToolUse: [{ hooks: [async input => {
    assert.equal(input.tool_name, 'Read');
    assert.match(input.tool_response.content[0].text, /sample/);
    return { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: 'Use targeted reads next.' } };
  }] }] } });
  fs.writeFileSync(path.join(f.cwd, 'sample.txt'), 'sample');
  await f.events();
  assert.match(answer.contentItems.at(-1).text, /targeted reads/);
});

test('a hard pre-tool safeguard interrupts Codex instead of returning an endlessly retried tool error', async t => {
  const f = fixture(t, async client => {
    await client.call('Write', { file_path: 'blocked.txt', content: 'must not run' });
  }, { tools: ['Write'], permissionMode: 'bypassPermissions', hooks: {
    PreToolUse: [{ hooks: [async () => ({ continue: false, stopReason: 'Context safeguard' })] }],
  } });
  const events = await f.events();
  assert.ok(f.client.requests.some(request => request.method === 'turn/interrupt'));
  assert.equal(events.at(-1).subtype, 'interrupted');
  assert.equal(fs.existsSync(path.join(f.cwd, 'blocked.txt')), false);
});

test('a turn counts its tool calls as steps, as the reloaded chat does', async t => {
  const f = fixture(t, async client => {
    await client.call('Write', { file_path: 'a.txt', content: 'one' });
    await client.call('Write', { file_path: 'b.txt', content: 'two' });
  }, { tools: ['Write'], permissionMode: 'bypassPermissions' });
  const result = (await f.events()).at(-1);
  assert.equal(result.type, 'result');
  assert.equal(result.num_turns, 3, 'two tool calls and the answer');
});

test('MCP tools execute through public transport and the router cannot bypass role capabilities', async t => {
  let called = 0, answer, denied;
  const server = createSdkMcpServer({ name: 'demo', tools: [tool('hello', 'Say hello', { text: z.string() }, async ({ text }) => { called++; return { content: [{ type: 'text', text }] }; })] });
  const f = fixture(t, async client => {
    answer = await client.call('model_loom_call_tool', { name: 'mcp__demo__hello', arguments: { text: 'MCP_OK' } });
    denied = await client.call('model_loom_call_tool', { name: 'Write', arguments: { file_path: 'bad.js', content: '' } });
  }, { permissionMode: 'bypassPermissions', tools: [], mcpServers: { demo: server } });
  const events = await f.events();
  assert.equal(called, 1);
  assert.equal(answer.success, true);
  assert.equal(answer.contentItems[0].text, 'MCP_OK');
  assert.equal(denied.success, false);
  assert.ok(events.some(e => e.type === 'assistant' && e.message.content.some(b => b.type === 'tool_use' && b.name === 'mcp__demo__hello')));
});

test('plan mode refuses writes and native approval requests never bypass app tools', async t => {
  let answer;
  const f = fixture(t, async client => {
    answer = await client.call('Write', { file_path: 'bad.js', content: '' });
    client.emit('request', { id: 'native-approval', method: 'item/commandExecution/requestApproval', params: { threadId: client.id } });
  }, { tools: ['Write'], permissionMode: 'plan' });
  await f.events();
  assert.equal(answer.success, false);
  assert.match(answer.contentItems[0].text, /plan mode/);
  assert.equal(f.client.responses.find(r => r.id === 'native-approval').result.decision, 'decline');
});

test('image attachments are translated to public Codex input and unsupported inputs are refused', () => {
  assert.deepEqual(codexInput([{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }, { type: 'text', text: 'Hi' }]), [{ type: 'image', url: 'data:image/png;base64,AAAA' }, { type: 'text', text: 'Hi' }]);
  assert.throws(() => codexInput([{ type: 'unknown' }]));
});

test('history metadata supports rename/archive, excludes members, and validates paths', t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-history-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const history = new CodexHistory(cwd), id = `codex-${crypto.randomUUID()}`;
  history.append(id, '/project', { type: 'user', message: { content: 'First prompt' } });
  history.update(id, { title: 'Renamed', archived: true });
  assert.equal(history.list('/project')[0].summary, 'Renamed');
  assert.equal(history.list('/project')[0].tag, 'archived');
  assert.equal(history.list('/elsewhere').length, 0);
  history.append(`codex-${crypto.randomUUID()}`, '/project', { type: 'user', message: { content: 'Member task' } }, true);
  assert.equal(history.list().length, 1);
  assert.throws(() => history.file('../../elsewhere'));
});

test('app file tools edit uniquely, read, search and cannot invoke an unavailable shell', async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-codex-tools-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const tools = new CodexTools({ cwd, tools: ['Read', 'Write', 'Edit', 'Glob', 'Grep'] });
  await tools.call('Write', { file_path: 'a.txt', content: 'one\ntwo' });
  await tools.call('Edit', { file_path: 'a.txt', old_string: 'two', new_string: 'three' });
  assert.match((await tools.call('Read', { file_path: 'a.txt' })).content[0].text, /three/);
  assert.match((await tools.call('Grep', { pattern: 'three' })).content[0].text, /a.txt:2/);
  assert.match((await tools.call('Glob', { pattern: '*.txt' })).content[0].text, /a.txt/);
  await assert.rejects(tools.call('Bash', { command: 'echo unavailable' }), /unavailable/);
});

test('new messages steer the active turn and remain in the display history', async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-steer-test-'));
  const history = new CodexHistory(path.join(cwd, 'history'));
  let started, release;
  const running = new Promise(resolve => { started = resolve; });
  const hold = new Promise(resolve => { release = resolve; });
  const client = new Runtime(async () => { started(); await hold; });
  client.onSteer = release;
  const prompt = new MessageQueue();
  const query = new CodexQuery({ prompt, options: { cwd, model: 'gpt-fixture', tools: [] } }, { client, history });
  t.after(() => { release(); prompt.close(); query.close(); fs.rmSync(cwd, { recursive: true, force: true }); });
  const consume = (async () => { for await (const e of query) if (e.type === 'result') prompt.close(); })();
  prompt.push({ message: { content: 'First task' }, loomEpoch: 0 });
  await running;
  prompt.push({ message: { content: 'Additional instruction' }, loomEpoch: 0 });
  await consume;
  assert.equal(client.requests.filter(r => r.method === 'turn/start').length, 1);
  assert.equal(client.requests.filter(r => r.method === 'turn/steer').length, 1);
  assert.ok(history.read(`codex-${client.id}`).messages.some(m => m.message.content === 'Additional instruction'));
});

test('Stop interrupts native generation, drops queued old prompts, and allows a later user turn', async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-stop-test-'));
  let started, release;
  const running = new Promise(resolve => { started = resolve; });
  const hold = new Promise(resolve => { release = resolve; });
  const client = new Runtime(async (_client, id) => { if (id === 'turn-1') { started(); await hold; } });
  client.onInterrupt = release;
  const prompt = new MessageQueue();
  const query = new CodexQuery({ prompt, options: { cwd, model: 'gpt-fixture', tools: [] } }, { client });
  t.after(() => { release(); prompt.close(); query.close(); fs.rmSync(cwd, { recursive: true, force: true }); });
  const results = [];
  const consume = (async () => { for await (const e of query) if (e.type === 'result') {
    results.push(e);
    if (results.length === 1) {
      prompt.push({ message: { content: 'Old queued message' }, loomEpoch: 0 });
      prompt.push({ message: { content: 'New user task' }, loomEpoch: 1 });
    } else prompt.close();
  } })();
  prompt.push({ message: { content: 'First task' }, loomEpoch: 0 });
  await running;
  await query.interrupt();
  await consume;
  assert.equal(results[0].subtype, 'interrupted');
  assert.equal(results[1].subtype, 'success');
  assert.equal(client.requests.filter(r => r.method === 'turn/start').length, 2);
  assert.equal(client.requests.findLast(r => r.method === 'turn/start').params.input[0].text, 'New user task');
});

test('a ChatGPT image is copied into the project images folder and listed like generate_image files', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-codex-image-'));
  const saved = path.join(cwd, 'exec-1.png');
  const png = Buffer.alloc(40);
  png.write('IHDR', 12, 'ascii'); png.writeUInt32BE(1536, 16); png.writeUInt32BE(1024, 20);
  fs.writeFileSync(saved, png);
  assert.equal(imageFolder(cwd), 'assets/img');
  assert.equal(saveGenerated(cwd, saved), 'assets/img/exec-1.png (1536x1024, 0 KB)');
  assert.ok(fs.existsSync(path.join(cwd, 'assets/img/exec-1.png')));
  fs.mkdirSync(path.join(cwd, 'images'));
  fs.rmSync(path.join(cwd, 'assets'), { recursive: true });
  assert.equal(imageFolder(cwd), 'images');
  fs.rmSync(cwd, { recursive: true, force: true });
});

test('native image work is published while generation is in flight, without duplicate tool calls', async t => {
  let started, finish;
  const ready = new Promise(resolve => started = resolve);
  const hold = new Promise(resolve => finish = resolve);
  t.after(() => finish());
  const f = fixture(t, async client => {
    const item = { id: 'native-image', type: 'imageGeneration' };
    client.note('item/started', { item });
    client.note('item/started', { item });
    client.note('item/started', { turnId: 'old-turn', item: { ...item, id: 'stale-image' } });
    started();
    await hold;
    client.note('item/completed', { item: { ...item, failure: { message: 'Test image failure' } } });
  });
  const output = f.events();
  await ready;
  const saved = f.history.read(f.query.publicId).messages;
  assert.equal(saved.flatMap(m => m.message?.content || []).filter(b => b.type === 'tool_use' && b.name === 'image_gen').length, 1);
  assert.ok(!saved.some(m => Array.isArray(m.message?.content) && m.message.content.some(b => b.type === 'tool_result')));
  finish();
  const blocks = (await output).flatMap(e => e.message?.content || []);
  assert.equal(blocks.filter(b => b.type === 'tool_use' && b.name === 'image_gen').length, 1);
  assert.equal(blocks.find(b => b.type === 'tool_result' && b.tool_use_id === 'native-image').is_error, true);
});

test('native image completion without a start notification still produces a renderable tool result', async t => {
  const f = fixture(t, async client => client.note('item/completed', { item: { id: 'image-fallback', type: 'imageGeneration', failure: { message: 'Test failure' } } }));
  const blocks = (await f.events()).flatMap(e => e.message?.content || []);
  assert.equal(blocks.filter(b => b.type === 'tool_use' && b.id === 'image-fallback').length, 1);
  assert.equal(blocks.filter(b => b.type === 'tool_result' && b.tool_use_id === 'image-fallback').length, 1);
});

test('Codex chats get the CLAUDE.md files Claude Code would load, user first, then from the top folder down', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-claude-md-'));
  const config = path.join(root, 'config'), project = path.join(root, 'work', 'site');
  fs.mkdirSync(config); fs.mkdirSync(path.join(project, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(config, 'CLAUDE.md'), 'user rule');
  fs.writeFileSync(path.join(root, 'work', 'CLAUDE.md'), 'parent rule');
  fs.writeFileSync(path.join(project, 'CLAUDE.md'), 'project rule');
  fs.writeFileSync(path.join(project, '.claude', 'CLAUDE.md'), 'dot rule');
  fs.writeFileSync(path.join(project, 'CLAUDE.local.md'), 'local rule');
  const text = claudeMemory(project, config);
  const order = ['user rule', 'parent rule', 'project rule', 'dot rule', 'local rule'].map(rule => text.indexOf(rule));
  assert.ok(order.every((at, i) => at >= 0 && (i === 0 || at > order[i - 1])), text);
  assert.equal(claudeMemory(path.join(root, 'empty'), path.join(root, 'none')).includes('rule'), false);
  fs.rmSync(root, { recursive: true, force: true });
});

test('Codex advertises question previews and preserves them through the question hook', async t => {
  const questions = [{ question: 'Pick an image', options: [
    { label: 'Autumn', description: 'Autumn meadow', preview: '![Autumn](assets/img/autumn.png)' },
    { label: 'Winter', description: 'Snowy forest', preview: '![Winter](assets/img/winter.png)' },
  ] }];
  let received;
  const f = fixture(t, async runtime => {
    const schema = runtime.threadParams.dynamicTools.find(tool => tool.name === 'AskUserQuestion');
    const option = schema.inputSchema.properties.questions.items.properties.options.items;
    assert.equal(option.properties.preview?.type, 'string');
    assert.match(option.properties.preview.description, /above/i);
    await runtime.call('AskUserQuestion', { questions });
  }, {
    tools: ['AskUserQuestion'], hooks: { PreToolUse: [{ hooks: [async input => {
      received = input.tool_input.questions;
      return { hookSpecificOutput: { permissionDecision: 'allow', updatedInput: { ...input.tool_input, answers: { 'Pick an image': 'Winter' } } } };
    }] }] },
  });
  const events = await f.events();
  assert.deepEqual(received, questions);
  const call = events.flatMap(event => event.message?.content || []).find(block => block.type === 'tool_use' && block.name === 'AskUserQuestion');
  assert.deepEqual(call.input.questions, questions);
});

test('Codex waits for Other and returns the full user instruction before completing', async t => {
  const question = 'Якого зайця обираєш?';
  const answer = 'Зроби тільки реалістичні варіанти рудого зайця в лісі взимку';
  let release, result;
  const f = fixture(t, async runtime => {
    assert.match(runtime.threadParams.developerInstructions, /keep waiting and read the completed result before sending a final answer/);
    const pending = runtime.call('AskUserQuestion', { questions: [{ question, options: [{ label: 'A' }, { label: 'B' }] }] });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(runtime.responses.length, 0, 'Question must wait for the user');
    release();
    result = await pending;
  }, { tools: ['AskUserQuestion'], hooks: { PreToolUse: [{ matcher: 'AskUserQuestion', hooks: [async input => {
    await new Promise(resolve => { release = resolve; });
    return { hookSpecificOutput: { permissionDecision: 'allow', updatedInput: { ...input.tool_input, answers: { [question]: answer } } } };
  }] }] } });
  const events = await f.events();
  assert.equal(result.success, true);
  assert.ok(JSON.stringify(result).includes(answer));
  const toolResult = events.flatMap(event => event.message?.content || []).find(block => block.type === 'tool_result');
  assert.deepEqual(JSON.parse(toolResult.content[0].text), { [question]: answer });
  assert.equal(events.at(-1).subtype, 'success');
});

test('Codex lists every skill Model Loom sees in its Skill tool and loads any of them by name', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-skill-catalog-'));
  const write = (dir, name, extra = '') => { fs.mkdirSync(path.join(dir, name), { recursive: true }); fs.writeFileSync(path.join(dir, name, 'SKILL.md'), `---\nname: ${name}\ndescription: about ${name}\n${extra}---\nbody of ${name}`); return path.join(dir, name, 'SKILL.md'); };
  write(path.join(root, 'agent-desk', 'skills'), 'web-site');
  write(path.join(root, 'agent-desk', 'skills'), 'manual', 'disable-model-invocation: true\n');
  const userFile = write(path.join(root, 'user'), 'swiftui-pro');
  const catalog = skillCatalog([{ path: path.join(root, 'agent-desk') }], [{ skills: [{ slash: 'swiftui-pro', file: userFile, description: 'about swiftui-pro' }] }]);
  assert.deepEqual(catalog.map(s => s.slash), ['agent-desk:web-site', 'swiftui-pro']);
  const tools = new CodexTools({ cwd: root, skillCatalog: catalog, tools: ['Skill'] });
  assert.match(tools.schemas().find(s => s.name === 'Skill').description, /- agent-desk:web-site: about web-site\n- swiftui-pro: about swiftui-pro/);
  assert.match((await tools.call('Skill', { skill: 'swiftui-pro' })).content[0].text, /body of swiftui-pro/);
  assert.match((await tools.call('Skill', { skill: 'agent-desk:web-site' })).content[0].text, /^Base directory for this skill: .*web-site\n\n[\s\S]*body of web-site/);
  fs.rmSync(root, { recursive: true, force: true });
});
