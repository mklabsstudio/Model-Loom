// OpenAI-compatible servers (POST /v1/chat/completions: OpenAI, OpenRouter, Ollama, LM Studio, vLLM, llama.cpp…)
// behind Claude Code, which speaks only the Anthropic Messages API. A loopback relay per such AI takes Claude
// Code's POST /v1/messages, sends it on as a chat completion and turns the answer, streamed or not, back into
// Anthropic's shape: text, thinking (reasoning_content) and tool calls. It runs in Model Loom's own process,
// so like relay.js it also reaches servers on the local network.
import crypto from 'node:crypto';
import http from 'node:http';
import { trimRequest } from './trim-history.js';
import { askThrough, compactRequest, INTERNAL_HEADER } from './relay-compact.js';

const TIMEOUT_MS = 30 * 60 * 1000;
const id = (prefix) => `${prefix}_${crypto.randomBytes(12).toString('hex')}`;

// The chat completions URL: the Base URL as given (OpenAI-style addresses carry /v1), /v1 when it has no path.
// An endpoint pasted as the address (…/v1/chat/completions, …/v1/embeddings) is the API under it.
export const apiBase = (baseUrl) => baseUrl.trim().replace(/\/+$/, '').replace(/\/(audio\/(speech|transcriptions|translations)|videos|images\/(generations|edits)|chat\/completions|completions|embeddings|responses|models|messages)$/, '');

export function completionsUrl(baseUrl) {
  const url = new URL(apiBase(baseUrl));
  const base = url.pathname.replace(/\/+$/, '');
  url.pathname = `${base || '/v1'}/chat/completions`;
  return url;
}

// OpenAI function names allow [a-zA-Z0-9_-]{1,64}; a longer or odd tool name goes out shortened and comes back
// under its own name.
function toolNames() {
  const out = new Map();
  const back = new Map();
  return {
    to(name) {
      if (/^[a-zA-Z0-9_-]{1,64}$/.test(name)) return name;
      if (!out.has(name)) {
        const short = `${name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 55)}_${crypto.createHash('sha1').update(name).digest('hex').slice(0, 8)}`;
        out.set(name, short);
        back.set(short, name);
      }
      return out.get(name);
    },
    back: (name) => back.get(name) || name,
  };
}

const textOf = (content) => (typeof content === 'string' ? content : (content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n'));
const imageUrl = (source) => (source?.type === 'base64' ? `data:${source.media_type};base64,${source.data}` : source?.type === 'url' ? source.url : null);

// Claude Code's background requests (titles, summaries) name a Claude model; the AI's own model answers them.
const modelFor = (requested, own) => (!requested || /^claude/i.test(requested) ? own : requested);

// Anthropic Messages request → chat completion request.
export function toOpenAI(request, { model, openaiHost = false, names = toolNames() } = {}) {
  const messages = [];
  const system = textOf(request.system);
  if (system) messages.push({ role: 'system', content: system });
  for (const message of request.messages || []) {
    const blocks = typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content || [];
    if (message.role === 'assistant') {
      const text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('');
      const calls = blocks.filter((b) => b.type === 'tool_use')
        .map((b) => ({ id: b.id, type: 'function', function: { name: names.to(b.name), arguments: JSON.stringify(b.input ?? {}) } }));
      if (text || calls.length) messages.push({ role: 'assistant', content: text || null, ...(calls.length ? { tool_calls: calls } : {}) });
      continue;
    }
    // A user turn: its tool results first (one "tool" message each, text only), then the user's text and images,
    // with any images a tool returned.
    const images = [];
    for (const b of blocks.filter((block) => block.type === 'tool_result')) {
      const parts = typeof b.content === 'string' ? [{ type: 'text', text: b.content }] : b.content || [];
      const text = parts.filter((p) => p.type === 'text').map((p) => p.text).join('\n');
      for (const p of parts) if (p.type === 'image' && imageUrl(p.source)) images.push({ type: 'image_url', image_url: { url: imageUrl(p.source) } });
      messages.push({ role: 'tool', tool_call_id: b.tool_use_id, content: `${b.is_error ? 'Error: ' : ''}${text || (images.length ? '(image below)' : '(empty)')}` });
    }
    const parts = [];
    for (const b of blocks) {
      if (b.type === 'text' && b.text) parts.push({ type: 'text', text: b.text });
      else if (b.type === 'image' && imageUrl(b.source)) parts.push({ type: 'image_url', image_url: { url: imageUrl(b.source) } });
    }
    parts.push(...images);
    if (parts.length) messages.push({ role: 'user', content: parts.every((p) => p.type === 'text') ? parts.map((p) => p.text).join('\n') : parts });
  }
  const body = { model: modelFor(request.model, model), messages, stream: !!request.stream };
  if (request.stream) body.stream_options = { include_usage: true };
  // OpenAI's own API wants max_completion_tokens (its reasoning models refuse max_tokens); the others take max_tokens.
  if (request.max_tokens) body[openaiHost ? 'max_completion_tokens' : 'max_tokens'] = request.max_tokens;
  if (!openaiHost && request.temperature !== undefined) body.temperature = request.temperature;
  if (request.stop_sequences?.length) body.stop = request.stop_sequences;
  const tools = (request.tools || []).filter((t) => t.name && t.input_schema).map((t) => {
    const { $schema, ...parameters } = t.input_schema;
    return { type: 'function', function: { name: names.to(t.name), description: t.description || '', parameters } };
  });
  if (tools.length) {
    body.tools = tools;
    const choice = request.tool_choice;
    if (choice?.type === 'any') body.tool_choice = 'required';
    else if (choice?.type === 'tool') body.tool_choice = { type: 'function', function: { name: names.to(choice.name) } };
    else if (choice?.type === 'none') body.tool_choice = 'none';
  }
  return body;
}

const STOP = { stop: 'end_turn', length: 'max_tokens', tool_calls: 'tool_use', function_call: 'tool_use', content_filter: 'refusal' };

function parseArguments(text) {
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    return {};
  }
}

// A chat completion (no streaming) → Anthropic message.
export function fromOpenAI(json, { model, names = toolNames() } = {}) {
  const choice = json.choices?.[0] || {};
  const message = choice.message || {};
  const content = [];
  const reasoning = message.reasoning_content ?? message.reasoning;
  if (typeof reasoning === 'string' && reasoning) content.push({ type: 'thinking', thinking: reasoning, signature: '' });
  const text = typeof message.content === 'string' ? message.content : (message.content || []).map((p) => p.text || '').join('');
  if (text) content.push({ type: 'text', text });
  for (const call of message.tool_calls || []) {
    content.push({ type: 'tool_use', id: call.id || id('toolu'), name: names.back(call.function?.name || ''), input: parseArguments(call.function?.arguments) });
  }
  const usedTools = content.some((b) => b.type === 'tool_use');
  return {
    id: id('msg'),
    type: 'message',
    role: 'assistant',
    model: json.model || model,
    content,
    stop_reason: usedTools ? 'tool_use' : STOP[choice.finish_reason] || 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: json.usage?.prompt_tokens || 0, output_tokens: json.usage?.completion_tokens || 0 },
  };
}

// Streamed chat completion chunks → Anthropic stream events, written as server-sent events. Blocks open and
// close in order: thinking, text and each tool call get their own block.
export function streamTranslator(write, { model, names = toolNames() } = {}) {
  let started = false;
  let index = -1;
  let open = null;                     // { kind: 'thinking' | 'text' | 'tool', key }
  let finish = null;
  let usedTools = false;
  let usage = { input_tokens: 0, output_tokens: 0 };
  const event = (type, data) => write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  const start = (from) => {
    if (started) return;
    started = true;
    event('message_start', { message: { id: id('msg'), type: 'message', role: 'assistant', model: from || model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } });
  };
  const close = () => {
    if (!open) return;
    event('content_block_stop', { index });
    open = null;
  };
  const openBlock = (kind, block, key) => {
    close();
    index += 1;
    open = { kind, key };
    event('content_block_start', { index, content_block: block });
  };
  return {
    chunk(json) {
      start(json.model);
      if (json.usage) usage = { input_tokens: json.usage.prompt_tokens || 0, output_tokens: json.usage.completion_tokens || 0 };
      const choice = json.choices?.[0];
      if (!choice) return;
      const delta = choice.delta || {};
      const reasoning = delta.reasoning_content ?? delta.reasoning;
      if (typeof reasoning === 'string' && reasoning) {
        if (open?.kind !== 'thinking') openBlock('thinking', { type: 'thinking', thinking: '', signature: '' });
        event('content_block_delta', { index, delta: { type: 'thinking_delta', thinking: reasoning } });
      }
      if (typeof delta.content === 'string' && delta.content) {
        if (open?.kind !== 'text') openBlock('text', { type: 'text', text: '' });
        event('content_block_delta', { index, delta: { type: 'text_delta', text: delta.content } });
      }
      for (const call of delta.tool_calls || []) {
        const key = call.index ?? 0;
        if (!(open?.kind === 'tool' && open.key === key)) {
          openBlock('tool', { type: 'tool_use', id: call.id || id('toolu'), name: names.back(call.function?.name || ''), input: {} }, key);
          usedTools = true;
        }
        if (call.function?.arguments) event('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: call.function.arguments } });
      }
      if (choice.finish_reason) finish = choice.finish_reason;
    },
    end() {
      start();
      close();
      event('message_delta', { delta: { stop_reason: usedTools ? 'tool_use' : STOP[finish] || 'end_turn', stop_sequence: null }, usage });
      event('message_stop', {});
    },
  };
}

// Whether an OpenAI-compatible server offers the AI's model for chat, in words for the user; null when it does or
// the server does not say. OpenRouter lists chat models at /models (with the parameters each takes) and embedding
// models apart, at /embeddings/models: an embedding model cannot answer a chat, and Claude Code needs tool calls.
export async function chatModelProblem({ baseUrl, apiKey, model }) {
  if (!baseUrl || !model) return null;
  const api = completionsUrl(baseUrl).href.replace(/\/chat\/completions$/, '');
  const list = async (path) => {
    try {
      const response = await fetch(`${api}${path}`, { headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {}, signal: AbortSignal.timeout(6000) });
      return response.ok ? (await response.json()).data || null : null;
    } catch {
      return null;
    }
  };
  const models = await list('/models');
  if (!models?.length) return null;
  const found = models.find((m) => m.id === model);
  const outputs = found?.architecture?.output_modalities;
  if (Array.isArray(outputs) && outputs.length && !outputs.includes('text')) {
    return `${model} ${outputs.includes('embeddings') ? 'is an embedding model: it turns text into vectors and' : `makes ${outputs.join(', ')}, not text, and`} cannot chat. Pick a chat model in Settings → AI.`;
  }
  if (found) {
    const params = found.supported_parameters;
    return Array.isArray(params) && params.length && !params.includes('tools')
      ? `${model} does not support tool calls, which an agent needs to read files and run commands; pick a model that lists "tools".`
      : null;
  }
  // A speech, speech recognition, video or image model (OpenRouter lists them apart): right for a Multi AI media
  // role, not for chat.
  const kind = await mediaKind({ baseUrl, apiKey, model });
  if (kind) {
    const what = { speech: 'a speech (text to speech)', transcription: 'a speech recognition', video: 'a video', image: 'an image' }[kind] || 'a media';
    return `${model} is ${what} model: it works for that role in a Multi AI team (with a text model as the Planner), not as the AI a chat talks to.`;
  }
  const embeddings = await list('/embeddings/models');
  const chat = (m) => !m.architecture?.output_modalities || m.architecture.output_modalities.includes('text');
  const family = model.split(/[/:]/)[1]?.split('-').slice(0, 2).join('-');
  const similar = models.filter((m) => chat(m) && family && m.id.includes(family) && (m.supported_parameters || ['tools']).includes('tools')).map((m) => m.id).slice(0, 3);
  const tip = similar.length ? ` For example: ${similar.join(', ')}.` : '';
  if (embeddings?.some((m) => m.id === model)) return `${model} is an embedding model: it turns text into vectors and cannot chat. Pick a chat model in Settings → AI.${tip}`;
  return `${new URL(api).host} has no chat model ${model}. Check the name in Settings → AI (as the server lists it).${tip}`;
}

// 'speech', 'transcription', 'video' or 'image' when the server lists the model as one (OpenRouter keeps them apart
// from chat models), else null.
export async function mediaKind({ baseUrl, apiKey, model }) {
  if (!baseUrl || !model) return null;
  const api = completionsUrl(baseUrl).href.replace(/\/chat\/completions$/, '');
  try {
    const response = await fetch(`${api}/models?output_modalities=speech,transcription,video,image`, { headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {}, signal: AbortSignal.timeout(6000) });
    if (!response.ok) return null;
    const found = ((await response.json()).data || []).find((m) => m.id === model);
    const outputs = found?.architecture?.output_modalities || [];
    return found && !outputs.includes('text') ? outputs[0] || null : null;
  } catch {
    return null;
  }
}

// What the server's model list says about a model, for Check (Settings → AI → Limits): its context window
// (context_length, OpenRouter's top_provider) and the most one reply may write. {} when the server does not list it.
export async function modelListing(config) {
  try {
    const api = completionsUrl(config.baseUrl).href.replace(/\/chat\/completions$/, '');
    const response = await fetch(`${api}/models`, { headers: config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}, signal: AbortSignal.timeout(8000) });
    const m = response.ok ? ((await response.json())?.data || []).find((x) => x.id === config.model) : null;
    const number = (...values) => values.map(Number).find((n) => Number.isFinite(n) && n > 0);
    return {
      contextWindow: number(m?.context_length, m?.top_provider?.context_length, m?.max_input_tokens),
      maxOutput: number(m?.top_provider?.max_completion_tokens, m?.max_completion_tokens, m?.max_tokens),
    };
  } catch {
    return {};
  }
}

// The most a model may write in one reply, as the server lists it: max_tokens (api.airforce), or
// top_provider.max_completion_tokens (OpenRouter). Asked once per AI and model; null when not listed.
const caps = new Map();
function modelCap(config) {
  const key = `${config.baseUrl}\n${config.model}`;
  if (!caps.has(key)) {
    const api = completionsUrl(config.baseUrl).href.replace(/\/chat\/completions$/, '');
    caps.set(key, fetch(`${api}/models`, { headers: config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}, signal: AbortSignal.timeout(6000) })
      .then((r) => (r.ok ? r.json() : null))
      .then((json) => {
        const m = (json?.data || []).find((x) => x.id === config.model);
        const cap = Number(m?.max_tokens || m?.max_completion_tokens || m?.top_provider?.max_completion_tokens);
        return Number.isFinite(cap) && cap > 0 ? cap : null;
      })
      .catch(() => {
        caps.delete(key);                // asked again with the next request
        return null;
      }));
  }
  return caps.get(key);
}

function errorType(status) {
  if (status === 401 || status === 403) return 'authentication_error';
  if (status === 404) return 'not_found_error';
  if (status === 429) return 'rate_limit_error';
  if (status >= 500) return 'api_error';
  return 'invalid_request_error';
}

// The server's own words for a failed request, in Anthropic's error shape so Claude Code shows them. A model the
// server refuses gets the reason (an embedding model, a wrong name) and goes out as 400: for a 404 Claude Code
// shows only "There's an issue with the selected model" and none of the server's words.
async function relayError(response, outgoing, config) {
  const body = await response.text().catch(() => '');
  let message = body;
  try {
    const parsed = JSON.parse(body);
    message = parsed.error?.message || parsed.message || parsed.detail || body;
  } catch { /* plain text */ }
  message = String(message).slice(0, 800) || `HTTP ${response.status}`;
  let status = response.status;
  if (status === 404 || (status === 400 && /model/i.test(message))) {
    const problem = await chatModelProblem(config).catch(() => null);
    if (problem) message = `${problem} (${response.status}: ${message})`;
    if (status === 404) status = 400;
  }
  // How long a rate limit lasts, so Claude Code waits that long before its next try instead of guessing:
  // Retry-After as the server sent it, or OpenRouter's X-RateLimit-Reset (the moment, in ms).
  const headers = { 'content-type': 'application/json' };
  const after = response.headers.get('retry-after');
  const reset = Number(response.headers.get('x-ratelimit-reset'));
  if (after) headers['retry-after'] = after;
  else if (status === 429 && reset > Date.now()) headers['retry-after'] = String(Math.ceil((reset - Date.now()) / 1000));
  outgoing.writeHead(status, headers);
  outgoing.end(JSON.stringify({ type: 'error', error: { type: errorType(status), message } }));
}

// ---------------------------------------------------------------- relay

const relays = new Map();      // AI id → Promise of { port, config }

async function handle(incoming, outgoing, config, port) {
  const chunks = [];
  for await (const chunk of incoming) chunks.push(chunk);
  const send = (status, json) => {
    outgoing.writeHead(status, { 'content-type': 'application/json' });
    outgoing.end(JSON.stringify(json));
  };
  if (incoming.method !== 'POST' || !/\/v1\/messages(\/count_tokens)?(\?|$)/.test(incoming.url)) {
    return send(404, { type: 'error', error: { type: 'not_found_error', message: `Model Loom OpenAI relay: no ${incoming.method} ${incoming.url}` } });
  }
  let request;
  let raw;
  try {
    raw = Buffer.concat(chunks);
    request = JSON.parse(raw);
  } catch {
    return send(400, { type: 'error', error: { type: 'invalid_request_error', message: 'Model Loom OpenAI relay: the request is not JSON' } });
  }
  // A long chat goes without what its older steps no longer need (trim-history.js), and is compacted inside the
  // turn when it reaches the compaction point (relay-compact.js). The relay's own summary requests go as they are.
  if (!incoming.headers[INTERNAL_HEADER] && !/count_tokens/.test(incoming.url)) {
    const original = request;
    const window = config.contextWindow;
    request = await compactRequest(request, {
      window, share: config.compactShare,
      ask: askThrough(port, { path: incoming.url, headers: incoming.headers, model: request.model }),
      prepare: (r) => trimRequest(r, { size: r === original ? raw.length : undefined, window }),
    });
    if (outgoing.destroyed) return;
  }
  // Chat completions have no token counter: about four characters a token is close enough for the context bar.
  if (/count_tokens/.test(incoming.url)) return send(200, { input_tokens: Math.ceil(JSON.stringify(request).length / 4) });

  const url = completionsUrl(config.baseUrl);
  const names = toolNames();
  const body = toOpenAI(request, { model: config.model, openaiHost: url.hostname === 'api.openai.com', names });
  // Claude Code asks for a large reply (32k); a model the server caps lower (api.airforce's free glm-4.7-flash:
  // 4096) answers that with an error, or spends it all on thinking and returns nothing. Keep to the server's cap.
  const cap = await modelCap(config);
  for (const name of ['max_tokens', 'max_completion_tokens']) if (cap && body[name] > cap) body[name] = cap;
  // The AI's own key from Settings → AI, never what Claude Code sent: with no key set it would send its
  // Claude login, which no other server should see.
  const token = config.apiKey || '';
  const controller = new AbortController();
  outgoing.on('close', () => { if (!outgoing.writableFinished) controller.abort(); });
  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(config.timeoutMs || TIMEOUT_MS)]),
    });
  } catch (error) {
    if (controller.signal.aborted) return;
    return send(502, { type: 'error', error: { type: 'api_error', message: `Model Loom OpenAI relay: ${url.host}: ${error.cause?.code || error.message}` } });
  }
  if (!response.ok) return relayError(response, outgoing, config);

  if (!request.stream) return send(200, fromOpenAI(await response.json(), { model: body.model, names }));

  outgoing.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  const translator = streamTranslator((text) => outgoing.write(text), { model: body.model, names });
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for await (const piece of response.body) {
      buffer += decoder.decode(piece, { stream: true });
      let cut;
      while ((cut = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, cut).trim();
        buffer = buffer.slice(cut + 1);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') continue;
        try {
          translator.chunk(JSON.parse(data));
        } catch { /* a line that is not JSON: skipped */ }
      }
    }
  } catch (error) {
    if (controller.signal.aborted) return;
    // The stream broke after the headers went out: report it as an error event Claude Code shows.
    outgoing.write(`event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'api_error', message: `Model Loom OpenAI relay: ${error.message}` } })}\n\n`);
    return outgoing.end();
  }
  translator.end();
  outgoing.end();
}

function startRelay(config) {
  const server = http.createServer((incoming, outgoing) => {
    handle(incoming, outgoing, config, server.address().port).catch((error) => {
      if (!outgoing.headersSent) outgoing.writeHead(500, { 'content-type': 'application/json' });
      outgoing.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: `Model Loom OpenAI relay: ${error.message}` } }));
    });
  });
  server.requestTimeout = 0;
  server.headersTimeout = 0;
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, config }));
  });
}

// The base URL Claude Code gets for an OpenAI-compatible AI: its relay on loopback. One relay per AI; a later
// call updates the address, model and key it uses, so edits in Settings → AI apply to the next chat.
export async function openaiBaseUrl(provider) {
  if (!relays.has(provider.id)) relays.set(provider.id, startRelay({}));
  const relay = await relays.get(provider.id);
  Object.assign(relay.config, { baseUrl: provider.baseUrl, model: provider.model, apiKey: provider.apiKey, timeoutMs: provider.timeoutMs, contextWindow: provider.contextWindow, compactShare: provider.compactShare });
  return `http://127.0.0.1:${relay.port}`;
}
