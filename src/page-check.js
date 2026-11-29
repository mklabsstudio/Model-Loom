// page_check: a page (a URL or a local HTML file) opened in a hidden window of its own, let run, measured and
// captured in one call. A coder without it spent a third of an hour's work on its own Chrome DevTools client and
// screenshot scripts (four launches for the flags alone), and a headless Chrome it left running held its report
// back for 12 minutes. The window lives for the call only, so nothing is left behind.
//
// The answer is numbers first: load and console errors, the value of a `probe` expression, the frame rate, and
// pixel statistics of the whole picture and of named regions, so an AI that takes no screenshots (multi.js
// noScreenshots) can still tell an empty area from a drawn one. The picture itself goes only to an AI that looks.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';

const LOAD_MS = 20000;
const MAX_WAIT_MS = 30000;
const WAIT_FOR_MS = 10000;   // how long wait_for is polled when wait_ms is not given
const MAX_PROBE = 6000;
const MAX_LOGS = 12;
const SAMPLES = 40000;       // pixels read per region
const FLAT = 0.995;          // one colour over this share of the picture: nothing was drawn

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const clampInt = (value, min, max, fallback) => (Number.isFinite(Number(value)) ? Math.min(max, Math.max(min, Math.round(Number(value)))) : fallback);

// What to open: a URL as it is, localhost without a scheme, else a file in the project (its ?query and #hash kept).
export function pageUrl(target, cwd) {
  const text = String(target || '').trim();
  if (!text) throw new Error('url is empty');
  if (/^(https?|file):\/\//i.test(text)) return text;
  if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|\?|#|$)/i.test(text)) return `http://${text}`;
  const at = text.search(/[?#]/);
  const file = path.resolve(cwd, at < 0 ? text : text.slice(0, at));
  if (!fs.existsSync(file)) throw new Error(`no such file: ${file}`);
  return pathToFileURL(file).href + (at < 0 ? '' : text.slice(at));
}

const hex = (n) => Math.round(n).toString(16).padStart(2, '0');

// Statistics of a rectangle of a BGRA bitmap: its mean colour, the spread of brightness (0 for one flat colour),
// how many distinct colours it has (4 bits a channel) and the share of the commonest one.
export function pixelStats(bitmap, width, height, rect = {}) {
  const x0 = clampInt(rect.x, 0, width - 1, 0);
  const y0 = clampInt(rect.y, 0, height - 1, 0);
  const x1 = Math.min(width, x0 + clampInt(rect.w, 1, width, width));
  const y1 = Math.min(height, y0 + clampInt(rect.h, 1, height, height));
  const step = Math.max(1, Math.ceil(Math.sqrt(((x1 - x0) * (y1 - y0)) / SAMPLES)));
  const seen = new Map();
  let n = 0, r = 0, g = 0, b = 0, light = 0, lightSquares = 0;
  for (let y = y0; y < y1; y += step) {
    for (let x = x0; x < x1; x += step) {
      const i = (y * width + x) * 4;
      const [pb, pg, pr] = [bitmap[i], bitmap[i + 1], bitmap[i + 2]];
      const luma = 0.299 * pr + 0.587 * pg + 0.114 * pb;
      n++; r += pr; g += pg; b += pb; light += luma; lightSquares += luma * luma;
      const key = ((pr >> 4) << 8) | ((pg >> 4) << 4) | (pb >> 4);
      seen.set(key, (seen.get(key) || 0) + 1);
    }
  }
  if (!n) return { samples: 0, mean: '#000000', contrast: 0, colors: 0, top: 1 };
  const mean = light / n;
  return {
    samples: n,
    mean: `#${hex(r / n)}${hex(g / n)}${hex(b / n)}`,
    contrast: Math.round(Math.sqrt(Math.max(0, lightSquares / n - mean * mean)) * 10) / 10,
    colors: seen.size,
    top: Math.round((Math.max(...seen.values()) / n) * 1000) / 1000,
  };
}

// Flicker and popping: an area whose brightness jumps in one frame and jumps back within a few frames (a bush drawn
// in one frame only, or a whole row of plants swapping places every metre the camera moves). A jump counts when it is
// BLINK brightness levels or more and the area comes back near its level before the jump: steady motion (scrolling, a
// moving car) changes an area gradually and does not come back that fast. Frames come downscaled to MOTION_WIDTH px;
// the grid is MOTION_COLS x MOTION_ROWS cells (80 px squares at 1280x720).
const MOTION_WIDTH = 160;
const MOTION_COLS = 16;
const MOTION_ROWS = 9;
const BLINK = 10;            // the smallest jump that counts, in mean brightness of the area (0-255)
const BACK_WITHIN = 6;       // frames within which the area must jump back

function cellMeans(bitmap, width, height) {
  const means = new Float64Array(MOTION_COLS * MOTION_ROWS);
  const counts = new Uint32Array(MOTION_COLS * MOTION_ROWS);
  for (let y = 0; y < height; y++) {
    const row = Math.min(MOTION_ROWS - 1, Math.floor((y * MOTION_ROWS) / height));
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const cell = row * MOTION_COLS + Math.min(MOTION_COLS - 1, Math.floor((x * MOTION_COLS) / width));
      means[cell] += 0.299 * bitmap[i + 2] + 0.587 * bitmap[i + 1] + 0.114 * bitmap[i];
      counts[cell]++;
    }
  }
  return means.map((sum, cell) => (counts[cell] ? sum / counts[cell] : 0));
}

// frames: [{ bitmap, width, height }] in order → { frames, cells: [{ col, row, blinks, jump }] } for cells that blinked.
export function blinkStats(frames) {
  const means = frames.map((frame) => cellMeans(frame.bitmap, frame.width, frame.height));
  const cells = [];
  for (let cell = 0; cell < MOTION_COLS * MOTION_ROWS; cell++) {
    const series = means.map((m) => m[cell]);
    const steps = series.slice(1).map((v, k) => v - series[k]);
    const limit = BLINK;
    let blinks = 0, jump = 0;
    for (let k = 0; k < steps.length; k++) {
      if (Math.abs(steps[k]) <= limit) continue;
      // Back: a jump the other way within BACK_WITHIN frames that returns near the level before this jump.
      for (let j = k + 1; j < Math.min(steps.length, k + 1 + BACK_WITHIN); j++) {
        if (Math.sign(steps[j]) !== -Math.sign(steps[k]) || Math.abs(steps[j]) <= limit) continue;
        if (Math.abs(series[j + 1] - series[k]) < Math.abs(steps[k]) / 2) { blinks++; jump = Math.max(jump, Math.abs(steps[k])); k = j; }
        break;
      }
    }
    if (blinks) cells.push({ col: cell % MOTION_COLS, row: Math.floor(cell / MOTION_COLS), blinks, jump: Math.round(jump) });
  }
  return { frames: frames.length, cells: cells.sort((x, y) => y.blinks - x.blinks || y.jump - x.jump) };
}

const statsLine = (name, s) => `- ${name}: mean ${s.mean}, contrast ${s.contrast}, ${s.colors} colours, commonest colour ${Math.round(s.top * 100)}%`;

function logEntry(event, level, message, line, source) {
  // Electron 35+: one event object; before: positional arguments, the level a number.
  const d = typeof message === 'string' ? { level, message, lineNumber: line, sourceId: source } : event;
  const name = typeof d.level === 'number' ? ['debug', 'info', 'warning', 'error'][d.level] : d.level;
  return { level: name || 'info', text: `${String(d.message).slice(0, 400)}${d.sourceId ? ` (${String(d.sourceId).split('/').pop()}:${d.lineNumber})` : ''}` };
}

// open(options) → a BrowserWindow: Electron's by default; a test passes its own.
export class PageChecker {
  #open;

  constructor({ open } = {}) {
    this.#open = open || (async (options) => new (await import('electron')).BrowserWindow(options));
  }

  // → { text, image (base64 PNG or null), saved (absolute path or null), failed }
  async check({ url, width, height, wait_ms: waitMs, wait_for: waitFor, probe, save, regions = [], motion_frames: motionFramesIn }, cwd) {
    const motionFrames = motionFramesIn ? clampInt(motionFramesIn, 3, 60, 0) : 0;
    const target = pageUrl(url, cwd);
    width = clampInt(width, 200, 2560, 1280);
    height = clampInt(height, 200, 2560, 720);
    const wait = clampInt(waitMs, 0, MAX_WAIT_MS, waitFor ? WAIT_FOR_MS : 1000);
    const window = await this.#open({ show: false, width, height, useContentSize: true, frame: false, skipTaskbar: true,
      webPreferences: { offscreen: true, sandbox: true, contextIsolation: true, backgroundThrottling: false, partition: `page-check-${Date.now()}-${Math.random()}` } });
    const contents = window.webContents;
    const logs = [];
    const problems = [];
    try {
      contents.setFrameRate?.(60);
      contents.setAudioMuted?.(true);
      contents.setWindowOpenHandler?.(() => ({ action: 'deny' }));
      contents.on('console-message', (...args) => {
        const entry = logEntry(...args);
        // Electron's own notice about the page's CSP is about the checking window, not the page.
        if (/Electron Security Warning/.test(entry.text)) return;
        if (entry.level === 'error' || entry.level === 'warning') logs.push(entry);
      });
      contents.on('did-fail-load', (_event, code, description, failedUrl, mainFrame) => { if (mainFrame) problems.push(`The page did not load: ${description} (${code}) ${failedUrl}`); });
      contents.on('render-process-gone', (_event, details) => problems.push(`The page crashed: ${details?.reason || 'unknown reason'}`));
      let timer;
      await Promise.race([contents.loadURL(target), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`no load event in ${LOAD_MS / 1000} s`)), LOAD_MS); })])
        .catch((error) => { if (!problems.length) problems.push(`The page did not load: ${error.message}`); })
        .finally(() => clearTimeout(timer));
      const run = (code) => contents.executeJavaScript(code, true);
      await run('(() => { window.__mlFrames = 0; const tick = () => { window.__mlFrames++; requestAnimationFrame(tick); }; requestAnimationFrame(tick); })()').catch(() => {});
      const started = Date.now();
      let met = null;
      if (waitFor) {
        met = false;
        let waitError = '';
        while (!met && Date.now() - started < wait) {
          met = await run(`(async () => !!(${waitFor}))()`).catch((error) => { waitError = error.message; return false; });
          if (!met) await sleep(100);
        }
        if (!met) problems.push(`wait_for was not true after ${wait} ms${waitError ? `: ${waitError}` : ''}`);
      } else await sleep(wait);
      const elapsed = Math.max(1, Date.now() - started);
      const frames = await run('window.__mlFrames').catch(() => null);
      let probed = null;
      if (probe) {
        try {
          probed = await run(`(async () => JSON.stringify(await (${probe})))()`);
          if (probed === undefined) {
            probed = 'undefined';
            problems.push('Probe returned no value');
          }
        } catch (error) {
          probed = `error: ${error.message}`;
          problems.push('Probe evaluation failed');
        }
        if (probed.length > MAX_PROBE) probed = `${probed.slice(0, MAX_PROBE)}… [${probed.length - MAX_PROBE} more characters: probe fewer values]`;
      }
      let motion = null;
      if (motionFrames >= 3) {
        const frames = [];
        await new Promise((resolve) => {
          const timer = setTimeout(done, 2000 + motionFrames * 100);
          function done() { clearTimeout(timer); contents.off?.('paint', paint); resolve(); }
          function paint(_event, _dirty, picture) {
            const small = picture.resize({ width: MOTION_WIDTH });
            const { width: w, height: h } = small.getSize();
            frames.push({ bitmap: small.toBitmap(), width: w, height: h });
            if (frames.length >= motionFrames) done();
          }
          contents.on('paint', paint);
          contents.invalidate?.();
        });
        motion = frames.length >= 3 ? blinkStats(frames) : { frames: frames.length, cells: [] };
      }
      const title = contents.getTitle?.() || '';
      let image = null;
      for (let attempt = 0; attempt < 5 && (!image || image.isEmpty()); attempt++) {
        if (attempt) await sleep(200 * attempt);
        image = await contents.capturePage().catch(() => null);
      }
      const lines = [`Page: ${contents.getURL?.() || target}${title ? ` — ${title}` : ''}`, `Viewport: ${width}x${height}. Ran ${elapsed} ms${waitFor ? (met ? ', wait_for became true' : ', wait_for NOT true') : ''}.`];
      if (Number.isFinite(frames)) lines.push(`Frames: ${frames} animation frames, ${Math.round((frames * 10000) / elapsed) / 10} per second (a hidden window: compare runs, do not read it as the user's frame rate).`);
      lines.push(...problems.map((text) => `PROBLEM: ${text}`));
      const errors = logs.filter((entry) => entry.level === 'error');
      lines.push(`Console: ${errors.length} errors, ${logs.length - errors.length} warnings${logs.length ? ':' : '.'}`,
        ...logs.slice(0, MAX_LOGS).map((entry) => `  ${entry.level}: ${entry.text}`), ...(logs.length > MAX_LOGS ? [`  … ${logs.length - MAX_LOGS} more`] : []));
      if (probe) lines.push(`Probe: ${probed}`);
      if (motion) {
        const cellW = width / MOTION_COLS, cellH = height / MOTION_ROWS;
        const box = (c) => `[${Math.round(c.col * cellW)},${Math.round(c.row * cellH)} ${Math.round(cellW)}x${Math.round(cellH)}]`;
        if (motion.frames < 3) lines.push(`Motion: only ${motion.frames} frames were painted: no flicker check (does the page animate?).`);
        else lines.push(`Motion: ${motion.frames} consecutive frames, ${motion.cells.length} of ${MOTION_COLS * MOTION_ROWS} areas blinked (jumped in one frame and back within a few: flicker, popping, objects swapping places; steady motion does not count)${motion.cells.length ? ':' : '.'}`,
          ...motion.cells.slice(0, 8).map((c) => `  ${box(c)} blinked ${c.blinks} times, by up to ${c.jump} brightness levels`));
        if (motion.cells.some((c) => c.blinks >= 2)) problems.push('Flicker');
      }
      let saved = null;
      let png = null;
      if (!image || image.isEmpty()) problems.push('The page could not be captured.'), lines.push('PROBLEM: the page could not be captured: no picture and no pixel statistics.');
      else {
        // A HiDPI capture comes at twice the size: regions are given in viewport pixels.
        if (image.getSize().width !== width) image = image.resize({ width, height });
        const size = image.getSize();
        const bitmap = image.toBitmap();
        const whole = pixelStats(bitmap, size.width, size.height);
        lines.push('Pixels (contrast: spread of brightness, about 0 for a flat fill; a drawn object raises contrast and colours):', statsLine('whole picture', whole));
        if (whole.top >= FLAT) problems.push('The picture is one flat colour.'), lines.push('PROBLEM: the picture is one flat colour: nothing was drawn, or the capture came before the first frame.');
        for (const region of regions.slice(0, 12)) lines.push(statsLine(`${region.name || 'region'} [${region.x},${region.y} ${region.w}x${region.h}]`, pixelStats(bitmap, size.width, size.height, region)));
        png = image.toPNG();
        if (save) {
          saved = path.resolve(cwd, save);
          fs.mkdirSync(path.dirname(saved), { recursive: true });
          fs.writeFileSync(saved, png);
          lines.push(`Saved: ${saved}`);
        }
      }
      return { text: lines.join('\n'), image: png ? png.toString('base64') : null, saved, failed: problems.length > 0 || errors.length > 0 };
    } finally {
      if (!window.isDestroyed?.()) window.destroy();
    }
  }

  // pictures: whether this AI gets the picture (false for one that works without screenshots); cwd: the project folder.
  mcpServer({ cwd, pictures = true } = {}) {
    return createSdkMcpServer({
      name: 'page',
      alwaysLoad: true,
      version: '1.0.0',
      instructions: 'page_check opens a page in a hidden window for one call: no browser to start, no script to write, nothing to clean up. Use it instead of headless Chrome, Playwright or a DevTools script.',
      tools: [
        tool('page_check', `Open a page (a URL, or an HTML file of the project) in a hidden browser window, let it run, and report: load and console errors, the value of \`probe\`, animation frames, pixel statistics of the picture and of \`regions\`${pictures ? ', and the screenshot itself' : ' (the screenshot is saved to `save` for the AI that looks at pictures; you get the numbers)'}. One call per viewport or state; the window closes after it.`, {
          url: z.string().describe('URL, localhost:port/path, or a file path in the project; a query is kept: "index.html?seed=1&ff=30"'),
          width: z.number().int().optional().describe('Viewport width in px, default 1280 (mobile: 390)'),
          height: z.number().int().optional().describe('Viewport height in px, default 720 (mobile: 844)'),
          wait_ms: z.number().int().optional().describe(`How long the page runs before the capture, default 1000, at most ${MAX_WAIT_MS}. With wait_for: the longest wait, default ${WAIT_FOR_MS}`),
          wait_for: z.string().optional().describe('JavaScript expression polled until it is true, then the capture is taken: "window.sim && sim.time > 5", "document.querySelector(\'.loaded\')"'),
          probe: z.string().optional().describe('JavaScript expression evaluated in the page before the capture; its JSON value is returned: "({ speed: sim.speed, car: window.__carBBox, draws: window.__draws })"'),
          regions: z.array(z.object({ name: z.string().optional(), x: z.number(), y: z.number(), w: z.number(), h: z.number() })).optional()
            .describe('Rectangles in viewport px to measure: where an object must be visible (take its box from a probe), next to a plain background area to compare with'),
          save: z.string().optional().describe('Where to save the PNG, a path in the project: "tests/shots/desktop-5s.png"'),
          motion_frames: z.number().int().optional().describe('Check motion: this many consecutive frames (3-60, e.g. 30 = half a second) are compared, and areas that blink (shown in one frame, gone in the next: flicker, popping sprites) are reported with their place. One still screenshot cannot show flicker'),
        }, async (args) => {
          try {
            const result = await this.check(args, cwd);
            return { content: [{ type: 'text', text: result.text }, ...(pictures && result.image ? [{ type: 'image', data: result.image, mimeType: 'image/png' }] : [])],
              ...(result.failed ? { isError: true } : {}) };
          } catch (error) {
            return { content: [{ type: 'text', text: `page_check error: ${error.message}` }], isError: true };
          }
        }),
      ],
    });
  }
}
