// What a member is told right after a failed tool call (the PostToolUseFailure hook in multi.js).
//
// An Edit whose old text is not in the file: a coder, after its older steps had been left out of the request
// (trim-history.js), edited from memory 8 times, each with text the file never had, and decided that "the lead
// rewrote the files". The hint shows the file's current lines where the text was meant to be, so the next Edit is
// made from them, and says that no one else changes the file.
//
// Commands that keep failing with small variations (Chrome launched four times while guessing its flags): the second
// failure of the same kind of command asks for the cause first.
import fs from 'node:fs';

const SHOWN = 14;          // lines of the file shown around the best match
const SAME_COMMAND = 2;    // failures of one kind of command before the hint

const words = (text) => (text.match(/[A-Za-z_$][\w$]{2,}|\d+(?:\.\d+)?/g) || []);

// The 1-based line of `file` that shares the most words with the old text's first lines, or 0.
export function bestLine(fileText, oldText) {
  const wanted = new Set(words(String(oldText).split('\n').filter((line) => line.trim()).slice(0, 3).join(' ')));
  if (!wanted.size) return 0;
  const lines = fileText.split('\n');
  let best = 0, score = 0;
  lines.forEach((line, i) => {
    const found = new Set(words(line).filter((word) => wanted.has(word))).size;
    if (found > score) { score = found; best = i + 1; }
  });
  // One shared word is enough: remembered text is often wholly wrong except for a name ("body" in a rewritten palette).
  return score ? best : 0;
}

export function editMissHint(input = {}) {
  const file = input.file_path;
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return ''; }
  const line = bestLine(text, input.old_string || '');
  const lines = text.split('\n');
  const head = 'The text you meant to replace is not in the file as you remember it. No one else edits this file while you work: your memory of it is out of date (older steps are left out of what you are sent).';
  if (!line) return `${head} Read the part you want to change before the next Edit; the file has ${lines.length} lines.`;
  const from = Math.max(1, line - 3);
  const to = Math.min(lines.length, from + SHOWN - 1);
  const shown = lines.slice(from - 1, to).map((row, i) => `${String(from + i).padStart(5)}\t${row}`).join('\n');
  return `${head} Its current lines ${from}-${to}, where your text seems to belong:\n${shown}\nMake the next Edit from these lines (old_string copied from them), or Read more of the file first.`;
}

// The kind of a shell command: its program and first argument, without paths and quotes.
export function commandKind(command) {
  // The first part that does the work, after set -o pipefail; cd …; export …
  const segments = String(command).split(/&&|\|\||;|\n/).map((part) => part.trim()).filter(Boolean);
  const first = segments.find((part) => !/^(?:set|cd|export|source|\.)\s/.test(part)) || segments[0] || '';
  // Quoted words keep their spaces ("/Applications/Google Chrome.app/…/Google Chrome").
  const parts = [...first.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => (m[1] ?? m[2] ?? m[3]).split('/').pop())
    .filter((part) => part && !/^-/.test(part) && !/=/.test(part));
  return parts.slice(0, 2).join(' ');
}

export function failureHints() {
  const failures = new Map();
  return {
    // → additionalContext for the failed call, or ''.
    check({ tool_name: name, tool_input: input = {}, error = '' }) {
      if (['Edit', 'MultiEdit'].includes(name) && /not found|did not match|no match/i.test(String(error))) return editMissHint(input);
      if (name !== 'Bash' || !input.command) return '';
      const kind = commandKind(input.command);
      const count = (failures.get(kind) || 0) + 1;
      failures.set(kind, count);
      if (count < SAME_COMMAND) return '';
      return `"${kind}" has now failed ${count} times. Do not try another variation: find the cause first (read the whole error, run it with --help, check the path, port or process it needs), then change what the error points to. If a ready tool does this job (mcp__page__page_check for opening a page, screenshots and console errors), use it instead.`;
    },
    // A success of that kind of command clears its count.
    passed({ tool_name: name, tool_input: input = {} }) {
      if (name === 'Bash' && input.command) failures.delete(commandKind(input.command));
    },
  };
}
