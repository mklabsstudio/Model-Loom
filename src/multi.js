// Multi AI: several AIs from Settings → AI in one chat. One member leads (the one with the Planning role,
// else the first): the chat runs on its server, and it hands work of the other members' roles to them
// through the `delegate` tool. Each member keeps its own Claude Code session for the whole chat, so the
// Coder that drew the hero image remembers it when asked for the icons. Rules format: Multi_Readme.md.
import { query, createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { claudeExecutable, guardRepeats, MessageQueue, sdkToolEnv } from './sessions.js';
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
  if (lead.roles.some((role) => ['code', 'design', 'testing'].includes(role)) || customCode(lead.custom)?.source === '.') return [];
  return multi.members.filter((member) => member !== lead && member.roles.includes('code'));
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
      `- You do not implement code or run shell commands${customCode(lead.custom) ? ', except the files your Custom rules name' : ''}: HTML/CSS/JavaScript, file integration and shell work go to "${nameOf(coder.provider)}". You inspect with Read/Glob/Grep and review the result in the browser; your Text generation role (if selected) supplies the copy.`,
    ] : []),
    '',
    'How to work:',
    ...(drawers.length ? [
      '- Images: one generate_image call per image, with a complete visual prompt (subject, composition, style, colors, lighting; the member\'s Custom rules apply), the size in px (multiples of 16) and the project path (assets/img/name.png). Use exactly the returned paths, relative to the file that uses them.',
      '- One image by default, a logo too; variants only when the user asks. A successful result completes that step: never generate it again, also not after a failed code write or delegation; pass its path on.',
      '- A change to an existing image goes to `mcp__images__edit_image` (group image_edit), not a new generation; it saves a new file and keeps the source.',
    ] : []),
    ...media.filter((id) => MEDIA_HOW[id]).map((id) => MEDIA_HOW[id]),
    ...sharingLines(others, nameOf, hasServer),
    ...(delegates ? [
      '- Call `mcp__multi__delegate` yourself with the member\'s name exactly as written above. The member does not see this chat: a brief carries everything its Brief line asks for, with exact project paths to write to.',
      '- Members share the project folder. Send independent briefs in parallel (several delegate calls in one message); wait only where the next step needs a result.',
      '- Read each result and use the files it names; if it is wrong or missing, delegate again with what to fix.',
    ] : []),
    '- There is no subagent (Agent/Task) tool in this chat.',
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
const FILE_TOOLS = { Edit: 'file_path', MultiEdit: 'file_path', Write: 'file_path', NotebookEdit: 'notebook_path' };

export class MultiTeam {
  // memberEnv(providerId) → { env, model, instructions, rules }; session: the lead's AgentSession (set after it starts).
  // usage: { blocked(providerId) → why the AI may not work now (its usage limit) or '', count(providerId, message)
  // → true when the AI just reached its limit } (main.js).
  constructor({ multi, cwd, nameOf, modelOf, memberEnv, hasServer, tools, disallowedTools, settingSources, plugins, usage }) {
    this.multi = multi;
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
    return leadPrompt(this.multi, this.nameOf, this.hasServer);
  }

  leadDisallowedTools() {
    return [...LEAD_DROP, ...(delegatedCode(this.multi).length ? ['Bash'] : [])];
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
          { member: z.string().describe(`One of: ${names.join(', ')}`), task: z.string().describe('The complete brief') },
          async ({ member, task }) => {
            const target = this.findMember(member);
            if (!target) return { content: [{ type: 'text', text: `No member named "${member}". Members: ${names.join(', ')}.` }], isError: true };
            try {
              return { content: [{ type: 'text', text: await this.run(target, task) }] };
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
    const { env, model, instructions, rules, contextInfo, refreshContextLimits, toolAccess, skills, sdkSettings, plugins } = await this.memberEnv(member.provider);
    let context = contextInfo;
    const abortController = new AbortController();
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
      run = query({
        prompt: input,
        options: {
          cwd: this.cwd,
          env: sdkToolEnv(env),
          ...(claudeExecutable ? { pathToClaudeCodeExecutable: claudeExecutable } : {}),
          model: model || undefined,
          permissionMode: this.session?.permissionMode || 'default',
          allowDangerouslySkipPermissions: true,
          resume: this.memberSessions.get(member.provider),
          settingSources: this.settingSources,
          ...(plugins || this.plugins ? { plugins: plugins || this.plugins } : {}),
          ...(skills ? { skills } : {}),
          ...(sdkSettings ? { settings: sdkSettings } : {}),
          ...(toolAccess ? { strictMcpConfig: true, mcpServers: toolAccess.servers } : {}),
          ...(this.tools ? { tools: roleTools(member).filter(name => !MEMBER_DROP.has(name)) } : {}),
          ...(this.disallowedTools?.length ? { disallowedTools: this.disallowedTools } : {}),
          abortController,
          // A member in a loop of identical calls is refused, then stopped; its report goes back to the lead.
          hooks: { PreToolUse: [{ hooks: [async (call) => repeats.check(call)] }] },
          systemPrompt: { type: 'preset', preset: 'claude_code', append: [memberPrompt(this.multi, member, this.nameOf, instructions, rules), toolAccess?.prompt()].filter(Boolean).join('\n\n') },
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

  abort() {
    for (const controller of this.running) controller.abort();
  }
}
