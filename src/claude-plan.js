import fs from 'node:fs';

// The plan limits of the signed-in Anthropic account, kept between reads. Anthropic's usage address refuses requests
// that come too often (429); Claude Code then answers "limits apply" with no numbers. That is a failed read, not an
// account without limits: the last known numbers stay (also after a restart), and the next try waits longer each time.
// Every answer in a chat also brings the session and weekly numbers (note), so the address is asked rarely.
const FRESH = 5 * 60_000;
const SOON = 60_000;
const CURRENT = 10 * 60_000;       // failed reads are not mentioned while the numbers are newer than this
const RETRY_MAX = 15 * 60_000;
const KEEP = 7 * 86_400_000;       // the longest window is a week: older numbers say nothing
const NONE = { available: false, windows: [] };

export class ClaudePlan {
  // read() → { available, plan, windows }, or { failed, plan } when the numbers could not be read (or it throws).
  // changed(): the numbers may be different now, ask get() again.
  constructor({ read, changed = () => {}, file, now = Date.now }) {
    Object.assign(this, { readPlan: read, changed, file, now });
    this.loaded = false;
    this.clear();
  }

  clear() {
    clearTimeout(this.timer);
    this.value = null;             // the last answer: windows, or an account without plan limits
    this.plan = '';
    this.at = 0;                   // when the last read ended
    this.knownAt = 0;              // when the numbers last came, from a read or an answer
    this.nextAt = 0;
    this.failures = 0;
    this.reading = null;           // the read in progress: callers at the same time share it (one claude process)
  }

  // Another account (sign-in or sign-out): nothing known about it yet.
  reset() {
    this.clear();
    this.loaded = true;
    try { fs.rmSync(this.file(), { force: true }); } catch { /* nothing kept */ }
  }

  async get(fresh = false) {
    if (!this.loaded) this.load();
    if (!fresh && this.value && !this.at) {
      // Numbers from before the restart: shown at once, read again behind them.
      this.read().then(() => this.changed());
    } else if (fresh || this.now() >= this.nextAt) await this.read();
    return this.view();
  }

  // The limits moved: ask again, but not within a minute of the last read nor before a retry is due.
  expire() {
    if (!this.failures) this.nextAt = Math.min(this.nextAt, this.at + SOON);
    this.wake();
  }

  // Windows an answer in a chat brought: they replace the kept ones of the same label, the others stay.
  note(windows) {
    if (!windows.length) return;
    if (!this.loaded) this.load();
    const kept = this.value?.available ? this.value : { available: true, plan: this.plan, windows: [] };
    const labels = new Set(windows.map((w) => w.label));
    this.value = { ...kept, windows: [...windows, ...kept.windows.filter((w) => !labels.has(w.label))] };
    this.knownAt = this.now();
    this.save();
    this.changed();
  }

  nearMax() {
    return !!this.value?.windows.some((w) => w.percent >= 90 || (w.resetsAt && w.resetsAt <= this.now()));
  }

  wake() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.changed(), Math.max(0, this.nextAt - this.now()));
    this.timer.unref?.();
  }

  read() {
    if (this.reading) return this.reading;
    const reading = (async () => {
      let value = null;
      try { value = await this.readPlan(); } catch { /* a failed read, below */ }
      if (this.reading !== reading) return;      // the account changed meanwhile
      this.reading = null;
      this.at = this.now();
      if (value?.plan) this.plan = value.plan;
      if (!value || value.failed) {
        if (this.value && this.plan) this.value = { ...this.value, plan: this.plan };
        this.failures += 1;
        this.nextAt = this.at + Math.min(RETRY_MAX, SOON * 2 ** (this.failures - 1));
        this.wake();
        return;
      }
      this.failures = 0;
      this.nextAt = this.at + FRESH;
      this.value = value;
      this.knownAt = this.at;
      this.save();
    })();
    this.reading = reading;
    return reading;
  }

  // pending: the account's limits are not known yet. stale: the numbers are from an earlier read.
  view() {
    if (!this.value) return this.failures ? { available: true, pending: true, plan: this.plan, windows: [] } : NONE;
    // A window whose reset time has passed started again.
    const windows = this.value.windows.map((w) => (w.resetsAt && w.resetsAt <= this.now() ? { ...w, percent: 0, resetsAt: 0 } : w));
    return { ...this.value, windows, stale: this.value.available && this.failures > 0 && this.now() - this.knownAt > CURRENT };
  }

  load() {
    this.loaded = true;
    try {
      const { at, value } = JSON.parse(fs.readFileSync(this.file(), 'utf8'));
      if (value?.available && Array.isArray(value.windows) && this.now() - at < KEEP) Object.assign(this, { value, knownAt: at });
    } catch { /* nothing kept */ }
  }

  save() {
    try {
      if (this.value.available) fs.writeFileSync(this.file(), JSON.stringify({ at: this.knownAt, value: this.value }));
      else fs.rmSync(this.file(), { force: true });
    } catch { /* kept in memory only */ }
  }
}

// The windows in a chat's rate_limit_event. There the use is a part of 1 and the reset time is in seconds, unlike the
// usage address (percent, ISO time). labels: the event's window names → the labels the read uses.
export function eventWindows(info, labels) {
  return Object.entries(info?.unifiedWindows || {})
    .filter(([key, w]) => labels[key] && typeof w?.utilization === 'number')
    .map(([key, w]) => ({ label: labels[key], minutes: key === 'five_hour' ? 300 : 10080, percent: Math.max(0, Math.min(100, Math.round(w.utilization * 100))), resetsAt: (w.resetsAt || 0) * 1000 }));
}
