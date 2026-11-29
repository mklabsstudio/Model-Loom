import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ContextWindows, readServerContext, runtimeTokenLimits, syncContextWindow } from '../src/context.js';
import { withBudget, withoutSchema } from '../src/relay.js';

const nemo = { baseUrl: 'http://model.test/v1', model: 'unsloth/Nemo-GGUF:UD-IQ3_XXS', apiKey: 'test-key' };
const response = (value, ok = true) => ({ ok, json: async () => value });
function server(fixtures, calls = []) {
  return async (url, options) => {
    const pathname = new URL(url).pathname;
    calls.push({ pathname, options });
    return pathname in fixtures ? response(fixtures[pathname]) : response(null, false);
  };
}

test('uses the active 30k server window instead of a 200k model catalog or training window', async () => {
  const calls = [];
  const value = await readServerContext(nemo, { fetchImpl: server({
    '/api/inference/status': { model_identifier: 'unsloth/Nemo-GGUF', context_length: 30000, max_context_length: 200000, native_context_length: 200000 },
    '/props': { default_generation_settings: { n_ctx: 30000 }, n_ctx_train: 200000 },
    '/v1/models': { data: [{ id: 'unsloth/Nemo-GGUF', context_length: 200000 }] },
  }, calls) });
  assert.deepEqual(value, { tokens: 30000, source: 'server' });
  assert.ok(calls.every(call => call.options.headers.authorization === 'Bearer test-key'));
  assert.ok(calls.every(call => call.options.headers['x-api-key'] === 'test-key'));
});

test('does not copy another active model window into Nemo', async () => {
  const value = await readServerContext(nemo, { fetchImpl: server({
    '/api/inference/status': { model_identifier: 'unsloth/LFM-GGUF', context_length: 8192 },
    '/props': { default_generation_settings: { n_ctx: 8192 } },
    '/v1/models': { data: [{ id: 'unsloth/LFM-GGUF', context_length: 8192 }, { id: 'unsloth/Nemo-GGUF' }] },
  }) });
  assert.equal(value, null);
});

test('supports per-slot llama.cpp limits and model-specific catalog fallback', async () => {
  assert.deepEqual(await readServerContext(nemo, { fetchImpl: server({ '/props': { default_generation_settings: { n_ctx: 30000 }, n_ctx: 120000 } }) }), { tokens: 30000, source: 'server' });
  assert.deepEqual(await readServerContext(nemo, { fetchImpl: server({ '/v1/models': { data: [{ id: 'Qwen', context_length: 64000 }, { id: 'unsloth/Nemo-GGUF', max_model_len: 30000 }] } }) }), { tokens: 30000, source: 'model' });
  assert.equal(await readServerContext(nemo, { fetchImpl: async () => { throw new Error('offline'); } }), null);
  assert.equal(await readServerContext(nemo, { fetchImpl: server({ '/v1/models': { models: 'not an array' } }) }), null);
  assert.equal(await readServerContext(nemo, { fetchImpl: server({ '/v1/models': { data: [{ id: 'other/Nemo-GGUF', context_length: 200000 }] } }) }), null);
});

test('cache separates models and refresh discovers a changed runtime window', async () => {
  let tokens = 30000;
  let calls = 0;
  const reader = new ContextWindows({ fetchImpl: async url => {
    calls++;
    return response(new URL(url).pathname.endsWith('/status') ? { model_identifier: 'unsloth/Nemo-GGUF', context_length: tokens } : {});
  } });
  assert.equal((await reader.read(nemo)).tokens, 30000);
  await reader.read(nemo);
  assert.equal(calls, 3);
  assert.equal(await reader.read({ ...nemo, model: 'Qwen' }), null);
  tokens = 32000;
  assert.equal((await reader.read(nemo, { refresh: true })).tokens, 32000);
});

test('30k is passed as the effective context, with room for a reply; explicit lower user limits win', () => {
  const runtime = runtimeTokenLimits(null, { tokens: 30000, source: 'server' });
  assert.equal(runtime.limits.contextWindow, 30000);
  assert.equal(runtime.limits.maxOutput, 7500);
  assert.equal(runtime.contextInfo.contextSource, 'server');
  const lower = runtimeTokenLimits({ contextWindow: 24000, maxOutput: 2000 }, { tokens: 30000, source: 'server' });
  assert.equal(lower.limits.contextWindow, 24000);
  assert.equal(lower.limits.maxOutput, 2000);
  assert.equal(lower.contextInfo.contextSource, 'configured');
  assert.equal(runtimeTokenLimits({ contextWindow: 64000 }, { tokens: 30000, source: 'server' }).limits.contextWindow, 30000);
  assert.equal(runtimeTokenLimits(null, { tokens: 30000, source: 'server' }, { CLAUDE_CODE_MAX_CONTEXT_TOKENS: '20000' }).limits.contextWindow, 20000);
  assert.deepEqual(runtimeTokenLimits(null, null).limits, {});
});

test('a newly loaded model updates the actual SDK before reading usage, and does not fake success on failure', async () => {
  const { contextInfo } = runtimeTokenLimits(null, { tokens: 30000, source: 'server' });
  const env = { CLAUDE_CODE_MAX_CONTEXT_TOKENS: '30000', CLAUDE_CODE_MAX_OUTPUT_TOKENS: '7500' };
  const applied = [];
  const query = { applyFlagSettings: async value => applied.push(value) };
  const refresh = async () => ({ contextInfo, env });
  assert.equal(await syncContextWindow(query, refresh, { contextSource: 'sdk' }), contextInfo);
  assert.deepEqual(applied, [{ env }]);
  await syncContextWindow(query, refresh, contextInfo);
  assert.equal(applied.length, 1, 'unchanged windows do not reapply settings');
  await assert.rejects(syncContextWindow({ applyFlagSettings: async () => { throw new Error('stopped'); } }, refresh, {}), /stopped/);
});

test('relay thinking leaves room for the answer inside a small-window reply budget', () => {
  const request = { max_tokens: 7500, thinking: { type: 'adaptive' }, output_config: { effort: 'high' } };
  assert.equal(withBudget(request).reasoning_budget_tokens, 6476);
  assert.equal(withBudget({ max_tokens: 1024, output_config: { effort: 'high' } }).reasoning_budget_tokens, undefined);
  assert.equal(withBudget({ max_tokens: 7500, thinking: { type: 'disabled' }, output_config: { effort: 'high' } }).reasoning_budget_tokens, undefined);
  assert.equal(withBudget({ max_tokens: 7500, reasoning_budget_tokens: 2000, output_config: { effort: 'high' } }).reasoning_budget_tokens, 2000);
});

test('relay drops the title JSON schema that local servers turn into a filler grammar, but not from agent requests', () => {
  const format = { type: 'json_schema', schema: { type: 'object', properties: { title: { type: 'string' } } } };
  assert.deepEqual(withoutSchema({ messages: [], output_config: { effort: 'medium', format } }).output_config, { effort: 'medium' });
  const agent = { messages: [], tools: Array(5).fill({ name: 't' }), output_config: { format } };
  assert.equal(withoutSchema(agent).output_config.format, format);
});
