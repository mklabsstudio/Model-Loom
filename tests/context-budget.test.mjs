import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { compactToolResult, compactToolOutputHook, SessionGrowthGuard } from '../src/context-budget.js';
import { CodexTools } from '../src/codex-tools.js';

test('growth guard warns once, stops further reads and resets after a successful edit or user turn', () => {
  const notices = [];
  const guard = new SessionGrowthGuard({ onStop: text => notices.push(text) });
  const read = text => guard.recordTool({ tool_name: 'Read', tool_response: { file: { content: text } } });
  assert.equal(read('x'.repeat(24000)), '');
  assert.match(read('x'), /targeted/);
  assert.equal(read('x'.repeat(96000)), '');
  assert.equal(guard.beforeTool({ tool_name: 'Read' }).continue, false);
  assert.equal(guard.beforeTool({ tool_name: 'Grep' }).continue, false);
  assert.equal(notices.length, 1);
  guard.reset();
  assert.deepEqual(guard.beforeTool({ tool_name: 'Read' }), {});
  read('x'.repeat(120001));
  guard.recordTool({ tool_name: 'Edit', tool_response: { isError: true } });
  assert.equal(guard.beforeTool({ tool_name: 'Read' }).continue, false);
  guard.reset();
  read('x'.repeat(120001));
  guard.recordTool({ tool_name: 'Edit', tool_response: { success: true } });
  assert.deepEqual(guard.beforeTool({ tool_name: 'Read' }), {});
});

test('thinking guard counts deltas once, ignores signatures, and asks once per user turn without pausing', () => {
  const notices = [];
  const guard = new SessionGrowthGuard({ onStop: text => notices.push(text) });
  const delta = thinking => ({ type: 'stream_event', event: {
    type: 'content_block_delta', delta: { type: 'thinking_delta', thinking },
  } });
  assert.equal(guard.observe(delta('x'.repeat(64000))), false);
  assert.equal(guard.observe(delta('x')), true);
  assert.equal(guard.observe(delta('x')), false);
  assert.equal(notices.length, 0);
  assert.equal(guard.stopped, '');
  assert.deepEqual(guard.beforeTool({ tool_name: 'Read' }), {});
  guard.reset();
  guard.thinkingUnlimited = true;
  assert.equal(guard.observe(delta('x'.repeat(70000))), false);
  guard.thinkingUnlimited = false;
  guard.reset();
  guard.observe(delta('x'.repeat(63000)));
  guard.observe({ type: 'stream_event', event: { type: 'message_start' } });
  assert.equal(guard.observe(delta('x'.repeat(2000))), false);
  assert.equal(guard.observe({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'x'.repeat(100000) }] } }), false);
});

test('large output is saved intact, with a bounded preview and error status', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-budget-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const text = 'START\n' + 'x'.repeat(20000) + '\nFAILURE AT END';
  const original = { content: [{ type: 'text', text }], isError: true };
  const result = compactToolResult('Bash', original, dir);
  assert.equal(result.isError, true);
  assert.ok(result.content[0].text.length < 7000);
  assert.match(result.content[0].text, /START/);
  assert.match(result.content[0].text, /FAILURE AT END/);
  const saved = fs.readdirSync(dir).map(f => path.join(dir, f));
  assert.equal(saved.length, 1);
  assert.equal(fs.readFileSync(saved[0], 'utf8'), text);
  assert.equal(original.content[0].text, text);
});

test('small results, instructions, structured results and images retain their contents', () => {
  for (const [name, result] of [
    ['Read', { content: [{ type: 'text', text: 'short' }] }],
    ['Skill', { content: [{ type: 'text', text: 'rules'.repeat(3000) }] }],
    ['mcp__tools__enable_tools', { content: [{ type: 'text', text: 'schemas'.repeat(3000) }] }],
    ['mcp__remote__read_file', { content: [{ type: 'image', data: 'abc' }] }],
    ['Read', { content: [{ type: 'text', text: 'x'.repeat(20000) }], structuredContent: { key: 'value' } }],
  ]) assert.equal(compactToolResult(name, result), result);
});

test('real shell output is bounded, retains its exit code and can be read back', async t => {
  const tools = new CodexTools({ cwd: process.cwd(), env: process.env, tools: ['Bash', 'Read'] });
  const command = `node -e "process.stdout.write(('line'+String.fromCharCode(10)).repeat(5000));process.stderr.write('ERROR_TAIL');process.exit(7)"`;
  const result = await tools.call('Bash', { command });
  assert.equal(result.isError, true);
  assert.ok(result.content[0].text.length < 7000);
  assert.match(result.content[0].text, /ERROR_TAIL[\s\S]*Exit: 7/);
  const file = JSON.parse(result.content[0].text.match(/^Output saved in full to (".*") [(]/)[1]);
  t.after(() => fs.rmSync(file, { force: true }));
  const recovered = await tools.call('Read', { file_path: file, offset: 4999, limit: 5 });
  assert.match(recovered.content[0].text, /ERROR_TAIL/);
});

test('Claude post-tool hook replaces only eligible output through the SDK field', t => {
  const input = { tool_name: 'mcp__rmc_agent_bridge__job_status', tool_response: {
    content: [{ type: 'text', text: 'log\\n'.repeat(5000) }], isError: false,
  } };
  const result = compactToolOutputHook(input);
  assert.equal(result.hookSpecificOutput.hookEventName, 'PostToolUse');
  const output = result.hookSpecificOutput.updatedToolOutput;
  const file = JSON.parse(output.content[0].text.match(/^Output saved in full to (".*") [(]/)[1]);
  t.after(() => fs.rmSync(file, { force: true }));
  assert.equal(fs.readFileSync(file, 'utf8'), input.tool_response.content[0].text);
  assert.deepEqual(compactToolOutputHook({ tool_name: 'Skill', tool_response: input.tool_response }), {});
});

test('failed persistence keeps the original output', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-budget-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const result = { content: [{ type: 'text', text: 'x'.repeat(20000) }] };
  assert.equal(compactToolResult('Bash', result, path.join(dir, 'missing', 'outputs')), result);
});

test('compaction guard allows one automatic compaction per turn and stops on the second', () => {
  const notices = [];
  const guard = new SessionGrowthGuard({ onStop: text => notices.push(text) });
  const boundary = trigger => ({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger } });
  const codex = { type: 'user', message: { role: 'user',
    content: 'This session is being continued from a previous conversation (Codex compacted the context to fit the window)' } };
  assert.equal(guard.observe(boundary('manual')), false);
  assert.equal(guard.observe(boundary('auto')), false);
  assert.equal(guard.observe(boundary('auto')), true);
  assert.equal(guard.stopKind, 'compaction');
  assert.equal(guard.observe(boundary('auto')), false);
  assert.equal(notices.length, 1);
  guard.reset();
  assert.equal(guard.observe(codex), false);
  assert.equal(guard.observe({ type: 'user', message: { role: 'user', content: 'ordinary message' } }), false);
  assert.equal(guard.observe(codex), true);
});
