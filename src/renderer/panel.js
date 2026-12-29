// Right panel: overview (environment, context, connectors, outputs), terminal, changes, browser, files.
(() => {
  const $ = (id) => document.getElementById(id);
  const el = (tag, className, html) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (html !== undefined) node.innerHTML = html;
    return node;
  };
  const chat = window.agentDesk;
  const panel = { open: false, pane: 'overview', overlay: false, home: '', computer: '' };

  // The folder the panel shows: the open session's, else the one picked for a new session.
  const folder = () => chat.active()?.cwd || chat.draft().folder || '';
  const tildify = (p) => (panel.home && p.startsWith(panel.home) ? `~${p.slice(panel.home.length)}` : p);

  // ---------------------------------------------------------------- open, close, panes

  function setOpen(open, pane) {
    panel.open = open;
    if (pane) panel.pane = pane;
    const el = $('panel');
    if (!open && !el.hidden) {
      // Slide the panel away before it leaves the layout; a re-open in this time cancels the close.
      el.classList.add('closing');
      setTimeout(() => {
        el.classList.remove('closing');
        if (!panel.open) { el.hidden = true; placeBrowser(); }
      }, 250);
    } else {
      el.classList.remove('closing');
      el.hidden = !open;
    }
    for (const tab of document.querySelectorAll('.panel-tab[data-pane]')) {
      const selected = open && tab.dataset.pane === panel.pane;
      tab.classList.toggle('active', selected);
      tab.setAttribute('aria-expanded', String(selected));
    }
    for (const section of document.querySelectorAll('.pane')) section.hidden = section.dataset.pane !== panel.pane;
    if (open) showPane();
    placeBrowser();
  }

  function showPane(fetchChanges = true) {
    if (panel.pane === 'overview') renderOverview();
    if (panel.pane === 'terminal') ensureTerminal();
    if (panel.pane === 'changes') renderChanges(fetchChanges);
    if (panel.pane === 'files') panel.filesRender = renderFiles();
  }

  for (const tab of document.querySelectorAll('.panel-tab[data-pane]')) {
    tab.onclick = () => setOpen(!(panel.open && panel.pane === tab.dataset.pane), tab.dataset.pane);
  }
  $('panel-more').onclick = () => {
    const menu = $('menu');
    const items = [
      [navigator.userAgent.includes('Windows') ? 'Open folder in File Explorer' : 'Open folder in Finder', () => window.desk.files.reveal(folder(), '.')],
      ['Open folder in default app', () => window.desk.files.open(folder(), '.')],
      ['Restart terminal', () => { setOpen(true, 'terminal'); restartTerminal(); }],
      ['Close panel', () => setOpen(false)],
    ];
    menu.replaceChildren(...items.map(([label, run]) => {
      const row = el('button', 'menu-item', `<span>${label}</span>`);
      row.type = 'button';
      row.onclick = () => { menu.hidden = true; run(); };
      return row;
    }));
    const box = $('panel-more').getBoundingClientRect();
    menu.hidden = false;
    menu.style.left = `${box.right - menu.offsetWidth}px`;
    menu.style.top = `${box.bottom + 6}px`;
  };

  // Drag the left edge to resize.
  $('panel-resize').addEventListener('mousedown', (event) => {
    event.preventDefault();
    // The browser's page is a view of its own over the window: a drag that crosses it would stop getting the mouse,
    // so it is hidden while the panel is resized and placed again at the new width.
    panel.resizing = true;
    placeBrowser();
    const startX = event.clientX;
    const startWidth = $('panel').offsetWidth;
    const move = (e) => {
      const sidebarWidth = document.body.classList.contains('sidebar-hidden') ? 0 : $('sidebar').offsetWidth;
      const maxWidth = Math.max(240, window.innerWidth - sidebarWidth - 360);
      const width = Math.min(Math.max(240, startWidth + startX - e.clientX), maxWidth);
      chat.rememberWidth('panel-width', `${width}px`);
      placeBrowser();
      fitTerminal();
    };
    const up = () => {
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
      panel.resizing = false;
      placeBrowser();
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  });

  // ---------------------------------------------------------------- overview

  function renderOverview() {
    const session = chat.active();
    const dir = folder();
    // The folder's environment: its own name (else this Mac's) and how many variables it adds.
    const environment = chat.environmentOf(dir);
    const count = Object.keys(chat.parseVariables(environment?.envText)).length;
    // As in Claude Code: the environment by its name (the folder's, unless one was given), this Mac on hover.
    $('env-computer').dataset.computer = panel.computer || '';
    $('env-computer').title = panel.computer || '';
    $('env-computer').innerHTML = `${escapeHtml(environment?.name || chat.folderName(dir) || panel.computer || '')}${count ? ` <span class="dim">· <span>${count} variable${count === 1 ? '' : 's'}</span></span>` : ''}`;
    $('env-folder').innerHTML = dir ? `${escapeHtml(chat.folderName(dir))} <span class="dim">· ${escapeHtml(tildify(dir.split('/').slice(0, -1).join('/')))}</span>` : '<span class="dim">No folder</span>';
    const branch = session?.branch || chat.draft().git?.current || '';
    $('env-branch-row').hidden = !branch;
    $('env-branch').textContent = branch;
    const ai = chat.aiName();
    $('env-model').innerHTML = session?.model ? `${escapeHtml(ai)} <span class="dim">· ${escapeHtml(session.model)}</span>` : `${escapeHtml(ai)} <span class="dim">· <span>Starts with the first message</span></span>`;

    renderOverviewContext();

    const connectors = session?.connectors || [];
    const connected = connectors.filter((server) => server.status === 'connected').length;
    $('ov-connectors-count').textContent = `${connected} connected`;
    $('ov-connectors').replaceChildren(...(connectors.length ? connectors.map((server) => {
      const row = el('div', 'row', `<span class="badge-letter">${escapeHtml(server.name[0]?.toUpperCase() || '?')}</span><span>${escapeHtml(prettyName(server.name))}</span>`);
      row.append(el('span', `conn-state ${server.status}`, escapeHtml(server.status)));
      return row;
    }) : [el('div', 'row dim', session ? 'No connectors' : 'Shown when a session starts')]));

    const outputs = [...(session?.outputs?.keys() || [])].reverse();
    $('ov-outputs-card').hidden = !outputs.length;
    $('ov-outputs-count').textContent = String(outputs.length);
    const list = outputs.slice(0, panel.showAllOutputs ? 200 : 6).map((file) => {
      const row = el('button', 'row row-button', `<span class="row-icon">${fileIcon(file)}</span><span>${escapeHtml(file.split('/').pop())}</span>`);
      row.type = 'button';
      row.title = file;
      row.onclick = () => openInFiles(file);
      return row;
    });
    if (outputs.length > 6) {
      const more = el('button', 'row row-button dim', panel.showAllOutputs ? 'Show less' : `Show more (${outputs.length - 6})`);
      more.type = 'button';
      more.onclick = () => { panel.showAllOutputs = !panel.showAllOutputs; renderOverview(); };
      list.push(more);
    }
    $('ov-outputs').replaceChildren(...(list.length ? list : [el('div', 'row dim', 'Files the agent writes appear here')]));
  }

  const prettyName = (name) => name.replace(/[_-]+/g, ' ').replace(/^./, (c) => c.toUpperCase());
  const fileIcon = (file) => (/\.(html?|url)$/i.test(file) ? '◍' : /\.(m?js|cjs|ts|tsx|jsx|css|json|py|swift|cs|cpp|c|h|sh|ps1)$/i.test(file) ? '‹/›' : '▤');

  // One disclosure in each card title, matching the overview in Claude Code.
  function setCardOpen(buttonId, contentId, open) {
    $(contentId).hidden = !open;
    $(buttonId).classList.toggle('expanded', open);
    $(buttonId).setAttribute('aria-expanded', String(open));
  }

  // Each member owns a separate conversation. Keep one detail open, without rebuilding the list on activity.
  function renderOverviewContext() {
    const session = chat.active();
    const models = chat.contextModels();
    const detail = $('ov-context-detail');
    const owner = JSON.stringify([session?.id || null, session?.provider || chat.draft().provider, models?.map((model) => model.provider)]);
    if (panel.contextOwner !== owner) {
      panel.contextOwner = owner;
      panel.contextExpanded = null;
      panel.contextRows = new Map();
      detail.replaceChildren();
      detail.scrollTop = 0;
      setCardOpen('ov-context-toggle', 'ov-context-detail', !!models);
    }
    detail.classList.toggle('context-model-list', !!models);
    $('ov-context-percent').parentElement.hidden = !!models;
    if (!models) {
      const usage = session?.context;
      const percent = usage ? Math.min(100, Math.round(usage.percentage)) : 0;
      $('ov-context-percent').textContent = usage ? `${percent}%` : '—';
      $('ov-context-fill').style.width = `${percent}%`;
      if (!detail.hidden) chat.renderContextCard(detail);
      return;
    }
    const scrollTop = detail.scrollTop;
    for (const [index, model] of models.entries()) {
      let row = panel.contextRows.get(model.provider);
      if (!row) {
        const item = el('div', 'context-model');
        const toggle = el('button', 'card-toggle context-model-toggle', '<svg viewBox="0 0 10 10" class="disclosure-icon" aria-hidden="true"><path d="m3 1 5 4-5 4z"/></svg><span class="context-model-name"></span><span class="context-model-usage"></span>');
        toggle.type = 'button';
        const body = el('div', 'context-model-detail');
        body.id = `model-context-${index}`;
        body.hidden = true;
        toggle.setAttribute('aria-controls', body.id);
        toggle.onclick = () => {
          panel.contextExpanded = panel.contextExpanded === model.provider ? null : model.provider;
          renderOverviewContext();
        };
        item.append(toggle, body);
        detail.append(item);
        row = { toggle, body };
        panel.contextRows.set(model.provider, row);
      }
      row.toggle.querySelector('.context-model-name').textContent = model.name;
      row.toggle.title = [model.name, model.model].filter(Boolean).join(' · ');
      const usage = model.usage;
      const requests = model.requests;
      const asked = requests ? requests.done + requests.failed : 0;
      // A media model has no chat: its row counts the requests the chat sent it.
      row.toggle.querySelector('.context-model-usage').textContent = usage ? `${Math.round(usage.percentage)}%`
        : model.mediaOnly || asked ? window.i18n.t(`${asked} request${asked === 1 ? '' : 's'}`) : '—';
      const open = panel.contextExpanded === model.provider;
      row.toggle.classList.toggle('expanded', open);
      row.toggle.setAttribute('aria-expanded', String(open));
      row.body.hidden = !open;
      if (open) {
        const counted = asked ? el('div', 'context-empty', escapeHtml(window.i18n.t(`${asked} request${asked === 1 ? '' : 's'} to this model in this chat${requests.failed ? `, ${requests.failed} failed` : ''}.`))) : null;
        if (model.mediaOnly) row.body.replaceChildren(el('div', 'context-empty', escapeHtml(window.i18n.t('This model uses media tools and has no chat context.'))), ...(counted ? [counted] : []));
        else {
          chat.renderContextCard(row.body, usage);
          if (counted) row.body.append(counted);
        }
      }
    }
    detail.scrollTop = scrollTop;
  }
  for (const [buttonId, contentId] of [
    ['ov-context-toggle', 'ov-context-detail'],
    ['ov-connectors-toggle', 'ov-connectors'],
    ['ov-outputs-toggle', 'ov-outputs'],
    ['ov-changes-toggle', 'ov-changes-detail'],
  ]) {
    $(buttonId).onclick = () => {
      const open = $(contentId).hidden;
      setCardOpen(buttonId, contentId, open);
      if (open && buttonId === 'ov-context-toggle') renderOverviewContext();
    };
  }

  // ---------------------------------------------------------------- changes

  let changesTimer = null;
  let changesSequence = 0;
  const changesCache = new Map();
  let selectedChange = null;
  // Per folder: what the changes are compared with. Not set = all changes vs the default branch, '' = uncommitted.
  const compareBase = new Map();
  // Per folder: files marked as viewed, by path and line counts, so a file that changes again shows up unviewed.
  const viewed = new Map();
  const viewedKey = (file) => `${file.path}\n${file.added}\n${file.removed}`;
  const isViewed = (dir, file) => !!viewed.get(dir)?.has(viewedKey(file));

  function applyChanges(result) {
    const changes = result?.changes || null;
    panel.changes = changes;
    panel.uncommitted = result?.uncommitted || null;
    renderChangesCard();
    const show = changes?.isRepo && (changes.added || changes.removed);
    $('changes-badge').hidden = !show;
    $('changes-added').textContent = `+${changes?.added || 0}`;
    $('changes-removed').textContent = `−${changes?.removed || 0}`;
    if (panel.open && panel.pane === 'changes') renderChanges(false);
  }

  async function refreshChanges() {
    clearTimeout(changesTimer);
    const sequence = ++changesSequence;
    const dir = folder();
    const base = compareBase.get(dir);
    const [changes, uncommitted] = !dir ? [null, null] : base === ''
      ? [await window.desk.gitChanges(dir, ''), null]
      : await Promise.all([window.desk.gitChanges(dir, base), window.desk.gitChanges(dir, '')]);
    if (sequence !== changesSequence || dir !== folder()) return;
    // The overview counts uncommitted changes, whatever the Changes pane compares with.
    const result = { changes, uncommitted: !changes?.isRepo ? null : base === '' ? changes : uncommitted };
    changesCache.set(dir, result);
    applyChanges(result);
  }

  // Only tool activity is debounced: a burst of results refreshes once.
  function scheduleChanges() {
    clearTimeout(changesTimer);
    changesTimer = setTimeout(refreshChanges, 400);
  }

  async function renderChanges(fetch = true) {
    if (fetch) return refreshChanges();
    const changes = panel.changes;
    $('changes-compare').hidden = !changes?.isRepo;
    if (!changes?.isRepo) {
      $('changes-summary').textContent = 'Not a git repository';
      $('changes-list').replaceChildren();
      $('changes-diff').replaceChildren();
      return;
    }
    $('changes-compare').innerHTML = `<span>${escapeHtml(changes.base || 'HEAD')}</span><span class="dim">→</span><span>working tree</span><span class="chev">⌄</span>`;
    $('changes-summary').innerHTML = `${changes.files.length} files · <span class="plus">+${changes.added}</span> <span class="minus">−${changes.removed}</span>`;
    $('changes-list').replaceChildren(...changes.files.map((file) => {
      const seen = isViewed(folder(), file);
      const row = el('li', `${file.path === selectedChange ? 'active' : ''}${seen ? ' viewed' : ''}`,
        `${seen ? '<span class="viewed-mark" aria-label="Viewed">✓</span>' : ''}<span class="file-name">${escapeHtml(file.path)}</span><span class="plus">+${file.added}</span><span class="minus">−${file.removed}</span>`);
      row.title = file.path;
      row.setAttribute('aria-expanded', String(file.path === selectedChange));
      // A second click on the open file folds its diff away.
      row.onclick = () => (file.path === selectedChange ? hideDiff() : showDiff(file.path));
      row.oncontextmenu = (event) => {
        event.preventDefault();
        chat.openMenu({ getBoundingClientRect: () => ({ left: event.clientX, bottom: event.clientY }) }, changeMenu(file));
      };
      return row;
    }));
    if (selectedChange && changes.files.some((f) => f.path === selectedChange)) showDiff(selectedChange);
    else $('changes-diff').replaceChildren();
  }

  // Right click on a changed file, as in Claude: Attach as context, Copy ›, Mark as viewed, Open file, Open in ›, Show in Finder.
  function changeMenu(file) {
    const dir = folder();
    const full = `${dir}${dir.includes('\\') ? '\\' : '/'}${file.path}`;
    const copy = (text, note) => async () => { await window.desk.clipboard.writeText(text); chat.showToast(note); };
    const names = { terminal: 'Terminal', vscode: 'VS Code', cursor: 'Cursor' };
    const windows = navigator.userAgent.includes('Windows');
    const seen = isViewed(dir, file);
    return [
      { label: 'Attach as context', run: () => chat.addAttachments([{ kind: 'file', name: file.path.split('/').pop(), path: full }]) },
      { label: 'Copy', submenu: async () => [
        { label: 'Copy relative path', run: copy(file.path, 'Path copied') },
        { label: 'Copy full path', run: copy(full, 'Path copied') },
        { label: 'Copy diff', run: async () => copy(await window.desk.gitDiff(dir, file.path, panel.changes?.base || ''), 'Diff copied')() },
      ] },
      { separator: true },
      { label: seen ? 'Mark as not viewed' : 'Mark as viewed', run: () => setViewed(dir, file, !seen) },
      { separator: true },
      { label: 'Open file', run: async () => { const error = await window.desk.files.open(dir, file.path); if (error) chat.showToast(error); } },
      { label: 'Open in', submenu: async () => {
        const apps = await window.desk.openApps();
        const open = (target) => () => window.desk.openIn(target, full).catch((e) => chat.showToast(e.message));
        return [...apps.map((key) => ({ label: names[key], run: open(key) })), { separator: true }, { label: windows ? 'File Explorer' : 'Finder', run: open('finder') }];
      } },
      { label: windows ? 'Show in File Explorer' : 'Show in Finder', run: () => window.desk.files.reveal(dir, file.path) },
    ];
  }

  // A viewed file folds its diff, as in Claude.
  function setViewed(dir, file, seen) {
    if (!viewed.has(dir)) viewed.set(dir, new Set());
    viewed.get(dir)[seen ? 'add' : 'delete'](viewedKey(file));
    if (seen && selectedChange === file.path) selectedChange = null;
    renderChanges(false);
  }

  const markOpen = (file) => {
    for (const row of $('changes-list').children) {
      row.classList.toggle('active', row.title === file);
      row.setAttribute('aria-expanded', String(row.title === file));
    }
  };

  function hideDiff() {
    selectedChange = null;
    markOpen(null);
    $('changes-diff').replaceChildren();
  }

  async function showDiff(file) {
    selectedChange = file;
    markOpen(file);
    const text = await window.desk.gitDiff(folder(), file, panel.changes?.base || '');
    // Folded, or another file picked, while the diff was loading.
    if (selectedChange !== file) return;
    $('changes-diff').replaceChildren(...text.split('\n').filter((line) => !/^(diff --git|index |--- |\+\+\+ |new file mode)/.test(line)).map((line) => {
      const kind = line.startsWith('@@') ? 'hunk' : line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : '';
      return el('div', `diff-line ${kind}`, escapeHtml(line || ' '));
    }));
  }

  // Like Claude's: All changes (vs a branch, by default the repository's main one), Uncommitted changes, Compare against ›.
  function compareMenu(branches) {
    const changes = panel.changes;
    const dir = folder();
    const menu = $('menu');
    const pick = (base) => {
      menu.hidden = true;
      compareBase.set(dir, base);
      selectedChange = null;
      renderChanges();
    };
    const item = (label, note, checked, run) => {
      const row = el('button', `menu-item${checked ? ' checked' : ''}`, `<span class="menu-label">${escapeHtml(label)}</span><span class="menu-key">${escapeHtml(note)}</span>`);
      row.type = 'button';
      row.onclick = (event) => { event.stopPropagation(); run(); };
      return row;
    };
    const branchBase = changes.base || changes.defaultBranch;
    if (branches) {
      menu.replaceChildren(
        item('‹ Back', '', false, () => compareMenu()),
        el('div', 'menu-separator'),
        ...changes.branches.filter((b) => b !== changes.current || changes.branches.length === 1).map((b) => item(b, b === changes.defaultBranch ? 'default' : '', b === changes.base, () => pick(b))),
      );
    } else {
      menu.replaceChildren(
        item('All changes', branchBase ? `vs ${branchBase}` : '', !!changes.base, () => pick(branchBase)),
        item('Uncommitted changes', '', !changes.base, () => pick('')),
        el('div', 'menu-separator'),
        item('Compare against', `${branchBase} ›`, false, () => compareMenu(true)),
      );
    }
    const box = $('changes-compare').getBoundingClientRect();
    menu.hidden = false;
    menu.style.left = `${box.left}px`;
    menu.style.top = `${box.bottom + 6}px`;
  }
  $('changes-compare').onclick = (event) => {
    event.stopPropagation();
    if (panel.changes?.isRepo) compareMenu();
  };

  // Overview → Changes, as in Claude: the uncommitted lines, Commit changes (asked of the agent), and the files.
  function renderChangesCard() {
    const changes = panel.uncommitted;
    const show = !!changes?.isRepo && changes.files.length > 0;
    $('ov-changes-card').hidden = !show;
    if (!show) return;
    $('ov-changes-count').innerHTML = `<span class="plus">+${changes.added}</span> <span class="minus">−${changes.removed}</span>`;
    $('ov-changes-count').title = `${changes.files.length} files`;
    $('ov-changes-list').replaceChildren(...changes.files.map((file) => {
      const row = el('li', '', `<span class="file-name">${escapeHtml(file.path)}</span><span class="plus">+${file.added}</span><span class="minus">−${file.removed}</span>`);
      row.title = file.path;
      row.onclick = () => showChange(file.path, '');
      return row;
    }));
  }
  $('ov-changes-count').onclick = () => {
    const list = $('ov-changes-list');
    list.hidden = !list.hidden;
    $('ov-changes-count').setAttribute('aria-expanded', String(!list.hidden));
  };
  $('ov-commit').onclick = () => chat.commitChanges();

  // A file of the summary under an answer, or the overview's list: the Changes pane with its diff. base '' compares
  // with the last commit; without it the pane keeps what it compares with.
  function showChange(file, base) {
    if (base !== undefined) compareBase.set(folder(), base);
    selectedChange = file || null;
    setOpen(true, 'changes');
  }
  chat.showChange = (file) => showChange(file);

  $('changes-badge').onclick = () => setOpen(true, 'changes');
  $('changes-refresh').onclick = () => renderChanges();

  // ---------------------------------------------------------------- files

  panel.filesAt = '';
  const filesRoot = () => panel.filesRoot || folder();

  async function renderFiles() {
    const root = filesRoot();
    const at = panel.filesAt;
    const request = panel.filesRequest = (panel.filesRequest || 0) + 1;
    $('files-path').textContent = root ? tildify(panel.filesAt ? `${root}/${panel.filesAt}` : root) : 'No folder';
    $('files-up').disabled = !panel.filesAt;
    if (!root) return $('files-list').replaceChildren();
    const entries = await window.desk.files.list(root, at);
    if (request !== panel.filesRequest || root !== filesRoot() || at !== panel.filesAt) return;
    if (entries.error) return $('files-list').replaceChildren(el('li', 'dim', escapeHtml(entries.error)));
    panel.imageFiles = entries.filter(entry => !entry.folder && /\.(png|jpe?g|gif|webp)$/i.test(entry.name)).map(entry => entry.path);
    $('files-list').replaceChildren(...entries.map((entry) => {
      const row = el('li', entry.folder ? 'folder' : '', `<span class="row-icon">${entry.folder ? '▸' : fileIcon(entry.name)}</span><span class="file-name">${escapeHtml(entry.name)}</span>`);
      row.dataset.path = entry.path;
      row.tabIndex = 0;
      row.classList.toggle('selected', entry.path === panel.selectedFile);
      row.setAttribute('aria-selected', String(entry.path === panel.selectedFile));
      row.onclick = () => {
        panel.selectedFile = entry.path;
        for (const item of $('files-list').children) {
          item.classList.toggle('selected', item === row);
          item.setAttribute('aria-selected', String(item === row));
        }
        return entry.folder ? enterFolder(entry.path) : previewFile(entry.path);
      };
      row.onkeydown = event => { if (event.key === 'Enter') row.click(); };
      row.oncontextmenu = async event => {
        event.preventDefault();
        const point = { left: event.clientX, bottom: event.clientY };
        const location = window.fileLinks.resolve(root, entry.path);
        if (location) chat.openMenu({ getBoundingClientRect: () => point }, await window.fileLinks.menu(location));
      };
      row.ondblclick = () => !entry.folder && window.desk.files.open(root, entry.path);
      return row;
    }));
  }

  function enterFolder(relative) {
    panel.previewRequest = (panel.previewRequest || 0) + 1;
    panel.previewImage = '';
    panel.filesAt = relative;
    $('files-preview').hidden = true;
    renderFiles();
  }

  $('files-up').onclick = () => enterFolder(panel.filesAt.split('/').slice(0, -1).join('/'));

  async function previewFile(relative) {
    const root = filesRoot();
    const request = panel.previewRequest = (panel.previewRequest || 0) + 1;
    panel.previewImage = panel.imageFiles?.includes(relative) ? relative : '';
    const preview = await window.desk.files.preview(root, relative);
    if (request !== panel.previewRequest) return;
    const box = $('files-preview');
    box.hidden = false;
    const head = el('div', 'preview-head', `<b>${escapeHtml(relative.split('/').pop())}</b>`);
    const open = el('button', 'ghost small', 'Open');
    open.type = 'button';
    open.onclick = () => window.desk.files.open(root, relative);
    const close = el('button', 'icon-button', '×');
    close.type = 'button';
    close.onclick = () => { box.hidden = true; };
    head.append(open, close);
    let body;
    const media = /\.(mp4|webm|mov|m4v|mp3|wav|flac|ogg|opus|m4a|aac)$/i.test(relative) ? await window.desk.files.media(root, relative).catch(() => null) : null;
    if (request !== panel.previewRequest) return;
    if (media) body = Object.assign(el(media.kind, `media-player ${media.kind}`), { src: media.url, controls: true });
    else if (preview.kind === 'text') body = el('pre', 'preview-text', escapeHtml(preview.text));
    else if (preview.kind === 'image') body = Object.assign(el('img', 'preview-image'), { src: `data:${preview.mediaType};base64,${preview.data}` });
    else body = el('div', 'dim', preview.kind === 'too-big' ? 'Too large to preview — use Open.' : preview.kind === 'binary' ? 'Binary file — use Open.' : escapeHtml(preview.error || ''));
    if (media || preview.kind === 'image') body.dataset.path = `${root}/${relative}`;
    box.replaceChildren(head, body);
    if (preview.kind === 'image' && !media) {
      box.tabIndex = -1;
      box.focus();
    } else panel.previewImage = '';
  }

  $('files-preview').addEventListener('keydown', event => {
    if (!$('menu').hidden || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.isComposing) return;
    if (event.target.closest?.('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) return;
    const step = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0;
    const index = panel.imageFiles?.indexOf(panel.previewImage) ?? -1;
    if (!step || index < 0 || !$('files-preview').querySelector('img')) return;
    event.preventDefault();
    event.stopPropagation();
    const next = panel.imageFiles[index + step];
    if (next) previewFile(next);
  });

  // From Outputs: absolute path → path inside the session folder.
  async function openInFiles(file) {
    const location = typeof file === 'object' ? file : window.fileLinks.resolve(folder(), file);
    if (!location) return;
    panel.fileSession = chat.active()?.id || folder();
    panel.filesRoot = location.root;
    panel.selectedFile = location.relative;
    panel.filesAt = location.relative.split('/').slice(0, -1).join('/');
    panel.previewRequest = (panel.previewRequest || 0) + 1;
    $('files-preview').hidden = true;
    setOpen(true, 'files');
    let rendered;
    do { rendered = panel.filesRender; await rendered; } while (rendered !== panel.filesRender);
    if (panel.selectedFile !== location.relative || filesRoot() !== location.root) return;
    const row = [...$('files-list').children].find(item => item.dataset.path === location.relative);
    row?.scrollIntoView({ block: 'nearest' });
    row?.focus({ preventScroll: true });
    if (row && !row.classList.contains('folder')) await previewFile(location.relative);
  }
  chat.openInFiles = openInFiles;
  window.fileLinks.bind($('messages'));

  // ---------------------------------------------------------------- terminal

  const term = { xterm: null, fit: null, id: null, cwd: '' };

  function ensureTerminal() {
    if (!term.xterm) {
      const styles = getComputedStyle(document.documentElement);
      term.xterm = new window.Terminal({
        fontFamily: 'ui-monospace, "SF Mono", Menlo, monospace',
        fontSize: 12.5,
        cursorBlink: true,
        // Windows: always dark, as its own terminals are; a light PowerShell on white was hard to read.
        theme: navigator.userAgent.includes('Windows')
          ? { background: '#1e1e1e', foreground: '#d4d4d4', cursor: '#d4d4d4', selectionBackground: '#264f78' }
          // xterm's own selection colour is near white: invisible on a light theme, so the selection gets one that shows.
          : { background: styles.getPropertyValue('--code').trim(), foreground: styles.getPropertyValue('--text').trim(), selectionBackground: 'rgba(90, 130, 220, 0.35)' },
      });
      term.fit = new window.FitAddon.FitAddon();
      term.xterm.loadAddon(term.fit);
      term.xterm.open($('term-host'));
      term.xterm.onData((data) => term.id && window.desk.terminal.write(term.id, data));
      // Copy and paste through the system clipboard (main.js), the same on both systems: ⌘C / ⌘V / ⌘A on macOS;
      // Ctrl+C with a selection (without one it stays ^C for the running command), Ctrl+V, Ctrl+Shift+C / V on
      // Windows. A right click opens Copy, Paste, Select all and Clear.
      const isWindows = navigator.userAgent.includes('Windows');
      const copySelection = () => {
        const text = term.xterm.getSelection();
        if (text) window.desk.clipboard.writeText(text);
        return !!text;
      };
      let pastedAt = 0;
      const pasteClipboard = async () => {
        pastedAt = Date.now();
        const text = await window.desk.clipboard.readText();
        if (text) term.xterm.paste(text);
        term.xterm.focus();
      };
      term.xterm.attachCustomKeyEventHandler((event) => {
        if (event.type !== 'keydown') return true;
        const mod = isWindows ? event.ctrlKey && !event.altKey : event.metaKey;
        const key = window.shortcutKey(event);
        if (!mod) return true;
        if (key === 'c' && (!isWindows || event.shiftKey || term.xterm.hasSelection())) {
          event.preventDefault();
          copySelection();
          return false;
        }
        if (key === 'v') {
          event.preventDefault();
          pasteClipboard();
          return false;
        }
        if (key === 'a' && (!isWindows || event.shiftKey)) {
          event.preventDefault();
          term.xterm.selectAll();
          return false;
        }
        return true;
      });
      // The menu's own ⌘C / ⌘V (macOS) arrive as copy and paste events: the terminal's selection is what is copied,
      // and a paste the key handler above already did is not done twice.
      $('term-host').addEventListener('copy', (event) => {
        const text = term.xterm.getSelection();
        if (!text) return;
        event.clipboardData.setData('text/plain', text);
        event.preventDefault();
        event.stopPropagation();
      }, true);
      $('term-host').addEventListener('paste', (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (Date.now() - pastedAt < 500) return;
        const text = event.clipboardData?.getData('text/plain');
        if (text) term.xterm.paste(text);
      }, true);
      $('term-host').addEventListener('contextmenu', (event) => {
        event.preventDefault();
        const selected = term.xterm.hasSelection();
        chat.openMenu({ getBoundingClientRect: () => ({ left: event.clientX, bottom: event.clientY }) }, [
          { label: 'Copy', key: isWindows ? 'Ctrl+C' : '⌘C', run: () => (selected ? copySelection() : null), detail: selected ? '' : window.i18n.t('Nothing selected') },
          { label: 'Paste', key: isWindows ? 'Ctrl+V' : '⌘V', run: () => pasteClipboard() },
          { separator: true },
          { label: 'Select all', key: isWindows ? 'Ctrl+Shift+A' : '⌘A', run: () => term.xterm.selectAll() },
          { label: 'Clear', run: () => term.xterm.clear() },
        ]);
      });
      new ResizeObserver(() => fitTerminal()).observe($('term-host'));
    }
    requestAnimationFrame(() => {
      fitTerminal();
      if (!term.id || term.cwd !== folder()) restartTerminal();
      term.xterm.focus();
    });
  }

  function restartTerminal() {
    if (!term.xterm) return ensureTerminal();
    if (term.id) window.desk.terminal.close(term.id);
    term.cwd = folder() || panel.home;
    term.id = crypto.randomUUID();
    term.xterm.reset();
    $('term-folder').textContent = tildify(term.cwd);
    fitTerminal();
    term.ready = false;
    const id = term.id;
    window.desk.terminal.open(term.id, term.cwd, term.xterm.cols, term.xterm.rows).then(() => {
      if (id !== term.id) return;
      term.ready = true;
      flushTerminal();
    });
  }

  // A shell block's >_ button: open the terminal and run the command there (typed once its shell is up).
  function flushTerminal() {
    if (!term.pending || !term.id || !term.ready) return;
    window.desk.terminal.write(term.id, `${term.pending}\r`);
    term.pending = '';
  }
  chat.typeInTerminal = (command) => {
    if (!command) return;
    term.pending = command;
    if (panel.open && panel.pane === 'terminal') return flushTerminal();
    setOpen(true, 'terminal');
    requestAnimationFrame(() => requestAnimationFrame(flushTerminal));
  };

  function fitTerminal() {
    if (!term.xterm || $('panel').hidden || panel.pane !== 'terminal') return;
    term.fit.fit();
    if (term.id) window.desk.terminal.resize(term.id, term.xterm.cols, term.xterm.rows);
  }

  window.desk.terminal.onData(({ id, data }) => id === term.id && term.xterm.write(data));
  window.desk.terminal.onExit(({ id }) => id === term.id && term.xterm.write('\r\n\x1b[2m[process ended — Restart to open a new shell]\x1b[0m\r\n'));
  $('term-restart').onclick = restartTerminal;

  // ---------------------------------------------------------------- browser

  // The page is a native view laid over #browser-host; keep it in place, and out of the way of dialogs.
  function placeBrowser() {
    const visible = panel.open && panel.pane === 'browser' && !panel.overlay && !panel.resizing;
    if (!visible) return window.desk.browser.setBounds(null);
    requestAnimationFrame(() => {
      const box = $('browser-host').getBoundingClientRect();
      window.desk.browser.setBounds({ x: box.left, y: box.top, width: box.width, height: box.height });
    });
  }

  new ResizeObserver(() => placeBrowser()).observe($('browser-host'));
  window.addEventListener('resize', placeBrowser);
  // The panel slides in, so its first measured place is off to the right; a move is not a resize, so measure again
  // once the slide (and the sidebar's own animation) ends.
  $('panel').addEventListener('animationend', placeBrowser);
  document.body.addEventListener('transitionend', (event) => { if (event.target === document.body) placeBrowser(); });

  $('br-url').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      window.desk.browser.navigate($('br-url').value);
      $('browser-host').classList.add('loaded');
    }
  });
  $('br-back').onclick = () => window.desk.browser.back();
  $('br-forward').onclick = () => window.desk.browser.forward();
  $('br-reload').onclick = () => window.desk.browser.reload();

  window.desk.browser.onEvent((event) => {
    if (event.type === 'open') {
      $('browser-host').classList.add('loaded');
      return setOpen(true, 'browser');
    }
    if (event.type === 'state') {
      if (document.activeElement !== $('br-url')) $('br-url').value = event.url;
      $('br-back').disabled = !event.canGoBack;
      $('br-forward').disabled = !event.canGoForward;
      $('br-reload').textContent = event.loading ? '×' : '↻';
      $('browser-host').classList.add('loaded');
    }
  });

  // ---------------------------------------------------------------- chat events

  document.addEventListener('desk:session', () => {
    const key = chat.active()?.id || folder();
    if (panel.fileSession !== key) {
      panel.fileSession = key;
      panel.filesRoot = '';
      panel.filesAt = '';
      panel.selectedFile = '';
      panel.previewRequest = (panel.previewRequest || 0) + 1;
      $('files-preview').hidden = true;
    }
    applyChanges(changesCache.get(folder()));
    refreshChanges();
    if (panel.open) showPane(false);
  });
  document.addEventListener('desk:activity', (event) => {
    if (event.detail !== chat.active()) return;
    scheduleChanges();
    if (panel.open && panel.pane === 'overview') renderOverview();
  });
  for (const row of document.querySelectorAll('.env-row')) row.onclick = () => chat.environmentMenu(row.dataset.env, row);
  $('env-settings').onclick = () => chat.environmentMenu('environment', $('env-settings'));
  // Folder, branch and AI fold under the title; the choice is kept for the next start.
  const showEnvDetails = (open) => {
    setCardOpen('env-toggle', 'env-details', open);
    try { localStorage.setItem('env-details', open ? '1' : ''); } catch { /* kept for this window only */ }
  };
  let envOpen = true;
  try { envOpen = localStorage.getItem('env-details') !== ''; } catch { /* open by default */ }
  showEnvDetails(envOpen);
  $('env-toggle').onclick = () => showEnvDetails($('env-details').hidden);
  document.addEventListener('desk:environment', () => panel.open && panel.pane === 'overview' && renderOverview());
  document.addEventListener('desk:overlay', (event) => {
    panel.overlay = event.detail;
    placeBrowser();
  });

  window.desk.envInfo().then((info) => {
    panel.home = info.home;
    panel.computer = info.computer;
    if (panel.open) renderOverview();
  });
  setOpen(false, 'overview');
})();
