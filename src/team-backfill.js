// Multi AI member chats made before Model Loom recorded which lead chat they belong to (settings.teamChats).
// A member's chat starts with the task text the lead gave it through delegate, so an old member chat is found
// by that text in a lead chat of the same folder and store, started within minutes after the delegate call.
// Anything less certain is left as a chat of its own: a wrong fold would hide a chat under someone else's.

const DELEGATE = /"name":"mcp__multi__delegate"/;
const MIN_TASK = 40;                    // shorter tasks ("continue", "fix it") could start any chat
const PREFIX = 120;                     // how much of the task the chat's first message must start with
const WINDOW = 10 * 60 * 1000;          // a queued task starts its chat at most this long after delegate

export const normalize = (text) => String(text || '').replace(/\s+/g, ' ').trim();

// The delegate calls in one chat file's text: [{ task, time }].
export function delegatesIn(text) {
  const found = [];
  for (const line of String(text).split('\n')) {
    if (!DELEGATE.test(line)) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    const time = Date.parse(entry.timestamp);
    for (const block of Array.isArray(entry.message?.content) ? entry.message.content : []) {
      if (block.type !== 'tool_use' || block.name !== 'mcp__multi__delegate') continue;
      const task = normalize(block.input?.task);
      if (task.length >= MIN_TASK && Number.isFinite(time)) found.push({ task, time });
    }
  }
  return found;
}

// chats: [{ sessionId, store, cwd, firstPrompt, createdAt, teamOf }]; delegatesOf(chat) → its delegate calls.
// Returns Map(member sessionId → lead sessionId) for chats with exactly one convincing lead.
export function matchTeamChats(chats, delegatesOf) {
  const leads = new Map();              // `${store}\n${cwd}` → [{ lead, task, time }]
  for (const chat of chats) {
    if (chat.store === 'codex') continue;
    const calls = delegatesOf(chat);
    if (!calls.length) continue;
    const key = `${chat.store || ''}\n${chat.cwd}`;
    if (!leads.has(key)) leads.set(key, []);
    leads.get(key).push(...calls.map((call) => ({ lead: chat.sessionId, ...call })));
  }
  const links = new Map();
  for (const chat of chats) {
    if (chat.teamOf || chat.store === 'codex' || !chat.firstPrompt || !Number.isFinite(chat.createdAt)) continue;
    const prompt = normalize(chat.firstPrompt);
    const candidates = (leads.get(`${chat.store || ''}\n${chat.cwd}`) || []).filter(({ lead, task, time }) =>
      lead !== chat.sessionId && chat.createdAt >= time && chat.createdAt - time <= WINDOW
      && prompt.startsWith(task.slice(0, Math.min(PREFIX, prompt.length))) && prompt.length >= Math.min(MIN_TASK, task.length));
    const owners = new Set(candidates.map(({ lead }) => lead));
    if (owners.size === 1) links.set(chat.sessionId, [...owners][0]);
  }
  return links;
}
