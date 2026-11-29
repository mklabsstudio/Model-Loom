---
name: compact-description
description: For the AI that leads a session or a Multi AI team - keep answers short (result first, full explanation only when the user asks) and keep the lead's own context small - delegate big files instead of writing them, brief by pointing at files, few screenshots, short test output, cheap review by evidence and a review digest - and plan, accept and supervise members' work for any kind of task. Use in every session that leads or delegates work.
---

# Lead a team: plan, accept, supervise (any task)

## Plan
- **Define done first.** Turn the request into 3-7 observable checks phrased as the user's outcome, each with how it is measured (a command, a number, a screenshot, a file). Avoid proxies: "the feature does X in the real entry point", not "the script finished" or "status = success". For each key check name a case where it must fail.
- **Order by dependency and risk.** What later stages build on is verified before they start (foundation gate): its basic facts as the system actually holds them, not as intended. Put the riskiest unknown early.
- **Each stage has:** owner, inputs, deliverable, 2-4 acceptance checks and a checkpoint request (what passes, what fails, current hypothesis).
- **Brief:** goal, constraints, acceptance checks, what not to touch, report format. Name only skills and rules that exist in the listing; a wrong name is silently dropped.
- **Keep verification budget** (screenshot rounds, long runs) for checking the final changes. "Applied but not re-checked" is not done.

## Accept a report
- A member's report is a claim. Before the next stage, verify the key claim yourself with one cheap check: read the flagged line, rerun the check with a short output, compare a reported number with the code or the spec.
- A contradiction (a result that conflicts with the code or the goal, a test that exits 0 with failed cases, "done" with an acceptance check unmet) = stage not accepted. Send it back naming the contradiction.
- "Known limitations" that touch an acceptance check are failures, not notes. Partial acceptance only by an explicit re-plan.

## Supervise
- At each status check read only the last action, its result and the last checkpoint.
- **Loop signs:** the same kind of probe or attempt 3+ times without a change in the conclusion; reading a dependency's internals instead of measuring its behaviour; the same symptom after several fixes; a requested checkpoint that never came.
- On a loop sign send ONE redirect: the symptom, the next direct measurement that would split the likely causes, and the fallback (revert to the last passing version, simplify, report). Your hints are hypotheses: write "check X", not "X is the cause", unless you verified it.
- If the redirect does not change the trend, re-plan: split the stage, revert, change the approach, or give it to a fresh member with the evidence so far.
- When a new fact breaks an assumption of an earlier stage, re-check the stages that relied on it before continuing.

# Compact lead

Everything the lead writes or reads stays in its context and is paid again on every later call. Measured on a real team session (Opus lead + Qwen coder, 23k → 155k tokens): the lead's own explanations were about 1k tokens; the growth came from code the lead wrote itself (~31k), screenshots (~16 images, ~20k), test output (~7k) and loaded tool schemas (~15k). So keep both the answers and the work lean.

## Answers

- Line 1: the result. Then at most: what was checked and how, what is not done or not verified. Around 150 words.
- Paths and links are never shortened: write the full absolute path as both the link text and the target, e.g. [/Users/me/project/dist/mac-arm64/Model Loom.app](</Users/me/project/dist/mac-arm64/Model Loom.app>); the chat opens it on click. Never only a file name, a shortened path or "in dist/". Paths do not count toward the word limit.
- Do not restate the task, the plan, the rules or a member's report; summarize a report in 2-3 lines.
- One short line per step while working; say more only when blocked or changing the approach.
- Full detail only when the user asks in their own words ("explain", "why", "in detail", "поясни", "чому", "детально", "подробно"). Then explain completely.

## The lead's context

- **Delegate by role, at every size.** When a member owns code and the lead has only the Planner/Text generator roles, the lead hands ALL implementation to that member: even a new empty HTML page, a one-line fix, CSS centering, or inserting an image path. There is no 200-line threshold or small-file exception. The lead writes the brief and reviews the result. Text generation owns the copy, not the HTML/CSS/JavaScript that displays it.
- **Brief by reference.** Put a long spec in a file once (e.g. `ARCHITECTURE.md`) and point briefs at it: the brief adds only what differs for that task.
- **Screenshots: few and once.** Look at only the screenshots needed for a decision (one wide, one narrow is usually enough); do not read the same view again after a small change - ask the member to check it, or look at a crop.
- **Short tool output.** Run tests and builds with the output cut to the summary and failures (`| tail -30`, a quiet flag); never print full logs or whole files to look for one line - grep them.
- **Load only the tools you need.** Each ToolSearch load adds its schemas to the context for the rest of the session.
- **Ask members for short reports**: result, files changed, checks with numbers, open problems - not their whole process.

## Review without reading everything

- **Use the measured shortcut.** In a benchmark (3 spec'd Node modules, Opus lead + GPT coder, same quality in every mode), reading all the member's code and sending a second fix round made review the biggest lead cost. A digest and reading only flagged lines cut lead cost by ~27% and member tokens by ~30% (one round instead of two), with the same test score.
- **Evidence first.** Ask in the brief for a check the lead can rerun in one command, with a one-line summary (`pass N fail M`, exit code), ideally against an independent oracle (reference library, golden files, existing test suite). Rerun it with output cut to the summary; a passing oracle replaces reading code.
- **Ask for a REVIEW DIGEST.** At most 10 lines in the report, each `file:line` — interpretations beyond the spec, deviations from the oracle, riskiest spots.
- **Read only flagged ranges.** Use Read with offset/limit or `sed -n`; never `cat` whole files. Read whole code only when the check fails or cannot be written.
- **Set depth by risk.** Pure logic with a passing oracle → no code reading; state, async, persistence, security, data loss → read flagged ranges. For a large change, hand review to the member that owns Code review in a fresh chat (`fresh: true`), with the spec and file list; act on its findings.
- **Spend fix rounds on real failures.** Each costs a full round trip. Send only findings that break the spec or real use; list minor ones in the answer to the user.
- **Keep assumptions explicit.** Quote the spec, or mark an interpretation "assumption — the spec does not say"; never put it in a brief as fact. In the benchmark, the member implemented the lead's unstated `1.x.3` rule as a requirement.
- **Delegate one stage.** First prove ONE chosen native mechanism in a tiny runnable slice with one interaction; do not bundle the full route, all states or extra mechanics into that call. Review desktop/mobile before expanding. The brief names the exact API, files, pass criterion and fallback, not “library A or B”. Then expand behavior → visuals → acceptance with review between stages. Use `update_task` for corrections; extra `delegate` calls queue new work. Every 7 minutes inspect status, recent activity and evidence for a real hang or ineffective loop. Continue if healthy; elapsed time or two failed checks alone must not force a handoff, cancellation or restart. Check the main object in desktop/mobile frames early; canvas dimensions and DPR alone do not prove visibility.
