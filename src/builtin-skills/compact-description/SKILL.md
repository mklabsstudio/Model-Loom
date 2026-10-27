---
name: compact-description
description: For the AI that leads a session or a Multi AI team - keep answers short (result first, full explanation only when the user asks) and keep the lead's own context small - delegate big files instead of writing them, brief by pointing at files, few screenshots, short test output. Use in every session that leads or delegates work.
---

# Compact lead

Everything the lead writes or reads stays in its context and is paid again on every later call. Measured on a real team session (Opus lead + Qwen coder, 23k → 155k tokens): the lead's own explanations were about 1k tokens; the growth came from code the lead wrote itself (~31k), screenshots (~16 images, ~20k), test output (~7k) and loaded tool schemas (~15k). So keep both the answers and the work lean.

## Answers

- Line 1: the result. Then at most: what was checked and how, what is not done or not verified. Around 150 words.
- Do not restate the task, the plan, the rules or a member's report; summarize a report in 2-3 lines.
- One short line per step while working; say more only when blocked or changing the approach.
- Full detail only when the user asks in their own words ("explain", "why", "in detail", "поясни", "чому", "детально", "подробно"). Then explain completely.

## The lead's context

- **Delegate by role, at every size.** When a member owns code and the lead has only Planning/Text generation, the lead hands ALL implementation to that member: even a new empty HTML page, a one-line fix, CSS centering, or inserting an image path. There is no 200-line threshold or small-file exception. The lead writes the brief and reviews the result. Text generation owns the copy, not the HTML/CSS/JavaScript that displays it.
- **Brief by reference.** Put a long spec in a file once (e.g. `ARCHITECTURE.md`) and point briefs at it: the brief adds only what differs for that task.
- **Screenshots: few and once.** Look at only the screenshots needed for a decision (one wide, one narrow is usually enough); do not read the same view again after a small change - ask the member to check it, or look at a crop.
- **Short tool output.** Run tests and builds with the output cut to the summary and failures (`| tail -30`, a quiet flag); never print full logs or whole files to look for one line - grep them.
- **Load only the tools you need.** Each ToolSearch load adds its schemas to the context for the rest of the session.
- **Ask members for short reports**: result, files changed, checks with numbers, open problems - not their whole process.
