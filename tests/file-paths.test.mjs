import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { test } from 'node:test';
import { resolveInside } from '../src/workspace.js';

test('file actions accept normalized, trailing and mixed separators without allowing escape', () => {
  const root = path.join(os.tmpdir(), 'loom paths', 'Медіа');
  const variants = [root, root + path.sep, root + path.sep + '.', root.split(path.sep).join('/')];
  for (const folder of variants) {
    assert.equal(resolveInside(folder, 'assets/img/logo-mklabs-1.png'), path.join(root, 'assets/img/logo-mklabs-1.png'));
    assert.equal(resolveInside(folder, '.'), root);
    assert.throws(() => resolveInside(folder, '../outside.png'), /Path outside/);
    assert.throws(() => resolveInside(folder, path.join(root + '-other', 'logo.png')), /Path outside/);
  }
  const volume = path.parse(root).root;
  assert.equal(resolveInside(volume, 'image.png'), path.join(volume, 'image.png'));
});

test('Windows file actions accept mixed project paths, UNC paths and drive roots', { skip: process.platform !== 'win32' }, () => {
  for (const root of ['C:\\Projects\\Мій проєкт/assets/img', 'C:/Projects/Мій проєкт/assets/img/', '\\\\server\\share/project/assets/img']) {
    assert.equal(resolveInside(root, 'logo-mklabs-1.png'), path.resolve(root, 'logo-mklabs-1.png'));
    assert.throws(() => resolveInside(root, '..\\outside.png'), /Path outside/);
    assert.throws(() => resolveInside(root, 'D:\\outside.png'), /Path outside/);
  }
  assert.equal(resolveInside('C:\\', 'image.png'), 'C:\\image.png');
  assert.equal(resolveInside('c:\\project', 'C:\\PROJECT\\image.png'), 'C:\\PROJECT\\image.png');
});

// Exercise the viewer's actual handlers in isolation from chat startup and its SDK connections.
const app = fs.readFileSync(new URL('../src/renderer/app.js', import.meta.url), 'utf8');
const locationSource = app.slice(app.indexOf('  function attachmentLocation('), app.indexOf('  // Right click on an image'));
const viewerSource = app.slice(app.indexOf('  async function showAttachment('), app.indexOf('  function closeViewer('));

test('viewer Open and Show in File Explorer pass native and mixed Windows paths to IPC', async () => {
  const elements = new Map();
  const calls = [];
  const context = vm.createContext({
    navigator: { userAgent: 'Windows' },
    document: { activeElement: null },
    $: id => {
      if (!elements.has(id)) elements.set(id, { hidden: true, dataset: {}, replaceChildren() {}, focus() {} });
      return elements.get(id);
    },
    el: () => ({}),
    window: { desk: { files: {
      open: (...args) => calls.push(['open', ...args]),
      reveal: (...args) => calls.push(['reveal', ...args]),
    } } },
  });
  vm.runInContext(`let viewerReturn; let viewerImages = []; let viewerImageIndex = -1; ${locationSource}\n${viewerSource}`, context);
  for (const [file, folder, name] of [
    ['C:\\Projects\\Мій проєкт/assets/img/logo.png', 'C:\\Projects\\Мій проєкт/assets/img/', 'logo.png'],
    ['C:\\Projects\\Мій проєкт\\logo.png', 'C:\\Projects\\Мій проєкт\\', 'logo.png'],
    ['C:\\logo.png', 'C:\\', 'logo.png'],
    ['C:/logo.png', 'C:/', 'logo.png'],
    ['\\\\server\\share\\folder\\logo.png', '\\\\server\\share\\folder\\', 'logo.png'],
  ]) {
    await context.showAttachment({ kind: 'image', name, path: file, mediaType: 'image/png', data: '' });
    assert.equal(elements.get('viewer-reveal').hidden, false);
    elements.get('viewer-open').onclick();
    elements.get('viewer-reveal').onclick();
    assert.deepEqual(calls.splice(0), [['open', folder, name], ['reveal', folder, name]]);
  }
  await context.showAttachment({ kind: 'image', name: 'pasted', data: '' });
  assert.equal(elements.get('viewer-open').hidden, true);
  assert.equal(elements.get('viewer-reveal').hidden, true);
});

test('macOS viewer preserves root folders and literal backslashes in filenames', () => {
  const context = vm.createContext({ navigator: { userAgent: 'Macintosh' } });
  vm.runInContext(locationSource, context);
  assert.deepEqual(Array.from(context.attachmentLocation('/image.png')), ['/', 'image.png']);
  assert.deepEqual(Array.from(context.attachmentLocation('/tmp/a\\b.png')), ['/tmp/', 'a\\b.png']);
  assert.equal(context.attachmentLocation(undefined), null);
});
