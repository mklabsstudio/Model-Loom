// The saved lines put into a chat's history, each right after its message (`type: 'notice'` entries). A line marked
// `next` came before its turn had a saved message: it goes after the user's message that follows its message. A
// line whose message is not in the history goes at its end.
const isPrompt = (m) => m.type === 'user' && (typeof m.message?.content === 'string'
  || (Array.isArray(m.message?.content) && m.message.content.some((block) => block.type !== 'tool_result')));
export function withNotices(list, messages) {
  if (!list?.length) return messages;
  const byAfter = new Map();
  for (const notice of list) byAfter.set(notice.after || '', [...(byAfter.get(notice.after || '') || []), notice]);
  const as = (notices) => notices.map(({ after, next, ...notice }) => ({ type: 'notice', notice }));
  const out = [];
  let pending = [];                                 // `next` lines waiting for the user's message
  const reach = (key) => {
    const here = byAfter.get(key);
    if (!here) return;
    byAfter.delete(key);
    out.push(...as(here.filter((notice) => !notice.next)));
    pending.push(...here.filter((notice) => notice.next));
  };
  reach('');
  for (const message of messages) {
    out.push(message);
    if (pending.length && !message.parent_tool_use_id && isPrompt(message)) {
      out.push(...as(pending));
      pending = [];
    }
    if (message.uuid) reach(message.uuid);
  }
  out.push(...as(pending));
  for (const rest of byAfter.values()) out.push(...as(rest));
  return out;
}
