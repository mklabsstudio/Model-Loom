// Multi AI: several AIs from Settings → AI in one chat. One member leads (the one with the Planning role,
// else the first): the chat runs on its server, and it hands work of the other members' roles to them
// through the `delegate` tool. Each member keeps its own Claude Code session for the whole chat, so the
// Coder that drew the hero image remembers it when asked for the icons. Rules format: Multi_Readme.md.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { query, createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { claudeExecutable, guardRepeats, MessageQueue, sdkToolEnv, THINKING } from './sessions.js';
import { syncContextWindow } from './context.js';
import { roleTools } from './tool-profile.js';

// writes: the role changes project files. Two members with such a role would overwrite each other's work in the
// shared folder, so the first one in the team gets its tasks and the next one only when the first cannot; and two
// members sharing such a role never work at the same time (MultiTeam.run). The other roles may run in parallel.
// Every role is a contract in four parts: what the member owns, what the lead must send with a task,
// what the member returns, and its limits. The lead gets the whole table; a member only its own rows.
export const ROLES = [
  {
    id: 'planning', label: 'Planning',
    owns: 'splitting the user\'s request into steps, deciding who does each step, writing the briefs for the other members, putting their results together',
    input: 'the user\'s request and the project',
    output: 'the plan, the delegated briefs, the finished result for the user',
    limits: 'does not do a step whose role another member owns; checks each result before using it',
  },
  {
    id: 'code-planning', label: 'Code planning',
    owns: 'how the code is built: the implementation plan for each code task (where to start, which functions and files, in what order, the data flow) and answers to the coder\'s questions while it works',
    input: 'the code task and the files involved',
    output: 'a short plan: numbered steps, functions and files, the scheme to follow, risks; answers in a few lines',
    limits: 'writes and edits no files and runs no commands; reads only the code it needs; no code longer than a signature or a few lines',
  },
  {
    id: 'model3d-planning', label: '3D model planning',
    owns: 'planning each 3D modeling task: silhouette, proportions, construction order, geometry, materials, UVs, export and validation; advising the modeler during execution',
    input: 'modeling task, references and relevant project files, target engine, units, budgets and output format',
    output: 'a concise six-section construction brief: reference/style, shape contract, part construction and attachments, surface/material recipe, visual checkpoints, delivery constraints; short corrective answers grounded in the current geometry',
    limits: 'reads only relevant files with Read, Glob and Grep; writes no files and runs no commands; guides the modeler rather than implementing the model; at most three follow-up consultations per modeling task',
  },
  {
    id: 'text', writes: true, label: 'Text generation',
    owns: 'prose: page copy, descriptions, articles, messages, UI texts',
    input: 'topic, audience, tone, language, length, where the text goes',
    output: 'the text itself, or the file it was written to',
    limits: 'prose only: HTML markup, CSS, JavaScript and putting text or image paths into a page are code work, not text generation; no invented facts, prices or names; asks for missing facts in the report instead of guessing',
  },
  {
    id: 'code', writes: true, label: 'Code generation',
    owns: 'writing and changing code, including HTML pages, CSS, JavaScript, inserting text and image paths into pages, config and build files',
    input: 'what to build or change, files involved, constraints (framework, style), how to check it',
    output: 'changed files with one line each on what changed, how it was checked',
    limits: 'stays inside the files and scope of the brief; runs the check it was given',
  },
  {
    id: 'image', label: 'Image generation',
    owns: 'images: illustrations, icons, logos, backgrounds, placeholders, photos',
    input: 'for each image: purpose, subject, style, size in px, format, file path to save to',
    output: 'for each image: saved file path, size, alt text',
    limits: 'saves real files in the project (an image model saves PNG; a chat model draws SVG unless a tool for another format exists); never returns only a description',
  },
  {
    id: 'model3d', writes: true, label: '3D model generation',
    owns: 'creating 3D assets from descriptions and references: geometry, materials, UVs, textures, procedural model scripts and export; validating its own assets',
    input: 'object and references, visual style, dimensions and units, target engine, axes and pivot, triangle and texture budgets, output paths and format; required moving parts or rig',
    output: 'saved model and editable source or reproducible script, preview paths when rendering is available, dimensions, axes and pivot, triangle/material/texture counts, export reload checks and known limitations',
    limits: 'uses only available modeling or generation tools; first checks silhouette and proportions, then details; keeps scripts within the asset scope and leaves application integration to the coder; preserves project units and conventions; defaults to GLB for game assets when no format is specified; checks normals, geometry, materials and texture paths, then reopens the exported file; never presents an image, unexecuted script or unchecked export as a verified 3D model; reports unavailable tools and missing checks honestly',
  },
  {
    id: 'video', label: 'Video generation',
    owns: 'video clips: intros, backgrounds, product shots, animations, image-to-video',
    input: 'for each clip: what happens, camera, style, sound, length in seconds, file path (.mp4), optional first-frame image; size only for HD (1344x768)',
    output: 'for each clip: saved file path, length, size',
    limits: 'saves real MP4 files in the project; one call per clip; never returns only a description',
  },
  {
    id: 'speech', label: 'Speech generation & voice cloning',
    owns: 'voice-over, narration, spoken UI messages; saved and cloned voices',
    input: 'the exact text, voice (saved voice id or a speaker), tone, language, file path (.mp3/.wav); for a cloned voice: a clean 5–30 s recording and its transcript',
    output: 'saved audio file paths; ids of saved voices',
    limits: 'saves real audio files in the project; clones only voices the user provided',
  },
  {
    id: 'transcription', label: 'Speech recognition',
    owns: 'turning speech in audio files into text and subtitles',
    input: 'the audio file, language, whether timestamps or subtitles (.srt) are needed',
    output: 'the transcript, and the saved .txt/.srt path',
    limits: 'writes what is said, does not rewrite it',
  },
  {
    id: 'audio', label: 'Music & audio editing',
    owns: 'music, songs, sound effects; editing, converting and separating recordings',
    input: 'for music: style, mood, tempo, lyrics or instrumental, length; for edits: the source file and what to change; file path to save to',
    output: 'saved audio file paths with length',
    limits: 'saves real audio files in the project; keeps the source file',
  },
  {
    id: 'review', label: 'Code review',
    owns: 'reading changes for bugs, security problems and missed requirements',
    input: 'files or diff to review, what they should do',
    output: 'findings ranked by severity with file:line, or "no findings"',
    limits: 'does not edit files unless the brief says to fix',
  },
  {
    id: 'testing', writes: true, label: 'Testing & debugging',
    owns: 'writing and running tests, reproducing and fixing failures',
    input: 'what to test or the failure, how to run it',
    output: 'commands run, pass/fail with output, the fix if one was made',
    limits: 'reports failing output faithfully; no disabled or skipped tests to make a run pass',
  },
  {
    id: 'testing-noshot', writes: true, label: 'Testing & debugging (no screenshots)',
    owns: 'writing and running tests, reproducing and fixing failures; checking the result by tests, builds, logs, HTTP responses and page text, never by screenshots',
    input: 'what to test or the failure, how to run it',
    output: 'commands run, pass/fail with output, the fix if one was made, and what could only be checked by eye',
    limits: 'takes no screenshots and opens no images, also when a rule or skill says to: checks a page through its text, DOM and computed styles (browser_read, tests, curl) and lists what only a look would show as not checked; reports failing output faithfully; no disabled or skipped tests to make a run pass',
  },
  {
    id: 'research', label: 'Research',
    owns: 'reading docs, the codebase or the web to answer a question',
    input: 'the question and where to look',
    output: 'the answer with sources (URLs or file paths)',
    limits: 'says what it could not confirm',
  },
  {
    id: 'design', writes: true, label: 'UI/UX design',
    owns: 'layout, colors, typography, components, responsive behaviour',
    input: 'the page or component, brand or style notes, target devices',
    output: 'the CSS/markup or a written spec with exact values',
    limits: 'keeps to the existing design system when there is one',
  },
  {
    id: 'docs', writes: true, label: 'Documentation',
    owns: 'README, guides, comments, changelogs',
    input: 'what to document and for whom',
    output: 'the written files',
    limits: 'documents what exists, not plans',
  },
  {
    id: 'translation', writes: true, label: 'Translation',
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

// Roles that write and run code; testing-noshot is Testing & debugging that checks without screenshots.
const BUILD_ROLES = ['code', 'design', 'model3d', 'testing', 'testing-noshot'];
const TESTING = ['testing', 'testing-noshot'];
// Code planning: one AI per team plans each code task for the coder and answers its questions (consult).
export const codePlannerOf = (multi) => multi.members.find((m) => m.roles.includes('code-planning')) || null;
export const modelPlannerOf = (multi) => multi.members.find((m) => m.roles.includes('model3d-planning')) || null;
const QUESTIONS_PER_TASK = 3;
const PLANNER_TURNS = 12;
// A brief that already carries an implementation plan (the lead wrote one, e.g. for a new project): no separate planning run.
// "Implementation plan: none yet" or "Implementation plan is missing" is not a plan: the heading must be followed by real steps.
function hasPlan(text) {
  const heading = /^[\s#*>_-]*implementation plan[\s*>_-]*:/im;
  const match = heading.exec(text);
  if (!match) return false;
  // Only the heading line and the two lines after it count as the plan's steps.
  const after = text.slice(match.index + match[0].length).split('\n').slice(0, 3).join('\n');
  return /[\s*>_-]*(?:[1-9][.)]|[-*])\s+\S/.test(after);
}
export const noScreenshots = (member) => !!member?.roles.includes('testing-noshot');
// What a no-screenshot member may not call: the browser's screenshot, reading a picture, a screen capture in the shell.
const PICTURE = /\.(?:png|jpe?g|gif|webp|bmp|tiff?|ico|avif|heic)$/i;
const SCREENSHOT_COMMAND = /\bscreencapture\b|\bscrot\b|gnome-screenshot|playwright\s+screenshot|--screenshot\b|\.screenshot\(/i;
function screenshotCall({ tool_name: name, tool_input: input = {} }) {
  if (name === 'mcp__browser__browser_screenshot' || /^mcp__computer__computer_(observe|click|press|type|key|scroll)$/.test(name)) return true;
  if (name === 'Read') return PICTURE.test(input.file_path || '');
  if (name === 'Bash') return SCREENSHOT_COMMAND.test(input.command || '');
  return false;
}

export const leadOf = (multi) => multi.members.find((m) => m.roles.includes('planning')) || multi.members[0];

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
  for (const m of others) for (const id of m.roles) if (roleById[id] && id !== 'planning') (holders[id] ||= []).push(m);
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
  const rolesOf = (member) => [...member.roles, ...(noScreenshots(member) ? ['testing'] : []), ...(customCode(member.custom)?.source === '.' ? ['code'] : [])];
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
const CODE_SKILLS = new Set(['code-correctness', 'fix-bug', 'game-visuals', 'physics-simulation', 'web-site']);

// Appended to the lead's system prompt. hasServer(providerId): whether that AI has a Base URL.
export function leadPrompt(multi, nameOf, hasServer = () => false) {
  const lead = leadOf(multi);
  const others = multi.members.filter((m) => m !== lead);
  const drawers = others.filter((m) => drawsImages(m, hasServer));
  const media = [...new Set(others.flatMap((m) => toolRoles(m, hasServer)))];
  const delegates = others.some((m) => !onlyTools(m, hasServer));
  const tools = media.length ? `for ${media.map((id) => TOOL_ROLES[id].what).join(', ')}, their tools (named below)` : '';
  const through = [delegates && 'the `mcp__multi__delegate` tool', tools].filter(Boolean).join(' and, ');
  const coder = delegatedCode(multi)[0];
  const checker = checkerOf(multi);
  return [
    `# Multi AI team "${multi.name}"`,
    `You are ${nameOf(lead.provider)}, the lead of this team. The user talks to you; the other members work for you through ${through}.`,
    'Your roles:',
    ...roleLines(lead),
    ...others.flatMap((m) => [memberHeading(m, nameOf, hasServer), ...briefLines(m, onlyTools(m, hasServer))]),
    '',
    'Who does what:',
    '- Team roles decide WHO does a step; skills and rules only say HOW. A skill does not grant another member\'s role.',
    '- A step whose role a member owns is theirs for the whole chat, at any size, even if you could do it, and when the user names a member for a kind of work. When a member owns code, a new empty HTML file, a one-line fix, adding an image src, CSS centering and final integration are its work too.',
    ...(coder ? [
      `- You do not implement code or run shell commands${customCode(lead.custom) ? ', except the files your Custom rules name' : ''}: HTML/CSS/JavaScript, file integration and shell work go to "${nameOf(coder.provider)}". You inspect with Read/Glob/Grep${checker ? '' : ' and review the result in the browser'}; your Text generation role (if selected) supplies the copy.`,
    ] : []),
    ...codePlanLines(multi, lead, coder, nameOf),
    ...modelPlanLines(multi, lead, nameOf),
    ...(checker && noScreenshots(checker) ? [
      `- Running the result, the browser and tests are "${nameOf(checker.provider)}"'s work: rules and skills that say to verify name what must be checked, not who checks. It checks without screenshots (tests, logs, page text and DOM): put the checks in its brief, do not ask it for screenshots, and judge its report.`,
    ] : checker ? [
      `- Running the result, the browser, screenshots and tests are "${nameOf(checker.provider)}"'s work: rules and skills that say to verify or take screenshots name what must be checked, not who checks. Put the checks in its brief; judge its report and the screenshot files it names.`,
    ] : []),
    '',
    'How to work:',
    ...(drawers.length ? [
      '- Images: one generate_image call per image, with a complete visual prompt (subject, composition, style, colors, lighting; the member\'s Custom rules apply), the size in px (multiples of 16) and the project path (assets/img/name.png). Use exactly the returned paths, relative to the file that uses them.',
      '- One image by default, a logo too; variants only when the user asks. A successful result completes that step: never generate it again, also not after a failed code write or delegation; pass its path on.',
      '- Do not open generated images to check them: the returned path is enough. Open one only when the user asks or a next step needs what is in it (free space for text, colors to match).',
      '- A change to an existing image goes to `mcp__images__edit_image` (group image_edit), not a new generation; it saves a new file and keeps the source.',
    ] : []),
    ...media.filter((id) => MEDIA_HOW[id]).map((id) => MEDIA_HOW[id]),
    ...sharingLines(others, nameOf, hasServer),
    ...(delegates ? [
      '- Call `mcp__multi__delegate` yourself with the member\'s name exactly as written above. The member does not see this chat: a brief carries everything its Brief line asks for, with exact paths to write to and to read (it never searches the disk).',
      '- Members share the project folder. Send independent briefs in parallel (several delegate calls in one message); wait only where the next step needs a result.',
      '- Read each result and use the files it names; if it is wrong or missing, delegate again with what to fix.',
    ] : []),
    '- There is no subagent (Agent/Task) tool in this chat.',
  ].join('\n');
}

// How the lead works with Code planning: its own plan in each code brief, or the plan another member makes.
function codePlanLines(multi, lead, coder, nameOf) {
  const planner = codePlannerOf(multi);
  if (!planner || !coder || coder === planner) return [];
  const asks = `"${nameOf(coder.provider)}" may ask ${planner === lead ? 'you' : `"${nameOf(planner.provider)}"`} up to ${QUESTIONS_PER_TASK} questions per task while it works.`;
  if (planner === lead) return [`- You hold Code planning. For a change to existing code, the brief says what to change and why; leave the how out: Model Loom runs a separate planning session of yours that reads the code and adds the plan to the brief. For a new project with no code to read yet, end the brief with "Implementation plan:" - where to start, the functions and files, the order, the scheme to follow; no code bodies; then no separate planning runs. ${asks}`];
  return [`- Code planning is "${nameOf(planner.provider)}"'s: Model Loom has it plan each code task and adds the plan to the coder's brief. Your brief says what to build; leave how to the plan, and do not delegate to "${nameOf(planner.provider)}" for it. ${asks}`];
}

function modelPlanLines(multi, lead, nameOf) {
  const planner = modelPlannerOf(multi);
  const modelers = multi.members.filter((m) => m !== planner && m.roles.includes('model3d'));
  if (!planner || !modelers.length) return [];
  return [`- 3D model planning is "${nameOf(planner.provider)}"'s: Model Loom runs a separate read-only planning session before each modeling task and adds its implementation plan to the modeler's brief. Send the requirements and an explicit reference manifest: accessible image/asset paths or descriptions, available views, target style, identity cues, dimensions or estimated ratios, output format and constraints. Photos in your chat are not automatically visible to the planner or modeler; state unavailable evidence and do not claim photo-based validation from prose alone. Do not delegate separately for the plan. Each modeler may ask it up to ${QUESTIONS_PER_TASK} questions per task via mcp__planner__ask_3d_model_planner. This is independent of Code planning, including when you hold both roles.`];
}

// The system prompt of the Code planning AI when it plans or answers the coder (consult).
function plannerPrompt(multi, planner, coder, nameOf, domain = 'code') {
  if (domain === 'model3d') return [
    `# Multi AI team "${multi.name}": 3D model planning`,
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
    'Answer follow-up questions briefly: observed defect and evidence, likely construction cause, exact part/parameter to change, views to recheck. Preserve the chosen style and correct constraints. If the question supplies no render or measurements, distinguish a hypothesis from a verified diagnosis; improve the plan when the modeler finds a problem.',
  ].join('\n');
  return [
    `# Multi AI team "${multi.name}": Code planning`,
    `You are ${nameOf(planner.provider)}, the code planner of this team. "${nameOf(coder.provider)}" writes the code; you only guide it.`,
    'Read only the code you need (Read, Glob, Grep). Write no files and give no full code: at most a signature or a few lines.',
    'Keep every answer short: numbered steps or a few lines, with exact file paths and function names. Name every file the coder must read or change; it does not search the disk for them.',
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
    '',
    'Do the task in the project folder with your tools, then end with a short report for the lead: what you did, every file you created or changed (path relative to the project), and anything you could not do.',
  ].filter(Boolean).join('\n');
}

// Tools a member gets: the lean set without asking the user, plans and subagents.
const MEMBER_DROP = new Set(['AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode', 'Task', 'Agent']);
// The lead hands work out only through delegate: a subagent (Agent/Task) would run on the lead's own server
// and leave the members idle, which weaker leads otherwise reach for.
export const LEAD_DROP = ['Task', 'Agent'];
const SNAPSHOT_EVERY_MS = 3000;
const NO_SCREENSHOT = { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny',
  permissionDecisionReason: 'Your role checks without screenshots or images. Check through tests, logs, curl, browser_read (page text and elements) or computed styles, and list what only a look would show as not checked.' } };
const FILE_TOOLS = { Edit: 'file_path', MultiEdit: 'file_path', Write: 'file_path', NotebookEdit: 'notebook_path' };

export class MultiTeam {
  // memberEnv(providerId) → { env, model, instructions, rules }; session: the lead's AgentSession (set after it starts).
  // usage: { blocked(providerId) → why the AI may not work now (its usage limit) or '', count(providerId, message)
  // → true when the AI just reached its limit } (main.js).
  // library() → { skills: [{ tool, description }], rules: [{ id, name, description }] }: what the lead may hand a member
  // for a task; ruleText(ids) → those rules' text (main.js).
  constructor({ multi, cwd, nameOf, modelOf, memberEnv, hasServer, tools, disallowedTools, settingSources, plugins, usage, library, ruleText }) {
    this.multi = multi;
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
    this.memberSessions = new Map();   // provider id → the member's SDK session id, resumed on the next task
    this.memberContexts = new Map();   // last context snapshot, retained after a member's query exits
    this.mediaRequests = new Map();    // provider id → { done, failed }: calls of the media tools that this AI served
    this.running = new Set();          // AbortControllers of the tasks running now
    this.writing = new Map();          // role id → the task (a Promise) of the member writing files for it now
    this.lead = leadOf(multi);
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
    return [leadPrompt(this.multi, this.nameOf, this.hasServer), this.assignPrompt()].filter(Boolean).join('\n');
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
      ...(chosenSkills.length ? [`Skills for this task (chosen by the lead): ${chosenSkills.map((s) => `\`${s.tool}\``).join(', ')}. Load each with the Skill tool before you start and follow it.`] : []),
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
      permissionDecisionReason: `This is code work assigned to "${this.nameOf(coders[0].provider)}", not the lead's Planning/Text generation role. Use mcp__multi__delegate with that member and a complete brief, even for a small HTML file, image placement or a one-line fix. If deferred, load it with ToolSearch query "select:mcp__multi__delegate" first. Reuse any image already generated; do not generate it again. Do not retry through Bash or another writing tool. You may still inspect files and write prose.` } };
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
        tool('delegate', `Give a task to a team member (${names.join(', ')}) and wait for its report. The member keeps its memory of earlier tasks in this chat but does not see the chat itself: write a complete brief.`,
          {
            member: z.string().describe(`One of: ${names.join(', ')}`),
            task: z.string().describe('The complete brief'),
            skills: z.array(z.string()).optional().describe('Skills the member loads for this task (names from "Skills and rules for members")'),
            rules: z.array(z.string()).optional().describe('Rules the member follows for this task (file names from "Skills and rules for members")'),
          },
          async ({ member, task, skills, rules }) => {
            const target = this.findMember(member);
            if (!target) return { content: [{ type: 'text', text: `No member named "${member}". Members: ${names.join(', ')}.` }], isError: true };
            const { brief, unknown } = this.assigned(task, { skills, rules });
            try {
              const report = await this.run(target, brief);
              return { content: [{ type: 'text', text: unknown.length ? `Not passed (no such skill or rule): ${unknown.join(', ')}.\n\n${report}` : report }] };
            } catch (error) {
              return { content: [{ type: 'text', text: `${this.nameOf(target.provider)} failed: ${error.message}` }], isError: true };
            }
          }),
      ],
    });
  }

  // Members that share a file-writing role take turns: a task waits until the other one's task is done.
  async run(member, task) {
    const shared = member.roles.filter((id) => roleById[id]?.writes && this.members().some((m) => m !== member && m.roles.includes(id)));
    const before = [...new Set(shared.map((id) => this.writing.get(id)).filter(Boolean))];
    if (before.length) this.session?.emit({ type: 'multi_progress', agent: this.nameOf(member.provider), text: 'waiting for the member writing the same files…' });
    const done = (async () => {
      await Promise.allSettled(before);
      return this.work(member, task);
    })();
    for (const id of shared) this.writing.set(id, done);
    try {
      return await done;
    } finally {
      for (const id of shared) if (this.writing.get(id) === done) this.writing.delete(id);
    }
  }

  async work(member, task) {
    const name = this.nameOf(member.provider);
    const blocked = this.usage?.blocked(member.provider);
    if (blocked) throw new Error(blocked);
    let limitReached = '';
    const { env, model, instructions, rules, contextInfo, refreshContextLimits, toolAccess, skills, skillCatalog, sdkSettings, plugins, queryFactory } = await this.memberEnv(member.provider);
    let context = contextInfo;
    // The member's own thinking level from the team settings, else the chat's current one.
    const thinking = THINKING[member.thinking] || THINKING[this.session?.thinking];
    const disallowed = [...(this.disallowedTools || []), ...(noScreenshots(member) ? ['mcp__browser__browser_screenshot'] : [])];
    const plans = ['code', 'model3d'].map((domain) => this.planningFor(member, task, domain)).filter(Boolean);
    const planning = plans.length ? {
      brief: async () => { for (const plan of plans) task = await plan.brief(task); return task; },
      prompt: plans.map((plan) => plan.prompt).join('\n\n'),
      server: createSdkMcpServer({ name: 'planner', alwaysLoad: true, version: '1.0.0', tools: plans.flatMap((plan) => plan.tools) }),
    } : null;
    if (planning) {
      task = await planning.brief();
      if (toolAccess) toolAccess.servers.planner = planning.server;
    }
    const mcpServers = toolAccess ? toolAccess.servers : planning ? { planner: planning.server } : null;
    const abortController = new AbortController();
    abortController.signal.addEventListener('abort', () => toolAccess?.abort?.(), { once: true });
    this.running.add(abortController);
    const progress = (text) => this.session?.emit({ type: 'multi_progress', agent: name, text });
    const files = new Set();
    let result = '';
    let failed = false;
    // Keep stdin open until the final context snapshot is read; a string prompt exits after its answer.
    const input = new MessageQueue();
    const repeats = guardRepeats({ hint: 'If the brief cannot be done this way, end with your report and say what is missing.', onStop: progress });
    // The member's context while it works, not only at the end of its task: at most every few seconds, one at a time.
    let run = null;
    let shot = null;
    let shotAt = 0;
    const snapshot = async () => {
      context = await syncContextWindow(run, refreshContextLimits, context).catch(() => context);
      const usage = await run.getContextUsage({ detail: 'summary' }).catch(() => null);
      if (!usage) return;
      const current = { ...usage, ...context };
      this.memberContexts.set(member.provider, current);
      this.session?.emit({ type: 'multi_context', provider: member.provider, context: current });
    };
    try {
      progress('working…');
      run = (queryFactory || query)({
        prompt: input,
        options: {
          cwd: this.cwd,
          // The skill router leaves out the skills a member has no tools for (memberExclude).
          env: sdkToolEnv({ ...env, MODEL_LOOM_MEMBER: '1' }),
          ...(claudeExecutable ? { pathToClaudeCodeExecutable: claudeExecutable } : {}),
          model: model || undefined,
          permissionMode: this.session?.permissionMode || 'default',
          allowDangerouslySkipPermissions: true,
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
          hooks: { PreToolUse: [{ hooks: [async (call) => (noScreenshots(member) && screenshotCall(call) ? NO_SCREENSHOT : repeats.check(call))] }] },
          systemPrompt: { type: 'preset', preset: 'claude_code', append: [memberPrompt(this.multi, member, this.nameOf, instructions, rules), planning?.prompt, toolAccess?.prompt()].filter(Boolean).join('\n\n') },
          // The member's file and shell actions are approved in the chat like the lead's.
          canUseTool: (toolName, input, options) => this.session.askPermission(toolName, input, options, name),
        },
      });
      toolAccess?.attach(run);
      await toolAccess?.prepare(task);
      input.push({ type: 'user', message: { role: 'user', content: task }, parent_tool_use_id: null, session_id: this.memberSessions.get(member.provider) || '' });
      for await (const message of run) {
        if (message.type === 'system' && message.subtype === 'init') this.memberSessions.set(member.provider, message.session_id);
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
            if (block.type !== 'tool_use') continue;
            const file = block.input?.[FILE_TOOLS[block.name]];
            if (file) files.add(file);
            progress(`${block.name}${file ? ` ${file.split('/').pop()}` : ''}`);
          }
        }
        if (message.type === 'result') {
          const continuation = !message.is_error && toolAccess?.continuation();
          if (continuation) {
            input.push({ type: 'user', message: { role: 'user', content: continuation }, parent_tool_use_id: null, session_id: this.memberSessions.get(member.provider) || '' });
            continue;
          }
          toolAccess?.endTurn?.();
          result = message.result || '';
          failed = message.is_error;
          await shot;
          await snapshot();
          input.close();
        }
      }
    } catch (error) {
      if (!limitReached) throw error;
    } finally {
      toolAccess?.close?.();
      input.close();
      this.running.delete(abortController);
      progress('');
    }
    if (limitReached) throw new Error(limitReached);
    if (failed) throw new Error(result || 'the task ended with an error');
    return [
      `Report from ${name}:`,
      result || '(no report)',
      ...(files.size ? ['', 'Files it wrote:', ...[...files].map((f) => `- ${f}`)] : []),
    ].join('\n');
  }

  // Code planning for a coder's task: null unless the team has a planner and this member codes for it. brief() is the
  // task with the plan (another member plans it first; a planning lead already wrote it); server carries
  // ask_code_planner, a few questions per task in one planner session.
  planningFor(member, task, domain = member.roles.includes('model3d') ? 'model3d' : 'code') {
    const modeling = domain === 'model3d';
    const planner = modeling ? modelPlannerOf(this.multi) : codePlannerOf(this.multi);
    if (!planner || planner === member || !member.roles.includes(domain)) return null;
    const label = modeling ? '3D model planning' : 'Code planning';
    const toolName = modeling ? 'ask_3d_model_planner' : 'ask_code_planner';
    const plannerName = this.nameOf(planner.provider);
    const ref = { session: null };
    let asked = 0;
    const consult = (text) => this.consult(planner, member, text, ref, domain);
    return {
      brief: async (currentTask = task) => {
        const task = currentTask;
        if (!modeling && planner === this.lead && hasPlan(task)) return task;
        try {
          const plan = await consult(`Plan this ${modeling ? '3D modeling' : 'code'} task for ${this.nameOf(member.provider)}.\n\n# Task\n${task}`);
          return plan ? `${task}\n\n# Implementation plan from ${plannerName} (${label})\nFollow it; where it does not fit the project, do what works and say why in the report.\n${plan}` : task;
        } catch (error) {
          return `${task}\n\n(No implementation plan: ${plannerName} could not make one: ${error.message})`;
        }
      },
      prompt: modeling
        ? `# 3D model planning\n${plannerName} plans the model before you build it. Call mcp__planner__${toolName} when proportions or topology fail, tools or budgets differ from the plan, you are choosing a construction or material approach, or a fix failed twice. Include the affected asset, current result, constraints, alternatives and your proposed next step. At most ${QUESTIONS_PER_TASK} questions per task. Report questions asked or "Questions to ${plannerName}: none".`
        : `# Code planning\n${plannerName} plans how the code is built; asking costs little and saves rework. Call mcp__planner__ask_code_planner before you go on when:\n- the plan does not fit the code you found, or skips a part you have to build;\n- you are choosing between two approaches (structure, state, where a change belongs) that the plan does not name;\n- you are about to change a file or function the plan does not mention;\n- the same fix failed twice.\nAsk one self-contained question: the file, the function, the options you see and which one you lean to. At most ${QUESTIONS_PER_TASK} questions per task; names, styling and other small things you decide yourself. In your report, list the questions you asked, or write "Questions to ${plannerName}: none".`,
      tools: [tool(toolName, `Ask ${plannerName}, the team's ${label} advisor, how to build a part of this task: when the plan does not fit the code, two approaches compete, or a fix failed twice. Up to ${QUESTIONS_PER_TASK} questions per task.`,
          { question: z.string().describe('Self-contained: affected file or asset, current result, what you are deciding and the options') },
          async ({ question }) => {
            if (asked >= QUESTIONS_PER_TASK) return { content: [{ type: 'text', text: `No questions left for this task (${QUESTIONS_PER_TASK}). Decide yourself and name the choice in your report.` }], isError: true };
            asked++;
            const context = !ref.session ? `# The task you plan for\n${task}\n\n` : '';
            try {
              return { content: [{ type: 'text', text: await consult(`${context}# Question from ${this.nameOf(member.provider)}\n${question}`) || '(no answer)' }] };
            } catch (error) {
              return { content: [{ type: 'text', text: `${plannerName} could not answer: ${error.message}. Decide yourself.` }], isError: true };
            }
          })],
    };
  }

  // One turn of the Code planning AI: read-only tools, no skills or plugins, a short answer. ref.session keeps the
  // plan and the code it read for the coder's questions in the same task.
  async consult(planner, coder, text, ref, domain = 'code') {
    const name = this.nameOf(planner.provider);
    const blocked = this.usage?.blocked(planner.provider);
    if (blocked) throw new Error(blocked);
    const { env, model, queryFactory } = await this.memberEnv(planner.provider);
    const thinking = THINKING[planner.thinking] || THINKING[this.session?.thinking];
    const abortController = new AbortController();
    abortController.signal.addEventListener('abort', () => toolAccess?.abort?.(), { once: true });
    this.running.add(abortController);
    const progress = (line) => this.session?.emit({ type: 'multi_progress', agent: name, text: line });
    let limitReached = '';
    let result = '';
    let failed = false;
    progress(ref.session ? `answering ${this.nameOf(coder.provider)}…` : domain === 'model3d' ? 'planning the 3D model…' : 'planning the code…');
    try {
      const run = (queryFactory || query)({
        prompt: text,
        options: {
          cwd: this.cwd,
          env: sdkToolEnv({ ...env, MODEL_LOOM_MEMBER: '1' }),
          ...(claudeExecutable ? { pathToClaudeCodeExecutable: claudeExecutable } : {}),
          model: model || undefined,
          ...(thinking ? { effort: thinking.effort, thinking: { type: 'enabled', budgetTokens: thinking.budget } } : {}),
          resume: ref.session || undefined,
          settingSources: this.settingSources,
          skills: [],
          tools: ['Read', 'Glob', 'Grep'],
          strictMcpConfig: true,
          mcpServers: {},
          maxTurns: PLANNER_TURNS,
          abortController,
          canUseTool: async (toolName, input) => (['Read', 'Glob', 'Grep'].includes(toolName)
            ? { behavior: 'allow', updatedInput: input }
            : { behavior: 'deny', message: 'The planner only reads relevant project files.' }),
          systemPrompt: { type: 'preset', preset: 'claude_code', append: plannerPrompt(this.multi, planner, coder, this.nameOf, domain) },
        },
      });
      for await (const message of run) {
        if (message.type === 'system' && message.subtype === 'init') ref.session = message.session_id;
        if (message.type === 'assistant' && this.usage?.count(planner.provider, message.message) && !limitReached) {
          limitReached = this.usage.blocked(planner.provider) || `${name} reached its usage limit`;
          abortController.abort();
        }
        if (message.type === 'result') {
          result = message.result || '';
          failed = message.is_error;
        }
      }
    } catch (error) {
      if (!limitReached) throw error;
    } finally {
      this.running.delete(abortController);
      progress('');
    }
    if (limitReached) throw new Error(limitReached);
    if (failed) throw new Error(result || 'no answer');
    return result.trim();
  }

  abort() {
    for (const controller of this.running) controller.abort();
  }
}
