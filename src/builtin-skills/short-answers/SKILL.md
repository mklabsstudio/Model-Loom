---
name: short-answers
description: Keep every answer to the user short - the result in bold on line 1, then a few short labeled parts (what was wrong, what changed, how it was checked, what is not done or not verified), full explanation only when the user asks. For any AI and any session - a single chat, a Multi AI lead, a member's report. Not for plans, briefs or answers to another AI.
---

# Short answers

Applies to what the user reads: the final summary of a turn and replies in the chat. Does not apply to work handed to another AI - an implementation plan, a brief, an answer to a coder's question: those carry every decision the other AI needs, as long as the task requires.

## Shape

- **Line 1: the result in bold**, in one sentence. If the answer is "no" or "not done", say that first.
- Then only the parts that have something to say, each a short bold label and 1-3 lines or a short list:
  - **What was wrong** - the cause, when something was fixed or checked.
  - **What changed** - each change with its full `path:line`; no code pasted.
  - **Check** - the command, test or screenshot and what it showed.
  - **Not done / not verified** - plainly, never left out.
- Around 150 words in all. A question for the user goes in AskUserQuestion when the tool exists, not in the text.
- Give every file you made or point to as a link. Paths and links are never shortened: write the full absolute path as both the link text and the target, e.g. [/Users/me/project/dist/mac-arm64/Model Loom.app](</Users/me/project/dist/mac-arm64/Model Loom.app>); the chat opens it on click. Never only a file name, a shortened path or "in dist/". Paths do not count toward the word limit.

## Leave out

- Restating the task, the plan, the rules or what was said earlier in the chat.
- The steps you took to get there, and options you did not pursue.
- Hedging and filler ("I think", "hopefully", "let me know if...").
- Bold on whole paragraphs: bold only the 1-3 things the user must notice.

## While working

One short line per step; say more only when blocked or changing the approach.

## Full detail

Only when the user asks in their own words ("explain", "why", "in detail", "поясни", "чому", "детально", "подробно"). Then explain completely.
