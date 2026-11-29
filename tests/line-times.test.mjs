import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { lineTimes } from '../src/line-times.js';

test('times by uuid, a message sent mid-turn by its source uuid, a line longer than a block, a cut last line', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'line-times-')), 'chat.jsonl');
  const lines = [
    { uuid: 'a', timestamp: '2026-01-01T00:00:00.000Z', message: { id: 'r1' } },
    { uuid: 'big', timestamp: '2026-01-01T00:00:01.000Z', message: { content: 'x'.repeat(3 * 1024 * 1024) } },
    { type: 'attachment', uuid: 'line', timestamp: '2026-01-01T00:00:02.000Z', attachment: { type: 'queued_command', source_uuid: 'sent', timestamp: '2026-01-01T00:00:02.000Z' } },
  ];
  fs.writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n{"uuid":"cut","timestamp":"2026`);
  const times = await lineTimes(file);
  assert.deepEqual(times.get('a'), { time: Date.parse('2026-01-01T00:00:00.000Z'), response: 'r1' });
  assert.equal(times.get('big').time, Date.parse('2026-01-01T00:00:01.000Z'));
  assert.equal(times.get('sent').time, Date.parse('2026-01-01T00:00:02.000Z'));
  assert.equal(times.has('cut'), false);
  assert.equal((await lineTimes(`${file}.missing`)).size, 0);
});

test('an API error line keeps the flags the SDK drops, so a reopened chat shows it as an error', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'line-times-')), 'chat.jsonl');
  fs.writeFileSync(file, `${JSON.stringify({ type: 'assistant', uuid: 'e', timestamp: '2026-01-01T00:00:00.000Z', error: 'invalid_request', isApiErrorMessage: true,
    message: { id: 'r', model: '<synthetic>', content: [{ type: 'text', text: 'Prompt is too long' }] } })}\n`);
  assert.deepEqual((await lineTimes(file)).get('e'), { time: Date.parse('2026-01-01T00:00:00.000Z'), response: 'r', error: 'invalid_request', isApiErrorMessage: true });
});
