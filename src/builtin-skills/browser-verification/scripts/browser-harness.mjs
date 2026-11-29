// Optional Puppeteer adapter. The caller supplies Puppeteer and a locally available
// browser; this module never downloads a browser or forces a rendering backend.
import fs from 'node:fs/promises';

export async function bounded(operation, timeoutMs = 5000, signal) {
  if (!(timeoutMs > 0)) throw new Error('timeoutMs must be positive');
  signal?.throwIfAborted();
  let timer, abort;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Browser operation timed out after ' + timeoutMs + ' ms')), timeoutMs);
    abort = () => reject(signal.reason || new Error('Aborted'));
    signal?.addEventListener('abort', abort, { once: true });
  });
  try { return await Promise.race([Promise.resolve().then(operation), limit]); }
  finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); }
}

export async function waitForState(page, probe, { accept = Boolean, timeoutMs = 10000, intervalMs = 100, signal } = {}) {
  if (typeof probe !== 'function' || !(intervalMs > 0)) throw new Error('A state probe and positive intervalMs are required');
  const deadline = Date.now() + timeoutMs;
  // Probe errors fail immediately. Do not spend a journey waiting on an invalid API.
  while (true) {
    signal?.throwIfAborted();
    const left = deadline - Date.now();
    if (left <= 0) throw new Error('State condition timed out after ' + timeoutMs + ' ms');
    const value = await bounded(() => page.evaluate(probe), left, signal);
    if (accept(value)) return value;
    await bounded(() => new Promise(resolve => setTimeout(resolve, Math.min(intervalMs, Math.max(1, deadline - Date.now())))),
      Math.max(1, deadline - Date.now()) + 1, signal);
  }
}

export async function sampleFrames(page, { samples = 120, timeoutMs = 15000, signal } = {}) {
  if (!Number.isInteger(samples) || samples < 2 || samples > 3600) throw new Error('samples must be an integer from 2 to 3600');
  const frames = await bounded(() => page.evaluate(count => new Promise(resolve => {
    const deltas = []; let last;
    function tick(now) {
      if (last !== undefined) deltas.push(now - last);
      last = now;
      if (deltas.length >= count) resolve(deltas); else requestAnimationFrame(tick);
    }
    requestAnimationFrame(tick);
  }), samples), timeoutMs, signal);
  const sorted = frames.filter(v => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  if (sorted.length !== samples) throw new Error('Invalid animation-frame samples');
  return { samples, medianMs: sorted[Math.floor(samples / 2)], p95Ms: sorted[Math.min(samples - 1, Math.ceil(samples * .95) - 1)] };
}

export async function browserMetadata(browser, page) {
  return {
    browser: await browser.version(),
    launchArgs: browser.process?.()?.spawnargs || [],
    page: await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      const gl = canvas.getContext('webgl');
      const ext = gl?.getExtension('WEBGL_debug_renderer_info');
      const renderer = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl?.getParameter(gl.RENDERER);
      gl?.getExtension('WEBGL_lose_context')?.loseContext();
      return { userAgent: navigator.userAgent, dpr: devicePixelRatio,
        viewport: { width: innerWidth, height: innerHeight }, webglRenderer: renderer || null };
    }),
    frameMeasurement: 'requestAnimationFrame intervals; viewport and backend specific, not GPU timings',
  };
}

export async function checkCanvasResize(page, { selector = 'canvas', renderScale = 1,
  viewports = [1, 2].flatMap(deviceScaleFactor => [{ width: 1280, height: 800, deviceScaleFactor }, { width: 375, height: 812, deviceScaleFactor }]),
  probe, timeoutMs = 3000 } = {}) {
  if (!(renderScale > 0) || !viewports.length) throw new Error('Positive renderScale and at least one viewport are required');
  const original = page.viewport();
  const results = [];
  try {
    for (const viewport of viewports) {
      await page.setViewport(viewport);
      const geometry = await waitForState(page, () => ({ ready: document.readyState === 'complete' }), {
        accept: v => v.ready, timeoutMs,
      });
      void geometry;
      // Allow the application's resize handler to render two frames.
      await sampleFrames(page, { samples: 2, timeoutMs });
      const value = await page.evaluate(sel => {
        const c = document.querySelector(sel);
        if (!(c instanceof HTMLCanvasElement)) throw new Error('Canvas missing: ' + sel);
        const r = c.getBoundingClientRect();
        return { width: c.width, height: c.height, cssWidth: r.width, cssHeight: r.height,
          x: r.x, y: r.y, dpr: devicePixelRatio, overflow: document.documentElement.scrollWidth - innerWidth };
      }, selector);
      const ratio = value.dpr * renderScale;
      const ok = value.cssWidth > 0 && value.cssHeight > 0 && value.overflow <= 0 &&
        Math.abs(value.width - value.cssWidth * ratio) <= 1 &&
        Math.abs(value.height - value.cssHeight * ratio) <= 1;
      if (!ok) throw new Error('Canvas geometry mismatch: ' + JSON.stringify(value));
      const lighting = probe ? await bounded(() => page.evaluate(probe), timeoutMs) : null;
      if (probe && lighting !== true && lighting?.ok !== true) throw new Error('Lighting/transform probe failed: ' + JSON.stringify(lighting));
      results.push({ viewport, geometry: value, lighting, lightingVerified: !!probe });
    }
    return results;
  } finally { if (original) await page.setViewport(original); }
}

export async function withBrowser({ puppeteer, executablePath, launchOptions = {}, viewport = { width: 1280, height: 800 } }, run) {
  const browser = await puppeteer.launch({ ...launchOptions, ...(executablePath ? { executablePath } : {}) });
  const errors = [];
  let page;
  try {
    page = await browser.newPage();
    await page.setViewport(viewport);
    page.on('pageerror', error => errors.push({ type: 'pageerror', message: error.message }));
    page.on('console', message => { if (message.type() === 'error') errors.push({ type: 'console', message: message.text() }); });
    page.on('requestfailed', request => errors.push({ type: 'requestfailed', url: request.url(), message: request.failure()?.errorText }));
    const result = await run({ browser, page, errors });
    return { result, errors, metadata: await bounded(() => browserMetadata(browser, page)) };
  } finally {
    try { await bounded(() => browser.close()); }
    catch { browser.process?.()?.kill(); }
  }
}

export async function saveReport(file, report) {
  await fs.writeFile(file, JSON.stringify({ recordedAt: new Date().toISOString(), ...report }, null, 2) + '\n');
}
