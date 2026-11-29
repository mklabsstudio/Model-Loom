const MAX_EVIDENCE_BYTES = 2800;   // inside history-recall.js's shared 6000-byte budget, so the saving stays the same
const MAX_LINE = 420;
const TOP_BLOCKS = 2;              // the best-matching outputs for one question
const EARLIEST_SHARE = 0.5;        // ...and the earliest output that scores at least this share of the best (a baseline)
const LINES_PER_BLOCK = 2;
const MAX_LABEL = 90;
const STOP_WORDS = new Set('what which when where how exact value said tell please the this that from were does with about яку який яке які чому коли було була були точну точний точне скажи саме'.split(' '));
const SENSITIVE = /authorization|\bbearer\b|(?:api[_ -]?key|access[_ -]?token|password|client[_ -]?secret|private[_ -]?key|credentials?)|sk-[a-z0-9_-]+|gh[pousr]_[a-z0-9]+|eyJ[a-z0-9_-]{10,}|https?:\/\/[^\s]*[?@]/iu;
// A long token without path separators that mixes letters and digits and is not made of short words
// (claude-agent-sdk-darwin-arm64, a UUID) reads as a key or token.
export const looksSecret = (text) => text.split(/[\s/\\:'"`()\[\]{},;|]+/u).some((token) => token.length >= 32
  && /\d/.test(token) && /[a-z]/i.test(token) && !token.split(/[-_.]/).every((part) => part.length <= 16));


// A measured value: a number with a unit (MB, ms, %, px, fps…). Units are written alike in every language.
const MEASURE = /\d(?:[.,]\d+)?\s?(?:[kmgt]i?b|[кмгт]б|ms|мс|µs|ns|сек|sec|s\b|с\b|%|px|fps|к\/с|tok)/iu;

function terms(text) {
  return new Set((text.toLowerCase().replace(/(?<=\p{L})['’ʼ`](?=\p{L})/gu, '').match(/[\p{L}\p{N}_]{3,}/gu) || [])
    .filter((word) => !STOP_WORDS.has(word))
    .map((word) => word.includes('_') ? word : word.slice(0, 5)));
}

// The part of a command that produced output lines: the segment sharing most words with them, and placed in the
// command about where the lines are in the output (a compound command prints its parts in order).
function commandLabel(command, lines, position = 0) {
  if (typeof command !== 'string' || !command.trim()) return '';
  const words = terms(lines.join(' '));
  const segments = command.split(/;|&&|\|\||\n/u).map((part) => part.trim()).filter(Boolean);
  let best = segments[0] || '';
  let most = -1;
  const expected = position * Math.max(segments.length - 1, 0);
  for (const [i, segment] of segments.entries()) {
    const shared = [...terms(segment)].filter((word) => words.has(word)).length;
    const score = shared + 2 * (1 - Math.abs(i - expected) / segments.length);
    if (score > most) { most = score; best = segment; }
  }
  const label = best.replace(/\s+/g, ' ');
  if (SENSITIVE.test(label) || looksSecret(label)) return '';
  return label.length > MAX_LABEL ? `${label.slice(0, MAX_LABEL)}…` : label;
}

function indexEvidence(chain) {
  const candidates = new Map();
  const commands = new Map();   // tool_use id → its command
  let request = new Set();
  for (const [index, entry] of chain.entries()) {
    if (!['user', 'assistant'].includes(entry.type) || entry.isMeta || entry.isCompactSummary) continue;
    const body = entry.message?.content;
    const blocks = typeof body === 'string' ? [{ type: 'text', text: body }] : Array.isArray(body) ? body : [];
    for (const block of blocks) {
      if (block.type === 'tool_use' && block.id) commands.set(block.id, block.input?.command ?? block.input?.query ?? block.input?.file_path ?? block.name);
    }
    const visible = blocks.filter((block) => block.type === 'text').map((block) => block.text || '').join('\n');
    if (entry.type === 'user' && visible.trim()) request = terms(visible.slice(0, 3200));

    // Assistant prose is already indexed by the regular search. This pass adds other sources, one block per output.
    const inputs = entry.type === 'user' && visible ? [{ source: 'user', text: visible, block: `${index}:u` }] : [];
    for (const [number, block] of blocks.entries()) {
      if (block.type !== 'tool_result') continue;
      const text = typeof block.content === 'string' ? block.content
        : Array.isArray(block.content) ? block.content.filter((part) => part.type === 'text').map((part) => part.text).join('\n') : '';
      inputs.push({ source: 'tool output', text, block: `${index}:${number}`, command: commands.get(block.tool_use_id) });
    }
    for (const { source, text, block, command } of inputs) {
      const all = text.split('\n');
      for (const [number, line] of all.entries()) {
        const excerpt = line.trim();
        if (excerpt.length < 12 || excerpt.length > MAX_LINE || SENSITIVE.test(excerpt) || looksSecret(excerpt)
          || (source === 'user' && excerpt.endsWith('?'))) continue;
        const words = terms(excerpt);
        if (words.size >= 2) candidates.set(excerpt, { excerpt, words, request, source, index, block, command, position: number / Math.max(all.length - 1, 1) });
      }
    }
  }
  return candidates;
}

// Pick supporting evidence for each topic using words in the line and its original user request.
export function recallEvidence(chain, queries, { exclude = '' } = {}) {
  const topics = queries.map(terms).filter((topic) => topic.size >= 2);
  if (!topics.length) return '';
  const candidates = indexEvidence(chain);
  const frequency = new Map();
  for (const { words } of candidates.values()) {
    for (const word of words) frequency.set(word, (frequency.get(word) || 0) + 1);
  }

  const selected = new Map();   // excerpt → row
  for (const topic of topics) {
    const byBlock = new Map();
    for (const row of candidates.values()) {
      if (selected.has(row.excerpt) || exclude.includes(row.excerpt)) continue;
      const local = [...topic].filter((word) => row.words.has(word));
      const context = [...topic].filter((word) => row.request.has(word) && !row.words.has(word)).length;
      const measured = MEASURE.test(row.excerpt);
      // Two shared words; or one, for a measured value whose own request was about the same subject.
      if (local.length < 2 && !(local.length === 1 && measured && context >= 1)) continue;
      const relevance = local.reduce((score, word) => score + Math.log1p(candidates.size / frequency.get(word)), 0);
      const score = relevance + Math.min(context, 3) * 1.5 + (measured ? 2 : 0) + row.index / chain.length;
      if (!byBlock.has(row.block)) byBlock.set(row.block, []);
      byBlock.get(row.block).push({ ...row, score });
    }
    // Rows of one output go together. The best outputs, and the earliest close one: a question about a value
    // measured several times often means the first measurement, and its step number tells the model which is which.
    const blocks = [...byBlock.values()].map((rows) => rows.sort((a, b) => b.score - a.score))
      .sort((a, b) => b[0].score - a[0].score || b[0].index - a[0].index);
    const chosen = blocks.slice(0, TOP_BLOCKS);
    const floor = (blocks[0]?.[0].score || 0) * EARLIEST_SHARE;
    const earliest = blocks.filter((rows) => rows[0].score >= floor).sort((a, b) => a[0].index - b[0].index)[0];
    if (earliest && !chosen.includes(earliest)) chosen.push(earliest);
    for (const rows of chosen) for (const row of rows.slice(0, LINES_PER_BLOCK)) selected.set(row.excerpt, row);
  }

  // One header per output (its step and the command that made it), then its lines; oldest first, within the budget.
  const groups = new Map();
  for (const row of [...selected.values()].sort((a, b) => a.index - b.index)) {
    if (!groups.has(row.block)) groups.set(row.block, []);
    groups.get(row.block).push(row);
  }
  const parts = [];
  let remaining = MAX_EVIDENCE_BYTES;
  for (const rows of groups.values()) {
    const { source, index, command } = rows[0];
    const position = rows.reduce((sum, row) => sum + row.position, 0) / rows.length;
    const label = source === 'tool output' ? commandLabel(command, rows.map((row) => row.excerpt), position) : '';
    const header = `[${source}, history #${index + 1}${label ? ` · ${label}` : ''}]`;
    const lines = [header];
    for (const row of rows) {
      const next = [...lines, row.excerpt].join('\n');
      if (Buffer.byteLength(next, 'utf8') + 1 <= remaining) lines.push(row.excerpt);
    }
    if (lines.length === 1) continue;
    const text = lines.join('\n');
    parts.push(text);
    remaining -= Buffer.byteLength(text, 'utf8') + 1;
  }
  return parts.join('\n');
}
