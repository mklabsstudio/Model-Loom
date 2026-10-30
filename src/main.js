import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { app, BrowserWindow, clipboard, ClipboardItem, dialog, globalShortcut, ipcMain, Menu, nativeImage, protocol, safeStorage, session as electronSession, shell, Tray } from 'electron';
import { forkSession, getSessionInfo, getSessionMessages, listSessions, query, renameSession, tagSession } from '@anthropic-ai/claude-agent-sdk';
import { agentBaseUrl, setTemplateDir } from './relay.js';
import { chatModelProblem, mediaKind, modelListing, openaiBaseUrl } from './openai.js';
import { pacedBaseUrl, requestsToday, setPaceStore } from './pace.js';
import { copyLegacyData, migrateLegacyKeys } from './migrate.js';
import { AgentSession, claudeBinaryName } from './sessions.js';
import { CodexAccount, codexAccountEnv } from './codex-account.js';
import { CodexHistory, isCodexChat } from './codex-history.js';
import { codexQueryFactory } from './codex-query.js';
import { skillCatalog } from './codex-tools.js';
import { CodexUsage } from './codex-usage.js';
import { activeChain, compressFile, readChat } from './compress.js';
import { codexItems, historyTokens, writeClaudeChat } from './transcript.js';
import { fitChat } from './context-compression.js';
import { deferredSession } from './deferred-session.js';
import {
  addCodexModels, buildEnv, chatProviderId, firstChatProvider, knownProvider, reorder, limitEnv, limitsPrompt, loadSettings, multiById, parseEnvText, providerById, pruneMultis, saveSettings, upsertMulti, upsertProvider, withProvider,
} from './settings.js';
import { CUSTOM_TEMPLATE, MultiTeam, ROLES, ruleFits } from './multi.js';
import { ImageTool } from './images.js';
import { MediaTool } from './media.js';
import {
  alwaysSkillsPrompt, createSkill, ensurePlugin, importFromCline, listSkills, openSkillsFolder, readSkill, removeSkill, saveSkill, setSkillEnabled,
} from './skills.js';
import { describeFile, folderForBranch, gitChanges, gitDiff, gitInfo, listFolder, readPreview, resolveInside, searchCode } from './workspace.js';
import { PanelBrowser } from './browser.js';
import { ComputerUseHost, COMPUTER_TOOLS } from './computer-use.js';
import { ComputerUseCursor } from './computer-cursor.js';
import { requestComputerPermission } from './computer-permissions.js';
import { ComputerUseNotice } from './computer-notice.js';
import { computerTexts } from './computer-texts.js';
import { configuredMcpServers, listPlugins, outsideBrowserTools, pluginMcpServers, skillMeta } from './plugins.js';
import { roleTools, ToolAccess } from './tool-profile.js';
import { disabledExternalPlugins, externalName, runtimePlugins } from './runtime-plugin.js';
import { claudeSkillFolder, createClaudeSkill, isClaudeSkill, listClaudeSkills, setClaudeSkillEnabled } from './claude-skills.js';
import {
  createRule, importClineRules, listRules, openRulesFolder, readRule, removeRule, rulesPrompt, rulesText, saveRule, setRuleEnabled,
} from './rules.js';
import { closeAllTerminals, closeTerminal, openTerminal, resizeTerminal, writeTerminal } from './terminal.js';
import { execFile, execFileSync, spawn } from 'node:child_process';
import os from 'node:os';
import { appMenuTemplate } from './app-menu.js';
import { ContextWindows, runtimeTokenLimits } from './context.js';

const here = path.dirname(fileURLToPath(import.meta.url));
// The renderer's 46px header includes a 1px bottom border. Leave that row below the native caption buttons.
const windowsTitleBarHeight = 45;
const contextWindows = new ContextWindows();
// The first start under the name Model Loom takes over the data of Agent Desk, its earlier name (migrate.js).
try { copyLegacyData(app); } catch (error) { console.error('Model Loom: could not copy the Agent Desk data:', error); }
let migration = null;
const sessions = new Map();
let settings;
let window;
let browser;
let computer;
const computerShortcut = process.platform === 'win32' ? 'Control+Alt+Escape' : 'Command+Shift+Escape';
const computerStopLabel = process.platform === 'win32' ? 'Ctrl+Alt+Esc' : '⌘⇧Esc';
function getComputer() {
  const grantsFile = path.join(app.getPath('userData'), 'computer-grants.json');
  return computer ||= new ComputerUseHost({
    cursor: new ComputerUseCursor(),
    notice: new ComputerUseNotice({ text: () => {
      const text = computerTexts(settings?.language);
      return { message: text.notice, stop: `${text.stop}: ${computerStopLabel}`, language: text.language };
    } }),
    saved: {
      load: () => fs.existsSync(grantsFile) ? JSON.parse(fs.readFileSync(grantsFile, 'utf8')) : {},
      save: data => fs.writeFileSync(grantsFile, JSON.stringify(data), { mode: 0o600 }),
    },
    binary: app.isPackaged ? path.join(process.resourcesPath, 'computer-use', process.platform === 'win32' ? 'computer-use.exe' : 'computer-use')
      : path.join(here, '..', 'build', 'computer-use', `${process.platform}-${process.arch}`, process.platform === 'win32' ? 'computer-use.exe' : 'computer-use'),
    approve: async (target, signal) => {
      if (signal.aborted) return 'deny';
      showWindow();
      return requestComputerPermission({ parent: window, target, signal, language: settings?.language, stopLabel: computerStopLabel });
    },
  });
}
function stopComputerUse() {
  const owners = new Set([...(computer?.sessions || [])].filter(session => session.targets.size || session.pending).map(session => session.ownerId));
  computer?.stop();
  for (const id of owners) sessions.get(id)?.interrupt().catch(() => {});
}
let codexAccount;
let codexRuntime;
let codexHistory;
const codexUsage = new CodexUsage({ client: () => getCodexAccount(), changed: () => usageChanged(),
  attemptFile: () => path.join(app.getPath('userData'), 'codex-reset-attempt.json') });
const getCodexHistory = () => codexHistory ||= new CodexHistory(path.join(app.getPath('userData'), 'codex-chats'));
const getCodexRuntime = () => {
  if (!codexRuntime) {
    codexRuntime = new CodexAccount({ home: path.join(app.getPath('userData'), 'codex'), runtime: true });
    codexRuntime.setMaxListeners(0); // Every open chat owns removable, thread-scoped listeners.
    codexRuntime.on('limits', params => codexUsage.update(params));
    codexRuntime.on('changed', status => codexUsage.accountChanged(status));
  }
  return codexRuntime;
};

const send = (channel, payload) => {
  if (window && !window.isDestroyed()) window.webContents.send(channel, payload);
};

function createWindow() {
  window = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 760,
    minHeight: 520,
    title: 'Model Loom',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'hidden',
    ...(process.platform === 'darwin' ? { trafficLightPosition: { x: 16, y: 16 } } : {}),
    ...(process.platform === 'win32' ? { titleBarOverlay: { color: '#262624', symbolColor: '#f0eee6', height: windowsTitleBarHeight } } : {}),
    backgroundColor: '#1f1e1d',
    webPreferences: {
      preload: path.join(here, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  window.loadFile(path.join(here, 'renderer', 'index.html'));
  // Windows: no File / Edit / View / Window bar; copy, paste and undo keep working in the page without it.
  if (process.platform === 'win32') window.removeMenu();
  // Closing the window keeps Model Loom in the tray, with its chats running; Quit (tray menu, ⌘Q) ends it.
  window.on('close', (event) => {
    if (quitting) return;
    event.preventDefault();
    window.hide();
  });
  // Links from the chat open in the side panel's browser; ⌘-click (a background tab) opens the system browser.
  // Never in a window of the app's own.
  window.webContents.setWindowOpenHandler(({ url, disposition }) => {
    if (!/^https?:/.test(url)) return { action: 'deny' };
    if (disposition === 'background-tab') shell.openExternal(url);
    else {
      send('browser:event', { type: 'open' });
      browser.navigate(url);
    }
    return { action: 'deny' };
  });
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  browser = new PanelBrowser(window, (event) => send('browser:event', event));
}

ipcMain.handle('app:menu', (event, options = {}) => {
  if (!window || event.sender !== window.webContents) return;
  const bounds = window.getContentBounds();
  const coordinate = (value, max) => Math.max(0, Math.min(max, Math.round(Number(value) || 0)));
  const menu = Menu.buildFromTemplate(appMenuTemplate({
    language: settings?.language,
    sidebarOpen: options.sidebarOpen === true,
    canGoBack: options.canGoBack === true,
    canGoForward: options.canGoForward === true,
    onAction: (action) => action === 'quit' ? app.quit() : send('app:action', action),
  }));
  return new Promise((resolve) => menu.popup({ window,
    x: coordinate(options.x, bounds.width), y: coordinate(options.y, bounds.height), callback: () => resolve(true),
  }));
});

ipcMain.handle('window:chrome', (event, colors = {}) => {
  if (process.platform !== 'win32' || !window || event.sender !== window.webContents) return;
  if (!/^#[\da-f]{6}$/i.test(colors.color) || !/^#[\da-f]{6}$/i.test(colors.symbolColor)) return;
  window.setTitleBarOverlay({ color: colors.color, symbolColor: colors.symbolColor, height: windowsTitleBarHeight });
});

const expandHome = (value) => value.replace(/^~(?=\/|$)/, app.getPath('home'));

// Model Loom's own Claude Code config folder. The user's ~/.claude brings every plugin, skill and
// extra tool they use elsewhere into each session's prompt (about twice the tokens); a local model
// reads all of it before the first word. Only the user-level MCP servers (Agent Bridge) come along.
const appConfigDir = () => path.join(app.getPath('userData'), 'claude-config');

function ensureAppConfig() {
  const dir = appConfigDir();
  const config = path.join(dir, '.claude.json');
  if (!fs.existsSync(config)) {
    fs.mkdirSync(dir, { recursive: true });
    let mcpServers = {};
    try {
      mcpServers = JSON.parse(fs.readFileSync(path.join(app.getPath('home'), '.claude.json'), 'utf8')).mcpServers || {};
    } catch { /* no user config: no servers */ }
    fs.writeFileSync(config, JSON.stringify({ hasCompletedOnboarding: true, mcpServers }, null, 2), { mode: 0o600 });
    copyAgentDeskChats(dir);
  }
  return dir;
}

// Chats started from Model Loom before it had its own folder ("entrypoint":"sdk-ts" in ~/.claude) are
// copied over so they stay in the list; the originals are left where they are.
function copyAgentDeskChats(dir) {
  const from = path.join(app.getPath('home'), '.claude', 'projects');
  if (!fs.existsSync(from)) return;
  for (const project of fs.readdirSync(from)) {
    const source = path.join(from, project);
    if (!fs.statSync(source).isDirectory()) continue;
    for (const file of fs.readdirSync(source).filter((f) => f.endsWith('.jsonl'))) {
      const head = fs.readFileSync(path.join(source, file), 'utf8').slice(0, 20000);
      if (!head.includes('"entrypoint":"sdk-ts"')) continue;
      fs.mkdirSync(path.join(dir, 'projects', project), { recursive: true });
      fs.copyFileSync(path.join(source, file), path.join(dir, 'projects', project, file));
    }
  }
}

// The environment sessions run with: the user's CLAUDE_CONFIG_DIR wins, else Model Loom's own folder.
// `provider` picks the AI (its address, key and model); without one, the active AI.
function agentEnv(provider) {
  const env = buildEnv(withProvider(settings, chatProviderId(settings, provider)));
  if (env.CLAUDE_CONFIG_DIR) env.CLAUDE_CONFIG_DIR = expandHome(env.CLAUDE_CONFIG_DIR);
  else if (settings.isolateConfig) env.CLAUDE_CONFIG_DIR = ensureAppConfig();
  return env;
}

// Default standalone profile; Multi AI members receive their own role-specific profiles.
const LEAN_TOOLS = roleTools(null, { lead: true });

// Session files live under CLAUDE_CONFIG_DIR (default ~/.claude); listing has to look where the
// sessions this app starts will write.
// `store` names the config a saved chat lives in: undefined = the one new sessions use, '' = the
// user's default ~/.claude (chats from Claude Desktop and Claude Code), else a folder.
function withConfigDir(work, store) {
  const before = process.env.CLAUDE_CONFIG_DIR;
  const configDir = store === undefined ? agentEnv().CLAUDE_CONFIG_DIR : store;
  if (configDir) process.env.CLAUDE_CONFIG_DIR = configDir;
  else delete process.env.CLAUDE_CONFIG_DIR;
  return work().finally(() => {
    if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = before;
  });
}

// Recent folders (newest use first) and the date each folder was first added; the chat list orders its
// folder sections by that date. Folders known from before the date was kept get dates in their
// current order, oldest last.
function rememberFolder(folder) {
  const recent = [folder, ...(settings.recentFolders || []).filter((f) => f !== folder)].slice(0, 30);
  const added = { ...(settings.folderAdded || {}) };
  const now = Date.now();
  recent.forEach((f, i) => { if (!added[f]) added[f] = f === folder ? now : now - (i + 1) * 1000; });
  settings = saveSettings({ ...settings, lastFolder: folder, recentFolders: recent, folderAdded: added });
}

ipcMain.handle('settings:get', () => ({ settings }));

ipcMain.handle('settings:save', (_event, next) => {
  const { invalid } = parseEnvText(next.envText);
  if (invalid.length) return { ok: false, error: `Environment variables: line ${invalid.join(', ')} is not KEY=VALUE.` };
  try {
    // Folders are chosen on the new-chat screen, not in this dialog; keep them.
    settings = saveSettings({ ...next, multis: settings.multis, environments: settings.environments, envPresets: settings.envPresets, lastFolder: settings.lastFolder, recentFolders: settings.recentFolders, folderAdded: settings.folderAdded, always: settings.always, externalContext: settings.externalContext, chatProviders: settings.chatProviders, pinned: settings.pinned, unread: settings.unread, thinking: settings.thinking, providers: settings.providers, activeProvider: settings.activeProvider, autoUserSkillsOff: settings.autoUserSkillsOff, autoNextStep: settings.autoNextStep, newSkillsInClaude: settings.newSkillsInClaude });
    tray?.setContextMenu(trayMenu());       // in the language just chosen
    return { ok: true, settings };
  } catch (error) {
    return { ok: false, error: error.message };
  }
});

ipcMain.handle('folder:pick', async () => {
  const result = await dialog.showOpenDialog(window, {
    properties: ['openDirectory', 'createDirectory'],
    defaultPath: settings.lastFolder || app.getPath('home'),
  });
  if (result.canceled || !result.filePaths[0]) return null;
  rememberFolder(result.filePaths[0]);
  return result.filePaths[0];
});

ipcMain.handle('git:info', (_event, { cwd }) => gitInfo(cwd));

ipcMain.handle('files:pick', async () => {
  const result = await dialog.showOpenDialog(window, { properties: ['openFile', 'multiSelections'] });
  return result.canceled ? [] : result.filePaths.map(describeFile);
});

ipcMain.handle('files:describe', (_event, { paths }) => paths.map(describeFile));

// Plain text for the panel's terminal (copy, paste, its right-click menu): the system clipboard, whatever has focus.
ipcMain.handle('clipboard:read-text', () => clipboard.readText());
ipcMain.handle('clipboard:write-text', (_event, { text }) => clipboard.writeText(String(text ?? '')));
// An image from the chat (its right-click menu): to the clipboard, or saved as a copy where the user picks.
// (Electron's clipboard takes W3C ClipboardItems: the image goes as PNG, whatever its format was.)
ipcMain.handle('clipboard:write-image', (_event, { dataUrl }) => {
  const png = nativeImage.createFromDataURL(String(dataUrl)).toPNG();
  return clipboard.write([new ClipboardItem({ 'image/png': new Blob([png], { type: 'image/png' }) })]);
});
ipcMain.handle('image:save', async (_event, { name, data }) => {
  const result = await dialog.showSaveDialog(window, { defaultPath: path.join(app.getPath('downloads'), path.basename(String(name || 'image.png'))) });
  if (result.canceled || !result.filePath) return { ok: false };
  fs.writeFileSync(result.filePath, Buffer.from(String(data), 'base64'));
  return { ok: true, path: result.filePath };
});

// Files copied in Finder (⌘C): the page sees only their icons and names, so the paths are read here. macOS keeps
// them all in NSFilenamesPboardType (a plist); other systems give a text/uri-list of file: URLs.
const OS_FILENAMES = 'electron application/osclipboard;format="NSFilenamesPboardType"';
const xmlText = (text) => text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
ipcMain.handle('clipboard:files', async () => {
  try {
    const [item] = await clipboard.read();
    if (!item) return [];
    const read = async (type) => {
      const value = await item.getType(type);
      return typeof value === 'string' ? value : value.text();
    };
    let paths = [];
    if (item.types.includes(OS_FILENAMES)) {
      paths = [...(await read(OS_FILENAMES)).matchAll(/<string>([^<]*)<\/string>/g)].map((m) => xmlText(m[1]));
    } else if (item.types.includes('text/uri-list')) {
      paths = (await read('text/uri-list')).split(/\r?\n/).filter((line) => line.startsWith('file:')).map((line) => fileURLToPath(line.trim()));
    }
    return paths.filter((p) => fs.existsSync(p)).map(describeFile);
  } catch {
    return [];
  }
});

// The AI each saved chat ran on (SDK session id → AI or Multi AI id), so a reopened chat goes back to it
// instead of taking the AI picked for new chats: a team chat (LFM on this Mac + an image model on another
// machine) would otherwise resume on the default AI's server. The newest 500 are kept.
const validProvider = (id) => settings.providers.some((p) => p.id === id) || !!multiById(settings, id);
function rememberChatProvider(sdkSessionId, provider) {
  if (!sdkSessionId || !provider || settings.chatProviders?.[sdkSessionId] === provider) return;
  const entries = Object.entries(settings.chatProviders || {}).filter(([id]) => id !== sdkSessionId).slice(-499);
  settings = saveSettings({ ...settings, chatProviders: Object.fromEntries([...entries, [sdkSessionId, provider]]) });
}

ipcMain.handle('session:create', async (_event, { cwd, branch, permissionMode, thinking, resume, store, provider }) => {
  const saved = resume && settings.chatProviders?.[resume];
  if (saved && validProvider(saved)) provider = saved;
  const folder = resume ? cwd : await folderForBranch(cwd, branch);
  rememberFolder(cwd);
  const id = crypto.randomUUID();
  const session = await createAgent({ id, cwd: folder, permissionMode, thinking, resume, store, provider });
  sessions.set(id, session);
  return { id, cwd: folder, provider: session.provider, store: session.store ?? null, sdkSessionId: session.sdkSessionId };
});

// One SDK session with the chosen AI. Events of a session that was replaced (another AI took over
// the chat) are dropped, so its end does not end the chat.
// The environment and model of one AI's Claude Code process. A resumed chat runs with the config it was saved in.
// A request held back by an AI's requests-per-minute limit: the chats that talk to that AI say why they wait.
function paceNotice(ai, perMinute, ms) {
  const seconds = Math.ceil(ms / 1000);
  for (const session of sessions.values()) {
    if (session.aiId !== ai.id) continue;
    send('session:event', { id: session.id, event: { type: 'multi_progress', agent: ai.name, text: `waiting ${seconds}s: the limit is ${perMinute} requests a minute` } });
    setTimeout(() => send('session:event', { id: session.id, event: { type: 'multi_progress', agent: ai.name, text: '' } }), ms);
  }
}

const NO_KEY = 'agent-desk-no-key';

async function providerRun(providerId, store, folder, seed) {
  if (providerById(settings, chatProviderId(settings, providerId))?.format === 'codex') {
    const ai = providerById(settings, chatProviderId(settings, providerId));
    const env = codexAccountEnv(path.join(app.getPath('userData'), 'codex'), { ...process.env, ...parseEnvText(settings.envText || '').vars, ...(folder ? folderVars(folder) : {}) });
    for (const name of Object.keys(env)) if (/^ANTHROPIC_|^CLAUDE_CODE_OAUTH_TOKEN$/.test(name)) delete env[name];
    if (settings.isolateConfig && !env.CLAUDE_CONFIG_DIR) env.CLAUDE_CONFIG_DIR = appConfigDir();
    return { env, model: ai.model, limits: ai.limits || {}, contextInfo: { contextSource: 'native' },
      refreshContextLimits: async () => ({ contextInfo: { contextSource: 'native' }, env: {} }),
      queryFactory: codexQueryFactory({ client: getCodexRuntime(), history: getCodexHistory(), compactPercent: ai.limits?.compactPercent || 80, seed }) };
  }
  const env = { ...agentEnv(providerId), DISABLE_AUTO_COMPACT: '1' };
  if (folder) Object.assign(env, folderVars(folder));
  if (store !== undefined) {
    if (store) env.CLAUDE_CONFIG_DIR = store;
    else delete env.CLAUDE_CONFIG_DIR;
  }
  // An OpenAI-compatible AI is reached through its translating relay (openai.js); a plain-HTTP server on the
  // local network through relay.js.
  const ai = providerById(settings, chatProviderId(settings, providerId));
  let serverContext = await contextWindows.read(ai, { refresh: true });
  const contextEnv = { CLAUDE_CODE_MAX_CONTEXT_TOKENS: env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, CLAUDE_CODE_MAX_OUTPUT_TOKENS: env.CLAUDE_CODE_MAX_OUTPUT_TOKENS };
  const { limits, contextInfo } = runtimeTokenLimits(ai?.limits, serverContext, contextEnv);
  if (!ai?.baseUrl && contextInfo.contextSource === 'sdk') contextInfo.contextSource = 'native';
  const refreshContextLimits = async () => {
    const fresh = await contextWindows.read(ai, { refresh: true });
    // Retain the last runtime window while another model is temporarily active on a shared server.
    if (fresh && (fresh.source === 'server' || serverContext?.source !== 'server')) serverContext = fresh;
    const next = runtimeTokenLimits(ai?.limits, serverContext, contextEnv);
    if (!ai?.baseUrl && next.contextInfo.contextSource === 'sdk') next.contextInfo.contextSource = 'native';
    return { contextInfo: next.contextInfo, env: limitEnv(next.limits) };
  };
  // The relay waits for the server as long as the chat does (Settings → General → API timeout).
  if (ai?.format === 'openai' && ai.baseUrl) env.ANTHROPIC_BASE_URL = await openaiBaseUrl({ ...ai, timeoutMs: Number(env.API_TIMEOUT_MS) || undefined });
  else if (env.ANTHROPIC_BASE_URL) env.ANTHROPIC_BASE_URL = await agentBaseUrl(env.ANTHROPIC_BASE_URL);
  // The AI's token limits from Settings → AI: Claude Code's own caps for each reply and the context.
  Object.assign(env, limitEnv(limits));
  // Requests per minute: its pacing proxy goes in front of whatever the AI's server is (pace.js). An AI with no
  // address (Claude Code's own Anthropic login) is not paced.
  const perMinute = ai?.limits?.requestsPerMinute;
  const perDay = ai?.limits?.requestsPerDay;
  // A server without a key (a local Unsloth Studio, llama.cpp): Claude Code refuses to start with no credential at
  // all ("Not logged in"), and with the user's Claude login it would send that login's token to this server. So it
  // gets a placeholder, and the proxy in front of the server drops it before the request leaves (the OpenAI relay
  // sends only the AI's own key anyway).
  const keyless = !!env.ANTHROPIC_BASE_URL && !env.ANTHROPIC_AUTH_TOKEN && !env.ANTHROPIC_API_KEY;
  if (keyless) env.ANTHROPIC_AUTH_TOKEN = NO_KEY;
  const dropAuth = keyless && ai?.format !== 'openai';
  if ((perMinute || perDay || dropAuth) && env.ANTHROPIC_BASE_URL) {
    env.ANTHROPIC_BASE_URL = await pacedBaseUrl({ key: ai?.id || env.ANTHROPIC_BASE_URL, upstream: env.ANTHROPIC_BASE_URL, perMinute, perDay, dropAuth, onWait: (ms) => paceNotice(ai, perMinute, ms) });
  }
  const model = withProvider(settings, providerId).model;
  // With a gateway or local server and no model chosen, Claude Code would start on its default model
  // and take that model's context window (1M for Opus); use the model the environment names instead.
  return { env, limits, contextInfo, refreshContextLimits, model: model || (env.ANTHROPIC_BASE_URL ? env.ANTHROPIC_MODEL || env.ANTHROPIC_DEFAULT_OPUS_MODEL || env.ANTHROPIC_DEFAULT_SONNET_MODEL : undefined) };
}

// The Environment card in the side panel: a folder's own name and variables. The variables go to every session
// started in that folder (Multi AI members too), after Settings → General's environment variables. A folder that
// uses a preset takes the preset's variables, so editing the preset changes every folder that uses it.
const folderVars = (folder) => {
  const environment = settings.environments?.[folder];
  const preset = environment?.preset && settings.envPresets?.find((p) => p.id === environment.preset);
  return parseEnvText(preset ? preset.envText : environment?.envText).vars;
};
// preset: null keeps the variables in this folder only; { id } saves them into that preset, { name } into a new one.
ipcMain.handle('environment:save', (_event, { folder, name, envText, preset }) => {
  if (!folder) return { ok: false, error: 'No folder' };
  const { invalid } = parseEnvText(envText);
  if (invalid.length) return { ok: false, error: `Variables: line ${invalid.join(', ')} is not KEY=VALUE.` };
  let envPresets = settings.envPresets || [];
  let presetId = '';
  if (preset) {
    const presetName = (preset.name || '').trim();
    if (!presetName) return { ok: false, error: 'Give the preset a name.' };
    if (envPresets.some((p) => p.id !== preset.id && p.name === presetName)) return { ok: false, error: `A preset named ${presetName} already exists.` };
    presetId = preset.id || crypto.randomUUID();
    const saved = { id: presetId, name: presetName, envText: envText || '' };
    envPresets = envPresets.some((p) => p.id === presetId) ? envPresets.map((p) => (p.id === presetId ? saved : p)) : [...envPresets, saved];
  }
  const environments = { ...settings.environments };
  if (presetId) environments[folder] = { name: name?.trim() || '', preset: presetId };
  else if (name?.trim() || envText?.trim()) environments[folder] = { name: name?.trim() || '', envText: envText || '' };
  else delete environments[folder];
  settings = saveSettings({ ...settings, environments, envPresets });
  return { ok: true, settings };
});
// A deleted preset's variables stay in the folders that used it, as their own.
ipcMain.handle('environment:remove-preset', (_event, id) => {
  const preset = settings.envPresets?.find((p) => p.id === id);
  if (!preset) return { ok: false, error: 'No such preset' };
  const environments = Object.fromEntries(Object.entries(settings.environments || {})
    .map(([folder, environment]) => [folder, environment.preset === id ? { name: environment.name, envText: preset.envText } : environment]));
  settings = saveSettings({ ...settings, environments, envPresets: settings.envPresets.filter((p) => p.id !== id) });
  return { ok: true, settings };
});

async function createAgent({ id, cwd: folder, permissionMode, thinking, resume, store, provider, forceCompression = false, prepareResume = false, signal }) {
  const originalStore = store;
  const multi = multiById(settings, provider);
  const chosen = providerById(settings, chatProviderId(settings, provider));
  if (resume && !prepareResume && !forceCompression) {
    return deferredSession({
      id, cwd: folder, provider: multi ? provider : chosen?.id || '', aiId: chosen?.id,
      resume, store, permissionMode: permissionMode || settings.permissionMode,
      thinking: thinking || settings.thinking,
      limitsOf: () => providerById(settings, chosen?.id)?.limits,
    });
  }
  const original = resume;
  let seed = null;
  let carried = null;
  if (resume) {
    const prepared = await prepareChatResume({ sessionId: resume, cwd: folder, store, ai: chosen, force: forceCompression, signal });
    resume = prepared.resume;
    store = prepared.store;
    seed = prepared.seed;
    if (prepared.changed) carried = { from: original, store: originalStore, cwd: folder };
  }
  const { env, model, limits, contextInfo, refreshContextLimits, queryFactory } = await providerRun(chosen?.id, resume ? store : undefined, folder, seed);
  const nameOf = (providerId) => settings.providers.find((p) => p.id === providerId)?.name || 'AI';
  const hasServer = (providerId) => !!settings.providers.find((p) => p.id === providerId)?.baseUrl;
  const memberCounted = new Map();   // API response id → the tokens already counted (a response arrives once per block)
  // Browser servers from the user's Claude Code setup open Chrome in its own window; the side panel's browser
  // (the browser_* tools) is the one to use here.
  const configDir = env.CLAUDE_CONFIG_DIR || path.join(app.getPath('home'), '.claude');
  const library = listPlugins({ cwd: folder, configDir, pluginDir: ensurePlugin() });
  // Settings → General → Standard Claude Code plugins and skills: Claude Code loads the project's, the user's and
  // the enabled plugins' skills and agents itself; Model Loom's own skills come along in either mode. A selected
  // item goes through the runtime plugin only when its source would not load (off, or a disabled plugin).
  const claudeDefaults = !!settings.claudeDefaults;
  const loadsNatively = (source) => claudeDefaults && (source.kind !== 'plugin' || source.enabled !== false);
  const external = library.sources.filter(source => !loadsNatively(source)).flatMap(source => [
    ...source.skills.map(item => ({ ...item, kind: 'skill', sourceRoot: source.dir })),
    ...(source.agentItems || []).map(item => ({ ...item, kind: 'agent', sourceRoot: source.dir })),
  ]).filter(item => (settings.externalContext || []).includes(item.file));
  const runtime = runtimePlugins({ root: path.join(app.getPath('userData'), 'runtime-plugins'), own: ensurePlugin(), skills: listSkills().filter(s => s.enabled), external });
  const { plugins } = runtime;
  const nativeSources = library.sources.filter(loadsNatively);
  const skills = claudeDefaults ? 'all' : runtime.skills;
  const knownSkills = [...runtime.skills, ...nativeSources.flatMap(source => source.skills.map(skill => skill.slash))];
  const claudeSkills = claudeDefaults ? listClaudeSkills({ configDir, cwd: folder }) : [];
  // Codex does not load skills itself: its Skill tool gets the ones Claude Code would see (codex-tools.js).
  const isCodex = (providerId) => providerById(settings, providerId)?.format === 'codex';
  const catalog = () => skillCatalog(plugins, nativeSources);
  const nativeAgents = nativeSources.some(source => source.agents || source.agentItems?.length);
  const sdkSettings = claudeDefaults ? undefined : disabledExternalPlugins(configDir, folder);
  const outsideBrowsers = outsideBrowserTools({
    cwd: folder, configDir, claudeJson: env.CLAUDE_CONFIG_DIR ? path.join(configDir, '.claude.json') : path.join(app.getPath('home'), '.claude.json'),
  });
  const team = multi && new MultiTeam({
    multi,
    disallowedTools: outsideBrowsers,
    usage: {
      blocked: (providerId) => {
        const over = overUsage(providerId);
        return over ? usageText(nameOf(providerId), over) : '';
      },
      count: (providerId, message) => {
        const added = newTokens(memberCounted, message);
        if (!added) return false;
        const now = addUsage(providerId, added);
        usageChanged();
        return !!now && now.used >= now.limit;
      },
    },
    cwd: folder,
    nameOf,
    modelOf: (providerId) => providerById(settings, providerId)?.model,
    // What the lead may give a member with a brief: the enabled skills, and the enabled rules not already in every session.
    library: () => ({
      skills: listSkills().filter((s) => s.enabled),
      rules: listRules().filter((r) => r.enabled && !alwaysOf('rules').includes(r.id)),
    }),
    ruleText: rulesText,
    // Members save their chats where the lead does, so a resumed Multi AI chat finds them again.
    // A member gets the shared rules like any session, then the rules chosen for it in the team.
    memberEnv: async (providerId) => {
      const run = await providerRun(providerId, env.CLAUDE_CONFIG_DIR || '', folder);
      // A ChatGPT member with Image generation draws with ChatGPT's own image generation (codex-query.js).
      if (isCodex(providerId) && multi.members.find((m) => m.provider === providerId)?.roles?.includes('image')) run.env.MODEL_LOOM_NATIVE_IMAGES = '1';
      return { ...run, ...runtime, skills, sdkSettings, toolAccess: makeAccess(false), ...(isCodex(providerId) ? { skillCatalog: catalog() } : {}),
        instructions: [providerById(settings, providerId)?.instructions, limitsPrompt(run.limits)].filter(Boolean).join('\n\n'),
        rules: [rulesPrompt(alwaysOf('rules'), ruleFits(multi, providerId)), alwaysSkillsPrompt(alwaysOf('skills'), claudeSkills), rulesText(multi.members.find((m) => m.provider === providerId)?.rules)].filter(Boolean).join('\n\n'),
      };
    },
    hasServer,
    tools: settings.leanTools !== false ? LEAN_TOOLS : undefined,
    settingSources: ['user', 'project', 'local'],
    plugins,
  });
  // generate_image draws with an image model from Settings → AI: a Multi AI team's Image generation members
  // first, else the AI whose model or server says it makes images. Read from the settings at call time.
  const imageSources = () => settings.providers.filter((p) => p.baseUrl)
    .map((p) => ({ id: p.id, name: nameOf(p.id), baseUrl: p.baseUrl, apiKey: p.apiKey, model: p.model, limits: p.limits }));
  const images = imageSources().length ? new ImageTool({
    cwd: folder,
    sources: imageSources,
    preferred: team ? team.imageMembers() : [],
    progress: (agent, text) => session.emit({ type: 'multi_progress', agent, text }),
    onRequest: (id, ok) => team?.countRequest(id, ok),
  }) : null;
  // Video, speech, speech recognition, music and audio editing: the same, per kind of work (media.js).
  const media = imageSources().length ? new MediaTool({
    cwd: folder,
    sources: imageSources,
    preferred: team ? team.mediaMembers() : {},
    progress: (agent, text) => session.emit({ type: 'multi_progress', agent, text }),
    onRequest: (id, ok) => team?.countRequest(id, ok),
  }) : null;
  // A ChatGPT chat draws with ChatGPT's own image generation (codex-query.js), unless its team has Image generation members.
  const nativeImages = chosen?.format === 'codex' && !team?.imageMembers().length;
  if (nativeImages) env.MODEL_LOOM_NATIVE_IMAGES = '1';
  const teamServer = team?.mcpServer();
  const leadDrop = team?.leadDisallowedTools() || [];
  function makeAccess(lead = true) {
    let mediaNames = new Set();
    const mediaGroup = names => () => {
      const nextNames = new Set([...mediaNames, ...names]);
      return { servers: { media: media.mcpServer({ names: [...nextNames] }) }, names: names.map(name => `mcp__media__${name}`), commit: () => { mediaNames = nextNames; } };
    };
    // generate_image and edit_image load separately: edit_image's schema is twice the size and only a change needs it.
    let imageNames = new Set();
    const imageGroup = names => () => {
      const nextNames = new Set([...imageNames, ...names]);
      return { servers: { images: images.mcpServer({ only: [...nextNames] }) }, names: names.map(name => `mcp__images__${name}`), commit: () => { imageNames = nextNames; } };
    };
    const pluginServers = claudeDefaults ? pluginMcpServers({ cwd: folder, configDir }) : {};
    const remote = configuredMcpServers({ cwd: folder, configDir, claudeJson: env.CLAUDE_CONFIG_DIR ? path.join(configDir, '.claude.json') : path.join(app.getPath('home'), '.claude.json') });
    // A lead whose team has a member for the checks hands the browser work to it (multi.js checkerOf).
    const browserGroup = !lead || !team || team.leadBrowser();
    const desktop = ['darwin', 'win32'].includes(process.platform) && browserGroup ? getComputer().session(id, () => sessions.get(id)?.sdkSessionId) : null;
    const access = new ToolAccess({ servers: lead && teamServer ? { multi: teamServer } : {}, groups: {
      ...(desktop ? { computer: () => ({ servers: { computer: desktop.mcpServer() }, names: COMPUTER_TOOLS.map(name => `mcp__computer__computer_${name}`) }) } : {}),
      ...(browserGroup ? { browser: () => ({ servers: { browser: browser.mcpServer() }, names: ['navigate', 'read', 'click', 'type', 'screenshot'].map(name => `mcp__browser__browser_${name}`) }) } : {}),
      ...(lead && images && !nativeImages ? { images: imageGroup(['generate_image']), image_edit: imageGroup(['edit_image']) } : {}),
      ...(lead && media ? {
        video: mediaGroup(['generate_video']), speech: mediaGroup(['generate_speech', 'create_voice', 'list_voices']),
        transcription: mediaGroup(['transcribe_audio']), audio: mediaGroup(['audio_workflow']),
      } : {}),
      ...(Object.keys(pluginServers).length ? { plugins: () => ({ servers: pluginServers, names: Object.keys(pluginServers).map(name => `mcp__${name}__*`) }) } : {}),
      ...(Object.keys(remote).length ? { remote: () => ({ servers: remote, names: Object.keys(remote).map(name => `mcp__${name}__*`) }) } : {}),
    } });
    if (desktop) {
      access.endTurn = () => desktop.endTurn();
      access.abort = () => desktop.abort();
      access.close = () => desktop.close();
    }
    return access;
  }
  const toolAccess = makeAccess();
  // A member's task can take many minutes; the lead waits for its delegate call.
  if (team && !env.MCP_TOOL_TIMEOUT) env.MCP_TOOL_TIMEOUT = String(2 * 60 * 60 * 1000);
  // A first image after the server loads its model can take minutes.
  // A video takes many minutes.
  if (media && !env.MCP_TOOL_TIMEOUT) env.MCP_TOOL_TIMEOUT = String(2 * 60 * 60 * 1000);
  const session = new AgentSession({
    queryFactory,
    id,
    cwd: folder,
    env,
    model,
    permissionMode: permissionMode || settings.permissionMode,
    thinking: thinking || settings.thinking,
    fixedThinking: team?.lead.thinking,
    tools: settings.leanTools !== false ? roleTools(team?.lead, { lead: true, delegatedCode: leadDrop.includes('Bash'), agents: nativeAgents || external.some(item => item.kind === 'agent') }).filter(name => !leadDrop.includes(name)) : undefined,
    disallowedTools: [...leadDrop, ...outsideBrowsers],
    resume,
    plugins,
    skills: team ? team.leadSkills(skills, knownSkills) : skills,
    ...(chosen?.format === 'codex' ? { skillCatalog: catalog() } : {}),
    sdkSettings,
    toolAccess,
    mcpServers: toolAccess.servers,
    // Provider instructions follow the shared rules; the team's routing contract comes last.
    rules: [rulesPrompt(alwaysOf('rules'), team ? ruleFits(multi, team.lead.provider) : undefined), alwaysSkillsPrompt(team ? team.leadSkills(alwaysOf('skills')) : alwaysOf('skills'), claudeSkills), chosen?.instructions, limitsPrompt(limits), team && rulesText(team.lead.rules), team && team.leadPrompt(), toolAccess.prompt()].filter(Boolean).join('\n\n'),
    toolPolicy: team ? (input) => team.guardLeadTool(input) : undefined,
    repeatHint: team?.chatMembers().length ? 'If the next step belongs to a team member (code goes to the code member), hand it over now with mcp__multi__delegate and a complete brief.' : '',
    emit: (event) => {
      if (sessions.has(id) && sessions.get(id) !== session) {
        if (event.type === 'system' && event.subtype === 'init') session.pendingInit = event;
        return;
      }
      if (event.type === 'system' && event.subtype === 'init') {
        rememberChatProvider(event.session_id, session.provider);
        if (carried && !carried.done && event.session_id !== carried.from) {
          carried.done = true;
          archiveChat(carried.from, carried.store, carried.cwd).then(() => send('history:changed'));
        }
      }
      if (event.type === 'system' && event.subtype === 'init') event = { ...event, store: session.store ?? null };
      if (event.type === 'result' || event.type === 'error' || event.type === 'ended') session.busy = false;
      send('session:event', { id, event });
      if (event.type === 'assistant') countSpent(session, event);
      // Claude Code says the plan's limits moved: the ring asks again.
      if (event.type === 'rate_limit_event' && planCache) {
        planCache.at = 0;
        usageChanged();
      }
      if (event.type === 'ended' || event.type === 'error') sessions.delete(id);
    },
  });
  session.limitsOf = () => providerById(settings, chosen?.id)?.limits;
  session.contextInfo = contextInfo;
  session.refreshContextLimits = refreshContextLimits;
  session.aiId = chosen?.id;
  if (team) {
    team.session = session;
    session.team = team;
  }
  session.images = images;
  session.media = media;
  session.provider = multi ? provider : chosen?.id || '';
  session.permissionMode = permissionMode || settings.permissionMode;
  session.thinking = thinking || settings.thinking;
  session.store = chosen?.format === 'codex' ? 'codex' : store;
  session.carriedFrom = carried?.from;
  if (seed) {
    try { await session.query.initialize(); signal?.throwIfAborted(); }
    catch (error) { session.close(); throw error; }
  }
  return session;
}

// Moves a chat to another AI: the old process ends and a new one resumes the same saved chat, under
// the same id, so the window keeps its view. A chat that has not started yet just changes AI.
ipcMain.handle('session:provider', async (_event, { id, provider, permissionMode, thinking }) => {
  if (chatOperations.has(id)) return { ok: false, error: 'This chat is already preparing its context.' };
  const old = sessions.get(id);
  if (!old) return { ok: false, error: 'The chat is not running.' };
  if (!settings.providers.some((p) => p.id === provider) && !multiById(settings, provider)) return { ok: false, error: 'This AI no longer exists.' };
  // Between GPT (Codex) and Claude the chat is carried over into the other engine's own chat (createAgent).
  const resume = old.sdkSessionId || old.carriedFrom || undefined;
  let session;
  try {
    session = await withChatOperation(id, async (signal) => {
      const next = await createAgent({
        id, cwd: old.cwd, provider, resume, store: old.store, signal,
        permissionMode: permissionMode || old.permissionMode, thinking: thinking || old.thinking,
      });
      if (signal.aborted) { next.close(); signal.throwIfAborted(); }
      return next;
    });
  } catch (error) {
    return { ok: false, error: error.message };
  }
  if (sessions.get(id) !== old) { session.close(); return { ok: false, error: 'The chat was closed.' }; }
  sessions.set(id, session);
  old.close();
  if (session.pendingInit) { session.emit(session.pendingInit); session.pendingInit = null; }
  publishChatIdentity(session);
  return { ok: true, provider: session.provider, store: session.store ?? null, sdkSessionId: session.sdkSessionId };
});

// The AI list (Settings → AI). Every call returns the settings, or { error }.
const providerCall = (work) => (_event, args = {}) => {
  try {
    settings = saveSettings(work(args));
    return { settings };
  } catch (error) {
    return { error: error.message };
  }
};
// Saving only validates and persists local settings; a slow/offline server must not hold the editor open.
ipcMain.handle('providers:save', (_event, provider) => {
  try {
    const result = upsertProvider(settings, provider);
    settings = saveSettings(result.settings);
    return { settings, id: result.id };
  } catch (error) {
    return { error: error.message };
  }
});
// The renderer asks for optional model advice after confirming the save and closing the editor.
ipcMain.handle('providers:check-model', async (_event, { id }) => {
  const saved = settings.providers.find((p) => p.id === id);
  if (saved?.format !== 'openai') return {};
  try {
    // A speech, video or image model is fine (for its Multi AI role): a note, not a warning.
    const kind = await mediaKind(saved);
    if (kind) return { note: `A ${{ speech: 'speech (text to speech)', transcription: 'speech recognition', video: 'video', image: 'image' }[kind] || 'media'} model: give it that role in a Multi AI team, together with a text model for Planning. Saved.` };
    return { warning: await chatModelProblem(saved) };
  } catch {
    return {}; // Unavailable diagnostics do not turn a successful save into an error.
  }
});
ipcMain.handle('providers:remove', providerCall(({ id }) => {
  const providers = settings.providers.filter((p) => p.id !== id);
  // A default team the removal broke up (fewer than two AIs left) gives way to the first AI too; the last AI may go,
  // and the list is then empty.
  const next = { ...settings, providers, multis: pruneMultis(settings.multis, providers) };
  return { ...next, activeProvider: knownProvider(next, settings.activeProvider) ? settings.activeProvider : firstChatProvider(next) };
}));

// Multi AI (Settings → Multi AI).
ipcMain.handle('multi:roles', () => ({ roles: ROLES.map(({ id, label, owns }) => ({ id, label, owns })), customTemplate: CUSTOM_TEMPLATE }));
ipcMain.handle('multi:save', (_event, multi) => {
  try {
    const result = upsertMulti(settings, multi);
    settings = saveSettings(result.settings);
    return { settings, id: result.id };
  } catch (error) {
    return { error: error.message };
  }
});
// A deleted default team hands the default to its lead.
ipcMain.handle('multi:remove', providerCall(({ id }) => ({
  ...settings,
  multis: (settings.multis || []).filter((m) => m.id !== id),
  activeProvider: settings.activeProvider === `multi:${id}` ? chatProviderId(settings, settings.activeProvider) : settings.activeProvider,
})));
// The order of the AIs and of the Multi AIs, as dragged in Settings; the chat's AI menu lists them so.
ipcMain.handle('providers:order', providerCall(({ ids }) => ({ ...settings, providers: reorder(settings.providers, ids) })));
ipcMain.handle('multi:order', providerCall(({ ids }) => ({ ...settings, multis: reorder(settings.multis || [], ids) })));
// The default for new chats: an AI or a Multi AI.
ipcMain.handle('providers:select', providerCall(({ id }) => {
  if (!knownProvider(settings, id)) throw new Error('This AI no longer exists.');
  if (settings.providers.find((p) => p.id === id)?.multiOnly) throw new Error('This AI works only in a Multi AI.');
  return { ...settings, activeProvider: id };
}));

// The chat budget of an AI (Settings → AI → Limits): the tokens each chat spent (every request's input, cached or
// not, and output), by SDK session id, kept across restarts; a chat that reaches its AI's budget is stopped and
// takes no new message until the budget is raised or removed.
const usageFile = () => path.join(app.getPath('userData'), 'chat-usage.json');
let chatUsage = null;
let usageWrite = null;
function spentOf(sdkId) {
  if (!chatUsage) {
    try { chatUsage = JSON.parse(fs.readFileSync(usageFile(), 'utf8')); } catch { chatUsage = {}; }
  }
  return chatUsage[sdkId] || 0;
}
function addSpent(sdkId, tokens) {
  const total = spentOf(sdkId) + tokens;          // loads the saved totals first
  chatUsage[sdkId] = total;
  clearTimeout(usageWrite);
  usageWrite = setTimeout(() => {
    const entries = Object.entries(chatUsage).slice(-2000);
    fs.writeFileSync(usageFile(), JSON.stringify(Object.fromEntries(entries)));
  }, 1000);
}
// The context window each AI's model last reported, kept across restarts (context-windows.json): a chat shows it
// before its first request, and the first answer measures it again and saves it when it changed.
const windowsFile = () => path.join(app.getPath('userData'), 'context-windows.json');
let knownWindows = null;
const windowKey = (ai) => `${ai.id}|${ai.model || ''}`;
function knownWindow(ai) {
  if (!knownWindows) {
    try { knownWindows = JSON.parse(fs.readFileSync(windowsFile(), 'utf8')); } catch { knownWindows = {}; }
  }
  return ai ? knownWindows[windowKey(ai)] || null : null;
}
function saveWindow(ai, usage) {
  const tokens = Number(usage?.rawMaxTokens || usage?.maxTokens);
  if (!ai || !(tokens > 0)) return;
  const saved = knownWindow(ai);
  const source = usage.contextSource || null;
  if (saved?.tokens === tokens && saved.source === source) return;
  knownWindows[windowKey(ai)] = { tokens, source };
  fs.writeFileSync(windowsFile(), JSON.stringify(knownWindows));
}
// The last context usage of each chat, by SDK session id, kept across restarts (chat-contexts.json): an opened saved
// chat shows it before its first new request. Only the figures the context ring and card show are kept.
const contextsFile = () => path.join(app.getPath('userData'), 'chat-contexts.json');
let chatContexts = null;
let contextsWrite = null;
function loadContexts() {
  if (!chatContexts) {
    try { chatContexts = JSON.parse(fs.readFileSync(contextsFile(), 'utf8')); } catch { chatContexts = {}; }
  }
  return chatContexts;
}
function contextSnapshot(usage) {
  if (!Number.isFinite(usage?.totalTokens)) return null;
  const { totalTokens, maxTokens, rawMaxTokens, percentage, autoCompactThreshold, isAutoCompactEnabled, contextSource } = usage;
  const categories = (usage.categories || []).filter((c) => c.kind === 'used' && c.tokens > 0)
    .map(({ name, tokens, kind }) => ({ name, tokens, kind }));
  return { totalTokens, maxTokens, rawMaxTokens, percentage, autoCompactThreshold, isAutoCompactEnabled, contextSource, categories };
}
function writeContexts() {
  clearTimeout(contextsWrite);
  contextsWrite = null;
  const entries = Object.entries(chatContexts).slice(-2000);
  fs.writeFileSync(contextsFile(), JSON.stringify(Object.fromEntries(entries)));
}
function saveContext(sdkId, usage) {
  const snapshot = contextSnapshot(usage);
  if (!sdkId || !snapshot) return;
  if (usage.members) snapshot.members = usage.members.map((m) => ({ ...m, usage: contextSnapshot(m.usage) }));
  const contexts = loadContexts();
  if (JSON.stringify(contexts[sdkId]) === JSON.stringify(snapshot)) return;
  delete contexts[sdkId];            // the most recent chats stay last, so the 2000 kept are the newest
  contexts[sdkId] = snapshot;
  clearTimeout(contextsWrite);
  contextsWrite = setTimeout(writeContexts, 1000);
}
const savedContext = (sdkId) => (sdkId && loadContexts()[sdkId]) || null;
// Usage limits (Settings → AI → Limits → Usage limit): the tokens all chats with an AI spent, its Multi AI work
// included, in the current window. A window starts with the first request after the last one ended and lasts
// usagePer hours, days or months; at the limit the AI's chats stop until it resets. Kept in ai-usage.json.
const aiUsageFile = () => path.join(app.getPath('userData'), 'ai-usage.json');
let aiUsage = null;
let aiUsageWrite = null;
function windowEnd(start, limits) {
  const n = limits.usagePer || 1;
  if (limits.usageUnit === 'months') {
    const end = new Date(start);
    end.setMonth(end.getMonth() + n);
    return end.getTime();
  }
  return start + n * (limits.usageUnit === 'hours' ? 3_600_000 : 86_400_000);
}
// { used, limit, resetsAt (0 while no window is open), usagePer, usageUnit } of an AI with a usage limit, else null.
function usageOf(aiId) {
  if (!aiUsage) {
    try { aiUsage = JSON.parse(fs.readFileSync(aiUsageFile(), 'utf8')); } catch { aiUsage = {}; }
  }
  const limits = settings.providers.find((p) => p.id === aiId)?.limits;
  if (!limits?.usageLimit) return null;
  const entry = aiUsage[aiId];
  const open = entry && Date.now() < windowEnd(entry.start, limits);
  return { used: open ? entry.used : 0, limit: limits.usageLimit, start: open ? entry.start : 0, resetsAt: open ? windowEnd(entry.start, limits) : 0, usagePer: limits.usagePer || 1, usageUnit: limits.usageUnit || 'days' };
}
function addUsage(aiId, tokens) {
  const current = aiId && usageOf(aiId);
  if (!current) return null;
  aiUsage[aiId] = { start: current.start || Date.now(), used: current.used + tokens };
  clearTimeout(aiUsageWrite);
  aiUsageWrite = setTimeout(() => fs.writeFileSync(aiUsageFile(), JSON.stringify(aiUsage)), 1000);
  return usageOf(aiId);
}
const overUsage = (aiId) => {
  const usage = aiId && usageOf(aiId);
  return usage && usage.used >= usage.limit ? usage : null;
};
const usageText = (name, usage) => `${name} reached its usage limit: ${usage.used.toLocaleString('en')} of ${usage.limit.toLocaleString('en')} tokens per ${usage.usagePer} ${usage.usageUnit} (Settings → AI → Limits). It resets ${new Date(usage.resetsAt).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })}; until then pick another AI for this chat in the menu below.`;
// refused: the message the user just sent did not go out, so the window ends the turn it began for it.
const limitNotice = (session, text, refused = false) => send('session:event', { id: session.id, event: { type: 'limit_notice', text, refused } });
// The ring by the chat box and Settings → Usage ask again when told (at most once a second).
let usageTimer = null;
function usageChanged() {
  if (usageTimer) return;
  usageTimer = setTimeout(() => {
    usageTimer = null;
    send('usage:changed', {});
  }, 1000);
}
// What a provider itself reports about an AI's key, next to Model Loom's own count. OpenRouter (GET /api/v1/key):
// the budget that blocks requests first, or the key's credit limit, and the free models' requests today. Asked at
// most once a minute per key; a key that cannot be asked shows nothing.
const reportedCache = new Map();   // API key → { at, value }
const isOpenRouter = (ai) => { try { return /(^|\.)openrouter\.ai$/.test(new URL(ai.baseUrl).hostname); } catch { return false; } };
const dollars = (n) => `$${Number(n || 0).toFixed(2).replace(/\.00$/, '')}`;
async function openRouterReport(ai) {
  const cached = reportedCache.get(ai.apiKey);
  if (cached && Date.now() - cached.at < 60_000) return cached.value;
  let value = null;
  try {
    const response = await fetch('https://openrouter.ai/api/v1/key', { headers: { Authorization: `Bearer ${ai.apiKey}` }, signal: AbortSignal.timeout(8000) });
    const data = response.ok ? (await response.json()).data : null;
    if (data) {
      const windows = [];
      const budget = data.effective_budget;
      const percent = (part, whole) => Math.max(0, Math.min(100, Math.round((part / whole) * 100)));
      if (budget?.limit_usd) {
        windows.push({ label: budget.reset_interval ? `Budget · ${budget.reset_interval}` : 'Budget', percent: percent(budget.spend_usd, budget.limit_usd), resetsAt: Date.parse(budget.resets_at) || 0, detail: `${dollars(budget.spend_usd)} of ${dollars(budget.limit_usd)}` });
      } else if (data.limit) {
        const used = data.limit - (data.limit_remaining ?? data.limit);
        windows.push({ label: data.limit_reset ? `Key limit · ${data.limit_reset}` : 'Key limit', percent: percent(used, data.limit), resetsAt: 0, detail: `${dollars(used)} of ${dollars(data.limit)}` });
      }
      const free = data.free_model_daily_requests;
      if (free?.limit && /:free$/.test(ai.model || '')) {
        const midnight = new Date();
        midnight.setUTCHours(24, 0, 0, 0);
        windows.push({ label: 'Free model requests today', percent: percent(free.used, free.limit), resetsAt: midnight.getTime(), detail: `${free.used} of ${free.limit}` });
      }
      value = { windows, notes: [`${dollars(data.usage)} spent in all`, data.is_free_tier ? 'free tier' : ''].filter(Boolean) };
    }
  } catch { /* offline, or the key has no access: nothing to show */ }
  reportedCache.set(ai.apiKey, { at: Date.now(), value });
  return value;
}
// Who can report an AI's limits: { source, name, test(ai), read(ai, fresh) → { windows, notes } | null }. Only AIs
// with "Set from the API side" (Settings → AI → Limits) are asked.
const limitReporters = [
  { source: 'openrouter', name: 'OpenRouter', test: (ai) => !!ai.apiKey && isOpenRouter(ai), read: (ai, fresh) => { if (fresh) reportedCache.delete(ai.apiKey); return openRouterReport(ai); } },
];
// The signed-in Anthropic account's plan: for an AI that goes through Claude Code's own sign-in (no address, no key).
limitReporters.push({
  source: 'claude', name: 'Claude', test: (ai) => !ai.baseUrl && !ai.apiKey && !['openai', 'codex'].includes(ai.format),
  read: async (ai, fresh) => {
    if (fresh && planCache) planCache.at = 0;
    const plan = await claudePlanLimits();
    const name = plan.plan ? `${plan.plan[0].toUpperCase()}${plan.plan.slice(1)}` : '';
    return plan.available ? { title: ['Claude', 'Plan usage limits', name].filter(Boolean).join(' · '), windows: plan.windows, notes: [] } : null;
  },
});
const reporterOf = (ai) => limitReporters.find((r) => r.test(ai));
limitReporters.push({ source: 'codex', name: 'ChatGPT', test: ai => ai.format === 'codex', read: (_ai, fresh) => codexUsage.read(fresh) });
ipcMain.handle('usage:reported', async () => {
  // An AI on the signed-in Anthropic account shows the plan always, as Claude Code does; others when asked to.
  const ais = settings.providers.filter((ai) => reporterOf(ai) && (ai.limits?.fromApi || ['claude', 'codex'].includes(reporterOf(ai).source)));
  const reports = await Promise.all(ais.map(async (ai) => {
    const reporter = reporterOf(ai);
    return { id: ai.id, name: ai.name, source: reporter.source, title: `${ai.name} · ${reporter.name}`, ...(await reporter.read(ai)) };
  }));
  return reports.filter((r) => r.windows?.length || r.notes?.length);
});
// Check (Settings → AI → Limits): asks the provider now, with the card's own address, key and model (saved or not).
// Check also brings the limits the server states, to fill the card's fields: the model's context window and longest
// reply from the model list, and OpenRouter's request limits for its free models.
async function anthropicListing(ai) {
  try {
    const base = ai.baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '');
    const response = await fetch(`${base}/v1/models/${encodeURIComponent(ai.model)}`, {
      headers: { 'anthropic-version': '2023-06-01', ...(ai.apiKey ? { 'x-api-key': ai.apiKey, authorization: `Bearer ${ai.apiKey}` } : {}) },
      signal: AbortSignal.timeout(8000),
    });
    const m = response.ok ? await response.json() : null;
    return { contextWindow: Number(m?.max_input_tokens) || undefined, maxOutput: Number(m?.max_tokens) || undefined };
  } catch {
    return {};
  }
}
async function serverLimits(ai, report) {
  if (!ai.baseUrl || !ai.model) return {};
  const listed = ai.format === 'openai' ? await modelListing(ai) : await anthropicListing(ai);
  const fill = { ...listed };
  // OpenRouter's free models: 20 requests a minute (its documented limit) and the day's limit its key reports.
  if (isOpenRouter(ai) && /:free$/.test(ai.model)) {
    fill.requestsPerMinute = 20;
    const free = report?.windows?.find((w) => w.label === 'Free model requests today');
    const perDay = Number(free?.detail?.split(' of ')[1]);
    if (perDay) fill.requestsPerDay = perDay;
  }
  return Object.fromEntries(Object.entries(fill).filter(([, v]) => Number.isFinite(v) && v > 0));
}
ipcMain.handle('usage:check', async (_event, values) => {
  const saved = settings.providers.find((p) => p.id === values?.id);
  const ai = { ...saved, ...values, apiKey: values?.apiKey || saved?.apiKey || '' };
  const reporter = reporterOf(ai);
  const report = reporter ? await reporter.read(ai, true) : null;
  const fill = await serverLimits(ai, report);
  const reported = !!(report?.windows?.length || report?.notes?.length);
  if (!reported && !Object.keys(fill).length) return { ok: false, reason: reporter ? 'no answer' : 'unsupported', source: reporter?.name };
  let host = '';
  try { host = new URL(ai.baseUrl).host; } catch { /* no address */ }
  return { ok: true, source: reported ? reporter.name : host || 'the server', ...(reported ? report : {}), fill };
});

// Model Loom's own count for each AI with a usage limit or a limit of requests a day (pace.js).
ipcMain.handle('usage:codex-reset', async event => {
  if (!window || event.sender !== window.webContents) return { ok: false, error: 'Account access is only available in the main window.' };
  return codexUsage.consumeReset(async ({ retry }) => {
    const uk = settings.language === 'uk';
    const { response } = await dialog.showMessageBox(window, {
      type: 'question', title: 'Codex · ChatGPT',
      message: uk ? (retry ? 'Перевірити попереднє скидання лімітів?' : 'Використати одне скидання лімітів?') : (retry ? 'Check the previous usage limit reset?' : 'Use one Usage Limit Reset?'),
      detail: uk ? (retry ? 'Попередній запит міг завершитися. Застосунок перевірить його повторно без витрачання ще одного скидання.' : 'Буде витрачено одне зароблене скидання для доступних лімітів Codex. Скасувати цю дію неможливо. Ліміти спільні для моделей цього облікового запису ChatGPT.') : (retry ? 'The previous request may have completed. This checks the same request without spending another reset.' : 'This spends one earned reset for eligible Codex usage limits. This cannot be undone. Limits are shared across models on this ChatGPT account.'),
      buttons: uk ? ['Скасувати', retry ? 'Перевірити' : 'Використати 1 скидання'] : ['Cancel', retry ? 'Check reset' : 'Use 1 reset'],
      defaultId: 0, cancelId: 0, noLink: true,
    });
    return response === 1;
  });
});

ipcMain.handle('usage:status', () => settings.providers
  .map((p) => ({ id: p.id, name: p.name, ...usageOf(p.id), ...(p.limits?.requestsPerDay ? { requests: { ...requestsToday(p.id), limit: p.limits.requestsPerDay } } : {}) }))
  .filter((u) => u.limit || u.requests));

const budgetNotice = (session, budget, refused = false) => limitNotice(session,
  `This chat reached its token budget: ${spentOf(session.sdkSessionId).toLocaleString('en')} of ${budget.toLocaleString('en')} tokens (Settings → AI → Limits). Raise or remove the budget to continue, or start a new chat.`, refused);
// An assistant message arrives once per content block with the request's usage so far: each request counts once,
// by its message id, with what it added since the last time.
// The tokens a response added since it was last seen (its input, cached or not, and its output so far).
function newTokens(counted, message) {
  const usage = message?.usage;
  if (!usage || !message.id) return 0;
  const total = (usage.input_tokens || 0) + (usage.cache_creation_input_tokens || 0) + (usage.cache_read_input_tokens || 0) + (usage.output_tokens || 0);
  const added = total - (counted.get(message.id) || 0);
  if (added <= 0) return 0;
  counted.set(message.id, total);
  return added;
}
function countSpent(session, event) {
  if (!session.sdkSessionId) return;
  session.counted ||= new Map();
  const added = newTokens(session.counted, event.message);
  if (!added) return;
  addSpent(session.sdkSessionId, added);
  const usage = addUsage(session.aiId, added);
  if (usage) usageChanged();
  if (usage && usage.used >= usage.limit && !session.overUsage) {
    session.overUsage = true;
    limitNotice(session, usageText(providerById(settings, session.aiId)?.name || 'This AI', usage));
    session.interrupt().catch(() => {});
  }
  const budget = session.limitsOf?.()?.chatBudget;
  if (budget && spentOf(session.sdkSessionId) >= budget && !session.overBudget) {
    session.overBudget = true;
    budgetNotice(session, budget);
    session.interrupt().catch(() => {});
  }
}
function publishChatIdentity(session) {
  if (!session.deferred && session.sdkSessionId) send('session:event', { id: session.id, event: {
    type: 'system', subtype: 'chat_replaced', session_id: session.sdkSessionId, store: session.store ?? null,
  } });
}
const chatOperations = new Map();
async function withChatOperation(id, work) {
  if (chatOperations.has(id)) throw new Error('This chat is already preparing its context.');
  const controller = new AbortController();
  chatOperations.set(id, controller);
  try { return await work(controller.signal); }
  finally { if (chatOperations.get(id) === controller) chatOperations.delete(id); }
}
ipcMain.handle('session:send', async (_event, { id, text, attachments }) => {
  try {
    return await withChatOperation(id, async (signal) => {
      let session = sessions.get(id);
      const budget = session?.limitsOf?.()?.chatBudget;
      if (session?.sdkSessionId && budget && spentOf(session.sdkSessionId) >= budget) return budgetNotice(session, budget, true);
      const over = session && overUsage(session.aiId);
      if (over) return limitNotice(session, usageText(providerById(settings, session.aiId)?.name || 'This AI', over), true);
      if (!session) throw new Error('The chat is not running.');
      const compactCommand = /^\s*\/compact(?:\s|$)/.test(text || '');
      if (compactCommand && session.busy) throw new Error('Wait for the answer to finish before compressing.');
      if (compactCommand && !session.sdkSessionId) throw new Error('The chat has no history to compress.');
      if (session.deferred) {
        const next = await createAgent({
          id, cwd: session.cwd, provider: session.provider, resume: session.sdkSessionId,
          store: session.store, permissionMode: session.permissionMode, thinking: session.thinking,
          prepareResume: true, forceCompression: compactCommand, signal,
        });
        if (signal.aborted || sessions.get(id) !== session) { next.close(); throw new Error('Context preparation cancelled.'); }
        sessions.set(id, next);
        session.close();
        session = next;
        if (session.pendingInit) { session.emit(session.pendingInit); session.pendingInit = null; }
        publishChatIdentity(session);
        if (compactCommand) {
          send('session:event', { id, event: { type: 'result', subtype: 'success', is_error: false, result: 'Chat context compressed with Model Loom.' } });
          return { ok: true };
        }
      }
      if (!session.busy && session.sdkSessionId) {
        const usage = await session.contextUsage().catch(() => null);
        const ai = providerById(settings, session.aiId);
        const window = usage?.maxTokens || await aiWindow(ai);
        const extra = Math.ceil(String(text || '').length / 3) + (attachments || []).filter((item) => item.kind === 'image').length * 1600;
        if (!compactCommand && window && extra >= window * 0.65) throw new Error('This message is too large for the selected AI. Split it into smaller messages.');
        const savedFile = !usage && !isCodexChat(session.sdkSessionId) ? findChatFile(session.store, session.sdkSessionId) : null;
        const used = usage?.totalTokens ?? (isCodexChat(session.sdkSessionId)
          ? historyTokens(getCodexHistory().read(session.sdkSessionId)?.messages || [])
          : savedFile ? historyTokens(activeChain(readChat(savedFile))) : 0);
        const threshold = Math.min(ai?.limits?.compactPercent || 80, 80) / 100;
        if (compactCommand || (window && used + extra >= window * threshold)) {
          send('session:event', { id, event: { type: 'multi_progress', agent: 'Model Loom', text: 'Compressing chat context…' } });
          const next = await createAgent({ id, cwd: session.cwd, provider: session.provider, resume: session.sdkSessionId,
            store: session.store, permissionMode: session.permissionMode, thinking: session.thinking, forceCompression: true, signal });
          if (signal.aborted || sessions.get(id) !== session) { next.close(); throw new Error('Context preparation cancelled.'); }
          sessions.set(id, next);
          session.close();
          session = next;
          if (session.pendingInit) { session.emit(session.pendingInit); session.pendingInit = null; }
          publishChatIdentity(session);
        }
      }
      signal.throwIfAborted();
      if (compactCommand) {
        send('session:event', { id, event: { type: 'result', subtype: 'success', is_error: false, result: 'Chat context compressed with Model Loom.' } });
        return { ok: true };
      }
      session.overBudget = false;
      session.overUsage = false;
      session.busy = true;
      return session.send(text, attachments);
    });
  } catch (error) {
    send('session:event', { id, event: { type: 'result', subtype: 'error', is_error: true, result: error.message } });
    return { ok: false, error: error.message };
  }
});
ipcMain.handle('session:interrupt', (_event, { id }) => { chatOperations.get(id)?.abort(); return sessions.get(id)?.interrupt(); });
ipcMain.handle('session:mode', (_event, { id, mode }) => {
  const session = sessions.get(id);
  if (!session) throw new Error('The chat is not running.');
  return session.setPermissionMode(mode);
});
ipcMain.handle('session:thinking', (_event, { id, level }) => sessions.get(id)?.setThinking(level));
ipcMain.handle('settings:thinking', (_event, { level }) => {
  settings = saveSettings({ ...settings, thinking: level });
});

// A finished answer's "Next step: /command" runs by itself, up to `max` steps in a row: 3 unless a project
// sets its own number (0 turns it off there, -1 means no limit: "always allow").
ipcMain.handle('settings:auto-next-step', (_event, { folder, max }) => {
  if (!folder) return settings.autoNextStep || {};
  const value = Number(max) < 0 ? -1 : Math.max(0, Math.min(20, Math.round(Number(max) || 0)));
  const map = { ...(settings.autoNextStep || {}), [folder]: value };
  settings = saveSettings({ ...settings, autoNextStep: map });
  return settings.autoNextStep;
});

// Skills their authors left to the user (disable-model-invocation) start for the agent everywhere: when the
// Skill tool refuses one, Model Loom sends its /command. Projects listed here opted out. Read by the router too.
ipcMain.handle('settings:auto-user-skills', (_event, { folder, on }) => {
  const off = (settings.autoUserSkillsOff || []).filter((item) => item !== folder);
  settings = saveSettings({ ...settings, autoUserSkillsOff: !on && folder ? [...off, folder] : off });
  return settings.autoUserSkillsOff;
});

// Start at login (Settings → General): the macOS login item itself, not a copy in the settings.
ipcMain.handle('app:login-item', (_event, { on } = {}) => {
  if (on !== undefined) app.setLoginItemSettings({ openAtLogin: !!on });
  return app.getLoginItemSettings().openAtLogin;
});

// Compatibility for older renderers: opening a view never warms a model.
ipcMain.handle('server:warm', async () => 'off');

// Answers within a few seconds whether the model server takes requests, so the chat can say
// "Thinking" right after sending instead of looking frozen until the first token.
ipcMain.handle('server:check', async (_event, { provider } = {}) => {
  if (providerById(settings, chatProviderId(settings, provider))?.format === 'codex') return { ok: true, skipped: true };
  const env = buildEnv(withProvider(settings, chatProviderId(settings, provider)));
  const base = env.ANTHROPIC_BASE_URL;
  if (!base) return { ok: true, skipped: true };
  const token = env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY;
  const started = Date.now();
  try {
    const response = await fetch(`${base.replace(/\/+$/, '')}/v1/models`, {
      headers: token ? { Authorization: `Bearer ${token}`, 'x-api-key': token } : {},
      signal: AbortSignal.timeout(4000),
    });
    if (response.status === 401 || response.status === 403) return { ok: false, error: `the server refused the API key (HTTP ${response.status})` };
    return { ok: true, ms: Date.now() - started };
  } catch (error) {
    return { ok: false, error: error.name === 'TimeoutError' ? 'no answer in 4 s' : (error.cause?.code || error.message) };
  }
});
ipcMain.handle('session:permission', (_event, { id, requestId, allow }) => sessions.get(id)?.answerPermission(requestId, allow));
ipcMain.handle('session:answer', (_event, { id, requestId, answers }) => sessions.get(id)?.answerQuestion(requestId, answers));
ipcMain.handle('session:context', async (_event, { id }) => {
  const session = sessions.get(id);
  if (!session) return null;
  if (session.deferred) return savedContext(session.sdkSessionId);
  const usage = await session.contextUsage().catch(() => null);
  saveWindow(settings.providers.find((p) => p.id === session.aiId), usage);
  const result = session.team ? { ...usage, members: session.team.contextUsage(usage) } : usage;
  saveContext(session.sdkSessionId, result);
  return result;
});
ipcMain.handle('context:known', (_event, { provider }) => knownWindow(settings.providers.find((p) => p.id === chatProviderId(settings, provider))));
ipcMain.handle('session:close', (_event, { id }) => {
  chatOperations.get(id)?.abort();
  sessions.get(id)?.close();
  computer?.closeChat(id);
  sessions.delete(id);
});

// Skills: errors go back to the window as { error } so the Skills tab can show them.
const skillCall = (work) => async (_event, args = {}) => {
  try {
    return await work(args);
  } catch (error) {
    return { error: error.message };
  }
};
// "Always" lives in the settings, by kind and id; list results carry it for the window.
const alwaysOf = (kind) => settings.always?.[kind] || [];
function markAlways(kind, result) {
  const mark = (items) => items.map((item) => ({ ...item, always: alwaysOf(kind).includes(item.id) }));
  if (Array.isArray(result)) return mark(result);
  if (result?.items) return { ...result, items: mark(result.items) };
  if (result?.skills) return { ...result, skills: mark(result.skills) };
  return result;
}
function setAlways(kind, id, on) {
  const ids = alwaysOf(kind).filter((item) => item !== id);
  settings = saveSettings({ ...settings, always: { ...settings.always, [kind]: on ? [...ids, id] : ids } });
}
const kindCall = (kind, work) => skillCall(async (args) => markAlways(kind, await work(args)));

// Settings → Skills lists Model Loom's own skills, then Claude Code's (yours and the folder's) for the folder the
// window last listed; every change answers with the same combined list.
let skillsFolder = '';
const claudeWhere = () => ({ configDir: agentEnv().CLAUDE_CONFIG_DIR || path.join(app.getPath('home'), '.claude'),
  cwd: skillsFolder && fs.existsSync(skillsFolder) ? skillsFolder : '' });
const allSkills = () => [...listSkills().map((skill) => ({ ...skill, group: 'Model Loom' })),
  ...listClaudeSkills(claudeWhere()).map((skill) => ({ ...skill, groupNote: settings.claudeDefaults === false ? 'Loads only with Standard Claude Code plugins and skills on (Settings → General).' : '' }))];
const skillMd = (id) => path.join(claudeSkillFolder(claudeWhere(), id).dir, 'SKILL.md');
ipcMain.handle('skills:list', kindCall('skills', ({ cwd } = {}) => { skillsFolder = cwd || ''; return allSkills(); }));

// Settings → Plugins: what Claude Code loads for a folder besides Model Loom's own skills (read-only).
const pluginsFor = (cwd) => {
  const result = listPlugins({ cwd: cwd && fs.existsSync(cwd) ? cwd : '',
    configDir: agentEnv().CLAUDE_CONFIG_DIR || path.join(app.getPath('home'), '.claude'), pluginDir: ensurePlugin() });
  for (const source of result.sources) {
    for (const item of [...source.skills, ...(source.agentItems || [])]) {
      item.selected = (settings.externalContext || []).includes(item.file);
      item.runtimeSlash = `loom-selected:${externalName(item)}`;
    }
  }
  return result;
};
ipcMain.handle('plugins:list', (_event, { cwd }) => {
  try { return pluginsFor(cwd); } catch (error) { return { error: error.message }; }
});
ipcMain.handle('plugins:select', (_event, { cwd, file, selected }) => {
  const known = pluginsFor(cwd).sources.flatMap(source => [...source.skills, ...(source.agentItems || [])]);
  if (!known.some(item => item.file === file)) return { error: 'Unknown skill or agent' };
  const next = (settings.externalContext || []).filter(item => item !== file);
  settings = saveSettings({ ...settings, externalContext: selected ? [...next, file] : next });
  return { externalContext: settings.externalContext };
});
// Opens only a folder the list itself named, never a path from the window.
ipcMain.handle('plugins:open', (_event, { cwd, dir }) => {
  const known = pluginsFor(cwd).sources.map((source) => source.dir);
  return known.includes(dir) ? shell.openPath(fs.existsSync(dir) ? dir : path.dirname(dir)) : 'Unknown folder';
});
ipcMain.handle('skills:always', kindCall('skills', ({ id, always }) => { setAlways('skills', id, always); return allSkills(); }));
ipcMain.handle('skills:toggle', kindCall('skills', ({ id, enabled }) => {
  if (isClaudeSkill(id)) setClaudeSkillEnabled(claudeWhere(), id, enabled);
  else setSkillEnabled(id, enabled);
  return allSkills();
}));
ipcMain.handle('skills:read', skillCall(({ id }) => ({ text: isClaudeSkill(id) ? fs.readFileSync(skillMd(id), 'utf8') : readSkill(id) })));
ipcMain.handle('skills:save', kindCall('skills', ({ id, text }) => {
  if (!isClaudeSkill(id)) saveSkill(id, text);
  else if (!skillMeta(text).description) throw new Error('SKILL.md needs a front matter block with name and description.');
  else fs.writeFileSync(skillMd(id), text);
  return allSkills();
}));
// Settings → Skills → "Create new skills in Claude Code": new skills go to ~/.claude/skills, shared with Claude Code.
ipcMain.handle('skills:create', kindCall('skills', ({ id }) => {
  if (settings.newSkillsInClaude) createClaudeSkill(claudeWhere(), id);
  else createSkill(id);
  return allSkills();
}));
ipcMain.handle('settings:new-skills-in-claude', (_event, { on }) => {
  settings = saveSettings({ ...settings, newSkillsInClaude: !!on });
  return settings.newSkillsInClaude;
});
ipcMain.handle('skills:remove', kindCall('skills', async ({ id }) => {
  if (isClaudeSkill(id)) await shell.trashItem(path.dirname(skillMd(id)));
  else await removeSkill(id);
  return allSkills();
}));
ipcMain.handle('skills:import-cline', kindCall('skills', async () => ({ ...(await importFromCline(settings.lastFolder)), skills: allSkills() })));
ipcMain.handle('skills:open-folder', skillCall(() => {
  if (!settings.newSkillsInClaude) return openSkillsFolder();
  const dir = path.join(claudeWhere().configDir, 'skills');
  fs.mkdirSync(dir, { recursive: true });
  return shell.openPath(dir);
}));

ipcMain.handle('rules:list', kindCall('rules', () => listRules()));
ipcMain.handle('rules:always', kindCall('rules', ({ id, always }) => { setAlways('rules', id, always); return listRules(); }));
ipcMain.handle('rules:toggle', kindCall('rules', ({ id, enabled }) => setRuleEnabled(id, enabled)));
ipcMain.handle('rules:read', skillCall(({ id }) => ({ text: readRule(id) })));
ipcMain.handle('rules:save', kindCall('rules', ({ id, text }) => saveRule(id, text)));
ipcMain.handle('rules:create', kindCall('rules', ({ id }) => createRule(id)));
ipcMain.handle('rules:remove', kindCall('rules', ({ id }) => removeRule(id)));
ipcMain.handle('rules:import-cline', kindCall('rules', () => importClineRules(settings.lastFolder)));
ipcMain.handle('rules:open-folder', skillCall(() => openRulesFolder()));

// Right panel.
const computerName = (() => {
  try {
    return execFileSync('scutil', ['--get', 'ComputerName'], { encoding: 'utf8' }).trim();
  } catch {
    return os.hostname();
  }
})();
ipcMain.handle('env:info', () => ({ computer: computerName, home: app.getPath('home') }));
ipcMain.handle('git:changes', (_event, { cwd, base }) => gitChanges(cwd, base ?? undefined).catch(() => ({ isRepo: false, added: 0, removed: 0, files: [] })));
ipcMain.handle('git:diff', (_event, { cwd, file, base }) => gitDiff(cwd, file, base || '').catch((error) => `Could not read the diff: ${error.message}`));
ipcMain.handle('files:list', (_event, { root, relative }) => {
  try {
    return listFolder(root, relative);
  } catch (error) {
    return { error: error.message };
  }
});
ipcMain.handle('files:search', (_event, { root, query }) => searchCode(root, query).catch(() => []));
ipcMain.handle('files:preview', (_event, { root, relative }) => {
  try {
    return readPreview(root, relative);
  } catch (error) {
    return { kind: 'error', error: error.message };
  }
});
// Audio and video of a project play from desk-media://file/<token>: a token per file the chat asked for (inside its
// folder), so the page reaches no other file. Served with byte ranges, which the players need to seek.
const MEDIA_TYPES = {
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.m4v': 'video/mp4',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.flac': 'audio/flac', '.ogg': 'audio/ogg', '.opus': 'audio/ogg', '.m4a': 'audio/mp4', '.aac': 'audio/aac',
};
const mediaFiles = new Map();   // token → absolute path
protocol.registerSchemesAsPrivileged([{ scheme: 'desk-media', privileges: { stream: true, supportFetchAPI: true, secure: true, standard: true } }]);
function serveMedia(request) {
  const full = mediaFiles.get(new URL(request.url).pathname.slice(1));
  if (!full || !fs.existsSync(full)) return new Response('not found', { status: 404 });
  const size = fs.statSync(full).size;
  const type = MEDIA_TYPES[path.extname(full).toLowerCase()] || 'application/octet-stream';
  const range = /bytes=(\d*)-(\d*)/.exec(request.headers.get('range') || '');
  if (!range || size === 0) {
    return new Response(Readable.toWeb(fs.createReadStream(full)), { headers: { 'Content-Type': type, 'Content-Length': String(size), 'Accept-Ranges': 'bytes' } });
  }
  let start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
  let end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
  if (start >= size || start > end) return new Response('', { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
  return new Response(Readable.toWeb(fs.createReadStream(full, { start, end })), {
    status: 206,
    headers: { 'Content-Type': type, 'Content-Length': String(end - start + 1), 'Content-Range': `bytes ${start}-${end}/${size}`, 'Accept-Ranges': 'bytes' },
  });
}
ipcMain.handle('files:media', (_event, { root, relative }) => {
  try {
    const full = resolveInside(root, relative);
    const stat = fs.statSync(full);
    const type = MEDIA_TYPES[path.extname(full).toLowerCase()];
    if (!type || !stat.isFile()) return null;
    const token = Buffer.from(full).toString('base64url');
    mediaFiles.set(token, full);
    return { url: `desk-media://file/${token}?v=${Math.round(stat.mtimeMs)}`, kind: type.split('/')[0], mediaType: type, size: stat.size };
  } catch {
    return null;
  }
});
ipcMain.handle('files:open', (_event, { root, relative }) => shell.openPath(resolveInside(root, relative)));
ipcMain.handle('files:reveal', (_event, { root, relative }) => shell.showItemInFolder(resolveInside(root, relative)));
ipcMain.handle('files:save-copy', async (_event, { root, relative }) => {
  try {
    const source = resolveInside(root, relative);
    if (!fs.statSync(source).isFile()) return { error: 'Choose a file to save a copy.' };
    const result = await dialog.showSaveDialog({ defaultPath: path.basename(source) });
    if (result.canceled || !result.filePath) return { canceled: true };
    if (path.resolve(result.filePath) !== path.resolve(source)) await fs.promises.copyFile(source, result.filePath);
    return { path: result.filePath };
  } catch (error) { return { error: error.message }; }
});

ipcMain.handle('browser:bounds', (_event, rect) => browser.setBounds(rect));
ipcMain.handle('browser:navigate', (_event, { url }) => browser.navigate(url));
ipcMain.handle('browser:back', () => browser.back());
ipcMain.handle('browser:forward', () => browser.forward());
ipcMain.handle('browser:reload', () => browser.reload());

// The terminal knows the command claude: Anthropic's Claude Code that Model Loom carries (unchanged), linked from
// Model Loom's own folder, so it runs there without installing anything. Last on PATH: a Claude Code the user
// installed comes first.
function claudeOnPath() {
  try {
    const file = createRequire(import.meta.url).resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/${claudeBinaryName}`)
      .replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2');
    // Windows: a symlink needs administrator rights; the binary's own folder goes on PATH instead.
    if (process.platform === 'win32') return path.dirname(file);
    const bin = path.join(app.getPath('userData'), 'bin');
    const link = path.join(bin, 'claude');
    fs.mkdirSync(bin, { recursive: true });
    let current = null;
    try { current = fs.readlinkSync(link); } catch { /* none yet */ }
    if (current !== file) {
      fs.rmSync(link, { force: true });
      fs.symlinkSync(file, link);
    }
    return bin;
  } catch {
    return null;
  }
}
// The environment with Claude Code's folder last on PATH. Windows names the variable Path: a second key named PATH
// next to it would leave the child with one of the two, so the folder goes into the key the environment has.
function withClaudeOnPath(base = process.env) {
  const bin = claudeOnPath();
  if (!bin) return base;
  const env = { ...base };
  const key = Object.keys(env).find((name) => name.toUpperCase() === 'PATH') || 'PATH';
  env[key] = env[key] ? `${env[key]}${path.delimiter}${bin}` : bin;
  return env;
}
// A Claude account for the chats of an AI with no address and no key. Model Loom has no sign-in of its own: the user
// runs Claude Code's own `claude auth login` in the terminal, which finishes on Anthropic's page. Model Loom never
// reads, stores or passes on the credentials; it only asks Claude Code (`auth status`) whether someone is signed in,
// with the config folder the chats use, and lists the models Claude Code offers that account.
function claudeBinary() {
  return createRequire(import.meta.url).resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/${claudeBinaryName}`)
    .replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2');
}
function claudeAccountEnv() {
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (/^ANTHROPIC_/.test(name) || name === 'CLAUDE_CODE_OAUTH_TOKEN') delete env[name];
  const dir = agentEnv().CLAUDE_CONFIG_DIR;
  if (dir) env.CLAUDE_CONFIG_DIR = dir;
  else delete env.CLAUDE_CONFIG_DIR;
  return env;
}
const claudeStatus = () => new Promise((resolve) => {
  execFile(claudeBinary(), ['auth', 'status', '--json'], { env: claudeAccountEnv(), timeout: 20_000 }, (error, stdout) => {
    try {
      const status = JSON.parse(stdout);
      resolve({
        loggedIn: !!status.loggedIn,
        email: status.email || status.account?.email || '',
        plan: status.subscriptionType || status.account?.subscriptionType || '',
      });
    } catch {
      resolve({ loggedIn: false, error: error?.message || 'no answer from Claude Code' });
    }
  });
});
ipcMain.handle('claude:status', () => claudeStatus());
// The bundled Codex owns OAuth, callback handling, refresh and native keyring storage.
// Expose fixed account operations only, never arbitrary RPC or token-bearing responses.
function getCodexAccount() {
  if (!codexAccount) {
    codexAccount = new CodexAccount({
      home: path.join(app.getPath('userData'), 'codex'),
      openExternal: url => shell.openExternal(url),
    });
    codexAccount.on('changed', status => {
      codexUsage.accountChanged(status);
      send('codex:account-changed', status);
    });
    codexAccount.on('limits', params => codexUsage.update(params));
  }
  return codexAccount;
}
for (const [channel, method] of [['status', 'status'], ['login', 'login'], ['cancel', 'cancel'], ['logout', 'logout'], ['models', 'models']]) {
  ipcMain.handle(`codex:${channel}`, async event => {
    if (!window || event.sender !== window.webContents) return { ok: false, error: 'Account access is only available in the main window.' };
    try {
      const result = await getCodexAccount()[method]();
      if (method !== 'logout' || !result.ok) return result;
      const codexIds = new Set(settings.providers.filter(p => p.format === 'codex').map(p => p.id));
      for (const [id, session] of sessions) {
        if (codexIds.has(session.aiId)) { session.close(); sessions.delete(id); }
        else if (session.team) session.team.abort();
      }
      codexRuntime?.close();
      const removed = removeAccountAis(p => p.format === 'codex');
      send('codex:account-changed', { ...result.status, settings, removed });
      return { ...result, settings, removed };
    }
    catch (error) { return { ok: false, loggedIn: false, error: error.message }; }
  });
}
ipcMain.handle('codex:add-models', async (event, selected) => {
  if (!window || event.sender !== window.webContents) return { error: 'Account access is only available in the main window.' };
  try {
    const catalog = await getCodexAccount().models();
    const result = addCodexModels(settings, catalog, selected);
    settings = saveSettings(result.settings);
    return { ok: true, settings, added: result.added };
  } catch (error) { return { error: error.message }; }
});
// Signed out: the AIs that went through the account (no address, no key: the ones Add models… makes) cannot answer
// any more, so they leave the list, with the Multi AI teams they broke up; the default moves to an AI still there.
const accountAi = (p) => !p.baseUrl && !p.apiKey && !['openai', 'codex'].includes(p.format);
function removeAccountAis(matches = accountAi) {
  const providers = settings.providers.filter((p) => !matches(p));
  if (providers.length === settings.providers.length) return 0;
  const removed = settings.providers.length - providers.length;
  const next = { ...settings, providers, multis: pruneMultis(settings.multis, providers) };
  settings = saveSettings({ ...next, activeProvider: knownProvider(next, settings.activeProvider) ? settings.activeProvider : providers[0]?.id || '' });
  return removed;
}
// Sign out (Settings → AI): Claude Code's own `claude auth logout`, with the config folder the chats use.
ipcMain.handle('claude:logout', () => new Promise((resolve) => {
  execFile(claudeBinary(), ['auth', 'logout'], { env: claudeAccountEnv(), timeout: 30_000 }, async () => {
    const status = await claudeStatus();
    planCache = null;
    usageChanged();
    if (status.loggedIn) return resolve({ ok: false, error: 'Claude Code is still signed in.' });
    const removed = removeAccountAis();
    resolve({ ok: true, removed, settings });
  });
}));
// The models Claude Code offers this account (Default, Opus, Sonnet, Haiku and fixed versions), asked from Claude
// Code itself, which starts and stops without a message. Kept for ten minutes.
let claudeModels = null;
ipcMain.handle('claude:models', async () => {
  if (claudeModels && Date.now() - claudeModels.at < 600_000) return claudeModels.list;
  const abortController = new AbortController();
  let release;
  const hold = new Promise((resolve) => { release = resolve; });
  const run = query({
    prompt: (async function* idle() { await hold; })(),
    options: { env: claudeAccountEnv(), cwd: app.getPath('home'), abortController, pathToClaudeCodeExecutable: claudeBinary() },
  });
  (async () => { try { for await (const _ of run); } catch { /* stopped below */ } })();
  try {
    const models = await Promise.race([
      run.supportedModels(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Claude Code did not answer in 30 s')), 30_000)),
    ]);
    const list = models.map((m) => ({ value: m.value, resolved: m.resolvedModel || '', name: m.displayName || m.value, description: m.description || '' }));
    claudeModels = { at: Date.now(), list };
    return list;
  } catch (error) {
    return { error: error.message };
  } finally {
    release();
    abortController.abort();
  }
});
// The plan limits of the account Claude Code is signed in to: the 5-hour session, the weekly and the per-model
// windows, as Claude shows them, read through Claude Code's own /usage (Agent SDK). Model Loom never sees the
// credentials. The SDK marks that call experimental, so when it changes the plan simply shows nothing. Kept for a
// minute; a rate_limit_event in a chat, or a new sign-in, asks again.
let planCache = null;
let planReading = null;            // the read in progress: callers at the same time share it (one claude process)
const PLAN_WINDOWS = { five_hour: 'Session limit', seven_day: 'Weekly · all models', seven_day_opus: 'Weekly · Opus', seven_day_sonnet: 'Weekly · Sonnet', seven_day_oauth_apps: 'Weekly · apps' };
function claudePlanLimits() {
  if (planCache && Date.now() - planCache.at < 60_000) return Promise.resolve(planCache.value);
  planReading ||= readClaudePlan().finally(() => { planReading = null; });
  return planReading;
}
async function readClaudePlan() {
  const abortController = new AbortController();
  let release;
  const hold = new Promise((resolve) => { release = resolve; });
  const run = query({
    prompt: (async function* idle() { await hold; })(),
    options: { env: claudeAccountEnv(), cwd: app.getPath('home'), abortController, pathToClaudeCodeExecutable: claudeBinary() },
  });
  (async () => { try { for await (const _ of run); } catch { /* stopped below */ } })();
  let value = { available: false, windows: [] };
  try {
    const read = run.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
    if (typeof read === 'function') {
      const data = await Promise.race([read.call(run, { skipBehaviors: true }), new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 30_000))]);
      const limits = data?.rate_limits;
      const windows = [];
      const add = (label, w) => {
        if (w && typeof w.utilization === 'number') windows.push({ label, percent: Math.max(0, Math.min(100, Math.round(w.utilization))), resetsAt: Date.parse(w.resets_at) || 0 });
      };
      for (const [key, label] of Object.entries(PLAN_WINDOWS)) add(label, limits?.[key]);
      for (const w of limits?.model_scoped || []) add(`Weekly · ${w.display_name}`, w);
      const extra = limits?.extra_usage;
      if (extra?.is_enabled && typeof extra.utilization === 'number') {
        windows.push({ label: 'Extra usage', percent: Math.round(extra.utilization), resetsAt: 0, detail: extra.monthly_limit ? `${extra.used_credits ?? 0} of ${extra.monthly_limit} ${extra.currency || ''}`.trim() : '' });
      }
      value = { available: !!data?.rate_limits_available && windows.length > 0, plan: data?.subscription_type || '', windows };
    }
  } catch { /* not signed in, no access, or the call changed */ } finally {
    release();
    abortController.abort();
  }
  planCache = { at: Date.now(), value };
  return value;
}

// `claude auth login` or `claude auth logout` typed in a panel terminal: Claude Code is asked every few seconds, for five
// minutes, whether the sign-in finished (or ended); then the window shows (or hides) the account in Settings → AI.
const typedLines = new Map();          // terminal id → what was typed on the current line
let loginWatch = null;
// signedIn: what the command typed is waiting for (true after login, false after logout). When it comes, the window
// shows or hides the account and the plan's limits are read again (none, once signed out).
function watchLogin(signedIn = true) {
  clearInterval(loginWatch);
  const started = Date.now();
  loginWatch = setInterval(async () => {
    const status = await claudeStatus();
    const done = !!status.loggedIn === signedIn;
    if (!done && Date.now() - started < 300_000) return;
    clearInterval(loginWatch);
    if (!done) return;
    if (signedIn) send('claude:signed-in', status);
    else {
      const removed = removeAccountAis();
      send('claude:signed-out', { removed, settings });
    }
    planCache = null;
    if (signedIn) await claudePlanLimits().catch(() => null);
    usageChanged();
  }, signedIn ? 4000 : 2000);
}
function noteTyped(id, data) {
  let line = typedLines.get(id) || '';
  for (const ch of String(data)) {
    if (ch === '\r' || ch === '\n') {
      if (/\bclaude(\.exe)?\s+(auth\s+)?login\b|^\s*\/login\b/i.test(line)) watchLogin(true);
      else if (/\bclaude(\.exe)?\s+(auth\s+)?logout\b|^\s*\/logout\b/i.test(line)) watchLogin(false);
      line = '';
    } else if (ch === '\x7f' || ch === '\b') line = line.slice(0, -1);
    else if (ch >= ' ') line += ch;
  }
  typedLines.set(id, line.slice(-200));
}
ipcMain.handle('terminal:open', (_event, { id, cwd, cols, rows }) => {
  // The terminal signs in to the config the chats use, so claude auth login there is the account the chats get.
  const env = { ...withClaudeOnPath() };
  const dir = agentEnv().CLAUDE_CONFIG_DIR;
  if (dir) env.CLAUDE_CONFIG_DIR = dir;
  return openTerminal({
    id, cwd, cols, rows, env,
    onData: (data) => send('terminal:data', { id, data }),
    onExit: (code) => send('terminal:exit', { id, code }),
  });
});
ipcMain.handle('terminal:write', (_event, { id, data }) => {
  noteTyped(id, data);
  return writeTerminal(id, data);
});
ipcMain.handle('terminal:resize', (_event, { id, cols, rows }) => resizeTerminal(id, cols, rows));
ipcMain.handle('terminal:close',(_event, { id }) => closeTerminal(id));

// Run on a shell block in a chat answer: the user's own click runs it once in the chat's folder, in a login shell
// like the terminal's. Output is capped and the run stops after 10 minutes; Stop ends it sooner.
const shellRuns = new Map();
const SHELL_OUTPUT_MAX = 512 * 1024;
ipcMain.handle('shell:run', (_event, { id, cwd, command }) => new Promise((resolve) => {
  const dir = cwd && fs.existsSync(cwd) ? cwd : os.homedir();
  // Windows runs the block in PowerShell, as the panel's terminal does.
  const [shellBin, shellArgs] = process.platform === 'win32'
    ? ['powershell.exe', ['-NoLogo', '-NoProfile', '-Command', command]] : [process.env.SHELL || '/bin/zsh', ['-lc', command]];
  const child = spawn(shellBin, shellArgs, {
    cwd: dir, env: withClaudeOnPath(), stdio: ['ignore', 'pipe', 'pipe'],
  });
  shellRuns.set(id, child);
  let output = '';
  let cut = false;
  const take = (chunk) => {
    if (output.length < SHELL_OUTPUT_MAX) output += chunk.toString('utf8');
    else cut = true;
  };
  child.stdout.on('data', take);
  child.stderr.on('data', take);
  const timer = setTimeout(() => child.kill('SIGTERM'), 10 * 60_000);
  const done = (code, signal, error) => {
    clearTimeout(timer);
    shellRuns.delete(id);
    resolve({ code, signal, cwd: dir, output: (error ? `${error.message}\n` : '') + output.slice(0, SHELL_OUTPUT_MAX) + (cut ? '\n[output cut]' : '') });
  };
  child.on('error', (error) => done(null, null, error));
  child.on('close', (code, signal) => done(code, signal));
}));
ipcMain.handle('shell:stop', (_event, { id }) => { shellRuns.get(id)?.kill('SIGTERM'); });

// The first thing the user wrote in a chat. The SDK finds it only near the start of the file, so a chat
// whose first message carries an image (its data is one long line) comes back without one and would be
// named by its latest prompt. Read forward to the first user message instead; it never changes, so it is
// cached once found.
const firstPrompts = new Map();
const FIRST_PROMPT_SCAN = 16 * 1024 * 1024;
function firstPromptOf(store, cwd, sessionId) {
  const configDir = store || path.join(app.getPath('home'), '.claude');
  const file = path.join(configDir, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${sessionId}.jsonl`);
  if (firstPrompts.has(file)) return firstPrompts.get(file);
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch { return null; }
  let found = null;
  try {
    let offset = 0;
    let carry = Buffer.alloc(0);         // a line not finished in the blocks read so far
    while (found === null && offset < FIRST_PROMPT_SCAN) {
      const block = Buffer.alloc(1024 * 1024);
      const read = fs.readSync(fd, block, 0, block.length, offset);
      if (!read) break;
      offset += read;
      let buffer = Buffer.concat([carry, block.subarray(0, read)]);
      let newline;
      while (found === null && (newline = buffer.indexOf(10)) >= 0) {
        const line = buffer.subarray(0, newline).toString('utf8');
        buffer = buffer.subarray(newline + 1);
        if (!line.includes('"type":"user"')) continue;
        try {
          const entry = JSON.parse(line);
          if (entry.type !== 'user' || entry.isMeta || entry.parent_tool_use_id) continue;
          const content = entry.message?.content;
          const texts = typeof content === 'string' ? [content] : (content || []).filter((b) => b.type === 'text').map((b) => b.text);
          const text = texts.find((s) => s.trim() && !s.startsWith('<'));
          if (text) found = text.replace(/\n\nAttached:\n[\s\S]*$/, '').replace(/\s+/g, ' ').trim().slice(0, 200) || null;
        } catch { /* not a chat line */ }
      }
      carry = buffer;
    }
  } finally {
    fs.closeSync(fd);
  }
  if (found) firstPrompts.set(file, found);
  return found;
}

// When a chat last had a message. The file's own time is not it: Claude Code appends bookkeeping lines
// (cost-state and the like) to a chat it only opens. Read from the end, cached by the file's size.
const messageTimes = new Map();
// What the start of a chat file (512 KB: a long first prompt, or one with images, comes before the line that names the program) says, read once per file: the chat a fork was made from (the SDK writes
// forkedFrom: { sessionId, messageUuid } on the fork's first line) and the program that started it ("entrypoint":
// "sdk-ts" for Model Loom and other SDK apps, "cli" or "claude-desktop" for Claude Code).
const chatHeads = new Map();
const chatFile = (store, cwd, sessionId) => path.join(store || path.join(app.getPath('home'), '.claude'), 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${sessionId}.jsonl`);
function chatHead(store, cwd, sessionId) {
  const file = chatFile(store, cwd, sessionId);
  if (chatHeads.has(file)) return chatHeads.get(file);
  let head;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const buffer = Buffer.alloc(512 * 1024);
      const text = buffer.subarray(0, fs.readSync(fd, buffer, 0, buffer.length, 0)).toString('utf8');
      head = {
        forkedFrom: /"forkedFrom":\{"sessionId":"([0-9a-f-]{36})"/.exec(text)?.[1] || null,
        entrypoint: /"entrypoint":"([^"]+)"/.exec(text)?.[1] || null,
      };
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;                         // not there (yet): asked again next time
  }
  chatHeads.set(file, head);
  return head;
}
const forkedFromOf = (store, cwd, sessionId) => chatHead(store, cwd, sessionId)?.forkedFrom || null;

// Model Loom's chat or Claude Code's: started here (the SDK), kept in Model Loom's own config folder, or run here
// at least once (a Claude Code chat continued in Model Loom).
function originOf(store, cwd, folder, sessionId) {
  const own = agentEnv().CLAUDE_CONFIG_DIR;
  if (own && store === own) return 'agent-desk';
  const entry = (chatHead(store, cwd, sessionId) || chatHead(store, folder, sessionId))?.entrypoint;
  return entry === 'sdk-ts' ? 'agent-desk' : 'claude-code';
}

function lastMessageTime(store, cwd, sessionId) {
  const configDir = store || path.join(app.getPath('home'), '.claude');
  const file = path.join(configDir, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${sessionId}.jsonl`);
  let size;
  try { size = fs.statSync(file).size; } catch { return null; }
  const cached = messageTimes.get(file);
  if (cached?.size === size) return cached.time;
  let time = null;
  const fd = fs.openSync(file, 'r');
  try {
    let end = size;
    let carry = Buffer.alloc(0);         // the start of a line cut by the block edge, as bytes
    while (end > 0 && time === null) {
      const start = Math.max(0, end - 65536);
      const block = Buffer.alloc(end - start);
      fs.readSync(fd, block, 0, block.length, start);
      let buffer = Buffer.concat([block, carry]);
      const cut = start > 0 ? buffer.indexOf(10) : -1;
      carry = cut >= 0 ? buffer.subarray(0, cut) : Buffer.alloc(0);
      if (cut >= 0) buffer = buffer.subarray(cut + 1);
      else if (start > 0) { carry = buffer; end = start; continue; }
      const lines = buffer.toString('utf8').split('\n');
      for (let i = lines.length - 1; i >= 0 && time === null; i--) {
        if (!/"type":"(user|assistant)"/.test(lines[i])) continue;
        try {
          const entry = JSON.parse(lines[i]);
          if ((entry.type === 'user' || entry.type === 'assistant') && entry.timestamp) time = Date.parse(entry.timestamp) || null;
        } catch { /* a partial line */ }
      }
      end = start;
    }
  } finally {
    fs.closeSync(fd);
  }
  messageTimes.set(file, { size, time });
  return time;
}

// A chat file that exists but holds no user or assistant message (only Claude Code's own bookkeeping lines).
function isEmptyChat(store, cwd, sessionId) {
  const configDir = store || path.join(app.getPath('home'), '.claude');
  const file = path.join(configDir, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${sessionId}.jsonl`);
  try { return !CHAT_MESSAGE.test(fs.readFileSync(file, 'utf8')); } catch { return false; }
}
const CHAT_MESSAGE = /"type"\s*:\s*"(user|assistant)"/;

// Every chat in the recent folders, newest first, each with the folder it belongs to.
// Model Loom's own config first, then ~/.claude: its chats from Claude Desktop and Claude Code stay in
// the list and reopen with the config they were saved in. A chat in both (copied over) shows once.
ipcMain.handle('history:all', async () => {
  const own = agentEnv().CLAUDE_CONFIG_DIR || '';
  const stores = own ? [own, ''] : [''];
  const seen = new Set();
  const all = [];
  const add = (store, info, folder) => {
    if (seen.has(info.sessionId)) return;
    seen.add(info.sessionId);
    const time = lastMessageTime(store, info.cwd || folder, info.sessionId) ?? lastMessageTime(store, folder, info.sessionId);
    // A file with no message is not a chat: what a closing Claude Code writes after the chat was deleted.
    if (time === null && [info.cwd || folder, folder].some((cwd) => isEmptyChat(store, cwd, info.sessionId))) return;
    const firstPrompt = info.firstPrompt || firstPromptOf(store, info.cwd || folder, info.sessionId) || firstPromptOf(store, folder, info.sessionId) || undefined;
    const forkedFrom = forkedFromOf(store, info.cwd || folder, info.sessionId) || forkedFromOf(store, folder, info.sessionId) || undefined;
    const origin = originOf(store, info.cwd || folder, folder, info.sessionId);
    const usedHere = !!settings.chatProviders?.[info.sessionId];
    all.push({ ...info, firstPrompt, forkedFrom, origin, usedHere, lastModified: time || info.lastModified, cwd: folder, store });
  };
  for (const store of stores) {
    await withConfigDir(async () => {
      for (const folder of settings.recentFolders || []) {
        for (const info of await listSessions({ dir: folder, limit: 60 }).catch(() => [])) add(store, info, folder);
      }
    }, store);
  }
  // Claude Code's chats of every project, not only the folders opened here (the Claude app and the terminal work in
  // folders Model Loom never saw); throwaway sessions in temporary folders are left out.
  await withConfigDir(async () => {
    for (const info of await listSessions({ limit: 400 }).catch(() => [])) {
      const cwd = info.cwd || '';
      if (!cwd || /^\/(private\/)?(tmp|var\/folders)\/|\/scratch-workspaces\/|\/scratchpad(\/|$)/.test(cwd)) continue;
      add('', info, cwd);
    }
  }, '');
  all.push(...getCodexHistory().list());
  // A fork stays with the chat it was made from: a fork of a Claude Code chat used here copies that chat's
  // "entrypoint", and would otherwise move to the Claude Code section, away from its parent, until it runs here.
  const byId = new Map(all.map((info) => [info.sessionId, info]));
  for (let changed = true; changed;) {
    changed = false;
    for (const info of all) {
      const parent = byId.get(info.forkedFrom);
      if (!parent || info.usedHere || info.origin === 'agent-desk' || (parent.origin !== 'agent-desk' && !parent.usedHere)) continue;
      info.usedHere = true;
      changed = true;
    }
  }
  return all.sort((a, b) => b.lastModified - a.lastModified).slice(0, 500);
});

// Chat list actions. Archive is a tag in the session file; delete moves the file to the Trash.
const setList = (name, id, on) => {
  const ids = (settings[name] || []).filter((item) => item !== id);
  settings = saveSettings({ ...settings, [name]: on ? [id, ...ids] : ids });
  return settings[name];
};
ipcMain.handle('chats:rename', (_event, { sessionId, title, cwd, store }) => isCodexChat(sessionId) ? getCodexHistory().update(sessionId, { title }) : withConfigDir(() => renameSession(sessionId, title, { dir: cwd }), store));
ipcMain.handle('chats:archive', (_event, { sessionId, cwd, archived, store }) =>
  isCodexChat(sessionId) ? getCodexHistory().update(sessionId, { archived }) : withConfigDir(() => tagSession(sessionId, archived ? 'archived' : null, { dir: cwd }), store));
// A new chat with the transcript up to and including `upToMessageId` (all of it when absent).
ipcMain.handle('chats:fork', async (_event, { sessionId, cwd, store, upToMessageId, title }) => {
  if (!isCodexChat(sessionId)) return withConfigDir(() => forkSession(sessionId, { dir: cwd, upToMessageId, title }), store);
  const saved = getCodexHistory().read(sessionId);
  if (!saved) throw new Error('Codex chat not found');
  const point = upToMessageId ? saved.messages.find(m => m.uuid === upToMessageId) : null;
  if (upToMessageId && !point?.nativeTurnId) throw new Error('This message cannot be used as a Codex fork point.');
  const client = getCodexRuntime();
  await client.connect();
  const result = await client.request('thread/fork', { threadId: sessionId.slice(6), ...(point ? { lastTurnId: point.nativeTurnId } : {}), excludeTurns: true });
  const forkId = `codex-${result.thread.id}`;
  let messages = saved.messages;
  if (point) {
    const end = messages.findLastIndex(m => m.nativeTurnId === point.nativeTurnId);
    messages = messages.slice(0, end + 1);
  }
  getCodexHistory().save({ ...saved, sessionId: forkId, title: title || saved.title, archived: false, forkedFrom: sessionId, messages, lastModified: Date.now() });
  rememberChatProvider(forkId, settings.chatProviders?.[sessionId]);
  return { sessionId: forkId };
});
// A chat's file in a config folder, wherever its project folder is.
function findChatFile(store, sessionId) {
  const configDir = store === undefined ? agentEnv().CLAUDE_CONFIG_DIR : store;
  const projects = path.join(configDir || path.join(app.getPath('home'), '.claude'), 'projects');
  for (const project of fs.existsSync(projects) ? fs.readdirSync(projects) : []) {
    const file = path.join(projects, project, `${sessionId}.jsonl`);
    if (fs.existsSync(file)) return file;
  }
  return null;
}

const archiveChat = (sessionId, store, cwd) => (isCodexChat(sessionId)
  ? Promise.resolve().then(() => getCodexHistory().update(sessionId, { archived: true }))
  : withConfigDir(() => tagSession(sessionId, 'archived', { dir: cwd }), store)).catch(() => {});

// A GPT (Codex) chat as a new Claude Code chat in the default config folder, with its title.
function claudeFromCodex(sessionId) {
  const saved = getCodexHistory().read(sessionId);
  if (!saved) throw new Error('Codex chat not found');
  const configDir = agentEnv().CLAUDE_CONFIG_DIR || path.join(app.getPath('home'), '.claude');
  return writeClaudeChat(configDir, { messages: saved.messages, cwd: saved.cwd, title: saved.title });
}

// A disposable Claude-format fork is the interchange for both engines. Originals are never rewritten.
async function prepareChatResume({ sessionId, cwd, store, ai, force, signal }) {
  signal?.throwIfAborted();
  const sourceCodex = isCodexChat(sessionId);
  const targetCodex = ai?.format === 'codex';
  const targetWindow = await aiWindow(ai);
  signal?.throwIfAborted();
  if (!targetWindow && !force && sourceCodex === targetCodex) return { resume: sessionId, store };
  let fork = null;
  let forkStore = store;
  let file;
  try {
    if (sourceCodex) {
      // Existing Codex threads can resume directly unless an explicit compression is required.
      if (targetCodex && !force && targetWindow && historyTokens(getCodexHistory().read(sessionId)?.messages || []) <= targetWindow * 0.65) return { resume: sessionId, store };
      const converted = claudeFromCodex(sessionId);
      fork = converted.sessionId;
      file = converted.file;
      forkStore = undefined;
    } else {
      file = findChatFile(store, sessionId);
      if (!file) throw new Error('The chat file was not found.');
      const needsCompression = force || !targetWindow || historyTokens(activeChain(readChat(file))) > targetWindow * 0.65;
      if (needsCompression) {
        fork = (await withConfigDir(() => forkSession(sessionId, { dir: cwd }), store)).sessionId;
        file = findChatFile(store, fork);
      } else if (!targetCodex) return { resume: sessionId, store };
    }
    if (!file) throw new Error('The chat fork was not found.');
    await fitChat(file, { targetWindow, force, transcript: sourceCodex ? getCodexHistory().file(sessionId) : findChatFile(store, sessionId),
      ask: (request) => askAi(ai.id, request), signal });
    signal?.throwIfAborted();
    if (targetCodex) {
      const seed = await codexSeed(fork || sessionId, cwd, forkStore, ai);
      seed.from = sessionId;
      return { seed, store: 'codex', changed: true };
    }
    return { resume: fork || sessionId, store: forkStore, changed: !!fork };
  } catch (error) {
    if (fork && file) fs.rmSync(file, { force: true });
    throw error;
  }
}

// A Claude chat's history for a new Codex thread: what the model reads (the chat's active chain, at most half the
// model's window) and what the window shows (the whole history, as for the Claude chat).
async function codexSeed(sessionId, cwd, store, ai) {
  const file = findChatFile(store, sessionId);
  if (!file) throw new Error('The chat file was not found.');
  const items = codexItems(activeChain(readChat(file)));
  const times = lineTimes(store, cwd, sessionId);
  const messages = (await withConfigDir(() => getSessionMessages(sessionId, { dir: cwd }), store))
    .map((m) => ({ type: m.type, uuid: m.uuid, message: m.message, time: times.get(m.uuid)?.time || 0, response: times.get(m.uuid)?.response || '' }));
  const info = await withConfigDir(() => getSessionInfo(sessionId, { dir: cwd }), store).catch(() => null);
  const firstPrompt = info?.firstPrompt || '';
  return { items, messages, title: info?.customTitle || info?.summary || '', firstPrompt, from: sessionId };
}

// A Codex model's context window: its limit, what its threads last reported, or 0 when unknown.
const codexWindows = new Map();       // Codex model → the window its threads report
function knownCodexWindow(ai) {
  if (ai?.limits?.contextWindow) return ai.limits.contextWindow;
  if (codexWindows.has(ai?.model)) return codexWindows.get(ai.model);
  for (const [id, provider] of Object.entries(settings.chatProviders || {}).reverse()) {
    if (provider !== ai?.id || !isCodexChat(id)) continue;
    const window = getCodexHistory().read(id)?.tokenUsage?.modelContextWindow;
    if (window) return window;
  }
  return 0;
}

// One request to Claude Code itself (the Claude login, no server address): no tools, no project settings, not saved.
async function askClaudeCode(env, model, { system, prompt, maxTokens, signal }) {
  const abortController = new AbortController();
  const stop = () => abortController.abort();
  signal?.addEventListener('abort', stop, { once: true });
  try {
    const run = query({
      prompt,
      options: {
        env: { ...env, CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(maxTokens) }, model, cwd: app.getPath('home'), abortController,
        pathToClaudeCodeExecutable: claudeBinary(), systemPrompt: system, tools: [], maxTurns: 1, settingSources: [], persistSession: false,
      },
    });
    for await (const message of run) {
      if (message.type !== 'result') continue;
      if (message.subtype !== 'success' || message.is_error) throw new Error(message.result || message.errors?.join(' ') || `Claude: ${message.subtype}`);
      return message.result || '';
    }
    throw new Error('Claude gave no answer.');
  } finally {
    signal?.removeEventListener('abort', stop);
  }
}

// One request to a Codex model on a throwaway thread: no tools, nothing saved; the window it reports is kept.
async function askCodex(ai, { system, prompt, signal }) {
  const client = getCodexRuntime();
  await client.connect();
  if (!(await client.status()).loggedIn) throw new Error('Sign in with ChatGPT in Settings → AI first.');
  const { thread } = await client.request('thread/start', {
    model: ai.model, cwd: app.getPath('home'), ephemeral: true, sandbox: 'read-only', approvalPolicy: 'never', developerInstructions: system,
    config: { 'features.shell_tool': false, 'features.unified_exec': false, 'features.multi_agent': false, 'features.code_mode': false,
      'features.image_generation': false, mcp_servers: {}, 'skills.include_instructions': false, web_search: 'disabled' },
  });
  const texts = [];
  let finish;
  const done = new Promise((resolve, reject) => { finish = { resolve, reject }; });
  done.catch(() => {});
  let turnId = null;
  const onNotification = ({ method, params: p = {} }) => {
    if (p.threadId !== thread.id) return;
    if (method === 'item/completed' && p.item?.type === 'agentMessage') texts.push(p.item.text || '');
    if (method === 'thread/tokenUsage/updated' && p.tokenUsage?.modelContextWindow) codexWindows.set(ai.model, p.tokenUsage.modelContextWindow);
    if (method === 'turn/completed') {
      if (p.turn.status === 'completed') finish.resolve();
      else finish.reject(new Error(p.turn.error?.message || `Codex: the request ${p.turn.status}.`));
    }
  };
  const onRequest = (message) => {
    if (message.params?.threadId !== thread.id) return;
    client.write(message.method.includes('requestApproval') && !message.method.includes('permissions')
      ? { id: message.id, result: { decision: 'decline' } } : { id: message.id, error: { code: -32601, message: 'No tools in this request.' } });
  };
  const onClosed = (reason) => finish.reject(new Error(reason));
  const onAbort = () => {
    finish.reject(new Error('Stopped'));
    if (turnId) client.request('turn/interrupt', { threadId: thread.id, turnId }).catch(() => {});
  };
  client.on('notification', onNotification);
  client.on('request', onRequest);
  client.on('closed', onClosed);
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    signal?.throwIfAborted();
    turnId = (await client.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: prompt }], model: ai.model })).turn.id;
    await done;
    return texts.join('\n\n');
  } finally {
    signal?.removeEventListener('abort', onAbort);
    client.off('notification', onNotification);
    client.off('request', onRequest);
    client.off('closed', onClosed);
    client.request('thread/unsubscribe', { threadId: thread.id }).catch(() => {});
  }
}

// One request to an AI outside any chat, through the same relays and limits its chats use: its server's
// /v1/messages, or Claude Code (the Claude login) or Codex (the ChatGPT account) when it has no server.
async function askAi(providerId, { system, prompt, maxTokens, signal }) {
  const ai = providerById(settings, providerId);
  if (ai?.format === 'codex') return askCodex(ai, { system, prompt, signal });
  const { env, model } = await providerRun(providerId);
  if (!env.ANTHROPIC_BASE_URL) return askClaudeCode(env, model, { system, prompt, maxTokens, signal });
  const key = env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN;
  const response = await fetch(`${env.ANTHROPIC_BASE_URL.replace(/\/+$/, '')}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', ...(key && { 'x-api-key': key, authorization: `Bearer ${key}` }) },
    body: JSON.stringify({ model, max_tokens: Math.min(maxTokens, Number(env.CLAUDE_CODE_MAX_OUTPUT_TOKENS) || Infinity), system, messages: [{ role: 'user', content: prompt }] }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(Number(env.API_TIMEOUT_MS) || 600_000)].filter(Boolean)),
  });
  const json = await response.json().catch(() => null);
  if (!response.ok) throw new Error(json?.error?.message || `The server answered ${response.status}.`);
  return (json?.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
}

// Compress for an AI (compress.js): a fork of the chat whose resumed context is a summary made by that AI, part by
// part, and the newest turns. The original chat stays as it is. One run per chat; chats:compress-stop ends it.
// contextWindow (Custom context…) replaces the AI's own limit for this compression only.
// The server's active window (Unsloth status / llama.cpp per-slot props), then its model catalog.
async function detectContext(ai) {
  return (await contextWindows.read(ai, { refresh: true }))?.tokens || null;
}
// The window to compress for: the AI's limit; for Codex what its threads report (one short request asks when no
// thread has yet); Claude through its login 200k (1M for a [1m] model); a server what it says.
async function aiWindow(ai) {
  if (ai.limits?.contextWindow) return ai.limits.contextWindow;
  if (ai.format === 'codex') {
    return knownCodexWindow(ai) || await askCodex(ai, { system: 'Answer with one word.', prompt: 'Say OK.' }).then(() => codexWindows.get(ai.model) || 0, () => 0);
  }
  if (!ai.baseUrl) return /\[1m\]/i.test(ai.model || '') ? 1_000_000 : 200_000;
  return detectContext(ai);
}

const compressions = new Map();       // source session id → AbortController
ipcMain.handle('chats:compress', async (_event, { sessionId, cwd, store, provider, title, contextWindow: custom }) => {
  const ai = providerById(settings, provider);
  if (!ai) return { ok: false, error: 'This AI no longer exists.' };
  if (compressions.has(sessionId)) return { ok: false, error: 'This chat is already being compressed.' };
  const codexSource = isCodexChat(sessionId);
  const transcript = codexSource ? getCodexHistory().read(sessionId) && getCodexHistory().file(sessionId) : findChatFile(store, sessionId);
  if (!transcript) return { ok: false, error: 'The chat file was not found.' };
  const controller = new AbortController();
  compressions.set(sessionId, controller);
  let fork = null;
  // A GPT chat's fork is a Claude Code chat in the default config folder; a compressed chat for a GPT model goes
  // on as a Codex thread when it is opened (createAgent).
  const forkStore = codexSource ? undefined : store;
  try {
    const contextWindow = Number(custom) > 0 ? Number(custom) : await aiWindow(ai);
    if (!contextWindow) return { ok: false, error: `${ai.name} does not say its context window; set it in Settings → AI → Limits, or use Custom context.` };
    // The fork comes first and shows in the chat list at once; the compaction is written into it, never into the original.
    const forkTitle = `${title || 'Chat'} (${ai.name})`;
    if (codexSource) {
      fork = claudeFromCodex(sessionId).sessionId;
      await withConfigDir(() => renameSession(fork, forkTitle, { dir: cwd }), forkStore);
    } else fork = (await withConfigDir(() => forkSession(sessionId, { dir: cwd, title: forkTitle }), store)).sessionId;
    rememberChatProvider(fork, ai.id);      // reopened later, it runs on the AI it was compressed for
    send('chats:compress-progress', { sessionId, fork, step: 0, total: 0, store: forkStore ?? null });
    const file = findChatFile(forkStore, fork);
    const result = await compressFile(file, {
      transcript, targetWindow: contextWindow, compressorWindow: contextWindow, signal: controller.signal,
      ask: (request) => askAi(ai.id, request),
      onProgress: ({ step, total }) => send('chats:compress-progress', { sessionId, fork, step, total, store: forkStore ?? null }),
    });
    return { ok: true, sessionId: fork, store: forkStore ?? null, ...result };
  } catch (error) {
    const file = fork && findChatFile(forkStore, fork);
    if (file) await shell.trashItem(file).catch(() => fs.rmSync(file, { force: true }));
    if (fork && settings.chatProviders?.[fork]) {
      const { [fork]: _gone, ...chatProviders } = settings.chatProviders;
      settings = saveSettings({ ...settings, chatProviders });
    }
    return controller.signal.aborted ? { ok: false, stopped: true } : { ok: false, error: error.message };
  } finally {
    compressions.delete(sessionId);
  }
});
ipcMain.handle('chats:compress-stop', (_event, { sessionId }) => compressions.get(sessionId)?.abort());
ipcMain.handle('chats:unread', (_event, { sessionId, unread }) => setList('unread', sessionId, unread));
ipcMain.handle('chats:delete', async (_event, { sessionId, store }) => {
  if (isCodexChat(sessionId)) {
    for (const [id, session] of sessions) if (session.sdkSessionId === sessionId) { session.close(); computer?.closeChat(id); sessions.delete(id); }
    getComputer().forgetChat(sessionId);
    const client = getCodexRuntime();
    await client.connect();
    await client.request('thread/delete', { threadId: sessionId.slice(6) });
    await shell.trashItem(getCodexHistory().file(sessionId));
    setList('pinned', sessionId, false);
    setList('unread', sessionId, false);
    return;
  }
  if (!/^[0-9a-f-]{36}$/.test(sessionId)) throw new Error('Invalid session id');
  const configDir = store === undefined ? agentEnv().CLAUDE_CONFIG_DIR : store;
  const projects = path.join(configDir || path.join(app.getPath('home'), '.claude'), 'projects');
  for (const [id, session] of sessions) {
    if (session.sdkSessionId !== sessionId) continue;
    session.close();
    computer?.closeChat(id);
    sessions.delete(id);
  }
  getComputer().forgetChat(sessionId);
  const files = () => (fs.existsSync(projects) ? fs.readdirSync(projects) : []).map((project) => path.join(projects, project, `${sessionId}.jsonl`)).filter((file) => fs.existsSync(file));
  for (const file of files()) {
    await shell.trashItem(file);
    const subagents = file.slice(0, -'.jsonl'.length);
    if (fs.existsSync(subagents)) await shell.trashItem(subagents);
  }
  // Claude Code, closing, writes its last lines (last-prompt, cost-state) and so brings the file back without a
  // single message; such a file is removed, a chat with messages is never touched.
  for (const ms of [1000, 3000, 8000]) {
    setTimeout(() => {
      for (const file of files()) {
        try { if (!CHAT_MESSAGE.test(fs.readFileSync(file, 'utf8'))) fs.rmSync(file); } catch { /* gone or busy: the list hides it anyway */ }
      }
    }, ms);
  }
  setList('pinned', sessionId, false);
  setList('unread', sessionId, false);
});

// Settings → General → Storage. The app's cache: Chromium's caches (pages, compiled code, GPU shaders) and the
// warm-up templates of chats, all rebuilt as needed. Model Loom's chats: every chat file it started (or keeps in
// its own config folder), with the folder of its subagents; Claude Code's chats are not counted or touched.
const CACHE_DIRS = ['Cache', 'Code Cache', 'GPUCache', 'DawnGraphiteCache', 'DawnWebGPUCache', 'GPUPersistentCache', 'GraphiteDawnCache',
  'Shared Dictionary', 'blob_storage', 'VideoDecodeStats', 'warm-templates', path.join('Partitions', 'agent-desk-browser', 'Cache'),
  path.join('Partitions', 'agent-desk-browser', 'Code Cache'), path.join('Partitions', 'agent-desk-browser', 'GPUCache')];
function sizeOf(target) {
  try {
    const stat = fs.lstatSync(target);
    if (!stat.isDirectory()) return stat.size;
    return fs.readdirSync(target).reduce((sum, name) => sum + sizeOf(path.join(target, name)), 0);
  } catch {
    return 0;
  }
}
function agentDeskChats() {
  const home = path.join(app.getPath('home'), '.claude');
  const own = agentEnv().CLAUDE_CONFIG_DIR;
  const chats = [];
  for (const [configDir, ownStore] of [[home, false], ...(own && own !== home ? [[own, true]] : []), ...(appConfigDir() !== own && appConfigDir() !== home ? [[appConfigDir(), true]] : [])]) {
    const projects = path.join(configDir, 'projects');
    for (const project of fs.existsSync(projects) ? fs.readdirSync(projects) : []) {
      const dir = path.join(projects, project);
      if (!fs.statSync(dir).isDirectory()) continue;
      for (const file of fs.readdirSync(dir).filter((f) => /^[0-9a-f-]{36}\.jsonl$/.test(f))) {
        const full = path.join(dir, file);
        if (!ownStore) {
          const fd = fs.openSync(full, 'r');
          const buffer = Buffer.alloc(512 * 1024);
          const text = buffer.subarray(0, fs.readSync(fd, buffer, 0, buffer.length, 0)).toString('utf8');
          fs.closeSync(fd);
          if (/"entrypoint":"([^"]+)"/.exec(text)?.[1] !== 'sdk-ts') continue;
        }
        const id = file.slice(0, -6);
        const extra = path.join(dir, id);
        chats.push({ id, file: full, extra: fs.existsSync(extra) ? extra : null, configDir, project });
      }
    }
  }
  return [...chats, ...getCodexHistory().list(undefined, { includeHidden: true }).map(chat => ({
    id: chat.sessionId, file: getCodexHistory().file(chat.sessionId), extra: null, configDir: getCodexHistory().root, project: 'codex', native: true,
  }))];
}
function storageInfo() {
  const userData = app.getPath('userData');
  const chats = agentDeskChats();
  return {
    cache: CACHE_DIRS.reduce((sum, dir) => sum + sizeOf(path.join(userData, dir)), 0),
    chats: { count: chats.length, bytes: chats.reduce((sum, c) => sum + sizeOf(c.file) + (c.extra ? sizeOf(c.extra) : 0), 0) },
  };
}
ipcMain.handle('storage:info', () => storageInfo());
// Once, after the move from Agent Desk: which API keys could not be carried over (to enter again in Settings → AI).
ipcMain.handle('app:migration', () => {
  const result = migration;
  migration = null;
  return result;
});
ipcMain.handle('storage:clear-cache', async () => {
  const before = storageInfo().cache;
  for (const ses of [electronSession.defaultSession, electronSession.fromPartition('persist:agent-desk-browser')]) {
    await ses.clearCache();
    await ses.clearCodeCaches({});
    await ses.clearStorageData({ storages: ['shadercache', 'cachestorage'] });
  }
  const templates = path.join(app.getPath('userData'), 'warm-templates');
  for (const name of fs.existsSync(templates) ? fs.readdirSync(templates) : []) fs.rmSync(path.join(templates, name), { recursive: true, force: true });
  const info = storageInfo();
  return { ...info, freed: Math.max(0, before - info.cache) };
});
// All of Model Loom's chats go to the Trash in one folder ("Model Loom chats <date>"), so they can be put back.
// The running ones are closed first.
ipcMain.handle('storage:delete-chats', async () => {
  for (const session of sessions.values()) session.close();
  getComputer().forgetChats();
  sessions.clear();
  const chats = agentDeskChats();
  if (!chats.length) return { ...storageInfo(), deleted: 0 };
  const now = new Date();
  const two = (n) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())} ${two(now.getHours())}-${two(now.getMinutes())}`;
  const bundle = path.join(app.getPath('userData'), `Model Loom chats ${stamp}`);
  if (chats.some(chat => chat.native)) {
    const client = getCodexRuntime();
    await client.connect();
    for (const chat of chats.filter(c => c.native)) await client.request('thread/delete', { threadId: chat.id.slice(6) });
  }
  for (const chat of chats) {
    const into = path.join(bundle, path.basename(chat.configDir), chat.project);
    fs.mkdirSync(into, { recursive: true });
    fs.renameSync(chat.file, path.join(into, path.basename(chat.file)));
    if (chat.extra) fs.renameSync(chat.extra, path.join(into, chat.id));
  }
  await shell.trashItem(bundle);
  const gone = new Set(chats.map((c) => c.id));
  const keep = (list) => (list || []).filter((id) => !gone.has(id));
  settings = saveSettings({
    ...settings,
    pinned: keep(settings.pinned),
    unread: keep(settings.unread),
    chatProviders: Object.fromEntries(Object.entries(settings.chatProviders || {}).filter(([id]) => !gone.has(id))),
  });
  chatHeads.clear();
  return { ...storageInfo(), deleted: chats.length, settings };
});

// Settings → Licenses: the list scripts/licenses.mjs writes, and the license files Electron ships in the app
// (in development they are in node_modules/electron/dist).
ipcMain.handle('licenses:info', () => JSON.parse(fs.readFileSync(path.join(here, 'licenses.json'), 'utf8')));
ipcMain.handle('licenses:open', (_event, { which }) => {
  const name = { electron: 'LICENSE', chromium: 'LICENSES.chromium.html' }[which];
  if (!name) return;
  const packaged = path.join(process.resourcesPath, which === 'electron' ? 'LICENSE.electron.txt' : name);
  const dev = path.join(here, '..', 'node_modules', 'electron', 'dist', name);
  return shell.openPath(fs.existsSync(packaged) ? packaged : dev);
});

const OPENERS = { terminal: 'Terminal', vscode: 'Visual Studio Code', cursor: 'Cursor' };
// Windows: the editors by their command on PATH (code, cursor), the terminal as Windows Terminal or else PowerShell.
const WINDOWS_OPENERS = { vscode: 'code', cursor: 'cursor' };
const onPath = (command) => {
  try { execFileSync('where.exe', [command], { stdio: 'ignore' }); return true; } catch { return false; }
};
ipcMain.handle('open:apps', () => Object.entries(OPENERS)
  .filter(([key, name]) => key === 'terminal' || (process.platform === 'win32' ? onPath(WINDOWS_OPENERS[key]) : fs.existsSync(`/Applications/${name}.app`)))
  .map(([key]) => key));
// A file (the Changes pane's menu) opens in the editors; Terminal and Finder get its folder, so a script is not run.
ipcMain.handle('open:in', (_event, { target, folder: item }) => {
  if (!fs.existsSync(item)) throw new Error(`No folder ${item}`);
  const folder = fs.statSync(item).isDirectory() ? item : path.dirname(item);
  if (target === 'finder') return shell.openPath(folder);
  if (!OPENERS[target]) throw new Error(`Unknown app ${target}`);
  if (process.platform !== 'win32') return execFileSync('open', ['-a', OPENERS[target], target === 'terminal' ? folder : item]);
  const detached = (command, args) => spawn(command, args, { cwd: folder, detached: true, stdio: 'ignore', shell: command !== 'wt.exe' && command !== 'powershell.exe' }).unref();
  if (target !== 'terminal') return detached(WINDOWS_OPENERS[target], [`"${item}"`]);   // through cmd: quoted for spaces
  if (onPath('wt.exe')) return detached('wt.exe', ['-d', folder]);
  spawn('cmd.exe', ['/c', 'start', '', 'powershell.exe', '-NoExit'], { cwd: folder, detached: true, stdio: 'ignore' }).unref();
});

ipcMain.handle('chats:pin', (_event, { sessionId, pinned }) => {
  const ids = (settings.pinned || []).filter((id) => id !== sessionId);
  settings = saveSettings({ ...settings, pinned: pinned ? [sessionId, ...ids] : ids });
  return settings.pinned;
});

ipcMain.handle('history:list', async (_event, { cwd }) =>
  [...await withConfigDir(() => listSessions({ dir: cwd, limit: 50 })).catch(() => []), ...getCodexHistory().list(cwd)]);

// A reopened chat shows when each message was sent and, under each answer, how long it took and in how many steps,
// as it did live. The SDK's messages carry neither, so they come from the chat file: the time of every line and,
// for the model's messages, the id of the API response it belongs to (one response is one step).
function lineTimes(store, cwd, sessionId) {
  const configDir = (store === undefined ? agentEnv().CLAUDE_CONFIG_DIR : store) || path.join(app.getPath('home'), '.claude');
  const times = new Map();
  let text;
  try { text = fs.readFileSync(path.join(configDir, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${sessionId}.jsonl`), 'utf8'); } catch { return times; }
  for (const line of text.split('\n')) {
    if (!line.includes('"timestamp"')) continue;
    try {
      const entry = JSON.parse(line);
      if (entry.uuid && entry.timestamp) times.set(entry.uuid, { time: Date.parse(entry.timestamp), response: entry.message?.id || '' });
    } catch { /* a line still being written */ }
  }
  return times;
}
ipcMain.handle('history:messages', async (_event, { sessionId, cwd, store }) => {
  if (isCodexChat(sessionId)) return getCodexHistory().read(sessionId)?.messages || [];
  const messages = await withConfigDir(() => getSessionMessages(sessionId, { dir: cwd }), store).catch(() => []);
  const times = lineTimes(store, cwd, sessionId);
  return messages.map((m) => ({ ...m, time: times.get(m.uuid)?.time || 0, response: times.get(m.uuid)?.response || '' }));
});

// A chat's task list as Claude Code keeps it: one JSON file per task in <config>/tasks/<session id>/. It
// outlives compaction, which drops the TaskCreate calls from the history the chat is rebuilt from.
ipcMain.handle('tasks:list', (_event, { sessionId, store }) => {
  if (!/^[\w-]+$/.test(sessionId || '')) return [];
  const configDir = (store === undefined ? agentEnv().CLAUDE_CONFIG_DIR : store) || path.join(app.getPath('home'), '.claude');
  const dir = path.join(configDir, 'tasks', sessionId);
  let files;
  try { files = fs.readdirSync(dir).filter((file) => file.endsWith('.json')); } catch { return []; }
  return files.map((file) => {
    try { return JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')); } catch { return null; }
  }).filter((task) => task?.id && task.status !== 'deleted')
    .map(({ id, subject, activeForm, status }) => ({ id: String(id), subject, activeForm, status }))
    .sort((a, b) => Number(a.id) - Number(b.id) || a.id.localeCompare(b.id));
});

// The window from the tray, the Dock or a second start: shown again, or made again if it is gone.
function showWindow() {
  if (!window || window.isDestroyed()) return createWindow();
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

// The tray icon (the menu bar on macOS): Model Loom keeps running there when its window is closed. Its menu opens
// the window or quits; on Windows a click on the icon opens the window too.
let tray = null;
let quitting = false;
const TRAY_LABELS = {
  en: ['Open Model Loom', 'Quit Model Loom'], uk: ['Відкрити Model Loom', 'Вийти з Model Loom'],
  de: ['Model Loom öffnen', 'Model Loom beenden'], es: ['Abrir Model Loom', 'Salir de Model Loom'],
  fr: ['Ouvrir Model Loom', 'Quitter Model Loom'], it: ['Apri Model Loom', 'Esci da Model Loom'],
  pl: ['Otwórz Model Loom', 'Zamknij Model Loom'], pt: ['Abrir Model Loom', 'Sair do Model Loom'],
  ko: ['Model Loom 열기', 'Model Loom 종료'], tr: ["Model Loom'u aç", "Model Loom'dan çık"],
};
function trayMenu() {
  const [open, quit] = TRAY_LABELS[settings?.language] || TRAY_LABELS.en;
  return Menu.buildFromTemplate([
    { label: open, click: showWindow },
    ...(['darwin', 'win32'].includes(process.platform) ? [{ label: `${computerTexts(settings?.language).tray} (${computerStopLabel})`, click: stopComputerUse }] : []),
    { type: 'separator' },
    { label: quit, click: () => { quitting = true; app.quit(); } },
  ]);
}
function createTray() {
  const size = process.platform === 'darwin' ? 18 : 16;
  const image = nativeImage.createFromPath(path.join(here, 'renderer', 'icon.png')).resize({ width: size, height: size });
  tray = new Tray(image);
  tray.setToolTip('Model Loom');
  tray.setContextMenu(trayMenu());
  if (process.platform !== 'darwin') tray.on('click', showWindow);
}
app.on('before-quit', () => { quitting = true; computer?.close(); globalShortcut.unregisterAll(); if (contextsWrite) writeContexts();codexAccount?.close(); codexRuntime?.close(); });

// One copy at a time: starting it again brings the open window forward.
if (!app.requestSingleInstanceLock()) app.quit();
app.on('second-instance', showWindow);

// Started from the Dock or Finder, a macOS app gets PATH=/usr/bin:/bin:/usr/sbin:/sbin, and the agent's shell
// inherits it: node, npm, brew, python from Homebrew are "command not found". Take PATH from the user's login
// shell, as Terminal would have it (path_helper, ~/.zprofile, ~/.zshrc); keep the usual places as a fallback.
function loadLoginPath() {
  if (process.platform !== 'darwin') return;
  const current = (process.env.PATH || '').split(':').filter(Boolean);
  let login = [];
  try {
    const output = execFileSync(process.env.SHELL || '/bin/zsh', ['-ilc', 'printf "__PATH__%s__PATH__" "$PATH"'],
      { encoding: 'utf8', timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'] });
    login = (/__PATH__(.*)__PATH__/.exec(output)?.[1] || '').split(':').filter(Boolean);
  } catch { /* a slow or broken shell profile: the fallback below still adds the usual places */ }
  const fallback = ['/opt/homebrew/bin', '/opt/homebrew/sbin', '/usr/local/bin', path.join(os.homedir(), '.local', 'bin')];
  process.env.PATH = [...new Set([...login, ...current, ...fallback])].join(':');
}
loadLoginPath();

app.whenReady().then(() => {
  // Requests a day are counted in the pacing proxy; the ring and Settings → Usage hear of each one.
  setPaceStore(path.join(app.getPath('userData'), 'requests-today.json'), () => usageChanged());
  try { migration = migrateLegacyKeys(app, safeStorage); } catch (error) { console.error('Model Loom: could not move the API keys:', error); }
  settings = loadSettings();
  // Folders from before the date was kept get one, so the folder order is stable from now on.
  if ((settings.recentFolders || []).some((f) => !settings.folderAdded?.[f]) && settings.recentFolders.length) {
    const [newest] = settings.recentFolders;
    settings.recentFolders = settings.recentFolders.slice(1);
    rememberFolder(newest);
  }
  setTemplateDir(path.join(app.getPath('userData'), 'warm-templates'));
  protocol.handle('desk-media', serveMedia);
  createWindow();
  createTray();
  if (['darwin', 'win32'].includes(process.platform) && !globalShortcut.register(computerShortcut, stopComputerUse)) console.warn('Computer Use: emergency shortcut unavailable; use Stop in the chat or tray menu.');
  app.on('activate', showWindow);
});

app.on('window-all-closed', () => {
  for (const session of sessions.values()) session.close();
  computer?.closeChats();
  sessions.clear();
  closeAllTerminals();
  if (process.platform !== 'darwin') app.quit();
});
