// Tool calls a model writes as text are shown as one line with the tool and its arguments, not as raw tags.
import assert from 'node:assert/strict';
import test from 'node:test';

globalThis.window = {};
await import('../src/renderer/markdown.js');
const render = window.renderMarkdown;

test('a Qwen tool call written as text becomes one line', () => {
  const html = render('Let me open it.\n\n<tool_call>\n<function=mcp__browser__browser_navigate>\n<parameter=url>\nhttp://localhost:8765/index.html\n</parameter>\n</function>\n</tool_call>\n\nAfter.');
  assert.match(html, /<span class="text-call-name">browser_navigate<\/span>/);
  assert.match(html, /<b>url<\/b> http:\/\/localhost:8765\/index.html/);
  assert.doesNotMatch(html, /&lt;tool_call&gt;|&lt;parameter/);
  assert.match(html, /<p>After\.<\/p>/);
});

test('one still being streamed, and the JSON form', () => {
  assert.match(render('<tool_call>\n<function=Read>\n<parameter=file_path>\n/a/b.js'), /<b>file_path<\/b> \/a\/b\.js/);
  assert.match(render('<tool_call>\n{"name": "Bash", "arguments": {"command": "ls"}}\n</tool_call>'), /text-call-name">Bash<.*<b>command<\/b> ls/);
});

test('code blocks, mentions in prose and markup in values stay text', () => {
  assert.doesNotMatch(render('```xml\n<tool_call>\n<function=Read>\n</function>\n</tool_call>\n```'), /text-call/);
  assert.equal(render('Use `<tool_call>` tags? No.'), '<p>Use <code>&lt;tool_call&gt;</code> tags? No.</p>');
  const html = render('<tool_call>\n<function=x>\n<parameter=a><img src=x onerror=alert(1)></parameter>\n</function>\n</tool_call>');
  assert.doesNotMatch(html, /<img/);
});
