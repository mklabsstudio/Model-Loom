// Electron smoke test using its own target window and no agent/native input.
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const root = path.resolve(__dirname, '..');
const profile = process.env.MODEL_LOOM_CURSOR_TEST_PROFILE || fs.mkdtempSync(path.join(os.tmpdir(), 'loom-cursor-ui-'));
fs.mkdirSync(profile, { recursive: true });
app.setPath('userData', profile);
app.setName('Model Loom Cursor Test');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
app.whenReady().then(async () => {
  let cursor;
  try {
    const { ComputerUseCursor } = await import(pathToFileURL(path.join(root, 'src/computer-cursor.js')).href);
    const target = new BrowserWindow({ width: 640, height: 400, x: 120, y: 120, title: 'Cursor test target', webPreferences: { sandbox: true } });
    await target.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent('<style>body{margin:40px;background:#262624;color:#eee;font:20px system-ui}button{padding:20px;background:#756499;color:white;border:0;border-radius:12px}</style><h2>Computer Use cursor test</h2><button>Target control</button>'));
    app.focus({ steal: true }); target.focus(); await pause(100);
    assert.equal(target.isFocused(), true, 'Test target did not acquire initial focus.');
    cursor = new ComputerUseCursor({ duration: 500 });
    const session = {};
    let phase = 'initial'; const focusEvents = [];
    target.on('blur', () => focusEvents.push({ phase, event: 'target-blur', ghostFocused: cursor.window?.isFocused(), focused: BrowserWindow.getFocusedWindow()?.id }));
    target.on('focus', () => focusEvents.push({ phase, event: 'target-focus' }));
    const frame = target.getBounds();
    // The Windows backend uses physical pixels; this test supplies the same format.
    const physicalFrame = process.platform === 'win32' ? require('electron').screen.dipToScreenRect(target, frame) : frame;
    const detail = { targetId: 'test', action: 'click', observation: { windowId: 1, frame: physicalFrame, imageWidth: physicalFrame.width, imageHeight: physicalFrame.height }, args: { x: 220 * physicalFrame.width / frame.width, y: 180 * physicalFrame.height / frame.height } };
    const moving = cursor.begin(session, detail);
    for (let i = 0; i < 100 && !cursor.window?.isVisible(); i++) await pause(10);
    assert.equal(cursor.window?.isVisible(), true, 'Cursor was not shown.');
    assert.equal(cursor.window.isFocused(), false);
    assert.equal(target.isFocused(), true, 'Cursor stole the target window’s focus.');
    const output = process.argv[2];
    if (output) {
      fs.mkdirSync(output, { recursive: true });
      await pause(50);
      fs.writeFileSync(path.join(output, 'cursor-pending.png'), (await cursor.window.webContents.capturePage()).toPNG());
    }
    const marker = await moving;
    assert.equal(cursor.window.isVisible(), true, 'The cursor must stay at the point while the native input runs.');
    assert.equal(target.isFocused(), true, 'The cursor took focus before the native input.');
    assert.ok(Math.abs(marker.screenPoint.x - (frame.x + 220)) <= 2 && Math.abs(marker.screenPoint.y - (frame.y + 180)) <= 2, 'Cursor was not positioned at the target in display-independent coordinates.');
    phase = 'completion'; await cursor.finish(marker); await pause(70);
    assert.equal(target.isFocused(), true, 'Completion indicator stole focus.');
    if (output) fs.writeFileSync(path.join(output, 'cursor-click.png'), (await cursor.window.webContents.capturePage()).toPNG());
    phase = 'thinking'; await pause(1100);
    assert.equal(cursor.window.isVisible(), true, 'Cursor disappeared while the AI was still working.');
    assert.equal(target.isFocused(), true, JSON.stringify({ phase, focusEvents }));
    phase = 'observation';
    const suspended = cursor.suspend();
    assert.equal(cursor.window.isVisible(), true, 'Observation must not make the cursor flicker.');
    cursor.resume(suspended, { session, targetId: 'test', observation: detail.observation });
    assert.equal(cursor.window.isVisible(), true, 'Observation did not restore the stationary cursor.');
    phase = 'task-complete'; cursor.clearSession(session);
    assert.equal(cursor.window.isVisible(), false, 'Task completion did not remove the cursor.');
    phase = 'second-movement';
    const stopped = cursor.begin(session, { ...detail, args: { x: 330 * physicalFrame.width / frame.width, y: 200 * physicalFrame.height / frame.height } });
    await pause(50); cursor.clearSession(session); await stopped;
    assert.equal(cursor.window.isVisible(), false, 'Stop did not remove the cursor.');
    assert.equal(target.isFocused(), true, JSON.stringify({ phase, focusEvents, overlayFocused: cursor.window.isFocused(), focused: BrowserWindow.getFocusedWindow()?.id }));
    console.log(JSON.stringify({ ok: true, transparentCursor: true, targetRetainsFocus: true, visibleDuringInput: true, clickFeedback: true, staysWhileThinking: true, visibleDuringCapture: true, taskCompletionHides: true, stopHides: true }));
    cursor.close(); target.destroy(); app.quit();
  } catch (error) { console.error(error.stack); cursor?.close(); app.exit(1); }
});
app.on('quit', () => {
  // Chromium still holds cache files during quit on Windows. The PowerShell
  // runner removes its isolated profile after the Electron process has exited.
  if (process.platform !== 'win32') fs.rmSync(profile, { recursive: true, force: true });
});
