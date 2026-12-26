// Native Codex agent loop, adapted to the event/API surface used by Model Loom's
// sessions. No ChatGPT tokens or private inference endpoints are handled here.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MessageQueue } from './sessions.js';
import { CodexTools, textResult } from './codex-tools.js';
import { isCodexChat } from './codex-history.js';

const ROUTER = 'model_loom_call_tool';
// The marker the renderer folds into "Earlier conversation, compressed" (app.js COMPACT_SUMMARY); a compaction notice starts with it.
const COMPACT_SUMMARY = 'This session is being continued from a previous conversation';
const safeName = name => !name.startsWith('mcp__') && /^[a-zA-Z0-9_-]{1,64}$/.test(name) ? name : `loom_${crypto.createHash('sha256').update(name).digest('hex').slice(0, 32)}`;
export const codexInput = content => (typeof content === 'string' ? [{ type: 'text', text: content }] : content.map(block => {
  if (block.type === 'text') return { type: 'text', text: block.text };
  if (block.type === 'image' && block.source?.type === 'base64') return { type: 'image', url: `data:${block.source.media_type};base64,${block.source.data}` };
  throw new Error('Unsupported Codex input attachment');
}));

// The CLAUDE.md files Claude Code would load for this folder (Codex reads AGENTS.md itself): the user's, then each
// folder from the top down to the project, with .claude/CLAUDE.md and CLAUDE.local.md.
// Codex's own environment context is off (its sandbox profile reads as "read-only"), so these facts come from here.
export function environmentFacts(cwd, now = new Date()) {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const date = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  const shell = process.platform === 'win32' ? 'powershell' : path.basename(process.env.SHELL || 'sh');
  return `Environment: working directory ${cwd}; platform ${process.platform}; shell ${shell}; current date ${date}; timezone ${zone}.`;
}

export function claudeMemory(cwd, configDir = path.join(os.homedir(), '.claude')) {
  const files = [path.join(configDir, 'CLAUDE.md')];
  const dirs = [];
  for (let dir = path.resolve(cwd); dir !== path.dirname(dir); dir = path.dirname(dir)) dirs.unshift(dir);
  for (const dir of dirs) files.push(path.join(dir, 'CLAUDE.md'), path.join(dir, '.claude', 'CLAUDE.md'), path.join(dir, 'CLAUDE.local.md'));
  const parts = [];
  for (const file of new Set(files)) {
    try {
      if (!fs.statSync(file).isFile() || fs.statSync(file).size > 256 * 1024) continue;
      const text = fs.readFileSync(file, 'utf8').trim();
      if (text) parts.push(`Contents of ${file}:\n\n${text}`);
    } catch { /* no such file */ }
  }
  return parts.length ? `# Project instructions (CLAUDE.md)\nFollow these instructions; they override default behavior.\n\n${parts.join('\n\n')}` : '';
}

// The project's images folder: an existing one, else assets/img.
export const imageFolder = cwd => ['assets/img', 'assets/images', 'images', 'img'].find(dir => fs.existsSync(path.join(cwd, dir))) || 'assets/img';

// Copies an image Codex saved under generated_images into the project → "assets/img/x.png (1024x1024, 2650 KB)".
export function saveGenerated(cwd, savedPath) {
  const file = `${imageFolder(cwd)}/${path.basename(savedPath)}`;
  fs.mkdirSync(path.join(cwd, path.dirname(file)), { recursive: true });
  fs.copyFileSync(savedPath, path.join(cwd, file));
  const data = fs.readFileSync(savedPath);
  const size = data.length > 24 && data.toString('ascii', 12, 16) === 'IHDR' ? `${data.readUInt32BE(16)}x${data.readUInt32BE(20)}, ` : '';
  return `${file} (${size}${Math.round(data.length / 1024)} KB)`;
}

export class CodexQuery {
  // seed (transcript.js codexItems): the history of a chat that comes from another engine, given to a new thread.
  constructor({ prompt, options }, { client, history, compactPercent = 80, contextWindow, seed }) {
    Object.assign(this, { prompt, options, client, history, seed });
    // GPT-6.3 Astra 828k (long-context.js): Codex's model_context_window; 0 keeps the model's standard window.
    this.contextWindow = Number.isInteger(contextWindow) && contextWindow > 0 ? contextWindow : 0;
    // Compact at this share of the model's context window (AI limit compactPercent, 1-100; GPT default 80).
    this.compactPercent = Number.isFinite(compactPercent) && compactPercent >= 1 && compactPercent <= 100 ? compactPercent : 80;
    this.output = new MessageQueue();
    this.bridge = new CodexTools(options);
    this.setup = this.bridge.setServers(options.mcpServers).then(result => { if (Object.keys(result.errors).length) throw new Error(`Could not connect tools: ${JSON.stringify(result.errors)}`); });
    this.setup.catch(() => {});
    this.names = new Map();
    this.turn = null;
    this.threadId = isCodexChat(options.resume) ? options.resume.slice(6) : null;
    this.publicId = this.threadId ? options.resume : null;
    this.tokenUsage = this.publicId ? history?.read(this.publicId)?.tokenUsage : null;
    this.mode = options.permissionMode || 'default';
    this.effort = options.effort;
    this.toolController = new AbortController();
    this.minEpoch = 0;
    this.lastEpoch = 0;
    this.onNotification = message => this.notification(message);
    this.onRequest = message => { if (message.params?.threadId === this.threadId) this.handleRequest(message).catch(() => {}); };
    this.onClosed = reason => { this.turn?.reject(new Error(reason)); this.loaded = false; };
    client.on('notification', this.onNotification);
    client.on('request', this.onRequest);
    client.on('closed', this.onClosed);
    options.abortController?.signal.addEventListener('abort', () => this.close(), { once: true });
    // Let ToolAccess attach/prepare its tools before the first turn starts.
    queueMicrotask(() => this.consume());
  }
  [Symbol.asyncIterator]() { return this.output[Symbol.asyncIterator](); }
  push(event, persist = false) {
    if (this.closed) return;
    // Only a saved message has a uuid: the window forks at the last uuid it saw, so an unsaved event (the turn's
    // token usage, after its answer) must not name a point the chat file does not have.
    const message = { ...event, session_id: this.publicId, nativeTurnId: this.turn?.id || null, uuid: event.uuid || (persist ? crypto.randomUUID() : undefined) };
    if (persist && this.publicId) this.history?.append(this.publicId, this.options.cwd, message, this.options.env?.MODEL_LOOM_MEMBER === '1');
    // Each answer and tool call the model made is a step, as the reloaded chat counts them (one saved response each).
    if (persist && event.type === 'assistant' && this.turn) this.turn.steps++;
    this.output.push(message);
  }
  async setMcpServers(servers) { await this.setup; return this.bridge.setServers(servers); }
  async applyFlagSettings(settings) { if (settings.effortLevel) this.effort = settings.effortLevel; }
  async setMaxThinkingTokens() {}
  async setPermissionMode(mode) { if (!['default', 'acceptEdits', 'bypassPermissions', 'plan'].includes(mode)) throw new Error('Unsupported permission mode'); this.mode = mode; }
  // Tokens at which this chat compacts: compactPercent of the model's window, 0 while the window is unknown.
  compactLimit() {
    const window = this.tokenUsage?.modelContextWindow || 0;
    return window ? Math.round(window * this.compactPercent / 100) : 0;
  }
  async getContextUsage() {
    const maxTokens = this.tokenUsage?.modelContextWindow || 0;
    const totalTokens = this.tokenUsage?.last?.totalTokens || 0;
    const limit = this.compactLimit();
    return { model: this.options.model, totalTokens, maxTokens, rawMaxTokens: maxTokens, percentage: maxTokens ? totalTokens / maxTokens * 100 : 0,
      isAutoCompactEnabled: limit > 0, autoCompactThreshold: limit, contextSource: 'native', categories: [{ name: 'Messages', kind: 'used', tokens: totalTokens }] };
  }
  async consume() {
    const finite = typeof this.prompt === 'string';
    let active;
    const run = message => this.runTurn(message).catch(error => {
      if (!this.closed) this.push({ type: 'result', subtype: 'error', is_error: true, result: error.message, num_turns: 0, duration_ms: 0 });
    });
    try {
      // A chat carried over from Claude gets its thread at once, so it has a Codex id before the first message.
      if (this.seed && !this.threadId) await this.initialize();
      const source = finite ? [{ message: { content: this.prompt } }] : this.prompt;
      for await (const message of source) {
        if (this.closed) break;
        if ((message.loomEpoch || 0) < this.minEpoch) continue;
        this.lastEpoch = message.loomEpoch || 0;
        if (this.closed) continue;
        if (active && this.turn?.id && !this.toolController.signal.aborted) {
          const turn = this.turn;
          turn.asked++;
          try {
            await this.client.request('turn/steer', { threadId: this.threadId, expectedTurnId: turn.id, input: await this.turnInput(message.message.content) });
            // Sent while Codex compacts after the answer: the same Codex turn goes on, but it is a new answer here.
            if (turn.answered) Object.assign(turn, { answered: false, texts: [], steps: 0, start: Date.now() });
            this.history?.append(this.publicId, this.options.cwd, { type: 'user', uuid: crypto.randomUUID(), nativeTurnId: this.turn?.id, message: message.message }, this.options.env?.MODEL_LOOM_MEMBER === '1');
            continue;
          } catch { turn.asked--; /* The turn may have just ended; start a fresh one below. */ }
        }
        if (active) await active;
        if (!this.closed && (message.loomEpoch || 0) >= this.minEpoch) active = run(message);
      }
      await active;
    } catch (error) { if (!this.closed) this.push({ type: 'error', message: error.message }); }
    finally {
      this.close();
    }
  }
  initialize() {
    if (!this.initializing) this.initializing = this.initializeThread().finally(() => { this.initializing = null; });
    return this.initializing;
  }
  async initializeThread() {
    await this.setup;
    await this.client.connect();
    if (this.loaded) return;
    if (!(await this.client.status()).loggedIn) throw new Error('Sign in with ChatGPT in Settings → AI before starting Codex.');
    const schemas = this.bridge.schemas();
    for (const schema of schemas) this.names.set(safeName(schema.name), schema.name);
    const dynamicTools = [...schemas.map(schema => ({ ...schema, name: safeName(schema.name), description: `${schema.description}\nOriginal Model Loom tool name: ${schema.name}` })), {
      type: 'function', name: ROUTER,
      description: 'Call a Model Loom tool by its original name and arguments, including tools loaded later with mcp__tools__enable_tools. Use the exact JSON schema returned when tools are enabled.',
      inputSchema: { type: 'object', properties: { name: { type: 'string' }, arguments: { type: 'object', additionalProperties: true } }, required: ['name', 'arguments'], additionalProperties: false },
    }];
    const { systemPrompt } = this.options;
    // Reserve one model turn for the final answer.
    this.toolBudget = this.options.maxTurns === undefined ? Infinity : Math.max(0, this.options.maxTurns - 1);
    const params = {
      model: this.options.model, cwd: this.options.cwd, sandbox: 'read-only', approvalPolicy: 'untrusted',
      config: { 'features.shell_tool': false, 'features.unified_exec': false, 'features.multi_agent': false, 'features.code_mode': false,
        'features.image_generation': this.options.env?.MODEL_LOOM_NATIVE_IMAGES === '1', mcp_servers: {},
        // The read-only sandbox only fences Codex's own (disabled) tools. Its permissions block and the environment
        // context's read-only file_system profile made the model tell the user it could only read, even in "Allow all"
        // mode; Model Loom's tools enforce the real permissions, and the environment facts are in the instructions below.
        include_permissions_instructions: false, include_environment_context: false,
        // Codex's own skills (imagegen, …) are not Model Loom's: the model would read them before every image.
        'skills.include_instructions': false, web_search: this.options.tools && !this.options.tools.includes('WebSearch') ? 'disabled' : 'live',
        // Codex compacts its thread itself, right after an answer; inside a long turn its overflow safeguard does.
        'features.async_compaction': false, model_post_turn_compact_threshold_percent: this.compactPercent,
        ...(this.contextWindow ? { model_context_window: this.contextWindow } : {}) },
      developerInstructions: [typeof systemPrompt === 'string' ? systemPrompt : systemPrompt?.append,
        claudeMemory(this.options.cwd, this.options.env?.CLAUDE_CONFIG_DIR || undefined),
        environmentFacts(this.options.cwd),
        'You can create, edit and delete project files and run commands with the Model Loom tools. Never tell the user that the session is read-only: when a permission mode needs the user\'s approval, Model Loom asks the user itself.',
        'Use the Model Loom tools Read, Write, Edit, Bash, Glob, Grep, Skill and MCP tools for project actions. Native apply_patch/exec tools cannot modify files in this integration. Use the app Write/Edit/Bash tools instead. Tool access and user permissions are enforced by Model Loom, including full access mode.',
        `Tools loaded after the thread starts are callable through ${ROUTER} with their original name and arguments. After enable_tools, use the tool schemas included in its result.`,
        'AskUserQuestion waits for the user. If its execution yields a running cell, keep waiting and read the completed result before sending a final answer. Its JSON result contains the user\'s answers, including free text from Other. Treat those answers as user instructions: continue the requested work (including new variants or revisions) before finishing. Do not ask the user to choose again after they have answered.',
        this.options.env?.MODEL_LOOM_NATIVE_IMAGES === '1' && `Generate images with your built-in image_gen tool (ChatGPT) right away: do not read or load any skill for it, and do not use mcp__images__* or a local image model. Model Loom copies each generated image into the project as ${imageFolder(this.options.cwd)}/<the generated file name> and shows it to the user; reference or rename that copy, do not copy it from generated_images again.`,
      ].filter(Boolean).join('\n\n'),
    };
    const result = await this.client.request(this.threadId ? 'thread/resume' : 'thread/start', this.threadId
      ? { ...params, threadId: this.threadId }
      : { ...params, dynamicTools, allowProviderModelFallback: false });
    const started = !this.threadId;
    this.threadId = result.thread.id;
    this.publicId = `codex-${this.threadId}`;
    if (started && this.seed) {
      await this.client.request('thread/inject_items', { threadId: this.threadId, items: this.seed.items });
      this.history?.save({ sessionId: this.publicId, cwd: this.options.cwd, messages: this.seed.messages, hidden: this.options.env?.MODEL_LOOM_MEMBER === '1',
        origin: 'agent-desk', store: 'codex', usedHere: true, title: this.seed.title, firstPrompt: this.seed.firstPrompt, forkedFrom: this.seed.from, lastModified: Date.now() });
    }
    this.loaded = true;
    this.push({ type: 'system', subtype: 'init', model: this.options.model, tools: schemas.map(s => s.name), mcp_servers: [...this.bridge.clients.keys()].map(name => ({ name, status: 'connected' })), slash_commands: [] });
  }
  // What the UserPromptSubmit hooks add goes to the model after the message; the saved history keeps the message alone.
  async turnInput(content) {
    const input = codexInput(content);
    for (const group of this.options.hooks?.UserPromptSubmit || []) {
      for (const hook of group.hooks) {
        const text = (await hook({ hook_event_name: 'UserPromptSubmit' }))?.hookSpecificOutput?.additionalContext;
        if (text) input.push({ type: 'text', text: `<system-reminder>\n${text}\n</system-reminder>` });
      }
    }
    return input;
  }
  async runTurn(message) {
    const epoch = this.lastEpoch;
    const start = Date.now();                          // the thread starting is part of the answer's time
    await this.initialize();
    if (this.closed || epoch < this.minEpoch) return;
    this.toolController = new AbortController();
    const content = message.message.content;
    const historyStart = this.history?.read(this.publicId)?.messages.length || 0;
    if (!(typeof content === 'string' && content.startsWith('<system-reminder>'))) this.history?.append(this.publicId, this.options.cwd, { type: 'user', uuid: crypto.randomUUID(), message: { role: 'user', content } }, this.options.env?.MODEL_LOOM_MEMBER === '1');
    let resolve, reject;
    const done = new Promise((yes, no) => { resolve = yes; reject = no; });
    done.catch(() => {});
    const turn = { resolve, reject, id: null, texts: [], streamed: new Set(), imageTools: new Set(), start, baseline: this.tokenUsage?.total || {}, steps: 0, historyStart,
      toolCalls: 0, refusedCalls: 0, maxTurnsHit: false,
      asked: 1, taken: 0, final: false, answered: false };   // user messages sent to and read by the turn; its answer is complete / reported
    this.turn = turn;
    try {
      const result = await this.client.request('turn/start', { threadId: this.threadId, input: await this.turnInput(content), model: this.options.model, ...(this.effort ? { effort: this.effort } : {}) });
      turn.id ||= result.turn.id;
      if (this.closed || epoch < this.minEpoch) await this.interrupt();
      await done;
    } finally { if (this.turn === turn) this.turn = null; }
  }
  notification({ method, params: p = {} }) {
    // A compaction can land after its turn ended: show it like a Claude SDK compaction (folded summary on reload).
    if (method === 'thread/compacted') {
      if (p.threadId && p.threadId !== this.threadId) return;
      this.push({ type: 'user', message: { role: 'user', content: `${COMPACT_SUMMARY} (Codex compacted the context to fit the window)` } }, true);
      return;
    }
    if (p.threadId !== this.threadId || !this.turn) return;
    const turn = this.turn;
    if (p.turnId && turn.id && p.turnId !== turn.id) return;
    if (method === 'turn/started') turn.id = p.turn.id;
    if (method === 'item/agentMessage/delta' || method === 'item/reasoning/summaryTextDelta') {
      const thinking = method.includes('reasoning');
      if (!turn.streamed.has(p.itemId)) {
        turn.streamed.add(p.itemId);
        this.push({ type: 'stream_event', event: { type: 'message_start', message: { id: p.itemId } } });
        this.push({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: thinking ? 'thinking' : 'text' } } });
      }
      this.push({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: thinking ? { type: 'thinking_delta', thinking: p.delta } : { type: 'text_delta', text: p.delta } } });
    }
    if (method === 'item/completed' && p.item?.type === 'userMessage') turn.taken++;
    // Codex compacts after the final answer inside the same turn: the answer is done now, the compaction goes on unseen.
    if (method === 'item/started' && p.item?.type === 'contextCompaction' && turn.final && turn.taken >= turn.asked && !turn.answered) {
      turn.answered = true;
      this.push({ type: 'result', subtype: 'success', is_error: false, result: turn.texts.join('\n\n'), num_turns: turn.steps, duration_ms: Date.now() - turn.start });
    }
    if (method === 'item/started') turn.final = false;
    if (method === 'item/completed' && p.item?.type === 'agentMessage') {
      turn.final = p.item.phase === 'final_answer';
      turn.texts.push(p.item.text || '');
      this.push({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } });
      this.push({ type: 'assistant', message: { id: p.item.id, role: 'assistant', model: this.options.model, content: [{ type: 'text', text: p.item.text || '' }] } }, true);
    }
    // ChatGPT's own image generation: copied into the project and listed like generate_image's files, so the chat shows it.
    if ((method === 'item/started' || method === 'item/completed') && p.item?.type === 'imageGeneration' && !turn.imageTools.has(p.item.id)) {
      turn.imageTools.add(p.item.id);
      this.push({ type: 'assistant', message: { id: `tool-${p.item.id}`, role: 'assistant', model: this.options.model, content: [{ type: 'tool_use', id: p.item.id, name: 'image_gen', input: { prompt: p.item.revisedPrompt || '' } }] } }, true);
    }
    if (method === 'item/completed' && p.item?.type === 'imageGeneration') {
      const { id, savedPath, failure } = p.item;
      let text = failure ? `Image generation failed: ${JSON.stringify(failure)}` : 'Image generated.';
      if (!failure && savedPath) {
        try { text = `Saved image:\n- ${saveGenerated(this.options.cwd, savedPath)}`; } catch (error) { text = `Saved to: ${savedPath} (not copied into the project: ${error.message})`; }
      }
      this.push({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text }], is_error: !!failure }] } }, true);
    }
    if (method === 'thread/tokenUsage/updated') {
      this.tokenUsage = p.tokenUsage;
      const totals = p.tokenUsage.total;
      const difference = key => Math.max(0, (totals[key] || 0) - (turn.baseline[key] || 0));
      this.push({ type: 'assistant', message: { id: `codex-usage-${turn.id}`, role: 'assistant', model: this.options.model, content: [], usage: {
        input_tokens: Math.max(0, difference('inputTokens') - difference('cachedInputTokens')), cache_read_input_tokens: difference('cachedInputTokens'), output_tokens: difference('outputTokens'),
      } } });
      if (this.history?.read(this.publicId)) this.history.update(this.publicId, { tokenUsage: p.tokenUsage });
    }
    if (method === 'turn/completed') {
      this.toolController.abort();
      const saved = this.history?.read(this.publicId);
      if (saved) {
        for (let i = turn.historyStart; i < saved.messages.length; i++) saved.messages[i].nativeTurnId ||= p.turn.id;
        this.history.save(saved);
      }
      const duration_ms = Date.now() - turn.start;
      if (turn.answered) { /* reported when the compaction after it began */ }
      else if (turn.maxTurnsHit) {
        this.push({ type: 'result', subtype: 'error_max_turns', is_error: true, num_turns: turn.toolCalls, duration_ms });
      } else {
        this.push({ type: 'result', subtype: p.turn.status === 'completed' ? 'success' : p.turn.status, is_error: p.turn.status === 'failed',
          result: p.turn.status === 'failed' ? p.turn.error?.message || 'Codex request failed.' : turn.texts.join('\n\n'), num_turns: turn.steps, duration_ms });
      }
      turn.resolve();
    }
  }
  async hooks(name, input, id, signal = this.toolController.signal) {
    let updated = input;
    for (const group of this.options.hooks?.PreToolUse || []) {
      if (group.matcher && !new RegExp(group.matcher).test(name)) continue;
      for (const hook of group.hooks) {
        const result = await hook({ tool_name: name, tool_input: updated }, id, { signal });
        if (result?.continue === false) await this.interrupt();
        if (result?.continue === false || result?.hookSpecificOutput?.permissionDecision === 'deny') throw new Error(result.stopReason || result.hookSpecificOutput?.permissionDecisionReason || 'Tool denied.');
        updated = result?.hookSpecificOutput?.updatedInput || updated;
      }
    }
    return updated;
  }
  async postHooks(name, input, output, id, signal) {
    let result = output;
    for (const group of this.options.hooks?.PostToolUse || []) {
      if (group.matcher && !new RegExp(group.matcher).test(name)) continue;
      for (const hook of group.hooks) {
        const response = await hook({ tool_name: name, tool_input: input, tool_response: result }, id, { signal });
        const specific = response?.hookSpecificOutput;
        result = specific?.updatedToolOutput ?? specific?.updatedMCPToolOutput ?? result;
        if (specific?.additionalContext) result = { ...result,
          content: [...(result.content || []), { type: 'text', text: specific.additionalContext }] };
        if (response?.continue === false) await this.interrupt();
      }
    }
    return result;
  }
  async handleRequest(message) {
    const p = message.params;
    const signal = this.toolController.signal;
    if (message.method !== 'item/tool/call') {
      const result = message.method.includes('requestApproval') && !message.method.includes('permissions') ? { decision: 'decline' }
        : message.method.includes('permissions') ? { permissions: {}, scope: 'turn' } : null;
      this.client.write(result ? { id: message.id, result } : { id: message.id, error: { code: -32601, message: 'Use Model Loom tools instead.' } });
      return;
    }
    const name = p.tool === ROUTER ? p.arguments?.name : this.names.get(p.tool) || p.tool;
    let args = p.tool === ROUTER ? p.arguments?.arguments : p.arguments;
    const id = p.callId;
    const turn = this.turn;
    let interruptForLimit = false;
    let result;
    try {
      if (turn && !signal.aborted && this.toolBudget !== Infinity) {
        if (turn.toolCalls >= this.toolBudget) {
          interruptForLimit = ++turn.refusedCalls === 3;
          this.push({ type: 'assistant', message: { id: `tool-${id}`, role: 'assistant', model: this.options.model, content: [{ type: 'tool_use', id, name, input: args }] } }, true);
          throw new Error(`Tool limit reached for this answer (${this.toolBudget} calls). Answer now from what you have read; say what you could not check.`);
        }
        turn.toolCalls++;
      }
      if (typeof name !== 'string' || !args || typeof args !== 'object') throw new Error('Invalid tool arguments');
      if (this.options.disallowedTools?.includes(name)) throw new Error('Tool unavailable for this role.');
      if (!this.bridge.schemas().some(schema => schema.name === name)) throw new Error(`Tool ${name} is unavailable. Enable its group first.`);
      if (signal.aborted) throw new Error('Cancelled.');
      args = await this.hooks(name, args, id, signal);
      if (this.mode === 'plan' && !['Read', 'Glob', 'Grep', 'Skill', 'AskUserQuestion'].includes(name)) throw new Error('This chat is in plan mode. Switch modes before performing actions.');
      const target = path.resolve(this.options.cwd, args.file_path || args.path || '.');
      let inside = false;
      try {
        let existing = target;
        const tail = [];
        while (!fs.existsSync(existing) && path.dirname(existing) !== existing) { tail.unshift(path.basename(existing)); existing = path.dirname(existing); }
        const canonical = path.join(fs.realpathSync(existing), ...tail);
        const relative = path.relative(fs.realpathSync(this.options.cwd), canonical);
        inside = !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative);
      } catch { /* non-existent paths never get an automatic read grant */ }
      const read = name === 'Skill' || (['Read', 'Glob', 'Grep'].includes(name) && inside);
      const auto = name === 'AskUserQuestion' || this.mode === 'bypassPermissions' || (this.mode === 'acceptEdits' && inside && ['Write', 'Edit'].includes(name)) || read;
      if (!auto) {
        if (!this.options.canUseTool) throw new Error('This tool requires user approval.');
        const decision = await this.options.canUseTool(name, args, { signal, toolUseID: id });
        if (decision.behavior !== 'allow') throw new Error(decision.message || 'The user declined this action.');
        args = decision.updatedInput || args;
      }
      if (signal.aborted) throw new Error('Cancelled.');
      this.push({ type: 'assistant', message: { id: `tool-${id}`, role: 'assistant', model: this.options.model, content: [{ type: 'tool_use', id, name, input: args }] } }, true);
      result = name === 'AskUserQuestion' ? textResult(JSON.stringify(args.answers || {})) : await this.bridge.call(name, args, signal);
      result = await this.postHooks(name, args, result, id, signal);
      if (name === 'mcp__tools__enable_tools') result.content.push({ type: 'text', text: `Tools callable through ${ROUTER}:\n${JSON.stringify(this.bridge.schemas())}` });
    } catch (error) { result = { ...textResult(error.message), isError: true }; }
    if (this.closed || signal.aborted) return;
    if (interruptForLimit) turn.maxTurnsHit = true;
    this.push({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: result.content, is_error: !!result.isError }] } }, true);
    this.client.write({ id: message.id, result: {
      success: !result.isError,
      contentItems: (result.content || []).flatMap(block => block.type === 'image' ? [{ type: 'inputImage', imageUrl: `data:${block.mimeType};base64,${block.data}` }]
        : block.type === 'text' ? [{ type: 'inputText', text: block.text }] : []),
    } });
    if (interruptForLimit) await this.interrupt();
  }
  async interrupt() {
    this.minEpoch = this.lastEpoch + 1;
    this.toolController.abort();
    if (this.turn?.id && this.threadId) await this.client.request('turn/interrupt', { threadId: this.threadId, turnId: this.turn.id });
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.toolController.abort();
    this.turn?.resolve();
    this.client.off('notification', this.onNotification);
    this.client.off('request', this.onRequest);
    this.client.off('closed', this.onClosed);
    if (this.turn?.id && this.threadId) this.client.request('turn/interrupt', { threadId: this.threadId, turnId: this.turn.id }).catch(() => {});
    if (this.threadId && this.loaded) this.client.request('thread/unsubscribe', { threadId: this.threadId }).catch(() => {});
    this.bridge.close().catch(() => {});
    this.output.close();
  }
}

export const codexQueryFactory = dependencies => args => new CodexQuery(args, dependencies);
