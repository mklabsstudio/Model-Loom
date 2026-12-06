// The folder an AI of a Weave team builds its own version in, while the lead builds in the project itself. It starts
// empty: a private git repository knows the project as it was when the weave started, and only the files the AI takes
// (takeFile, or git checkout -- <path>) come onto the disk. It borrows the project's own git objects and stores only
// what was not committed, so a large project costs nothing. Both versions are patches against the same start (patchOf),
// which the lead joins. The project's own .git is only read.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { canonical, shellTargets } from './multi-split.js';

const run = promisify(execFile);
const PREFIX = 'model-loom-weave-';
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_FILES = 20000;
// What has to be stored: the uncommitted files, or the whole project when it has no git.
const MAX_BYTES = 200 * 1024 * 1024;
const HEAVY = new Set(['.git', 'node_modules', 'dist', 'build', '.build', 'DerivedData', 'target', 'bin', 'obj', '.venv', 'venv', '__pycache__', '.next', '.gradle']);
const GIT = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.quotepath=false'];
// LFS files stay pointers: nothing is downloaded, and the project's LFS store is not touched.
const SETTINGS = { 'commit.gpgsign': 'false', 'gc.auto': '0', 'user.name': 'weave', 'user.email': 'weave@localhost', 'filter.lfs.clean': '', 'filter.lfs.smudge': '', 'filter.lfs.process': '', 'filter.lfs.required': 'false' };

async function git(args, { input, env } = {}) {
  const child = run('git', [...GIT, ...args], { maxBuffer: 256 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', ...env }, windowsHide: true });
  child.child.stdin.on('error', () => {});
  child.child.stdin.end(input || '');
  return (await child).stdout;
}
const list = (text) => text.split('\0').filter(Boolean);
const lines = (names) => names.map((name) => `${name}\0`).join('');
const isFile = (file) => { const stat = fs.lstatSync(file, { throwIfNoEntry: false }); return Boolean(stat?.isFile() || stat?.isSymbolicLink()); };

// The paths of the project that may differ from its commit `head`; without git all its files but the heavy folders.
async function changedPaths(project, head) {
  let names = [];
  if (head !== null) {
    const changed = head ? await git(['-C', project, 'diff', '--name-only', '--no-renames', '--relative', '--ignore-submodules=all', '-z', head, '--', '.'])
      : await git(['-C', project, 'ls-files', '-c', '-z']);
    // An embedded repository is listed as a folder: left out.
    names = [...new Set([...list(changed), ...list(await git(['-C', project, 'ls-files', '-o', '--exclude-standard', '-z']))])].filter((name) => !name.endsWith('/'));
  } else {
    const walk = (dir) => {
      for (const entry of fs.readdirSync(path.join(project, dir), { withFileTypes: true })) {
        if (names.length > MAX_FILES) return;
        const name = dir ? `${dir}/${entry.name}` : entry.name;
        if (entry.isDirectory()) { if (!HEAVY.has(entry.name)) walk(name); } else names.push(name);
      }
    };
    walk('');
  }
  names = names.filter((name) => !name.split('/').includes('node_modules'));
  if (names.length > MAX_FILES) throw new Error(`more than ${MAX_FILES} files to keep`);
  return names;
}

// → the copy, empty but for its repository. Throws when it cannot be made (too much to store, no git): the AI then only reads.
export async function copyProject(cwd) {
  const at = Date.now();
  const project = fs.realpathSync(cwd);
  if (project === fs.realpathSync(os.homedir()) || project === path.parse(project).root) throw new Error('the folder is not a project');
  // head: the commit the project is at, '' before its first one, null without git.
  let head = null;
  try {
    await git(['-C', project, 'rev-parse', '--git-dir']);
    head = await git(['-C', project, 'rev-parse', '--verify', '-q', 'HEAD']).then((text) => text.trim(), () => '');
  } catch { /* no git */ }
  const dirty = await changedPaths(project, head);
  const bytes = dirty.reduce((sum, name) => sum + (fs.lstatSync(path.join(project, name), { throwIfNoEntry: false })?.size || 0), 0);
  if (bytes > MAX_BYTES) throw new Error('more than 200 MB of files are not committed');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), PREFIX)));
  // The folder keeps its name: build scripts and module names may come from it.
  const dir = path.join(root, path.basename(project));
  try {
    fs.writeFileSync(path.join(root, 'owner'), String(process.pid));
    await git(['init', '-q', '--template=', dir]);
    const info = path.join(dir, '.git', 'info');
    fs.mkdirSync(info, { recursive: true });
    fs.writeFileSync(path.join(info, 'exclude'), [...HEAVY].filter((name) => name !== '.git').map((name) => `${name}/\n`).join(''));
    const eol = head === null ? '' : await git(['-C', project, 'config', 'core.autocrlf']).then((text) => text.trim(), () => '');
    for (const [key, value] of Object.entries({ ...SETTINGS, ...(eol ? { 'core.autocrlf': eol } : {}) })) await git(['-C', dir, 'config', key, value]);
    if (head !== null) {
      const objects = (await git(['-C', project, 'rev-parse', '--git-path', 'objects'])).trim();
      fs.writeFileSync(path.join(dir, '.git', 'objects', 'info', 'alternates'), `${path.resolve(project, objects).replaceAll('\\', '/')}\n`);
    }
    const env = { GIT_INDEX_FILE: path.join(root, 'start-index') };
    const tree_ = ['--git-dir', path.join(dir, '.git'), '--work-tree', project];
    if (head) {
      const prefix = (await git(['-C', project, 'rev-parse', '--show-prefix'])).trim().replace(/\/$/, '');
      const tree = await git(['-C', project, 'rev-parse', '--verify', '-q', `${head}:${prefix}`]).then((text) => text.trim(), () => '');
      if (tree) await git([...tree_, 'read-tree', tree], { env });
    }
    await git(['-C', project, ...tree_, 'update-index', '--add', '--remove', '-z', '--stdin'], { env, input: lines(dirty) });
    const tree = (await git([...tree_, 'write-tree'], { env })).trim();
    const start = (await git(['-C', dir, 'commit-tree', tree, '-m', 'The project when the weave started'])).trim();
    await git(['-C', dir, 'update-ref', 'HEAD', start]);
    // A fresh index: an entry has file times only once its file was taken (patchOf).
    await git(['-C', dir, 'read-tree', start]);
    fs.rmSync(env.GIT_INDEX_FILE, { force: true });
    const names = new Set(list(await git(['-C', dir, 'ls-tree', '-r', '--name-only', '-z', start])));
    return { root, dir, project, cwd, head, dirty, start, at, names, taken: new Map(), modules: null };
  } catch (error) {
    removeCopy({ root });
    throw error;
  }
}

// Before a file tool: the file comes into the copy as it was at the start. Once: one the AI deleted stays deleted.
export async function takeFile(copy, file) {
  if (!file) return;
  let full = path.resolve(copy.dir, file);
  for (const base of [copy.project, path.resolve(copy.cwd)]) if (full.startsWith(base + path.sep)) full = path.join(copy.dir, path.relative(base, full));
  const name = path.relative(copy.dir, full).replaceAll(path.sep, '/');
  if (!copy.names.has(name)) return;
  if (!copy.taken.has(name)) copy.taken.set(name, (async () => {
    if (isFile(full)) return;
    // The AI's own git command may hold the index for a moment.
    for (let tries = 0; ; tries++) {
      try { await git(['-C', copy.dir, 'checkout-index', '-u', '-q', '--', name]); return; } catch (error) {
        if (tries >= 20 || !/index\.lock/.test(error.message)) { copy.taken.delete(name); throw error; }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
  })());
  await copy.taken.get(name);
}

// Installed packages, when a command first needs them. Copy-on-write on macOS; elsewhere a real copy would take minutes
// and a link would lead back into the project.
export function takeModules(copy, command) {
  if (process.platform !== 'darwin' || !/\b(?:node|npm|npx|yarn|pnpm|bun|tsc|tsx|vite|vitest|jest|eslint)\b/.test(command)) return copy.modules;
  const from = path.join(copy.project, 'node_modules');
  return copy.modules ||= fs.existsSync(from) ? run('/bin/cp', ['-Rc', from, copy.dir]).catch(() => {}) : Promise.resolve();
}

// What changed in `tree` (the copy or the project itself) since the start, as { stat, patch }. Uses an index of its own.
export async function patchOf(copy, tree) {
  const index = path.join(copy.root, `index-${process.hrtime.bigint()}`);
  const at = ['--git-dir', path.join(copy.dir, '.git'), '--work-tree', tree];
  const env = { GIT_INDEX_FILE: index };
  try {
    let names;
    if (tree === copy.dir) {
      const present = list(await git(['-C', tree, 'ls-files', '-co', '--exclude-standard', '-z'])).filter((name) => !name.endsWith('/') && isFile(path.join(tree, name)));
      // Taken and gone: deleted. Never taken: untouched.
      const taken = new Set(copy.taken.keys());
      for (const [, name, time] of (await git(['-C', tree, 'ls-files', '--debug', '-z'])).matchAll(/([^\0]*)\0  ctime: .*\n  mtime: (\d+):.*\n.*\n.*\n.*\n/g)) if (time !== '0') taken.add(name);
      names = [...present, ...[...taken].filter((name) => copy.names.has(name) && !isFile(path.join(tree, name)))];
    } else names = [...copy.dirty, ...await changedPaths(tree, copy.head), ...(copy.head === null ? copy.names : [])];
    await git([...at, 'read-tree', copy.start], { env });
    await git(['-C', tree, ...at, 'update-index', '--add', '--remove', '-z', '--stdin'], { env, input: lines([...new Set(names)]) });
    const diff = (...args) => git([...at, 'diff', '--cached', '--no-ext-diff', '--no-textconv', '--no-color', '--ignore-submodules=all', ...args, copy.start], { env });
    return { stat: (await diff('--stat=160')).trim(), patch: await diff('--binary') };
  } finally {
    fs.rmSync(index, { force: true });
  }
}

const within = (file, dir) => file === dir || file.startsWith(dir + path.sep);
const OUTSIDE = /\b(?:git\s+push|gh\s+\w|npm\s+publish|sudo|pkill|killall|osascript|launchctl|shutdown|reboot)\b/;
// The index tells taken files from untouched ones, and the whole project is never taken at once.
const GIT_WRITE = /\bgit(?:\s+-[cC]\s+\S+|\s+--?[\w-]+(?:=\S+)?)*\s+(?:add|commit|stash|reset|clean|rm|mv|read-tree|switch|merge|rebase|worktree|sparse-checkout|gc|checkout-index|restore|update-index|init|config)(?=\s|$)/;
const GIT_ALL = /\bgit(?:\s+-[cC]\s+\S+|\s+--?[\w-]+(?:=\S+)?)*\s+checkout\s+(?!--\s+(?!(?:\.\/?|:\/|\*|:\(top\))(?=\s|$|[;&|"'])))/;
// Looking into the start and taking files needs no approval.
export const copyGit = (command) => /^\s*git (?:ls-files|grep|checkout --) [^;&|`$<>()\n]*$/.test(command) && !/\s(?:-\w*O|--open|--no-index|--ext-grep)|\s-f|\.\.\/|\s\//.test(command);

// PreToolUse of the AI in the copy: why a call is refused, '' when it is allowed. It writes only in its copy, and does
// not see the lead's version. Shell commands are judged by their visible text: a script can hide a path.
export function refusedInCopy(copy, { tool_name: name, tool_input: input = {} }) {
  const here = `Your own copy of the project is ${copy.dir}: use the same relative path there.`;
  const project = canonical(copy.project, '.');
  if (name === 'Bash') {
    const command = String(input.command || '');
    const home = os.homedir();
    const spellings = [copy.project, copy.cwd].flatMap((dir) => dir.startsWith(home + path.sep) ? [dir, `~${dir.slice(home.length)}`, `$HOME${dir.slice(home.length)}`, `\${HOME}${dir.slice(home.length)}`] : [dir]);
    const text = command.replaceAll('\\ ', ' ').toLowerCase();
    if (spellings.some((dir) => text.includes(dir.toLowerCase()))) return `The other AI works in the project folder now. ${here}`;
    if (OUTSIDE.test(command)) return 'This command acts outside your copy. Leave it out and name it in your answer; the lead decides.';
    if (GIT_WRITE.test(command) || GIT_ALL.test(command)) return 'In your copy git only looks (ls-files, grep, show, diff) and takes named files or folders: git checkout -- <paths>. Delete with rm; there is nothing to commit.';
    const away = shellTargets(command, copy.dir).find((file) => !within(canonical(copy.dir, file), canonical(copy.root, '.')));
    return away ? `${away} is outside your copy. ${here}` : '';
  }
  const file = input.file_path || input.notebook_path || input.path;
  if (!file) return '';
  const full = canonical(copy.dir, file);
  if (['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(name)) return within(full, canonical(copy.dir, '.')) ? '' : `You write only in your copy. ${here}`;
  if (!within(full, project)) return '';
  // An ignored file is not in the copy; one from before the weave shows nothing of the lead's work.
  const stat = fs.statSync(path.resolve(copy.dir, file), { throwIfNoEntry: false });
  const copied = fs.existsSync(path.join(copy.dir, path.relative(project, full)));
  return stat?.isFile() && !copied && stat.mtimeMs < copy.at ? '' : `The other AI works in the project folder now. ${here}`;
}

export function removeCopy(copy) {
  if (copy?.root && path.basename(copy.root).startsWith(PREFIX)) fs.rm(copy.root, { recursive: true, force: true, maxRetries: 3 }, () => {});
}

// Copies left by a Model Loom that quit or crashed. One with no owner file is from a build before it, or just being made.
export function sweepCopies(tmp = os.tmpdir(), now = Date.now()) {
  let names = [];
  try { names = fs.readdirSync(tmp).filter((name) => name.startsWith(PREFIX)); } catch { /* nothing to sweep */ }
  for (const name of names) {
    const root = path.join(tmp, name);
    try {
      let pid = 0;
      try { pid = Number(fs.readFileSync(path.join(root, 'owner'), 'utf8')); } catch { /* none */ }
      if (pid) {
        if (pid === process.pid) continue;
        try { process.kill(pid, 0); continue; } catch (error) { if (error.code !== 'ESRCH') continue; }
      } else if (now - fs.statSync(root).mtimeMs < DAY_MS) continue;
      removeCopy({ root });
    } catch { /* gone meanwhile */ }
  }
}
