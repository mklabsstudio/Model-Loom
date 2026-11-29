import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';

const source = fs.readFileSync(new URL('../src/renderer/app.js', import.meta.url), 'utf8');
function fixture() {
  const rows = [];
  const state = { activeId: null, attachments: [], draft: { folder: '/repo' } };
  const context = vm.createContext({
    state, drafts: {}, attachmentDrafts: new Map(), shownDraftKey: 'new:/repo',
    active: () => null, escapeHtml: (s) => s,
    el: (tag, className, textContent) => ({ tag, className, textContent, dataset: {}, children: [], append(...items) { this.children.push(...items); }, querySelector() { return this.children.at(-1); } }),
    $: () => ({ querySelectorAll: () => rows }),
    setTimeout: () => 1, clearTimeout() {}, renderChatList() { context.renders++; }, renders: 0,
    draftSaveTimer: null, opened: [],
    setDraftFolder: async (...args) => context.opened.push(args), activate() {},
  });
  const start = source.indexOf('  function hasFolderDraft(');
  const helpers = source.slice(start, source.indexOf('\n  }', source.indexOf('  function folderDraftRow(', start)) + 4);
  vm.runInContext(helpers, context);
  const action = source.indexOf('  async function newChatIn(');
  vm.runInContext(source.slice(action, source.indexOf('\n  }', action) + 4), context);
  vm.runInContext(source.slice(source.indexOf('  function setDraft('), source.indexOf('  // Files and images attached')), context);
  return { context, rows, state };
}

test('folder draft row appears, updates in place, restores its folder and clears', async () => {
  const { context: c, rows } = fixture();
  assert.equal(c.hasFolderDraft('/repo'), false);
  c.setDraft('new:/repo', '  First\n line  ');
  assert.equal(c.renders, 1);
  assert.equal(c.hasFolderDraft('/repo'), true);
  const row = c.folderDraftRow('/repo');
  rows.push(row);
  assert.equal(row.className, 'active');
  assert.equal(row.children[1].textContent, 'Draft');
  assert.equal(row.children[2].textContent, 'First line');
  c.setDraft('new:/repo', 'Updated text');
  assert.equal(row.children[2].textContent, 'Updated text');
  assert.equal(c.renders, 1);
  await row.onclick();
  assert.deepEqual(Array.from(c.opened[0]), ['/repo', false]);
  c.setDraft('new:/repo', '  ');
  assert.equal(c.hasFolderDraft('/repo'), false);
  assert.equal(c.renders, 2);
});

test('attachment-only drafts exclude skills and follow live composer state', () => {
  const { context: c, state } = fixture();
  state.attachments = [{ kind: 'skill' }];
  assert.equal(c.hasFolderDraft('/repo'), false);
  state.attachments.push({ kind: 'file' });
  assert.equal(c.hasFolderDraft('/repo'), true);
  assert.equal(c.folderDraftRow('/repo').children[2].textContent, 'Attachments');
  state.attachments = [];
  c.attachmentDrafts.set('new:/other', [{ kind: 'image' }]);
  assert.equal(c.hasFolderDraft('/repo'), false);
  assert.equal(c.hasFolderDraft('/other'), true);
});

test('a collapsed folder with no chats still exposes its draft row', () => {
  const { context: c, state } = fixture();
  state.historyLoaded = true;
  state.settings = {};
  c.chatEntries = () => [];
  c.RECENT_COUNT = 5;
  c.collapsed = new Set(['folder:/repo']);
  c.folderName = (folder) => folder.split('/').at(-1);
  c.forkTree = () => [];
  c.foldersHead = () => ({ dataset: { head: 'folders' } });
  let nodes;
  c.$ = () => ({ replaceChildren: (...items) => { nodes = items; }, querySelectorAll: () => [] });
  c.draftKey = () => 'new:/repo';
  c.folderDrag = null;
  c.drafts['new:/repo'] = 'Unsent';
  const start = source.indexOf('  function renderChatList()');
  vm.runInContext(source.slice(start, source.indexOf('\n  }', start) + 4), c);
  c.renderChatList();
  assert.equal(nodes.length, 3);
  assert.equal(nodes[0].dataset.head, 'folders');
  assert.equal(nodes[1].dataset.section, 'folder:/repo');
  assert.equal(nodes[2].children[0].dataset.draft, 'new:/repo');
});
