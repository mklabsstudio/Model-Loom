import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { activeChain, compressFile, readChat, TOO_LONG } from './compress.js';
import { historyTokens } from './transcript.js';
import { sizeOf, trimSavedMessage } from './trim-history.js';

const PASSES = 3;

// A turn the model could not take because the chat outgrew its window (Claude Code: terminal_reason prompt_too_long;
// a local server words it its own way).
export const isContextOverflow = (result) => result?.type === 'result' && !!result.is_error
  && (result.terminal_reason === 'prompt_too_long' || TOO_LONG.test(String(result.result || '')));

// All automatic/switch size decisions use the same compressor as the manual action.
// The caller supplies a disposable fork: failures must never alter the original chat.
// A pass that still leaves too much (a long summary, a big kept tail) is followed by another over its result: the
// summary and the older kept turns are summarized again, and each pass leaves less.
// trimmed: the AI is sent the chat with its older steps trimmed (trim-history.js), and is measured that way.
// compressorWindow: the summarizing AI's window when it differs from what the history may take (targetWindow).
export async function fitChat(file, { targetWindow, compressorWindow = targetWindow, force = false, trimmed = false, ...options }) {
  if (!(targetWindow > 0)) throw new Error('The target context window is unknown. Set Context, tokens in AI settings.');
  const chain = activeChain(readChat(file));
  if (!chain.length) throw new Error('The chat has no messages to transfer.');
  if (!force && historyTokens(chain, { trimmed, window: compressorWindow }) <= targetWindow * 0.65) return { compressed: false };
  let result;
  for (let pass = 1; pass <= PASSES; pass++) {
    result = await compressFile(file, { ...options, targetWindow, compressorWindow });
    if (historyTokens(activeChain(readChat(file)), { trimmed, window: compressorWindow }) <= targetWindow * 0.65) return { compressed: true, passes: pass, ...result };
  }
  throw new Error('The compressed history still exceeds the safe context budget. The original chat is unchanged.');
}

// Stage compaction so failed, cancelled, or oversized summaries never enter the live transcript.
export async function fitChatInPlace(file, { trimCold = false, ...options }) {
  const original = fs.readFileSync(file);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-compact-'));
  const staged = path.join(dir, 'chat.jsonl');
  try {
    fs.writeFileSync(staged, original, { mode: 0o600 });
    if (trimCold) {
      const trim = trimChatFile(staged);
      if (!trim.changed) return { compressed: false };
      fs.writeFileSync(staged, original);
      // When the existing history already fits, use its size to give the verbatim tail a smaller budget.
      const size = historyTokens(activeChain(readChat(staged)));
      options.targetWindow = Math.min(options.targetWindow, size);
      options.force = true;
    }
    const result = await fitChat(staged, { ...options, transcript: file, inPlace: true });
    if (!result.compressed) return result;
    const suffix = fs.readFileSync(staged).subarray(original.length);
    options.signal?.throwIfAborted();
    if (!fs.readFileSync(file).equals(original)) throw new Error('The chat changed during compression. Send the message again.');
    fs.appendFileSync(file, suffix);
    return result;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// What Claude Code writes in a chat it compacted itself: inside a turn, or by a /compact Model Loom ran after one
// (AgentSession.compactInBackground). The user's own /compact runs Model Loom's compressor and leaves no such line.
const COMPACT_COMMAND = '<command-name>/compact</command-name>';
const COMPACT_LINE = /^<command-name>\/compact<\/command-name>|^<local-command-std(?:out|err)>Compact/;
export const COMPACTED_IN_PLACE = ['"modelLoomInPlace"', '"trigger":"auto"', COMPACT_COMMAND];

const compactedByClaude = (entries) => entries.some((entry) => entry.compactMetadata?.trigger === 'auto'
  || (entry.type === 'user' && typeof entry.message?.content === 'string' && entry.message.content.startsWith(COMPACT_COMMAND)));

// The SDK returns only the resumed chain. Follow the original parent links for the display history. A compaction by
// Claude Code leaves no trace in it: the summary and the /compact lines are for the model.
export function restoreCompactedHistory(entries, messages) {
  const byClaude = compactedByClaude(entries);
  if (!byClaude && !entries.some(entry => entry.compactMetadata?.modelLoomInPlace)) return messages;
  const boundary = activeChain(entries)[0];
  if (boundary?.subtype !== 'compact_boundary') return messages;
  const byId = new Map(entries.map(entry => [entry.uuid, entry]));
  const visible = new Set(messages.map(message => message.uuid));
  const seen = new Set();
  const archive = [];
  let id = boundary.logicalParentUuid;
  while (id && !seen.has(id)) {
    seen.add(id);
    const entry = byId.get(id);
    if (!entry) break;
    if (!visible.has(id) && !entry.isCompactSummary && !entry.isMeta && !entry.isSidechain
        && (entry.type === 'user' || entry.type === 'assistant') && entry.message) {
      archive.push({ type: entry.type, uuid: id, session_id: entry.sessionId, message: entry.message });
    }
    id = entry.parentUuid || entry.logicalParentUuid;
  }
  const history = [...archive.reverse(), ...messages];
  if (!byClaude) return history;
  const hidden = new Set(entries.filter(entry => entry.isCompactSummary).map(entry => entry.uuid));
  return history.filter(message => !hidden.has(message.uuid)
    && !(typeof message.message?.content === 'string' && COMPACT_LINE.test(message.message.content)));
}

// Settings → General → Trim old steps when the cache is cold. A chat that resumes when the model's prompt cache is
// gone anyway (another model, or long after its last message) is read again in full at the full price; at that point
// trimming costs no cache. In a disposable fork: the older steps (all but the latest KEEP_WHOLE) lose long outputs,
// written file texts and pictures (trim-history.js trimMessage), and every step loses its reasoning (trimSavedMessage).
// An entry left empty is taken out of the chain, its children hung under its parent. Measured on this project's 12
// largest chats: 35-44% fewer tokens for the first request. Not for a chat that stopped inside a tool call (its next
// request continues that step, which needs its reasoning).
export const KEEP_WHOLE = 8;
export const COLD_AFTER_MS = 60 * 60 * 1000;   // Claude's longest prompt cache lifetime: 1 hour

// Whether a chat's prompt cache is surely gone: it moves to another model (modelSwitch, unless the chat already ran
// on that exact model), or its last message is older than the longest cache lifetime.
export function coldHistory(chain, { modelSwitch = false, model = '', now = Date.now() } = {}) {
  const ran = chain.findLast((entry) => entry.type === 'assistant' && entry.message?.model)?.message.model;
  if (modelSwitch && !(model && ran && model === ran)) return true;
  const last = Math.max(0, ...chain.map((entry) => Date.parse(entry.timestamp) || 0));
  return last > 0 && now - last > COLD_AFTER_MS;
}

const stepOf = (entry) => entry.message?.id || entry.uuid;
const isToolResult = (entry) => entry?.type === 'user' && Array.isArray(entry.message?.content)
  && entry.message.content.some((block) => block?.type === 'tool_result');

// Trims the chat file in place (call it on a fork). Returns { changed, before, after } (sizes of the active chain's
// messages in characters, pictures counted at what the model pays for them).
export function trimChatFile(file, { keep = KEEP_WHOLE } = {}) {
  const entries = readChat(file);
  const chain = activeChain(entries);
  const measure = () => chain.reduce((sum, entry) => sum + (entry.message ? sizeOf(entry.message) : 0), 0);
  const before = measure();
  const steps = [];
  for (const entry of chain) if (entry.type === 'assistant' && steps.at(-1) !== stepOf(entry)) steps.push(stepOf(entry));
  if (steps.length <= keep || isToolResult(chain.at(-1))) return { changed: false, before, after: before };
  const firstKept = steps[steps.length - keep];
  const cut = chain.findIndex((entry) => entry.type === 'assistant' && stepOf(entry) === firstKept);
  const removed = new Map();   // uuid -> its parent, for an entry left empty
  chain.forEach((entry, i) => {
    if ((entry.type !== 'user' && entry.type !== 'assistant') || !entry.message) return;
    const message = trimSavedMessage(entry.message, { old: i < cut });
    if (message) entry.message = message;
    else removed.set(entry.uuid, entry.parentUuid ?? null);
  });
  const after = chain.reduce((sum, entry) => sum + (entry.message && !removed.has(entry.uuid) ? sizeOf(entry.message) : 0), 0);
  if (after >= before) return { changed: false, before, after: before };
  const resolve = (uuid) => {
    const seen = new Set();
    while (uuid && removed.has(uuid) && !seen.has(uuid)) { seen.add(uuid); uuid = removed.get(uuid); }
    return uuid ?? null;
  };
  const kept = entries.filter((entry) => !removed.has(entry.uuid));
  for (const entry of kept) {
    if (entry.parentUuid && removed.has(entry.parentUuid)) entry.parentUuid = resolve(entry.parentUuid);
    if (entry.logicalParentUuid && removed.has(entry.logicalParentUuid)) entry.logicalParentUuid = resolve(entry.logicalParentUuid);
    const preserved = entry.type === 'system' && entry.compactMetadata?.preservedMessages;
    if (preserved) {
      if (Array.isArray(preserved.uuids)) preserved.uuids = preserved.uuids.filter((id) => !removed.has(id));
      for (const field of ['anchorUuid', 'headUuid', 'tailUuid']) if (removed.has(preserved[field])) preserved[field] = resolve(preserved[field]);
    }
  }
  fs.writeFileSync(file, kept.map((entry) => JSON.stringify(entry)).join('\n') + '\n');
  return { changed: true, before, after };
}
