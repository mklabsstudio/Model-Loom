import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';

const app = fs.readFileSync(new URL('../src/renderer/app.js', import.meta.url), 'utf8');
// The media menu: from attachmentLocation to the divider before the selected-text / message-menu code, which needs
// the whole window (el, document.body, the composer) and has its own UI tests.
const start = app.indexOf('  function attachmentLocation(');
const end = app.indexOf('selected text, message menu, chapters', start);
assert.ok(start >= 0 && end > start, 'media menu bounds not found in app.js');
const source = app.slice(start, app.lastIndexOf('\n', end) + 1);
const png = 'data:image/png;base64,cGljdHVyZQ==';

function fixture({ scope = '#viewer-body', tagName = 'IMG', file = 'C:\\Мій проєкт/assets/logo.png', src = png } = {}) {
  const calls = [];
  let handler, menu;
  const parent = { dataset: { path: file } };
  const media = {
    tagName, src, alt: 'pasted image.png', dataset: { path: scope === '#viewer-body' ? '' : file },
    closest: selector => selector.split(',').map(s => s.trim()).includes(scope) ? parent : null,
  };
  const context = vm.createContext({
    navigator: { userAgent: 'Windows' },
    document: { addEventListener: (name, callback) => { assert.equal(name, 'contextmenu'); handler = callback; } },
    SHOW_IN_FILES: 'Show in File Explorer',
    openMenu: (anchor, items) => { menu = items; assert.deepEqual({ ...anchor.getBoundingClientRect() }, { left: 30, bottom: 40 }); },
    closeViewer: () => calls.push(['closeViewer']),
    showAttachment: item => calls.push(['preview', JSON.parse(JSON.stringify(item))]),
    addAttachments: items => calls.push(['attach', JSON.parse(JSON.stringify(items))]),
    showToast: text => calls.push(['toast', text]),
    window: { desk: {
      files: { open: (...args) => calls.push(['open', ...args]), reveal: (...args) => calls.push(['reveal', ...args]) },
      clipboard: { writeImage: async value => calls.push(['copy', value]) },
      saveImage: async (...args) => { calls.push(['save', ...args]); return { ok: true, path: 'saved.png' }; },
    } },
  });
  vm.runInContext(source, context);
  const event = { target: { closest: () => media }, clientX: 30, clientY: 40, preventDefault: () => calls.push(['preventDefault']) };
  handler(event);
  return { calls, menu, run: label => menu.find(item => item.label === label).run() };
}

test('image preview menu opens, reveals, copies, saves and attaches the original image', async () => {
  const f = fixture();
  assert.deepEqual(Array.from(f.menu, item => item.label), ['Open', 'Add to chat', 'Copy image', 'Show in File Explorer', 'Save a copy…']);
  f.run('Open');
  f.run('Show in File Explorer');
  await f.run('Copy image');
  await f.run('Save a copy…');
  f.run('Add to chat');
  assert.deepEqual(f.calls, [
    ['preventDefault'], ['open', 'C:\\Мій проєкт/assets/', 'logo.png'], ['reveal', 'C:\\Мій проєкт/assets/', 'logo.png'],
    ['copy', png], ['toast', 'Image copied'], ['save', 'logo.png', 'cGljdHVyZQ=='], ['toast', 'Saved saved.png'],
    ['closeViewer'], ['attach', [{ kind: 'image', name: 'logo.png', path: 'C:\\Мій проєкт/assets/logo.png', mediaType: 'image/png', data: 'cGljdHVyZQ==' }]],
  ]);
});

test('pasted image preview offers copying and saving without file actions', () => {
  const f = fixture({ file: '' });
  assert.deepEqual(Array.from(f.menu, item => item.label), ['Add to chat', 'Copy image', 'Save a copy…']);
});

test('file-panel preview keeps its file path and leaves the image preview open when attaching', () => {
  const f = fixture({ scope: '#files-preview' });
  f.run('Show in File Explorer');
  f.run('Add to chat');
  assert.ok(f.calls.some(call => call[0] === 'reveal'));
  assert.ok(f.calls.some(call => call[0] === 'attach'));
  assert.ok(!f.calls.some(call => call[0] === 'closeViewer'));
});

test('audio and video menus attach files and reveal them in chat and both previews', () => {
  for (const tagName of ['AUDIO', 'VIDEO']) for (const scope of ['#messages', '#viewer-body', '#files-preview']) {
    const file = `C:\\Мій проєкт\\${tagName === 'VIDEO' ? 'clip.mp4' : 'voice.mp3'}`;
    const f = fixture({ tagName, scope, file, src: 'desk-media://file/token' });
    assert.deepEqual(Array.from(f.menu, item => item.label), ['Open', 'Add to chat', 'Show in File Explorer']);
    f.run('Add to chat');
    assert.deepEqual(f.calls.at(-1), ['attach', [{ kind: 'file', name: file.split('\\').pop(), path: file }]]);
  }
});

test('chat image menu still opens the image preview', () => {
  const f = fixture({ scope: '#messages' });
  f.run('Open image');
  assert.equal(f.calls.at(-1)[0], 'preview');
});

test('unrelated images and images without preview data keep their default context menu', () => {
  for (const options of [{ scope: '#settings' }, { src: 'file:///image.png' }]) {
    const f = fixture(options);
    assert.equal(f.menu, undefined);
    assert.deepEqual(f.calls, []);
  }
});
