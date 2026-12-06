// Weave (the Loom team mode), speculative: the lead does not wait for the team. Every message of the user starts the other
// AIs at once (MultiTeam.weaveRequest, not the lead's choice); mcp__multi__weave starts one more weave for a problem found
// on the way. Each works in the background at the same time as the lead and makes its own complete version: an answer, or for
// a code task the code itself, built and tested in a copy of the project (multi-weave-copy.js). The call returns at once. The lead solves the problem itself and starts the reversible work; before an
// irreversible step it calls mcp__multi__weave_compare with its own answer. Each other AI then lists only where the two
// answers differ and how to settle each point; the lead settles them by evidence, by running the check where it can.
// Both versions of the code are patches against the same start: the lead joins them and takes the better solution of each
// point, chosen by evidence and not by averaging (the user's decision 2026-12-02; Multi_Readme.md, "Weave").
import fs from 'node:fs';
import path from 'node:path';
import { patchOf } from './multi-weave-copy.js';

export const PANEL_ROLE = 'weave';
export const panelistsOf = (multi) => multi.members.filter((m) => m.roles.includes(PANEL_ROLE));
// Read-only research: files and the web. No Write, Edit or Bash, so the AIs cannot collide with the lead in the folder.
// Model Loom itself writes the test file one of them returns.
export const PANEL_TOOLS = ['Read', 'Glob', 'Grep', 'WebSearch', 'WebFetch'];
// Only in its own copy, which holds the files it took: it searches the whole project with git grep, not Grep.
export const BUILD_TOOLS = ['Read', 'WebSearch', 'WebFetch', 'Write', 'Edit', 'Bash'];
export const PANEL_TURNS = { solve: 30, build: 200, tests: 30, compare: 8 };
// weave_compare returns after this long with the status, so the lead can work on instead of hanging in one call.
export const READY_WAIT_MS = 5 * 60 * 1000;
const PATCH_CHARS = 16000;
// The comparison is a short list; a hung one leaves the lead the other AI's answer to compare itself.
export const COMPARE_MS = 120000;
// One answer as another session gets it, and as the lead gets it back.
export const QUOTE_CHARS = 12000;
const LEAD_QUOTE_CHARS = 4000;

const ANSWER_FORM = [
  'SOLUTION: the answer or the approach, complete enough to act on.',
  'EVIDENCE: what supports it, each point with its source (file:line, URL, a measured result).',
  'ASSUMPTIONS: what you took as true without checking it.',
  'RISKS: where it could be wrong or fail, and what would show it.',
  'CONFIDENCE: high, medium or low, and why.',
].join('\n');

const COMPARE_FORM = [
  'DIFFERENCES: each point that matters where the two answers differ, or that only one of them has, one per line: "- <the point> | A: <what A says or "nothing"> | B: <what B says or "nothing"> | settle by: <one decisive check: a command to run and what its output would show, a file:line to read, or a URL>".',
  'WRONG IN A: claims of answer A you can show are wrong, each with your evidence; "none" if none.',
  'Then one last line: "AGREEMENT: SAME" only if there is no difference that matters, otherwise "AGREEMENT: DIFFER".',
].join('\n');

export function cut(text, limit = QUOTE_CHARS) {
  const value = String(text || '').trim();
  return value.length > limit ? `${value.slice(0, limit)}\n…[cut at ${limit} characters]` : value;
}

function problemBlock(question, context, criteria) {
  return [
    '# Problem', question.trim(),
    ...(context?.trim() ? ['', '# Facts and files from the lead', context.trim()] : []),
    ...(criteria?.trim() ? ['', '# What decides the best answer', criteria.trim()] : []),
  ].join('\n');
}

// No names: the lead's answer reaches the others only as answer A, and theirs reach the lead as their own.
export function panelSystem(step, copy) {
  return [
    '# Multi AI: Weave',
    'You are one AI of a Weave team. Another AI solves the same problem on its own at the same time; you do not see its answer yet. Never name yourself, your model or its maker in what you write.',
    ...(copy && step === 'solve' ? [
      `You work in your own copy of the project, ${copy.dir}, as it was when the request came. The project itself (${copy.project}) belongs to the other AI now: a path there means the same path in your copy. Your copy has no git history, no remote and none of the ignored files.`,
      'The copy starts empty; git knows the whole project. List files with `git ls-files`, search with `git grep --cached -n <text>`. Read and Edit bring a file in by themselves; for a command, take the files or folders it needs with `git checkout -- <paths>`. Take only what the task needs, never everything. Files git shows as deleted are just not taken.',
      'Run the narrow checks of what you changed. No full builds of a large project (Xcode, .NET, Gradle, installers): name them in your answer instead.',
      'When the request asks for a change (code, files), make it: build the complete version in your copy, run the checks there and fix what fails. When it asks only a question, answer it and change nothing. Install nothing globally, start no apps, deploy, publish or send nothing, and leave no process running.',
      'The lead gets your changes as a patch beside its own version and joins the better solutions of both.',
    ] : ['Research with the tools you have: read the project files, search and read the web where the problem needs it. You change no files and run no commands.']),
    ...(step === 'tests' ? ['Model Loom writes the test file you return into the project; the other AI runs it against its own implementation.'] : []),
    'Never invent a source, a number or an API. Say plainly what you could not confirm.',
  ].join('\n');
}

// Answers that err the same way add nothing to each other: the lead builds, the others look for where it breaks.
export const SKEPTIC = 'Your angle: the skeptic. Before you settle, look for where the obvious answer breaks: edge cases, hidden assumptions, what the problem implies but does not say, and a different approach that could be better. Then give your complete answer, not only the objections.';

export function solvePrompt(question, context, criteria, build = false) {
  return [problemBlock(question, context, criteria), '', '# Your answer', `Solve it on your own. ${SKEPTIC}${build ? ' If it asks for a change, build it in your copy first; SOLUTION then says what you built and why this way, EVIDENCE the checks you ran and their output.' : ''} Answer in this form:`, ANSWER_FORM].join('\n');
}

// Tests from the problem, not from an implementation: the other AI implements at the same time and must not shape them.
export function testsPrompt(question, context, criteria, file) {
  return [
    problemBlock(question, context, criteria),
    '',
    `# Your task: independent tests in ${file}`,
    'Another AI implements this right now; you do not see its code. Write the tests that decide whether an implementation is correct: the required behavior, the edge cases and the failure modes the problem implies. Read the project first to match its test framework, imports and the names of what is tested; say which names you assumed.',
    'Derive every expected value from the problem and from facts you checked, never from a guess about the implementation. Mark a test whose expected value you are not sure of with a comment "UNSURE: <why>".',
    `Return the whole file in one fenced code block, then one line "RUN: <the command that runs it>".`,
  ].join('\n');
}

export function comparePrompt(answer, patch = '') {
  return [
    '# Answer A to the same problem, by the other AI',
    cut(answer),
    ...(patch ? ['', '# The changes of A, as a patch against the same start', cut(patch, PATCH_CHARS)] : []),
    '',
    '# What to do',
    ...(patch ? ['Where the code differs, say for each point which version is better and why: the lead joins the best of both.'] : []),
    'Your own answer is answer B. Compare the two; do not rewrite yours and do not restate what they agree on. Check the doubtful points in the files or on the web. Change your mind only for a reason you can name, never just to agree. Answer in this form:',
    COMPARE_FORM,
  ].join('\n');
}

export const agreed = (text) => /^\W*AGREEMENT:\W*SAME\b/mi.test(String(text || ''));

// Team members' names in a text another AI or the lead reads as one of the letters.
export function anonymized(text, names) {
  let value = String(text || '');
  for (const name of names) if (name?.trim()) value = value.replace(new RegExp(name.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), 'an AI');
  return value;
}

// The test file of a tests reply: the first fenced block, and the RUN line after it.
export function testFile(reply) {
  const text = String(reply || '');
  const code = text.match(/```[^\n]*\n([\s\S]*?)```/)?.[1];
  return { code: code?.trim() ? `${code.trimEnd()}\n` : '', run: text.match(/^\W*RUN:\s*`?([^`\n]+)`?/mi)?.[1].trim() || '' };
}

// Writes a new file inside the project only: a weave never overwrites what is there.
export function writeNew(cwd, file, code) {
  const root = path.resolve(cwd);
  const target = path.resolve(root, file);
  if (!target.startsWith(root + path.sep)) throw new Error(`${file} is outside the project`);
  if (fs.existsSync(target)) throw new Error(`${file} already exists; a weave writes only new files`);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, code, { flag: 'wx' });
  return path.relative(root, target);
}

const seconds = (ms) => `${Math.round(ms / 1000)} s`;

async function timed(ms, call) {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), ms);
  try { return await call(stop.signal); } finally { clearTimeout(timer); }
}

// Starts the weave and returns at once. others: the weavers other than the lead (at least one). tests: a new
// project-relative file one of them writes. ask(member, prompt, { ref, step, signal }) → the text of a read-only
// session; ref.session is set by the first call of a ref and resumed by the next one. Returns the weave state; its
// `ready` settles when every background session has ended (never rejects).
export function startWeave({ others, question, context = '', criteria = '', tests = '', cwd, ask, nameOf, names = [], now = Date.now, copy = null }) {
  if (!others.length) throw new Error('Weave needs another AI with the role besides the lead.');
  const started = now();
  const notes = [];
  const seats = others.map((member) => ({ member, name: nameOf(member.provider), ref: { session: null } }));
  // Each builds in a copy of its own; without one (a huge folder, no git) it answers read-only.
  const place = async (seat) => {
    if (!copy) return;
    try { seat.copy = await copy(); } catch (error) { notes.push(`${seat.name} only answered and built nothing: no copy of the project (${String(error.message).split('\n')[0]}).`); }
    if (weave.stopped) throw new Error('Task cancelled');
  };
  const solve = (seat) => ask(seat.member, solvePrompt(question, context, criteria, Boolean(seat.copy)), { ref: seat.ref, step: 'solve', copy: seat.copy });
  const weave = { started, seats, notes, question, context, criteria, tests: null, compared: false };
  const solving = seats.map((seat) => (copy ? place(seat).then(() => solve(seat)) : solve(seat))
    .then((text) => {
      if (!text?.trim()) throw new Error('empty answer');
      seat.solution = anonymized(text.trim(), names);
      seat.ms = now() - started;
    })
    .catch((error) => { seat.error = error.message; notes.push(`${seat.name} gave no answer: ${error.message}.`); }));
  weave.ready = Promise.all(solving);
  if (tests?.trim()) addTests(weave, { file: tests, cwd, ask, names, now });
  return weave;
}

// Independent tests for a weave, also one that already runs: a second session of the first other AI, so the tests do not
// wait for its answer, nor its answer for the tests. file: a new project-relative file.
export function addTests(weave, { file, cwd, ask, names = [], now = Date.now }) {
  if (weave.tests) throw new Error(`this weave already has tests: ${weave.tests.file}`);
  const writer = weave.seats[0];
  const target = file.trim();
  const began = now();
  const state = weave.tests = { file: target, name: writer.name };
  const writing = ask(writer.member, testsPrompt(weave.question, weave.context, weave.criteria, target), { ref: { session: null }, step: 'tests' })
    .then((text) => {
      const { code, run } = testFile(text);
      if (!code) throw new Error('no test file in the reply');
      state.written = writeNew(cwd, target, anonymized(code, names));
      state.run = run;
      state.ms = now() - began;
    })
    .catch((error) => { state.error = error.message; weave.notes.push(`${writer.name} wrote no tests: ${error.message}.`); });
  weave.ready = Promise.all([weave.ready, writing]);
}

// The end of the conversation so far, for the AIs of a weave that starts with the user's message: they do not see the
// chat, and "fix it" means nothing without it. chain: the chat's entries, oldest first.
const TALK_CHARS = 8000;
const TALK_ENTRY_CHARS = 2000;
export function recentTalk(chain) {
  const lines = [];
  let size = 0;
  for (const entry of [...(chain || [])].reverse()) {
    if (!['user', 'assistant'].includes(entry.type) || entry.isMeta || entry.isSidechain) continue;
    const content = entry.message?.content;
    const text = (typeof content === 'string' ? content : Array.isArray(content)
      ? content.filter((block) => block.type === 'text').map((block) => block.text).join('\n') : '').trim();
    if (!text) continue;
    const line = `${entry.type === 'user' ? 'User' : 'Lead'}: ${cut(text, TALK_ENTRY_CHARS)}`;
    if (size + line.length > TALK_CHARS) break;
    size += line.length;
    lines.unshift(line);
  }
  return lines.join('\n\n');
}

// The lead's answer against each other answer, in that AI's own session (it remembers its research). Returns the
// text the lead gets.
export async function compareWeave(weave, answer, { ask, names = [], now = Date.now, compareMs = COMPARE_MS }) {
  await weave.ready;
  const asked = now();
  // The lead's own patch is taken before it joins anything, so both stay whole versions to choose from.
  await Promise.all(weave.seats.filter((s) => s.copy).map(async (seat) => {
    try {
      seat.built = await patchOf(seat.copy, seat.copy.dir);
      seat.patchFile = path.join(seat.copy.root, 'other.patch');
      fs.writeFileSync(seat.patchFile, seat.built.patch);
      seat.lead = (await patchOf(seat.copy, seat.copy.project)).patch;
      fs.writeFileSync(path.join(seat.copy.root, 'lead.patch'), seat.lead);
    } catch (error) { weave.notes.push(`The changes of ${seat.name} could not be listed (${String(error.message).split('\n')[0]}): read them in ${seat.copy.dir}.`); }
  }));
  const answered = weave.seats.filter((s) => s.solution);
  await Promise.all(answered.map(async (seat) => {
    try {
      seat.comparison = anonymized((await timed(compareMs, (signal) => ask(seat.member, comparePrompt(anonymized(answer, names), seat.built?.patch || seat.lead ? seat.lead || '(no changes)' : ''), { ref: seat.ref, step: 'compare', signal, copy: seat.copy })) || '').trim(), names);
      if (!seat.comparison) weave.notes.push(`${seat.name} compared nothing (empty reply): compare its answer below with yours yourself.`);
    } catch (error) {
      weave.notes.push(`${seat.name} could not compare: ${error.message}; compare its answer below with yours yourself.`);
    }
  }));
  const compared = answered.filter((s) => s.comparison);
  const same = compared.length > 0 && compared.length === answered.length && compared.every((s) => agreed(s.comparison));
  const { tests } = weave;
  return [
    `# Weave: your answer (A) against ${answered.length ? answered.map((s) => `${s.name}'s (B, answered in ${seconds(s.ms)})`).join(' and ') : 'no other answer'}; comparison ${seconds(now() - asked)}`,
    ...(weave.notes.length ? ['', ...weave.notes] : []),
    '',
    !answered.length ? 'No other AI answered: nothing checks your answer. Check its key points yourself before you rely on it.'
      : same ? 'AGREEMENT: SAME. The other AI found no difference that matters: go on with your answer.'
        : 'Settle each difference below by evidence before you rely on that point: run the check it names (you have the tools), or read the file. Do not keep a point because it is yours, nor take one because the other AI disagrees. What you cannot settle stays OPEN: tell the user.',
    ...(tests?.written ? ['', `## Independent tests by ${tests.name} (written in ${seconds(tests.ms)}): ${tests.written}`,
      `Run them${tests.run ? ` (\`${tests.run}\`)` : ''} against your implementation. A failure is a difference to settle: decide from the problem whether the code or the test is wrong, never just edit the test until it passes. Tests marked UNSURE carry the least weight.`] : []),
    ...compared.flatMap((s) => ['', `## ${s.name}'s comparison`, cut(s.comparison, LEAD_QUOTE_CHARS)]),
    ...answered.flatMap((s) => ['', `## ${s.name}'s answer (B)`, cut(s.solution, LEAD_QUOTE_CHARS)]),
    ...weave.seats.filter((s) => s.built?.patch).flatMap((s) => ['', `## ${s.name}'s own version of the code${s.solution ? '' : ' (unfinished: it gave no answer)'}`,
      `Built in ${s.copy.dir}; the whole patch against the start: ${s.patchFile}; yours before joining: ${path.join(s.copy.root, 'lead.patch')}.`,
      'Join the two versions now, in the project: for each part take the better solution, yours or theirs, by evidence (tests, the requirement, simplicity). Never copy their files over yours whole, and do not keep yours only because it is there. Then run the checks on the joined result and tell the user what came from which AI. Their copy is deleted with the next message.',
      s.built.stat, '```diff', cut(s.built.patch, PATCH_CHARS), '```']),
  ].join('\n');
}
