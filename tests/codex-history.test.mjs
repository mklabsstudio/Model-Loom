import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CodexHistory } from '../src/codex-history.js';

const id = 'codex-00000000-0000-4000-8000-000000000001';
const user = (text) => ({ type: 'user', message: { role: 'user', content: text } });
const fresh = () => new CodexHistory(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-history-')));

test('list follows renames, edits made elsewhere and deleted files', () => {
  const h = fresh();
  h.append(id, '/p', user('first'));
  assert.equal(h.list()[0].summary, 'first');
  h.update(id, { title: 'Named' });
  assert.equal(h.list()[0].customTitle, 'Named');
  const outside = JSON.parse(fs.readFileSync(h.file(id), 'utf8'));
  fs.writeFileSync(h.file(id), JSON.stringify({ ...outside, title: 'Edited elsewhere, longer' }));
  assert.equal(h.list()[0].customTitle, 'Edited elsewhere, longer');
  h.list()[0].usedHere = 'changed by a caller';
  assert.equal(h.list()[0].usedHere, true);
  fs.rmSync(h.file(id));
  assert.deepEqual(h.list(), []);
});

test('append keeps every message and rereads a file written elsewhere', () => {
  const h = fresh();
  h.append(id, '/p', user('one'));
  h.append(id, '/p', user('two'));
  const outside = JSON.parse(fs.readFileSync(h.file(id), 'utf8'));
  outside.messages = outside.messages.slice(0, 1);
  fs.writeFileSync(h.file(id), JSON.stringify({ ...outside, compacted: true }));
  h.append(id, '/p', user('three'));
  const saved = h.read(id);
  assert.deepEqual(saved.messages.map((m) => m.message.content), ['one', 'three']);
  assert.equal(saved.compacted, true);
  fs.rmSync(h.file(id));
  h.append(id, '/p', user('after delete'));
  assert.deepEqual(h.read(id).messages.map((m) => m.message.content), ['after delete']);
});

test('events go to the journal; file() and save() fold it into the snapshot', () => {
  const h = fresh();
  h.append(id, '/p', user('one'));
  const snapshot = fs.readFileSync(h.snapshot(id), 'utf8');
  h.append(id, '/p', { ...user('two'), uuid: 'u2' });
  h.update(id, { title: 'T', tokenUsage: { total: { inputTokens: 5 } } });
  assert.equal(fs.readFileSync(h.snapshot(id), 'utf8'), snapshot, 'the snapshot is not rewritten per event');
  assert.equal(h.list()[0].customTitle, 'T');
  assert.equal(h.read(id).tokenUsage.total.inputTokens, 5);
  const file = h.file(id);
  assert.equal(fs.existsSync(h.journal(id)), false);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(saved.messages.map((m) => m.message.content), ['one', 'two']);
  assert.equal(saved.title, 'T');
});

test('a journal left by a crash after the snapshot was written adds nothing twice; a cut line is skipped', () => {
  const h = fresh();
  h.append(id, '/p', user('one'));
  h.append(id, '/p', { ...user('two'), uuid: 'u2' });
  const journal = fs.readFileSync(h.journal(id), 'utf8');
  h.save(h.read(id));
  fs.writeFileSync(h.journal(id), `${journal}{"message":{"uuid":"cut`);
  assert.deepEqual(h.read(id).messages.map((m) => m.message.content), ['one', 'two']);
});

test('a journal past its limit is folded in', () => {
  const h = fresh();
  const max = CodexHistory.JOURNAL_MAX;
  CodexHistory.JOURNAL_MAX = 200;
  try {
    h.append(id, '/p', user('one'));
    h.append(id, '/p', user('x'.repeat(300)));
    assert.equal(fs.existsSync(h.journal(id)), false);
    assert.equal(JSON.parse(fs.readFileSync(h.snapshot(id), 'utf8')).messages.length, 2);
  } finally { CodexHistory.JOURNAL_MAX = max; }
});

test('a new start lists from the saved index without reading unchanged chats, and rereads changed ones', () => {
  const h = fresh();
  h.append(id, '/p', user('kept'));
  const file = h.snapshot(id);
  const mtime = new Date(Math.floor(Date.now() / 1000) * 1000 - 60_000);   // a time utimes can put back exactly
  fs.utimesSync(file, mtime, mtime);
  assert.equal(h.list()[0].summary, 'kept');
  const { size } = fs.statSync(file);
  fs.writeFileSync(file, 'x'.repeat(size));          // unreadable, same size and time: only the index can name it
  fs.utimesSync(file, mtime, mtime);
  assert.equal(new CodexHistory(h.root).list()[0].summary, 'kept');
  fs.writeFileSync(file, JSON.stringify({ sessionId: id, cwd: '/p', messages: [{}], firstPrompt: 'changed' }));
  assert.equal(new CodexHistory(h.root).list()[0].summary, 'changed');
  fs.rmSync(file);
  assert.deepEqual(new CodexHistory(h.root).list(), []);
});
