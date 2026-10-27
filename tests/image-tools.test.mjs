import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock, test } from 'node:test';

const runs = [];
mock.module('@anthropic-ai/claude-agent-sdk', { namedExports: {
  createSdkMcpServer: (options) => options,
  tool: (name, _description, _schema, callback) => ({ name, callback }),
  query: ({ options }) => {
    runs.push(options);
    return { close() {}, async *[Symbol.asyncIterator]() {} };
  },
} });
const { ImageTool } = await import('../src/images.js');
const { AgentSession, sdkToolEnv } = await import('../src/sessions.js');
const logo = { prompt: 'White M on navy', path: 'assets/img/logo.png', size: '512x512', n: 1 };
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';

function fixture(t, generate) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-image-test-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  let calls = 0;
  const source = { id: 'image', name: 'QwenImageKat', baseUrl: 'http://images.test', model: 'FLUX-image' };
  mock.method(globalThis, 'fetch', async (url, options) => {
    if (String(url).endsWith('/v1/models')) return Response.json({ data: [{ id: source.model }] });
    assert.equal(String(url), 'http://images.test/v1/images/generations');
    const body = JSON.parse(options.body);
    calls++;
    if (generate) return generate(calls, body, options);
    return Response.json({ data: Array.from({ length: body.n }, () => ({ b64_json: png })) });
  });
  t.after(() => mock.restoreAll());
  const images = new ImageTool({ cwd, sources: () => [source], preferred: ['image'] });
  return { images, cwd, calls: () => calls, callback: images.mcpServer().tools.find(t => t.name === 'generate_image').callback };
}

test('five identical logo calls perform one generation, including absolute paths and AI aliases', async t => {
  const f = fixture(t);
  const first = await f.callback(logo);
  assert.equal(first.isError, undefined);
  const original = fs.readFileSync(path.join(f.cwd, logo.path));
  for (let i = 0; i < 4; i++) {
    const result = await f.callback({ ...logo, path: path.join(f.cwd, logo.path), ai: 'qwenimagekat' });
    assert.equal(result.isError, undefined);
    assert.match(result.content[0].text, /No new image was generated/);
    assert.match(result.content[0].text, /mcp__multi__delegate/);
  }
  assert.equal(f.calls(), 1);
  assert.deepEqual(fs.readFileSync(path.join(f.cwd, logo.path)), original);
});

test('concurrent duplicate requests share the pending generation', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const f = fixture(t, async () => { await gate; return Response.json({ data: [{ b64_json: png }] }); });
  const a = f.images.generate(logo);
  const b = f.images.generate(logo);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.calls(), 1);
  release();
  const [first, second] = await Promise.all([a, b]);
  assert.deepEqual(second.saved, first.saved);
  assert.equal(second.reused, true);
});

test('server errors and cancellations can be retried', async t => {
  const f = fixture(t, async call => {
    if (call === 1) return Response.json({ error: { message: 'No image model loaded' } }, { status: 503 });
    if (call === 2) throw new DOMException('stopped', 'AbortError');
    return Response.json({ data: [{ b64_json: png }] });
  });
  assert.equal((await f.callback(logo)).isError, true);
  assert.equal((await f.callback(logo)).isError, true);
  assert.equal((await f.callback(logo)).isError, undefined);
  assert.match((await f.callback(logo)).content[0].text, /No new image was generated/);
  assert.equal(f.calls(), 3);
});

test('new user requests, explicit variants and changed prompts remain possible', async t => {
  const f = fixture(t);
  await f.images.generate(logo);
  f.images.beginTurn();
  await f.images.generate(logo);
  const variants = await f.images.generate({ ...logo, path: 'assets/img/variants.png', n: 3 });
  assert.deepEqual(variants.saved.map(file => file.path), ['assets/img/variants-1.png', 'assets/img/variants-2.png', 'assets/img/variants-3.png']);
  await f.images.generate({ ...logo, prompt: 'A different image' });
  await f.images.generate({ ...logo, path: 'assets/img/other-logo.png' });
  assert.equal(f.calls(), 5);
});

test('a deleted saved file is not reported as an existing successful result', async t => {
  const f = fixture(t);
  await f.images.generate(logo);
  fs.unlinkSync(path.join(f.cwd, logo.path));
  const result = await f.images.generate(logo);
  assert.equal(result.reused, undefined);
  assert.ok(fs.existsSync(path.join(f.cwd, logo.path)));
  assert.equal(f.calls(), 2);
});

test('custom server sessions get callable tools directly, native defaults and explicit settings are preserved', () => {
  const env = { ANTHROPIC_BASE_URL: 'http://localhost:8080' };
  assert.equal(sdkToolEnv(env).ENABLE_TOOL_SEARCH, 'false');
  assert.equal(env.ENABLE_TOOL_SEARCH, undefined, 'do not mutate shared environment');
  assert.equal(sdkToolEnv({}).ENABLE_TOOL_SEARCH, undefined);
  for (const value of ['true', 'false', 'auto:10']) assert.equal(sdkToolEnv({ ...env, ENABLE_TOOL_SEARCH: value }).ENABLE_TOOL_SEARCH, value);
  const session = new AgentSession({ id: 'test', env, emit() {} });
  assert.equal(runs.at(-1).env.ENABLE_TOOL_SEARCH, 'false');
  let turns = 0;
  session.images = { beginTurn() { turns++; }, abort() {} };
  session.send('Generate a logo');
  session.send('Generate it again');
  assert.equal(turns, 2);
  session.close();
});

test('the image server can expose generate_image alone, edit_image joining later', () => {
  const images = new ImageTool({ cwd: os.tmpdir(), sources: () => [] });
  assert.deepEqual(images.mcpServer().tools.map((t) => t.name), ['generate_image', 'edit_image']);
  assert.deepEqual(images.mcpServer({ only: ['generate_image'] }).tools.map((t) => t.name), ['generate_image']);
  assert.deepEqual(images.mcpServer({ only: ['generate_image', 'edit_image'] }).tools.map((t) => t.name), ['generate_image', 'edit_image']);
});

test('each request to the image server is reported once: a success, a failure, not a stop or a reuse', async t => {
  const f = fixture(t, async call => {
    if (call === 1) return Response.json({ error: { message: 'No image model loaded' } }, { status: 503 });
    if (call === 2) throw new DOMException('stopped', 'AbortError');
    return Response.json({ data: [{ b64_json: png }] });
  });
  const seen = [];
  f.images.onRequest = (id, ok) => seen.push([id, ok]);
  await f.callback(logo);
  await f.callback(logo);
  await f.callback(logo);
  await f.callback(logo);
  assert.deepEqual(seen, [['image', false], ['image', true]]);
});
