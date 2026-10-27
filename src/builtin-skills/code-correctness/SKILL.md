---
name: code-correctness
description: Use when a change touches state, async code, timers, caching, saving/loading data, parsing or data conversion, and a plain build or test run would not show whether it is correct. Gives targeted checks for those risky areas.
---

# Check risky behavior

Use this for changes where "it compiles" proves little. Skip it for text, styling or a simple edit.

1. **Write the contract in 2-3 lines:** what goes in, what must come out, what must stay unchanged.
2. **Trace one real input** through the changed code to the output. Follow the state: where it is set, read, reset and cleaned up.
3. **Pick checks from the area you changed** - read only the matching section of [behavior-checks.md](references/behavior-checks.md):
   - state, lifecycle, cleanup;
   - shared settings and saving/loading;
   - parsing and data conversion;
   - async, events, ordering;
   - UI and platform behavior;
   - trustworthy test output.
4. **Run a check that could fail** if the code were wrong - a small script or test on a real input, not one that repeats the implementation. When a sign, unit, axis or order is in doubt, settle it with a 3-5 line check on a case whose answer you know, not with reasoning. If a fix has not helped twice, stop guessing and measure first.
5. **After fixing a wrong convention, find every place that uses it** (grep) and check each one: the same mistake usually sits in more than one place.
6. **Try one different path** (an empty input, a second call, a cancel, a reload) if it could break an assumption.

A command that might hang: run it with a time limit, `python3 <this skill's folder>/scripts/run_bounded.py --seconds 60 -- <program> <args>` (`python` on Windows). Exit code 124 means it hit the limit.

Report what you checked and how, and what you could not check (for example a real device).
