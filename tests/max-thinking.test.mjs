import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock, test } from 'node:test';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-thinking-'));
mock.module('electron', { namedExports: {
  app: { getPath: () => dataDir },
  safeStorage: { isEncryptionAvailable: () => true, encryptString: value => Buffer.from(value), decryptString: value => value.toString() },
} });
const { SessionGrowthGuard } = await import('../src/context-budget.js');
const { MAX_THINKING_HEADER, withBudget } = await import('../src/relay.js');
const { buildEnv, cleanLimits, limitEnv, loadSettings, MAX_THINKING_DEFAULT, maxThinkingOf, thinkingCapOf } = await import('../src/settings.js');
const { THINKING, thinkingOf } = await import('../src/sessions.js');
test.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

test('Max thinking defaults to Claude Code\'s 31,999 tokens and reaches the environment', () => {
  assert.equal(MAX_THINKING_DEFAULT, 31999);
  assert.equal(maxThinkingOf({}), 31999);
  assert.equal(maxThinkingOf({ maxThinkingTokens: 500 }), 31999);
  assert.equal(maxThinkingOf({ maxThinkingTokens: 8000 }), 8000);
  assert.equal(buildEnv({}).MODEL_LOOM_MAX_THINKING, '31999');
  // Claude Code's MAX_THINKING_TOKENS would replace every level's budget; it never reaches the CLI.
  assert.equal(buildEnv({}).MAX_THINKING_TOKENS, undefined);
  // Settings saved before the field existed get the default.
  fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({ thinking: 'high' }));
  assert.equal(loadSettings().maxThinkingTokens, 31999);
  // The field wins over an older MAX_THINKING_TOKENS among the environment variables, which is dropped.
  const env = buildEnv({ maxThinkingTokens: 8000, envText: 'MAX_THINKING_TOKENS=64000' });
  assert.equal(env.MODEL_LOOM_MAX_THINKING, '8000');
  assert.equal(env.MAX_THINKING_TOKENS, undefined);
});

test('every thinking level stays within Max thinking, and the default changes none of them', () => {
  for (const level of Object.keys(THINKING)) assert.deepEqual(thinkingOf(level, 31999), THINKING[level]);
  assert.equal(thinkingOf('extra', 8000).budget, 8000);
  assert.equal(thinkingOf('extra', 8000).effort, 'xhigh');
  assert.equal(thinkingOf('low', 8000).budget, 2000);
  assert.equal(thinkingOf('extra').budget, 24000);
  assert.equal(thinkingOf('unknown', 8000), undefined);
});

test('an AI\'s own Max thinking override wins over the general setting', () => {
  assert.equal(cleanLimits({ maxThinking: '8k' }).maxThinking, 8000);
  assert.equal(cleanLimits({ maxThinking: '500' }), null);
  assert.equal(limitEnv({ maxThinking: 8000 }).MODEL_LOOM_MAX_THINKING, '8000');
  assert.equal(limitEnv({}).MODEL_LOOM_MAX_THINKING, undefined);
  assert.equal(thinkingCapOf({ maxThinkingTokens: 20000 }, { limits: { maxThinking: 8000 } }), 8000);
  assert.equal(thinkingCapOf({ maxThinkingTokens: 20000 }, { limits: {} }), 20000);
  assert.equal(thinkingCapOf({}, null), 31999);
  // limitEnv goes on top of buildEnv for each chat (main.js), so the override replaces the general value.
  assert.equal({ ...buildEnv({ maxThinkingTokens: 20000 }), ...limitEnv({ maxThinking: 8000 }) }.MODEL_LOOM_MAX_THINKING, '8000');
});

test('the LAN relay budget stays within the chat\'s Max thinking from its header', () => {
  assert.equal(MAX_THINKING_HEADER, 'x-model-loom-max-thinking');
  assert.equal(withBudget({ max_tokens: 64000, output_config: { effort: 'max' } }, 31999).reasoning_budget_tokens, 31999);
  assert.equal(withBudget({ max_tokens: 64000, output_config: { effort: 'high' } }, 4000).reasoning_budget_tokens, 4000);
  assert.equal(withBudget({ max_tokens: 64000, output_config: { effort: 'low' } }, 4000).reasoning_budget_tokens, 2000);
  // No header: the level's own budget.
  assert.equal(withBudget({ max_tokens: 64000, output_config: { effort: 'max' } }, NaN).reasoning_budget_tokens, 32000);
});

test('the reasoning safeguard asks sooner under a lower Max thinking and can change mid-chat', () => {
  assert.equal(new SessionGrowthGuard({ maxThinking: 31999 }).thinkingStopChars, 64000);
  const guard = new SessionGrowthGuard({ maxThinking: 4000 });
  assert.equal(guard.thinkingStopChars, 16000);
  const delta = thinking => ({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking } } });
  assert.equal(guard.observe(delta('x'.repeat(16000))), false);
  assert.equal(guard.observe(delta('x')), true);
  assert.equal(guard.stopKind, 'reasoning');
  guard.setMaxThinking(31999);
  assert.equal(guard.thinkingStopChars, 64000);
});
