# Checks by area

Read only the section for the area you changed. Each item is something to check, not a required list.

## State, lifecycle, cleanup
- Check the first use, a second use, and use after a reset or close.
- Delayed work (timers, callbacks, promises): when it runs, is the object still alive and still in the state it expects? Cancel it on close.
- Everything you open or start (files, listeners, intervals, processes) is closed or stopped on every path, including errors.
- If you moved setup or cleanup code, check nothing is now skipped.

## Shared settings and saving/loading
- A setting or flag used in several places: Grep every place that reads it and check each one, including background code.
- Saving: write, then load it back through the real loading code (a fresh read, not the value still in memory).
- Several quick saves in a row: the last value must win. A failed save must be reported, not ignored.

## Parsing and data conversion
- Check units, coordinate systems, ranges and empty input.
- Run the parser or generator on a real sample first and look at its output before changing the code that uses it.
- Check the hand-off: the output of one step is exactly the input the next step expects.

## Async, events, ordering
- Two requests at once: can a slow old answer overwrite a newer one?
- Frequent events (scroll, resize, typing, file changes): is there heavy work on each one? Measure before adding a debounce or cache.
- Do not add a retry or debounce to hide a bug you have not explained.

## UI and platform behavior
- Use the real entry point. Check enabled/disabled, focus, keyboard, and the sizes and states the task mentions.
- A mock, a different runtime or a synthetic event proves only that case; say what the real platform test still needs.

## Trustworthy test output
- Keep the real exit code when you shorten output (`set -o pipefail; ... | tail -40; echo "exit=$?"`).
- Make sure the built or installed file contains your change.
- Do not change a test's expected value unless the requirement says the old value was wrong.
- A test should check the result, not copy the implementation's steps.
