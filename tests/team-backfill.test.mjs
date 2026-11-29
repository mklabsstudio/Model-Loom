import assert from 'node:assert/strict';
import { test } from 'node:test';
import { delegatesIn, matchTeamChats } from '../src/team-backfill.js';

const task = 'Build a premium, production-quality single homepage for the concept fragrance brand VELMORA in /work/site';
const t0 = Date.parse('2026-11-20T10:00:00Z');
const line = (time, input) => JSON.stringify({ type: 'assistant', timestamp: new Date(time).toISOString(),
  message: { content: [{ type: 'tool_use', name: 'mcp__multi__delegate', input }] } });

test('delegate calls are read from a chat file, short tasks are ignored', () => {
  const text = [line(t0, { member: 'qwen', task: `${task}\n\nMore details.` }), line(t0, { member: 'qwen', task: 'continue' }), '{bad json "name":"mcp__multi__delegate"'].join('\n');
  assert.deepEqual(delegatesIn(text), [{ task: `${task} More details.`, time: t0 }]);
});

test('a member chat goes under the lead only by its task, same folder and store, started soon after', () => {
  const lead = { sessionId: 'lead', cwd: '/work', store: '', firstPrompt: 'Make a site', createdAt: t0 - 60_000 };
  const calls = { lead: [{ task, time: t0 }], other: [{ task, time: t0 + 3_600_000 }] };
  const chat = (sessionId, extra) => ({ sessionId, cwd: '/work', store: '', firstPrompt: task, createdAt: t0 + 5_000, ...extra });
  const links = matchTeamChats([
    lead,
    chat('member'),
    chat('elsewhere', { cwd: '/other' }),                       // another folder
    chat('own-store', { store: '/loom' }),                      // another config
    chat('late', { createdAt: t0 + 30 * 60_000 }),              // started long after the delegate call
    chat('before', { createdAt: t0 - 1_000 }),                  // started before it
    chat('different', { firstPrompt: 'Build a premium landing page for a coffee shop with a menu and map' }),
    chat('linked', { teamOf: 'someone' }),
  ], (c) => calls[c.sessionId] || []);
  assert.deepEqual([...links], [['member', 'lead']]);
});

test('a task given by two leads at nearly the same time links neither', () => {
  const calls = { a: [{ task, time: t0 }], b: [{ task, time: t0 + 1_000 }] };
  const links = matchTeamChats([{ sessionId: 'a', cwd: '/w' }, { sessionId: 'b', cwd: '/w' },
    { sessionId: 'm', cwd: '/w', firstPrompt: task, createdAt: t0 + 5_000 }], (c) => calls[c.sessionId] || []);
  assert.equal(links.size, 0);
});
