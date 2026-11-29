import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';
const context = vm.createContext({ window: {}, navigator: { userAgent: 'Macintosh' }, URL });
for (const name of ['markdown', 'file-links']) vm.runInContext(fs.readFileSync(new URL('../src/renderer/' + name + '.js', import.meta.url), 'utf8'), context);
const { renderMarkdown, fileLinks } = context.window;
test('Markdown file links support encoded spaces, angle paths, line references and parentheses', () => {
  for (const source of [
    '[Model Loom.app](/Users/me/dist/Model%20Loom.app)',
    '[Model Loom.app](</Users/me/My Project/Model Loom.app>)',
    '[Code](src/my_file.js:12:3)', '[Code](src/my(file).js)', '[Code](C:\\Users\\me\\file.js:12)',
  ]) assert.match(renderMarkdown(source), /<a class="md-file-link" href="#" data-path="/, source);
  assert.match(renderMarkdown('[Code](src/my_file_name.js)'), /data-path="src\/my_file_name.js"/);
});
test('Markdown keeps web links, code, images and escaping intact; unsafe schemes are not links', () => {
  assert.match(renderMarkdown('[Web](https://example.org/a?q=1&b=2)'), /href="https:\/\/example.org\/a\?q=1&amp;b=2"/);
  const tick = String.fromCharCode(96);
  assert.doesNotMatch(renderMarkdown(tick + '[File](src/file.js)' + tick), /<a /);
  assert.match(renderMarkdown('![Fox](assets/img/fox.png)'), /<img class="md-image"/);
  for (const target of ['javascript:alert(1)', 'data:text/html,bad', '//example.com/file', 'vscode:bad']) assert.doesNotMatch(renderMarkdown('[Bad](' + target + ')'), /<a /);
  assert.doesNotMatch(renderMarkdown('[<script>](</tmp/a" onclick="alert.js>)'), /data-path="[^"]*" onclick=/);
});
test('local locations resolve inside and outside the project without losing spaces or line suffixes', () => {
  const resolve = (root, file, windows = false) => JSON.parse(JSON.stringify(fileLinks.resolve(root, file, windows)));
  assert.deepEqual(resolve('/project', 'src/a%20b.js:12:3'), { root: '/project', relative: 'src/a b.js', full: '/project/src/a b.js', name: 'a b.js' });
  assert.equal(resolve('/project', '/other/My%20App.app').root, '/other/');
  assert.equal(resolve('/project', '../outside/file.js').root, '/outside/');
  assert.equal(resolve('/project', 'file:///tmp/a%20b.txt').full, '/tmp/a b.txt');
  assert.equal(resolve('/', '/a.txt').relative, 'a.txt');
  assert.equal(resolve('C:\\Project', 'c:\\project\\src\\a%20b.js:42', true).relative, 'src/a b.js');
  assert.equal(resolve('C:\\Project', 'D:\\Other\\file.txt', true).root, 'D:/Other/');
  assert.equal(resolve('\\\\server\\share\\project', 'src\\file.txt', true).full, '//server/share/project/src/file.txt');
  assert.equal(resolve('/project', 'assets/100%25.txt').full, '/project/assets/100%.txt');
  assert.equal(fileLinks.resolve('/project', '~/Documents/App/dist/mac-arm64/Model Loom.app', false, '/Users/me').full, '/Users/me/Documents/App/dist/mac-arm64/Model Loom.app', 'a ~/ path opens in the home folder, not under the project');
  assert.equal(fileLinks.resolve('/project', '~', false, '/Users/me/').full, '/Users/me');
  assert.equal(fileLinks.resolve('/project', '~/a.txt', false, ''), null, 'no link to a wrong place while the home folder is unknown');
  assert.equal(fileLinks.resolve('/project', 'src/~backup.js', false, '/Users/me').full, '/project/src/~backup.js');
  assert.equal(fileLinks.resolve('/project', 'javascript:alert(1)'), null);
  assert.equal(fileLinks.resolve('/project', 'bad%00file'), null);
});
test('file context menu uses installed editors and routes all file actions to the selected file', async () => {
  const calls = [];
  context.window.agentDesk = { showToast: text => calls.push(['toast', text]) };
  context.window.desk = {
    openApps: async () => ['terminal', 'vscode'], openIn: async (...args) => { calls.push(['editor', ...args]); },
    clipboard: { writeText: async text => { calls.push(['copy', text]); } },
    files: {
      open: async (...args) => { calls.push(['open', ...args]); }, reveal: async (...args) => { calls.push(['reveal', ...args]); },
      saveCopy: async (...args) => { calls.push(['save', ...args]); return { canceled: true }; },
      preview: async () => ({ kind: 'text', text: 'file contents' }),
    },
  };
  const items = await fileLinks.menu({ root: '/project', relative: 'src/file.js', full: '/project/src/file.js' });
  assert.ok(items.some(item => item.label === 'Open in VS Code'));
  assert.ok(!items.some(item => item.label === 'Open in Cursor'));
  for (const label of ['Open file', 'Open in VS Code', 'Save as…', 'Copy path', 'Copy file contents', 'Reveal in Finder']) await items.find(item => item.label === label).run();
  assert.deepEqual(calls.filter(call => call[0] !== 'toast'), [
    ['open', '/project', 'src/file.js'], ['editor', 'vscode', '/project/src/file.js'],
    ['save', '/project', 'src/file.js'], ['copy', '/project/src/file.js'],
    ['copy', 'file contents'], ['reveal', '/project', 'src/file.js'],
  ]);
  context.window.desk.openApps = async () => ['terminal'];
  const noEditors = await fileLinks.menu({ root: '/project', relative: 'file', full: '/project/file' });
  assert.ok(!noEditors.some(item => item.label === 'Open with' || item.label?.startsWith('Open in ')));
});
test('paths written as code open the file; commands, identifiers and versions stay code', () => {
  const tick = String.fromCharCode(96);
  const code = text => renderMarkdown(tick + text + tick);
  for (const [text, path] of [
    ['dist/mac-arm64/Model Loom.app', 'dist/mac-arm64/Model Loom.app'], ['src/main.js:12', 'src/main.js:12'], ['README.md', 'README.md'],
    ['/Users/me/dist/Model-Loom-Setup-0.1.9.exe', '/Users/me/dist/Model-Loom-Setup-0.1.9.exe'], ['./build/', './build/'], ['C:\\Project\\a.js', 'C:\\Project\\a.js'],
    ['src/renderer/', 'src/renderer/'], ['~/Library/Logs', '~/Library/Logs'],
  ]) assert.match(code(text), new RegExp('<a class="md-file-link" href="#" data-path="' + path.replace(/[.\\]/g, '\\$&') + '"><code>'), text);
  for (const text of ['npm run dist', 'node scripts/a.mjs', 'session.close', 'chatGrants.size', '0.1.9', 'and/or', 'a | b', 'https://example.org/a.js', 'x = src/a.js', 'session.close()'])
    assert.doesNotMatch(code(text), /<a /, text);
  assert.equal((renderMarkdown('[' + tick + 'src/a.js' + tick + '](src/a.js)').match(/<a /g) || []).length, 1, 'no link inside a link');
});
