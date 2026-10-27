// Server context windows are runtime properties, not the training window of an unknown SDK model.
import crypto from 'node:crypto';

const positive = (value) => ['number', 'string'].includes(typeof value) && Number.isFinite(Number(value)) && Number(value) > 0 ? Math.floor(Number(value)) : null;
const smallest = (...values) => {
  const valid = values.map(positive).filter(Boolean);
  return valid.length ? Math.min(...valid) : null;
};
const modelKey = (value) => String(value || '').replace(/\\/g, '/').split('/').pop().split(':')[0].replace(/\.gguf$/i, '').toLowerCase();
const modelId = (value) => String(value || '').replace(/\\/g, '/').split(':')[0].replace(/\.gguf$/i, '').toLowerCase();
const matches = (model, identifier) => !model || !identifier || modelId(model) === modelId(identifier)
  || ((!String(model).includes('/') || !String(identifier).includes('/')) && modelKey(model) === modelKey(identifier));

export async function readServerContext(ai, { fetchImpl = fetch, timeoutMs = 2500 } = {}) {
  if (!ai?.baseUrl) return null;
  const root = ai.baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '');
  const headers = { 'anthropic-version': '2023-06-01', ...(ai.apiKey ? { authorization: `Bearer ${ai.apiKey}`, 'x-api-key': ai.apiKey } : {}) };
  const read = async (endpoint) => {
    try {
      const response = await fetchImpl(root + endpoint, { headers, signal: AbortSignal.timeout(timeoutMs) });
      return response.ok ? await response.json() : null;
    } catch { return null; }
  };
  const [status, props, listing] = await Promise.all([read('/api/inference/status'), read('/props'), read('/v1/models')]);
  const activeModel = status?.model_identifier || status?.active_model;
  const rightModel = matches(ai.model, activeModel);
  const live = rightModel && status?.is_loaded !== false && status?.loaded !== false
    ? smallest(status?.context_length, status?.mlx_context_budget) : null;
  // llama.cpp's per-sequence n_ctx takes precedence over architecture metadata (n_ctx_train).
  const slot = rightModel && matches(ai.model, props?.model || props?.model_id)
    ? positive(props?.default_generation_settings?.n_ctx || props?.n_ctx) : null;
  const runtime = smallest(live, slot);
  if (runtime) return { tokens: runtime, source: 'server' };
  const models = Array.isArray(listing?.data) ? listing.data : Array.isArray(listing?.models) ? listing.models : [];
  const row = models.find((model) => modelId(model?.id || model?.name) === modelId(ai.model))
    || models.find((model) => (model?.id || model?.name) && matches(ai.model, model.id || model.name))
    || (!ai.model && models.length === 1 ? models[0] : null);
  const catalog = smallest(row?.context_length, row?.max_input_tokens, row?.max_model_len, row?.context_window);
  return catalog ? { tokens: catalog, source: 'model' } : null;
}

export class ContextWindows {
  constructor(options = {}) { this.options = options; this.cache = new Map(); }

  read(ai, { refresh = false } = {}) {
    if (!ai?.baseUrl) return Promise.resolve(null);
    const key = JSON.stringify([ai.baseUrl, ai.model, crypto.createHash('sha256').update(ai.apiKey || '').digest('hex')]);
    const found = this.cache.get(key);
    if (found && (found.pending || (!refresh && found.until > Date.now()))) return found.promise;
    const entry = { pending: true, until: 0 };
    entry.promise = readServerContext(ai, this.options).then((value) => {
      entry.pending = false;
      entry.until = Date.now() + (value ? 30000 : 5000);
      return value;
    });
    this.cache.set(key, entry);
    if (this.cache.size > 128) this.cache.delete(this.cache.keys().next().value);
    return entry.promise;
  }
}

export function runtimeTokenLimits(limits, server, env = {}) {
  const configured = positive(limits?.contextWindow);
  const inherited = positive(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS);
  const contextWindow = smallest(configured, inherited, server?.tokens);
  const effective = { ...limits };
  if (contextWindow) {
    effective.contextWindow = contextWindow;
    // The SDK otherwise reserves a 32k reply even for a 30k model and reports a negative compact threshold.
    const output = positive(limits?.maxOutput) || positive(env.CLAUDE_CODE_MAX_OUTPUT_TOKENS);
    if (contextWindow < 64000) effective.maxOutput = Math.min(output || 8192, Math.max(1, Math.floor(contextWindow / 4)));
    else if (output) effective.maxOutput = Math.min(output, contextWindow - 1);
  }
  const source = contextWindow && contextWindow === configured ? 'configured'
    : contextWindow && contextWindow === inherited ? 'environment' : server?.source || 'sdk';
  return { limits: effective, contextInfo: { contextSource: source, serverContextWindow: server?.tokens || null, contextWindow, maxOutput: effective.maxOutput || positive(env.CLAUDE_CODE_MAX_OUTPUT_TOKENS) } };
}

// A server may load the requested model only on the first inference request. Update the actual CLI,
// then ask it for usage; changing only the card's denominator would leave compaction at the wrong window.
export async function syncContextWindow(query, refresh, previous) {
  if (!refresh) return previous;
  const next = await refresh();
  if (!next) return previous;
  if (next.contextInfo.contextWindow !== previous?.contextWindow || next.contextInfo.maxOutput !== previous?.maxOutput) {
    await query.applyFlagSettings({ env: next.env });
  }
  return next.contextInfo;
}
