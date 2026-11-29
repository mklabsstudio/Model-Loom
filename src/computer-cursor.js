// A non-activating visual indicator. It never sends input or moves the system cursor.
import { BrowserWindow, screen } from 'electron';
import { fileURLToPath } from 'node:url';

const SIZE = 104;
const HOTSPOT = { x: 32, y: 32 };
const finite = value => typeof value === 'number' && Number.isFinite(value);
const visibleActions = new Set(['click', 'press', 'scroll', 'type', 'key', 'drag', 'move', 'adjust']);

// Native Windows window frames use physical pixels; Electron windows use DIP.
export function cursorPoint({ action, args = {}, observation, element, previous }) {
  const frame = observation?.frame;
  if (!visibleActions.has(action) || !frame || ![frame.x, frame.y, frame.width, frame.height].every(finite) || frame.width <= 0 || frame.height <= 0) return null;
  let u, v;
  if (['click', 'scroll', 'drag', 'move'].includes(action)) {
    if (![args.x, args.y, observation.imageWidth, observation.imageHeight].every(finite) || observation.imageWidth <= 0 || observation.imageHeight <= 0) return null;
    u = args.x / observation.imageWidth; v = args.y / observation.imageHeight;
  } else if (action === 'press' || action === 'adjust') {
    const bounds = element?.frame;
    if (!bounds || ![bounds.x, bounds.y, bounds.width, bounds.height].every(finite) || bounds.width <= 0 || bounds.height <= 0) return null;
    u = (bounds.x + bounds.width / 2) / frame.width; v = (bounds.y + bounds.height / 2) / frame.height;
  } else {
    // Never invent a text insertion point: show keyboard activity only at a known
    // location in this target's same window, after a successful pointer action.
    if (!previous || previous.windowId !== observation.windowId) return null;
    ({ u, v } = previous);
  }
  if (![u, v].every(finite) || u < 0 || v < 0 || u >= 1 || v >= 1) return null;
  return { x: frame.x + u * frame.width, y: frame.y + v * frame.height, u, v, windowId: observation.windowId };
}

function delay(ms, signal) {
  return new Promise(resolve => {
    if (signal?.aborted) return resolve(false);
    const finish = value => { clearTimeout(timer); signal?.removeEventListener('abort', abort); resolve(value); };
    const abort = () => finish(false);
    const timer = setTimeout(() => finish(true), ms);
    signal?.addEventListener('abort', abort, { once: true });
  });
}

export class ComputerUseCursor {
  constructor({ platform = process.platform, makeWindow = options => new BrowserWindow(options), toDip = point => screen.screenToDipPoint(point), duration = 100 } = {}) {
    Object.assign(this, { platform, makeWindow, toDip, duration });
    this.window = null; this.ready = null; this.current = null; this.lastPoint = null;
    this.points = new WeakMap(); this.closed = false;
  }
  async ensure() {
    if (this.closed) return false;
    if (this.ready) { await this.ready; return !this.closed && !!this.window && !this.window.isDestroyed(); }
    const window = this.makeWindow({ width: SIZE, height: SIZE, show: false, frame: false, transparent: true,
      focusable: false, skipTaskbar: true, hasShadow: false, resizable: false, movable: false,
      minimizable: false, maximizable: false, fullscreenable: false, alwaysOnTop: true,
      ...(this.platform === 'darwin' ? { type: 'panel', enableLargerThanScreen: true } : {}),
      title: 'Model Loom agent cursor', backgroundColor: '#00000000',
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false },
    });
    this.window = window;
    window.setIgnoreMouseEvents(true);
    window.setFocusable(false);
    window.setAlwaysOnTop(true, 'pop-up-menu');
    window.setContentProtection(true);
    if (this.platform === 'darwin') window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.on('closed', () => {
      if (this.window === window) { this.window = null; this.ready = null; this.lastPoint = null; }
    });
    this.ready = window.loadFile(fileURLToPath(new URL('./renderer/computer-cursor.html', import.meta.url)));
    try { await this.ready; }
    catch (error) { if (!window.isDestroyed()) window.destroy(); this.ready = null; throw error; }
    return !this.closed && !window.isDestroyed();
  }
  hide() { if (this.window && !this.window.isDestroyed()) this.window.hide(); }
  // The overlay is click-through, skipped by the helpers' hit tests and excluded from captures (content
  // protection; a capture is of one window anyway), so it stays on screen while a window is observed.
  suspend() { return this.current; }
  resume(marker, { session, targetId, observation }) {
    if (!marker || this.current !== marker || this.closed) return;
    // Restore only the same app/window, using its newly observed position. Stop or
    // a target switch must never bring an old cursor back over a different window.
    const point = marker.completed && marker.session === session && marker.targetId === targetId
      ? cursorPoint({ action: 'key', observation, previous: marker.point }) : null;
    if (!point || !this.window || this.window.isDestroyed()) { this.cancel(marker); return; }
    const screenPoint = this.screenPoint(point);
    if (![screenPoint?.x, screenPoint?.y].every(finite)) { this.cancel(marker); return; }
    marker.point = point; marker.screenPoint = screenPoint;
    this.points.get(session)?.set(targetId, point);
    this.place(screenPoint); this.window.showInactive();
  }
  cancel(marker = this.current) {
    if (!marker || this.current !== marker) return;
    this.current = null; marker.controller.abort(); this.hide();
  }
  clearSession(session, targetId) {
    if (targetId) this.points.get(session)?.delete(targetId);
    else this.points.delete(session);
    if (this.current?.session === session && (!targetId || this.current.targetId === targetId)) this.cancel();
  }
  close() {
    this.closed = true; this.cancel(); this.hide();
    if (this.window && !this.window.isDestroyed()) this.window.destroy();
  }
  async render(state) {
    if (this.window && !this.window.isDestroyed()) await this.window.webContents.executeJavaScript(`window.cursorOverlay.update(${JSON.stringify(state)})`);
  }
  place(point) {
    this.window.setBounds({ x: Math.round(point.x - HOTSPOT.x), y: Math.round(point.y - HOTSPOT.y), width: SIZE, height: SIZE }, false);
    this.lastPoint = point;
  }
  screenPoint(point) {
    const nativePoint = { x: Math.round(point.x), y: Math.round(point.y) };
    return this.platform === 'win32' ? this.toDip(nativePoint) : nativePoint;
  }
  async begin(session, { targetId, action, args, observation, element }, externalSignal) {
    if (this.closed || externalSignal?.aborted) { this.cancel(); return null; }
    const point = cursorPoint({ action, args, observation, element, previous: this.points.get(session)?.get(targetId) });
    if (!point) { this.cancel(); return null; }
    // The previous action's cursor hands over without hiding: it glides on from where it is.
    if (this.current) { const previous = this.current; this.current = null; previous.controller.abort(); }
    const marker = { session, targetId, action, point, controller: new AbortController() };
    const signal = externalSignal ? AbortSignal.any([externalSignal, marker.controller.signal]) : marker.controller.signal;
    marker.screenPoint = this.screenPoint(point);
    if (![marker.screenPoint?.x, marker.screenPoint?.y].every(finite)) { this.hide(); return null; }
    if (action === 'drag') {
      // The real pointer stays where the user left it, so this cursor shows the gesture: via points, then the end.
      const path = [...(Array.isArray(args.via) ? args.via : []), { x: args.toX, y: args.toY }]
        .map(p => cursorPoint({ action, args: p, observation })).map(p => p && { point: p, screen: this.screenPoint(p) });
      if (path.every(p => p && [p.screen?.x, p.screen?.y].every(finite))) marker.path = path;
    }
    this.current = marker;
    const onAbort = () => this.cancel(marker);
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      if (!await this.ensure() || signal.aborted || this.current !== marker) return null;
      await this.render({ action, phase: 'pending' });
      if (signal.aborted || this.current !== marker) return null;
      const from = this.lastPoint || marker.screenPoint;
      this.place(from); this.window.showInactive();
      const steps = Math.max(1, Math.ceil(this.duration / 16));
      for (let i = 1; i <= steps; i++) {
        if (!await delay(this.duration / steps, signal) || this.current !== marker) return null;
        const t = 1 - Math.pow(1 - i / steps, 3);
        this.place({ x: from.x + (marker.screenPoint.x - from.x) * t, y: from.y + (marker.screenPoint.y - from.y) * t });
      }
      // The cursor stays at the point while the native input runs: it is click-through, the helpers'
      // hit tests skip it and it is excluded from captures, so hiding it would only make it flicker.
      return marker;
    } catch (error) { this.cancel(marker); throw error; }
    finally { signal.removeEventListener('abort', onAbort); if (signal.aborted) this.cancel(marker); }
  }
  // Glides along a drag's path while the native gesture runs, at about its pace (30 ms before the press,
  // 12 ms per step of up to 12 px, at most 30 steps a segment). finish() places it at the end in any case.
  async trail(marker, signal) {
    if (!marker?.path || !await delay(30, signal)) return;
    let from = marker.screenPoint;
    for (const { screen: to } of marker.path) {
      const steps = Math.max(1, Math.min(30, Math.ceil(Math.hypot(to.x - from.x, to.y - from.y) / 12)));
      const frames = Math.max(1, Math.ceil(steps * 12 / 16));
      for (let i = 1; i <= frames; i++) {
        if (!await delay(steps * 12 / frames, signal) || this.current !== marker || marker.finishing || !this.window || this.window.isDestroyed()) return;
        this.place({ x: from.x + (to.x - from.x) * i / frames, y: from.y + (to.y - from.y) * i / frames });
      }
      from = to;
    }
  }
  async finish(marker) {
    if (!marker || this.current !== marker || this.closed || !this.window || this.window.isDestroyed()) return;
    marker.finishing = true;
    if (marker.path) ({ point: marker.point, screen: marker.screenPoint } = marker.path.at(-1));
    if (!this.points.has(marker.session)) this.points.set(marker.session, new Map());
    this.points.get(marker.session).set(marker.targetId, marker.point);
    await this.render({ action: marker.action, phase: 'completed' });
    if (this.current !== marker || this.closed || !this.window || this.window.isDestroyed()) return;
    marker.completed = true;
    this.place(marker.screenPoint); this.window.showInactive();
    // Keep the last confirmed point visible while the AI reasons between tools.
    // The owning task's result, Stop, release or close clears it explicitly.
  }
}
