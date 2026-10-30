import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mock, test } from 'node:test';
mock.module('electron', { namedExports: { BrowserWindow: class {}, screen: {} } });
const { ComputerUseNotice } = await import('../src/computer-notice.js');

class Window {
  constructor(options) { this.options = options; this.visible = false; this.destroyed = false; this.webContents = { setWindowOpenHandler: h => { this.windowOpen = h; }, on() {} }; }
  setIgnoreMouseEvents(value) { this.ignoreMouse = value; }
  setFocusable(value) { this.focusable = value; }
  setAlwaysOnTop(...value) { this.top = value; }
  setContentProtection(value) { this.protected = value; }
  setVisibleOnAllWorkspaces() {}
  async loadFile(file, options) { this.file = file; this.query = options.query; }
  isDestroyed() { return this.destroyed; }
  showInactive() { this.visible = true; }
  destroy() { this.destroyed = true; this.visible = false; }
}
const displays = [
  { id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, workArea: { x: 0, y: 25, width: 1440, height: 875 } },
  { id: 2, bounds: { x: 1440, y: -200, width: 1920, height: 1080 }, workArea: { x: 1440, y: -200, width: 1920, height: 1040 } },
];
function fixture() {
  const windows = [];
  const screen = Object.assign(new EventEmitter(), { getPrimaryDisplay: () => displays[0], getAllDisplays: () => displays });
  const notice = new ComputerUseNotice({ platform: 'darwin', screen, makeWindow: options => { const w = new Window(options); windows.push(w); return w; },
    text: () => ({ message: 'AI is controlling your computer', stop: 'Stop: ⌘⇧Esc' }) });
  return { notice, windows, screen };
}
const settle = () => new Promise(resolve => setImmediate(resolve));

test('a click-through, capture-protected frame on every display; the notice and stop shortcut on the main one', async () => {
  const { notice, windows } = fixture();
  notice.show(); notice.show();
  await settle();
  assert.equal(windows.length, 2, 'one window per display, shown once');
  for (const [i, window] of windows.entries()) {
    assert.deepEqual({ x: window.options.x, y: window.options.y, width: window.options.width, height: window.options.height }, displays[i].bounds);
    assert.equal(window.options.focusable, false);
    assert.equal(window.options.transparent, true);
    assert.equal(window.ignoreMouse, true, 'input passes through to the apps');
    assert.equal(window.protected, true, 'kept out of screenshots');
    assert.equal(window.visible, true);
    assert.deepEqual(window.windowOpen(), { action: 'deny' });
  }
  assert.deepEqual(windows[0].query, { message: 'AI is controlling your computer', stop: 'Stop: ⌘⇧Esc', language: 'en', top: '25' });
  assert.deepEqual(windows[1].query, {});
  notice.hide();
  assert.ok(windows.every(w => w.destroyed));
});

test('display changes rebuild a visible notice; hide during loading and close leave nothing on screen', async () => {
  const { notice, windows, screen } = fixture();
  notice.show();
  notice.hide();
  await settle();
  assert.ok(windows.every(w => !w.visible), 'a window that finished loading after hide stays hidden');
  notice.show(); await settle();
  screen.emit('display-metrics-changed');
  await settle();
  assert.equal(windows.filter(w => !w.destroyed).length, 2);
  notice.close();
  assert.ok(windows.every(w => w.destroyed));
  assert.equal(screen.listenerCount('display-metrics-changed'), 0);
  notice.show();
  assert.equal(windows.filter(w => !w.destroyed).length, 0, 'a closed notice never shows again');
});
