// A chat that a relay of ours carries (relay.js, openai.js) is compacted inside a turn, the way Claude's and OpenAI's
// servers do it: from START below the compaction point a summary of the older messages is written in the background
// (the same model, through the same relay), and once a request reaches the point those messages go as that summary.
// The agent goes on without a stop or a restart. Claude Code's own chat file keeps everything; the compression after
// the turn (main.js) makes it short there too. A request at the point with no summary ready waits for one.
//
// A chat is known by its first message; a summary by the message the kept part starts at (the anchor), so the same
// summary stands in for the same messages in every later request, and a chat that changed (rewound, compressed by
// Model Loom) simply finds no anchor and goes whole.

import crypto from 'node:crypto';
import http from 'node:http';
import { budgets, facts, splitTail, summarize } from './compress.js';
import { sizeOf } from './trim-history.js';

export const INTERNAL_HEADER = 'x-model-loom-internal';   // a relay's own summary request: never compacted or trimmed
export const COMPACT_SHARE_HEADER = 'x-model-loom-compact-share';

const START = 0.15;            // the background summary starts this share of the window below the point
const STEPS = 6;               // the latest messages whose largest sets the room kept for the next step
const MIN_ROOM = 4000;         // tokens for the conversation under the point: less cannot hold a summary and a step
const CHARS_PER_TOKEN = 4;     // JSON runs nearer 5, so the estimate errs high
const LOCAL_PART = 48000;      // the largest part a summary request reads (main.js compressorPart)
const KEPT_CHATS = 24;
const MAX_SCALE = 3;           // the most noteUsage raises an estimate by
const REPLIES = 6;             // the latest replies whose largest output is kept as room for the next reply
// The least room kept for the next step: a step grows the prompt by the model's reply (its thinking too) and the
// tool result. Inkling 2 Mini on a 131k window: 36 of 191 steps outgrew the room the latest messages gave
// (2-3k), up to 10k, and one crossed Claude Code's limit ("Prompt is too long", never sent).
const STEP_FLOOR = 12000;
const STEP_FLOOR_SHARE = 0.1;  // of the window: a small window keeps its room for the conversation

// A request's size in tokens. A picture is counted at what the model pays for it (trim-history.js sizeOf), not at its
// base64 text: two screenshots (1.3M characters) read as 330k tokens kept a 70k chat past the point, so a summary
// went to the same server before every step and each one changed the prompt, and the server read it all again.
const tokensOf = (request) => {
  const { messages = [], ...rest } = request;
  return (JSON.stringify(rest).length + messages.reduce((sum, message) => sum + sizeOf(message), 0)) / CHARS_PER_TOKEN;
};

const chats = new Map();       // first message → { states: [{ at, anchor, text, applied }], pending }

const isMain = (request) => Array.isArray(request?.tools) && request.tools.length >= 5 && Array.isArray(request.messages);

function signature(message) {
  const content = JSON.stringify(message?.content, (key, value) => (key === 'cache_control' ? undefined : value));
  return crypto.createHash('sha1').update(`${message?.role}\n${content}`).digest('hex');
}

function chatOf(key) {
  let chat = chats.get(key);
  if (chat) chats.delete(key);
  else chat = { states: [], pending: null, scale: 1, outputs: [] };
  chats.set(key, chat);   // the newest last
  while (chats.size > KEPT_CHATS) chats.delete(chats.keys().next().value);
  return chat;
}

const matches = (state, messages) => state.at < messages.length && signature(messages[state.at]) === state.anchor;

// The messages with those before state.at given as its summary. The kept part may start at the user's prompt: the
// summary then goes first in that message, so user and assistant turns still alternate.
function applied(state, messages) {
  if (!state) return { messages, offset: 0, at: 0 };
  const first = messages[state.at];
  if (first.role === 'user') {
    const blocks = typeof first.content === 'string' ? [{ type: 'text', text: first.content }] : first.content;
    return { messages: [{ ...first, content: [{ type: 'text', text: state.text }, ...blocks] }, ...messages.slice(state.at + 1)], offset: 0, at: state.at };
  }
  return { messages: [{ role: 'user', content: state.text }, ...messages.slice(state.at)], offset: 1, at: state.at };
}

export function summaryText(summary, f) {
  const lines = [
    'This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.',
    '',
    'Summary:',
    summary || '(The earlier part of the conversation had nothing to summarize.)',
  ];
  if (f.edited.length) lines.push('', `Files edited before the summary: ${f.edited.slice(-60).join(', ')}`);
  if (f.read.length) lines.push(`Files read before the summary: ${f.read.join(', ')}`);
  lines.push('', 'The messages after this summary are the most recent ones, kept verbatim; the summary was written without seeing them. Go on with the current task from the latest message. Do not acknowledge the summary.');
  return lines.join('\n');
}

// A summary of the base's older messages, as a state anchored in the original messages.
// room: the tokens the conversation may take under the point; the summary and the kept part get half of it.
async function makeState(base, messages, { window, room, ask }) {
  const chain = base.messages.map((message, i) => ({ type: message.role, message, isCompactSummary: i === 0 && base.at > 0 }));
  const targetWindow = Math.round(room * 1.25);
  // The newest steps that fit the tail's budget stay verbatim; a step larger than all of it (a file read whole)
  // still keeps the latest one: its call and result go on, the rest is summarized.
  let cut = splitTail(chain, budgets(targetWindow, window, LOCAL_PART).tail).head.length;
  if (cut >= chain.length) cut = chain.findLastIndex((entry) => entry.type === 'assistant');
  if (cut <= 0) return null;
  const { summary, head } = await summarize(chain.slice(0, cut), { targetWindow, compressorWindow: window, maxPart: LOCAL_PART, ask, keepTail: false });
  const at = base.at + head.length - base.offset;
  if (at <= base.at) return null;
  return { at, anchor: signature(messages[at]), text: summaryText(summary, facts(head)), applied: false };
}

// The request as it goes to the server: compacted when it reaches the point, then prepared (trimmed) by the relay.
// window: the AI's context window in tokens; share: the compaction point as a share of it; ask: a summary request.
// The server's own count for a request the relay sent, against tokensOf. Characters per token differ by model:
// Inkling 2 Mini read 2.9 per token where tokensOf assumes 4, so a chat it counted as 114k was 159k on the server,
// no summary started and the server refused it ("Prompt is too long") at 165k of a 200k window. The next requests
// of the chat are measured at the server's rate (never under tokensOf's own).
// original: the request as Claude Code sent it (it names the chat); sent: what went to the server.
// output: the reply's own tokens, thinking included: Claude Code adds them to the next request's count.
export function noteUsage(original, sent, tokens, { output = 0 } = {}) {
  if (!isMain(original) || !(tokens > 0) || !Array.isArray(sent?.messages)) return;
  const estimate = tokensOf(sent);
  if (!(estimate > 0)) return;
  const chat = chats.get(signature(original.messages[0]));
  if (!chat) return;
  chat.scale = Math.min(MAX_SCALE, Math.max(1, tokens / estimate));
  if (output > 0) chat.outputs = [...(chat.outputs || []), output].slice(-REPLIES);
}

// ahead: write the summary in the background before the point. Off for a server that runs one request at a time:
// there the summary is not in the background at all, the chat's next request waits behind it, and the server's
// prompt cache then holds the summary's prompt, so that request reads its whole prompt again (132k tokens, 44 s).
// The summary is then written at the point, where the compacted prompt is read anew anyway.
export async function compactRequest(request, { window, share = 0.8, ask, ahead = true, prepare = (r) => r } = {}) {
  if (!(window > 0) || !ask || !isMain(request) || request.messages.length < 4) return prepare(request);
  const messages = request.messages;
  const chat = chatOf(signature(messages[0]));
  // Claude Code refuses a request past the window less its reply reserve (at most 20k) and 3k without sending it,
  // so on a small window the point goes under that. The instructions and tools come first, whatever is compacted.
  // Claude Code checks a request before sending it, so a step that crosses that limit never reaches the relay: the
  // point keeps room for one more step: the reply this request gets (as large as the largest of the latest ones)
  // and a tool result as large as the largest of the latest messages (a file read whole: 10k and more).
  const blocked = window - Math.min(Number(request.max_tokens) || 20000, 20000) - 3000;
  const scale = chat.scale || 1;
  const reply = Math.max(0, ...(chat.outputs || []));
  const step = Math.max(2000, Math.min(STEP_FLOOR, window * STEP_FLOOR_SHARE),
    reply + Math.max(...messages.slice(-STEPS).map((m) => (sizeOf(m) / CHARS_PER_TOKEN) * scale)));
  const point = Math.min(window * share, blocked - 1000 - step);
  const fixed = tokensOf(prepare({ ...request, messages: [] })) * scale;
  const room = point - fixed;
  if (room < MIN_ROOM) return prepare(request);
  const start = Math.max(fixed + room * 0.5, point - window * START);
  const live = () => chat.states.filter((s) => matches(s, messages));
  const current = () => live().filter((s) => s.applied).sort((a, b) => b.at - a.at)[0];
  const ready = (after) => live().filter((s) => !s.applied && s.at > after).sort((a, b) => b.at - a.at)[0];
  const size = (base) => tokensOf(prepare({ ...request, messages: base.messages })) * scale;
  const launch = (base) => {
    chat.pending = makeState(base, messages, { window, room, ask })
      .then((state) => { if (state) chat.states.push(state); })
      .catch(() => {})
      .finally(() => { chat.pending = null; });
    return chat.pending;
  };

  let base = applied(current(), messages);
  if (size(base) >= point) {
    if (!ready(base.at)) await (chat.pending || launch(base));
    const next = ready(base.at);
    if (next) {
      next.applied = true;
      base = applied(next, messages);
    }
  }
  if (ahead && size(base) >= start && !chat.pending && !ready(base.at)) launch(base);
  return prepare(base.at ? { ...request, messages: base.messages } : request);
}

// A summary request through the relay itself (its translation, key and model), marked so the relay sends it as is.
export function askThrough(port, { path, headers, model }) {
  const kept = {};
  for (const name of ['authorization', 'x-api-key', 'anthropic-version', 'anthropic-beta']) if (headers[name]) kept[name] = headers[name];
  return ({ system, prompt, maxTokens, signal }) => new Promise((resolve, reject) => {
    const body = JSON.stringify({ model, max_tokens: maxTokens, system, messages: [{ role: 'user', content: prompt }] });
    const request = http.request({ host: '127.0.0.1', port, method: 'POST', path, signal,
      headers: { ...kept, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), [INTERNAL_HEADER]: '1' } }, (answer) => {
      const chunks = [];
      answer.on('data', (chunk) => chunks.push(chunk));
      answer.on('end', () => {
        let json = null;
        try { json = JSON.parse(Buffer.concat(chunks)); } catch { /* reported below */ }
        if (answer.statusCode >= 400 || !json) return reject(new Error(json?.error?.message || `The server answered ${answer.statusCode}.`));
        resolve((json.content || []).filter((b) => b.type === 'text').map((b) => b.text).join(''));
      });
      answer.on('error', reject);
    });
    request.on('error', reject);
    request.end(body);
  });
}

export const forgetCompactions = () => chats.clear();
