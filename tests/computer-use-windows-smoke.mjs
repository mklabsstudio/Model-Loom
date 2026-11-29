// Real desktop integration check against a disposable test app, never user documents.
import assert from 'node:assert/strict';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.platform !== 'win32') { console.log('Windows desktop smoke test requires Windows.'); process.exit(0); }
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const helper = process.argv[2] || path.join(root, 'build', 'computer-use', 'win32-x64', 'computer-use.exe');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-desktop-smoke-'));
const app = path.join(scratch, 'LoomComputerUseFixture.exe');
const overlayApp = path.join(scratch, 'LoomComputerUseOverlay.exe');
let child, overlay;
function call(input, error) {
  const result = spawnSync(helper, [], { input: JSON.stringify(input), encoding: 'utf8', windowsHide: true, timeout: 30_000 });
  assert.equal(result.error, undefined, result.error?.message);
  let output; try { output = JSON.parse(result.stdout.replace(/^\uFEFF/, '')); } catch { throw new Error(`Helper returned invalid JSON: ${result.stdout.slice(0, 160)}\n${result.stderr.slice(0, 500)}`); }
  if (error) { assert.equal(result.status, 1); assert.match(output.error, error); }
  else { assert.equal(result.status, 0, output.error || result.stderr); assert.equal(output.error, undefined); }
  return output;
}
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
// The user's real pointer, which clicks and scrolls must leave where it was.
const pointer = () => execFileSync('powershell', ['-NoProfile', '-Command', 'Add-Type -AssemblyName System.Windows.Forms; $p=[System.Windows.Forms.Cursor]::Position; "$($p.X),$($p.Y)"'], { encoding: 'utf8', windowsHide: true }).trim();
const putPointer = xy => execFileSync('powershell', ['-NoProfile', '-Command', `Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Cursor]::Position=New-Object System.Drawing.Point(${xy})`], { windowsHide: true });
// Hover checks need the user's pointer away from the test window (at 80,80, 720x800); it is put back at the end.
const userPointer = pointer();
putPointer('1200,40');
try {
  const status = call({ action: 'status' });
  assert.equal(status.supported, true);
  assert.equal(status.interactiveDesktop, true, 'Unlock the Windows desktop for this integration test.');
  execFileSync(path.join(process.env.WINDIR, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    ['/nologo', '/target:winexe', '/platform:x64', `/out:${app}`, '/reference:System.Drawing.dll', '/reference:System.Windows.Forms.dll', path.join(root, 'tests', 'native', 'computer-use-fixture.cs')], { stdio: 'inherit' });
  execFileSync(path.join(process.env.WINDIR, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    ['/nologo', '/target:winexe', '/platform:x64', `/out:${overlayApp}`, '/reference:System.Drawing.dll', '/reference:System.Windows.Forms.dll', path.join(root, 'tests', 'native', 'computer-use-overlay.cs')], { stdio: 'inherit' });
  child = spawn(app, [], { stdio: 'ignore', windowsHide: false });
  let listed;
  for (let i = 0; i < 30 && !listed; i++) { await pause(250); listed = call({ action: 'apps' }).apps.find(item => item.pid === child.pid); }
  assert.ok(listed, 'Disposable test window was not discovered.');
  const resolved = call({ action: 'resolve', bundleId: listed.appId });
  assert.equal(resolved.pid, child.pid);
  const opened = call({ action: 'open', bundleId: listed.appId, path: resolved.path });
  const target = { bundleId: listed.appId, path: resolved.path, ...opened };
  let state = call({ ...target, action: 'observe' });
  assert.ok(state.image && state.elements.length, 'Window screenshot or UI Automation tree is missing.');
  assert.equal(Buffer.from(state.image, 'base64').subarray(1, 4).toString(), 'PNG');
  const act = (action, args = {}) => { state = call({ ...target, windowId: state.windowId, frame: state.frame, imageWidth: state.imageWidth, imageHeight: state.imageHeight, ...args, action }); assert.ok(state.image, state.message); return state; };
  const element = name => { const found = state.elements.find(e => e.automationId === name); assert.ok(found, `Missing ${name}: ${JSON.stringify(state.elements.map(e => [e.title,e.automationId]))}`); return found; };
  const click = name => { const e = element(name); return act('click', { x: (e.frame.x + e.frame.width / 2) * state.imageWidth / state.frame.width, y: (e.frame.y + e.frame.height / 2) * state.imageHeight / state.frame.height, button: 'left', count: 1 }); };
  click('TestInput');
  act('type', { text: 'Привіт 👋 Windows' });
  assert.equal(element('TestInput').value.replace(/\r?\n$/, ''), 'Привіт 👋 Windows');
  act('key', { keys: ['CTRL', 'A'] });
  act('type', { text: 'Replaced by Computer Use' });
  assert.equal(element('TestInput').value.replace(/\r?\n$/, ''), 'Replaced by Computer Use');
  act('press', { element: element('Apply') });
  assert.ok(state.elements.some(e => e.title === 'Applied 1'));
  const home = pointer();
  click('Apply');
  assert.ok(state.elements.some(e => e.title === 'Applied 2'));
  assert.equal(pointer(), home, 'A click moved the real pointer.');
  act('press', { element: element('TestToggle') });
  assert.ok(state.elements.some(e => e.title === 'Toggle on'));
  // Model Loom's session notice covers the whole screen while the agent works: input must pass through it, and
  // the helper's hit test must look past it (it names the process whose click-through windows to skip).
  overlay = spawn(overlayApp, [], { stdio: 'ignore', windowsHide: false });
  await pause(1500);
  act('observe', { overlayPid: overlay.pid });
  const actThrough = (action, args) => act(action, { ...args, overlayPid: overlay.pid });
  const center = name => { const e = element(name); return { x: (e.frame.x + e.frame.width / 2) * state.imageWidth / state.frame.width, y: (e.frame.y + e.frame.height / 2) * state.imageHeight / state.frame.height }; };
  actThrough('click', { ...center('Apply'), button: 'left', count: 1 });
  assert.ok(state.elements.some(e => e.title === 'Applied 3'), 'A click did not pass through the session notice.');
  assert.equal(pointer(), home, 'A click under the notice moved the real pointer.');
  const panel = element('ScrollPanel');
  const point = { x: (panel.frame.x + panel.frame.width - 40) * state.imageWidth / state.frame.width, y: (panel.frame.y + 100) * state.imageHeight / state.frame.height };
  actThrough('click', { ...point, button: 'left', count: 1 });
  actThrough('scroll', { ...point, deltaY: 480, deltaX: 0 });
  assert.ok(state.elements.some(e => e.title === 'Wheel received'), 'Scroll was not delivered to the target.');
  assert.equal(pointer(), home, 'A click or scroll moved the real pointer.');
  const report = () => element('MouseReport').title;
  const at = (dx, dy) => { const e = element('ScrollPanel'); return { x: (e.frame.x + dx) * state.imageWidth / state.frame.width, y: (e.frame.y + dy) * state.imageHeight / state.frame.height }; };
  const right = panel.frame.width - 60; // past the row labels, short of the scroll bar
  actThrough('click', { ...at(right, 40), count: 3, modifiers: ['SHIFT'] });
  assert.match(report(), /^Left downs=3 mods=Shift /, 'Triple Shift-click');
  actThrough('click', { ...at(right, 60), button: 'middle' });
  assert.match(report(), /^Middle downs=1 /, 'Middle click');
  actThrough('click', { ...at(right, 80), modifiers: ['CTRL', 'ALT'] });
  assert.match(report(), /^Left downs=1 mods=Control, Alt /, 'Ctrl+Alt-click');
  call({ ...target, action: 'click', windowId: state.windowId, frame: state.frame, imageWidth: state.imageWidth, imageHeight: state.imageHeight, ...at(right, 80), modifiers: ['CMD'] }, /CTRL on Windows/);
  const from = at(right, 30), to = at(right + 20, 250);
  actThrough('drag', { ...from, toX: to.x, toY: to.y, via: [at(right - 40, 150)] });
  assert.match(report(), /^Left downs=1 mods=None drag=[1-9]\d* /, `Drag: ${report()}`);
  assert.equal(pointer(), home, 'A drag did not put the real pointer back.');
  assert.equal(element('HoverReport').title, 'Pointer outside');
  actThrough('move', at(right, 200));
  assert.equal(element('HoverReport').title, 'Pointer inside', 'Hover was not delivered.');
  assert.notEqual(pointer(), home, 'move must leave the pointer at the point.');
  const slider = element('TestSlider');
  assert.ok(slider.actions.includes('Increment') && slider.min === 0 && slider.max === 10, `Slider: ${JSON.stringify(slider)}`);
  act('adjust', { element: slider, step: 'increment', count: 3 });
  assert.equal(Number(element('TestSlider').value), 8);
  act('adjust', { element: element('TestSlider'), value: 2 });
  assert.equal(Number(element('TestSlider').value), 2);
  const quiet = call({ ...target, action: 'key', windowId: state.windowId, frame: state.frame, imageWidth: state.imageWidth, imageHeight: state.imageHeight, keys: ['TAB'], observe: false });
  assert.equal(quiet.actionCompleted, true); assert.equal(quiet.image, undefined, 'A batch step before the last must not observe.');
  call({ ...target, action: 'click', windowId: state.windowId, frame: { ...state.frame, x: state.frame.x + 10 }, imageWidth: state.imageWidth, imageHeight: state.imageHeight, x: 50, y: 50 }, /moved|resized/);
  call({ ...target, action: 'observe', launched: '0' }, /changed/);
  call({ ...target, action: 'key', windowId: state.windowId, frame: state.frame, keys: ['ALT', 'TAB'] }, /outside this app grant/);
  const forged = { ...element('Apply'), runtimeId: 'forged' };
  call({ ...target, action: 'press', windowId: state.windowId, frame: state.frame, element: forged }, /element changed/);
  fs.writeFileSync(path.join(root, 'windows-computer-use-smoke.png'), Buffer.from(state.image, 'base64'));
  console.log(JSON.stringify({ ok: true, screenshot: true, uiAutomation: true, unicodeTyping: true, keyboardChord: true, mouseClick: true, pointerKept: true, throughNotice: true, invoke: true, toggle: true, scroll: true, tripleShiftClick: true, middleClick: true, modifierClick: true, drag: true, hover: true, adjust: true, batchStepWithoutObserve: true, changedWindowBlocked: true, changedProcessBlocked: true, systemKeysBlocked: true, staleElementBlocked: true }));
} finally {
  putPointer(userPointer);
  if (overlay?.pid) overlay.kill();
  if (child?.pid) { child.kill(); await pause(300); }
  fs.rmSync(scratch, { recursive: true, force: true });
}
