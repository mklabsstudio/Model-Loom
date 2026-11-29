// macOS Local Network privacy judges the Claude Code process on its own, so the access granted to
// Model Loom does not reach it and its requests to a LAN server fail with EHOSTUNREACH. Loopback is
// not covered by that check: the agent talks to 127.0.0.1, and this process, which has the access,
// forwards each HTTP request to the LAN server, streaming the answer back.
//
// On the way it gives each message request a thinking budget for its effort level. Claude Code sends
// the level as output_config.effort with adaptive thinking; servers like Strata map high, xhigh and max
// all to one level, so without a budget High and Extra would think alike.
//
// It also warms the server's prompt cache for new chats. A local server spends most of the wait before
// a first answer reading the ~20k-token system prompt and tool list, which is the same for every new
// chat in a folder. The relay keeps the start of the last main request per folder (no messages, no
// key) and, when a new chat is opened there, sends that start with a one-token answer so the server
// has read it before the user's message arrives.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { trimRequest, withoutOldThinking } from './trim-history.js';
import { askThrough, compactRequest, COMPACT_SHARE_HEADER, INTERNAL_HEADER, noteUsage } from './relay-compact.js';

const BUDGET = { low: 2000, medium: 6000, high: 12000, xhigh: 24000, max: 32000 };
const TEMPLATE_PROFILE = 'role-tools-v1';
const relays = new Map();      // "host:port" -> Promise of { port, upstream }
const templates = new Map();   // folder -> { path, headers, body } of its last main request
let templateDir = null;

function isLanHost(host) {
  if (host.endsWith('.local')) return true;
  const ip = net.isIP(host);
  if (ip === 4) {
    const [a, b] = host.split('.').map(Number);
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
  }
  if (ip === 6) return /^(fc|fd|fe80)/i.test(host);
  return false;
}

// ---------------------------------------------------------------- request shapes

const isMessages = (url) => /\/v1\/messages(\?|$)/.test(url);

// The agent's own requests carry the tool list; title and summary requests do not.
const isMainRequest = (request) => Array.isArray(request.tools) && request.tools.length >= 5 && Array.isArray(request.messages);

// Claude Code names the working directory in an environment message, not in the system prompt.
function folderOf(request) {
  return /Primary working directory: ([^\n"\\]+)/.exec(JSON.stringify(request.messages || []))?.[1].trim() || null;
}

// The first message starts with reminders (context, attribution) that are the same for every new chat
// in a folder; the user's own text is its last block.
function leadingReminders(request) {
  const content = request.messages?.[0]?.content;
  return Array.isArray(content) ? content.slice(0, -1).filter((block) => block.type === 'text' && block.text.startsWith('<system-reminder>')) : [];
}

// The chat's Max thinking (its AI's own, else Settings → General) comes in this header (main.js); the relay
// keeps it from the server.
export const MAX_THINKING_HEADER = 'x-model-loom-max-thinking';
// The AI's context window in tokens: how late a long chat's older steps are trimmed (trim-history.js).
export const CONTEXT_WINDOW_HEADER = 'x-model-loom-context-window';

// Claude Code asks for a chat title with a JSON schema. A local server turns the schema into a grammar and the
// small model, held to it with no thinking, fills it with filler ("title", "..."); its prompt already asks for
// that JSON, which the model writes correctly when left free.
export function withoutSchema(request) {
  if (!isMainRequest(request) && request.output_config?.format?.type === 'json_schema') {
    const { format, ...config } = request.output_config;
    request.output_config = config;
  }
  return request;
}

// A longer reply than Claude Code asks for. Claude Code caps a reply at 32000 tokens when the AI sets no limit, and a
// local model writing a large file after its reasoning reached it: the cut reply lost 13 minutes of work (the cut
// tool call does not run), and this server cannot continue a cut reply (its template closes every assistant message
// and takes tool arguments only as whole objects). So the server is given up to REPLY_CAP tokens, as far as the
// window has room after the prompt (estimated high, at 2.5 characters a token) and a margin. Only for a chat whose
// AI sets no reply limit in Settings → AI (main.js sends REPLY_ROOM_HEADER), and only for the agent's main requests.
export const REPLY_ROOM_HEADER = 'x-model-loom-reply-room';
// 'drop': the earlier steps' reasoning is left out of the requests (trim-history.js withoutOldThinking).
export const OLD_THINKING_HEADER = 'x-model-loom-old-thinking';
export const REPLY_CAP = 64000;
export function withReplyRoom(request, window, size) {
  const asked = Number(request.max_tokens);
  if (!(window > 0) || !(asked > 0)) return request;
  const room = Math.floor(window - size / 2.5 - 4000);
  const reply = Math.min(REPLY_CAP, room);
  if (reply > asked) request.max_tokens = reply;
  return request;
}

export function withBudget(request, maxThinking = Infinity) {
  const reply = Number(request.max_tokens);
  const budget = Math.min(BUDGET[request.output_config?.effort] || 0, maxThinking > 0 ? maxThinking : Infinity, reply > 0 ? Math.max(0, reply - 1024) : Infinity);
  if (budget >= 1024 && request.thinking?.type !== 'disabled' && request.reasoning_budget_tokens == null && !request.thinking?.budget_tokens) request.reasoning_budget_tokens = budget;
  return request;
}

// ---------------------------------------------------------------- templates (kept on disk across restarts)

export function setTemplateDir(dir) {
  templateDir = dir;
  fs.mkdirSync(dir, { recursive: true });
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.json'))) {
    try {
      const saved = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
      if (saved.profile !== TEMPLATE_PROFILE) continue; // old warm-ups contain the entire global tool/skill catalog
      templates.set(saved.folder, saved);
    } catch { /* unreadable: ignored */ }
  }
}

function remember(folder, url, headers, request) {
  const { messages, ...rest } = request;
  const start = { ...rest, reminders: leadingReminders(request) };
  const kept = Object.fromEntries(Object.entries(headers).filter(([name]) => /^(anthropic-|content-type|user-agent|x-app|x-stainless)/i.test(name)));
  const template = { profile: TEMPLATE_PROFILE, folder, path: url, headers: kept, body: start };
  templates.set(folder, template);
  if (templateDir) {
    const file = path.join(templateDir, `${crypto.createHash('sha1').update(folder).digest('hex')}.json`);
    fs.writeFile(file, JSON.stringify(template), { mode: 0o600 }, () => {});
  }
}

// ---------------------------------------------------------------- relay

// The prompt's size as the server counted it: the largest input + cache read + cache write of the usage objects in
// the answer (a stream's message_start and message_delta, or a JSON body). Reported once, when the answer ends.
// report(tokens, { cached, output }): cached is the cache read, output the largest output_tokens.
export function watchUsage(answer, report) {
  let carry = '';
  let tokens = 0;
  let cached = 0;
  let output = 0;
  const count = (text) => {
    for (const [usage] of text.matchAll(/"usage"\s*:\s*\{[^{}]*\}/g)) {
      const n = (key) => Number(usage.match(new RegExp(`"${key}"\\s*:\\s*(\\d+)`))?.[1]) || 0;
      const prompt = n('input_tokens') + n('cache_read_input_tokens') + n('cache_creation_input_tokens');
      if (prompt > tokens) {
        tokens = prompt;
        cached = n('cache_read_input_tokens');
      }
      output = Math.max(output, n('output_tokens'));
    }
  };
  answer.on('data', (chunk) => {
    const text = carry + chunk.toString('utf8');
    count(text);
    carry = text.slice(-600);
  });
  answer.on('end', () => {
    if (tokens > 0 || output > 0) report(tokens, { cached, output });
  });
}

// The server's speed, one JSON line per request through the relay (Settings data folder, relay-speed.jsonl): when
// a team's coder generates at half the speed of the same model alone, this shows whether the server was shared
// (running), re-read the prompt (prefill: ms to the first byte against prompt and cached tokens) or decoded slower.
let speedLog = null;
const SPEED_LOG_MAX = 20 * 1024 * 1024;
export function setSpeedLog(file) {
  speedLog = file;
}
function logSpeed(entry) {
  if (!speedLog) return;
  fs.stat(speedLog, (error, stat) => {
    const line = `${JSON.stringify(entry)}\n`;
    if (!error && stat.size > SPEED_LOG_MAX) fs.rename(speedLog, `${speedLog}.1`, () => fs.appendFile(speedLog, line, () => {}));
    else fs.appendFile(speedLog, line, () => {});
  });
}
// What the speed log records for one answer: first byte, first token, end, usage, why it stopped.
// A server may send its headers and message_start before reading the prompt (firstByteMs of 2 ms on a 130k
// prompt), so the prompt's reading time is firstTokenMs: the first content delta. `cached` is what the server
// reports as cache read; a server that reuses its cache without saying so reports 0, and a short firstTokenMs
// on a long prompt is then the evidence of the reuse.
// sentAt: when the request left. A server that does not stream (a summary) sends its headers only when its answer
// is done, so timing from the headers logged a 158 s summary as 7 ms; firstByteMs then holds the whole wait.
export function timeAnswer(answer, entry, log = logSpeed, sentAt = Date.now()) {
  const start = sentAt;
  let first = 0;
  let firstToken = 0;
  let stop = null;
  let carry = '';
  let usage = { tokens: 0, cached: 0, output: 0 };
  answer.once('data', () => { first = Date.now() - start; });
  answer.on('data', (chunk) => {
    const text = carry + chunk.toString('utf8');
    if (!firstToken && text.includes('content_block_delta')) firstToken = Date.now() - start;
    stop = text.match(/"stop_reason"\s*:\s*"([^"]+)"/)?.[1] || stop;
    carry = text.slice(-100);
  });
  watchUsage(answer, (tokens, { cached, output }) => { usage = { tokens, cached, output }; });
  answer.on('end', () => {
    const total = Date.now() - start;
    const decodeMs = Math.max(1, total - (firstToken || first));
    log({ ...entry, at: new Date(start).toISOString(), status: answer.statusCode, firstByteMs: first, firstTokenMs: firstToken || null, totalMs: total,
      prompt: usage.tokens, cached: usage.cached, output: usage.output, stopReason: stop,
      decodePerSec: usage.output ? Math.round((usage.output / decodeMs) * 1000) : 0 });
  });
}

// How many requests the server runs at once (llama.cpp and servers like it: GET /props → total_slots), asked once
// per server with the agent's own key. null while unknown or when the server does not say. The answer only reads the
// server's settings: it does not touch a slot or its prompt cache.
export function slotsOf(upstream, headers, request = http.request) {
  if (upstream.slots !== undefined) return upstream.slots;
  upstream.slots = null;
  const kept = {};
  for (const name of ['authorization', 'x-api-key']) if (headers?.[name]) kept[name] = headers[name];
  const asked = request({ host: upstream.host, port: upstream.port, method: 'GET', path: '/props', headers: kept, timeout: 5000 }, (answer) => {
    const chunks = [];
    answer.on('data', (chunk) => chunks.push(chunk));
    answer.on('end', () => {
      try {
        const slots = Number(JSON.parse(Buffer.concat(chunks)).total_slots);
        if (answer.statusCode < 300 && Number.isInteger(slots) && slots > 0) upstream.slots = slots;
      } catch { /* not a llama.cpp-style server: stays unknown */ }
    });
  });
  asked.on('timeout', () => asked.destroy());
  asked.on('error', () => {});
  asked.end();
  return null;
}

function startRelay(host, port) {
  // How many agent requests are running, and the warm-up in flight.
  const upstream = { host, port, running: 0, warming: null };

  const server = http.createServer((incoming, outgoing) => {
    const chunks = [];
    incoming.on('data', (chunk) => chunks.push(chunk));
    incoming.on('end', async () => {
      let body = Buffer.concat(chunks);
      let main = false;
      let measured = null;   // { original, sent }: the server's token count goes to noteUsage
      let chatTag = '';      // a short id of the chat (its first message) in the speed log
      let shape = null;      // what the relay did to the request, for the speed log: each change costs the prompt cache
      if (isMessages(incoming.url) && body.length && !incoming.headers[INTERNAL_HEADER]) {
        try {
          const request = JSON.parse(body);
          if (isMainRequest(request)) {
            main = true;
            // The user's message goes first: a warm-up still reading would only delay it.
            upstream.warming?.abort();
            const folder = folderOf(request);
            if (folder) remember(folder, incoming.url, incoming.headers, request);
          }
          // A long chat goes without what its older steps no longer need (trim-history.js), and is compacted
          // inside the turn when it reaches the compaction point (relay-compact.js).
          const window = Number(incoming.headers[CONTEXT_WINDOW_HEADER]) || 0;
          const oldThinking = incoming.headers[OLD_THINKING_HEADER] === 'drop';
          const size = body.length;
          const sent = await compactRequest(withoutSchema(request), {
            // A token count only measures: it never waits for a summary.
            window: /count_tokens/.test(incoming.url) ? 0 : window, share: Number(incoming.headers[COMPACT_SHARE_HEADER]) || undefined,
            ask: askThrough(server.address().port, { path: incoming.url, headers: incoming.headers, model: request.model }),
            // A server that runs one request at a time gets its summary at the point, not ahead (relay-compact.js).
            ahead: slotsOf(upstream, incoming.headers) !== 1,
            prepare: (r) => {
              // Only the latest step's reasoning, when the AI asks for it (main.js OLD_THINKING_HEADER).
              const slim = oldThinking ? { ...r, messages: withoutOldThinking(r.messages) } : r;
              return trimRequest(slim, { size: r === request ? size : undefined, window });
            },
          });
          if (main && window && !/count_tokens/.test(incoming.url)) measured = { original: request, sent };
          if (main && Array.isArray(request.messages) && Array.isArray(sent?.messages)) {
            const opening = (r) => JSON.stringify(r.messages[0]?.content ?? '').includes('This session is being continued from a previous conversation that ran out of context');
            shape = { messages: [request.messages.length, sent.messages.length], chars: [size, JSON.stringify(sent).length],
              compacted: opening(sent) && (!opening(request) || sent.messages.length < request.messages.length) };
          }
          if (main && request.messages?.[0]) chatTag = crypto.createHash('sha1').update(JSON.stringify(request.messages[0].content)).digest('hex').slice(0, 8);
          let next = sent;
          if (main && incoming.headers[REPLY_ROOM_HEADER] && !/count_tokens/.test(incoming.url)) {
            const text = JSON.stringify(sent);
            next = withReplyRoom(sent === request ? { ...sent } : sent, window, text.length);
          }
          body = Buffer.from(JSON.stringify(withBudget(next, Number(incoming.headers[MAX_THINKING_HEADER]))));
        } catch { /* not JSON: forwarded as is */ }
      }
      // Stopped while the chat waited for its summary.
      if (outgoing.destroyed) return;
      const headers = { ...incoming.headers, host: `${host}:${port}` };
      delete headers[MAX_THINKING_HEADER];
      delete headers[REPLY_ROOM_HEADER];
      delete headers[OLD_THINKING_HEADER];
      delete headers[CONTEXT_WINDOW_HEADER];
      delete headers[COMPACT_SHARE_HEADER];
      delete headers[INTERNAL_HEADER];
      if (body.length) headers['content-length'] = String(body.length);
      if (main) upstream.running++;
      let counted = main;
      const done = () => {
        if (counted) upstream.running--;
        counted = false;
      };
      const sentAt = Date.now();
      const request = http.request({ host, port, method: incoming.method, path: incoming.url, headers }, (answer) => {
        outgoing.writeHead(answer.statusCode, answer.headers);
        if (measured && answer.statusCode < 300) watchUsage(answer, (tokens, { output } = {}) => { if (tokens > 0) noteUsage(measured.original, measured.sent, tokens, { output }); });
        if (isMessages(incoming.url)) {
          timeAnswer(answer, { server: `${host}:${port}`, kind: incoming.headers[INTERNAL_HEADER] ? 'summary' : main ? 'agent' : 'other',
            running: upstream.running, chat: chatTag, ...(shape ? { shape } : {}) }, undefined, sentAt);
        }
        answer.pipe(outgoing);
        answer.on('end', done);
      });
      request.on('error', (error) => {
        done();
        if (!outgoing.headersSent) outgoing.writeHead(502, { 'content-type': 'application/json' });
        outgoing.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: `Model Loom relay: ${error.code || error.message}` } }));
      });
      // Stop in the app closes the agent's connection; closing ours makes the server cancel the request
      // (Strata logs cancel=True) instead of thinking on for nobody.
      outgoing.on('close', () => {
        if (outgoing.writableFinished) return;
        done();
        request.destroy();
      });
      request.end(body);
    });
  });
  // Long thinking keeps a response open for minutes.
  server.requestTimeout = 0;
  server.headersTimeout = 0;
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, upstream }));
  });
}

function lanUrl(baseUrl) {
  let url;
  try {
    url = new URL(baseUrl);
  } catch {
    return null;
  }
  return url.protocol === 'http:' && isLanHost(url.hostname.replace(/^\[|\]$/g, '')) ? url : null;
}

// An AI whose requests pass through a Model Loom relay, which trims a long chat (trim-history.js).
export const trimsHistory = (ai) => !!ai?.baseUrl && (ai.format === 'openai' || !!lanUrl(ai.baseUrl));

function relayFor(baseUrl) {
  const url = lanUrl(baseUrl);
  if (!url) return null;
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const port = Number(url.port || 80);
  const key = `${host}:${port}`;
  if (!relays.has(key)) relays.set(key, startRelay(host, port));
  return { relay: relays.get(key), url };
}

// The base URL the agent should use: a loopback relay for a plain-HTTP server on the local network,
// the URL unchanged otherwise (HTTPS keeps its own host name for the certificate).
export async function agentBaseUrl(baseUrl) {
  if (!baseUrl) return baseUrl;
  const found = relayFor(baseUrl);
  if (!found) return baseUrl;
  const { port } = await found.relay;
  return `http://127.0.0.1:${port}${found.url.pathname.replace(/\/$/, '')}`;
}

// Warms the server for a new chat in `folder`. Resolves to 'ready' (read), 'busy' (the agent is using the server), 'no-template' (no chat in this folder yet), 'cancelled'
// (a real request came first), 'unsupported' (not a LAN server) or 'failed'.
export async function warmUp(baseUrl, folder, token) {
  const found = baseUrl && relayFor(baseUrl);
  if (!found) return 'unsupported';
  const { upstream } = await found.relay;
  const template = templates.get(folder);
  if (!template) return 'no-template';
  // Always sent: other clients (Cline, scripts) use the server too, so the relay cannot know what its
  // cache holds. A prefix the server still has is read again in about a second.
  if (upstream.running > 0 || upstream.warming) return 'busy';

  const { reminders = [], ...start } = template.body;
  const body = Buffer.from(JSON.stringify({
    ...start,
    messages: [{ role: 'user', content: [...reminders, { type: 'text', text: '.' }] }],
    max_tokens: 1,
    stream: false,
    reasoning_budget_tokens: 1,
  }));
  const headers = {
    ...template.headers,
    host: `${upstream.host}:${upstream.port}`,
    'content-type': 'application/json',
    'content-length': String(body.length),
    ...(token ? { authorization: `Bearer ${token}`, 'x-api-key': token } : {}),
  };
  return new Promise((resolve) => {
    const request = http.request({ host: upstream.host, port: upstream.port, method: 'POST', path: template.path, headers }, (answer) => {
      answer.resume();
      answer.on('end', () => {
        upstream.warming = null;
        if (answer.statusCode < 300) {
          resolve('ready');
        } else {
          resolve('failed');
        }
      });
    });
    upstream.warming = {
      abort: () => {
        upstream.warming = null;
        request.destroy();
        resolve('cancelled');
      },
    };
    request.on('error', () => {
      upstream.warming = null;
      resolve('failed');
    });
    request.end(body);
  });
}
