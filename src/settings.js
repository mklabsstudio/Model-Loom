// App settings: a JSON file in the user data folder. API keys are encrypted (macOS keychain, Windows DPAPI)
// (Electron safeStorage) and never written in plain text.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { app, safeStorage } from 'electron';
import { LONG_CONTEXT } from './long-context.js';

const DEFAULTS = {
  // The AIs to choose from: { id, name, baseUrl, apiKey, model, instructions }. baseUrl, apiKey and model below
  // mirror the active one, so code that starts a session reads them as before.
  providers: [],
  activeProvider: '',
  // Multi AI: { id, name, members: [{ provider, roles: [role ids], custom, rules: [rule files] }] }, see multi.js. A chat picks one as
  // provider "multi:<id>".
  multis: [],
  baseUrl: '',            // empty: the SDK's own default (Anthropic)
  apiKey: '',
  model: '',              // empty: the model the settings or the server choose
  envText: '',            // KEY=VALUE lines, applied last so they win over the fields above (not over an AI's model)
  permissionMode: 'default',
  lastFolder: '',
  recentFolders: [],
  folderAdded: {},                     // folder -> when it was first added (orders the chat list)
  environments: {},                    // folder -> { name, envText } or { name, preset }: the Environment card's name and variables
  envPresets: [],                      // [{ id, name, envText }]: variables saved once, picked in any folder's Environment
  always: { skills: [], rules: [] },   // ids whose text goes into every session's system prompt
  pinned: [],                          // session ids pinned to the top of the chat list
  useLastModel: false,                // new chats start with the AI used last (renderer keeps it), not the Default one
  hourlyLimits: true,                  // the chat's ring shows an AI's shortest limit (5-hour) instead of its fullest
  pinnedFolders: [],                   // folders pinned under Recent in the chat list
  unread: [],                          // saved chats marked unread
  thinking: 'high',                    // default thinking level: low, medium, high, extra
  isolateConfig: false,                // true: sessions use Model Loom's own Claude config folder
  theme: 'system',                     // system, claude-dark, claude-light, code-light, midnight (Settings → Appearance)
  language: 'en',                      // interface language: en or a file in src/renderer/locales
  autoCloseMin: 10,                    // an open chat not on screen and doing nothing is closed after this many minutes (0: never)
  apiTimeoutMin: 10,                   // how long a chat waits for the model server's answer to one request (API_TIMEOUT_MS)
  maxThinkingTokens: 31999,            // the most one reply may spend thinking, at any level (MODEL_LOOM_MAX_THINKING)
  contextGuard: true,                  // pause a turn that reads a lot without edits, compacts twice or thinks too long
  readStopChars: 120000,               // tool output without a file edit before that pause, characters
  thinkingStopChars: 64000,            // thinking in one reply before the AI asks to lift the limit, characters
  claudeCodeChats: 'bottom',           // the Claude Code section of the chat list: 'top' (above your chats) or 'bottom'
  leanTools: true,                     // role-specific built-ins; optional MCP tools load on demand
  trimColdHistory: true,              // a Claude chat resumed on another model or after 1 h goes with its older steps trimmed
  viewHistoricalImages: true,          // allow the model to open images from the original chat on demand
  keepAwake: true,                     // the computer does not go to sleep while a chat is working (lid closed still sleeps)
  keepAwakeOnBattery: false,           // ...also on battery power
  autoArchiveDays: 0,                  // a chat with no activity for this many days goes to Archived (0: never)
  economy: false,                      // answers carry only the key facts, in every chat and team (economy.js)
  summaryNextSteps: true,              // a finished task ends with a short summary and suggested next steps (new chats)
  notifications: { enabled: true, action: true, done: true, limit: true, reset: true, error: true, when: 'away', sound: true },   // Settings → Notifications
  iosSimulator: false,                 // macOS: chats may build, run and check iOS apps in the iOS Simulator (new chats)
  externalContext: [],                // explicitly selected external skills/agents (source paths), for when claudeDefaults is off
  newSkillsInClaude: false,           // true: Settings → Skills creates new skills in Claude Code's ~/.claude/skills, shared with Claude Code
  claudeDefaults: true,               // true: Claude Code's own plugins and skills load as in Claude Code, next to Model Loom's
};

const file = () => path.join(app.getPath('userData'), 'settings.json');

function decrypt(encrypted) {
  if (!encrypted || !safeStorage.isEncryptionAvailable()) return '';
  try {
    return safeStorage.decryptString(Buffer.from(encrypted, 'base64'));
  } catch {
    return '';
  }
}

function encrypt(key) {
  if (!safeStorage.isEncryptionAvailable()) throw new Error(`The system's secure storage (${process.platform === 'win32' ? 'Windows DPAPI' : 'the macOS keychain'}) is not available, so the API key cannot be stored safely.`);
  return safeStorage.encryptString(key).toString('base64');
}

// A name for an AI saved before there was a list: the server's address, or Anthropic.
function defaultName({ baseUrl, model }) {
  if (!baseUrl) return model || 'Anthropic';
  try {
    return new URL(baseUrl).host;
  } catch {
    return baseUrl;
  }
}

export const MULTI_PREFIX = 'multi:';

export function multiById(settings, id) {
  if (!id?.startsWith(MULTI_PREFIX)) return null;
  return (settings.multis || []).find((m) => m.id === id.slice(MULTI_PREFIX.length)) || null;
}

// The AI whose server runs a chat: for a Multi AI, its lead (the member with Leader, else Planner, else the first).
export function chatProviderId(settings, id) {
  const multi = multiById(settings, id);
  if (!multi) return id;
  return (multi.members.find((m) => m.roles.includes('leader')) || multi.members.find((m) => m.roles.includes('planning')) || multi.members[0]).provider;
}

// The default may be a Multi AI ("multi:<id>"): then its lead stands for it where one AI is needed.
export function providerById(settings, id) {
  return settings.providers.find((p) => p.id === id) || settings.providers.find((p) => p.id === chatProviderId(settings, settings.activeProvider)) || settings.providers[0] || null;
}

// The AI a chat can run with when the default is gone: one not limited to Multi AI, else the first.
export const firstChatProvider = (settings) => (settings.providers.find((p) => !p.multiOnly) || settings.providers[0])?.id || '';

// Whether a default (or a chat's AI) still exists: an AI, or a Multi AI.
export const knownProvider = (settings, id) => settings.providers.some((p) => p.id === id) || !!multiById(settings, id);

// The settings with baseUrl, apiKey and model taken from one AI (by default the active one).
export function withProvider(settings, id) {
  const provider = providerById(settings, id);
  if (!provider) return settings;
  return { ...settings, baseUrl: provider.baseUrl || '', apiKey: provider.apiKey || '', model: provider.model || '' };
}

export function loadSettings() {
  let stored = {};
  try {
    stored = JSON.parse(fs.readFileSync(file(), 'utf8'));
  } catch {
    // first start, or an unreadable file: defaults
  }
  const settings = { ...DEFAULTS, ...stored };
  delete settings.apiKeyEncrypted;
  settings.providers = (stored.providers || []).map(({ apiKeyEncrypted, ...p }) => ({ ...p, apiKey: decrypt(apiKeyEncrypted) }));
  // Settings from before the list: the one server becomes the first AI. With nothing set up the list stays empty
  // (Settings → AI is empty, and the chat box offers Set AI) rather than holding an AI that cannot answer.
  const legacy = { baseUrl: stored.baseUrl || '', apiKey: decrypt(stored.apiKeyEncrypted), model: stored.model || '' };
  const migrate = !settings.providers.length && (legacy.baseUrl || legacy.apiKey || legacy.model);
  if (migrate) settings.providers = [{ id: crypto.randomUUID(), name: defaultName(legacy), ...legacy }];
  settings.multis = renamedRoles(settings.multis);
  if (!knownProvider(settings, settings.activeProvider)) settings.activeProvider = firstChatProvider(settings);
  // Written once in the new form, so the AI's id stays the same from start to start.
  if (migrate) {
    try {
      return saveSettings(settings);
    } catch {
      // no keychain: keep it in memory; the next save tries again
    }
  }
  return withProvider(settings);
}

// Roles saved under an earlier id: the Solution panel became Weave.
const RENAMED_ROLES = { panel: 'weave' };
export function renamedRoles(multis) {
  return (multis || []).map((multi) => ({ ...multi, members: multi.members.map((m) => ({ ...m, roles: (m.roles || []).map((id) => RENAMED_ROLES[id] || id) })) }));
}

export function saveSettings(next) {
  const settings = withProvider({ ...DEFAULTS, ...next });
  // baseUrl, apiKey and model live in the providers; the top-level copies are not stored.
  const { apiKey, baseUrl, model, providers, ...rest } = settings;
  const stored = {
    ...rest,
    providers: providers.map(({ apiKey: key, ...p }) => (key ? { ...p, apiKeyEncrypted: encrypt(key) } : p)),
  };
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  fs.writeFileSync(file(), JSON.stringify(stored, null, 2), { mode: 0o600 });
  return settings;
}

// Adds or changes one AI; an empty id adds a new one. Returns the settings to save.
// Token limits of an AI, all optional: none is "No limit". maxOutput caps each reply, contextWindow the tokens the
// model sees at once (Claude Code compacts the chat to stay inside), chatBudget what one chat may spend in all
// (input + output of every request; Model Loom stops the chat there), requestsPerMinute how many model requests
// go to the server in a minute (Model Loom holds the rest back, pace.js). maxThinking overrides Settings → General →
// Max thinking for this AI (at least 1024 tokens, the API's smallest thinking budget).
// usageLimit: the tokens all chats with this AI may spend per usagePer usageUnit (hours, days or months), like a
// plan's session or weekly limit; Model Loom counts them in windows that start with the first request (main.js).
const LIMIT_NAMES = ['maxOutput', 'contextWindow', 'chatBudget', 'requestsPerMinute', 'requestsPerDay', 'usageLimit', 'maxThinking'];
export const USAGE_UNITS = ['hours', 'days', 'months'];
const tokenCount = (value) => Math.round(Number(String(value ?? '').replace(/[\s_,]/g, '').replace(/k$/i, '000').replace(/m$/i, '000000')));
export function cleanLimits(limits) {
  if (!limits || typeof limits !== 'object') return null;
  const clean = {};
  for (const name of LIMIT_NAMES) {
    const value = tokenCount(limits[name]);
    if (Number.isFinite(value) && value > 0) clean[name] = value;
  }
  if (clean.maxThinking < 1024) delete clean.maxThinking;
  // compactPercent: the share of the context window at which a GPT (codex) chat compacts; 1-100, anything else dropped.
  const compactPercent = Math.round(Number(limits.compactPercent));
  if (Number.isFinite(compactPercent) && compactPercent >= 1 && compactPercent <= 100) clean.compactPercent = compactPercent;
  // fromApi: the provider's own limits for the key are read and shown (main.js usage:reported, usage:check).
  if (limits.fromApi) clean.fromApi = true;
  if (clean.usageLimit) {
    const per = Math.round(Number(limits.usagePer));
    clean.usagePer = Number.isFinite(per) && per > 0 ? per : 1;
    clean.usageUnit = USAGE_UNITS.includes(limits.usageUnit) ? limits.usageUnit : 'days';
  }
  return Object.keys(clean).length ? clean : null;
}

// Claude Code's own settings for them.
export function limitEnv(limits) {
  const env = {};
  if (limits?.maxOutput) env.CLAUDE_CODE_MAX_OUTPUT_TOKENS = String(limits.maxOutput);
  if (limits?.maxThinking) env.MODEL_LOOM_MAX_THINKING = String(limits.maxThinking);
  if (limits?.contextWindow) {
    env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = String(limits.contextWindow);
    env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = String(limits.contextWindow);
  }
  return env;
}

// For the system prompt: the model plans its work to fit (the "Token limits" rule).
export function limitsPrompt(limits) {
  if (!limits) return '';
  const k = (n) => (n >= 1000 ? `${Math.round(n / 100) / 10}k`.replace('.0k', 'k') : String(n));
  const lines = ['# Token limits of this AI', 'Work within these limits; they are set by the user and Model Loom enforces them.'];
  if (limits.maxOutput) lines.push(`- Each reply (thinking, text and tool calls together) is cut at ${k(limits.maxOutput)} tokens. Keep answers and file writes short enough: write a long file in several smaller Edit/Write calls, and do not restate what the user already sees.`);
  if (limits.contextWindow) lines.push(`- You see at most ${k(limits.contextWindow)} tokens at once; the chat is compacted beyond that. Read only the parts of files you need (Read with offset and limit, Grep before Read), keep tool output small (head, tail, --quiet), and keep each request well inside the window.`);
  if (limits.requestsPerMinute) {
    const n = limits.requestsPerMinute;
    lines.push(
      `- Requests: at most ${n} a minute. Every step is one request: each reply of yours, and each round of tool calls (several tool calls sent together in one message are one round). Requests beyond ${n} a minute are held back, so a task that needs more simply waits and runs slower.`,
      `  Before you start, plan the whole task to fit into ${n} requests: list the steps, count the rounds of tool calls, and change the plan until the count is ${n} or less. Then work by that plan:`,
      '  - send all calls that do not depend on each other in one message (read every file you need at once; write or edit several files in one round);',
      `  - write a file whole in one Write rather than many small edits${limits.maxOutput ? ' (a file larger than one reply allows goes in as few parts as fit)' : ''}; look things up with one Grep or Glob instead of reading files one by one;`,
      '  - do not check after every small change: run the checks once, at the end;',
      `  - if the task cannot fit into ${n} requests, say so at the start with your estimate, do the most important part first, and keep each further minute to ${n} requests.`,
    );
  }
  if (limits.requestsPerDay) lines.push(`- At most ${limits.requestsPerDay} requests a day (UTC) go to this AI's server, from all its chats; past that Model Loom stops them until midnight UTC. Each step is a request: batch independent tool calls into one message and avoid checking after every small change.`);
  if (limits.chatBudget) lines.push(`- This whole chat may spend ${k(limits.chatBudget)} tokens (every request's input and output). Every request re-sends the conversation, so prefer few, targeted steps; when the task cannot fit, do the most important part and say what is left.`);
  if (limits.usageLimit) lines.push(`- All chats with this AI together may spend ${k(limits.usageLimit)} tokens every ${limits.usagePer} ${limits.usagePer === 1 ? limits.usageUnit.replace(/s$/, '') : limits.usageUnit}; past that Model Loom stops them until the period resets. Spend tokens on the task itself, not on rereading or restating.`);
  return lines.join('\n');
}

const codexKey = (model, contextWindow) => contextWindow === LONG_CONTEXT.window ? LONG_CONTEXT.value : model;
export const codexChoice = (p) => codexKey(p.model, p.contextWindow);

export function upsertProvider(settings, { id, name, baseUrl, apiKey, model, instructions, format, limits, multiOnly, dropOldThinking, contextWindow }) {
  // The Settings editor does not send the window: an AI keeps the one it was added with while its model stays the same.
  const before = id ? settings.providers.find((p) => p.id === id) : null;
  if (contextWindow === undefined && before?.model === (model || '').trim()) contextWindow = before.contextWindow;
  const entry = {
    id: id || crypto.randomUUID(),
    name: (name || '').trim(),
    baseUrl: (baseUrl || '').trim(),
    apiKey: (apiKey || '').trim(),
    model: (model || '').trim(),
    instructions: (instructions || '').trim(),   // added to the system prompt of this AI's chats only
    // Server API, or 'codex' for the independent ChatGPT-account engine.
    format: ['openai', 'codex'].includes(format) ? format : 'anthropic',
    limits: cleanLimits(limits),
    // An image, video or audio model: it works only as a Multi AI member, not as a chat's own AI.
    multiOnly: !!multiOnly,
    // A local server's requests carry only the latest step's reasoning (relay.js OLD_THINKING_HEADER).
    dropOldThinking: !!dropOldThinking && format !== 'openai' && format !== 'codex',
    contextWindow: format === 'codex' && (model || '').trim() === LONG_CONTEXT.model && contextWindow === LONG_CONTEXT.window ? contextWindow : 0,
  };
  if (!entry.limits) delete entry.limits;
  if (!entry.multiOnly) delete entry.multiOnly;
  if (!entry.dropOldThinking) delete entry.dropOldThinking;
  if (!entry.contextWindow) delete entry.contextWindow;
  // An endpoint pasted as the address (https://openrouter.ai/api/v1/audio/speech) is kept as the API under it.
  entry.baseUrl = entry.baseUrl.replace(/\/+$/, '').replace(/\/(audio\/(speech|transcriptions|translations)|videos|images\/(generations|edits)|chat\/completions|completions|embeddings|responses|models|messages)$/, '');
  if (!entry.name) throw new Error('Give the AI a name.');
  if (entry.format === 'codex') {
    if (!entry.model) throw new Error('Choose a model from the Codex account.');
    if (entry.baseUrl || entry.apiKey) throw new Error('Codex uses the ChatGPT account, without a server address or API key.');
  }
  if (entry.format === 'openai' && !entry.baseUrl) throw new Error('An OpenAI-compatible AI needs its address (e.g. https://api.openai.com/v1).');
  if (entry.format === 'openai' && !entry.model) throw new Error('An OpenAI-compatible AI needs the model\'s name (e.g. gpt-5).');
  // An address saved as the model went to the server as the model's name (and, with no address, to Anthropic).
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(entry.model)) {
    throw new Error('Model is the model\'s name (e.g. qwen3.8-flash-next-coder-iq1_m); the server address goes in Address (Base URL).');
  }
  if (entry.baseUrl) {
    try {
      if (!/^https?:$/.test(new URL(entry.baseUrl).protocol)) throw new Error();
    } catch {
      throw new Error('The address must start with http:// or https://');
    }
  }
  const exists = settings.providers.some((p) => p.id === entry.id);
  const providers = exists ? settings.providers.map((p) => (p.id === entry.id ? entry : p)) : [...settings.providers, entry];
  // The first AI added to an empty list becomes the default; a Multi AI only one cannot be the default.
  let activeProvider = settings.activeProvider || (entry.multiOnly ? '' : entry.id);
  if (entry.multiOnly && activeProvider === entry.id) activeProvider = firstChatProvider({ ...settings, providers });
  return { settings: { ...settings, providers, activeProvider }, id: entry.id };
}

// A list (AIs or Multi AIs) in the order the user dragged it to in Settings: the given ids first, anything the
// order does not name (added meanwhile) after them as it was.
export function reorder(items, ids) {
  const rank = new Map((Array.isArray(ids) ? ids : []).map((id, index) => [id, index]));
  const known = (item) => rank.has(item.id);
  return [...items.filter(known).sort((a, b) => rank.get(a.id) - rank.get(b.id)), ...items.filter((item) => !known(item))];
}

// Add a whole picker selection in one settings write; model identity includes its engine.
// An AI added from Claude Code's list as an alias ('opus') is named after the version the alias meant then ("Claude Opus
// 5.5"). When the alias moves to a newer version, that name follows it. A name the user wrote, a fixed version and an AI
// with its own server stay as they are. Returns the same settings object when nothing changes.
const VERSIONED_CLAUDE = /^Claude ([A-Z][a-z]+) \d+(?:\.\d+)*$/;
export const followsClaudeAlias = (p) => !p.baseUrl && !['openai', 'codex'].includes(p.format) && !!p.model && p.model !== 'default'
  && !p.model.startsWith('claude-') && VERSIONED_CLAUDE.test(p.name);
// 'claude-opus-5-6' (also with a date or a [1m] mark) → 'Opus 5.6'; '' for anything else.
export function claudeVersionName(id) {
  const [, family, version] = /^claude-([a-z]+)-(\d{1,2}(?:-\d{1,2})*)(?:-\d{8})?(?:\[\w+\])?$/.exec(id || '') || [];
  return family ? `${family[0].toUpperCase()}${family.slice(1)} ${version.replaceAll('-', '.')}` : '';
}
export function renameClaudeAliases(settings, models) {
  let changed = false;
  const providers = settings.providers.map((p) => {
    if (!followsClaudeAlias(p)) return p;
    const model = models.find((m) => m.value === p.model);
    const name = model ? `Claude ${model.name}` : '';
    if (name === p.name || VERSIONED_CLAUDE.exec(name)?.[1] !== VERSIONED_CLAUDE.exec(p.name)[1]) return p;
    changed = true;
    return { ...p, name };
  });
  return changed ? { ...settings, providers } : settings;
}

export function addCodexModels(settings, catalog, selected) {
  if (!Array.isArray(selected) || !selected.length || selected.length > 500 || selected.some(value => typeof value !== 'string')) {
    throw new Error('Tick the models to add');
  }
  const choices = new Map(catalog.map(model => [model.value, model]));
  if (selected.some(value => !choices.has(value))) throw new Error('The Codex model list changed. Open Add models again.');
  const taken = new Set(settings.providers.filter(p => p.format === 'codex').map(codexChoice));
  let next = settings;
  const added = [];
  for (const value of new Set(selected)) {
    if (taken.has(value)) continue;
    const model = choices.get(value);
    // GPT models compact at 80% of their window unless the user sets another compactPercent.
    const long = value === LONG_CONTEXT.value;
    const result = upsertProvider(next, { name: model.name || value, model: long ? LONG_CONTEXT.model : value, format: 'codex', limits: { compactPercent: 80 },
      ...(long ? { contextWindow: LONG_CONTEXT.window } : {}) });
    next = result.settings;
    added.push(result.id);
  }
  return { settings: next, added };
}

// Adds or changes one Multi AI; an empty id adds a new one. Returns the settings to save.
export function upsertMulti(settings, { id, name, members, notes }) {
  const entry = {
    id: id || crypto.randomUUID(),
    name: (name || '').trim(),
    members: (members || [])
      .filter((m) => settings.providers.some((p) => p.id === m.provider))
      .map((m) => ({
        provider: m.provider,
        roles: [...new Set(m.roles || [])],
        custom: (m.custom || '').trim(),
        rules: [...new Set((m.rules || []).filter((id) => /^[A-Za-z0-9._-]+\.md$/.test(id)))],   // Rules-library files for this AI only
        thinking: ['low', 'medium', 'high', 'extra'].includes(m.thinking) ? m.thinking : '',   // '' follows the chat's thinking
        // Code planner as an advisor: no plan up front, short answers when the coder asks; it only reads files.
        ...(m.planMode === 'advisor' && (m.roles || []).includes('code-planning') ? { planMode: 'advisor' } : {}),
      })),
    // The user's own description of the team, shown in the app only; the AIs do not get it.
    ...(notes?.trim() ? { notes: notes.trim() } : {}),
  };
  if (!entry.name) throw new Error('Give the Multi AI a name.');
  if (entry.members.length < 2) throw new Error('Choose at least two AIs.');
  const empty = entry.members.find((m) => !m.roles.length && !m.custom && !m.rules.length);
  if (empty) throw new Error(`Give ${settings.providers.find((p) => p.id === empty.provider).name} a role or custom rules.`);
  if (entry.members.filter((m) => m.roles.includes('planning')).length > 1) throw new Error('Only one AI can be the Planner: it leads the chat.');
  if (entry.members.filter((m) => m.roles.includes('leader')).length > 1) throw new Error('Only one AI can be the Leader: it leads the chat.');
  if (entry.members.some((m) => m.roles.includes('leader')) && entry.members.some((m) => m.roles.includes('planning'))) throw new Error('Leader and Planner both lead the chat: choose one of them.');
  if (entry.members.filter((m) => m.roles.includes('code-planning')).length > 1) throw new Error('Only one AI can be the Code planner.');
  if (entry.members.filter((m) => m.roles.includes('model3d-planning')).length > 1) throw new Error('Only one AI can be the 3D model planner.');
  if (entry.members.filter((m) => m.roles.includes('visual-checks')).length > 1) throw new Error('Only one AI can be the Visual checker.');
  // Weave and Split are the team's modes (Loom), one of them at a time: every AI holds it, and the Leader leads the chat.
  const modes = [['weave', 'Weave'], ['split', 'Split']].filter(([mode]) => entry.members.some((m) => m.roles.includes(mode)));
  if (modes.length > 1) throw new Error('Weave and Split are two modes of the team: choose one of them.');
  for (const [mode, label] of modes) {
    const missing = entry.members.find((m) => !m.roles.includes(mode));
    if (missing) throw new Error(`${label} is the whole team's mode: give ${label} to ${settings.providers.find((p) => p.id === missing.provider).name} too.`);
    if (!entry.members.some((m) => m.roles.includes('leader'))) throw new Error(`${label} needs a Leader: give Leader to one of the AIs.`);
  }
  const multis = settings.multis || [];
  const exists = multis.some((m) => m.id === entry.id);
  return { settings: { ...settings, multis: exists ? multis.map((m) => (m.id === entry.id ? entry : m)) : [...multis, entry] }, id: entry.id };
}

// After an AI is deleted: it leaves every Multi AI, and one left with fewer than two members goes.
export function pruneMultis(multis, providers) {
  return (multis || [])
    .map((m) => ({ ...m, members: m.members.filter((member) => providers.some((p) => p.id === member.provider)) }))
    .filter((m) => m.members.length >= 2);
}

// "KEY=VALUE" per line; blank lines and lines starting with # are skipped. Returns the variables and
// the lines that could not be read, so the settings window can point at them.
export function parseEnvText(text) {
  const vars = {};
  const invalid = [];
  for (const [index, raw] of (text || '').split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) {
      invalid.push(index + 1);
      continue;
    }
    vars[match[1]] = match[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  return { vars, invalid };
}

// The variables that name the model Claude Code asks for (main loop, background calls, subagents).
const MODEL_VARS = [
  'ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL', 'CLAUDE_CODE_SUBAGENT_MODEL',
];

// The environment the Claude Code process gets. A base URL means a gateway or a local server, which
// takes the key as a bearer token; without one the key is an Anthropic API key. The environment lines
// win over the fields, except that an AI with a model of its own keeps it: model names in the lines are
// shared by every AI, and would send a chat on the Coder server to the main server's model.
export const MAX_THINKING_DEFAULT = 31999;
// An AI's own Max thinking (Settings → AI → Limits) wins over the general one.
export const thinkingCapOf = (settings, ai) => ai?.limits?.maxThinking || maxThinkingOf(settings);
// Settings → General → Context safeguard, for SessionGrowthGuard.configure().
export const growthLimitsOf = (settings) => ({
  enabled: settings?.contextGuard !== false,
  readStopChars: Number(settings?.readStopChars) >= 10000 ? Math.round(Number(settings.readStopChars)) : 120000,
  thinkingStopChars: Number(settings?.thinkingStopChars) >= 4000 ? Math.round(Number(settings.thinkingStopChars)) : 64000,
});
export const maxThinkingOf = (settings) => (Number(settings?.maxThinkingTokens) >= 1024 ? Math.round(Number(settings.maxThinkingTokens)) : MAX_THINKING_DEFAULT);
export function buildEnv(settings) {
  const env = { ...process.env };
  if (settings.baseUrl) {
    env.ANTHROPIC_BASE_URL = settings.baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '');
    if (settings.apiKey) env.ANTHROPIC_AUTH_TOKEN = settings.apiKey;
    delete env.ANTHROPIC_API_KEY;
  } else if (settings.apiKey) {
    env.ANTHROPIC_API_KEY = settings.apiKey;
  }
  const { vars } = parseEnvText(settings.envText);
  Object.assign(env, vars);
  // Settings → General → API timeout, 10 minutes as in Claude Code unless changed there. It wins over an
  // API_TIMEOUT_MS among the environment variables (set before the field existed), which Save removes.
  env.API_TIMEOUT_MS = String(Math.round((Number(settings.apiTimeoutMin) > 0 ? Number(settings.apiTimeoutMin) : 10) * 60_000));
  // Settings → General → Max thinking, 31,999 tokens as in Claude Code unless changed there. It travels as Model Loom's
  // own variable: Claude Code's MAX_THINKING_TOKENS replaces the budget of every thinking level (Low would think as
  // much as Extra), so it is dropped, and each level's budget is capped where it is set (sessions.js thinkingOf).
  env.MODEL_LOOM_MAX_THINKING = String(maxThinkingOf(settings));
  delete env.MAX_THINKING_TOKENS;
  if (settings.model) for (const name of MODEL_VARS) if (name in vars) env[name] = settings.model;
  return env;
}
