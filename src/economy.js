// Settings → General → Economy mode: answers carry only the key facts. The text goes with every user message (a
// UserPromptSubmit hook), not into the system prompt: near the end of the context it wins over older rules that ask for
// a long report, and turning the setting on or off reaches chats that are already open.
export const ECONOMY_PROMPT = `# Economy mode (the user's setting)
Write as few words as carry the key facts; work, checks and tool use stay as thorough as the task needs.
- Finished work: 1-4 short lines, about 40 words. The result first with how it was checked in a few words, then what is not done, failed or not verified. No headings, no list of checks, no story of how you got there, no next steps, no install guide.
- Example: "Build 0.3.1 is ready: <link>. Changed: app.js, style.css. Tests pass (42). Not installed, not run."
- A question: the answer in 1-3 sentences. While working: no narration; one line only for a blocker or a change of approach.
- This replaces other rules about the length and layout of the final answer (report sections, checklist, summary, next steps): go through such a checklist silently and name only its open items.
- Never drop: a failure, anything not done or not verified, a risk of losing data, a decision the user must make, full paths of results. Never claim more than was checked.
- Write in full when the user requests detail or a format (explain, why, a table) or when the text itself is the deliverable (a document, a review, research, a plan); still without padding. Code, files and briefs for other AIs keep the length they need.
Write in the user's language. Do not mention this mode.`;

export const ECONOMY_OFF = 'Economy mode is off: any earlier economy mode instructions no longer apply.';

// A team member reports to the lead, who needs the files and the evidence, not prose.
export const ECONOMY_MEMBER = `# Economy mode (the user's setting)
Keep the final report to key facts in short lines: result, files changed, the checks that were run with their outcome, what failed or is not done or not verified. No narration, no restating of the brief. Work, findings, plans and deliverables stay complete.`;

// isOn() is asked at each message. → the text for this message, or ''. After use the off note stays with every message (a
// refused Codex steer must not lose it); a resumed chat gets it once, as its history may hold the mode from before.
export function economyReminder(isOn, resumed = false) {
  let used = false;
  let first = resumed;
  return () => {
    const off = used || first;
    first = false;
    if (isOn()) { used = true; return ECONOMY_PROMPT; }
    return off ? ECONOMY_OFF : '';
  };
}
