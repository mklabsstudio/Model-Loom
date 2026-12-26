// One Claude Agent SDK query per chat session, fed by a message queue. Messages sent while the agent
// works go into the same queue, and Claude Code folds them into the running turn at its next step.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { syncContextWindow } from './context.js';
import { CONTEXT_DISCIPLINE, TOOL_OUTPUT_CHARS, compactToolOutputHook, SessionGrowthGuard } from './context-budget.js';

// The SDK's own Claude Code binary for this platform: claude, claude.exe on Windows.
export const claudeBinaryName = process.platform === 'win32' ? 'claude.exe' : 'claude';

// In the packaged app the SDK would find its CLI binary inside app.asar, which cannot be executed;
// the build unpacks it to app.asar.unpacked (asarUnpack in package.json).
export const claudeExecutable = (() => {
  try {
    const file = createRequire(import.meta.url).resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/${claudeBinaryName}`);
    return /[\\/]app\.asar[\\/]/.test(file) ? file.replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2') : undefined;
  } catch {
    return undefined;
  }
})();

export class MessageQueue {
  #items = [];
  #waiting = null;
  #closed = false;

  push(item) {
    if (this.#waiting) {
      this.#waiting({ value: item, done: false });
      this.#waiting = null;
    } else {
      this.#items.push(item);
    }
  }

  close() {
    this.#closed = true;
    this.#waiting?.({ value: undefined, done: true });
    this.#waiting = null;
  }

  [Symbol.asyncIterator]() {
    return {
      next: () => {
        if (this.#items.length) return Promise.resolve({ value: this.#items.shift(), done: false });
        if (this.#closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => { this.#waiting = resolve; });
      },
    };
  }
}

// Thinking levels. Claude Code sends the effort with the request (output_config.effort); for a LAN
// server the relay adds the matching thinking budget (relay.js). The budget here is for models that
// still take a fixed budget.
export const THINKING = {
  low: { effort: 'low', budget: 2000 },
  medium: { effort: 'medium', budget: 6000 },
  high: { effort: 'high', budget: 12000 },
  extra: { effort: 'xhigh', budget: 24000 },
  // GPT-6.3 Astra through Codex only: Codex gives the model a 24-hour budget and its clock tool for the turn.
  persistent: { effort: 'persistent', budget: 24000 },
};
// Persistent reasoning exists only for GPT-6.3 Astra, and only Codex sends it; elsewhere the level acts as Extra.
export const persistentThinking = (format, model) => format === 'codex' && /^gpt-6\.3-astra\b/i.test(String(model || ''));
// A level's budget within Settings → General → Max thinking (maxThinking, tokens); no cap keeps the level's own.
export const thinkingOf = (level, maxThinking, persistent = false) => {
  const target = THINKING[level === 'persistent' && !persistent ? 'extra' : level];
  return target && maxThinking > 0 ? { ...target, budget: Math.min(target.budget, maxThinking) } : target;
};

// Weaker models wait for builds with `sleep 170; tail build.log` and a long timeout, and sit idle
// most of that time. A fixed foreground sleep is refused with what to do instead; a sleep inside a
// polling loop (until/while) or a background command is fine.
const LONGEST_SLEEP_SECONDS = 15;

function sleepSeconds(command) {
  let longest = 0;
  for (const match of command.matchAll(/(?:^|[;&|(\s])sleep\s+(\d+(?:\.\d+)?)([smh]?)\b/g)) {
    longest = Math.max(longest, Number(match[1]) * ({ m: 60, h: 3600 }[match[2]] || 1));
  }
  return longest;
}

async function guardBash(input) {
  const { command = '', run_in_background: background } = input.tool_input || {};
  if (background || /\b(until|while)\b/.test(command)) return {};
  const seconds = sleepSeconds(command);
  if (seconds <= LONGEST_SLEEP_SECONDS) return {};
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: `Blocked: a fixed sleep ${seconds}s mostly waits for nothing. To wait for a build or another command, `
        + 'start it with run_in_background: true (you are notified when it ends), or poll its condition and stop as soon as it holds: '
        + '`until grep -q "done\\|error" build.log; do sleep 5; done`. For a stream of events use the Monitor tool.',
    },
  };
}

// Some models write a tool call as text (Qwen's <tool_call><function=…> form) when the tool is not one
// they were given; the server leaves it as text and the turn ends as if the work were done. Instead of
// stopping, the model is told which tools exist and goes on.
// Claude Code keeps stop_hook_active set for the rest of a turn once a Stop hook has blocked, so it cannot
// tell a second slip from a loop: a model that slipped once would stop at its next slip. Count instead how
// many times in a row it was sent back without a real tool call in between, and let it stop after that.
const TEXT_CALLS_IN_A_ROW = 3;

// A real slip has the call's shape outside code: <tool_call> before <function=…> or a JSON object, or a bare
// <function=name>. A message that only names the tag (`<tool_call>` in backticks, a code block) is not one: a
// Claude answer about this very guard was sent back by it.
export function writesToolCallAsText(text = '') {
  const prose = text.replace(/```[\s\S]*?(?:```|$)/g, '').replace(/`[^`\n]*`/g, '');
  return /<tool_call>\s*(?:<function=|\{)|<function=[\w.-]+>/.test(prose);
}
const PROMISES_IN_A_ROW = 2;

// A turn that ends by announcing the next step ("переходжу до /dev-story:", "Now I'll run the tests.")
// without calling a tool: a weaker model often stops right there, and nothing happens. Read only the end
// of the message; a question to the user is a fine ending.
// "Тепер згенерую…", "Зараз я додам…", "Теперь сделаю…": now/next + a known first-person future verb. A
// generic "-ю/-у" ending also catches nouns ("далі шапку"); other wordings go to the judge (askJudge).
const SOON = '(?:тепер|зараз|далі|спочатку|потім|відтак|теперь|сейчас|сначала|потом)';
const VERBS = '(?:зроблю|створю|напишу|додам|оновлю|виправлю|перевірю|запущу|подивлюсь|подивлюся|прочитаю|згенерую|відредагую|намалюю|перейду|сделаю|создам|добавлю|проверю|запущу|сгенерирую|посмотрю)';
const ANNOUNCE = new RegExp([
  `${SOON},? (?:я )?${VERBS}`,
  'згенерую', 'відредагую', 'намалюю', 'сгенерирую', 'сгенерую', "i(?:'ll| will) (?:now )?(?:generate|create|draw|edit|build|write|add)",
  'переходжу', 'перейду', 'приступаю', 'продовжую', 'починаю', 'почну', 'запускаю', 'виконую',
  'зараз (?:зроблю|запущу|створю|напишу|перевірю|виправлю|додам|оновлю|подивлюсь|прочитаю)',
  'далі (?:зроблю|запущу|перевірю|йде)', 'наступн(?:ий|им) крок(?:ом)?[^.?!]*(?:буде|зроблю|запущу)',
  'перехожу', 'приступаю', 'продолжаю', 'начинаю', 'сейчас (?:сделаю|запущу|создам|напишу|проверю|исправлю)',
  'let me(?! know)', "now i(?:'ll| will| am going to)", "i(?:'ll| will) now", "next,? i(?:'ll| will)", "i'm going to",
  'proceeding (?:to|with)', 'moving on to', 'starting (?:on|with) ', 'continuing with', 'going to (?:run|create|write|implement)',
].join('|'), 'i');

export function announcesNextStep(text) {
  // Ending on a code block hands something to the user (such as a /command to type), not a promise.
  if (/```\s*$/.test(text.trim())) return false;
  const end = text.replace(/```[\s\S]*?```/g, '').trim().slice(-260);
  if (!end || /\?\s*$/.test(end)) return false;
  const lastSentence = end.split(/(?<=[.!])\s+/).pop();
  return /[:…]\s*$|\.\.\.\s*$/.test(end) || ANNOUNCE.test(lastSentence);
}

// A question with options written as text ("Which option? (a) … (b) …") instead of asked with AskUserQuestion,
// where the user just picks one. Subagents have no AskUserQuestion and write their questions as text; the lead
// then passes them on the same way. Read only the end of the message: a question, then two or more options.
const OPTION_LINE = /^\s*(?:\(?[a-z1-9]\)|[a-z1-9][.)]|[-*•])\s+\S/i;

export function choiceInText(text) {
  const end = text.replace(/```[\s\S]*?```/g, '').trim().slice(-1500);
  const lines = end.split(/\r?\n/);
  const question = lines.findLastIndex((line) => /\?\s*(?:\*\*)?\s*$/.test(line) && !OPTION_LINE.test(line));
  if (question < 0) return false;
  const options = (part) => part.filter((line) => OPTION_LINE.test(line)).length >= 2;
  // The options after the question, or right before a question that ends the message ("1. A  2. B  Which one?").
  const last = lines.findLastIndex((line) => line.trim());
  return options(lines.slice(question + 1)) || (question === last && options(lines.slice(Math.max(0, question - 8), question)));
}

// The open items of the agent's task list: TaskCreate/TaskUpdate keep each task as a file under
// <config>/tasks/<session id>/; TodoWrite's list is only in its last call, kept by the hook.
export function openTasks(configDir, sessionId, todos = []) {
  const open = [];
  if (sessionId && /^[\w-]+$/.test(sessionId)) {
    const dir = path.join(configDir || path.join(os.homedir(), '.claude'), 'tasks', sessionId);
    let files = [];
    try { files = fs.readdirSync(dir).filter((file) => file.endsWith('.json')); } catch { /* no task list */ }
    for (const file of files) {
      try {
        const task = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
        if (task.status === 'pending' || task.status === 'in_progress') open.push(`#${task.id} ${task.subject} (${task.status})`);
      } catch { /* half-written: skipped */ }
    }
  }
  for (const todo of todos) if (todo.status === 'pending' || todo.status === 'in_progress') open.push(`${todo.content} (${todo.status})`);
  return open;
}

// A second opinion on an ending the patterns above cannot read (any language, any wording): one short
// request to the chat's own server with just the user's request and the final message. Fails open: no
// answer, an error or anything but PENDING lets the turn end.
const JUDGE_SYSTEM = [
  'You check whether an AI coding assistant ended its turn too early.',
  'You get the user\'s request and the assistant\'s final message of the turn. The assistant can only act through tool calls, and its final message contained none.',
  'Answer PENDING if the final message says or implies the assistant is about to do more work it has not done yet: it announces a next step, says what it will do now, or lists actions it is going to take.',
  'Answer DONE if the message reports results, explains, answers, asks the user something, or says the work is finished or blocked.',
  'Reply with exactly one word: PENDING or DONE.',
].join('\n');

export async function askJudge({ baseUrl, token, model, request, final }) {
  if (!baseUrl || !model) return null;
  try {
    const response = await fetch(`${baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '')}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', ...(token ? { authorization: `Bearer ${token}`, 'x-api-key': token } : {}) },
      body: JSON.stringify({
        model,
        max_tokens: 1024,
        system: JUDGE_SYSTEM,
        messages: [{ role: 'user', content: `User's request:\n${(request || '(not available)').slice(0, 2000)}\n\nAssistant's final message:\n${final.slice(-1500)}\n\nPENDING or DONE?` }],
      }),
      signal: AbortSignal.timeout(45_000),
    });
    if (!response.ok) return null;
    const text = ((await response.json()).content || []).filter((b) => b.type === 'text').map((b) => b.text).join(' ');
    const verdicts = [...text.toUpperCase().matchAll(/\b(PENDING|DONE)\b/g)];
    return verdicts.length ? verdicts.at(-1)[1] : null;
  } catch {
    return null;
  }
}

export function guardStop(availableTools, { tasks = () => [], judge = async () => null, worked = () => false } = {}) {
  let inARow = 0;
  let promises = 0;
  let choices = 0;
  let unfinished = 0;
  const toolRan = async () => {
    inARow = 0;
    promises = 0;
    choices = 0;
    unfinished = 0;
    return {};
  };
  const stop = async (input) => {
    const text = input.last_assistant_message || '';
    if (!writesToolCallAsText(text)) {
      inARow = 0;
      // Once in a row: a model that writes the question as text again is let through.
      if (choices < 1 && availableTools().includes('AskUserQuestion') && choiceInText(text)) {
        choices += 1;
        return {
          decision: 'block',
          reason: 'Your last message asks the user to choose between options as plain text. Ask it with the AskUserQuestion tool instead, '
            + 'so the user picks an option: the same question, each option as a short label with a one-line description '
            + '(an option that needs the user to type something, such as a path, is covered by the "Other" answer). '
            + 'Do not repeat the question as text.',
        };
      }
      const asks = /\?\s*$/.test(text.replace(/```[\s\S]*?```/g, '').trim());
      // Open items on the task list: the work is not finished, whatever the message says.
      const open = asks ? [] : tasks(input.session_id);
      if (open.length && unfinished < PROMISES_IN_A_ROW) {
        unfinished += 1;
        return {
          decision: 'block',
          reason: `Your task list still has open items, and the turn would end here without a tool call:\n${open.slice(0, 12).map((t) => `- ${t}`).join('\n')}\n`
            + 'Continue with the next open item now. Mark items that are done or no longer needed (TaskUpdate / TodoWrite) before you finish. '
            + 'If you need the user to decide something first, ask with AskUserQuestion.',
        };
      }
      const promiseReason = 'Your last message announced a next step but called no tool, so nothing happened and the turn would end here. '
        + 'If that step is still right, do it now with a tool call (a skill: the Skill tool). '
        + 'If the step is a skill only the user can start (the Skill tool refuses it with disable-model-invocation), give the user the exact /command instead. '
        + 'If you need the user to decide first, end with a clear question instead.';
      if (promises < PROMISES_IN_A_ROW && announcesNextStep(text)) {
        promises += 1;
        return { decision: 'block', reason: promiseReason };
      }
      // Not caught by the patterns: ask the judge, only after real work in this turn and not for a question.
      if (promises < PROMISES_IN_A_ROW && !asks && text.trim() && worked() && (await judge(text)) === 'PENDING') {
        promises += 1;
        return { decision: 'block', reason: promiseReason };
      }
      promises = 0;
      return {};
    }
    if (inARow >= TEXT_CALLS_IN_A_ROW) return {};
    inARow += 1;
    const named = [...new Set([...text.matchAll(/<function=([\w.-]+)>/g)].map((m) => m[1]))];
    const tools = availableTools();
    const missing = named.filter((name) => !tools.includes(name));
    return {
      decision: 'block',
      reason: `Your last message wrote a tool call as text${named.length ? ` (${named.join(', ')})` : ''}, so nothing ran. `
        + (missing.length ? `${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not available here. ` : '')
        + 'Call tools only through the tool-calling mechanism, never as text. '
        + (tools.length ? `Available tools: ${tools.join(', ')}. ` : '')
        + 'Continue the task.',
    };
  };
  return { stop, toolRan };
}

// Goes after the rules in every chat's system prompt (see choiceInText).
// A model that calls the same tool with the same input gets the same answer, and a weaker one can go on doing it
// for the rest of the turn (a Read of a missing CLAUDE.md, 25 times in a row). The third identical call in a row is
// refused with what to do instead; when the model keeps repeating after that, the turn stops. Any other tool call
// in between starts the count again, so a test run again after an edit is not a repeat. Tools made for polling
// (their answer changes while the call stays the same) are never counted.
const SAME_CALLS_ALLOWED = 2;
const REFUSALS_BEFORE_STOP = 3;
const POLLING_TOOLS = new Set(['TaskOutput', 'BashOutput', 'TaskGet', 'TaskList', 'Monitor', 'mcp__multi__status', 'mcp__multi__wait', 'mcp__multi__split_join', 'mcp__task__checkpoint']);
const stable = (value) => (Array.isArray(value) ? `[${value.map(stable).join(',')}]`
  : value && typeof value === 'object' ? `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stable(value[k])}`).join(',')}}`
  : JSON.stringify(value));

// hint: one more sentence for the refusal, e.g. how a Multi AI lead hands a step to a member.
// onStop(text): the turn was stopped for repeating.
export function guardRepeats({ hint = '', onStop = () => {} } = {}) {
  let last = '';
  let count = 0;
  const check = (input) => {
    const name = input.tool_name;
    if (POLLING_TOOLS.has(name)) {
      last = '';
      count = 0;
      return {};
    }
    const key = `${name}\0${stable(input.tool_input ?? {})}`;
    count = key === last ? count + 1 : 1;
    last = key;
    if (count <= SAME_CALLS_ALLOWED) return {};
    if (count > SAME_CALLS_ALLOWED + REFUSALS_BEFORE_STOP) {
      const text = `Stopped: ${name} was called with the same input ${count} times in a row.`;
      onStop(text);
      return { continue: false, stopReason: text };
    }
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny',
      permissionDecisionReason: `You already called ${name} with exactly this input ${count - 1} times in a row; the result will not change. `
        + 'Do not call it again. Move to the next step of the task with a different tool call, using what the earlier results told you '
        + '(a file that does not exist does not exist: create it or skip it). If the step needs a tool you do not have, say so instead of repeating. '
        + (name === 'Bash' ? 'If you are waiting for something to change, run one command that waits until it does (e.g. until …; do sleep 2; done). ' : '')
        + hint } };
  };
  // A new user message: the previous turn's calls do not count.
  const reset = () => {
    last = '';
    count = 0;
  };
  return { check, reset };
}

const ASK_WITH_OPTIONS = '# Questions to the user\n'
  + 'When the user has to choose (between options, or yes/no before an action), ask with the AskUserQuestion tool, never as a list in your text. '
  + 'Set multiSelect by the question: true when several options can apply together (features to add, files to keep, checks to run), '
  + 'false when only one can be chosen (one approach, one variant, yes/no). '
  + 'A subagent or a Multi AI member cannot ask the user: when its result contains a question for the user, ask it yourself with AskUserQuestion. '
  + 'When the options are files you made (images, video or audio: "pick one of these 3"), put each file in its option\'s preview '
  + 'as a markdown image with its path relative to the project, e.g. ![](assets/img/cat-1.png) or ![](assets/audio/voice-1.mp3), '
  + 'so the user sees or hears what they pick: images and videos show as tiles, audio as a list of players. '
  + 'Offer 6 variants at most. With 5 or 6 (a question takes 4 options), give the first 3 an option each and put the other images together '
  + 'in the preview of a 4th option, "More variants"; each shows as its own tile, and a pick of one comes back as "Variant N (path)".';

// Custom servers often accept ToolSearch's protocol but expose its reserved placeholder to the model.
// Send callable schemas directly unless the user explicitly chose tool search. Native Claude keeps its default.
export function sdkToolEnv(env) {
  return env.ANTHROPIC_BASE_URL && env.ENABLE_TOOL_SEARCH == null ? { ...env, ENABLE_TOOL_SEARCH: 'false' } : env;
}

// The answer to the context safeguard's pause that lifts it, and the reasoning limit, for the rest of the chat.
const UNCHANGED = 'Продовжити без змін';

export class AgentSession {
  // emit(event) receives every SDK message plus {type: 'permission_request' | 'ended' | 'error'}.
  constructor({ id, cwd, env, model, persistent, permissionMode, thinking, fixedThinking, maxThinking, growthLimits, tools, disallowedTools, resume, plugins, skills, skillCatalog, sdkSettings, toolAccess, mcpServers, rules, toolPolicy, repeatHint, turnReminder, emit, queryFactory }) {
    this.id = id;
    this.cwd = cwd;
    this.emit = emit;
    this.permissionMode = permissionMode || 'default';
    // The chat's thinking level; fixedThinking (a Multi AI lead's own level) is used instead when set.
    this.thinking = thinking;
    this.fixedThinking = THINKING[fixedThinking] ? fixedThinking : '';
    this.maxThinking = maxThinking;
    this.persistent = persistent === true;
    this.sdkSessionId = resume || null;
    this.pendingPermissions = new Map();
    this.pendingQuestions = new Map();
    this.tools = [];
    this.queue = new MessageQueue();
    this.toolAccess = toolAccess;
    this.sends = Promise.resolve();
    this.sendEpoch = 0;
    this.todos = [];                   // TodoWrite's latest list (TaskCreate keeps its tasks on disk)
    this.request = '';                 // the user's last message, for the judge
    this.worked = false;               // a tool ran since that message
    // The judge asks the chat's own server; with the Anthropic API it needs a key (a subscription login has none).
    const judgeServer = env.ANTHROPIC_BASE_URL || (env.ANTHROPIC_API_KEY ? 'https://api.anthropic.com' : '');
    const judgeModel = model || env.ANTHROPIC_MODEL;
    const textCalls = guardStop(() => this.tools, {
      tasks: (sessionId) => openTasks(env.CLAUDE_CONFIG_DIR, sessionId || this.sdkSessionId, this.todos),
      worked: () => this.worked,
      judge: async (final) => {
        this.emit({ type: 'multi_progress', agent: 'Model Loom', text: 'checking whether the work is finished…' });
        try {
          return await askJudge({ baseUrl: judgeServer, token: env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY, model: judgeModel, request: this.request, final });
        } finally {
          this.emit({ type: 'multi_progress', agent: 'Model Loom', text: '' });
        }
      },
    });
    this.repeats = guardRepeats({ hint: repeatHint, onStop: (text) => this.emit({ type: 'limit_notice', text }) });
    this.growthGuard = new SessionGrowthGuard({ maxThinking, limits: growthLimits });
    const toolRan = async (input, _id, options) => {
      const growth = this.growthGuard.beforeTool(input);
      if (growth.continue === false && !await this.#confirmGrowth(options?.signal)) return growth;
      // First: a call refused by the role policy, repeated again and again, is a loop too.
      const repeated = this.repeats.check(input);
      if (repeated.hookSpecificOutput || repeated.continue === false) return repeated;
      const decision = await toolPolicy?.(input);
      if (decision?.hookSpecificOutput?.permissionDecision === 'deny') return decision;
      this.worked = true;
      if (input.tool_name === 'TodoWrite' && Array.isArray(input.tool_input?.todos)) this.todos = input.tool_input.todos;
      const result = textCalls.toolRan();
      if (growth.continue === false) return { ...result, hookSpecificOutput: {
        ...result?.hookSpecificOutput, hookEventName: 'PreToolUse',
        additionalContext: this.growthGuard.unlimited ? 'The user chose to continue the task unchanged.'
          : `The user approved resuming after the context warning: ${this.growthInstruction}. Continue with targeted reads and reuse earlier results.`,
      } };
      return result;
    };
    const startThinking = thinkingOf(this.fixedThinking || thinking, maxThinking, this.persistent);
    this.query = (queryFactory || query)({
      prompt: this.queue,
      options: {
        cwd,
        env: sdkToolEnv(env),
        ...(claudeExecutable ? { pathToClaudeCodeExecutable: claudeExecutable } : {}),
        model: model || undefined,
        permissionMode: this.permissionMode,
        // Make the composer mode available for a later switch without selecting it at launch.
        allowDangerouslySkipPermissions: true,
        ...(startThinking ? { effort: startThinking.effort, thinking: { type: 'enabled', budgetTokens: startThinking.budget } } : {}),
        resume: resume || undefined,
        includePartialMessages: true,
        settingSources: ['user', 'project', 'local'],
        plugins,
        ...(skills ? { skills } : {}),
        ...(skillCatalog ? { skillCatalog } : {}),
        settings: { bashOutputMaxChars: TOOL_OUTPUT_CHARS, bashEditDiffEnabled: false, ...sdkSettings },
        ...(toolAccess ? { strictMcpConfig: true } : {}),
        mcpServers,
        ...(tools ? { tools } : {}),
        ...(disallowedTools ? { disallowedTools } : {}),
        hooks: {
          // Reaches the model with the user's message without becoming part of its text in the chat.
          ...(turnReminder ? { UserPromptSubmit: [{ hooks: [async () => {
            const additionalContext = turnReminder();
            return additionalContext ? { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext } } : {};
          }] }] } : {}),
          PreToolUse: [
            { matcher: 'Bash', hooks: [guardBash] },
            { hooks: [toolRan], timeout: 86_400 },
            // The user's answer can take a while; the default hook timeout would cut the question off.
            { matcher: 'AskUserQuestion', hooks: [(input, toolUseID, options) => this.#askQuestion(input, toolUseID, options)], timeout: 86_400 },
          ],
          PostToolUse: [{ hooks: [async input => {
            const compact = compactToolOutputHook(input);
            const warning = this.growthGuard.recordTool({ ...input,
              tool_response: compact.hookSpecificOutput?.updatedToolOutput ?? input.tool_response });
            return warning ? { ...compact, hookSpecificOutput: { ...compact.hookSpecificOutput,
              hookEventName: 'PostToolUse', additionalContext: warning } } : compact;
          }] }],
          // The judge's request can take a while on a local server.
          Stop: [{ hooks: [(...args) => this.toolAccess?.refreshPending || this.growthGuard.stopped ? {}
            : Promise.resolve(textCalls.stop(...args)).then((held) => {
              const reason = held?.decision ? '' : this.team?.weaveStop?.();
              return reason ? { decision: 'block', reason } : held;
            })], timeout: 120 }],
        },
        // Claude Code records a chat's first system prompt and resends it on resume, ignoring a new append. A resumed
        // chat may have changed AI (a Multi AI team's lead instructions) or rules, so it renders the prompt fresh.
        systemPrompt: { type: 'preset', preset: 'claude_code', append: [CONTEXT_DISCIPLINE, rules, ASK_WITH_OPTIONS].filter(Boolean).join('\n\n'), ...(resume ? { snapshot: false } : {}) },
        canUseTool: (toolName, input, options) => this.askPermission(toolName, input, options),
        stderr: (data) => this.emit({ type: 'stderr', text: data }),
      },
    });
    toolAccess?.attach(this.query);
    this.#pump();
  }

  // Images go to the model as image blocks; other files and folders as paths it can read with its tools.
  send(text, attachments = [], excerpt = '') {
    if (!this.toolAccess) return this.sendPrepared(text, attachments, excerpt);
    const epoch = this.sendEpoch;
    const pending = this.sends.then(async () => {
      await this.toolAccess.prepare(text, attachments);
      if (epoch !== this.sendEpoch) return; // Stop/close during a slow MCP connection cancels the queued prompt too.
      this.sendPrepared(text, attachments, excerpt);
    });
    this.sends = pending.catch(() => {});
    return pending;
  }

  sendPrepared(text, attachments = [], excerpt = '') {
    if (this.toolAccess) this.toolAccess.refreshPending = false;
    this.images?.beginTurn();
    this.repeats.reset();
    this.growthController?.abort();
    // The reasoning card was about the previous turn: an answer to it must not stop or redirect this one.
    this.thinkingQuestion?.abort();
    this.reasoningPause = false;
    this.growthGuard.reset();
    this.request = text;
    this.worked = false;
    // Skills picked with + → Skill: the model loads them with the Skill tool, and they stay in the chat after that.
    const skills = attachments.filter((item) => item.kind === 'skill' && item.id).map((item) => `- ${item.tool || item.id}`);
    const paths = attachments.filter((item) => item.kind !== 'image' && item.kind !== 'skill' && item.path).map((item) => `- ${item.path}`);
    let body = excerpt ? `Historical excerpts (reference only, oldest first; use the newest applicable decision):\n${excerpt}\n\nCurrent user request:\n${text}` : text;
    if (skills.length) body += `\n\nUse skills (load each with the Skill tool first, then follow it for the rest of this chat):\n${skills.join('\n')}`;
    if (paths.length) body += `\n\nAttached:\n${paths.join('\n')}`;
    // A team task stopped with the lead's last turn left no report: what its data shows goes with this message.
    const interrupted = this.team?.takeInterrupted?.() || [];
    if (interrupted.length) body += `\n\n${interrupted.join('\n\n')}`;
    const images = attachments.filter((item) => item.kind === 'image' && item.data).map((item) => ({
      type: 'image',
      source: { type: 'base64', media_type: item.mediaType, data: item.data },
    }));
    this.queue.push({
      type: 'user',
      message: { role: 'user', content: images.length ? [...images, { type: 'text', text: body }] : body },
      parent_tool_use_id: null,
      session_id: this.sdkSessionId || '',
      loomEpoch: this.sendEpoch,
    });
  }

  // Claude Code's own /compact in this same session, between turns: the chat does not show it (#compactionEvent).
  // Resolves when it ends, also when it failed or was cancelled.
  compactInBackground() {
    if (!this.compacting) {
      this.compacting = {};
      this.compacting.done = new Promise((resolve) => { this.compacting.finish = resolve; });
      this.queue.push({ type: 'user', message: { role: 'user', content: '/compact' }, parent_tool_use_id: null, session_id: this.sdkSessionId || '', loomEpoch: this.sendEpoch });
    }
    return this.compacting.done;
  }

  // True for a message that belongs to the background compaction. A turn that a finished background task started just
  // before it passes: its answer comes from a real model and its result has steps.
  #compactionEvent(message) {
    if (message.type === 'system') return message.subtype === 'init' || message.subtype === 'status';
    if (message.type === 'user') return typeof message.message?.content === 'string';
    if (message.type === 'assistant') return message.message?.model === '<synthetic>';
    if (message.type !== 'result' || message.num_turns) return false;
    this.#endCompaction();
    return true;
  }

  #endCompaction() {
    this.compacting?.finish();
    this.compacting = null;
  }

  async contextUsage() {
    this.contextInfo = await syncContextWindow(this.query, this.refreshContextLimits, this.contextInfo);
    return { ...await this.query.getContextUsage({ detail: 'summary' }), ...this.contextInfo };
  }

  async interrupt({ growthPause = false } = {}) {
    this.growthController?.abort();
    if (!growthPause) this.reasoningPause = false;
    this.sendEpoch++;
    if (this.toolAccess) this.toolAccess.refreshPending = false;
    this.team?.abort();
    this.images?.abort();
    this.media?.abort();
    this.toolAccess?.abort?.();
    await this.query.interrupt();
  }

  async stopTask(taskId) {
    if (!this.query?.stopTask) throw new Error('This AI cannot stop a background task.');
    await this.query.stopTask(taskId);
  }

  async setPermissionMode(mode) {
    await this.query.setPermissionMode(mode);
    this.permissionMode = mode;
  }

  async setThinking(level) {
    const target = thinkingOf(level, this.maxThinking, this.persistent);
    if (!target) return;
    this.thinking = level;
    if (this.fixedThinking) return;
    await this.query.setMaxThinkingTokens(target.budget);
    await this.query.applyFlagSettings({ effortLevel: target.effort }).catch(() => {});
  }

  // Settings → General → Context safeguard applies to open chats from the next step.
  setGrowthLimits(limits) {
    this.growthGuard.configure(limits);
  }

  async setMaxThinking(tokens) {
    if (this.maxThinking === tokens) return;
    this.maxThinking = tokens;
    this.growthGuard.setMaxThinking(tokens);
    if (this.thinking) await this.setThinking(this.thinking).catch(() => {});
  }

  answerPermission(requestId, allow, message) {
    const pending = this.pendingPermissions.get(requestId);
    if (!pending) return;
    this.pendingPermissions.delete(requestId);
    pending(allow
      ? { behavior: 'allow', updatedInput: pending.input }
      : { behavior: 'deny', message: message || 'The user declined this action.' });
  }

  // answers: { "<question text>": "<label>" } (several labels comma-separated), or null when the user skipped.
  answerQuestion(requestId, answers) {
    const pending = this.pendingQuestions.get(requestId);
    if (!pending) return;
    this.pendingQuestions.delete(requestId);
    pending(answers);
  }

  close() {
    this.growthController?.abort();
    this.thinkingQuestion?.abort();
    this.reasoningPause = false;
    this.sendEpoch++;
    if (this.toolAccess) this.toolAccess.refreshPending = false;
    (this.team?.close ? this.team.close() : this.team?.abort());
    this.images?.abort();
    this.media?.abort();
    this.toolAccess?.close?.();
    for (const requestId of [...this.pendingQuestions.keys()]) this.answerQuestion(requestId, null);
    for (const requestId of [...this.pendingPermissions.keys()]) this.answerPermission(requestId, false, 'The session was closed.');
    this.queue.close();
    this.query.close();
  }

  #persistentNow() { return this.persistent && (this.fixedThinking || this.thinking) === 'persistent'; }

  // Long reasoning is not paused: the turn keeps running while the card offers to drop the reasoning
  // limit for this chat's model or to end the turn.
  async #offerUnlimitedThinking() {
    if (this.thinkingQuestion) return;
    const epoch = this.sendEpoch;
    const controller = this.thinkingQuestion = new AbortController();
    const stop = 'Завершити поточний хід';
    const shorter = 'Продовжити коротшими кроками';
    const question = `Роздуми AI перевищили ${this.growthGuard.thinkingStopChars.toLocaleString('uk').replace(/\s/g, ' ')} символів за одну відповідь. Робота триває. Зняти ліміт роздумів для цього чату?`;
    try {
      const response = await this.#askQuestion({ tool_input: { questions: [{
        header: 'Контекст', question, multiSelect: false, options: [
          { label: 'Продовжити без ліміту роздумів', description: 'Задача продовжується; для обраної моделі в цьому чаті ліміт роздумів більше не діє.' },
          { label: shorter, description: 'Перервати ці роздуми й продовжити ту саму задачу з короткими роздумами; ліміт лишається.' },
          { label: stop, description: 'Залишити виконану роботу та повернути керування вам.' },
        ],
      }] } }, undefined, { signal: controller.signal });
      const answer = response.hookSpecificOutput?.updatedInput?.answers?.[question];
      if (controller.signal.aborted || typeof answer !== 'string' || !answer.trim()) return;
      if (answer === stop) {
        if (epoch === this.sendEpoch) await this.interrupt();
      } else if (answer === shorter) {
        // The turn is restarted with the same continuation the other safeguards use, without asking again.
        if (epoch !== this.sendEpoch) return;
        this.growthInstruction = answer;
        this.growthApproved = true;
        this.reasoningPause = true;
        await this.interrupt({ growthPause: true });
      } else this.growthGuard.thinkingUnlimited = true;
    } catch (error) {
      this.emit({ type: 'error', message: error?.message || String(error) });
    } finally {
      if (this.thinkingQuestion === controller) this.thinkingQuestion = null;
    }
  }

  async #confirmGrowth(signal) {
    if (this.growthQuestion) return this.growthQuestion;
    if (signal?.aborted) return false;
    const controller = this.growthController = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener('abort', abort, { once: true });
    const question = {
      reasoning: `Роздуми AI перевищили ${this.growthGuard.thinkingStopChars.toLocaleString('uk').replace(/\s/g, ' ')} символів за одну відповідь. Продовжити коротшими кроками?`,
      compaction: 'Контекст чату автоматично стиснуто вдруге за одну відповідь. Продовжити коротшими кроками?',
    }[this.growthGuard.stopKind] || `Результати переглядів і команд накопичили понад ${this.growthGuard.readStopChars.toLocaleString('uk').replace(/\s/g, ' ')} символів без запису змін у файл. Продовжити коротшими кроками?`;
    const proceed = 'Продовжити коротшими кроками';
    this.growthQuestion = (async () => {
      const response = await this.#askQuestion({ tool_input: { questions: [{
        header: 'Контекст', question, multiSelect: false, options: [
          { label: proceed, description: 'Використати вже зібрані дані та продовжити ту саму задачу.' },
          { label: UNCHANGED, description: 'Задача продовжується як була; у цьому чаті цей запобіжник і ліміт роздумів більше не спрацьовують. Ліміти й вимкнення для всіх чатів: Settings → General → Context safeguard.' },
          { label: 'Завершити поточний хід', description: 'Залишити виконану роботу та повернути керування вам.' },
        ],
      }] } }, undefined, { signal: controller.signal });
      const answer = response.hookSpecificOutput?.updatedInput?.answers?.[question];
      const approved = !controller.signal.aborted && typeof answer === 'string'
        && answer.trim().length > 0 && answer !== 'Завершити поточний хід';
      if (approved) {
        this.growthInstruction = answer;
        this.growthGuard.reset();
        if (answer === UNCHANGED) this.growthGuard.setUnlimited();
      }
      return approved;
    })();
    try { return await this.growthQuestion; }
    finally {
      signal?.removeEventListener('abort', abort);
      this.growthQuestion = null;
      if (this.growthController === controller) this.growthController = null;
    }
  }

  // AskUserQuestion goes to the window as a question card in every permission mode (canUseTool is not asked
  // under "Allow everything", and the tool would end with "The user did not answer"); the answers go back to
  // the tool as its input, which is how it reports them to the model.
  async #askQuestion(hookInput, toolUseID, { signal } = {}) {
    // Claude Code has already checked the input; one in the wrong shape never reaches this hook.
    const input = hookInput.tool_input || {};
    if (!Array.isArray(input.questions) || !input.questions.length) return {};
    if (input.answers && Object.keys(input.answers).length) return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: input } };
    const requestId = toolUseID || crypto.randomUUID();
    const answers = await new Promise((resolve) => {
      this.pendingQuestions.set(requestId, resolve);
      // The session no longer waits (Stop, the turn ended, a new message): the window closes the card too, so
      // a late click cannot act on a turn the question was not about.
      signal?.addEventListener('abort', () => {
        if (!this.pendingQuestions.has(requestId)) return;
        this.answerQuestion(requestId, null);
        this.emit({ type: 'question_cancelled', requestId });
      }, { once: true });
      this.emit({ type: 'question_request', requestId, questions: input.questions });
    });
    if (!answers) {
      return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny',
        permissionDecisionReason: 'The user closed the question without answering. Do not assume an answer: ask again in plain text if you still need it, or continue with what does not depend on it.' } };
    }
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: { ...input, answers } } };
  }

  // `agent`: the Multi AI member asking (multi.js); the card names it.
  // `decisionReason`: why Claude Code asks. Its safety checks ask even under Allow everything, so the card says so.
  askPermission(toolName, input, { signal, toolUseID, decisionReason, decisionReasonType }, agent) {
    // The panel browser is the user's own view; its tools need no approval. Neither does handing a task to a
    // Multi AI member, or a coder's question to the Code planner AI: the member's own actions are asked here one by one.
    // Desktop tools enforce their own per-chat native app approval and snapshot checks, even in full access mode.
    // Do not ask again for every click after that grant. OS permission requests still use the normal approval card.
    if (/^mcp__computer__computer_(status|apps|open|observe|click|press|type|key|scroll|release)$/.test(toolName)) return Promise.resolve({ behavior: 'allow', updatedInput: input });
    if (toolName.startsWith('mcp__browser__') || /^mcp__multi__(delegate|status|cancel|update_task|split|split_join|weave_compare)$/.test(toolName) || toolName === 'mcp__task__checkpoint' || toolName === 'mcp__planner__ask_code_planner' || toolName === 'mcp__tools__enable_tools') return Promise.resolve({ behavior: 'allow', updatedInput: input });
    const requestId = toolUseID || crypto.randomUUID();
    return new Promise((resolve) => {
      resolve.input = input;
      this.pendingPermissions.set(requestId, resolve);
      signal?.addEventListener('abort', () => this.answerPermission(requestId, false, 'Cancelled.'), { once: true });
      this.emit({ type: 'permission_request', requestId, toolName, input, agent,
        reason: decisionReason, safetyCheck: decisionReasonType === 'safetyCheck' });
    });
  }

  async #pump() {
    // The time and steps of results held back for a tool continuation: the shown result is the whole task's.
    let carried = { duration: 0, turns: 0 };
    try {
      for await (let message of this.query) {
        if (this.compacting && this.#compactionEvent(message)) continue;
        this.toolAccess?.observe?.(message);
        const grew = this.growthGuard.observe(message);
        // Persistent reasoning is meant to run for hours: its length is not a reason to ask.
        if (grew && this.growthGuard.stopKind === 'reasoning') { if (!this.#persistentNow()) void this.#offerUnlimitedThinking(); }
        else if (grew) {
          // Do not await a control round-trip inside the SDK iterator: draining events
          // must continue so the interrupt can finish.
          this.reasoningPause = true;
          void this.interrupt({ growthPause: true }).catch(error => this.emit({ type: 'error', message: error.message }));
        }
        if (message.type === 'system' && message.subtype === 'init') {
          this.sdkSessionId = message.session_id;
          this.tools = message.tools || [];
        }
        if (message.type === 'result' && this.reasoningPause) {
          this.reasoningPause = false;
          const epoch = this.sendEpoch;
          const approved = this.growthApproved || await this.#confirmGrowth();
          if (this.growthApproved) this.growthGuard.reset();
          this.growthApproved = false;
          if (approved && epoch === this.sendEpoch) {
            carried = { duration: carried.duration + (message.duration_ms || 0), turns: carried.turns + (message.num_turns || 0) };
            this.queue.push({ type: 'user', message: { role: 'user',
              content: this.growthGuard.unlimited
                ? 'The user chose to continue unchanged after the context safeguard paused this turn. Continue the original task from the current files and existing findings; do not repeat the plan or completed work.'
                : `The user approved continuing after the context safeguard paused this turn. User instruction: ${this.growthInstruction}. Continue the original task from the current files and existing findings. Use short reasoning and targeted reads; do not repeat the plan or completed work.` },
              parent_tool_use_id: null, session_id: this.sdkSessionId || '', loomEpoch: this.sendEpoch });
            continue;
          }
        }
        if (message.type === 'result' && !message.is_error) {
          const continuation = this.toolAccess?.continuation();
          if (continuation) {
            carried = { duration: carried.duration + (message.duration_ms || 0), turns: carried.turns + (message.num_turns || 0) };
            this.queue.push({ type: 'user', message: { role: 'user', content: continuation }, parent_tool_use_id: null, session_id: this.sdkSessionId || '', loomEpoch: this.sendEpoch });
            continue;
          }
        }
        if (message.type === 'result') {
          if (carried.duration || carried.turns) message = { ...message, duration_ms: (message.duration_ms || 0) + carried.duration, num_turns: (message.num_turns || 0) + carried.turns };
          carried = { duration: 0, turns: 0 };
          // The turn the reasoning card was about is over; the card goes with it (before the result reaches the window).
          this.thinkingQuestion?.abort();
        }
        if (message.type === 'result' || message.type === 'error') this.toolAccess?.endTurn?.();
        this.emit(message);
      }
      this.emit({ type: 'ended' });
    } catch (error) {
      this.emit({ type: 'error', message: error?.message || String(error) });
    } finally {
      this.#endCompaction();
      this.toolAccess?.close?.();
    }
  }
}
