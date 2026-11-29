// Normalize supplied plans before they reach planning and task execution.
export function normalizePlan(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    if (!Array.isArray(value.steps) || !value.steps.length ||
        value.steps.some(step => typeof step !== 'string' || !step.trim())) return '';
    const steps = value.steps.map((step, i) => `${i + 1}. ${step.trim()}`).join('\n');
    const checks = Array.isArray(value.checks) ? value.checks.filter(c => typeof c === 'string' && c.trim()) : [];
    return [typeof value.rationale === 'string' ? value.rationale.trim() : '', steps,
      checks.length ? 'Checks:\n' + checks.map(c => '- ' + c.trim()).join('\n') : ''].filter(Boolean).join('\n\n');
  }
  return typeof value === 'string' && value.trim() &&
    !/^(?:none|missing|n\/a|not (?:yet|available)|tbd)(?:[.! ]|$)/i.test(value.trim()) ? value.trim() : '';
}

export function hasInlinePlan(text) {
  const match = /(?:^|[.\n]\s*)[\s#*>_-]*implementation plan[\s*>_-]*:/im.exec(text);
  if (!match) return false;
  const after = text.slice(match.index + match[0].length).split('\n').slice(0, 3).join('\n');
  // Also accept the benchmark's "1 establish ... 2 Build ..." legacy format.
  return /^[\s*>_-]*(?:[1-9][.)]?|[-*])\s+\S/.test(after) && !!normalizePlan(after);
}
