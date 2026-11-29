import { looksSecret } from './history-evidence.js';
const EXACT_QUERY = /\bIP\b|CSS.{0,12}селектор|\bCSS selector\b|адрес|ідентифікатор|ендпоінт|версі|параметр|код.{0,12}помил|квантуван|точн|\b(?:url|endpoint|identifier|version|flag|argument|parameter|exact|model id|error code|quantization)\b/iu;
const CATEGORIES = {
  ip: /\bIP\b/iu,
  taskId: /ідентифікатор.{0,35}(?:завдан|задач)|\b(?:task|job|run)\s+id\b/iu,
  selector: /селектор|\b(?:css )?selector\b/iu,
  url: /адрес|ендпоінт|\b(?:url|endpoint|address)\b/iu,
  model: /модел|ідентифікатор|\b(?:model|identifier)\b/iu,
  error: /помил|\b(?:error|http status)\b/iu,
  flag: /параметр|\b(?:flag|argument|parameter)\b/iu,
  version: /версі|\bversion\b/iu,
  quantization: /квантуван|\bquantization\b/iu,
};
const category = (value) => {
  if (IPV4.test(value)) return 'ip';
  if (CSS_SELECTOR.test(value)) return 'selector';
  if (TASK_ID.test(value)) return 'taskId';
  if (value.startsWith('http')) return 'url';
  if (value.startsWith('--')) return 'flag';
  if (value.includes('/')) return 'model';
  if (QUANTIZATION.test(value)) return 'quantization';
  if (/^(?:HTTP |ERR_|E[A-Z]{3,})/.test(value)) return 'error';
  return 'version';
};

const IPV4 = /^(?:\d{1,3}\.){3}\d{1,3}$/u;
const CSS_SELECTOR = /^(?:[.#][a-zA-Z_][\w-]*)+(?:[ \t]+(?:[.#][a-zA-Z_][\w-]*)+)*$/u;
const TASK_ID = /^(?=[a-zA-Z0-9]{6,24}$)(?=.*[a-zA-Z])(?=.*\d)[a-zA-Z0-9]+$/u;
const TASK_CONTEXT = /фонов|завдан|задач|бейдж|\b(?:job|task|run|badge)\b/iu;
const QUANTIZATION = /^(?:UD-)?I?Q\d+(?:_[A-Z0-9]+)+$/u;
const VALUES = /https?:\/\/[^\s<>"'`|()\[\]{}]+|(?<![\w/])[a-zA-Z][a-zA-Z0-9_.-]*\/[a-zA-Z0-9_.-]+(?::[a-zA-Z0-9_.-]+)?|\bHTTP\s+[1-5]\d{2}\b|\b(?:ERR_[A-Z0-9_]+|E[A-Z]{3,}|(?:UD-)?I?Q\d+(?:_[A-Z0-9]+)+)\b|(?<![\w-])--[a-z][a-z0-9-]*(?:[= ](?:\d+(?:\.\d+)*|true|false)\b)?|(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?![\w]|\.\d)|(?<![\w.])v?\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?(?![\w]|\.\d)/gu;
const SENSITIVE_LINE = /(?:authorization\s*[:=]|bearer\s+\S|(?:api[_ -]?key|client[_ -]?secret|access[_ -]?token|password|private[_ -]?key)[\w"']*\s*[:=]\s*\S)/iu;
const SENSITIVE_VALUE = /(?:sk-[a-z0-9_-]+|gh[pousr]_[a-z0-9]+|github_pat_|xox[baprs]-|eyJ[a-z0-9_-]{10,}|(?:^|[\W_])(?:password|token|secret|api[_-]?key|auth)(?:$|[\W_]))/iu;

function accepted(value) {
  if (value === 'ERROR' || value.length > 160 || SENSITIVE_VALUE.test(value) || looksSecret(value)) return false;
  if (IPV4.test(value)) return value.split('.').every((part) => Number(part) <= 255);
  if (/^https?:/.test(value)) {
    try {
      const url = new URL(value);
      return !url.username && !url.password && !url.search && !url.hash && !/[%?&#]/.test(value);
    } catch {
      return false;
    }
  }
  if (value.includes('/')) {
    const name = value.split('/').at(-1);
    return /[a-z]/i.test(name) && /[-\d]|:/.test(name) && !/^v?\d+$/i.test(name) && !/\.(?:[cm]?[jt]sx?|jsonl?|md|log|txt|ya?ml)(?::\d+)?$/i.test(name);
  }
  return true;
}

const terms = (text) => new Set((text.toLowerCase().match(/[\p{L}\p{N}_]{4,}/gu) || []).map((word) => word.slice(0, 4)));
const matches = (left, right) => [...left].filter((term) => right.has(term)).length;

function indexDetails(chain) {
  const details = [];
  let topic = new Set();
  for (const [index, entry] of chain.entries()) {
    const body = entry.message?.content;
    const blocks = typeof body === 'string' ? [{ type: 'text', text: body }] : Array.isArray(body) ? body : [];
    if (!['user', 'assistant'].includes(entry.type) || entry.isMeta) continue;
    const visible = blocks.filter((block) => block.type === 'text').map((block) => block.text || '').join('\n');
    if (entry.type === 'user' && visible) topic = terms(visible.slice(0, 4000));
    const sources = [{ text: visible, kind: entry.type }];
    for (const block of blocks) {
      if (block.type === 'tool_result') {
        const text = typeof block.content === 'string' ? block.content
          : Array.isArray(block.content) ? block.content.filter((part) => part.type === 'text').map((part) => part.text).join('\n') : '';
        sources.push({ text, kind: 'tool output' });
      }
      if (block.type === 'tool_use' && typeof block.input?.command === 'string') {
        sources.push({ text: block.input.command, kind: 'command' });
      }
    }
    for (const { text, kind } of sources) {
      for (const line of text.split('\n')) {
        if (line.length > 8000 || SENSITIVE_LINE.test(line)) continue;
        const quoted = [...line.matchAll(/`([^`]{1,160})`/gu)].map((match) => match[1]);
        const selectors = quoted.map((value) => value.split('{', 1)[0].trim()).filter((value) => CSS_SELECTOR.test(value));
        const values = [...new Set([
          ...[...line.matchAll(VALUES)].map(([value]) => value.replace(/[.,)\];]+$/g, '')),
          ...selectors,
          ...quoted.filter((value) => TASK_CONTEXT.test(line) && TASK_ID.test(value)),
        ].filter(accepted))].slice(0, 8);
        if (values.length) details.push({ values, nearby: terms(line), topic, kind, index });
      }
    }
  }
  return details;
}

export function recallExactDetails(chain, queries, { force = false, budget = 1400 } = {}) {
  const topics = queries.filter((query) => force || EXACT_QUERY.test(query));
  if (!topics.length) return '';
  const details = indexDetails(chain);
  const selected = new Map();
  let used = 0;
  for (const query of topics) {
    const topic = terms(query);
    const requested = Object.keys(CATEGORIES).filter((kind) => CATEGORIES[kind].test(query));
    const categories = requested.filter((kind) => !(kind === 'url' && requested.includes('ip'))
      && !(kind === 'model' && requested.includes('taskId') && !/модел|\bmodel\b/iu.test(query)));
    let matchedModel;
    for (const kind of categories.length ? categories : [null]) {
      const candidates = new Map();
      for (const row of details) {
        const local = matches(topic, row.nearby);
        const related = matches(topic, row.topic);
        if (local + related < 2) continue;
        const relevance = local * 3 + related + (row.kind === 'user' ? 3 : 0) - (row.kind === 'command' ? 3 : 0);
        for (const value of row.values) {
          if (kind && category(value) !== kind) continue;
          const leaf = value.split('/').at(-1);
          const modelContext = kind === 'quantization' && matchedModel ? matches(terms(matchedModel), row.nearby) : 0;
          const score = relevance + matches(topic, terms(value)) * 5 + (topic.has(leaf.toLowerCase().slice(0, 4)) ? 6 : 0)
            + modelContext * 4;
          const previous = candidates.get(value);
          if (!previous || previous.score < score) candidates.set(value, { ...row, value, score });
        }
      }
      const ranked = [...candidates.values()].sort((a, b) => b.score - a.score || a.index - b.index);
      if (kind === 'model') matchedModel = ranked[0]?.value;
      const preferred = kind === 'quantization'
        ? ranked.filter(({ value, score }) => !ranked.some((other) => other.value === `UD-${value}` && other.score >= score))
        : ranked;
      for (const candidate of preferred.slice(0, kind ? 2 : 3)) {
        const { value, index, kind: source } = candidate;
        if (selected.has(value)) continue;
        const text = `[${source}, history #${index + 1}] ${value}`;
        const bytes = Buffer.byteLength(text, 'utf8') + (selected.size ? 1 : 0);
        if (used + bytes > budget) continue;
        selected.set(value, { index, text });
        used += bytes;
      }
    }
  }
  return [...selected.values()].sort((a, b) => a.index - b.index).map(({ text }) => text).join('\n');
}

