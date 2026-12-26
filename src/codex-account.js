// Local, managed Codex OAuth. Tokens stay in Codex's native credential store;
// only account/model metadata crosses the IPC bridge. Never use the default ~/.codex.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { LONG_CONTEXT } from './long-context.js';

// GPT-6.3 Astra twice: the standard 258k window and the 828k one (settings.js LONG_CONTEXT); window and priceAbove
// let the model list explain both.
export function withLongContext(models) {
  const out = [];
  for (const model of models) {
    if (model.value !== LONG_CONTEXT.model) { out.push(model); continue; }
    out.push({ ...model, name: `${model.name} 258k`, window: 258_400, priceAbove: LONG_CONTEXT.priceAbove });
    out.push({ ...model, value: LONG_CONTEXT.value, name: `${model.name} 828k`, isDefault: false, window: 828_400, priceAbove: LONG_CONTEXT.priceAbove, long: true });
  }
  return out;
}

export function codexExecutable(platform = process.platform, arch = process.arch) {
  const triples = {
    'darwin-arm64': 'aarch64-apple-darwin', 'darwin-x64': 'x86_64-apple-darwin',
    'win32-x64': 'x86_64-pc-windows-msvc', 'win32-arm64': 'aarch64-pc-windows-msvc',
  };
  const triple = triples[`${platform}-${arch}`];
  if (!triple) throw new Error('Codex account sign-in is supported on macOS and Windows.');
  const pkg = createRequire(import.meta.url).resolve(`@openai/codex-${platform}-${arch}/package.json`);
  return path.join(path.dirname(pkg), 'vendor', triple, 'bin', platform === 'win32' ? 'codex.exe' : 'codex')
    .replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2');
}

export function codexAccountEnv(home, source = process.env) {
  const env = { ...source };
  // An inherited API key, token or alternative Codex home must never change this login.
  for (const key of Object.keys(env)) if (/^(?:OPENAI_|CODEX_)/i.test(key)) delete env[key];
  env.CODEX_HOME = home;
  return env;
}

export function officialAuthUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.port
    || !['auth.openai.com', 'chatgpt.com', 'auth0.openai.com'].includes(url.hostname)) {
    throw new Error('Codex returned an unexpected sign-in address.');
  }
  return url.href;
}

const PUBLIC_ERRORS = {
  start: 'Could not start the bundled Codex. Reinstall Model Loom and try again.',
  stopped: 'Codex stopped. Please try again.',
  timeout: 'Codex did not respond. Please try again.',
  request: 'Codex could not complete the account request. Check system credential store access and try again.',
  login: 'ChatGPT sign-in failed or was cancelled. Please try again.',
};

export class CodexAccount extends EventEmitter {
  constructor({ home, executable = codexExecutable, spawnProcess = spawn, openExternal, requestTimeout = 30_000, runtime = false, idleTimeout = 0 }) {
    super();
    Object.assign(this, { home, executable, spawnProcess, openExternal, requestTimeout, runtime, idleTimeout });
    this.pending = new Map();
    this.nextId = 0;
    this.child = null;
    this.ready = null;
    this.loginId = null;
    this.loginBusy = false;
    this.loginTimer = null;
    this.operation = null;
    this.idleTimer = null;
  }

  // With idleTimeout the process ends after that long without a request; the next connect() starts it again.
  touch() {
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
    if (!this.idleTimeout || !this.child) return;
    this.idleTimer = setTimeout(() => {
      if (this.pending.size || this.loginId || this.loginBusy || this.operation) this.touch();
      else this.close();
    }, this.idleTimeout);
    this.idleTimer.unref?.();
  }

  async connect() {
    if (this.ready) return this.ready;
    this.ready = this.start().catch(error => { this.close(); throw error; });
    return this.ready;
  }

  async start() {
    fs.mkdirSync(this.home, { recursive: true, mode: 0o700 });
    // Refuse a legacy/plaintext credential cache instead of silently reusing it.
    if (fs.existsSync(path.join(this.home, 'auth.json'))) {
      throw new Error('A plaintext Codex credential file exists in Model Loom’s Codex folder. Remove it before signing in securely.');
    }
    const executable = typeof this.executable === 'function' ? this.executable() : this.executable;
    this.child = this.spawnProcess(executable, [
      '-c', 'cli_auth_credentials_store="keyring"',
      '-c', 'forced_login_method="chatgpt"',
      '-c', 'chatgpt_base_url="https://chatgpt.com"',
      '-c', 'model_provider="openai"',
      'app-server', '--listen', 'stdio://',
    ], { cwd: this.home, env: codexAccountEnv(this.home), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const child = this.child;
    let buffer = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      if (this.child !== child) return;
      buffer += chunk;
      // A finished image comes inline as base64 in one line: a 2048 px PNG is several MB.
      if (buffer.length > 64 * 1024 * 1024) return this.close();
      let end;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        try { this.receive(JSON.parse(line)); } catch { /* ignore non-protocol output, never log it */ }
      }
    });
    // Drain without logging: login URLs, tokens and backend error payloads are private.
    child.stderr.resume();
    child.stdin.on('error', () => { if (this.child === child) this.close(); });
    child.once('error', () => { if (this.child === child) this.close(PUBLIC_ERRORS.start); });
    child.once('exit', () => { if (this.child === child) this.close(); });
    await this.request('initialize', { clientInfo: { name: 'model_loom', title: 'Model Loom', version: '0.1.5' }, ...(this.runtime ? { capabilities: { experimentalApi: true } } : {}) });
    this.write({ method: 'initialized' });
    const { config } = await this.request('config/read', { includeLayers: false });
    if (config?.cli_auth_credentials_store !== 'keyring' || config?.forced_login_method !== 'chatgpt'
      || config?.chatgpt_base_url !== 'https://chatgpt.com') {
      throw new Error('Codex secure sign-in settings could not be enforced. Sign-in is disabled.');
    }
  }

  write(message) {
    if (!this.child || this.child.stdin.destroyed) throw new Error(PUBLIC_ERRORS.stopped);
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  request(method, params = {}) {
    this.touch();
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(PUBLIC_ERRORS.timeout));
        this.close();
      }, this.requestTimeout);
      this.pending.set(id, { resolve, reject, timer });
      try { this.write({ id, method, params }); }
      catch (error) { clearTimeout(timer); this.pending.delete(id); reject(error); }
    });
  }

  receive(message) {
    if (message.method && message.id !== undefined) {
      if (this.runtime && this.listenerCount('request')) { this.emit('request', message); return; }
      // This process only handles accounts. Refuse server-initiated tools/approvals.
      this.write({ id: message.id, error: { code: -32601, message: 'Unsupported request' } });
      return;
    }
    if (message.id !== undefined) {
      const call = this.pending.get(message.id);
      if (!call) return;
      clearTimeout(call.timer);
      this.pending.delete(message.id);
      if (message.error) call.reject(new Error(this.runtime ? String(message.error.message || PUBLIC_ERRORS.request).replace(/Bearer\s+\S+|sk-[\w-]+/gi, '[redacted]') : PUBLIC_ERRORS.request));
      else call.resolve(message.result);
      return;
    }
    if (this.runtime) this.emit('notification', message);
    if (message.method === 'account/rateLimits/updated') this.emit('limits', message.params);
    if (message.method === 'account/login/completed' && message.params?.loginId === this.loginId && this.loginId) {
      const success = message.params.success === true;
      this.endLogin();
      this.status().then(status => this.emit('changed', { ...status, ...(success ? {} : { error: PUBLIC_ERRORS.login }) }))
        .catch(() => this.emit('changed', { loggedIn: false, error: PUBLIC_ERRORS.login }));
    } else if (message.method === 'account/updated' && !this.loginId && !this.loginBusy) {
      this.status().then(status => this.emit('changed', status)).catch(() => {});
    }
  }

  async status() {
    await this.connect();
    const { account } = await this.request('account/read', { refreshToken: false });
    // Deliberately construct a whitelist: never pass through a backend response.
    return {
      available: true, loggedIn: account?.type === 'chatgpt',
      email: account?.type === 'chatgpt' ? account.email || '' : '',
      plan: account?.type === 'chatgpt' ? account.planType || '' : '',
      pending: account?.type !== 'chatgpt' && (this.loginBusy || !!this.loginId),
      storage: 'keyring',
    };
  }

  async models() {
    if (!(await this.status()).loggedIn) throw new Error('Sign in with ChatGPT before adding Codex models.');
    const models = new Map();
    const cursors = new Set();
    let cursor;
    do {
      const page = await this.request('model/list', { limit: 100, includeHidden: false, ...(cursor ? { cursor } : {}) });
      if (!Array.isArray(page?.data)) throw new Error('Could not get the model list from Codex.');
      for (const model of page.data) {
        const value = model.model || model.id;
        if (model.hidden || typeof value !== 'string' || !value.trim()) continue;
        models.set(value, {
          value, name: typeof model.displayName === 'string' ? model.displayName : value,
          description: typeof model.description === 'string' ? model.description : '',
          isDefault: model.isDefault === true,
        });
      }
      cursor = page.nextCursor;
      if (cursor && (typeof cursor !== 'string' || cursors.has(cursor) || cursors.size >= 100)) {
        throw new Error('Could not get the model list from Codex.');
      }
      if (cursor) cursors.add(cursor);
    } while (cursor);
    if (!(await this.status()).loggedIn) throw new Error('Sign in with ChatGPT before adding Codex models.');
    return withLongContext([...models.values()]);
  }

  async login() {
    if (this.operation || this.loginBusy || this.loginId) throw new Error('A Codex account operation is already in progress.');
    this.loginBusy = true;
    try {
      const status = await this.status();
      if (status.loggedIn) return { ok: true, status: { ...status, pending: false } };
      const result = await this.request('account/login/start', { type: 'chatgpt' });
      if (result.type !== 'chatgpt' || !result.loginId) throw new Error(PUBLIC_ERRORS.login);
      this.loginId = result.loginId;
      await this.openExternal(officialAuthUrl(result.authUrl));
      // Don't keep a callback listener alive indefinitely if the browser was abandoned.
      if (this.loginId) this.loginTimer = setTimeout(() => this.cancel().then(() => this.emit('changed', { loggedIn: false, pending: false, error: PUBLIC_ERRORS.login })).catch(() => this.close()), 10 * 60_000);
      return { ok: true, pending: true };
    } catch (error) {
      if (this.loginId) await this.cancel().catch(() => this.close());
      throw error;
    } finally {
      this.loginBusy = false;
    }
  }

  endLogin() {
    this.loginId = null;
    clearTimeout(this.loginTimer);
    this.loginTimer = null;
  }

  async cancel() {
    const loginId = this.loginId;
    this.endLogin();
    if (loginId) await this.request('account/login/cancel', { loginId });
    return { ok: true };
  }

  async logout() {
    if (this.operation || this.loginBusy) throw new Error('A Codex account operation is already in progress.');
    this.operation = 'logout';
    try {
      await this.connect();
      await this.cancel();
      await this.request('account/logout');
      const status = await this.status();
      if (status.loggedIn) throw new Error('Codex is still signed in.');
      this.emit('changed', status);
      return { ok: true, status };
    } finally { this.operation = null; }
  }

  close(reason = PUBLIC_ERRORS.stopped) {
    const child = this.child;
    const wasPending = !!this.loginId;
    this.child = null;
    this.ready = null;
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
    this.endLogin();
    for (const call of this.pending.values()) { clearTimeout(call.timer); call.reject(new Error(reason)); }
    this.pending.clear();
    child?.kill();
    if (child) this.emit('closed', reason);
    if (wasPending) this.emit('changed', { loggedIn: false, pending: false, error: reason });
  }
}
