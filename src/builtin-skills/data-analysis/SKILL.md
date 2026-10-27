---
name: data-analysis
description: Use when the answer has to come from data - logs, chat or session files, metrics, token or cost usage, benchmarks, CSV/JSON exports, test results - and when checking a claim or hypothesis about why something happened ("where did the tokens go", "which run was faster", "why did it fail"). Steps to find the right data, measure it correctly and report what the numbers prove.
---

# Analyze data and check a claim

An analysis is only as good as its weakest count. The usual failures: the wrong file, a search that silently matched nothing, counting the wrong field, and a conclusion that confirms the user's guess without testing it.

## 1. Pin the question

- Write in one line what must be measured and in which unit ("context tokens per API call", not "how long the texts are").
- If the user gave a hypothesis ("100k went to explanations"), write it down as a claim to test, plus the most likely alternative. You are looking for the truth, not support for the guess.

## 2. Find the right data

- Locate candidates by a unique string (title, id, date) and list them with time and size. Pick by evidence (the right title, the newest, the one with the expected feature), and say why that one.
- When several sources match, check the distinguishing fact (e.g. "the team session is the one with delegate calls") instead of taking the first.

## 3. Learn the format before counting

- Print 2-3 real records and their keys first. Note: who wrote each record (user, model, tool, system/hook), which field holds the quantity you want, and whether records repeat (one event written as several lines, retries, sub-agents).
- Never infer a field's meaning from its name alone; check it against one record you understand.

## 4. Test every probe on a known case

- A search or script that returns 0 or nothing is a finding only after it returns the right answer on a case where you know the answer. Zero usually means a wrong name, path or format (e.g. a tool stored as `mcp__server__tool`, not `tool`).
- Check a count two different ways (grep and a parser, or two fields) when the conclusion depends on it.

## 5. Measure, then attribute

- Use the real quantity: recorded token usage, timings, exit codes - not character counts of what looks big.
- Break the total into parts, and look at the timeline: where does the value jump, and what happened just before each jump.
- **Reconcile**: the parts must add up to the total you observed. A large unexplained gap means something you are not counting (hidden content, a field you skipped) - find it before concluding.

## 6. Conclude only what the numbers carry

- The conclusion must explain the size of the effect. A cause worth 1k tokens does not explain 100k.
- If the user's hypothesis is wrong, say so plainly and show the numbers that replace it.
- A fix or new rule is built on the measured cause, never on the first guess.

## Report

- Line 1: the answer, with the key number.
- A small table: part → amount → share or time → source (file, field).
- Separate what is **measured**, what is **estimated** (with the conversion used, e.g. "4 characters ≈ 1 token"), and what was **not checked**.
- Mention any earlier wrong count you corrected, with its cause.

## Ready tools

- Claude Code session files (`~/.claude/projects/<folder>/<id>.jsonl`, or a Model Loom store's `projects/` folder): run [session_context.py](scripts/session_context.py) with `python3 -I <script> <file.jsonl> [--timeline] [--min-jump N]` (`python -I` on Windows). It gives context size per call, the jumps and their causes, and a breakdown by kind (user text, hook text, the model's text, tool calls and results by tool, images). Format notes: [claude-sessions.md](references/claude-sessions.md).
