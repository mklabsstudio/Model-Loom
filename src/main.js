import { sizeOf as messageSize, trimMarks } from './trim-history.js';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { app, BrowserWindow, clipboard, ClipboardItem, dialog, globalShortcut, ipcMain, Menu, nativeImage, net, Notification, powerMonitor, powerSaveBlocker, protocol, safeStorage, session as electronSession, shell, Tray } from 'electron';
import { forkSession, getSessionInfo, getSessionMessages, listSessions, query, renameSession, tagSession } from '@anthropic-ai/claude-agent-sdk';
import { agentBaseUrl, CONTEXT_WINDOW_HEADER, MAX_THINKING_HEADER, OLD_THINKING_HEADER, REPLY_CAP, REPLY_ROOM_HEADER, setSpeedLog, setTemplateDir, trimsHistory } from './relay.js';
import { COMPACT_SHARE_HEADER } from './relay-compact.js';
import { chatModelProblem, mediaKind, modelListing, openaiBaseUrl } from './openai.js';
import { pacedBaseUrl, requestsToday, setPaceStore } from './pace.js';
import { copyLegacyData, migrateLegacyKeys } from './migrate.js';
import { AgentSession, claudeBinaryName, persistentThinking } from './sessions.js';
import { CodexAccount, codexAccountEnv } from './codex-account.js';
import { CodexHistory, isCodexChat } from './codex-history.js';
import { codexQueryFactory } from './codex-query.js';
import { sweepCopies } from './multi-weave-copy.js';
import { skillCatalog } from './codex-tools.js';
import { CodexUsage } from './codex-usage.js';
import { ClaudePlan, eventWindows } from './claude-plan.js';
import { activeChain, chatFileHas, compressFile, readChat, TOO_LONG } from './compress.js';
import { ChatTextIndex, findInTexts } from './chat-search.js';
import { historyDetailsServer, recallHistory } from './history-recall.js';
import { recentTalk } from './multi-panel.js';
import { nativeAdvisorModel } from './multi-advisor.js';
import { historyImageServer } from './history-images.js';
import { coalesce } from './coalesce.js';
import { listedChatFolder } from './chat-folder.js';
import { lineTimes } from './line-times.js';
import { withNotices } from './chat-notices.js';
import { claudeEntries, codexItems, findRollout, historyTokens, rolloutMessages, writeClaudeChat } from './transcript.js';
import { activeSessionFor, continueChat, conversationFor, prepareCodexItems, visibleChats } from './chat-continuity.js';
import { coldHistory, COMPACTED_IN_PLACE, fitChat, fitChatInPlace, isContextOverflow, restoreCompactedHistory, trimChatFile } from './context-compression.js';
import { deferredSession } from './deferred-session.js';
import {
  addCodexModels, buildEnv, chatProviderId, claudeVersionName, firstChatProvider, followsClaudeAlias, knownProvider, renameClaudeAliases, reorder, limitEnv, limitsPrompt, loadSettings, multiById, parseEnvText, providerById, pruneMultis, saveSettings, thinkingCapOf, growthLimitsOf, upsertMulti, upsertProvider, withProvider,
} from './settings.js';
import { CUSTOM_TEMPLATE, markedProcessesSync, MultiTeam, noScreenshots, ROLES, ruleFits } from './multi.js';
import { ImageTool } from './images.js';
import { MediaTool } from './media.js';
import {
  alwaysSkillsPrompt, createSkill, ensurePlugin, importFromCline, listSkills, openSkillsFolder, readSkill, removeSkill, saveSkill, setSkillEnabled,
} from './skills.js';
import { describeFile, folderForBranch, gitChanges, gitDiff, gitInfo, listFolder, readPreview, resolveInside, searchCode } from './workspace.js';
import { PanelBrowser } from './browser.js';
import { PageChecker } from './page-check.js';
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
import { economyReminder, ECONOMY_MEMBER } from './economy.js';
import { appMenuTemplate } from './app-menu.js';
import { delegatesIn, matchTeamChats } from './team-backfill.js';
import { ContextWindows, runtimeTokenLimits } from './context.js';
import { RELEASES_PAGE, REPO_PAGE, Updates } from './updates.js';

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
const pageChecker = new PageChecker();
let computer;
const computerShortcut = process.platform === 'win32' ? 'Control+Alt+Escape' : 'Command+Shift+Escape';
const computerStopLabel = process.platform === 'win32' ? 'Ctrl+Alt+Esc' : '⌘⇧Esc';
function getComputer() {
  const grantsFile = path.join(app.getPath('userData'), 'computer-grants.json');
  return computer ||= new ComputerUseHost({
    cursor: new ComputerUseCursor(),
    notice: new ComputerUseNotice({ text: () => {
      const text = computerTexts(settings?.language);
      return { message: text.notice, stop: text.stop, shortcut: computerStopLabel, language: text.language };
    }, stop: stopComputerUse }),
    activeChanged: () => updateTray(),
    saved: {
      load: () => fs.existsSync(grantsFile) ? JSON.parse(fs.readFileSync(grantsFile, 'utf8')) : {},
      save: data => fs.writeFileSync(grantsFile, JSON.stringify(data), { mode: 0o600 }),
    },
    binary: app.isPackaged ? path.join(process.resourcesPath, 'computer-use', process.platform === 'win32' ? 'computer-use.exe' : 'computer-use')
      : path.join(here, '..', 'build', 'computer-use', `${process.platform}-${process.arch}`, process.platform === 'win32' ? 'computer-use.exe' : 'computer-use'),
    approve: async (target, signal) => {
      if (signal.aborted) return 'deny';
      notifyComputerApproval(target.name);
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

// Settings → General → Summary and next steps / iOS Simulator: text added to a new chat's system prompt.
const SUMMARY_PROMPT = `# Summary and next steps
When a reply finishes a task (work was done: files changed, commands run, something built or checked), end it with two short parts:
**Summary** - 1-3 lines: what was done and what the result is.
**Next steps** - 1-3 short suggestions of what the user may want to do next, most useful first.
Skip both in a reply that only answers a question, asks the user something or is a few lines long.`;
const IOS_SIMULATOR_PROMPT = `# iOS Simulator (macOS)
You may build, run and check iOS apps in the iOS Simulator with Xcode's command-line tools:
- Devices: \`xcrun simctl list devices available\`; start one with \`xcrun simctl boot "<name or UDID>"\` and \`open -a Simulator\`.
- Build: \`xcodebuild -scheme <scheme> -destination 'platform=iOS Simulator,name=<device>' -derivedDataPath build/sim build\` (\`-project\` or \`-workspace\` when needed; \`xcodebuild -list\` names the schemes).
- Install and run: \`xcrun simctl install booted <path/App.app>\`, \`xcrun simctl launch --console-pty booted <bundle id>\`; stop with \`xcrun simctl terminate booted <bundle id>\`.
- See the screen: \`xcrun simctl io booted screenshot /tmp/sim.png\`, then open the file to look at it. Logs: \`xcrun simctl spawn booted log stream --predicate 'process == "<App>"'\` (with a timeout).
- Other: \`xcrun simctl openurl booted <url>\`, \`xcrun simctl ui booted appearance dark|light\`, \`xcrun simctl privacy booted grant <service> <bundle id>\`.
- Taps, typing and gestures: use Computer Use on the Simulator window when it is available; otherwise ask the user.
Check a change in the running app (a screenshot you opened) before saying it works.`;
// The extra prompt parts the settings turn on, for a chat started now.
const settingsPrompt = () => [
  settings.summaryNextSteps !== false && SUMMARY_PROMPT,
  process.platform === 'darwin' && settings.iosSimulator && IOS_SIMULATOR_PROMPT,
].filter(Boolean).join('\n\n');

// Settings → General → Keep computer awake: while a chat works (the window reports it), the system does not go to
// sleep and the display stays on, so macOS does not lock the screen either (prevent-app-suspension let the display
// sleep and lock); on battery power only with Keep awake on battery. Closing the lid still sleeps.
let chatsWorking = false;
let awakeBlocker = null;
function updateKeepAwake() {
  const want = chatsWorking && settings.keepAwake !== false && (settings.keepAwakeOnBattery || !powerMonitor.isOnBatteryPower());
  if (want && awakeBlocker === null) awakeBlocker = powerSaveBlocker.start('prevent-display-sleep');
  if (!want && awakeBlocker !== null) {
    powerSaveBlocker.stop(awakeBlocker);
    awakeBlocker = null;
  }
}
ipcMain.on('power:working', (_event, working) => {
  chatsWorking = !!working;
  updateKeepAwake();
});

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

// Max thinking applies at once: open chats get their AI's cap (its own, else the general one) for the next reply.
function applyMaxThinking() {
  for (const session of sessions.values()) {
    session.setMaxThinking?.(thinkingCapOf(settings, providerById(settings, session.aiId)));
    session.setGrowthLimits?.(growthLimitsOf(settings));
  }
}

ipcMain.handle('settings:save', (_event, next) => {
  const { invalid } = parseEnvText(next.envText);
  if (invalid.length) return { ok: false, error: `Environment variables: line ${invalid.join(', ')} is not KEY=VALUE.` };
  try {
    // Folders are chosen on the new-chat screen, not in this dialog; keep them.
    settings = saveSettings({ ...next, multis: settings.multis, environments: settings.environments, envPresets: settings.envPresets, lastFolder: settings.lastFolder, recentFolders: settings.recentFolders, folderAdded: settings.folderAdded, always: settings.always, externalContext: settings.externalContext, chatProviders: settings.chatProviders, chatContinuations: settings.chatContinuations, recallSources: settings.recallSources, teamChats: settings.teamChats, teamChatsBackfilled: settings.teamChatsBackfilled, pinned: settings.pinned, pinnedFolders: settings.pinnedFolders, unread: settings.unread, thinking: settings.thinking, thinkingByProvider: settings.thinkingByProvider, providers: settings.providers, activeProvider: settings.activeProvider, autoUserSkillsOff: settings.autoUserSkillsOff, autoNextStep: settings.autoNextStep, newSkillsInClaude: settings.newSkillsInClaude, hourlyLimits: settings.hourlyLimits, useLastModel: settings.useLastModel });
    tray?.setContextMenu(trayMenu());       // in the language just chosen
    applyMaxThinking();
    updateKeepAwake();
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
// Chat images often have names without an extension ("image 7") or with a dot that is not one ("image 7.5"):
// the extension comes from the image's media type and is added unless the name already ends with it.
const IMAGE_EXTENSIONS = {
  'image/jpeg': ['jpg', 'jpeg'], 'image/svg+xml': ['svg'], 'image/tiff': ['tif', 'tiff'],
  'image/x-icon': ['ico'], 'image/vnd.microsoft.icon': ['ico'], 'image/heic': ['heic'], 'image/heif': ['heif'],
};
function imageExtensions(mediaType) {
  const type = String(mediaType || '').toLowerCase().trim();
  if (IMAGE_EXTENSIONS[type]) return IMAGE_EXTENSIONS[type];
  const sub = (type.split('/')[1] || '').split('+')[0].replace(/^(x-|vnd\.)/, '').replace(/[^a-z0-9]/g, '');
  return [sub || 'png'];
}
function imageExtension(mediaType) { return imageExtensions(mediaType)[0]; }
function withImageExtension(file, mediaType) {
  const ext = path.extname(file).slice(1).toLowerCase();
  return imageExtensions(mediaType).includes(ext) ? file : `${file}.${imageExtension(mediaType)}`;
}
ipcMain.handle('image:save', async (_event, { name, data, mediaType }) => {
  const ext = imageExtension(mediaType);
  const base = withImageExtension(path.basename(String(name || 'image')), mediaType);
  const result = await dialog.showSaveDialog(window, {
    defaultPath: path.join(app.getPath('downloads'), base),
    filters: [{ name: `${ext.toUpperCase()} image`, extensions: [ext] }, { name: 'All files', extensions: ['*'] }],
  });
  if (result.canceled || !result.filePath) return { ok: false };
  const file = withImageExtension(result.filePath, mediaType);
  fs.writeFileSync(file, Buffer.from(String(data), 'base64'));
  return { ok: true, path: file };
});

// A screenshot pasted into a question card has no file behind it: it is written to the app's data folder so the
// answer can name a path the agent opens with its Read tool.
ipcMain.handle('question:save-attachment', async (_event, { name, mediaType, data }) => {
  const dir = path.join(app.getPath('userData'), 'question-attachments');
  fs.mkdirSync(dir, { recursive: true });
  const ext = (String(mediaType || '').split('/')[1] || 'png').replace(/[^a-z0-9]/gi, '').replace(/^jpeg$/i, 'jpg') || 'png';
  const base = path.basename(String(name || 'pasted image')).replace(/\.[^.]*$/, '').replace(/[^\w.-]+/g, '-').slice(0, 40) || 'image';
  const file = path.join(dir, `${Date.now()}-${Math.random().toString(36).slice(2, 6)}-${base}.${ext}`);
  await fs.promises.writeFile(file, Buffer.from(String(data), 'base64'));
  return file;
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

// The chats a Multi AI team's members and planners work in (SDK session id → the lead's chat): the sidebar shows
// them folded under the lead's chat instead of as chats of their own. The newest 2000 are kept.
function rememberTeamChat(sdkSessionId, leadId) {
  if (!sdkSessionId || !leadId || sdkSessionId === leadId || settings.teamChats?.[sdkSessionId] === leadId) return false;
  const entries = Object.entries(settings.teamChats || {}).filter(([id]) => id !== sdkSessionId).slice(-1999);
  settings = saveSettings({ ...settings, teamChats: Object.fromEntries([...entries, [sdkSessionId, leadId]]) });
  return true;
}

ipcMain.handle('session:create', async (_event, { cwd, branch, permissionMode, thinking, resume, store, provider }) => {
  const saved = resume && settings.chatProviders?.[resume];
  if (saved && validProvider(saved)) provider = saved;
  const folder = resume ? cwd : await folderForBranch(cwd, branch);
  rememberFolder(cwd);
  const id = crypto.randomUUID();
  const session = await createAgent({ id, cwd: folder, permissionMode, thinking, resume, store, provider });
  sessions.set(id, session);
  return { id, cwd: folder, provider: session.provider, store: session.store ?? null, sdkSessionId: session.sdkSessionId,
    conversationId: conversationFor(settings.chatContinuations, session.sdkSessionId) };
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
      queryFactory: codexQueryFactory({ client: getCodexRuntime(), history: getCodexHistory(), compactPercent: ai.limits?.compactPercent || 80, contextWindow: ai.contextWindow, seed }) };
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
    // The AI as saved now: limits changed in Settings → AI after the chat opened reach it here.
    const current = settings.providers.find((p) => p.id === ai?.id) || ai;
    const fresh = await contextWindows.read(current, { refresh: true });
    // Retain the last runtime window while another model is temporarily active on a shared server.
    if (fresh && (fresh.source === 'server' || serverContext?.source !== 'server')) serverContext = fresh;
    const next = runtimeTokenLimits(current?.limits, serverContext, contextEnv);
    if (!ai?.baseUrl && next.contextInfo.contextSource === 'sdk') next.contextInfo.contextSource = 'native';
    return { contextInfo: next.contextInfo, env: limitEnv(next.limits) };
  };
  // The relay waits for the server as long as the chat does (Settings → General → API timeout).
  let relayed = false;
  if (ai?.format === 'openai' && ai.baseUrl) env.ANTHROPIC_BASE_URL = await openaiBaseUrl({ ...ai, timeoutMs: Number(env.API_TIMEOUT_MS) || undefined, contextWindow: limits?.contextWindow, compactShare: compactShare(ai) });
  else if (env.ANTHROPIC_BASE_URL) {
    const direct = env.ANTHROPIC_BASE_URL;
    env.ANTHROPIC_BASE_URL = await agentBaseUrl(direct);
    relayed = env.ANTHROPIC_BASE_URL !== direct;
  }
  // The AI's token limits from Settings → AI: Claude Code's own caps for each reply and the context.
  Object.assign(env, limitEnv(limits));
  // A chat that no relay of ours carries (Claude's own login, a remote server) is compacted by Claude Code itself,
  // inside the turn, at Model Loom's point: it summarizes ahead in the background and goes on without a restart.
  // The relay compacts the chats it carries the same way (relay-compact.js).
  if (!trimsHistory(ai)) {
    delete env.DISABLE_AUTO_COMPACT;
    env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE = String(Math.round(compactShare(ai) * 100));
  }
  // The LAN relay sets a thinking budget when Claude Code sends none; it keeps within this chat's Max thinking.
  if (relayed && env.MODEL_LOOM_MAX_THINKING) {
    env.ANTHROPIC_CUSTOM_HEADERS = [env.ANTHROPIC_CUSTOM_HEADERS, `${MAX_THINKING_HEADER}: ${env.MODEL_LOOM_MAX_THINKING}`].filter(Boolean).join('\n');
  }
  // The relay trims a long chat's older steps late on a large window: each trim costs the server its prompt cache.
  if (relayed && limits?.contextWindow) {
    env.ANTHROPIC_CUSTOM_HEADERS = [env.ANTHROPIC_CUSTOM_HEADERS, `${CONTEXT_WINDOW_HEADER}: ${limits.contextWindow}`, `${COMPACT_SHARE_HEADER}: ${compactShare(ai)}`].filter(Boolean).join('\n');
  }
  // An AI with no reply limit of its own gets replies past Claude Code's 32000 from the LAN relay, as far as its
  // window allows (relay.js withReplyRoom); MODEL_LOOM_REPLY_CAP tells a Multi AI task's status the most it can be.
  if (relayed && limits?.contextWindow && !limits?.maxOutput) {
    env.ANTHROPIC_CUSTOM_HEADERS = [env.ANTHROPIC_CUSTOM_HEADERS, `${REPLY_ROOM_HEADER}: 1`].filter(Boolean).join('\n');
    env.MODEL_LOOM_REPLY_CAP = String(REPLY_CAP);
  }
  // Settings → AI → "Send only the latest step's reasoning": the LAN relay leaves the earlier steps' reasoning out.
  // Off by default: the model then no longer sees why it took its earlier steps.
  if (relayed && ai?.dropOldThinking) {
    env.ANTHROPIC_CUSTOM_HEADERS = [env.ANTHROPIC_CUSTOM_HEADERS, `${OLD_THINKING_HEADER}: drop`].filter(Boolean).join('\n');
  }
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

async function createAgent({ id, cwd: folder, permissionMode, thinking, resume, store, provider, forceCompression = false, prepareResume = false, modelSwitch = false, contextWindow, historyWindow, signal, onProgress: compressProgress }) {
  const originalStore = store;
  const multi = multiById(settings, provider);
  const chosen = providerById(settings, chatProviderId(settings, provider));
  if (resume && !prepareResume && !forceCompression) {
    return deferredSession({
      id, cwd: folder, provider: multi ? provider : chosen?.id || '', aiId: chosen?.id,
      resume, store, modelSwitch, permissionMode: permissionMode || settings.permissionMode,
      thinking: thinking || settings.thinking,
      limitsOf: () => providerById(settings, chosen?.id)?.limits,
    });
  }
  const original = resume;
  let seed = null;
  let carried = null;
  let recallSource = settings.recallSources?.[original];
  if (resume) {
    // A compression on the way shows in the chat, part by part: on a local server it can take a while.
    const onProgress = compressProgress || (({ step, total }) => send('session:event', { id, event: { type: 'multi_progress', agent: 'Model Loom',
      text: total > 1 ? `Compressing chat context, part ${step} of ${total}…` : 'Compressing chat context…' } }));
    const prepared = await prepareChatResume({ sessionId: resume, cwd: folder, store, ai: chosen, force: forceCompression, modelSwitch, contextWindow, historyWindow, signal, onProgress });
    resume = prepared.resume;
    store = prepared.store;
    seed = prepared.seed;
    // A compression goes on in the same chat, as in Claude: the compressed session takes the original's place.
    if (prepared.changed) carried = { from: original, store: originalStore, cwd: folder,
      continuous: forceCompression || prepared.continuous || !!settings.chatContinuations?.[conversationFor(settings.chatContinuations, original)] };
    if (!recallSource && prepared.recall) recallSource = { sessionId: original, store: isCodexChat(original) ? 'codex' : originalStore ?? null, cwd: folder };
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
  const economy = economyReminder(() => settings.economy, !!resume);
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
      spent: (providerId, tokens) => { if (addUsage(providerId, tokens)) usageChanged(); },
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
      // A ChatGPT member with Image generator draws with ChatGPT's own image generation (codex-query.js).
      if (isCodex(providerId) && multi.members.find((m) => m.provider === providerId)?.roles?.includes('image')) run.env.MODEL_LOOM_NATIVE_IMAGES = '1';
      return { ...run, ...runtime, skills, sdkSettings, toolAccess: makeAccess(false, multi.members.find((m) => m.provider === providerId)), ...(isCodex(providerId) ? { skillCatalog: catalog() } : {}),
        instructions: [providerById(settings, providerId)?.instructions, limitsPrompt(run.limits)].filter(Boolean).join('\n\n'),
        rules: [rulesPrompt(alwaysOf('rules'), ruleFits(multi, providerId)), alwaysSkillsPrompt(alwaysOf('skills'), claudeSkills), rulesText(multi.members.find((m) => m.provider === providerId)?.rules), settings.economy && ECONOMY_MEMBER].filter(Boolean).join('\n\n'),
      };
    },
    // A member's chat is compacted inside a task by Claude Code or by the relay (providerRun), and between tasks: after each task (in the background),
    // before the next one, and after a task overflows, it is compressed like the lead's (prepareChatResume) by the member's own AI. Codex compacts its own threads.
    // The lead and the code planner size each member's tasks to its window: the AI's own limit, else the one Model Loom
    // remembers for its model, else asked once with the shortest request (aiWindow) and remembered. saveWindow corrects
    // the remembered one with what the member's model reports while it works.
    contextWindow: async (providerId) => {
      const ai = providerById(settings, providerId);
      if (!ai) return 0;
      if (ai.limits?.contextWindow) return ai.limits.contextWindow;
      const known = knownWindow(ai)?.tokens;
      if (known) return known;
      const tokens = await aiWindow(ai).catch(() => 0);
      saveWindow(ai, { maxTokens: tokens });
      return tokens;
    },
    saveWindow: (providerId, usage) => saveWindow(providerById(settings, providerId), usage),
    fitMember: async (providerId, sessionId, { force, onProgress, signal }) => {
      if (isCodex(providerId)) return null;
      const prepared = await prepareChatResume({ sessionId, cwd: folder, store: env.CLAUDE_CONFIG_DIR || '', ai: providerById(settings, providerId), force, onProgress, signal });
      return prepared.resume;
    },
    hasServer,
    // A Claude AI advised by a Claude AI uses Claude's own advisor tool; any other pair, Model Loom's (multi.js).
    nativeAdvisor: (executorId, advisorId) => nativeAdvisorModel(providerById(settings, executorId), providerById(settings, advisorId), agentEnv(executorId)),
    tools: settings.leanTools !== false ? LEAN_TOOLS : undefined,
    settingSources: ['user', 'project', 'local'],
    plugins,
  });
  // generate_image draws with an image model from Settings → AI: a Multi AI team's Image generator members
  // first, else the AI whose model or server says it makes images. Read from the settings at call time.
  // Only a Multi AI chat gets the image and media tools: a chat with one AI would fall back on whichever
  // image server comes first in the list, also one that is gone.
  const imageSources = () => settings.providers.filter((p) => p.baseUrl)
    .map((p) => ({ id: p.id, name: nameOf(p.id), baseUrl: p.baseUrl, apiKey: p.apiKey, model: p.model, limits: p.limits }));
  const images = team && imageSources().length ? new ImageTool({
    cwd: folder,
    sources: imageSources,
    preferred: team ? team.imageMembers() : [],
    progress: (agent, text) => session.emit({ type: 'multi_progress', agent, text }),
    onRequest: (id, ok) => team?.countRequest(id, ok),
  }) : null;
  // Video, speech, speech recognition, music and audio editing: the same, per kind of work (media.js).
  const media = team && imageSources().length ? new MediaTool({
    cwd: folder,
    sources: imageSources,
    preferred: team ? team.mediaMembers() : {},
    progress: (agent, text) => session.emit({ type: 'multi_progress', agent, text }),
    onRequest: (id, ok) => team?.countRequest(id, ok),
  }) : null;
  // A ChatGPT chat draws with ChatGPT's own image generation (codex-query.js), unless its team has Image generator members.
  const nativeImages = chosen?.format === 'codex' && !team?.imageMembers().length;
  if (nativeImages) env.MODEL_LOOM_NATIVE_IMAGES = '1';
  // The members' windows reach the lead's prompt (written below) and the code planner's.
  await team?.loadWindows();
  const teamServer = team?.mcpServer();
  const leadDrop = team?.leadDisallowedTools() || [];
  // member: the team member this access is for (its screenshot rights decide whether page_check returns the picture).
  function makeAccess(lead = true, member = null) {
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
    const servers = lead && teamServer ? { multi: teamServer } : {};
    if (lead && recallSource && settings.trimColdHistory) {
      const readOriginal = () => {
        const chain = originalChain(recallSource);
        if (!chain) throw new Error('Chat history not found');
        return chain;
      };
      servers.history_details = historyDetailsServer(readOriginal, () => settings.trimColdHistory);
      if (settings.viewHistoricalImages) {
        servers.history = historyImageServer(readOriginal, () => settings.trimColdHistory && settings.viewHistoricalImages);
      }
    }
    const access = new ToolAccess({ servers, groups: {
      ...(desktop ? { computer: () => ({ servers: { computer: desktop.mcpServer() }, names: COMPUTER_TOOLS.map(name => `mcp__computer__computer_${name}`) }) } : {}),
      // page_check (page-check.js) comes with the browser: a page run, measured and captured in one call, in its own hidden window.
      ...(browserGroup ? { browser: () => ({ servers: { browser: browser.mcpServer(), page: pageChecker.mcpServer({ cwd: folder, pictures: !(member && team && noScreenshots(member, multi)) }) },
        names: [...['navigate', 'read', 'click', 'type', 'screenshot'].map(name => `mcp__browser__browser_${name}`), 'mcp__page__page_check'] }) } : {}),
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
  // Provider instructions follow the shared rules; the team's routing contract comes last.
  const rules = [rulesPrompt(alwaysOf('rules'), team ? ruleFits(multi, team.lead.provider) : undefined), alwaysSkillsPrompt(team ? team.leadSkills(alwaysOf('skills')) : alwaysOf('skills'), claudeSkills), chosen?.instructions, limitsPrompt(limits), team && rulesText(team.lead.rules), team && team.leadPrompt(), toolAccess.prompt(), settingsPrompt()].filter(Boolean).join('\n\n');
  const leadAdvisorModel = team?.nativeAdvisor(team.lead);
  if (team) {
    // What the Advisor gets with the lead's question: the chat as saved, and what the lead works under.
    team.leadInstructions = rules;
    team.leadLog = () => session.sdkSessionId ? originalChain({ sessionId: session.sdkSessionId, store: session.store, cwd: session.cwd }) : null;
  }
  const session = new AgentSession({
    queryFactory,
    id,
    cwd: folder,
    env,
    model,
    persistent: persistentThinking(chosen?.format, model),
    permissionMode: permissionMode || settings.permissionMode,
    thinking: thinking || settings.thinking,
    fixedThinking: team?.lead.thinking,
    maxThinking: Number(env.MODEL_LOOM_MAX_THINKING) || thinkingCapOf(settings, chosen),
    growthLimits: growthLimitsOf(settings),
    tools: settings.leanTools !== false ? roleTools(team?.lead, { lead: true, delegatedCode: leadDrop.includes('Bash'), agents: nativeAgents || external.some(item => item.kind === 'agent') }).filter(name => !leadDrop.includes(name)) : undefined,
    disallowedTools: [...leadDrop, ...outsideBrowsers],
    resume,
    plugins,
    skills: team ? team.leadSkills(skills, knownSkills) : skills,
    ...(chosen?.format === 'codex' ? { skillCatalog: catalog() } : {}),
    sdkSettings: leadAdvisorModel ? { ...sdkSettings, advisorModel: leadAdvisorModel } : sdkSettings,
    toolAccess,
    mcpServers: toolAccess.servers,
    rules,
    turnReminder: () => [economy(), team?.weaveNote()].filter(Boolean).join('\n\n'),
    toolPolicy: team ? (input) => team.guardLeadTool(input) : undefined,
    repeatHint: team?.chatMembers().length ? 'If the next step belongs to a team member (code goes to the code member), hand it over now with mcp__multi__delegate and a complete brief.' : '',
    emit: (event) => {
      if (sessions.has(id) && sessions.get(id) !== session) {
        if (event.type === 'system' && event.subtype === 'init') session.pendingInit = event;
        return;
      }
      if (event.type === 'system' && event.subtype === 'init') {
        noteClaudeVersion(providerById(settings, chosen?.id), event.model);
        rememberChatProvider(event.session_id, session.provider);
        if (recallSource && event.session_id && !settings.recallSources?.[event.session_id]) {
          settings = saveSettings({ ...settings, recallSources: { ...settings.recallSources, [event.session_id]: recallSource } });
        }
        if (carried && !carried.done && event.session_id && event.session_id !== carried.from) {
          carried.done = true;
          if (carried.continuous) linkContinuation(carried.from, event.session_id);
          else archiveChat(carried.from, carried.store, carried.cwd).then(() => send('history:changed'));
        }
      }
      if (event.type === 'system' && event.subtype === 'init') event = { ...event, store: session.store ?? null,
        conversationId: conversationFor(settings.chatContinuations, event.session_id) };
      // The turn outgrew the window: compress and go on, once a turn. Claude Code's own "Prompt is too long" message
      // before it is not shown either; the chat shows the compression, and the error only when that fails.
      const recovers = !session.overflowRecovered && session.sdkSessionId && !isCodexChat(session.sdkSessionId);
      if (recovers && event.type === 'assistant' && event.message?.model === '<synthetic>'
        && TOO_LONG.test((event.message.content || []).map((block) => block.text || '').join(' '))) return;
      if (isContextOverflow(event) && recovers) {
        void recoverOverflow(id, session, event);
        return;
      }
      if (event.type === 'result' || event.type === 'error' || event.type === 'ended') session.busy = false;
      send('session:event', { id, event });
      noteCreditsOnly(providerById(settings, chosen?.id), event);
      if (event.type === 'result' && !event.is_error) void compressWhenIdle(id, session);
      if (event.type === 'assistant') countSpent(session, event);
      if (event.type === 'stream_event') team?.countAdvisor(event.event);
      // Claude Code says where the plan's limits are now; without numbers the ring asks again.
      if (event.type === 'rate_limit_event' && reporterOf(providerById(settings, chosen?.id) || {})?.source === 'claude') {
        const windows = eventWindows(event.rate_limit_info, PLAN_WINDOWS);
        if (windows.length) claudePlan.note(windows);
        else claudePlan.expire();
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
    // The chat list shows a member's chat under the lead's while the lead's turn still runs, not only after it:
    // once now, and once its chat file has its first messages (Claude Code writes it just after the init).
    team.linkChat = (id) => {
      if (!rememberTeamChat(id, session.sdkSessionId)) return;
      send('history:changed');
      setTimeout(() => send('history:changed'), 3000).unref?.();
    };
    session.team = team;
  }
  session.images = images;
  session.media = media;
  session.provider = multi ? provider : chosen?.id || '';
  session.permissionMode = permissionMode || settings.permissionMode;
  session.thinking = thinking || settings.thinking;
  session.store = chosen?.format === 'codex' ? 'codex' : store;
  session.carriedFrom = carried?.from;
  session.conversationId = carried?.continuous ? conversationFor(settings.chatContinuations, carried.from) : null;
  session.recallSource = recallSource;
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
  // The other AI reads the chat file: a background compaction still writing it is cancelled first.
  if (old.compacting) {
    old.query.interrupt().catch(() => {});
    await old.compacting?.done;
  }
  let session;
  try {
    session = await withChatOperation(id, async (signal) => {
      const next = await createAgent({
        id, cwd: old.cwd, provider, resume, store: old.store, signal, modelSwitch: provider !== old.provider,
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
    applyMaxThinking();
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
    if (kind) return { note: `A ${{ speech: 'speech (text to speech)', transcription: 'speech recognition', video: 'video', image: 'image' }[kind] || 'media'} model: give it that role in a Multi AI team, together with a text model as the Planner. Saved.` };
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
// Lines a chat showed live that Claude Code does not write to the chat file (a background task's end, a turn that
// stopped on an error, a usage or budget limit), by SDK session id, kept across restarts (chat-notices.json): each
// after the message it followed (`after`, a message uuid), so a reopened chat shows them where they were.
const noticesFile = () => path.join(app.getPath('userData'), 'chat-notices.json');
let chatNotices = null;
let noticesWrite = null;
function loadNotices() {
  if (!chatNotices) {
    try { chatNotices = JSON.parse(fs.readFileSync(noticesFile(), 'utf8')); } catch { chatNotices = {}; }
  }
  return chatNotices;
}
ipcMain.handle('notices:add', (_event, { sessionId, notice }) => {
  if (!sessionId || !notice?.kind) return;
  const all = loadNotices();
  const list = (all[sessionId] ||= []);
  const key = JSON.stringify(notice);
  if (list.some((saved) => JSON.stringify(saved) === key)) return;
  list.push(notice);
  if (list.length > 500) list.splice(0, list.length - 500);
  delete all[sessionId];                            // the chat used last goes last: the oldest chats are dropped first
  all[sessionId] = list;
  clearTimeout(noticesWrite);
  noticesWrite = setTimeout(() => {
    chatNotices = Object.fromEntries(Object.entries(chatNotices).slice(-2000));
    fs.writeFileSync(noticesFile(), JSON.stringify(chatNotices));
  }, 1000);
});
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
    refreshTrayUsage();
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
    const plan = await claudePlan.get(fresh);
    const name = plan.plan ? `${plan.plan[0].toUpperCase()}${plan.plan.slice(1)}` : '';
    return plan.available ? { title: ['Claude', 'Plan usage limits', name].filter(Boolean).join(' · '), windows: plan.windows, pending: !!plan.pending,
      notes: plan.pending ? ['Usage limits appear after the next answer.'] : plan.stale ? ['Last known limits; they could not be refreshed.'] : [] } : null;
  },
});
const reporterOf = (ai) => limitReporters.find((r) => r.test(ai));
limitReporters.push({ source: 'codex', name: 'ChatGPT', test: ai => ai.format === 'codex', read: (_ai, fresh) => codexUsage.read(fresh) });
ipcMain.handle('usage:reported', () => reportedUsage());
async function reportedUsage() {
  // An AI on the signed-in Anthropic account shows the plan always, as Claude Code does; others when asked to.
  const ais = settings.providers.filter((ai) => reporterOf(ai) && (ai.limits?.fromApi || ['claude', 'codex'].includes(reporterOf(ai).source)));
  const reports = await Promise.all(ais.map(async (ai) => {
    const reporter = reporterOf(ai);
    return { id: ai.id, name: ai.name, source: reporter.source, title: `${ai.name} · ${reporter.name}`, ...(await reporter.read(ai)) };
  }));
  return reports.filter((r) => r.windows?.length || r.notes?.length);
}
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
  const reported = !report?.pending && !!(report?.windows?.length || report?.notes?.length);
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
    return askInWindow({
      danger: false,
      message: uk ? (retry ? 'Перевірити попереднє скидання лімітів?' : 'Використати одне скидання лімітів?') : (retry ? 'Check the previous usage limit reset?' : 'Use one Usage Limit Reset?'),
      detail: uk ? (retry ? 'Попередній запит міг завершитися. Застосунок перевірить його повторно без витрачання ще одного скидання.' : 'Буде витрачено одне зароблене скидання для доступних лімітів Codex. Скасувати цю дію неможливо. Ліміти спільні для моделей цього облікового запису ChatGPT.') : (retry ? 'The previous request may have completed. This checks the same request without spending another reset.' : 'This spends one earned reset for eligible Codex usage limits. This cannot be undone. Limits are shared across models on this ChatGPT account.'),
      cancel: uk ? 'Скасувати' : 'Cancel',
      ok: uk ? (retry ? 'Перевірити' : 'Використати 1 скидання') : (retry ? 'Check reset' : 'Use 1 reset'),
    });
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
// `to` continues the chat `from`: the list shows one chat, under `from`'s conversation, pinned and unread as it was.
function linkContinuation(from, to) {
  const chatContinuations = continueChat(settings.chatContinuations, from, to);
  if (chatContinuations === settings.chatContinuations) return;
  settings = saveSettings({ ...settings, chatContinuations,
    pinned: (settings.pinned || []).map(id => id === from ? to : id),
    unread: (settings.unread || []).map(id => id === from ? to : id),
  });
  send('history:changed');
}

function publishChatIdentity(session) {
  if (!session.deferred && session.sdkSessionId) send('session:event', { id: session.id, event: {
    type: 'system', subtype: 'chat_replaced', session_id: session.sdkSessionId, store: session.store ?? null,
    conversationId: session.conversationId || conversationFor(settings.chatContinuations, session.sdkSessionId),
  } });
}
const chatOperations = new Map();
// Compresses a running chat with Model Loom (a fork whose context is a summary and the newest turns, compress.js)
// and puts the new session in the old one's place.
// onProgress: shown by the caller (compressWhenIdle); otherwise the chat shows the compression at once.
async function compressRunningChat(id, session, signal, { onProgress } = {}) {
  if (!onProgress) send('session:event', { id, event: { type: 'multi_progress', agent: 'Model Loom', text: 'Compressing chat context…' } });
  // The window of the model this chat runs on, read now; aiWindow asks its engine when the chat cannot say.
  const contextWindow = await liveWindow(session);
  const historyWindow = await historyBudget(session, contextWindow);
  const next = await createAgent({ id, cwd: session.cwd, provider: session.provider, resume: session.sdkSessionId,
    store: session.store, permissionMode: session.permissionMode, thinking: session.thinking, forceCompression: true, contextWindow, historyWindow, signal, onProgress });
  if (signal.aborted || sessions.get(id) !== session) { next.close(); throw new Error('Context preparation cancelled.'); }
  // The compressed session is the same chat at once, not when its engine first reports (that waits for the next
  // message): the list shows one chat, and the chat keeps its AI after a restart.
  const from = session.sdkSessionId;
  if (next.sdkSessionId && from && next.sdkSessionId !== from) {
    rememberChatProvider(next.sdkSessionId, next.provider);
    linkContinuation(from, next.sdkSessionId);
    next.conversationId = conversationFor(settings.chatContinuations, next.sdkSessionId);
  }
  sessions.set(id, next);
  session.close();
  if (next.pendingInit) { next.emit(next.pendingInit); next.pendingInit = null; }
  publishChatIdentity(next);
  return next;
}

// What the chat's history may take of the window after compression: the instructions, tools and skills come first
// and Claude Code keeps its reply reserve, so a 28k window with 15k of them leaves almost nothing.
async function historyBudget(session, window) {
  if (!window || isCodexChat(session.sdkSessionId)) return 0;
  const usage = await session.contextUsage?.().catch(() => null);
  const fixed = (usage?.categories || []).filter((c) => c.kind === 'used' && c.name !== 'Messages').reduce((sum, c) => sum + (c.tokens || 0), 0);
  const room = blockingLimit(providerById(settings, session.aiId), window) - fixed;
  if (room < MIN_HISTORY) {
    throw new Error(`instructions, tools and skills take ${fixed} tokens, and with the reply reserve this ${window}-token window leaves ${Math.max(0, room)} for the conversation. Set a larger Context, tokens on the server or turn off skills and tools.`);
  }
  return room;
}

const idleCompressions = new Map();   // chat id → { done, show }: the compression after its last turn (compressWhenIdle)

// After a turn the chat is compressed while the user reads the answer (a local server is idle then), from 10% below
// the point at which the next message would compress it, so that message is sent at once. It shows only when the
// user writes before it ends; a failed one is tried again, with its error, by that message (session:send).
// Claude's own models are compacted by Claude Code in the same session, unseen: a message sent meanwhile just waits.
async function compressWhenIdle(id, session) {
  if (idleCompressions.has(id) || chatOperations.has(id) || !session.sdkSessionId || isCodexChat(session.sdkSessionId)) return;
  const usage = await session.contextUsage().catch(() => null);
  const window = Number(usage?.maxTokens) || 0;
  if (!window || !(usage.totalTokens >= compactPoint(providerById(settings, session.aiId), window) - window * 0.1)) return;
  if (sessions.get(id) !== session || session.busy || chatOperations.has(id) || idleCompressions.has(id)) return;
  if (compactsItself(providerById(settings, session.aiId))) {
    const done = session.compactInBackground().finally(() => idleCompressions.delete(id));
    idleCompressions.set(id, { done, show: () => {} });
    return;
  }
  let text = 'Compressing chat context…';
  let shown = false;
  const show = () => send('session:event', { id, event: { type: 'multi_progress', agent: 'Model Loom', text } });
  const onProgress = ({ step, total }) => {
    text = total > 1 ? `Compressing chat context, part ${step} of ${total}…` : 'Compressing chat context…';
    if (shown) show();
  };
  const state = { show: () => { shown = true; show(); } };
  state.done = withChatOperation(id, (signal) => compressRunningChat(id, session, signal, { onProgress }))
    .catch(() => {})
    .finally(() => idleCompressions.delete(id));
  idleCompressions.set(id, state);
}

const OVERFLOW_CONTINUE = 'The conversation outgrew the context window in the middle of your last task, and Model Loom compressed it. Continue that task from where it stopped. Do not repeat finished work; read again only what you need.';

// A turn ended by a full context window: the chat is compressed and the task goes on in the same turn. A second
// overflow before the user writes again shows the error, so a task too large for the window cannot loop.
async function recoverOverflow(id, session, result) {
  try {
    await withChatOperation(id, async (signal) => {
      const next = await compressRunningChat(id, session, signal);
      signal.throwIfAborted();
      next.overflowRecovered = true;
      next.busy = true;
      await next.send(OVERFLOW_CONTINUE);
    });
  } catch (error) {
    const current = sessions.get(id) || session;
    current.busy = false;
    send('session:event', { id, event: { ...result, result: `${String(result.result || 'Prompt is too long').replace(/\.?$/, '.')} Model Loom could not compress the chat: ${error.message}` } });
  }
}

async function withChatOperation(id, work) {
  if (chatOperations.has(id)) throw new Error('This chat is already preparing its context.');
  const controller = new AbortController();
  chatOperations.set(id, controller);
  const run = (async () => {
    try { return await work(controller.signal); }
    finally { if (chatOperations.get(id) === controller) chatOperations.delete(id); }
  })();
  controller.done = run.catch(() => {});   // what a queued message waits for (session:send)
  return run;
}
// Messages sent while the chat prepares its context (a compression, a move to another AI) wait in line, in the order
// they were sent, and go to the chat after it: the compression goes on and stays shown. Stop drops the waiting ones.
const sendQueues = new Map();   // chat id → the last message in line
const sendStops = new Map();    // chat id → how many times Stop was pressed
ipcMain.handle('session:send', (_event, message) => {
  const { id } = message;
  const stops = sendStops.get(id) || 0;
  const run = (sendQueues.get(id) || Promise.resolve()).then(() => sendInLine(message, stops));
  sendQueues.set(id, run);
  run.finally(() => { if (sendQueues.get(id) === run) sendQueues.delete(id); });
  return run;
});
async function sendInLine({ id, text, attachments }, stops) {
  try {
    // A compression after the last turn is still running: the message waits for it, and the chat shows it.
    const idle = idleCompressions.get(id);
    if (idle) {
      idle.show();
      await idle.done;
    }
    // Another preparation (an overflowing turn compressed, a move to another AI): the message waits for it too.
    for (let operation; (operation = chatOperations.get(id));) await operation.done;
    if ((sendStops.get(id) || 0) !== stops) return { ok: false, stopped: true };
    return await withChatOperation(id, async (signal) => {
      let session = sessions.get(id);
      if (session) refreshPlanIfNearMax(session.aiId);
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
          prepareResume: true, forceCompression: compactCommand, modelSwitch: session.modelSwitch, signal,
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
          : savedFile ? historyTokens(activeChain(readChat(savedFile)), { trimmed: trimsHistory(ai), window }) : 0);
        const point = isCodexChat(session.sdkSessionId) ? window * compactShare(ai) : compactPoint(ai, window);
        if (compactCommand || (!compactsItself(ai) && window && used + extra >= point)) session = await compressRunningChat(id, session, signal);
      }
      signal.throwIfAborted();
      if (compactCommand) {
        send('session:event', { id, event: { type: 'result', subtype: 'success', is_error: false, result: 'Chat context compressed with Model Loom.' } });
        return { ok: true };
      }
      session.overBudget = false;
      session.overUsage = false;
      session.overflowRecovered = false;   // the user's own message: an overflow may be recovered again
      session.busy = true;
      // A team passes the user's request to its coder word for word (multi.js withRequest).
      session.team?.userRequest(text);
      let excerpt = '';
      if (settings.trimColdHistory && session.recallSource && text?.trim() && !text.trimStart().startsWith('/')) {
        try {
          const chain = originalChain(session.recallSource);
          if (chain) excerpt = recallHistory(chain, text);
        } catch {
          // The archived transcript may have been moved or deleted.
        }
      }
      // Weave: the other AIs start with the lead, on every message.
      session.team?.weaveRequest(text, { attachments: attachments || [],
        talk: () => session.sdkSessionId ? recentTalk(originalChain({ sessionId: session.sdkSessionId, store: session.store, cwd: session.cwd })) : '' });
      return session.send(text, attachments, excerpt);
    });
  } catch (error) {
    send('session:event', { id, event: { type: 'result', subtype: 'error', is_error: true, result: error.message } });
    return { ok: false, error: error.message };
  }
}
ipcMain.handle('session:interrupt', (_event, { id }) => {
  sendStops.set(id, (sendStops.get(id) || 0) + 1);
  chatOperations.get(id)?.abort();
  return sessions.get(id)?.interrupt();
});
// One background task of the chat; its end comes back as a task_notification with status "stopped".
ipcMain.handle('session:stop-task', async (_event, { id, taskId }) => {
  try {
    const session = sessions.get(id);
    if (!session) throw new Error('This chat is not running.');
    await session.stopTask(taskId);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error.message };
  }
});
ipcMain.handle('session:mode', (_event, { id, mode }) => {
  const session = sessions.get(id);
  if (!session) throw new Error('The chat is not running.');
  return session.setPermissionMode(mode);
});
ipcMain.handle('session:thinking', (_event, { id, level }) => sessions.get(id)?.setThinking(level));
// Each AI keeps its own last Thinking level, restored when a chat switches to it. `thinking` is the default for an
// AI with no level of its own: a choice made for one AI must not become another AI's level, so it changes only
// when no AI is known.
ipcMain.handle('settings:thinking', (_event, { level, provider }) => {
  settings = saveSettings(provider
    ? { ...settings, thinkingByProvider: { ...(settings.thinkingByProvider || {}), [provider]: level } }
    : { ...settings, thinking: level });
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
// The share of the window at which a chat is compacted: by its engine (compactsItself) or before the next message (session:send).
const compactShare = (ai) => Math.min(ai?.limits?.compactPercent || 80, 80) / 100;
// Claude Code refuses a request past the window less its reply reserve (at most 20k) and 3k ("Prompt is too long",
// never sent): on a small window that is below the share, so the compaction point stays under it.
function blockingLimit(ai, window) {
  const output = runtimeTokenLimits(ai?.limits, { tokens: window }).limits.maxOutput;
  return window - Math.min(output || 20000, 20000) - 3000;
}
// Claude's and GPT's own engines compact a chat themselves, after an answer or inside a turn, as in their own apps.
// Model Loom compresses it only on /compact, for another AI, or when it no longer fits the window.
const compactsItself = (ai) => ai?.format === 'codex' || !ai?.baseUrl;
const compactPoint = (ai, window) => Math.min(window * compactShare(ai), blockingLimit(ai, window) - 1000);
const MIN_HISTORY = 4000;   // tokens: a history budget below this cannot hold a summary and the newest steps
// Where Claude Code's own compaction is off (DISABLE_AUTO_COMPACT) it says so; the window's card shows Model Loom's point.
function withCompactPoint(usage, ai) {
  if (!usage || usage.isAutoCompactEnabled || !(usage.maxTokens > 0)) return usage;
  return { ...usage, isAutoCompactEnabled: true, autoCompactThreshold: Math.round(compactPoint(ai, usage.maxTokens)) };
}
ipcMain.handle('session:context', async (_event, { id }) => {
  const session = sessions.get(id);
  if (!session) return null;
  const ai = settings.providers.find((p) => p.id === session.aiId);
  if (session.deferred) return withCompactPoint(savedContext(session.sdkSessionId), ai);
  const usage = withCompactPoint(await session.contextUsage().catch(() => null), ai);
  saveWindow(ai, usage);
  const result = session.team ? { ...usage, members: session.team.contextUsage(usage) } : usage;
  saveContext(session.sdkSessionId, result);
  return result;
});
ipcMain.handle('context:known', (_event, { provider }) => knownWindow(settings.providers.find((p) => p.id === chatProviderId(settings, provider))));
ipcMain.handle('session:close', (_event, { id }) => {
  sendStops.set(id, (sendStops.get(id) || 0) + 1);   // messages still in line are dropped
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
// Settings → Notifications: saved at once, like the switches of other tabs that have no Save button.
ipcMain.handle('settings:notifications', (_event, next) => {
  settings = saveSettings({ ...settings, notifications: { ...settings.notifications, ...next } });
  return settings.notifications;
});
// macOS's own switch for Model Loom's notifications (System Settings → Notifications), through a small addon
// (src/native/notify-permission.mm): 'authorized', 'provisional', 'denied', 'notDetermined', or 'unsupported'
// elsewhere. Asking again after a "Don't Allow" is not possible: System Settings opens at Model Loom's page instead.
let notifyPermission;
function notifyPermissionAddon() {
  if (notifyPermission !== undefined) return notifyPermission;
  notifyPermission = null;
  if (process.platform !== 'darwin') return null;
  const file = app.isPackaged ? path.join(process.resourcesPath, 'notify-permission', 'notify-permission.node')
    : path.join(here, '..', 'build', 'notify-permission', `${process.platform}-${process.arch}`, 'notify-permission.node');
  try {
    notifyPermission = createRequire(import.meta.url)(file);
  } catch (error) {
    console.error('notify-permission:', error.message);
  }
  return notifyPermission;
}
ipcMain.handle('notifications:permission', async () => {
  if (process.platform === 'win32') return 'systemSettings';
  return (await notifyPermissionAddon()?.status()) || 'unsupported';
});
ipcMain.handle('notifications:request', async () => {
  if (process.platform === 'win32') {
    await shell.openExternal('ms-settings:notifications');
    return 'systemSettings';
  }
  const addon = notifyPermissionAddon();
  if (!addon) return 'unsupported';
  const now = await addon.status();
  if (now !== 'denied') return addon.request();
  await shell.openExternal(`x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=${encodeURIComponent(app.isPackaged ? 'dev.modelloom.desktop' : 'com.github.Electron')}`);
  return now;
});
// A system notification about a chat (it needs the user, finished, hit a limit, failed). A click shows the window
// and opens that chat. Each one is kept until it closes: a notification left to the garbage collector loses its click.
const shownNotifications = new Set();
function showNotification({ title, body, chatId }) {
  if (!Notification.isSupported()) return false;
  const silent = settings?.notifications?.sound === false;
  const note = new Notification({ title: String(title || 'Model Loom'), body: String(body || '').slice(0, 300), silent });
  shownNotifications.add(note);
  const forget = () => shownNotifications.delete(note);
  note.on('click', () => {
    forget();
    showWindow();
    if (chatId && window && !window.isDestroyed()) window.webContents.send('notification:open', chatId);
  });
  note.on('close', forget);
  note.show();
  return true;
}
ipcMain.handle('notify', (_event, note) => showNotification(note));
// Computer Use asks in its own window from here, not in a chat: a notification of the "needs action" kind, unless
// the window is in front (and the mode is not "always").
function notifyComputerApproval(name) {
  const prefs = settings?.notifications || {};
  if (prefs.enabled === false || prefs.action === false) return;
  if (prefs.when !== 'always' && window && !window.isDestroyed() && window.isFocused()) return;
  showNotification({ title: 'Computer Use', body: computerTexts(settings?.language).allow(name) });
}
ipcMain.handle('settings:use-last-model', (_event, { on }) => {
  settings = saveSettings({ ...settings, useLastModel: !!on });
  return settings.useLastModel;
});
ipcMain.handle('settings:hourly-limits', (_event, { on }) => {
  settings = saveSettings({ ...settings, hourlyLimits: !!on });
  return settings.hourlyLimits;
});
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
// An image too big to send whole (a 2048x2048 PNG is 8-10 MB) is shown as a JPEG of at most 2048 px a side;
// scaled: true tells the page the data is not the file itself (Save copies the file).
const PREVIEW_IMAGE = /\.(png|jpe?g|webp|gif)$/i;
function scaledImagePreview(full) {
  if (!PREVIEW_IMAGE.test(full)) return null;
  let image = nativeImage.createFromPath(full);
  if (image.isEmpty()) return null;
  const { width, height } = image.getSize();
  const side = Math.max(width, height);
  if (side > 2048) image = image.resize(width >= height ? { width: 2048, quality: 'good' } : { height: 2048, quality: 'good' });
  return { kind: 'image', mediaType: 'image/jpeg', data: image.toJPEG(90).toString('base64'), scaled: true };
}
ipcMain.handle('files:preview', (_event, { root, relative }) => {
  try {
    const preview = readPreview(root, relative);
    return preview.kind === 'too-big' ? scaledImagePreview(resolveInside(root, relative)) || preview : preview;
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
// Copy command (Settings → AI, not signed in): just `claude auth login`, for Model Loom's terminal panel, which has
// Claude Code on its PATH and the chats' config folder (CLAUDE_CONFIG_DIR) set. The sign-in is watched for five
// minutes wherever it is typed.
function claudeLoginCommand() {
  return 'claude auth login';
}
ipcMain.handle('claude:copy-login', () => {
  const command = claudeLoginCommand();
  clipboard.writeText(command);
  watchLogin(true);
  return command;
});
// The bundled Codex owns OAuth, callback handling, refresh and native keyring storage.
// Expose fixed account operations only, never arbitrary RPC or token-bearing responses.
function getCodexAccount() {
  if (!codexAccount) {
    codexAccount = new CodexAccount({
      home: path.join(app.getPath('userData'), 'codex'),
      openExternal: url => shell.openExternal(url),
      idleTimeout: 3 * 60_000,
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
    claudePlan.reset();
    usageChanged();
    if (status.loggedIn) return resolve({ ok: false, error: 'Claude Code is still signed in.' });
    claudeModels = null;
    settings = saveSettings({ ...settings, creditsOnlyModels: {} });   // the next account has its own plan
    const removed = removeAccountAis();
    resolve({ ok: true, removed, settings });
  });
}));
// Claude Code marks some models "Requires usage credits" in its own menu, but the SDK's model list does not say which.
// When Claude Code refuses one ("Fable 5.2 requires usage credits."), Model Loom remembers that model for the account
// (its alias and the model it resolves to) and shows the mark in the AI menu and the model list. Signing out forgets.
const CREDITS_ONLY = /\b(?:Fable|Haiku|Mythos|Opus|Sonnet)(?: [^\u00B7\n]{1,40})? (?:now )?requires usage credits\b/i;
const claudeModelKey = (ai) => (ai && !ai.baseUrl && !['openai', 'codex'].includes(ai.format) ? ai.model || 'default' : null);
function noteCreditsOnly(ai, event) {
  const key = claudeModelKey(ai);
  if (!key || settings.creditsOnlyModels?.[key]) return;
  // Only Claude Code's own refusals count, never a model's reply that happens to mention credits.
  const text = event.type === 'result' && event.is_error ? String(event.result || '')
    : event.type === 'assistant' && (event.error || event.message?.model === '<synthetic>') ? (event.message?.content || []).map((block) => block.text || '').join(' ')
      : event.type === 'error' ? String(event.message || event.error || '') : '';
  if (!CREDITS_ONLY.test(text)) return;
  const resolved = claudeModels?.list.find((m) => m.value === key)?.resolved;
  settings = saveSettings({ ...settings, creditsOnlyModels: { ...settings.creditsOnlyModels, [key]: true, ...(resolved ? { [resolved]: true } : {}) } });
  send('claude:credits-only', settings.creditsOnlyModels);
}
// The models Claude Code offers this account (Default, Opus, Sonnet, Haiku and fixed versions), asked from Claude
// Code itself, which starts and stops without a message. Kept for ten minutes.
let claudeModels = null;
function followClaudeAliases(list) {
  const renamed = renameClaudeAliases(settings, list);
  if (renamed === settings) return;
  settings = saveSettings(renamed);
  send('claude:renamed', settings.providers);
}
// A chat that starts names the exact model its alias means now, so the AI's name is right from its first message.
function noteClaudeVersion(ai, model) {
  const name = claudeVersionName(model);
  if (ai && name && followsClaudeAlias(ai)) followClaudeAliases([{ value: ai.model, name }]);
}
// At start: at once, and again when Claude Code could not answer (no network yet, a slow disk after an update).
async function refreshClaudeNames(waits = [15_000, 60_000, 300_000]) {
  if (!settings.providers.some(followsClaudeAlias)) return;
  const result = await readClaudeModels();
  if (!Array.isArray(result) && waits.length) setTimeout(refreshClaudeNames, waits[0], waits.slice(1));
}
async function readClaudeModels() {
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
    // A model refused for credits marks its alias and fixed versions alike (same resolved model).
    const marks = settings.creditsOnlyModels || {};
    for (const m of list) m.credits = !!(marks[m.value] || (m.resolved && marks[m.resolved]));
    claudeModels = { at: Date.now(), list };
    followClaudeAliases(list);
    return list;
  } catch (error) {
    return { error: error.message };
  } finally {
    release();
    abortController.abort();
  }
}
ipcMain.handle('claude:models', readClaudeModels);
// The plan limits of the account Claude Code is signed in to: the 5-hour session, the weekly and the per-model
// windows, as Claude shows them, read through Claude Code's own /usage (Agent SDK). Model Loom never sees the
// credentials. The SDK marks that call experimental, so when it changes the plan simply shows nothing. Kept for a
// few minutes (claude-plan.js); a rate_limit_event in a chat brings newer numbers, and a new sign-in asks again.
const claudePlan = new ClaudePlan({ read: readClaudePlan, changed: () => usageChanged(), file: () => path.join(app.getPath('userData'), 'claude-plan.json') });
const PLAN_WINDOWS = { five_hour: 'Session limit', seven_day: 'Weekly · all models', seven_day_opus: 'Weekly · Opus', seven_day_sonnet: 'Weekly · Sonnet', seven_day_oauth_apps: 'Weekly · apps' };
// The plan was at or near a limit (or a window's reset time has passed): what is kept may be old - the limit could
// have been reset since, by time or by hand - so the next message in a chat on the plan asks again.
function refreshPlanIfNearMax(aiId) {
  const ai = providerById(settings, aiId);
  if (ai && reporterOf(ai)?.source === 'claude' && claudePlan.nearMax()) claudePlan.expire();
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
      // Limits apply but came without numbers: Anthropic refused the read (e.g. 429, asked too often).
      if (data?.rate_limits_available && !limits) return { failed: true, plan: data.subscription_type || '' };
      const windows = [];
      // minutes: the window's length, so the chat's ring can show the shortest one (Settings → Usage).
      const add = (label, w, minutes) => {
        if (w && typeof w.utilization === 'number') windows.push({ label, minutes, percent: Math.max(0, Math.min(100, Math.round(w.utilization))), resetsAt: Date.parse(w.resets_at) || 0 });
      };
      for (const [key, label] of Object.entries(PLAN_WINDOWS)) add(label, limits?.[key], key === 'five_hour' ? 300 : 10080);
      for (const w of limits?.model_scoped || []) add(`Weekly · ${w.display_name}`, w, 10080);
      const extra = limits?.extra_usage;
      if (extra?.is_enabled && typeof extra.utilization === 'number') {
        windows.push({ label: 'Extra usage', percent: Math.round(extra.utilization), resetsAt: 0, detail: extra.monthly_limit ? `${extra.used_credits ?? 0} of ${extra.monthly_limit} ${extra.currency || ''}`.trim() : '' });
      }
      // Nor is an answer without a single window "no limits": it must not wipe the kept numbers.
      if (data?.rate_limits_available && !windows.length) return { failed: true, plan: data.subscription_type || '' };
      value = { available: !!data?.rate_limits_available && windows.length > 0, plan: data?.subscription_type || '', windows };
    }
  } catch { return null; /* no answer in time */ } finally {
    release();
    abortController.abort();
  }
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
    claudeModels = null;
    settings = saveSettings({ ...settings, creditsOnlyModels: {} });   // another account: its own plan, its own marks
    if (signedIn) send('claude:signed-in', status);
    else {
      const removed = removeAccountAis();
      send('claude:signed-out', { removed, settings });
    }
    claudePlan.reset();
    if (signedIn) await claudePlan.get();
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
          if (text) found = text.replace(/\n\n# Model Loom: [^\n]*'s task was stopped before its report\n[\s\S]*?\nNothing of this is verified\.[^\n]*/g, '').replace(/\n\nAttached:\n[\s\S]*$/, '').replace(/\s+/g, ' ').trim().slice(0, 200) || null;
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
const headBuffer = Buffer.alloc(512 * 1024);
const chatFile = (store, cwd, sessionId) => path.join(store || path.join(app.getPath('home'), '.claude'), 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${sessionId}.jsonl`);
function chatHead(store, cwd, sessionId) {
  const file = chatFile(store, cwd, sessionId);
  if (chatHeads.has(file)) return chatHeads.get(file);
  let head;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      // Searched as bytes in one reused buffer: hundreds of chats are read at startup, and a text copy of each
      // head was most of the memory the first chat list took.
      const bytes = headBuffer.subarray(0, fs.readSync(fd, headBuffer, 0, headBuffer.length, 0));
      const value = (key, pattern) => {
        const at = bytes.indexOf(key);
        return at < 0 ? null : pattern.exec(bytes.subarray(at, at + key.length + 200).toString('utf8'))?.[1] || null;
      };
      head = {
        forkedFrom: value('"forkedFrom":{"sessionId":"', /^"forkedFrom":\{"sessionId":"([0-9a-f-]{36})"/),
        entrypoint: value('"entrypoint":"', /^"entrypoint":"([^"]+)"/),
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
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch { return null; }   // removed or locked since the stat: one chat, not the list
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
// Several windows and events ask at once (a chat starts, a name arrives): those share a run (coalesce.js), each
// listing reads hundreds of chat files.
ipcMain.handle('history:all', () => listAllChats());
// Why a chat list came out without Claude's chats: a listing error was swallowed before, and a launch once showed only
// the GPT (Codex) chats with nothing to say why. Kept in chat-list.log in the app's data folder, the newest 256 KB.
function logChatList(what, error) {
  const file = path.join(app.getPath('userData'), 'chat-list.log');
  try {
    if ((fs.statSync(file, { throwIfNoEntry: false })?.size || 0) > 256 * 1024) fs.renameSync(file, `${file}.old`);
    fs.appendFileSync(file, `${new Date().toISOString()} ${what}${error ? `: ${error?.stack || error}` : ''}\n`);
  } catch { /* no log, the list still shows */ }
}
// Claude Code keeps chat files: a list with none of them while they are there is a failed listing, not an empty history.
function hasClaudeChatFiles() {
  const root = path.join(app.getPath('home'), '.claude', 'projects');
  try { return fs.readdirSync(root).some((dir) => { try { return fs.readdirSync(path.join(root, dir)).some((f) => f.endsWith('.jsonl')); } catch { return false; } }); } catch { return false; }
}
const listOf = (what, options) => listSessions(options).catch((error) => { logChatList(`listSessions ${what} failed`, error); return []; });
let emptyListRetries = 0;   // refreshes asked after a list without Claude's chats; back to 0 once one has them
const listAllChats = coalesce(async () => {
  const chats = await listAllChatsOnce();
  if (chats.some((info) => info.store !== 'codex') || !hasClaudeChatFiles()) emptyListRetries = 0;
  else if (emptyListRetries < 3) {
    emptyListRetries += 1;
    logChatList(`no Claude chats listed while chat files exist (retry ${emptyListRetries} of 3)`);
    setTimeout(() => send('history:changed'), 2000 * emptyListRetries).unref?.();
  }
  return chats;
});
async function listAllChatsOnce() {
  const own = agentEnv().CLAUDE_CONFIG_DIR || '';
  const stores = own ? [own, ''] : [''];
  const seen = new Set();
  const all = [];
  const folders = [...new Set([...(settings.recentFolders || []), ...(settings.pinnedFolders || [])])];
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
    // The lead's chat may have moved on to a new session since (Claude ↔ Codex): the member folds under that one.
    const lead = settings.teamChats?.[info.sessionId];
    const teamOf = lead ? activeSessionFor(settings.chatContinuations, lead) : undefined;
    all.push({ ...info, firstPrompt, forkedFrom, teamOf, origin, usedHere, lastModified: time || info.lastModified, cwd: listedChatFolder(info.cwd, folder, folders), store });
  };
  // Every project's latest chats are read first: the SDK reads the start and end of each chat file it lists, and a
  // recent folder whose chats this already holds is not read again (coveredFolder).
  let latest = await withConfigDir(() => listOf('latest', { limit: 400 }), '');
  if (!latest.length && hasClaudeChatFiles()) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    latest = await withConfigDir(() => listOf('latest (retry)', { limit: 400 }), '');
  }
  for (const store of stores) {
    await withConfigDir(async () => {
      for (const folder of settings.recentFolders || []) {
        const covered = store === '' && coveredFolder(folder, latest);
        for (const info of covered || await listOf(folder, { dir: folder, limit: 60 })) add(store, info, folder);
      }
    }, store);
  }
  // Claude Code's chats of every project, not only the folders opened here (the Claude app and the terminal work in
  // folders Model Loom never saw); throwaway sessions in temporary folders are left out.
  await withConfigDir(async () => {
    for (const info of latest) {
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
  if (!settings.teamChatsBackfilled) teamBackfill ||= backfillTeamChats(all).then((linked) => {
    settings = saveSettings({ ...settings, teamChatsBackfilled: true });
    if (linked) send('history:changed');
  }, () => { teamBackfill = null; });
  return visibleChats(all, settings.chatContinuations).sort((a, b) => b.lastModified - a.lastModified).slice(0, 500);
}

// A recent folder's chats as listSessions({ dir, limit: 60 }) gives them, when the list of every project's latest
// chats already holds them all: its chat files are all there, or its 60 newest. Not for a git repository with
// worktrees, whose chats the SDK lists together.
const projectName = (cwd) => cwd.replace(/[^a-zA-Z0-9]/g, '-');
function coveredFolder(folder, latest) {
  try {
    const git = path.join(folder, '.git');
    if (fs.statSync(git, { throwIfNoEntry: false })?.isFile() || fs.readdirSync(path.join(git, 'worktrees')).length) return null;
  } catch { /* no worktrees */ }
  let files = 0;
  try { files = fs.readdirSync(path.join(app.getPath('home'), '.claude', 'projects', projectName(folder))).filter((f) => f.endsWith('.jsonl')).length; } catch { /* no chats */ }
  const project = projectName(folder);
  const mine = latest.filter((info) => info.cwd && (info.cwd === folder || projectName(info.cwd) === project)).sort((a, b) => b.lastModified - a.lastModified).slice(0, 60);
  return mine.length >= Math.min(60, files) ? mine : null;
}

// Once, on the first chat list after an update: member chats of Multi AI teams from before their lead was recorded
// (team-backfill.js) are filed under it, and settings.teamChatsBackfilled keeps it from running again - new member
// chats are recorded as they start, so there is nothing left to find. Only Model Loom's own chats can be a team's.
let teamBackfill = null;
async function backfillTeamChats(all) {
  const chats = all.filter((info) => info.origin === 'agent-desk' && info.store !== 'codex' && info.cwd);
  const delegates = new Map();
  for (const chat of chats) {
    let text = '';
    try { text = await fs.promises.readFile(chatFile(chat.store, chat.cwd, chat.sessionId), 'utf8'); } catch { /* listed from another folder */ }
    delegates.set(chat.sessionId, text.includes('mcp__multi__delegate') ? delegatesIn(text) : []);
  }
  const links = matchTeamChats(chats, (chat) => delegates.get(chat.sessionId) || []);
  const fresh = [...links].filter(([member]) => !settings.teamChats?.[member]);
  if (!fresh.length) return 0;
  const entries = Object.entries(settings.teamChats || {}).filter(([id]) => !links.has(id));
  settings = saveSettings({ ...settings, teamChats: Object.fromEntries([...entries, ...fresh].slice(-2000)) });
  return fresh.length;
}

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
  if (upToMessageId && !point) throw new Error('This message is not in the saved chat.');
  // A message with no Codex turn (history carried over from a Claude chat): the fork is a Claude-format chat with
  // the messages up to it, which opens on the same AI as the chat it came from (prepareChatResume carries it over).
  if (point && !point.nativeTurnId) {
    const configDir = agentEnv().CLAUDE_CONFIG_DIR || path.join(app.getPath('home'), '.claude');
    const messages = saved.messages.slice(0, saved.messages.indexOf(point) + 1);
    const { sessionId: forkId } = writeClaudeChat(configDir, { messages, cwd: saved.cwd || cwd, title: title || saved.title });
    rememberChatProvider(forkId, settings.chatProviders?.[sessionId]);
    return { sessionId: forkId, store: null };
  }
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
// The full original of a chat that resumed trimmed or compressed (Settings → General → Trim old steps): what the
// history search reads. A GPT (Codex) chat is read from Codex's record of the thread, as it is carried over.
function originalChain({ sessionId, store, cwd }) {
  if (isCodexChat(sessionId)) {
    const saved = getCodexHistory().read(sessionId);
    const rollout = findRollout(path.join(app.getPath('userData'), 'codex'), sessionId.replace(/^codex-/, ''));
    const seen = rollout ? rolloutMessages(rollout) : [];
    const messages = seen.length ? seen : saved?.messages;
    return messages?.length ? activeChain(claudeEntries(messages, { sessionId, cwd: cwd || saved?.cwd || '' })) : null;
  }
  const file = findChatFile(store ?? undefined, sessionId);
  return file ? activeChain(readChat(file)) : null;
}

function findChatFile(store, sessionId) {
  const configDir = store === undefined ? agentEnv().CLAUDE_CONFIG_DIR : store;
  const projects = path.join(configDir || path.join(app.getPath('home'), '.claude'), 'projects');
  for (const project of fs.existsSync(projects) ? fs.readdirSync(projects) : []) {
    const file = path.join(projects, project, `${sessionId}.jsonl`);
    if (fs.existsSync(file)) return file;
  }
  return null;
}

// Search → Sessions looks inside the chats too: what was written in them, not only their names. The renderer sends
// the chats it lists; a newer search stops an older one that is still reading files.
const chatTexts = new ChatTextIndex();
const chatPaths = new Map();
let textSearch = 0;
function chatFileFor(store, cwd, sessionId) {
  const key = `${store ?? ''}|${sessionId}`;
  const known = chatPaths.get(key);
  if (known && fs.existsSync(known)) return known;
  const configDir = store == null ? agentEnv().CLAUDE_CONFIG_DIR : store;
  const direct = cwd ? chatFile(configDir, cwd, sessionId) : null;
  const file = direct && fs.existsSync(direct) ? direct : findChatFile(store == null ? undefined : store, sessionId);
  if (file) chatPaths.set(key, file);
  return file;
}
ipcMain.handle('chats:search-text', async (_event, { query, chats }) => {
  const search = ++textSearch;
  const needle = String(query || '').trim();
  if (needle.length < 2) return [];
  const hits = [];
  for (const { id, store, cwd } of Array.isArray(chats) ? chats : []) {
    if (search !== textSearch) return null;
    if (!/^[\w-]+$/.test(id || '')) continue;
    try {
      let texts;
      if (isCodexChat(id)) {
        const history = getCodexHistory();
        texts = chatTexts.textsOf(id, `${history.stamp(history.snapshot(id))}|${history.stamp(history.journal(id))}`, () => history.read(id)?.messages);
      } else {
        const file = chatFileFor(store, cwd, id);
        texts = file ? await chatTexts.textsOfFile(file) : [];
      }
      const hit = findInTexts(texts, needle);
      if (hit) hits.push({ id, ...hit });
    } catch { /* one unreadable chat, not the search */ }
    await new Promise((resolve) => setImmediate(resolve));
  }
  return search === textSearch ? hits : null;
});

const archiveChat = (sessionId, store, cwd) => (isCodexChat(sessionId)
  ? Promise.resolve().then(() => getCodexHistory().update(sessionId, { archived: true }))
  : withConfigDir(() => tagSession(sessionId, 'archived', { dir: cwd }), store)).catch(() => {});

// A GPT (Codex) chat as a new Claude Code chat in the default config folder, with its title.
// A GPT chat as a Claude chat: what its model was given (Codex's record of the thread, transcript.js rolloutMessages),
// else, for a thread Codex no longer has, the chat as the window shows it.
function claudeFromCodex(sessionId, { fullHistory = false } = {}) {
  const saved = getCodexHistory().read(sessionId);
  if (!saved) throw new Error('Codex chat not found');
  const configDir = agentEnv().CLAUDE_CONFIG_DIR || path.join(app.getPath('home'), '.claude');
  const rollout = findRollout(path.join(app.getPath('userData'), 'codex'), sessionId.replace(/^codex-/, ''));
  const seen = rollout ? rolloutMessages(rollout) : [];
  const messages = fullHistory && saved.messages.length ? saved.messages : seen.length ? seen : saved.messages;
  // '' = the default ~/.claude with CLAUDE_CONFIG_DIR unset: Claude Code keys its Keychain sign-in by that variable,
  // so naming ~/.claude explicitly reads as "Not logged in".
  return { ...writeClaudeChat(configDir, { messages, cwd: saved.cwd, title: saved.title }), store: agentEnv().CLAUDE_CONFIG_DIR || '' };
}

// A disposable Claude-format fork is the interchange for both engines. Originals are never rewritten.
// contextWindow: the window of the model the chat already runs on (compressRunningChat); otherwise it is read now.
// historyWindow: what the history may take there (historyBudget); the summarizing AI still reads with the whole window.
// modelSwitch: the chat moves to another AI (session:provider); with Settings → General → Trim old steps when the cache
// is cold, a Claude-to-Claude switch with a known window compacts in place. Other trims use a fork.
async function prepareChatResume({ sessionId, cwd, store, ai, force, modelSwitch = false, contextWindow, historyWindow, signal, onProgress }) {
  signal?.throwIfAborted();
  const sourceCodex = isCodexChat(sessionId);
  const targetCodex = ai?.format === 'codex';
  const targetWindow = contextWindow || await aiWindow(ai);
  // A chat that stays on an engine which compacts it itself only has to fit the window.
  const share = compactsItself(ai) && !modelSwitch ? 1 : 0.65;
  signal?.throwIfAborted();
  // A server behind the relay is sent its chat trimmed already (trim-history.js trimRequest).
  if (sourceCodex !== targetCodex) {
    if (!targetWindow) throw new Error('The target context window is unknown. Set Context, tokens in AI settings.');
    const options = {
      targetWindow: historyWindow || targetWindow, compressorWindow: targetWindow,
      trimmed: trimsHistory(ai), maxPart: compressorPart(ai),
      ask: (request) => askAi(ai.id, request), onProgress, signal,
    };
    // Another engine never has this chat's prompt cache: with Trim old steps when the cache is cold, its first read
    // gets the older steps without their bulk (the full history stays reachable through history_details: recall).
    const trimCold = !!settings.trimColdHistory && !trimsHistory(ai);
    const recall = !!settings.trimColdHistory;
    if (targetCodex) {
      const file = findChatFile(store, sessionId);
      if (!file) throw new Error('The chat file was not found.');
      const items = await prepareCodexItems(file, { ...options, trimCold });
      const seed = await codexSeed(sessionId, cwd, store, items);
      signal?.throwIfAborted();
      return { seed, store: 'codex', changed: true, continuous: true, recall };
    }
    const target = claudeFromCodex(sessionId, { fullHistory: true });
    try {
      // The converted chat is a new, disposable file: it is trimmed directly.
      if (trimCold) trimChatFile(target.file);
      await fitChatInPlace(target.file, options);
      signal?.throwIfAborted();
      return { resume: target.sessionId, store: target.store, changed: true, continuous: true, recall };
    } catch (error) {
      fs.rmSync(target.file, { force: true });
      throw error;
    }
  }
  const mayTrim = !!settings.trimColdHistory && !sourceCodex && !trimsHistory(ai);
  // A relay-trimmed chat goes on to the check below even with an unknown window: it may need a link to its full history.
  const relayTarget = !!settings.trimColdHistory && trimsHistory(ai);
  if (!targetWindow && !force && sourceCodex === targetCodex && !mayTrim && !relayTarget) return { resume: sessionId, store };
  let fork = null;
  let forkStore = store;
  let file;
  try {
    if (sourceCodex) {
      // Existing Codex threads can resume directly unless an explicit compression is required.
      if (targetCodex && !force && targetWindow && historyTokens(getCodexHistory().read(sessionId)?.messages || []) <= targetWindow * share) return { resume: sessionId, store };
      const converted = claudeFromCodex(sessionId);
      fork = converted.sessionId;
      file = converted.file;
      forkStore = undefined;
    } else {
      file = findChatFile(store, sessionId);
      if (!file) throw new Error('The chat file was not found.');
      const chain = activeChain(readChat(file));
      const needsCompression = force || (targetWindow ? historyTokens(chain, { trimmed: trimsHistory(ai), window: targetWindow }) > targetWindow * share : !mayTrim && !relayTarget);
      const trim = mayTrim && coldHistory(chain, { modelSwitch, model: ai?.model });
      // A server behind the relay gets its older steps trimmed in each request, not in a fork: the chat itself stays
      // whole, and is what the history search reads once the requests are long enough to be trimmed.
      const relayTrims = relayTarget
        && chain.reduce((size, entry) => size + (entry.message ? messageSize(entry.message) : 0), 0) > trimMarks(targetWindow).high;
      if (modelSwitch && !force && !targetCodex && targetWindow && (needsCompression || trim)) {
        await fitChatInPlace(file, {
          targetWindow: historyWindow || targetWindow, compressorWindow: targetWindow,
          trimCold: trim && !needsCompression, trimmed: trimsHistory(ai),
          maxPart: compressorPart(ai), ask: (request) => askAi(ai.id, request), onProgress, signal,
        });
        return { resume: sessionId, store, recall: relayTrims };
      }
      if (needsCompression || trim) {
        // The fork takes the chat's place, so it keeps the chat's name (the SDK would add " (fork)").
        const info = await withConfigDir(() => getSessionInfo(sessionId, { dir: cwd }), store).catch(() => null);
        const title = (info?.customTitle || info?.firstPrompt || '').replace(/\s+/g, ' ').trim().slice(0, 200) || undefined;
        fork = (await withConfigDir(() => forkSession(sessionId, { dir: cwd, title }), store)).sessionId;
        file = findChatFile(store, fork);
      } else if (!targetCodex) return { resume: sessionId, store, recall: relayTrims };
      if (trim && file) {
        const trimmed = trimChatFile(file);
        if (!needsCompression) {
          if (!targetCodex && trimmed.changed) return { resume: fork, store: forkStore, changed: true, recall: true };
          if (!trimmed.changed) {
            fs.rmSync(file, { force: true });
            if (!targetCodex) return { resume: sessionId, store };
            fork = null;
            file = findChatFile(store, sessionId);
          }
        }
      }
    }
    if (!file) throw new Error('The chat fork was not found.');
    await fitChat(file, { targetWindow: historyWindow || targetWindow, compressorWindow: targetWindow, force, trimmed: trimsHistory(ai), transcript: sourceCodex ? getCodexHistory().file(sessionId) : findChatFile(store, sessionId),
      maxPart: compressorPart(ai), ask: (request) => askAi(ai.id, request), onProgress, signal });
    signal?.throwIfAborted();
    if (targetCodex) {
      const seed = await codexSeed(fork || sessionId, cwd, forkStore);
      seed.from = sessionId;
      return { seed, store: 'codex', changed: true, recall: !!settings.trimColdHistory };
    }
    return { resume: fork || sessionId, store: forkStore, changed: !!fork, recall: !!(fork && settings.trimColdHistory) };
  } catch (error) {
    if (fork && file) fs.rmSync(file, { force: true });
    throw error;
  }
}

// A Claude chat's history for a new Codex thread: what the model reads (the chat's active chain, at most half the
// model's window) and what the window shows (the whole history, as for the Claude chat).
async function codexSeed(sessionId, cwd, store, items) {
  const file = findChatFile(store, sessionId);
  if (!file) throw new Error('The chat file was not found.');
  const entries = readChat(file);
  items ??= codexItems(activeChain(entries));
  const times = await chatTimes(store, cwd, sessionId);
  const saved = await withConfigDir(() => getSessionMessages(sessionId, { dir: cwd }), store);
  const messages = restoreCompactedHistory(entries, saved)
    .map((m) => ({ ...times.get(m.uuid), type: m.type, uuid: m.uuid, message: m.message, time: times.get(m.uuid)?.time || 0, response: times.get(m.uuid)?.response || '' }));
  const info = await withConfigDir(() => getSessionInfo(sessionId, { dir: cwd }), store).catch(() => null);
  const firstPrompt = info?.firstPrompt || '';
  return { items, messages, title: info?.customTitle || info?.summary || '', firstPrompt };
}

const codexWindows = new Map();       // Codex model → the window its threads report (askCodex)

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
        // Thinking would spend the summary's room; a summary needs none.
        thinking: { type: 'disabled' },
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
// The largest part, in tokens, a compression sends to an AI on the user's own server: a local model reads a part of
// its whole window for half an hour or more, past the request timeout and with nothing shown meanwhile.
const LOCAL_PART = 48000;
const compressorPart = (ai) => (ai?.baseUrl ? LOCAL_PART : undefined);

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
// The window Claude Code itself gives a model (1M for the Claude 5 models, 200k for Claude 4), asked without a
// request to the model.
async function claudeWindow(ai) {
  const { env, model } = await providerRun(ai.id);
  let release;
  const prompt = (async function* () { await new Promise((resolve) => { release = resolve; }); })();
  const run = query({ prompt, options: { env, model: model || undefined, cwd: app.getPath('home'), pathToClaudeCodeExecutable: claudeBinary(), settingSources: [], persistSession: false, tools: [] } });
  try {
    const usage = await Promise.race([run.getContextUsage({ detail: 'summary' }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('No answer.')), 30_000))]);
    return Number(usage?.rawMaxTokens || usage?.maxTokens) || 0;
  } catch {
    return 0;
  } finally {
    release?.();
    run.close();
  }
}
// The window to compress for, read now from what runs the selected model, never remembered or guessed: the AI's own
// limit (Settings → AI → Limits); Claude Code for a Claude model; the server for a model at an address; Codex for a
// GPT model (one short request: Codex states the window only on a thread). 0 when it cannot be read.
async function aiWindow(ai) {
  if (ai.limits?.contextWindow) return ai.limits.contextWindow;
  if (ai.format === 'codex') {
    codexWindows.delete(ai.model);
    return askCodex(ai, { system: 'Answer with one word.', prompt: 'Say OK.' }).then(() => codexWindows.get(ai.model) || 0, () => 0);
  }
  if (!ai.baseUrl) return claudeWindow(ai);
  return await detectContext(ai) || 0;
}

// The running chat's own window: the model it runs on right now, as its engine reports it.
async function liveWindow(session) {
  if (session.limitsOf?.()?.contextWindow) return session.limitsOf().contextWindow;
  const usage = await session.contextUsage?.().catch(() => null);
  return Number(usage?.maxTokens) || 0;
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
      transcript, targetWindow: contextWindow, compressorWindow: contextWindow, maxPart: compressorPart(ai), signal: controller.signal,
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
// Settings → Storage → Browse: each of Model Loom's chats with its size on disk (with its subagents) and date.
ipcMain.handle('storage:chats', () => agentDeskChats().map((chat) => {
  let modified = 0;
  let title = '';
  let cwd = '';
  try {
    modified = fs.statSync(chat.file).mtimeMs;
    // A name for chats the sidebar's list does not have: the first user message (or a title) in the file's head.
    const fd = fs.openSync(chat.file, 'r');
    const buffer = Buffer.alloc(64 * 1024);
    const head = buffer.subarray(0, fs.readSync(fd, buffer, 0, buffer.length, 0)).toString('utf8');
    fs.closeSync(fd);
    const text = (match) => { try { return JSON.parse(`"${match}"`); } catch { return match; } };
    const named = /"customTitle":"((?:[^"\\]|\\.)*)"/.exec(head) || /"role":"user","content":"((?:[^"\\]|\\.)*)"/.exec(head)
      || /"role":"user","content":\[\{"type":"text","text":"((?:[^"\\]|\\.)*)"/.exec(head);
    title = named ? text(named[1]).slice(0, 200) : '';
    cwd = text(/"cwd":"((?:[^"\\]|\\.)*)"/.exec(head)?.[1] || '');
  } catch { /* gone meanwhile */ }
  return { id: chat.id, bytes: sizeOf(chat.file) + (chat.extra ? sizeOf(chat.extra) : 0), modified, title, cwd, store: chat.native ? undefined : chat.configDir };
}));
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
// Model Loom's chats (all of them, or only the ids given by Browse) go to the Trash in one folder
// ("Model Loom chats <date>"), so they can be put back. The running ones are closed first.
ipcMain.handle('storage:delete-chats', async (_event, { ids } = {}) => {
  const only = Array.isArray(ids) ? new Set(ids) : null;
  if (only) {
    for (const [id, session] of sessions) {
      if (!only.has(session.sdkSessionId)) continue;
      session.close();
      computer?.closeChat(id);
      sessions.delete(id);
    }
    for (const id of only) getComputer().forgetChat(id);
  } else {
    for (const session of sessions.values()) session.close();
    getComputer().forgetChats();
    sessions.clear();
  }
  const chats = agentDeskChats().filter((chat) => !only || only.has(chat.id));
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
  // As in chats:delete: Claude Code, closing, may write its last lines and bring back a file without a message.
  if (only) {
    for (const ms of [1000, 3000, 8000]) {
      setTimeout(() => {
        for (const chat of chats) {
          try { if (fs.existsSync(chat.file) && !CHAT_MESSAGE.test(fs.readFileSync(chat.file, 'utf8'))) fs.rmSync(chat.file); } catch { /* gone or busy */ }
        }
      }, ms);
    }
  }
  const keep = (list) => (list || []).filter((id) => !gone.has(id));
  settings = saveSettings({
    ...settings,
    pinned: keep(settings.pinned),
    unread: keep(settings.unread),
    chatProviders: Object.fromEntries(Object.entries(settings.chatProviders || {}).filter(([id]) => !gone.has(id))),
    recallSources: Object.fromEntries(Object.entries(settings.recallSources || {}).filter(([id, source]) => !gone.has(id) && !gone.has(source.sessionId))),
  });
  if (only) for (const chat of chats) chatHeads.delete(chat.file);
  else chatHeads.clear();
  return { ...storageInfo(), deleted: chats.length, settings };
});

// Settings → About and the window at the app's name in the sidebar.
let updates = null;
function startUpdates() {
  updates = new Updates({
    file: path.join(app.getPath('userData'), 'updates.json'),
    version: app.getVersion(),
    fetch: (url, options) => net.fetch(url, options),
  });
  if (!app.isPackaged) return;            // a development run asks GitHub only on the button
  // Hourly, so a Mac that slept through the day still asks soon after it wakes; GitHub is asked once a day.
  const tick = async () => {
    if (updates.checkDue()) await updates.check();
    send('updates:changed', updates.info());
  };
  setTimeout(tick, 10_000);
  setInterval(tick, 60 * 60 * 1000);
}
ipcMain.handle('updates:info', () => updates.info());
ipcMain.handle('updates:check', () => updates.check());
ipcMain.handle('updates:skip', () => updates.skip());
ipcMain.handle('updates:reminded', () => updates.reminded());
ipcMain.handle('updates:open', () => shell.openExternal(RELEASES_PAGE));
ipcMain.handle('updates:open-repo', () => shell.openExternal(REPO_PAGE));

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

ipcMain.handle('folders:pin', (_event, { folder, pinned }) => {
  const folders = (settings.pinnedFolders || []).filter((f) => f !== folder);
  settings = saveSettings({ ...settings, pinnedFolders: pinned ? [folder, ...folders] : folders });
  return settings.pinnedFolders;
});

ipcMain.handle('folders:move-pinned', (_event, { folder, target, after }) => {
  const current = settings.pinnedFolders || [];
  if (folder === target || !current.includes(folder) || !current.includes(target)) return current;
  const folders = current.filter((entry) => entry !== folder);
  folders.splice(folders.indexOf(target) + (after ? 1 : 0), 0, folder);
  if (folders.every((entry, index) => entry === current[index])) return current;
  settings = saveSettings({ ...settings, pinnedFolders: folders });
  return settings.pinnedFolders;
});

ipcMain.handle('history:list', async (_event, { cwd }) =>
  visibleChats([...await withConfigDir(() => listSessions({ dir: cwd, limit: 50 })).catch(() => []), ...getCodexHistory().list(cwd)], settings.chatContinuations));

// A reopened chat shows when each message was sent and, under each answer, how long it took and in how many steps,
// as it did live. The SDK's messages carry neither, so they come from the chat file: the time of every line and,
// for the model's messages, the id of the API response it belongs to (one response is one step).
function chatTimes(store, cwd, sessionId) {
  const configDir = (store === undefined ? agentEnv().CLAUDE_CONFIG_DIR : store) || path.join(app.getPath('home'), '.claude');
  return lineTimes(path.join(configDir, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${sessionId}.jsonl`));
}
ipcMain.handle('history:messages', async (_event, { sessionId, cwd, store }) => {
  if (isCodexChat(sessionId)) return withNotices(loadNotices()[sessionId], getCodexHistory().read(sessionId)?.messages || []);
  const saved = await withConfigDir(() => getSessionMessages(sessionId, { dir: cwd }), store).catch(() => []);
  const file = findChatFile(store, sessionId);
  // Only a chat compacted in place has history to bring back from its file (restoreCompactedHistory); the others are
  // not read a second time, which for a long chat took hundreds of MB.
  const messages = file && COMPACTED_IN_PLACE.some((mark) => chatFileHas(file, mark)) ? restoreCompactedHistory(readChat(file), saved) : saved;
  const times = await chatTimes(store, cwd, sessionId);
  return withNotices(loadNotices()[sessionId], messages.map((m) => ({ ...times.get(m.uuid), ...m, time: times.get(m.uuid)?.time || 0, response: times.get(m.uuid)?.response || '' })));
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
  if (process.platform !== 'win32' || !window.isVisible()) window.show();
  window.focus();
}

// The tray icon (the menu bar on macOS): Model Loom keeps running there when its window is closed. Its menu opens
// the window or quits; on Windows a click on the icon opens the window too.
let tray = null;
let quitting = false;
const TRAY_LABELS = {
  en: ['Open Model Loom', 'Quit Model Loom', 'Usage', 'No usage limits to show', 'Resets'],
  uk: ['Відкрити Model Loom', 'Вийти з Model Loom', 'Використання', 'Немає лімітів для показу', 'Скидання'],
  de: ['Model Loom öffnen', 'Model Loom beenden', 'Nutzung', 'Keine Nutzungslimits', 'Zurückgesetzt in'],
  es: ['Abrir Model Loom', 'Salir de Model Loom', 'Uso', 'No hay límites de uso', 'Se restablece en'],
  fr: ['Ouvrir Model Loom', 'Quitter Model Loom', 'Utilisation', 'Aucune limite d’utilisation', 'Réinitialisation dans'],
  it: ['Apri Model Loom', 'Esci da Model Loom', 'Utilizzo', 'Nessun limite di utilizzo', 'Si azzera tra'],
  pl: ['Otwórz Model Loom', 'Zamknij Model Loom', 'Użycie', 'Brak limitów użycia', 'Reset za'],
  pt: ['Abrir Model Loom', 'Sair do Model Loom', 'Utilização', 'Sem limites de utilização', 'Repõe em'],
  ko: ['Model Loom 열기', 'Model Loom 종료', '사용량', '표시할 사용 한도 없음', '초기화까지'],
  tr: ["Model Loom'u aç", "Model Loom'dan çık", 'Kullanım', 'Gösterilecek kullanım sınırı yok', 'Sıfırlanma'],
};
// The Usage submenu: the limits each connected AI's provider reports (as Settings → Usage shows them) and Model
// Loom's own token limits. Read in the background, at most every few minutes for the Claude plan (claude-plan.js),
// so the menu opens at once with the last values.
let trayUsage = { reported: [], own: [] };
let trayUsageReading = null;
function refreshTrayUsage() {
  if (!tray || trayUsageReading) return;
  trayUsageReading = Promise.all([
    reportedUsage().catch(() => trayUsage.reported),
    Promise.resolve().then(() => settings.providers.map((p) => ({ id: p.id, name: p.name, ...usageOf(p.id) })).filter((u) => u.limit)).catch(() => trayUsage.own),
  ]).then(([reported, own]) => {
    const next = { reported, own };
    if (JSON.stringify(next) === JSON.stringify(trayUsage)) return;   // no rebuild under an open menu for nothing
    trayUsage = next;
    updateTray();
  })
    .finally(() => { trayUsageReading = null; });
}
const shortSpan = (ms) => {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  return minutes < 60 ? `${minutes}m` : minutes < 48 * 60 ? `${Math.round(minutes / 60)}h` : `${Math.round(minutes / 1440)}d`;
};
function usageMenu(resetsWord, noneText) {
  const line = (label, percent, resetsAt, detail) => [label, `${Math.round(percent)}%`, detail,
    resetsAt > Date.now() ? `${resetsWord} ${shortSpan(resetsAt - Date.now())}` : ''].filter(Boolean).join(' · ');
  // Disabled items are drawn grey and hard to read, so the rows stay enabled and open the window. The AI's name is
  // a section header on macOS 14+ (Darwin 23+), a plain row elsewhere.
  const header = process.platform === 'darwin' && Number(os.release().split('.')[0]) >= 23;
  const items = [];
  const seen = new Set();
  const group = (title, rows, id) => {
    const key = JSON.stringify([title, rows]);
    if (!rows.length || seen.has(key)) return;   // two AIs on one account report the same limits once
    seen.add(key);
    if (items.length) items.push({ type: 'separator' });
    const click = () => openUsageSettings(id);
    items.push(header ? { type: 'header', label: title } : { label: title, click },
      ...rows.map((label) => ({ label, click })));
  };
  for (const report of trayUsage.reported) group(report.title || report.name,
    [...(report.windows || []).map((w) => line(w.label, w.percent, w.resetsAt, w.detail)), ...(report.notes || [])], report.id);
  for (const u of trayUsage.own) group(`${u.name} · Model Loom`,
    [line(`${u.used.toLocaleString('en')} / ${u.limit.toLocaleString('en')}`, (u.used / u.limit) * 100, u.resetsAt)], u.id);
  return items.length ? items : [{ label: noneText, click: () => openUsageSettings() }];
}
// A limit row in the tray's Usage submenu opens Settings → Usage at that AI's card. A window made just now gets the
// action once its page has loaded.
function openUsageSettings(aiId) {
  const fresh = !window || window.isDestroyed();
  showWindow();
  const action = aiId ? `usage:${aiId}` : 'usage';
  if (fresh) window.webContents.once('did-finish-load', () => setTimeout(() => send('app:action', action), 800));
  else send('app:action', action);
}
function trayMenu() {
  const [open, quit, usage, none, resets] = TRAY_LABELS[settings?.language] || TRAY_LABELS.en;
  const menu = Menu.buildFromTemplate([
    { label: open, click: showWindow },
    ...(['darwin', 'win32'].includes(process.platform) ? [{ label: `${computerTexts(settings?.language).tray} (${computerStopLabel})`, enabled: !!computer?.active, click: stopComputerUse }] : []),
    { type: 'separator' },
    { label: usage, submenu: usageMenu(resets, none) },
    { type: 'separator' },
    { label: quit, click: () => { quitting = true; app.quit(); } },
  ]);
  // Opening the menu asks for fresh limits; they show the next time it opens.
  menu.on('menu-will-show', () => refreshTrayUsage());
  return menu;
}
function updateTray() {
  if (tray && !tray.isDestroyed()) tray.setContextMenu(trayMenu());
}
function createTray() {
  const isMac = process.platform === 'darwin';
  const file = isMac ? 'tray-icon-mac.png' : 'tray-icon.png';
  const image = nativeImage.createFromPath(path.join(here, 'renderer', file));
  if (isMac) image.setTemplateImage(true);
  tray = new Tray(image);
  tray.setToolTip('Model Loom');
  tray.setContextMenu(trayMenu());
  refreshTrayUsage();
  if (process.platform !== 'darwin') tray.on('click', showWindow);
}
// One copy at a time: starting it again brings the open window forward.
const primary = app.requestSingleInstanceLock();
if (!primary) app.exit(0);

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
// Quitting while a Multi AI team works: the question, then its buttons (Cancel, Quit).
const QUIT_TASKS_TEXTS = {
  en: ['Multi AI tasks are still running', 'Quitting stops them, the jobs their members started in the background too. Quit anyway?', 'Cancel', 'Quit'],
  uk: ['Задачі Multi AI ще виконуються', 'Вихід зупинить їх разом із завданнями, які учасники запустили у фоні. Все одно вийти?', 'Скасувати', 'Вийти'],
  de: ['Multi-AI-Aufgaben laufen noch', 'Beenden stoppt sie, auch die Hintergrundjobs ihrer Mitglieder. Trotzdem beenden?', 'Abbrechen', 'Beenden'],
  es: ['Las tareas de Multi AI siguen en curso', 'Salir las detendrá, también los trabajos en segundo plano de sus miembros. ¿Salir de todos modos?', 'Cancelar', 'Salir'],
  fr: ['Des tâches Multi AI sont en cours', 'Quitter les arrête, ainsi que les travaux lancés en arrière-plan par leurs membres. Quitter quand même ?', 'Annuler', 'Quitter'],
  it: ['Le attività Multi AI sono ancora in corso', 'Uscire le interrompe, insieme ai processi in background avviati dai membri. Uscire comunque?', 'Annulla', 'Esci'],
  pl: ['Zadania Multi AI wciąż trwają', 'Zamknięcie je zatrzyma, razem z zadaniami uruchomionymi przez członków w tle. Zamknąć mimo to?', 'Anuluj', 'Zamknij'],
  pt: ['Tarefas do Multi AI ainda estão em execução', 'Sair irá pará-las, incluindo os trabalhos em segundo plano dos membros. Sair mesmo assim?', 'Cancelar', 'Sair'],
  ko: ['Multi AI 작업이 아직 실행 중입니다', '종료하면 멤버가 백그라운드에서 시작한 작업까지 모두 중지됩니다. 그래도 종료할까요?', '취소', '종료'],
  tr: ['Multi AI görevleri hâlâ çalışıyor', 'Çıkmak, üyelerin arka planda başlattığı işler dahil hepsini durdurur. Yine de çıkılsın mı?', 'İptal', 'Çık'],
};
let quitConfirmed = false;

// Asks in the window's own dialog, in the app's theme, instead of a system message box: resolves true for the
// action, false for Cancel. With no window to ask in (or one that does not answer) it falls back to the system box.
const asks = new Map();
let askCount = 0;
ipcMain.on('ui:answer', (event, id, answer) => {
  if (!window || event.sender !== window.webContents) return;
  asks.get(id)?.(!!answer);
  asks.delete(id);
});
function askInWindow({ message, detail = '', ok, cancel, danger = true }) {
  if (!window || window.isDestroyed() || window.webContents.isLoading()) {
    const options = { type: 'warning', message, detail, buttons: [cancel, ok], defaultId: 0, cancelId: 0, noLink: true };
    return dialog.showMessageBox(...(window && !window.isDestroyed() ? [window] : []), options).then(({ response }) => response === 1);
  }
  const id = ++askCount;
  return new Promise((resolve) => {
    asks.set(id, resolve);
    window.webContents.once('destroyed', () => { asks.delete(id); resolve(false); });
    showWindow();
    window.webContents.send('ui:ask', id, { message, detail, ok, cancel, danger });
  });
}
// A team's work does not outlive the app unasked: its tasks, and the jobs its members detached, which would otherwise
// run on with no chat left to stop them (a reopened chat gets a new team and mark).
// Returns true to quit now; false holds the quit while the window asks, and quits again on Quit.
let quitAsking = false;
function confirmQuitTeams() {
  if (quitConfirmed) return true;
  const teams = [...sessions.values()].map((session) => session.team).filter(Boolean);
  const left = markedProcessesSync(teams.map((team) => team.teamMark));
  if (teams.some((team) => team.busy) || left.length) {
    if (quitAsking) return false;
    quitAsking = true;
    const [message, detail, cancel, quit] = QUIT_TASKS_TEXTS[settings?.language] || QUIT_TASKS_TEXTS.en;
    askInWindow({ message, detail, ok: quit, cancel }).then((yes) => {
      quitAsking = false;
      if (!yes) return;
      stopTeamsForQuit();
      app.quit();
    });
    return false;
  }
  stopTeamsForQuit();
  return true;
}
function stopTeamsForQuit() {
  const teams = [...sessions.values()].map((session) => session.team).filter(Boolean);
  const left = markedProcessesSync(teams.map((team) => team.teamMark));
  quitConfirmed = true;
  for (const team of teams) team.abort();
  for (const pid of left) try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ }
  return true;
}
if (primary) {
  app.on('before-quit', (event) => {
    if (!confirmQuitTeams()) {
      event.preventDefault();
      quitting = false;
      return;
    }
    quitting = true;
    computer?.close();
    if (app.isReady()) globalShortcut.unregisterAll();
    if (contextsWrite) writeContexts();
    codexAccount?.close();
    codexRuntime?.close();
  });
  app.on('second-instance', showWindow);

  loadLoginPath();

  app.whenReady().then(() => {
    sweepCopies();
    // Match the AppUserModelID placed on the Start Menu shortcut by the NSIS installer.
    if (process.platform === 'win32' && app.isPackaged) app.setAppUserModelId('dev.modelloom.desktop');
    // Requests a day are counted in the pacing proxy; the ring and Settings → Usage hear of each one.
    setPaceStore(path.join(app.getPath('userData'), 'requests-today.json'), () => usageChanged());
    try { migration = migrateLegacyKeys(app, safeStorage); } catch (error) { console.error('Model Loom: could not move the API keys:', error); }
    settings = loadSettings();
    powerMonitor.on('on-battery', updateKeepAwake);
    powerMonitor.on('on-ac', updateKeepAwake);
    // Folders from before the date was kept get one, so the folder order is stable from now on.
    if ((settings.recentFolders || []).some((f) => !settings.folderAdded?.[f]) && settings.recentFolders.length) {
      const [newest] = settings.recentFolders;
      settings.recentFolders = settings.recentFolders.slice(1);
      rememberFolder(newest);
    }
    setTemplateDir(path.join(app.getPath('userData'), 'warm-templates'));
    setSpeedLog(path.join(app.getPath('userData'), 'relay-speed.jsonl'));
    protocol.handle('desk-media', serveMedia);
    startUpdates();
    createWindow();
    createTray();
    // An update can move an alias (opus) to a newer version: ask at every start, so the AI's name shows it.
    refreshClaudeNames();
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
}
