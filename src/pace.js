// Requests per minute for an AI (Settings → AI → Limits): a loopback proxy in front of its server that holds a
// model request until the last minute has room for it. One count per AI, shared by every chat and Multi AI member
// that uses it, since a server's limit (OpenRouter's free models: 20 a minute) is for the account, not the chat.
import http from 'node:http';
import { Readable } from 'node:stream';

import fs from 'node:fs';

const sent = new Map();        // AI id → times of its last requests (ms)
const proxies = new Map();     // AI id → Promise<{ port, config }>
export const WINDOW = { ms: 60_000 };   // a minute; shorter only in tests

// Resolves when one more request fits into the last 60 s; onWait(ms) is told about a wait first.
export async function waitForSlot(key, perMinute, onWait, signal) {
  const times = sent.get(key) || [];
  sent.set(key, times);
  for (;;) {
    const now = Date.now();
    while (times.length && now - times[0] >= WINDOW.ms) times.shift();
    if (times.length < perMinute) {
      times.push(now);
      return;
    }
    const ms = times[0] + WINDOW.ms - now + 50;
    onWait?.(ms);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, ms);
      signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('aborted')); }, { once: true });
    });
  }
}

// Requests per day (Settings → AI → Limits): the model requests to an AI's server in the current UTC day, kept across
// restarts in the file setPaceStore names. At the limit the proxy answers the request itself until midnight UTC.
let storeFile = null;
let daily = null;               // AI id → { day: 'YYYY-MM-DD', count }
let onCount = null;
export function setPaceStore(file, changed) {
  storeFile = file;
  onCount = changed;
}
const today = () => new Date().toISOString().slice(0, 10);
function dayEntry(key) {
  if (!daily) {
    try { daily = storeFile ? JSON.parse(fs.readFileSync(storeFile, 'utf8')) : {}; } catch { daily = {}; }
  }
  if (daily[key]?.day !== today()) daily[key] = { day: today(), count: 0 };
  return daily[key];
}
// { used, resetsAt } of an AI today.
export function requestsToday(key) {
  const midnight = new Date();
  midnight.setUTCHours(24, 0, 0, 0);
  return { used: dayEntry(key).count, resetsAt: midnight.getTime() };
}
let saveTimer = null;
function countRequest(key) {
  dayEntry(key).count++;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => { if (storeFile) fs.writeFile(storeFile, JSON.stringify(daily), () => {}); }, 1000);
  onCount?.(key);
}

const HOP = new Set(['host', 'connection', 'content-length', 'transfer-encoding', 'keep-alive', 'accept-encoding']);

async function forward(incoming, outgoing, config) {
  const chunks = [];
  for await (const chunk of incoming) chunks.push(chunk);
  const controller = new AbortController();
  outgoing.on('close', () => { if (!outgoing.writableFinished) controller.abort(); });
  try {
    // Only model requests count; token counting and the rest go straight through.
    const modelRequest = incoming.method === 'POST' && /\/v1\/messages(\?|$)/.test(incoming.url);
    if (modelRequest && config.perDay && dayEntry(config.key).count >= config.perDay) {
      const { resetsAt } = requestsToday(config.key);
      outgoing.writeHead(400, { 'content-type': 'application/json' });
      outgoing.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: `Model Loom: this AI reached its limit of ${config.perDay} requests a day (Settings → AI → Limits). It resets at ${new Date(resetsAt).toLocaleString('en-GB', { timeStyle: 'short', dateStyle: 'medium' })}; until then pick another AI for this chat in the menu below.` } }));
      return;
    }
    if (modelRequest && config.perMinute) {
      await waitForSlot(config.key, config.perMinute, config.onWait, controller.signal);
    }
    if (modelRequest && config.perDay) countRequest(config.key);
    // A server without a key gets no credential at all (Model Loom's placeholder, never the user's Claude login).
    const headers = Object.fromEntries(Object.entries(incoming.headers).filter(([name]) => !HOP.has(name) && !(config.dropAuth && (name === 'authorization' || name === 'x-api-key'))));
    const response = await fetch(`${config.upstream}${incoming.url}`, {
      method: incoming.method, headers, body: chunks.length ? Buffer.concat(chunks) : undefined, signal: controller.signal,
    });
    const back = {};
    response.headers.forEach((value, name) => { if (!HOP.has(name) && name !== 'content-encoding') back[name] = value; });
    outgoing.writeHead(response.status, back);
    if (response.body) Readable.fromWeb(response.body).on('error', () => outgoing.destroy()).pipe(outgoing);
    else outgoing.end();
  } catch (error) {
    if (controller.signal.aborted) return;
    outgoing.writeHead(502, { 'content-type': 'application/json' });
    outgoing.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: `Model Loom: ${error.cause?.code || error.message}` } }));
  }
}

// The base URL to give Claude Code for an AI: upstream itself without a limit or a credential to drop, else this AI's
// proxy.
// The settings are read again on every call, so a changed limit applies to the next request.
export async function pacedBaseUrl({ key, upstream, perMinute, perDay, onWait, dropAuth }) {
  if ((!perMinute && !perDay && !dropAuth) || !upstream) return upstream;
  const config = { key, upstream: upstream.replace(/\/+$/, ''), perMinute, perDay, onWait, dropAuth };
  if (!proxies.has(key)) {
    proxies.set(key, new Promise((resolve, reject) => {
      const server = http.createServer((q, s) => forward(q, s, config));
      server.on('error', reject);
      server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, config }));
    }));
  }
  const proxy = await proxies.get(key);
  Object.assign(proxy.config, config);
  return `http://127.0.0.1:${proxy.port}`;
}
