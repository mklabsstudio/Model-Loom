---
name: browser-verification
description: Reusable browser checks for web UI, canvas games and simulations: early state probes, bounded waits, screenshots, frame statistics, actual browser metadata, DPR/resize checks and cleanup.
---

# Verify browser behavior without rebuilding a test harness

This workflow is model-independent and follows team roles. A planner assigns checks;
the member with code/testing ownership runs them. A no-screenshot tester checks state
and geometry only; an authorized visual member captures and opens screenshots.

In Model Loom, start with `mcp__page__page_check` (tool group `browser`): one call opens a
URL or a project HTML file (`index.html?seed=1&ff=30` keeps its query) in its own hidden window
at the viewport you give, waits `wait_ms` or until `wait_for` is true, and returns console errors,
the JSON of a `probe` expression, the frame count, pixel statistics of the picture and of named
`regions` (an empty area has contrast near 0 and one colour), and saves the PNG to `save`. It needs
no browser launch, no script and no cleanup. A member without screenshot rights gets the numbers
and the saved path; the AI with Visual checks also gets the picture. Write a harness only for what
it cannot do: input sequences, several pages, a full journey run over minutes.

Use the project's existing browser test stack first. When it has none, this skill ships
`scripts/browser-harness.mjs`, a Puppeteer adapter. Import it by its absolute skill path
from a Node ESM test. Supply an existing Puppeteer installation and browser executable;
do not install a second browser if a usable one is already present. For Playwright projects,
keep Playwright and implement the equivalent checks with its existing fixtures.

1. Prove the state API immediately on the live page with `page.evaluate`. A missing
   object or wrong shape fails now, before waiting a minute for night or success.
2. `withBrowser({puppeteer, executablePath}, async ({page, errors}) => {...})` owns
   launch and cleanup, including failure. Navigate with the existing local server.
3. `waitForState(page, () => window.app.snapshot(), {accept: s => s.state === 'success',
   timeoutMs: 180000})` polls actual state with a bounded deadline. Keep one uninterrupted
   full journey for final acceptance; do not use a time jump as evidence of that journey.
4. During implementation use short targeted checks. For lighting, make one representative
   scene with one moving lamp, one road patch and foliage before generating the full forest.
   Call `checkCanvasResize` at desktop/mobile and DPR 1 and 2. Supply a project-specific
   `probe` returning true or {ok:true, detail:...} for light/world/screen alignment.
   Without that probe only canvas geometry is verified. Internal low-resolution renderers
   must pass their actual `renderScale`; never change the renderer merely to satisfy a test.
5. Capture with `page.screenshot({path: absolutePath})` at start, slope, night and camp.
   Open the images before judging: vehicle orientation, independent wheels, soft light
   falloff, nearby illuminated surfaces, readable warm camp, foreground overlap, mobile HUD.
6. Use `sampleFrames(page)` at representative day/night scenes. This measures RAF intervals,
   not GPU time or universal 60 FPS. Do not force SwiftShader by default. Keep backend
   parameters constant in comparisons; a changed backend is a different environment.
7. Save the returned metadata/errors/results with `saveReport`. Metadata records the actual
   browser version, launch arguments, renderer probe, DPR and viewport. Never hardcode
   "SwiftShader" or claim an optimization from changing Chrome flags.
8. Preserve existing final acceptance checks. Rerun a slow scenario only when an affected
   input changed or a failure needs investigation. Keep shell exit codes with pipefail
   when filtering logs. Report observed evidence and unverified paths separately.

For a render-only correction, inspect targeted scene/DPR probes first, then do final
regression. Do not repeat a whole journey just to discover a broken state-probe path.
