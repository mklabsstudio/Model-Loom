// While an agent controls the desktop: a glowing frame on every display and, on the main one, a notice with the
// shortcut that stops it. The windows are click-through, never take focus and are hidden from captures, so the
// agent's screenshots and input are as without them (the helpers' hit tests look past them).
import { BrowserWindow, screen as electronScreen } from 'electron';
import { fileURLToPath } from 'node:url';

export class ComputerUseNotice {
  constructor({ platform = process.platform, makeWindow = options => new BrowserWindow(options), screen = electronScreen, text = () => ({}) } = {}) {
    Object.assign(this, { platform, makeWindow, screen, text });
    this.windows = []; this.visible = false; this.closed = false;
    this.layout = () => { if (this.visible) { this.destroyWindows(); this.open(); } };
    this.listening = false;
  }
  show() {
    if (this.closed || this.visible) return;
    this.visible = true;
    if (!this.listening) {
      for (const event of ['display-added', 'display-removed', 'display-metrics-changed']) this.screen.on?.(event, this.layout);
      this.listening = true;
    }
    this.open();
  }
  hide() {
    if (!this.visible) return;
    this.visible = false;
    this.destroyWindows();
  }
  close() { this.hide(); this.closed = true; this.unlisten(); }
  unlisten() {
    if (!this.listening) return;
    for (const event of ['display-added', 'display-removed', 'display-metrics-changed']) this.screen.removeListener?.(event, this.layout);
    this.listening = false;
  }
  destroyWindows() {
    for (const window of this.windows) if (!window.isDestroyed()) window.destroy();
    this.windows = [];
  }
  open() {
    const primary = this.screen.getPrimaryDisplay();
    const { message = '', stop = '', language = 'en' } = this.text() || {};
    for (const display of this.screen.getAllDisplays()) {
      const { x, y, width, height } = display.bounds;
      const window = this.makeWindow({ x, y, width, height, show: false, frame: false, transparent: true,
        focusable: false, skipTaskbar: true, hasShadow: false, resizable: false, movable: false,
        minimizable: false, maximizable: false, fullscreenable: false, alwaysOnTop: true,
        ...(this.platform === 'darwin' ? { type: 'panel', enableLargerThanScreen: true } : {}),
        title: 'Model Loom Computer Use', backgroundColor: '#00000000',
        webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
      });
      this.windows.push(window);
      window.setIgnoreMouseEvents(true);
      window.setFocusable(false);
      window.setAlwaysOnTop(true, 'floating');
      window.setContentProtection(true);
      if (this.platform === 'darwin') window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
      window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      window.webContents.on('will-navigate', event => event.preventDefault());
      // The notice sits just below the top of the work area (under the macOS menu bar), centered.
      const top = display.workArea.y - y;
      const query = display.id === primary.id ? { message, stop, language, top: String(top) } : {};
      window.loadFile(fileURLToPath(new URL('./renderer/computer-notice.html', import.meta.url)), { query })
        .then(() => { if (this.visible && !window.isDestroyed()) window.showInactive(); })
        .catch(() => { if (!window.isDestroyed()) window.destroy(); });
    }
  }
}
