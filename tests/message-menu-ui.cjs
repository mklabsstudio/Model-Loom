// Real app entry point, isolated profile and a made-up saved chat (its IPC answered here): selecting text in the
// chat shows Reply / Copy, a right click on a message shows its menu, a selection attached as context goes in the
// message as a quote, and Pin as chapter puts a chapter in the header that survives reopening the chat.
const { app, ipcMain } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-message-menu-ui-'));
const project = path.join(profile, 'project');
fs.mkdirSync(project);
app.setPath('userData', profile);
app.setName('Model Loom Message Menu Test');
const loaded = new Promise(resolve => app.once('browser-window-created', (_event, win) => {
  win.hide(); win.webContents.once('did-finish-load', () => resolve(win));
}));
const sdkId = '11111111-2222-3333-4444-555555555555';
const history = [
  { type: 'user', uuid: 'u1', time: 1, message: { role: 'user', content: 'How do I install the display?' } },
  { type: 'assistant', uuid: 'a1', time: 2, message: { role: 'assistant', content: [{ type: 'text', text: 'I installed the new RMC Display and it is running.' }] } },
  { type: 'user', uuid: 'u2', time: 3, message: { role: 'user', content: 'And the web display?' } },
  { type: 'assistant', uuid: 'a2', time: 4, message: { role: 'assistant', content: [{ type: 'text', text: 'The web display listens on port 8080.' }] } },
];
const sent = [];
const forks = [];

async function exercise({ sdkId }) {
  const check = (value, message) => { if (!value) throw Error(message); };
  const until = async (condition, stage) => { for (let i = 0; i < 150; i++) { if (condition()) return; await new Promise(r => setTimeout(r, 20)); } throw Error('Timed out: ' + stage); };
  const $ = id => document.getElementById(id);
  await until(() => document.querySelector(`#chat-list li[data-key="${sdkId}"], #chat-list [data-key="${sdkId}"]`) || [...document.querySelectorAll('#chat-list li')].some(li => li.textContent.includes('How do I install')), 'chat in the list');
  const row = [...document.querySelectorAll('#chat-list li')].find(li => li.textContent.includes('How do I install'));
  row.click();
  await until(() => document.querySelectorAll('#messages .msg.assistant').length === 2, 'history shown');

  const select = (node, from, to) => {
    const text = [...node.childNodes].length ? document.createTreeWalker(node, NodeFilter.SHOW_TEXT).nextNode() : node;
    const range = document.createRange();
    range.setStart(text, from); range.setEnd(text, to);
    const selection = window.getSelection();
    selection.removeAllRanges(); selection.addRange(range);
  };
  const answer = document.querySelectorAll('#messages .msg.assistant .text')[0];
  $('input').value = 'a draft';                           // set before selecting: changing a focused box clears the selection
  $('input').blur();
  select(answer, 0, 21);                                  // "I installed the new R"
  answer.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }));
  const pop = document.querySelector('.selection-pop');
  await until(() => !pop.hidden, 'selection pop');
  const popLabels = [...pop.querySelectorAll('button')].map(b => b.textContent);
  check(JSON.stringify(popLabels) === '["Reply","Copy"]', 'Pop buttons: ' + popLabels);

  // Reply: a box under the selection with the quote; Enter sends the quote and the answer, the chat box keeps its draft.
  pop.querySelector('button').click();
  check(pop.hidden, 'Pop stayed after Reply');
  const reply = document.querySelector('.reply-box');
  check(!reply.hidden, 'Reply box did not open');
  check(reply.querySelector('.reply-quote').textContent === 'I installed the new R', 'Reply quote: ' + reply.querySelector('.reply-quote').textContent);
  check(/^Reply to /.test(reply.querySelector('.reply-input').placeholder), 'Placeholder: ' + reply.querySelector('.reply-input').placeholder);
  check(document.activeElement === reply.querySelector('.reply-input'), 'Reply field not focused');
  const field = reply.querySelector('.reply-input');
  field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  check(!reply.hidden, 'Empty reply closed the box');
  field.value = 'Перевір';
  field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  check(reply.hidden, 'Reply box stayed after sending');
  await until(() => document.querySelectorAll('#messages .msg.user').length === 3, 'reply sent');
  check($('input').value === 'a draft', 'Reply touched the chat box: ' + $('input').value);
  $('input').value = '';
  // Escape closes it without sending.
  select(answer, 0, 21);
  answer.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }));
  await until(() => !pop.hidden, 'selection pop again');
  pop.querySelector('button').click();
  field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  check(reply.hidden, 'Escape did not close the reply box');
  // The button beside the field adds the quote to the chat box as an attachment, with what was typed.
  select(answer, 0, 21);
  answer.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }));
  await until(() => !pop.hidden, 'selection pop for Add to chat');
  pop.querySelector('button').click();
  field.value = 'see this';
  reply.querySelector('.reply-send').click();
  check(reply.hidden, 'Add to chat did not close the reply box');
  check(document.querySelectorAll('#attachments .attachment.quote').length === 1, 'Add to chat did not attach the quote');
  check($('input').value === 'see this', 'Typed text did not go to the chat box: ' + $('input').value);
  check(document.querySelectorAll('#messages .msg.user').length === 3, 'Add to chat sent a message');
  document.querySelector('#attachments .attachment.quote .attachment-remove').click();
  $('input').value = '';

  // Right click on the answer with the selection.
  select(answer, 0, 21);
  answer.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 200 }));
  await until(() => !$('menu').hidden, 'message menu');
  const labels = [...$('menu').querySelectorAll('.menu-item .menu-label > span')].map(n => n.textContent);
  check(JSON.stringify(labels) === JSON.stringify(['Copy', 'Copy message', 'Attach selection as context', 'Pin as chapter', 'Fork from here']), 'Menu: ' + labels);
  // Attach selection as context → a quote chip; sent as a quote before the typed text.
  [...$('menu').querySelectorAll('.menu-item')].find(n => n.textContent.includes('Attach selection')).click();
  await until(() => document.querySelector('#attachments .attachment.quote'), 'quote chip');
  check(document.querySelector('#attachments .attachment.quote').textContent.includes('I installed the new R'), 'Chip name');

  // ⇧⌘L attaches the selection too.
  select(answer, 12, 23);
  document.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, code: 'KeyL', key: 'L', shiftKey: true, metaKey: !navigator.userAgent.includes('Windows'), ctrlKey: navigator.userAgent.includes('Windows') }));
  check(document.querySelectorAll('#attachments .attachment.quote').length === 2, 'Shortcut did not attach');

  // Without a selection: no Copy / Attach; Pin as chapter.
  window.getSelection().removeAllRanges();
  const second = document.querySelectorAll('#messages .msg.assistant')[1];
  second.querySelector('.text').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 300 }));
  const plain = [...$('menu').querySelectorAll('.menu-item .menu-label > span')].map(n => n.textContent);
  check(JSON.stringify(plain) === JSON.stringify(['Copy message', 'Pin as chapter', 'Fork from here']), 'Plain menu: ' + plain);
  [...$('menu').querySelectorAll('.menu-item')].find(n => n.textContent.includes('Pin as chapter')).click();
  await until(() => document.querySelector('#messages .chapter-mark'), 'chapter mark');
  check(document.querySelector('#messages .chapter-mark').nextElementSibling === second, 'Mark is not above the message');
  check(!$('chapters').hidden, 'Chapters button hidden');
  $('chapters').click();
  const chapterLabels = [...$('menu').querySelectorAll('.menu-item')].map(n => n.textContent);
  check(chapterLabels.length === 1 && chapterLabels[0].includes('The web display listens on port 8080.'), 'Chapters menu: ' + chapterLabels);
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));

  // Right click on the user's message: Fork from here puts it back in the box (forkBefore).
  const user = document.querySelectorAll('#messages .msg.user')[1];
  user.querySelector('.bubble-text').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 300, clientY: 100 }));
  const userLabels = [...$('menu').querySelectorAll('.menu-item .menu-label > span')].map(n => n.textContent);
  check(JSON.stringify(userLabels) === JSON.stringify(['Copy message', 'Pin as chapter', 'Fork from here']), 'User menu: ' + userLabels);
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));

  // Send: both quotes, then the typed text, in one message; the chips are gone.
  $('input').value = 'Thanks';
  $('input').dispatchEvent(new Event('input'));
  $('composer').requestSubmit();
  await until(() => !document.querySelector('#attachments .attachment.quote'), 'chips sent');
  await until(() => document.querySelectorAll('#messages .msg.user').length === 4, 'bubble sent');
  const bubble = [...document.querySelectorAll('#messages .msg.user')].at(-1);
  check(bubble.querySelectorAll('blockquote').length >= 1, 'Sent bubble has no quote');

  // Translated menu.
  window.i18n.setLanguage('uk');
  second.querySelector('.text').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 300 }));
  await new Promise(r => setTimeout(r, 0));
  const ukrainian = $('menu').textContent;
  check(ukrainian.includes('Відкріпити розділ') && ukrainian.includes('Відгалузити звідси'), 'Ukrainian menu: ' + ukrainian);
  window.i18n.setLanguage('en');
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  return { ok: true, chapters: JSON.parse(localStorage.getItem('chapters'))[sdkId].length };
}

async function reopen({ sdkId }) {
  // The chapter is still there after the chat's view is drawn anew from its history.
  const until = async (condition, stage) => { for (let i = 0; i < 150; i++) { if (condition()) return; await new Promise(r => setTimeout(r, 20)); } throw Error('Timed out: ' + stage); };
  await until(() => [...document.querySelectorAll('#chat-list li')].some(li => li.textContent.includes('How do I install')), 'chat in the list after reload');
  [...document.querySelectorAll('#chat-list li')].find(li => li.textContent.includes('How do I install')).click();
  await until(() => document.querySelectorAll('#messages .msg.assistant').length === 2, 'history after reload');
  await until(() => document.querySelector('#messages .chapter-mark'), 'chapter after reload');
  const mark = document.querySelector('#messages .chapter-mark');
  if (!mark.nextElementSibling.textContent.includes('port 8080')) throw Error('Chapter found the wrong message');
  if (document.getElementById('chapters').hidden) throw Error('Chapters button hidden after reload');
  return { ok: true, sdkId };
}

(async () => {
  try {
    const root = path.resolve(__dirname, '..');
    await import(pathToFileURL(path.join(root, 'src/main.js')).href);
    const answer = (channel, handler) => { ipcMain.removeHandler(channel); ipcMain.handle(channel, handler); };
    answer('history:all', () => [{ sessionId: sdkId, cwd: project, lastModified: Date.now(), firstPrompt: 'How do I install the display?' }]);
    answer('session:create', (_e, options) => ({ id: 'test-' + Date.now(), cwd: options.cwd, sdkSessionId: options.resume, provider: '' }));
    answer('history:messages', () => history);
    answer('session:send', (_e, { text }) => { sent.push(text); });
    answer('chats:fork', (_e, args) => { forks.push(args); return { sessionId: sdkId }; });
    answer('session:context', () => null);
    answer('tasks:list', () => []);
    const win = await loaded;
    const errors = [];
    win.webContents.on('console-message', (_event, level, message) => { if (level === 3) errors.push(message); });
    await new Promise(resolve => setTimeout(resolve, 500));
    const result = await win.webContents.executeJavaScript('(' + exercise.toString() + ')(' + JSON.stringify({ sdkId }) + ')');
    assert.equal(result.ok, true);
    assert.equal(result.chapters, 1);
    assert.equal(sent.length, 2);
    assert.equal(sent[0], '> I installed the new R\n\nПеревір');
    assert.equal(sent[1], '> I installed the new R\n\n> the new RMC\n\nThanks');
    fs.writeFileSync(path.join(profile, 'message-menu.png'), (await win.webContents.capturePage()).toPNG());
    win.webContents.reload();
    await new Promise(resolve => win.webContents.once('did-finish-load', resolve));
    await new Promise(resolve => setTimeout(resolve, 500));
    const again = await win.webContents.executeJavaScript('(' + reopen.toString() + ')(' + JSON.stringify({ sdkId }) + ')');
    assert.equal(again.ok, true);
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ ...result, reopened: true, sent, screenshots: profile, consoleErrors: errors.length }));
    app.quit();
  } catch (error) { console.error(error.stack); app.exit(1); }
})();
