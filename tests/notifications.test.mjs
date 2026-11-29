// Settings → Notifications in the renderer: when a chat's notice is shown, one per turn's end, and the "limit has
// reset" timer. The code is cut from app.js and run with stubs, as tests/codex-usage-ui.cjs does for usage.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../src/renderer/app.js', import.meta.url), 'utf8');
const code = source.slice(source.indexOf('  const NOTIFY_TEXT = {'), source.indexOf('  function markUnseen(session) {'));

function load({ prefs = {}, focused = false, activeId = 'a', windows = [] } = {}) {
  const sent = [];
  const timers = [];
  const ctx = {
    state: { settings: { notifications: prefs, activeProvider: 'claude', multis: [] }, activeId, sessions: new Map() },
    document: { hasFocus: () => focused },
    window: { desk: { notify: async (note) => sent.push(note), onNotificationOpen: () => {} }, i18n: { t: (text) => text } },
    limitWindows: () => windows,
    MULTI: 'multi:',
    activate() {}, chatEntries: () => [], openEntry() {},
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout() {},
    Date, Math, Number, Map, Set, String,
  };
  vm.createContext(ctx);
  vm.runInContext(`${code}; this.notify = notify; this.notifyResult = notifyResult; this.resetTimeFromText = resetTimeFromText;`, ctx);
  return { ctx, sent, timers };
}
const chat = (id = 'b') => ({ id, title: 'Chat', provider: 'claude', notified: '' });

test('default mode: no notice for the chat on screen with the window in front, one for another chat', () => {
  const { ctx, sent } = load({ focused: true, activeId: 'a' });
  ctx.notify(chat('a'), 'done');
  ctx.notify(chat('b'), 'done');
  assert.deepEqual(sent.map((n) => n.chatId), ['b']);
});

test('background mode skips every chat while the window is in front; always mode shows them all', () => {
  const background = load({ prefs: { when: 'background' }, focused: true });
  background.ctx.notify(chat('b'), 'action');
  assert.equal(background.sent.length, 0);
  const always = load({ prefs: { when: 'always' }, focused: true, activeId: 'a' });
  always.ctx.notify(chat('a'), 'action');
  assert.equal(always.sent.length, 1);
});

test('a limit is not followed by "finished" in the same turn; actions always come', () => {
  const { ctx, sent } = load();
  const s = chat();
  ctx.notify(s, 'limit', 'You have hit your limit');
  ctx.notify(s, 'done');
  ctx.notify(s, 'action');
  ctx.notify(s, 'action');
  assert.deepEqual(sent.map((n) => n.body.split(':')[0]), ['Limit reached', 'Needs action', 'Needs action']);
});

test('provider limit banners and failures use the Limit switch independently of Error', () => {
  const { ctx, sent, timers } = load({ prefs: { error: false } });
  const banner = "You've hit your 5-hour limit · resets 3:50pm (Europe/Kiev)";
  ctx.notifyResult(chat('failed'), true, banner);
  ctx.notifyResult(chat('completed'), false, banner);
  ctx.notifyResult(chat('rate'), true, 'Too many requests', 'rate_limit_error');
  ctx.notifyResult(chat('ordinary'), true, 'Connection closed');
  ctx.notifyResult(chat('discussion'), false, 'The rate limit is 100 requests per minute.');
  assert.deepEqual(sent.map((note) => note.chatId), ['failed', 'completed', 'rate', 'discussion']);
  assert.ok(sent.slice(0, 3).every((note) => note.body.startsWith('Limit reached:')));
  assert.equal(sent[3].body, 'Finished the task');
  assert.equal(timers.length, 2);
});

test('switched off kinds and the master switch send nothing', () => {
  assert.equal((() => { const l = load({ prefs: { done: false } }); l.ctx.notify(chat(), 'done'); return l.sent.length; })(), 0);
  assert.equal((() => { const l = load({ prefs: { enabled: false } }); l.ctx.notify(chat(), 'error'); return l.sent.length; })(), 0);
});

test('limit reset: timed from the used-up usage window of the chat\'s AI, then a reset notice', () => {
  const resetsAt = Date.now() + 3_600_000;
  const { ctx, sent, timers } = load({ windows: [{ id: 'claude', percent: 100, resetsAt }, { id: 'other', percent: 100, resetsAt: resetsAt + 9e6 }] });
  ctx.notify(chat(), 'limit');
  assert.equal(timers.length, 1);
  assert.ok(Math.abs(timers[0].ms - (resetsAt - Date.now() + 30_000)) < 1000);
  timers[0].fn();
  assert.equal(sent.at(-1).body, 'The limit has reset: the chat can go on');
});

test('limit reset: falls back to the time in the limit text; none known, no timer', () => {
  const { ctx, timers } = load();
  const at = new Date(ctx.resetTimeFromText('You have hit your limit · resets 3pm (Europe/Kyiv)'));
  assert.equal(at.getHours(), 15);
  assert.ok(at.getTime() > Date.now());
  assert.equal(new Date(ctx.resetTimeFromText('limit, resets 9:30')).getMinutes(), 30);
  ctx.notify(chat(), 'limit', 'Usage limit reached');
  assert.equal(timers.length, 0);
});
