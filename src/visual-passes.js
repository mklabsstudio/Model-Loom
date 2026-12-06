// Fix-and-look rounds of one member task. A coder polishing visuals took 16 page checks in 22 minutes, one small
// fix per look, although its brief allowed 3 passes. A round is a visual check (a screenshot, a picture, a page run)
// after a change since the last check; several checks with no change between them (sizes, angles) are one round.
// After `limit` rounds the member is told once to make all remaining fixes in one batch, then gets one final look,
// then only its report. A new brief from the lead starts the count again.

import fs from 'node:fs';
import path from 'node:path';

export const BATCH_NOW = (limit) => `Visual pass limit: you have made ${limit} fix-and-look rounds. Do not look again yet: make ALL remaining visual fixes now in one batch (several edits before the next look), then take ONE final look and report what still looks off, with the screenshot paths. Looks with no file change between them are not limited: in the final look take every required view (other states, modes, sizes). The lead decides about more rounds.`;
// Views with no change between them were free: a Jeep coder read 26 screenshots in one 13-minute task. A round
// keeps a few views (states, sizes); the final look, which must cover every required view, gets more.
export const VIEWS_NOW = (views) => `View limit: you took ${views} views since your last file change. Do not look again now: change files first (that starts the next round), or write your report with the screenshot paths you have.`;
export const REPORT_NOW = 'Visual pass limit: you changed files after your final look. Do not look again: write your report now, listing what still looks off and which required views are missing, with the screenshot paths. The lead decides about more rounds.';

// Files a look does not change: its own pictures and logs, dependencies, build output.
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', '.cache', '__pycache__']);
const OUTPUT = /\.(png|jpe?g|webp|gif|bmp|log|tmp)$/i;

// The newest modification time (ms) of the project's own files: a change is a file that changed, not a tool that
// ran. A Jeep coder's grep counted as a change under the earlier tool-based rule, and its next look was refused
// before it took the required debug, failure and mobile views.
export function newestChange(dir, { depth = 5, visits = 5000 } = {}) {
  let newest = 0;
  let seen = 0;
  const walk = (folder, level) => {
    if (++seen > visits) return;
    let entries;
    try { entries = fs.readdirSync(folder, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) {
        if (level < depth && !SKIP_DIRS.has(entry.name)) walk(full, level + 1);
      } else if (entry.isFile() && !OUTPUT.test(entry.name)) {
        try { newest = Math.max(newest, fs.statSync(full).mtimeMs); } catch { /* gone meanwhile */ }
      }
    }
  };
  walk(dir, 0);
  return newest;
}

export class VisualPasses {
  // visual(call) → whether a PreToolUse call is a visual check; stamp() → the newest change of the project's files.
  constructor({ limit = 3, views = 4, finalViews = 8, visual, stamp }) {
    Object.assign(this, { limit, maxViews: views, finalViews, visual, stamp });
    this.reset();
  }

  reset() {
    this.rounds = 0;
    this.lastLook = -1;      // the files' stamp at the last look; -1: no look yet
    this.state = 'free';     // free → batch (told to batch, waits for a change) → done (final look taken)
    this.views = 0;          // views since the last round started
  }

  // A PreToolUse call → null to let it run, or why it is refused.
  check(call) {
    if (!this.visual(call)) return null;
    const stamp = this.stamp();
    const changed = this.lastLook < 0 || stamp > this.lastLook;
    // Another look with no file changed (another view, state, size) is the same round, except right after the
    // batch notice: then a change comes first.
    if (!changed) {
      if (this.state === 'batch') return BATCH_NOW(this.limit);
      if (this.views >= (this.state === 'done' ? this.finalViews : this.maxViews)) return VIEWS_NOW(this.views);
      this.views++;
      return null;
    }
    if (this.state === 'done') return REPORT_NOW;   // refused looks leave the stamp: a retry is refused too
    this.lastLook = stamp;
    if (this.state === 'free' && this.rounds < this.limit) {
      this.rounds++;
      this.views = 1;
      return null;
    }
    if (this.state === 'free') {
      this.state = 'batch';
      return BATCH_NOW(this.limit);
    }
    this.state = 'done';   // batch → the final look after the batch
    this.rounds++;
    this.views = 1;
    return null;
  }
}
