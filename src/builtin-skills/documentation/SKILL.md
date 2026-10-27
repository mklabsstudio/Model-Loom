---
name: documentation
description: Use when writing or updating README files, guides, how-tos, API or config references, code comments, changelogs or release notes. Steps to document what the code really does for a named reader, with commands and examples that were checked. Not for marketing copy (use writing).
---

# Document what exists

Documentation is wrong the moment it describes a plan, an old version or a guess. Read the code first, write for one
reader, and check every command you show.

## 1. Reader and kind

- Name the reader: a new user, a developer on the project, an operator. Write what they need for their next step.
- Pick the kind and keep to it: tutorial (first success, step by step), how-to (one task), reference (every option,
  exact), explanation (why it works this way), changelog (what changed for the user).

## 2. Learn the facts from the source

- Read the code, config, scripts and existing docs the text covers: names, defaults, flags, paths, file formats,
  limits and error messages. Grep for every option before describing it.
- Run the commands you will show, on this machine, and copy the real output. A command you could not run is marked as
  not verified.
- Keep the project's existing docs style, language and structure; update the existing file instead of adding a
  parallel one.

## 3. Write

- Start with what it is and the shortest path to a working result (install, run, see it work).
- Commands in code blocks, one per block, exactly as typed; placeholders in `<angle brackets>` and explained once.
- Exact values: real defaults, units, ranges and paths. Tables for options; lists for steps; one idea per paragraph.
- Say what goes wrong and how to fix it (the real error text helps searching).
- Code comments: why, not what - the constraint, the reason or the trap the next reader would miss. Keep them next to
  the code they explain and match the file's comment style.
- Changelog: user-visible changes grouped as Added / Changed / Fixed / Removed, newest first, with the version and date.

## 4. Check

- Every command, path, option and link in the text exists now (run, Grep or open each one).
- No promises: nothing described as working that is planned, partial or untested - say what is not done.
- Read it as the named reader from top to bottom: can they finish their task with only this page?

## Report

The files written or changed, what was checked (commands run, links opened), and what could not be verified.
