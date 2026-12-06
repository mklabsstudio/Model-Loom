// Tool completion is evidence of execution, never a claim that tests passed.
export function summarizeToolResult(block, tool) {
  const content = block.content;
  const text = typeof content === 'string' ? content :
    Array.isArray(content) ? content.filter(b => b.type === 'text').map(b => b.text || '').join('\n') : '';
  const exit = /(?:^|\n)\s*(?:Exit(?: code)?[:= ]+|exit=)(-?\d+)\s*$/im.exec(text);
  const lines = text.trim().split('\n').filter(Boolean);
  return { id: block.tool_use_id, isError: !!block.is_error, tool,
    ...(exit ? { exitCode: Number(exit[1]) } : {}),
    summary: lines.slice(-5).join('\n').slice(-700), truncated: text.length > 700 || lines.length > 5 };
}

// Output tokens of a streaming reply: the server's count once it gives one, else streamed characters at the ratio
// measured on this member's earlier replies (3 until one has finished).
function streamTokens(job, s) {
  return s.outputTokens || Math.round(s.chars / (job.charsPerToken || 3));
}

// What a streamed tool call works on, from its partial JSON input: a file path, else the command's first line.
function streamTarget(input) {
  const file = /"(?:file_path|notebook_path|path)"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(input);
  if (file) return file[1].split('/').pop() || null;
  // A command is named once its first line is complete (or 80 characters long).
  const command = /"command"\s*:\s*"((?:[^"\\]|\\[^n])*)(\\n|")?/.exec(input);
  if (!command || (!command[2] && command[1].length < 80)) return null;
  return command[1].slice(0, 80).replace(/\\(.)/g, '$1') || null;
}

// Runtime task ownership, independent of any model SDK. A cancelled running job
// keeps its locks until the worker actually exits; a queued job never starts.
export class MultiTasks {
  constructor({ emit = () => {}, now = Date.now, idleMs = 420000, pollMs = 15000, historyLimit = 100,
    checkIntervalMs = 420000, stallMs = 120000 } = {}) {
    Object.assign(this, { emit, now, idleMs, pollMs, historyLimit, checkIntervalMs, stallMs });
    this.jobs = new Map();
    this.nextId = 0;
    this.timer = null;
  }

  view(job) {
    const { id, provider, phase, createdAt, startedAt, updatedAt, finishedAt,
      lastActivityAt, lastTool, lastToolAt, lastToolResult, lastCommand, lastCommandResult, waitingFor, inactivity, error,
      result, stage, verification, parentId } = job;
    return { id, provider, phase, createdAt, startedAt, updatedAt, finishedAt,
      lastActivityAt, lastTool, lastToolAt, lastToolResult, lastCommand, lastCommandResult, waitingFor, inactivity,
      elapsedMs: Math.max(0, (finishedAt ?? this.now()) - (startedAt ?? createdAt)),
      error, result, stage, verification, parentId,
      lastUsefulActivityAt: job.lastUsefulActivityAt, lastServerError: job.lastServerError, serverRetrying: job.serverRetrying,
      activeMs: job.activeMs, progressIdleMs: job.progressIdleMs,
      lastProgressAt: job.lastProgressAt, lastCheckpoint: job.lastCheckpoint,
      failedAttempts: job.failedAttempts, lastStatusCheck: job.lastStatusCheck, pendingUpdates: job.updates.length,
      stream: this.streamView(job), lastTruncation: job.lastTruncation || null, visualRounds: job.visualRounds || 0 };
  }

  // The reply being streamed now, or null: what it writes, how far, how fast, and how long since its last token.
  streamView(job) {
    const s = job.stream;
    if (!s || s.endedAt !== null || job.finishedAt !== null) return null;
    const at = this.now();
    const tokens = streamTokens(job, s);
    const decodeMs = s.firstTokenAt === null ? 0 : (s.lastTokenAt - s.firstTokenAt);
    return { block: s.block, tool: s.tool, target: s.target, tokens, estimated: !s.outputTokens, maxOutput: s.maxOutput,
      tokensPerSec: decodeMs >= 1000 ? Math.round(tokens / (decodeMs / 1000)) : null,
      readingPrompt: s.firstTokenAt === null, sinceTokenMs: at - (s.lastTokenAt ?? s.startedAt), elapsedMs: at - s.startedAt };
  }

  // Count work, not time in the queue, permissions, or a separate planner.
  account(job) {
    const at = this.now();
    if (job.finishedAt === null && ['running', 'tool', 'planning'].includes(job.phase) &&
        !['permission', 'context compression', 'planner response'].includes(job.waitingFor)) {
      const delta = Math.max(0, at - job.clockAt);
      job.activeMs += delta;
      job.progressIdleMs += delta;
    }
    job.clockAt = at;
  }

  apiError(job, message) {
    if (job.finishedAt !== null || job.controller.signal.aborted) return;
    const error = message.error;
    const text = String(error?.formatted || error?.message || (typeof error === 'string' ? error : 'Model API request failed')).slice(0, 2000);
    const statusValue = error?.status ?? message.status;
    const parsed = Number(statusValue);
    const status = Number.isFinite(parsed) && parsed >= 100 && parsed <= 599 ? parsed : null;
    // Retrying the same allocation request cannot fix a resource failure. Generic 5xx errors may recover.
    const resource = (status === null || status >= 500) &&
      /cannot allocate.{0,100}(?:memory|activations|buffer|kv.?cache)|out of (?:device |host |system )?memory|cuda.{0,30}out.?of.?memory|std::bad_alloc|insufficient memory|not enough memory/i.test(text);
    const lastServerError = {
      at: this.now(), status, message: text, kind: resource ? 'resource' : 'transient',
      attempt: message.retryAttempt ?? null, maxRetries: message.maxRetries ?? null,
      retryInMs: message.retryInMs ?? null,
    };
    this.update(job, { lastServerError, serverRetrying: true, waitingFor: 'server retry' },
      'model API error' + (status ? ' ' + status : '') + ': ' + text);
    if (resource) {
      job.failureReason = text + '. Model resource failure; existing files and checkpoints are retained. Restore server capacity or reduce context before retrying this stage; do not restart the project.';
      this.cancel(job.id);
    }
  }

  resumeResponse(job) {
    this.activity(job, { serverRetrying: false,
      ...(job.serverRetrying ? { waitingFor: 'model response' } : {}) });
  }

  attachUpdates(job, deliver) {
    if (job.finishedAt !== null || job.controller.signal.aborted) return;
    job.deliver = deliver;
    while (job.updates.length) deliver(job.updates.shift());
  }

  updateTask(id, message) {
    const job = this.jobs.get(id);
    if (!job || job.finishedAt !== null || job.controller.signal.aborted || job.acceptingUpdates === false)
      return { accepted: false, reason: 'Task is missing or no longer accepts updates' };
    if (typeof message !== 'string' || !message.trim() || message.length > 12000)
      return { accepted: false, reason: 'Provide a nonempty update of at most 12000 characters' };
    if (job.updates.length >= 16) return { accepted: false, reason: 'Task update queue is full' };
    if (job.deliver) job.deliver(message);
    else job.updates.push(message);
    this.update(job, {}, 'task clarification received; no new worker started');
    return { accepted: true, delivery: job.deliver ? 'delivered' : 'pending', id };
  }

  checkpoint(job, { criterion, outcome, evidence }) {
    if (job.finishedAt !== null || job.controller.signal.aborted) throw new Error('Task no longer accepts checkpoints');
    if (typeof criterion !== 'string' || !criterion.trim() || criterion.length > 200 ||
        typeof evidence !== 'string' || !evidence.trim() || evidence.length > 2000 ||
        !['passed', 'failed'].includes(outcome)) throw new Error('A checkpoint needs a criterion, outcome and concrete evidence');
    this.account(job);
    criterion = criterion.trim(); evidence = evidence.trim();
    const at = this.now();
    job.lastCheckpoint = { criterion, outcome, evidence, at };
    if (outcome === 'passed') {
      // Repeating an already achieved milestone is not new progress.
      if (!job.passed.has(criterion)) {
        if (job.passed.size >= 64) job.passed.delete(job.passed.values().next().value);
        job.passed.add(criterion);
        job.lastProgressAt = at;
        job.progressIdleMs = 0;
      }
      job.failures.delete(criterion);
      job.failedAttempts = 0;
    } else {
      if (!job.failures.has(criterion) && job.failures.size >= 64) job.failures.delete(job.failures.keys().next().value);
      job.failedAttempts = (job.failures.get(criterion) || 0) + 1;
      job.failures.set(criterion, job.failedAttempts);
      // Repeated failures are evidence for the lead, never an automatic stop.
    }
    this.update(job, {}, 'checkpoint ' + outcome + ': ' + criterion);
    return job.lastCheckpoint;
  }

  requestStatusCheck(job) {
    if (job.finishedAt !== null || job.controller.signal.aborted || job.acceptingUpdates === false) return;
    job.lastCheckActiveMs = job.activeMs;
    job.lastStatusCheck = {
      at: this.now(), activeMs: job.activeMs, waitingFor: job.waitingFor,
      lastActivityAt: job.lastActivityAt, lastUsefulActivityAt: job.lastUsefulActivityAt, lastTool: job.lastTool,
      lastCheckpoint: job.lastCheckpoint, lastServerError: job.lastServerError, serverRetrying: job.serverRetrying,
    };
    const message = '# Routine status check\nBriefly report current activity, latest evidence, and whether there is a real hang or repeated ineffective loop. Continue the current task if healthy. This is not a timeout or an instruction to finish, cancel, restart or rerun completed checks.';
    if (!job.serverRetrying) {
      if (job.deliver) job.deliver(message);
      else if (job.updates.length < 16) job.updates.push(message);
    }
    this.update(job, {}, job.serverRetrying ? 'routine status check: model server retry; inspect the API error, not a generation wait' :
      'routine status check; continue if healthy, no automatic cancellation');
  }

  status(id) {
    if (id) { const job = this.jobs.get(id); return job ? this.view(job) : null; }
    return [...this.jobs.values()].map(job => this.view(job));
  }

  publish(job, text) {
    this.emit({ type: 'multi_progress', provider: job.provider, task: this.view(job), text });
  }

  update(job, change, text) {
    if (job.controller.signal.aborted && job.finishedAt === null && !Object.hasOwn(change, 'finishedAt')) {
      change = { ...change, phase: 'cancelling', waitingFor: 'worker exit' };
    }
    this.account(job);
    Object.assign(job, change, { updatedAt: this.now() });
    this.publish(job, text);
  }

  // The member's reply while it streams (SDK stream_event): proof the model is generating, not of useful progress,
  // so it keeps the member out of status checks and inactivity without counting as a step. Tokens are estimated
  // from the streamed characters, calibrated on each finished reply against the usage the server reports.
  stream(job, event, maxOutput) {
    if (job.finishedAt !== null || job.controller.signal.aborted || !event?.type) return;
    const at = this.now();
    let s = job.stream;
    if (event.type === 'message_start') {
      job.stream = s = { startedAt: at, firstTokenAt: null, lastTokenAt: null, endedAt: null, chars: 0,
        block: null, tool: null, input: '', target: null, outputTokens: null, stopReason: null,
        maxOutput: Number(maxOutput) > 0 ? Number(maxOutput) : null, publishedAt: 0, warned: false };
    } else if (!s || s.endedAt !== null) return;
    else if (event.type === 'content_block_start') {
      const block = event.content_block || {};
      Object.assign(s, { block: block.type || null, tool: block.type === 'tool_use' ? block.name || null : null, input: '', target: null });
    } else if (event.type === 'content_block_delta') {
      const delta = event.delta || {};
      const piece = String(delta.text ?? delta.thinking ?? delta.partial_json ?? '');
      s.chars += piece.length;
      s.firstTokenAt ??= at;
      s.lastTokenAt = at;
      if (s.tool && s.target === null && s.input.length < 600) {
        s.input += piece;
        s.target = streamTarget(s.input);
      }
    } else if (event.type === 'message_delta') {
      if (event.delta?.stop_reason) s.stopReason = event.delta.stop_reason;
      if (Number(event.usage?.output_tokens) > 0) s.outputTokens = Number(event.usage.output_tokens);
    } else if (event.type === 'message_stop') {
      s.endedAt = at;
      if (s.outputTokens && s.chars > 200) {
        const ratio = s.chars / s.outputTokens;
        job.charsPerToken = job.charsPerToken ? (job.charsPerToken + ratio) / 2 : ratio;
      }
      if (s.stopReason === 'max_tokens') {
        job.lastActivityAt = at;
        return this.truncated(job, s);
      }
      job.cutsInRow = 0;
    } else return;
    job.lastActivityAt = at;
    job.inactivity = false;
    const tokens = streamTokens(job, s);
    const warn = !s.warned && s.maxOutput && tokens >= s.maxOutput * 0.85;
    if (warn) s.warned = true;
    if (!warn && at - s.publishedAt < 2000 && event.type !== 'content_block_start' && event.type !== 'message_stop') return;
    s.publishedAt = at;
    this.update(job, {}, warn ? 'reply near the output limit: ~' + tokens + ' of ' + s.maxOutput + ' tokens' + (s.tool ? ' in ' + s.tool : '') : '');
  }

  // A reply cut at the output limit loses what it was writing (a tool call is not run): the member is told once
  // per cut how to avoid it, and the lead sees it in the task.
  truncated(job, s) {
    const tokens = streamTokens(job, s);
    // Replies cut one after another (the same oversized write again, or reasoning that never ends) can repeat for
    // many minutes each: from the second in a row the member is told plainly and the lead sees a loop risk.
    // Never cancelled here: the lead decides.
    job.cutsInRow = (job.cutsInRow || 0) + 1;
    job.lastTruncation = { at: this.now(), tokens, maxOutput: s.maxOutput, tool: s.tool, target: s.target, inRow: job.cutsInRow };
    const what = s.tool ? s.tool + (s.target ? ' (' + s.target + ')' : '') : s.block === 'thinking' ? 'its reasoning' : 'the reply';
    const again = job.cutsInRow > 1 ? ' This is ' + job.cutsInRow + ' cut replies in a row: do not repeat the same approach. Reason briefly and make a small step now (one part of a file, one edit).' : '';
    const notice = '# Model Loom notice\nYour last reply stopped at the output limit (' + tokens + (s.maxOutput ? ' of ' + s.maxOutput : '') +
      ' tokens) while writing ' + what + '; that part was not applied. Write large files in parts of at most about 600 lines: create the file with the first part, then add the rest with further calls.' + again;
    if (job.deliver) job.deliver(notice);
    else if (job.updates.length < 16) job.updates.push(notice);
    this.update(job, {}, job.cutsInRow > 1
      ? 'reply cut at the output limit ' + job.cutsInRow + ' times in a row (' + what + '): loop risk, inspect the member before more time goes'
      : 'reply cut at the output limit while writing ' + what + '; member told to write in parts');
  }

  activity(job, change = {}, text) {
    const activity = job.controller.signal.aborted ? {} :
      { lastActivityAt: this.now(), lastUsefulActivityAt: this.now(), inactivity: false };
    this.update(job, { ...change, ...activity }, text);
  }

  // overlap: a read-only session (Weave) that may run beside the same provider's other overlap sessions.
  run(provider, roles, worker, { stage, verification, signal, parentId, onJob, overlap = false } = {}) {
    const at = this.now();
    const job = { id: 'task-' + ++this.nextId, provider, roles: [...roles], phase: 'queued',
      createdAt: at, updatedAt: at, lastActivityAt: at, startedAt: null, finishedAt: null,
      waitingFor: 'queue', inactivity: false, controller: new AbortController(), worker, stage, verification, parentId, overlap,
      clockAt: at, activeMs: 0, progressIdleMs: 0, lastProgressAt: null, lastCheckpoint: null,
      lastUsefulActivityAt: at, lastServerError: null, serverRetrying: false,
      passed: new Set(), failures: new Map(), failedAttempts: 0,
      lastCheckActiveMs: 0, lastStatusCheck: null, updates: [] };
    const promise = new Promise((resolve, reject) => Object.assign(job, { resolve, reject }));
    this.jobs.set(job.id, job);
    onJob?.(job.id);
    this.publish(job, 'queued; this is a separate task, not an update to the active task');
    job.parentSignal = signal;
    job.parentAbort = () => this.cancel(job.id);
    signal?.addEventListener('abort', job.parentAbort, { once: true });
    if (signal?.aborted) this.cancel(job.id);
    else this.pump();
    return promise;
  }

  conflicts(a, b) {
    if (a.overlap && b.overlap) return false;
    return a.provider === b.provider || a.roles.some(role => b.roles.includes(role));
  }

  pump() {
    if (this.aborting) return;
    const jobs = [...this.jobs.values()];
    for (let i = 0; i < jobs.length; i++) {
      const job = jobs[i];
      if (job.phase !== 'queued') continue;
      // Preserve FIFO for conflicting jobs while allowing independent providers.
      const parent = this.jobs.get(job.parentId);
      if (jobs.some((other, n) => {
        if (other === job || other.finishedAt !== null || !this.conflicts(job, other)) return false;
        if (other.phase !== 'queued') return true;
        // A consultation may pass a queued writer blocked by its own parent;
        // otherwise parent -> planner -> queued writer -> parent would deadlock.
        if (parent && parent.finishedAt === null && this.conflicts(parent, other)) return false;
        return n < i;
      })) continue;
      this.activity(job, { phase: 'preparing', startedAt: this.now(), waitingFor: 'setup' }, 'preparing…');
      Promise.resolve().then(() => {
        if (job.controller.signal.aborted) throw new Error('Task cancelled');
        return job.worker(job);
      }).then(result => this.finish(job, null, result), error => this.finish(job, error));
    }
    this.monitor();
  }

  finish(job, error, result) {
    job.parentSignal?.removeEventListener('abort', job.parentAbort);
    delete job.parentSignal; delete job.parentAbort;
    const cancelled = job.controller.signal.aborted;
    const failure = job.failureReason ? Object.assign(new Error(job.failureReason), { code: 'MODEL_RESOURCE' }) : null;
    this.update(job, { phase: failure ? 'failed' : cancelled ? 'cancelled' : error ? 'failed' : 'completed',
      finishedAt: this.now(), waitingFor: null, inactivity: false, serverRetrying: false,
      error: failure ? failure.message : cancelled ? 'Task cancelled' : error ? String(error.message || error) : undefined,
      result: result == null ? undefined : String(result).slice(0, 1000) }, '');
    if (failure || error || cancelled) job.reject(failure || (cancelled ? new Error('Task cancelled') : error));
    else job.resolve(result);
    // Retain bounded summaries, not promises, closures or full reports.
    delete job.worker; delete job.resolve; delete job.reject; delete job.deliver;
    job.updates.length = 0; job.passed.clear(); job.failures.clear();
    const finished = [...this.jobs.values()].filter(j => j.finishedAt !== null);
    while (finished.length > this.historyLimit) this.jobs.delete(finished.shift().id);
    this.pump();
  }

  cancel(id) {
    const job = this.jobs.get(id);
    if (!job || job.finishedAt !== null) return false;
    job.controller.abort();
    if (job.phase === 'queued') this.finish(job, new Error('Task cancelled'));
    else this.update(job, { phase: 'cancelling', waitingFor: 'worker exit' }, 'cancelling; waiting for worker to exit…');
    return true;
  }

  abort() {
    // Cancel queued jobs first: finishing an active job must not start one of them.
    this.aborting = true;
    try {
      for (const job of this.jobs.values()) if (job.phase === 'queued') this.cancel(job.id);
      for (const job of this.jobs.values()) if (job.finishedAt === null) this.cancel(job.id);
    } finally { this.aborting = false; this.monitor(); }
  }

  checkInactivity() {
    for (const job of this.jobs.values()) {
      if (job.finishedAt !== null || job.phase === 'queued' || job.phase === 'cancelling') continue;
      this.account(job);
      const stream = this.streamView(job);
      // An open reply that sent tokens and then stopped sending is a stalled stream, said as such. One still
      // reading its prompt sends nothing for a while by design and is left to the general inactivity rule.
      if (stream && !stream.readingPrompt && stream.sinceTokenMs >= this.stallMs && !job.inactivity) {
        this.update(job, { inactivity: true }, 'reply stream open but no tokens for ' + Math.round(stream.sinceTokenMs / 1000) +
          's after ~' + stream.tokens + ' tokens; inspect the model server before cancelling; do not start a duplicate');
        continue;
      }
      if (stream) this.publish(job, '');
      // A member at work is not interrupted: each check is a turn it answers, and with a local model a lost prompt
      // cache. Only a member silent for the interval (no tool, permission or response) is asked.
      if (job.activeMs - job.lastCheckActiveMs >= this.checkIntervalMs && this.now() - job.lastActivityAt >= this.checkIntervalMs)
        this.requestStatusCheck(job);
      if (!job.inactivity && this.now() - job.lastActivityAt >= this.idleMs) {
        // Silence is evidence of no reported activity, not proof of a hung model.
        this.update(job, { inactivity: true },
          'no reported activity; waiting for ' + (job.waitingFor || 'model response') + '; inspect status before cancelling; do not start a duplicate');
      }
    }
  }

  monitor() {
    const active = [...this.jobs.values()].some(job => job.finishedAt === null && job.phase !== 'queued');
    if (active && !this.timer && this.pollMs > 0) {
      this.timer = setInterval(() => this.checkInactivity(), this.pollMs);
      this.timer.unref?.();
    } else if (!active && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

// Optional telemetry may time out or be aborted without holding task completion.
// Losing the race never applies the late result to task state.
export function boundedTelemetry(read, signal, timeoutMs = 1500) {
  return new Promise(resolve => {
    let settled = false;
    let timer;
    const finish = value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      resolve(value);
    };
    const abort = () => finish(null);
    if (signal?.aborted) return finish(null);
    signal?.addEventListener('abort', abort, { once: true });
    timer = setTimeout(abort, timeoutMs);
    Promise.resolve().then(() => settled ? null : read()).then(finish, abort);
  });
}
