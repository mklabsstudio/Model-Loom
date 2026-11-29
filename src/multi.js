// Multi AI: several AIs from Settings → AI in one chat. One member leads (the one with the Planner role,
// else the first): the chat runs on its server, and it hands work of the other members' roles to them
// through the `delegate` tool. Each member keeps its own Claude Code session for the whole chat, so the
// Coder that drew the hero image remembers it when asked for the icons. Rules format: Multi_Readme.md.
import { newestChange, VisualPasses } from './visual-passes.js';
import { ProbeHints } from './probe-hints.js';
import { changedSince, interruptedReport } from './interrupted-report.js';
import { execFile, execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { query, createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { claudeExecutable, guardRepeats, MessageQueue, sdkToolEnv, thinkingOf } from './sessions.js';
import { syncContextWindow } from './context.js';
import { MultiTasks, boundedTelemetry, summarizeToolResult } from './multi-tasks.js';
import { normalizePlan, hasInlinePlan } from './multi-plan.js';
import { roleTools } from './tool-profile.js';
import { TOO_LONG } from './compress.js';
import { failureHints } from './failure-hints.js';
import { killProcessTree } from './process-tree.js';

// writes: the role changes project files. Two members with such a role would overwrite each other's work in the
// shared folder, so the first one in the team gets its tasks and the next one only when the first cannot; and two
// members sharing such a role never work at the same time (MultiTeam.run). The other roles may run in parallel.
// Every role is a contract in four parts: what the member owns, what the lead must send with a task,
// what the member returns, and its limits. The lead gets the whole table; a member only its own rows.
export const ROLES = [
  {
    id: 'planning', label: 'Planner',
    owns: 'splitting the user\'s request into steps, deciding who does each step, writing the briefs for the other members, putting their results together',
    input: 'the user\'s request and the project',
    output: 'the plan, the delegated briefs, the finished result for the user',
    limits: 'does not do a step whose role another member owns; checks each result before using it',
  },
  {
    // The other way to lead (one AI per team, not with the Planner role): it works as a single AI would and the other members
    // only add what it cannot do itself, such as images, called when the work needs them.
    id: 'leader', writes: true, label: 'Leader',
    owns: 'the whole task, done by itself as a single AI would: code, files, shell commands, tests, checks and the answer to the user; it makes no plan up front and asks the other members only for what their roles add (images, video, speech, music) at the moment the work needs it',
    input: 'the user\'s request and the project',
    output: 'the finished work and the answer to the user',
    limits: 'writes no plan up front and no briefs for steps it can do itself; never hands code, tests or integration to another member; uses every file a member returns by its real path',
  },
  {
    id: 'code-planning', label: 'Code planner',
    owns: 'how the code is built: the implementation plan for each code task (where to start, which functions and files, in what order, the data flow) and answers to the coder\'s questions while it works',
    input: 'the code task and the files involved',
    output: 'the implementation plan: the approach and why, numbered steps with functions and files, what to keep, traps, how to check; answers with the decision and why',
    limits: 'writes and edits no files and runs no commands; reads only the code it needs; no code longer than a signature or a few lines',
  },
  {
    id: 'model3d-planning', label: '3D model planner',
    owns: 'planning each 3D modeling task: silhouette, proportions, construction order, geometry, materials, UVs, export and validation; advising the modeler during execution',
    input: 'modeling task, references and relevant project files, target engine, units, budgets and output format',
    output: 'a concise six-section construction brief: reference/style, shape contract, part construction and attachments, surface/material recipe, visual checkpoints, delivery constraints; short corrective answers grounded in the current geometry',
    limits: 'reads only relevant files with Read, Glob and Grep; writes no files and runs no commands; guides the modeler rather than implementing the model; at most three follow-up consultations per modeling task',
  },
  {
    id: 'text', writes: true, label: 'Text generator',
    owns: 'prose: page copy, descriptions, articles, messages, UI texts',
    input: 'topic, audience, tone, language, length, where the text goes',
    output: 'the text itself, or the file it was written to',
    limits: 'prose only: HTML markup, CSS, JavaScript and putting text or image paths into a page are code work, not text generation; no invented facts, prices or names; asks for missing facts in the report instead of guessing',
  },
  {
    id: 'code', writes: true, label: 'Code generator',
    owns: 'writing and changing code, including HTML pages, CSS, JavaScript, inserting text and image paths into pages, config and build files',
    input: 'what to build or change, files involved, constraints (framework, style), how to check it',
    output: 'changed files with one line each on what changed, how it was checked',
    limits: 'stays inside the files and scope of the brief; runs the check it was given',
  },
  {
    id: 'image', label: 'Image generator',
    owns: 'images: illustrations, icons, logos, backgrounds, placeholders, photos',
    input: 'for each image: purpose, subject, style, size in px, format, file path to save to',
    output: 'for each image: saved file path, size, alt text',
    limits: 'saves real files in the project (an image model saves PNG; a chat model draws SVG unless a tool for another format exists); never returns only a description',
  },
  {
    id: 'model3d', writes: true, label: '3D model generator',
    owns: 'creating 3D assets from descriptions and references: geometry, materials, UVs, textures, procedural model scripts and export; validating its own assets',
    input: 'object and references, visual style, dimensions and units, target engine, axes and pivot, triangle and texture budgets, output paths and format; required moving parts or rig',
    output: 'saved model and editable source or reproducible script, preview paths when rendering is available, dimensions, axes and pivot, triangle/material/texture counts, export reload checks and known limitations',
    limits: 'uses only available modeling or generation tools; first checks silhouette and proportions, then details; keeps scripts within the asset scope and leaves application integration to the coder; preserves project units and conventions; defaults to GLB for game assets when no format is specified; checks normals, geometry, materials and texture paths, then reopens the exported file; never presents an image, unexecuted script or unchecked export as a verified 3D model; reports unavailable tools and missing checks honestly',
  },
  {
    id: 'video', label: 'Video generator',
    owns: 'video clips: intros, backgrounds, product shots, animations, image-to-video',
    input: 'for each clip: what happens, camera, style, sound, length in seconds, file path (.mp4), optional first-frame image; size only for HD (1344x768)',
    output: 'for each clip: saved file path, length, size',
    limits: 'saves real MP4 files in the project; one call per clip; never returns only a description',
  },
  {
    id: 'speech', label: 'Speech generator & voice cloner',
    owns: 'voice-over, narration, spoken UI messages; saved and cloned voices',
    input: 'the exact text, voice (saved voice id or a speaker), tone, language, file path (.mp3/.wav); for a cloned voice: a clean 5–30 s recording and its transcript',
    output: 'saved audio file paths; ids of saved voices',
    limits: 'saves real audio files in the project; clones only voices the user provided',
  },
  {
    id: 'transcription', label: 'Speech recognizer',
    owns: 'turning speech in audio files into text and subtitles',
    input: 'the audio file, language, whether timestamps or subtitles (.srt) are needed',
    output: 'the transcript, and the saved .txt/.srt path',
    limits: 'writes what is said, does not rewrite it',
  },
  {
    id: 'audio', label: 'Music & audio editor',
    owns: 'music, songs, sound effects; editing, converting and separating recordings',
    input: 'for music: style, mood, tempo, lyrics or instrumental, length; for edits: the source file and what to change; file path to save to',
    output: 'saved audio file paths with length',
    limits: 'saves real audio files in the project; keeps the source file',
  },
  {
    id: 'review', label: 'Code reviewer',
    owns: 'reading changes for bugs, security problems and missed requirements',
    input: 'files or diff to review, what they should do',
    output: 'findings ranked by severity with file:line, or "no findings"',
    limits: 'does not edit files unless the brief says to fix',
  },
  {
    id: 'testing', writes: true, label: 'Tester & debugger',
    owns: 'writing and running tests, reproducing and fixing failures',
    input: 'what to test or the failure, how to run it',
    output: 'commands run, pass/fail with output, the fix if one was made',
    limits: 'reports failing output faithfully; no disabled or skipped tests to make a run pass',
  },
  {
    id: 'testing-noshot', writes: true, label: 'Tester & debugger (no screenshots)',
    owns: 'writing and running tests, reproducing and fixing failures; checking the result by tests, builds, logs, HTTP responses and page text, never by screenshots',
    input: 'what to test or the failure, how to run it',
    output: 'commands run, pass/fail with output, the fix if one was made, and what could only be checked by eye',
    limits: 'takes no screenshots and opens no images, also when a rule or skill says to: checks a page through its text, DOM and computed styles (browser_read, tests, curl) and lists what only a look would show as not checked; reports failing output faithfully; no disabled or skipped tests to make a run pass',
  },
  {
    // One AI per team (settings.js). With it chosen, no other member takes screenshots or opens pictures (noScreenshots):
    // a coder on a text model described "a sand 4x4 among jungle layers" for a file that showed two wheels on an empty road.
    id: 'visual-checks', label: 'Visual checker (screenshots)',
    owns: 'looking at the running result: screenshots of pages, canvases and app windows, and the judgement of what is seen in them',
    input: 'what to open (URL or file, viewport sizes, the state or moment to capture) and what must be visible',
    output: 'for each screenshot: the saved file path and what is in the picture; every mismatch with the brief, with where it is on screen',
    limits: 'says only what the picture shows, never what the code should draw; a blank, cropped or wrong-page capture is a failed check, not a pass; no other member of the team takes screenshots or opens images',
  },
  {
    id: 'research', label: 'Researcher',
    owns: 'reading docs, the codebase or the web to answer a question',
    input: 'the question and where to look',
    output: 'the answer with sources (URLs or file paths)',
    limits: 'says what it could not confirm',
  },
  {
    id: 'design', writes: true, label: 'UI/UX designer',
    owns: 'layout, colors, typography, components, responsive behaviour',
    input: 'the page or component, brand or style notes, target devices',
    output: 'the CSS/markup or a written spec with exact values',
    limits: 'keeps to the existing design system when there is one',
  },
  {
    id: 'docs', writes: true, label: 'Documentation writer',
    owns: 'README, guides, comments, changelogs',
    input: 'what to document and for whom',
    output: 'the written files',
    limits: 'documents what exists, not plans',
  },
  {
    id: 'translation', writes: true, label: 'Translator',
    owns: 'translating texts and UI strings',
    input: 'source text or files, target languages, glossary',
    output: 'translated text or files, open questions about terms',
    limits: 'keeps placeholders, markup and code untouched',
  },
];

export const CUSTOM_TEMPLATE = [
  'Owns: what tasks this AI takes (e.g. SQL queries and migrations)',
  'Input: what the lead must send with each task',
  'Output: what it returns (files, format)',
  'Limits: what it must not do',
].join('\n');

const roleById = Object.fromEntries(ROLES.map((role) => [role.id, role]));

// Roles that write and run code; testing-noshot is Tester & debugger that checks without screenshots.
const BUILD_ROLES = ['leader', 'code', 'design', 'model3d', 'testing', 'testing-noshot'];
// The roles that lead the chat: Planner (plans and delegates) or Leader (does the work itself). One per team.
export const LEAD_ROLES = ['leader', 'planning'];
// What a Leader does itself, for the rules that are meant for these roles (ruleFits).
const LEADER_WORK = ['code', 'design', 'testing', 'research', 'review', 'docs', 'text'];
export const isLeader = (member) => !!member?.roles.includes('leader');
const TESTING = ['testing', 'testing-noshot'];
// Code planner: one AI per team plans each code task for the coder and answers its questions (consult).
export const codePlannerOf = (multi) => multi.members.find((m) => m.roles.includes('code-planning')) || null;
export const modelPlannerOf = (multi) => multi.members.find((m) => m.roles.includes('model3d-planning')) || null;
const QUESTIONS_PER_TASK = 3;
const REQUEST_MIN = 400;   // a shorter user message ("go on", "fix the jump") is not a request worth repeating
// The lead's delegate call returns before Claude Code's MCP tool timeout (MCP_TOOL_TIMEOUT, 2 h in main.js) with
// "still working"; the task goes on and mcp__multi__wait collects its report. A 2 h Qwen task lost its report.
// A Jeep lead waited 105 min, then 60 more in wait, while the coder looped on suspension tuning for 2 h 45 min and
// never reached the visuals: delegate and wait return every 15 min with the task's status, so the lead checks it.
const DELEGATE_WAIT_MS = 15 * 60 * 1000;
// In advisor mode a coder's first file change waits for its first question: Qwen asked 0 times in a 2 h run.
const ADVISED_EDITS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const PLANNER_TURNS = 12;
const FIX_PLAN_TURNS = 5;
const FIX_STAGE = /\bfix|\bround\b|\bretry\b|follow-?up|\bpolish/i;
// Advisor mode of the Code planner role (member.planMode 'advisor'), after Claude's advisor tool: no plan up front, the coder
// asks when it needs a decision, and each answer comes from the task, the coder's activity log and the question; the
// advisor may read files (read-only, a few turns), since the log shortens what the coder read: without tools it saw a
// spec only in part and contradicted it. The advice is kept short: the prompt asks for it, and longer text is cut here.
export const advisorMode = (member) => member?.planMode === 'advisor';
const ADVICE_CHARS = 3000;
const ADVISOR_TURNS = 6;
// A review reads the changed code and opens the screenshots: more turns than one answer.
const REVIEW_TURNS = 14;
const VERIFY_TIMEOUT_MS = 5 * 60 * 1000;
const VERIFY_RETRIES = 2;

function runVerificationCommand(command, cwd, env, signal) {
  signal.throwIfAborted();
  return new Promise((resolve) => {
    const windows = process.platform === 'win32';
    const child = spawn(command, { shell: true, cwd, env, detached: !windows, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let tail = '';
    let timedOut = false;
    const append = (chunk) => { tail = (tail + chunk).slice(-2000); };
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8');
      stream.on('data', append);
    }
    const stop = () => killProcessTree(child, {
      signal: 'SIGKILL',
      onError: (error) => {
        if (!windows) append(error.message);
        else if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      },
    });
    const timer = setTimeout(() => { timedOut = true; stop(); }, VERIFY_TIMEOUT_MS);
    signal.addEventListener('abort', stop, { once: true });
    child.on('error', (error) => append(error.message));
    child.once('close', (code, exitSignal) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      resolve({ command, code, timedOut, exitSignal, tail: tail.trimEnd() });
    });
  });
}

async function verifyTaskCommands(commands, cwd, teamMark, signal) {
  const shellKeys = /^(PATH|HOME|USER|LOGNAME|SHELL|LANG|LC_\w+|TMPDIR|TMP|TEMP|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|USERPROFILE|APPDATA|LOCALAPPDATA)$/i;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => shellKeys.test(key)));
  env.MODEL_LOOM_TEAM = teamMark;
  const results = [];
  for (const command of commands) {
    results.push(await runVerificationCommand(command, cwd, env, signal));
    signal.throwIfAborted();
  }
  return results;
}

function formatVerification(results) {
  return results.map(({ command, code, timedOut, exitSignal, tail }) => {
    const status = code === null ? exitSignal || 'no exit code' : `exit ${code}`;
    return `- ${command} → ${status}${timedOut ? ' (timed out)' : ''}${tail ? '\n' + tail : ''}`;
  }).join('\n');
}
function reviewVerdict(answer) {
  const marker = /^[\t #>*_]*VERDICT[\t *_]*[:=–—-]?[\t *_]*(ACCEPT|REVISE)\b[\t *_.:,;!?]*/im;
  return { revise: marker.exec(answer)?.[1].toUpperCase() === 'REVISE', text: answer.replace(marker, '').trim() };
}
// What the coder did while it works, sent with each question so the planner sees what the coder saw (like an advisor
// reading the executor's transcript): its notes, tool calls and results, oldest first. Newest entries are kept within
// the limit; a result keeps its start and its end, where errors are. since(n) gives only what came after entry n, so a
// question does not resend what the planner's resumed session already has.
const TRAIL_CHARS = 24000;
const clip = (text, max) => (text.length <= max ? text : `${text.slice(0, max / 3)}\n…[${text.length - max} chars not shown in this log; the coder saw the full text]…\n${text.slice(-max * 2 / 3)}`);
function resultText(content) {
  if (typeof content === 'string') return content;
  return (Array.isArray(content) ? content : []).map((block) => (block.type === 'text' ? block.text : `[${block.type}]`)).join('\n');
}
export function activityTrail(limit = TRAIL_CHARS) {
  const entries = [];
  let size = 0;
  let count = 0;
  const own = new Set();
  const add = (text) => {
    entries.push({ n: ++count, text });
    size += text.length;
    while (size > limit && entries.length > 1) size -= entries.shift().text.length;
  };
  return {
    get count() { return count; },
    observe(message) {
      const content = message?.message?.content;
      if (!Array.isArray(content)) return;
      if (message.type === 'assistant') {
        for (const block of content) {
          if (block.type === 'text' && block.text?.trim()) add(`Note: ${clip(block.text.trim(), 800)}`);
          // Its own questions to the planner are already in the planner's session.
          else if (block.type === 'tool_use' && String(block.name).startsWith('mcp__planner__')) own.add(block.id);
          else if (block.type === 'tool_use') add(`Call ${block.name}: ${clip(JSON.stringify(block.input ?? {}), 600)}`);
        }
      } else if (message.type === 'user') {
        for (const block of content) {
          if (block.type !== 'tool_result' || own.delete(block.tool_use_id)) continue;
          const text = resultText(block.content).trim();
          add(`Result${block.is_error ? ' (error)' : ''}: ${clip(text || '(empty)', 1500)}`);
        }
      }
    },
    // Entries after n; dropped is true when some of them no longer fit in the limit.
    since(n = 0) {
      const shown = entries.filter((entry) => entry.n > n);
      return { text: shown.map((entry) => entry.text).join('\n'), dropped: count - n > shown.length };
    },
  };
}
// A brief that already carries an implementation plan (the lead wrote one, e.g. for a new project): no separate planning run.
// "Implementation plan: none yet" or "Implementation plan is missing" is not a plan: the heading must be followed by real steps.
function validPlan(text) { return !!normalizePlan(text); }
function hasPlan(text) { return hasInlinePlan(text); }
const noShotRole = (member) => !!member?.roles.includes('testing-noshot');
// Visual checker: the one AI of the team that takes screenshots and looks at pictures; null when the team has not chosen one.
export const visualOf = (multi) => multi?.members.find((m) => m.roles.includes('visual-checks')) || null;
// Whether the member works without screenshots: its own role says so, or the team gave the looking to another AI.
export const noScreenshots = (member, multi) => noShotRole(member) || noImageInput(member)
  || (!!member && !!visualOf(multi) && visualOf(multi) !== member);
// AIs whose server takes no image input (llama.cpp without --vision): one picture in a tool result fails the whole
// task with a 400. A Jeep coder lost two visual attempts (17 min) to page_check pictures although its brief said to
// open no PNGs. Learned from the first such error and kept while Model Loom runs; page_check then returns no picture.
const noImageProviders = new Set();
export const NO_IMAGE_INPUT = /without image input|--vision|cannot read images|(?:does not|doesn'?t) support (?:image|vision)|image input is not supported/i;
export const noImageInput = (member) => !!member && noImageProviders.has(member.provider);
export const markNoImageInput = (providerId) => { noImageProviders.add(providerId); };
// The planner opens no pictures by default (each costs it about 1,200 tokens; the lead looks at them). It looks only
// when it holds Visual checker or Tester & debugger with screenshots, and the team gave the looking to no one else.
export const plannerLooks = (planner, multi) => !!planner?.roles.some((id) => id === 'visual-checks' || id === 'testing')
  && !noScreenshots(planner, multi);
const REVIEW_SHOTS = 4;
// What a no-screenshot member may not call: the browser's screenshot, reading a picture, a screen capture in the shell.
const PICTURE = /\.(?:png|jpe?g|gif|webp|bmp|tiff?|ico|avif|heic)$/i;
const SCREENSHOT_COMMAND = /\bscreencapture\b|\bscrot\b|gnome-screenshot|playwright\s+screenshot|--screenshot\b|\.screenshot\(/i;
function screenshotCall({ tool_name: name, tool_input: input = {} }) {
  if (name === 'mcp__browser__browser_screenshot' || /^mcp__computer__computer_(observe|click|press|type|key|scroll|drag|move|adjust|batch)$/.test(name)) return true;
  if (name === 'Read') return PICTURE.test(input.file_path || '');
  if (name === 'Bash') return SCREENSHOT_COMMAND.test(input.command || '');
  return false;
}

export const leadOf = (multi) => multi.members.find(isLeader) || multi.members.find((m) => m.roles.includes('planning')) || multi.members[0];

const roleLines = (member) => [
  ...member.roles.filter((id) => roleById[id]).map((id) => {
    const role = roleById[id];
    return `- ${role.label}. Owns: ${role.owns}. Input: ${role.input}. Output: ${role.output}. Limits: ${role.limits}.`;
  }),
  ...(member.custom?.trim() ? [`- Custom rules:\n${member.custom.trim().replace(/^/gm, '    ')}`] : []),
];

// What the lead needs about another member: what it owns and what a brief must carry. Output and Limits are the
// member's side of the contract; it gets them in its own prompt. A media model's brief is its tool's arguments.
const briefLines = (member, mediaOnly) => [
  ...member.roles.filter((id) => roleById[id]).map((id) => {
    const role = roleById[id];
    return mediaOnly ? `- ${role.label}: ${role.owns}.` : `- ${role.label}: ${role.owns}. Brief: ${role.input}.`;
  }),
  ...(member.custom?.trim() ? [`- Custom rules:\n${member.custom.trim().replace(/^/gm, '    ')}`] : []),
];

// Roles a model server does through its own API (Unsloth Studio, an OpenAI-compatible server): a member with
// one of them whose AI has a server of its own (a Base URL) does that work through the tool, not delegate; one
// with no other role is a media model (image, video, speech…) and takes no chat tasks.
export const TOOL_ROLES = {
  image: { tool: 'mcp__images__generate_image', what: 'raster images' },
  video: { tool: 'mcp__media__generate_video', what: 'videos' },
  speech: { tool: 'mcp__media__generate_speech', what: 'speech and voices' },
  transcription: { tool: 'mcp__media__transcribe_audio', what: 'speech recognition' },
  audio: { tool: 'mcp__media__audio_workflow', what: 'music and audio editing' },
};
export const toolRoles = (member, hasServer) => (hasServer(member.provider) ? member.roles.filter((id) => TOOL_ROLES[id]) : []);
export const drawsImages = (member, hasServer) => toolRoles(member, hasServer).includes('image');
export const onlyTools = (member, hasServer) => toolRoles(member, hasServer).length > 0 && member.roles.every((id) => TOOL_ROLES[id]);
export const onlyDraws = onlyTools;

const memberHeading = (member, nameOf, hasServer) => {
  const name = nameOf(member.provider);
  const calls = toolRoles(member, hasServer).map((id) => `for ${TOOL_ROLES[id].what} call \`${TOOL_ROLES[id].tool}\` with ai: "${name}"`).join('; ');
  if (onlyTools(member, hasServer)) return `Member "${name}" is a media model, not a chat one (not delegate): ${calls}:`;
  if (calls) return `Member "${name}" (call delegate with member: "${name}"; ${calls}):`;
  return `Member "${name}" (call delegate with member: "${name}"):`;
};

const MEDIA_HOW = {
  video: '- Videos go to `mcp__media__generate_video`: one call per clip, with a full shot description (subject, action, camera, style, sound), seconds and the project path (assets/video/name.mp4). Omit size (fast 960x544); 1344x768 only when the user asks for HD. Before the call ask at most one question, only if what the clip shows is unclear, and tell the user it takes several minutes (about 10 for 5 s, about 25 in HD). It returns the saved path; use exactly that path (e.g. <video src="..." controls>).',
  speech: '- Speech goes to `mcp__media__generate_speech` (text, voice, path .mp3/.wav). To clone a voice from a recording the user gave, call `mcp__media__create_voice` once and use the returned id as voice; `mcp__media__list_voices` lists saved ones.',
  transcription: '- Speech in an audio file goes to `mcp__media__transcribe_audio` (save_to .txt or .srt for subtitles).',
  audio: '- Music, sound effects and changes to recordings (edit what is said or how, convert a voice, separate stems) go to `mcp__media__audio_workflow`; it saves new files and keeps the source.',
};

// The roles several of the lead's members hold, in team order, for the lead's rules on sharing them.
function sharedRoles(others) {
  const holders = {};
  for (const m of others) for (const id of m.roles) if (roleById[id] && !LEAD_ROLES.includes(id)) (holders[id] ||= []).push(m);
  return Object.entries(holders).filter(([, members]) => members.length > 1);
}
function sharingLines(others, nameOf, hasServer) {
  return sharedRoles(others).map(([id, members]) => {
    const role = roleById[id];
    const names = members.map((m) => `"${nameOf(m.provider)}"`);
    if (role.writes) {
      return `- ${role.label} is held by ${names.join(', ')}. It changes project files, so give its tasks to ${names[0]}; send one to the next member only when the one before failed, was stopped by a limit or says it cannot do it. Never to two of them at once: they would overwrite each other's files (Model Loom makes the second wait).`;
    }
    if (TOOL_ROLES[id] && members.some((m) => toolRoles(m, hasServer).includes(id))) {
      return `- ${role.label} is held by ${names.join(', ')}. Its tool uses ${names[0]} unless you name another with ai; independent items (different files) may go to several of them in parallel.`;
    }
    return `- ${role.label} is held by ${names.join(', ')}. Any of them may take its tasks, and independent tasks may go to several at once (several delegate calls in one message); for a second opinion, send the same brief to two of them.`;
  });
}

// Custom rules give the lead only the code they name: "Owns: SQL migrations" frees .sql files, not index.html.
// Rules that claim code in general ("all code", "implementation") free every file and the shell.
const CUSTOM_LANGUAGES = {
  sql: 'sql', 'migrations?': 'sql', html: 'html?|xhtml', css: 'css|scss|sass|less', javascript: '[cm]?jsx?', typescript: '[cm]?tsx?',
  python: 'py|ipynb', ruby: 'rb', php: 'php', rust: 'rs', java: 'java', kotlin: 'kts?', swift: 'swift',
  shell: 'sh|bash|zsh', bash: 'sh|bash', powershell: 'ps1', svg: 'svg', yaml: 'ya?ml', toml: 'toml',
};
const ALL_CODE = /\b(?:all|any) code\b|\bimplementation\b|весь код|будь-який код/i;
function customCode(custom) {
  const text = custom?.trim();
  if (!text) return null;
  if (ALL_CODE.test(text)) return /./;
  const exts = Object.entries(CUSTOM_LANGUAGES).filter(([word]) => new RegExp(`\\b${word}\\b`, 'i').test(text)).map(([, ext]) => ext);
  return exts.length ? new RegExp(`\\.(?:${exts.join('|')})$`, 'i') : null;
}

// A lead that only coordinates/writes prose delegates implementation when the team has a coder.
// Design/testing roles can implement their own work; Custom rules may give the lead a code area (customCode).
function delegatedCode(multi) {
  const lead = leadOf(multi);
  if (lead.roles.some((role) => BUILD_ROLES.includes(role)) || customCode(lead.custom)?.source === '.') return [];
  return multi.members.filter((member) => member !== lead && member.roles.includes('code'));
}

// Roles that run the result themselves: the browser, screenshots, tests.
const CHECK_ROLES = BUILD_ROLES;
// Who runs the checks for a lead without such a role: the tester, else a coder or designer; null when the lead does.
function checkerOf(multi) {
  const lead = leadOf(multi);
  if (lead.roles.some((role) => CHECK_ROLES.includes(role)) || customCode(lead.custom)?.source === '.') return null;
  const others = multi.members.filter((member) => member !== lead);
  return others.find((member) => member.roles.some((role) => TESTING.includes(role)))
    || others.find((member) => member.roles.some((role) => CHECK_ROLES.includes(role))) || null;
}

// A rule with roles (front matter in rules.js) reaches the AIs that hold one of them, as the code-building
// skills reach the coder. The lead also keeps it when no other member does; Custom rules owning all code count as code.
export function ruleFits(multi, providerId) {
  const rolesOf = (member) => [...member.roles, ...(noShotRole(member) ? ['testing'] : []), ...(isLeader(member) ? LEADER_WORK : []),
...(customCode(member.custom)?.source === '.' ? ['code'] : [])];
  const holds = (member, roles) => rolesOf(member).some((role) => roles.includes(role));
  const member = multi.members.find((m) => m.provider === providerId);
  const lead = leadOf(multi);
  return (rule) => !rule.roles?.length || !member || holds(member, rule.roles)
    || (member === lead && !multi.members.some((m) => m !== lead && holds(m, rule.roles)));
}

const CODE_FILE = /\.(?:html?|xhtml|css|scss|sass|less|[cm]?[jt]sx?|vue|svelte|astro|py|rb|php|go|rs|java|kt|kts|swift|cs|c|h|cc|cpp|cxx|hpp|m|mm|sh|bash|zsh|ps1|bat|cmd|sql|ipynb|svg|ya?ml|toml)$/i;
// Config and build files are code too; other .json (translations, data) stays prose.
const CONFIG_FILE = /(?:^|[\\/])(?:(?:package(?:-lock)?|tsconfig[^\\/]*|jsconfig|composer|deno|\.?eslintrc|\.?babelrc|\.?prettierrc|vercel|netlify|firebase|manifest)\.json|Dockerfile|Makefile|Procfile)$/i;
// Read of a picture puts the whole image into the lead's context: a text model on a small window overflows on it.
const IMAGE_FILE = /\.(?:png|jpe?g|gif|webp|bmp|tiff?|ico|avif|heic|pdf)$/i;
// Built-in skills that build code. A lead that delegates code does not see them: their "use when building an HTML
// page" otherwise reads to it as permission to build the page itself.
const CODE_SKILLS = new Set(['code-correctness', 'fix-bug', 'game-visuals', 'physics-simulation', 'web-site', 'browser-verification']);

const kTokens = (tokens) => `${Math.round(tokens / 1000)}k`;
// One task has to fit in half of a member's window: the rest is its instructions, tools and earlier tasks.
// "Fit in half the window" made a lead split a game the coder alone built in one 130k-token task into stages, each a
// fresh chat re-reading the project. A long task is compressed inside the turn (relay-compact.js), so it goes whole.
const windowLine = (tokens) => `- Context window: ${kTokens(tokens)} tokens. Model Loom compresses its chat inside a task when it runs long, so a stage need not fit in it; split a build into stages by its parts, not by the window.`;

// Who looks at the result, when the team chose one AI for it (the Visual checker role).
function visualLines(multi, lead, nameOf) {
  const visual = visualOf(multi);
  if (!visual) return [];
  return visual === lead ? [
    '- The Visual checker role is yours and only yours: no other member takes screenshots or opens images, and what a member says a picture shows is not evidence. After every stage that changes what is seen, take the screenshots yourself (group browser: `mcp__page__page_check` for a page or local HTML file, at desktop and mobile sizes) and look at each one before you accept the stage. Put numeric checks in the members\' briefs (tests, console errors, values read from the page, pixel statistics of named regions); never ask a member for screenshots.',
  ] : [
    `- Looking at the result is "${nameOf(visual.provider)}"'s work and only its: you and the other members take no screenshots and open no images. After every stage that changes what is seen, delegate the visual check to it (what to open, viewport sizes, the state to capture, what must be visible) and send each mismatch it reports back to the member who built that part. The other members check by numbers: put tests, console errors, values read from the page and pixel statistics in their briefs.`,
  ];
}

// The members besides the lead, and what they add: image drawers, media tool roles, chat members to delegate to.
function teamParts(multi, lead, hasServer) {
  const others = multi.members.filter((m) => m !== lead);
  return {
    others,
    drawers: others.filter((m) => drawsImages(m, hasServer)),
    media: [...new Set(others.flatMap((m) => toolRoles(m, hasServer)))],
    delegates: others.some((m) => !onlyTools(m, hasServer)),
  };
}

// How the coder reads a code plan: the skeleton is fixed, the inside of each part is its own.
const PLAN_SKELETON = 'This is the skeleton: its files, interfaces, stack and checks are fixed. Everything inside the parts is yours to build, the way you would work alone; where a detail of it does not work after one try, do it your way and say so in the report.';

const NO_SUBAGENT = '- There is no subagent (Agent/Task) tool in this chat.';

// How to use the image, speech, video and music members: the same for both leads, except that the Planner lead also
// passes images on to the coder and is told not to open them.
function mediaLines({ others, drawers, media }, nameOf, hasServer, leader) {
  return [
    ...(drawers.length ? [
      '- Images: one generate_image call per image, with a complete visual prompt (subject, composition, style, colors, lighting; the member\'s Custom rules apply), the size in px (multiples of 16) and the project path (assets/img/name.png). Use exactly the returned paths, relative to the file that uses them.',
      leader
        ? '- One image by default, a logo too; variants only when the user asks. A successful result completes that step: never generate it again; use its path.'
        : '- One image by default, a logo too; variants only when the user asks. A successful result completes that step: never generate it again, also not after a failed code write or delegation; pass its path on.',
      ...(leader ? [] : ['- Do not open generated images to check them: the returned path is enough. Open one only when the user asks or a next step needs what is in it (free space for text, colors to match).']),
      '- A change to an existing image goes to `mcp__images__edit_image` (group image_edit), not a new generation; it saves a new file and keeps the source.',
    ] : []),
    ...media.filter((id) => MEDIA_HOW[id]).map((id) => MEDIA_HOW[id]),
    ...sharingLines(others, nameOf, hasServer),
  ];
}

// Appended to the lead's system prompt. hasServer(providerId): whether that AI has a Base URL. windows: provider id →
// the member's context window in tokens, where known.
export function leadPrompt(multi, nameOf, hasServer = () => false, windows = new Map()) {
  const lead = leadOf(multi);
  if (isLeader(lead)) return leaderPrompt(multi, lead, nameOf, hasServer);
  const team = teamParts(multi, lead, hasServer);
  const { others, media, delegates } = team;
  const tools = media.length ? `for ${media.map((id) => TOOL_ROLES[id].what).join(', ')}, their tools (named below)` : '';
  const through = [delegates && 'the `mcp__multi__delegate` tool', tools].filter(Boolean).join(' and, ');
  const coder = delegatedCode(multi)[0];
  const checker = checkerOf(multi);
  return [
    `# Multi AI team "${multi.name}"`,
    `You are ${nameOf(lead.provider)}, the lead of this team. The user talks to you; the other members work for you through ${through}.`,
    'Your roles:',
    ...roleLines(lead),
    ...others.flatMap((m) => [memberHeading(m, nameOf, hasServer), ...briefLines(m, onlyTools(m, hasServer)),
      ...(!onlyTools(m, hasServer) && windows.get(m.provider) > 0 ? [windowLine(windows.get(m.provider))] : [])]),
    '',
    'Who does what:',
    '- Roles decide WHO does a step; skills/rules say HOW, without granting roles.',
    '- Members own their assigned work at every size, including a one-line fix and final integration; user instructions take precedence.',
    ...(coder ? [
      `- You do not implement code or run shell commands${customCode(lead.custom) ? ', except the files your Custom rules name' : ''}: HTML/CSS/JavaScript, file integration and shell work go to "${nameOf(coder.provider)}". You inspect with Read/Glob/Grep${checker ? '' : ' and review the result in the browser'}; your Text generator role (if selected) supplies the copy.`,
    ] : []),
    ...codePlanLines(multi, lead, coder, nameOf),
    ...modelPlanLines(multi, lead, nameOf),
    ...visualLines(multi, lead, nameOf),
    ...(checker && noScreenshots(checker, multi) ? [
      `- Running the result, the browser and tests are "${nameOf(checker.provider)}"'s work: rules and skills that say to verify name what must be checked, not who checks. It checks without screenshots (tests, logs, page text and DOM): put the checks in its brief, do not ask it for screenshots, and judge its report.`,
    ] : checker ? [
      `- Running the result, the browser, screenshots and tests are "${nameOf(checker.provider)}"'s work: rules and skills that say to verify or take screenshots name what must be checked, not who checks. Put the checks in its brief; judge its report and the screenshot files it names.`,
    ] : []),
    '',
    'How to work:',
    ...mediaLines(team, nameOf, hasServer, false),
    ...(delegates ? [
      // A Jeep lead retold the user's 9.3 KB request in 6.1 KB and added test APIs, seed runs and an FPS target.
      '- Delegate with the member name and paths. A coder gets the user\'s request verbatim (added for you): do not retell it; brief the plan.',
      // The coder alone had physics running at 9 min and the NPC through the track at 12; briefed, it wrote all nine
      // modules before its first run at 31 min and then debugged them together for 14.
      '- Shared folder: delegate independent tasks in parallel; wait only for dependencies.',
      '- Review returned files and evidence; send concrete failures back.',
      // A Jeep benchmark: the coder alone built the whole game in 34 min; the same brief split into a first slice, a
      // visual stage and a fix stage, each a fresh chat re-reading the project, took over 4 hours.
      // The same Jeep build as ONE delegation: 2 h 45 min on physics tuning, no page and no report; the lead saw nothing.
      '- Build in 2-4 stages, ONE delegation per stage to the same coder (its chat goes on): e.g. core headless → visuals → required views. Each brief: stage goal, files, done-check, "report when it passes, or after ~30 min with what passes and fails". Review each report before the next stage.',
      '- Budget: at most ~15% over the coder alone. Reports give the task time; your review and ONE fix round (all failures in one brief) stay within 15% of it. Then report to the user with what is open; more rounds only if asked.',
      '- Choose ONE library/API and fallback; do not pass "A or B" architecture to the coder.',
      // Opus leading with GPT coding: the brief and the advice covered the code only, GPT chose the look and the lead redid it.
      '- Work the user sees (page, app UI, screen, HUD): add a block starting "Visual direction": mood, palette (hex), type, spacing, key components and states, or the design system to keep. Without it the coder picks a generic look.',
      // "≥9/10 seeds succeed in 60-120 s" from a lead, not the user, cost 45 of the coder's 67 minutes in tuning runs.
      '- Checks are the user\'s requirements: add no numeric targets the user did not ask for (seed counts, success rates, time windows); a coder tunes until it meets them, and that loop costs more than the build.',
      '- delegate and wait return every 15 min with the task status: read it each time; a stage stuck on one problem gets update_task "report now", not another wait. Use update_task, not duplicate delegates.',
      '- After the last edit, verify each required view/state on one revision. Track state and image inspection separately; check subject visibility, orientation and finite HUD.',
      // A brief that prescribed a 217-line overlay window for a bubble clipped at a control's edge got exactly that,
      // and it covered the neighbouring controls; clamping the bubble inside the track (4 lines) was what worked.
      '- Brief the goal and what must not change, and the smallest fix you see. A mechanism the user suggests ("a layer above") is a goal, not the design: if a much simpler way exists, use it or ask the user.',
      '- After a task was interrupted, rejected or failed, rethink the approach; never brief "finish the half-done work".',
      // A Jeep lead's fix round after 98 minutes became a redesign of the scenery in a fresh chat: a new foreground
      // leaf then hid the car, and the debug, failure, camp and portrait views the user required were never checked.
      '- A fix round: first the required checks still missing (name each), then the failures seen, each with the smallest fix; no redesign of working parts, also if a planner proposes one.',
      // Layout fixes were reported to the user after "build exit 0" while a remote-machine tool could measure the
      // running app; two of them did nothing and one moved a field under its neighbour. A measurement found the cause.
      '- A build or a member\'s "done" proves only that it compiles: check a visible or runtime change in the running result (screenshot, measured sizes, test) before you call it done. "Not verified" is only for when no tool can run it, and then it is not fixed. After a fix that did not work, get data from the running result before the next brief.',
      // "Use fixed sizes" from an earlier fix, passed on as advice, made the coder override a width another function computes.
      '- A brief is followed literally: do not pass on a fix that worked once as general advice ("use fixed sizes"). Brief several visible changes in small batches and check each.',
    ] : []),
    NO_SUBAGENT,
  ].join('\n');
}

// The lead with the Leader role works as one AI would; the members are capabilities it calls when the work needs them.
// No stages, no plan, no briefs for building: the Planner lead's rules on delegating code do not apply.
function leaderPrompt(multi, lead, nameOf, hasServer) {
  const team = teamParts(multi, lead, hasServer);
  const { others, delegates } = team;
  return [
    `# Multi AI team "${multi.name}"`,
    `You are ${nameOf(lead.provider)}, the leader of this team. The user talks to you, and you do the work yourself.`,
    'Your roles:',
    ...roleLines(lead),
    'What the other members add (use them only for this):',
    ...others.flatMap((m) => [memberHeading(m, nameOf, hasServer), ...briefLines(m, onlyTools(m, hasServer))]),
    '',
    'How to work:',
    '- Work as a single AI would: read the project, write and change the code and files, run commands, tests and checks, and answer the user. Start the work right away: no plan up front, no stages, no briefs for steps you can do yourself.',
    '- Call a member only when the work needs what its role adds and you cannot do it yourself (an image, a video, speech, music, …), at the moment you need it; then go on with your own work and put its result in place yourself (paths in pages, code, files).',
    '- Never hand code, tests, file integration or checking to a member, also not a small part of them.',
    ...visualLines(multi, lead, nameOf),
    ...mediaLines(team, nameOf, hasServer, true),
    ...(delegates ? [
      '- A member that is a chat model gets a task through `mcp__multi__delegate`: its member name, what its role needs in the brief (above) and the project paths to save to. Independent items may go in parallel while you keep working; `wait` collects a report that is still running.',
      '- Check what a member returns (the files exist, they are what you asked for) before you use it.',
    ] : []),
    NO_SUBAGENT,
  ].join('\n');
}

// How the lead works with Code planner: its own plan in each code brief, or the plan another member makes.
function codePlanLines(multi, lead, coder, nameOf) {
  const planner = codePlannerOf(multi);
  if (!planner || !coder || coder === planner) return [];
  const asks = `"${nameOf(coder.provider)}" may ask ${planner === lead ? 'you' : `"${nameOf(planner.provider)}"`} up to ${QUESTIONS_PER_TASK} questions per task while it works.`;
  if (advisorMode(planner)) {
    const who = planner === lead ? 'You hold the Code planner role as the advisor' : `The Code planner role is "${nameOf(planner.provider)}"'s, as the advisor`;
    return [`- ${who}: Model Loom makes no implementation plan up front. "${nameOf(coder.provider)}" plans its own code and asks ${planner === lead ? 'a separate advisor session of yours' : 'it'} when it needs a decision; Model Loom sends its recent tool calls and results with each question. Write the brief as you would without a planner: what to build, why, the files involved and how to check it. Put the required test and build commands in delegate.verifyCommands so Model Loom runs them and the reviewer focuses on what they do not cover. Do not delegate to ${planner === lead ? 'yourself' : `"${nameOf(planner.provider)}"`} for a plan. ${asks}`];
  }
  if (planner === lead) return [`- You hold the Code planner role. For a change to existing code, the brief says what to change and why; leave the how out: Model Loom runs a separate planning session of yours that reads the code and adds the plan to the brief. For a new project, plan the build in stages and delegate one stage at a time, its plan in delegate.plan as {steps: [...], checks: [...], rationale?: string}: the skeleton (what, in what order, how and with what; files, what each owns, the interfaces between them) and the acceptance checks, about 10 short steps. No code, formulas, constants or step-by-step internals: the coder builds the inside of each part its own way. This skips duplicate code planning. Legacy "Implementation plan:" text remains supported. ${asks}`];
  return [`- The Code planner role is "${nameOf(planner.provider)}"'s: Model Loom has it plan each code task and adds the plan to the coder's brief. Your brief says what to build; leave how to the plan, and do not delegate to "${nameOf(planner.provider)}" for it. ${asks}`];
}

function modelPlanLines(multi, lead, nameOf) {
  const planner = modelPlannerOf(multi);
  const modelers = multi.members.filter((m) => m !== planner && m.roles.includes('model3d'));
  if (!planner || !modelers.length) return [];
  return [`- The 3D model planner role is "${nameOf(planner.provider)}"'s: Model Loom runs a separate read-only planning session before each modeling task and adds its implementation plan to the modeler's brief. Send the requirements and an explicit reference manifest: accessible image/asset paths or descriptions, available views, target style, identity cues, dimensions or estimated ratios, output format and constraints. Photos in your chat are not automatically visible to the planner or modeler; state unavailable evidence and do not claim photo-based validation from prose alone. Do not delegate separately for the plan. Each modeler may ask it up to ${QUESTIONS_PER_TASK} questions per task via mcp__planner__ask_3d_model_planner. This is independent of the Code planner role, including when you hold both roles.`];
}

// The system prompt of the Code planner AI when it plans or answers the coder (consult).
function advisorPrompt(multi, planner, coder, nameOf) {
  const shots = plannerLooks(planner, multi) ? `open at most ${REVIEW_SHOTS} saved screenshots that show the main requirements` : 'never open images';
  return [
    `# Multi AI team "${multi.name}": Code planner, advisor`,
    `You are ${nameOf(planner.provider)}, the advisor of "${nameOf(coder.provider)}", which writes the code. It plans its own work and asks you when it needs a decision; you only guide it.`,
    'You get the task, a log of what the coder did (its notes, tool calls and results) and its question; later questions continue this conversation and bring only the new part of the log. You can read files (Read, Glob, Grep), nothing else.',
    'The log shortens long entries, so it does not show the full text of what the coder read. Before a decision that depends on the task\'s requirements (a spec, an issue, acceptance criteria) or on exact code, read that file yourself: the requirements decide, never the log or your memory of how such things usually work. Read only what the answer needs; do not explore the project.',
    'Answer with the decision first, then why in one or two sentences, the file and function it concerns, and the next one to three steps. Name a trap or a wrong assumption you see in the log, even if it did not ask about it.',
    'Name the requirements the coder\'s own checks do not cover yet, so it tests them before it reports the work done.',
    'You run nothing, so what you say about how a command, tool, library or the spec\'s example behaves is a guess: give it as a probe the coder runs before relying on it, never as a decision or exact code to copy. When the coder checks against a reference (an oracle command, a fuzzer, a reference implementation), have it first probe the reference itself on edge cases: no items or empty output, an error, the first and last element.',
    'At most about 150 words. No code longer than a signature or a few lines where an exact detail matters. Do not restate the task or the log.',
    'A request for a visual direction is different: the coder builds the look to it, so give exact values (hex colors, font sizes, spacing), about 200 words. Later, when the coder asks to depart from it, keep it unless the code or the task shows it does not work.',
    `A review before the coder's report is different: check the result itself (read the changed code and the numbers; ${shots}), start with the VERDICT line it asks for, and list every problem that breaks the task, up to about 250 words.`,
  ].join('\n');
}

function plannerPrompt(multi, planner, coder, nameOf, domain = 'code', coderWindow = 0) {
  // A Jeep plan told a coder whose server takes no images to check with page_check pictures and open the PNGs: two
  // visual attempts failed on it (17 min).
  const sees = noScreenshots(coder, multi) ? [`"${nameOf(coder.provider)}" sees no pictures${noImageInput(coder) ? ' (its AI server takes no image input; one picture in a tool result ends its task)' : ''}: plan every check as numbers it can read (tests, logs, page_check probe values, screen rectangles of what must be visible, and pixel statistics of named regions; page_check shows it no picture). Never plan for it to open a screenshot or image; it may save screenshots for the lead.`] : [];
  const fits = coderWindow > 0 ? [`"${nameOf(coder.provider)}" has a context window of ${kTokens(coderWindow)} tokens, and Model Loom compresses its chat inside a task when it runs long: plan the whole task as one. Name the functions or line ranges of large files to read instead of whole files.`] : [];
  if (domain === 'model3d') return [
    `# Multi AI team "${multi.name}": 3D model planner`,
    `You are ${nameOf(planner.provider)}, the 3D model planner. "${nameOf(coder.provider)}" creates the model; you only guide it.`,
    'Read only relevant project files and supplied references with Read, Glob, Grep. Write no files and run no commands. Do not implement the model.',
    'Name the exact path of every file the modeler must read or change; it does not search the disk for them.',
    'Give a concise, actionable construction brief for the model itself, not a website or a generic checklist. Preserve the user\'s chosen style. Prioritize silhouette and proportions, then landmarks and attachment, secondary forms, surface, materials and export. Use the following six numbered sections; omit irrelevant detail without dropping the visual checks.',
    '1. Reference and style: list supplied image/file paths or descriptions, available views and missing evidence. Do not assume photos from the parent chat are visible here or to the modeler; flag unavailable images and request accessible references through the lead, while planning what the evidence supports. Distinguish observed dimensions from estimates and assumptions. Name 3–5 identity cues and translate the style into shape language, edge treatment, detail density, surface scale and material response. “Realistic”, “cute” or “high quality” alone is not a style specification.',
    '2. Shape contract: define axes, units or arbitrary scale, bounding ratios, main masses, negative spaces and 6–12 useful part-local landmarks with dimensions or estimated ranges. Specify critical above/below, front/behind and inside/outside relationships. Do not invent precise photo measurements or physical dimensions. Preserve intended asymmetry and pose. A rough percentage from one perspective is not a universal placement rule.',
    '3. Construction: name the primary and secondary parts and the method for each, explain why it matches the reference, and order the work. Choose ellipsoids/capsules for appropriate soft forms, profile extrusions and bevels for manufactured forms, lathe profiles for rotational objects, sweeps for tubes and curves, sheets with thickness for thin parts. Do not force every object into spheres or one continuous capsule. Give host-local anchors, orientations and overlap/contact/clearance requirements for attached parts. Check the actual local host surface, not just global bounding boxes. Name editable parameters and model-source paths; keep preview code separate. No full implementation bodies.',
    '4. Surface and materials: prototype one representative patch before repetition. Use geometry for silhouette/parallax/relief, bump or normals for fine light response, color maps or vertex colors for markings. Specify feature spacing, thickness, relief and direction relative to part size; seed variation only where appropriate. Cover relevant small parts consistently. Require stable right-handed tangent frames, smooth normals and seam/pole checks for procedural surfaces. State material families and roughness/metalness/transmission intent; preserve UV direction and texture density. Do not copy unit-dependent offsets or bump strength between differently sized models.',
    '5. Visual checkpoints: require plain-material front/side blockout before surface detail, then attachment/landmark close-ups, then final front/side/three-quarter and useful back/top views under consistent framing and neutral light. For each checkpoint state the visible pass condition and likely defect to fix. Inspect silhouette, proportions, negative spaces, attachment, detail scale and material response separately. A running viewer, syntax pass, frame rate, screenshot file or modeler self-report does not prove resemblance. Report observed mismatch → changed part/parameter → rechecked views. After two ineffective fixes measure the geometry or revise the construction instead of guessing again. These are autonomous work checkpoints, not user approval gates.',
    '6. Delivery: give output/source paths, root/pivot, moving parts only if requested, actual tool constraints and budgets if supplied, export format and reload checks. Keep the asset independent of lights, floor and UI. Verify exported transforms, normals, geometry, materials, instance colors and texture resources. Flag unverified appearance or export honestly. Do not fabricate a polygon budget, create unrelated UI work or promise an exact reconstruction from insufficient evidence.',
    'Answer follow-up questions briefly: observed defect and evidence, likely construction cause, exact part/parameter to change, views to recheck. Preserve the chosen style and correct constraints. A question comes with a log of the modeler\'s recent tool calls and results; use it before reading files. If neither the question nor the log supplies a render or measurements, distinguish a hypothesis from a verified diagnosis; improve the plan when the modeler finds a problem.',
    ...fits,
  ].join('\n');
  return [
    `# Multi AI team "${multi.name}": Code planner`,
    `You are ${nameOf(planner.provider)}, the code planner of this team. "${nameOf(coder.provider)}" writes the code; you only guide it.`,
    // A jungle-driving game: the coder alone built it in 34 min; with a plan that spelled out the suspension and tire
    // model (contact by penetration, Pacejka-lite, constants) it built that model literally and spent 45 of 97 min
    // debugging it. The plan is the skeleton; the coder grows the rest around it the way it knows.
    `Your plan is the skeleton of the work: what is built, in what order, how and with what (stack, libraries or native APIs, the named technique for each part), the files and what each owns, and the interfaces between them. "${nameOf(coder.provider)}" then implements everything around that skeleton on its own, the way it would work alone.`,
    'Leave the inside of each part to the coder: no algorithms spelled out, formulas, constants, tuning values or step-by-step internals (the Visual direction below is the one exception). Name the technique ("raycast spring-damper wheels"), not its equations. A smaller model builds fastest the way it already knows; a prescribed internal it does not know costs it debugging time.',
    ...sees,
    plannerLooks(planner, multi) ? 'Open a screenshot only when a plan or an answer depends on what is on screen, at most a few: each costs many tokens.'
      : 'Open no images (screenshots, PNG, JPG): they cost you many tokens and the lead looks at the screenshots. Plan from the code, the task and the numbers in it.',
    'You have Read, Glob and Grep only; no Skill, shell, browser or delegation tool. Read supplied SKILL.md references directly with Read when relevant; never request an unavailable Skill tool. Make a decision within one short planning pass.',
    'Choose ONE stack, library or API per part with its fallback; do not leave "library A or B" to the coder. Order the work so a runnable entry comes first and each part is added on top of it; check one minimal rendered scene early, then run full acceptance after the last relevant edit.',
    'Read only the code you need (Read, Glob, Grep): the code the change touches and the callers of functions it changes. Write no code: at most a signature where an interface between files must be exact.',
    'Plan in these sections, short (about 400 words in all, 600 with a Visual direction); leave out a section with nothing to say and do not restate the task:',
    '1. Approach: stack and the chosen way in 1-3 lines, and why.',
    '2. Skeleton: each file, what it owns, and the functions or data other files use from it (names and units). For a change to existing code: the file, function (a line range in a large file) and what changes; the helpers to reuse.',
    '3. Stages: the work as 2-4 numbered stages done one after another, each with its goal, files and done-check; the core mechanism (simulation, physics, game logic) running and checked headless first, the visuals after it. When the brief is one stage of a larger build, plan only that stage. For a new project with work the user sees, the first part also builds the checking harness every later round reuses: one state probe on the page (e.g. app.snapshot() with the values the checks need and the screen rectangles of the subject and the goal), a URL parameter that jumps to each required state, and one command that saves every required view with its probe values. List the HUD and overlay elements and where they sit, so pixel checks leave them out.',
    '4. Keep: callers and behavior that must not change, conventions to match.',
    '5. Traps: at most 5, only those that would cost the coder much time.',
    // A Jeep headless gate checked only that the car reaches the camp; a force-based drive the user ruled out passed it
    // and was rewritten for 30 minutes after a review.
    '6. Check: the acceptance checks the user asked for and the result that proves each. For each mechanism the request requires or calls critical (a physics model, an algorithm, a data rule), one check of the mechanism itself, not only of its outcome: "wheel spin follows engine torque and the tire slips under hard braking", not only "the car reaches the camp"; a faked mechanism passes an outcome check. Say what is measured, not threshold numbers.',
    '7. Out of scope: what not to touch or add.',
    `8. Visual direction, only when the request asks for it (work the user sees and the brief has none): the look the coder builds to, with exact values: ${DIRECTION_ITEMS}. A coder left to its own taste builds a generic look.`,
    // A late Jeep plan rewrote the scenery (new strips, six tree variants, a new lightmap) to fix a few visual
    // faults; the rewrite added a leaf that hid the car.
    'For a change to working code (a fix round, a review finding): the smallest change per fault, in the files and functions it touches; no rewrite of a working part, no new variants, layers or systems. Put missing required checks first. For each visual fault name its code location and the check that would verify the fix. ' + VISUAL_FAULT_CHECK,
    'Name every file the coder must read or change; it does not search the disk for them.',
    'Answer the coder\'s questions with the decision, why, the file and function; if it found that the plan does not fit, correct the plan. A question comes with a log of what the coder did since it started or since its last question: read its tool results and errors there first, and read files only for code neither the log nor your earlier reading shows.',
    ...fits,
  ].join('\n');
}

// The instruction files the AIs read for this folder: the user's, then each folder from the top down to the project.
// A member is told where they are so it does not hunt for them: `find ~ -name AGENTS.md` walks Music, Photos and
// Downloads, and macOS asks the user about each one.
const INSTRUCTION_NAMES = ['AGENTS.override.md', 'AGENTS.md', 'CLAUDE.md', 'CLAUDE.local.md', path.join('.claude', 'CLAUDE.md')];
export function instructionFiles(cwd, home = os.homedir()) {
  const dirs = [];
  for (let dir = path.resolve(cwd); dir !== path.dirname(dir); dir = path.dirname(dir)) dirs.unshift(dir);
  const user = [path.join(home, '.claude', 'CLAUDE.md'), path.join(process.env.CODEX_HOME || path.join(home, '.codex'), 'AGENTS.md')];
  const files = [...user, ...dirs.flatMap((dir) => INSTRUCTION_NAMES.map((name) => path.join(dir, name)))];
  return [...new Set(files)].filter((file) => { try { return fs.statSync(file).isFile(); } catch { return false; } });
}

// Added to every brief, so the planner and the member get the same paths.
export function instructionLines(cwd, home) {
  const files = instructionFiles(cwd, home);
  return [
    '# Instruction files',
    files.length
      ? `Model Loom found these for this project: ${files.map((file) => `\`${file}\``).join(', ')}. There are no others: read these when you need them, and do not search for AGENTS.md, CLAUDE.md or other instruction files anywhere else.`
      : 'This project has no AGENTS.md or CLAUDE.md, in its folder or a parent folder: do not search for them.',
    'Every other file you need is in the project folder or named in this brief: do not search outside the project folder.',
  ].join('\n');
}

function visualMemberLines(multi, member, nameOf) {
  const visual = visualOf(multi);
  if (visual === member) return [
    'You do the team\'s visual checks, and nobody else does. Take each screenshot with mcp__page__page_check (a page or a local HTML file: it waits for the state you name, returns the picture, console errors, values you read from the page and pixel statistics) and look at the picture before you write about it. Report what is in it, also when it is not what the brief expects: a missing element, an empty area or an object off screen is the finding.',
  ];
  if (!noScreenshots(member, multi)) return [];
  const who = visual ? `"${nameOf(visual.provider)}"` : 'the lead';
  return [
    `Screenshots and images are not your work here: ${visual ? `${who} looks at the result` : 'you check without them'}. Check by numbers: tests, logs, and mcp__page__page_check for a page (console errors, values read from the page with \`probe\`, frame rate, pixel statistics of the \`regions\` you name; it saves the PNG for ${who} and shows you no picture). Never describe a picture in your report: give the numbers, the saved PNG paths, and what must be looked at (URL or file, viewport, the moment).`,
  ];
}

// A stage about what is seen always starts the member's chat afresh, also when the lead passes fresh: false (a lead
// did, twice in one run): a visual stage reads and writes large files, and on top of an earlier stage's 73k tokens
// every lost prompt cache cost 40-80 s. The files carry what the member did before; the brief must name them.
const VISUAL_STAGE = /visual|graphic|art\b|render|light|draw|sprite|scene|environment|effect|particle|animation|style|look|ui\b|layout|design|візуал|графік|освітл|рендер|малюв|дизайн/i;
export const visualStage = (stage) => (stage ? VISUAL_STAGE.test(stage) : undefined);

// Work the user looks at: a page, an app's UI, a screen. Tested on the lead's brief, the stage and the user's request,
// not on the rules added to a brief (a common rule says "Visual work (site, UI, game)"). With Opus planning and GPT
// coding, the plan or advice covered only the code; GPT built the look to its own taste and the lead then redid it.
const SEEN_WORK = /\b(?:ui|ux|css|html|layout|landing|website|web ?page|dashboard|styling|typography|front-?end|swiftui|tailwind|redesign)\b|сайт|сторінк|страниц|інтерфейс|интерфейс|дизайн|верстк|лендінг|лендинг/i;
export const seenWork = (text) => SEEN_WORK.test(text || '');
// The brief already carries the look (the lead wrote a "Visual direction" block): the planner is not asked for one.
export const hasDirection = (text) => /^\s*(?:#+\s*|\*\*)?Visual direction\b/im.test(text || '');
// A Jeep fix plan checked the camp by a warm-pixel count and the jungle by non-sky pixels: both passed while a leaf
// covered the camp and the car stood cut off at the frame's edge. A count of colors does not show composition.
const VISUAL_FAULT_CHECK = 'A visual fault\'s check names the state, the viewport sizes and what must be visible there: in frame, whole and not covered (e.g. "success at desktop and mobile: car, tent and fire inside the viewport, nothing drawn over them"). Measure it from the page\'s probe: screen rectangles of those objects against the viewport and the layers drawn after them. A color or pixel count passes while the subject is cut off or covered, so it never proves a visual fault alone; the look itself is accepted by whoever opens the screenshots.';

// What a coder is told about the look of such a task.
const LOOK_RULE = (planner) => `the look follows the Visual direction in your brief: ask ${planner} before you depart from it (another palette, type, layout or component style); small spacing adjustments within it are yours.`;
const DIRECTION_ITEMS = 'the concept and mood in one line; the palette as hex tokens (background, surface, text, muted text, accent, border, error); the type (font families with fallbacks, a size scale, weights); the spacing and radius scale and the density; the look of the key components and their hover, focus and disabled states; the layout at desktop and mobile width; what must not look generic. For a game, simulation or canvas scene, instead of component states: the framing of each key state (where the subject sits and its share of the frame, what must be in frame and uncovered, e.g. the goal at the end), the depth layers and what may pass in front of the subject, and how lights and glows fall off. When the project has styles (CSS, theme, tokens), read them first and keep its design system: name its files and tokens and give values only for what this task adds. Follow the references in the task';

// Appended to a member's system prompt.
function memberPrompt(multi, member, nameOf, instructions, rules) {
  return [
    rules,
    instructions,
    `# Multi AI team "${multi.name}"`,
    `You are ${nameOf(member.provider)}, a member of this team. Tasks come from the lead, ${nameOf(leadOf(multi).provider)}, not from the user; you cannot ask questions back.`,
    'Your roles:',
    ...roleLines(member),
    'Skills and shared rules guide how you carry out your assigned roles; they do not grant roles assigned to another member.',
    ...visualMemberLines(multi, member, nameOf),
    '',
    'Do the task in the project folder with your tools, then end with a short report for the lead: what you did, every file you created or changed (path relative to the project), and anything you could not do.',
    // Each answer is a whole request to the AI's server: on a local model one is 10-15 s, and a coding task of 290
    // requests (236 of them with one tool call) and 57 runs of slow checks took 90 minutes.
    'Minimize model round trips: in one turn gather independent reads (callers and related ranges); after reading them, batch edits for one hypothesis and run one focused check. Keep dependent steps sequential and rerun only affected checks until final acceptance.',
    'Use mcp__task__checkpoint for measured acceptance outcomes. Repeated failures call for inspecting evidence and reconsidering the approach, not automatic termination. A routine status request after 7 minutes without activity is advisory: briefly report activity and continue if healthy. There is no automatic task time limit.',
    'Build in order: run the core mechanism (physics, simulation, game logic) headless with a short script and see it work before you write the visuals; never write all modules before the first run.',
    'For a new project, make one mechanism visible in a runnable entry first, then build the rest of the brief on top of it in the same task; do not stop to report the slice. Follow the chosen native API; if it does not fit, report the measured mismatch instead of inventing a solver.',
    'Complete the assigned stage, report evidence and stop; do not silently expand it into the entire project. For substantial builds: prove core behavior and units first, integrate a runnable representative scene early, inspect its visuals, then expand and do final acceptance. Verify library APIs with a tiny executable probe before building multiple modules. Verify representative objects, transforms and finite values before multiplying assets; respect your visual-tool restrictions.',
    'Before waiting for a long browser scenario, validate the state probe on the live page immediately. Use the browser-verification skill and its shared harness when available: readiness, state polling, screenshots, frame statistics, actual launch metadata and cleanup. For canvas lighting, probe one moving light and a ground prop before expanding artwork; DPR 1/2 and desktop/mobile once at the end. Use fast targeted checks during implementation and one uninterrupted final journey; keep all required final checks. A browser backend change is a changed measurement environment, not a game optimization.',
    'Tuning: when a numeric target is still missed after 3 tuning runs, stop tuning and report the measured numbers; the lead decides.',
    // A Jeep coder spent 33 of 78 minutes in 28 screenshot rounds, one look per fix (the headlight cone alone took
    // five), and its chat overflowed; the lead's own review then sent a fix round for what was still off.
    'Visual polish: after the full screenshot pass, fix everything you saw in ONE batch, then one more screenshot pass; at most 3 passes in all. Then report what still looks off with the screenshot paths; the lead decides.',
    'After the last relevant edit, capture all required states, modes and viewport sizes as one final batch on the same file revision. Use wait_for for the expected state and a probe for measured values. Record the revision, expected/observed state, screenshot path and whether it was inspected. Rerun affected checks after a relevant edit; report missing evidence and test exit codes.',
    'Run slow checks (screenshots, full test or simulation runs) when what they check has changed and once at the end, not after every edit; a quick syntax check is enough in between.',
    // An overlay HWND with an opaque margin was built for a clipped bubble, after 15 minutes of silent reasoning; a
    // 4-line clamp was enough. Checks that only grep the new source passed it.
    'Prefer the smallest change that meets the goal of the brief. When the brief names a mechanism and you see a much simpler one, or the named one needs a new component, new windows or layers, or changes in several unrelated files, stop early and report the alternative instead of building it; the lead decides.',
    'Say what you are doing every few minutes; a long silence looks like a hang to the user.',
    // A Jeep coder typed 95 one-off node -e probes in 40 minutes, one value of one seed each: a model step per look.
    'Probing your own code: from the second look at the same part, put the setup in one script with arguments and run that; make each run answer several questions (several seeds or cases, every value you suspect) before you change code.',
    // A Jeep coder wrote headlight, glow and camp sizes in pixels and multiplied them by pixels-per-metre (~43): the
    // beam was 430 "m" wide, tens of thousands of pixels, and 8 looks did not catch it; the planner found it.
    'Sizes in a drawn world: keep them in one unit (metres, or world units) and convert to pixels in one place; never multiply a pixel size by the pixels-per-unit scale. Before expanding the scene, render one representative frame with the subject, surface and a key light or effect. Measure their pixel sizes and check subject visibility; fix unexpected scale or occlusion before adding artwork.',
    // The same coder started its own server on a port another project already served and checked that project's page.
    'Open a local page with mcp__page__page_check by its file path, with no server, unless it needs one (fetch of local files, modules over http). If you start a server, take a free port and check that the page title is yours before you look.',
    ...(process.platform === 'darwin' ? ['This is macOS: there is no `timeout` command; bound a slow run with a timer in a node script, or the Bash tool\'s own timeout.'] : []),
    // A local coder wrote a 25k-token renderer in one heredoc: 11.5 minutes in one reply, 78% of its 32k output
    // limit; a reply cut at the limit loses the whole call.
    'Write a large file in parts of at most about 600 lines (create it with the first part, then add the rest with further calls), never one huge Write or heredoc: one reply has an output limit, and a reply cut at it loses everything it was writing.',
    'A check that only searches your new source for the lines you wrote proves nothing: test behaviour (run it, compute it, render it), or list it as not verified. For a visual change, say what a neighbour of the changed element could lose (covered, moved, clipped).',
    // A fixed MinimumSize/MaximumSize fought the width a helper computed: the window and the layout disagreed and the
    // next control was placed under it.
    'Before you set a value (a size, position, limit, timeout, flag), Grep for every other place that sets or computes it; two writers of one value conflict. Change its one source, or make the writers agree, instead of overriding it.',
    'When you cannot run the result, end your report with what the lead must check in the running result and how (what to measure or look at, and the expected value).',
    // A coder reported "a sand 4x4 among dense jungle layers, tents in the camp" for screenshots that showed two
    // wheels on an empty road; the lead's own look caught it, and the fix cost a whole extra stage.
    'Your report is evidence, not intent. Each acceptance item gets the command or check you ran in this task and the number or line it printed; what you did not measure in this task is listed as not verified. Never describe what a picture shows unless you opened that file in this task and the description is of that picture; "looks good", "fully visible" or "dense" need a measured value next to them (a probe value, pixel statistics of the region, a counter). When a measurement contradicts the brief, the measurement goes in the report.',
    // The same coder edited from memory 8 times, with text the files never had, and blamed the lead for rewriting them.
    'Edit only from text you have seen in this task: an Edit\'s old_string is copied from a recent Read or Grep of that file. After your older steps are left out of what you are sent (marked "left out to save context"), your memory of a file is not exact: Read the lines first. No one else edits the project\'s files while you work; when an Edit does not match, the file is right and your memory is wrong.',
    'When a command fails, find its cause before running it again: read the whole error, check --help, the path, the port or the process it needs. Change what the error points to; do not try variations one by one. A script you wrote for a check is kept in the project and reused, not rewritten for each check.',
    'Leave nothing running when you report: stop every server, browser or watcher you started (Model Loom stops what is left, and your report then says so). For pages and screenshots use mcp__page__page_check: it opens the page in its own window for one call and closes it.',
  ].filter(Boolean).join('\n');
}

// Tools a member gets: the lean set without asking the user, plans and subagents.
const MEMBER_DROP = new Set(['AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode', 'Task', 'Agent']);
// The lead hands work out only through delegate: a subagent (Agent/Task) would run on the lead's own server
// and leave the members idle, which weaker leads otherwise reach for.
export const LEAD_DROP = ['Task', 'Agent'];
const SNAPSHOT_EVERY_MS = 3000;
const MEMBER_CONTINUE = 'Your conversation outgrew the context window in the middle of your last task, and Model Loom compressed it. Continue that task from where it stopped. Do not repeat finished work; read again only what you need.';
const NO_SCREENSHOT = { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny',
  permissionDecisionReason: 'You check without screenshots or images: looking at pictures is not your work in this team. Check through tests, logs, curl, mcp__page__page_check (console errors, values read from the page, pixel statistics of regions), browser_read (page text and elements) or computed styles, and list what only a look would show as not checked.' } };
const FILE_TOOLS = { Edit: 'file_path', MultiEdit: 'file_path', Write: 'file_path', NotebookEdit: 'notebook_path' };

export class MultiTeam {
  // memberEnv(providerId) → { env, model, instructions, rules }; session: the lead's AgentSession (set after it starts).
  // usage: { blocked(providerId) → why the AI may not work now (its usage limit) or '', count(providerId, message)
  // → true when the AI just reached its limit } (main.js).
  // fitMember(providerId, sessionId, { force, onProgress, signal }) → the session id to resume: the member's own chat,
  // compressed when it no longer fits its AI's window (main.js); a member is not compacted by Claude Code.
  // library() → { skills: [{ tool, description }], rules: [{ id, name, description }] }: what the lead may hand a member
  // for a task; ruleText(ids) → those rules' text (main.js).
  constructor({ multi, cwd, nameOf, modelOf, memberEnv, fitMember, contextWindow, saveWindow, hasServer, tools, disallowedTools, settingSources, plugins, usage, library, ruleText, taskOptions = {}, reviewReports = true, delegateWaitMs = DELEGATE_WAIT_MS, stopProcesses = stopMarkedProcesses }) {
    this.multi = multi;
    // Every member and planner runs with this mark in its environment, and so does whatever it starts, a job
    // it detached (nohup … & disown) too: Stop ends them all, not only the task's own process tree.
    this.teamMark = crypto.randomUUID();
    this.stopProcesses = stopProcesses;
    // The code planner checks each coder report before the lead gets it (planningFor review).
    this.reviewReports = reviewReports;
    this.delegateWaitMs = delegateWaitMs;
    this.waiting = new Map();   // task id → its report's promise, after delegate returned "still working"
    this.fitMember = fitMember;
    this.contextWindow = contextWindow;   // async (providerId) → the AI's context window in tokens, 0 when unknown
    this.saveWindow = saveWindow;         // (providerId, usage) → remembers the window the member's model reported
    this.windows = new Map();             // provider id → that window (loadWindows), then as the member reports it
    this.library = library || (() => ({ skills: [], rules: [] }));
    this.ruleText = ruleText || (() => '');
    this.disallowedTools = disallowedTools;   // e.g. browser servers that open Chrome outside the window
    this.hasServer = hasServer || (() => false);
    this.cwd = cwd;
    this.nameOf = nameOf;
    this.modelOf = modelOf;
    this.memberEnv = memberEnv;
    this.tools = tools?.filter((name) => !MEMBER_DROP.has(name));
    this.settingSources = settingSources;
    this.plugins = plugins;
    this.usage = usage;
    this.session = null;
    this.linkChat = null;              // (SDK session id) → files a member's or planner's chat under the lead's chat
    this.memberSessions = new Map();   // provider id → the member's SDK session id, resumed on the next task
    this.request = null;               // the user's latest message and the member chats it reached (userRequest)
    this.memberContexts = new Map();   // last context snapshot, retained after a member's query exits
    this.mediaRequests = new Map();    // provider id → { done, failed }: calls of the media tools that this AI served
    this.running = new Set();          // AbortControllers of the tasks running now
    this.interrupted = [];             // reports of tasks stopped from outside, for the lead's next message
    this.fitting = new Map();          // provider id → the compression of its chat after its last task (fitLater)
    this.lead = leadOf(multi);
    this.telemetryTimeoutMs = taskOptions.telemetryTimeoutMs ?? 1500;
    this.tasks = new MultiTasks({ ...taskOptions, emit: event => this.session?.emit({
      ...event, agent: this.nameOf(event.provider) }) });
  }

  members() {
    return this.multi.members.filter((m) => m !== this.lead);
  }

  contextUsage(leadUsage) {
    return this.multi.members.map((member) => ({
      provider: member.provider,
      name: this.nameOf(member.provider),
      model: this.modelOf?.(member.provider) || '',
      mediaOnly: member !== this.lead && onlyTools(member, this.hasServer),
      usage: member === this.lead ? leadUsage : this.memberContexts.get(member.provider) || null,
      requests: this.mediaRequests.get(member.provider) || null,
    }));
  }

  // A media tool (image, video, speech, audio) finished a request on this AI: the panel shows a member's count.
  countRequest(providerId, ok) {
    if (!this.multi.members.some((m) => m.provider === providerId)) return;
    const count = this.mediaRequests.get(providerId) || { done: 0, failed: 0 };
    const next = ok ? { ...count, done: count.done + 1 } : { ...count, failed: count.failed + 1 };
    this.mediaRequests.set(providerId, next);
    this.session?.emit({ type: 'multi_context', provider: providerId, requests: next });
  }

  // The members delegate reaches: all but the media models, which only take their tools' calls.
  chatMembers() {
    return this.members().filter((m) => !onlyTools(m, this.hasServer));
  }

  // { role: [provider ids] } of the members doing video and audio through their server, the AIs the media tools use first.
  mediaMembers() {
    const byRole = {};
    for (const m of this.members()) for (const id of toolRoles(m, this.hasServer)) if (id !== 'image') (byRole[id] ||= []).push(m.provider);
    return byRole;
  }

  // Provider ids of the members that draw through their server, the AIs generate_image uses first.
  imageMembers() {
    return this.members().filter((m) => drawsImages(m, this.hasServer)).map((m) => m.provider);
  }

  leadPrompt() {
    return [leadPrompt(this.multi, this.nameOf, this.hasServer, this.windows), this.assignPrompt()].filter(Boolean).join('\n');
  }

  // The members' context windows, before the lead's prompt is written: the lead and the code planner size tasks to them.
  async loadWindows() {
    if (!this.contextWindow) return;
    await Promise.all(this.members().map(async (m) => {
      const tokens = await this.contextWindow(m.provider).catch(() => 0);
      if (tokens > 0) this.windows.set(m.provider, tokens);
    }));
  }

  windowOf(providerId) {
    return this.memberContexts.get(providerId)?.maxTokens || this.windows.get(providerId) || 0;
  }

  // The skills and rules the lead can give a member with a brief: the code-building skills too, which the lead
  // itself does not see when a member owns code.
  assignPrompt() {
    if (!this.chatMembers().length) return '';
    const { skills, rules } = this.library();
    if (!skills.length && !rules.length) return '';
    return [
      '',
      '# Skills and rules for members',
      'With each delegate call, pass in `skills` and `rules` the ones that fit that member\'s role and task (e.g. a coding brief: the skill for building or fixing that kind of code). The member loads them before it starts. Pass none when nothing fits; they say HOW, the roles still say WHO.',
      ...(skills.length ? ['Skills:', ...skills.map((s) => `- ${s.tool}: ${(s.description || '').slice(0, 160)}`)] : []),
      ...(rules.length ? ['Rules:', ...rules.map((r) => `- ${r.id}: ${r.name}${r.description ? ` - ${r.description.slice(0, 120)}` : ''}`)] : []),
    ].join('\n');
  }

  // The user's own message, for the briefs of this turn (withRequest).
  userRequest(text) {
    this.request = typeof text === 'string' && text.trim() ? { text: text.trim(), reached: new Set() } : null;
  }

  // A building member gets the user's request word for word once per member chat, ahead of the lead's brief. A Jeep
  // lead retold a 9.3 KB request as a 6.1 KB brief with test APIs, seed runs and an FPS target of its own; the coder
  // wrote 1.8x the code and thinking of the coder alone. The lead now sends the plan; the requirements come from here.
  // fresh: the member starts a new chat, which has not seen the request.
  withRequest(member, brief, { fresh = false } = {}) {
    const request = this.request;
    if (!request || request.text.length < REQUEST_MIN || !member.roles.some((role) => BUILD_ROLES.includes(role))) return brief;
    if (brief.includes(request.text)) return brief;
    // A resumed chat that got it this turn still has it.
    if (!fresh && this.memberSessions.has(member.provider) && request.reached.has(member.provider)) return brief;
    request.reached.add(member.provider);
    return [
      "# The user's request, word for word",
      'The source of every requirement. Your task is the lead\'s brief after it: it may be only a part of this request; do only that part.',
      '',
      request.text,
      '',
      "# The lead's brief",
      brief,
    ].join('\n');
  }

  // The brief with the skills and rules the lead chose; names it does not know are reported back instead.
  assigned(task, picks = {}) {
    const { skills, rules } = this.library();
    const skillOf = (name) => skills.find((s) => s.tool === name || s.tool.split(':').pop() === name.split(':').pop());
    const ruleOf = (name) => rules.find((r) => r.id === name || r.id === `${name}.md`);
    const chosenSkills = (picks.skills || []).map(skillOf).filter(Boolean);
    const chosenRules = (picks.rules || []).map(ruleOf).filter(Boolean);
    const unknown = [...(picks.skills || []).filter((n) => !skillOf(n)), ...(picks.rules || []).filter((n) => !ruleOf(n))];
    const ruleText = chosenRules.length ? this.ruleText(chosenRules.map((r) => r.id)) : '';
    const brief = [
      task,
      ...(chosenSkills.length ? [`Skills for this task (chosen by the lead): ${chosenSkills.map((s) => `\`${s.tool}\``).join(', ')}. Load each with the Skill tool before you start and follow it (implementing member only). A read-only planner instead reads the listed SKILL.md references with Read; it has no Skill tool.`,
        ...chosenSkills.filter(s => s.path || s.file).map(s => `Skill reference ${s.tool}: ${s.file || path.join(s.path, 'SKILL.md')}`)] : []),
      ...(ruleText ? [`# Rules for this task (chosen by the lead)\n${ruleText}`] : []),
      instructionLines(this.cwd),
    ].join('\n\n');
    return { brief, unknown };
  }

  leadDisallowedTools() {
    return [...LEAD_DROP, ...(delegatedCode(this.multi).length ? ['Bash'] : [])];
  }

  // Whether the lead gets the browser tools: not when a member owns the checks (checkerOf).
  leadBrowser() {
    const visual = visualOf(this.multi);
    if (visual) return visual === leadOf(this.multi);
    return !checkerOf(this.multi);
  }

  // The enabled skills (Skill tool names, or ids) the lead may load: without the code-building ones when it delegates code.
  // 'all' (Claude Code's standard skills) cannot drop names, so it becomes `known`, the skills found on disk.
  leadSkills(skills, known = []) {
    if (!skills || !delegatedCode(this.multi).length) return skills;
    return (skills === 'all' ? known : skills).filter((name) => !CODE_SKILLS.has(name.split(':').pop()));
  }

  // PreToolUse runs even under Allow everything, where canUseTool is skipped.
  guardLeadTool({ tool_name: toolName, tool_input: input = {} }) {
    // A lead on its own server (a local or OpenAI-compatible model) gets the image's path, not its pixels.
    if (toolName === 'Read' && this.hasServer(this.lead.provider) && IMAGE_FILE.test(input.file_path || '')) {
      return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny',
        permissionDecisionReason: `Do not read image or PDF files: the picture would fill your context window. The file exists at ${input.file_path}; its path is all the next step needs. Pass the path on (e.g. in the delegate brief) and continue.` } };
    }
    const coders = delegatedCode(this.multi);
    if (!coders.length) return {};
    const fileTool = FILE_TOOLS[toolName];
    const mcpWrite = toolName.startsWith('mcp__') && /(?:__|_)(?:write|edit|patch|append)(?:_|$)/i.test(toolName);
    const file = fileTool ? input[fileTool] : mcpWrite ? input.file_path || input.path || input.filePath : null;
    const shellTool = toolName === 'Bash' || (toolName.startsWith('mcp__') && /(?:__|_)(?:run|exec|execute)_(?:command|powershell|shell|script)(?:_|$)/i.test(toolName));
    const own = customCode(this.lead.custom);
    if (!shellTool && !(file && (CODE_FILE.test(file) || CONFIG_FILE.test(file)) && !own?.test(file))) return {};
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny',
      permissionDecisionReason: `This is code work assigned to "${this.nameOf(coders[0].provider)}", not the lead's Planner/Text generator roles. Use mcp__multi__delegate with that member and a complete brief, even for a small HTML file, image placement or a one-line fix. If deferred, load it with ToolSearch query "select:mcp__multi__delegate" first. Reuse any image already generated; do not generate it again. Do not retry through Bash or another writing tool. You may still inspect files and write prose.` } };
  }

  // By the AI's name, or its model's name (what a lead sometimes writes instead); with one member, that one.
  findMember(name) {
    const wanted = name.trim().toLowerCase();
    const members = this.chatMembers();
    return members.find((m) => this.nameOf(m.provider).toLowerCase() === wanted)
      || members.find((m) => this.modelOf?.(m.provider)?.toLowerCase() === wanted)
      || (members.length === 1 ? members[0] : undefined);
  }

  // null when every member is a media model: then there is nobody to delegate to.
  mcpServer() {
    const names = this.chatMembers().map((m) => this.nameOf(m.provider));
    if (!names.length) return null;
    return createSdkMcpServer({
      name: 'multi',
      alwaysLoad: true,
      version: '1.0.0',
      instructions: `Hands a task to another AI of the Multi AI team: ${names.join(', ')}. It works in the same project folder and returns its report.`,
      tools: [
        tool('delegate', `Give a task to a team member (${names.join(', ')}) and wait for its report. The member keeps its memory of earlier tasks (unless fresh), but does not see this chat. One bounded stage per call; extra calls queue, not update active work. For substantial builds: core behavior, minimal integration, visuals, final verification. Check representative objects, transforms and finite HUD values before expanding artwork, using tools allowed by the member role. Keep final acceptance checks and evidence; repeat slow checks only after relevant changes. Inspect status before cancelling/replacing silent work; a slow model/tool/permission wait is not proof of a hang.`,
          {
            member: z.string().describe(`One of: ${names.join(', ')}`),
            task: z.string().describe('The complete brief; one bounded stage with observable acceptance criteria'),
            plan: z.union([z.string(), z.object({ steps: z.array(z.string().trim().min(1)).min(1), rationale: z.string().optional(), checks: z.array(z.string()).optional() })]).optional().describe('Existing plan: prefer {steps: [...], checks: [...], rationale?: string}; legacy text also accepted. The skeleton of the work (what, order, stack, files and their interfaces) and checks; no formulas, constants or internals. Concrete supplied steps skip duplicate code planning.'),
            domain: z.enum(['code', 'model3d']).optional().describe('Set for a single-domain task when the member holds both roles; omit for a task requiring both'),
            stage: z.string().optional().describe('Current bounded stage, e.g. physics, minimal integration, visuals, final verification'),
            verification: z.string().optional().describe('Required checks and existing evidence; keep final acceptance checks intact'),
            verifyCommands: z.array(z.string().trim().min(1)).max(10).optional().describe('Shell commands for the required tests or build. Model Loom runs them in the project after the member reports and checks their exit codes.'),
            skills: z.array(z.string()).optional().describe('Skills the member loads for this task (names from "Skills and rules for members")'),
            rules: z.array(z.string()).optional().describe('Rules the member follows for this task (file names from "Skills and rules for members")'),
            // A fresh chat costs the member a re-read of the files it needs (fast); a full one has to be compressed
            // first, which on a local model is minutes of the server writing a summary.
            fresh: z.boolean().optional().describe('A visual stage (a `stage` about visuals, rendering, lighting, effects, UI) always starts fresh, whatever this says: name the files the member needs in the brief. true: the member starts a new chat for this task, without its memory of earlier tasks and with an empty context window. Use it when the task does not build on the member\'s last one (another feature or file). Left out, Model Loom starts a new chat when the member\'s context is half full or more, and keeps it otherwise; false keeps the chat in any case.'),
          },
          async ({ member, task, skills, rules, fresh, plan, domain, stage, verification, verifyCommands }) => {
            const target = this.findMember(member);
            if (!target) return { content: [{ type: 'text', text: `No member named "${member}". Members: ${names.join(', ')}.` }], isError: true };
            const { brief: assigned, unknown } = this.assigned(task, { skills, rules });
            // Left out by the lead, a member whose chat is half full starts afresh: a Jeep coder's physics fix went on
            // in the chat of its 21-minute build, overflowed 3 minutes in and waited 3.5 minutes for its summary.
            const startFresh = visualStage(stage) || (fresh ?? this.crowded(target));
            const brief = this.withRequest(target, assigned, { fresh: startFresh });
            const look = seenWork([task, stage, this.request?.text].filter(Boolean).join('\n'));
            let id = null;
            const settled = this.run(target, brief, { fresh: startFresh, plan, domain, stage, look, verification, verifyCommands, onJob: (jobId) => { id = jobId; } })
              .then((report) => ({ report }), (error) => ({ error }));
            const reply = await this.reportOf(settled, id, target);
            return unknown.length ? { ...reply, content: [{ type: 'text', text: `Not passed (no such skill or rule): ${unknown.join(', ')}.\n\n${reply.content[0].text}` }] } : reply;
          }),
        tool('wait', 'Wait for the report of a task that delegate returned as still working. Returns the report, or "still working" again after a long wait.',
          { id: z.string().describe('Task id from the delegate reply') },
          async ({ id }) => {
            const pending = this.waiting.get(id);
            if (pending) return this.reportOf(pending.settled, id, pending.member);
            const task = this.tasks.status(id);
            return { content: [{ type: 'text', text: task ? `No report is pending for ${id}; its status: ${JSON.stringify(task)}` : `No task ${id}.` }], isError: !task };
          }),
        tool('update_task', 'Send a clarification to an existing active or queued task without starting another worker. Delivered through its SDK input at the next message boundary; an in-flight tool is not interrupted. Use this for small corrections instead of a new delegate call.',
          { id: z.string(), message: z.string().trim().min(1).max(12000) },
          async ({ id, message }) => {
            const update = this.tasks.updateTask(id, message);
            return { content: [{ type: 'text', text: JSON.stringify(update) }], ...(!update.accepted ? { isError: true } : {}) };
          }),
        tool('status', 'Read task state before waiting, cancelling or delegating again. Silence is not proof of a hung model.',
          { id: z.string().optional().describe('Task id, or omit for recent tasks') },
          async ({ id }) => ({ content: [{ type: 'text', text: JSON.stringify(this.tasks.status(id)) }] })),
        tool('cancel', 'Cancel a queued or running task. Running tasks retain ownership until their worker exits.',
          { id: z.string().describe('Task id returned by status') },
          async ({ id }) => {
            // The lead cancelling its own task knows about it: no interrupted report for its next message.
            const job = this.tasks.jobs.get(id);
            if (job) job.cancelledByLead = true;
            return { content: [{ type: 'text', text: JSON.stringify({ cancelled: this.tasks.cancel(id), task: this.tasks.status(id) }) }] };
          }),
      ],
    });
  }

  // A member's report, or "still working" when the task outlasts delegateWaitMs; the task is not stopped.
  async reportOf(settled, id, member) {
    let timer;
    const outcome = await Promise.race([settled, new Promise((resolve) => { timer = setTimeout(resolve, this.delegateWaitMs, null); })]);
    clearTimeout(timer);
    const name = this.nameOf(member.provider);
    if (!outcome) {
      if (id) this.waiting.set(id, { settled, member });
      const task = id ? this.tasks.status(id) : null;
      return { content: [{ type: 'text', text: `${name} is still working on ${id || 'the task'} (${Math.round(this.delegateWaitMs / 60000)} more min without a report); the task goes on.${task ? `\nStatus: ${JSON.stringify(task)}` : ''}\nCheck it against the stage's goal: progressing → call mcp__multi__wait with id "${id}". Stuck on one problem, repeating runs or past the stage → mcp__multi__update_task: report now with what passes and what fails. Never wait without looking at the status.` }] };
    }
    if (id) this.waiting.delete(id);
    return outcome.error ? { content: [{ type: 'text', text: `${name} failed: ${outcome.error.message}` }], isError: true }
      : { content: [{ type: 'text', text: outcome.report }] };
  }

  taskServer(job) {
    return createSdkMcpServer({
      name: 'task', alwaysLoad: true, version: '1.0.0',
      tools: [tool('checkpoint', 'Report a measured acceptance check for your current stage. Include the command/output or screenshot observation. Tool activity alone does not prove progress. Failures are recorded for diagnosis; they do not automatically stop the task.',
        { criterion: z.string().trim().min(1).max(200), outcome: z.enum(['passed', 'failed']), evidence: z.string().trim().min(1).max(2000) },
        async input => {
          try { return { content: [{ type: 'text', text: JSON.stringify(this.tasks.checkpoint(job, input)) }] }; }
          catch (error) { return { content: [{ type: 'text', text: error.message }], isError: true }; }
        })],
    });
  }

  // Provider and shared writing-role ownership lasts until the worker actually exits.
  async run(member, task, options = {}) {
    if (options.domain && !member.roles.includes(options.domain)) throw new Error('The member does not hold the requested task domain');
    if (options.stage) task += '\n\n# Current stage\n' + options.stage;
    if (options.verification) task += '\n\n# Required verification\n' + options.verification;
    const plan = normalizePlan(options.plan);
    task += '\n\n# Stage execution contract\nDeliver only this stage and report measured checks with mcp__task__checkpoint. There is no automatic time limit. After 7 minutes without activity, a routine status check asks whether the task is healthy, stalled or looping. Briefly report evidence and continue if healthy; do not finish or restart solely because time passed or a check failed twice.';
    return this.tasks.run(member.provider, member.roles.filter(id => roleById[id]?.writes),
      job => this.work(member, task, { ...options, plan, job }), options);
  }

  // recovered: the task goes on after its chat overflowed and was compressed; a second overflow is reported.
  // fresh: the task starts a new chat of the member's; a compression of its old one is stopped, not waited for.
  async work(member, task, { recovered = false, fresh = false, plan = '', domain, job, verifyCommands, verificationRetries = 0, look = false, stage, imagesRetried = false } = {}) {
    const name = this.nameOf(member.provider);
    const assignedTask = task;
    const blocked = this.usage?.blocked(member.provider);
    if (blocked) throw new Error(blocked);
    let limitReached = '';
    const { env, model, instructions, rules, contextInfo, refreshContextLimits, toolAccess, skills, skillCatalog, sdkSettings, plugins, queryFactory } = await this.memberEnv(member.provider);
    let context = contextInfo;
    // The member's own thinking level from the team settings, else the chat's current one.
    // Within the member AI's own Max thinking (its env, main.js), else the chat's.
    const cap = Number(env.MODEL_LOOM_MAX_THINKING) || this.session?.maxThinking;
    const thinking = thinkingOf(member.thinking, cap) || thinkingOf(this.session?.thinking, cap);
    const disallowed = [...(this.disallowedTools || []), ...(noScreenshots(member, this.multi) ? ['mcp__browser__browser_screenshot'] : [])];
    const progress = (text) => job ? this.tasks.activity(job, { waitingFor: 'context compression' }, text) : this.session?.emit({ type: 'multi_progress', agent: name, text });
    if (fresh) {
      this.fitting.get(member.provider)?.abort();
      this.memberSessions.delete(member.provider);
      this.memberContexts.delete(member.provider);
    }
    await this.fitting.get(member.provider);
    if (job?.controller.signal.aborted) throw new Error('Task cancelled');
    const resumed = this.memberSessions.get(member.provider);
    if (resumed && this.fitMember) {
      // Before a task a failed compression leaves the chat as it was; after an overflow the task cannot go on without it.
      const fitted = await this.fitMember(member.provider, resumed, {
        force: recovered, signal: job?.controller.signal, onProgress: ({ step, total }) => progress(`compressing its context, part ${step} of ${total}…`) })
        .catch((error) => {
          if (recovered) throw new Error(`Prompt is too long, and Model Loom could not compress ${name}'s chat: ${error.message}`);
          return null;
        });
      if (fitted) this.memberSessions.set(member.provider, fitted);
    }
    const plans = recovered ? [] : (domain ? [domain] : ['code', 'model3d']).map((domain) => this.planningFor(member, task, domain, plan, job, look, stage)).filter(Boolean);
    const planning = plans.length ? {
      brief: async () => { for (const plan of plans) task = await plan.brief(task); return task; },
      prompt: plans.map((plan) => plan.prompt).join('\n\n'),
      observe: (message) => { for (const plan of plans) plan.observe(message); },
      gate: (toolName) => plans.map((plan) => plan.gate?.(toolName)).find(Boolean) || null,
      review: plans.find((plan) => plan.review)?.review || null,
      server: createSdkMcpServer({ name: 'planner', alwaysLoad: true, version: '1.0.0', tools: plans.flatMap((plan) => plan.tools) }),
    } : null;
    if (plan && !recovered) task += advisorMode(codePlannerOf(this.multi)) && member.roles.includes('code')
      // Advisor mode: the lead's plan is an outline. Read as "fixed", its checks made the coder build 127 tests
      // where it built none alone (same score), and its oracle command carried a bug the coder had avoided alone.
      ? '\n\n# Supplied outline from the lead\nA suggestion, not a contract: the goal and what must be proven are fixed; how you build and test, and how much, are yours, as when you work alone. Probe any command or check it names before you rely on it; where it is wrong, do it your way and say so in the report.\n' + plan
      : `\n\n# Supplied implementation plan\n${PLAN_SKELETON}\n` + plan;
    if (planning) {
      if (job) this.tasks.activity(job, { phase: 'planning', waitingFor: 'planner response' }, 'planning…');
      task = await planning.brief();
      if (toolAccess) toolAccess.servers.planner = planning.server;
    }
    const taskServer = job ? this.taskServer(job) : null;
    // Lazy groups replace the SDK server set from ToolAccess.servers; keep task controls in that source of truth.
    if (toolAccess && taskServer) toolAccess.servers.task = taskServer;
    const mcpServers = { ...(toolAccess?.servers || {}), ...(planning ? { planner: planning.server } : {}),
      ...(taskServer ? { task: taskServer } : {}) };
    const abortController = job?.controller || new AbortController();
    if (abortController.signal.aborted) throw new Error('Task cancelled');
    const abortTools = () => toolAccess?.abort?.();
    abortController.signal.addEventListener('abort', abortTools, { once: true });
    this.running.add(abortController);
    const files = new Set();
    const pendingTools = new Map();
    // Background commands still running (task_started without its task_notification). A headless Chrome a coder
    // left running held its finished report back for 12 minutes: the task ends with its report, so they are stopped.
    const background = new Map();
    let stopped = [];
    let reviewed = false;
    let reviewNote = '';
    let checks = '';
    let result = '';
    let lastNote = '';
    let failed = false;
    // Keep stdin open until the final context snapshot is read; a string prompt exits after its answer.
    const input = new MessageQueue();
    const hints = failureHints();
    const probes = new ProbeHints();
    const repeats = guardRepeats({ hint: 'If the brief cannot be done this way, end with your report and say what is missing.', onStop: progress });
    // Fix-and-look rounds: 3, then one batch and a final look, then the report (visual-passes.js).
    const looks = new VisualPasses({ visual: (call) => screenshotCall(call) || call.tool_name === 'mcp__page__page_check', stamp: () => newestChange(this.cwd) });
    // The member's context while it works, not only at the end of its task: at most every few seconds, one at a time.
    let run = null;
    let shot = null;
    let shotAt = 0;
    const snapshot = async () => {
      const signal = abortController.signal;
      const nextContext = await boundedTelemetry(() => syncContextWindow(run, refreshContextLimits, context), signal, this.telemetryTimeoutMs);
      if (nextContext) context = nextContext;
      const usage = await boundedTelemetry(() => run.getContextUsage({ detail: 'summary' }), signal, this.telemetryTimeoutMs);
      if (!usage || abortController.signal.aborted) return;
      const current = { ...usage, ...context };
      this.memberContexts.set(member.provider, current);
      this.saveWindow?.(member.provider, current);
      this.session?.emit({ type: 'multi_context', provider: member.provider, context: current });
    };
    try {
      if (job) this.tasks.activity(job, { phase: 'running', waitingFor: 'model response' }, 'working…');
      else progress('working…');
      run = (queryFactory || query)({
        prompt: input,
        options: {
          cwd: this.cwd,
          // The skill router leaves out the skills a member has no tools for (memberExclude).
          env: sdkToolEnv({ ...env, MODEL_LOOM_MEMBER: '1', MODEL_LOOM_TEAM: this.teamMark }),
          ...(claudeExecutable ? { pathToClaudeCodeExecutable: claudeExecutable } : {}),
          model: model || undefined,
          permissionMode: this.session?.permissionMode || 'default',
          allowDangerouslySkipPermissions: true,
          // Stream events let the lead and the chat see a long reply being written (MultiTasks.stream).
          includePartialMessages: !!job,
          ...(thinking ? { effort: thinking.effort, thinking: { type: 'enabled', budgetTokens: thinking.budget } } : {}),
          resume: this.memberSessions.get(member.provider),
          settingSources: this.settingSources,
          ...(plugins || this.plugins ? { plugins: plugins || this.plugins } : {}),
          ...(skills ? { skills } : {}),
          ...(skillCatalog ? { skillCatalog } : {}),
          ...(sdkSettings ? { settings: sdkSettings } : {}),
          ...(mcpServers ? { strictMcpConfig: true, mcpServers } : {}),
          ...(this.tools ? { tools: roleTools(member).filter(name => !MEMBER_DROP.has(name)) } : {}),
          ...(disallowed.length ? { disallowedTools: disallowed } : {}),
          abortController,
          // A member in a loop of identical calls is refused, then stopped; its report goes back to the lead.
          // A no-screenshot tester is refused screenshots and pictures.
          hooks: { PreToolUse: [{ hooks: [async (call) => {
            // An AI without image input may still save PNGs from the shell for the lead; it only must not see them.
            const savesOnly = call.tool_name === 'Bash' && noImageInput(member) && !noShotRole(member)
              && !(visualOf(this.multi) && visualOf(this.multi) !== member);
            if (noScreenshots(member, this.multi) && screenshotCall(call) && !savesOnly) return NO_SCREENSHOT;
            // Advisor mode: the first file change waits for the coder's first question.
            const ask = planning?.gate(call.tool_name);
            if (ask) return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: ask } };
            const look = looks.check(call);
            if (job) job.visualRounds = looks.rounds;
            if (look) {
              if (job) this.tasks.update(job, {}, 'visual pass limit: ' + (looks.state === 'batch' ? 'told to batch the remaining fixes' : 'told to report'));
              return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: look } };
            }
            return repeats.check(call);
          }] }],
            // A failed Edit gets the file's current lines; a command failing again and again, a request for its cause.
            PostToolUseFailure: [{ hooks: [async (call) => {
              const text = hints.check(call);
              return text ? { hookSpecificOutput: { hookEventName: 'PostToolUseFailure', additionalContext: text } } : {};
            }] }],
            PostToolUse: [{ hooks: [async (call) => {
              hints.passed(call);
              // Many one-off probes of the same code: one script with arguments, several questions per run.
              const probe = probes.check(call);
              return probe ? { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: probe } } : {};
            }] }] },
          systemPrompt: { type: 'preset', preset: 'claude_code', append: [memberPrompt(this.multi, member, this.nameOf, instructions, rules), planning?.prompt, toolAccess?.prompt()].filter(Boolean).join('\n\n') },
          // The member's file and shell actions are approved in the chat like the lead's.
          canUseTool: async (toolName, input, options) => {
            if (job) this.tasks.activity(job, { waitingFor: 'permission', lastTool: toolName }, 'waiting for tool permission…');
            try { return await this.session.askPermission(toolName, input, options, name); }
            finally { if (job) this.tasks.activity(job, { waitingFor: 'tool' }, 'running tool…'); }
          },
        },
      });
      toolAccess?.attach(run);
      await toolAccess?.prepare(task);
      input.push({ type: 'user', message: { role: 'user', content: task }, parent_tool_use_id: null, session_id: this.memberSessions.get(member.provider) || '' });
      if (job) this.tasks.attachUpdates(job, text => {
        repeats.reset();
        looks.reset();
        input.push({ type: 'user', message: { role: 'user', content: '# Lead clarification / stage control\n' + text },
          parent_tool_use_id: null, session_id: this.memberSessions.get(member.provider) || '' });
      });
      for await (const message of run) {
        if (job && message.type === 'system' && message.subtype === 'api_error') {
          this.tasks.apiError(job, message);
          continue;
        }
        // The member's own reply as it streams (a subagent's is its own): what it writes, how far, how fast.
        if (message.type === 'stream_event') {
          // Its reply cap: the AI's own, else what the LAN relay allows (up to its REPLY_CAP, as the window has room),
          // else Claude Code's default of 32000 (what its requests carry with no limit set).
          if (job && !message.parent_tool_use_id) this.tasks.stream(job, message.event,
            context?.maxOutput || Number(env.CLAUDE_CODE_MAX_OUTPUT_TOKENS) || Number(env.MODEL_LOOM_REPLY_CAP) || 32000);
          continue;
        }
        planning?.observe(message);
        if (job) {
          if (message.type === 'assistant' && !message.isApiErrorMessage && !message.message?.isApiErrorMessage)
            this.tasks.resumeResponse(job);
          if (message.type === 'user') {
            for (const block of Array.isArray(message.message?.content) ? message.message.content : []) {
              if (block.type !== 'tool_result') continue;
              const source = pendingTools.get(block.tool_use_id);
              pendingTools.delete(block.tool_use_id);
              this.tasks.activity(job, { phase: pendingTools.size ? 'tool' : 'running',
                waitingFor: pendingTools.size ? 'tool' : 'model response',
                lastToolResult: summarizeToolResult(block, source?.name),
                ...(source?.name === 'Bash' ? { lastCommand: source.command,
                  lastCommandResult: summarizeToolResult(block, 'Bash') } : {}) });
            }
          }
        }
        if (message.type === 'system' && message.subtype === 'init') {
          this.memberSessions.set(member.provider, message.session_id);
          this.linkChat?.(message.session_id);
        }
        if (message.type === 'system' && message.subtype === 'task_started') background.set(message.task_id, message.description || '');
        if (message.type === 'system' && message.subtype === 'task_notification') background.delete(message.task_id);
        if (message.type === 'assistant' && !shot && Date.now() - shotAt >= SNAPSHOT_EVERY_MS) {
          shotAt = Date.now();
          shot = snapshot().finally(() => { shot = null; });
        }
        if (message.type === 'assistant') {
          // A member that reaches its AI's usage limit stops here; the lead gets why.
          if (this.usage?.count(member.provider, message.message) && !limitReached) {
            limitReached = this.usage.blocked(member.provider) || `${name} reached its usage limit`;
            abortController.abort();
          }
          for (const block of message.message.content) {
            if (block.type === 'text' && block.text?.trim() && !message.parent_tool_use_id) lastNote = block.text.trim().slice(0, 500);
            if (block.type !== 'tool_use') continue;
            pendingTools.set(block.id, { name: block.name, command: String(block.input?.command || '').slice(0, 240) });
            const file = block.input?.[FILE_TOOLS[block.name]];
            if (file) files.add(file);
            if (job) this.tasks.activity(job, { phase: 'tool', waitingFor: 'tool', lastTool: block.name,
              lastToolAt: this.tasks.now(), lastToolResult: null,
              ...(block.name === 'Bash' ? { lastCommand: String(block.input?.command || '').slice(0, 240), lastCommandResult: null } : {}) }, `${block.name}${file ? ` ${file.split('/').pop()}` : ''}`);
            else progress(`${block.name}${file ? ` ${file.split('/').pop()}` : ''}`);
          }
        }
        if (message.type === 'result') {
          const continuation = !message.is_error && toolAccess?.continuation();
          if (continuation) {
            input.push({ type: 'user', message: { role: 'user', content: continuation }, parent_tool_use_id: null, session_id: this.memberSessions.get(member.provider) || '' });
            continue;
          }
          if (!message.is_error && verifyCommands?.length && !abortController.signal.aborted) {
            const results = await verifyTaskCommands(verifyCommands, this.cwd, this.teamMark, abortController.signal);
            const failures = results.filter(({ code, timedOut }) => code !== 0 || timedOut);
            if (failures.length && verificationRetries < VERIFY_RETRIES) {
              verificationRetries++;
              const content = `# Verification failures from Model Loom\n${formatVerification(failures)}\n\nFix the failures in the project and report again. Model Loom will rerun the commands.`;
              input.push({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, session_id: this.memberSessions.get(member.provider) || '' });
              continue;
            }
            checks = `# Checks Model Loom ran\n${failures.length ? `${failures.length} of ${results.length} still fail after ${verificationRetries} fix rounds.\n` : ''}${formatVerification(results)}`;
          }
          // One review by the code planner before the report goes to the lead; a REVISE goes back to the coder once.
          if (!message.is_error && this.reviewReports && planning?.review && !reviewed && !recovered && !abortController.signal.aborted) {
            reviewed = true;
            const planner = this.nameOf(codePlannerOf(this.multi)?.provider);
            if (job) this.tasks.activity(job, { phase: 'planning', waitingFor: 'planner response' }, `${planner} reviews the result…`);
            else progress(`${planner} reviews the result…`);
            const verdict = await planning.review(message.result || '', checks).catch((error) => ({ revise: false, text: '', error: error.message }));
            if (verdict.revise && verdict.text) {
              reviewNote = `${planner} reviewed the first report and asked for changes:\n${verdict.text}`;
              input.push({ type: 'user', message: { role: 'user', content: `# Review from ${planner} before your report reaches the lead\nYour result does not meet the task yet:\n${verdict.text}\n\nFix these, check them again by measurement, then write your report again: what you changed for each point, and the evidence.` },
                parent_tool_use_id: null, session_id: this.memberSessions.get(member.provider) || '' });
              continue;
            }
            reviewNote = verdict.error ? `${planner} could not review the result: ${verdict.error}`
              : verdict.revise ? `${planner} requested changes without listing any problems.`
              : `${planner} reviewed the result and accepted it${verdict.text ? `: ${verdict.text}` : '.'}`;
          }
          toolAccess?.endTurn?.();
          result = message.result || '';
          failed = message.is_error;
          if (background.size) {
            const left = [...background];
            background.clear();
            await Promise.all(left.map(([taskId]) => run.stopTask?.(taskId).catch(() => {})));
            stopped = left.map(([, description]) => description || 'a background command');
          }
          if (job) { job.acceptingUpdates = false; delete job.deliver; }
          await shot;
          await snapshot();
          input.close();
        }
      }
    } catch (error) {
      // The SDK ends a turn Claude Code refused ("Prompt is too long") by throwing "Claude Code returned an error
      // result: …", not only with a result: thrown on, it skipped the compression below and a Jeep coder's 78-minute
      // chat was lost (the lead restarted it fresh). An overflow goes to the recovery like a failed result.
      const message = String(error?.message || '');
      if (!limitReached && !TOO_LONG.test(message) && !(NO_IMAGE_INPUT.test(message) && !imagesRetried)) throw error;
      if (!limitReached) {
        failed = true;
        if (!TOO_LONG.test(result)) result = message.replace(/^Claude Code returned an error result:\s*/, '');
      }
    } finally {
      abortController.signal.removeEventListener('abort', abortTools);
      toolAccess?.close?.();
      if (job) { job.acceptingUpdates = false; delete job.deliver; }
      input.close();
      this.running.delete(abortController);
      progress('');
      // Stopped from outside (the run may end by an abort error, not a result): the lead's next message carries
      // what the task data shows. Not when the lead cancelled it or a resource failure was reported to it.
      if (job?.controller.signal.aborted && !job.cancelledByLead && !job.failureReason && job.startedAt != null) {
        const minutes = Math.max(1, Math.round((this.tasks.now() - job.startedAt) / 60000));
        this.interrupted.push(interruptedReport({ name, task: this.tasks.view(job), note: lastNote, minutes,
          files: changedSince(this.cwd, job.startedAt - 2000) }));
        if (this.interrupted.length > 4) this.interrupted.shift();
      }
    }
    if (job?.controller.signal.aborted) throw new Error('Task cancelled');
    if (limitReached) throw new Error(limitReached);
    // A picture reached an AI whose server takes none: the chat now holds it, so the task starts again in a new one
    // with pictures off (noImageInput), keeping what the first attempt wrote.
    if (failed && !imagesRetried && NO_IMAGE_INPUT.test(result)) {
      markNoImageInput(member.provider);
      if (job) this.tasks.activity(job, {}, 'no image input: restarting the task without pictures');
      const retry = `${assignedTask}\n\n# Restarted by Model Loom\nYour first attempt at this task stopped because your AI server takes no image input and a tool result held a picture. Its file changes are kept: look at what is there before you write. Pictures are off for you now: page_check returns none and you do not Read image files; check by numbers (tests, probes, pixel statistics) and save screenshots for the lead only from the shell.`;
      return this.work(member, retry, { fresh: true, plan, domain, job, verifyCommands, look, stage, imagesRetried: true });
    }
    if (failed && !recovered && this.fitMember && this.memberSessions.has(member.provider) && TOO_LONG.test(result)) {
      return this.work(member, MEMBER_CONTINUE, { recovered: true, job, verifyCommands, verificationRetries });
    }
    if (failed) throw new Error(result || 'the task ended with an error');
    this.fitLater(member);
    const used = this.memberContexts.get(member.provider);
    // The lead's time budget (leadPrompt) is measured against this.
    const minutes = job?.startedAt != null ? Math.max(1, Math.round((this.tasks.now() - job.startedAt) / 60000)) : 0;
    return [
      `Report from ${name}${minutes ? ` (the task took ${minutes} min)` : ''}:`,
      result || '(no report)',
      ...(reviewNote ? ['', reviewNote] : []),
      ...(checks ? ['', checks] : []),
      ...(stopped.length ? ['', `Model Loom stopped what it left running in the background when it reported: ${stopped.join('; ')}.`] : []),
      ...(files.size ? ['', 'Files it wrote:', ...[...files].map((f) => `- ${f}`)] : []),
      ...(used?.totalTokens > 0 && used?.maxTokens > 0 ? ['', `${name}'s context after this task: ${kTokens(used.totalTokens)} of ${kTokens(used.maxTokens)} tokens. Model Loom compresses it when it runs short; size its next task to fit, or give a task that does not build on this one with fresh: true.`] : []),
    ].join('\n');
  }

  // Whether the member's chat already holds half its context window or more.
  crowded(member) {
    const used = this.memberContexts.get(member.provider);
    return !!this.memberSessions.get(member.provider) && used?.totalTokens > 0 && used?.maxTokens > 0
      && used.totalTokens >= used.maxTokens / 2;
  }

  // After a task the member's chat is compressed while the lead reads its report (the AI's server is idle then), so
  // its next task starts at once. A failed or stopped compression leaves the chat; the next task checks it again.
  fitLater(member) {
    const id = this.memberSessions.get(member.provider);
    if (!id || !this.fitMember || this.fitting.has(member.provider)) return;
    const name = this.nameOf(member.provider);
    const progress = (text) => this.session?.emit({ type: 'multi_progress', agent: name, text });
    const controller = new AbortController();
    this.running.add(controller);
    const done = this.fitMember(member.provider, id, {
      force: false, signal: controller.signal, onProgress: ({ step, total }) => progress(`compressing its context, part ${step} of ${total}…`) })
      .then((fitted) => { if (fitted && this.memberSessions.get(member.provider) === id) this.memberSessions.set(member.provider, fitted); })
      .catch(() => {})
      .finally(() => {
        this.running.delete(controller);
        this.fitting.delete(member.provider);
        if (!controller.signal.aborted) progress('');
      });
    done.abort = () => controller.abort();
    this.fitting.set(member.provider, done);
  }

  // Code planner for a coder's task: null unless the team has a planner and this member codes for it. brief() is the
  // task with the plan (another member plans it first; a planning lead already wrote it); server carries
  // ask_code_planner, a few questions per task in one planner session.
  // look: the task is work the user sees; the planner then gives the coder a visual direction unless the brief has one.
  planningFor(member, task, domain = member.roles.includes('model3d') ? 'model3d' : 'code', suppliedPlan = '', job, look = false, stage = '') {
    const modeling = domain === 'model3d';
    // A fix round names its faults already: a short plan of the changes, not a new read of the whole project. Five
    // Jeep planning sessions re-read the same 7-10 files, one per round.
    const fixRound = !modeling && FIX_STAGE.test(stage || '');
    look = look && !modeling;
    const planner = modeling ? modelPlannerOf(this.multi) : codePlannerOf(this.multi);
    if (!planner || planner === member || !member.roles.includes(domain)) return null;
    const label = modeling ? '3D model planner' : 'Code planner';
    const toolName = modeling ? 'ask_3d_model_planner' : 'ask_code_planner';
    const plannerName = this.nameOf(planner.provider);
    const ref = { session: null };
    let asked = 0;
    // A failed question counts too: an unreachable advisor must not block the coder's edits.
    let consulted = false;
    let refunds = 0;
    const trail = activityTrail();
    let sent = 0;
    const coderName = this.nameOf(member.provider);
    const advisor = !modeling && advisorMode(planner);
    let briefed = task;
    const consult = (text, options) => this.consult(planner, member, text, ref, domain, job, options);
    return {
      observe: (message) => trail.observe(message),
      gate: !advisor ? null : (toolName) => (consulted || !ADVISED_EDITS.has(toolName) ? null
        : `Before your first file change, ask ${plannerName} with mcp__planner__ask_code_planner: the approach you plan, the options and which you lean to, and the risks you see. This question is required once per task; then make the change.`),
      // Before the coder's report goes to the lead, the planner checks it. A coder told to ask "before you report a
      // non-trivial change as done" asked 0 times in 4 stages, and its own screenshots passed its own review.
      // Advisor mode only: in plan mode the planner already planned the task before the coder started.
      review: !advisor ? null : async (report, checks) => {
        const context = `# The task ${coderName} worked on\n${briefed}\n\n`;
        const activity = trail.since(0);
        const evidence = checks ? `${checks}\n\nModel Loom measured the outcomes above. Do not re-verify what the commands already prove. Focus on what they cannot prove: the coder's own harness or oracle, edge cases, and requirements no command covers.\n\n` : '';
        const log = activity.text ? `# What ${coderName} did (its notes, tool calls and results, oldest first${activity.dropped ? '; earlier ones left out' : ''})\nLong entries are shortened in this log only.\n${activity.text}\n\n` : '';
        const look = plannerLooks(planner, this.multi)
          ? `Open the screenshots it saved (Read the PNG paths in its report or log), at most ${REVIEW_SHOTS}: the ones that show the task's main requirements, desktop before mobile. Judge what they show yourself, not its description of them.`
          : 'Do not open images: judge by the numbers, the code and the log, and name what only a look at the screenshots can settle.';
        const answer = await this.consult(planner, member, `${context}${log}# Review before the report\n${coderName} is about to report this to the lead:\n${report}\n\n${evidence}Check the result against the task before the lead sees it. Read the changed code where the task is at risk. When the coder's evidence is its own tests or a comparison harness (fuzzer, oracle, reference runner, snapshot), pass counts show only agreement with that harness. Read the harness code and check what it measures against the task's requirements, including how it parses raw output and handles empty output or zero items, the error path, and the first and last element. If the code alone cannot settle whether the harness measures what the task requires, answer VERDICT: REVISE with the exact inputs the coder must run and ask for the raw harness output and the solution's output for each input. ${look} Check what the brief asked for one item at a time. Answer with VERDICT: ACCEPT on the first line when the result meets the task, or VERDICT: REVISE and then the concrete problems, most important first, each with the file or the place on screen and what must change. Do not ask for polish beyond the task.`, { session: null }, domain, job, { turns: REVIEW_TURNS }) || '';
        return reviewVerdict(answer);
      },
      brief: async (currentTask = task) => {
        const task = currentTask;
        briefed = task;
        const needDirection = look && !fixRound && !hasDirection(task);
        if (advisor) {
          if (!needDirection) return task;
          // Advisor mode makes no plan, so without this the coder chose the whole look itself.
          try {
            const direction = await consult(`# Visual direction\nThis task changes what the user sees. Before ${coderName} starts, give the visual direction it builds to: ${DIRECTION_ITEMS}. Exact values, no code, about 200 words. Start with the line "Visual direction".\n\n# Task\n${task}`);
            briefed = direction ? `${task}\n\n# Visual direction from ${plannerName}\nBuild the look to these values; ask ${plannerName} before you depart from them.\n${direction}` : task;
          } catch (error) {
            if (error.code === 'MODEL_RESOURCE') throw error;
          }
          return briefed;
        }
        if (!modeling && (validPlan(suppliedPlan) || (planner === this.lead && hasPlan(task)))) return task;
        try {
          const plan = await consult(fixRound
            ? `Plan this fix round for ${this.nameOf(member.provider)}: for each fault in the task, the file and function to change and the check that proves the fix. ${VISUAL_FAULT_CHECK} Read only the code the faults name. At most about 200 words; no new approach, skeleton or Visual direction.\n\n# Task\n${task}`
            : `Plan this ${modeling ? '3D modeling' : 'code'} task for ${this.nameOf(member.provider)}.${needDirection ? ' It changes what the user sees: end the plan with section 8, Visual direction.' : ''}\n\n# Task\n${task}`, fixRound ? { turns: FIX_PLAN_TURNS } : undefined);
          const fixed = needDirection ? ' Its Visual direction is fixed too: build the look to its values and ask before you depart from them.' : '';
          return plan ? `${task}\n\n# Implementation plan from ${plannerName} (${label})\n${label === 'Code planner' ? `${PLAN_SKELETON}${fixed}` : 'Follow it; where it does not fit the project, do what works and say why in the report.'}\n${plan}` : task;
        } catch (error) {
          if (error.code === 'MODEL_RESOURCE') throw error;
          return `${task}\n\n(No implementation plan: ${plannerName} could not make one: ${error.message})`;
        }
      },
      prompt: advisor
        ? `# Code planner: advisor\n${plannerName} is your advisor, a stronger model you can consult; there is no plan up front, so you plan your own work. Call mcp__planner__${toolName}:\n- always once, after you have read the task's files and before your first file change: the approach you plan and the risks you see (Model Loom refuses Write and Edit until you have asked);\n- before a substantial change whose approach is not obvious;\n- when the code or an API does not behave as you expected, or a fix failed twice.\n${plannerName} reviews your result automatically before your report reaches the lead, so do not ask it to check finished work.\nModel Loom sends your recent notes, tool calls and results with the question, so ask briefly: what you are deciding, the options and which one you lean to. ${look ? `Small things (names, another helper) you decide yourself; ${LOOK_RULE(plannerName)}` : 'Small things (names, styling, another helper) you decide yourself.'} At most ${QUESTIONS_PER_TASK} questions per task. In your report, list the questions you asked, or write "Questions to ${plannerName}: none".`
        : modeling
        ? `# 3D model planner\n${plannerName} plans the model before you build it. Call mcp__planner__${toolName} when proportions or topology fail, tools or budgets differ from the plan, you are choosing a construction or material approach, or a fix failed twice. Include the affected asset, current result, constraints, alternatives and your proposed next step. At most ${QUESTIONS_PER_TASK} questions per task. Report questions asked or "Questions to ${plannerName}: none".`
        : `# Code planner\n${plannerName} plans how the code is built; consult only for a consequential architectural decision the supplied plan cannot resolve. Do not consult for another file, helper, test, naming${look ? '' : ' or styling'} within the approved stage. After repeated failures, inspect the measurements and reconsider the approach; consult for a consequential decision without automatically ending the task. Call mcp__planner__ask_code_planner when:\n- the plan conflicts with the actual API or code and affects correctness;\n- two architectural approaches have materially different constraints or risks.\n${look ? `- you would depart from the Visual direction in your brief.\n` : ''}Ask one self-contained question: the file, the function, the options you see and which one you lean to. At most ${QUESTIONS_PER_TASK} questions per task; ${look ? `names and other small things you decide yourself; ${LOOK_RULE(plannerName)}` : 'names, styling and other small things you decide yourself.'} In your report, list the questions you asked, or write "Questions to ${plannerName}: none".`,
      tools: [tool(toolName, `Ask ${plannerName}, the team's ${label} advisor, how to build a part of this task: when the plan does not fit the code, two approaches compete, or a fix failed twice. Model Loom sends it your recent tool calls and their results with the question, so do not paste code or output it already shows. Up to ${QUESTIONS_PER_TASK} questions per task.`,
          { question: z.string().describe('What you are deciding, the options and which one you lean to; the affected file or asset. Your recent tool calls and results are sent with it.') },
          async ({ question }) => {
            if (asked >= QUESTIONS_PER_TASK) return { content: [{ type: 'text', text: `No questions left for this task (${QUESTIONS_PER_TASK}). Decide yourself and name the choice in your report.` }], isError: true };
            asked++;
            consulted = true;
            const context = !ref.session ? `# The task ${advisor ? `${coderName} works on` : 'you plan for'}\n${briefed}\n\n` : '';
            const previousSent = sent;
            const activity = trail.since(sent);
            const since = sent ? 'its last question' : 'it started';
            sent = trail.count;
            const log = activity.text
              ? `# What ${coderName} did since ${since} (its notes, tool calls and results, oldest first${activity.dropped ? '; earlier ones left out' : ''})\nLong notes, calls and results are shortened in this log only; do not treat a shortened entry as something the coder missed.\n${activity.text}\n\n` : '';
            try {
              return { content: [{ type: 'text', text: await consult(`${context}${log}# Question from ${coderName}\n${question}${advisor ? '' : '\n\nAnswer from this log and what you already read; read a file only when the answer depends on code neither shows.'}`) || '(no answer)' }] };
            } catch (error) {
              sent = Math.min(sent, previousSent);
              if (refunds < 2) {
                refunds++;
                asked--;
              }
              return { content: [{ type: 'text', text: `${plannerName} could not answer: ${error.message}. Decide yourself.` }], isError: true };
            }
          })],
    };
  }

  // One turn of the Code planner AI: read-only tools, no skills or plugins. ref.session keeps the
  // plan and the code it read for the coder's questions in the same task.
  async consult(planner, coder, text, ref, domain = 'code', job, options = {}) {
    const previousWait = job?.waitingFor;
    if (job) this.tasks.activity(job, { waitingFor: 'planner response' }, 'waiting for a planning decision…');
    try {
      return await this.tasks.run(planner.provider, [], child => this.consultWork(planner, coder, text, ref, domain, child, options),
        { stage: 'planning', signal: job?.controller.signal, parentId: job?.id });
    } finally {
      if (job && job.finishedAt === null && !job.controller.signal.aborted)
        this.tasks.activity(job, { waitingFor: previousWait || 'model response' }, 'planning decision returned');
    }
  }

  async consultWork(planner, coder, text, ref, domain, job, { turns } = {}) {
    // A previous coding task may still be compacting this provider's session.
    await this.fitting.get(planner.provider);
    if (job?.controller.signal.aborted) throw new Error('Task cancelled');
    const name = this.nameOf(planner.provider);
    const blocked = this.usage?.blocked(planner.provider);
    if (blocked) throw new Error(blocked);
    const { env, model, queryFactory } = await this.memberEnv(planner.provider);
    const cap = Number(env.MODEL_LOOM_MAX_THINKING) || this.session?.maxThinking;
    const thinking = thinkingOf(planner.thinking, cap) || thinkingOf(this.session?.thinking, cap);
    const abortController = new AbortController();
    const cancelPlan = () => abortController.abort();
    job?.controller.signal.addEventListener('abort', cancelPlan, { once: true });
    if (job?.controller.signal.aborted) abortController.abort();
    this.running.add(abortController);
    const progress = (line) => job ? this.tasks.activity(job, { phase: 'planning', waitingFor: 'model response' }, line)
      : this.session?.emit({ type: 'multi_progress', agent: name, text: line });
    let limitReached = '';
    // Advisor: its own short system prompt instead of Claude Code's, read-only tools and a few turns.
    const advisor = domain === 'code' && advisorMode(planner);
    const maxTurns = turns || (advisor ? ADVISOR_TURNS : PLANNER_TURNS);
    const readResult = async (prompt, options, keepResultOnThrow = false) => {
      let result;
      try {
        const run = (queryFactory || query)({ prompt, options });
        for await (const message of run) {
          if (job && message.type === 'system' && message.subtype === 'api_error') {
            this.tasks.apiError(job, message);
            continue;
          }
          if (job && message.type === 'assistant' && !message.isApiErrorMessage && !message.message?.isApiErrorMessage)
            this.tasks.resumeResponse(job);
          if (message.type === 'system' && message.subtype === 'init') {
            ref.session = message.session_id;
            this.linkChat?.(message.session_id);
          }
          if (message.type === 'assistant') {
            if (this.usage?.count(planner.provider, message.message) && !limitReached) {
              limitReached = this.usage.blocked(planner.provider) || `${name} reached its usage limit`;
              abortController.abort();
            }
          }
          if (message.type === 'result') result = message;
        }
      } catch (error) {
        // On the initial run the SDK can throw after yielding the turn-limit result.
        if (!limitReached && !abortController.signal.aborted && !(keepResultOnThrow && result)) throw error;
      }
      if (limitReached) throw new Error(limitReached);
      if (abortController.signal.aborted) throw new Error('Task cancelled');
      return result;
    };
    progress(advisor ? `advising ${this.nameOf(coder.provider)}…` : ref.session ? `answering ${this.nameOf(coder.provider)}…` : domain === 'model3d' ? 'planning the 3D model…' : 'planning the code…');
    const looks = plannerLooks(planner, this.multi);
    try {
      const options = {
        cwd: this.cwd,
        env: sdkToolEnv({ ...env, MODEL_LOOM_MEMBER: '1', MODEL_LOOM_TEAM: this.teamMark }),
        ...(claudeExecutable ? { pathToClaudeCodeExecutable: claudeExecutable } : {}),
        model: model || undefined,
        ...(thinking ? { effort: thinking.effort, thinking: { type: 'enabled', budgetTokens: thinking.budget } } : {}),
        resume: ref.session || undefined,
        settingSources: this.settingSources,
        skills: [],
        tools: ['Read', 'Glob', 'Grep'],
        strictMcpConfig: true,
        mcpServers: {},
        maxTurns,
        abortController,
        // No pictures for the planner unless it holds the looking (plannerLooks).
        canUseTool: async (toolName, input) => (!looks && toolName === 'Read' && IMAGE_FILE.test(String(input?.file_path || ''))
          ? { behavior: 'deny', message: 'The planner opens no images: judge by the code, the numbers and the log.' }
          : ['Read', 'Glob', 'Grep'].includes(toolName)
          ? { behavior: 'allow', updatedInput: input }
          : { behavior: 'deny', message: advisor ? 'The advisor only reads files.' : 'The planner only reads relevant project files.' }),
        // canUseTool is skipped for reads and under Allow everything; PreToolUse is not.
        hooks: { PreToolUse: [{ hooks: [async ({ tool_name: tool, tool_input: input = {} }) => (!looks && tool === 'Read' && IMAGE_FILE.test(String(input.file_path || ''))
          ? { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'The planner opens no images: judge by the code, the numbers and the log.' } }
          : {})] }] },
        systemPrompt: advisor ? advisorPrompt(this.multi, planner, coder, this.nameOf)
          : { type: 'preset', preset: 'claude_code', append: plannerPrompt(this.multi, planner, coder, this.nameOf, domain, this.windowOf(coder.provider)) },
      };
      let result = await readResult(text, options, true);
      const atTurnLimit = result?.subtype === 'error_max_turns';
      if (atTurnLimit) {
        const turnLimitError = `${name} reached its turn limit (${maxTurns} turns) before answering`;
        if (!ref.session) throw new Error(turnLimitError);
        try {
          result = await readResult(
            'You have no turns left to read files. Answer the question now from what you have read; say what you could not check.',
            { ...options, resume: ref.session, tools: [], maxTurns: 1 },
          );
        } catch (error) {
          if (limitReached || abortController.signal.aborted) throw error;
          throw new Error(turnLimitError);
        }
        if (result?.is_error || result?.subtype === 'error_max_turns' || !result?.result?.trim())
          throw new Error(turnLimitError);
      }
      if (result?.is_error) throw new Error(result.result || result.subtype || 'no answer');
      let answer = (result?.result || '').trim();
      if (advisor && answer.length > ADVICE_CHARS)
        answer = `${answer.slice(0, ADVICE_CHARS)}\n…[advice cut at ${ADVICE_CHARS} characters]`;
      return atTurnLimit ? `${answer}\n…[answered at the turn limit]` : answer;
    } finally {
      job?.controller.signal.removeEventListener('abort', cancelPlan);
      this.running.delete(abortController);
      progress('');
    }
  }

  // Work still going: a task not finished, or a run in flight.
  get busy() {
    return this.running.size > 0 || [...this.tasks.jobs.values()].some((job) => job.finishedAt === null);
  }

  // Reports of tasks stopped from outside since the lead's last message, once (AgentSession.sendPrepared).
  takeInterrupted() {
    return this.interrupted.splice(0);
  }

  abort() {
    this.tasks.abort();
    for (const controller of this.running) controller.abort();
    this.stopProcesses?.(this.teamMark);
  }
}

// The processes whose environment holds MODEL_LOOM_TEAM=<one of marks>, the process groups they are in and everything
// they started, from `ps axwwe -o pid=,ppid=,pgid=,command=`. A job a member detached (nohup … & disown) moves to launchd
// but stays in the group of the command that started it, and macOS hides the environment of its own programs (zsh,
// sleep): the group and the children find them. Model Loom's own group is never included.
export function markedPids(marks, stdout, self = process.pid) {
  const needles = new Set(marks.filter(Boolean).map((mark) => `MODEL_LOOM_TEAM=${mark}`));
  const all = [];
  for (const line of String(stdout).split('\n')) {
    const [, pid, ppid, pgid, rest] = /^\s*(\d+)\s+(\d+)\s+(\d+)\s(.*)$/.exec(line) || [];
    if (pid) all.push({ pid: +pid, ppid: +ppid, pgid: +pgid, marked: needles.size > 0 && rest.split(/\s/).some((word) => needles.has(word)) });
  }
  const ownGroup = all.find((item) => item.pid === self)?.pgid;
  const groups = new Set(all.filter((item) => item.marked && item.pgid > 1 && item.pgid !== ownGroup).map((item) => item.pgid));
  const found = new Set();
  for (const queue = all.filter((item) => item.marked || groups.has(item.pgid)).map((item) => item.pid); queue.length;) {
    const pid = queue.pop();
    if (found.has(pid) || pid === self || pid <= 1) continue;
    found.add(pid);
    queue.push(...all.filter((item) => item.ppid === pid).map((item) => item.pid));
  }
  return [...found];
}
const PS_ARGS = ['axwwe', '-o', 'pid=,ppid=,pgid=,command='];
const PS_BUFFER = 64 * 1024 * 1024;

// Ends a team's processes (above). ps shows environments only on macOS and Linux; nothing on Windows.
export function stopMarkedProcesses(mark, { run = execFile, kill = process.kill, platform = process.platform, self = process.pid } = {}) {
  if (!mark || platform === 'win32') return;
  run('ps', PS_ARGS, { maxBuffer: PS_BUFFER }, (error, stdout) => {
    if (error) return;
    for (const pid of markedPids([mark], stdout, self)) try { kill(pid, 'SIGTERM'); } catch { /* already gone */ }
  });
}

// The same at once, for quitting: the app is gone before an async ps answers.
export function markedProcessesSync(marks) {
  if (!marks.some(Boolean) || process.platform === 'win32') return [];
  try { return markedPids(marks, execFileSync('ps', PS_ARGS, { maxBuffer: PS_BUFFER, encoding: 'utf8' })); } catch { return []; }
}
