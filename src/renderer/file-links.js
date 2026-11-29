// Local Markdown links and the file panel share path resolution and installed-editor actions.
(() => {
  // The home folder, for ~/ paths: a link to ~/Documents/x.app went to <project>/~/Documents/x.app.
  let homeDir = '';
  window.desk?.envInfo?.().then((info) => { homeDir = info?.home || ''; }).catch(() => {});

  function resolve(root, value, windows = navigator.userAgent.includes('Windows'), home = homeDir) {
    let file = String(value || '');
    if (/^~(?:[\\/]|$)/.test(file)) {
      if (!home) return null;
      file = home.replace(/[\\/]+$/, '') + file.slice(1);
    }
    if (/^file:\/\//i.test(file)) {
      try { const url = new URL(file); file = (url.hostname ? '//' + url.hostname : '') + url.pathname; } catch { return null; }
      if (windows) file = file.replace(/^\/([a-z]:\/)/i, '$1');
    } else if (/^[a-z][a-z0-9+.-]*:/i.test(file) && !/^[a-z]:[\\/]/i.test(file)) return null;
    try { file = decodeURIComponent(file); } catch { /* A literal percent in a filename. */ }
    if (!file || /[\u0000-\u001f]/.test(file) || file.startsWith('#')) return null;
    file = file.replace(/:\d+(?::\d+)?$/, '');
    const normalize = input => {
      input = windows ? input.replaceAll('\\', '/') : input;
      const prefix = /^([a-z]:\/|\/\/[^/]+\/[^/]+\/?|\/)/i.exec(input)?.[0] || '';
      const parts = [];
      for (const part of input.slice(prefix.length).split('/')) {
        if (!part || part === '.') continue;
        if (part === '..') { if (parts.length) parts.pop(); else if (!prefix) parts.push(part); }
        else parts.push(part);
      }
      return prefix.replace(/\/$/, '') + (prefix ? '/' : '') + parts.join('/');
    };
    const base = normalize(String(root || ''));
    const absolute = windows ? /^(?:[a-z]:[\\/]|[\\/]{2})/i.test(file) : file.startsWith('/');
    if (!absolute && !base) return null;
    const full = normalize(absolute ? file : base + '/' + file);
    const compare = text => windows ? text.toLowerCase() : text;
    const inside = base && (compare(full) === compare(base) || compare(full).startsWith(compare(base.endsWith('/') ? base : base + '/')));
    const slash = full.lastIndexOf('/');
    const dir = inside ? base : full.slice(0, slash + 1);
    const relative = inside ? full.slice(base.length).replace(/^\//, '') || '.' : full.slice(slash + 1) || '.';
    return { root: dir, relative, full, name: full.slice(slash + 1) || full };
  }

  async function menu(location) {
    const { root, relative, full } = location;
    const desk = window.desk;
    const toast = text => window.agentDesk.showToast(text);
    const run = action => async () => {
      try { const error = await action(); if (typeof error === 'string' && error) toast(error); }
      catch (error) { toast(error.message); }
    };
    const apps = await desk.openApps().catch(() => []);
    const names = { vscode: 'VS Code', cursor: 'Cursor', terminal: 'Terminal' };
    const editors = apps.filter(app => app !== 'terminal' && names[app]);
    const copyPath = run(async () => { await desk.clipboard.writeText(full); toast('Path copied'); });
    return [
      { label: 'Open file', run: run(() => desk.files.open(root, relative)) },
      ...editors.slice(0, 1).map(app => ({ label: 'Open in ' + names[app], run: run(() => desk.openIn(app, full)) })),
      ...(editors.length ? [{ label: 'Open with', submenu: async () => editors.map(app => ({ label: names[app], run: run(() => desk.openIn(app, full)) })) }] : []),
      { separator: true },
      { label: 'Save as…', run: run(async () => { const result = await desk.files.saveCopy(root, relative); if (result?.error) throw new Error(result.error); if (result?.path) toast('Saved ' + result.path); }) },
      { label: 'Copy path', run: copyPath },
      { label: 'Copy file contents', run: run(async () => {
        const preview = await desk.files.preview(root, relative);
        if (preview.kind !== 'text') throw new Error(preview.error || (preview.kind === 'too-big' ? 'File is too large to copy as text.' : 'This file is not a text file.'));
        await desk.clipboard.writeText(preview.text); toast('File contents copied');
      }) },
      { label: navigator.userAgent.includes('Windows') ? 'Reveal in File Explorer' : 'Reveal in Finder', run: run(() => desk.files.reveal(root, relative)) },
    ];
  }

  function bind(container) {
    container.addEventListener('click', event => {
      const link = event.target.closest('a.md-file-link');
      if (!link || !container.contains(link)) return;
      event.preventDefault();
      const location = resolve(window.agentDesk.active()?.cwd || window.agentDesk.draft().folder, link.dataset.path);
      if (location) window.agentDesk.openInFiles(location);
    });
    container.addEventListener('contextmenu', async event => {
      const link = event.target.closest('a.md-file-link');
      if (!link || !container.contains(link)) return;
      const location = resolve(window.agentDesk.active()?.cwd || window.agentDesk.draft().folder, link.dataset.path);
      if (!location) return;
      event.preventDefault();
      const point = { left: event.clientX, bottom: event.clientY };
      window.agentDesk.openMenu({ getBoundingClientRect: () => point }, await menu(location));
    });
  }
  window.fileLinks = { resolve, menu, bind };
})();
