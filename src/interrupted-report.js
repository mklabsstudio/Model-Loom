// What a member had done when its task was stopped from outside (the user's Stop, the lead's turn ending): the
// delegate call then returns nothing to the lead, and a Jeep coder's 87 minutes reached it only as files. Written from
// the task's own data, without asking any model, and given to the lead with the user's next message.

import fs from 'node:fs';
import path from 'node:path';

const SKIP = new Set(['node_modules', '.git', 'dist', 'build', '.next', '.cache', '__pycache__']);

// Files under `dir` changed at or after `since` (ms), newest first, at most `limit`, `depth` folders down.
// A member also writes with Bash (heredocs, patch scripts), which its tool calls do not name.
export function changedSince(dir, since, { limit = 40, depth = 4, visits = 5000 } = {}) {
  const found = [];
  let seen = 0;   // a project folder that is a whole home or disk is looked at only this far
  const walk = (folder, level) => {
    if (++seen > visits) return;
    let entries;
    try { entries = fs.readdirSync(folder, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.name.startsWith('.') && entry.name !== '.env.example') continue;
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) {
        if (level < depth && !SKIP.has(entry.name)) walk(full, level + 1);
      } else if (entry.isFile()) {
        try {
          const { mtimeMs } = fs.statSync(full);
          if (mtimeMs >= since) found.push({ file: path.relative(dir, full), at: mtimeMs });
        } catch { /* gone meanwhile */ }
      }
    }
  };
  walk(dir, 0);
  return found.sort((a, b) => b.at - a.at).slice(0, limit).map((f) => f.file);
}

// task: the MultiTasks view of the job; note: the member's last words; files: changedSince's list.
export function interruptedReport({ name, task, note, files, minutes }) {
  const lines = [`# Model Loom: ${name}'s task was stopped before its report`,
    `Stage: ${task?.stage || '(none)'}; it worked ${minutes} min and was stopped from outside, so no report reached you. What its task data shows:`];
  if (task?.lastCheckpoint) lines.push(`- Last checkpoint: ${task.lastCheckpoint.outcome}: ${task.lastCheckpoint.criterion} (${task.lastCheckpoint.evidence})`);
  if (task?.lastCommand) lines.push(`- Last command: ${task.lastCommand}${task.lastCommandResult?.summary ? `\n  → ${task.lastCommandResult.summary.split('\n').slice(-2).join(' / ')}` : ''}`);
  if (task?.visualRounds) lines.push(`- Visual fix-and-look rounds: ${task.visualRounds}`);
  if (note) lines.push(`- Its last note: ${note}`);
  lines.push(files.length ? `- Files changed during the task (newest first):\n${files.map((f) => `  - ${f}`).join('\n')}` : '- No file in the project changed during the task.');
  lines.push('Nothing of this is verified. Check the current state yourself before you build on it or brief the next stage.');
  return lines.join('\n');
}
