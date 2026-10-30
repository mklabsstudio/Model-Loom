// Folders, git branches and attachments: everything the new-chat screen and the composer ask the
// file system about.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const git = (cwd, ...args) => run('git', args, { cwd, maxBuffer: 4 * 1024 * 1024 }).then((r) => r.stdout.trim());

export async function gitInfo(cwd) {
  try {
    const root = await git(cwd, 'rev-parse', '--show-toplevel');
    const current = await git(cwd, 'branch', '--show-current').catch(() => '');
    const branches = (await git(cwd, 'for-each-ref', '--sort=-committerdate', '--format=%(refname:short)', 'refs/heads'))
      .split('\n').filter(Boolean);
    return { isRepo: true, root, current, branches };
  } catch {
    return { isRepo: false, root: '', current: '', branches: [] };
  }
}

// The folder a session on `branch` works in. The current branch works in the folder itself; another
// branch gets its own worktree (reused when that branch is already checked out somewhere), so the
// user's own checkout is never switched under them.
export async function folderForBranch(cwd, branch) {
  const info = await gitInfo(cwd);
  if (!info.isRepo || !branch || branch === info.current) return cwd;
  const list = await git(info.root, 'worktree', 'list', '--porcelain');
  for (const block of list.split('\n\n')) {
    const worktree = /^worktree (.+)$/m.exec(block)?.[1];
    if (worktree && new RegExp(`^branch refs/heads/${branch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm').test(block)) return worktree;
  }
  const name = `${path.basename(info.root)}-${branch.replace(/[^A-Za-z0-9._-]+/g, '-')}`;
  const target = path.join(os.homedir(), '.agent-desk', 'worktrees', name);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  await git(info.root, 'worktree', 'add', target, branch);
  return target;
}

// What the working tree is compared with: HEAD (uncommitted changes), or a branch: the point where the current
// branch left it (git merge-base), so "All changes vs main" is everything this branch did, committed or not.
async function diffBase(cwd, base) {
  if (!base) return 'HEAD';
  return git(cwd, 'merge-base', base, 'HEAD').catch(() => 'HEAD');
}

// The branch "All changes" compares with by default: the repository's default branch (origin/HEAD), else main or master.
async function defaultBranch(cwd, branches) {
  const remote = (await git(cwd, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD').catch(() => '')).replace(/^origin\//, '');
  return [remote, 'main', 'master'].find((name) => name && branches.includes(name)) || branches[0] || '';
}

// Changes of the working tree against the base (see diffBase), untracked files included (counted as all-added lines).
// Only the session folder: --relative keeps a chat in a subfolder of a repository to its own files, with paths from it.
// base: '' for uncommitted changes, a branch name, or undefined for the default branch.
export async function gitChanges(cwd, base) {
  const info = await gitInfo(cwd);
  if (!info.isRepo) return { isRepo: false, added: 0, removed: 0, files: [] };
  const fallback = await defaultBranch(cwd, info.branches);
  const against = base === undefined ? fallback : base;
  const files = [];
  const numstat = await git(cwd, 'diff', await diffBase(cwd, against), '--numstat', '--relative').catch(() => '');
  for (const line of numstat.split('\n').filter(Boolean)) {
    const [added, removed, file] = line.split('\t');
    files.push({ path: file, added: Number(added) || 0, removed: Number(removed) || 0, status: 'modified', binary: added === '-' });
  }
  const untracked = (await git(cwd, 'ls-files', '--others', '--exclude-standard').catch(() => '')).split('\n').filter(Boolean);
  for (const file of untracked.slice(0, 500)) {
    let lines = 0;
    let binary = false;
    try {
      const full = path.join(cwd, file);
      if (fs.statSync(full).size < 2 * 1024 * 1024) {
        const data = fs.readFileSync(full);
        // An image or other binary file has no lines, as in git's own numstat ("-").
        binary = data.includes(0);
        if (!binary) lines = data.toString('utf8').split('\n').length;
      }
    } catch { /* unreadable: counted as 0 lines */ }
    files.push({ path: file, added: lines, removed: 0, status: 'added', binary });
  }
  return {
    isRepo: true,
    base: against,
    defaultBranch: fallback,
    current: info.current,
    branches: info.branches,
    added: files.reduce((sum, f) => sum + f.added, 0),
    removed: files.reduce((sum, f) => sum + f.removed, 0),
    files,
  };
}

export async function gitDiff(cwd, file, base = '') {
  const from = await diffBase(cwd, base);
  const known = await git(cwd, 'ls-files', '--', file).catch(() => '') || await git(cwd, 'cat-file', '-e', `${from}:./${file}`).then(() => 'yes', () => '');
  if (known) return git(cwd, 'diff', from, '--', file);
  // An untracked file: diff it against nothing (exit code 1 means "differs", not failure).
  return run('git', ['diff', '--no-index', '--', '/dev/null', file], { cwd, maxBuffer: 8 * 1024 * 1024 })
    .then((r) => r.stdout, (error) => error.stdout || '');
}

// The file panel: one directory level at a time, paths always inside the session folder.
function inside(root, relative) {
  // Renderer paths can mix Windows separators with project-relative forward slashes.
  root = path.resolve(root);
  const full = path.resolve(root, relative || '.');
  const fromRoot = path.relative(root, full);
  if (fromRoot === '..' || fromRoot.startsWith('..' + path.sep) || path.isAbsolute(fromRoot)) throw new Error('Path outside the session folder');
  return full;
}

const HIDDEN = new Set(['.git', '.DS_Store']);

export function listFolder(root, relative) {
  const dir = inside(root, relative);
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((entry) => !HIDDEN.has(entry.name))
    .map((entry) => ({ name: entry.name, path: path.relative(root, path.join(dir, entry.name)), folder: entry.isDirectory() }))
    .sort((a, b) => (a.folder === b.folder ? a.name.localeCompare(b.name) : a.folder ? -1 : 1));
}

const MAX_PREVIEW = 512 * 1024;

export function readPreview(root, relative) {
  const full = inside(root, relative);
  const stat = fs.statSync(full);
  const mediaType = IMAGE_TYPES[path.extname(full).toLowerCase()];
  if (mediaType && stat.size <= MAX_IMAGE_BYTES) return { kind: 'image', mediaType, data: fs.readFileSync(full).toString('base64') };
  if (stat.size > MAX_PREVIEW) return { kind: 'too-big', size: stat.size };
  const buffer = fs.readFileSync(full);
  if (buffer.includes(0)) return { kind: 'binary', size: stat.size };
  return { kind: 'text', text: buffer.toString('utf8') };
}

export const resolveInside = inside;

const IMAGE_TYPES ={ '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

// An attachment as the composer shows it and the session sends it: images carry their data (the
// model sees them), other files only their path (the agent reads them with its tools).
export function describeFile(filePath) {
  const stat = fs.statSync(filePath);
  const mediaType = IMAGE_TYPES[path.extname(filePath).toLowerCase()];
  const item = { kind: 'file', path: filePath, name: path.basename(filePath), size: stat.size };
  if (stat.isDirectory()) return { ...item, kind: 'folder' };
  if (mediaType && stat.size <= MAX_IMAGE_BYTES) {
    return { ...item, kind: 'image', mediaType, data: fs.readFileSync(filePath).toString('base64') };
  }
  return item;
}

// Search → Code: files of a folder whose name or text has the query. Name matches first, then the first
// matching line of each file. Bounded by files, size and time, so a huge folder answers quickly with what
// it found; build and dependency folders are skipped.
const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', 'out', '.next', '.nuxt', '.cache', 'coverage', 'venv', '.venv', '__pycache__', 'target', 'Pods', 'DerivedData']);
const MAX_FILES = 6000;
const MAX_TEXT_BYTES = 512 * 1024;

export async function searchCode(root, query, { limit = 40, budgetMs = 1500 } = {}) {
  const needle = query.trim().toLowerCase();
  if (!root || needle.length < 2) return [];
  const started = Date.now();
  const byName = [];
  const byText = [];
  const queue = [''];
  let seen = 0;
  while (queue.length && seen < MAX_FILES && Date.now() - started < budgetMs && byName.length + byText.length < limit * 2) {
    const relative = queue.shift();
    let entries;
    try {
      entries = await fs.promises.readdir(path.join(root, relative), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') && entry.name !== '.github') continue;
      const rel = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) queue.push(rel);
        continue;
      }
      if (!entry.isFile()) continue;
      seen += 1;
      if (entry.name.toLowerCase().includes(needle)) {
        byName.push({ path: rel, line: 0, text: '' });
        continue;
      }
      const full = path.join(root, rel);
      try {
        const stat = await fs.promises.stat(full);
        if (stat.size > MAX_TEXT_BYTES) continue;
        const buffer = await fs.promises.readFile(full);
        if (buffer.includes(0)) continue;            // binary
        const lines = buffer.toString('utf8').split('\n');
        const index = lines.findIndex((line) => line.toLowerCase().includes(needle));
        if (index >= 0) byText.push({ path: rel, line: index + 1, text: lines[index].trim().slice(0, 160) });
      } catch { /* unreadable: skipped */ }
    }
  }
  return [...byName, ...byText].slice(0, limit);
}
