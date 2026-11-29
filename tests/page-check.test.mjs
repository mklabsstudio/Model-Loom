import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { PageChecker, pageUrl, pixelStats } from '../src/page-check.js';

// A BGRA bitmap: a flat sky with a red box drawn at (x, y, w, h).
function bitmap(width, height, box) {
  const data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = (y * width + x) * 4;
    const inBox = box && x >= box.x && x < box.x + box.w && y >= box.y && y < box.y + box.h;
    const stripe = inBox && (x % 8 < 4);
    data[i] = inBox ? 20 : 120; data[i + 1] = inBox ? (stripe ? 200 : 30) : 80; data[i + 2] = inBox ? 210 : 40; data[i + 3] = 255;
  }
  return data;
}

test('pixel statistics tell a drawn object from an empty area', () => {
  const data = bitmap(200, 100, { x: 50, y: 20, w: 40, h: 30 });
  const empty = pixelStats(data, 200, 100, { x: 120, y: 20, w: 40, h: 30 });
  const car = pixelStats(data, 200, 100, { x: 50, y: 20, w: 40, h: 30 });
  assert.equal(empty.contrast, 0);
  assert.equal(empty.colors, 1);
  assert.equal(empty.mean, '#285078');
  assert.ok(car.contrast > 20, `contrast ${car.contrast}`);
  assert.equal(car.colors, 2);
  const flat = pixelStats(bitmap(200, 100), 200, 100);
  assert.equal(flat.top, 1);
});

test('a project file opens as a file URL with its query; a URL and localhost stay URLs', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-'));
  fs.writeFileSync(path.join(dir, 'index.html'), '<p>x</p>');
  assert.equal(pageUrl('index.html?seed=1&ff=30', dir), `file://${fs.realpathSync(dir) === dir ? dir : dir}/index.html?seed=1&ff=30`);
  assert.equal(pageUrl('https://example.com/a', dir), 'https://example.com/a');
  assert.equal(pageUrl('localhost:8080/game', dir), 'http://localhost:8080/game');
  assert.throws(() => pageUrl('missing.html', dir), /no such file/);
});

// A window stand-in: loads, runs scripts through `evaluate`, captures `pixels`.
function fakeWindow({ evaluate = () => 0, pixels, width = 200, height = 100, logs = [] } = {}) {
  const handlers = {};
  let destroyed = false;
  const image = pixels && {
    isEmpty: () => false, getSize: () => ({ width, height }), resize: () => image,
    toBitmap: () => pixels, toPNG: () => Buffer.from('PNG'),
  };
  const contents = {
    on: (name, fn) => { handlers[name] = fn; },
    loadURL: async () => { for (const entry of logs) handlers['console-message']?.({ level: entry[0], message: entry[1], lineNumber: 3, sourceId: 'file:///p/js/main.js' }); },
    executeJavaScript: async (code) => evaluate(code),
    capturePage: async () => image || { isEmpty: () => true },
    getURL: () => 'file:///p/index.html', getTitle: () => 'Game',
  };
  return { webContents: contents, destroy: () => { destroyed = true; }, isDestroyed: () => destroyed, get destroyed() { return destroyed; } };
}

test('one call reports console errors, the probe, region pixels, saves the PNG and closes its window', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-'));
  fs.writeFileSync(path.join(dir, 'index.html'), '');
  let made;
  const checker = new PageChecker({ open: async () => (made = fakeWindow({
    pixels: bitmap(200, 100, { x: 50, y: 20, w: 40, h: 30 }),
    logs: [['error', 'Uncaught TypeError: set[variant] is undefined'], ['info', 'hello']],
    evaluate: (code) => (code.includes('JSON.stringify') ? '{"speed":12}' : code.includes('__mlFrames') && !code.includes('=>') ? 30 : true),
  })) });
  const result = await checker.check({ url: 'index.html', width: 200, height: 100, wait_ms: 10, probe: 'sim', save: 'shots/a.png',
    regions: [{ name: 'car', x: 50, y: 20, w: 40, h: 30 }, { name: 'sky', x: 120, y: 20, w: 40, h: 30 }] }, dir);
  assert.match(result.text, /Console: 1 errors, 0 warnings:\n {2}error: Uncaught TypeError: set\[variant\] is undefined \(main\.js:3\)/);
  assert.match(result.text, /Probe: \{"speed":12\}/);
  assert.match(result.text, /- car \[50,20 40x30\]: mean #[0-9a-f]{6}, contrast [1-9]/);
  assert.match(result.text, /- sky \[120,20 40x30\]: mean #285078, contrast 0, 1 colours/);
  assert.equal(fs.readFileSync(path.join(dir, 'shots/a.png'), 'utf8'), 'PNG');
  assert.equal(result.failed, true, 'a console error fails the check');
  assert.equal(made.destroyed, true, 'nothing is left running');
});

test('a flat picture and an unmet wait_for are reported as problems', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-'));
  fs.writeFileSync(path.join(dir, 'index.html'), '');
  const checker = new PageChecker({ open: async () => fakeWindow({ pixels: bitmap(200, 100), evaluate: (code) => (code.includes('!!(') ? false : 0) }) });
  const result = await checker.check({ url: 'index.html', width: 200, height: 100, wait_for: 'window.ready', wait_ms: 300 }, dir);
  assert.match(result.text, /PROBLEM: wait_for was not true after 300 ms/);
  assert.match(result.text, /PROBLEM: the picture is one flat colour/);
  assert.equal(result.failed, true);
});

test('an AI that takes no screenshots gets the numbers, not the picture', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-'));
  fs.writeFileSync(path.join(dir, 'index.html'), '');
  const checker = new PageChecker({ open: async () => fakeWindow({ pixels: bitmap(200, 100, { x: 1, y: 1, w: 9, h: 9 }) }) });
  const call = async (pictures) => {
    const server = checker.mcpServer({ cwd: dir, pictures });
    const handler = server.instance._registeredTools?.page_check?.handler || server.instance._registeredTools?.page_check?.callback;
    return handler({ url: 'index.html', width: 200, height: 100, wait_ms: 0 }, {});
  };
  const blind = await call(false);
  assert.deepEqual(blind.content.map((c) => c.type), ['text']);
  const seeing = await call(true);
  assert.deepEqual(seeing.content.map((c) => c.type), ['text', 'image']);
});

// A 160x90 BGRA frame (1280x720 downscaled 8x): dark ground, a bright car-sized box at x moving 1 px a frame (8 px at
// full size, as a car at 56 km/h on screen), and a bush when `bush` is on.
function frame(x, bush) {
  const width = 160, height = 90, bitmap = Buffer.alloc(width * height * 4, 30);
  const paint = (x0, y0, w, h, v) => { for (let y = y0; y < y0 + h; y++) for (let xx = x0; xx < x0 + w; xx++) { const i = (y * width + xx) * 4; bitmap[i] = bitmap[i + 1] = bitmap[i + 2] = v; } };
  paint(x, 40, 22, 10, 200);
  if (bush) paint(120, 60, 10, 10, 220);
  return { bitmap, width, height };
}

test('steady motion is not flicker; an object drawn in every other frame is', async () => {
  const { blinkStats } = await import('../src/page-check.js');
  const smooth = blinkStats(Array.from({ length: 12 }, (_, k) => frame(10 + k, false)));
  assert.equal(smooth.cells.length, 0, `smooth motion blinked: ${JSON.stringify(smooth.cells)}`);
  const flicker = blinkStats(Array.from({ length: 12 }, (_, k) => frame(10 + k, k % 2 === 1)));
  assert.equal(flicker.cells.length, 1);
  assert.deepEqual([flicker.cells[0].col, flicker.cells[0].row], [12, 6]);
  assert.ok(flicker.cells[0].blinks >= 5);
  // Popping: shown for 3 frames, gone for 3, as plants that swap places every metre the camera moves.
  const popping = blinkStats(Array.from({ length: 24 }, (_, k) => frame(10 + k, Math.floor(k / 3) % 2 === 1)));
  assert.deepEqual(popping.cells.map((c) => [c.col, c.row]), [[12, 6]]);
  assert.ok(popping.cells[0].blinks >= 3);
});

test('motion_frames reports where the page flickers, from the painted frames', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-'));
  fs.writeFileSync(path.join(dir, 'index.html'), '');
  let painter = null;
  const checker = new PageChecker({ open: async () => {
    const win = fakeWindow({ pixels: bitmap(200, 100, { x: 1, y: 1, w: 9, h: 9 }) });
    const on = win.webContents.on;
    win.webContents.on = (name, fn) => (name === 'paint' ? (painter = fn) : on(name, fn));
    win.webContents.off = () => {};
    win.webContents.invalidate = () => {
      for (let k = 0; k < 10 && painter; k++) {
        const f = frame(10 + k, k % 2 === 1);
        painter({}, {}, { resize: () => ({ getSize: () => ({ width: f.width, height: f.height }), toBitmap: () => f.bitmap }) });
      }
    };
    return win;
  } });
  const result = await checker.check({ url: 'index.html', width: 1280, height: 720, wait_ms: 0, motion_frames: 10 }, dir);
  assert.match(result.text, /Motion: 10 consecutive frames, 1 of 144 areas blinked[^\n]*:\n {2}\[960,480 80x80\] blinked \d+ times/);
  assert.equal(result.failed, true);
});

test('a missing or throwing probe fails the browser tool, while a false value is valid evidence', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-probe-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'index.html'), '');
  for (const [evaluateProbe, expectedText, failed] of [
    [() => { throw new Error('state is unavailable'); }, /Probe: error: state is unavailable/, true],
    [() => undefined, /Probe returned no value/, true],
    [() => 'false', /Probe: false/, false],
  ]) {
    const checker = new PageChecker({ open: async () => fakeWindow({
      pixels: bitmap(200, 100, { x: 50, y: 20, w: 80, h: 50 }),
      evaluate: code => code.includes('JSON.stringify') ? evaluateProbe() : 0,
    }) });
    const server = checker.mcpServer({ cwd: dir, pictures: true });
    const handler = server.instance._registeredTools?.page_check?.handler || server.instance._registeredTools?.page_check?.callback;
    const result = await handler({ url: 'index.html', wait_ms: 0, probe: 'sim.state' }, {});
    assert.equal(Boolean(result.isError), failed);
    assert.match(result.content[0].text, expectedText);
    assert.equal(result.content[1]?.type, 'image', 'retain the screenshot for diagnosis');
  }
});
