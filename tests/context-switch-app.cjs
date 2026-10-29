// Real Electron → IPC → SDK fork → shared compressor, with a deterministic local summarizer.
const { app } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { pathToFileURL } = require('node:url');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-switch-app-'));
const cwd = path.join(profile, 'project');
const config = path.join(profile, 'config');
fs.mkdirSync(cwd);
process.env.CLAUDE_CONFIG_DIR = config;
app.setPath('userData', profile);
app.setName('Model Loom Context Switch Test');
let window;
const loaded = new Promise(resolve => app.once('browser-window-created', (_event, win) => {
  window = win; win.hide(); win.webContents.once('did-finish-load', resolve);
}));
let phase = 'startup';
const watchdog = setTimeout(() => { console.error('Timed out during ' + phase); app.exit(1); }, 45000);
const prompts = [];
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', data => body += data);
  req.on('end', () => {
    if (req.method !== 'POST' || !req.url.includes('/messages')) { res.writeHead(404); res.end('{}'); return; }
    const input = JSON.parse(body);
    prompts.push(input.messages?.[0]?.content || '');
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ id: 'msg_test', type: 'message', role: 'assistant', model: 'test', content: [{ type: 'text', text: 'Summary: preserve CRITICAL_MIDDLE.' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
  });
});
(async () => {
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const providers = [200000, 16000].map((window, i) => ({ id: `ai${i}`, name: `AI ${i}`, model: 'test', format: 'anthropic', baseUrl, apiKey: 'test', limits: { contextWindow: window } }));
    providers.push({ id: 'gpt', name: 'Signed-out GPT', model: 'gpt-6.1-sol', format: 'codex', limits: { contextWindow: 16000 } });
    fs.writeFileSync(path.join(profile, 'settings.json'), JSON.stringify({ providers, activeProvider: 'ai0', isolateConfig: false, claudeDefaults: false, warmCache: false }));
    const { writeClaudeChat, codexItems } = await import('../src/transcript.js');
    const { activeChain, readChat } = await import('../src/compress.js');
    const original = writeClaudeChat(config, { cwd, messages: [
      { type: 'user', message: { content: 'A'.repeat(30000) + 'CRITICAL_MIDDLE' + 'B'.repeat(30000) } },
      { type: 'assistant', message: { content: 'Earlier answer' } },
      { type: 'user', message: { content: 'LATEST_REQUEST' } },
      { type: 'assistant', message: { content: 'LATEST_ANSWER' } },
    ] });
    const originalBytes = fs.readFileSync(original.file, 'utf8');
    await import(pathToFileURL(path.resolve('src/main.js')).href);
    await loaded;
    const created = await window.webContents.executeJavaScript(`window.desk.createSession(${JSON.stringify({ cwd, resume: original.sessionId, store: config, provider: 'ai0' })})`);
    const switched = await window.webContents.executeJavaScript(`window.desk.switchProvider(${JSON.stringify(created.id)},'ai1')`);
    assert.equal(switched.ok, true, JSON.stringify(switched));
    assert.equal(switched.provider, 'ai1');
    assert.equal(prompts.length, 0, 'opening and switching must not call a model');
    assert.equal(switched.sdkSessionId, original.sessionId, 'history identity stays unchanged while viewing');
    assert.equal(await window.webContents.executeJavaScript("window.desk.warmServer(" + JSON.stringify(cwd) + ",'ai1')"), 'off');
    assert.equal(prompts.length, 0, 'warm-up is disabled');
    phase = 'explicit compact';
    const compacted = await window.webContents.executeJavaScript(`window.desk.send(${JSON.stringify(created.id)},'/compact',[])`);
    assert.equal(compacted.ok, true, JSON.stringify(compacted));
    assert.ok(prompts.some(prompt => prompt.includes('CRITICAL_MIDDLE')));
    const files = fs.readdirSync(path.dirname(original.file)).filter(file => file.endsWith('.jsonl') && file !== path.basename(original.file));
    assert.equal(files.length, 1);
    const transferred = JSON.stringify(codexItems(activeChain(readChat(path.join(path.dirname(original.file), files[0])))));
    assert.match(transferred, /Summary: preserve CRITICAL_MIDDLE/);
    assert.match(transferred, /LATEST_REQUEST/);
    assert.match(transferred, /LATEST_ANSWER/);
    assert.equal(fs.readFileSync(original.file, 'utf8'), originalBytes, 'original unchanged before successful init');
    phase = 'signed-out switch';
    const beforeSwitch = prompts.length;
    const switchedGpt = await window.webContents.executeJavaScript(`window.desk.switchProvider(${JSON.stringify(created.id)},'gpt')`);
    assert.equal(switchedGpt.ok, true, 'viewing with GPT selected needs no login');
    assert.equal(prompts.length, beforeSwitch);
    await window.webContents.executeJavaScript(`window.desk.closeSession(${JSON.stringify(created.id)})`);
    const { CodexHistory } = await import('../src/codex-history.js');
    const history = new CodexHistory(path.join(profile, 'codex-chats'));
    const codexId = 'codex-11111111-1111-4111-8111-111111111111';
    history.save({ sessionId: codexId, cwd, messages: readChat(original.file).filter(e => e.message) });
    phase = 'GPT source';
    const fromGpt = await window.webContents.executeJavaScript(`window.desk.createSession(${JSON.stringify({ cwd, resume: codexId, store: 'codex', provider: 'ai1' })})`);
    assert.equal(fromGpt.sdkSessionId, codexId, 'cross-engine viewing must not convert history');
    assert.equal(prompts.length, beforeSwitch);
    await window.webContents.executeJavaScript(`window.desk.closeSession(${JSON.stringify(fromGpt.id)})`);
    console.log(JSON.stringify({ ok: true, viewingNeverCallsModel: true, gptSourceDeferred: true, realIpc: true, sdkFork: true, sharedCompression: true, fullTextRead: true, tailPreserved: true, compactCommand: true }));
    clearTimeout(watchdog); server.close(); app.quit();
  } catch (error) { console.error(error.stack); server.close(); app.exit(1); }
})();
app.on('quit', () => fs.rmSync(profile, { recursive: true, force: true }));
