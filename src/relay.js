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

export function withBudget(request) {
  const reply = Number(request.max_tokens);
  const budget = Math.min(BUDGET[request.output_config?.effort] || 0, reply > 0 ? Math.max(0, reply - 1024) : Infinity);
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

function startRelay(host, port) {
  // How many agent requests are running, and the warm-up in flight.
  const upstream = { host, port, running: 0, warming: null };

  const server = http.createServer((incoming, outgoing) => {
    const chunks = [];
    incoming.on('data', (chunk) => chunks.push(chunk));
    incoming.on('end', () => {
      let body = Buffer.concat(chunks);
      let main = false;
      if (isMessages(incoming.url) && body.length) {
        try {
          const request = JSON.parse(body);
          if (isMainRequest(request)) {
            main = true;
            // The user's message goes first: a warm-up still reading would only delay it.
            upstream.warming?.abort();
            const folder = folderOf(request);
            if (folder) remember(folder, incoming.url, incoming.headers, request);
          }
          body = Buffer.from(JSON.stringify(withBudget(request)));
        } catch { /* not JSON: forwarded as is */ }
      }
      const headers = { ...incoming.headers, host: `${host}:${port}` };
      if (body.length) headers['content-length'] = String(body.length);
      if (main) upstream.running++;
      let counted = main;
      const done = () => {
        if (counted) upstream.running--;
        counted = false;
      };
      const request = http.request({ host, port, method: incoming.method, path: incoming.url, headers }, (answer) => {
        outgoing.writeHead(answer.statusCode, answer.headers);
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

function relayFor(baseUrl) {
  let url;
  try {
    url = new URL(baseUrl);
  } catch {
    return null;
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (url.protocol !== 'http:' || !isLanHost(host)) return null;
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
