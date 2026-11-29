import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mock, test } from 'node:test';
mock.module('electron', { namedExports: { BrowserWindow: class {}, screen: {} } });
const { ComputerUseCursor, cursorPoint } = await import('../src/computer-cursor.js');

const observation = { frame: { x: -800, y: 100, width: 800, height: 600 }, imageWidth: 400, imageHeight: 300, windowId: 11 };
const detail = (x = 200) => ({ targetId: 'target', action: 'click', observation, args: { x, y: 150 } });
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
class Window extends EventEmitter {
  constructor(options) {
    super(); this.options = options; this.visible = false; this.destroyed = false; this.states = [];
    this.webContents = {
      setWindowOpenHandler: handler => { this.windowOpen = handler; },
      executeJavaScript: async script => { this.states.push(JSON.parse(script.match(/update\((.*)\)$/s)[1])); },
    };
  }
  setIgnoreMouseEvents(value) { this.ignoreMouse = value; }
  setFocusable(value) { this.focusable = value; }
  setAlwaysOnTop(...value) { this.top = value; }
  setContentProtection(value) { this.protected = value; }
  setVisibleOnAllWorkspaces(...value) { this.spaces = value; }
  async loadFile(file) { this.file = file; }
  isDestroyed() { return this.destroyed; }
  setBounds(bounds) { this.bounds = bounds; }
  showInactive() { this.visible = true; }
  hide() { this.visible = false; }
  destroy() { this.destroyed = true; this.visible = false; this.emit('closed'); }
}
function fixture(t, options = {}) {
  const windows = [];
  const cursor = new ComputerUseCursor({ platform: 'darwin', duration: 1,
    makeWindow: opts => { const window = new Window(opts); windows.push(window); return window; }, ...options });
  t.after(() => cursor.close());
  return { cursor, windows, session: {} };
}

test('image points and Accessibility element centers map to global coordinates, including negative monitors', () => {
  assert.deepEqual(cursorPoint(detail()), { x: -400, y: 400, u: .5, v: .5, windowId: 11 });
  assert.deepEqual(cursorPoint({ action: 'press', observation, element: { frame: { x: 100, y: 200, width: 40, height: 60 } } }),
    { x: -680, y: 330, u: .15, v: 230 / 600, windowId: 11 });
  for (const args of [{ x: 400, y: 0 }, { x: NaN, y: 0 }, { x: -1, y: 0 }]) assert.equal(cursorPoint({ ...detail(), args }), null);
  assert.equal(cursorPoint({ ...detail(), action: 'observe' }), null);
  assert.equal(cursorPoint({ action: 'press', observation, element: {} }), null);
});

test('keyboard indicators require a confirmed point in the same window', () => {
  assert.equal(cursorPoint({ action: 'type', observation }), null);
  assert.equal(cursorPoint({ action: 'key', observation, previous: { windowId: 12, u: .5, v: .5 } }), null);
  assert.equal(cursorPoint({ action: 'type', observation, previous: { windowId: 11, u: .5, v: .5 } }).x, -400);
});

test('overlay stays visible throughout thinking pauses and clears only when its task ends', async t => {
  const { cursor, windows, session } = fixture(t);
  const marker = await cursor.begin(session, detail());
  const window = windows[0];
  assert.equal(window.options.transparent, true);
  assert.equal(window.options.focusable, false);
  assert.equal(window.options.show, false);
  assert.equal(window.options.webPreferences.nodeIntegration, false);
  assert.equal(window.ignoreMouse, true);
  assert.equal(window.focusable, false);
  assert.equal(window.visible, true, 'stays at the point while the native input runs');
  assert.deepEqual(window.windowOpen(), { action: 'deny' });
  assert.equal(window.states.at(-1).phase, 'pending');
  assert.deepEqual(window.bounds, { x: -432, y: 368, width: 104, height: 104 });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await cursor.finish(marker);
  assert.equal(window.visible, true);
  assert.equal(window.states.at(-1).phase, 'completed');
  t.mock.timers.tick(60_000);
  assert.equal(window.visible, true, 'a thinking pause must not remove the last confirmed cursor');
  assert.equal(cursor.current, marker);
  cursor.clearSession(session);
  assert.equal(window.visible, false);
  assert.equal(cursor.current, null);
});

test('Windows physical coordinates are converted once to Electron DIP', async t => {
  let received;
  const { cursor, windows, session } = fixture(t, { platform: 'win32', toDip: point => { received = point; return { x: point.x / 2, y: point.y / 2 }; } });
  const marker = await cursor.begin(session, detail());
  assert.deepEqual(received, { x: -400, y: 400 });
  assert.deepEqual(marker.screenPoint, { x: -200, y: 200 });
  assert.deepEqual(windows[0].bounds, { x: -232, y: 168, width: 104, height: 104 });
  assert.equal(windows[0].spaces, undefined);
});

for (const platform of ['darwin', 'win32']) test(`${platform}: observing keeps the overlay on screen, then moves it to the window's current position`, async t => {
  const { cursor, windows, session } = fixture(t, { platform, toDip: point => ({ x: point.x / 2, y: point.y / 2 }) });
  const marker = await cursor.begin(session, detail());
  await cursor.finish(marker);
  assert.equal(cursor.suspend(), marker);
  assert.equal(windows[0].visible, true, 'capture must not make the cursor flicker');
  assert.equal(cursor.current, marker, 'capture must not end the cursor task');
  cursor.resume(marker, { session, targetId: 'target', observation: { ...observation, frame: { ...observation.frame, x: 100, y: 200 } } });
  assert.equal(windows[0].visible, true);
  const factor = platform === 'win32' ? 2 : 1;
  assert.equal(windows[0].bounds.x, 500 / factor - 32);
  assert.equal(windows[0].bounds.y, 500 / factor - 32);
});

test('Stop during capture cannot restore a stale cursor', async t => {
  const { cursor, windows, session } = fixture(t);
  await cursor.finish(await cursor.begin(session, detail()));
  const marker = cursor.suspend();
  cursor.clearSession(session);
  cursor.resume(marker, { session, targetId: 'target', observation });
  assert.equal(windows[0].visible, false);
  assert.equal(cursor.current, null);
});

for (const change of ['session', 'target', 'window', 'missing-image']) test(`capture does not restore a cursor after a ${change} change`, async t => {
  const { cursor, windows, session } = fixture(t);
  await cursor.finish(await cursor.begin(session, detail()));
  const marker = cursor.suspend();
  cursor.resume(marker, {
    session: change === 'session' ? {} : session,
    targetId: change === 'target' ? 'other' : 'target',
    observation: change === 'missing-image' ? null : { ...observation, windowId: change === 'window' ? 12 : 11 },
  });
  assert.equal(windows[0].visible, false);
  assert.equal(cursor.current, null);
});

test('Stop during movement hides the cursor and a stale completion cannot show it again', async t => {
  const { cursor, windows, session } = fixture(t, { duration: 100 });
  const pending = cursor.begin(session, detail());
  await pause(10);
  cursor.clearSession(session);
  assert.equal(await pending, null);
  assert.equal(windows[0].visible, false);
  await cursor.finish({ session });
  assert.equal(windows[0].visible, false);
});

test('grants, last points, release and cleanup are scoped to the owning session and target', async t => {
  const { cursor, windows, session } = fixture(t);
  const marker = await cursor.begin(session, detail());
  await cursor.finish(marker);
  cursor.clearSession({});
  assert.equal(windows[0].visible, true);
  const key = await cursor.begin(session, { targetId: 'target', action: 'key', observation });
  assert.ok(key);
  cursor.clearSession(session, 'target');
  assert.equal(windows[0].visible, false);
  assert.equal(await cursor.begin(session, { targetId: 'target', action: 'key', observation }), null);
  cursor.close();
  assert.equal(windows[0].destroyed, true);
  assert.equal(await cursor.begin(session, detail()), null);
});

test('a subsequent action without a pointer location also hides an earlier completion pulse', async t => {
  const { cursor, windows, session } = fixture(t);
  await cursor.finish(await cursor.begin(session, detail()));
  assert.equal(windows[0].visible, true);
  assert.equal(await cursor.begin({}, { targetId: 'other', action: 'key', observation }), null);
  assert.equal(windows[0].visible, false);
});

test('consecutive actions hand the cursor over without hiding it', async t => {
  const { cursor, windows, session } = fixture(t);
  const first = await cursor.begin(session, detail());
  await cursor.finish(first);
  let hidden = 0;
  const hide = windows[0].hide.bind(windows[0]);
  windows[0].hide = () => { hidden++; hide(); };
  const second = await cursor.begin(session, detail(300));
  assert.ok(second);
  assert.equal(hidden, 0, 'the next action must not hide the cursor first');
  assert.equal(windows[0].visible, true);
  assert.equal(first.controller.signal.aborted, true, 'the earlier action is finished with');
  await cursor.finish(second);
  assert.equal(hidden, 0);
  assert.equal(cursor.current, second);
});

test('a drag cursor glides through via points to the end and stays there', async t => {
  const { cursor, windows, session } = fixture(t);
  // image (100,100) -> screen (-600,300); via (100,200) -> (-600,500); end (300,200) -> (-200,500)
  const marker = await cursor.begin(session, { targetId: 'target', action: 'drag', observation, args: { x: 100, y: 100, via: [{ x: 100, y: 200 }], toX: 300, toY: 200 } });
  const window = windows[0], seen = [];
  const place = cursor.place.bind(cursor);
  cursor.place = point => { seen.push(point); place(point); };
  await cursor.trail(marker);
  assert.ok(seen.some(p => p.x === -600 && p.y === 500), 'passes the via point');
  assert.deepEqual(seen.at(-1), { x: -200, y: 500 });
  await cursor.finish(marker);
  assert.deepEqual(window.bounds, { x: -232, y: 468, width: 104, height: 104 });
  assert.equal(cursorPoint({ action: 'key', observation, previous: cursor.points.get(session).get('target') }).x, -200);
});

test('finish ends a drag trail early and places the cursor at the end', async t => {
  const { cursor, windows, session } = fixture(t);
  const marker = await cursor.begin(session, { targetId: 'target', action: 'drag', observation, args: { x: 0, y: 0, toX: 399, toY: 299 } });
  const trail = cursor.trail(marker);
  await pause(40);
  await cursor.finish(marker);
  await trail;
  assert.deepEqual(windows[0].bounds, { x: Math.round(-800 + 399 * 2 - 32), y: Math.round(100 + 299 * 2 - 32), width: 104, height: 104 });
});
