import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ComputerUseHost, COMPUTER_TOOLS, nativeRunner } from '../src/computer-use.js';
import { CodexTools } from '../src/codex-tools.js';

const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aHioAAAAASUVORK5CYII=';
const app = { bundleId: 'com.example.Editor', name: 'Editor', path: '/Applications/Editor.app', pid: 100 };
const observation = () => ({ windowId: 22, frame: { x: 300, y: 150, width: 800, height: 600 }, imageWidth: 800, imageHeight: 600, image,
  elements: [{ id: '0/2', role: 'AXButton', title: 'Save', description: '', actions: ['AXPress'] }] });
function fixture(t, options = {}) {
  const calls = [], approvals = [];
  const host = new ComputerUseHost({ platform: options.platform || 'darwin', ownPid: 999, cursor: options.cursor, notice: options.notice, saved: options.saved,
    approve: async (...args) => { approvals.push(args[0]); return options.approve ? options.approve(...args) : 'chat'; },
    run: async (request, signal) => {
      calls.push(request);
      if (options.run) { const result = await options.run(request, signal); if (result !== undefined) return result; }
      switch (request.action) {
        case 'resolve': return app;
        case 'open': return { pid: 100, launched: 1234 };
        case 'observe': return observation();
        case 'status': return { supported: true, accessibility: true, screenRecording: true };
        default: return observation();
      }
    },
  });
  t.after(() => host.close());
  const session = host.session(options.chatId, options.chatKey);
  return { host, session, calls, approvals };
}
const json = result => JSON.parse(result.content[0].text);
async function opened(session) {
  const { targetId } = json(await session.call('open', { bundleId: app.bundleId }));
  return json(await session.call('observe', { targetId }));
}

test('app denial prevents launch and observation; unapproved IDs never reach native controls', async t => {
  const f = fixture(t, { approve: async () => false });
  await assert.rejects(f.session.call('open', { bundleId: app.bundleId }), /declined/);
  assert.deepEqual(f.calls.map(c => c.action), ['resolve']);
  await assert.rejects(f.session.call('observe', { targetId: 'invented' }), /Unknown/);
  await assert.rejects(f.session.call('open', { bundleId: '/Applications/Editor.app; touch /tmp/injected' }), /bundle ID/);
  assert.equal(f.approvals.length, 1);
});

test('grants belong to one chat, cannot target Model Loom, and release revokes access', async t => {
  const f = fixture(t);
  const state = await opened(f.session);
  await assert.rejects(f.host.session().call('observe', { targetId: state.targetId }), /Unknown/);
  await f.session.call('release', { targetId: state.targetId });
  await assert.rejects(f.session.call('observe', { targetId: state.targetId }), /Unknown/);
  const bad = fixture(t, { run: async request => request.action === 'resolve' ? { ...app, bundleId: 'dev.modelloom.desktop' } : undefined });
  await assert.rejects(bad.session.call('open', { bundleId: 'dev.modelloom.desktop' }), /cannot be controlled/);
  assert.equal(bad.approvals.length, 0);
});

test('actions consume the latest snapshot, enforce image bounds and cannot override target identity', async t => {
  const f = fixture(t);
  const first = await opened(f.session);
  const result = await f.session.call('click', { ...first, x: 40, y: 50, pid: 666, bundleId: 'other', path: '/other', windowId: 999, frame: {} });
  const click = f.calls.find(c => c.action === 'click');
  assert.equal(click.pid, 100);
  assert.equal(click.bundleId, app.bundleId);
  assert.equal(click.path, app.path);
  assert.equal(click.windowId, 22);
  assert.deepEqual(click.frame, observation().frame);
  assert.equal(click.overlayPid, 999, 'the helper looks past only Model Loom\'s own overlays');
  const second = json(result);
  assert.notEqual(first.snapshot, second.snapshot);
  assert.equal(result.content[1].type, 'image');
  await assert.rejects(f.session.call('click', { ...first, x: 40, y: 50 }), /Stale/);
  await assert.rejects(f.session.call('click', { ...second, x: 800, y: 0 }), /outside/);
  await assert.rejects(f.session.call('type', { ...second, text: 'retry' }), /Stale/);
  assert.equal(f.calls.filter(c => c.action === 'click').length, 1);
});

test('drag, hover, adjust and click options reach the helper only with valid, in-window arguments', async t => {
  const slider = { id: '0/3', role: 'AXSlider', title: 'Volume', description: '', value: 5, min: 0, max: 10, actions: ['AXIncrement', 'AXDecrement'] };
  const f = fixture(t, { run: async request => request.action === 'observe' || request.action === 'click' || request.action === 'drag' || request.action === 'adjust' || request.action === 'move'
    ? { ...observation(), elements: [...observation().elements, slider] } : undefined });
  let state = await opened(f.session);
  const act = async (name, args) => { state = json(await f.session.call(name, { ...state, ...args })); };
  const reject = async (name, args, pattern) => { await assert.rejects(f.session.call(name, { ...state, ...args }), pattern); state = json(await f.session.call('observe', { targetId: state.targetId })); };
  await act('drag', { x: 10, y: 20, toX: 300, toY: 40, via: [{ x: 100, y: 100 }], modifiers: ['SHIFT'] });
  const drag = f.calls.find(c => c.action === 'drag');
  assert.deepEqual([drag.x, drag.y, drag.toX, drag.toY, drag.via, drag.modifiers], [10, 20, 300, 40, [{ x: 100, y: 100 }], ['SHIFT']]);
  await reject('drag', { x: 10, y: 20, toX: 800, toY: 40 }, /inside the observed window/);
  await reject('drag', { x: 10, y: 20, toX: 30, toY: 40, via: [{ x: -1, y: 5 }] }, /inside the observed window/);
  await reject('drag', { x: 900, y: 20, toX: 30, toY: 40 }, /outside/);
  await act('click', { x: 5, y: 5, button: 'middle', count: 3, modifiers: ['CMD', 'ALT'] });
  const click = f.calls.findLast(c => c.action === 'click');
  assert.deepEqual([click.button, click.count, click.modifiers], ['middle', 3, ['CMD', 'ALT']]);
  await reject('click', { x: 5, y: 5, count: 4 }, /click count/);
  await reject('click', { x: 5, y: 5, modifiers: ['FN'] }, /Modifiers/);
  await act('move', { x: 50, y: 60 });
  assert.equal(f.calls.findLast(c => c.action === 'move').x, 50);
  await act('adjust', { elementId: '0/3', step: 'increment', count: 3 });
  const adjust = f.calls.findLast(c => c.action === 'adjust');
  assert.deepEqual([adjust.element.id, adjust.step, adjust.count], ['0/3', 'increment', 3]);
  await act('adjust', { elementId: '0/3', value: 7.5 });
  assert.equal(f.calls.findLast(c => c.action === 'adjust').value, 7.5);
  await reject('adjust', { elementId: '0/2', step: 'increment' }, /adjustable/);
  await reject('adjust', { elementId: '0/3' }, /either step/);
  await reject('adjust', { elementId: '0/3', step: 'increment', value: 3 }, /either step/);
  assert.equal(f.calls.filter(c => ['drag', 'click', 'adjust', 'move'].includes(c.action)).length, 5);
});

test('a batch checks every step first, observes only after the last step and reports where it stopped', async t => {
  let failOn = 0;
  const f = fixture(t, { run: async request => {
    if (request.action === 'key' && failOn === 1) throw new Error('Focus changed');
    if (['click', 'type', 'key'].includes(request.action) && request.observe === false) return { actionCompleted: true };
  } });
  let state = await opened(f.session);
  const result = await f.session.call('batch', { ...state, actions: [{ action: 'click', x: 10, y: 10 }, { action: 'type', text: 'hello' }, { action: 'key', keys: ['ENTER'] }] });
  const steps = f.calls.filter(c => ['click', 'type', 'key'].includes(c.action));
  assert.deepEqual(steps.map(c => [c.action, c.observe]), [['click', false], ['type', false], ['key', true]]);
  assert.equal(steps[1].text, 'hello');
  state = json(result);
  assert.equal(state.completedSteps, 3);
  assert.equal(result.content[1].type, 'image');
  // One invalid step: nothing is sent, and the snapshot is spent.
  await assert.rejects(f.session.call('batch', { ...state, actions: [{ action: 'click', x: 10, y: 10 }, { action: 'click', x: 5000, y: 10 }] }), /Step 2 \(click\).*No input was sent/);
  assert.equal(f.calls.filter(c => c.action === 'click').length, 1);
  state = json(await f.session.call('observe', { targetId: state.targetId }));
  await assert.rejects(f.session.call('batch', { ...state, actions: [{ action: 'release' }] }), /action must be one of/);
  state = json(await f.session.call('observe', { targetId: state.targetId }));
  failOn = 1;
  await assert.rejects(f.session.call('batch', { ...state, actions: [{ action: 'click', x: 10, y: 10 }, { action: 'key', keys: ['ENTER'] }, { action: 'type', text: 'never' }] }), /Step 2 \(key\) failed after 1 completed step: Focus changed/);
  assert.ok(!f.calls.some(c => c.text === 'never'));
  await assert.rejects(f.session.call('click', { ...state, x: 1, y: 1 }), /Stale/);
});

test('Windows refuses CMD as a held modifier before any input', async t => {
  const appId = 'win32:100:638123400000000000';
  const f = fixture(t, { platform: 'win32', run: async request => request.action === 'resolve' ? { ...app, bundleId: appId, path: 'C:\\Tools\\Editor.exe' } : undefined });
  const { targetId } = json(await f.session.call('open', { appId }));
  const state = json(await f.session.call('observe', { targetId }));
  await assert.rejects(f.session.call('click', { ...state, x: 5, y: 5, modifiers: ['CMD'] }), /CTRL on Windows/);
  assert.equal(f.calls.filter(c => c.action === 'click').length, 0);
});

test('Accessibility presses use observed elements; an uncertain action is not replayable', async t => {
  let fail = false;
  const f = fixture(t, { run: async request => { if (request.action === 'press' && fail) throw new Error('Focus changed'); } });
  let state = await opened(f.session);
  await assert.rejects(f.session.call('press', { ...state, elementId: 'invented' }), /Choose an element/);
  state = json(await f.session.call('observe', { targetId: state.targetId }));
  state = json(await f.session.call('press', { ...state, elementId: '0/2' }));
  assert.equal(f.calls.find(c => c.action === 'press').element.title, 'Save');
  fail = true;
  await assert.rejects(f.session.call('press', { ...state, elementId: '0/2' }), /Focus changed/);
  await assert.rejects(f.session.call('press', { ...state, elementId: '0/2' }), /Stale/);
});

test('text and key input limits are enforced before the helper; failed observations revoke old snapshots', async t => {
  let failObserve = false;
  const f = fixture(t, { run: async request => { if (failObserve && request.action === 'observe') throw new Error('Window closed'); } });
  let state = await opened(f.session);
  await assert.rejects(f.session.call('type', { ...state, text: 'x'.repeat(4001) }), /4000/);
  state = json(await f.session.call('observe', { targetId: state.targetId }));
  await assert.rejects(f.session.call('key', { ...state, keys: [] }), /key/);
  state = json(await f.session.call('observe', { targetId: state.targetId }));
  failObserve = true;
  await assert.rejects(f.session.call('observe', { targetId: state.targetId }), /Window closed/);
  await assert.rejects(f.session.call('type', { ...state, text: 'hello' }), /Stale/);
  assert.equal(f.calls.filter(c => ['type', 'key'].includes(c.action)).length, 0);
});

test('all chats share one desktop queue; Stop cancels queued operations before native execution', async t => {
  let finish, entered;
  const ready = new Promise(resolve => entered = resolve);
  const gate = new Promise(resolve => finish = resolve);
  const f = fixture(t, { run: async (request, signal) => {
    if (request.action === 'status') { entered(); await gate; if (signal.aborted) throw new Error('stopped'); }
  } });
  const first = f.session.call('status');
  const other = f.host.session();
  const second = other.call('apps');
  await ready;
  assert.deepEqual(f.calls.map(c => c.action), ['status']);
  f.host.stop(); finish();
  const results = await Promise.allSettled([first, second]);
  assert.ok(results.every(r => r.status === 'rejected'));
  assert.equal(f.calls.length, 1);
  await other.call('apps'); // a later user turn can start again
  assert.equal(f.calls.length, 2);
});

test('Stop during app approval cannot produce a grant or launch; close invalidates session', async t => {
  let finish, entered;
  const ready = new Promise(resolve => entered = resolve);
  const f = fixture(t, { approve: async () => { entered(); return new Promise(resolve => finish = resolve); } });
  const pending = f.session.call('open', { bundleId: app.bundleId });
  await ready;
  f.session.abort(); finish(true);
  await assert.rejects(pending, /stopped/);
  assert.equal(f.session.targets.size, 0);
  assert.deepEqual(f.calls.map(c => c.action), ['resolve']);
  f.session.close();
  await assert.rejects(f.session.call('status'), /closed/);
  assert.equal(f.host.sessions.size, 0);
});

test('Stop invalidates previously observed snapshots', async t => {
  const f = fixture(t);
  const state = await opened(f.session);
  f.session.abort();
  await assert.rejects(f.session.call('type', { ...state, text: 'must not run' }), /Stale/);
});

test('unsupported platforms report availability and cannot request native access', async () => {
  const host = new ComputerUseHost({ platform: 'linux', run: () => { throw new Error('must not execute'); } });
  const session = host.session();
  assert.equal(json(await session.call('status')).supported, false);
  await assert.rejects(session.call('open', { bundleId: app.bundleId }), /macOS/);
  host.close();
});

test('real MCP client bridge discovers desktop schemas and returns screenshot image blocks to Codex', async t => {
  const f = fixture(t);
  const bridge = new CodexTools({ cwd: os.tmpdir(), tools: [] });
  t.after(() => bridge.close());
  assert.deepEqual((await bridge.setServers({ computer: f.session.mcpServer() })).errors, {});
  for (const suffix of COMPUTER_TOOLS) assert.ok(bridge.schemas().some(s => s.name === `mcp__computer__computer_${suffix}`));
  const target = json(await bridge.call('mcp__computer__computer_open', { bundleId: app.bundleId }));
  const result = await bridge.call('mcp__computer__computer_observe', { targetId: target.targetId });
  assert.equal(result.content[1].type, 'image');
  assert.equal(result.content[1].data, image);
  const state = json(result);
  const typed = await bridge.call('mcp__computer__computer_type', { targetId: state.targetId, snapshot: state.snapshot, text: 'Привіт 👋' });
  assert.equal(typed.isError, undefined);
  assert.equal(f.calls.at(-1).text, 'Привіт 👋');
});

test('native process runner handles errors and kills a cancelled helper', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-native-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const executable = path.join(dir, 'helper');
  fs.writeFileSync(executable, '#!/bin/sh\ncat >/dev/null\nprintf \'{"error":"Screen Recording permission is missing"}\'\nexit 1\n', { mode: 0o755 });
  await assert.rejects(nativeRunner(executable)({ action: 'status' }), /Screen Recording/);
  fs.writeFileSync(executable, '#!/bin/sh\ncat >/dev/null\nwhile :; do :; done\n', { mode: 0o755 });
  const controller = new AbortController();
  const pending = nativeRunner(executable)({ action: 'status' }, controller.signal);
  controller.abort();
  await assert.rejects(pending, /stopped/);
  await assert.rejects(nativeRunner(path.join(dir, 'absent'))({}), /helper unavailable/);
});


test('concurrent actions cannot reuse a snapshot; late native observations cannot survive Stop', async t => {
  const f = fixture(t);
  const state = await opened(f.session);
  const actions = await Promise.allSettled([1, 2].map(() => f.session.call('click', { ...state, x: 1, y: 1 })));
  assert.equal(actions.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(f.calls.filter(c => c.action === 'click').length, 1);
  let finish, entered;
  const ready = new Promise(resolve => entered = resolve);
  const native = f.host.run;
  f.host.run = async (request, signal) => {
    if (request.action === 'observe') { entered(); await new Promise(resolve => finish = resolve); }
    return native(request, signal);
  };
  const pending = f.session.call('observe', { targetId: state.targetId });
  await ready;
  f.session.abort(); finish();
  await assert.rejects(pending, /stopped/);
  assert.equal(f.session.targets.get(state.targetId).observation, null);
});


test('Windows accepts process-instance IDs and exe paths, preserves target identity and supports UIA actions', async t => {
  const win = { ...app, bundleId: 'win32:100:638123400000000000', path: 'C:\\Tools\\Editor.exe' };
  const f = fixture(t, { platform: 'win32', run: async request => {
    if (request.action === 'resolve') return { ...win, bundleId: request.bundleId };
    if (request.action === 'observe' || request.action === 'press') return { ...observation(), elements: [{ id: '0/2', role: 'ControlType.Button', title: 'Save', runtimeId: '42.1', actions: ['Invoke'] }] };
  } });
  const { targetId } = json(await f.session.call('open', { appId: win.bundleId }));
  let state = json(await f.session.call('observe', { targetId }));
  state = json(await f.session.call('press', { ...state, elementId: '0/2' }));
  assert.equal(f.calls.find(c => c.action === 'press').path, win.path);
  assert.equal(f.calls.find(c => c.action === 'press').element.runtimeId, '42.1');
  assert.equal(f.approvals.length, 1);
  await f.session.call('open', { appId: win.path });
  assert.equal(f.approvals.length, 1, 'a running app ID and its executable reuse the same chat approval');
  await assert.rejects(f.session.call('open', { appId: 'notepad.exe; calc.exe' }), /appId/);
  await assert.rejects(f.session.call('open', { appId: win.path + ' --secret' }), /appId/);
});


test('cursor preparation precedes native input, success is confirmed once, and failures cancel the indicator', async t => {
  const events = [];
  const marker = {};
  const cursor = {
    async begin(_session, detail) { events.push(['begin', detail.action]); return marker; },
    async finish(value) { assert.equal(value, marker); events.push(['finish']); },
    cancel(value) { if (value === undefined) return; assert.equal(value, marker); events.push(['cancel']); }, clearSession() {}, close() {},
  };
  let fail = false;
  const f = fixture(t, { cursor, run: async request => {
    if (request.action === 'click') { events.push(['native']); if (fail) throw new Error('Focus changed'); }
  } });
  const state = await opened(f.session);
  const next = json(await f.session.call('click', { ...state, x: 20, y: 30 }));
  assert.deepEqual(events, [['begin', 'click'], ['native'], ['finish']]);
  events.length = 0; fail = true;
  await assert.rejects(f.session.call('click', { ...next, x: 20, y: 30 }), /Focus changed/);
  assert.deepEqual(events, [['begin', 'click'], ['native'], ['cancel']]);
});

test('Stop during cursor movement prevents native input, and an unavailable overlay does not replay or block actions', async t => {
  let f;
  const cursor = { async begin() { f.session.abort(); return null; }, cancel() {}, clearSession() {}, close() {} };
  f = fixture(t, { cursor });
  let state = await opened(f.session);
  await assert.rejects(f.session.call('click', { ...state, x: 20, y: 30 }), /stopped/);
  assert.equal(f.calls.filter(c => c.action === 'click').length, 0);
  cursor.begin = async () => { throw new Error('Renderer unavailable'); };
  state = json(await f.session.call('observe', { targetId: state.targetId }));
  await f.session.call('click', { ...state, x: 20, y: 30 });
  assert.equal(f.calls.filter(c => c.action === 'click').length, 1);
});

test('observations temporarily suspend and restore the current cursor; capture errors cancel it', async t => {
  const events = [], marker = {};
  let fail = false, f;
  const cursor = {
    suspend() { events.push('hide'); return marker; },
    resume(value, details) {
      assert.equal(value, marker);
      assert.equal(details.session, f.session);
      assert.ok(details.observation.snapshot);
      events.push('restore');
    },
    cancel(value) { assert.equal(value, marker); events.push('cancel'); },
    clearSession() {}, close() {},
  };
  f = fixture(t, { cursor, run: async request => {
    if (request.action === 'observe') { events.push('capture'); if (fail) throw new Error('Window closed'); }
  } });
  const state = await opened(f.session);
  assert.deepEqual(events, ['hide', 'capture', 'restore']);
  events.length = 0; fail = true;
  await assert.rejects(f.session.call('observe', { targetId: state.targetId }), /Window closed/);
  assert.deepEqual(events, ['hide', 'capture', 'cancel']);
});

test('ending an AI turn clears its cursor without revoking the app grant', async t => {
  const cleared = [];
  const cursor = { async begin() { return null; }, async finish() {}, clearSession: session => cleared.push(session), close() {} };
  const f = fixture(t, { cursor });
  const state = await opened(f.session);
  f.session.endTurn();
  assert.deepEqual(cleared, [f.session]);
  const result = await f.session.call('click', { ...state, x: 20, y: 30 });
  assert.ok(json(result).snapshot);
  assert.equal(f.approvals.length, 1);
});

test('Allow in this chat is reused on repeated and concurrent opens, including after a task and Stop', async t => {
  const f = fixture(t, { chatId: 'chat-a' });
  const first = await opened(f.session);
  f.session.endTurn();
  const reopened = json(await f.session.call('open', { bundleId: app.bundleId }));
  assert.equal(reopened.scope, 'chat');
  assert.equal(reopened.targetId, first.targetId, 'reopening the same process must not accumulate targets');
  await assert.rejects(f.session.call('click', { ...first, x: 20, y: 30 }), /Stale/);
  f.session.abort();
  await Promise.all([f.session.call('open', { bundleId: app.bundleId }), f.session.call('open', { bundleId: app.bundleId })]);
  assert.equal(f.approvals.length, 1);
  assert.equal(f.session.targets.size, 1);
});

test('chat approval survives member/context replacement but never crosses chats or target namespaces', async t => {
  const f = fixture(t, { chatId: 'chat-a' });
  const first = await opened(f.session);
  const member = f.host.session('chat-a');
  await assert.rejects(member.call('observe', { targetId: first.targetId }), /Unknown/);
  await opened(member);
  f.session.close(); member.close();
  await opened(f.host.session('chat-a'));
  assert.equal(f.approvals.length, 1, 'new members and a replacement SDK context reuse the open chat grant');
  await opened(f.host.session('chat-b'));
  assert.equal(f.approvals.length, 2);
  f.host.closeChat('chat-a');
  assert.ok(!f.host.chatGrants.has('chat-a'));
  await opened(f.host.session('chat-a'));
  assert.equal(f.approvals.length, 3, 'closing and reopening a chat needs a new approval');
});

for (const end of ['endTurn', 'abort', 'close']) test(`Allow Once expires on ${end} and is never remembered for another open`, async t => {
  const f = fixture(t, { chatId: 'chat-a', approve: async () => 'once' });
  const first = await opened(f.session);
  const next = json(await f.session.call('click', { ...first, x: 20, y: 30 }));
  assert.ok(next.snapshot, 'once permits the observe/input sequence needed for the current task');
  assert.equal(f.host.chatGrants.size, 0);
  f.session[end]();
  assert.equal(f.session.targets.size, 0);
  if (end !== 'close') await assert.rejects(f.session.call('observe', { targetId: first.targetId }), /Unknown/);
  const session = end === 'close' ? f.host.session('chat-a') : f.session;
  assert.equal(json(await session.call('open', { bundleId: app.bundleId })).scope, 'once');
  assert.equal(f.approvals.length, 2);
});

test('Allow Once does not silently become approval for another computer_open or team member', async t => {
  const f = fixture(t, { chatId: 'chat-a', approve: async () => 'once' });
  await opened(f.session);
  await f.session.call('open', { bundleId: app.bundleId });
  await opened(f.host.session('chat-a'));
  assert.equal(f.approvals.length, 3);
  assert.equal(f.host.chatGrants.size, 0);
});

test('denying a subsequent open also invalidates an older once-only target for the same app', async t => {
  let scope = 'once';
  const f = fixture(t, { approve: async () => scope });
  const state = await opened(f.session);
  scope = 'deny';
  await assert.rejects(f.session.call('open', { bundleId: app.bundleId }), /declined/);
  await assert.rejects(f.session.call('observe', { targetId: state.targetId }), /Unknown/);
});

test('release revokes that app throughout its chat, while other chats keep their approval', async t => {
  const f = fixture(t, { chatId: 'chat-a' });
  const first = await opened(f.session);
  const member = f.host.session('chat-a');
  const memberState = await opened(member);
  const other = f.host.session('chat-b');
  const otherState = await opened(other);
  await member.call('release', { targetId: memberState.targetId });
  await assert.rejects(f.session.call('observe', { targetId: first.targetId }), /Unknown/);
  await assert.rejects(member.call('observe', { targetId: memberState.targetId }), /Unknown/);
  await other.call('observe', { targetId: otherState.targetId });
  await other.call('open', { bundleId: app.bundleId });
  assert.equal(f.approvals.length, 2);
  await f.session.call('open', { bundleId: app.bundleId });
  assert.equal(f.approvals.length, 3);
});

test('a changed macOS app path needs approval; reopening its approved path does not', async t => {
  let appPath = app.path;
  const f = fixture(t, { run: async request => request.action === 'resolve' ? { ...app, path: appPath } : undefined });
  await opened(f.session);
  appPath = '/Applications/Different/Editor.app';
  await opened(f.session);
  assert.equal(f.approvals.length, 2);
  appPath = app.path;
  await opened(f.session);
  assert.equal(f.approvals.length, 2);
});

test('Windows chat approval follows the executable across appId aliases and fresh processes', async t => {
  let pid = 101, launched = 111;
  const file = 'C:\\Program Files\\Editor\\Editor.exe';
  const f = fixture(t, { platform: 'win32', chatId: 'chat-a', run: async request => {
    if (request.action === 'resolve') return { ...app, bundleId: request.bundleId, path: request.bundleId.startsWith('win32:') ? file : request.bundleId, pid: request.bundleId.startsWith('win32:') ? pid : 0 };
    if (request.action === 'open') return { pid, launched };
  } });
  const first = json(await f.session.call('open', { appId: 'win32:101:111' }));
  pid = 102; launched = 222;
  const next = json(await f.session.call('open', { appId: 'win32:102:222' }));
  assert.notEqual(next.targetId, first.targetId, 'process identity must be renewed despite remembered approval');
  await f.session.call('open', { appId: file.toLowerCase() });
  assert.equal(f.approvals.length, 1);
  await f.session.call('open', { appId: 'C:\\Other\\Editor.exe' });
  assert.equal(f.approvals.length, 2);
});

test('denial, unrecognized approvals and model-supplied scopes cannot create a remembered grant', async t => {
  for (const decision of ['deny', false, true, 'yes']) {
    const f = fixture(t, { approve: async () => decision });
    await assert.rejects(f.session.call('open', { bundleId: app.bundleId, scope: 'chat', ownerId: 'other-chat' }), /declined/);
    assert.equal(f.host.chatGrants.size, 0);
    assert.equal(f.session.targets.size, 0);
    assert.ok(!f.calls.some(call => call.action === 'open'));
  }
});

test('Allow in this chat stays remembered even when launching fails or the task is stopped', async t => {
  for (const stop of [false, true]) {
    let fail = true, f;
    f = fixture(t, { run: async request => {
      if (request.action === 'open' && fail) {
        if (stop) f.session.abort();
        else throw new Error('Launch failed');
      }
    } });
    await assert.rejects(f.session.call('open', { bundleId: app.bundleId }), stop ? /stopped/ : /Launch failed/);
    assert.equal(f.host.chatGrants.size, 1);
    assert.equal(f.session.targets.size, 0);
    fail = false;
    await opened(f.session);
    assert.equal(f.approvals.length, 1);
  }
});

test('closing a chat cancels its active approval without remembering a late Allow in this chat', async t => {
  let entered, finish;
  const ready = new Promise(resolve => entered = resolve);
  const approval = new Promise(resolve => finish = resolve);
  const f = fixture(t, { chatId: 'chat-a', approve: async () => { entered(); return approval; } });
  const pending = f.session.call('open', { bundleId: app.bundleId });
  await ready;
  f.host.closeChat('chat-a'); finish('chat');
  await assert.rejects(pending, /stopped/);
  assert.equal(f.host.chatGrants.size, 0);
  assert.ok(!f.calls.some(call => call.action === 'open'));
});

test('closing a chat while launching clears approval and cannot produce a late target', async t => {
  let entered, finish;
  const ready = new Promise(resolve => entered = resolve);
  const gate = new Promise(resolve => finish = resolve);
  const f = fixture(t, { chatId: 'chat-a', run: async request => { if (request.action === 'open') { entered(); await gate; } } });
  const pending = f.session.call('open', { bundleId: app.bundleId });
  await ready;
  assert.equal(f.host.chatGrants.size, 1);
  f.host.closeChat('chat-a'); finish();
  await assert.rejects(pending, /stopped/);
  assert.equal(f.host.chatGrants.size, 0);
  assert.equal(f.session.targets.size, 0);
});

test('Allow in this chat is saved for the chat: it survives tab close and restart, release and deletion forget it', async t => {
  let stored = {};
  const saved = { load: () => stored, save: data => { stored = JSON.parse(JSON.stringify(data)); } };
  const f = fixture(t, { chatId: 'tab-1', chatKey: () => 'chat-a', saved });
  await opened(f.session);
  assert.deepEqual(Object.keys(stored), ['chat-a']);
  f.host.closeChat('tab-1');
  await opened(f.host.session('tab-2', () => 'chat-a'));
  assert.equal(f.approvals.length, 1, 'reopening the saved chat reuses its approval');

  const restarted = fixture(t, { chatId: 'tab-3', chatKey: () => 'chat-a', saved });
  await opened(restarted.session);
  assert.equal(restarted.approvals.length, 0, 'a restart keeps the saved approval');
  await opened(restarted.host.session('tab-4', () => 'chat-b'));
  assert.equal(restarted.approvals.length, 1, 'another chat still asks');

  const state = await opened(restarted.session);
  await restarted.session.call('release', { targetId: state.targetId });
  assert.deepEqual(stored, { 'chat-b': [restarted.host.appKey(app)] });
  restarted.host.forgetChat('chat-b');
  assert.deepEqual(stored, {});

  const once = fixture(t, { chatKey: () => 'chat-c', saved, approve: async () => 'once' });
  await opened(once.session);
  assert.deepEqual(stored, {}, 'Allow Once is never saved');
});

test('the on-screen notice shows while a task uses an approved app and goes when it ends, stops or closes', async t => {
  const shown = [];
  const notice = { visible: false, show() { this.visible = true; shown.push('show'); }, hide() { this.visible = false; }, close() { this.visible = false; } };
  const f = fixture(t, { notice });
  await f.session.call('status');
  assert.equal(notice.visible, false, 'checking status does not control anything');
  await opened(f.session);
  assert.equal(notice.visible, true);
  const other = f.host.session();
  other.engage();
  f.session.endTurn();
  assert.equal(notice.visible, true, 'another chat is still controlling the desktop');
  other.close();
  assert.equal(notice.visible, false);
  await opened(f.session);
  assert.equal(notice.visible, true);
  f.session.abort();
  assert.equal(notice.visible, false, 'Stop removes the notice');
  const denied = fixture(t, { notice, approve: async () => 'deny' });
  await assert.rejects(denied.session.call('open', { bundleId: app.bundleId }), /declined/);
  assert.equal(notice.visible, false, 'a declined app does not show the notice');
  const broken = fixture(t, { notice: { show() { throw new Error('display'); }, hide() {}, close() {} } });
  assert.ok((await opened(broken.session)).snapshot, 'a notice failure does not stop Computer Use');
});
