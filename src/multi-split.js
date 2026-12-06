// Split (the second Loom team mode): the AIs build one task at the same time, each its own part. The lead names the
// parts and the files of each, mcp__multi__split starts the other AIs in the background and returns at once, the lead
// builds the rest, and mcp__multi__split_join collects the reports; the lead integrates and runs the full checks.
// All work in the one project folder (it may have no git, uncommitted work, and node_modules a copy would lack), so
// the files are what is divided: a part writes only its own files, nobody else writes them until its worker has ended.
// File tools are refused exactly; shell commands by their visible targets only (a script or a variable hides them),
// so join also lists what changed and a copy of each part's files from before the split is kept.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { changedSince } from './interrupted-report.js';

export const SPLIT_ROLE = 'split';
export const splittersOf = (multi) => multi.members.filter((m) => m.roles.includes(SPLIT_ROLE));
// A join returns after this long with the status, so the lead can wait on, correct or take over a slow part.
export const JOIN_WAIT_MS = 5 * 60 * 1000;
const BACKUP_BYTES = 50 * 1024 * 1024;
const FILE_TOOLS = { Edit: 'file_path', MultiEdit: 'file_path', Write: 'file_path', NotebookEdit: 'notebook_path' };

// Two spellings of one file compare equal: symlinks resolved as far as the path exists, case folded where the
// disk usually ignores it.
export function canonical(cwd, file) {
  let existing = path.resolve(cwd, file);
  const tail = [];
  while (!fs.existsSync(existing) && path.dirname(existing) !== existing) {
    tail.unshift(path.basename(existing));
    existing = path.dirname(existing);
  }
  const full = path.join(fs.realpathSync(existing), ...tail).normalize('NFC');
  return process.platform === 'linux' ? full : full.toLowerCase();
}

const within = (file, owned) => file === owned || file.startsWith(owned + path.sep);
const owns = (part, file) => part.owned.some((owned) => within(file, owned));

// parts: [{ files }] → the canonical paths of each. Throws when a part has none, leaves the project or takes all of
// it, or shares a path with another part or a part that still runs (live).
export function ownership(cwd, parts, live = []) {
  const root = canonical(cwd, '.');
  const taken = live.flatMap((part) => part.owned.map((owned) => ({ owned, name: part.name })));
  return parts.map(({ name, files }) => {
    if (!files?.length) throw new Error(`The part of ${name} names no files`);
    const mine = files.map((file) => {
      if (/[*?[\]{}]/.test(file)) throw new Error(`${file}: name files and folders, no patterns`);
      const owned = canonical(cwd, file);
      if (!owned.startsWith(root + path.sep)) throw new Error(`${file} is ${owned === root ? 'the whole project' : 'outside the project'}`);
      const clash = taken.find((t) => within(owned, t.owned) || within(t.owned, owned));
      if (clash) throw new Error(`${file} overlaps the part of ${clash.name}`);
      return owned;
    });
    taken.push(...mine.map((owned) => ({ owned, name })));
    return mine;
  });
}

// The files of the parts as they are now, copied outside the project: partial edits of a failed part can be undone
// where there is no git. Returns the folder, or '' when there was nothing to copy or it was too much.
export function backup(cwd, files) {
  const found = [];
  let bytes = 0;
  const walk = (full) => {
    let stat;
    try { stat = fs.lstatSync(full); } catch { return; }
    if (stat.isDirectory()) {
      if (!['node_modules', '.git'].includes(path.basename(full))) for (const name of fs.readdirSync(full)) if (bytes <= BACKUP_BYTES) walk(path.join(full, name));
    } else if (stat.isFile()) {
      bytes += stat.size;
      found.push(full);
    }
  };
  for (const file of files) walk(path.resolve(cwd, file));
  if (!found.length || bytes > BACKUP_BYTES) return '';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-loom-split-'));
  for (const full of found) {
    const target = path.join(dir, path.relative(path.resolve(cwd), full));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(full, target);
  }
  return dir;
}

// Commands that change the whole working tree or its index, and so everybody's files.
const GIT_TREE = /\bgit(?:\s+-[cC]\s+\S+|\s+--?[\w-]+(?:=\S+)?)*\s+(?:checkout|restore|reset|stash|clean|switch|merge|rebase|pull|commit|add|rm|mv|apply|am|cherry-pick|revert)\b/;
const TOKEN = /"(?:\\[\s\S]|[^"\\])*"|'[^']*'|&?\d*>>?(?:&\d?)?\|?|[;|&\n()]+|[^\s"'<>;|&()]+/g;
const WRITES_ALL = new Set(['rm', 'mv', 'tee', 'touch', 'truncate', 'unlink']);
const WRITES_LAST = new Set(['cp', 'install', 'ln']);

// The paths a shell command visibly writes: redirects, tee, rm, mv, cp, touch, sed -i, perl -i. Best effort.
export function shellTargets(command, cwd) {
  const text = String(command || '').replace(/<<-?\s*(['"]?)(\w+)\1([^\n]*)\n[\s\S]*?\n\s*\2(?=\n|$)/g, '$3');
  const targets = [];
  let base = cwd;
  let words = [];
  let redirect = false;
  const add = (word) => { if (word && !/[$`*?]/.test(word) && !word.startsWith('~') && !word.startsWith('/dev/')) targets.push(path.resolve(base, word)); };
  const end = () => {
    while (/^\w+=/.test(words[0] || '') || ['sudo', 'command', 'env'].includes(words[0])) words.shift();
    const name = path.basename(words[0] || '');
    const args = words.slice(1).filter((word) => !word.startsWith('-'));
    if (name === 'cd' && args[0]) base = path.resolve(base, args[0]);
    else if (WRITES_ALL.has(name)) args.forEach(add);
    else if (WRITES_LAST.has(name) || (/^(?:sed|perl)$/.test(name) && words.some((word) => /^-\w*i/.test(word)))) add(args.at(-1));
    words = [];
  };
  for (const [token] of text.matchAll(TOKEN)) {
    if (/^[;|&\n()]+$/.test(token)) { end(); redirect = false; }
    else if (/^&?\d*>/.test(token)) redirect = !/&\d$/.test(token);
    else {
      const word = /^["']/.test(token) ? token.slice(1, -1) : token;
      if (redirect) add(word);
      else words.push(word);
      redirect = false;
    }
  }
  end();
  return targets;
}

const deny = (reason) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } });

// PreToolUse while parts run. live: the parts whose workers have not ended; jobId: the task that makes the call (none
// for the lead). null: allowed.
export function guardSplit({ tool_name: name, tool_input: input = {}, cwd: callCwd }, live, jobId, cwd) {
  if (!live.length) return null;
  const own = live.find((part) => part.jobId && part.jobId === jobId);
  const shell = name === 'Bash' || (name.startsWith('mcp__') && /(?:__|_)(?:run|exec|execute)_(?:command|powershell|shell|script)(?:_|$)/i.test(name));
  if (shell && GIT_TREE.test(input.command || '')) {
    return deny('Split: other AIs are writing in this folder now. This git command changes files or the index for all of them. Use it after mcp__multi__split_join (read-only git commands are fine).');
  }
  const mcpWrite = name.startsWith('mcp__') && /(?:__|_)(?:write|edit|patch|append)(?:_|$)/i.test(name);
  const file = FILE_TOOLS[name] ? input[FILE_TOOLS[name]] : mcpWrite ? input.file_path || input.path || input.filePath : null;
  const targets = file ? [file] : shell ? shellTargets(input.command, callCwd || cwd) : [];
  const root = canonical(cwd, '.');
  for (const target of targets) {
    const full = canonical(cwd, target);
    // rm or mv of a folder takes the files inside it too.
    const other = live.find((part) => part !== own && (owns(part, full) || (shell && part.owned.some((owned) => within(owned, full)))));
    if (other) return deny(`Split: ${target} belongs to the part of ${other.name}, which is still working. Do not change it another way either. ${own ? 'Put what you need from it in your report under "Needed outside my files".' : `Send ${other.name} an update_task with id "${other.jobId}", or change it after mcp__multi__split_join.`}`);
    if (own && within(full, root) && !owns(own, full)) return deny(`Split: ${target} is not in your part (${own.files.join(', ')}). Do not change it another way either. Put the change it needs in your report under "Needed outside my files"; the lead makes it.`);
  }
  return null;
}

export function partBrief({ contract, task, files, others }) {
  return [
    '# Split: your part of a task several AIs build at the same time',
    task.trim(),
    '',
    '# Files you own',
    ...files.map((file) => `- ${file}`),
    'You write only these (new files inside your folders too); Model Loom refuses the rest. Read any file you need. The others change their files while you work: read them again before you rely on them.',
    '',
    '# Contract between the parts',
    contract.trim(),
    'Build to the contract, not to how the other side looks now. If it cannot hold, do not change it alone: say so in your report.',
    '',
    '# The other parts (not yours)',
    ...others,
    '',
    'Check your own part alone: its tests or a small script with a stand-in for the other side. Do not run the whole project\'s tests, builds, formatters or package installs, and no git command that changes files: others are in the middle of their work. The lead joins the parts and runs the full checks.',
    'End with: what you built, files changed, checks run with their output, and "Needed outside my files" (or none).',
  ].join('\n');
}

// What the lead gets from join. parts: each with name, files, owned, jobId, and report or error once it ended.
export function joinText(split, cwd, statusOf) {
  const running = split.parts.filter((part) => !part.ended);
  const changed = changedSince(cwd, split.startedAt, { limit: 80, depth: 8 });
  const by = (part) => changed.filter((file) => owns(part, canonical(cwd, file)));
  const rest = changed.filter((file) => !split.parts.some((part) => owns(part, canonical(cwd, file))));
  return [
    `# Split ${split.id}: ${running.length ? `${running.map((part) => part.name).join(', ')} still working` : 'every part has ended'}`,
    ...split.parts.flatMap((part) => [
      '',
      `## ${part.name}: ${part.files.join(', ')}`,
      !part.ended ? `Still working (${part.jobId}). Status: ${JSON.stringify(statusOf(part.jobId))}`
        : part.error ? `FAILED: ${part.error}. Its files are free now and may hold half-done edits: read them, then finish the part yourself.`
          : part.reported ? 'Report given by an earlier join.' : part.report,
      ...(part.ended ? [`Changed in its files: ${by(part).join(', ') || 'nothing found'}`] : []),
    ]),
    '',
    `Changed outside every part (yours, unless a command strayed; check any you did not touch): ${rest.join(', ') || 'none found'}`,
    split.backup ? `The parts' files as they were before the split: ${split.backup}` : 'No copy of the parts\' files was kept (new files only, or too large).',
    '',
    running.length
      ? `Go on with your own work and join again, send a correction with mcp__multi__update_task, or take a part over: mcp__multi__cancel with its task id, then join until it has ended, then finish it yourself.`
      : 'Now integrate: read each changed file against the contract (your own memory of them is old), make the changes listed under "Needed outside my files", then run the full tests and build yourself. A part\'s report is not proof that the parts work together.',
  ].join('\n');
}
