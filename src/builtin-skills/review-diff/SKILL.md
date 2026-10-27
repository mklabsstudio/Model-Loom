---
name: review-diff
description: Use when the user asks to review code, a diff, a pull request or recent changes. Finds real bugs the change introduces and reports them with file and line. Does not edit code unless asked.
---

# Review a change

1. **Get the change.** `git diff` (or `git diff <base>...HEAD`, or the PR diff). Read each changed function fully, plus the callers of anything whose behavior changed (Grep the name).
2. **Look for real problems the change causes:**
   - wrong result or crash on an input the callers really pass;
   - behavior that used to work and now does not;
   - resources not released (files, timers, listeners, processes), state left half-updated on error;
   - a new button, option or flag that is not wired to anything.
3. **Prove each finding.** Name the exact input or step that triggers it and the line where it goes wrong. If you cannot point to a trigger, drop it. Do not report style preferences as bugs.
4. **Separate** problems introduced by this change from old problems you noticed. Mention old ones briefly at the end.

Do not edit files during a review unless the user asked for fixes.

Report, most serious first: `file:line` - what goes wrong - when it happens - suggested fix. If nothing survived checking, say so and say what you did not check.
