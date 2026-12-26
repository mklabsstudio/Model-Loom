// Asks GitHub Releases whether a newer Model Loom is out. It only tells the user: nothing is downloaded or
// installed here, the buttons open the releases page.
import fs from 'node:fs';

const API = 'https://api.github.com/repos/mklabsstudio/Model-Loom/releases/latest';
export const REPO_PAGE = 'https://github.com/mklabsstudio/Model-Loom';
export const RELEASES_PAGE = `${REPO_PAGE}/releases/latest`;
const DAY = 24 * 60 * 60 * 1000;
const TIMEOUT = 15_000;

const parts = (version) => /^v?(\d+)\.(\d+)\.(\d+)$/.exec(version || '')?.slice(1).map(Number) || null;

export function isNewer(candidate, current) {
  const a = parts(candidate);
  const b = parts(current);
  if (!a || !b) return false;
  const i = a.findIndex((n, k) => n !== b[k]);
  return i >= 0 && a[i] > b[i];
}

export class Updates {
  // state: { version, installedAt, latest, checkedAt, skipped, remindedAt }; times are epoch milliseconds.
  constructor({ file, version, fetch, now = Date.now }) {
    Object.assign(this, { file, version, fetch, now });
    this.state = {};
    try { this.state = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch { /* first start */ }
    // The first start of a version counts as its install date: a copied .app keeps the date it was built.
    if (this.state.version !== version || !this.state.installedAt) this.save({ version, installedAt: now() });
  }

  save(change) {
    Object.assign(this.state, change);
    try { fs.writeFileSync(this.file, JSON.stringify(this.state, null, 2)); }
    catch (error) { console.error('Model Loom: could not save the update state:', error.message); }
  }

  info() {
    const { installedAt, latest, checkedAt = 0, skipped, remindedAt = 0 } = this.state;
    const available = isNewer(latest, this.version);
    const isSkipped = available && skipped === latest;
    return {
      version: this.version, installedAt, checkedAt, latest: available ? latest : null, skipped: isSkipped,
      due: available && !isSkipped && this.elapsed(remindedAt),
    };
  }

  // A clock set back must not silence the reminder until it catches up.
  elapsed(since) {
    const passed = this.now() - since;
    return passed < 0 || passed >= DAY;
  }

  checkDue() { return this.elapsed(this.state.checkedAt || 0); }

  check() {
    this.checking ||= this.ask().finally(() => { this.checking = null; });
    return this.checking;
  }

  async ask() {
    try {
      const response = await this.fetch(API, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Model-Loom' },
        signal: AbortSignal.timeout(TIMEOUT),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const tag = (await response.json()).tag_name;
      if (!parts(tag)) throw new Error('unexpected release name');
      this.save({ latest: tag.replace(/^v/, ''), checkedAt: this.now() });
      return { ok: true, ...this.info() };
    } catch (error) {
      return { ok: false, error: error.message, ...this.info() };
    }
  }

  reminded() { this.save({ remindedAt: this.now() }); return this.info(); }

  skip() {
    const { latest } = this.info();
    if (latest) this.save({ skipped: latest });
    return this.info();
  }
}
