// The team's Advisor (the Code planner role in advisor mode): when Claude's own advisor tool does the work, and what
// decides how much Model Loom's advisor asks of a member it advises (multi.js runs both).

// Claude's advisor tool runs inside the executor's own request, so both have to be Claude models on Anthropic's API with
// the same key, and the advisor at least as capable as the executor. Claude Code drops a pair it does not allow without
// a word (Opus advised by Sonnet had no tool at all), so the pair is checked here and any other gets Model Loom's.
const TIER = { fable: 4, mythos: 4, opus: 3, sonnet: 2, haiku: 1 };
const LOWEST = { fable: 5, mythos: 5, opus: 4.06, sonnet: 4.06, haiku: 4.05 };
const claudeModel = (name) => {
  const found = /^(?:claude-)?(fable|mythos|opus|sonnet|haiku)(?:-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?)?(?:\[1m\])?$/i.exec(String(name || '').trim());
  if (!found) return null;
  const family = found[1].toLowerCase();
  // An alias ("opus") is the newest of its family. 5-6 is 5.06, so that 5-10 comes after 5-9.
  return { family, tier: TIER[family], version: found[2] ? Number(found[2]) + Number(found[3] || 0) / 100 : Infinity };
};
const OTHER_API = ['ANTHROPIC_BASE_URL', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS'];
const ownApi = (ai) => !!ai && ai.format !== 'codex' && ai.format !== 'openai' && !ai.baseUrl;

// The model for the executor's advisorModel setting, or '' when the pair cannot use Claude's own advisor. env: the
// executor's environment.
export function nativeAdvisorModel(executor, advisor, env = {}) {
  if (!ownApi(executor) || !ownApi(advisor) || (executor.apiKey || '') !== (advisor.apiKey || '')) return '';
  if (OTHER_API.some((name) => env[name] && env[name] !== '0')) return '';
  const works = claudeModel(executor.model);
  const advises = claudeModel(advisor.model);
  if (!works || !advises || works.version < LOWEST[works.family]) return '';
  const fits = advises.tier === works.tier ? advises.version >= works.version : advises.tier > works.tier && advises.version >= 5;
  return fits ? advisor.model.trim().replace(/\[1m\]$/i, '') : '';
}

// Work where a wrong case stays unseen until it does harm: only this gets the strict completion check. On regex2 the
// check took the errors from 4-6 to 0 of 100,000, at about 2.5 times the time; a page or a small fix gains nothing.
// Tested on the lead's brief, the stage and the user's request, not on the rules added to a brief.
const RISKY = /\b(?:pars(?:e|er|ers|ing)|regex(?:es)?|regular expressions?|tokeni[sz]er?|lexer|grammar|interpreter|compiler|evaluator|spreadsheets?|(?:de)?seriali[sz]\w*|encod(?:er|ing)|decod(?:er|ing)|checksum|migrations?|database|sql|transactions?|payments?|billing|invoices?|money|currency|auth(?:[nz]|entic\w*|ori[sz]\w*)?|log-?ins?|sign-?in|oauth|passwords?|crypto\w*|encrypt\w*|decrypt\w*|permissions?|security|sanitiz\w*|concurren\w*|race conditions?|deadlocks?|mutex|atomic\w*|data loss|persist\w*|(?:sav|load|stor|restor|writ)(?:e|es|ing)\s+(?:\w+\s+){0,3}(?:data|state|settings|progress|files?|history)|(?:data|state|settings) (?:storage|sync\w*)|async\w*|queues?|retries|retry (?:logic|policy|queue)|add(?:ing)? (?:a )?retry|backoff|debounc\w*|throttl\w*|cach(?:e|es|ing)|backups?|ledger|rfc ?\d+|spec\.md|hidden tests)\b|парс(?:ер|инг|ить|ити)|регуляр|міграц|миграц|баз[аиіуы] даних|баз[аыуе] данных|транзакц|оплат|платеж|платіж|авториз|автентиф|аутентиф|парол|шифр|безпек|безопасн|втрат[аиу] даних|потер[яиь] данных|резервн|(?:збереж|зберіг|запис|завантаж|сохран|загруз)[а-яіїєґ']*\s+(?:[а-яіїєґ']+\s+){0,2}(?:дан|стан|налаштув|файл|прогрес|істор|состоян|настро|истор)|асинхрон|черг[аиуо]|очеред|кеш|логін|логин|синхроніз|синхрониз|гонк[аиу] (?:потоків|потоков|дан)/i;
export const riskyWork = (text) => RISKY.test(text || '');

// The words of a brief miss some risky work ("fix the button" in the sign-in code), so what was changed counts too.
const RISKY_FILE = /(?:^|[\\/_.-])(?:auth\w*|oauth|log-?in|sign-?in|passwords?|crypto|payments?|billing|pars(?:er?|ing)|lexer|tokeni[sz]er|migrations?|seriali[sz]er?|permissions?|queue|mutex)(?=[\\/_.-]|$)|\.sql$/i;
const RISKY_CODE = /\b(?:crypto\.subtle|createCipher\w*|createHmac|timingSafeEqual|jwt\.(?:sign|verify)|bcrypt|INSERT INTO|DELETE FROM|(?:CREATE|ALTER|DROP) TABLE|BEGIN TRANSACTION|Atomics\.\w+|pthread_mutex\w*)\b/;
const PLAIN_FILE = /\.(?:css|scss|less|md|txt|html?|svg)$/i;

// What a member changed since the last check: its own edits, and files newer than them (written from the shell).
// stamp: the newest file time in the project; changed: the files written since a time.
// name: a file's path as the project writes it.
export function changeWatch({ stamp, changed = () => [], name = (file) => file, now = Date.now }) {
  const meter = changeMeter();
  let stampAt = stamp();
  let since = now();
  let editing = false;
  let shell = false;
  let edited = false;
  let everShell = false;
  let riskyCode = false;
  const files = new Set();
  const watch = {
    // Before a file change, and before the report: a file newer than the member's own edits came from the shell.
    sync: () => { if (stamp() > stampAt) { shell = true; everShell = true; edited = true; } return shell; },
    edit: (tool, input) => {
      watch.sync();
      editing = true;
      edited = true;
      meter.add(tool, input);
      if (input?.file_path || input?.notebook_path) files.add(name(input.file_path || input.notebook_path));
      if (RISKY_CODE.test([input?.content, input?.new_string, input?.new_source, ...(input?.edits || []).map((edit) => edit?.new_string)].filter(Boolean).join('\n'))) riskyCode = true;
    },
    observe: (message) => { if (editing && message?.type === 'user') watch.settle(); },
    // Files written by the member's edit, or by checks Model Loom ran, are not changes from the shell.
    settle: () => { editing = false; stampAt = stamp(); },
    // r18: a coder that wrote its files from the shell and then asked by itself lost the change here, so its risky work
    // got no completion check: the change is noted before the clock moves.
    asked: () => { if (!editing) watch.sync(); stampAt = stamp(); shell = false; },
    checked: () => { watch.asked(); edited = false; since = now(); },
    carry: () => { edited = true; everShell = true; },
    fits: meter.fits,
    get small() { return meter.small && !everShell; },
    get edited() { return edited; },
    files: () => [...new Set([...files, ...changed(since)])],
    // risk: 'high' (the brief or the lead says so), 'request' (only the user's whole request does), '' or none.
    // A small change of texts or styles inside a risky request is no risk; a small change of its code is.
    risky: (risk) => {
      const all = watch.files();
      if (riskyCode || all.some((file) => RISKY_FILE.test(file))) return true;
      if (risk === 'request') return !(watch.small && all.length && all.every((file) => PLAIN_FILE.test(file)));
      return !!risk;
    },
  };
  return watch;
}

// A test command the member ran, safe to run again as it is: one plain test runner call, no other shell syntax.
const WORDS = String.raw`(?:\s+[\w@%+=:,./-]+)*`;
const TEST_RUN = new RegExp(String.raw`^((?:cd\s+(?:"[^"$\x60\\]+"|[\w@%+=:,./~-]+)\s*&&\s*)?(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test(?::[\w-]+)*${WORDS}|npx\s+(?:vitest\s+run|jest)${WORDS}|node(?=[^|]*test)${WORDS}|(?:python3?\s+-m\s+)?pytest${WORDS}|python3?\s+-m\s+unittest${WORDS}|(?:cargo|go|swift)\s+test${WORDS}))(?:\s+2>&1)?(?:\s*\|\s*(?:tail|head)\s+-(?:n\s*)?\d+)?$`);
export function testCommand(command) {
  const line = String(command || '').trim();
  const found = /[\r\n]/.test(line) ? null : TEST_RUN.exec(line);
  return found && !/--?(?:watch|update\w*|u)\b/.test(found[1]) ? found[1].trim() : '';
}

const PRIVATE_FILE = /(?:^|[\\/])(?:\.env[^\\/]*|[^\\/]*(?:secret|credential)[^\\/]*|[^\\/]*\.(?:pem|key|p12|pfx|keystore)|id_[a-z0-9]+)$/i;
const FILE_CHARS = 24000;
// The changed files as they are on disk now, for the completion check: the transcript shows what was typed, not what a
// script wrote. Keys and passwords are named only.
export function changedText(files, read, limit = 80000) {
  let left = limit;
  return files.map((file) => {
    if (PRIVATE_FILE.test(file)) return `## ${file}\n(not shown: may hold secrets)`;
    const text = read(file);
    if (text === null) return '';
    if (left < 500) return `## ${file}\n(not shown: no room)`;
    const max = Math.min(FILE_CHARS, left);
    left -= Math.min(text.length, max);
    return `## ${file}\n${text.length <= max ? text : `${text.slice(0, max)}\n…[${text.length - max} more characters not shown]`}`;
  }).filter(Boolean).join('\n\n');
}

// The completion check of risky work, made by Model Loom itself: a member asked to call the advisor could skip it, and
// its report then went out as finished. Every "not done" sends the member back, and what it did then is checked again;
// the last check sends nobody back. ask(round) → { answer, by }.
export const CHECK_ROUNDS = 3;
export function completionCheck(ask) {
  let made = 0;
  let status = '';
  let last = {};
  return {
    // The message that sends the member back, or null: the report goes to the lead.
    next: async (changed) => {
      if (status === 'failed' || made >= CHECK_ROUNDS || !(changed || status === 'not done')) return null;
      try {
        last = await ask(made + 1);
      } catch (error) {
        last = { ...last, error: error.message };
        status = 'failed';
        return null;
      }
      made++;
      status = /^\W*Status:\s*done\b/im.test(last.answer) && !/^\W*Status:\s*not done\b/im.test(last.answer) ? 'done' : 'not done';
      if (status === 'done' ? made > 1 : made >= CHECK_ROUNDS) return null;
      return `# Before your report\nModel Loom asked ${last.by} for the completion check of this task. ${status === 'done' ? 'It found the work complete; run its adversarial inputs before you report.' : 'It found the task not done.'} Fix what it named, or run the probe that shows a point is wrong, and run every adversarial input. Then write your whole report again: what you built, what you changed for each point, and the evidence.\n\n${last.answer}`;
    },
    get status() { return status; },
    // For the lead, at the top of the report.
    line: () => (!status ? '' : status === 'done' ? `Completion check (made by Model Loom): ${last.by} found the task done.`
      : status === 'failed' ? `COMPLETION CHECK NOT MADE${made ? ' after the last changes' : ''}: ${last.error}. No other AI checked this work. Check the key points yourself, or tell the user plainly that it is not verified; do not call it done.`
      : `COMPLETION CHECK NOT PASSED: after ${made} checks ${last.by} still finds the task not done. Do not call it done: send one fix round with the open points, or tell the user plainly what is open.\nIts last answer:\n${last.answer.length > 1800 ? `${last.answer.slice(0, 1800)}…` : last.answer}`),
  };
}

// How much a member changed: a few short edits are a small change, which needs no advice asked for by Model Loom.
const SMALL_CHARS = 800;
const SMALL_EDITS = 3;
export function changeMeter() {
  let chars = 0;
  let edits = 0;
  const sizeOf = (tool, input) => {
    if (!input) return Infinity;
    const text = tool === 'Write' ? [input.content] : tool === 'NotebookEdit' ? [input.new_source]
      : tool === 'MultiEdit' ? (input.edits || [undefined]).flatMap((edit) => [edit?.old_string, edit?.new_string]) : [input.old_string, input.new_string];
    return text.every((part) => typeof part !== 'string') ? Infinity : text.reduce((sum, part) => sum + String(part || '').length, 0);
  };
  return {
    // Whether the change so far, with this call, is still small.
    fits: (tool, input) => edits < SMALL_EDITS && chars + sizeOf(tool, input) <= SMALL_CHARS,
    add: (tool, input) => { edits++; chars += sizeOf(tool, input); },
    get small() { return edits <= SMALL_EDITS && chars <= SMALL_CHARS; },
  };
}

// The tokens Claude's own advisor used in one reply. They are billed on the advisor's model and are not in the reply's
// own totals: only the message_delta event lists them, one iteration per call.
export const advisorTokens = (event) => (event?.type !== 'message_delta' ? 0 : (event.usage?.iterations || [])
  .filter((step) => step.type === 'advisor_message')
  .reduce((sum, step) => sum + (step.input_tokens || 0) + (step.cache_creation_input_tokens || 0) + (step.cache_read_input_tokens || 0) + (step.output_tokens || 0), 0));

// Claude's advisor as it shows in the executor's messages. Newer advisors answer encrypted: only the executor reads it.
export function nativeConsults(messages = []) {
  const consults = [];
  const byId = new Map();
  const observe = (message) => {
    if (message?.type !== 'assistant' || !Array.isArray(message.message?.content)) return;
    for (const block of message.message.content) {
      if (block.type === 'server_tool_use' && block.name === 'advisor' && !byId.has(block.id)) {
        const consult = { at: Date.now(), question: '(Claude\'s own advisor tool)', answer: '(no answer seen)' };
        byId.set(block.id, consult);
        consults.push(consult);
      } else if (block.type === 'advisor_tool_result' && byId.has(block.tool_use_id)) {
        const consult = byId.get(block.tool_use_id);
        const { type, text, error_code: code } = block.content || {};
        if (type === 'advisor_tool_result_error') consult.error = code || 'unavailable';
        else consult.answer = text || '(answered; Claude keeps the text encrypted)';
      }
    }
  };
  messages.forEach(observe);
  return { observe, list: () => consults };
}
