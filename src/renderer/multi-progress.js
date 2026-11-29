// Shared by the chat renderer and a DOM-free regression test.
(() => {
  const terminal = new Set(['completed', 'failed', 'cancelled']);
  const thousands = n => n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n);
  // A reply being streamed: "writing Bash (cat > src/render.js) · ~18.4k/32k tok · 37 tok/s · last token 1s ago".
  function streaming(s) {
    if (s.readingPrompt) return 'model reading the prompt ' + Math.floor(s.elapsedMs / 1000) + 's';
    const what = s.tool ? 'writing ' + s.tool + (s.target ? ' (' + s.target + ')' : '') : s.block === 'thinking' ? 'thinking' : 'writing';
    const share = s.maxOutput ? '/' + thousands(s.maxOutput) : '';
    const near = s.maxOutput && s.tokens >= s.maxOutput * 0.85 ? ' · near the output limit' : '';
    return what + ' · ' + (s.estimated ? '~' : '') + thousands(s.tokens) + share + ' tok' +
      (s.tokensPerSec ? ' · ' + s.tokensPerSec + ' tok/s' : '') + ' · last token ' + Math.floor(s.sinceTokenMs / 1000) + 's ago' + near;
  }
  function label(task, agent = 'Member') {
    const stage = task.stage ? ' · ' + task.stage : '';
    const stalled = task.stream && task.inactivity && !task.stream.readingPrompt;
    const status = task.serverRetrying ? 'server retry' : stalled ? 'reply stalled' : task.inactivity ? 'no reported activity' : task.phase;
    const waiting = task.stream && !task.serverRetrying ? ' · ' + streaming(task.stream) : task.waitingFor ? ' · waiting for ' + task.waitingFor : '';
    const seconds = Math.max(0, Math.floor((task.elapsedMs || 0) / 1000));
    const command = task.lastCommandResult;
    const outcome = command ? ' · last command: ' +
      (command.exitCode !== undefined ? 'exit ' + command.exitCode : command.isError ? 'tool error' : 'returned; inspect output') : '';
    const checked = task.lastStatusCheck ? ' · status checked at ' + Math.floor(task.lastStatusCheck.activeMs / 1000) + 's; no time cutoff' : '';
    const error = task.lastServerError;
    const retry = task.serverRetrying && error ? ' · HTTP ' + (error.status ?? '?') +
      ' · retry ' + (error.attempt ?? '?') + '/' + (error.maxRetries ?? '?') : '';
    return agent + stage + ' · ' + status + waiting + ' · ' + seconds + 's' + retry + checked + outcome;
  }
  function current(tasks, names = {}) {
    const values = Object.values(tasks || {});
    const active = values.filter(t => !terminal.has(t.phase));
    const task = (active.length ? active : values).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
    if (!task) return null;
    return { text: label(task, names[task.provider] || task.provider || 'Member'),
      detail: [task.lastTruncation && ('Reply cut at the output limit (' + task.lastTruncation.tokens + (task.lastTruncation.maxOutput ? ' of ' + task.lastTruncation.maxOutput : '') +
          ' tokens) while writing ' + (task.lastTruncation.tool || 'the reply') + (task.lastTruncation.target ? ' (' + task.lastTruncation.target + ')' : '') + '; member told to write in parts.' +
          (task.lastTruncation.inRow > 1 ? ' ' + task.lastTruncation.inRow + ' cuts in a row: loop risk.' : '')),
        task.lastServerError &&('Last API error (HTTP ' + (task.lastServerError.status ?? '?') + '): ' + task.lastServerError.message),
        Number.isFinite(task.lastUsefulActivityAt) && ('Last useful activity: ' + new Date(task.lastUsefulActivityAt).toISOString()),
        task.lastStatusCheck && 'Routine status check: inspect activity and evidence; continue if healthy.', task.lastCheckpoint && (task.lastCheckpoint.outcome + ': ' + task.lastCheckpoint.criterion + '\n' + task.lastCheckpoint.evidence),
        task.lastCommand, task.lastCommandResult?.summary, task.error].filter(Boolean).join('\n'),
      active: !terminal.has(task.phase) };
  }
  globalThis.MultiProgress = { label, current };
})();
