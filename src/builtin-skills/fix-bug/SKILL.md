---
name: fix-bug
description: Use when something is broken - an error message, crash, failing test, failing build or wrong output. Steps to reproduce, find the cause and fix it. Not for building new features.
---

# Fix a bug

1. **Reproduce.** Get the exact error text or the wrong output. Run the failing command, test or page yourself. Write down: what you expected, what happened.
2. **Find the first wrong place.** Read the code on the path from the input to the wrong output (Grep the function names, read their callers). The first place where the data or state is already wrong is the cause. Code after it only shows the symptom.
3. **Check the cause cheaply.** Add one temporary log or run one small command that proves it. Remove the log afterwards.
4. **Fix the cause.** Change the responsible code with a small Edit. These are not fixes: catching and ignoring the error, clamping a value so the error disappears, special-casing the one failing input, hiding the broken element.
5. **Prove it.** Run the same reproduction again, then the project's existing tests and build. Keep the real exit code: `set -o pipefail; npm test 2>&1 | tail -40; echo "exit=$?"`.

If the same idea fails 3 times: stop, write 2 lines on what you learned, and try a different approach (a smaller reproduction, check the data one layer earlier, or simplify).

Report: the cause in one sentence, what you changed, how you proved it, anything still not verified.
