// The whole window from the keyboard: arrows move the focus to the nearest control in their direction (dialogs,
// Settings, the sidebar, cards), menus open and close with them, Enter presses what is focused. Tab stays the browser's.
(() => {
  const CONTROLS = 'a[href], button, input, select, textarea, summary, [tabindex]';
  const NOTES = '.model-help, .account-info, .multi-main-info';   // the (?) marks: a note opens while one has the focus
  const ARROWS = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' };
  const $ = (id) => document.getElementById(id);
  const active = () => document.activeElement;
  const shown = (node) => node.checkVisibility({ visibilityProperty: true }) && node.getClientRects().length > 0;
  // tabindex -1 keeps a control out of the Tab order; tabs and the chat list are still reached by arrows.
  const reachable = (node) => !node.matches(':disabled, [type="hidden"], .xterm-helper-textarea')
    && (node.tabIndex >= 0 || node.matches('[role="tab"]') || !!node.closest('#chat-list')) && !node.closest('[inert]') && shown(node);
  const controls = (scope) => [...scope.querySelectorAll(CONTROLS)].filter((node) => reachable(node) && !node.closest('.menu'));
  const typing = (node) => node.isContentEditable
    || node.matches?.('textarea, input:not([type="checkbox"], [type="radio"], [type="button"], [type="submit"], [type="reset"], [type="range"], [type="file"], [type="color"])');

  // The modal dialog on top, if any: the page under it is inert.
  function topDialog() {
    const own = active()?.closest?.('dialog');
    if (own?.matches(':modal')) return own;
    const over = document.elementFromPoint(innerWidth / 2, innerHeight / 2)?.closest('dialog');
    return over?.matches(':modal') ? over : [...document.querySelectorAll('dialog:modal')].at(-1) || null;
  }

  // Whether the focus was moved by the keyboard: after a click in the chat, arrows still scroll it.
  let byKeyboard = false;
  let last = null;                                         // { dialog, box }: where the focus was, for a list drawn again
  document.addEventListener('keydown', () => { byKeyboard = true; }, true);
  document.addEventListener('pointerdown', () => { byKeyboard = false; }, true);
  // One (?) note at a time: the focused one while the keyboard moves, the one under the pointer once the mouse does.
  const lead = (by) => { if (document.documentElement.dataset.by !== by) document.documentElement.dataset.by = by; };
  document.addEventListener('keydown', (event) => { if (event.key === 'Tab' || event.key.startsWith('Arrow')) lead('keys'); }, true);
  document.addEventListener('pointermove', (event) => { if (event.movementX || event.movementY) lead('pointer'); }, true);
  document.addEventListener('pointerdown', () => lead('pointer'), true);
  let focusedByKeyboard = false;
  document.addEventListener('focusin', (event) => {
    focusedByKeyboard = byKeyboard;
    if (event.target.matches('dialog')) return;
    last = { dialog: event.target.closest('dialog'), box: event.target.getBoundingClientRect() };
  });

  // A page of Settings fades at its top and bottom, over its content: a focused control is brought out of the fade
  // (and from under the buttons that stay at the bottom), so its ring is whole.
  const FADE = 34;
  function clearOfFade(node) {
    const page = node.closest('.tab-panel');
    if (!page || node.closest('.dialog-actions') || !scrolls(page)) return;
    const bar = page.querySelector(':scope > .dialog-actions');
    const view = page.getBoundingClientRect();
    const box = node.getBoundingClientRect();
    const top = view.top + FADE;
    const bottom = (bar && shown(bar) ? bar.getBoundingClientRect().top : view.bottom) - FADE;
    if (box.height > bottom - top) return;
    if (box.bottom > bottom) page.scrollTop += box.bottom - bottom;
    else if (box.top < top) page.scrollTop -= top - box.top;
  }

  // The focus ring goes inside a control when a box around it would cut it off, or a neighbour stands over it.
  const RING = 4;
  function fitRing(node) {
    node.classList.remove('ring-inside');
    if (!node.isConnected || !node.matches(':focus-visible')) return;
    const box = node.getBoundingClientRect();
    const near = (other) => {
      const b = other?.getBoundingClientRect();
      return !!b?.width && b.left < box.right + RING && b.right > box.left - RING && b.top < box.bottom + RING && b.bottom > box.top - RING;
    };
    if (node.matches('button, a, summary, li') && (near(node.previousElementSibling) || near(node.nextElementSibling))) {
      node.classList.add('ring-inside');
      return;
    }
    for (let up = node.parentElement; up && up !== document.body; up = up.parentElement) {
      const style = getComputedStyle(up);
      const cutsX = style.overflowX !== 'visible';
      const cutsY = style.overflowY !== 'visible';
      if (!cutsX && !cutsY) continue;
      const view = up.getBoundingClientRect();
      const left = view.left + up.clientLeft;
      const top = view.top + up.clientTop;
      if ((cutsX && (box.left - RING < left - 0.5 || box.right + RING > left + up.clientWidth + 0.5))
        || (cutsY && (box.top - RING < top - 0.5 || box.bottom + RING > top + up.clientHeight + 0.5))) {
        node.classList.add('ring-inside');
        return;
      }
    }
  }
  document.addEventListener('focusin', (event) => requestAnimationFrame(() => {
    if (focusedByKeyboard && event.target.isConnected) clearOfFade(event.target);
    fitRing(event.target);
  }));
  document.addEventListener('focusout', (event) => event.target.classList?.remove('ring-inside'));

  function focus(node) {
    node.focus({ focusVisible: true, preventScroll: true });
    node.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  const scrolls = (node) => /auto|scroll/.test(getComputedStyle(node).overflowY) && node.scrollHeight > node.clientHeight + 1;
  const gap = (a1, a2, b1, b2) => Math.max(0, b1 - a2, a1 - b2);

  // The nearest control in a direction. Inside a scrolled list its own controls come first, then what is around it;
  // { page } when that page should scroll instead (a long text, nothing to focus nearby).
  function nearest(from, box, scope, way) {
    const vertical = way === 'up' || way === 'down';
    const scrollers = new Map();
    const scroller = (node) => {
      if (!scrollers.has(node)) scrollers.set(node, scrolls(node));
      return scrollers.get(node);
    };
    const visibleFrom = (node, rect) => {                  // not scrolled out of a list the focus is not in
      for (let up = node.parentElement; up && up !== scope && !up.contains(from); up = up.parentElement) {
        if (!scroller(up)) continue;
        const view = up.getBoundingClientRect();
        if (rect.bottom <= view.top + 4 || rect.top >= view.bottom - 4) return false;
      }
      return true;
    };
    const found = [];
    for (const node of controls(scope)) {
      if (node === from || (vertical && node.matches(NOTES))) continue;   // up and down go by the marks; left, right and Tab reach them
      const rect = node.getBoundingClientRect();
      // A row with buttons in it (a chat): right goes to its buttons, left from the first of them to the row.
      const inner = from.contains(node);
      const outer = node.contains(from);
      if ((inner && way !== 'right') || (outer && way !== 'left')) continue;
      const along = inner ? rect.left - box.left : outer ? box.left - rect.left : { up: box.top - rect.bottom, down: rect.top - box.bottom, left: box.left - rect.right, right: rect.left - box.right }[way];
      if (along < -4) continue;
      const aside = vertical ? gap(box.left, box.right, rect.left, rect.right) : gap(box.top, box.bottom, rect.top, rect.bottom);
      if (!vertical && aside > 0) continue;
      if (!visibleFrom(node, rect)) continue;
      found.push({ node, along, score: Math.max(0, along) + Math.min(aside * 0.4, 30),   // the next line first, even at its other end
        bar: !!node.closest('.dialog-actions') });
    }
    const best = (list) => list.reduce((a, b) => (!a || b.score < a.score ? b : a), null);
    const inBar = !!from.closest?.('.dialog-actions');
    for (let area = from.parentElement; area; area = area.parentElement) {
      const end = area === scope || !scope.contains(area);
      if (!end && !scroller(area)) continue;
      const inside = found.filter((item) => area.contains(item.node));
      const pick = best(inside.filter((item) => inBar || !item.bar));
      const room = vertical && !inBar && scroller(area)
        && (way === 'up' ? area.scrollTop > 1 : area.scrollTop + area.clientHeight < area.scrollHeight - 1);
      if (pick && !(room && pick.along > area.clientHeight * 0.8)) return pick.node;
      if (room) return { page: area };
      const bar = best(inside);
      if (bar) return bar.node;
      if (end) break;
    }
    return null;
  }

  function first(scope) {
    const list = controls(scope).filter((node) => !node.matches(NOTES));
    if (last?.box.width && last.dialog === scope) {        // the focused control was drawn again: the one now in its place
      const far = (node) => { const b = node.getBoundingClientRect(); return Math.hypot(b.left - last.box.left, b.top - last.box.top); };
      return list.reduce((a, b) => (!a || far(b) < far(a) ? b : a), null);
    }
    return scope.querySelector('[role="tab"].active') || list[0] || null;
  }

  // ---------------------------------------------------------------- menus

  let before = null;                                       // what had the focus when the menu took it
  let fromList = false;
  const rows = (menu) => [...menu.querySelectorAll('.menu-item')].filter((row) => !row.disabled);
  function enterMenu(row) {
    if (!row) return;
    if (!active()?.closest?.('.menu')) {
      before = active();
      fromList = !!before?.closest?.('#chat-list');
    }
    row.focus({ focusVisible: true });
  }
  // closeMenu calls it before hiding the menu, so the focus goes back to where it was.
  window.leaveMenu = () => {
    if (active()?.closest?.('.menu')) {
      const back = before?.isConnected ? before : fromList ? findPlace(stop) : null;   // the list may have been drawn again
      back?.focus({ preventScroll: true, focusVisible: byKeyboard });
    }
    before = null;
  };
  async function menuKey(event) {
    const menu = $('menu');
    const sub = $('submenu');
    const inSub = !sub.hidden && sub.contains(active());
    const list = rows(inSub ? sub : menu);
    const at = list.indexOf(active());
    const go = { ArrowDown: at + 1, ArrowUp: at < 0 ? list.length - 1 : at - 1, Tab: event.shiftKey ? (at < 0 ? list.length - 1 : at - 1) : at + 1, Home: 0, End: list.length - 1 }[event.key];
    const opens = at >= 0 && !inSub && list[at].classList.contains('has-sub');
    if (go !== undefined) {
      const row = list[(go + list.length) % list.length];
      if (!inSub) { sub.hidden = true; for (const r of list) r.classList.remove('open'); }
      enterMenu(row);
    } else if (event.key === 'Escape') {
      window.closeMenu();
    } else if (event.key === 'ArrowLeft') {
      if (inSub) { menu.querySelector('.menu-item.open')?.focus({ focusVisible: true }); sub.hidden = true; }
    } else if (event.key === 'ArrowRight' || ((event.key === 'Enter' || event.key === ' ') && opens)) {
      if (opens) {
        const row = list[at];
        await window.openSubmenuOf(row);
        if (active() === row && !sub.hidden) enterMenu(rows(sub)[0]);
      }
    } else if ((event.key === 'Enter' || event.key === ' ') && at >= 0) {
      list[at].click();
    } else return false;
    return true;
  }
  const MENU_KEYS = ['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'Tab', 'Escape', 'Enter', ' '];
  document.addEventListener('keydown', (event) => {
    if ($('menu').hidden || event.isComposing || event.metaKey || event.ctrlKey || event.altKey || !MENU_KEYS.includes(event.key)) return;
    // Enter and Space belong to the menu only once it has the focus; a card under it may still be answered.
    if ((event.key === 'Enter' || event.key === ' ') && !active()?.closest?.('.menu')) return;
    event.preventDefault();                                // Escape closes the menu, not the dialog under it
    event.stopImmediatePropagation();
    menuKey(event);
  }, true);

  // ---------------------------------------------------------------- arrows, Enter, the menu key

  window.addEventListener('keydown', (event) => {
    if (event.defaultPrevented || event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return;
    const node = active();
    const dialog = topDialog();
    // Menu key or Shift+F10: the context menu of the focused row, at the row.
    if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
      const owner = node?.closest?.('#chat-list li, .section-head, .chats-browser-row');
      if (!owner) return;
      event.preventDefault();
      const box = owner.getBoundingClientRect();
      owner.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: box.left + 24, clientY: box.bottom - 6 }));
      enterMenu(rows($('menu'))[0]);
      return;
    }
    if (event.shiftKey) return;
    if (event.key === 'Enter' || event.key === ' ') {
      if (!node || node === document.body) return;
      const enter = event.key === 'Enter';
      // In a form Enter on these would save and close it instead.
      if (enter && node.matches('input[type="checkbox"], input[type="radio"]')) { event.preventDefault(); node.click(); }
      else if (enter && node.matches('select')) { event.preventDefault(); try { node.showPicker(); } catch { /* no picker */ } }
      else if (node.matches('[data-key-click]')) { event.preventDefault(); if (!event.repeat) node.click(); }
      return;
    }
    const way = ARROWS[event.key];
    if (!way) return;
    const vertical = way === 'up' || way === 'down';
    const idle = !node || node === document.body || node === dialog;
    if (!dialog && (idle || typing(node) || !(focusedByKeyboard || node.closest('#chat-list')))) return;
    if (!idle) {
      if (typing(node) && (!vertical || node.isContentEditable)) return;                              // the caret's keys
      if (node.matches('textarea') && (node.selectionStart !== node.selectionEnd                       // out of a text from its ends
        || node.selectionEnd !== (way === 'down' ? node.value.length : 0))) return;
      if (node.matches('input[type="range"]') && !vertical) return;
      if (node.matches('input[type="radio"]') && node.name) return;                                   // the browser's own group
    }
    const go = (target) => { event.preventDefault(); if (target) focus(target); };
    if (idle) return go(first(dialog));
    if (dialog?.matches('.confirm-dialog')) {              // two buttons: every arrow goes to the next one, around
      const buttons = controls(dialog);
      return go(buttons[(buttons.indexOf(node) + (way === 'left' || way === 'up' ? -1 : 1) + buttons.length) % buttons.length]);
    }
    // A strip of tabs: the arrows along it switch them, around; a column of them ends at its first and last, so the
    // arrows go on to what is over and under it, and the ones across it go to the page beside.
    const tablist = node.matches('[role="tab"]') && node.closest('[role="tablist"]');
    const column = tablist && tablist.getAttribute('aria-orientation') === 'vertical';
    if (tablist && vertical === !!column) {
      const tabs = controls(tablist).filter((tab) => tab.matches('[role="tab"]'));
      const to = tabs.indexOf(node) + (way === 'left' || way === 'up' ? -1 : 1);
      const next = column ? tabs[to] : tabs[(to + tabs.length) % tabs.length];
      if (next) {
        go(next);
        next.click();
        return;
      }
    }
    let target = nearest(node, node.getBoundingClientRect(), dialog || node.closest('#chat-list') || document.body, way);
    if (!target && !vertical) {                            // between a column of tabs and its page, at any height
      const side = node.closest('.tab-panel')?.querySelector('[role="tablist"][aria-orientation="vertical"]');
      if (way === 'left' && side && !side.contains(node)) target = side.querySelector('[role="tab"].active');
      if (way === 'right' && column) target = controls(node.closest('.tab-panel')).find((item) => !tablist.contains(item) && !item.closest('.dialog-actions'));
    }
    // Into a strip of tabs: at its open tab.
    const strip = target?.matches?.('[role="tab"]') && target.closest('[role="tablist"]');
    if (strip && strip !== tablist) target = [...strip.querySelectorAll('[role="tab"].active')].find(reachable) || target;
    if (!target?.page) return go(target);
    event.preventDefault();                                // the focused control may not pass the key on (a text field)
    target.page.scrollBy({ top: way === 'up' ? -60 : 60 });
  });

  // ---------------------------------------------------------------- Escape leaves the chat box

  // Out of the text the chat itself has the keys: up, down, Page Up, Space scroll it, left and right go to the buttons
  // around the box, Enter goes back to the text. The draft stays. What is open over the chat takes the Escape first.
  const messages = $('messages');
  const overChat = () => [...document.querySelectorAll('#viewer, .selection-pop, #update-pop')].some((node) => !node.hidden && shown(node));
  $('input').addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented || !$('menu').hidden || overChat()) return;
    event.preventDefault();
    messages.tabIndex = -1;
    messages.focus({ preventScroll: true });
  });
  messages.addEventListener('blur', () => messages.removeAttribute('tabindex'));
  messages.addEventListener('keydown', (event) => {
    if (event.target !== messages || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    const way = ARROWS[event.key];
    if (event.key === 'Enter') {
      event.preventDefault();
      $('input').focus();
    } else if (way && !((way === 'up' || way === 'down') && scrolls(messages))) {
      event.preventDefault();
      const target = nearest($('input'), $('input').getBoundingClientRect(), document.body, way);
      if (target && !target.page) focus(target);
    } else if (way) event.stopPropagation();               // the browser scrolls it
  });

  // ---------------------------------------------------------------- one Tab stop per tab strip and for the chat list

  // The chat list is one stop: Tab enters it at the row last used (or the open chat), arrows walk it.
  const list = $('chat-list');
  const place = (node) => node && { chat: node.closest('li')?.dataset.chat, section: node.closest('.section-head')?.dataset.section, own: node.matches('li'),
    name: node.className.split(' ').filter((c) => c && !['active', 'folded', 'pinned'].includes(c)).map((c) => `.${CSS.escape(c)}`).join('') };
  let stop = null;                                         // the place of that row, kept while the list is drawn again
  function findPlace(at) {
    if (!at) return null;
    const row = at.chat ? [...list.querySelectorAll('li[data-chat]')].find((li) => li.dataset.chat === at.chat)
      : at.section ? [...list.querySelectorAll('.section-head')].find((head) => head.dataset.section === at.section) : null;
    return row && (at.own ? row : (at.name && row.querySelector(at.name)) || (at.chat ? row : row.querySelector('button')));
  }
  function markStops() {
    const all = list.querySelectorAll('button, li[data-chat], li[data-draft]');
    const current = findPlace(stop) || list.querySelector('li.active[data-chat]') || all[0];
    for (const node of all) node.tabIndex = node === current ? 0 : -1;
  }
  list.addEventListener('focusin', (event) => { stop = place(event.target); markStops(); });
  // renderChatList replaces every row: the focus goes to the same row of the new list.
  window.redrawChatList = (draw) => {
    const had = list.contains(active()) && !typing(active()) ? place(active()) : null;
    draw();
    for (const row of list.querySelectorAll('li[data-chat], li[data-draft]')) row.dataset.keyClick = '';
    markStops();
    if (had) (findPlace(had) || list.querySelector('[tabindex="0"]'))?.focus({ preventScroll: true });
  };
  const tabStops = () => {
    for (const strip of document.querySelectorAll('[role="tablist"]')) {
      for (const tab of strip.querySelectorAll('[role="tab"]')) {
        const on = tab.classList.contains('active');
        if (tab.tabIndex !== (on ? 0 : -1)) tab.tabIndex = on ? 0 : -1;
        if (tab.getAttribute('aria-selected') !== String(on)) tab.setAttribute('aria-selected', String(on));
      }
    }
  };
  tabStops();
  const tabWatch = new MutationObserver(tabStops);
  for (const strip of document.querySelectorAll('[role="tablist"]')) tabWatch.observe(strip, { subtree: true, attributes: true, attributeFilter: ['class'] });
})();
