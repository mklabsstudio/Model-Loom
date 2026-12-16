import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export const TOOL_OUTPUT_CHARS = 6000;

const READ_TOOLS = /^(?:Read|Grep|Glob|Bash)$|^mcp__.+__(?:read_file|list_directory|run_command|job_status)$/;
const EDIT_TOOLS = /^(?:Write|Edit)$|^mcp__.+__write_file$/;
const READ_WARNING_CHARS = 24000;
export const READ_STOP_CHARS = 120000;
export const THINKING_STOP_CHARS = 64000;
// About four characters a token: a lower Max thinking setting stops a model that ignores its budget sooner.
const CHARS_PER_TOKEN = 4;
// One automatic compaction per user turn is normal; a second one means the turn refills the window faster
// than compaction can empty it, and each further round costs a full-window summary.
const COMPACTIONS_PER_TURN = 1;
const CODEX_COMPACTION = /^This session is being continued from a previous conversation \(Codex compacted/;

// The SDK reports a compaction as a compact_boundary system message; Codex as its summary notice (codex-query.js).
function isAutoCompaction(message) {
  if (message.type === 'system' && message.subtype === 'compact_boundary') return message.compact_metadata?.trigger !== 'manual';
  return message.type === 'user' && CODEX_COMPACTION.test(message.message?.content || '');
}

// Count readable output only, never image/base64 data or thinking signatures.
// Native Read returns {file:{content}}, while MCP and Codex return content blocks.
function readableChars(value) {
  if (typeof value === 'string') return value.length;
  if (Array.isArray(value)) return value.reduce((sum, item) => sum + readableChars(item), 0);
  if (!value || typeof value !== 'object' || value.type === 'image') return 0;
  return ['text', 'content', 'file', 'stdout', 'stderr', 'output']
    .reduce((sum, key) => sum + readableChars(value[key]), 0);
}

export class SessionGrowthGuard {
  constructor({ onStop = () => {}, maxThinking, limits } = {}) {
    this.onStop = onStop;
    this.maxThinking = maxThinking;
    this.configure(limits);
    this.reset();
  }
  // Settings → General → Context safeguard: on/off and the two pause limits, in characters.
  configure({ enabled = true, readStopChars, thinkingStopChars } = {}) {
    this.enabled = enabled !== false;
    this.readStopChars = readStopChars > 0 ? readStopChars : READ_STOP_CHARS;
    this.thinkingLimit = thinkingStopChars > 0 ? thinkingStopChars : THINKING_STOP_CHARS;
    this.setMaxThinking(this.maxThinking);
    if (!this.enabled) {
      this.stopped = '';
      this.stopKind = '';
    }
  }
  setMaxThinking(tokens) {
    this.maxThinking = tokens;
    this.thinkingStopChars = tokens > 0 ? Math.min(this.thinkingLimit, tokens * CHARS_PER_TOKEN) : this.thinkingLimit;
  }
  // No pauses or warnings: the user turned the safeguard off in Settings or chose to continue this chat unchanged.
  get off() {
    return this.unlimited || !this.enabled;
  }
  reset() {
    this.readChars = 0;
    this.thinkingChars = 0;
    this.compactions = 0;
    this.thinkingNoticed = false;
    this.warned = false;
    this.stopped = '';
    this.stopKind = '';
  }
  stop(reason, kind = 'reads') {
    if (this.stopped) return false;
    this.stopKind = kind;
    this.stopped = `Context safeguard: ${reason} Paused for user confirmation.`;
    this.onStop(this.stopped);
    return true;
  }
  // The user chose to continue without changes: no pause for reads, compactions or reasoning in this chat. reset()
  // keeps it, like thinkingUnlimited.
  setUnlimited() {
    this.unlimited = true;
    this.thinkingUnlimited = true;
    this.stopped = '';
    this.stopKind = '';
  }
  beforeTool(input) {
    if (this.off) return {};
    if (!this.stopped && READ_TOOLS.test(input.tool_name) && this.readChars > this.readStopChars) {
      this.stop(`More than ${this.readStopChars.toLocaleString('en')} characters of tool output accumulated without a successful file edit.`);
    }
    return this.stopped ? { continue: false, stopReason: this.stopped } : {};
  }
  recordTool(input) {
    if (this.stopped) return '';
    const failed = input.tool_response?.isError || input.tool_response?.success === false || input.tool_response?.error;
    if (EDIT_TOOLS.test(input.tool_name) && !failed) {
      this.readChars = 0;
      this.warned = false;
    }
    if (!READ_TOOLS.test(input.tool_name) || this.off) return '';
    this.readChars += readableChars(input.tool_response);
    const warnAt = Math.min(READ_WARNING_CHARS, Math.round(this.readStopChars / 2));
    if (this.readChars <= warnAt || this.warned) return '';
    this.warned = true;
    return `Context safeguard: tool output exceeded ${warnAt.toLocaleString('en')} characters without a file edit. Reuse the material already read; use targeted symbol searches or small ranges for remaining gaps. If investigation itself is the task, summarize findings so far before further exploration.`;
  }
  observe(message) {
    if (this.stopped || this.off) return false;
    if (isAutoCompaction(message) && ++this.compactions > COMPACTIONS_PER_TURN) {
      return this.stop('The context was compacted automatically more than once in one turn.', 'compaction');
    }
    if (message.type !== 'stream_event') return false;
    const event = message.event;
    if (event?.type === 'message_start') this.thinkingChars = 0;
    if (event?.type !== 'content_block_delta' || event.delta?.type !== 'thinking_delta') return false;
    this.thinkingChars += event.delta.thinking?.length || 0;
    // Long reasoning does not pause the turn: the session asks once while the model keeps working.
    if (this.thinkingUnlimited || this.thinkingNoticed || this.thinkingChars <= this.thinkingStopChars) return false;
    this.thinkingNoticed = true;
    this.stopKind = 'reasoning';
    return true;
  }
}

export const CONTEXT_DISCIPLINE = '# Keep working context small\n'
  + 'For simple tasks, act without a separate plan. For complex tasks, use 3–5 short steps and detail only the current step; do not repeat the plan in progress reports.\n'
  + 'Search for symbols before reading. Read only the relevant range (usually 80–150 lines); widen it when the task requires it. Reuse results already in this conversation.\n'
  + 'Keep build/test output to the summary and failures; save full logs to a file, preserve the command exit status, and inspect targeted ranges when needed. Do not repeatedly print full logs or poll a completed job.\n'
  + 'Transfer existing source files with a file transfer or sync command instead of generating the same code again in a remote write_file call. Inspect available transfer capabilities first. If none exists, send only the changed ranges or a patch; avoid duplicating whole files.\n'
  + 'Use Edit for focused changes. Do not re-read a file just written unless verification needs it. When a tool returns a saved-output path, search or read a small range of that file rather than loading the whole output.\n'
  + 'Write every file or folder path in an answer in full absolute form (/Users/name/project/dist/App.app), never shortened with ~/, "…" or a folder name alone; give it as a link with the same path as text and target: [/abs/path](</abs/path>). The chat opens it on click; a shortened path opens the wrong place.\n'
  + 'These are defaults for efficient work: honor explicit requests for full detail and read all context necessary for correctness.';

const OUTPUT_TOOLS = /^(?:Bash|Read|Grep|Glob)$|^mcp__.+__(?:read_file|run_command|job_status|list_directory)$/;

// Only observational text results are shortened. Instructions, structured payloads and media
// retain their protocol semantics. The full text stays available until the OS clears its temp files.
export function compactToolResult(name, result, directory = os.tmpdir()) {
  if (!OUTPUT_TOOLS.test(name) || result?.structuredContent !== undefined
      || !Array.isArray(result?.content) || !result.content.length
      || result.content.some(block => block.type !== 'text' || typeof block.text !== 'string')) return result;
  const full = result.content.map(block => block.text).join('\n\n');
  if (full.length <= TOOL_OUTPUT_CHARS) return result;
  const file = path.join(directory, `model-loom-tool-output-${randomUUID()}.txt`);
  try {
    fs.writeFileSync(file, full, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  } catch {
    return result; // Never discard output when the complete result could not be saved.
  }
  return { ...result, content: [{ type: 'text', text:
    `Output saved in full to ${JSON.stringify(file)} (${full.length} characters). Read targeted ranges or search this file.\n\n`
    + full.slice(0, 2000) + '\n\n… middle saved to file …\n\n' + full.slice(-3000),
  }] };
}

export function compactToolOutputHook(input) {
  const result = compactToolResult(input.tool_name, input.tool_response);
  return result === input.tool_response ? {} : {
    hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: result },
  };
}
