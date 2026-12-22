// ChatGPT subscription quotas are shared by Codex models, not token budgets per chat.
// Only these public quota fields are sent to the renderer.
import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';

const finite = value => typeof value === 'number' && Number.isFinite(value);
const identityOf = status => JSON.stringify([!!status.loggedIn, status.email || '', status.plan || '']);
const accountHash = status => createHash('sha256').update((status.email || '').trim().toLowerCase()).digest('hex');
const windowLabel = (minutes, slot) => {
  if (minutes === 10080) return 'Weekly limit';
  if (minutes === 300) return '5-hour limit';
  if (finite(minutes) && minutes > 0) return `${minutes} min`;
  return slot === 'primary' ? 'Session limit' : 'Secondary limit';
};

export function codexUsageReport(data, plan = '') {
  const entries = Object.entries(data?.rateLimitsByLimitId || {}).filter(([, value]) => value);
  const buckets = entries.length ? entries : data?.rateLimits ? [[data.rateLimits.limitId || 'codex', data.rateLimits]] : [];
  const windows = [];
  for (const [id, bucket] of buckets) {
    const name = typeof bucket.limitName === 'string' && bucket.limitName ? bucket.limitName : id;
    for (const slot of ['primary', 'secondary']) {
      const quota = bucket[slot];
      if (!quota || !finite(quota.usedPercent)) continue; // Missing is unavailable, never 0%.
      const label = windowLabel(quota.windowDurationMins, slot);
      windows.push({
        sharedWindow: `codex:${id}:${slot}`,
        label: id === 'codex' ? label : `${name} · ${label}`,
        ...(finite(quota.windowDurationMins) && quota.windowDurationMins > 0 ? { minutes: quota.windowDurationMins } : {}),
        percent: Math.max(0, Math.min(100, Math.round(quota.usedPercent))),
        resetsAt: finite(quota.resetsAt) && quota.resetsAt > 0 ? quota.resetsAt * 1000 : 0,
      });
    }
  }
  const accountPlan = plan || buckets.find(([, bucket]) => typeof bucket.planType === 'string')?.[1].planType || '';
  return {
    title: ['Codex · ChatGPT', accountPlan].filter(Boolean).join(' · '), windows,
    resetCredits: data?.rateLimitResetCredits && Number.isSafeInteger(data.rateLimitResetCredits.availableCount) && data.rateLimitResetCredits.availableCount >= 0 ? {
      availableCount: data.rateLimitResetCredits.availableCount,
      // IDs stay in the backend. Count remains authoritative when details are partial.
      credits: Array.isArray(data.rateLimitResetCredits.credits) ? data.rateLimitResetCredits.credits.filter(c => c?.status === 'available' && c.resetType === 'codexRateLimits').map(c => ({
        expiresAt: finite(c.expiresAt) && c.expiresAt > 0 ? c.expiresAt * 1000 : 0,
      })) : null,
    } : null,
    notes: windows.length ? ['Usage shared across Codex models on this ChatGPT account.'] : ['ChatGPT usage limits are currently unavailable.'],
  };
}

export class CodexUsage {
  constructor({ client, changed = () => {}, now = Date.now, attemptFile = null, settleDelays = [2000, 4000, 8000, 15000, 30000] }) {
    Object.assign(this, { client, changed, now, attemptFile, settleDelays });
    this.reset();
  }

  reset() {
    this.revision = (this.revision || 0) + 1;
    this.data = null;
    this.value = null;
    this.at = null;
    this.pending = null;
  }

  accountChanged(status) {
    const identity = identityOf(status);
    if (identity === this.identity) return;
    this.identity = identity;
    this.loggedIn = !!status.loggedIn;
    this.plan = status.plan || '';
    this.reset();
    this.changed();
  }

  update(params) {
    if (this.loggedIn === false || (!params?.rateLimits && !params?.rateLimitsByLimitId)) return;
    const map = params.rateLimitsByLimitId;
    const bucket = params.rateLimits;
    if ((!map || !Object.keys(map).length) && !bucket) return;
    const id = bucket?.limitId || 'codex';
    const previous = this.data?.rateLimitsByLimitId?.[id]
      || ((this.data?.rateLimits?.limitId || 'codex') === id ? this.data?.rateLimits : null);
    const data = map && Object.keys(map).length ? { rateLimitsByLimitId: map } : {
      rateLimitsByLimitId: { ...(this.data?.rateLimitsByLimitId || {}), [id]: { ...previous, ...bucket } },
    };
    // Quota push notifications may omit the reset summary entirely.
    data.rateLimitResetCredits = Object.hasOwn(params, 'rateLimitResetCredits') ? params.rateLimitResetCredits : this.data?.rateLimitResetCredits;
    const next = codexUsageReport(data, this.plan);
    next.resetPending = !!this.value?.resetPending;
    const different = JSON.stringify(next) !== JSON.stringify(this.value);
    this.data = data;
    this.value = next;
    // A single-bucket notification does not refresh the other buckets' cache age.
    if (different) { this.revision++; this.changed(); }
  }

  async read(fresh = false) {
    if (!fresh && this.at !== null && this.now() - this.at < 60_000) return this.value;
    if (this.pending) return this.pending;
    let revision = this.revision;
    let resetPending = !!this.value?.resetPending;
    const request = (async () => {
      try {
        const client = this.client();
        const status = await client.status();
        // Initialization may publish account/updated while status() is in flight.
        // Adopt that revision only when it describes the same account we just read.
        if (revision !== this.revision) {
          if (identityOf(status) !== this.identity) return this.value;
          revision = this.revision;
        }
        if (!status.loggedIn) return null;
        resetPending = !!this.savedAttempt(status);
        const data = await client.request('account/rateLimits/read');
        const value = codexUsageReport(data, status.plan);
        value.resetPending = resetPending;
        // The same initialization notification can also arrive during the quota RPC.
        // Accept it for the same account, but keep newer pushed quota data when present.
        if (revision !== this.revision && !this.data
          && identityOf(status) === this.identity) revision = this.revision;
        if (revision === this.revision) {
          this.data = data;
          this.plan = status.plan;
          this.value = value;
          this.at = this.now();
        }
        return revision === this.revision ? value : this.value;
      } catch {
        if (revision !== this.revision) return this.value;
        this.value = { title: 'Codex · ChatGPT', windows: [], resetPending, notes: ['Could not refresh ChatGPT usage limits.'] };
        this.at = this.now();
        return this.value;
      }
    })();
    this.pending = request;
    try { return await request; }
    finally { if (this.pending === request) this.pending = null; }
  }

  savedAttempt(status) {
    let attempt = this.attempt;
    const file = typeof this.attemptFile === 'function' ? this.attemptFile() : this.attemptFile;
    if (file) {
      try { attempt = JSON.parse(fs.readFileSync(file, 'utf8')); }
      catch (error) { if (error.code !== 'ENOENT') throw error; attempt = null; }
    }
    return attempt?.account === accountHash(status) && typeof attempt.key === 'string' && /^[\da-f-]{36}$/i.test(attempt.key) ? attempt : null;
  }

  saveAttempt(attempt) {
    const file = typeof this.attemptFile === 'function' ? this.attemptFile() : this.attemptFile;
    if (file) {
      if (attempt) {
        fs.writeFileSync(`${file}.tmp`, JSON.stringify(attempt), { mode: 0o600 });
        fs.renameSync(`${file}.tmp`, file);
      } else fs.rmSync(file, { force: true });
    }
    this.attempt = attempt;
  }

  async consumeReset(confirm) {
    if (this.consuming) return { ok: false, error: 'A usage limit reset is already in progress.' };
    this.consuming = true;
    let attempt;
    try {
      const client = this.client();
      const status = await client.status();
      if (!status.loggedIn) return { ok: false, error: 'Sign in with ChatGPT before using a limit reset.' };
      const identity = identityOf(status);
      this.accountChanged(status);
      attempt = this.savedAttempt(status);
      const report = await this.read(true);
      if (!attempt && !(report?.resetCredits?.availableCount > 0)) return { ok: false, error: report?.resetCredits ? 'No usage limit resets are available.' : 'Usage limit resets are currently unavailable.' };
      if (!(await confirm({ retry: !!attempt }))) return { ok: true, cancelled: true };
      if (identityOf(await client.status()) !== identity || this.identity !== identity) return { ok: false, error: 'The ChatGPT account changed. Please try again.' };
      attempt ||= { account: accountHash(status), key: randomUUID() };
      // Persist before sending: an uncertain response must reuse this key even after restart.
      this.saveAttempt(attempt);
      const { outcome } = await client.request('account/rateLimitResetCredit/consume', { idempotencyKey: attempt.key });
      if (!['reset', 'alreadyRedeemed', 'nothingToReset', 'noCredit'].includes(outcome)) throw Error('Unknown reset outcome');
      this.saveAttempt(null);
      if (this.identity === identity) {
        this.reset();
        const after = await this.read(true);
        // The quota service may still answer with the old usage for a few seconds after a reset; ask again
        // until it drops so the tab does not keep 100% until the next message pushes fresh limits.
        if (outcome === 'reset' && !quotaDropped(report, after)) this.settle(report, identity);
      }
      this.changed();
      return { ok: true, outcome };
    } catch {
      this.at = null;
      this.changed();
      return { ok: false, error: attempt ? 'Could not confirm the reset. Try again to check the same request.' : 'Could not apply the usage limit reset. Please try again.' };
    } finally { this.consuming = false; }
  }

  async settle(before, identity) {
    const run = this.settling = {};
    for (const delay of this.settleDelays) {
      await new Promise(done => setTimeout(done, delay));
      if (this.settling !== run || this.identity !== identity) return;
      const previous = JSON.stringify(this.value);
      const after = await this.read(true);
      if (this.settling !== run || this.identity !== identity) return;
      if (JSON.stringify(after) !== previous) this.changed();
      if (quotaDropped(before, after)) break;
    }
    if (this.settling === run) this.settling = null;
  }
}

// True when any quota window the reset could clear now reads lower than before it.
function quotaDropped(before, after) {
  const old = new Map((before?.windows || []).map(w => [w.sharedWindow, w.percent]));
  return (after?.windows || []).some(w => old.has(w.sharedWindow) && w.percent < old.get(w.sharedWindow))
    || !(before?.windows || []).some(w => w.percent > 0);
}
