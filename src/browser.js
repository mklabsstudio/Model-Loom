// The side-panel browser: one WebContentsView laid over the panel's placeholder in the window, used
// by the person (address bar) and by the agent (the browser_* tools of an in-process MCP server).
import { WebContentsView } from 'electron';
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';

const MAX_TEXT = 20000;
const MAX_ELEMENTS = 150;
const UNLOAD_AFTER_MS = 5 * 60_000;    // a page nobody sees or uses is unloaded: one alone holds 100-800 MB
const RESTORE_WAIT_MS = 15_000;

export class PanelBrowser {
  #view = null;
  #window = null;
  #notify;
  #shown = false;
  #idleTimer = null;
  #saved = null;                         // an unloaded page: its history, with form values and scroll place
  #restoring = null;
  #bounds = null;

  // notify(event): tells the window about navigation and asks it to open the panel.
  constructor(window, notify) {
    this.#window = window;
    this.#notify = notify;
  }

  #ensure() {
    if (this.#view) return this.#view;
    this.#view = new WebContentsView({ webPreferences: { partition: 'persist:agent-desk-browser', sandbox: true } });
    const contents = this.#view.webContents;
    const report = () => this.#notify({
      type: 'state', url: contents.getURL(), title: contents.getTitle(), loading: contents.isLoading(),
      canGoBack: contents.navigationHistory.canGoBack(), canGoForward: contents.navigationHistory.canGoForward(),
    });
    for (const name of ['did-navigate', 'did-navigate-in-page', 'page-title-updated', 'did-start-loading', 'did-stop-loading']) contents.on(name, report);
    // Pop-ups open in the same view instead of new windows.
    contents.setWindowOpenHandler(({ url }) => {
      contents.loadURL(url);
      return { action: 'deny' };
    });
    this.#view.setVisible(false);
    this.#window.contentView.addChildView(this.#view);
    if (this.#bounds) this.#view.setBounds(this.#bounds);
    if (this.#saved) {
      const saved = this.#saved;
      this.#saved = null;
      const restoring = contents.navigationHistory.restore(saved).catch(() => {}).finally(() => {
        if (this.#restoring === restoring) this.#restoring = null;
      });
      this.#restoring = restoring;
    }
    this.#touch();
    return this.#view;
  }

  // Counts the idle time from now: hidden and unused for that long, the page is unloaded.
  #touch() {
    clearTimeout(this.#idleTimer);
    this.#idleTimer = null;
    if (this.#view && !this.#shown) this.#idleTimer = setTimeout(() => this.#unload(), UNLOAD_AFTER_MS);
  }

  #unload() {
    this.#idleTimer = null;
    const view = this.#view;
    if (!view || this.#shown || this.#window.isDestroyed()) return;
    const contents = view.webContents;
    if (contents && !contents.isDestroyed()) {
      // Still loading, playing sound or being debugged: in use though not seen.
      if (contents.isLoading() || contents.isCurrentlyAudible() || contents.isDevToolsOpened()) return this.#touch();
      const entries = contents.navigationHistory.getAllEntries();
      if (entries.length) this.#saved = { entries, index: contents.navigationHistory.getActiveIndex() };
    }
    this.#view = null;
    this.#restoring = null;
    this.#window.contentView.removeChildView(view);
    if (contents && !contents.isDestroyed()) contents.close();
  }

  // The window reports where the panel's page area is, or null when the panel is closed.
  setBounds(rect) {
    const wasShown = this.#shown;
    this.#shown = !!rect;
    if (!rect) {
      this.#view?.setVisible(false);
      if (wasShown) this.#touch();
      return;
    }
    this.#bounds = { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) };
    const view = this.#ensure();
    view.setBounds(this.#bounds);
    view.setVisible(true);
    this.#touch();
  }

  async navigate(input) {
    const contents = this.#ensure().webContents;
    let url = String(input).trim();
    if (!/^[a-z][a-z0-9+.-]*:/i.test(url)) url = /^[^\s]+\.[^\s]+$|^localhost/.test(url) ? `http://${url}` : `https://duckduckgo.com/?q=${encodeURIComponent(url)}`;
    await contents.loadURL(url).catch(() => {});
    return { url: contents.getURL(), title: contents.getTitle() };
  }

  back() { this.#ensure().webContents.navigationHistory.goBack(); }
  forward() { this.#ensure().webContents.navigationHistory.goForward(); }
  reload() { this.#ensure().webContents.reload(); }

  // ---------------------------------------------------------------- agent side

  // The page is unloaded only when unused, so each use counts; one unloaded before is loaded again first.
  async #forAgent({ restore = true } = {}) {
    if (!this.#shown) {
      this.#notify({ type: 'open' });
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    const contents = this.#ensure().webContents;
    this.#touch();
    if (restore && this.#restoring) {
      let timer;
      await Promise.race([this.#restoring, new Promise((resolve) => { timer = setTimeout(resolve, RESTORE_WAIT_MS); })]);
      clearTimeout(timer);
    }
    return contents;
  }

  // Page text plus numbered interactive elements; the numbers are stored on the elements so a later
  // click or type can find them again.
  async read() {
    const contents = await this.#forAgent();
    return contents.executeJavaScript(`(() => {
      const visible = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
      const items = [];
      document.querySelectorAll('[data-agent-index]').forEach((el) => el.removeAttribute('data-agent-index'));
      for (const el of document.querySelectorAll('a[href], button, input, textarea, select, [role=button], [role=link], [contenteditable=true]')) {
        if (!visible(el) || items.length >= ${MAX_ELEMENTS}) continue;
        el.setAttribute('data-agent-index', items.length);
        const label = (el.getAttribute('aria-label') || el.innerText || el.value || el.placeholder || el.title || el.name || '').trim().replace(/\\s+/g, ' ').slice(0, 80);
        const kind = el.tagName.toLowerCase() + (el.type ? ':' + el.type : '');
        items.push('[' + items.length + '] ' + kind + ' ' + JSON.stringify(label) + (el.href ? ' -> ' + el.href : ''));
      }
      return 'URL: ' + location.href + '\\nTitle: ' + document.title + '\\n\\n' + (document.body?.innerText || '').slice(0, ${MAX_TEXT}) + '\\n\\nInteractive elements:\\n' + items.join('\\n');
    })()`);
  }

  async click(index) {
    const contents = await this.#forAgent();
    return contents.executeJavaScript(`(() => {
      const el = document.querySelector('[data-agent-index="${Number(index)}"]');
      if (!el) return 'No element [${Number(index)}]: call browser_read again.';
      el.scrollIntoView({ block: 'center' });
      el.click();
      return 'Clicked [${Number(index)}].';
    })()`);
  }

  async type(index, text, submit) {
    const contents = await this.#forAgent();
    return contents.executeJavaScript(`(() => {
      const el = document.querySelector('[data-agent-index="${Number(index)}"]');
      if (!el) return 'No element [${Number(index)}]: call browser_read again.';
      el.focus();
      const value = ${JSON.stringify(String(text))};
      if (el.isContentEditable) el.textContent = value;
      else Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')?.set?.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      if (${!!submit}) { if (el.form) el.form.requestSubmit ? el.form.requestSubmit() : el.form.submit(); else el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); }
      return 'Typed into [${Number(index)}]' + (${!!submit} ? ' and submitted.' : '.');
    })()`);
  }

  // A hidden view is never painted, so Chromium captures an empty image, and a view shown a moment ago
  // fails with a Viz error until its first frame. When the panel is closed (or on another tab), the view
  // is shown underneath the window's own page for the capture: painted, but not seen. An image that is
  // still empty is an error, never an empty PNG the model would try to work around.
  async screenshot() {
    const contents = await this.#forAgent();
    const view = this.#ensure();
    const hidden = !this.#shown;
    if (hidden) {
      const { width, height } = view.getBounds();
      if (width < 200 || height < 200) view.setBounds({ x: 0, y: 0, width: 1280, height: 800 });
      this.#window.contentView.addChildView(view, 0);
      view.setVisible(true);
    }
    let image = null;
    try {
      for (let attempt = 0; attempt < 6 && (!image || image.isEmpty()); attempt++) {
        if (attempt) await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
        image = await contents.capturePage().catch(() => null);
      }
    } finally {
      if (hidden && !this.#shown) {
        view.setVisible(false);
        this.#window.contentView.addChildView(view);   // back on top, for when the panel opens
      }
    }
    if (!image || image.isEmpty()) {
      throw new Error('the page could not be captured (is the Model Loom window minimised?). Take the screenshot with headless Chrome instead: '
        + '"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless=new --hide-scrollbars --window-size=1280,720 '
        + `--virtual-time-budget=3000 --screenshot=/tmp/shot.png "${contents.getURL()}", then Read /tmp/shot.png.`);
    }
    if (image.getSize().width > 1280) image = image.resize({ width: 1280 });
    return image.toPNG().toString('base64');
  }

  // In-process MCP server with the browser tools; each session gets the same browser.
  mcpServer() {
    const text = (value) => ({ content: [{ type: 'text', text: String(value) }] });
    const safely = (work) => async (args) => {
      try {
        return await work(args);
      } catch (error) {
        return { content: [{ type: 'text', text: `Browser error: ${error.message}` }], isError: true };
      }
    };
    return createSdkMcpServer({
      name: 'browser',
      alwaysLoad: true,
      version: '1.0.0',
      instructions: 'A browser in the Model Loom side panel that the user sees. Typical loop: browser_navigate, browser_read (text and numbered elements), browser_click / browser_type with those numbers, browser_read again. Use browser_screenshot to check layout or visual results.',
      tools: [
        tool('browser_navigate', 'Open a URL (or a search for plain words) in the side-panel browser.', { url: z.string() },
          safely(async ({ url }) => { await this.#forAgent({ restore: false }); const page = await this.navigate(url); return text(`Opened ${page.url} — ${page.title}`); })),
        tool('browser_read', 'Read the current page: URL, title, visible text and numbered interactive elements.', {},
          safely(async () => text(await this.read()))),
        tool('browser_click', 'Click an element by its number from the last browser_read.', { index: z.number().int() },
          safely(async ({ index }) => text(await this.click(index)))),
        tool('browser_type', 'Type text into an input by its number from the last browser_read; submit=true presses Enter / submits its form.',
          { index: z.number().int(), text: z.string(), submit: z.boolean().optional() },
          safely(async ({ index, text: value, submit }) => text(await this.type(index, value, submit)))),
        tool('browser_screenshot', 'Take a screenshot of the visible part of the page.', {},
          safely(async () => ({ content: [{ type: 'image', data: await this.screenshot(), mimeType: 'image/png' }] }))),
      ],
    });
  }
}
