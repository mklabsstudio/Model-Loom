// Chat window: sessions in the sidebar, one message view per session, streaming SDK events into it.
(() => {
  const $ = (id) => document.getElementById(id);
  const el = (tag, className, html) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (html !== undefined) node.innerHTML = html;
    return node;
  };
  // The key of a shortcut whatever the keyboard's language: a letter of another alphabet (з, ㅔ) counts as the
  // Latin one on the same key. Latin layouts keep their own letters (AZERTY, Dvorak).
  const shortcutKey = window.shortcutKey = ({ key = '', code = '' }) => {
    if (/^[\x20-\x7e]$/.test(key) || (key.length > 1 && key !== 'Process')) return key.toLowerCase();
    return code === 'Comma' ? ',' : (/^(?:Key|Digit)(.)$/.exec(code)?.[1] || key).toLowerCase();
  };
  const state = {
    settings: null,
    sessions: new Map(),
    activeId: null,                         // null: the new-chat screen
    draft: { folder: '', branch: '', git: null, mode: 'default', thinking: 'high', provider: '' },
    attachments: [],
    history: [],                            // saved chats of the recent folders
    historyLoaded: false,                   // until then the chat list shows placeholder rows
    pinned: new Set(),                      // session ids pinned to the top
    unread: new Set(),                      // saved chats marked unread
  };

  // ---------------------------------------------------------------- sessions

  function newSessionView(id, options) {
    const session = sessionState(id, options);
    state.sessions.set(id, session);
    return session;
  }
  // A chat's state and view; newSessionView keeps it among the open chats, a preview (previewChat) does not.
  function sessionState(id, { cwd, title, branch, mode }) {
    return {
      id, cwd, branch, mode, title: title || 'New session', view: el('div', 'session-view'),
      status: 'starting', model: '', blocks: new Map(), tools: new Map(), streamedMessages: new Set(), context: null, contextMembers: [],
      connectors: [], outputs: new Map(), sdkId: null, lastActivity: Date.now(),
      tasks: new Map(), taskCalls: new Map(), tasksOpen: null, background: [], stoppingTasks: new Set(), foreground: new Set(), questions: new Map(), skillCalls: new Map(),
    };
  }

  async function startSession({ resume, title, cwd, store, time } = {}) {
    const folder = cwd || state.draft.folder;
    if (!folder) {
      showToast('Choose a folder first');
      return null;
    }
    const branch = resume ? '' : state.draft.branch;
    let created;
    try {
      created = await window.desk.createSession({ cwd: folder, branch, permissionMode: state.draft.mode, thinking: state.draft.thinking, resume, store, provider: state.draft.provider });
    } catch (error) {
      showToast(`Could not start the session: ${error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')}`);
      return null;
    }
    const session = newSessionView(created.id, { cwd: created.cwd, title, branch: branch || state.draft.git?.current, mode: state.draft.mode });
    session.seenAt = Date.now();
    session.thinking = state.draft.thinking;
    session.provider = created.provider;
    session.sdkId = created.sdkSessionId || resume || null;
    session.conversationId = created.conversationId;
    session.store = created.store ?? undefined;   // a chat carried to the other engine changes its store
    // An opened saved chat keeps the time of its last message; only new activity moves it up.
    if (time) session.lastActivity = time;
    if (resume) await loadHistoryInto(session, session.sdkId);
    activate(session.id);
    if (resume) refreshContext(session);    // the chat's last saved context, until its next answer
    return session;
  }

  // Claude Code's header chevrons: ‹ › walk through the chats opened in this window.
  let navHistory = [null];                 // null is the new-session screen
  let navIndex = 0;
  let navJump = false;
  const updateNav = () => {
    $('chat-back').disabled = navIndex <= 0;
    $('chat-forward').disabled = navIndex < 0 || navIndex >= navHistory.length - 1;
  };
  const navTo = (delta) => {
    const i = navIndex + delta;
    if (i < 0 || i >= navHistory.length) return;
    navIndex = i;
    navJump = true;
    activate(navHistory[navIndex]);
    navJump = false;
    updateNav();
  };
  $('chat-back').onclick = () => navTo(-1);
  $('chat-forward').onclick = () => navTo(1);
  // The header: the name renames the chat in place, the chevron opens the same menu as a right-click on
  // the chat in the sidebar.
  const activeEntry = () => chatEntries().find((entry) => entry.session && entry.session.id === state.activeId);
  const renameActive = () => {
    const entry = activeEntry();
    if (entry?.sdkId) renameEntry(entry, $('chat-title'));
  };
  $('chat-title').onclick = renameActive;
  $('chat-title').onkeydown = (event) => {
    if (event.key === 'Enter') renameActive();
  };
  $('title-menu').onclick = () => {
    const entry = activeEntry();
    if (entry) openMenu($('title-menu'), chatMenu(entry, $('chat-title')));
  };

  // The attachment open over a chat belongs to that chat: it hides when another chat is shown and comes back with its own.
  const openViewers = new Map();           // chat id (null: the new-session screen) → what its viewer showed
  function activate(id) {
    const left = active();
    if (id !== state.activeId) stashViewer(state.activeId);
    if (left) left.seenAt = Date.now();   // auto-close counts from when the chat was last on screen
    state.activeId = id;
    if (!navJump && navHistory[navIndex] !== id) {
      navHistory = navHistory.slice(0, navIndex + 1);
      navHistory.push(id);
      navIndex = navHistory.length - 1;
    }
    updateNav();
    if (state.sessions.has(id)) Object.assign(state.sessions.get(id), { unread: false, done: false });
    const session = active();
    $('messages').replaceChildren(session ? session.view : startView());
    if (session) relayoutChat();
    $('mode-select').value = session ? session.mode : state.draft.mode;
    showThinking(session?.thinking || state.draft.thinking);
    renderAiSelect();
    updateHeader();
    renderOpenList();
    renderContext();
    renderTasks();
    renderBackground();
    showDraft();
    $('input').focus();
    if (session) scrollToEnd(true);
    renderChapters(session);
    announce('desk:session');
    restoreViewer(id);
  }

  // Drafts: what is typed and not sent, per chat and per folder on the new-chat screen. Kept on this
  // computer, so they survive switching chats and restarting the app.
  const drafts = (() => {
    try {
      return JSON.parse(localStorage.getItem('drafts') || '{}');
    } catch {
      return {};
    }
  })();
  const draftKey = (session = active()) => (session ? `chat:${session.sdkId || session.id}` : `new:${state.draft.folder}`);
  let draftSaveTimer = null;
  function setDraft(key, text) {
    const had = !!drafts[key];
    if (text.trim()) drafts[key] = text;
    else delete drafts[key];
    clearTimeout(draftSaveTimer);
    draftSaveTimer = setTimeout(() => {
      try { localStorage.setItem('drafts', JSON.stringify(drafts)); } catch { /* not kept */ }
    }, 300);
    if (had !== !!drafts[key]) renderChatList();
    else if (key.startsWith('new:')) {
      const row = [...$('chat-list').querySelectorAll('[data-draft]')].find((item) => item.dataset.draft === key);
      if (row) row.querySelector('.label').textContent = draftLabel(key);
    }
  }
  // Files and images attached but not sent belong to the same chat as the typed draft. Kept in memory
  // only: an image can be large, and the files may be gone after a restart.
  const attachmentDrafts = new Map();
  let shownDraftKey = null;
  function showDraft() {
    const key = draftKey();
    if (key === shownDraftKey) return;
    if (shownDraftKey !== null) {
      if (state.attachments.length) attachmentDrafts.set(shownDraftKey, state.attachments);
      else attachmentDrafts.delete(shownDraftKey);
    }
    shownDraftKey = key;
    $('input').value = drafts[key] || '';
    state.attachments = attachmentDrafts.get(key) || [];
    renderAttachments();
    autoGrow();
  }

  // The side panel (panel.js) listens to these.
  const announce = (name, session) => document.dispatchEvent(new CustomEvent(name, { detail: session }));
  const FILE_TOOLS = { Edit: 'file_path', MultiEdit: 'file_path', Write: 'file_path', NotebookEdit: 'notebook_path' };

  const active = () => state.sessions.get(state.activeId);

  // A chat that ends while the user is looking at it is already seen.
  // Settings → Notifications: a system notification about a chat, unless that chat is on screen with the window in
  // front. One per turn's end: a limit or an error is not followed by "finished".
  const NOTIFY_TEXT = {
    action: 'Needs action: an approval or a question waits for you',
    done: 'Finished the task',
    limit: 'Limit reached',
    reset: 'The limit has reset: the chat can go on',
    error: 'An error occurred',
  };
  // When (Settings → Notifications → Show): 'away' (default) unless the chat is on screen with the window in front,
  // 'background' only while Model Loom is not in front, 'always' even for the chat on screen.
  function notifyHidden(session, when) {
    if (when === 'always') return false;
    if (when === 'background') return document.hasFocus();
    return session.id === state.activeId && document.hasFocus();
  }
  // A chat's own kind of notice: "needs action" can come many times a turn; the end of a turn only once (a limit or an
  // error is not followed by "finished"); "the limit has reset" once per limit.
  const notifySdk = new Map();            // notification's chat id → its chat file, to open it after Auto-close
  const isLimitBanner = (text) => /^\s*you(?:['’]ve| have)?\s+(?:hit|reached)\s+(?:your|the)\b[^\n]*\blimit\b[^\n]*\bresets?\b/i.test(text);
  const isLimitError = (text, code) => /^(?:rate[_-]limit(?:[_-]error)?|usage[_-]?limit[_-]?exceeded)$/i.test(code || '')
    || /\b(?:hit|reached) your\b.*\blimit\b|\busage limit\b|\brate limit\b|\btoo many requests\b/i.test(text);

  function notifyResult(session, failed, detail, code) {
    if (isLimitBanner(detail) || (failed && isLimitError(detail, code))) notify(session, 'limit', detail);
    else notify(session, failed ? 'error' : 'done', failed ? detail : '');
  }

  function notify(session, kind, detail = '', late = false) {
    const prefs = state.settings?.notifications || {};
    if (kind === 'limit') watchLimitReset(session, detail);
    const turnEnd = !['action', 'reset'].includes(kind);
    if (turnEnd && session.notified) return;
    if (turnEnd) session.notified = kind;
    if (prefs.enabled === false || prefs[kind] === false || (!late && notifyHidden(session, prefs.when))) return;
    const text = String(detail || '').replace(/\s+/g, ' ').trim();
    const label = window.i18n?.t(NOTIFY_TEXT[kind]) ?? NOTIFY_TEXT[kind];
    const body = text ? `${label}: ${text}` : label;
    if (session.sdkId) notifySdk.set(session.id, session.sdkId);
    window.desk.notify({ title: session.title || 'Model Loom', body, chatId: session.id }).catch(() => {});
  }
  window.desk.onNotificationOpen((chatId) => {
    if (state.sessions.has(chatId)) return activate(chatId);
    const sdkId = notifySdk.get(chatId);
    const entry = sdkId && chatEntries().find((e) => e.sdkId === sdkId);
    if (entry) openEntry(entry);
  });

  // "The limit has reset": when a chat stops at a limit, the time it ends is taken from the usage windows of the chat's
  // AI (Settings → Usage: the latest reset among the used-up ones), else from the limit's own text ("resets 3pm",
  // "resets 15:30"). No time known: no notice. A new turn of the chat (sent anyway, or with another AI) cancels it.
  // A timer can't be trusted to fire on time: while the Mac sleeps its clock stops, so a limit that reset during the
  // sleep would be told about only (sleep length) late. The reset time is kept as a wall-clock moment instead and
  // checked every 30 s and when the window gets focus or becomes visible, so after waking the notice comes at once.
  const resetDue = new Map();             // chat id → { session, at }
  function checkResets() {
    const now = Date.now();
    for (const [id, { session, at }] of resetDue) {
      if (now < at) continue;
      resetDue.delete(id);
      // Found late (the Mac slept through the reset): the user wasn't there when it happened, so tell even if this
      // chat is open and focused now.
      notify(session, 'reset', '', now - at > 60_000);
    }
  }
  setInterval(checkResets, 30_000);
  window.addEventListener('focus', checkResets);
  document.addEventListener('visibilitychange', checkResets);
  function resetTimeFromText(text) {
    const m = /\bresets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i.exec(text || '');
    if (!m) return 0;
    let hour = Number(m[1]) % (m[3] ? 12 : 24);
    if (m[3]?.toLowerCase() === 'pm') hour += 12;
    const at = new Date();
    at.setHours(hour, Number(m[2] || 0), 0, 0);
    if (at.getTime() <= Date.now()) at.setDate(at.getDate() + 1);
    return at.getTime();
  }
  function watchLimitReset(session, text) {
    resetDue.delete(session.id);
    const provider = session.provider || state.settings?.activeProvider || '';
    const ids = new Set(provider.startsWith(MULTI)
      ? (state.settings.multis || []).find((m) => MULTI + m.id === provider)?.members.map((m) => m.provider) || []
      : [provider]);
    const now = Date.now();
    const used = limitWindows().filter((w) => ids.has(w.id) && w.percent >= 100 && w.resetsAt > now);
    const at = used.length ? Math.max(...used.map((w) => w.resetsAt)) : resetTimeFromText(text);
    if (!(at > now)) return;
    resetDue.set(session.id, { session, at: at + 30_000 });
  }

  function markUnseen(session) {
    session.unread = !(session.id === state.activeId && document.hasFocus());
  }
  window.addEventListener('focus', () => {
    if (active()?.unread) {
      active().unread = false;
      renderOpenList();
    }
  });

  function setStatus(session, status) {
    const was = session.status;
    session.status = status;
    session.view.classList.toggle('working', status === 'running');   // the steps row of the running turn says "Thinking…"
    // A new turn may notify again; a limit or an error already told about stands for the turn's end.
    if (status === 'running' && was !== 'waiting') {
      session.notified = '';
      session.done = false;
      resetDue.delete(session.id);
    }
    if (status === 'waiting' && was !== 'waiting') notify(session, 'action');
    reportWorking();
    if (!['starting', 'running', 'waiting'].includes(status)) clearImageGenerations(session);
    if (session.id === state.activeId) updateHeader();
    renderOpenList();
  }

  function updateHeader() {
    const session = active();
    if (!session) {
      $('chat-title').textContent = 'Model Loom';
      $('title-switch').title = 'Switch chat';
      $('status').textContent = '';
      $('status').className = 'status';
      $('stop').hidden = true;
      renderAiSelect();
      return;
    }
    $('chat-title').textContent = session.title;
    const folder = session.cwd.split('/').pop();
    const details = [folder, session.branch && `⎇ ${session.branch}`, session.model].filter(Boolean).join('  ·  ');
    $('title-switch').title = `${session.title}\n${details}\n${session.cwd}`;
    $('status').textContent = { starting: 'Starting', running: 'Working', idle: '', waiting: 'Needs you', ended: 'Ended', error: 'Error' }[session.status] ?? '';
    $('status').className = `status ${session.status}`;
    $('stop').hidden = !(session.status === 'running' || session.status === 'waiting');
    renderAiSelect();
  }

  // One list like Claude's: Pinned first, then a section per folder (the folder with the newest chat
  // first), newest chats first inside, and Archived at the bottom. Open chats and saved ones are the
  // same list; a saved chat that is open shows as the open one.
  function chatEntries() {
    // A fork knows the chat it was made from (the SDK writes it into the fork's file; a fork made just now
    // remembers it until the list is read again).
    const parents = new Map(state.history.map((info) => [info.sessionId, info.forkedFrom]));
    const leads = new Map(state.history.map((info) => [info.sessionId, info.teamOf]));
    const open = [...state.sessions.values()].map((session) => ({
      key: session.conversationId || session.sdkId || session.id, sdkId: session.sdkId, title: session.title, time: session.lastActivity, cwd: session.cwd, session, store: session.store,
      archived: !!session.archived, forkedFrom: parents.get(session.sdkId) || session.forkedFrom, teamOf: leads.get(session.sdkId),
    }));
    const openIds = new Set(open.map((entry) => entry.key));
    const saved = state.history.filter((info) => !openIds.has(info.conversationId || info.sessionId)).map((info) => ({
      key: info.conversationId || info.sessionId, sdkId: info.sessionId, cwd: info.cwd, time: info.lastModified, archived: info.tag === 'archived', store: info.store,
      forkedFrom: info.forkedFrom, teamOf: info.teamOf,
      // A Claude Code chat (the Claude app, the terminal) not yet continued here goes to its own section.
      claudeCode: info.origin === 'claude-code' && !info.usedHere,
      // The SDK's summary is the latest prompt once there is one, so a chat would be renamed by every new
      // message; a chat is named by its first message unless the user renamed it.
      title: chatName(info.customTitle || info.firstPrompt || info.summary || info.sessionId.slice(0, 8)),
    }));
    return [...open, ...saved];
  }

  // A Multi AI task stopped from outside reaches the lead as a report added to the user's next message
  // (AgentSession.sendPrepared, interrupted-report.js). It is not what the user wrote: a reopened chat leaves it out.
  const INTERRUPTED_REPORT = /\n\n# Model Loom: [^\n]*'s task was stopped before its report\n[\s\S]*?\nNothing of this is verified\.[^\n]*/g;
  // Excerpts of the older history put before the user's message after a compaction or trim (AgentSession.sendPrepared).
  const RECALLED = /^Historical excerpts \(reference only, [^\n]*\):\n[\s\S]*?\n\nCurrent user request:\n/;
  function withoutAdded(text) {
    return String(text || '').replace(RECALLED, '').replace(INTERRUPTED_REPORT, '');
  }

  // A chat's name on one line and at most 200 characters, as the SDK makes a Claude chat's first prompt.
  // A Codex chat keeps its whole first message, which can be a long brief or a whole compressed chat.
  function chatName(text, max = 200) {
    const line = withoutAdded(text).replace(/\n\nAttached:\n[\s\S]*$/, '').replace(/\s+/g, ' ').trim();
    return line.length > max ? `${line.slice(0, max - 1).trim()}…` : line;
  }

  // A session in a worktree of a recent folder belongs to that folder's section.
  function sectionFolder(cwd) {
    const recent = state.settings?.recentFolders || [];
    if (recent.includes(cwd)) return cwd;
    const worktree = /\/\.agent-desk\/worktrees\/(.+)-[^/]*$/.exec(cwd)?.[1];
    return recent.find((folder) => worktree && worktree.startsWith(folderName(folder))) || cwd;
  }

  // Collapsed sections, remembered on this computer. Archived starts collapsed.
  const collapsed = (() => {
    try {
      return new Set(JSON.parse(localStorage.getItem('collapsed-sections') || '["archived"]'));
    } catch {
      return new Set(['archived']);
    }
  })();
  function toggleSection(key) {
    if (collapsed.has(key)) collapsed.delete(key);
    else collapsed.add(key);
    try { localStorage.setItem('collapsed-sections', JSON.stringify([...collapsed])); } catch { /* not remembered */ }
    renderChatList();
  }

  // Folds every open sub-folder of keys, or opens them all again when all are folded (Folders, Claude Code, Archived).
  function foldAllButton(keys) {
    const anyOpen = keys.some((key) => !collapsed.has(key));
    const button = el('button', 'icon-button tiny folders-fold', anyOpen
      ? '<svg viewBox="0 0 20 20" class="side-icon"><path d="M6 4l4 4 4-4M6 16l4-4 4 4"/></svg>'
      : '<svg viewBox="0 0 20 20" class="side-icon"><path d="M6 7l4-4 4 4M6 13l4 4 4-4"/></svg>');
    button.type = 'button';
    button.title = anyOpen ? 'Collapse all folders' : 'Expand all folders';
    button.setAttribute('aria-label', button.title);
    button.onclick = () => {
      for (const key of keys) anyOpen ? collapsed.add(key) : collapsed.delete(key);
      try { localStorage.setItem('collapsed-sections', JSON.stringify([...collapsed])); } catch { /* not remembered */ }
      renderChatList();
    };
    return button;
  }

  const RECENT_COUNT = 5;
  // A Multi AI member's or planner's own chat: it never shows in Recent, only the lead's chat does.
  const isTeamTask = (entry) => !!entry.teamOf && entry.teamOf !== entry.sdkId;
  // A folder section shows its newest chats; the older ones are behind "Show more". Only one folder is
  // expanded at a time: expanding another folds the one open before.
  const FOLDER_SHOWN = 15;
  let expandedSection = null;
  const limited = (key) => key.startsWith('folder:') || key.startsWith('claude-code:') || key.startsWith('archived:');

  // Pinned, then Recent (the five newest chats of any folder), then a section per folder (newest added
  // folder first) with all of its chats, those in Recent too, so a folder whose chats are all recent
  // still has its section. Then Archived. Chats in every section are newest first, by their last message.
  let folderDrag = null;                             // the pinned folder being moved by its handle
  function renderChatList() {
    if (!state.historyLoaded) return;                // the placeholder rows stay until the saved chats are read
    if (folderDrag) return;                          // a pinned folder being moved redraws the list when dropped
    const pinned = [];
    const recent = [];
    const archived = [];
    const claudeCode = [];
    const folders = new Map();
    const entries = chatEntries().sort((a, b) => b.time - a.time);
    // A Multi AI team's task chats (its members' and planners' own chats) go under the lead's chat, not into
    // Recent or the folder; with the lead's chat gone from the list they show as chats of their own.
    const ids = new Set(entries.map((entry) => entry.sdkId).filter(Boolean));
    teamTasks = new Map();
    for (const entry of entries) {
      if (!entry.teamOf || !ids.has(entry.teamOf) || entry.teamOf === entry.sdkId) continue;
      if (!teamTasks.has(entry.teamOf)) teamTasks.set(entry.teamOf, []);
      teamTasks.get(entry.teamOf).push(entry);
    }
    const tasks = new Set([...teamTasks.values()].flat());
    for (const entry of entries) {
      if (tasks.has(entry)) continue;
      if (entry.archived) archived.push(entry);
      else if (entry.sdkId && state.pinned.has(entry.sdkId)) pinned.push(entry);
      else if (entry.claudeCode) claudeCode.push(entry);
      else {
        // A team's task chat whose lead's chat is not in the list stays in its folder: Recent has only lead chats.
        if (recent.length < RECENT_COUNT && !isTeamTask(entry)) recent.push(entry);
        const folder = sectionFolder(entry.cwd);
        if (!folders.has(folder)) folders.set(folder, []);
        folders.get(folder).push(entry);
      }
    }
    for (const key of new Set([...Object.keys(drafts), ...attachmentDrafts.keys(), draftKey()])) {
      if (!key.startsWith('new:') || !key.slice(4) || !hasFolderDraft(key.slice(4))) continue;
      if (!folders.has(key.slice(4))) folders.set(key.slice(4), []);
    }
    const nodes = [];
    const pinnedFolders = state.settings?.pinnedFolders || [];
    const section = (key, title, entries, folder, sub) => {
      const closed = collapsed.has(key);
      // A folder's name (a project folder, or one inside Claude Code or Archived) and a category (Recent, Pinned,
      // Claude Code, Archived) have their own text sizes (Settings → Appearance → Text Size).
      const kind = folder || sub ? 'folder-title' : 'category-title';
      const head = el('div', `section-title section-head ${kind}${closed ? ' closed' : ''}${sub ? ' sub' : ''}`);
      head.dataset.section = key;
      // A pinned folder carries the pin glyph of a pinned chat after its name.
      const pin = folder && pinnedFolders.includes(folder) ? '<svg viewBox="0 0 20 20" class="ico folder-pin" aria-label="Pinned"><path d="M8 3h4l-.6 4.5 2.6 2.5H6l2.6-2.5L8 3zM10 10v7"/></svg>' : '';
      const toggle = el('button', 'section-toggle', `<span>${escapeHtml(title)}</span>${pin}<span class="chev">⌄</span>`);
      toggle.type = 'button';
      toggle.title = folder || title;
      toggle.onclick = () => toggleSection(key);
      head.append(toggle);
      if (pin) addPinnedFolderDrag(head, folder);
      if (folder) {
        const add = el('button', 'icon-button tiny add', '+');
        add.title = `New session in ${title}`;
        add.onclick = () => newChatIn(folder);
        head.append(add);
        head.oncontextmenu = (event) => {
          event.preventDefault();
          const isPinned = pinnedFolders.includes(folder);
          openMenu({ getBoundingClientRect: () => ({ left: event.clientX, bottom: event.clientY }) }, [
            { label: SHOW_IN_FILES, run: () => window.desk.files.reveal(folder, '.') },
            { label: isPinned ? 'Unpin' : 'Pin', key: 'P', run: () => setFolderPinned(folder, !isPinned) },
          ]);
        };
      }
      nodes.push(head);
      const draft = folder && hasFolderDraft(folder);
      // Under a folded section stay in view, as a draft does: the chat open now (until another one is opened or it is
      // closed), and the chats at work, waiting for the user or finished and not opened yet.
      const kept = closed ? (entries || []).filter((entry) => entry.session && state.sessions.has(entry.session.id) && staysInView(entry.session)) : [];
      if ((!closed && entries) || draft || kept.length) {
        const list = el('ul', `list${sub ? ' sub' : ''}`);
        if (draft) list.append(folderDraftRow(folder));
        for (const entry of kept) list.append(chatRow(entry));
        if (!closed) {
          const limit = limited(key) && expandedSection !== key ? FOLDER_SHOWN : Infinity;
          // An expanded folder marks its first row past the newest ones: "Show less" folds the list up to it.
          const { rows, hidden } = forkTree(entries, limit, limited(key) ? FOLDER_SHOWN : Infinity);
          list.append(...rows);
          if (hidden || (expandedSection === key && forkRoots(entries).length > FOLDER_SHOWN)) list.append(showMoreRow(key, hidden));
        }
        nodes.push(list);
      }
      return !closed;
    };
    // A section with a sub-folder per project, the project with the newest chat first, each folded on its own
    // (Claude Code's chats, Archived); the fold-all button in its head folds those sub-folders.
    const groupedSection = (key, title, chats) => {
      const byFolder = new Map();
      for (const entry of chats) {
        const folder = sectionFolder(entry.cwd || '');
        if (!byFolder.has(folder)) byFolder.set(folder, []);
        byFolder.get(folder).push(entry);
      }
      const at = nodes.length;
      const open = section(key, title, collapsed.has(key) ? chats : undefined);
      if (open) nodes[at].append(foldAllButton([...byFolder.keys()].map((folder) => `${key}:${folder}`)));
      if (!open) return;
      const subNames = [...byFolder.keys()].map(folderName);
      for (const [folder, entries] of byFolder) {
        const name = folderName(folder);
        const subTitle = subNames.filter((n) => n === name).length > 1 ? `${name} · ${folderName(folder.split('/').slice(0, -1).join('/'))}` : name;
        section(`${key}:${folder}`, subTitle, entries, null, true);
      }
    };
    const codeSection = () => groupedSection('claude-code', 'Claude Code', claudeCode);
    // Claude Code's chats: above or below Model Loom's (Settings → General).
    const codeOnTop = state.settings?.claudeCodeChats === 'top';
    if (pinned.length) section('pinned', 'Pinned', pinned);
    if (codeOnTop && claudeCode.length) codeSection();
    if (recent.length) section('recent', 'Recent', recent);
    // Two folders with the same name are told apart by their parent folder.
    const names = [...new Set([...folders.keys(), ...pinnedFolders])].map(folderName);
    const label = (folder) => {
      const name = folderName(folder);
      return names.filter((n) => n === name).length > 1 ? `${name} · ${folderName(folder.split('/').slice(0, -1).join('/'))}` : name;
    };
    const added = state.settings?.folderAdded || {};
    // Pinned folders right under Recent, the last pinned first, even with no chats yet; then the others.
    const byAdded = [...folders.keys()].filter((f) => !pinnedFolders.includes(f)).sort((a, b) => (added[b] || 0) - (added[a] || 0));
    const folderKeys = [...pinnedFolders, ...byAdded].map((folder) => `folder:${folder}`);
    // "Folders" folds as a whole by its name, as Claude Code does; its fold-all button folds each folder. Folded, it
    // keeps what a folded folder keeps: the drafts and the chats that stay in view.
    if (folderKeys.length) {
      const at = nodes.length;
      const shut = collapsed.has('folders');
      const open = section('folders', 'Folders', shut ? [...folders.values()].flat().sort((a, b) => b.time - a.time) : undefined);
      if (open) {
        nodes[at].append(foldAllButton(folderKeys));
        for (const folder of pinnedFolders) section(`folder:${folder}`, label(folder), folders.get(folder) || [], folder);
        for (const folder of byAdded) section(`folder:${folder}`, label(folder), folders.get(folder), folder);
      } else {
        const draftRows = [...pinnedFolders, ...byAdded].filter((folder) => hasFolderDraft(folder)).map(folderDraftRow);
        if (draftRows.length) {
          if (nodes.length === at + 1) nodes.push(el('ul', 'list'));
          nodes.at(-1).append(...draftRows);
        }
      }
    }
    if (!codeOnTop && claudeCode.length) codeSection();
    if (archived.length) groupedSection('archived', `Archived (${archived.length})`, archived);
    if (!nodes.length) nodes.push(el('div', 'chat-empty', 'No chats yet'));
    window.redrawChatList(() => $('chat-list').replaceChildren(...nodes));
  }

  // Forks under the chat they were made from, as in the Claude app: a line down the side and an arrow on the
  // parent that folds them. A fork whose parent is not in the same list stays at the top level.
  const foldedForks = (() => {
    try { return new Set(JSON.parse(localStorage.getItem('folded-forks') || '[]')); } catch { return new Set(); }
  })();
  // Lead chat id → its team's task chats, newest first (renderChatList fills it). Their group starts folded.
  let teamTasks = new Map();
  const openTeams = (() => {
    try { return new Set(JSON.parse(localStorage.getItem('open-team-tasks') || '[]')); } catch { return new Set(); }
  })();
  function teamTaskRows(lead) {
    const kids = teamTasks.get(lead);
    if (!kids?.length) return [];
    const open = openTeams.has(lead);
    const head = el('li', 'team-tasks');
    const toggle = el('button', `team-toggle${open ? '' : ' folded'}`,
      `<svg viewBox="0 0 10 10"><path d="M2 3.5l3 3 3-3"/></svg><span>Multi AI tasks</span><span class="team-count">${kids.length}</span>`);
    toggle.type = 'button';
    toggle.title = open ? 'Hide Multi AI tasks' : 'Show Multi AI tasks';
    toggle.onclick = (event) => {
      event.stopPropagation();
      if (openTeams.has(lead)) openTeams.delete(lead); else openTeams.add(lead);
      try { localStorage.setItem('open-team-tasks', JSON.stringify([...openTeams])); } catch { /* not remembered */ }
      renderChatList();
    };
    head.append(toggle);
    // Indented with a line down the side like forks; when opened, the task chats follow in the same list, their
    // names in line with the "Multi AI tasks" text.
    const branch = el('li', 'fork-branch');
    const list = el('ul', 'list fork-list');
    list.append(head);
    if (open) list.append(...kids.map((kid) => { const row = chatRow(kid); row.classList.add('team-task'); return row; }));
    branch.append(list);
    return [branch];
  }
  // The row under a folder's newest chats: "Show more" with the count of the hidden ones, or "Show less".
  function showMoreRow(key, hidden) {
    const item = el('li', 'team-tasks show-more');
    const open = !hidden;
    const toggle = el('button', `team-toggle${open ? '' : ' folded'}`,
      `<svg viewBox="0 0 10 10"><path d="M2 3.5l3 3 3-3"/></svg><span>${open ? 'Show less' : 'Show more'}</span>${open ? '' : `<span class="team-count">${hidden}</span>`}`);
    toggle.type = 'button';
    toggle.onclick = (event) => {
      event.stopPropagation();
      if (open) collapseMore(key); else expandMore(key);
    };
    item.append(toggle);
    return item;
  }

  const sectionList = (key) => [...$('chat-list').querySelectorAll('.section-head')].find((h) => h.dataset.section === key)?.nextElementSibling;
  const reduceMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
  // Longer lists move a little longer, never slow.
  const moreDuration = (px) => Math.round(Math.min(420, 200 + Math.abs(px) * 0.09));
  const easeOut = (t) => 1 - (1 - t) ** 3;
  const turnChevron = (list, from, to) => list?.querySelector(':scope > .show-more svg')
    ?.animate([{ transform: `rotate(${from}deg)` }, { transform: `rotate(${to}deg)` }], { duration: 200, easing: 'ease-out' });

  // "Show more": the list grows open from its height before, the older chats fading in. Another folder folded
  // above it does not move this one away from under the pointer.
  function expandMore(key) {
    const box = $('chat-list');
    const before = sectionList(key);
    const from = before?.offsetHeight || 0;
    const top = before?.getBoundingClientRect().top;
    const kept = before ? before.children.length - 1 : 0;      // its rows without the "Show more" row
    expandedSection = key;
    renderChatList();
    const list = sectionList(key);
    if (!list) return;
    if (top !== undefined) box.scrollTop += list.getBoundingClientRect().top - top;
    if (reduceMotion() || !from) return;
    const to = list.offsetHeight;
    const duration = moreDuration(to - from);
    list.style.overflow = 'hidden';
    const grow = list.animate([{ height: `${from}px` }, { height: `${to}px` }], { duration, easing: 'cubic-bezier(0.23, 1, 0.32, 1)' });
    grow.onfinish = grow.oncancel = () => { list.style.overflow = ''; };
    for (const row of [...list.children].slice(kept, -1)) {
      row.animate([{ opacity: 0, transform: 'translateY(-4px)' }, { opacity: 1, transform: 'none' }], { duration: Math.min(duration, 260), easing: 'ease-out', fill: 'backwards', delay: 40 });
    }
    turnChevron(list, -90, 0);
  }

  // "Show less": the list shrinks back to its newest chats while the sidebar scrolls along, so the last chat
  // still shown and the "Show more" under it end up in view instead of the folder below.
  function collapseMore(key) {
    const box = $('chat-list');
    const list = sectionList(key);
    expandedSection = null;
    const cut = list?.querySelector(':scope > .more-start');
    if (!list || !cut) return renderChatList();
    const more = list.lastElementChild;
    const y = (node) => node.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop;
    const from = list.offsetHeight;
    const to = y(cut) - y(list) + more.offsetHeight;
    const scrollFrom = box.scrollTop;
    const pad = 12;
    const maxAfter = box.scrollHeight - (from - to) - box.clientHeight;
    const bottom = y(cut) + more.offsetHeight + pad;           // the "Show more" row's bottom after folding
    const scrollTo = Math.max(0, Math.min(maxAfter, scrollFrom + box.clientHeight > bottom ? bottom - box.clientHeight : scrollFrom));
    const finish = () => {
      renderChatList();
      box.scrollTop = scrollTo;
      turnChevron(sectionList(key), 0, -90);
    };
    if (reduceMotion()) return finish();
    const duration = moreDuration(from - to);
    list.style.overflow = 'hidden';
    // The older chats stay and slide under the shrinking edge; only "Show less" fades, the edge passing it.
    more.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 120, easing: 'ease-in', fill: 'forwards' });
    const start = performance.now();
    const step = (now) => {
      const t = easeOut(Math.min(1, (now - start) / duration));
      list.style.height = `${from + (to - from) * t}px`;
      box.scrollTop = scrollFrom + (scrollTo - scrollFrom) * t;
      if (t < 1 && list.isConnected) requestAnimationFrame(step);
      else finish();
    };
    requestAnimationFrame(step);
  }
  // The chats of a list that are not forks shown under another chat of it.
  function forkRoots(entries) {
    const ids = new Set(entries.map((entry) => entry.sdkId).filter(Boolean));
    return entries.filter((entry) => !(entry.forkedFrom && ids.has(entry.forkedFrom) && entry.forkedFrom !== entry.sdkId));
  }
  // Rows of the first `limit` top-level chats (their forks and team tasks with them) and how many are left out.
  function forkTree(entries, limit = Infinity, mark = Infinity) {
    const ids = new Set(entries.map((entry) => entry.sdkId).filter(Boolean));
    const children = new Map();
    for (const entry of entries) {
      if (!entry.forkedFrom || !ids.has(entry.forkedFrom) || entry.forkedFrom === entry.sdkId) continue;
      if (!children.has(entry.forkedFrom)) children.set(entry.forkedFrom, []);
      children.get(entry.forkedFrom).push(entry);
    }
    const nested = new Set([...children.values()].flat());
    // All forks of a chat, forks of forks too, in one list one step in: a chain of forks would otherwise step
    // further right with every fork.
    const descendants = (id, out = [], seen = new Set()) => {
      for (const kid of children.get(id) || []) {
        if (seen.has(kid)) continue;
        seen.add(kid);
        out.push(kid);
        if (kid.sdkId) descendants(kid.sdkId, out, seen);
      }
      return out;
    };
    const rows = (entry) => {
      const row = chatRow(entry);
      const tasks = entry.sdkId ? teamTaskRows(entry.sdkId) : [];
      const kids = entry.sdkId ? descendants(entry.sdkId) : [];
      if (!kids.length) return [row, ...tasks];
      const folded = foldedForks.has(entry.sdkId);
      const toggle = el('button', `fork-toggle${folded ? ' folded' : ''}`, '<svg viewBox="0 0 10 10"><path d="M2 3.5l3 3 3-3"/></svg>');
      toggle.type = 'button';
      toggle.title = folded ? 'Show forks' : 'Hide forks';
      toggle.onclick = (event) => {
        event.stopPropagation();
        if (foldedForks.has(entry.sdkId)) foldedForks.delete(entry.sdkId); else foldedForks.add(entry.sdkId);
        try { localStorage.setItem('folded-forks', JSON.stringify([...foldedForks])); } catch { /* not remembered */ }
        renderChatList();
      };
      row.querySelector('.label').after(toggle);
      if (folded) return [row, ...tasks];
      const branch = el('li', 'fork-branch');
      const list = el('ul', 'list fork-list');
      list.append(...kids.flatMap((kid) => [chatRow(kid), ...(kid.sdkId ? teamTaskRows(kid.sdkId) : [])]));
      branch.append(list);
      return [row, ...tasks, branch];
    };
    const roots = entries.filter((entry) => !nested.has(entry));
    return {
      rows: roots.slice(0, limit).flatMap((entry, i) => {
        const out = rows(entry);
        if (i === mark) out[0].classList.add('more-start');
        return out;
      }),
      hidden: Math.max(0, roots.length - limit),
    };
  }

  function hasFolderDraft(folder) {
    const key = `new:${folder}`;
    const files = key === shownDraftKey ? state.attachments : attachmentDrafts.get(key);
    return !!drafts[key]?.trim() || !!files?.some((item) => item.kind !== 'skill');
  }

  function draftLabel(key) {
    return drafts[key]?.trim().replace(/\s+/g, ' ') || 'Attachments';
  }

  function folderDraftRow(folder) {
    const key = `new:${folder}`;
    const item = el('li', !active() && state.draft.folder === folder ? 'active' : '');
    item.dataset.draft = key;
    item.append(el('span', 'dot none'), el('span', 'draft-tag', 'Draft'), el('span', 'label', escapeHtml(draftLabel(key))));
    item.title = folder;
    item.onclick = () => newChatIn(folder, '', true);
    return item;
  }


  // ---------------------------------------------------------------- search (sidebar Search, ⌘K)

  // Like Claude Code's: one field and the types All / Sessions / Code. Sessions are the chats (Recents
  // while the field is empty), Code the files of the current folder by name or text, Actions what can
  // be started from here, Folders the project folders of the sidebar. ↑/↓ choose, Enter opens, ←/→ change
  // the type while the field is empty. A chat or folder opened from here is scrolled into view in the sidebar.
  const SEARCH_TYPES = ['all', 'sessions', 'folders', 'code'];
  const ICONS = {
    session: '<svg class="side-icon" viewBox="0 0 20 20"><path d="M4 5.5h12v8H8l-4 3z"/></svg>',
    code: '<svg class="side-icon" viewBox="0 0 20 20"><path d="M7.5 6L3.5 10l4 4M12.5 6l4 4-4 4"/></svg>',
    action: '<svg class="side-icon" viewBox="0 0 20 20"><path d="M10 3.5v13M3.5 10h13"/></svg>',
    folder: '<svg class="side-icon" viewBox="0 0 20 20"><path d="M3 6.5V15a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8a1 1 0 0 0-1-1H9.5L8 5H4a1 1 0 0 0-1 1.5z"/></svg>',
  };
  const codeSearched = () => search.type === 'all' || search.type === 'code';
  const textSearched = () => search.type === 'all' || search.type === 'sessions';
  // text: the chats whose messages hold the query (main.js 'chats:search-text'), by chat id, for textQuery.
  const search = { type: 'all', items: [], selected: 0, code: [], codeQuery: '', codeTimer: null, text: new Map(), textQuery: '', textTimer: null };

  const searchFolder = () => active()?.cwd || state.draft.folder || '';

  function searchItems() {
    const query = $('search-input').value.trim().toLowerCase();
    const groups = [];
    if (search.type === 'folders' || (search.type === 'all' && query)) {
      const folders = sidebarFolders().filter(({ folder }) => !query || folder.toLowerCase().includes(query))
        .slice(0, search.type === 'all' ? 5 : 40);
      groups.push({ title: 'Folders', items: folders.map(({ folder, keys }) => ({
        icon: 'folder', title: folderName(folder), detail: folder.replace(/^\/Users\/[^/]+/, '~'), run: () => revealSection(keys),
      })) });
    }
    if (search.type === 'all' || search.type === 'sessions') {
      // Chats named by the query first, then the ones that have it in their messages, with the place it is in.
      const inText = query.length >= 2 && search.textQuery === query ? search.text : new Map();
      const named = (entry) => `${entry.title} ${entry.cwd || ''}`.toLowerCase().includes(query);
      const all = chatEntries().sort((a, b) => b.time - a.time);
      const chats = (query ? [...all.filter(named), ...all.filter((entry) => !named(entry) && inText.has(entry.sdkId))] : all.filter((entry) => !isTeamTask(entry)))
        .slice(0, query ? 40 : 8);
      groups.push({ title: query ? 'Sessions' : 'Recents', items: chats.map((entry) => {
        const hit = query && !named(entry) ? inText.get(entry.sdkId) : null;
        const run = () => { openEntry(entry); revealChat(entry); if (hit) revealText(entry, query); };
        return {
          icon: 'session', title: entry.title, detail: hit ? `${hit.snippet}${hit.count > 1 ? `  ×${hit.count}` : ''}` : folderName(entry.cwd || ''),
          run,
          // A chat found by its name opens at its start, one found by a message at that message.
          preview: entry.sdkId ? () => previewChat({ id: entry.sdkId, cwd: entry.cwd, store: entry.store, title: entry.title, modified: entry.time },
            { query: hit ? query : '', open: () => { $('search-dialog').close(); run(); } }) : null,
        };
      }) });
    }
    if (codeSearched() && query.length >= 2 && search.codeQuery === query) {
      groups.push({ title: 'Code', items: search.code.map((hit) => ({
        icon: 'code', title: hit.path, detail: hit.line ? `${hit.line}: ${hit.text}` : '',
        run: () => showAttachment({ kind: 'file', name: hit.path.split('/').pop(), path: `${searchFolder()}/${hit.path}` }),
      })) });
    }
    if (search.type === 'all') {
      const actions = [
        { icon: 'action', title: 'New session', run: () => $('new-session').click() },
        { icon: 'action', title: 'Settings', run: () => $('open-settings').click() },
      ].filter((a) => !query || a.title.toLowerCase().includes(query) || window.i18n.t(a.title).toLowerCase().includes(query));
      if (actions.length) groups.push({ title: 'Actions', items: actions });
    }
    return groups.filter((g) => g.items.length);
  }

  function renderSearch() {
    for (const tab of document.querySelectorAll('.search-tab')) tab.classList.toggle('active', tab.dataset.type === search.type);
    const groups = searchItems();
    search.items = groups.flatMap((g) => g.items);
    search.selected = Math.min(search.selected, Math.max(0, search.items.length - 1));
    const query = $('search-input').value.trim();
    const box = $('search-results');
    if (!search.items.length) {
      const waiting = query.length >= 2 && ((codeSearched() && search.codeQuery !== query.toLowerCase()) || (textSearched() && search.textQuery !== query.toLowerCase()));
      box.replaceChildren(el('div', 'search-empty', waiting ? 'Searching…' : search.type === 'code' && query.length < 2 ? 'Type at least two letters to search the code of this folder' : 'Nothing found'));
      return;
    }
    let index = 0;
    box.replaceChildren(...groups.flatMap((group) => [
      el('div', 'search-group', escapeHtml(group.title)),
      ...group.items.map((item) => {
        const i = index++;
        const row = el('div', `search-item${i === search.selected ? ' selected' : ''}`,
          `${ICONS[item.icon]}<span class="si-main"><span class="si-title">${escapeHtml(item.title)}</span>${item.detail ? `<span class="si-detail">${escapeHtml(item.detail)}</span>` : ''}</span><span class="si-enter">↵</span>`);
        row.setAttribute('role', 'option');
        if (item.preview) {
          // The eye of Settings → Browse: the chat in a read-only window, with Go to.
          const eye = el('button', 'chats-browser-eye si-eye', '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2.5 12s3.5-6.5 9.5-6.5 9.5 6.5 9.5 6.5-3.5 6.5-9.5 6.5S2.5 12 2.5 12z"/><circle cx="12" cy="12" r="3"/></svg>');
          eye.type = 'button';
          eye.title = window.i18n.t('Preview');
          eye.setAttribute('aria-label', eye.title);
          eye.onclick = (event) => { event.stopPropagation(); item.preview(); };
          row.querySelector('.si-enter').before(eye);
        }
        row.onmousemove = () => { if (search.selected !== i) { search.selected = i; markSelected(); } };
        row.onclick = () => runSearchItem(i);
        return row;
      }),
    ]));
  }

  function markSelected() {
    const rows = [...$('search-results').querySelectorAll('.search-item')];
    rows.forEach((row, i) => row.classList.toggle('selected', i === search.selected));
    rows[search.selected]?.scrollIntoView({ block: 'nearest' });
  }

  // The folder sections of the sidebar, newest chat first, with the section keys that unfold them.
  function sidebarFolders() {
    const found = new Map();
    for (const folder of state.settings?.pinnedFolders || []) found.set(folder, ['folders', `folder:${folder}`]);
    for (const entry of chatEntries().sort((a, b) => b.time - a.time)) {
      if (entry.archived || !entry.cwd) continue;
      const folder = sectionFolder(entry.cwd);
      if (!found.has(folder)) found.set(folder, entry.claudeCode ? ['claude-code', `claude-code:${folder}`] : ['folders', `folder:${folder}`]);
    }
    return [...found].map(([folder, keys]) => ({ folder, keys }));
  }

  // Unfold the sections with these keys and scroll the sidebar to the last one's title.
  function revealSection(keys) {
    let changed = false;
    for (const key of keys) changed = collapsed.delete(key) || changed;
    if (changed) {
      try { localStorage.setItem('collapsed-sections', JSON.stringify([...collapsed])); } catch { /* not remembered */ }
      renderChatList();
    }
    const head = [...$('chat-list').querySelectorAll('.section-head')].find((h) => h.dataset.section === keys.at(-1));
    head?.scrollIntoView({ block: 'start', behavior: 'smooth' });
  }

  // Scroll the sidebar to a chat opened from Search; unfold its section when no row of it shows. A chat
  // being resumed gets its row a moment later, so look again for a while.
  function revealChat(entry) {
    const id = entry.sdkId || entry.session?.id;
    if (!id) return;
    // Where the chat is now: a Claude Code chat opened here leaves the Claude Code section for its folder once
    // its session starts, so the section is worked out again on every look and unfolded again when it moved.
    const sectionKeys = (now) => {
      const folder = sectionFolder(now.cwd || '');
      return now.archived ? ['archived', `archived:${folder}`] : now.sdkId && state.pinned.has(now.sdkId) ? ['pinned']
        : now.claudeCode ? ['claude-code', `claude-code:${folder}`] : ['folders', `folder:${folder}`];
    };
    const row = () => [...$('chat-list').querySelectorAll('li')].find((li) => li.dataset.chat === id);
    const unfolded = new Set();
    const tryAt = Date.now();
    const look = () => {
      const found = row();
      if (found) return found.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      const all = chatEntries();
      const now = all.find((e) => e.sdkId && e.sdkId === entry.sdkId) || all.find((e) => e.session && e.session === entry.session) || entry;
      const keys = sectionKeys(now);
      const key = keys.at(-1);
      if (!unfolded.has(keys.join('|'))) {
        unfolded.add(keys.join('|'));
        if (limited(key)) expandedSection = key;
        for (const k of keys) collapsed.delete(k);
        // A Multi AI task chat sits in its lead's folded group, a fork under a folded parent: open those too,
        // up the chain of parents.
        const byId = new Map(all.filter((e) => e.sdkId).map((e) => [e.sdkId, e]));
        let at = now;
        for (let depth = 0; at && depth < 10; depth++) {
          if (at.teamOf && at.teamOf !== at.sdkId && byId.has(at.teamOf)) {
            if (!openTeams.has(at.teamOf)) {
              openTeams.add(at.teamOf);
              try { localStorage.setItem('open-team-tasks', JSON.stringify([...openTeams])); } catch { /* not remembered */ }
            }
            at = byId.get(at.teamOf);
          } else if (at.forkedFrom && at.forkedFrom !== at.sdkId && byId.has(at.forkedFrom)) {
            if (foldedForks.delete(at.forkedFrom)) {
              try { localStorage.setItem('folded-forks', JSON.stringify([...foldedForks])); } catch { /* not remembered */ }
            }
            at = byId.get(at.forkedFrom);
          } else break;
        }
        try { localStorage.setItem('collapsed-sections', JSON.stringify([...collapsed])); } catch { /* not remembered */ }
        renderChatList();
        return look();
      }
      if (Date.now() - tryAt < 3000) setTimeout(look, 100);
    };
    requestAnimationFrame(look);
  }

  function runSearchItem(i) {
    const item = search.items[i];
    if (!item) return;
    $('search-dialog').close();
    item.run();
  }

  // Code is searched in the main process a moment after typing stops; the list redraws when it answers.
  function searchCodeSoon() {
    clearTimeout(search.codeTimer);
    const query = $('search-input').value.trim().toLowerCase();
    if (!codeSearched() || query.length < 2 || !searchFolder()) return;
    search.codeTimer = setTimeout(async () => {
      const hits = await window.desk.files.search(searchFolder(), query);
      if ($('search-input').value.trim().toLowerCase() !== query) return;
      search.code = hits;
      search.codeQuery = query;
      renderSearch();
    }, 200);
  }

  // The messages of the chats are searched in the main process the same way; the list redraws when it answers.
  function searchTextSoon() {
    clearTimeout(search.textTimer);
    const query = $('search-input').value.trim().toLowerCase();
    if (!textSearched() || query.length < 2 || search.textQuery === query) return;
    search.textTimer = setTimeout(async () => {
      const chats = new Map(chatEntries().filter((entry) => entry.sdkId).sort((a, b) => b.time - a.time)
        .map((entry) => [entry.sdkId, { id: entry.sdkId, store: entry.store, cwd: entry.cwd }]));
      const hits = await window.desk.searchChatTexts(query, [...chats.values()]).catch(() => null);
      if (!hits || $('search-input').value.trim().toLowerCase() !== query) return;
      search.text = new Map(hits.map((hit) => [hit.id, hit]));
      search.textQuery = query;
      renderSearch();
    }, 200);
  }

  // A chat opened from a match in its messages scrolls to the first message that has it, marked for a moment.
  // The chat may still be loading (a big one takes several seconds): looked for until it is on screen with that
  // message, for up to 30 seconds.
  // The first message of a chat's view that has the query (lower case), its text first: { node, step }. A text the
  // chat shows inside a folded step (a GPT chat's tool call written as text) is found there too, and its step unfolded.
  function findInChat(session, query) {
    const messages = chatMessages(session);
    const has = (part) => part.textContent.toLowerCase().includes(query);
    const node = messages.find((msg) => [...msg.querySelectorAll('.bubble-text, :scope > .text')].some(has))
      || messages.find(has);
    if (!node) return null;
    const step = [...node.querySelectorAll('details')].find((d) => has(d) && ![...d.querySelectorAll('details')].some(has));
    if (step?.classList.contains('step-folded')) {
      let toggle = step.previousElementSibling;
      while (toggle && !toggle.classList.contains('steps-toggle')) toggle = toggle.previousElementSibling;
      toggle?.click();
    }
    if (step) step.open = true;
    return { node, step };
  }
  async function revealText(entry, query) {
    for (let tries = 0; tries < 300; tries++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const session = active();
      if (!session || (session !== entry.session && session.sdkId !== entry.sdkId)) continue;
      const found = findInChat(session, query);
      if (!found) continue;
      const { node, step } = found;
      chatFollow.follows = false;
      scrollToPlace(step || node, { block: 'center' });
      node.classList.remove('chapter-flash');
      requestAnimationFrame(() => node.classList.add('chapter-flash'));
      return;
    }
  }

  function openSearch(type = 'all') {
    search.type = type;
    search.selected = 0;
    search.code = [];
    search.codeQuery = '';
    search.text = new Map();
    search.textQuery = '';
    $('search-input').value = '';
    renderSearch();
    $('search-dialog').showModal();
    $('search-input').focus();
  }

  $('search-chats').onclick = () => openSearch();
  $('search-close').onclick = () => $('search-dialog').close();
  for (const tab of document.querySelectorAll('.search-tab')) {
    tab.onclick = () => {
      search.type = tab.dataset.type;
      search.selected = 0;
      renderSearch();
      searchCodeSoon();
      searchTextSoon();
      $('search-input').focus();
    };
  }
  $('search-input').addEventListener('input', () => {
    search.selected = 0;
    renderSearch();
    searchCodeSoon();
    searchTextSoon();
  });
  $('search-input').addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      search.selected = Math.max(0, Math.min(search.items.length - 1, search.selected + step));
      markSelected();
    } else if (event.key === 'Enter') {
      event.preventDefault();
      runSearchItem(search.selected);
    } else if ((event.key === 'ArrowLeft' || event.key === 'ArrowRight') && !$('search-input').value) {
      event.preventDefault();
      const next = SEARCH_TYPES.indexOf(search.type) + (event.key === 'ArrowRight' ? 1 : -1);
      search.type = SEARCH_TYPES[(next + SEARCH_TYPES.length) % SEARCH_TYPES.length];
      search.selected = 0;
      renderSearch();
    }
  });
  // ⌘K opens it from anywhere in the window.
  document.addEventListener('keydown', (event) => {
    if ((event.metaKey || event.ctrlKey) && shortcutKey(event) === 'k' && !$('search-dialog').open) {
      event.preventDefault();
      openSearch();
    }
  });
  // One state change drives the sidebar shell, its header segment and the layout together.
  const sidebarEl = document.querySelector('.sidebar');
  const sidebarShell = document.querySelector('.sidebar-shell');
  let peekHideTimer = null;
  let sidebarButtonHover = false;
  let sidebarListHover = false;
  const setSidebarPeek = (open) => {
    document.body.classList.toggle('sidebar-peek', open);
    sidebarEl.inert = document.body.classList.contains('sidebar-hidden') && !open;
  };
  const setSidebarHidden = (hidden) => {
    clearTimeout(peekHideTimer);
    document.body.classList.toggle('sidebar-hidden', hidden);
    setSidebarPeek(false);
    $('sidebar-toggle').title = hidden ? 'Show sidebar ⌘B' : 'Hide sidebar ⌘B';
    $('sidebar-toggle').setAttribute('aria-label', $('sidebar-toggle').title);
    $('sidebar-toggle').setAttribute('aria-expanded', String(!hidden));
    try { localStorage.setItem('sidebar-hidden', hidden ? '1' : '0'); } catch { /* not remembered */ }
  };
  const toggleSidebar = () => setSidebarHidden(!document.body.classList.contains('sidebar-hidden'));
  $('sidebar-toggle').addEventListener('click', toggleSidebar);
  const syncSidebarPeek = () => {
    clearTimeout(peekHideTimer);
    if (!document.body.classList.contains('sidebar-hidden')) return;
    if (sidebarButtonHover || sidebarListHover) {
      setSidebarPeek(true);
    } else {
      // Only the hover dismissal is delayed; the shell and header always move together.
      peekHideTimer = setTimeout(() => setSidebarPeek(false), 300);
    }
  };
  for (const [target, setHover] of [[sidebarShell, (v) => { sidebarListHover = v; }], [$('sidebar-toggle'), (v) => { sidebarButtonHover = v; }]]) {
    target.addEventListener('mouseenter', () => { setHover(true); syncSidebarPeek(); });
    target.addEventListener('mouseleave', () => { setHover(false); syncSidebarPeek(); });
  }
  document.addEventListener('keydown', (event) => {
    if ((event.metaKey || event.ctrlKey) && shortcutKey(event) === 'b') {
      event.preventDefault();
      toggleSidebar();
    }
  });
  // Restore the saved position before enabling motion, so startup does not play a collapse.
  // Windows draws no window shadow between the panes, so they get borders of their own there (style.css).
  document.body.classList.toggle('platform-win', navigator.userAgent.includes('Windows'));
  // The system's file manager by its own name: File Explorer on Windows, Finder on macOS.
  const SHOW_IN_FILES = navigator.userAgent.includes('Windows') ? 'Show in File Explorer' : 'Show in Finder';
  // Where a deleted chat goes: the system's own bin (Electron shell.trashItem), by the name this system gives it,
  // and how to get a file back from it. The locales match these names (i18n.js TRASH_NAME).
  const TRASH = {
    darwin: { name: 'the macOS Trash', restore: 'open the Trash in the Dock, right-click the file and choose Put Back' },
    win32: { name: 'the Windows Recycle Bin', restore: 'open the Recycle Bin on the desktop, right-click the file and choose Restore' },
  }[window.desk.platform] || { name: 'the system Trash', restore: 'open the Trash in your file manager and restore the file' };
  $('chats-browser-hint').textContent = `Deleted chats go to ${TRASH.name} in one folder, "Model Loom chats" with the date, so they can be put back. Chats from Claude Code are not deleted.`;
  $('storage-trash-hint').textContent = `Deleted chats go to ${TRASH.name} in one folder, "Model Loom chats" with the date, so they can be put back. Chats from Claude Code are not deleted.`;
  $('viewer-reveal').textContent = SHOW_IN_FILES;
  document.body.classList.add('sidebar-initializing');
  try { setSidebarHidden(localStorage.getItem('sidebar-hidden') === '1'); } catch { /* shown by default */ }
  getComputedStyle(document.body).getPropertyValue('--sidebar-progress');
  document.body.classList.remove('sidebar-initializing');
  const renderOpenList = renderChatList;

  function runAppAction(action) {
    // The tray's Usage rows also reach Settings when it is already open (only switching the tab there).
    const open = document.querySelector('dialog[open]');
    if ((action === 'usage' || action.startsWith('usage:')) && (!open || open.id === 'settings-dialog')) return openUsageSettings(action.slice(6));
    if (open) return;
    if (action === 'new-session') $('new-session').click();
    else if (action === 'search') openSearch();
    else if (action === 'settings' || action === 'about') {
      $('open-settings').click();
      if (action === 'about') showTab('about');
    } else if (action === 'sidebar') toggleSidebar();
    else if (action === 'back') $('chat-back').click();
    else if (action === 'forward') $('chat-forward').click();
    else if (/^pane:(overview|terminal|changes|browser|files)$/.test(action)) {
      document.querySelector(`.panel-tab[data-pane="${action.slice(5)}"]`).click();
    }
  }
  window.desk.appMenu?.onAction(runAppAction);
  // Keep the focused text field for native Edit → Copy/Paste when opening the menu with the mouse.
  $('app-menu').addEventListener('mousedown', (event) => event.preventDefault());
  $('app-menu').onclick = async () => {
    const button = $('app-menu');
    const box = button.getBoundingClientRect();
    button.setAttribute('aria-expanded', 'true');
    try {
      await window.desk.appMenu?.open({ x: box.left, y: box.bottom + 4,
        sidebarOpen: !document.body.classList.contains('sidebar-hidden'),
        canGoBack: !$('chat-back').disabled, canGoForward: !$('chat-forward').disabled,
      });
    } finally { button.setAttribute('aria-expanded', 'false'); }
  };
  document.addEventListener('keydown', (event) => {
    if (document.querySelector('dialog[open]')) return;
    let action;
    if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey) {
      if (shortcutKey(event) === 'n') action = 'new-session';
      if (shortcutKey(event) === ',') action = 'settings';
    } else if (event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey) {
      if (event.key === 'ArrowLeft') action = 'back';
      if (event.key === 'ArrowRight') action = 'forward';
    }
    if (action) { event.preventDefault(); runAppAction(action); }
  });

  // A fork being compressed (Compress for AI) → { source chat id, part, parts }: listed, not yet opened.
  const compressedForks = new Map();
  const isUnread = (entry) => entry.session?.unread || (entry.sdkId && state.unread.has(entry.sdkId));

  // Finished while another chat was on screen, and not opened since. A Multi AI lead is done once its team is too.
  const isDone = (session) => !!session?.done && !workingChat(session);
  const staysInView = (session) => session.id === state.activeId || session.status === 'waiting' || !!session.unread || !!session.done || workingChat(session);

  function chatRow(entry) {
    const { session } = entry;
    const item = el('li', session && session.id === state.activeId ? 'active' : '');
    item.dataset.chat = entry.sdkId || session?.id || '';
    // A dot only when the chat needs the user: an approval waits, or it finished unseen.
    const attention = session?.status === 'waiting' ? 'waiting' : isUnread(entry) ? 'unread' : 'none';
    const label = el('span', 'label', escapeHtml(entry.title));
    item.append(el('span', `dot ${attention}`));
    const key = `chat:${entry.sdkId || entry.session?.id}`;
    const hasDraft = (drafts[key] || attachmentDrafts.get(key)?.some((item) => item.kind !== 'skill')) && !(session && session.id === state.activeId);   // pinned skills are not a draft
    if (hasDraft) item.append(el('span', 'draft-tag', 'Draft'));
    const forming = entry.sdkId && compressedForks.get(entry.sdkId);
    if (forming) item.append(el('span', 'draft-tag', escapeHtml(forming.total ? `Compressing ${forming.step}/${forming.total}` : 'Compressing…')));
    item.append(label);
    // A question or an approval waits for the user.
    if (attention === 'waiting') item.append(el('span', 'action-tag', 'Needs action'));
    else if (isDone(session)) item.append(el('span', 'action-tag done', 'Done'));
    item.title = `${entry.title}\n${entry.cwd.replace(/^\/Users\/[^/]+/, '~')}`;
    if ((session && session.status === 'running') || forming) item.append(el('span', 'spinner small'));
    const pinned = entry.sdkId && state.pinned.has(entry.sdkId);
    if (entry.sdkId && !entry.archived) {
      const pin = el('button', `icon-button tiny pin${pinned ? ' pinned' : ''}`, '<svg viewBox="0 0 20 20" class="ico"><path d="M8 3h4l-.6 4.5 2.6 2.5H6l2.6-2.5L8 3zM10 10v7"/></svg>');
      pin.title = pinned ? 'Unpin' : 'Pin';
      pin.onclick = (event) => {
        event.stopPropagation();
        setPinned(entry.sdkId, !pinned);
      };
      item.append(pin);
    }
    if (session) {
      const close = el('button', 'icon-button tiny', '×');
      close.title = 'Close session';
      close.onclick = (event) => {
        event.stopPropagation();
        closeChat(session);
      };
      item.append(close);
    }
    item.onclick = () => openEntry(entry);
    item.oncontextmenu = (event) => {
      event.preventDefault();
      openMenu({ getBoundingClientRect: () => ({ left: event.clientX, bottom: event.clientY }) }, chatMenu(entry, label));
    };
    return item;
  }

  function openEntry(entry) {
    if (!entry.session && compressedForks.has(entry.sdkId)) return showToast('This chat is still being compressed.');
    if (entry.sdkId && state.unread.has(entry.sdkId)) setUnread(entry, false);
    if (entry.session) activate(entry.session.id);
    else startSession({ resume: entry.sdkId, title: entry.title, cwd: entry.cwd, store: entry.store, time: entry.time });
  }

  // Right-click menu: Open in (submenu), Pin, Mark as unread, Rename, Fork, Archive, Delete (and Close for
  // open chats). The letters are shortcuts while the menu is open.
  function chatMenu(entry, label) {
    const pinned = entry.sdkId && state.pinned.has(entry.sdkId);
    const names = { terminal: 'Terminal', vscode: 'VS Code', cursor: 'Cursor' };
    const items = [{
      label: 'Open in',
      submenu: async () => {
        const apps = await window.desk.openApps();
        const open = (target) => () => window.desk.openIn(target, entry.cwd).catch((e) => showToast(e.message));
        return [...apps.map((key, i) => ({ label: names[key], key: String(i + 1), run: open(key) })),
          { separator: true }, { label: navigator.userAgent.includes('Windows') ? 'File Explorer' : 'Finder', key: String(apps.length + 1), run: open('finder') }];
      },
    }, { separator: true }];
    if (entry.sdkId && !entry.archived) items.push({ label: pinned ? 'Unpin' : 'Pin', key: 'P', run: () => setPinned(entry.sdkId, !pinned) });
    if (entry.sdkId || entry.session) items.push({ label: isUnread(entry) ? 'Mark as read' : 'Mark as unread', key: 'U', run: () => setUnread(entry, !isUnread(entry)) });
    if (entry.sdkId) items.push({ label: 'Rename', key: 'R', run: () => renameEntry(entry, label) });
    if (entry.sdkId && !compressedForks.has(entry.sdkId)) items.push({ label: 'Fork', key: 'F', detail: 'Starts a new chat, keeps this one', run: () => forkFrom(entry) });
    if (entry.session) items.push({ label: 'Close', key: 'W', run: () => closeChat(entry.session) });
    const compressedFrom = compressedForks.get(entry.sdkId)?.source;
    if (compressedFrom) items.push({ label: 'Stop compressing', run: () => window.desk.stopCompress(compressedFrom) });
    else if (entry.sdkId && compressing.has(entry.sdkId)) items.push({ label: 'Stop compressing', run: () => window.desk.stopCompress(entry.sdkId) });
    else if (entry.sdkId) items.push({ label: 'Compress for AI', submenu: async () => compressTargets(entry) });
    if (entry.sdkId) {
      items.push({ separator: true });
      items.push({ label: entry.archived ? 'Unarchive' : 'Archive', key: 'A', run: () => archiveEntry(entry, !entry.archived) });
      items.push({ label: 'Delete', key: 'D', danger: true, run: () => deleteEntry(entry) });
    }
    return items;
  }

  async function setUnread(entry, unread) {
    if (entry.session) Object.assign(entry.session, { unread, done: false });
    if (entry.sdkId) state.unread = new Set(await window.desk.markUnread(entry.sdkId, unread));
    renderChatList();
  }

  // Inline rename in the row: Enter saves, Escape or leaving the field cancels.
  function renameEntry(entry, label) {
    const input = Object.assign(el('input', 'rename'), { value: entry.title });
    label.replaceWith(input);
    input.focus();
    input.select();
    let done = false;
    const finish = async (save) => {
      if (done) return;
      done = true;
      const title = input.value.trim();
      // Put the name back (the header keeps its element; the sidebar is drawn again anyway).
      if (save && title) label.textContent = title;
      input.replaceWith(label);
      if (save && title && title !== entry.title) {
        await window.desk.renameChat(entry.sdkId, title, entry.cwd, entry.store);
        if (entry.session) {
          entry.session.title = title;
          updateHeader();
        }
        await refreshHistory();
      } else {
        renderChatList();
      }
    };
    input.onkeydown = (event) => {
      event.stopPropagation();
      if (event.key === 'Enter') finish(true);
      if (event.key === 'Escape') finish(false);
    };
    input.onclick = (event) => event.stopPropagation();
    input.onblur = () => finish(true);
  }

  async function archiveEntry(entry, archived) {
    await window.desk.archiveChat(entry.sdkId, entry.cwd, archived, entry.store);
    if (entry.session) {
      entry.session.archived = archived;
      if (archived) closeChat(entry.session);
    }
    if (archived && state.pinned.has(entry.sdkId)) await setPinned(entry.sdkId, false);
    await refreshHistory();
  }

  // A question in the app's own look (its theme, its buttons) instead of the system's confirm(): text is the
  // question, with an optional explanation after a blank line. Resolves true for the action, false for Cancel,
  // Escape or a click outside. options: { ok: the action's label, danger: a red action, cancel: Cancel's label }.
  function askConfirm(text, { ok = 'Delete', danger = true, cancel = 'Cancel' } = {}) {
    const [title, ...rest] = String(text).split('\n\n');
    const dialog = el('dialog', 'confirm-dialog');
    dialog.setAttribute('aria-labelledby', 'confirm-dialog-title');
    const head = el('h2', '', escapeHtml(title));
    head.id = 'confirm-dialog-title';
    dialog.append(head);
    if (rest.length) dialog.append(el('p', 'confirm-detail', escapeHtml(rest.join('\n\n'))));
    const actions = el('div', 'dialog-actions');
    const no = el('button', 'ghost', escapeHtml(cancel));
    const yes = el('button', danger ? 'primary danger-fill' : 'primary', escapeHtml(ok));
    no.type = yes.type = 'button';
    actions.append(no, yes);
    dialog.append(actions);
    document.body.append(dialog);
    return new Promise((resolve) => {
      let answer = false;
      const close = (value) => { answer = value; dialog.close(); };
      no.onclick = () => close(false);
      yes.onclick = () => close(true);
      dialog.onclick = (event) => { if (event.target === dialog) close(false); };   // the backdrop
      dialog.onclose = () => {
        if (dialog.contains($('menu'))) document.body.append($('menu'), $('submenu'));   // openMenu moved it in
        dialog.remove();
        resolve(answer);
      };
      dialog.showModal();
      (danger ? no : yes).focus({ focusVisible: true });               // a destructive action is never one Enter away
    });
  }
  // The main process asks through the window too (quitting with a team at work, a Codex limit reset).
  window.desk.onAsk?.((ask) => askConfirm(ask.detail ? `${ask.message}\n\n${ask.detail}` : ask.message,
    { ok: ask.ok, cancel: ask.cancel, danger: ask.danger !== false }));

  async function deleteEntry(entry) {
    if (!await askConfirm(window.i18n.t(`Delete "${chatName(entry.title, 60)}"?\n\nThe chat file is moved to ${TRASH.name}. To restore it, ${TRASH.restore}.`))) return;
    if (entry.session) closeChat(entry.session);
    await window.desk.deleteChat(entry.sdkId, entry.store);
    state.pinned.delete(entry.sdkId);
    state.unread.delete(entry.sdkId);
    await refreshHistory();
  }

  async function setPinned(sdkId, pinned) {
    state.pinned = new Set(await window.desk.pinChat(sdkId, pinned));
    renderChatList();
  }

  // A pinned folder is moved among the pinned ones by its ⋮ handle: the folder (with its open chats) follows the
  // pointer, the others slide out of its way, and the order is saved on release.
  // Folds or unfolds a folder's chat list between two heights; the list is left at its natural height when open.
  function animateFold(list, from, to) {
    list.style.overflow = 'hidden';
    list.style.height = `${from}px`;
    list.style.opacity = from ? '' : '0';
    list.getBoundingClientRect();                     // start the transition from the height just set
    list.classList.add('folder-folding');
    list.style.height = `${to}px`;
    list.style.opacity = to ? '' : '0';
    if (!to) return;
    list.addEventListener('transitionend', function done(event) {
      if (event.target !== list || event.propertyName !== 'height') return;
      list.removeEventListener('transitionend', done);
      list.classList.remove('folder-folding');
      list.style.height = list.style.overflow = '';
    });
  }

  function addPinnedFolderDrag(head, folder) {
    const handle = el('span', 'folder-drag-handle', '⋮');
    handle.setAttribute('aria-hidden', 'true');
    head.classList.add('pinned-folder');
    head.dataset.folder = folder;
    head.prepend(handle);
    handle.onpointerdown = (event) => {
      if (event.button !== 0) return;
      if (folderDrag && !folderDrag.done) folderDrag.finish();   // a move whose release was never seen ends here
      if (folderDrag) return;
      event.preventDefault();
      handle.setPointerCapture(event.pointerId);
      // The move is followed on the window, not the handle: a release or cancel is seen wherever it lands.
      addEventListener('pointermove', move);
      addEventListener('pointerup', finish);
      addEventListener('pointercancel', finish);
      addEventListener('blur', finish);
      // Each pinned folder is its head plus the chat list right after it, if open.
      const groups = [...$('chat-list').querySelectorAll('.pinned-folder')].map((h) => {
        const parts = [h];
        if (h.nextElementSibling?.tagName === 'UL') parts.push(h.nextElementSibling);
        const top = h.getBoundingClientRect().top;
        const next = parts.at(-1).nextElementSibling;
        const bottom = next ? next.getBoundingClientRect().top : parts.at(-1).getBoundingClientRect().bottom;
        return { folder: h.dataset.folder, parts, top, slot: bottom - top };
      });
      const from = groups.findIndex((g) => g.folder === folder);
      // An open folder folds its chats while it is moved; the folders below move up by what the list took.
      const list = groups[from].parts[1];
      const height = list?.getBoundingClientRect().height || 0;
      if (height) {
        groups[from].slot -= height;
        for (const g of groups.slice(from + 1)) g.top -= height;
        animateFold(list, height, 0);
      }
      folderDrag = { groups, from, to: from, startY: event.clientY, folder, finish, reopen: height > 0 };
      for (const g of groups) for (const part of g.parts) part.classList.add(g.folder === folder ? 'folder-dragging' : 'folder-shifting');
      document.body.classList.add('folder-sorting');
    };
    const move = (event) => {
      if (!folderDrag || folderDrag.done) return;
      if (!(event.buttons & 1)) { finish(); return; }     // let go where no release reached the window
      const { groups, from } = folderDrag;
      const first = groups[0].top;
      const last = groups.at(-1).top + groups.at(-1).slot - groups[from].slot;
      const dy = Math.min(Math.max(event.clientY - folderDrag.startY, first - groups[from].top), last - groups[from].top);
      for (const part of groups[from].parts) part.style.transform = `translateY(${dy}px)`;
      // A folder takes a neighbour's place once its leading edge passes the middle of that neighbour, so it can reach
      // the first and the last place even though it cannot be dragged past the pinned folders' ends.
      const top = groups[from].top + dy;
      const bottom = top + groups[from].slot;
      let to = from;
      while (to > 0 && top < groups[to - 1].top + groups[to - 1].slot / 2) to--;
      while (to < groups.length - 1 && bottom > groups[to + 1].top + groups[to + 1].slot / 2) to++;
      if (to === folderDrag.to) return;
      folderDrag.to = to;
      groups.forEach((g, i) => {
        if (i === from) return;
        const shift = i > from && i <= to ? -groups[from].slot : i < from && i >= to ? groups[from].slot : 0;
        for (const part of g.parts) part.style.transform = shift ? `translateY(${shift}px)` : '';
      });
    };
    // Ends the move however the pointer is let go: released, cancelled by the system, or its capture lost.
    // Runs once per move, and always gives the list and the cursor back, even if the order could not be saved.
    const finish = async () => {
      const drag = folderDrag;
      if (!drag || drag.done) return;
      drag.done = true;
      removeEventListener('pointermove', move);
      removeEventListener('pointerup', finish);
      removeEventListener('pointercancel', finish);
      removeEventListener('blur', finish);
      try {
        const { groups, from, to } = drag;
        // Settle the dragged folder into its new place before the list is drawn again.
        const others = groups.filter((_, i) => i !== from);
        const top = to < from ? others[to].top : to > from ? others[to - 1].top + others[to - 1].slot - groups[from].slot : groups[from].top;
        for (const part of groups[from].parts) {
          part.classList.replace('folder-dragging', 'folder-settling');
          part.style.transform = `translateY(${top - groups[from].top}px)`;
        }
        if (to !== from) {
          // The new order shows at once; saving it does not hold the list, which takes the saved order when it comes.
          const target = to < from ? others[to].folder : others[to - 1].folder;
          const order = (state.settings.pinnedFolders || []).filter((f) => f !== drag.folder);
          order.splice(order.indexOf(target) + (to > from ? 1 : 0), 0, drag.folder);
          state.settings.pinnedFolders = order;
          window.desk.movePinnedFolder(drag.folder, target, to > from).then((saved) => {
            if (saved.join('\n') === state.settings.pinnedFolders.join('\n')) return;
            state.settings.pinnedFolders = saved;
            renderChatList();
          });
        }
        await new Promise((resolve) => setTimeout(resolve, 120));   // the settling transition's length
      } finally {
        folderDrag = null;
        document.body.classList.remove('folder-sorting');
        renderChatList();
        if (drag.reopen) {
          const head = [...$('chat-list').querySelectorAll('.pinned-folder')].find((h) => h.dataset.folder === drag.folder);
          const list = head?.nextElementSibling;
          const height = list?.tagName === 'UL' ? list.getBoundingClientRect().height : 0;
          if (height) animateFold(list, 0, height);
        }
      }
    };
  }

  async function setFolderPinned(folder, pinned) {
    state.settings.pinnedFolders = await window.desk.pinFolder(folder, pinned);
    renderChatList();
  }

  function closeChat(session) {
    window.desk.closeSession(session.id);
    state.sessions.delete(session.id);
    dropProjectImages(session.cwd);
    // Closed chats must not leave dead destinations in the header's navigation history.
    navIndex -= navHistory.slice(0, navIndex + 1).filter((id) => id === session.id).length;
    navHistory = navHistory.filter((id) => id !== session.id);
    if (state.activeId === session.id) activate(null);
    else updateNav();
    refreshHistory();
  }

  // Settings → Interface → Auto-close chats: an open chat that is not on screen and has had nothing happen for that
  // long is closed, as if closed by hand, so its messages stop taking memory (a long chat is tens of MB in this
  // window). It stays in the chat list and opens again from its file. Never closed: a chat at work (running, asking,
  // compressing, a Multi AI team task going), one with an answer not seen yet or files attached and not sent, and one
  // never sent (it has no file to open from).
  function idleChat(session, now, limit) {
    if (session.id === state.activeId || !session.sdkId || session.unread) return false;
    // A chat opened from the list stays 'starting' until something is sent to it: idle, unless a turn has begun.
    if (['running', 'waiting', 'compressing'].includes(session.status) || (session.status === 'starting' && session.turn) || session.questions?.size) return false;
    if (Object.values(session.multiTasks || {}).some((task) => !['completed', 'failed', 'cancelled'].includes(task.phase))) return false;
    if (attachmentDrafts.get(draftKey(session))?.length) return false;
    return now - Math.max(session.lastActivity || 0, session.seenAt || 0) >= limit;
  }
  setInterval(() => {
    const minutes = Number(state.settings?.autoCloseMin ?? 10);
    if (!(minutes > 0)) return;
    const now = Date.now();
    for (const session of [...state.sessions.values()]) if (idleChat(session, now, minutes * 60_000)) closeChat(session);
  }, 60_000);

  // Settings → General → Keep computer awake: the main process holds off sleep while a chat works. A chat works while
  // a turn runs or compresses, or its Multi AI team has a task going; one waiting for the user does not.
  const workingChat = (session) => ['running', 'compressing'].includes(session.status) || (session.status === 'starting' && !!session.turn)
    || Object.values(session.multiTasks || {}).some((task) => !['completed', 'failed', 'cancelled'].includes(task.phase));
  let reportedWorking = false;
  function reportWorking() {
    const working = [...state.sessions.values()].some(workingChat);
    if (working === reportedWorking) return;
    reportedWorking = working;
    window.desk.setWorking(working);
  }
  setInterval(reportWorking, 15_000);

  // Settings → General → Archive inactive chats: a chat with no activity for that many days goes to Archived. Never
  // archived: an open chat that is working, waiting for you, unread or on screen (idleChat), a pinned one, a Multi AI
  // member's chat (it follows its lead) and a Claude Code chat not continued here (its file is Claude's).
  async function archiveInactive() {
    const days = Number(state.settings?.autoArchiveDays || 0);
    if (!(days > 0) || !state.history) return;
    const now = Date.now();
    const limit = days * 86_400_000;
    const stale = chatEntries().filter((entry) => entry.sdkId && !entry.archived && !entry.claudeCode && !entry.teamOf
      && !state.pinned.has(entry.sdkId) && !isUnread(entry)
      && (entry.session ? idleChat(entry.session, now, limit) : now - (entry.time || now) >= limit));
    if (!stale.length) return;
    for (const entry of stale) {
      await window.desk.archiveChat(entry.sdkId, entry.cwd, true, entry.store).catch(() => {});
      if (entry.session) {
        entry.session.archived = true;
        closeChat(entry.session);
      }
    }
    await refreshHistory();
  }
  setTimeout(archiveInactive, 30_000);
  setInterval(archiveInactive, 30 * 60_000);

  // ---------------------------------------------------------------- new-chat screen

  function startView() {
    const view = el('div', 'start');
    view.append(el('h1', '', 'What should we work on?'));
    const chips = el('div', 'start-chips');
    const folderChip = el('button', 'chip', `<span class="chip-icon">▣</span><span>${escapeHtml(folderName(state.draft.folder) || 'Choose folder')}</span><span class="caret">▾</span>`);
    folderChip.type = 'button';
    folderChip.title = state.draft.folder;
    folderChip.onclick = () => openMenu(folderChip, folderMenuItems());
    chips.append(folderChip);
    const git = state.draft.git;
    if (git?.isRepo) {
      const branchChip = el('button', 'chip', `<span class="chip-icon">⎇</span><span>${escapeHtml(state.draft.branch || git.current || 'detached')}</span><span class="caret">▾</span>`);
      branchChip.type = 'button';
      branchChip.onclick = () => openMenu(branchChip, git.branches.map((branch) => ({
        label: branch === git.current ? `${branch}  (current)` : branch,
        checked: branch === (state.draft.branch || git.current),
        run: () => {
          state.draft.branch = branch === git.current ? '' : branch;
          activate(null);
        },
      })));
      chips.append(branchChip);
    }
    view.append(chips);
    if (state.draft.branch) view.append(el('p', 'start-note', `A separate worktree is used for ⎇ ${escapeHtml(state.draft.branch)}, so your checkout of ${escapeHtml(git.current)} stays as it is.`));
    return view;
  }



  const folderName = (folder) => (folder ? folder.split('/').filter(Boolean).pop() : '');
  // Folder menus list this many recent folders; the rest are a Choose folder… away.
  const RECENT_FOLDERS_SHOWN = 6;

  function folderMenuItems() {
    const recent = (state.settings.recentFolders || []).slice(0, RECENT_FOLDERS_SHOWN).map((folder) => ({
      label: folderName(folder), detail: folder.replace(/^\/Users\/[^/]+/, '~'), checked: folder === state.draft.folder,
      run: () => setDraftFolder(folder),
    }));
    return [...recent, ...(recent.length ? [{ separator: true }] : []), {
      label: 'Choose folder…',
      run: async () => {
        const picked = await window.desk.pickFolder();
        if (picked) {
          state.settings.recentFolders = [picked, ...(state.settings.recentFolders || []).filter((f) => f !== picked)].slice(0, 8);
          setDraftFolder(picked);
        }
      },
    }];
  }

  // Text typed on the new-chat screen moves with it to the newly chosen folder.
  async function setDraftFolder(folder, carryDraft = true) {
    const carried = carryDraft && !active() && shownDraftKey?.startsWith('new:') ? $('input').value : '';
    const carriedFiles = carryDraft && !active() && shownDraftKey?.startsWith('new:') && folder !== state.draft.folder ? state.attachments : [];
    if (carried.trim()) setDraft(shownDraftKey, '');
    if (carriedFiles.length) {
      state.attachments = [];
      attachmentDrafts.delete(shownDraftKey);
    }
    state.draft.folder = folder;
    if (carried.trim()) setDraft(draftKey(), carried);
    if (carriedFiles.length) attachmentDrafts.set(draftKey(), carriedFiles);
    state.draft.branch = '';
    state.draft.git = folder ? await window.desk.gitInfo(folder) : null;
    refreshHistory();
    if (!active()) activate(null);
  }

  // Commit changes (the Changes card in the side panel): asked of the agent in this chat, which writes the message;
  // with no chat open it goes into the box of a new one, to be sent by the user.
  const COMMIT_PROMPT = 'Commit the uncommitted changes in this folder with a short, clear commit message.';
  async function commitChanges() {
    const session = active();
    if (session && (session.status === 'running' || session.status === 'waiting')) return showToast('Wait for the answer to finish');
    const input = $('input');
    const draft = input.value;
    input.value = COMMIT_PROMPT;
    input.dispatchEvent(new Event('input'));
    if (!session) return input.focus();
    await send();
    if (draft.trim()) {
      input.value = draft;
      input.dispatchEvent(new Event('input'));
    }
  }

  // ---------------------------------------------------------------- Environment card (side panel)

  // Its rows open menus as in Claude: the folder's environment (a name and variables of its own), another folder
  // or branch, and the AI of this chat. A chat keeps the folder and branch it started in, so picking another one
  // starts a new chat there.
  const cardFolder = () => active()?.cwd || state.draft.folder || '';
  // A folder that uses a preset shows the preset's variables.
  const presetOf = (id) => (id && (state.settings?.envPresets || []).find((p) => p.id === id)) || null;
  const environmentOf = (folder) => {
    const environment = (folder && state.settings?.environments?.[folder]) || null;
    const preset = presetOf(environment?.preset);
    return preset ? { ...environment, envText: preset.envText, presetName: preset.name } : environment;
  };
  const parseVariables = (text) => Object.fromEntries((text || '').split(/\r?\n/)
    .map((line) => /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line)?.[1]).filter(Boolean).map((name) => [name, true]));

  async function newChatIn(folder, branch = '', restoreDraft = false) {
    await setDraftFolder(folder, !restoreDraft);
    state.draft.branch = branch && branch !== state.draft.git?.current ? branch : '';
    activate(null);
  }

  async function environmentMenu(kind, anchor) {
    const folder = cardFolder();
    if (kind === 'environment') return openEnvironment(folder);
    if (kind === 'folder') {
      const recent = (state.settings.recentFolders || []).slice(0, RECENT_FOLDERS_SHOWN).map((f) => ({
        label: folderName(f), detail: f.replace(/^\/Users\/[^/]+/, '~'), checked: f === folder,
        run: () => f !== folder && newChatIn(f),
      }));
      return openMenu(anchor, [...recent, ...(recent.length ? [{ separator: true }] : []),
        { label: 'Choose folder…', run: async () => {
          const picked = await window.desk.pickFolder();
          if (!picked) return;
          state.settings.recentFolders = [picked, ...(state.settings.recentFolders || []).filter((f) => f !== picked)].slice(0, 8);
          newChatIn(picked);
        } },
        ...(folder ? [{ separator: true },
          { label: SHOW_IN_FILES, run: () => window.desk.files.reveal(folder, '.') },
          { label: 'Copy path', run: () => navigator.clipboard.writeText(folder) }] : []),
      ]);
    }
    if (kind === 'branch') {
      const git = folder ? await window.desk.gitInfo(folder) : null;
      if (!git?.isRepo) return showToast('Not a git repository');
      const current = active()?.branch || git.current;
      return openMenu(anchor, [
        ...git.branches.map((branch) => ({
          label: branch === git.current ? `${branch}  (current)` : branch,
          checked: branch === current,
          run: () => (branch !== current || !active()) && newChatIn(folder, branch),
        })),
        { separator: true },
        { label: 'Copy branch name', run: () => navigator.clipboard.writeText(current) },
      ]);
    }
    if (kind === 'model') {
      const select = $('ai-select');
      if (select.disabled) return showToast('Wait for the answer to finish to change the AI');
      return openMenu(anchor, [...select.options].filter((o) => !o.disabled).map((option) => ({
        label: option.textContent, detail: option.title, notes: option.dataset.notes, checked: option.value === select.value,
        run: () => {
          if (option.value === select.value) return;
          select.value = option.value;
          select.dispatchEvent(new Event('change'));
          announce('desk:environment');
        },
      })));
    }
  }

  // Variables are kept in this folder only, or in a preset (picked here in any folder, edited for all of them at
  // once). "New preset…" saves what is in the box under a name.
  const NEW_PRESET = '__new';
  function fillPresets(selected) {
    const form = $('env-form');
    const presets = state.settings.envPresets || [];
    form.elements.preset.replaceChildren(new Option(window.i18n.t('This folder only'), ''),
      ...presets.map((p) => new Option(p.name, p.id)), new Option(window.i18n.t('New preset…'), NEW_PRESET));
    form.elements.preset.value = presets.some((p) => p.id === selected) ? selected : '';
    showPreset();
  }
  function showPreset() {
    const form = $('env-form');
    const value = form.elements.preset.value;
    form.elements.presetName.hidden = value !== NEW_PRESET;
    $('env-preset-delete').hidden = !value || value === NEW_PRESET;
    $('env-preset-hint').hidden = !value || value === NEW_PRESET;
  }
  function openEnvironment(folder) {
    if (!folder) return showToast('Choose a folder first');
    const form = $('env-form');
    const environment = environmentOf(folder) || {};
    $('env-dialog-folder').textContent = folder.replace(/^\/Users\/[^/]+/, '~');
    form.elements.name.value = environment.name || '';
    form.elements.name.placeholder = $('env-computer').dataset.computer || '';
    form.elements.envText.value = environment.envText || '';
    form.elements.presetName.value = '';
    fillPresets(environment.preset);
    form.dataset.folder = folder;
    announce('desk:overlay', true);
    $('env-dialog').showModal();
    form.elements.name.focus();
  }
  $('env-form').elements.preset.onchange = () => {
    const form = $('env-form');
    const preset = presetOf(form.elements.preset.value);
    if (preset) form.elements.envText.value = preset.envText;
    showPreset();
    if (form.elements.preset.value === NEW_PRESET) form.elements.presetName.focus();
  };
  $('env-preset-delete').onclick = async () => {
    const form = $('env-form');
    const preset = presetOf(form.elements.preset.value);
    if (!preset || !await askConfirm(window.i18n.t(`Delete ${preset.name}?`))) return;
    const result = await window.desk.removeEnvPreset(preset.id);
    if (!result?.ok) return showToast(result?.error || 'Could not delete', { kind: 'warning' });
    state.settings = result.settings;
    fillPresets('');
    announce('desk:environment');
  };
  $('env-cancel').onclick = () => $('env-dialog').close();
  $('env-dialog').addEventListener('close', () => announce('desk:overlay', false));
  $('env-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = event.target;
    const choice = form.elements.preset.value;
    const preset = choice === NEW_PRESET ? { name: form.elements.presetName.value } : choice ? { id: choice, name: presetOf(choice)?.name } : null;
    const result = await window.desk.saveEnvironment(form.dataset.folder, form.elements.name.value, form.elements.envText.value, preset);
    if (!result?.ok) return showToast(result?.error || 'Could not save', { kind: 'warning' });
    state.settings = result.settings;
    $('env-dialog').close();
    announce('desk:environment');
    showToast('Environment saved.');
  });

  // ---------------------------------------------------------------- menu

  // Menus: items are { label, run, key?, checked?, detail?, danger?, submenu?, notes? } or { separator }. A
  // submenu opens beside its row on hover; the key letters work while a menu is open.
  let menuItems = [];
  let submenuFor = null;

  function menuRows(items, onSubmenu) {
    return items.map((item) => {
      if (item.separator) return el('div', 'menu-separator');
      if (item.heading) return el('div', 'menu-heading', escapeHtml(item.label));
      const right = item.submenu ? '<span class="menu-key">›</span>' : item.key ? `<span class="menu-key">${escapeHtml(item.key)}</span>` : '';
      const row = el('button', `menu-item${item.checked ? ' checked' : ''}${item.danger ? ' danger' : ''}${item.submenu ? ' has-sub' : ''}`,
        `<span class="menu-label"><span>${escapeHtml(item.label)}</span>${item.detail ? `<small>${escapeHtml(item.detail)}</small>` : ''}</span>${right}`);
      row.type = 'button';
      if (item.notes) row.querySelector('.menu-label > span').append(' ', notesHelp(item.notes));
      // Only a mouse that moves: a menu opened from the keyboard may appear under a resting pointer.
      row.onmousemove = (event) => {
        if (!event.movementX && !event.movementY) return;
        if (document.activeElement !== row && document.activeElement?.matches('.menu-item')) row.focus();   // one highlight
        onSubmenu(item.submenu ? row : null, item);
      };
      row.onclick = () => {
        if (item.submenu) return onSubmenu(row, item);
        closeMenu();
        item.run();
      };
      return row;
    });
  }

  function placeMenu(menu, x, y) {
    menu.hidden = false;
    menu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - menu.offsetWidth - 8))}px`;
    menu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - menu.offsetHeight - 8))}px`;
  }

  async function openSubmenu(row, item) {
    const sub = $('submenu');
    for (const r of $('menu').querySelectorAll('.menu-item')) r.classList.toggle('open', r === row);
    if (!row) {
      submenuFor = null;
      sub.hidden = true;
      return;
    }
    if (submenuFor === item && !sub.hidden) return;
    submenuFor = item;
    const items = await item.submenu();
    if (submenuFor !== item) return;
    sub.replaceChildren(...menuRows(items, () => {}));
    menuItems = items;
    const box = row.getBoundingClientRect();
    // Opens to the left of the menu when there is no room on the right, instead of covering it.
    sub.hidden = false;
    const fitsRight = box.right + 4 + sub.offsetWidth + 8 <= window.innerWidth;
    placeMenu(sub, fitsRight ? box.right + 4 : box.left - 4 - sub.offsetWidth, box.top - 5);
  }

  function openMenu(anchor, items) {
    const menu = $('menu');
    // Over a modal dialog (Settings → Browse) the menu must be inside it: the page under a modal is inert.
    // The dialog under the anchor point (elementFromPoint sees the top layer, so it is the topmost one).
    const point = anchor.getBoundingClientRect();
    menu.hidden = $('submenu').hidden = true;
    const host = document.elementFromPoint(point.left, point.bottom)?.closest('dialog')
      || (document.querySelector('dialog:modal') ? null : document.body);
    if (host && menu.parentElement !== host) host.append(menu, $('submenu'));
    submenuFor = null;
    menuItems = items;
    menu.replaceChildren(...menuRows(items, (row, item) => {
      menuItems = items;
      openSubmenu(row, item);
    }));
    const box = anchor.getBoundingClientRect();
    placeMenu(menu, box.left, box.bottom + 6);
  }

  function closeMenu() {
    if (!$('menu').hidden) window.leaveMenu();
    $('menu').hidden = true;
    $('submenu').hidden = true;
    submenuFor = null;
  }

  document.addEventListener('keydown', (event) => {
    if ($('menu').hidden || event.metaKey || event.ctrlKey || event.altKey) return;
    const item = menuItems.find((i) => i.key && i.key.toLowerCase() === shortcutKey(event));
    if (!item) return;
    event.preventDefault();
    closeMenu();
    item.run();
  });

  // The menu from the keyboard (keyboard.js).
  window.closeMenu = closeMenu;
  window.openSubmenuOf = (row) => {
    const item = menuItems.filter((i) => !i.separator && !i.heading)[[...$('menu').querySelectorAll('.menu-item')].indexOf(row)];
    return item?.submenu ? openSubmenu(row, item) : null;
  };

  document.addEventListener('mousedown', (event) => {
    if (!$('menu').hidden && !$('menu').contains(event.target) && !$('submenu').contains(event.target)) closeMenu();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closeMenu();
  });

  // ---------------------------------------------------------------- history

  // An open chat named by its first message takes the name Claude Code generated for it (or a rename made
  // elsewhere) once the saved list has it; a name the user gave here stays.
  function adoptTitles() {
    const saved = new Map(state.history.map((info) => [info.sessionId, info]));
    let changed = false;
    for (const session of state.sessions.values()) {
      const info = saved.get(session.sdkId);
      // A chat reopened from the list before it had a name carries its first message as the title.
      const auto = session.autoTitle || (!!info?.firstPrompt && [info.firstPrompt, info.firstPrompt.slice(0, 60)].includes(session.title));
      const title = auto && info?.customTitle;
      if (!title || title === session.title) continue;
      session.title = title;
      session.autoTitle = false;
      changed = true;
    }
    if (changed) updateHeader();
  }

  async function refreshHistory() {
    // Folder dates and lists change in the main process (a folder picked, a session started).
    const { settings } = await window.desk.getSettings();
    state.settings.folderAdded = settings.folderAdded;
    state.settings.recentFolders = settings.recentFolders;
    state.pinned = new Set(settings.pinned || []);
    state.unread = new Set(settings.unread || []);
    try {
      state.history = await window.desk.listAllChats();
      adoptTitles();
    } finally {
      state.historyLoaded = true;
      $('chat-list').removeAttribute('aria-busy');
      renderChatList();
    }
  }

  // Attached files reach the model as an "Attached:" list of paths after the text (AgentSession.send);
  // a saved message shows them as attachments again, like the message did when it was sent.
  // Skills picked with + → Skill come before them as a "Use skills" list.
  function savedMessage(text, images) {
    text = withoutAdded(text);
    const match = /\n\nAttached:\n((?:- .+(?:\n|$))+)$/.exec(text);
    const files = match ? match[1].trim().split('\n').map((line) => {
      const filePath = line.slice(2);
      return { kind: 'file', path: filePath, name: filePath.split('/').filter(Boolean).pop() || filePath };
    }) : [];
    if (match) text = text.slice(0, match.index);
    const used = /\n\nUse skills \(.*\):\n((?:- .+(?:\n|$))+)$/.exec(text);
    const skills = used ? used[1].trim().split('\n').map((line) => {
      const tool = line.slice(2);
      return { kind: 'skill', id: tool.replace(/^[^:]+:/, ''), tool, name: skillLabel(tool) };
    }) : [];
    if (used) text = text.slice(0, used.index);
    return [text, [...images, ...skills, ...files]];
  }

  // A line the chat shows live that Claude Code does not save in the chat file (a background task's end, a turn
  // stopped on an error, a limit): kept by main.js after the message it followed and shown there on a reopen. A line
  // that came before any saved message of its turn (`next`) goes after the user's message that started the turn.
  function keepNotice(session, notice) {
    if (session.replaying || !session.sdkId) return;
    window.desk.saveNotice(session.sdkId, { after: session.lastUuid || '', ...(session.awaitingUuid ? { next: true } : {}), ...notice });
  }

  const COMPACT_SUMMARY = 'This session is being continued from a previous conversation';
  // A chat carried over from another engine (transcript.js) keeps that engine's tool calls and results as text,
  // "[tool call NAME] input" and "[tool result] output", since Claude has no tool of their name. Shown as they were
  // written they read as the AI's answer and as messages from the user: they become tool steps again here, each
  // result on the oldest call still open.
  const CARRIED_CALL = /^\[tool call ([^\]\n]+)\] ?([\s\S]*)$/;
  const CARRIED_RESULT = /^\[tool result\] ?([\s\S]*)$/;
  function carriedTools(messages) {
    const open = [];
    let n = 0;
    const input = (raw) => {
      try {
        const value = JSON.parse(raw);
        if (value && typeof value === 'object' && !Array.isArray(value)) return value;
      } catch { /* a script or a command, not JSON */ }
      return { input: raw };
    };
    return messages.map((entry) => {
      const content = entry.message?.content;
      if ((entry.type !== 'assistant' && entry.type !== 'user') || !Array.isArray(content)
        || !content.some((b) => b?.type === 'text' && /^\[tool (call [^\]\n]+|result)\]/.test(b.text || ''))) return entry;
      const blocks = content.map((b) => {
        if (b?.type !== 'text') return b;
        const call = entry.type === 'assistant' && CARRIED_CALL.exec(b.text || '');
        if (call) {
          const id = `carried_${++n}`;
          open.push(id);
          return { type: 'tool_use', id, name: call[1], input: input(call[2]) };
        }
        const result = entry.type === 'user' && CARRIED_RESULT.exec(b.text || '');
        if (!result) return b;
        return { type: 'tool_result', tool_use_id: open.shift() || `carried_${++n}`, content: result[1], carried: true };
      });
      return { ...entry, message: { ...entry.message, content: blocks } };
    });
  }
  // A preview (previewChat) passes the messages it read: drawn the same way, without what an open chat restores.
  async function loadHistoryInto(session, sdkSessionId, loaded = null) {
    const messages = carriedTools(loaded || await window.desk.historyMessages(sdkSessionId, session.cwd, session.store));
    session.replaying = true;                          // old results must not start anything again
    // Each answer gets its line again, as it did live: from the user's message to the answer's last line, and the
    // API responses in between as its steps (the times come from the chat file, main.js).
    let stats = null;
    const footer = () => {
      // A turn that ended on an API error ends on its red line, as it did live (the result event is not saved).
      if (stats?.failed) session.view.append(el('div', 'divider failed', escapeHtml(`Stopped: ${stats.failed}`)));
      // A message without a time (start 0) would count the turn from 1970.
      else if (stats?.steps.size && stats.start > 0 && stats.end > stats.start) session.view.append(el('div', 'divider', escapeHtml(turnLine(stats.end - stats.start, stats.steps.size))));
      stats = null;
    };
    const asked = (entry) => { stats = { start: entry.time, end: entry.time, steps: new Set() }; };
    for (const entry of messages) {
      if (entry.parent_tool_use_id) continue;
      // The message before the user's next one: where "Fork from here" on that message cuts the chat.
      session.forkPoint = session.lastUuid;
      if (entry.uuid) session.lastUuid = entry.uuid;
      const content = entry.message?.content;
      if (entry.type === 'notice') {
        const { notice } = entry;
        if (notice.kind === 'task') addTaskNotices(session, { notes: [notice.note], rest: '' });
        // The turn's red end line: in place of its "45s · 3 steps" line (footer), or here when it has none.
        else if (notice.kind === 'result' && stats) stats.failed = notice.text.replace(/^Stopped: /, '');
        else {
          session.view.append(el('div', 'divider failed', escapeHtml(notice.text || '')));
          // A limit stopped this turn: the "interrupted" mark Claude Code saved for it is not the user's (addUserBubble).
          // Lines saved before `stops` existed: the usage limit and the chat budget are the ones that stop a turn.
          if (notice.stops ?? /usage limit|token budget/.test(notice.text || '')) session.limitStopped = true;
        }
      } else if (entry.type === 'assistant') {
        if (stats && entry.time) stats.end = Math.max(stats.end, entry.time);
        if (stats && entry.response) stats.steps.add(entry.response);
        noteAssistant(session, entry.uuid, content);
        const notice = systemAnswer(entry.message, entry);
        if (notice) {
          addSystemAnswer(session, notice);
          if (stats && notice.bad) stats.failed = notice.text;
        } else {
          if (stats) stats.failed = null;        // the turn went on after the error
          for (const block of content || []) addCompletedBlock(session, block);
        }
      } else if (entry.type === 'user' && typeof content === 'string' && content.startsWith(COMPACT_SUMMARY)) {
        // A compacted chat starts from its summary: folded, not shown as something the user wrote.
        closeTurn(session);
        footer();
        const details = el('details', 'compact-summary', `<summary>${escapeHtml('Earlier conversation, compressed')}</summary>`);
        details.append(el('div', 'compact-summary-text', escapeHtml(content)));
        session.view.append(details);
      } else if (entry.type === 'user' && typeof content === 'string') {
        closeTurn(session);
        footer();
        addUserBubble(session, ...savedMessage(content, []), false, entry.time || undefined);
        startTurn(session);
        asked(entry);
      } else if (entry.type === 'user') {
        // A message the user sent: its images come first, then its text (see AgentSession.send).
        const images = [];
        let sent = false;
        let toolImages = false;
        for (const block of content || []) {
          if (block.type === 'tool_result') {
            // A carried result whose call was not kept (cut by a compaction) still gets its step.
            if (block.carried && !session.tools.has(block.tool_use_id)) addToolCard(session, { id: block.tool_use_id, name: 'tool', input: {} });
            attachToolResult(session, block);
            // The images a carried tool returned are its output, not a message from the user.
            if (block.carried) toolImages = true;
            if (stats && entry.time) stats.end = Math.max(stats.end, entry.time);
          } else if (block.type === 'image' && block.source?.type === 'base64') {
            if (toolImages) continue;
            images.push({ kind: 'image', name: `image ${images.length + 1}`, mediaType: block.source.media_type, data: block.source.data });
          } else if (block.type === 'text' && !block.text.startsWith('<')) {
            toolImages = false;
            closeTurn(session);
            footer();
            addUserBubble(session, ...savedMessage(block.text, sent ? [] : images), false, entry.time || undefined);
            startTurn(session);
            asked(entry);
            sent = true;
          }
        }
        if (images.length && !sent) {
          closeTurn(session);
          footer();
          addUserBubble(session, '', images, false, entry.time || undefined);
          startTurn(session);
          asked(entry);
        }
      }
    }
    closeTurn(session);
    footer();
    session.replaying = false;
    if (session.preview) return;
    // A reopened chat shows the skills it used pinned again, unless its composer already has a draft.
    if (session.sentSkills?.size && !attachmentDrafts.has(draftKey(session))) attachmentDrafts.set(draftKey(session), [...session.sentSkills.values()]);
    syncTasks(session, sdkSessionId);
  }

  // ---------------------------------------------------------------- rendering

  // Copy / Fork / time under a message, shown on hover (and always under the latest answer).
  // A message of another day shows its date too.
  const clock = (time) => {
    const date = new Date(time);
    const hm = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    if (date.toDateString() === new Date().toDateString()) return hm;
    return `${date.toLocaleDateString([], { day: 'numeric', month: 'short', ...(date.getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' }) })}, ${hm}`;
  };
  // "45s", "3m 12s", "1h 5m": how long an answer took.
  const durationText = (ms) => {
    const s = Math.round(ms / 1000);
    if (s < 60) return `${s}s`;
    if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
    return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
  };
  const turnLine = (ms, steps) => `${durationText(ms)} · ${steps} ${steps === 1 ? 'step' : 'steps'}`;
  function actionBar(text, { fork, time, forkTitle } = {}) {
    const bar = el('div', 'msg-actions');
    if (!text) {
      if (fork) bar.append(forkButton(fork, forkTitle));
      if (time) bar.append(Object.assign(el('span', 'action-time', clock(time)), { title: new Date(time).toLocaleString() }));
      return bar;
    }
    const copy = el('button', 'icon-button action', '<svg viewBox="0 0 20 20" class="ico"><rect x="7" y="7" width="9" height="9" rx="2"/><path d="M13 7V5.5A1.5 1.5 0 0011.5 4h-6A1.5 1.5 0 004 5.5v6A1.5 1.5 0 005.5 13H7"/></svg>');
    copy.type = 'button';
    copy.title = 'Copy';
    copy.onclick = () => {
      navigator.clipboard.writeText(text);
      copy.classList.add('done');
      copy.title = 'Copied';
      setTimeout(() => { copy.classList.remove('done'); copy.title = 'Copy'; }, 1200);
    };
    bar.append(copy);
    if (fork) bar.append(forkButton(fork, forkTitle));
    if (time) bar.append(Object.assign(el('span', 'action-time', clock(time)), { title: new Date(time).toLocaleString() }));
    return bar;
  }

  function forkButton(fork, title) {
    const branch = el('button', 'icon-button action', '<svg viewBox="0 0 20 20" class="ico"><circle cx="6" cy="5" r="1.8"/><circle cx="6" cy="15" r="1.8"/><circle cx="14" cy="7" r="1.8"/><path d="M6 6.8v6.4M14 8.8c0 3-4 2.5-7 5"/></svg>');
    branch.type = 'button';
    branch.title = title || 'Fork from here: a new chat with everything up to this answer';
    branch.onclick = fork;
    return branch;
  }

  // An answer is every assistant message between two user messages; its bar copies the text of all of
  // them and forks after the last one.
  function startTurn(session) {
    session.turn = { texts: [], lastUuid: null, images: [], offered: new Set(), picked: new Set() };
  }
  function noteAssistant(session, uuid, content) {
    if (!session.turn) startTurn(session);
    session.turn.lastUuid = uuid || session.turn.lastUuid;
    for (const block of content || []) if (block.type === 'text' && block.text) session.turn.texts.push(block.text);
  }
  // Under an answer that changed files, as in Claude: each file with its folder and the lines it added and removed,
  // the total, and a click to see the diff in the Changes pane.
  const EDITS_SHOWN = 5;
  function editsCard(session, edits) {
    const files = new Map();
    for (const { file, added, removed } of edits.values()) {
      const sum = files.get(file) || { added: 0, removed: 0 };
      files.set(file, { added: sum.added + added, removed: sum.removed + removed });
    }
    const counts = (n) => lineBadge({ added: n.added, removed: n.removed }) || '<span class="tool-lines"></span>';
    const card = el('div', 'edits-card');
    card.append(el('div', 'edits-head', escapeHtml(files.size === 1 ? 'Edited 1 file' : `Edited ${files.size} files`)));
    const relative = (file) => (session.cwd && file.startsWith(`${session.cwd}/`) ? file.slice(session.cwd.length + 1) : file);
    for (const [file, n] of [...files].slice(0, EDITS_SHOWN)) {
      const rel = relative(file);
      const dir = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
      const row = el('button', 'edits-row', `<span class="edits-icon">‹›</span><span class="edits-name">${escapeHtml(rel.split('/').pop())}</span><span class="edits-dir">${escapeHtml(dir)}</span>${counts(n)}`);
      row.type = 'button';
      row.title = file;
      row.onclick = () => window.agentDesk.showChange?.(rel);
      card.append(row);
    }
    if (files.size > 1) {
      const total = [...files.values()].reduce((s, n) => ({ added: s.added + n.added, removed: s.removed + n.removed }), { added: 0, removed: 0 });
      const all = el('button', 'edits-row edits-all', `<span class="edits-name">${escapeHtml(files.size > EDITS_SHOWN ? `See all ${files.size}` : 'See all')}</span>${counts(total)}`);
      all.type = 'button';
      all.onclick = () => window.agentDesk.showChange?.('');
      card.append(all);
    }
    return card;
  }

  function closeTurn(session, time) {
    if (session.id === state.activeId) requestAnimationFrame(relayoutChat);
    const turn = session.turn;
    session.turn = null;
    if (!turn || (!turn.texts.length && !turn.lastUuid)) return;
    // Images, videos and audio this turn generated or edited, when the answer shows none (models often give just the path):
    // shown full size under the answer, as the result of the turn. An answer that shows an image of its own
    // (![…](…), whatever path it uses) chose what to show, e.g. one picked variant of three; an <img> tag or a
    // link in code is only text here, so it does not count.
    const answer = turn.texts.join('\n');
    // A link inside `code` is shown as text, not as an image or player, so it does not count.
    const showsImages = /!\[[^\]]*\]\([^)\s]+\)/.test(answer.replace(/```[\s\S]*?```|`[^`\n]*`/g, ''));
    const missing = showsImages ? [] : [...new Set(turn.images || [])];
    // Variants offered in a question that the user did not pick fold under "Other variants"; the picked one and
    // files made after it (an edit of the pick, say) stay in view. With nothing picked, all of them show.
    const rel = (file) => projectPath(session, file);
    const folded = turn.picked?.size ? missing.filter((file) => turn.offered.has(rel(file)) && !turn.picked.has(rel(file))) : [];
    const shown = missing.filter((file) => !folded.includes(file));
    const mediaHtml = (files) => files.map((file) => (MEDIA_FILE.test(file)
      ? `<span class="md-media" data-src="${escapeHtml(file)}" title="${escapeHtml(file)}"></span>`
      : `<img class="md-image" data-src="${escapeHtml(file)}" alt="${escapeHtml(file)}">`)).join('');
    if (shown.length) {
      const block = el('div', 'text turn-images', mediaHtml(shown));
      session.view.append(block);
      showProjectImages(session, block);
    }
    if (folded.length) {
      const more = el('details', 'turn-variants', `<summary>${escapeHtml(`Other variants (${folded.length})`)}</summary>`);
      const block = el('div', 'text turn-images', mediaHtml(folded));
      more.append(block);
      session.view.append(more);
      showProjectImages(session, block);
    }
    if (turn.edits?.size) session.view.append(editsCard(session, turn.edits));
    const fork = turn.lastUuid ? () => forkFrom(session, turn.lastUuid) : null;
    session.view.querySelectorAll('.msg-actions.latest').forEach((bar) => bar.classList.remove('latest'));
    const bar = actionBar(turn.texts.join('\n\n'), { fork, time });
    bar.message = { text: turn.texts.join('\n\n'), fork };
    bar.classList.add('assistant-actions', 'latest');
    session.view.append(bar);
  }

  // The user's text back in the chat box of the chat now shown, ready to change and send.
  function putInComposer(text) {
    const input = $('input');
    input.value = text;
    input.dispatchEvent(new Event('input'));
    autoGrow();
    input.focus();
    input.setSelectionRange(text.length, text.length);
  }

  async function forkBefore(session, uuid, text) {
    if (!uuid) {                                       // the first message: a new chat in the same folder
      await setDraftFolder(session.cwd);
      activate(null);
      return putInComposer(text);
    }
    if (await forkFrom(session, uuid)) putInComposer(text);
  }

  // Compress for AI (main.js chats:compress): a new chat for an AI with a smaller context window, its context a
  // summary that AI writes part by part plus the newest turns. Any AI can do it: one with its own server, Claude
  // through its login, a GPT model through the ChatGPT account; a GPT chat can be compressed for Claude and back.
  const compressing = new Map();               // chat id → its title, while it is being compressed
  const contextOf = (provider) => state.settings.providers.find((p) => p.id === provider)?.limits?.contextWindow;
  // First the chat's own AI at its context window (its limit, what its server last refused at, or what the server
  // says: main.js aiWindow), then Custom context… (any AI and a window typed for this compression only), then the
  // other AIs.
  const chatAi = (entry) => {
    const id = entry.session?.provider || state.settings.chatProviders?.[entry.sdkId] || state.settings.activeProvider;
    return state.settings.providers.find((p) => p.id === id);
  };
  function compressForChatAi(entry) {
    const ai = chatAi(entry);
    if (!ai) return openCompressDialog(entry);
    compressEntry(entry, ai.id, ai.limits?.contextWindow ? undefined : entry.session?.overflowWindow);
  }
  function compressTargets(entry) {
    const own = chatAi(entry);
    const others = state.settings.providers.filter((p) => p.id !== own?.id);
    return [
      ...(own ? [{ label: 'For the selected model\'s context', detail: `${own.name}${own.limits?.contextWindow ? ` · ${shortTokens(own.limits.contextWindow)}` : ''}`, run: () => compressForChatAi(entry) }] : []),
      { label: 'Custom context…', run: () => openCompressDialog(entry, own?.id) },
      ...(others.length ? [{ separator: true }] : []),
      ...others.map((p) => ({ label: p.name, detail: p.limits?.contextWindow ? shortTokens(p.limits.contextWindow) : '', run: () => compressEntry(entry, p.id) })),
    ];
  }
  function openCompressDialog(entry, provider) {
    const servers = state.settings.providers;
    if (!servers.length) return showToast('Add an AI first (Settings → AI).');
    const form = $('compress-form');
    form.elements.provider.replaceChildren(...servers.map((p) => new Option(p.name, p.id)));
    if (servers.some((p) => p.id === provider)) form.elements.provider.value = provider;
    // Empty: the model's own limit (main.js chats:compress); the placeholder names it when it is known.
    const fill = () => {
      const limit = contextOf(form.elements.provider.value);
      form.elements.contextWindow.value = '';
      form.elements.contextWindow.placeholder = window.i18n.t(limit ? `Model's limit · ${shortTokens(limit)}` : 'Model\'s limit');
    };
    form.elements.provider.onchange = fill;
    fill();
    $('compress-dialog-chat').textContent = entry.title;
    form.entry = entry;
    announce('desk:overlay', true);
    $('compress-dialog').showModal();
    form.elements.contextWindow.focus();
    form.elements.contextWindow.select();
  }
  $('compress-cancel').onclick = () => $('compress-dialog').close();
  $('compress-dialog').addEventListener('close', () => announce('desk:overlay', false));
  $('compress-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const form = event.target;
    const typed = form.elements.contextWindow.value.trim();
    const provider = form.elements.provider.value;
    const tokens = Math.round(Number(typed.replace(/[\s_,]/g, '').replace(/k$/i, '000').replace(/m$/i, '000000')));
    if (typed && (!Number.isFinite(tokens) || tokens < 8000)) return showToast('Context: at least 8k tokens, e.g. 32k or 64000.', { kind: 'warning' });
    $('compress-dialog').close();
    // Empty: the model's limit, or the window its server named when it refused this chat.
    const refused = !contextOf(provider) && form.entry.session?.provider === provider ? form.entry.session.overflowWindow : undefined;
    compressEntry(form.entry, provider, typed ? tokens : refused);
  });
  // The fork opens at once as a chat of its own, the history it was made from and the progress below it. It runs
  // only once the summary is written: Claude Code reads a chat's file when it starts.
  async function compressEntry(entry, provider, contextWindow) {
    const { sdkId, title } = entry;
    if (compressing.has(sdkId)) return showToast('This chat is already being compressed.');
    compressing.set(sdkId, { title, entry, provider });
    const result = await window.desk.compressChat(sdkId, entry.cwd, entry.store, provider, title, contextWindow)
      .catch((error) => ({ ok: false, error: error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') }));
    compressing.delete(sdkId);
    let view = null;
    for (const [fork, info] of compressedForks) {
      if (info.source !== sdkId) continue;
      view = info.view;
      compressedForks.delete(fork);
    }
    const shown = view && state.sessions.get(view.id) === view;      // not closed meanwhile
    if (!result.ok && result.stopped) {
      // Stopped or cancelled: the fork is in the Trash, so its tab goes too; back to the chat it came from.
      if (shown) {
        const wasActive = state.activeId === view.id;
        closeChat(view);
        const source = [...state.sessions.values()].find((session) => session.sdkId === sdkId);
        if (wasActive && source) activate(source.id);
      } else await refreshHistory();
      renderChatList();
      return showToast('Compression cancelled; the unfinished copy was deleted.', { ms: 6000 });
    }
    if (!result.ok) {
      await refreshHistory();                   // the unfinished fork went to the Trash
      const why = result.stopped ? 'Compression stopped' : `Could not compress: ${window.i18n.t(result.error || '')}`;   // the reason comes from main.js in English
      if (!shown) return showToast(why, { ms: 8000 });
      view.status = 'ended';
      view.sdkId = null;
      showPending(view, why, true);
      return renderChatList();
    }
    const wasActive = shown && state.activeId === view.id;
    const before = state.activeId;
    if (shown) {
      state.sessions.delete(view.id);
      navHistory = navHistory.filter((id) => id !== view.id);
      navIndex = Math.min(navIndex, navHistory.length - 1);
    }
    await refreshHistory();
    if (shown) {
      const draft = state.draft.provider;
      state.draft.provider = provider;          // the new chat runs with the AI it was compressed for
      const chat = await startSession({ resume: result.sessionId, title: view.title, cwd: entry.cwd, store: result.store ?? undefined });
      state.draft.provider = draft;
      if (chat) chat.forkedFrom = sdkId;
      if (chat && !wasActive && state.sessions.has(before)) activate(before);
    }
    renderChatList();
    showToast(`Compressed: ${shortTokens(result.preTokens)} → ${shortTokens(result.postTokens)} tokens`, { ms: 6000 });
  }
  function compressProgress(view, info) {
    const ai = providerName(compressing.get(info.source)?.provider);
    showPending(view, info.total ? `Compressing for ${ai}: part ${info.step} of ${info.total}` : `Compressing for ${ai}…`);
    // Cancel stops it; the unfinished fork goes to the Trash and its tab closes (compressEntry).
    const cancel = el('button', 'ghost small', info.cancelling ? 'Cancelling…' : 'Cancel');
    cancel.type = 'button';
    cancel.disabled = !!info.cancelling;
    cancel.onclick = () => {
      info.cancelling = true;
      cancel.disabled = true;
      cancel.textContent = 'Cancelling…';
      window.desk.stopCompress(info.source);
    };
    view.pending.append(cancel);
  }
  // The fork shows in the list as soon as it exists; started from this window, it opens with the progress in it.
  window.desk.onHistoryChanged(() => refreshHistory());
  window.desk.onCompressProgress(async ({ sessionId, fork, step, total, store }) => {
    const known = compressedForks.get(fork);
    const info = { source: sessionId, step, total, view: known?.view, cancelling: known?.cancelling };
    compressedForks.set(fork, info);
    if (known) {
      if (info.view) compressProgress(info.view, info);
      return renderChatList();
    }
    const started = compressing.get(sessionId);
    if (started) {
      const view = newSessionView(`compress:${fork}`, { cwd: started.entry.cwd, title: `${started.title} (${providerName(started.provider)})`, mode: state.draft.mode });
      Object.assign(view, { status: 'compressing', sdkId: fork, store: store ?? undefined, provider: started.provider, forkedFrom: sessionId });
      info.view = view;
      activate(view.id);
      compressProgress(view, info);
      await loadHistoryInto(view, fork);
      view.replaying = false;
      const now = compressedForks.get(fork);              // the progress goes below the history (gone if it already ended)
      view.pending?.remove();
      view.pending = null;
      if (now?.view === view) compressProgress(view, now);
      scrollToEnd(true);
    }
    refreshHistory();
  });

  // A new chat with `chat` (an open chat or a listed one: sdkId, cwd, store, title) up to `uuid`, all of it without
  // one, on the same AI. A fork made as a Claude-format chat (from a GPT chat) says its own store.
  async function forkFrom(chat, uuid) {
    if (!chat.sdkId) return showToast('The chat is not saved yet');
    try {
      const title = `${chat.title || 'Chat'} (fork)`;
      const result = await window.desk.forkChat(chat.sdkId, chat.cwd, chat.store, uuid, title);
      const store = result && 'store' in result ? result.store ?? undefined : chat.store;
      await refreshHistory();
      const fork = await startSession({ resume: result.sessionId, title, cwd: chat.cwd, store });
      if (fork) fork.forkedFrom = chat.sdkId;
      renderChatList();
      return fork;
    } catch (error) {
      showToast(`Fork failed: ${error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')}`);
    }
  }

  // Claude Code reports its background tasks to the model as a user message of <task-notification> blocks: shown
  // as a status line each, the details folded, instead of a bubble of raw tags.
  const TASK_NOTE = /<task-notification>([\s\S]*?)<\/task-notification>/g;
  const XML_ENTITIES = { lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'", amp: '&' };
  const unescapeXml = (text) => text.replace(/&(lt|gt|quot|apos|#39|amp);/g, (_, name) => XML_ENTITIES[name]);
  function taskNotifications(text) {
    const notes = [...(text || '').matchAll(TASK_NOTE)].map(([, body]) => {
      // The values come XML-escaped ("cd a &amp;&amp; npm …"); they are escaped again when shown.
      const tag = (name) => unescapeXml((new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(body)?.[1] || '').trim());
      return { id: tag('task-id'), status: tag('status'), summary: tag('summary'), note: tag('note'), output: tag('output-file') };
    });
    return notes.length ? { notes, rest: text.replace(TASK_NOTE, '').trim() } : null;
  }

  // Blocks wrapped around a message for the model (<system-reminder>, <pasted_content>, a slash command's echo and
  // output): each folded under a title instead of raw tags in the bubble. A slash command shows as "/name args".
  const SYSTEM_BLOCK = /<(system-reminder|pasted_content|local-command-stdout|local-command-stderr|command-name|command-message|command-args)\b[^>]*>([\s\S]*?)<\/\1>/g;
  const BLOCK_TITLES = { 'system-reminder': 'System note', pasted_content: 'Pasted text', 'local-command-stdout': 'Command output', 'local-command-stderr': 'Command error' };
  function systemBlocks(text) {
    const blocks = [];
    const command = {};
    const rest = String(text || '').replace(SYSTEM_BLOCK, (_, tag, body) => {
      const content = body.trim();
      if (tag.startsWith('command-')) command[tag.slice('command-'.length)] = content;
      else if (content) blocks.push({ tag, body: content });
      return '';
    }).trim();
    const slash = command.name ? `${command.name.startsWith('/') ? '' : '/'}${command.name}${command.args ? ` ${command.args}` : ''}` : '';
    return { blocks, rest: [slash, rest].filter(Boolean).join('\n\n') };
  }

  function systemBlock({ tag, body }) {
    const lines = body.split('\n').length;
    const summary = tag === 'pasted_content' ? `${lines} ${lines === 1 ? 'line' : 'lines'}` : body.replace(/\s+/g, ' ').slice(0, 120);
    const item = el('details', 'task-notice system-block');
    item.append(el('summary', '', `<span class="task-kind">${escapeHtml(BLOCK_TITLES[tag])}</span><span class="task-summary">${escapeHtml(summary)}</span>`));
    item.append(el('div', 'task-notice-body', tag === 'pasted_content' || tag.startsWith('local-command') ? `<pre>${escapeHtml(body)}</pre>` : renderMarkdown(body)));
    return item;
  }

  function addTaskNotices(session, { notes, rest }) {
    const row = messageRow('msg task-notices');
    for (const note of notes) {
      const status = note.status || 'update';
      const item = el('details', 'task-notice');
      item.append(el('summary', '', `<span class="task-status ${/^(completed|done)$/.test(status) ? 'ok' : /fail|error|killed/.test(status) ? 'bad' : 'idle'}">${escapeHtml(status)}</span>`
        + `<span class="task-kind">Background task</span>${note.summary ? `<span class="task-summary">${escapeHtml(note.summary)}</span>` : ''}`));
      const body = el('div', 'task-notice-body');
      if (note.note) body.append(el('p', '', escapeHtml(note.note)));
      body.append(el('p', 'task-notice-meta', [note.id && `ID ${escapeHtml(note.id)}`, note.output && `<code>${escapeHtml(note.output)}</code>`].filter(Boolean).join(' · ')));
      item.append(body);
      row.append(item);
    }
    const extra = systemBlocks(rest);
    row.append(...extra.blocks.map(systemBlock));
    if (extra.rest) row.append(el('div', 'task-notice-rest', renderMarkdown(extra.rest)));
    session.view.append(row);
  }

  // Claude Code marks a stopped turn with a user message "[Request interrupted by user]" (" for tool use" when a tool
  // call was stopped): a status line, not a bubble the user wrote; anything after it goes on as the message.
  const INTERRUPTED = /^\s*\[Request interrupted by user( for tool use)?\]\s*/;
  function addInterrupted(session, toolUse) {
    const row = messageRow('msg task-notices');
    row.append(el('div', 'interrupted', `<span class="task-status bad">Stopped</span><span class="task-kind">${toolUse ? 'Interrupted by you during a tool call' : 'Interrupted by you'}</span>`));
    session.view.append(row);
  }

  // A message Claude Code writes itself instead of the model (a usage limit, "API Error: …"): a status line, not an
  // answer with Copy and Fork. `flags`: the live event or the history entry (error, isApiErrorMessage).
  function systemAnswer(message, flags = {}) {
    if (!(flags.error || flags.isApiErrorMessage || message?.model === '<synthetic>')) return null;
    const blocks = message?.content || [];
    if (!blocks.length || blocks.some((block) => block.type !== 'text')) return null;
    const text = blocks.map((block) => block.text).join('\n').trim();
    if (!text) return null;
    const limit = isLimitError(text, flags.error);
    const error = limit || !!flags.error || !!flags.isApiErrorMessage || /^API Error/i.test(text);
    return { text, label: limit ? 'Limit' : error ? 'Error' : 'Note', bad: error };
  }

  function addSystemAnswer(session, { text, label, bad }) {
    const row = messageRow('msg task-notices');
    row.append(el('div', 'interrupted', `<span class="task-status ${bad ? 'bad' : 'idle'}">${escapeHtml(label)}</span><span class="system-answer">${escapeHtml(text)}</span>`));
    session.view.append(row);
  }

  function addUserBubble(session, text, attachments, midTurn, time) {
    // A message the user sent now: the chat file gets it under a uuid this window never learns (keepNotice).
    if (!session.replaying) session.awaitingUuid = true;
    const stopped = INTERRUPTED.exec(text || '');
    const byLimit = session.replaying && session.limitStopped;
    session.limitStopped = false;
    if (stopped) {
      if (!byLimit) addInterrupted(session, !!stopped[1]);
      text = text.slice(stopped[0].length);
      if (!text && !attachments.length) return;
    }
    const tasks = !attachments.length && taskNotifications(text);
    if (tasks) return addTaskNotices(session, tasks);
    const { blocks, rest } = systemBlocks(text);
    // Only notes for the model, nothing the user wrote: a line each (none for an empty note), not a user bubble.
    if (text && !rest && !attachments.length) {
      if (!blocks.length) return;
      const notes = messageRow('msg task-notices');
      notes.append(...blocks.map(systemBlock));
      session.view.append(notes);
      return;
    }    // The skills this chat already gave the model (also from its history): pinned, not sent again.
    for (const item of attachments) if (item.kind === 'skill') (session.sentSkills ||= new Map()).set(item.id, item);
    const row = messageRow('msg user');
    const bubble = el('div', 'bubble');
    if (attachments.length) {
      const strip = el('div', 'bubble-attachments');
      for (const item of attachments) strip.append(attachmentChip(item));
      bubble.append(strip);
    }
    if (rest) {
      bubble.append(el('div', 'bubble-text', renderMarkdown(rest)));
      showProjectImages(session, bubble);
    }
    if (blocks.length) {
      const folded = el('div', 'bubble-blocks');
      folded.append(...blocks.map(systemBlock));
      bubble.append(folded);
    }
    row.append(bubble);
    if (midTurn) row.append(el('div', 'note', session.preparing ? 'Queued · sent when the compression ends' : 'Sent while working · picked up at the next step'));
    // Fork from here, as in Claude: a new chat with everything before this message, the message itself
    // back in the box to change and send again. The point is the message before it (none: the first one).
    const before = session.replaying ? session.forkPoint : session.lastUuid;
    if (text) {
      // What the right-click menu on the message copies and forks (messageOf).
      row.message = { text, fork: () => forkBefore(session, before, text) };
      row.append(actionBar(text, { time, fork: row.message.fork, forkTitle: 'Fork from here: a new chat up to this message, which goes back into the box' }));
    }
    session.view.append(row);
    if (session.pending && !session.replaying) session.view.append(session.pending);   // the progress line stays last
  }

  function assistantGroup(session) {
    // The progress line stays last: a tool of the same response can arrive after an earlier one's result has shown
    // it, and must join the answer above it, not start a new one below.
    const pending = session.pending?.parentElement === session.view ? session.pending : null;
    let group = session.view.lastElementChild;
    if (group && group === pending) group = pending.previousElementSibling;
    if (!group || !group.classList.contains('assistant')) {
      group = messageRow('msg assistant');
      session.view.append(group);
      if (pending) session.view.append(pending);
    }
    return group;
  }

  // Thoughts and tool rows that follow each other with no answer text between them fold under one "N steps" row,
  // the last step's line after it. The rows stay where they are in the answer; folded ones are only hidden, so
  // what lands after a row (images, a question) breaks the run and stays in view.
  const isStep = (node) => node.classList.contains('thinking') || (node.classList.contains('tool') && !(node.classList.contains('task-tool') && !node.classList.contains('failed')));
  // An answer text that is still empty (or only a line break between two tools) does not break the run either.
  const isEmptyText = (node) => node.classList.contains('text') && !node.textContent.trim() && !node.querySelector('[data-src], hr');
  const isQuietStep = (node) => (node.classList.contains('task-tool') && !node.classList.contains('failed')) || isEmptyText(node);
  function groupSteps(group) {
    if (!group) return;
    let run = [];
    let toggle = null;
    const flush = (atEnd = false) => {
      if (run.length < 2) {
        toggle?.remove();
        for (const node of run) node.classList.remove('step-folded');
      } else {
        if (!toggle) {
          toggle = el('button', 'steps-toggle');
          toggle.type = 'button';
          // The spinner and "Thinking…" show while the turn runs and these are its latest steps (style.css). They
          // stay the same elements: new ones would restart the spinner at every step.
          toggle.append(el('span', 'steps-live', '<span class="spinner"></span><span>Thinking…</span>'), el('span', 'steps-count'), el('span', 'steps-last'));
          toggle.onclick = (event) => {
            const button = event.currentTarget;
            button.classList.toggle('open');
            groupSteps(button.parentElement);
          };
        }
        if (run[0].previousElementSibling !== toggle) run[0].before(toggle);
        const open = toggle.classList.contains('open');
        for (const node of run) node.classList.toggle('step-folded', !open);
        const summaryOf = (node) => node.querySelector(':scope > summary');
        const last = run.findLast((node) => !summaryOf(node)?.querySelector('.spinner'));   // not the thought being written
        toggle.classList.toggle('latest', atEnd);
        toggle.querySelector('.steps-count').textContent = `${run.length} steps`;
        toggle.querySelector('.steps-last').textContent = (last && summaryOf(last)?.textContent.trim()) || '';
        toggle.setAttribute('aria-expanded', String(open));
      }
      run = [];
      toggle = null;
    };
    for (const node of [...group.children]) {
      if (node.classList.contains('steps-toggle')) {
        flush();
        toggle = node;
      } else if (isStep(node)) run.push(node);
      else if (!isQuietStep(node)) flush();
    }
    flush(true);
  }
  const regroupAround = (node) => groupSteps(node?.closest('.msg.assistant'));

  function thinkingBlock(session) {
    const details = el('details', 'thinking');
    details.open = true;
    const summary = el('summary', '', '<span class="spinner"></span>Thinking');
    const body = el('div', 'thinking-body');
    details.append(summary, body);
    assistantGroup(session).append(details);
    regroupAround(details);
    return { kind: 'thinking', node: details, body, summary, text: '', follow: followScroll(body, 24) };
  }

  function textBlock(session) {
    const node = el('div', 'text');
    assistantGroup(session).append(node);
    return { kind: 'text', node, text: '', session };
  }

  function finishThinking(block) {
    block.node.open = false;
    const words = block.text.trim().split(/\s+/).filter(Boolean).length;
    block.summary.textContent = `Thought · ${words} words`;
    regroupAround(block.node);
  }

  // Paths inside the session folder are shown relative to it.
  function toolSummary(input, cwd) {
    const value = input || {};
    const pick = value.command || value.file_path || value.notebook_path || value.path || value.pattern || value.url || value.query || value.description || '';
    const text = typeof pick === 'string' ? pick : JSON.stringify(value);
    return cwd ? text.split(`${cwd}/`).join('') : text;
  }

  // Lines a file tool adds and removes, shown after its name as in Claude (+12 −3). An edit is diffed line by line
  // (the longest common run of lines stays); a new file counts all its lines as added.
  const lineCount = (text) => (text ? text.replace(/\n$/, '').split('\n').length : 0);
  function lineDiff(before, after) {
    const a = before ? before.replace(/\n$/, '').split('\n') : [];
    const b = after ? after.replace(/\n$/, '').split('\n') : [];
    if (a.length * b.length > 4_000_000) return { added: b.length, removed: a.length };
    let previous = new Array(b.length + 1).fill(0);
    for (let i = 1; i <= a.length; i++) {
      const row = new Array(b.length + 1).fill(0);
      for (let j = 1; j <= b.length; j++) row[j] = a[i - 1] === b[j - 1] ? previous[j - 1] + 1 : Math.max(previous[j], row[j - 1]);
      previous = row;
    }
    const same = previous[b.length];
    return { added: b.length - same, removed: a.length - same };
  }
  function toolLines(name, input) {
    const value = input || {};
    if (name === 'Write') return { added: lineCount(value.content), removed: 0 };
    if (name === 'Edit') return lineDiff(value.old_string, value.new_string);
    if (name === 'MultiEdit') {
      return (value.edits || []).map((e) => lineDiff(e.old_string, e.new_string))
        .reduce((sum, d) => ({ added: sum.added + d.added, removed: sum.removed + d.removed }), { added: 0, removed: 0 });
    }
    if (name === 'NotebookEdit') return value.edit_mode === 'delete' ? { added: 0, removed: 1 } : { added: lineCount(value.new_source), removed: 0 };
    return null;
  }
  function lineBadge(lines) {
    if (!lines || (!lines.added && !lines.removed)) return '';
    return `<span class="tool-lines">${lines.added ? `<span class="plus">+${lines.added}</span>` : ''}${lines.removed ? `<span class="minus">−${lines.removed}</span>` : ''}</span>`;
  }

  const IMAGE_GENERATION_TOOL = /^(mcp__images__(generate|edit)_image|image_gen)$/;
  function imageGenerationPending(session, card, input) {
    if (session.replaying || session.stopping || card.imagePending) return;
    const pending = el('div', 'image-generation-pending');
    pending.setAttribute('role', 'status');
    pending.setAttribute('aria-label', window.i18n.t('Generating image…'));
    pending.setAttribute('aria-busy', 'true');
    pending.append(el('span', 'image-generation-dots'));
    const dimensions = /^(\d+)x(\d+)$/.exec(input?.size || '');
    if (dimensions && Number(dimensions[1]) > 0 && Number(dimensions[2]) > 0) pending.style.aspectRatio = `${dimensions[1]} / ${dimensions[2]}`;
    card.imagePending = pending;
    card.after(pending);
    regroupAround(card);
  }
  function clearImageGeneration(card) {
    card.imagePending?.remove();
    card.imagePending = null;
  }
  function clearImageGenerations(session) {
    for (const card of session.tools?.values() || []) clearImageGeneration(card);
  }

  function addToolCard(session, block) {
    if (session.tools.has(block.id)) return session.tools.get(block.id);
    const card = el('details', 'tool running');
    card.append(
      el('summary', '', `<span class="tool-state"></span><span class="tool-name">${escapeHtml(block.name)}</span><span class="tool-arg">${escapeHtml(toolSummary(block.input, session.cwd).slice(0, 200))}</span>${lineBadge(toolLines(block.name, block.input))}`),
      el('pre', 'tool-input', escapeHtml(JSON.stringify(block.input, null, 2))),
    );
    card.dataset.tool = block.name;
    assistantGroup(session).append(card);
    regroupAround(card);
    session.tools.set(block.id, card);
    if (IMAGE_GENERATION_TOOL.test(block.name)) imageGenerationPending(session, card, block.input);
    // The files this answer changes, for the summary under it (closeTurn); a failed edit is taken out again.
    const lines = toolLines(block.name, block.input);
    const edited = block.input?.[FILE_TOOLS[block.name]];
    if (lines && edited) {
      if (!session.turn) startTurn(session);
      (session.turn.edits ||= new Map()).set(block.id, { file: edited, ...lines });
    }
    if (TASK_TOOLS.has(block.name)) {
      session.taskCalls.set(block.id, block);
      card.classList.add('task-tool');                // the checklist shows it; the row only if it fails
    }
    if (block.name === 'Skill') session.skillCalls.set(block.id, block.input || {});
    if (block.name === 'AskUserQuestion') {
      card.classList.add('task-tool');                // shown as a question card instead of its JSON
      questionCard(session, block.id, block.input?.questions, card);
    }
    return card;
  }

  function attachToolResult(session, block) {
    const card = session.tools.get(block.tool_use_id);
    if (!card) return;
    const text = typeof block.content === 'string'
      ? block.content
      : (block.content || []).map((part) => (part.type === 'text' ? part.text : `[${part.type}]`)).join('\n');
    card.append(el('pre', `tool-result${block.is_error ? ' failed' : ''}`, escapeHtml(text.length > 4000 ? `${text.slice(0, 4000)}\n…` : text)));
    card.classList.remove('running');
    card.classList.add(block.is_error ? 'failed' : 'done');
    if (block.is_error) session.turn?.edits?.delete(block.tool_use_id);
    if (IMAGE_GENERATION_TOOL.test(card.dataset.tool) && !block.is_error) {
      showGeneratedImages(session, card, text);
      if (!session.turn) startTurn(session);
      session.turn.images.push(...[...text.matchAll(/^- (.+?\.png) \(/gm)].map((m) => m[1]));
    } else clearImageGeneration(card);
    if (/^mcp__media__(generate_video|generate_speech|audio_workflow)$/.test(card.dataset.tool) && !block.is_error) {
      const files = savedMedia(text);
      showGeneratedMedia(session, card, files);
      if (!session.turn) startTurn(session);
      session.turn.images.push(...files);
    }
    const question = session.questions.get(block.tool_use_id);
    if (question && !finishQuestion(question, text, block.is_error)) card.remove();
    else if (question) {
      // Remembered for the turn's images at its end: what was offered, and what the user picked.
      if (!session.turn) startTurn(session);
      for (const file of question.offered) session.turn.offered.add(projectPath(session, file));
      for (const file of question.picked) {
        session.turn.offered.add(projectPath(session, file));
        session.turn.picked.add(projectPath(session, file));
      }
    }
    const skillCall = session.skillCalls.get(block.tool_use_id);
    if (skillCall) {
      session.skillCalls.delete(block.tool_use_id);
      // The Skill tool refused a skill its author left to the user; in a project where the user allowed it,
      // start it for them as the /command they would have typed.
      if (block.is_error && /disable-model-invocation/.test(text) && !session.replaying && skillCall.skill) {
        const command = `/${skillCall.skill}${skillCall.args ? ` ${skillCall.args}` : ''}`;
        if (autoUserSkills(session.cwd)) sendCommand(session, command, 'Started by Model Loom for the agent (user-only skill, allowed in this project)');
        else userSkillCard(session, command, card);
      }
    }
    const call = session.taskCalls.get(block.tool_use_id);
    if (call) {
      session.taskCalls.delete(block.tool_use_id);
      if (!block.is_error) applyTask(session, call, text);
    }
  }

  // Markdown images with a project path load from the chat's folder (the page itself shows only data:
  // images). Each file is read once and reused by the re-renders while the answer streams; generate_image
  // drops the files it wrote, so a regenerated image shows its new version.
  const projectImages = new Map();     // "<folder>\n<path>" → Promise<{ mediaType, data } | null>
  const imageKey = (cwd, file) => `${cwd}\n${file.replace(/^\.\//, '')}`;

  // A closed chat frees the images of its folder. Another open chat there keeps the ones it shows and reads a file
  // again only if it draws the image anew.
  function dropProjectImages(cwd) {
    for (const key of projectImages.keys()) if (key.startsWith(`${cwd}\n`)) projectImages.delete(key);
  }

  function showProjectImages(session, node) {
    if (!session?.cwd) return;
    showProjectMedia(session, node);
    for (const img of node.querySelectorAll('img.md-image[data-src]')) {
      const file = img.dataset.src;
      const key = imageKey(session.cwd, file);
      if (!projectImages.has(key)) {
        projectImages.set(key, window.desk.files.preview(session.cwd, file)
          .then((preview) => (preview?.kind === 'image' ? preview : null), () => null));
      }
      // Filled even while the chat's view is not on screen (another chat open, history replay): the node is shown later.
      projectImages.get(key).then((preview) => {
        if (!preview) {
          setTimeout(() => projectImages.delete(key), 2000);   // the file may appear later; not re-read on every frame
          img.replaceWith(el('span', 'md-image-missing', escapeHtml(`[image not found: ${file}]`)));
          return;
        }
        img.src = `data:${preview.mediaType};base64,${preview.data}`;
        img.title = file;
        img.dataset.path = `${session.cwd}/${file.replace(/^\.\//, '')}`;
        if (preview.scaled) img.dataset.scaled = '1';
        img.onclick = () => {
          const item = { kind: 'image', name: file, path: img.dataset.path, mediaType: preview.mediaType, data: preview.data, scaled: preview.scaled };
          showAttachment(item, imageGallery(img, item));
        };
      });
    }
  }

  // Audio and video of the project play through desk-media:// URLs the main process hands out per file.
  const IMAGE_FILE = /\.(png|jpe?g|gif|webp|svg)$/i;
  const AUDIO_FILE = /\.(mp3|wav|flac|ogg|opus|m4a|aac)$/i;
  const MEDIA_FILE = /\.(mp4|webm|mov|m4v|mp3|wav|flac|ogg|opus|m4a|aac)$/i;
  const savedMedia = (text) => [...text.matchAll(/^- (.+?) \(/gm)].map((m) => m[1]).filter((file) => MEDIA_FILE.test(file));

  const projectMedia = new Map();     // "<folder>\n<path>" → Promise<{ url, kind } | null>, kept while the answer streams
  async function mediaPlayer(session, file, fresh) {
    const key = imageKey(session.cwd, file);
    if (fresh || !projectMedia.has(key)) projectMedia.set(key, window.desk.files.media(session.cwd, file.replace(/^\.\//, '')).catch(() => null));
    const media = await projectMedia.get(key);
    if (!media) projectMedia.delete(key);
    if (!media) return el('span', 'md-image-missing', escapeHtml(`[file not found: ${file}]`));
    const player = Object.assign(el(media.kind === 'video' ? 'video' : 'audio', `media-player ${media.kind}`), { src: media.url, controls: true, preload: 'metadata' });
    player.dataset.path = `${session.cwd}/${file.replace(/^\.\//, '')}`;
    player.title = file;
    const figure = el('figure', `generated-media ${media.kind}`);
    const caption = el('figcaption', '', escapeHtml(file));
    caption.title = 'Show in folder';
    caption.onclick = () => window.desk.files.reveal(session.cwd, file.replace(/^\.\//, ''));
    figure.append(player, caption);
    return figure;
  }

  function showProjectMedia(session, node) {
    if (!session?.cwd) return;
    for (const slot of node.querySelectorAll('.md-media[data-src]:not(.filled)')) {
      slot.classList.add('filled');
      mediaPlayer(session, slot.dataset.src).then((player) => slot.replaceChildren(player));
    }
  }

  // generate_video, generate_speech and audio_workflow list the saved files like generate_image: players for them
  // right after the tool's row, folded: the end of the turn shows them open, so they are not there twice. Opened,
  // they can be played while the turn goes on (a long video task).
  function showGeneratedMedia(session, card, files) {
    if (!files.length) return;
    const fold = el('details', 'generated-media-fold');
    fold.append(el('summary', '', files.map((file) => escapeHtml(file)).join(', ')));
    fold.addEventListener('toggle', async () => {
      if (!fold.open || fold.dataset.filled) return;
      fold.dataset.filled = '1';
      const strip = el('div', 'generated-images generated-media-strip');
      fold.append(strip);
      for (const file of files) strip.append(await mediaPlayer(session, file, true));
    });
    card.after(fold);
    regroupAround(card);
  }

  // generate_image and edit_image list the saved files as "- assets/img/hero.png (1024x1024, 2650 KB)": they are shown
  // right after its row (also in a reopened chat, while the files exist), and open in the viewer on click.
  async function showGeneratedImages(session, card, text) {
    const files = [...text.matchAll(/^- (.+?\.png) \(/gm)].map((m) => m[1]);
    if (!files.length) { clearImageGeneration(card); return; }
    for (const file of files) projectImages.delete(imageKey(session.cwd, file));
    const strip = el('div', 'generated-images');
    // Keep the animation until a preview is available, then replace it in the same spot.
    if (card.imagePending) card.imagePending.after(strip);
    else card.after(strip);
    regroupAround(card);
    for (const file of files) {
      const preview = await window.desk.files.preview(session.cwd, file).catch(() => null);
      if (preview?.kind !== 'image') continue;
      const item = { kind: 'image', name: file, path: `${session.cwd}/${file}`, mediaType: preview.mediaType, data: preview.data };
      const figure = el('figure', 'generated-image');
      const img = Object.assign(el('img'), { src: `data:${preview.mediaType};base64,${preview.data}`, alt: file });
      img.dataset.path = item.path;
      if (preview.scaled) { img.dataset.scaled = '1'; item.scaled = true; }
      figure.onclick = () => showAttachment(item, imageGallery(img, item));
      figure.title = `${file}\nClick to view`;
      figure.append(img, el('figcaption', '', escapeHtml(file)));
      strip.append(figure);
      clearImageGeneration(card);
    }
    clearImageGeneration(card);
    if (!strip.children.length) strip.remove();
    scrollToEnd();
  }

  // ---------------------------------------------------------------- questions (AskUserQuestion)

  // The agent's questions as a card like the Claude app's: options to click, "Other" to type, Send / Skip.
  // Built from the tool call (live or from history); the controls work once the session asks for the answer.
  function parseQuestions(raw) {
    let questions = raw;
    if (typeof questions === 'string') {
      try { questions = JSON.parse(questions); } catch { return []; }
    }
    if (questions && !Array.isArray(questions)) questions = questions.questions;
    return (Array.isArray(questions) ? questions : []).map((q) => ({
      question: String(q?.question ?? ''), header: String(q?.header ?? ''), multiSelect: !!q?.multiSelect,
      options: (Array.isArray(q?.options) ? q.options : []).map((o) => (typeof o === 'string' ? { label: o, description: '' } : { label: String(o?.label ?? ''), description: String(o?.description ?? ''), preview: String(o?.preview ?? '').trim() })),
    })).filter((q) => q.question);
  }

  // A file as a path inside the chat's folder ("assets/a.png" for "./assets/a.png" or "/…/project/assets/a.png").
  const projectPath = (session, file) => {
    const clean = String(file).replace(/^\.\//, '');
    return session?.cwd && clean.startsWith(`${session.cwd}/`) ? clean.slice(session.cwd.length + 1) : clean;
  };
  // The image, video and audio files an option's preview shows.
  const previewFiles = (preview) => ((IMAGE_FILE.test(preview || '') || MEDIA_FILE.test(preview || '')) && !/\s/.test(preview)
    ? [preview] : [...String(preview || '').matchAll(/!\[[^\]]*\]\(([^)\s]+)\)/g)].map((m) => m[1]));

  function questionCard(session, id, rawQuestions, anchor) {
    let card = session.questions.get(id);
    if (card) return card;
    const questions = parseQuestions(rawQuestions);
    if (!questions.length) return null;
    card = el('div', 'question-card');
    card.questions = questions;
    card.galleries = [];
    card.picks = questions.map(() => new Set());
    card.other = questions.map(() => '');
    card.variants = questions.map(() => new Set());   // "Variant N (file)" picked from an option that holds several files
    card.files = questions.map(() => []);   // files and screenshots pasted into the question (⌘V / Ctrl+V)
    questions.forEach((q, index) => {
      const block = el('div', 'q-block');
      block.append(el('div', 'q-top', `${q.header ? `<span class="q-header">${escapeHtml(q.header)}</span>` : ''}<span class="q-text">${escapeHtml(q.question)}</span>${q.multiSelect ? '<span class="q-multi">Choose one or more</span>' : ''}`));
      block.classList.toggle('multi', q.multiSelect);
      const options = el('div', 'q-options');
      // Options with previews (generated images, video or audio) show them above the card, and the card's options
      // become one compact line each: images and videos as tiles (one row up to 3, two rows of 3 up to 6), audio as a
      // list of players. A tile picks its option; an option can hold several files (AskUserQuestion has 4 options
      // at most), and those are variants of their own, answered as "Variant N (file)". A player plays; its caption picks.
      const gallery = q.options.some((o) => o.preview) ? el('div', `q-gallery${q.multiSelect ? ' multi' : ''}`) : null;
      block.gallery = gallery;
      if (gallery) {
        card.galleries.push(gallery);
        card.classList.add('compact');
      }
      const variants = card.variants[index];
      const syncPicks = () => {
        const set = card.picks[index];
        for (const other of options.querySelectorAll('.q-option')) other.setAttribute('aria-pressed', String(set.has(other.dataset.label)));
        for (const tile of gallery?.querySelectorAll('.q-tile') || []) {
          tile.setAttribute('aria-pressed', String(tile.dataset.answer ? variants.has(tile.dataset.answer) : set.has(tile.dataset.label)));
        }
        const otherInput = options.querySelector('.q-other');
        otherInput.hidden = !set.has('__other__');
        updateQuestionSend(card);
      };
      // One choice of a single-select question replaces the others, a variant or an option alike.
      const pick = (label, button) => {
        if (card.classList.contains('closed') || !card.live) return;
        const set = card.picks[index];
        if (q.multiSelect) {
          if (set.has(label)) set.delete(label); else set.add(label);
        } else {
          set.clear();
          variants.clear();
          set.add(label);
        }
        syncPicks();
        if (label === '__other__' && set.has('__other__')) options.querySelector('.q-other').focus();
      };
      const pickVariant = (answer) => {
        if (card.classList.contains('closed') || !card.live) return;
        if (q.multiSelect) {
          if (variants.has(answer)) variants.delete(answer); else variants.add(answer);
        } else {
          card.picks[index].clear();
          variants.clear();
          variants.add(answer);
        }
        syncPicks();
      };
      for (const [n, option] of [...q.options, { label: '__other__', description: 'Type your own answer' }].entries()) {
        const button = el('button', `q-option${option.label === '__other__' ? ' other' : ''}`, '');
        button.type = 'button';
        button.dataset.label = option.label;
        button.setAttribute('aria-pressed', 'false');
        button.append(el('span', 'q-mark', ''), el('span', 'q-label', `<b>${option.label === '__other__' ? 'Other' : `${/^\s*\d+[.)]/.test(option.label) ? '' : `${n + 1}. `}${escapeHtml(option.label)}`}</b>${option.description ? `<span>${escapeHtml(option.description)}</span>` : ''}`));
        button.onclick = () => pick(option.label, button);
        options.append(button);
      }
      const other = Object.assign(el('input', 'q-other'), { type: 'text', placeholder: 'Your answer', hidden: true });
      other.oninput = () => { card.other[index] = other.value; updateQuestionSend(card); };
      other.onkeydown = (event) => { if (event.key === 'Enter' && !card.querySelector('.q-send').disabled) card.querySelector('.q-send').click(); };
      options.append(other);
      if (gallery) {
        // Each entry: what it shows (a file, or the preview's own markdown) and how it is picked.
        const entries = [];
        for (const option of q.options.filter((o) => o.preview)) {
          const files = previewFiles(option.preview);
          if (files.length > 1) {
            options.querySelector(`.q-option[data-label="${CSS.escape(option.label)}"]`).hidden = true;   // its files are the variants
            for (const file of files) entries.push({ file, answer: `Variant ${entries.length + 1} (${file})` });
          } else {
            entries.push({ file: files[0], markdown: files.length ? '' : option.preview, label: option.label });
          }
        }
        const tiles = el('div', 'q-tiles');
        const audios = el('div', 'q-audio-list');
        for (const [i, entry] of entries.slice(0, 6).entries()) {
          const kind = !entry.file ? 'text' : AUDIO_FILE.test(entry.file) ? 'audio' : MEDIA_FILE.test(entry.file) ? 'video' : 'image';
          const caption = `${i + 1}. ${entry.label ?? `Variant ${i + 1}`}`;
          const choose = () => (entry.answer ? pickVariant(entry.answer) : pick(entry.label));
          const tile = el('div', `q-tile ${kind}`);
          tile.setAttribute('aria-pressed', 'false');
          if (entry.answer) tile.dataset.answer = entry.answer; else tile.dataset.label = entry.label;
          // The caption is the tile's button; an image or text tile also picks on a click anywhere on it.
          const label = el('button', 'q-tile-label', `<span class="q-mark"></span><span>${escapeHtml(caption)}</span>`);
          label.type = 'button';
          label.onclick = (event) => { event.stopPropagation(); choose(); };
          const preview = el('div', 'q-preview', renderMarkdown(entry.file ? `![](${entry.file})` : entry.markdown));
          if (kind === 'audio') tile.append(label, preview);
          else tile.append(preview, label);
          if (kind === 'image' || kind === 'text') tile.onclick = choose;
          // The magnifier opens the image full size in the viewer (the image's own click, set once it has loaded).
          if (kind === 'image') {
            const zoom = el('button', 'q-zoom', '<svg viewBox="0 0 20 20" class="ico" aria-hidden="true"><circle cx="8.5" cy="8.5" r="5"/><path d="M12.2 12.2 16.5 16.5M8.5 6.5v4M6.5 8.5h4"/></svg>');
            zoom.type = 'button';
            zoom.title = 'Enlarge';
            zoom.setAttribute('aria-label', 'Enlarge');
            zoom.onclick = (event) => {
              event.stopPropagation();
              tile.querySelector('.q-preview img')?.onclick?.();
            };
            tile.append(zoom);
          }
          (kind === 'audio' ? audios : tiles).append(tile);
        }
        if (tiles.children.length) gallery.append(tiles);
        if (audios.children.length) gallery.append(audios);
        tiles.classList.toggle('rows', tiles.children.length > 3);
      }
      block.append(options);
      block.filesStrip = el('div', 'q-files');
      block.filesStrip.hidden = true;
      block.append(block.filesStrip);
      card.append(block);
    });
    card.addEventListener('paste', (event) => pasteIntoQuestion(card, event));
    const actions = el('div', 'q-actions');
    const send = el('button', 'primary small q-send', 'Send answer');
    const skip = el('button', 'ghost small q-skip', 'Skip');
    send.type = skip.type = 'button';
    send.disabled = true;
    actions.append(el('span', 'q-status', 'Waiting for the agent…'), skip, send);
    card.append(actions);
    if (anchor) anchor.after(card); else assistantGroup(session).append(card);
    card.before(...card.galleries);
    regroupAround(card);
    showProjectImages(session, card);
    for (const gallery of card.galleries) showProjectImages(session, gallery);
    session.questions.set(id, card);
    return card;
  }

  function updateQuestionSend(card) {
    const ready = card.questions.every((q, i) => (card.picks[i].size || card.variants[i].size || card.files[i].length) && (!card.picks[i].has('__other__') || card.other[i].trim()));
    card.querySelector('.q-send').disabled = !ready || !card.live;
  }

  // The session waits for the answer: the card's controls come alive.
  function askQuestion(session, event) {
    const card = questionCard(session, event.requestId, event.questions);
    if (!card) return;
    card.live = true;
    card.classList.add('live');
    card.querySelector('.q-status').textContent = card.questions.length > 1 ? `${card.questions.length} questions` : '';
    card.querySelector('.q-status').after(el('span', 'q-paste-hint', `<span>Paste a file or screenshot</span> <kbd>${navigator.userAgent.includes('Mac') ? '⌘V' : 'Ctrl+V'}</kbd>`));
    const close = (status) => {
      card.live = false;
      card.classList.remove('live');
      card.classList.add('closed');
      for (const button of card.querySelectorAll('button, input')) button.disabled = true;
      for (const gallery of card.galleries) gallery.classList.add('done');
      card.querySelector('.q-actions').replaceChildren(el('span', 'q-status', status));
    };
    const answer = (answers) => {
      close(answers ? 'Answered' : 'Skipped');
      window.desk.answerQuestion(session.id, event.requestId, answers);
      setStatus(session, 'running');
    };
    // question_cancelled: the session stopped waiting for this card, so it closes without sending an answer.
    card.withdraw = () => { if (card.live) close('Skipped'); };
    card.querySelector('.q-send').onclick = () => {
      const answers = {};
      card.questions.forEach((q, i) => {
        const chosen = [...[...card.picks[i]].map((label) => (label === '__other__' ? card.other[i].trim() : label)), ...card.variants[i]].join(', ');
        answers[q.question] = card.files[i].length ? `${chosen}${ATTACH_MARK}${card.files[i].map((item) => item.path).join(', ')}` : chosen;
      });
      answer(answers);
    };
    card.querySelector('.q-skip').onclick = () => answer(null);
    updateQuestionSend(card);
    card.querySelector('.q-option')?.focus();
    setStatus(session, 'waiting');
    markUnseen(session);
    scrollToEnd(true);
  }

  // Files pasted into a question go with its answer as their paths after this mark; the agent opens them with Read.
  const ATTACH_MARK = ' — Attached files: ';

  function showQuestionFiles(card, index, removable) {
    const strip = card.querySelectorAll('.q-block')[index]?.filesStrip;
    if (!strip) return;
    const files = card.files[index];
    strip.hidden = !files.length;
    strip.replaceChildren(...files.map((item, n) => attachmentChip(item, removable ? () => {
      files.splice(n, 1);
      showQuestionFiles(card, index, true);
      updateQuestionSend(card);
    } : null)));
  }

  // ⌘V / Ctrl+V on a live card: files copied in Finder attach by their paths, a screenshot is saved to a file
  // first; plain text pasted into "Other" stays text. They go to the question the focus is in (else the first).
  function pasteIntoQuestion(card, event) {
    if (!card.live) return;
    const data = event.clipboardData;
    const images = [...data.items].filter((item) => item.type.startsWith('image/')).map((item) => item.getAsFile()).filter(Boolean);
    const mayHoldFiles = data.types.includes('Files') || data.types.includes('text/uri-list');
    if (!images.length && !mayHoldFiles) return;
    event.preventDefault();
    event.stopPropagation();
    const blocks = [...card.querySelectorAll('.q-block')];
    const index = Math.max(0, blocks.indexOf(event.target.closest?.('.q-block')));
    const add = (items) => {
      if (!card.live || !items.length) return;
      card.files[index].push(...items);
      showQuestionFiles(card, index, true);
      updateQuestionSend(card);
    };
    (async () => {
      const files = mayHoldFiles ? await window.desk.clipboardFiles().catch(() => []) : [];
      if (files.length) return add(files.filter((item) => item.path));
      const saved = await Promise.all(images.map((file) => new Promise((resolve) => {
        const reader = new FileReader();
        reader.onload = async () => {
          const item = { kind: 'image', name: file.name || 'pasted image', mediaType: file.type, data: String(reader.result).split(',')[1] };
          item.path = await window.desk.saveQuestionAttachment(item).catch(() => null);
          if (item.path) item.name = item.path.split(/[\\/]/).pop();
          resolve(item.path ? item : null);
        };
        reader.onerror = () => resolve(null);
        reader.readAsDataURL(file);
      })));
      add(saved.filter(Boolean));
    })();
  }

  // ⌘V with the focus outside any text field (on the chat, after a click on the card's empty part) goes to the
  // active chat's waiting question card.
  document.addEventListener('paste', (event) => {
    const target = event.target;
    if (target.closest?.('input, textarea, [contenteditable="true"], .question-card')) return;
    const card = [...(active()?.questions?.values() || [])].find((item) => item.live);
    if (card) pasteIntoQuestion(card, event);
  });

  // Older chats carried a comment in the last answer; it is cut off when such a chat is shown again.
  const COMMENT_MARK = ' — Comment: ';

  // Which options an answer names, and what was typed in "Other". A label may itself contain ", ", so an
  // exact label wins; a multi-select answer is read left to right taking the longest label at each step.
  function splitAnswer(q, chosen) {
    const labels = q.options.map((o) => o.label);
    if (labels.includes(chosen)) return { labels: [chosen], typed: '' };
    if (!q.multiSelect) return { labels: [], typed: chosen };
    const parts = chosen.split(', ');
    const found = [];
    const typed = [];
    for (let i = 0; i < parts.length;) {
      let size = parts.length - i;
      while (size > 0 && !labels.includes(parts.slice(i, i + size).join(', '))) size -= 1;
      if (size) { found.push(parts.slice(i, i + size).join(', ')); i += size; } else { typed.push(parts[i]); i += 1; }
    }
    return { labels: found, typed: typed.join(', ') };
  }

  // GPT returns a JSON answer map; Claude returns quoted question=answer pairs in prose.
  function questionAnswers(resultText) {
    const text = String(resultText);
    try {
      const answers = JSON.parse(text);
      if (answers && typeof answers === 'object' && !Array.isArray(answers)) {
        return Object.entries(answers).filter(([, answer]) => typeof answer === 'string');
      }
    } catch { /* Claude's text result is parsed below. */ }
    return [...text.matchAll(/"((?:[^"\\]|\\.)*)"="((?:[^"\\]|\\.)*)"/g)].map(([, question, answer]) => {
      const decode = value => { try { return JSON.parse(`"${value}"`); } catch { return value; } };
      return [decode(question), decode(answer)];
    });
  }

  // The tool's result: what was answered (also for a chat loaded from history).
  function finishQuestion(card, resultText, failed) {
    // Claude Code refused the call before asking (e.g. a question with one option): the user was never asked,
    // so the card and its tool row go (false); the model goes on and says what it needs in its answer.
    if (failed && /InputValidationError|never saw it/.test(String(resultText))) {
      for (const gallery of card.galleries) gallery.remove();
      card.remove();
      return false;
    }
    card.live = false;
    card.classList.remove('live');
    card.classList.add('closed');
    card.offered = [];
    card.picked = [];
    for (const button of card.querySelectorAll('button, input')) button.disabled = true;
    for (const gallery of card.galleries) gallery.classList.add('done');
    const pairs = questionAnswers(resultText);
    card.questions.forEach((q, i) => {
      let chosen = pairs.find(([question]) => question === q.question)?.[1];
      if (chosen === undefined) return;
      const attached = chosen.lastIndexOf(ATTACH_MARK);
      if (attached >= 0) {
        card.files[i] = chosen.slice(attached + ATTACH_MARK.length).split(', ').filter(Boolean)
          .map((file) => ({ kind: 'file', path: file, name: file.split(/[\\/]/).pop() }));
        chosen = chosen.slice(0, attached);
        showQuestionFiles(card, i, false);
      }
      const mark = chosen.lastIndexOf(COMMENT_MARK);
      if (mark >= 0) chosen = chosen.slice(0, mark);
      const block = card.querySelectorAll('.q-block')[i];
      // Variants picked from a tile come back as text; they are not something typed in Other.
      const variantAnswers = [...block.gallery?.querySelectorAll('.q-tile[data-answer]') || []].map((tile) => tile.dataset.answer);
      const pickedVariants = variantAnswers.filter((text) => chosen.includes(text));
      for (const text of pickedVariants) chosen = chosen.replace(text, '').replace(/^(, )+|(, )+$/g, '').replace(/, , /g, ', ');
      const { labels, typed } = chosen ? splitAnswer(q, chosen) : { labels: [], typed: '' };
      for (const button of block.querySelectorAll('.q-option')) {
        button.setAttribute('aria-pressed', String(labels.includes(button.dataset.label) || (button.dataset.label === '__other__' && !!typed)));
      }
      for (const tile of block.gallery?.querySelectorAll('.q-tile') || []) tile.setAttribute('aria-pressed', String(labels.includes(tile.dataset.label)));
      for (const option of q.options) {
        const files = previewFiles(option.preview);
        for (const file of files) {
          const chosenFile = files.length > 1 ? pickedVariants.some((text) => text.endsWith(`(${file})`)) : labels.includes(option.label);
          (chosenFile ? card.picked : card.offered).push(file);
        }
      }
      for (const tile of block.gallery?.querySelectorAll('.q-tile[data-answer]') || []) tile.setAttribute('aria-pressed', String(pickedVariants.includes(tile.dataset.answer)));
      const other = block.querySelector('.q-other');
      other.value = typed;
      other.hidden = !typed;
    });
    const answered = pairs.length > 0;
    card.querySelector('.q-actions').replaceChildren(el('span', 'q-status', failed ? 'Not answered' : answered ? 'Answered' : 'No answer'));
    return true;
  }

  // ---------------------------------------------------------------- Next step

  // Skills like the game studio's end with "Next step: /command args" for the user to run. Its command,
  // or null for a placeholder ("[path]", alternatives "a | b") or no command at all.
  function nextStepCommand(text) {
    const matches = [...text.matchAll(/Next step:?\**:?\s*`?(\/[A-Za-z0-9][\w:.-]*[^\n`]*)/gi)];
    if (!matches.length) return null;
    let command = matches.at(-1)[1].split(/,\s*then\b|\s+then\s+|;|\s+[—–-]\s+|\s+\(/i)[0].trim().replace(/[.`*]+$/, '').trim();
    if (/[[\]<>|]/.test(command)) return null;
    return command;
  }

  // 3 steps in a row by default; a project can set its own number, 0 turning it off there and -1 removing the
  // limit ("always allow").
  const DEFAULT_NEXT_STEPS = 3;
  const autoNextStepMax = (cwd) => {
    const map = state.settings?.autoNextStep || {};
    const folder = Object.keys(map).find((f) => cwd === f || cwd?.startsWith(`${f}/`));
    return folder ? map[folder] : DEFAULT_NEXT_STEPS;
  };

  // Under a finished answer: its Next step with a Run button; in a project that allows it, it runs by itself
  // after a short countdown, until `max` steps ran in a row without a message from the user.
  // The model's server refused the chat because it does not fit the context window (Anthropic, OpenAI-compatible
  // servers, llama.cpp, LM Studio, Claude Code's own compaction): offered once per turn, Compress for AI with this
  // chat's AI, or the Custom context dialog when that AI has no window set.
  const CONTEXT_OVERFLOW = [
    /prompt is too long/i, /context[_ ]length[_ ]exceeded/i, /maximum context length/i, /exceeds? the (available )?context (size|window|length)/i,
    /(larger|longer) than the (max(imum)? )?context/i, /context (window|size|length)[^.]{0,40}(exceed|too (long|large|small)|is full)/i,
    /context[^.]{0,12}overflow/i, /(input|prompt|request)[^.]{0,30}(too (long|large)|exceeds?)[^.]{0,30}(context|tokens)/i, /conversation too long/i,
  ];
  const isContextOverflow = (text) => CONTEXT_OVERFLOW.some((pattern) => pattern.test(String(text || '')));
  // The window a refusal names: llama.cpp "the available context size (65536 tokens)", OpenAI "maximum context
  // length is 32768 tokens", Anthropic "… > 200000 maximum".
  const overflowWindow = (text) => Number((/context size \((\d+) tokens\)/i.exec(text) || /maximum context length is (\d+)/i.exec(text)
    || /> (\d+) maximum/i.exec(text) || /context length of (\d+)/i.exec(text) || [])[1]) || undefined;
  function offerCompress(session, text) {
    session.overflowWindow = overflowWindow(String(text || '')) || session.overflowWindow;
    if (session.compressOffered || !session.sdkId) return;
    session.compressOffered = true;
    const bar = el('div', 'next-step', `<span class="next-step-label">${escapeHtml('Context full')}</span><span>${escapeHtml('The chat does not fit this AI\'s context window. Compress it into a new chat that fits.')}</span>`);
    const entry = () => ({ sdkId: session.sdkId, title: session.title, cwd: session.cwd, store: session.store, session });
    const own = el('button', 'primary small', 'For the selected model\'s context');
    own.type = 'button';
    own.onclick = () => compressForChatAi(entry());
    const custom = el('button', 'ghost small', 'Custom context…');
    custom.type = 'button';
    custom.onclick = () => openCompressDialog(entry(), session.provider);
    bar.append(own, custom);
    session.view.append(bar);
  }

  function offerNextStep(session, text, stopped) {
    const command = nextStepCommand(text);
    if (!command) return;
    const name = command.slice(1).split(/\s/)[0];
    const known = !session.slashCommands?.length || session.slashCommands.includes(name);
    const bar = el('div', 'next-step', `<span class="next-step-label">Next step</span><code>${escapeHtml(command)}</code>`);
    const status = el('span', 'next-step-status', '');
    const run = el('button', 'primary small', 'Run');
    run.type = 'button';
    const stop = el('button', 'ghost small', 'Stop');
    stop.type = 'button';
    stop.hidden = true;
    bar.append(status, stop, run);
    session.view.append(bar);
    let timer = null;
    const start = (auto) => {
      clearTimeout(timer);
      run.disabled = true;
      stop.hidden = true;
      run.textContent = 'Sent';
      if (!auto) session.autoSteps = 0;
      else session.autoSteps = (session.autoSteps || 0) + 1;
      const limit = autoNextStepMax(session.cwd);
      status.textContent = auto ? `Ran automatically (${session.autoSteps}${limit > 0 ? ` of ${limit}` : ''} in a row)` : '';
      sendCommand(session, command, auto ? 'Next step, run by Model Loom' : null);
    };
    run.onclick = () => {
      if (!known) {
        $('input').value = command;
        $('input').dispatchEvent(new Event('input'));
        showToast(`/${name} is not a command of this session; check it before sending.`);
        return;
      }
      start(false);
    };
    const max = autoNextStepMax(session.cwd);
    if (!max || stopped || !known || /\?\s*$/.test(text.trim())) return;
    if (max > 0 && (session.autoSteps || 0) >= max) {
      status.textContent = `Auto-run paused after ${max} steps in a row; run it yourself to go on.`;
      return;
    }
    let left = 3;
    status.textContent = `Runs automatically in ${left} s…`;
    stop.hidden = false;
    const tick = () => {
      left -= 1;
      if (left <= 0) return start(true);
      status.textContent = `Runs automatically in ${left} s…`;
      timer = setTimeout(tick, 1000);
    };
    timer = setTimeout(tick, 1000);
    stop.onclick = () => {
      clearTimeout(timer);
      stop.hidden = true;
      status.textContent = 'Auto-run stopped.';
    };
  }

  // Not allowed in this project yet: one click starts it, or starts it and allows it from now on.
  function userSkillCard(session, command, anchor) {
    const box = el('div', 'user-skill-card', `<span>The agent wants to start <code>${escapeHtml(command)}</code>. Its author left it to you.</span>`);
    const run = el('button', 'primary small', 'Run');
    const always = el('button', 'ghost small', 'Always allow here');
    run.type = always.type = 'button';
    const go = (note) => {
      run.disabled = always.disabled = true;
      run.textContent = 'Sent';
      sendCommand(session, command, note);
    };
    run.onclick = () => go(null);
    always.onclick = async () => {
      state.settings.autoUserSkillsOff = await window.desk.setAutoUserSkills(session.cwd, true);
      state.settings.autoNextStep = await window.desk.setAutoNextStep(session.cwd, -1);   // always allow: no step limit either
      always.textContent = 'Allowed here';
      go('Started by Model Loom for the agent (user-only skill, allowed in this project)');
    };
    box.append(always, run);
    anchor.after(box);
    regroupAround(box);
    if (session.id === state.activeId) scrollToEnd();
  }

  // On everywhere unless the project opted out in Settings → Plugins.
  const autoUserSkills = (cwd) => !(state.settings?.autoUserSkillsOff || []).some((folder) => cwd === folder || cwd?.startsWith(`${folder}/`));

  // A message sent for the user to one open chat (a /command): shown as theirs, with a note why it was sent.
  function sendCommand(session, text, note) {
    const midTurn = session.status === 'running' || session.status === 'waiting';
    addUserBubble(session, text, [], midTurn, Date.now());
    if (note) session.view.lastElementChild?.append(el('div', 'note', escapeHtml(note)));
    session.lastActivity = Date.now();
    renderChatList();
    if (!midTurn) {
      startTurn(session);
      setStatus(session, 'running');
      announceRequest(session);
    }
    if (session.id === state.activeId) scrollToEnd(true);
    return window.desk.send(session.id, text, []);
  }

  // ---------------------------------------------------------------- task checklist

  // The agent's own task list (TaskCreate / TaskUpdate, or the older TodoWrite), shown as a checklist above
  // the chat box like the Claude app's. Built from the calls that succeeded, live and from history alike.
  const TASK_TOOLS = new Set(['TaskCreate', 'TaskUpdate', 'TodoWrite']);

  function applyTask(session, call, resultText) {
    const input = call.input || {};
    if (call.name === 'TaskCreate') {
      const id = /Task #(\S+?) created/.exec(resultText)?.[1] || String(session.tasks.size + 1);
      session.tasks.set(id, { id, subject: input.subject || 'Task', activeForm: input.activeForm || '', status: 'pending' });
    } else if (call.name === 'TaskUpdate') {
      const task = session.tasks.get(String(input.taskId));
      if (!task) return;
      if (input.status === 'deleted') session.tasks.delete(task.id);
      else Object.assign(task, input.status ? { status: input.status } : {}, input.subject ? { subject: input.subject } : {}, input.activeForm ? { activeForm: input.activeForm } : {});
    } else if (call.name === 'TodoWrite' && Array.isArray(input.todos)) {
      session.tasks = new Map(input.todos.map((todo, index) => [String(index + 1), {
        id: String(index + 1), subject: todo.content || todo.subject || 'Task', activeForm: todo.activeForm || '', status: todo.status || 'pending',
      }]));
    }
    if (session.id === state.activeId) renderTasks();
  }

  // The saved task files win over what the calls in the history say: a compacted chat has lost those calls.
  async function syncTasks(session, sdkSessionId) {
    if (!sdkSessionId) return;
    const list = await window.desk.listTasks(sdkSessionId, session.store).catch(() => []);
    if (!Array.isArray(list) || !list.length) return;
    session.tasks = new Map(list.map((task) => [task.id, { ...task, subject: task.subject || 'Task', activeForm: task.activeForm || '' }]));
    if (session.id === state.activeId) renderTasks();
  }

  // The background tasks running now, each on a line above the composer until it ends (its end is a line in the chat).
  function setBackground(session, tasks) {
    session.background = tasks;
    for (const id of session.stoppingTasks) if (!tasks.some((task) => task.task_id === id)) session.stoppingTasks.delete(id);
    if (session.id === state.activeId) renderBackground();
  }

  // The row leaves when Claude Code reports the new list; a failed stop gives the button back.
  async function stopBackground(session, taskId) {
    session.stoppingTasks.add(taskId);
    renderBackground();
    const result = await window.desk.stopTask(session.id, taskId).catch((error) => ({ ok: false, error: error.message }));
    if (result.ok) return;
    session.stoppingTasks.delete(taskId);
    renderBackground();
    showToast(result.error, { kind: 'warning' });
  }

  function renderBackground() {
    const box = $('background-tasks');
    const session = active();
    const running = session?.background || [];
    box.replaceChildren(...running.map((task) => {
      const row = el('div', 'background-task', '<span class="spinner small"></span><span class="task-status run">running</span>'
        + `<span class="task-kind">Background task</span><span class="task-summary">${escapeHtml(task.description || '')}</span>`);
      row.title = task.description || '';
      const stopping = session.stoppingTasks.has(task.task_id);
      const stop = el('button', 'ghost small task-stop', stopping ? 'Stopping' : 'Stop');
      stop.type = 'button';
      stop.disabled = stopping;
      stop.onclick = () => stopBackground(session, task.task_id);
      row.append(stop);
      return row;
    }));
    box.hidden = !running.length;
  }

  function renderTasks() {
    const box = $('tasks');
    const session = active();
    const tasks = session ? [...session.tasks.values()] : [];
    if (!tasks.length) {
      box.hidden = true;
      box.replaceChildren();
      return;
    }
    const done = tasks.filter((task) => task.status === 'completed').length;
    const current = tasks.find((task) => task.status === 'in_progress');
    // Open while there is work left; folded once everything is done, unless the user opened it.
    const open = session.tasksOpen ?? done < tasks.length;
    const head = el('button', 'tasks-head', '');
    head.type = 'button';
    head.setAttribute('aria-expanded', String(open));
    head.append(
      el('span', 'tasks-title', done === tasks.length ? `All ${tasks.length} tasks done` : `Tasks · ${done} of ${tasks.length} done`),
      el('span', 'tasks-current', !open && current ? escapeHtml(current.activeForm || current.subject) : ''),
      el('span', 'caret', open ? '▾' : '▸'),
    );
    head.onclick = () => {
      session.tasksOpen = !open;
      renderTasks();
    };
    const list = el('ol', 'tasks-list');
    list.hidden = !open;
    for (const task of tasks) {
      const item = el('li', `task ${task.status}`);
      item.append(el('span', 'task-mark', ''), el('span', 'task-text', escapeHtml(task.status === 'in_progress' ? task.activeForm || task.subject : task.subject)));
      item.title = task.subject;
      list.append(item);
    }
    box.replaceChildren(head, list);
    box.hidden = false;
  }

  function addCompletedBlock(session, block) {
    if (block.type === 'text' && block.text) {
      const { node } = textBlock(session);
      node.innerHTML = renderMarkdown(block.text);
      showProjectImages(session, node);
    } else if (block.type === 'thinking' && block.thinking) {
      const node = thinkingBlock(session);
      node.text = block.thinking;
      node.body.textContent = block.thinking;
      finishThinking(node);
    } else if (block.type === 'tool_use') {
      addToolCard(session, block);
    }
  }

  function addPermissionCard(session, event) {
    const card = el('div', 'permission');
    card.append(
      el('div', 'permission-title', `<span class="permission-icon">!</span> Allow ${event.agent ? `${escapeHtml(event.agent)} to use ` : ''}<b>${escapeHtml(event.toolName)}</b>?`),
      el('pre', 'tool-input', escapeHtml(JSON.stringify(event.input, null, 2).slice(0, 3000))),
    );
    if (event.safetyCheck) card.append(el('div', 'permission-reason', 'Claude Code safety check: it asks even when everything is allowed.'));
    if (event.reason) card.append(el('div', 'permission-reason', escapeHtml(event.reason)));
    const actions = el('div', 'permission-actions');
    const decide = (allow) => {
      window.desk.answerPermission(session.id, event.requestId, allow);
      actions.replaceChildren(el('span', allow ? 'allowed' : 'denied', allow ? 'Allowed' : 'Denied'));
      card.classList.add('answered');
      setStatus(session, 'running');
    };
    const allow = el('button', 'primary small', 'Allow');
    const deny = el('button', 'ghost small', 'Deny');
    allow.type = deny.type = 'button';
    allow.onclick = () => decide(true);
    deny.onclick = () => decide(false);
    actions.append(allow, deny);
    card.append(actions);
    assistantGroup(session).append(card);
    setStatus(session, 'waiting');
  }

  // The SDK retries a failed request by itself; one line that updates in place says it is happening,
  // so an unreachable server does not look like a silent agent.
  function showRetry(session, event) {
    if (!session.retryNotice) {
      session.retryNotice = el('div', 'divider failed');
      session.view.append(session.retryNotice);
    }
    const seconds = Math.round((event.retry_delay_ms || 0) / 1000);
    const why = event.error_status ? `HTTP ${event.error_status}` : (event.error || 'no connection');
    // An image model (Qwen-Image, FLUX…) as the chat's AI answers the chat request with an error, though
    // its server is up: say so instead of pointing at the Base URL.
    // The AI whose server the chat talks to: for a Multi AI chat, its lead.
    const team = (state.settings?.multis || []).find((m) => `multi:${m.id}` === session.provider);
    const leadId = team ? (team.members.find((m) => m.roles.includes('leader')) || team.members.find((m) => m.roles.includes('planning')) || team.members[0])?.provider : session.provider;
    const ai = state.settings?.providers.find((p) => p.id === leadId);
    const model = ai?.model || '';
    if (event.error_status && /image|flux|sdxl|diffusion|dall-e/i.test(model)) {
      session.retryNotice.textContent = `${model} is an image model and cannot run a chat (${why}). Pick a chat model for this chat; images come from + → Skill → Image Generation, or from a Multi AI member with the Image generator role.`;
      return;
    }
    const server = ai ? ` ${ai.name}${ai.baseUrl ? ` (${ai.baseUrl})` : ''}` : ' the model server';
    // A refused key is not a server that is down: name the key and the server's own words.
    if (event.error_status === 401 || event.error_status === 403) {
      const detail = String(event.error || '').replace(/^\d{3}\s*/, '');
      session.retryNotice.textContent = `${server.trim()} refused the API key (HTTP ${event.error_status}${detail ? `: ${detail}` : ''}). Check the key of this AI in Settings → AI.`;
      return;
    }
    // Too many requests: the server is up and asks to wait (OpenRouter's free models allow about 20 a minute and a
    // daily number); every step of an agent is a request.
    if (event.error_status === 429) {
      const free = /:free$/.test(model) ? ' Free models on OpenRouter allow about 20 requests a minute and 50 a day (1000 with $10 of credits).' : '';
      session.retryNotice.textContent = `${server.trim()} is limiting requests (HTTP 429: too many requests). Retry ${event.attempt} of ${event.max_retries} in ${seconds}s.${free} Another AI for this chat: the AI menu below.`;
      return;
    }
    session.retryNotice.textContent = `Can't reach${server} (${why}). Retry ${event.attempt} of ${event.max_retries} in ${seconds}s — is that server running? Another AI for this chat: the AI menu below.`;
  }

  // Between sending (or a tool result) and the first streamed token nothing else moves: a line with
  // a spinner says the request is on its way, or why it is not. Only the text changes on an update: a new
  // spinner element would restart its rotation from 0°, so frequent progress events made it jump.
  function showPending(session, text, failed) {
    if (!session.pending) {
      session.pending = el('div', 'pending', '<span class="spinner"></span><span class="pending-text"></span>');
      session.view.append(session.pending);
    }
    // Only "Thinking…": not shown under a folded steps row that says the same (style.css).
    session.pending.className = `pending${failed ? ' failed' : ''}${text === 'Thinking…' ? ' plain' : ''}`;
    session.pending.querySelector('.pending-text').textContent = text;
    scrollToEnd();
  }

  function clearPending(session) {
    session.pending?.remove();
    session.pending = null;
    session.preparing = false;
  }

  async function announceRequest(session) {
    showPending(session, 'Connecting to the model…');
    const server = await window.desk.checkServer(session.provider);
    if (!session.pending || session.preparing) return;   // the answer already started, or the chat is being compressed
    if (server.ok) showPending(session, 'Thinking…');
    else showPending(session, `Can't reach the model server: ${server.error}. Check the address in Settings → AI.`, true);
  }

  // Scrolls to a place in a chat. Messages never drawn have only a guessed height, and the way there would end beside
  // the place: all are drawn until the scroll ends (their heights are kept after that), the view staying where it was.
  function scrollToPlace(node, options) {
    const view = node.closest('.session-view');
    const box = view?.parentElement;
    if (box) {
      const top = box.getBoundingClientRect().top;
      const seen = [...view.children].find((child) => child.getBoundingClientRect().bottom > top);
      const before = seen?.getBoundingClientRect().top;
      view.classList.add('draw-all');
      if (seen) box.scrollTop += seen.getBoundingClientRect().top - before;
      clearTimeout(view.drawAllTimer);
      const done = () => { clearTimeout(view.drawAllTimer); box.removeEventListener('scrollend', done); view.classList.remove('draw-all'); };
      if (options.behavior === 'smooth') box.addEventListener('scrollend', done);
      view.drawAllTimer = setTimeout(done, options.behavior === 'smooth' ? 3000 : 200);
    }
    node.scrollIntoView(options);
  }

  function messageRow(className) {
    const row = el('div', className);
    messageHeights.observe(row);
    return row;
  }

  function clearRetry(session) {
    session.retryNotice?.remove();
    session.retryNotice = null;
  }

  // Re-rendering Markdown on every token is wasteful; once per frame is enough.
  const pendingRender = new Set();
  function scheduleRender(block) {
    pendingRender.add(block);
    if (pendingRender.size > 1) return;
    requestAnimationFrame(() => {
      for (const item of pendingRender) {
        const wasEmpty = isEmptyText(item.node);
        item.node.innerHTML = renderMarkdown(item.text);
        if (wasEmpty) regroupAround(item.node);   // the first words end the run of steps before them
        showProjectImages(item.session, item.node);
      }
      pendingRender.clear();
      scrollToEnd();
    });
  }

  // A scrolling box follows its end while the user stays at the bottom. The user's own move up (wheel, trackpad,
  // keys, touch, the scroll bar) stops it at once: smooth scrolling moves only a few pixels in its first frames, still
  // "near the end" by position alone, and streamed thinking pulled the chat back down while the user tried to read
  // above. Scrolling back to the bottom (or sending a message) resumes it.
  function followScroll(box, near = 40) {
    let follow = true;
    let movedUpAt = 0;
    const up = (stamp = true) => { follow = false; if (stamp) movedUpAt = performance.now(); };
    box.addEventListener('wheel', (event) => { if (event.deltaY < 0) up(); }, { passive: true });
    box.addEventListener('touchmove', () => up(), { passive: true });
    box.addEventListener('keydown', (event) => { if (['ArrowUp', 'PageUp', 'Home'].includes(event.key)) up(); });
    // A press on the scroll bar (outside the client area): a drag that ends at the bottom follows again.
    box.addEventListener('pointerdown', (event) => { if (event.offsetX > box.clientWidth) up(false); });
    box.addEventListener('scroll', () => {
      const gap = box.scrollHeight - box.scrollTop - box.clientHeight;
      if (gap >= near) follow = false;
      else if (performance.now() - movedUpAt > 250) follow = true;
    }, { passive: true });
    return { get follows() { return follow; }, set follows(value) { follow = value; } };
  }

  const chatFollow = followScroll($('messages'));
  // The height each message had when it was last drawn, for while it is off screen (style.css content-visibility). The
  // browser's own memory of it is lost when the chat leaves the page or is laid out again (relayoutChat). Messages
  // drawn for the first time change the chat's height, so the end is followed here too.
  const messageHeights = new ResizeObserver((entries) => {
    let drawn = false;
    for (const { target, contentRect } of entries) {
      if (!contentRect.height || !target.firstElementChild?.checkVisibility({ contentVisibilityAuto: true })) continue;
      if (!target.style.containIntrinsicHeight) drawn = true;
      target.style.containIntrinsicHeight = `auto ${contentRect.height}px`;
    }
    if (drawn) scrollToEnd();            // not when a step is opened by hand
  });
  function scrollToEnd(force) {
    const messages = $('messages');
    if (force) chatFollow.follows = true;
    if (chatFollow.follows) messages.scrollTop = messages.scrollHeight;
  }

  // Chromium sometimes keeps an old height for the chat in the compositor, which does trackpad and wheel
  // scrolling: the page is 3500 px tall, but scrolling stops at 300 px (the height it once had) and the
  // scrollbar thumb grows huge, until a restart. Seen in a live chat; one layout pass of the view clears it.
  // So a wheel that leaves the chat where it was while there is more to scroll in that direction redoes the
  // layout and scrolls on; so do the end of a turn and switching chats (relayoutChat).
  function relayoutChat() {
    const messages = $('messages');
    const view = messages.firstElementChild;
    if (!view) return;
    const top = messages.scrollTop;
    view.style.display = 'none';
    void view.offsetHeight;
    view.style.display = '';
    void view.offsetHeight;
    messages.scrollTop = top;
  }
  let lastRelayout = 0;
  $('messages').addEventListener('wheel', (event) => {
    const messages = $('messages');
    const before = messages.scrollTop;
    const dy = event.deltaY;
    // Scrolling inside a box of its own (a long Thinking or tool output) leaves the chat still on purpose.
    for (let node = event.target; node && node !== messages; node = node.parentElement) {
      if (node.scrollHeight > node.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(node).overflowY)) return;
    }
    setTimeout(() => {
      if (messages.scrollTop !== before || !dy) return;
      const room = dy > 0 ? messages.scrollHeight - messages.clientHeight - before : before;
      if (room < 2 || Date.now() - lastRelayout < 1000) return;
      lastRelayout = Date.now();
      relayoutChat();
      messages.scrollBy({ top: dy });
    }, 80);
  }, { passive: true });

  // Run: a slash command the agent suggested (often a skill only the user may start) is sent as the user's
  // message. One this session does not know goes into the chat box instead, to be checked first.
  $('messages').addEventListener('click', async (event) => {
    const button = event.target.closest('.run');
    if (!button) return;
    const command = button.closest('.code').querySelector('code').textContent.trim();
    const name = /^\/([^\s]+)/.exec(command)?.[1];
    const session = active();
    const input = $('input');
    const known = session?.slashCommands?.length ? session.slashCommands.includes(name) : true;
    if (!known || !session) {
      input.value = command;
      input.dispatchEvent(new Event('input'));
      input.focus();
      if (!known) showToast(`/${name} is not a command of this session; check it before sending.`);
      return;
    }
    const draft = input.value;
    input.value = command;
    await send();
    if (draft.trim()) {
      input.value = draft;
      input.dispatchEvent(new Event('input'));
    }
    button.textContent = 'Sent';
    button.disabled = true;
  });

  $('messages').addEventListener('click', (event) => {
    const button = event.target.closest('.copy');
    if (!button) return;
    navigator.clipboard.writeText(button.closest('.code').querySelector('code').textContent);
    button.textContent = 'Copied';
    setTimeout(() => { button.textContent = 'Copy'; }, 1200);
  });

  // Shell blocks: Run runs the command in the chat's folder and folds its output under the block (open it to read);
  // >_ types it into the panel's terminal and runs it there. "$ " prompts of a console block are not part of it.
  const shellCommand = (block) => {
    const lines = block.querySelector('code').textContent.split('\n');
    const prompted = lines.filter((l) => l.trim()).every((l) => /^\s*\$ /.test(l)) ? lines.map((l) => l.replace(/^\s*\$ /, '')) : lines;
    return prompted.join('\n').trim();
  };
  const shellFolder = () => active()?.cwd || state.draft.folder || '';
  $('messages').addEventListener('click', async (event) => {
    const terminal = event.target.closest('.to-terminal');
    if (terminal) return window.agentDesk.typeInTerminal?.(shellCommand(terminal.closest('.code')));
    const button = event.target.closest('.run-shell');
    if (!button) return;
    const block = button.closest('.code');
    if (button.dataset.run) return window.desk.shell.stop(button.dataset.run);
    const command = shellCommand(block);
    const id = crypto.randomUUID();
    let box = block.nextElementSibling?.classList.contains('shell-out') ? block.nextElementSibling : null;
    if (!box) {
      box = document.createElement('details');
      box.className = 'shell-out';
      block.after(box);
    }
    const first = command.split('\n')[0];
    box.innerHTML = `<summary><span class="shell-state running">Running</span><span class="shell-cmd"></span></summary><pre></pre>`;
    box.querySelector('.shell-cmd').textContent = first.length > 80 ? `${first.slice(0, 80)}…` : first;
    button.dataset.run = id;
    button.textContent = '■ Stop';
    const result = await window.desk.shell.run(id, shellFolder(), command).catch((error) => ({ code: null, output: error.message }));
    delete button.dataset.run;
    button.textContent = '▶ Run';
    const output = result.output.replace(/\s+$/, '');
    const ok = result.code === 0;
    const label = box.querySelector('.shell-state');
    label.className = `shell-state ${ok ? 'ok' : 'failed'}`;
    label.textContent = ok ? 'Ran' : result.signal ? 'Stopped' : `Exit ${result.code ?? '?'}`;
    box.querySelector('summary').append(Object.assign(document.createElement('span'), {
      className: 'shell-lines', textContent: output ? `${output.split('\n').length} line${output.includes('\n') ? 's' : ''}` : '(no output)',
    }));
    box.querySelector('pre').textContent = output || '(no output)';
  });

  // ---------------------------------------------------------------- context window

  async function refreshContext(session) {
    const usage = await window.desk.contextUsage(session.id);
    if (!usage) return;
    const { members, ...context } = usage;
    session.context = Number.isFinite(context.totalTokens) ? context : null;
    session.contextMembers = members || [];
    knownWindows.delete(session.provider);
    if (session.id === state.activeId) renderContext();
    announce('desk:activity', session);
  }

  // The window the chat's AI last reported (saved by main.js), shown until the chat's own first answer.
  const knownWindows = new Map();
  function knownWindow() {
    const provider = active()?.provider || state.draft.provider || state.settings?.activeProvider || '';
    if (!knownWindows.has(provider)) {
      knownWindows.set(provider, null);
      window.desk.knownContext(provider).then((known) => {
        knownWindows.set(provider, known);
        renderContext();
      }).catch(() => {});
    }
    return knownWindows.get(provider);
  }

  const shortTokens = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1).replace(/\.0$/, '')}M` : n >= 10000 ? `${Math.round(n / 1000)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
  const exactTokens = (n) => n.toLocaleString('en-US').replace(/,/g, ' ');
  const CATEGORY_COLORS = ['#d97757', '#6a9bcc', '#9b87d0', '#7fb37a', '#e0b45c', '#c46686', '#5fb0a6'];

  // ---------------------------------------------------------------- usage limits

  // Limits as windows ({ id, name, kind, label, percent, resetsAt, detail }): Model Loom's own count for the AIs with a
  // usage limit (Settings → AI → Limits), and what a provider reports for an AI's key (OpenRouter), from main.js. A chat
  // whose AI, or a Multi AI member, has any shows them at the ring instead of the context, as Claude shows its plan.
  state.usage = [];
  state.reported = [];
  const usageSources = [];          // more windows: functions that return them (e.g. a signed-in plan)
  let codexResetBusy = false;
  function codexResetControls(report) {
    if (report?.source !== 'codex') return null;
    const row = el('div', 'usage-resets');
    const info = el('div', 'usage-resets-info');
    const summary = report.resetCredits;
    info.append(el('div', 'usage-resets-label', escapeHtml(window.i18n.t('Usage Limit Resets'))));
    info.append(el('div', 'usage-other', escapeHtml(summary ? `${window.i18n.t('Available')}: ${summary.availableCount}` : window.i18n.t('Usage limit resets are currently unavailable.'))));
    const expiry = Math.min(...(summary?.credits || []).map(c => c.expiresAt).filter(t => t > Date.now()));
    if (Number.isFinite(expiry)) info.append(el('div', 'usage-other', escapeHtml(`${window.i18n.t('Next expiry')}: ${new Date(expiry).toLocaleString(document.documentElement.lang || [], { dateStyle: 'medium', timeStyle: 'short' })}`)));
    const button = el('button', 'ghost small usage-reset-button', escapeHtml(window.i18n.t(codexResetBusy ? 'Applying…' : report.resetPending ? 'Check reset' : 'Use 1 reset')));
    button.type = 'button';
    button.disabled = codexResetBusy || (!report.resetPending && !(summary?.availableCount > 0));
    button.onclick = async () => {
      if (codexResetBusy) return;
      codexResetBusy = true;
      renderUsageTab();
      if (!$('context-card').hidden) renderContextCard();
      try {
        const result = await window.desk.usage.codexReset();
        if (result.cancelled) return;
        const messages = { reset: 'Usage limits reset.', alreadyRedeemed: 'This reset was already applied.', nothingToReset: 'No usage limit is eligible for a reset.', noCredit: 'No usage limit resets are available.' };
        showToast(window.i18n.t(result.error || messages[result.outcome] || 'Could not apply the usage limit reset. Please try again.'));
      } catch { showToast(window.i18n.t('Could not confirm the reset. Try again to check the same request.')); }
      finally { codexResetBusy = false; await refreshUsage(); }
    };
    row.append(info, button);
    return row;
  }
  async function refreshUsage() {
    [state.usage, state.reported] = await Promise.all([
      window.desk.usage?.status?.().catch(() => []) || [],
      window.desk.usage?.reported?.().catch(() => []) || [],
    ]);
    state.usage ||= [];
    state.reported ||= [];
    renderContext();
    if (!$('context-card').hidden) renderContextCard();
    if ($('settings-dialog').open && document.querySelector('.tab[data-tab="usage"].active')) renderUsageTab();
  }
  window.desk.usage?.onChanged?.(refreshUsage);
  // Keep reset times and subscription quotas current even while the chat is idle.
  setInterval(() => {
    if (!document.hidden && state.settings?.providers.some(p => p.format === 'codex')) refreshUsage();
  }, 60_000);
  const chatAis = () => {
    const provider = active()?.provider || state.draft.provider || state.settings?.activeProvider || '';
    if (!provider.startsWith(MULTI)) return [provider];
    return (state.settings.multis || []).find((m) => MULTI + m.id === provider)?.members.map((m) => m.provider) || [];
  };
  const usagePercent = (u) => Math.min(100, Math.round((u.used / u.limit) * 100));
  function limitWindows() {
    const own = state.usage.flatMap((u) => [
      ...(u.limit ? [{
        id: u.id, name: u.name, kind: 'own', group: `${u.name} · Model Loom`, label: periodText(u), percent: usagePercent(u), resetsAt: u.resetsAt,
        detail: `${u.used.toLocaleString()} / ${u.limit.toLocaleString()} tokens`,
      }] : []),
      ...(u.requests ? [{
        id: u.id, name: u.name, kind: 'requests', group: `${u.name} · Model Loom`, label: `${u.requests.limit} requests per day`,
        percent: Math.min(100, Math.round((u.requests.used / u.requests.limit) * 100)), resetsAt: u.requests.resetsAt,
        detail: `${u.requests.used} / ${u.requests.limit}`,
      }] : []),
    ]);
    const reported = state.reported.flatMap((r) => (r.windows || []).map((w) => ({ id: r.id, name: r.name, kind: r.source, group: r.title || `${r.name} · ${r.source}`, ...w })));
    return [...own, ...reported, ...usageSources.flatMap((source) => source())];
  }
  const chatUsage = () => {
    const ids = new Set(chatAis());
    const shared = new Set();
    return limitWindows().filter(w => {
      if (!ids.has(w.id) || (w.sharedWindow && shared.has(w.sharedWindow))) return false;
      if (w.sharedWindow) shared.add(w.sharedWindow);
      return true;
    });
  };
  // This chat's AI has limits, but their numbers could not be read yet: that is shown, not the context.
  const pendingLimits = () => state.reported.filter((r) => r.pending && chatAis().includes(r.id));
  // The windows behind the ring: all of them (the fullest wins), or with "Show the hourly limit on the chat badge" (Settings → Usage) only the
  // shortest of each source's timed windows, e.g. the 5-hour one instead of the weekly. Untimed windows always count,
  // and so does a used-up longer window, which blocks the AI whatever the short one says.
  const ringWindows = () => {
    const windows = chatUsage();
    if (state.settings?.hourlyLimits === false) return windows;
    const source = (w) => `${w.id}|${w.group || w.name}`;
    const shortest = new Map();
    for (const w of windows) if (w.minutes > 0) shortest.set(source(w), Math.min(shortest.get(source(w)) ?? Infinity, w.minutes));
    return windows.filter((w) => !(w.minutes > 0) || w.minutes === shortest.get(source(w)) || w.percent >= 100);
  };
  // "Resets in 3 hr 33 min", "Resets Sat 17:00", nothing used yet (Model Loom's own count), or never (a provider's).
  function resetsText(u) {
    if (!u.resetsAt) return u.kind === 'own' ? window.i18n.t('Starts with the first request') : '';
    const ms = u.resetsAt - Date.now();
    if (ms < 86_400_000) {
      const minutes = Math.max(1, Math.ceil(ms / 60_000));
      const h = Math.floor(minutes / 60);
      const m = minutes % 60;
      return window.i18n.t(h ? `Resets in ${h} hr ${m} min` : `Resets in ${m} min`);
    }
    // Within a week the weekday and time ("Sat 17:00"), else the date.
    const soon = u.resetsAt - Date.now() < 6 * 86_400_000;
    const when = new Date(u.resetsAt).toLocaleString(document.documentElement.lang || [], soon ? { weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' } : { day: 'numeric', month: 'short' });
    return window.i18n.t(`Resets ${when}`);
  }
  const periodText = (u) => window.i18n.t(`${shortTokens(u.limit)} per ${u.usagePer} ${u.usagePer === 1 ? u.usageUnit.replace(/s$/, '') : u.usageUnit}`);
  // A window as a row: with the AI's name in the ring's card (and the window's label when it is a provider's), with
  // the label alone under the AI's name in Settings → Usage.
  function usageRow(w, withName = true) {
    const row = el('div', 'usage-row');
    const percent = w.percent;
    const label = !withName ? window.i18n.t(w.label) : w.kind === 'own' ? w.name : `${w.name} · ${window.i18n.t(w.label)}`;
    row.innerHTML = `<div class="usage-line"><span class="usage-name">${escapeHtml(label)}</span><span class="usage-reset">${escapeHtml(resetsText(w))}</span><b>${percent}%</b></div>`;
    const bar = el('div', `usage-bar${percent >= 90 ? ' high' : percent >= 70 ? ' mid' : ''}`);
    const fill = el('span');
    fill.style.width = `${percent}%`;
    bar.append(fill);
    row.append(bar);
    row.title = [w.detail, window.i18n.t(w.label)].filter(Boolean).join(' · ');
    return row;
  }

  // GPT-6.3 Astra 828k (src/long-context.js): the window Codex is asked for, the input size where the API bills the whole
  // request at about twice the input price, and the point (85% of it) where the chat warns.
  const LONG_WINDOW = 872000;
  const PRICE_ABOVE = 272000;
  const PRICE_WARN = Math.round(PRICE_ABOVE * 0.85);
  const kTokens = (n) => `${Math.round(n / 1000)}k`;

  // The (?) after a GPT-6.3 Astra model in Add models: what its window is and when it costs more. A click opens the
  // note without ticking the model; it stays open while the pointer is over it.
  function windowHelp(model) {
    const help = el('span', 'model-help');
    help.tabIndex = 0;
    help.setAttribute('role', 'button');
    help.setAttribute('aria-label', window.i18n.t('About this model\'s context window'));
    const text = model.long
      ? window.i18n.t('Extended context window of {window} tokens. Longer requests can use more of your ChatGPT plan allowance. Model Loom shows a reminder at about {warn} tokens.')
      : window.i18n.t('Standard context window of {window} tokens. Model Loom compresses the chat before the window fills up.');
    const note = el('span', 'model-help-note', escapeHtml(text.replaceAll('{window}', kTokens(model.window)).replaceAll('{warn}', kTokens(PRICE_WARN))));
    help.append(el('span', 'model-help-mark', '?'), note);
    // Fixed under the mark, kept inside the window: the model list scrolls and would clip it.
    const place = () => {
      const mark = help.getBoundingClientRect();
      const width = Math.min(280, window.innerWidth - 16);
      note.style.width = `${width}px`;
      note.style.left = `${Math.max(8, Math.min(mark.left + mark.width / 2 - width / 2, window.innerWidth - width - 8))}px`;
      note.style.top = `${mark.bottom + 6}px`;
    };
    help.onmouseenter = place;
    help.onfocus = place;
    const toggle = (event) => { event.preventDefault(); event.stopPropagation(); place(); help.classList.toggle('open'); };
    help.onclick = toggle;
    help.onkeydown = (event) => { if (event.key === 'Enter' || event.key === ' ') toggle(event); if (event.key === 'Escape') help.classList.remove('open'); };
    help.onmouseleave = () => help.classList.remove('open');
    return help;
  }

  // A GPT-6.3 Astra 828k chat nearing the price step: a red line above the composer until the user acknowledges it
  // (per chat, kept across restarts).
  const priceAckKey = (id) => `longContextAck:${id}`;
  function renderPriceWarning() {
    const box = $('price-warning');
    const session = active();
    const ai = session && state.settings?.providers.find((p) => p.id === session.provider);
    const tokens = session?.context?.totalTokens || 0;
    const show = !!ai && ai.contextWindow === LONG_WINDOW && (tokens >= PRICE_WARN || session.demoPriceWarning) && !localStorage.getItem(priceAckKey(session.id));
    box.hidden = !show;
    if (!show) return box.replaceChildren();
    const used = session.demoPriceWarning ? PRICE_WARN : tokens;
    const message = window.i18n.t('Context: {used} tokens. Longer requests may use up your ChatGPT plan allowance faster.')
      .replaceAll('{used}', kTokens(used));
    const row = el('div', 'price-warning-row', `<span class="price-warning-dot"></span><span class="task-kind">${escapeHtml(window.i18n.t('Extended context'))}</span><span class="task-summary">${escapeHtml(message)}</span>`);
    const ok = el('button', 'ghost small price-warning-ok', escapeHtml(window.i18n.t('Got it')));
    ok.type = 'button';
    ok.onclick = () => { localStorage.setItem(priceAckKey(session.id), '1'); session.demoPriceWarning = false; renderPriceWarning(); };
    row.append(ok);
    box.replaceChildren(row);
  }

  function renderContext() {
    renderPriceWarning();
    const usage = active()?.context;
    const ring = $('context-ring');
    const circumference = 2 * Math.PI * 8;
    ring.style.strokeDasharray = `${circumference}`;
    const limited = ringWindows();
    if (limited.length) {
      const percent = Math.max(...limited.map((w) => w.percent));
      ring.style.strokeDashoffset = `${circumference * (1 - percent / 100)}`;
      $('context-label').textContent = `${percent}%`;
      $('context').className = `context usage${percent >= 90 ? ' high' : percent >= 70 ? ' mid' : ''}`;
      return;
    }
    if (pendingLimits().length) {
      ring.style.strokeDashoffset = `${circumference}`;
      $('context-label').textContent = '–';
      $('context').className = 'context usage';
      return;
    }
    if (!usage) {
      ring.style.strokeDashoffset = `${circumference}`;
      const known = knownWindow();
      $('context-label').textContent = known ? shortTokens(known.tokens) : '';
      $('context').className = 'context';
      return;
    }
    const percent = Math.min(100, Math.round(usage.percentage));
    ring.style.strokeDashoffset = `${circumference * (1 - percent / 100)}`;
    $('context-label').textContent = `${percent}%`;
    // Warn against the point where the conversation gets compacted, not the raw window.
    const limit = usage.isAutoCompactEnabled && usage.autoCompactThreshold > 0 ? usage.autoCompactThreshold : usage.maxTokens;
    const ofLimit = usage.totalTokens / limit;
    $('context').className = `context${ofLimit >= 0.9 ? ' high' : ofLimit >= 0.7 ? ' mid' : ''}`;
  }

  // Hover card: used, limit (auto-compact point) and the whole window, a bar of what fills it, and the
  // categories behind the bar.
  function renderContextCard(card = $('context-card'), usage = active()?.context) {
    // The usage limits of this chat's AIs, with See all → Settings → Usage; the context only when there are none.
    // As Claude shows its plan: one block per source (a plan, a provider's key, Model Loom's own count for an AI),
    // its title with See all → on the first, then each window: label, reset, %, bar, and the source's notes.
    const limited = card.id === 'context-card' ? chatUsage() : [];
    const head = [];
    const groups = new Map();
    for (const w of limited) (groups.get(w.group || w.name) || groups.set(w.group || w.name, []).get(w.group || w.name)).push(w);
    [...groups].forEach(([title, windows], i) => {
      const top = el('div', 'usage-head', `<span>${escapeHtml(window.i18n.t(title))}</span>`);
      if (i === 0) {
        const all = el('button', 'usage-all', `${escapeHtml(window.i18n.t('See all'))} →`);
        all.type = 'button';
        all.onclick = () => openUsageSettings();
        top.append(all);
      }
      head.push(top, ...windows.map((w) => usageRow(w, false)));
      const report = state.reported.find((r) => r.id === windows[0].id && r.source === windows[0].kind);
      const notes = report?.notes || [];
      if (notes.length) head.push(el('div', 'usage-note', escapeHtml(notes.map((n) => window.i18n.t(n)).join(' · '))));
      const resets = codexResetControls(report);
      if (resets) head.push(resets);
    });
    if (!head.length && card.id === 'context-card') {
      const pending = pendingLimits()[0];
      if (pending) {
        head.push(el('div', 'usage-head', `<span>${escapeHtml(window.i18n.t(pending.title))}</span>`),
          el('div', 'usage-note', escapeHtml(pending.notes.map((n) => window.i18n.t(n)).join(' · '))));
      }
    }
    // An AI with limits shows only its limits, at the ring and here; the context is for the chats without them.
    if (head.length) {
      card.replaceChildren(...head);
      return;
    }
    const known = !usage && card.id === 'context-card' ? knownWindow() : null;
    if (known) {
      card.replaceChildren(el('div', 'context-figures', `<div><small>Total window</small><b>${shortTokens(known.tokens)}</b><span>${exactTokens(known.tokens)}</span></div>`),
        el('div', 'context-foot', escapeHtml(window.i18n.t('Saved from the last use of this model; measured again with the first answer.'))));
      return;
    }
    if (!usage) {
      card.replaceChildren(...head, el('div', 'context-empty', escapeHtml(window.i18n.t('Context usage appears after the first answer.'))));
      return;
    }
    const total = usage.rawMaxTokens || usage.maxTokens;
    const compacts = usage.isAutoCompactEnabled && usage.autoCompactThreshold > 0;
    const limit = compacts ? usage.autoCompactThreshold : usage.maxTokens;
    const used = usage.totalTokens;
    const categories = (usage.categories || []).filter((c) => c.kind === 'used' && c.tokens > 0).sort((a, b) => b.tokens - a.tokens);
    const color = (i) => CATEGORY_COLORS[i % CATEGORY_COLORS.length];
    // Widths and colours are set through element.style: the page's CSP refuses inline style attributes.
    const styled = (node, styles) => Object.assign(node.style, styles) && node;

    const figures = el('div', 'context-figures', `
      <div><small>Used</small><b>${shortTokens(used)}</b><span>${Math.round((used / total) * 100)}%</span></div>
      <div><small>Limit</small><b>${shortTokens(limit)}</b><span>${shortTokens(Math.max(0, limit - used))} left</span></div>
      <div><small>Total window</small><b>${shortTokens(total)}</b><span>${exactTokens(total)}</span></div>`);
    const bar = el('div', 'context-bar');
    categories.forEach((c, i) => bar.append(styled(el('span'), { width: `${(c.tokens / total) * 100}%`, background: color(i) })));
    const marker = styled(el('em'), { left: `${(limit / total) * 100}%` });
    marker.title = compacts ? 'Auto-compact point' : 'Limit';
    bar.append(marker);
    const rows = el('ul', 'context-rows');
    categories.forEach((c, i) => {
      const row = el('li', '', `<span>${escapeHtml(c.name)}</span><b>${shortTokens(c.tokens)}</b>`);
      row.prepend(styled(el('i'), { background: color(i) }));
      rows.append(row);
    });
    const foot = el('div', 'context-foot', `${exactTokens(used)} of ${exactTokens(total)} tokens${compacts ? ` · compacts at ${exactTokens(limit)}` : ''}`);
    if (usage.contextSource === 'sdk') foot.append(el('div', '', escapeHtml(window.i18n.t('SDK estimate; the server did not report its context window.'))));
    if (usage.contextSource === 'model') foot.append(el('div', '', escapeHtml(window.i18n.t('Model catalog window; the active server window is unavailable.'))));
    // The SDK compacts at window − reply limit − a fixed 13k reserve. When instructions and tools alone come near that
    // point, every turn compacts again (autocompact thrashing): only a bigger server window helps.
    const fixed = used - (categories.find((c) => c.name === 'Messages')?.tokens || 0);
    if (compacts && fixed + 2000 >= limit) foot.append(el('div', 'context-warning', escapeHtml(window.i18n.t('Instructions and tools alone almost reach the compaction point, so the chat will compact on every turn. Increase the context window on the model server.'))));
    if (usage.isAutoCompactEnabled && usage.autoCompactThreshold <= 0) foot.append(el('div', '', escapeHtml(window.i18n.t('The SDK compaction reserve exceeds this window. Reduce the loaded skills and tools or increase the server context.'))));
    card.replaceChildren(...head, figures, bar, rows, foot);
  }

  // The card stays open while the pointer is on the ring or on the card (its See all can be clicked).
  let cardTimer = null;
  const keepCard = () => clearTimeout(cardTimer);
  const leaveCard = () => {
    clearTimeout(cardTimer);
    cardTimer = setTimeout(() => { $('context-card').hidden = true; }, 250);
  };
  $('context').addEventListener('mouseenter', () => {
    keepCard();
    renderContextCard();
    $('context-card').hidden = false;
  });
  $('context').addEventListener('mouseleave', leaveCard);
  $('context-card').addEventListener('mouseenter', keepCard);
  $('context-card').addEventListener('mouseleave', leaveCard);

  // Settings → Usage: every AI with limits, its usage limit as bars with the reset, and its other limits.
  // aiId (from the tray's Usage submenu): scrolls to that AI's card and marks it for a moment.
  function openUsageSettings(aiId) {
    $('context-card').hidden = true;
    if (!$('settings-dialog').open) $('open-settings').click();   // reopening would reset unsaved fields
    showTab('usage');
    const card = aiId && [...$('usage-list').querySelectorAll('.usage-card')].find((c) => c.dataset.ai === aiId);
    if (!card) return;
    card.scrollIntoView({ block: 'center' });
    card.classList.add('usage-card-focus');
    setTimeout(() => card.classList.remove('usage-card-focus'), 1600);
  }
  const usageSections = [];         // cards above the AIs (e.g. a signed-in plan's limits)
  $('hourly-limits').onchange = async (event) => {
    state.settings.hourlyLimits = await window.desk.setHourlyLimits(event.target.checked);
    renderContext();
  };
  function renderUsageTab() {
    $('hourly-limits').checked = state.settings.hourlyLimits !== false;
    const list = $('usage-list');
    const windows = limitWindows();
    const sections = usageSections.flatMap((section) => section());
    const limited = state.settings.providers.filter((p) => p.limits || windows.some((w) => w.id === p.id) || state.reported.some(r => r.id === p.id && r.notes?.length));
    if (!limited.length && !sections.length) {
      list.replaceChildren(el('p', 'hint', escapeHtml(window.i18n.t('No AI has limits yet. Set them in Settings → AI → Limits.'))));
      return;
    }
    list.replaceChildren(...sections, ...limited.map((p) => {
      const card = el('div', 'usage-card');
      card.dataset.ai = p.id;
      card.append(el('div', 'usage-card-name', escapeHtml(p.name)));
      for (const w of windows.filter((x) => x.id === p.id)) card.append(usageRow(w, false));
      const report = state.reported.find((r) => r.id === p.id);
      const resets = codexResetControls(report);
      if (resets) card.append(resets);
      if (!p.limits) {
        if (report?.notes?.length) card.append(el('div', 'usage-other', escapeHtml(report.notes.map((n) => window.i18n.t(n)).join(' · '))));
        return card;
      }
      if (report?.notes?.length) card.append(el('div', 'usage-other', escapeHtml(report.notes.map((n) => window.i18n.t(n)).join(' · '))));
      const other = [
        p.limits.maxOutput && `${window.i18n.t('Reply, tokens')}: ${shortTokens(p.limits.maxOutput)}`,
        p.limits.contextWindow && `${window.i18n.t('Context, tokens')}: ${shortTokens(p.limits.contextWindow)}`,
        p.limits.chatBudget && `${window.i18n.t('Chat budget, tokens')}: ${shortTokens(p.limits.chatBudget)}`,
        p.limits.maxThinking && `${window.i18n.t('Thinking, tokens')}: ${shortTokens(p.limits.maxThinking)}`,
        p.limits.requestsPerMinute && `${window.i18n.t('Requests per minute')}: ${p.limits.requestsPerMinute}`,
      ].filter(Boolean);
      if (other.length) card.append(el('div', 'usage-other', escapeHtml(other.join(' · '))));
      return card;
    }));
  }

  // ---------------------------------------------------------------- SDK events

  function handleEvent(session, event) {
    switch (event.type) {
      case 'system':
        if (event.subtype === 'init' || event.subtype === 'chat_replaced') {
          if (event.subtype === 'init') {
            session.model = event.model;
            session.slashCommands = event.slash_commands || [];
            session.connectors = event.mcp_servers || [];
          }
          if (session.sdkId !== event.session_id) {
            const before = `chat:${session.sdkId || session.id}`;
            const after = `chat:${event.session_id}`;
            if (drafts[before]) {
              const text = drafts[before];
              setDraft(before, '');
              setDraft(after, text);
            }
            if (attachmentDrafts.has(before)) {
              attachmentDrafts.set(after, attachmentDrafts.get(before));
              attachmentDrafts.delete(before);
            }
            if (shownDraftKey === before) shownDraftKey = after;
          }
          session.sdkId = event.session_id;
          if (event.conversationId) session.conversationId = event.conversationId;
          if ('store' in event) session.store = event.store ?? undefined;
          announce('desk:activity', session);
          if (session.status === 'starting') setStatus(session, 'running');
          updateHeader();
          refreshContext(session);
        } else if (event.subtype === 'background_tasks_changed') {
          // The whole list of live tasks each time; ambient ones (watchers) are not work.
          setBackground(session, (event.tasks || []).filter((task) => !task.ambient));
        } else if (event.subtype === 'task_started') {
          // A long command the AI waits for is reported as a task too: it is not a background one.
          if (event.is_backgrounded === false) session.foreground.add(event.task_id);
          else session.foreground.delete(event.task_id);
        } else if (event.subtype === 'task_updated') {
          if (event.patch?.is_backgrounded) session.foreground.delete(event.task_id);
        } else if (event.subtype === 'task_notification' && session.foreground.delete(event.task_id)) {
          // The end of a foreground command: its tool step already shows it.
        } else if (event.subtype === 'task_notification' && !event.skip_transcript) {
          // A background task ended: its line shows now, as in the chat file (a <task-notification> message) after a reopen.
          const note = { id: event.task_id, status: event.status, summary: event.summary, output: event.output_file };
          addTaskNotices(session, { notes: [note], rest: '' });
          keepNotice(session, { kind: 'task', note });
          if (session.id === state.activeId) scrollToEnd();
        } else if (event.subtype === 'compact_boundary') {
          // Claude Code compacted the chat inside the turn: the context bar shows the smaller size at once.
          refreshContext(session);
        } else if (event.subtype === 'api_retry') {
          clearPending(session);
          showRetry(session, event);
        } else if (event.subtype === 'api_error') {
          // The same retries as Claude Code writes them in the chat file (e.g. a refused key): shown, not "Thinking".
          clearPending(session);
          if (isContextOverflow(event.error?.formatted || event.error?.message)) offerCompress(session, event.error?.formatted || event.error?.message);
          showRetry(session, {
            attempt: event.retryAttempt, max_retries: event.maxRetries, retry_delay_ms: event.retryInMs,
            error_status: event.error?.status, error: event.error?.formatted || event.error?.message,
          });
        }
        break;
      case 'stream_event':
        clearRetry(session);
        if (event.event.type === 'content_block_start') clearPending(session);
        handleStream(session, event.event);
        break;
      case 'assistant':
        if (event.parent_tool_use_id) break;
        if (event.uuid) { session.lastUuid = event.uuid; session.awaitingUuid = false; }
        noteAssistant(session, event.uuid, event.message.content);
        // An API error comes as an assistant message Claude Code writes itself ("Prompt is too long", "API Error: 400 …").
        const said = event.message.content.map((block) => block.text || '').join(' ');
        if ((event.error || event.isApiErrorMessage || event.message.model === '<synthetic>') && isContextOverflow(said)) offerCompress(session, said);
        const notice = systemAnswer(event.message, event);
        if (notice) {
          if (notice.bad) notify(session, notice.label === 'Limit' ? 'limit' : 'error', notice.text);
          clearPending(session);
          addSystemAnswer(session, notice);
          break;
        }
        for (const block of event.message.content) {
          if (block.type === 'tool_use') {
            addToolCard(session, block);
            const file = block.input?.[FILE_TOOLS[block.name]];
            if (file) session.outputs.set(file, block.name);
          } else if (!session.streamedMessages.has(event.message.id)) {
            addCompletedBlock(session, block);
          }
        }
        break;
      case 'user':
        if (!event.parent_tool_use_id && event.uuid) { session.lastUuid = event.uuid; session.awaitingUuid = false; }
        if (!event.parent_tool_use_id && Array.isArray(event.message?.content)) {
          for (const block of event.message.content) if (block.type === 'tool_result') attachToolResult(session, block);
          // The tool ran; the model now reads its result before the next token.
          if (event.message.content.some((block) => block.type === 'tool_result')) showPending(session, 'Thinking…');
          announce('desk:activity', session);
        }
        break;
      case 'result': {
        clearPending(session);
        syncTasks(session, session.sdkId);
        closeTurn(session, Date.now());
        // A stopped turn never gets content_block_stop: close what is still streaming.
        for (const block of session.blocks.values()) if (block.kind === 'thinking' && block.node.open) finishThinking(block);
        session.blocks.clear();
        const stopped = session.stopping;
        session.stopping = false;
        const why = event.result || (event.errors || []).join(' ') || (event.subtype === 'success' ? 'error' : event.subtype);
        const line = stopped ? `Stopped · ${durationText(event.duration_ms || 0)}` : event.is_error ? `Stopped: ${why}` : turnLine(event.duration_ms || 0, event.num_turns || 0);
        // A result with no step at all (a command Claude Code answered itself) gets no "0s · 0 steps" line.
        if (stopped || event.is_error || event.num_turns) session.view.append(el('div', `divider${event.is_error && !stopped ? ' failed' : ''}`, escapeHtml(line)));
        if (event.is_error && !stopped) keepNotice(session, { kind: 'result', text: line });
        if (event.is_error && !stopped && isContextOverflow(event.result || (event.errors || []).join(' '))) offerCompress(session, event.result || (event.errors || []).join(' '));
        session.compressOffered = false;          // the next turn may be offered again
        // Anthropic's models with no key and no sign-in: Model Loom has no Claude sign-in of its own (Anthropic does
        // not allow other apps one), and /login does not run in a chat here.
        if (event.is_error && /Not logged in|run \/login/i.test(String(event.result || ''))) {
          const text = 'This AI has no address and no API key. Add an Anthropic API key (console.anthropic.com) to it in Settings → AI, or give it the address of a local or another model.';
          session.view.append(el('div', 'divider failed', escapeHtml(text)));
          keepNotice(session, { kind: 'line', text });
        }
        if (event.subtype === 'success' && !event.is_error) offerNextStep(session, String(event.result || ''), stopped);
        if (!stopped) notifyResult(session, event.is_error, why, event.error || event.subtype);
        markUnseen(session);
        session.done = !stopped && !event.is_error && session.id !== state.activeId;
        session.lastActivity = Date.now();
        setStatus(session, 'idle');
        if (session.title === 'New session' && session.firstPrompt) { session.title = session.firstPrompt.slice(0, 60); session.autoTitle = true; }
        renderOpenList();
        updateHeader();
        refreshHistory();
        refreshContext(session);
        announce('desk:activity', session);
        break;
      }
      case 'permission_request':
        addPermissionCard(session, event);
        break;
      case 'multi_progress':
        if (event.task) {
          session.multiTasks ||= {};
          session.multiTasks[event.task.id] = event.task;
          const ids = Object.keys(session.multiTasks);
          while (ids.length > 100) delete session.multiTasks[ids.shift()];
          announce('desk:activity', session);
          session.multiNames ||= {};
          if (event.agent) session.multiNames[event.task.provider] = event.agent;
          const progress = window.MultiProgress.current(session.multiTasks, session.multiNames);
          if (progress && (progress.active || ['starting', 'running', 'waiting'].includes(session.status))) {
            showPending(session, progress.text);
            session.pending.title = progress.detail;
          } else if (!progress?.active) clearPending(session);
          break;
        }
        // A Multi AI member at work: the lead's delegate call is waiting for it. A member's chat is also compressed
        // after its task (MultiTeam.fitLater), often after the lead's answer: its end then clears the line, since
        // no turn is left to think.
        // Model Loom compressing this chat: a message sent meanwhile waits for it (main.js session:send) and keeps the line.
        session.preparing = event.agent === 'Model Loom' && !!event.text;
        if (event.text) showPending(session, `${event.agent}: ${event.text}`);
        else if (['starting', 'running', 'waiting'].includes(session.status)) showPending(session, 'Thinking…');
        else clearPending(session);
        break;
      case 'multi_context': {
        // A member's context (while and after it works) or a media model's request count.
        let member = session.contextMembers.find((item) => item.provider === event.provider);
        if (!member) session.contextMembers.push(member = { provider: event.provider, usage: null });
        if (event.context) member.usage = event.context;
        if (event.requests) member.requests = event.requests;
        announce('desk:activity', session);
        break;
      }
      case 'question_request':
        askQuestion(session, event);
        break;
      case 'question_cancelled':
        session.questions.get(event.requestId)?.withdraw?.();
        break;
      case 'limit_notice':
        // The chat reached its AI's token budget: stopped (its result ends the turn), or a new message was not sent
        // (refused: no answer will come, so the turn ends here and Stop gives way to Send).
        clearPending(session);
        session.view.append(el('div', 'divider failed', escapeHtml(event.text)));
        notify(session, 'limit', event.text);
        // Not refused: main.js stopped the turn itself, and the chat file marks it "[Request interrupted by user]".
        keepNotice(session, { kind: 'line', text: event.text, ...(event.refused ? {} : { stops: true }) });
        if (event.refused) closeTurn(session, Date.now());
        if (event.refused || !session.turn) setStatus(session, 'idle');
        break;
      case 'error':
        clearPending(session);
        setBackground(session, []);
        session.view.append(el('div', 'divider failed', escapeHtml(`Error: ${event.message}`)));
        notifyResult(session, true, event.message, event.error);
        if (isContextOverflow(event.message)) offerCompress(session, event.message);
        markUnseen(session);
        setStatus(session, 'error');
        break;
      case 'ended':
        setBackground(session, []);
        setStatus(session, 'ended');
        break;
      default:
        break;
    }
    scrollToEnd();
  }

  function handleStream(session, event) {
    switch (event.type) {
      case 'message_start':
        session.streamedMessages.add(event.message.id);
        session.blocks.clear();
        break;
      case 'content_block_start': {
        const kind = event.content_block.type;
        if (kind === 'thinking') session.blocks.set(event.index, thinkingBlock(session));
        else if (kind === 'text') session.blocks.set(event.index, textBlock(session));
        break;
      }
      case 'content_block_delta': {
        const block = session.blocks.get(event.index);
        if (!block) break;
        if (event.delta.type === 'thinking_delta') {
          // The thinking box keeps to its own end only while the user has not scrolled inside it.
          block.text += event.delta.thinking;
          block.body.textContent = block.text;
          if (block.follow.follows) block.body.scrollTop = block.body.scrollHeight;
          scrollToEnd();
        } else if (event.delta.type === 'text_delta') {
          block.text += event.delta.text;
          scheduleRender(block);
        }
        break;
      }
      case 'content_block_stop': {
        const block = session.blocks.get(event.index);
        if (block?.kind === 'thinking') finishThinking(block);
        break;
      }
      default:
        break;
    }
  }

  window.desk.onEvent(({ id, event }) => {
    const session = state.sessions.get(id);
    if (session) handleEvent(session, event);
  });

  // ---------------------------------------------------------------- attachments

  function attachmentChip(item, onRemove) {
    const chip = el('div', `attachment ${item.kind}`);
    if (item.kind === 'image') {
      const image = Object.assign(el('img'), { src: `data:${item.mediaType};base64,${item.data}`, alt: item.name });
      image.dataset.path = item.path || '';
      chip.append(image);
    }
    else chip.append(el('span', 'attachment-icon', item.kind === 'skill' ? '✦' : item.kind === 'folder' ? '▣' : item.kind === 'quote' ? '❝' : '▤'));
    chip.append(el('span', 'attachment-name', escapeHtml(item.name)));
    chip.title = item.kind === 'quote' ? `${item.text.slice(0, 400)}\nClick to preview` : item.kind === 'skill' ? `Skill: ${item.name}${item.description ? `\n${item.description}` : ''}` : `${item.path || item.name}\nClick to preview`;
    chip.tabIndex = 0;
    chip.setAttribute('role', 'button');
    const preview = () => showAttachment(item, item.kind === 'image' ? imageGallery(chip, item) : [item]);
    chip.onclick = preview;
    chip.onkeydown = (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        preview();
      }
    };
    if (onRemove) {
      const remove = el('button', 'attachment-remove', '×');
      remove.type = 'button';
      remove.title = 'Remove';
      remove.onclick = (event) => {
        event.stopPropagation();
        onRemove();
      };
      chip.append(remove);
    }
    return chip;
  }

  // A preview of an attachment over the chat (not the side panel: its browser is a native view that
  // would draw over it). Images carry their data; a file is read as text when it is text.
  let viewerReturn = null;
  let viewerImages = [];
  let viewerImageIndex = -1;
  let viewerItem = null;
  let viewerRequest = 0;                   // a file still loading when another one is opened, or the chat changes, is dropped
  function attachmentLocation(file) {
    if (!file) return null;
    const windows = navigator.userAgent.includes('Windows');
    const slash = windows ? Math.max(file.lastIndexOf('/'), file.lastIndexOf('\\')) : file.lastIndexOf('/');
    if (slash < 0) return null;
    // Keep the separator: C:\\image.png must keep C:\\ as its root, not drive-relative C:.
    return [file.slice(0, slash + 1), file.slice(slash + 1) || '.'];
  }
  function imageGallery(origin, selected) {
    const scope = origin.closest('.session-view, #attachments, #messages');
    const key = item => item.path || `${item.mediaType}:${item.data}`;
    const images = new Map();
    for (const img of scope?.querySelectorAll?.('img') || []) {
      const [, mediaType, data] = /^data:([^;,]+);base64,(.*)$/.exec(img.src) || [];
      if (!data) continue;
      const item = { kind: 'image', name: img.alt || 'image.png', path: img.dataset.path || undefined, mediaType, data, scaled: Boolean(img.dataset.scaled) };
      images.set(key(item), item);
    }
    images.set(key(selected), selected);
    return [...images.values()];
  }
  // Right click on an image, video or audio in a chat or preview. Images also support copying and saving.
  document.addEventListener('contextmenu', (event) => {
    const media = event.target.closest?.('img, video, audio');
    if (!media || !media.closest('#messages, #viewer-body, #files-preview')) return;
    const image = media.tagName === 'IMG';
    const [, mediaType, data] = image ? /^data:([^;,]+);base64,(.*)$/.exec(media.src) || [] : [];
    if (image && !data) return;
    const viewer = media.closest('#viewer-body');
    const preview = viewer || media.closest('#files-preview');
    const file = media.dataset.path || viewer?.dataset.path || '';
    if (!image && !file) return;
    event.preventDefault();
    const name = (file.split(/[\\/]/).pop()) || media.alt || 'image.png';
    const item = image ? { kind: 'image', name, path: file || undefined, mediaType, data } : { kind: 'file', name, path: file };
    const where = attachmentLocation(file);
    openMenu({ getBoundingClientRect: () => ({ left: event.clientX, bottom: event.clientY }) }, [
      ...(!preview && image ? [{ label: 'Open image', run: () => showAttachment(item, imageGallery(media, item)) }]
        : where ? [{ label: 'Open', run: () => window.desk.files.open(...where) }] : []),
      { label: 'Add to chat', run: () => {
        if (viewer) closeViewer();
        addAttachments([item]);
      } },
      ...(image ? [{ label: 'Copy image', run: async () => { await window.desk.clipboard.writeImage(media.src); showToast('Image copied'); } }] : []),
      ...(where ? [{ label: SHOW_IN_FILES, run: () => window.desk.files.reveal(...where) }] : []),
      ...(image ? [{ label: 'Save a copy…', run: async () => {
        // A big project image is shown scaled down (data-scaled): its file is copied whole instead.
        if ((media.dataset.scaled || viewer?.dataset.scaled) && where) {
          const r = await window.desk.files.saveCopy(...where);
          if (r?.path) showToast(`Saved ${r.path}`);
          if (!r?.error) return;
        }
        const r = await window.desk.saveImage(name, data, mediaType);
        if (r?.ok) showToast(`Saved ${r.path}`);
      } }] : []),
    ]);
  });

  // ---------------------------------------------------------------- selected text, message menu, chapters

  const WINDOWS_KEYS = navigator.userAgent.includes('Windows');
  const quoteMarkdown = (text) => text.split('\n').map((line) => `> ${line}`).join('\n');

  // The message a node is in, with the text it copies and its Fork from here. A message the user sent keeps them
  // on its row; an answer's are on its action bar, after the answer's last part (none while it is being written).
  function messageOf(node) {
    const msg = node?.closest?.('.msg.user, .msg.assistant');
    if (!msg || !$('messages').contains(msg)) return null;
    if (msg.classList.contains('user')) return msg.message ? { node: msg, ...msg.message } : null;
    let next = msg.nextElementSibling;
    while (next && !next.message && !next.classList.contains('user')) next = next.nextElementSibling;
    const texts = [...msg.querySelectorAll(':scope > .text')].map((part) => part.innerText.trim()).filter(Boolean);
    return { node: msg, text: next?.message?.text || texts.join('\n\n'), fork: next?.message?.fork };
  }

  // Text selected in the chat (not in the box or a menu), and the message it starts in.
  function chatSelection() {
    const selection = window.getSelection();
    if (!selection?.rangeCount || selection.isCollapsed) return null;
    const range = selection.getRangeAt(0);
    if (!$('messages').contains(range.commonAncestorContainer)) return null;
    const text = selection.toString().trim();
    if (!text) return null;
    const start = range.startContainer.nodeType === Node.ELEMENT_NODE ? range.startContainer : range.startContainer.parentElement;
    return { text, range, message: messageOf(start) };
  }

  const copyText = (text) => navigator.clipboard.writeText(text).then(() => showToast('Copied'), () => showToast('Could not copy'));

  // Attach selection as context: a chip above the box; it goes in the message as a quote (send).
  function attachSelection(text) {
    const line = text.replace(/\s+/g, ' ').trim();
    addAttachments([{ kind: 'quote', name: line.length > 48 ? `${line.slice(0, 47)}…` : line, text }]);
  }

  // Selecting text in the chat shows Reply and Copy above it.
  const selectionPop = el('div', 'selection-pop');
  selectionPop.hidden = true;
  selectionPop.setAttribute('role', 'toolbar');
  const popButton = (label, run) => {
    const button = el('button', 'selection-pop-button', escapeHtml(label));
    button.type = 'button';
    button.onclick = () => {
      const selection = chatSelection();
      hideSelectionPop();
      if (selection) run(selection);
    };
    return button;
  };
  selectionPop.append(
    popButton('Reply', (selection) => openReplyBox(selection)),
    el('span', 'selection-pop-divider'),
    popButton('Copy', (selection) => copyText(selection.text)),
  );
  selectionPop.onmousedown = (event) => event.preventDefault();   // a click on it keeps the selection
  document.body.append(selectionPop);

  function hideSelectionPop() {
    selectionPop.hidden = true;
  }

  // Reply, as in Claude: a box under the selection with the quote and a field for the answer. Enter sends the
  // selection as a quote and the answer after it, as a message of its own; Shift+Enter is a new line, Escape
  // or a click elsewhere closes it. What is typed in the chat box stays there. The button beside the field adds
  // the quote to the chat box as an attachment instead (Attach selection as context), with what was typed.
  const replyBox = el('form', 'reply-box');
  replyBox.hidden = true;
  const replyQuote = el('div', 'reply-quote');
  const replyInput = Object.assign(el('textarea', 'reply-input'), { rows: 1 });
  const replySend = el('button', 'icon-button reply-send', '<svg viewBox="0 0 20 20" class="ico" aria-hidden="true"><path d="M10 3.5c-3.9 0-7 2.6-7 5.8 0 1.6.8 3.1 2.1 4.1L4.5 16.5l3.4-1.5c.7.2 1.4.3 2.1.3"/><path d="M15 11.5v5M12.5 14h5"/></svg>');
  replySend.type = 'button';
  replySend.title = 'Add to chat';
  replySend.setAttribute('aria-label', 'Add to chat');
  replySend.onclick = () => {
    const text = replyText;
    const answer = replyInput.value.trim();
    closeReplyBox();
    window.getSelection()?.removeAllRanges();
    if (!text) return;
    attachSelection(text);
    if (answer) {
      const typed = $('input').value.replace(/\s+$/, '');
      putInComposer(typed ? `${typed}\n\n${answer}` : answer);
    }
  };
  const replyRow = el('div', 'reply-row');
  replyRow.append(replyInput, replySend);
  replyBox.append(replyQuote, replyRow);
  document.body.append(replyBox);
  let replyText = '';

  function openReplyBox(selection) {
    const rects = [...selection.range.getClientRects()].filter((rect) => rect.width && rect.height);
    const first = rects[0] || selection.range.getBoundingClientRect();
    const last = rects.at(-1) || first;
    const area = $('messages').getBoundingClientRect();
    replyText = selection.text;
    replyQuote.textContent = selection.text.replace(/\s+/g, ' ');
    replyQuote.title = selection.text.slice(0, 1000);
    const session = active();
    replyInput.placeholder = `Reply to ${providerName(session?.provider) || 'the AI'}`;
    replyInput.value = '';
    replyBox.hidden = false;
    const width = Math.min(460, area.width - 16);
    replyBox.style.width = `${width}px`;
    replyBox.style.left = `${Math.max(area.left + 8, Math.min(first.left, area.right - width - 8))}px`;
    // Under the selection; above it when there is no room below.
    const below = last.bottom + 8;
    replyBox.style.top = `${below + replyBox.offsetHeight <= area.bottom - 8 ? below : Math.max(area.top + 8, first.top - replyBox.offsetHeight - 8)}px`;
    growReply();
    replyInput.focus();
  }
  function closeReplyBox() {
    replyBox.hidden = true;
    replyText = '';
  }
  function growReply() {
    replyInput.style.height = 'auto';
    replyInput.style.height = `${Math.min(replyInput.scrollHeight, 160)}px`;
  }
  replyInput.addEventListener('input', growReply);
  replyInput.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeReplyBox();
    } else if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      replyBox.requestSubmit();
    }
  });
  replyBox.addEventListener('submit', (event) => {
    event.preventDefault();
    const answer = replyInput.value.trim();
    if (!answer || !replyText) return replyInput.focus();
    const body = `${quoteMarkdown(replyText)}\n\n${answer}`;
    closeReplyBox();
    window.getSelection()?.removeAllRanges();
    sendText(body);
  });
  document.addEventListener('mousedown', (event) => {
    if (!replyBox.hidden && !replyBox.contains(event.target)) closeReplyBox();
  });
  $('messages').addEventListener('scroll', () => {
    if (!replyBox.hidden && document.activeElement !== replyInput) closeReplyBox();
  }, { passive: true });
  function showSelectionPop() {
    const selection = chatSelection();
    if (!selection) return hideSelectionPop();
    const rects = [...selection.range.getClientRects()].filter((rect) => rect.width && rect.height);
    const first = rects[0] || selection.range.getBoundingClientRect();
    const area = $('messages').getBoundingClientRect();
    selectionPop.hidden = false;
    const { offsetWidth: width, offsetHeight: height } = selectionPop;
    const left = Math.max(area.left + 8, Math.min(first.left, area.right - width - 8));
    // Above the first line; below the last one when the top of the chat is in the way.
    const last = rects.at(-1) || first;
    const top = first.top - height - 8 >= area.top ? first.top - height - 8 : last.bottom + 8;
    selectionPop.style.left = `${left}px`;
    selectionPop.style.top = `${top}px`;
  }
  $('messages').addEventListener('mouseup', (event) => {
    if (event.button !== 0) return;
    setTimeout(showSelectionPop);                     // after a click that clears the selection, too
  });
  $('messages').addEventListener('scroll', hideSelectionPop, { passive: true });
  document.addEventListener('selectionchange', () => {
    if (!selectionPop.hidden && !chatSelection()) hideSelectionPop();
  });
  document.addEventListener('mousedown', (event) => {
    if (event.button !== 0 || !selectionPop.contains(event.target)) hideSelectionPop();
  });

  // ⇧⌘L (Ctrl+Shift+L): the selected chat text as context for the next message.
  document.addEventListener('keydown', (event) => {
    if (!(WINDOWS_KEYS ? event.ctrlKey : event.metaKey) || !event.shiftKey || event.altKey || event.code !== 'KeyL') return;
    const selection = chatSelection();
    if (!selection) return;
    event.preventDefault();
    hideSelectionPop();
    attachSelection(selection.text);
  });

  // Right click on a message: Copy (the selection), Copy link (on a web link), Copy message, Attach selection as context, Pin as chapter
  // and Fork from here. Images and file links have their own menus.
  document.addEventListener('contextmenu', (event) => {
    if (event.defaultPrevented || event.target.closest?.('a.md-file-link, img, video, audio')) return;
    const selection = chatSelection();
    const message = messageOf(event.target) || selection?.message;
    if (!message && !selection) return;
    event.preventDefault();
    hideSelectionPop();
    const session = active();
    const pinned = session && message && chapterAt(session, message.node);
    const items = [];
    if (selection) items.push({ label: 'Copy', key: WINDOWS_KEYS ? 'Ctrl+C' : '⌘C', run: () => copyText(selection.text) });
    const link = event.target.closest?.('a[href]')?.getAttribute('href');
    if (/^https?:/i.test(link || '')) items.push({ label: 'Copy link', run: () => copyText(link) });
    if (message?.text) items.push(...(items.length ? [{ separator: true }] : []), { label: 'Copy message', run: () => copyText(message.text) });
    const more = [];
    if (selection) more.push({ label: 'Attach selection as context', key: WINDOWS_KEYS ? 'Ctrl+Shift+L' : '⇧⌘L', run: () => attachSelection(selection.text) });
    if (session && message) {
      more.push(pinned
        ? { label: 'Unpin chapter', run: () => unpinChapter(session, pinned) }
        : { label: 'Pin as chapter', run: () => pinChapter(session, message.node, selection?.text) });
    }
    if (more.length) items.push(...(items.length ? [{ separator: true }] : []), ...more);
    if (message?.fork) items.push({ separator: true }, { label: 'Fork from here', detail: 'Starts a new chat, keeps this one', run: message.fork });
    openMenu({ getBoundingClientRect: () => ({ left: event.clientX, bottom: event.clientY - 6 }) }, items);
  });

  // Chapters (Pin as chapter): places in a chat to go back to, from the bookmark in the header. Kept on this
  // computer per chat; a chapter remembers its message's place among the chat's messages and how the message
  // starts, which finds it again when the chat is opened anew.
  // (Functions, not constants: activate() draws chapters and may run before this part of the file.)
  let chapterStore = null;
  function chapters() {
    if (!chapterStore) {
      try { chapterStore = JSON.parse(localStorage.getItem('chapters') || '{}'); } catch { chapterStore = {}; }
    }
    return chapterStore;
  }
  function setChapters(sdkId, list) {
    if (list.length) chapters()[sdkId] = list;
    else delete chapters()[sdkId];
    try { localStorage.setItem('chapters', JSON.stringify(chapters())); } catch { /* kept until the app closes */ }
  }
  function chatMessages(session) {
    return [...session.view.querySelectorAll(':scope > .msg.user, :scope > .msg.assistant')];
  }
  function messageStart(node) {
    const parts = [...node.querySelectorAll('.bubble-text, :scope > .text')];
    return (parts.length ? parts : [node]).map((part) => part.textContent).join(' ').replace(/\s+/g, ' ').trim().slice(0, 80);
  }
  function chapterNode(session, chapter, messages = chatMessages(session)) {
    if (messages[chapter.index] && messageStart(messages[chapter.index]) === chapter.start) return messages[chapter.index];
    const matches = messages.filter((node) => messageStart(node) === chapter.start);
    return matches.sort((a, b) => Math.abs(messages.indexOf(a) - chapter.index) - Math.abs(messages.indexOf(b) - chapter.index))[0] || null;
  }
  function chapterAt(session, node) {
    return (chapters()[session.sdkId] || []).find((chapter) => chapterNode(session, chapter) === node);
  }

  function pinChapter(session, node, selected) {
    if (!session.sdkId) return showToast('The chat is not saved yet');
    const messages = chatMessages(session);
    const line = (selected || messageStart(node) || 'Chapter').split('\n').find((text) => text.trim()).replace(/\s+/g, ' ').trim();
    const chapter = { index: messages.indexOf(node), start: messageStart(node), title: line.length > 60 ? `${line.slice(0, 59)}…` : line };
    setChapters(session.sdkId, [...(chapters()[session.sdkId] || []), chapter].sort((a, b) => a.index - b.index));
    renderChapters(session);
  }
  function unpinChapter(session, chapter) {
    setChapters(session.sdkId, (chapters()[session.sdkId] || []).filter((item) => item !== chapter));
    renderChapters(session);
  }
  function jumpToChapter(node) {
    scrollToPlace(node, { block: 'start', behavior: 'smooth' });
    node.classList.remove('chapter-flash');
    requestAnimationFrame(() => node.classList.add('chapter-flash'));
  }

  // A line with the chapter's name above each pinned message, and the header bookmark when the chat has any.
  function renderChapters(session = active()) {
    const button = $('chapters');
    if (!session) {
      button.hidden = true;
      return;
    }
    session.view.querySelectorAll(':scope > .chapter-mark').forEach((mark) => mark.remove());
    const messages = chatMessages(session);
    const found = (chapters()[session.sdkId] || []).map((chapter) => [chapter, chapterNode(session, chapter, messages)]).filter(([, node]) => node);
    for (const [chapter, node] of found) {
      const mark = el('div', 'chapter-mark', `<svg viewBox="0 0 20 20" class="ico" aria-hidden="true"><path d="M6 3.5h8v13l-4-3-4 3z"/></svg><span>${escapeHtml(chapter.title)}</span>`);
      node.before(mark);
    }
    if (session !== active()) return;
    button.hidden = !found.length;
    button.onclick = () => openMenu(button, [{ heading: true, label: 'Chapters' }, ...found.map(([chapter, node]) => ({
      label: chapter.title, run: () => jumpToChapter(node),
    }))]);
  }

  // at: where a viewer that comes back with its chat was left (scroll, and the time of a video or audio).
  async function showAttachment(item, images = [item], at = null) {
    const request = ++viewerRequest;
    viewerItem = item;
    viewerImages = images;
    viewerImageIndex = images.indexOf(item);
    const where = attachmentLocation(item.path);
    $('viewer-name').textContent = item.name;
    $('viewer-open').hidden = !where;
    $('viewer-reveal').hidden = !where;
    $('viewer-open').onclick = () => where && window.desk.files.open(...where);
    $('viewer-reveal').onclick = () => where && window.desk.files.reveal(...where);
    const body = $('viewer-body');
    body.dataset.path = item.path || '';
    body.dataset.scaled = item.scaled ? '1' : '';
    body.scrollTop = 0;
    body.scrollLeft = 0;
    body.className = `viewer-body ${item.kind}`;
    if (item.kind === 'image') {
      body.replaceChildren(Object.assign(el('img'), { src: `data:${item.mediaType};base64,${item.data}`, alt: item.name }));
    } else if (item.kind === 'skill') {
      const skill = await window.desk.skills.read(item.id).catch((error) => ({ error: error.message }));
      if (request !== viewerRequest) return;
      body.replaceChildren(skill?.text ? el('pre', 'viewer-text', escapeHtml(skill.text)) : el('p', 'viewer-note', escapeHtml(`Cannot show this skill${skill?.error ? `: ${skill.error}` : ''}.`)));
    } else if (item.kind === 'quote') {
      body.replaceChildren(el('pre', 'viewer-text', escapeHtml(item.text)));
    } else if (item.kind === 'folder' || !where) {
      body.replaceChildren(el('p', 'viewer-note', item.kind === 'folder' ? (navigator.userAgent.includes('Windows') ? 'A folder: open it in File Explorer to see what is inside.' : 'A folder: open it in Finder to see what is inside.') : 'No preview for this attachment.'));
    } else {
      body.replaceChildren(el('p', 'viewer-note', 'Loading…'));
      const media = MEDIA_FILE.test(where[1]) ? await window.desk.files.media(...where).catch(() => null) : null;
      if (media) {
        if (request !== viewerRequest) return;
        const player = Object.assign(el(media.kind, `media-player ${media.kind}`), { src: media.url, controls: true, autoplay: !at });
        if (at?.time) player.addEventListener('loadedmetadata', () => { player.currentTime = at.time; }, { once: true });
        body.replaceChildren(player);
        if ($('viewer').hidden) viewerReturn = document.activeElement;
        $('viewer').hidden = false;
        $('viewer-close').focus();
        return;
      }
      const preview = await window.desk.files.preview(...where).catch((error) => ({ kind: 'error', error: error.message }));
      if (request !== viewerRequest) return;      // another attachment was opened meanwhile
      if (preview?.kind === 'text') body.replaceChildren(el('pre', 'viewer-text', escapeHtml(preview.text)));
      else if (preview?.kind === 'image') body.replaceChildren(Object.assign(el('img'), { src: `data:${preview.mediaType};base64,${preview.data}`, alt: item.name }));
      else body.replaceChildren(el('p', 'viewer-note', escapeHtml(
        preview?.kind === 'too-big' ? 'The file is too large to preview here; open it instead.'
          : preview?.kind === 'binary' ? 'This file is not text; open it in its app.'
            : `Cannot preview this file${preview?.error ? `: ${preview.error}` : ''}.`)));
    }
    if ($('viewer').hidden) viewerReturn = document.activeElement;
    $('viewer').hidden = false;
    $('viewer-close').focus();
    if (at) Object.assign(body, { scrollTop: at.top, scrollLeft: at.left });
  }

  function stashViewer(id) {
    viewerRequest += 1;
    if ($('viewer').hidden) return;
    const body = $('viewer-body');
    openViewers.set(id, { item: viewerItem, images: viewerImages,
      at: { top: body.scrollTop, left: body.scrollLeft, time: body.querySelector('video, audio')?.currentTime || 0 } });
    viewerReturn = null;                   // the chat being opened takes the focus
    closeViewer();
  }
  function restoreViewer(id) {
    for (const key of openViewers.keys()) if (key !== null && !state.sessions.has(key)) openViewers.delete(key);
    const saved = openViewers.get(id);
    openViewers.delete(id);
    if (saved) showAttachment(saved.item, saved.images, saved.at);
  }

  function closeViewer() {
    viewerRequest += 1;
    if ($('viewer').hidden) return;
    closeMenu();
    $('viewer').hidden = true;
    $('viewer-body').replaceChildren();
    viewerReturn?.focus?.();
    viewerReturn = null;
    viewerImages = [];
    viewerImageIndex = -1;
    viewerItem = null;
  }

  $('viewer-close').onclick = closeViewer;
  $('viewer').addEventListener('click', (event) => { if (event.target === $('viewer')) closeViewer(); });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !$('viewer').hidden) {
      event.stopPropagation();
      if (!$('menu').hidden) closeMenu();
      else closeViewer();
      return;
    }
    if ($('viewer').hidden || !$('menu').hidden || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.isComposing) return;
    if (event.target.closest?.('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) return;
    const step = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0;
    if (!step || viewerImages.length < 2 || viewerImageIndex < 0 || !$('viewer-body').querySelector('img')) return;
    event.preventDefault();
    event.stopPropagation();
    const next = viewerImageIndex + step;
    if (next >= 0 && next < viewerImages.length) showAttachment(viewerImages[next], viewerImages);
  }, true);

  function renderAttachments() {
    renderChatList();
    const box = $('attachments');
    box.hidden = state.attachments.length === 0;
    box.replaceChildren(...state.attachments.map((item, index) => attachmentChip(item, () => {
      state.attachments.splice(index, 1);
      renderAttachments();
    })));
  }

  function addAttachments(items) {
    state.attachments.push(...items);
    renderAttachments();
    $('input').focus();
  }

  // + opens File… / Skill…, above the button since the composer sits at the bottom of the window.
  $('attach').onclick = () => {
    openMenu($('attach'), [
      { label: 'File…', detail: 'Files, folders or images', key: 'F', run: async () => addAttachments(await window.desk.pickFiles()) },
      { label: 'Skill…', detail: 'A skill for this chat, e.g. Image Generation', key: 'S', run: openSkillPicker },
    ]);
    const menu = $('menu');
    const box = $('attach').getBoundingClientRect();
    menu.style.top = `${Math.max(8, box.top - menu.offsetHeight - 6)}px`;
  };

  // "image-generation" → "Image Generation": how a skill's name reads in the picker and on its chip.
  const skillLabel = (name) => name.replace(/^[^:]+:/, '').replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());

  let pickerSkills = [];

  function renderSkillPicker() {
    const query = $('skill-picker-search').value.trim().toLowerCase();
    const chosen = new Set(state.attachments.filter((item) => item.kind === 'skill').map((item) => item.id));
    const shown = pickerSkills.filter((skill) => !query || `${skill.name} ${skill.description}`.toLowerCase().includes(query));
    const list = $('skill-picker-list');
    if (!shown.length) {
      list.replaceChildren(el('p', 'skill-picker-empty', pickerSkills.length ? 'No skill matches.' : 'No skills yet. Add them in Settings → Skills.'));
      return;
    }
    list.replaceChildren(...shown.map((skill) => {
      const row = el('button', `skill-picker-row${chosen.has(skill.id) ? ' chosen' : ''}`,
        `<b>${escapeHtml(skillLabel(skill.name))}</b><small>${escapeHtml(skill.description || '')}</small>`);
      row.type = 'button';
      row.setAttribute('role', 'option');
      row.onclick = () => {
        $('skill-picker').close();
        if (!chosen.has(skill.id)) addAttachments([{ kind: 'skill', id: skill.id, tool: skill.tool, name: skillLabel(skill.name), description: skill.description }]);
      };
      return row;
    }));
  }

  async function openSkillPicker() {
    const result = await window.desk.skills.list().catch((error) => ({ error: error.message }));
    pickerSkills = (result?.skills || (Array.isArray(result) ? result : [])).filter((skill) => skill.enabled);
    $('skill-picker-search').value = '';
    renderSkillPicker();
    $('skill-picker').showModal();
    $('skill-picker-search').focus();
  }

  $('skill-picker-search').addEventListener('input', renderSkillPicker);
  $('skill-picker-search').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      $('skill-picker-list').querySelector('.skill-picker-row')?.click();
    }
  });
  $('skill-picker-close').onclick = () => $('skill-picker').close();

  // Paste: files copied in Finder attach like dropped ones (the main process reads their paths: the page gets only
  // their icons and names); a pasted image (a screenshot) has no file behind it and is read here; text stays text.
  $('input').addEventListener('paste', (event) => {
    const data = event.clipboardData;
    const images = [...data.items].filter((item) => item.type.startsWith('image/')).map((item) => item.getAsFile()).filter(Boolean);
    const mayHoldFiles = data.types.includes('Files') || data.types.includes('text/uri-list');
    if (!images.length && !mayHoldFiles) return;
    event.preventDefault();
    const text = data.getData('text/plain');
    const input = event.currentTarget;
    (async () => {
      const files = mayHoldFiles ? await window.desk.clipboardFiles().catch(() => []) : [];
      if (files.length) return addAttachments(files);
      if (images.length) {
        for (const file of images) {
          const reader = new FileReader();
          reader.onload = () => addAttachments([{
            kind: 'image', name: file.name || 'pasted image', mediaType: file.type, data: String(reader.result).split(',')[1],
          }]);
          reader.readAsDataURL(file);
        }
        return;
      }
      if (text) {
        input.setRangeText(text, input.selectionStart, input.selectionEnd, 'end');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }
    })();
  });

  let dragDepth = 0;
  document.addEventListener('dragenter', (event) => {
    if (![...event.dataTransfer.types].includes('Files')) return;
    dragDepth++;
    $('drop-hint').hidden = false;
  });
  document.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) $('drop-hint').hidden = true;
  });
  document.addEventListener('dragover', (event) => event.preventDefault());
  document.addEventListener('drop', async (event) => {
    event.preventDefault();
    dragDepth = 0;
    $('drop-hint').hidden = true;
    // As an array: a FileList reaches the preload as a plain object, and its files would be lost.
    if (event.dataTransfer.files.length) addAttachments(await window.desk.describeFiles([...event.dataTransfer.files]));
  });

  // ---------------------------------------------------------------- composer

  // The new chat being started for a sent message. Starting takes seconds (Claude Code starts), and until then the
  // text stays in the box: a second Enter or Send in that time must not start another chat with the same message.
  let newChatStart = null;
  async function startNewChat() {
    newChatStart = startSession();
    try { return await newChatStart; } finally { newChatStart = null; }
  }

  async function send() {
    const input = $('input');
    const text = input.value.trim();
    if (active()) active().autoSteps = 0;              // the user spoke: auto-run of Next steps starts counting again
    // A skill picked with + stays pinned in the composer for the whole chat; it goes to the model once, with
    // the first message after it was picked (the loaded skill then stays in the chat's context).
    const pinned = state.attachments.filter((item) => item.kind === 'skill');
    const alreadySent = (session) => (item) => item.kind === 'skill' && session?.sentSkills?.has(item.id);
    if (!text && !state.attachments.filter((item) => !alreadySent(active())(item)).length) return;
    const typedIn = shownDraftKey ?? draftKey();      // a new session changes the key below
    // Taken before startSession: activating the new chat shows its own (empty) attachment draft.
    const attached = state.attachments;
    let session = active();
    if (session?.status === 'compressing') return showToast('This chat is still being compressed.');
    if (!session || session.status === 'ended' || session.status === 'error') {
      // A new chat is already starting from this box (Enter pressed again while its process starts): no second chat.
      if (newChatStart) return;
      session = await startNewChat();
      if (session) resetDraftProvider(session);              // the next new chat starts with the default AI again
    }
    if (!session) return;
    // Selections attached as context go in the message as quotes, before what was typed.
    const quotes = attached.filter((item) => item.kind === 'quote').map((item) => quoteMarkdown(item.text));
    const attachments = attached.filter((item) => item.kind !== 'quote' && !alreadySent(session)(item));
    const body = [...quotes, text].filter(Boolean).join('\n\n');
    input.value = '';
    setDraft(typedIn, '');
    setDraft(draftKey(session), '');
    attachmentDrafts.delete(typedIn);
    attachmentDrafts.delete(draftKey(session));
    shownDraftKey = draftKey(session);
    state.attachments = pinned;
    if (pinned.length) attachmentDrafts.set(draftKey(session), pinned);
    renderAttachments();
    autoGrow();
    await deliver(session, body, attachments, text || attached.find((item) => item.kind === 'quote')?.name || attachments[0]?.name);
  }

  // A message sent from outside the box (a reply to selected text): what is typed in the box stays there.
  async function sendText(body) {
    let session = active();
    if (session?.status === 'compressing') return showToast('This chat is still being compressed.');
    if (!session || session.status === 'ended' || session.status === 'error') {
      if (newChatStart) return;
      session = await startNewChat();
      if (session) resetDraftProvider(session);
    }
    if (!session) return;
    session.autoSteps = 0;
    await deliver(session, body, [], body);
  }

  // The message in the chat, the turn started, and the message to the agent.
  async function deliver(session, body, attachments, firstPrompt) {
    const midTurn = session.status === 'running' || session.status === 'waiting';
    if (!session.firstPrompt) session.firstPrompt = firstPrompt;
    // Named by its first message as soon as it is sent; the first answer of a local model can take minutes.
    if (session.title === 'New session' && session.firstPrompt) {
      session.title = session.firstPrompt.slice(0, 60);
      session.autoTitle = true;
      // Claude Code names the chat from its first message a few seconds later; show that name without waiting for the turn to end.
      setTimeout(refreshHistory, 8000);
    }
    addUserBubble(session, body, attachments, midTurn, Date.now());
    session.lastActivity = Date.now();
    renderChatList();
    updateHeader();
    if (!midTurn) {
      startTurn(session);
      setStatus(session, 'running');
      announceRequest(session);
    }
    scrollToEnd(true);
    await window.desk.send(session.id, body, attachments);
  }

  function autoGrow() {
    const input = $('input');
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight, 260)}px`;
  }

  $('composer').addEventListener('submit', (event) => {
    event.preventDefault();
    send();
  });
  $('input').addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      send();
    }
  });
  $('input').addEventListener('input', () => {
    autoGrow();
    setDraft(shownDraftKey ?? draftKey(), $('input').value);
  });
  // Stop: the agent closes its request, the relay closes its own, and the server cancels the thinking.
  $('stop').onclick = () => {
    const session = active();
    if (!session) return;
    session.stopping = true;
    clearImageGenerations(session);
    $('status').textContent = 'Stopping';
    clearPending(session);
    window.desk.interrupt(session.id);
  };
  $('mode-select').onchange = async (event) => {
    const mode = event.target.value;
    const session = active();
    if (session) {
      const select = event.target;
      select.disabled = true;
      try {
        await window.desk.setMode(session.id, mode);
        session.mode = mode;
      } catch (error) {
        showToast(`Could not change permission mode: ${error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')}`);
      } finally {
        select.disabled = false;
        select.value = active()?.mode || state.draft.mode;
      }
    } else {
      state.draft.mode = mode;
    }
  };
  $('thinking-select').onchange = (event) => {
    const level = event.target.value;
    const session = active();
    if (session) {
      session.thinking = level;
      window.desk.setThinking(session.id, level);
    }
    // The choice becomes this AI's own level (restored when a chat switches back to it), not the other AIs'.
    state.draft.thinking = level;
    const provider = session?.provider || state.draft.provider;
    if (provider) state.settings.thinkingByProvider = { ...(state.settings.thinkingByProvider || {}), [provider]: level };
    else state.settings.thinking = level;
    window.desk.saveThinking(level, provider);
  };
  // The Thinking level last chosen for this AI, else the general default (never the level of the chat's previous AI).
  const THINKING_LEVELS = ['low', 'medium', 'high', 'extra', 'persistent'];
  const thinkingFor = (provider) => {
    const level = state.settings?.thinkingByProvider?.[provider];
    if (THINKING_LEVELS.includes(level)) return level;
    return THINKING_LEVELS.includes(state.settings?.thinking) ? state.settings.thinking : 'high';
  };
  // Thinking: Persistent is offered only for GPT-6.3 Astra through Codex (sessions.js persistentThinking); with
  // another AI a stored Persistent shows as Extra, the level that AI gets instead.
  function persistentFor(provider) {
    const ai = state.settings?.providers?.find((p) => p.id === provider);
    return ai?.format === 'codex' && /^gpt-6\.3-astra\b/i.test(String(ai.model || ''));
  }
  function showThinking(level, provider = active()?.provider || state.draft.provider) {
    const persistent = persistentFor(provider);
    const option = $('thinking-select').querySelector('option[value="persistent"]');
    option.hidden = option.disabled = !persistent;
    $('thinking-select').value = level === 'persistent' && !persistent ? 'extra' : level;
  }
  $('new-session').onclick = () => {
    state.draft.provider = chosenDraftProvider() || newChatProvider();
    state.draft.thinking = thinkingFor(state.draft.provider);
    activate(null);
  };

  // ---------------------------------------------------------------- AI choice

  const MULTI = 'multi:';
  const providerName = (id) => (id?.startsWith(MULTI)
    ? (state.settings.multis || []).find((m) => MULTI + m.id === id)?.name
    : state.settings.providers.find((p) => p.id === id)?.name) || '';
  // Where an AI answers from, for its line in Settings and the AI menu: a ChatGPT or Claude account, Anthropic's API
  // with a key, or the server's address.
  const aiSource = (p) => (p.format === 'codex' ? 'Codex · ChatGPT account'
    : p.baseUrl ? p.baseUrl.replace(/^https?:\/\//, '')
      : p.format === 'openai' ? 'No address'
        : p.apiKey ? 'Anthropic API' : 'Claude Code · Claude account');
  // An AI marked "Only in Multi AI" (image, video, audio) is not offered as a chat's own AI.
  const canChat = (id) => !!providerName(id) && !state.settings.providers.find((p) => p.id === id)?.multiOnly;
  // The AI picked on the new-chat screen stays with its draft (like the typed text) until the chat starts.
  const chosenDraftProvider = () => {
    const id = localStorage.getItem('draftProvider');
    return id && canChat(id) ? id : '';
  };
  const chooseDraftProvider = (id) => {
    try {
      if (id) localStorage.setItem('draftProvider', id);
      else localStorage.removeItem('draftProvider');
    } catch { /* not kept */ }
  };
  // Settings → AI "Use the last model": new chats start with the AI picked last in the AI menu (sent or not) or
  // the last chat started with, else the Default one. Chats already made keep their own AI.
  const rememberLastProvider = (id) => {
    try { if (id) localStorage.setItem('lastProvider', id); } catch { /* not kept */ }
  };
  const newChatProvider = () => {
    if (state.settings?.useLastModel) {
      const id = localStorage.getItem('lastProvider');
      if (id && canChat(id)) return id;
    }
    return state.settings.activeProvider;
  };
  // An AI picked in the AI menu, in any chat or on the new-chat screen: remembered at once, not with the next message.
  // An older pick kept for the new-chat screen gives way to it.
  const pickedProvider = (id) => {
    rememberLastProvider(id);
    if (!state.settings?.useLastModel) return;
    chooseDraftProvider('');
    state.draft.provider = newChatProvider();
  };
  // A chat started from the draft: the next new chat gets the default AI again, however it is opened (New session,
  // a folder's +, closing the last chat). Resetting only the stored choice left the AI picked by hand in the draft.
  const resetDraftProvider = (session) => {
    rememberLastProvider(session?.provider || state.draft.provider);
    chooseDraftProvider('');
    state.draft.provider = newChatProvider();
  };

  // No AI that can answer: none has an address or a key, and Claude Code is not signed in (an AI with neither uses
  // that account). The AI menu gives way to Set AI, which opens Settings → AI. state.claudeSignedIn is null until asked;
  // a build without the Claude account check counts as not signed in.
  async function checkClaudeAccount() {
    const ask = window.desk.claudeAccount?.status;
    const status = ask ? await ask().catch(() => null) : null;
    // Kept for Settings → AI, so its Anthropic card opens with this answer instead of changing on sight.
    if (status) {
      rememberAccount('claude', status);
      applyClaudeAccount(status);
    } else {
      state.claudeSignedIn = false;
      updateAiSetup();
    }
  }
  function updateAiSetup() {
    const providers = state.settings?.providers || [];
    const none = !providers.length || (!providers.some((p) => p.baseUrl || p.apiKey || p.format === 'codex') && state.claudeSignedIn === false);
    $('ai-setup').hidden = !none;
    $('ai-select').parentElement.hidden = none;
  }
  $('ai-setup').onclick = () => {
    $('open-settings').click();
    showTab('ai');
  };

  // The Claude Code model of an AI on the signed-in account ('default', 'fable', 'claude-opus-5'…), or null.
  const claudeModelOf = (p) => (!p.baseUrl && !['openai', 'codex'].includes(p.format) ? p.model || 'default' : null);
  function renderAiSelect() {
    if (!state.settings) return;
    updateAiSetup();
    const select = $('ai-select');
    const session = active();
    const current = session?.provider || state.draft.provider;
    // A chat that already runs with a Multi AI only model still shows it, so the menu names the chat's AI.
    select.replaceChildren(...state.settings.providers.filter((p) => !p.multiOnly || p.id === session?.provider).map((p) => {
      const option = el('option');
      option.value = p.id;
      // Claude Code refused this model for this account without usage credits (main.js noteCreditsOnly).
      const credits = claudeModelOf(p) && state.settings.creditsOnlyModels?.[claudeModelOf(p)] ? window.i18n.t('Requires usage credits') : '';
      option.textContent = credits ? `${p.name} · ${credits}` : p.name;
      option.title = [aiSource(p), p.model, credits].filter(Boolean).join(' · ');
      return option;
    }));
    const multis = state.settings.providers.length > 1 ? state.settings.multis || [] : [];
    // A disabled "Multi AI" line heads the teams instead of an <optgroup>, which macOS draws indented.
    if (multis.length) {
      const header = el('option');
      header.disabled = true;
      header.textContent = 'Multi AI';
      select.append(header, ...multis.map((m) => {
        const option = el('option');
        option.value = MULTI + m.id;
        option.textContent = m.name;
        option.title = m.members.map((member) => providerName(member.provider)).join(' + ');
        if (m.notes) option.dataset.notes = m.notes;
        return option;
      }));
    }
    select.value = current;
    if (select.value !== current) select.value = state.settings.activeProvider;
    if (!session && select.value !== current) state.draft.provider = select.value;
    select.disabled = !!session && (session.status === 'running' || session.status === 'waiting' || session.status === 'compressing');
    select.parentElement.title = select.disabled ? 'Wait for the answer to finish to change the AI' : 'Which AI answers in this chat';
    // The AI's model may have changed in Settings: offer Persistent only while it is GPT-6.3 Astra.
    showThinking(session?.thinking || state.draft.thinking, session?.provider || state.draft.provider);
    refreshUsage();
  }

  // The system's list of a <select> cannot hold the (?) with a team's notes, so the AI menu opens as the app's own menu,
  // above the chip: the AIs, then the Multi AI teams, names only. The <select> keeps the value.
  {
    $('ai-select').addEventListener('mousedown', (event) => {
      if (event.button !== 0) return;
      const select = event.currentTarget;
      event.preventDefault();
      event.stopPropagation();                   // the document's mousedown would close the menu at once
      if (select.disabled) return;
      if (!$('menu').hidden) return closeMenu();
      const items = [{ heading: true, label: window.i18n.t('AI') }];
      for (const option of select.options) {
        if (option.disabled) {
          items.push({ separator: true }, { heading: true, label: option.textContent });
          continue;
        }
        items.push({
          label: option.textContent, notes: option.dataset.notes, checked: option.value === select.value,
          run: () => {
            if (option.value === select.value) return;
            select.value = option.value;
            select.dispatchEvent(new Event('change'));
          },
        });
      }
      openMenu(select, items);
      const box = select.getBoundingClientRect();
      const menu = $('menu');
      menu.style.left = `${Math.max(8, Math.min(box.right - menu.offsetWidth, window.innerWidth - menu.offsetWidth - 8))}px`;
      menu.style.top = `${Math.max(8, box.top - menu.offsetHeight - 6)}px`;
    });
  }

  $('ai-select').onchange = async (event) => {
    const provider = event.target.value;
    const session = active();
    // Only this chat changes AI (or the next new chat); the default is set in Settings → AI.
    const thinking = thinkingFor(provider);
    if (!session || session.status === 'ended' || session.status === 'error') {
      state.draft.provider = provider;
      pickedProvider(provider);
      if (!session) chooseDraftProvider(provider);
      state.draft.thinking = thinking;
      if (session) session.thinking = thinking;
      showThinking(thinking, provider);
      refreshUsage();
      return;
    }
    $('ai-select').disabled = true;
    const result = await window.desk.switchProvider(session.id, provider, thinking);
    if (!result?.ok) {
      showToast(`Could not change the AI: ${result?.error || 'unknown error'}`);
      renderAiSelect();
      return;
    }
    session.thinking = thinking;
    state.draft.thinking = thinking;
    if (active() === session) showThinking(thinking, provider);
    session.provider = result.provider;
    pickedProvider(result.provider);
    session.model = '';
    // Between GPT and Claude the chat goes on as the other engine's own chat: its id comes with its first event.
    session.store = result.store ?? undefined;
    renderAiSelect();
    updateHeader();
    refreshUsage();
    showToast(`This chat now uses ${providerName(provider)}`);
  };

  function showToast(text, { kind, ms = 3500 } = {}) {
    const toast = el('div', `toast${kind ? ` ${kind}` : ''}`, escapeHtml(text));
    // Over an open window (Settings, the Multi AI editor) it goes inside the topmost one: the page is beneath them.
    const place = [...document.querySelectorAll('dialog[open]')].pop() || document.body;
    for (const old of place.querySelectorAll(':scope > .toast')) old.remove();    // one at a time, not stacked
    place.append(toast);
    setTimeout(() => toast.remove(), ms);
  }

  // ---------------------------------------------------------------- settings

  // The sidebar no longer shows the default AI (its status dot was always green); the AI of a chat is in the menu
  // under the chat box. Kept as the hook the settings changes call.
  function showServer() {}

  $('open-settings').onclick = () => {
    const form = $('settings-form');
    for (const name of ['permissionMode', 'envText']) form.elements[name].value = state.settings[name] || '';
    form.elements.isolateConfig.checked = !!state.settings.isolateConfig;
    form.elements.claudeDefaults.checked = !!state.settings.claudeDefaults;
    $('new-skills-in-claude').checked = !!state.settings.newSkillsInClaude;
    form.elements.leanTools.checked = state.settings.leanTools !== false;
    form.elements.trimColdHistory.checked = state.settings.trimColdHistory !== false;
    form.elements.viewHistoricalImages.checked = state.settings.viewHistoricalImages !== false;
    form.elements.viewHistoricalImages.disabled = !form.elements.trimColdHistory.checked;
    form.elements.keepAwake.checked = state.settings.keepAwake !== false;
    form.elements.keepAwakeOnBattery.checked = !!state.settings.keepAwakeOnBattery;
    form.elements.keepAwakeOnBattery.disabled = !form.elements.keepAwake.checked;
    form.elements.economy.checked = !!state.settings.economy;
    form.elements.summaryNextSteps.checked = state.settings.summaryNextSteps !== false;
    form.elements.iosSimulator.checked = !!state.settings.iosSimulator;
    form.elements.iosSimulator.closest('label').hidden = window.desk.platform !== 'darwin';
    form.elements.autoArchiveDays.value = String(state.settings.autoArchiveDays || 0);
    if (!form.elements.autoArchiveDays.value) form.elements.autoArchiveDays.value = '0';
    form.elements.language.value = state.settings.language || 'en';
    form.elements.claudeCodeChats.value = state.settings.claudeCodeChats === 'top' ? 'top' : 'bottom';
    form.elements.autoCloseMin.value = String(state.settings.autoCloseMin ?? 10);
    if (!form.elements.autoCloseMin.value) form.elements.autoCloseMin.value = '10';
    // The field is the one place for the timeout: 10 minutes, Claude Code's own default, until changed here.
    form.elements.apiTimeoutMin.value = state.settings.apiTimeoutMin || 10;
    form.elements.maxThinkingTokens.value = state.settings.maxThinkingTokens || 31999;   // Claude Code's own default
    form.elements.contextGuard.checked = state.settings.contextGuard !== false;
    form.elements.readStopChars.value = state.settings.readStopChars || 120000;
    form.elements.thinkingStopChars.value = state.settings.thinkingStopChars || 64000;
    $('context-guard-fields').disabled = !form.elements.contextGuard.checked;
    showStorage();
    window.desk.loginItem().then((on) => { form.elements.openAtLogin.checked = !!on; });
    renderThemes();
    renderTextSizes();
    $('settings-error').hidden = true;
    showTab('general');
    $('settings-dialog').showModal();
  };

  // A page that becomes visible fades in; one already showing is left still.
  function showPage(page, visible) {
    const appearing = visible && page.hidden;
    page.hidden = !visible;
    if (!appearing) return;
    page.classList.remove('page-enter');
    void page.offsetWidth;
    page.classList.add('page-enter');
  }

  // Settings tabs that scroll: a fade at the top once scrolled down, and above the buttons while more is below
  // (.scrolled-top, .more-below; style.css).
  function markScroll(panel) {
    panel.classList.toggle('scrolled-top', panel.scrollTop > 1);
    panel.classList.toggle('more-below', panel.scrollTop + panel.clientHeight < panel.scrollHeight - 1);
  }
  const scrollMarks = new ResizeObserver((entries) => { for (const entry of entries) markScroll(entry.target.closest('.tab-panel')); });
  for (const panel of document.querySelectorAll('#settings-dialog .tab-panel')) {
    panel.addEventListener('scroll', () => markScroll(panel), { passive: true });
    scrollMarks.observe(panel);
    for (const child of panel.children) scrollMarks.observe(child);
  }
  function showTab(name) {
    for (const tab of document.querySelectorAll('.tab')) tab.classList.toggle('active', tab.dataset.tab === name);
    for (const panel of document.querySelectorAll('.tab-panel')) showPage(panel, panel.dataset.panel === name);
    libraries[name]?.load();
    if (name === 'ai') renderAiList();
    if (name === 'multi') renderMultiList();
    if (name === 'plugins') renderPlugins();
    if (name === 'licenses') renderLicenses();
    if (name === 'about') window.desk.updates.info().then(showUpdates);
    if (name === 'notifications') renderNotifications();
    requestAnimationFrame(() => { for (const panel of document.querySelectorAll('#settings-dialog .tab-panel')) markScroll(panel); });
    // What is already known shows at once; reading the plans again (Claude Code's /usage) can take many seconds,
    // and refreshUsage redraws the tab when it is done.
    if (name === 'usage') {
      renderUsageTab();
      refreshUsage();
    }
  }

  // ---------------------------------------------------------------- updates (Settings → About, the app's name)

  let updateInfo = null;
  let updateProblem = false;
  let updateChecking = false;
  function showUpdates(info) {
    updateInfo = info;
    const day = (time, more) => new Date(time).toLocaleDateString(window.i18n.language, { day: 'numeric', month: 'long', year: 'numeric', ...more });
    const status = updateChecking ? 'Checking for updates…'
      : updateProblem ? 'Could not check for updates. Try again later.'
        : info.latest ? 'New version available:'
          : info.checkedAt ? 'You have the latest version.' : 'Updates have not been checked yet.';
    const values = {
      version: info.version,
      installed: day(info.installedAt),
      checked: info.checkedAt ? day(info.checkedAt, { hour: '2-digit', minute: '2-digit' }) : '—',
      status: window.i18n.t(status),
      latest: info.latest && !updateChecking && !updateProblem ? info.latest : '',
    };
    for (const node of document.querySelectorAll('[data-update]')) node.textContent = values[node.dataset.update];
    for (const node of document.querySelectorAll('[data-update-new]')) node.hidden = !info.latest;
    for (const node of document.querySelectorAll('[data-update-none]')) node.hidden = !!info.latest;
    // A known new version leaves nothing to ask for by hand; the daily check still finds one newer than it.
    for (const button of document.querySelectorAll('[data-update-check]')) {
      button.hidden = !!info.latest;
      button.disabled = updateChecking;
    }
    $('update-dot').hidden = !info.latest || info.skipped;
  }
  function toggleUpdatePop(open) {
    $('update-pop').hidden = !open;
    $('app-about').setAttribute('aria-expanded', String(open));
  }
  // Opens by itself once a day while a new version waits. Under an open dialog it would not be seen, so the
  // reminder is kept for the next hourly message.
  function remindUpdate(info) {
    if (!updateChecking) showUpdates(info);
    if (!info.due || document.querySelector('dialog[open]')) return;
    toggleUpdatePop(true);
    window.desk.updates.reminded();
  }
  async function checkUpdates() {
    updateChecking = true;
    showUpdates(updateInfo);
    const result = await window.desk.updates.check();
    updateChecking = false;
    updateProblem = !result.ok;
    showUpdates(result);
  }
  $('app-about').onclick = async () => {
    if (!$('update-pop').hidden) return toggleUpdatePop(false);
    showUpdates(await window.desk.updates.info());
    toggleUpdatePop(true);
  };
  $('update-skip').onclick = async () => {
    showUpdates(await window.desk.updates.skip());
    toggleUpdatePop(false);
  };
  for (const button of document.querySelectorAll('[data-update-check]')) button.onclick = checkUpdates;
  $('open-github').onclick = () => window.desk.updates.openRepo();
  for (const button of document.querySelectorAll('[data-update-open]')) button.onclick = () => {
    window.desk.updates.open();
    toggleUpdatePop(false);
  };
  document.addEventListener('mousedown', (event) => {
    if (!$('update-pop').contains(event.target) && !$('app-about').contains(event.target)) toggleUpdatePop(false);
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') toggleUpdatePop(false);
  });
  window.desk.updates.onChanged((info) => { updateProblem = false; remindUpdate(info); });
  window.desk.updates.info().then(showUpdates);

  // ---------------------------------------------------------------- Licenses (Settings → Licenses)

  // From src/licenses.json, which scripts/licenses.mjs writes from package-lock.json before each build.
  let licenses = null;
  async function renderLicenses() {
    licenses ||= await window.desk.licenses.info();
    const { app, electron, packages } = licenses;
    $('license-app-version').textContent = app.version;
    const unset = !app.license || app.license === 'UNLICENSED';
    $('license-app').textContent = unset ? window.i18n.t('not chosen yet') : app.license;
    $('license-app-unset').hidden = !unset;
    $('license-electron').textContent = electron.version;
    $('license-anthropic').replaceChildren(...packages.filter((p) => p.proprietary).map((p) => el('li', '', escapeHtml(`${p.name} ${p.version}`))));
    $('license-codex').replaceChildren(...packages.filter((p) => p.name === '@openai/codex' || p.name.startsWith('@openai/codex-')).map((p) => el('li', '', escapeHtml(`${p.name} ${p.version} · ${p.license}`))));
    const open = packages.filter((p) => !p.proprietary);
    const counts = open.reduce((c, p) => ({ ...c, [p.license]: (c[p.license] || 0) + 1 }), {});
    $('license-summary').textContent = `${open.length} packages: ${Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([l, n]) => `${l} ${n}`).join(', ')}. Each keeps its own license; click one for its text.`;
    const query = $('license-search').value.trim().toLowerCase();
    $('license-list').replaceChildren(...open.filter((p) => !query || `${p.name} ${p.license}`.toLowerCase().includes(query)).map((p) => {
      const item = el('details', 'license-item');
      const summary = el('summary', '', `<span class="license-name">${escapeHtml(`${p.name} ${p.version}`)}</span><span class="license-kind">${escapeHtml(p.license)}</span>`);
      item.append(summary);
      // The text is built on first open: a hundred license texts are not needed at once.
      item.addEventListener('toggle', () => {
        if (!item.open || item.querySelector('.license-text')) return;
        const text = p.text || window.i18n.t(`The package has no license file; its package.json names the license: ${p.license}.`);
        const head = [p.author && `© ${p.author}`, p.homepage].filter(Boolean);
        item.append(el('pre', 'license-text', escapeHtml([...head, ...(head.length ? [''] : []), text].join('\n'))));
      });
      return item;
    }));
  }
  $('license-search').addEventListener('input', () => renderLicenses());
  for (const button of document.querySelectorAll('[data-license-file]')) button.onclick = () => window.desk.licenses.open(button.dataset.licenseFile);

  // ---------------------------------------------------------------- Plugins (Settings → Plugins)

  async function renderPlugins() {
    const folder = active()?.cwd || state.draft.folder || '';
    $('plugins-folder').textContent = folder ? folder.replace(/^\/Users\/[^/]+/, '~') : window.i18n.t('any project');
    const box = $('plugins-list');
    box.replaceChildren(el('p', 'skills-empty', 'Loading…'));
    const result = await window.desk.listPlugins(folder);
    if (result?.error) {
      box.replaceChildren(el('p', 'skills-message error', escapeHtml(result.error)));
      return;
    }
    // Your Claude Code skills and the project's are in the Skills tab; the project keeps its block for its options.
    const blocks = result.sources.filter((source) => source.kind !== 'user').map((source) => pluginBlock(folder, source));
    if (!result.sources.some((source) => source.kind === 'plugin')) {
      blocks.push(el('p', 'plugins-note', 'No Claude Code plugins installed. Install them in Claude Code (<code>/plugin</code>), then select individual skills here.'));
    }
    if (state.settings.claudeDefaults) {
      blocks.unshift(el('p', 'plugins-note', 'Standard Claude Code plugins and skills are on (Settings → General): the project, user and enabled plugin skills load in every chat. A selection here matters only for disabled plugins.'));
    }
    const own = el('p', 'plugins-note', `Model Loom's own skills (${result.agentDesk.count}) are in the <a href="#" data-goto="skills">Skills</a> tab.`);
    own.querySelector('a').onclick = (event) => {
      event.preventDefault();
      showTab('skills');
    };
    blocks.push(own);
    box.replaceChildren(...blocks);
  }

  function pluginBlock(folder, source) {
    const block = el('details', `plugin-block ${source.kind}${source.enabled === false ? ' off' : ''}`);
    block.open = source.kind !== 'plugin' || source.enabled !== false;
    const facts = [`${source.skills.length} ${source.skills.length === 1 ? 'skill' : 'skills'}`];
    if (source.kind === 'project') {
      if (source.agents) facts.push(`${source.agents} agents`);
      if (source.hooks) facts.push(`${source.hooks} hooks`);
      if (source.claudeMd) facts.push('CLAUDE.md');
      if (source.triggerFile) facts.push(`triggers for ${source.triggerFile}`);
    }
    if (source.kind === 'plugin') facts.push(`Model Loom: ${[...source.skills, ...(source.agentItems || [])].filter(item => item.selected).length}`, ...(source.version ? [`v${source.version}`] : []));
    const kind = { project: 'Project', user: 'User', plugin: 'Plugin' }[source.kind];
    const summary = el('summary', 'plugin-head', `<span class="plugin-kind">${kind}</span><b>${escapeHtml(source.title)}</b><span class="plugin-facts">${escapeHtml(facts.join(' · '))}</span>`);
    const open = el('button', 'ghost small', 'Open folder');
    open.type = 'button';
    open.onclick = (event) => {
      event.preventDefault();
      window.desk.openPluginFolder(folder, source.dir);
    };
    summary.append(open);
    block.append(summary);
    if (!source.skills.length && !source.agentItems?.length) {
      block.append(el('p', 'skills-empty', source.kind === 'project' ? 'This project has no skills of its own (.claude/skills).' : 'No skills.'));
      return block;
    }
    const userOnlyCount = source.skills.filter((skill) => skill.userOnly).length;
    if (source.kind === 'project' && userOnlyCount && folder) {
      const toggle = el('label', 'plugin-option', '');
      const box = Object.assign(el('input'), { type: 'checkbox', checked: autoUserSkills(folder) });
      box.onchange = async () => {
        state.settings.autoUserSkillsOff = await window.desk.setAutoUserSkills(folder, box.checked);
      };
      toggle.append(box, el('span', '', `<b>Let the agent start user-only skills here</b> (on by default)<span>${userOnlyCount} ${userOnlyCount === 1 ? 'skill is' : 'skills are'} marked User only by their author (such as ${escapeHtml(source.skills.find((s) => s.userOnly).slash)}). When the agent asks for one, Model Loom sends its /command for you instead of asking you to type it.</span>`));
      block.append(toggle);
    }
    if (source.kind === 'project' && source.skills.length && folder) {
      const max = autoNextStepMax(folder);
      const option = el('label', 'plugin-option', '');
      const box = Object.assign(el('input'), { type: 'checkbox', checked: max !== 0 });
      const count = Object.assign(el('input', 'plugin-number'), { type: 'number', min: 1, max: 20, value: max > 0 ? max : DEFAULT_NEXT_STEPS, disabled: max <= 0 });
      const unlimited = Object.assign(el('input'), { type: 'checkbox', checked: max < 0, disabled: max === 0 });
      const save = async () => {
        unlimited.disabled = !box.checked;
        count.disabled = !box.checked || unlimited.checked;
        const value = !box.checked ? 0 : unlimited.checked ? -1 : Number(count.value) || DEFAULT_NEXT_STEPS;
        state.settings.autoNextStep = await window.desk.setAutoNextStep(folder, value);
      };
      box.onchange = save;
      count.onchange = save;
      unlimited.onchange = save;
      count.onclick = (event) => event.preventDefault();
      const text = el('span', '', '<b>Run the Next step automatically</b> (on by default)<span>When an answer ends with "Next step: /command", Model Loom sends it after 3 s (with a Stop button), any command including user-only ones. It pauses after this many steps in a row without a message from you:</span>');
      const noLimit = el('span', 'plugin-nolimit', '');
      noLimit.append(unlimited, document.createTextNode(' No limit (always allow)'));
      noLimit.onclick = (event) => {
        event.preventDefault();
        if (unlimited.disabled) return;
        unlimited.checked = !unlimited.checked;
        save();
      };
      const row = el('span', 'plugin-count-row', '');
      row.append(count, noLimit);
      text.append(row);
      option.append(box, text);
      block.append(option);
    }
    if (source.kind === 'project') {
      const note = el('p', 'plugins-note', 'This project\'s skills are in the <a href="#">Skills</a> tab.');
      note.querySelector('a').onclick = (event) => {
        event.preventDefault();
        showTab('skills');
      };
      block.append(note);
      return block;
    }
    const list = el('ul', 'skills-list plugin-skills');
    const selectForLoom = (item) => {
      const label = el('label', 'plugin-option context-selection');
      const checkbox = Object.assign(el('input'), { type: 'checkbox', checked: !!item.selected });
      label.title = 'Include in new Model Loom chats; Claude Code settings stay unchanged';
      label.onclick = event => event.stopPropagation();
      label.onkeydown = event => event.stopPropagation();
      checkbox.onchange = async () => {
        checkbox.disabled = true;
        try {
          const result = await window.desk.selectExternalContext(folder, item.file, checkbox.checked);
          if (result.error) throw new Error(result.error);
          state.settings.externalContext = result.externalContext;
          item.selected = checkbox.checked;
        } catch (error) { checkbox.checked = !!item.selected; label.title = error.message; }
        finally { checkbox.disabled = false; }
      };
      label.append(checkbox, document.createTextNode(' Model Loom'));
      return label;
    };
    for (const skill of source.skills) {
      const row = el('li', 'skill plugin-skill');
      row.tabIndex = 0;
      row.title = `Put /${skill.slash} into the chat box`;
      row.append(
        el('div', 'skill-info', `<b><code>/${escapeHtml(skill.slash)}</code></b><span>${escapeHtml(skill.description || 'No description')}</span>`),
        ...(skill.userOnly ? [Object.assign(el('span', 'trigger-badge user-only', 'User only'), { title: `Only you can start it, by typing /${skill.slash}; the model cannot load it (disable-model-invocation)` })] : []),
      );
      row.append(selectForLoom(skill));
      const use = () => {
        if (!skill.selected) return;
        const input = $('input');
        input.value = `/${skill.runtimeSlash} ${input.value.replace(/^\/\S+\s*/, '')}`;
        input.dispatchEvent(new Event('input'));
        $('settings-dialog').close();
        input.focus();
        input.setSelectionRange(input.value.length, input.value.length);
      };
      row.onclick = use;
      row.onkeydown = (event) => {
        if (event.key === 'Enter') use();
      };
      list.append(row);
    }
    block.append(list);
    if (source.agentItems?.length) {
      const agents = el('details', 'plugin-agents', `<summary>${source.agentItems.length} agents</summary>`);
      for (const agent of source.agentItems) {
        const row = el('div', 'skill', `<div class="skill-info"><b>${escapeHtml(agent.name)}</b><span>${escapeHtml(agent.description || '')}</span></div>`);
        row.append(selectForLoom(agent));
        agents.append(row);
      }
      block.insertBefore(agents, list);
    }
    return block;
  }
  for (const tab of document.querySelectorAll('.tab')) {
    // The active tab is bold and bold text is wider: a hidden bold copy of the label keeps every tab at its
    // bold width, so switching tabs does not resize the tab bar. Both copies are text nodes, translated alike.
    const label = el('span', 'tab-label', tab.textContent.trim());
    const bold = el('span', 'tab-bold', tab.textContent.trim());
    bold.setAttribute('aria-hidden', 'true');
    tab.replaceChildren(label, bold);
    tab.onclick = () => { if (!tab.disabled) showTab(tab.dataset.tab); };
  }

  // ---------------------------------------------------------------- Settings → Notifications

  const NOTIFY_INPUTS = { enabled: 'notifyEnabled', sound: 'notifySound', action: 'notifyAction', done: 'notifyDone', limit: 'notifyLimit', reset: 'notifyReset', error: 'notifyError' };
  // Bottom left of the tab: macOS's own permission. Granted: a line saying so. Not asked yet: a button that brings up
  // the system's prompt. Denied: a button to System Settings (macOS asks only once). Checked again when the window
  // comes back to the front, so a change made in System Settings shows at once.
  async function renderNotifyAccess() {
    const status = await window.desk.notifyPermission().catch(() => 'unsupported');
    $('notify-access').hidden = status === 'unsupported';
    $('notify-access-granted').hidden = !['authorized', 'provisional'].includes(status);
    $('notify-access-ask').hidden = status !== 'notDetermined';
    $('notify-access-denied').hidden = status !== 'denied';
    $('notify-access-settings').hidden = !['denied', 'systemSettings'].includes(status);
  }
  $('notify-access-ask').onclick = $('notify-access-settings').onclick = async () => {
    await window.desk.requestNotifyPermission().catch(() => {});
    renderNotifyAccess();
  };
  window.addEventListener('focus', () => {
    if ($('settings-dialog').open && !document.querySelector('[data-panel="notifications"]').hidden) renderNotifyAccess();
  });

  function renderNotifications() {
    renderNotifyAccess();
    const panel = document.querySelector('[data-panel="notifications"]');
    const prefs = state.settings?.notifications || {};
    for (const [key, name] of Object.entries(NOTIFY_INPUTS)) {
      const input = panel.querySelector(`input[name="${name}"]`);
      input.checked = prefs[key] !== false;
      if (key !== 'enabled') {
        input.disabled = prefs.enabled === false;
        input.closest('.switch').classList.toggle('disabled', input.disabled);
        input.closest('.notify-row').classList.toggle('off', input.disabled);
      }
      input.onchange = async () => {
        state.settings.notifications = await window.desk.saveNotifications({ [key]: input.checked });
        renderNotifications();
      };
    }
    const when = panel.querySelector('select[name="notifyWhen"]');
    when.value = prefs.when || 'away';
    when.disabled = prefs.enabled === false;
    when.closest('.notify-row').classList.toggle('off', when.disabled);
    when.onchange = async () => {
      state.settings.notifications = await window.desk.saveNotifications({ when: when.value });
    };
  }

  // ---------------------------------------------------------------- AI list (Settings → AI)

  // Saved AIs stay as summary rows; Add and Edit open their form above Settings.
  function aiCard(provider = {}, { editor = false } = {}) {
    const card = el('form', 'ai-card');
    card.dataset.id = provider.id || '';
    card.innerHTML = `
      <div class="ai-summary">
        <span class="ai-drag" title="Drag to reorder" aria-hidden="true"></span>
        <div class="ai-summary-text">
          <span class="ai-summary-name"></span>
          <span class="ai-summary-detail"></span>
        </div>
        <span class="ai-active" data-role="active-summary" hidden>Default</span>
        <button type="button" class="ghost small" data-role="make-default" hidden>Make default</button>
        <button type="button" class="ghost small" data-role="edit">Edit</button>
      </div>
      <div class="ai-fields">
      <div class="ai-fields-scroll">
      <div class="ai-card-row">
        <label>Name<input name="name" type="text" placeholder="e.g. Local coder" required></label>
        <label>Model<input name="model" type="text" autocomplete="off" spellcheck="false" placeholder="Empty: the server's default"></label>
      </div>
      <label>Address (Base URL)<input name="baseUrl" type="url" placeholder="Example: http://127.0.0.1:8080"></label>
      <label>API format
        <select name="format">
          <option value="anthropic">Messages API (/v1/messages): Unsloth Studio, llama.cpp, Claude</option>
          <option value="openai">OpenAI-compatible (/v1/chat/completions): OpenAI, OpenRouter, Ollama, LM Studio, vLLM</option>
        </select>
      </label>
      <label>API key<input name="apiKey" type="password" autocomplete="off" placeholder="Empty: no key (a local server usually needs none)"></label>
      <label>Instructions for this AI<textarea name="instructions" rows="2" spellcheck="false" placeholder="Optional, added to the system prompt of this AI's chats only. E.g. Always write your replies in English."></textarea></label>
      <div class="ai-limits">
        <div class="ai-limits-head">
          <label class="switch"><input type="checkbox" name="limitsOn"><span class="slider"></span></label>
          <span class="ai-limits-title">Limits</span>
          <span class="ai-limits-state" data-role="limits-state">No limit</span>
        </div>
        <div class="ai-limits-fields" hidden>
          <label class="check ai-from-api"><input type="checkbox" name="fromApi"> Set from the API side
            <span class="hint">Model Loom reads the limits the provider reports for this AI and shows them at the ring by the chat box and in Settings → Usage. Works only with some providers.</span>
          </label>
          <div class="ai-api-check" data-role="api-check" hidden>
            <button type="button" class="ghost small" data-role="check-limits">Check</button>
            <span class="ai-api-state" data-role="check-state"></span>
          </div>
          <div class="ai-api-limits" data-role="api-limits"></div>
          <div class="ai-card-row">
            <label>Reply, tokens<input name="maxOutput" type="text" inputmode="numeric" placeholder="No limit"></label>
            <label>Context, tokens<input name="contextWindow" type="text" inputmode="numeric" placeholder="No limit"></label>
            <label>Chat budget, tokens<input name="chatBudget" type="text" inputmode="numeric" placeholder="No limit"></label>
            <label>Requests per minute<input name="requestsPerMinute" type="text" inputmode="numeric" placeholder="No limit"></label>
            <label>Requests per day<input name="requestsPerDay" type="text" inputmode="numeric" placeholder="No limit"></label>
            <label>Max thinking override, tokens<input name="maxThinking" type="text" inputmode="numeric" placeholder="As in General"></label>
          </div>
          <div class="ai-card-row ai-usage-row">
            <label>Usage limit, tokens<input name="usageLimit" type="text" inputmode="numeric" placeholder="No limit"></label>
            <label>Limit per<span class="ai-usage-per"><input name="usagePer" type="number" min="1" step="1" placeholder="1"><select name="usageUnit">
              <option value="hours">hours</option>
              <option value="days">days</option>
              <option value="months">months</option>
            </select></span></label>
          </div>
          <p class="hint">Reply: the most one answer may use. Context: what the model sees at once; the chat is compacted to fit. Chat budget: all tokens one chat may spend; Model Loom stops it there. Requests per minute: Model Loom holds the extra requests back until the minute has room (e.g. 20 for OpenRouter's free models); all chats with this AI share it. Empty is no limit; 10k is 10000. The model is told the limits and plans its work to fit.</p>
          <p class="hint">Requests per day: the requests to the AI's server in a day (UTC) from all its chats, e.g. 50 for OpenRouter's free models; at the limit Model Loom stops the chats until midnight UTC. For an AI with an address.</p>
          <p class="hint">Max thinking override: the most one reply of this AI may spend thinking, instead of Settings → General → Max thinking; at least 1024. Empty uses the general setting.</p>
          <p class="hint">Usage limit: the tokens all chats with this AI may spend per period, like a plan's session or weekly limit. The period starts with the first request; at the limit Model Loom stops the chats until it resets. See it at the ring by the chat box and in Settings → Usage.</p>
        </div>
      </div>
      <label class="check ai-multi-only"><input type="checkbox" name="multiOnly"> Only in Multi AI
        <span class="hint">For image, video or audio models that cannot work on their own: the AI is hidden from the chat's AI menu and works only as a member of a Multi AI.</span>
      </label>
      <label class="check ai-old-thinking"><input type="checkbox" name="dropOldThinking"> Send only the latest step's reasoning
        <span class="hint">For a local server in your network (an http:// address, Messages API). The earlier steps of a task go to the model without their reasoning, only with what they did and its results, so a long task fills the context more slowly and is compressed less often. The model no longer sees why it took those steps. Off by default.</span>
      </label>
      <p class="error" data-role="error" hidden></p>
      </div>
      <div class="ai-card-actions">
        <span class="ai-active" data-role="active" hidden>Default for new chats</span>
        <button type="button" class="ghost small danger" data-role="remove" ${provider.id ? '' : 'hidden'}>Delete</button>
        ${provider.id || editor ? '<button type="button" class="ghost small" data-role="cancel">Cancel</button>' : ''}
        <button type="submit" class="primary small">Save</button>
      </div>
      </div>`;
    const LIMITS = ['maxOutput', 'contextWindow', 'chatBudget', 'requestsPerMinute', 'requestsPerDay', 'usageLimit', 'maxThinking'];
    // Only the Messages API goes through the LAN relay that leaves the reasoning out.
    const showOldThinking = () => { card.querySelector('.ai-old-thinking').hidden = card.elements.format.value !== 'anthropic'; };
    card.elements.format.addEventListener('change', showOldThinking);
    // With "Set from the API side" the provider's own limits take the place of Model Loom's usage limit; Check asks
    // for them now and shows what came back under the switch.
    const showLimits = () => {
      const on = card.elements.limitsOn.checked;
      card.querySelector('.ai-limits-fields').hidden = !on;
      card.querySelector('[data-role="limits-state"]').textContent = on ? '' : 'No limit';
      const fromApi = card.elements.fromApi.checked;
      card.querySelector('[data-role="api-check"]').hidden = !fromApi;
      card.querySelector('.ai-usage-row').hidden = fromApi;
      if (!fromApi) {
        card.querySelector('[data-role="api-limits"]').replaceChildren();
        card.querySelector('[data-role="check-state"]').textContent = '';
      }
    };
    const checkLimits = async () => {
      const stateLine = card.querySelector('[data-role="check-state"]');
      const box = card.querySelector('[data-role="api-limits"]');
      stateLine.className = 'ai-api-state';
      stateLine.textContent = window.i18n.t('Checking…');
      const values = Object.fromEntries(['name', 'model', 'baseUrl', 'apiKey', 'format'].map((name) => [name, card.elements[name].value.trim()]));
      const result = await window.desk.usage.check({ id: provider.id, ...values }).catch(() => ({ ok: false, reason: 'no answer' }));
      if (!result.ok) {
        box.replaceChildren();
        stateLine.classList.add('bad');
        stateLine.textContent = window.i18n.t(result.reason === 'unsupported' ? 'This provider does not report its limits' : `No answer from ${result.source || 'the provider'}`);
        return;
      }
      stateLine.classList.add('ok');
      stateLine.textContent = window.i18n.t(`Limits from ${result.source}`);
      // The limits the server states go straight into their fields, marked until they are changed or saved.
      for (const [name, value] of Object.entries(result.fill || {})) {
        const field = card.elements[name];
        if (!field) continue;
        field.value = value;
        field.classList.add('filled');
        field.addEventListener('input', () => field.classList.remove('filled'), { once: true });
      }
      box.replaceChildren(...(result.windows || []).map((w) => usageRow({ ...w, kind: result.source }, false)),
        ...(result.notes?.length ? [el('div', 'usage-other', escapeHtml(result.notes.map((n) => window.i18n.t(n)).join(' · ')))] : []));
      showToast(`Limits received from ${result.source}`, { kind: 'note' });
    };
    card.querySelector('[data-role="check-limits"]').onclick = checkLimits;
    const fill = () => {
      for (const name of ['name', 'model', 'baseUrl', 'apiKey', 'instructions']) card.elements[name].value = provider[name] || '';
      if (provider.format === 'codex') {
        if (!card.elements.format.querySelector('option[value="codex"]')) {
          const option = el('option');
          option.value = 'codex';
          option.textContent = window.i18n.t('Codex · ChatGPT account');
          card.elements.format.append(option);
        }
        for (const name of ['baseUrl', 'apiKey', 'model', 'format']) card.elements[name].disabled = true;
        for (const name of ['baseUrl', 'apiKey']) card.elements[name].closest('label').hidden = true;
      }
      card.elements.format.value = ['openai', 'codex'].includes(provider.format) ? provider.format : 'anthropic';
      card.elements.multiOnly.checked = !!provider.multiOnly;
      card.elements.dropOldThinking.checked = !!provider.dropOldThinking;
      showOldThinking();
      card.elements.limitsOn.checked = !!provider.limits;
      for (const name of LIMITS) card.elements[name].value = provider.limits?.[name] || '';
      card.elements.usagePer.value = provider.limits?.usagePer || '';
      card.elements.usageUnit.value = provider.limits?.usageUnit || 'hours';
      card.elements.fromApi.checked = !!provider.limits?.fromApi;
      showLimits();
    };
    fill();
    // Turning limits on reveals their first field inside the modal's scroll area.
    card.elements.fromApi.onchange = () => {
      showLimits();
      if (card.elements.fromApi.checked) checkLimits();
    };
    card.elements.limitsOn.onchange = () => {
      showLimits();
      if (!card.elements.limitsOn.checked) return;
      card.elements.maxOutput.focus({ preventScroll: true });
      requestAnimationFrame(() => card.elements.maxOutput.scrollIntoView({ block: 'nearest', behavior: 'smooth' }));
    };
    card.querySelector('.ai-summary-name').textContent = provider.name || '';
    card.querySelector('.ai-summary-detail').textContent = [aiSource(provider), provider.model, provider.format === 'openai' && 'OpenAI API', provider.apiKey && 'key ✓', provider.instructions && 'instructions ✓', provider.limits && 'limits ✓', provider.multiOnly && 'Multi AI only'].filter(Boolean).join(' · ');
    const isDefault = !!provider.id && provider.id === state.settings.activeProvider;
    card.querySelector('[data-role="active-summary"]').hidden = !isDefault;
    const makeDefault = card.querySelector('[data-role="make-default"]');
    makeDefault.hidden = !provider.id || isDefault || !!provider.multiOnly;
    makeDefault.onclick = async () => {
      const result = await window.desk.selectProvider(provider.id);
      if (result.error) return showToast(result.error);
      state.settings = result.settings;
      if (!active()) state.draft.provider = provider.id;
      chooseDraftProvider('');
      showServer();
      renderAiList();
      renderMultiList();
      renderAiSelect();
    };
    card.classList.toggle('collapsed', !editor);
    dragHandle(card, !editor && !!provider.id);
    card.querySelector('[data-role="edit"]').onclick = () => openAiEditor(provider);
    const cancel = card.querySelector('[data-role="cancel"]');
    if (cancel) cancel.onclick = () => $('ai-editor').close();
    const error = card.querySelector('[data-role="error"]');
    const fail = (text) => {
      error.textContent = text;
      error.classList.remove('note');
      error.hidden = false;
      error.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    };
    card.querySelector('[data-role="active"]').hidden = !isDefault;
    card.onsubmit = async (event) => {
      event.preventDefault();
      const values = Object.fromEntries(['name', 'model', 'baseUrl', 'apiKey', 'instructions', 'format'].map((name) => [name, card.elements[name].value.trim()]));
      // Limits off, or all fields empty: No limit. Limits without a form field (compactPercent) survive the save;
      // form values win, and an emptied field drops the old value.
      values.multiOnly = card.elements.multiOnly.checked;
      values.dropOldThinking = card.elements.dropOldThinking.checked && card.elements.format.value === 'anthropic';
      values.limits = card.elements.limitsOn.checked
        ? { ...(provider.limits || {}), ...Object.fromEntries(LIMITS.map((name) => [name, card.elements[name].value.trim()])) }
        : null;
      if (values.limits) Object.assign(values.limits, { usagePer: card.elements.usagePer.value || 1, usageUnit: card.elements.usageUnit.value, fromApi: card.elements.fromApi.checked });
      // The provider's limits stand in for Model Loom's own usage limit.
      if (values.limits?.fromApi) values.limits.usageLimit = '';
      const bad = values.limits && LIMITS.find((name) => values.limits[name] && !/^\d[\d\s_,]*[km]?$/i.test(values.limits[name]));
      if (bad) return fail(`${card.elements[bad].closest('label').firstChild.textContent.trim()}: ${/^requests/.test(bad) ? 'a whole number, e.g. 20.' : 'a number of tokens, e.g. 8000 or 8k.'}`);
      const thinkingTokens = values.limits?.maxThinking && Number(values.limits.maxThinking.replace(/[\s_,]/g, '').replace(/k$/i, '000').replace(/m$/i, '000000'));
      if (thinkingTokens && thinkingTokens < 1024) return fail(window.i18n.t('Max thinking override: at least 1024 tokens.'));
      const result = await window.desk.saveProvider({ id: provider.id, ...values });
      if (result.error) return fail(result.error);
      state.settings = result.settings;
      // A new AI that can answer replaces a default that cannot (no address, no key, no Claude sign-in), and new
      // chats start with it: the first AI added shows in the menu under the chat box, picked.
      const current = state.settings.providers.find((p) => p.id === state.settings.activeProvider);
      const answers = (p) => !!(p?.baseUrl || p?.apiKey);
      if (!provider.id && result.id && answers(values) && !values.multiOnly && (!current || current.id === result.id || (!answers(current) && state.claudeSignedIn === false))) {
        if (current?.id !== result.id) state.settings = (await window.desk.selectProvider(result.id))?.settings || state.settings;
        state.draft.provider = result.id;
      }
      if (!canChat(state.draft.provider)) state.draft.provider = state.settings.activeProvider;
      if (editor) $('ai-editor').close();
      // Open chats of this AI take a changed context limit now, not with their next answer.
      for (const session of state.sessions.values()) if (session.provider === result.id) refreshContext(session).catch(() => {});
      showServer();
      renderAiList();
      renderAiSelect();
      showToast(`Saved ${values.name}`);
      checkSavedProvider(result.id);
    };
    card.querySelector('[data-role="remove"]').onclick = async () => {
      if (!provider.id) return editor ? $('ai-editor').close() : card.remove();
      if (!await askConfirm(window.i18n.t(`Delete ${provider.name}?`))) return;
      const result = await window.desk.removeProvider(provider.id);
      if (result.error) return fail(result.error);
      state.settings = result.settings;
      if (editor) $('ai-editor').close();
      if (!canChat(state.draft.provider)) state.draft.provider = state.settings.activeProvider;
      showServer();
      renderAiList();
      renderMultiList();
      renderAiSelect();
    };
    return card;
  }

  function checkSavedProvider(id) {
    const saved = state.settings.providers.find((p) => p.id === id);
    if (saved?.format !== 'openai') return;
    // Do not await remote model discovery in Save. Ignore its answer if the AI was changed or removed.
    window.desk.checkProviderModel(id).then((result) => {
      const current = state.settings.providers.find((p) => p.id === id);
      if (!current || ['format', 'baseUrl', 'model', 'apiKey'].some((key) => current[key] !== saved[key])) return;
      if (result.note) showToast(window.i18n.t(result.note), { kind: 'note', ms: 9000 });
      else if (result.warning) showToast(`${current.name}: ${window.i18n.t(result.warning)}`, { kind: 'warning', ms: 10000 });
    }).catch(() => {});
  }

  function openAiEditor(provider = {}) {
    const card = aiCard(provider, { editor: true });
    $('ai-editor-title').textContent = window.i18n.t(provider.id ? `Edit ${provider.name}` : 'Add AI');
    $('ai-editor-body').replaceChildren(card);
    $('ai-editor').showModal();
    card.elements.name.focus();
  }
  $('ai-editor-close').onclick = () => $('ai-editor').close();
  $('ai-editor').addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    $('ai-editor').close();
  });
  $('ai-editor').addEventListener('close', () => $('ai-editor-body').replaceChildren());

  // A card moves only when held by its handle, so its text can still be selected and copied.
  function dragHandle(card, on) {
    const handle = card.querySelector('.ai-drag');
    handle.hidden = !on;
    if (!on) return;
    handle.addEventListener('pointerdown', () => { card.draggable = true; });
    const off = () => { card.draggable = false; };
    handle.addEventListener('pointerup', off);
    card.addEventListener('dragend', off);
  }

  // While a card is dragged near the top or bottom edge of the scrolling area (or past it), the area scrolls
  // slowly that way: faster the closer the pointer is to the edge. The pointer's y comes from dragover, which
  // Chromium keeps sending while the pointer stands still, so the scroll goes on without moving the mouse.
  const DRAG_EDGE = 70;        // px from the edge where the scroll starts
  const DRAG_SPEED = 5;        // px per frame at the very edge (about 300 px/s at 60 fps)
  function dragScroller(list) {
    let y = null;
    let frame = 0;
    const area = () => {
      for (let node = list.parentElement; node; node = node.parentElement) {
        const { overflowY } = getComputedStyle(node);
        if (/auto|scroll|overlay/.test(overflowY) && node.scrollHeight > node.clientHeight) return node;
      }
      return document.scrollingElement;
    };
    const step = () => {
      frame = 0;
      if (y === null) return;
      const box = area();
      const rect = box === document.scrollingElement ? { top: 0, bottom: innerHeight } : box.getBoundingClientRect();
      const top = Math.max(rect.top, 0);
      const bottom = Math.min(rect.bottom, innerHeight);
      const zone = Math.min(DRAG_EDGE, (bottom - top) / 3);
      const depth = y < top + zone ? -(top + zone - y) : y > bottom - zone ? y - (bottom - zone) : 0;
      if (!depth) return;
      const speed = Math.max(1, Math.round(DRAG_SPEED * Math.min(1, Math.abs(depth) / zone)));
      const was = box.scrollTop;
      box.scrollTop += Math.sign(depth) * speed;
      if (box.scrollTop !== was) frame = requestAnimationFrame(step);
    };
    return {
      move(clientY) { y = clientY; if (!frame) frame = requestAnimationFrame(step); },
      stop() { y = null; cancelAnimationFrame(frame); frame = 0; },
    };
  }

  // The saved AIs and Multi AIs are put in order by dragging their rows; the chat's AI menu follows that order.
  function sortable(list, save) {
    let dragged = null;
    let before = '';
    const scroller = dragScroller(list);
    // On the whole window: the pointer may leave the list (over a header or past the window's edge) to scroll.
    document.addEventListener('dragover', (event) => { if (dragged) scroller.move(event.clientY); });
    const order = () => [...list.children].map((card) => card.dataset.id).filter(Boolean);
    list.addEventListener('dragstart', (event) => {
      const card = event.target.closest?.('.ai-card');
      if (!card?.draggable || card.parentElement !== list) return;
      dragged = card;
      before = order().join();
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', card.dataset.id);
      requestAnimationFrame(() => card.classList.add('dragging'));   // the drag image is taken before the dimming
    });
    list.addEventListener('dragover', (event) => {
      if (!dragged) return;
      event.preventDefault();
      const over = event.target.closest?.('.ai-card');
      if (!over || over === dragged || over.parentElement !== list || !over.dataset.id) return;
      const box = over.getBoundingClientRect();
      if (event.clientY > box.top + box.height / 2) over.after(dragged); else over.before(dragged);
    });
    list.addEventListener('drop', (event) => { if (dragged) event.preventDefault(); });
    list.addEventListener('dragend', async () => {
      scroller.stop();
      if (!dragged) return;
      dragged.classList.remove('dragging');
      dragged = null;
      const ids = order();
      if (ids.join() === before) return;
      const result = await save(ids);
      if (result?.error) return showToast(result.error, { kind: 'warning' });
      state.settings = result.settings;
      renderAiSelect();
    });
  }
  sortable($('ai-list'), (ids) => window.desk.orderProviders(ids));
  sortable($('multi-list'), (ids) => window.desk.orderMultis(ids));

  $('use-last-model').onchange = async (event) => {
    state.settings.useLastModel = await window.desk.setUseLastModel(event.target.checked);
    if (!active() && !chosenDraftProvider()) {
      state.draft.provider = newChatProvider();
      state.draft.thinking = thinkingFor(state.draft.provider);
      renderAiSelect();
    }
  };
  function renderAiList() {
    $('use-last-model').checked = !!state.settings.useLastModel;
    requestAnimationFrame(alignAccountActions);       // widths are 0 while the tab is hidden
    // The accounts as last seen, at once: asking Claude Code and Codex takes a moment, and the tab jumped when the
    // Anthropic card appeared and Codex's "Not signed in" turned into the signed-in row.
    const claude = knownAccount('claude');
    if (claude) applyClaudeAccount(claude);
    const codex = knownAccount('codex');
    if (codex && !codexAccountBusy && !codexAccountState.loggedIn && !codexAccountState.pending) renderCodexAccount(codex);
    $('ai-list').replaceChildren(...state.settings.providers.map((p) => aiCard(p)));
    updateMultiTab();
    showClaudeAccount();
    showCodexAccount();
  }


  // ChatGPT sign-in is owned by the bundled Codex process, including its localhost
  // callback. The renderer receives account metadata only, never OAuth URLs or tokens.
  let codexAccountState = { loggedIn: false, pending: false };
  let codexAccountBusy = false;
  let codexAccountRevision = 0;
  // "(added)" after a model that already has an AI, in the Claude and Codex model lists.
  const addedMark = (check) => (check.disabled ? [el('span', 'claude-model-added', escapeHtml(window.i18n.t('(added)')))] : []);
  let codexModelsRevision = 0;
  let codexModelsSaving = false;
  function closeCodexModels() {
    ++codexModelsRevision;
    $('codex-models').hidden = true;
    $('codex-models-add').disabled = true;
    $('codex-models-list').replaceChildren();
  }
  function syncCodexProviders(result) {
    if (!result.settings) return;
    state.settings = result.settings;
    if (!canChat(state.draft.provider)) state.draft.provider = state.settings.activeProvider;
    showServer();
    renderAiList();
    renderMultiList();
    renderAiSelect();
  }
  // The last status read for an account (signed in, email, plan), kept on this computer for the next start.
  const knownAccount = (name) => {
    try { return JSON.parse(localStorage.getItem(`account:${name}`) || 'null'); } catch { return null; }
  };
  const rememberAccount = (name, status) => {
    try { localStorage.setItem(`account:${name}`, JSON.stringify({ loggedIn: !!status.loggedIn, email: status.email || '', plan: status.plan || '' })); } catch { /* not kept */ }
  };
  // "Signed in · email" and the plan in a column of its own width, so both accounts' emails end at the same place.
  function showSignedIn(label, status) {
    const plan = el('span', 'account-plan');
    plan.textContent = status.plan ? `· ${status.plan}` : '';
    label.replaceChildren([window.i18n.t('Signed in'), status.email].filter(Boolean).join(' · '), plan);
  }
  function renderCodexAccount(status = codexAccountState) {
    codexAccountState = status;
    const label = $('codex-account-state');
    label.classList.toggle('on', !!status.loggedIn);
    if (!status.pending && !status.error) rememberAccount('codex', status);
    if (status.loggedIn) showSignedIn(label, status);
    else label.textContent = window.i18n.t(status.pending ? 'Complete sign-in in your browser…' : 'Not signed in');
    $('codex-signin').hidden = !!status.loggedIn || !!status.pending;
    $('codex-signout').hidden = !status.loggedIn;
    $('codex-cancel').hidden = !status.pending;
    $('codex-add-ai').hidden = !status.loggedIn;
    for (const id of ['codex-signin', 'codex-signout', 'codex-cancel', 'codex-add-ai']) $(id).disabled = codexAccountBusy || codexModelsSaving;
    if (!status.loggedIn) closeCodexModels();
    alignAccountActions();
    $('codex-account-error').hidden = !status.error;
    $('codex-account-error').textContent = status.error ? window.i18n.t(status.error) : '';
  }
  async function showCodexAccount() {
    const revision = ++codexAccountRevision;
    const status = await window.desk.codexAccount.status().catch(() => ({ error: 'Could not read the Codex account. Please try again.' }));
    if (revision === codexAccountRevision && !codexAccountBusy) renderCodexAccount(status);
  }
  window.desk.codexAccount.onChanged(status => {
    ++codexAccountRevision;
    renderCodexAccount(status);
    syncCodexProviders(status);
  });
  async function codexAccountAction(action) {
    if (codexAccountBusy) return;
    codexAccountBusy = true;
    const revision = ++codexAccountRevision;
    renderCodexAccount({ ...codexAccountState, error: '' });
    try {
      const result = await window.desk.codexAccount[action]();
      const unchanged = revision === codexAccountRevision;
      syncCodexProviders(result);
      if (!unchanged) return;
      if (result.error || result.ok === false) renderCodexAccount({ ...codexAccountState, error: result.error || 'ChatGPT sign-in failed or was cancelled. Please try again.' });
      else if (result.status) renderCodexAccount(result.status);
      else renderCodexAccount({ ...codexAccountState, pending: result.pending === true, error: '' });
    } catch {
      if (revision === codexAccountRevision) renderCodexAccount({ ...codexAccountState, error: 'Could not read the Codex account. Please try again.' });
    } finally {
      codexAccountBusy = false;
      renderCodexAccount();
    }
  }
  $('codex-signin').onclick = () => codexAccountAction('login');
  $('codex-cancel').onclick = () => codexAccountAction('cancel');
  $('codex-signout').onclick = () => codexAccountAction('logout');
  $('codex-add-ai').onclick = async () => {
    if (codexModelsSaving || !codexAccountState.loggedIn) return;
    if (!$('codex-models').hidden) return closeCodexModels();
    const revision = ++codexModelsRevision;
    const list = $('codex-models-list');
    $('codex-models').hidden = false;
    $('codex-models-add').disabled = true;
    list.replaceChildren(el('span', 'hint', escapeHtml(window.i18n.t('Loading models…'))));
    const models = await window.desk.codexAccount.models().catch(() => ({ error: 'Could not get the model list from Codex.' }));
    if (revision !== codexModelsRevision || !codexAccountState.loggedIn) return;
    if (!Array.isArray(models)) return list.replaceChildren(el('span', 'error', escapeHtml(window.i18n.t(models.error || 'Could not get the model list from Codex.'))));
    if (!models.length) return list.replaceChildren(el('span', 'hint', escapeHtml(window.i18n.t('Codex did not offer any models for this account.'))));
    const taken = new Set(state.settings.providers.filter(p => p.format === 'codex').map(p => p.contextWindow === LONG_WINDOW ? `${p.model}@828k` : p.model));
    // Models that already have an AI stay in the list, ticked, greyed and marked "(added)", as in the Claude list.
    list.replaceChildren(...models.map(model => {
      const label = el('label', 'claude-model');
      const check = el('input');
      check.type = 'checkbox';
      check.value = model.value;
      check.checked = check.disabled = taken.has(model.value);
      check.onchange = () => { $('codex-models-add').disabled = !list.querySelector('input:checked:not(:disabled)'); };
      label.title = model.description || model.value;
      label.append(check, el('span', 'claude-model-name', escapeHtml(model.name)), ...(model.window ? [windowHelp(model)] : []), ...addedMark(check),
        el('span', 'claude-model-detail', escapeHtml([model.isDefault && window.i18n.t('Default'), model.description].filter(Boolean).join(' · '))));
      return label;
    }));
  };
  $('codex-models-cancel').onclick = () => { if (!codexModelsSaving) closeCodexModels(); };
  $('codex-models-add').onclick = async () => {
    if (codexModelsSaving || !codexAccountState.loggedIn) return;
    const selected = [...$('codex-models-list').querySelectorAll('input:checked:not(:disabled)')].map(check => check.value);
    if (!selected.length) return showToast('Tick the models to add');
    codexModelsSaving = true;
    $('codex-models-add').disabled = true;
    $('codex-models-cancel').disabled = true;
    renderCodexAccount();
    try {
      const result = await window.desk.codexAccount.addModels(selected);
      if (result.error || !result.ok) {
        showToast(window.i18n.t(result.error || 'Could not add the Codex models.'), { kind: 'warning' });
        return;
      }
      closeCodexModels();
      syncCodexProviders(result);
      if (result.added?.length) showToast(`Added: ${result.settings.providers.filter(p => result.added.includes(p.id)).map(p => p.name).join(', ')}`);
    } catch {
      showToast('Could not add the Codex models.', { kind: 'warning' });
    } finally {
      codexModelsSaving = false;
      $('codex-models-cancel').disabled = false;
      $('codex-models-add').disabled = !codexAccountState.loggedIn || !$('codex-models-list').querySelector('input:checked:not(:disabled)');
      renderCodexAccount();
    }
  };

  // Anthropic account (Settings → AI): shown once Claude Code is signed in - by `claude auth login` in the panel's
  // terminal (main.js notices it) or anywhere else with the same config. There is no sign-in button here: Model Loom
  // only asks Claude Code whether someone is signed in, and offers the account's models as AIs.
  async function showClaudeAccount() {
    const status = await window.desk.claudeAccount.status().catch(() => null);
    if (status) rememberAccount('claude', status);
    applyClaudeAccount(status || { loggedIn: false });
  }
  // Both accounts' buttons take the width of the wider set (Copy command vs Sign in with ChatGPT), so their
  // "Not signed in" / "Signed in · …" texts end at the same place.
  function alignAccountActions() {
    const sets = [...document.querySelectorAll('.claude-account-actions')];
    for (const set of sets) set.style.minWidth = '';
    const widest = Math.max(...sets.map((set) => set.offsetWidth));
    if (widest > 0) for (const set of sets) set.style.minWidth = `${widest}px`;
  }
  // The card is always there (no jump when the answer comes): signed in it offers Add models… and Sign out, else
  // Copy command, which puts `claude auth login` on the clipboard for the terminal panel.
  function applyClaudeAccount(status) {
    state.claudeSignedIn = !!status.loggedIn;
    const label = $('claude-account-state');
    label.classList.toggle('on', !!status.loggedIn);
    if (status.loggedIn) showSignedIn(label, status);
    else label.textContent = window.i18n.t('Not signed in');
    $('claude-copy-login').hidden = !!status.loggedIn;
    $('claude-add-ai').hidden = !status.loggedIn;
    $('claude-signout').hidden = !status.loggedIn;
    if (!status.loggedIn) $('claude-models').hidden = true;
    alignAccountActions();
    updateAiSetup();
  }
  $('claude-copy-login').onclick = async () => {
    const command = await window.desk.claudeAccount.copyLogin().catch(() => '');
    if (command) showToast(window.i18n.t('Command copied. Paste it in the terminal panel and press Enter.'), { kind: 'note' });
    else showToast(window.i18n.t('Could not copy the command.'), { kind: 'warning' });
  };
  window.desk.claudeAccount.onCreditsOnly((marks) => {
    if (!state.settings) return;
    state.settings.creditsOnlyModels = marks;
    renderAiSelect();
  });
  // An alias (opus) now means a newer version, so main.js renamed the AI that uses it.
  window.desk.claudeAccount.onRenamed((providers) => {
    if (!state.settings) return;
    state.settings.providers = providers;
    if ($('settings-dialog').open) renderAiList();
    renderAiSelect();
  });
  window.desk.claudeAccount.onSignedIn((status) => {
    state.claudeSignedIn = true;
    if (state.settings) state.settings.creditsOnlyModels = {};
    renderAiSelect();
    updateAiSetup();
    rememberAccount('claude', status);
    applyClaudeAccount(status);
    showToast(`Anthropic account added${status.email ? `: ${status.email}` : ''}. Add its models in Settings → AI.`, { kind: 'note', ms: 9000 });
  });
  // Signed out (claude auth logout in the terminal, or Sign out here): the account block goes, and its plan's limits
  // with it (main.js asks again).
  // main.js removed the account's AIs (result.settings): the list, the menu under the chat box and new chats follow.
  function signedOut(result = {}) {
    state.claudeSignedIn = false;
    if (result.settings) state.settings = result.settings;
    if (!canChat(state.draft.provider)) state.draft.provider = state.settings.activeProvider;
    rememberAccount('claude', { loggedIn: false });
    applyClaudeAccount({ loggedIn: false });
    if ($('settings-dialog').open) renderAiList();
    renderAiSelect();
    updateAiSetup();
    refreshUsage();
    showToast(result.removed ? 'Signed out of the Anthropic account. Its AIs were removed from the list.' : 'Signed out of the Anthropic account.', { kind: 'note', ms: 9000 });
  }
  window.desk.claudeAccount.onSignedOut(signedOut);
  $('claude-signout').onclick = async () => {
    $('claude-signout').disabled = true;
    const result = await window.desk.claudeAccount.logout().catch((error) => ({ ok: false, error: error.message }));
    $('claude-signout').disabled = false;
    if (result.ok) signedOut(result);
    else showToast(`Could not sign out: ${window.i18n.t(result.error || '')}`, { kind: 'warning' });
  };
  // Add models…: the models Claude Code offers the account, ticked to become AIs at once (one per model, named
  // after it). Models that already have an AI are shown ticked and greyed.
  $('claude-add-ai').onclick = async () => {
    const box = $('claude-models');
    if (!box.hidden) return (box.hidden = true);
    const list = $('claude-models-list');
    list.replaceChildren(el('span', 'hint', escapeHtml(window.i18n.t('Loading models…'))));
    box.hidden = false;
    const models = await window.desk.claudeAccount.models();
    if (!Array.isArray(models)) return list.replaceChildren(el('span', 'error', escapeHtml(`${window.i18n.t('Could not get the list from Claude Code')}: ${models.error}`)));
    const taken = new Set(state.settings.providers.map(claudeModelOf).filter(Boolean));
    const row = (m) => {
      const label = el('label', 'claude-model');
      const check = el('input');
      check.type = 'checkbox';
      check.value = m.value;
      check.checked = check.disabled = taken.has(m.value);
      check.dataset.name = m.value === 'default' ? 'Claude' : `Claude ${m.name}`;
      label.title = [m.description, m.resolved].filter(Boolean).join(' · ');
      const credits = m.credits ? [el('span', 'claude-model-credits', escapeHtml(window.i18n.t('Requires usage credits')))] : [];
      label.append(check, el('span', 'claude-model-name', escapeHtml(m.value === 'default' ? `${m.name} · ${m.description.split(' · ')[0]}` : m.name)), ...credits, ...addedMark(check),
        el('span', 'claude-model-detail', escapeHtml(m.value === 'default' ? '' : m.description)));
      return label;
    };
    // "Default (recommended)" names the same model as one of the aliases (e.g. Opus): show that model once.
    // The alias row stays; an AI already added as the default counts as having it.
    const recommended = models.find((m) => m.value === 'default');
    const twin = recommended?.resolved && models.find((m) => m !== recommended && !m.value.startsWith('claude-') && m.resolved === recommended.resolved);
    if (twin && taken.has('default')) taken.add(twin.value);
    const aliases = models.filter((m) => !m.value.startsWith('claude-') && !(twin && m === recommended));
    const fixed = models.filter((m) => m.value.startsWith('claude-'));
    list.replaceChildren(...aliases.map(row), ...(fixed.length ? [el('span', 'claude-models-heading', escapeHtml(window.i18n.t('Fixed versions'))), ...fixed.map(row)] : []));
  };
  $('claude-models-cancel').onclick = () => { $('claude-models').hidden = true; };
  $('claude-models-add').onclick = async () => {
    const picked = [...$('claude-models-list').querySelectorAll('input:checked:not(:disabled)')];
    if (!picked.length) return showToast('Tick the models to add');
    for (const check of picked) {
      const result = await window.desk.saveProvider({ name: check.dataset.name, baseUrl: '', apiKey: '', model: check.value === 'default' ? '' : check.value });
      if (result.error) return showToast(result.error, { kind: 'warning' });
      state.settings = result.settings;
    }
    // The first AI of an empty list is the default; new chats start with it.
    if (!canChat(state.draft.provider)) state.draft.provider = state.settings.activeProvider;
    $('claude-models').hidden = true;
    renderAiList();
    renderAiSelect();
    refreshUsage();                               // the plan's limits at the ring for the new AIs
    showToast(`Added: ${picked.map((check) => check.dataset.name).join(', ')}`);
  };
  $('ai-add').onclick = () => openAiEditor();
  for (const button of document.querySelectorAll('#settings-dialog [data-close]')) button.onclick = () => $('settings-dialog').close();

  // ---------------------------------------------------------------- Multi AI (Settings → Multi AI)

  // The tab opens once there are two AIs to join.
  function updateMultiTab() {
    const tab = $('multi-tab');
    tab.disabled = state.settings.providers.length < 2;
    tab.title = tab.disabled ? 'Add a second AI in the AI tab first' : 'Join several AIs in one chat';
  }

  let multiRoles = null;   // { roles: [{ id, label, owns }], customTemplate }
  let multiRules = [];     // Settings → Rules, read each time the tab opens
  const roleLabel = (id) => multiRoles?.roles.find((r) => r.id === id)?.label || id;
  // The Code planner role in advisor mode shows as its own main role, Advisor.
  const memberRoleLabel = (id, planMode) => (id === 'code-planning' && planMode === 'advisor' ? 'Advisor' : roleLabel(id));
  // The main roles of a Multi AI team: [id, label, what it does on hover].
  const MAIN_ROLES = [
    ['planning', 'Planner', 'Planner leads the chat and coordinates: splits the request into steps, gives each step to the AI with that role, checks the results and puts them together. Steps of the roles it holds itself (code, tests, …) it does itself. One AI per team, instead of Leader.'],
    ['leader', 'Leader', 'Leader leads the chat and works on its own, like a single AI: code, files, commands, tests. It makes no plan up front and asks the other AIs to do the work of the roles chosen for them (images, video, speech, music, …) when the work needs it. One AI per team, instead of Planner.'],
    ['advisor', 'Advisor', 'Advisor does not lead the chat. Any AI of the team, and the lead too, asks it before substantive work, when stuck, when changing approach and before it reports. When both AIs are Claude models on the same account, this is Claude\'s own advisor tool. For any other pair Model Loom runs the advisor: it forwards the whole transcript with the newest pictures, and asks for a strict final check only on risky work (parsers, data, security). The advisor never edits files. One AI per team, works with Planner or Leader.'],
  ];
  // Loom: the team modes, right of the main roles. Every AI of the team holds the mode, one of them the Leader.
  const WEAVE_TEXT = ['On every message, all the AIs start at once and each makes its own full version: the Leader in the project, the others in their own copies of it, with code and checks. Then the Leader gets the differences and the other versions, and joins the better solutions of all.',
    'Unlike the main roles, where one AI decides, here all the AIs work on the task together: costlier per message, because each builds the whole task, and the Leader may wait for a slower AI at the end. For research, analysis, hard decisions and code that must be right.',
    'Two or more AIs: one is the Leader, and every AI of the team gets Weave.'];

  const SPLIT_TEXT = ['For large tasks, the Leader divides the work by files and writes down how the parts meet; then all the AIs build at the same time, each only in its own files, and the Leader joins the parts and checks the whole.',
    'Faster when the parts are independent; small tasks the Leader does alone.'];
  // The Loom modes: [role id, label, what it does]. A team has one of them at most.
  const LOOM_MODES = [['weave', 'Weave', WEAVE_TEXT], ['split', 'Split', SPLIT_TEXT]];
  // Loom (Weave, Split) is not ready: hidden from the role menu, code kept. Set true to show it again.
  const LOOM_VISIBLE = false;

  // The (?) after a Multi AI's name in Settings → Multi AI: on hover, each AI of the team with its roles (names only)
  // and where it answers from, its model. The note is fixed to the window: the list would clip it.
  function teamHelp(multi) {
    const help = el('span', 'model-help team-help');
    help.tabIndex = 0;
    help.setAttribute('aria-label', window.i18n.t('The AIs of this team and their roles'));
    const note = el('span', 'model-help-note team-help-note');
    for (const member of multi.members) {
      const provider = state.settings.providers.find((p) => p.id === member.provider);
      const item = el('span', 'team-help-member');
      const roles = [...(member.roles || []).map((id) => memberRoleLabel(id, member.planMode)), ...(member.custom ? ['Custom'] : [])];
      item.append(el('span', 'team-help-name', `<b>${escapeHtml(providerName(member.provider) || member.provider)}</b>${roles.length ? ` – ${escapeHtml(roles.join(', '))}` : ''}`));
      if (provider) item.append(el('span', 'team-help-source', escapeHtml([aiSource(provider), provider.model].filter(Boolean).join(' · '))));
      if (member.rules?.length) item.append(el('span', 'team-help-source', escapeHtml(`${member.rules.length} ${member.rules.length === 1 ? 'rule' : 'rules'}`)));
      note.append(item);
    }
    if (multi.notes) {
      const item = el('span', 'team-help-member');
      item.append(el('span', 'team-help-name', '<b>Notes</b>'), el('span', 'notes-text', escapeHtml(multi.notes)));
      note.append(item);
    }
    help.append(el('span', 'model-help-mark', '?'), note);
    placeHelp(help, note);
    return help;
  }

  // The (?) after a team's name in the AI menu: its notes only. It sits in the menu's row, so a click on it picks nothing.
  function notesHelp(notes) {
    const help = el('span', 'model-help team-help menu-notes');
    const note = el('span', 'model-help-note team-help-note');
    note.append(el('span', 'notes-text', escapeHtml(notes)));
    help.append(el('span', 'model-help-mark', '?'), note);
    help.onclick = (event) => event.stopPropagation();
    // Beside the menu, so it covers no row; the wheel over the mark scrolls a long note.
    help.addEventListener('mouseenter', () => requestAnimationFrame(() => {
      const menu = help.closest('.menu')?.getBoundingClientRect();
      if (!menu) return;
      const left = menu.left - 14;
      const right = window.innerWidth - menu.right - 14;
      note.style.maxWidth = `${Math.min(380, Math.max(left, right))}px`;
      const width = Math.ceil(note.getBoundingClientRect().width);      // as wide as its text, up to the limit
      note.style.left = `${left >= width ? menu.left - 6 - width : menu.right + 6}px`;
      note.style.top = `${Math.max(8, Math.min(help.getBoundingClientRect().top - 8, window.innerHeight - note.offsetHeight - 8))}px`;
    }));
    help.addEventListener('wheel', (event) => {
      if (note.scrollHeight <= note.clientHeight) return;
      event.preventDefault();
      note.scrollTop += event.deltaY;
    }, { passive: false });
    return help;
  }

  // Puts the note of a (?) under its mark, or above it when the window ends first; inside the window sideways.
  function placeHelp(help, note) {
    const place = () => {
      const mark = help.getBoundingClientRect();
      note.style.maxWidth = `${Math.min(380, window.innerWidth - 16)}px`;
      const width = Math.ceil(note.getBoundingClientRect().width);      // as wide as its text, up to the limit
      note.style.left = `${Math.max(8, Math.min(mark.left - 8, window.innerWidth - width - 8))}px`;
      note.style.top = `${mark.bottom + 6}px`;
      note.style.maxHeight = '';
      const height = note.offsetHeight;
      if (mark.bottom + 6 + height > window.innerHeight - 8 && mark.top - 6 - height >= 8) note.style.top = `${mark.top - 6 - height}px`;
    };
    help.addEventListener('mouseenter', () => requestAnimationFrame(place));
    help.addEventListener('focus', () => requestAnimationFrame(place));
  }

  // One card per Multi AI: its name, then every AI with a checkbox (in the team) and its roles: a menu of
  // checkboxes with Custom at the end, which opens a field for the AI's own rules.
  // In the Settings list a Multi AI is a summary row; Create and Edit open it in its own window (openMultiEditor),
  // where all the AIs, their roles and rules fit.
  function multiCard(multi = {}, { editor = false } = {}) {
    const card = el('form', 'ai-card');
    card.innerHTML = `
      <div class="ai-summary">
        <span class="ai-drag" title="Drag to reorder" aria-hidden="true"></span>
        <div class="ai-summary-text">
          <span class="ai-summary-name"></span>
          <span class="ai-summary-detail"></span>
        </div>
        <span class="ai-active" data-role="active-summary" hidden>Default</span>
        <button type="button" class="ghost small" data-role="make-default" hidden>Make default</button>
        <button type="button" class="ghost small" data-role="edit">Edit</button>
      </div>
      <div class="ai-fields">
        <p class="multi-warning" data-role="media-warning" hidden>Attention: images, video, speech, speech recognition, music and audio editing need a text model that plans the work and asks for the files. Give the Planner role to a text model. If the model with a media role cannot work with text, add a separate text model to the team as the Planner.</p>
        <label>Name<input name="name" type="text" placeholder="e.g. Site builder" required></label>
        <span class="multi-members-label">AIs and their roles</span>
        <div class="multi-members"></div>
        <p class="error" data-role="error" hidden></p>
        <div class="ai-card-actions">
          <button type="button" class="ghost small multi-notes" data-role="notes">Add notes</button>
          <button type="button" class="ghost small danger" data-role="remove">Delete</button>
          ${multi.id || editor ? '<button type="button" class="ghost small" data-role="cancel">Cancel</button>' : ''}
          <button type="submit" class="primary small">Save</button>
        </div>
      </div>`;
    const members = card.querySelector('.multi-members');
    const done = () => { if (editor) $('multi-editor').close(); };
    const rows = [];

    // A team can be the default for new chats like an AI; the Default mark moves to it.
    const isDefault = !!multi.id && MULTI + multi.id === state.settings.activeProvider;
    card.querySelector('[data-role="active-summary"]').hidden = !isDefault;
    const makeDefault = card.querySelector('[data-role="make-default"]');
    makeDefault.hidden = !multi.id || isDefault;
    makeDefault.onclick = async () => {
      const result = await window.desk.selectProvider(MULTI + multi.id);
      if (result.error) return showToast(result.error);
      state.settings = result.settings;
      if (!active()) state.draft.provider = MULTI + multi.id;
      chooseDraftProvider('');
      showServer();
      renderAiList();
      renderMultiList();
      renderAiSelect();
    };

    const memberRow = (provider) => {
      const saved = multi.members?.find((m) => m.provider === provider.id);
      const row = el('div', 'multi-member');
      row.innerHTML = `
        <div class="multi-member-row">
          <label class="check"><input type="checkbox" data-role="on"> <b></b> <span class="multi-member-model"></span> <span class="multi-lead" hidden>leads</span></label>
          <button type="button" class="ghost small multi-roles-button" data-role="roles"></button>
        </div>
        <div class="multi-roles-menu" hidden></div>
        <label class="multi-custom" hidden>Custom rules<textarea rows="4" spellcheck="false"></textarea></label>`;
      row.querySelector('b').textContent = provider.name;
      row.querySelector('.multi-member-model').textContent = provider.model || '';
      const on = row.querySelector('[data-role="on"]');
      const button = row.querySelector('[data-role="roles"]');
      const menu = row.querySelector('.multi-roles-menu');
      const customBox = row.querySelector('.multi-custom');
      const custom = customBox.querySelector('textarea');
      custom.placeholder = multiRoles.customTemplate;
      custom.value = saved?.custom || '';
      // Main roles first, in their own section: Planner or Leader leads the chat (one AI per team), Advisor is the
      // Code planner in advisor mode (one AI per team, may sit with either). Hovering a role or the ⓘ explains them.
      const savedAdvisor = saved?.planMode === 'advisor' && !!saved?.roles.includes('code-planning');
      const roleBox = (id, label, title, checked) => {
        const wrap = el('label', 'multi-main-role');
        wrap.title = title;
        const box = el('input');
        box.type = 'checkbox';
        box.value = id;
        box.checked = checked;
        wrap.append(box, document.createTextNode(label));
        return { wrap, box };
      };
      const mainHeading = el('span', 'multi-roles-heading', 'Main role');
      // A popover of its own on hover or focus: the native title tooltip came late or not at all.
      const infoMark = (name, items) => {
        const info = el('span', 'multi-main-info', '?');
        info.tabIndex = 0;
        info.setAttribute('aria-label', name);
        const pop = el('span', 'multi-main-pop');
        for (const [, label, text] of items) {
          const item = el('span', 'multi-main-pop-item');
          item.append(el('b', '', label), ...[text].flat().map((line) => el('span', '', line)));
          pop.append(item);
        }
        info.append(pop);
        return info;
      };
      mainHeading.append(' ', infoMark('What the main roles do', MAIN_ROLES));
      const top = el('div', 'multi-roles-top');
      const mainBox = el('div', 'multi-roles-main');
      mainBox.append(mainHeading, el('p', 'multi-main-hint', 'Planner or Leader: only one AI per team. Advisor: only one AI per team, works with either.'));
      const main = MAIN_ROLES.map(([id, label, title]) => {
        const item = roleBox(id, label, title, id === 'advisor' ? savedAdvisor : !!saved?.roles.includes(id));
        mainBox.append(item.wrap);
        return item.box;
      });
      const loomBox = el('div', 'multi-loom');
      const loomHeading = el('span', 'multi-roles-heading', 'Loom');
      loomHeading.append(' ', infoMark('What the Loom modes do', LOOM_MODES));
      loomBox.append(loomHeading, el('p', 'multi-main-hint', 'Weave or Split: only one mode per team, for every AI in it.'));
      const modes = {};   // mode id → its checkbox
      for (const [id, label, text] of LOOM_MODES) {
        const item = roleBox(id, label, text.join(' '), !!saved?.roles.includes(id));
        loomBox.append(item.wrap);
        modes[id] = item.box;
      }
      if (LOOM_VISIBLE) top.append(mainBox, loomBox);
      else { top.classList.add('no-loom'); top.append(mainBox); }
      menu.append(top);
      const advisorBox = main.find((box) => box.value === 'advisor');
      menu.append(el('hr'), el('span', 'multi-roles-heading', 'Other roles'));
      const checks = [...main.filter((box) => box !== advisorBox), ...Object.values(modes), ...multiRoles.roles.filter((role) => !modes[role.id] && !MAIN_ROLES.some(([id]) => id === role.id)).map((role) => {
        const item = roleBox(role.id, role.label, role.owns, role.id === 'code-planning' ? !!saved?.roles.includes(role.id) && !savedAdvisor : !!saved?.roles.includes(role.id));
        menu.append(item.wrap);
        return item.box;
      })];
      menu.append(el('hr'));
      const customLabel = el('label');
      const customCheck = el('input');
      customCheck.type = 'checkbox';
      customCheck.checked = !!saved?.custom;
      customLabel.append(customCheck, document.createTextNode('Custom…'));
      menu.append(customLabel);
      // Rules from Settings → Rules for this AI only, in full; a rule that is off in the library works here too.
      // Rules marked Always already reach every AI and are not offered.
      const ruleChecks = multiRules.filter((rule) => !rule.always).map((rule) => {
        const label = el('label');
        label.title = rule.description || rule.name;
        const box = el('input');
        box.type = 'checkbox';
        box.value = rule.id;
        box.checked = !!saved?.rules?.includes(rule.id);
        label.append(box, document.createTextNode(rule.name));
        return { label, box };
      });
      if (ruleChecks.length) {
        menu.append(el('hr'), el('span', 'multi-roles-heading', 'Rules for this AI'), ...ruleChecks.map((r) => r.label));
      }
      // Override thinking: this AI always works at the chosen level; empty follows the chat's Thinking.
      const thinking = el('select', 'multi-thinking');
      for (const [level, text] of [['', 'As in the chat'], ['low', 'Thinking: Low'], ['medium', 'Thinking: Medium'], ['high', 'Thinking: High'], ['extra', 'Thinking: Extra']]) {
        const option = el('option', '', text);
        option.value = level;
        thinking.append(option);
      }
      thinking.value = saved?.thinking || '';
      menu.append(el('hr'), el('span', 'multi-roles-heading', 'Override thinking'), thinking);
      // Apply folds the menu once a role is chosen, so it no longer covers the other AIs.
      const apply = el('button', 'primary small', 'Apply');
      apply.type = 'button';
      apply.onclick = () => {
        menu.hidden = true;
        button.focus();
      };
      menu.append(el('div', 'multi-roles-actions'));
      menu.lastChild.append(apply);

      // Advisor is saved as the Code planner role in advisor mode.
      const value = () => ({
        provider: provider.id,
        roles: [...checks.filter((box) => box.checked).map((box) => box.value), ...(advisorBox.checked ? ['code-planning'] : [])],
        custom: customCheck.checked ? custom.value.trim() : '',
        rules: ruleChecks.filter((r) => r.box.checked).map((r) => r.box.value),
        thinking: thinking.value,
        ...(advisorBox.checked ? { planMode: 'advisor' } : {}),
      });
      const update = () => {
        const { roles, rules, planMode } = value();
        const names = [...roles.map((id) => memberRoleLabel(id, planMode)), ...(customCheck.checked ? ['Custom'] : []), ...(rules.length ? [`${rules.length} ${rules.length === 1 ? 'rule' : 'rules'}`] : []), ...(thinking.value ? [thinking.selectedOptions[0].textContent] : [])];
        button.textContent = names.length ? names.join(', ') : 'Choose roles';
        button.disabled = !on.checked;
        row.classList.toggle('off', !on.checked);
        customBox.hidden = !on.checked || !customCheck.checked;
        if (!on.checked) menu.hidden = true;
        apply.disabled = !roles.length && !customCheck.checked;
        apply.title = apply.disabled ? 'Choose at least one role' : '';
        updateLead();
      };
      on.checked = !!saved;
      // An AI that joins a Weave or Split team gets its mode, and only that one.
      on.onchange = () => {
        const mate = on.checked && rows.find((r) => r.provider !== provider && r.on.checked && Object.values(r.modes).some((box) => box.checked));
        if (mate) for (const id of Object.keys(modes)) modes[id].checked = mate.modes[id].checked;
        update();
      };
      button.onclick = () => {
        for (const other of card.querySelectorAll('.multi-roles-menu')) if (other !== menu) other.hidden = true;
        menu.hidden = !menu.hidden;
        // The whole menu comes into view, above the Save bar (its scroll-margin), so no role is cut off.
        if (!menu.hidden) requestAnimationFrame(() => menu.scrollIntoView({ block: 'nearest', behavior: 'smooth' }));
      };
      for (const box of [...checks, advisorBox, ...ruleChecks.map((r) => r.box)]) box.onchange = update;
      thinking.onchange = update;
      // One lead, one code planner, one AI that looks at screenshots: such a role ticked here leaves the AI that had it, with a notice.
      const single = {};
      // Leader and Planner both lead the chat: ticking one clears both on the other AIs and the other one here.
      // Advisor and Code planner are the same role in two modes: the same rule.
      const GROUPS = [['leader', 'planning'], ['code-planning', 'advisor']];
      for (const id of ['leader', 'planning', 'code-planning', 'advisor', 'model3d-planning', 'visual-checks']) {
        const box = [...checks, advisorBox].find((check) => check.value === id);
        if (!box) continue;
        single[id] = box;
        box.onchange = () => {
          if (box.checked) {
            const group = GROUPS.find((g) => g.includes(id)) || [id];
            for (const other of rows) {
              if (other.provider === provider) continue;
              for (const each of group) {
                if (!other.single[each]?.checked) continue;
                other.single[each].checked = false;
                other.update();
                showToast(`${memberRoleLabel(each === 'advisor' ? 'code-planning' : each, each === 'advisor' ? 'advisor' : '')} moved from ${other.provider.name} to ${provider.name}`, { kind: 'note' });
              }
            }
            for (const each of group) if (each !== id && single[each]) single[each].checked = false;
          }
          update();
        };
      }
      // Weave and Split are the whole team's modes: ticking or clearing one here does the same on every AI of the team,
      // ticking one clears the other, and a team without a Leader gets this AI as its Leader.
      for (const [id, label] of LOOM_MODES) modes[id].onchange = () => {
        const { checked } = modes[id];
        if (checked) for (const other of Object.keys(modes)) if (other !== id) modes[other].checked = false;
        const others = rows.filter((r) => r.provider !== provider && r.on.checked && r.modes[id].checked !== checked);
        for (const other of others) {
          for (const each of Object.keys(modes)) other.modes[each].checked = modes[each].checked;
          other.update();
        }
        if (others.length) showToast(`${label} is ${checked ? 'on' : 'off'} for every AI of the team`, { kind: 'note' });
        if (checked && !rows.some((r) => r.on.checked && r.single.leader?.checked)) {
          single.leader.checked = true;
          single.leader.onchange();
        }
        update();
      };
      customCheck.onchange = () => {
        update();
        if (customCheck.checked) {
          menu.hidden = true;
          custom.focus();
        }
      };
      const item = { row, provider, on, value, update, single, modes, lead: row.querySelector('.multi-lead') };
      rows.push(item);
      return item;
    };

    // The lead: the AI with Leader, else the one with Planner, else the first one in the team.
    // Media roles are done by models that make files and do not chat; a text model has to lead (Planner or Leader). The
    // warning shows while no AI is the Planner, or while the Planner role sits on an AI with a media role (fine for a model
    // that does both, wrong for a media-only one).
    const MEDIA_ROLES = ['image', 'video', 'speech', 'transcription', 'audio'];
    const updateLead = () => {
      const team = rows.filter((r) => r.on.checked);
      const leads = (r) => r.value().roles.some((id) => id === 'leader' || id === 'planning');
      const lead = team.find((r) => r.value().roles.includes('leader')) || team.find(leads) || team[0];
      // "leads" shows only once the lead has one of the main roles (Planner, Leader or Advisor), not on a plain first AI.
      const main = (r) => r.value().roles.some((id) => id === 'leader' || id === 'planning') || r.value().planMode === 'advisor';
      for (const r of rows) r.lead.hidden = r !== lead || !main(r);
      const media = (r) => r.value().roles.some((id) => MEDIA_ROLES.includes(id));
      const planner = team.find(leads);
      card.querySelector('[data-role="media-warning"]').hidden = !team.some(media) || (!!planner && !media(planner));
    };

    // Saved members first, in their order, then the other AIs.
    const order = [
      ...(multi.members || []).map((m) => state.settings.providers.find((p) => p.id === m.provider)).filter(Boolean),
      ...state.settings.providers.filter((p) => !multi.members?.some((m) => m.provider === p.id)),
    ];
    for (const provider of order) members.append(memberRow(provider).row);
    const fill = () => {
      card.elements.name.value = multi.name || '';
      for (const r of rows) r.update();
    };
    fill();
    // Notes open in their own window. Its Save writes them to a saved team at once; a new team gets them with its own Save.
    let notes = multi.notes || '';
    const notesButton = card.querySelector('[data-role="notes"]');
    const showNotes = () => { notesButton.textContent = notes ? 'Edit notes' : 'Add notes'; };
    showNotes();
    notesButton.onclick = () => openNotes(notes, async (text) => {
      if (multi.id) {
        const saved = state.settings.multis.find((m) => m.id === multi.id);
        const result = await window.desk.saveMulti({ ...saved, notes: text });
        if (result.error) return result.error;
        state.settings = result.settings;
        renderMultiList();
        renderAiSelect();
      }
      notes = text;
      showNotes();
    });

    card.querySelector('.ai-summary-name').textContent = multi.name || '';
    if (multi.members?.length) card.querySelector('.ai-summary-name').append(' ', teamHelp(multi));
    // Only the team's AIs here: their roles are in the (?) note.
    card.querySelector('.ai-summary-detail').textContent = (multi.members || []).map((m) => providerName(m.provider) || m.provider).join(' · ');
    const expand = (open) => card.classList.toggle('collapsed', !open);
    expand(editor);
    card.dataset.id = multi.id || '';
    dragHandle(card, !editor && !!multi.id);
    card.querySelector('[data-role="edit"]').onclick = () => openMultiEditor(multi);
    const error = card.querySelector('[data-role="error"]');
    const fail = (text) => {
      error.textContent = text;
      error.hidden = false;
    };
    const cancel = card.querySelector('[data-role="cancel"]');
    if (cancel) cancel.onclick = done;
    card.onsubmit = async (event) => {
      event.preventDefault();
      const name = card.elements.name.value.trim();
      const result = await window.desk.saveMulti({ id: multi.id, name, notes, members: rows.filter((r) => r.on.checked).map((r) => r.value()) });
      if (result.error) return fail(result.error);
      state.settings = result.settings;
      done();
      renderMultiList();
      renderAiSelect();
      showToast(`Saved ${name}`);
    };
    card.querySelector('[data-role="remove"]').onclick = async () => {
      if (!multi.id) return done();
      if (!await askConfirm(window.i18n.t(`Delete ${multi.name}?`))) return;
      const result = await window.desk.removeMulti(multi.id);
      if (result.error) return fail(result.error);
      state.settings = result.settings;
      if (!canChat(state.draft.provider)) state.draft.provider = state.settings.activeProvider;
      done();
      showServer();
      renderAiList();
      renderMultiList();
      renderAiSelect();
    };
    return card;
  }

  // The window for a team's notes, over the editor. save(text) returns an error's text, or nothing when it is done.
  function openNotes(text, save) {
    const form = $('notes-form');
    form.elements.notes.value = text;
    $('notes-error').hidden = true;
    form.onsubmit = async (event) => {
      event.preventDefault();
      const error = await save(form.elements.notes.value.trim());
      $('notes-error').textContent = error || '';
      $('notes-error').hidden = !error;
      if (!error) $('notes-dialog').close();
    };
    $('notes-dialog').showModal();
    form.elements.notes.focus();
  }
  $('notes-cancel').onclick = () => $('notes-dialog').close();

  async function openMultiEditor(multi = {}) {
    await loadMultiChoices();
    const card = multiCard(multi, { editor: true });
    $('multi-editor-title').textContent = window.i18n.t(multi.id ? `Edit ${multi.name}` : 'New Multi AI');
    $('multi-editor-body').replaceChildren(card);
    $('multi-editor').showModal();
    card.elements.name.focus();
  }
  $('multi-editor-close').onclick = () => $('multi-editor').close();
  // The close event comes with the next drawn frame: in a covered window that can be after the editor opened again.
  $('multi-editor').addEventListener('close', () => {
    if (!$('multi-editor').open) $('multi-editor-body').replaceChildren();
  });

  async function loadMultiChoices() {
    multiRoles = multiRoles || await window.desk.multiRoles();
    const rules = await window.desk.rules.list();
    multiRules = Array.isArray(rules) ? rules : [];
  }

  async function renderMultiList() {
    await loadMultiChoices();
    $('multi-list').replaceChildren(...(state.settings.multis || []).map((m) => multiCard(m)));
  }
  $('multi-add').onclick = () => openMultiEditor();
  // A click outside a roles menu closes it.
  document.addEventListener('mousedown', (event) => {
    for (const menu of document.querySelectorAll('.multi-roles-menu:not([hidden])')) {
      if (!menu.parentElement.contains(event.target)) menu.hidden = true;
    }
  });

  // ---------------------------------------------------------------- skills and rules

  // One list UI for both tabs: toggle, edit, create, move to Trash, import from Cline. Every call to
  // the main process returns the new list, { items, imported, skipped }, or { error }.
  // A file name for a skill or rule from what the user typed: lowercase, Cyrillic spelled in Latin letters,
  // anything else between words becomes a dash.
  const TRANSLIT = {
    а: 'a', б: 'b', в: 'v', г: 'h', ґ: 'g', д: 'd', е: 'e', є: 'ie', ж: 'zh', з: 'z', и: 'y', і: 'i', ї: 'i', й: 'i',
    к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'kh', ц: 'ts', ч: 'ch',
    ш: 'sh', щ: 'shch', ь: '', ю: 'iu', я: 'ia', ы: 'y', э: 'e', ё: 'io', ъ: '',
  };
  const slugName = (name) => [...name.toLowerCase()].map((c) => TRANSLIT[c] ?? c).join('').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

  function library(kind, api, { noun, empty, idFor }) {
    const panel = document.querySelector(`.library[data-panel=${kind}]`);
    const part = (role) => panel.querySelector(`[data-role="${role}"]`);
    let editing = null;

    const message = (text, isError) => {
      part('message').hidden = !text;
      part('message').textContent = text || '';
      part('message').classList.toggle('error', !!isError);
    };

    const apply = (result, success) => {
      if (result?.error) {
        message(result.error, true);
        return false;
      }
      render(Array.isArray(result) ? result : result.items || result.skills);
      message(success || '');
      return true;
    };

    // The editor replaces the list, and the list's own buttons step aside while it is open.
    const showEditor = (open) => {
      part('editor').hidden = !open;
      part('list').hidden = open;
      panel.classList.toggle('editing', open);
    };

    // Creating works like editing: the list steps aside and only the name field is shown.
    const showCreator = (open) => {
      part('new-row').hidden = !open;
      part('list').hidden = open;
      panel.classList.toggle('creating', open);
    };

    async function load() {
      showCreator(false);
      showEditor(false);
      apply(await api.list());
    }

    function render(items) {
      if (!items.length) {
        part('list').replaceChildren(el('li', 'skills-empty', empty));
        return;
      }
      const header = el('li', 'skill skill-header', `<span class="skill-info"></span><span class="col">On</span><span class="col">${noun === 'skill' ? 'Prefer' : 'Always'}</span><span class="col-actions" aria-hidden="true"></span>`);
      // Invisible copies of the row's buttons: the header's columns stay aligned at any label length (languages).
      for (const label of ['Edit', 'Delete']) {
        const spacer = el('button', 'ghost small', label);
        spacer.type = 'button';
        spacer.disabled = true;
        header.querySelector('.col-actions').append(spacer);
      }
      // Skills come in groups (Model Loom's, then Claude Code's): a title row where the group changes.
      const groupRow = (item, index) => (item.group && item.group !== items[index - 1]?.group
        ? [el('li', 'skill-group', `<b>${escapeHtml(item.group)}</b>${item.groupNote ? `<span>${escapeHtml(item.groupNote)}</span>` : ''}`)] : []);
      part('list').replaceChildren(header, ...items.flatMap((item, index) => [...groupRow(item, index), (() => {
        const row = el('li', `skill${item.enabled ? '' : ' off'}`);
        const info = el('div', 'skill-info', `<b>${escapeHtml(item.name)}</b><span>${escapeHtml(item.description || 'No description')}</span>`);
        const switchFor = (checked, title, onChange, disabled) => {
          const label = el('label', `switch col${disabled ? ' disabled' : ''}`);
          const box = Object.assign(el('input'), { type: 'checkbox', checked, disabled: !!disabled });
          box.onchange = () => onChange(box.checked);
          label.append(box, el('span', 'slider'));
          label.title = title;
          return label;
        };
        const toggle = switchFor(item.enabled, item.enabled ? `On: the agent uses it when a task matches` : 'Off',
          async (on) => apply(await api.toggle(item.id, on)));
        const always = switchFor(item.enabled && item.always,
          item.enabled ? (noun === 'skill' ? 'Consider in every task; load full instructions only when relevant' : 'Always: in every session, whatever the task') : 'Turn it on first',
          async (on) => apply(await api.always(item.id, on), on ? `${item.name} now applies in every new session.` : ''), !item.enabled);
        const edit = el('button', 'ghost small', 'Edit');
        edit.type = 'button';
        edit.onclick = () => openEditor(item);
        const remove = el('button', 'ghost small danger', 'Delete');
        remove.type = 'button';
        remove.title = 'Move to Trash';
        remove.onclick = async () => {
          if (await askConfirm(window.i18n.t(`Move the ${noun} "${item.name}" to the Trash?`))) apply(await api.remove(item.id), `${item.name} moved to the Trash.`);
        };
        const actions = el('span', 'col-actions');
        actions.append(edit, remove);
        row.append(info, toggle, always, actions);
        return row;
      })()]));
    }

    async function openEditor(item) {
      const result = await api.read(item.id);
      if (result.error) return message(result.error, true);
      editing = item;
      part('editor-name').textContent = item.name;
      part('editor-text').value = result.text;
      showEditor(true);
      message('');
    }

    part('editor-cancel').onclick = load;
    part('editor-save').onclick = async () => {
      if (apply(await api.save(editing.id, part('editor-text').value), `${editing.name} saved.`)) showEditor(false);
    };
    part('new').onclick = () => {
      showCreator(true);
      message('');
      part('new-name').value = '';
      part('new-name').focus();
    };
    part('new-cancel').onclick = () => showCreator(false);
    // Any name works ("Writing tool", "Мій скіл"): the file is named by its slug (writing-tool, mii-skil).
    part('new-create').onclick = async () => {
      const name = part('new-name').value.trim();
      if (!name) return;
      const slug = slugName(name);
      if (!slug) return message('Use letters or digits in the name.', true);
      if (apply(await api.create(slug))) {
        showCreator(false);
        openEditor({ id: idFor(slug), name: slug });
      }
    };
    part('new-name').addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        part('new-create').click();
      }
    });
    part('folder').onclick = () => api.openFolder();
    part('close').onclick = () => $('settings-dialog').close();
    return { load };
  }

  $('new-skills-in-claude').onchange = async (event) => {
    state.settings.newSkillsInClaude = await window.desk.setNewSkillsInClaude(event.target.checked);
  };

  const libraries = {
    // Claude Code's skills of the chat's folder come along (its .claude/skills), as in Settings → Plugins.
    skills: library('skills', { ...window.desk.skills, list: () => window.desk.skills.list(active()?.cwd || state.draft.folder || '') }, {
      noun: 'skill',
      empty: 'No skills yet. Import them from Cline or create a new one.',
      idFor: (name) => (state.settings?.newSkillsInClaude ? `user:${name}` : name),
    }),
    rules: library('rules', window.desk.rules, {
      noun: 'rule',
      empty: 'No rules yet. Import them from Cline or create a new one.',
      idFor: (name) => `${name}.md`,
    }),
  };

  // Keep awake on battery power only means something while Keep computer awake is on.
  $('settings-form').elements.keepAwake.onchange = (event) => {
    $('settings-form').elements.keepAwakeOnBattery.disabled = !event.target.checked;
  };

  $('settings-form').elements.trimColdHistory.onchange = (event) => {
    $('settings-form').elements.viewHistoricalImages.disabled = !event.target.checked;
  };
  $('settings-form').elements.contextGuard.onchange = (event) => {
    $('context-guard-fields').disabled = !event.target.checked;
  };

  $('save-settings').onclick = async (event) => {
    event.preventDefault();
    const form = $('settings-form');
    const next = { ...state.settings };
    for (const name of ['permissionMode', 'envText']) next[name] = form.elements[name].value.trim();
    for (const name of ['isolateConfig', 'claudeDefaults', 'leanTools', 'trimColdHistory', 'viewHistoricalImages', 'keepAwake', 'keepAwakeOnBattery', 'economy', 'summaryNextSteps', 'iosSimulator']) next[name] = form.elements[name].checked;
    next.autoArchiveDays = Number(form.elements.autoArchiveDays.value) || 0;
    next.language = form.elements.language.value;
    next.claudeCodeChats = form.elements.claudeCodeChats.value;
    next.autoCloseMin = Number(form.elements.autoCloseMin.value);
    const minutes = Number(form.elements.apiTimeoutMin.value);
    if (!(minutes >= 1 && minutes <= 240)) {
      $('settings-error').textContent = window.i18n.t('API timeout: from 1 to 240 minutes.');
      $('settings-error').hidden = false;
      return;
    }
    next.apiTimeoutMin = Math.round(minutes);
    const thinkingTokens = Number(form.elements.maxThinkingTokens.value);
    if (!(thinkingTokens >= 1024 && thinkingTokens <= 128000)) {
      $('settings-error').textContent = window.i18n.t('Max thinking: from 1024 to 128000 tokens.');
      $('settings-error').hidden = false;
      return;
    }
    next.maxThinkingTokens = Math.round(thinkingTokens);
    next.contextGuard = form.elements.contextGuard.checked;
    const readStop = Number(form.elements.readStopChars.value);
    const thinkingStop = Number(form.elements.thinkingStopChars.value);
    const guardError = !(readStop >= 10000 && readStop <= 2000000) ? 'Pause after reads: from 10000 to 2000000 characters.'
      : !(thinkingStop >= 4000 && thinkingStop <= 1000000) ? 'Thinking limit: from 4000 to 1000000 characters.' : '';
    if (guardError) {
      $('settings-error').textContent = window.i18n.t(guardError);
      $('settings-error').hidden = false;
      return;
    }
    next.readStopChars = Math.round(readStop);
    next.thinkingStopChars = Math.round(thinkingStop);
    next.envText = next.envText.replace(/^\s*MAX_THINKING_TOKENS\s*=.*(\n|$)/m, '').trim();
    next.envText = next.envText.replace(/^\s*API_TIMEOUT_MS\s*=.*(\n|$)/m, '').trim();
    const result = await window.desk.saveSettings(next);
    if (!result.ok) {
      $('settings-error').textContent = result.error;
      $('settings-error').hidden = false;
      return;
    }
    window.desk.loginItem(form.elements.openAtLogin.checked);
    state.settings = result.settings;
    showServer();
    renderChatList();
    $('settings-dialog').close();
    window.i18n.setLanguage(result.settings.language);
  };

  // Settings → General → Storage: what the app's cache and Model Loom's own chats take on disk.
  const megabytes = (bytes) => (bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${(bytes / 1024 ** 2).toFixed(bytes < 10 * 1024 ** 2 ? 1 : 0)} MB`);
  function showStorageInfo(info) {
    $('storage-cache').textContent = megabytes(info.cache);
    $('storage-chats').textContent = `${info.chats.count} ${info.chats.count === 1 ? 'chat' : 'chats'}, ${megabytes(info.chats.bytes)}`;
    $('delete-chats').disabled = !info.chats.count;
  }
  async function showStorage() {
    $('storage-cache').textContent = '…';
    $('storage-chats').textContent = '…';
    showStorageInfo(await window.desk.storage.info());
  }
  $('clear-cache').onclick = async () => {
    $('clear-cache').disabled = true;
    const info = await window.desk.storage.clearCache().finally(() => { $('clear-cache').disabled = false; });
    showStorageInfo(info);
    showToast(`Cache cleared: ${megabytes(info.freed)} freed`);
  };
  $('delete-chats').onclick = async () => {
    const count = $('storage-chats').textContent;
    if (!await askConfirm(window.i18n.t(`Delete all Model Loom chats (${count})? They go to ${TRASH.name} in one folder, "Model Loom chats" with the date; chats from Claude Code stay.`))) return;
    const result = await window.desk.storage.deleteChats();
    showStorageInfo(result);
    if (result.settings) state.settings = result.settings;
    state.pinned = new Set(state.settings.pinned || []);
    state.unread = new Set(state.settings.unread || []);
    state.sessions.clear();
    activate(null);
    await refreshHistory();
    showToast(`${result.deleted} ${result.deleted === 1 ? 'chat' : 'chats'} moved to ${TRASH.name}`);
  };

  // Settings → Storage → Browse…: Model Loom's chats, sorted by date, name or size, picked with check boxes and deleted together.
  const browser = { chats: [], picked: new Set(), sort: { by: 'size', down: true } };
  try {
    const saved = JSON.parse(localStorage.getItem('chats-browser-sort'));
    if (['date', 'name', 'size'].includes(saved?.by)) browser.sort = { by: saved.by, down: !!saved.down };
  } catch { /* largest first */ }
  const browserChatName = (chat, info) => chatName(info?.customTitle || info?.firstPrompt || info?.summary || chat.title || chat.id.slice(0, 8), 120);
  function sortBrowserChats(titles) {
    const { by, down } = browser.sort;
    const names = by === 'name' ? new Map(browser.chats.map((chat) => [chat.id, browserChatName(chat, titles.get(chat.id))])) : null;
    const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
    const compare = {
      date: (a, b) => (a.modified || 0) - (b.modified || 0),
      name: (a, b) => collator.compare(names.get(a.id), names.get(b.id)),
      size: (a, b) => a.bytes - b.bytes,
    }[by];
    browser.chats.sort((a, b) => (down ? -1 : 1) * compare(a, b) || (b.modified || 0) - (a.modified || 0));
    for (const button of $('chats-browser-sort').querySelectorAll('button')) {
      const active = button.dataset.sort === by;
      button.setAttribute('aria-pressed', String(active));
      button.classList.toggle('up', active && !down);
    }
  }
  function renderChatsBrowser() {
    const list = $('chats-browser-list');
    list.replaceChildren();
    const titles = new Map((state.history || []).map((info) => [info.sessionId, info]));
    sortBrowserChats(titles);
    for (const chat of browser.chats) {
      const info = titles.get(chat.id);
      const row = el('label', 'chats-browser-row');
      row.setAttribute('role', 'listitem');
      const box = el('input');
      box.type = 'checkbox';
      box.checked = browser.picked.has(chat.id);
      box.onchange = () => { box.checked ? browser.picked.add(chat.id) : browser.picked.delete(chat.id); updateChatsBrowser(); };
      const name = el('span', 'chats-browser-name');
      name.append(el('b', '', escapeHtml(browserChatName(chat, info))));
      if (info?.cwd || chat.cwd) name.append(el('span', '', escapeHtml(info?.cwd || chat.cwd)));
      const date = el('span', 'chats-browser-date', chat.modified ? new Date(chat.modified).toLocaleDateString() : '');
      // An eye in a frame before the date: the same Preview as in the row's menu.
      const eye = el('button', 'chats-browser-eye', '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2.5 12s3.5-6.5 9.5-6.5 9.5 6.5 9.5 6.5-3.5 6.5-9.5 6.5S2.5 12 2.5 12z"/><circle cx="12" cy="12" r="3"/></svg>');
      eye.type = 'button';
      eye.title = window.i18n.t('Preview');
      eye.setAttribute('aria-label', eye.title);
      eye.onclick = (event) => { event.preventDefault(); event.stopPropagation(); previewChat(chat); };
      row.append(box, name, eye, date, el('span', 'chats-browser-size', megabytes(chat.bytes)));
      row.oncontextmenu = (event) => {
        event.preventDefault();
        openMenu({ getBoundingClientRect: () => ({ left: event.clientX, bottom: event.clientY }) }, [
          { label: 'Preview', key: 'V', run: () => previewChat(chat) },
          { label: 'Delete', key: 'D', run: () => deleteBrowserChats([chat.id]) },
        ]);
      };
      list.append(row);
    }
    if (!browser.chats.length) list.append(el('div', 'chats-browser-empty', escapeHtml(window.i18n.t('No chats'))));
    updateChatsBrowser();
  }
  function updateChatsBrowser() {
    const picked = browser.chats.filter((chat) => browser.picked.has(chat.id));
    const all = $('chats-browser-all');
    all.checked = !!picked.length && picked.length === browser.chats.length;
    all.indeterminate = !!picked.length && picked.length < browser.chats.length;
    all.disabled = !browser.chats.length;
    $('chats-browser-count').textContent = picked.length
      ? `${picked.length} of ${browser.chats.length}, ${megabytes(picked.reduce((sum, chat) => sum + chat.bytes, 0))}`
      : `${browser.chats.length} ${browser.chats.length === 1 ? 'chat' : 'chats'}`;
    $('chats-browser-delete').disabled = !picked.length;
  }
  async function loadChatsBrowser() {
    $('chats-browser-list').replaceChildren(el('div', 'chats-browser-empty', '…'));
    const [chats] = await Promise.all([window.desk.storage.chats(), state.history ? null : refreshHistory()]);
    browser.chats = chats;
    const ids = new Set(browser.chats.map((chat) => chat.id));
    for (const id of browser.picked) if (!ids.has(id)) browser.picked.delete(id);
    renderChatsBrowser();
  }
  $('browse-chats').onclick = () => {
    browser.picked.clear();
    $('chats-browser').showModal();
    loadChatsBrowser();
  };
  // A click sorts by that column (newest or largest first, names from A); a second click turns the order around.
  $('chats-browser-sort').onclick = (event) => {
    const by = event.target.closest('button')?.dataset.sort;
    if (!by) return;
    browser.sort = { by, down: browser.sort.by === by ? !browser.sort.down : by !== 'name' };
    try { localStorage.setItem('chats-browser-sort', JSON.stringify(browser.sort)); } catch { /* not remembered */ }
    renderChatsBrowser();
    $('chats-browser-table').scrollTop = 0;
  };
  $('chats-browser-close').onclick = () => $('chats-browser').close();
  $('chats-browser-all').onchange = (event) => {
    browser.picked = new Set(event.target.checked ? browser.chats.map((chat) => chat.id) : []);
    renderChatsBrowser();
  };
  // Deletes the given chats after a confirmation; true when they were moved to the Trash.
  async function deleteBrowserChats(ids) {
    if (!ids.length) return false;
    if (!await askConfirm(window.i18n.t(`Delete ${ids.length} ${ids.length === 1 ? 'chat' : 'chats'}?\n\nThey go to ${TRASH.name} in one folder, "Model Loom chats" with the date, so they can be put back.`))) return false;
    $('chats-browser-delete').disabled = true;
    const result = await window.desk.storage.deleteChats(ids);
    showStorageInfo(result);
    if (result.settings) state.settings = result.settings;
    const gone = new Set(ids);
    for (const session of [...state.sessions.values()]) {
      if (!gone.has(session.sdkId)) continue;
      state.sessions.delete(session.id);
      dropProjectImages(session.cwd);
      if (state.activeId === session.id) activate(null);
    }
    for (const id of gone) { state.pinned.delete(id); state.unread.delete(id); browser.picked.delete(id); }
    await refreshHistory();
    await loadChatsBrowser();
    showToast(`${result.deleted} ${result.deleted === 1 ? 'chat' : 'chats'} moved to ${TRASH.name}`);
    return true;
  }
  $('chats-browser-delete').onclick = () => deleteBrowserChats(browser.chats.filter((chat) => browser.picked.has(chat.id)).map((chat) => chat.id));

  // Browse → right click → Preview: the chat's messages, read only, in a window the size of Settings.
  // From Search (open given): Go to instead of Delete, and with a query it scrolls to the first message that has it.
  let previewing = null;
  let previewGo = null;
  async function previewChat(chat, { query = '', open = null } = {}) {
    previewing = chat;
    previewGo = open;
    $('chat-preview-delete').hidden = !!open;
    $('chat-preview-open').hidden = !open;
    const info = (state.history || []).find((item) => item.sessionId === chat.id);
    $('chat-preview-title').textContent = chatName(info?.customTitle || info?.firstPrompt || info?.summary || chat.title || chat.id.slice(0, 8), 120);
    $('chat-preview-info').textContent = [info?.cwd || chat.cwd, chat.modified ? new Date(chat.modified).toLocaleString() : '', chat.bytes ? megabytes(chat.bytes) : ''].filter(Boolean).join(' · ');
    const view = $('chat-preview-messages');
    view.replaceChildren(el('div', 'chats-browser-empty', '…'));
    $('chat-preview').showModal();
    // Drawn by the chat's own renderer (loadHistoryInto) into a chat state of its own, not kept among the open chats.
    const messages = await window.desk.historyMessages(chat.id, info?.cwd || chat.cwd, info ? info.store : chat.store).catch(() => []);
    if (previewing !== chat) return;
    const session = sessionState(`preview:${chat.id}`, { cwd: info?.cwd || chat.cwd, title: chat.title });
    Object.assign(session, { preview: true, store: info ? info.store : chat.store, status: 'idle' });
    view.replaceChildren(session.view);
    try {
      await loadHistoryInto(session, chat.id, messages);
    } catch (error) {
      console.error('chat preview', error);
    }
    if (previewing !== chat) return;
    if (!chatMessages(session).length) view.replaceChildren(el('div', 'chats-browser-empty', escapeHtml(window.i18n.t('No messages'))));
    view.scrollTop = 0;
    const needle = query.trim().toLowerCase();
    const found = needle && findInChat(session, needle);
    if (found) {
      const marks = markText(found.step || found.node, needle);
      scrollToPlace(marks[0] || found.step || found.node, { block: 'center' });
      found.node.classList.add('chapter-flash');
    }
  }
  // Wraps each place the (lower case) needle is in a node's text in <mark>; the marks, in order.
  function markText(root, needle) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    const marks = [];
    for (const node of nodes) {
      const value = node.nodeValue;
      const lower = value.toLowerCase();
      let at = lower.indexOf(needle);
      if (at < 0) continue;
      const parts = document.createDocumentFragment();
      let from = 0;
      for (; at >= 0; at = lower.indexOf(needle, from)) {
        parts.append(value.slice(from, at));
        const mark = el('mark', 'search-mark');
        mark.textContent = value.slice(at, at + needle.length);
        parts.append(mark);
        marks.push(mark);
        from = at + needle.length;
      }
      parts.append(value.slice(from));
      node.replaceWith(parts);
    }
    return marks;
  }
  $('chat-preview').onclose = () => { previewing = null; previewGo = null; };
  $('chat-preview-close').onclick = () => $('chat-preview').close();
  $('chat-preview-open').onclick = () => {
    const go = previewGo;
    $('chat-preview').close();
    go?.();
  };
  $('chat-preview-delete').onclick = async () => {
    if (previewing && await deleteBrowserChats([previewing.id])) $('chat-preview').close();
  };

  // ---------------------------------------------------------------- appearance

  // The themes of Settings → Appearance; their colors are in style.css under [data-theme="…"]. A card shows a
  // small chat window drawn in its own theme; System shows the dark and light halves it switches between.
  const THEMES = [
    // The ids stay as they were saved in settings; only the names shown changed.
    { id: 'system', name: 'System', detail: 'Warm Dark or Warm Light, following macOS' },
    { id: 'claude-dark', name: 'Warm Dark', detail: 'Warm dark, the default' },
    { id: 'claude-light', name: 'Warm Light', detail: 'Warm paper light' },
    { id: 'code-light', name: 'Clean Light', detail: 'White, neutral grays, black buttons' },
    { id: 'midnight', name: 'Midnight', detail: 'Cool dark blue-gray, blue accent' },
  ];

  // The Windows caption buttons are drawn by the system, outside the page, so a modal dialog's backdrop
  // (dialog::backdrop in style.css, 40% black) does not cover them; they get the same shade here.
  const BACKDROP_ALPHA = 0.4;
  // Every open modal dialog draws its own backdrop, so a dialog opened over another (Settings → Multi AI)
  // darkens the page twice; the caption buttons get the same number of layers.
  const shade = (hex, layers) => /^#[\da-f]{6}$/i.test(hex)
    ? `#${[1, 3, 5].map((i) => Math.round(parseInt(hex.slice(i, i + 2), 16) * (1 - BACKDROP_ALPHA) ** layers).toString(16).padStart(2, '0')).join('')}`
    : hex;
  let chromeKey = '';
  function updateWindowChrome() {
    if (window.desk.platform !== 'win32') return;
    const styles = getComputedStyle(document.documentElement);
    let color = styles.getPropertyValue('--bg').trim();
    let symbolColor = styles.getPropertyValue('--text').trim();
    const layers = document.querySelectorAll('dialog:modal').length;
    if (layers) { color = shade(color, layers); symbolColor = shade(symbolColor, layers); }
    const key = `${color} ${symbolColor}`;
    if (key === chromeKey) return;
    chromeKey = key;
    window.desk.windowChrome?.({ color, symbolColor });
  }
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', updateWindowChrome);
  if (window.desk.platform === 'win32') {
    // showModal()/close() toggle the open attribute; a dialog may also be removed while open.
    const touchesDialog = (node) => node.nodeType === 1 && (node.tagName === 'DIALOG' || node.querySelector?.('dialog[open]'));
    new MutationObserver((records) => {
      if (records.some((r) => r.type === 'attributes' ? r.target.tagName === 'DIALOG' : [...r.removedNodes].some(touchesDialog))) updateWindowChrome();
    }).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['open'] });
  }

  function applyTheme(id) {
    const theme = THEMES.some((t) => t.id === id) ? id : 'system';
    document.documentElement.dataset.theme = theme;
    updateWindowChrome();
    try { localStorage.setItem('theme', theme); } catch { /* applied without the early copy */ }
  }

  function themePreview(id) {
    const preview = el('div', 'theme-preview');
    preview.dataset.theme = id;
    preview.innerHTML = '<div class="tp-side"><i></i><i></i><i></i></div><div class="tp-main"><div class="tp-bubble"></div><div class="tp-line"></div><div class="tp-line short"></div><div class="tp-box"><span class="tp-send"></span></div></div>';
    return preview;
  }

  function renderThemes() {
    const current = state.settings.theme || 'system';
    $('theme-grid').replaceChildren(...THEMES.map((theme) => {
      const card = el('button', `theme-card${theme.id === current ? ' selected' : ''}`);
      card.type = 'button';
      card.setAttribute('role', 'radio');
      card.setAttribute('aria-checked', String(theme.id === current));
      const look = theme.id === 'system' ? el('div', 'theme-split') : themePreview(theme.id);
      if (theme.id === 'system') look.append(themePreview('claude-dark'), themePreview('claude-light'));
      card.append(look, el('b', '', escapeHtml(theme.name)), el('small', '', escapeHtml(theme.detail)));
      if (theme.id === current) card.append(el('span', 'theme-check', '<svg viewBox="0 0 16 16"><path d="M3.5 8.5l3 3 6-7"/></svg>'));
      card.onclick = async () => {
        applyTheme(theme.id);
        const result = await window.desk.saveSettings({ ...state.settings, theme: theme.id });
        if (result.ok) state.settings = result.settings;
        renderThemes();
      };
      return card;
    }));
  }

  // Settings → Appearance → Text size. settings.textSizes keeps only the sizes the user chose ({ key: px });
  // a text with none keeps the app's size, the same in every theme.
  const TEXT_SIZES = [
    { key: 'chat', name: 'Chat text', detail: 'Messages and replies in a chat', css: '--chat-font-size',
      min: 12, max: 20, step: 0.5, base: () => 14.5 },
    { key: 'sidebar', name: 'Chat names in the sidebar', detail: 'The chats listed in the sidebar', css: '--sidebar-chat-size',
      min: 12, max: 18, step: 0.5, base: () => 14.5 },
    { key: 'categories', name: 'Section names', detail: 'Recent, Folders, Claude Code, Archived', css: '--category-title-size',
      min: 10, max: 16, step: 0.5, base: () => 11.5 },
    { key: 'folders', name: 'Folder names', detail: 'Project folders in every section', css: '--folder-title-size',
      min: 10, max: 16, step: 0.5, base: () => 11.5 },
  ];
  const cleanTextSizes = (sizes) => Object.fromEntries(TEXT_SIZES
    .map((t) => [t, Number(sizes?.[t.key])])
    .filter(([t, px]) => sizes?.[t.key] != null && Number.isFinite(px) && px >= t.min && px <= t.max)
    .map(([t, px]) => [t.key, px]));

  function applyTextSizes(sizes) {
    const clean = cleanTextSizes(sizes);
    const root = document.documentElement;
    const early = {};
    for (const t of TEXT_SIZES) {
      const attr = `data${t.css.slice(1)}`;
      if (clean[t.key] === undefined) {
        root.style.removeProperty(t.css);
        root.removeAttribute(attr);
      } else {
        root.style.setProperty(t.css, `${clean[t.key]}px`);
        root.setAttribute(attr, '');
        early[t.css] = clean[t.key];
      }
    }
    // The early copy i18n.js applies before the settings are read, so the window opens in these sizes.
    try { localStorage.setItem('textSizes', JSON.stringify(early)); } catch { /* applied without the early copy */ }
  }

  // Saves run one after another, so a quick drag then Default cannot land in the wrong order.
  let textSizesSave = Promise.resolve();
  function saveTextSizes(sizes) {
    state.settings = { ...state.settings, textSizes: cleanTextSizes(sizes) };
    textSizesSave = textSizesSave.then(async () => {
      const result = await window.desk.saveSettings({ ...state.settings });
      if (result.ok) state.settings = { ...result.settings, textSizes: state.settings.textSizes };
    }).catch(() => {});
  }

  // The pages of Settings → Appearance; the one open last stays open when Settings is opened again.
  function showAppearance(name) {
    for (const item of document.querySelectorAll('.appearance-nav-item')) {
      item.classList.toggle('active', item.dataset.appearance === name);
      item.setAttribute('aria-selected', String(item.dataset.appearance === name));
    }
    for (const page of document.querySelectorAll('.appearance-section')) showPage(page, page.dataset.appearanceSection === name);
    document.querySelector('.appearance-body').scrollTop = 0;
  }
  for (const item of document.querySelectorAll('.appearance-nav-item')) item.onclick = () => showAppearance(item.dataset.appearance);

  function renderTextSizes() {
    const sizes = cleanTextSizes(state.settings.textSizes);
    $('text-size-rows').replaceChildren(...TEXT_SIZES.map((t) => {
      const row = el('div', 'text-size-row');
      const custom = sizes[t.key] !== undefined;
      const name = el('div', 'ts-name');
      name.append(el('b', '', escapeHtml(t.name)), el('small', '', escapeHtml(t.detail)));
      name.title = t.detail;
      const value = el('span', 'ts-value');
      const slider = el('input');
      Object.assign(slider, { type: 'range', min: t.min, max: t.max, step: t.step, value: custom ? sizes[t.key] : t.base() });
      slider.setAttribute('aria-label', t.name);
      const show = (px, own) => {
        value.textContent = `${px} px`;
        value.classList.toggle('custom', own);
      };
      show(Number(slider.value), custom);
      // Dragging sizes the app right away; letting go saves.
      slider.oninput = () => {
        const next = { ...cleanTextSizes(state.settings.textSizes), [t.key]: Number(slider.value) };
        state.settings = { ...state.settings, textSizes: next };
        applyTextSizes(next);
        show(Number(slider.value), true);
        $('text-size-reset').disabled = false;
      };
      slider.onchange = () => saveTextSizes(state.settings.textSizes);
      const control = el('div', 'ts-control');
      control.append(el('span', 'ts-a small', 'A'), slider, el('span', 'ts-a large', 'A'));
      row.append(name, control, value);
      return row;
    }));
    // One button under the sliders puts every size back to the app's own (a button per row did not fit the
    // size beside it in longer languages).
    $('text-size-reset').disabled = !Object.keys(sizes).length;
    $('text-size-reset').onclick = () => {
      applyTextSizes({});
      saveTextSizes({});
      renderTextSizes();
    };
  }

  function timeAgo(ms) {
    const minutes = Math.round((Date.now() - ms) / 60000);
    if (minutes < 1) return 'now';
    if (minutes < 60) return `${minutes}m`;
    if (minutes < 1440) return `${Math.round(minutes / 60)}h`;
    return `${Math.round(minutes / 1440)}d`;
  }

  // Drag the chat list's right edge to resize it; the width is remembered on this computer.
  function restoreWidth(name, fallback) {
    try {
      const saved = localStorage.getItem(name);
      if (saved) document.documentElement.style.setProperty(`--${name}`, saved);
    } catch { /* storage unavailable: keep the default */ }
    return fallback;
  }
  function rememberWidth(name, value) {
    document.documentElement.style.setProperty(`--${name}`, value);
    try { localStorage.setItem(name, value); } catch { /* not remembered */ }
  }
  const SIDEBAR_MIN = 290;               // style.css --sidebar-min
  restoreWidth('sidebar-width');
  restoreWidth('panel-width');
  $('sidebar-resize').addEventListener('mousedown', (event) => {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = document.querySelector('.sidebar').offsetWidth;
    const move = (e) => rememberWidth('sidebar-width', `${Math.min(Math.max(SIDEBAR_MIN, startWidth + e.clientX - startX), 480)}px`);
    const up = () => {
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
      window.dispatchEvent(new Event('resize'));
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  });

  // The panel's view of the chat.
  window.agentDesk = {
    active,
    openMenu,
    addAttachments,
    rememberWidth,
    draft: () => state.draft,
    renderContextCard,
    contextModels: () => {
      const session = active();
      const provider = session?.provider || state.draft.provider || state.settings?.activeProvider || '';
      if (!provider.startsWith(MULTI)) return null;
      const saved = session?.contextMembers || [];
      const team = state.settings?.multis?.find((multi) => MULTI + multi.id === provider);
      return (team?.members || saved).map((member) => {
        const ai = state.settings?.providers.find((item) => item.id === member.provider);
        const snapshot = saved.find((item) => item.provider === member.provider);
        return { ...snapshot, provider: member.provider, name: ai?.name || snapshot?.name || 'AI', model: snapshot?.usage?.model || ai?.model || snapshot?.model || '', usage: snapshot?.usage || null };
      });
    },
    folderName,
    showToast,
    environmentMenu,
    environmentOf,
    commitChanges,
    parseVariables,
    aiName: () => $('ai-select').selectedOptions[0]?.textContent || '',
  };
  // The native browser view would sit over the settings dialog: tell the panel while it is open.
  $('settings-dialog').addEventListener('close', () => {
    announce('desk:overlay', false);
    checkClaudeAccount();               // an AI added, or a sign-in finished in the terminal
  });
  $('open-settings').addEventListener('click', () => announce('desk:overlay', true));

  // ---------------------------------------------------------------- start

  window.desk.getSettings().then(async ({ settings }) => {
    state.settings = settings;
    applyTheme(settings.theme);
    applyTextSizes(settings.textSizes);
    window.i18n.setLanguage(settings.language);
    state.pinned = new Set(settings.pinned || []);
    state.unread = new Set(settings.unread || []);
    state.draft.mode = settings.permissionMode || 'default';
    state.draft.provider = chosenDraftProvider() || newChatProvider();
    state.draft.thinking = thinkingFor(state.draft.provider);
    showServer();
    updateMultiTab();
    if (settings.lastFolder) await setDraftFolder(settings.lastFolder);
    activate(null);
    refreshHistory();
    checkClaudeAccount();
    // After the move from Agent Desk: say so once, and which API keys have to be entered again.
    const moved = await window.desk.migration?.().catch(() => null);
    if (moved?.lost?.length) showToast(`Moved from Agent Desk. Enter the API keys of ${moved.lost.join(', ')} again in Settings → AI.`, { kind: 'warning', ms: 15000 });
    else if (moved) showToast('Moved from Agent Desk: your AIs, keys, rules and chats are here.', { kind: 'note', ms: 8000 });
  });
})();
