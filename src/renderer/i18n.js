// Interface language (Settings → General). The interface is written in English; for another language this
// swaps the text of known strings in place (markup, menus, status lines, titles and placeholders) and keeps
// doing it for what the window adds later. A chat's messages, code, chat and folder names and whatever the
// user types are never touched. Switching back to English puts the original strings back in place.
(() => {
  document.documentElement.dataset.platform = window.desk.platform || 'darwin';
  // The theme too, before app.js asks for the settings, so the window does not flash the default colors.
  try {
    const theme = localStorage.getItem('theme');
    if (theme) document.documentElement.dataset.theme = theme;
    // The text sizes of Settings → Appearance, the same way: { css variable: px }.
    for (const [name, px] of Object.entries(JSON.parse(localStorage.getItem('textSizes') || '{}'))) {
      document.documentElement.style.setProperty(name, `${px}px`);
      document.documentElement.setAttribute(`data${name.slice(1)}`, '');
    }
  } catch { /* the settings apply it a moment later */ }

  // Each language is a file in locales/ (loaded before this one): its strings by their English text, its
  // replacements for PATTERNS below by name, and its html blocks. English is the interface itself.
  const LOCALES = window.I18N_LOCALES || {};

  // Text with something variable in it. The order matters: the first that matches wins.
  // The system's bin a deleted chat goes to, by the names app.js gives it (TRASH there); a locale's patterns get it
  // as a group and name it in their language.
  const TRASH_NAME = '(the macOS Trash|the Windows Recycle Bin|the system Trash)';
  const PATTERNS = {
    thought: /^Thought · (\d+) words?$/,
    replyTo: /^Reply to (.+)$/,
    newSessionIn: /^New session in (.+)$/,
    saved: /^Saved (.+)$/,
    movedKeys: /^Moved from Agent Desk\. Enter the API keys of (.+) again in Settings → AI\.$/,
    movedOk: /^Moved from Agent Desk: your AIs, keys, rules and chats are here\.$/,
    chatsCount: /^(\d+) chats?, (.+)$/,
    cacheCleared: /^Cache cleared: (.+) freed$/,
    deleteAllChats: new RegExp(`^Delete all Model Loom chats \\((.+)\\)\\? They go to ${TRASH_NAME} in one folder, "Model Loom chats" with the date; chats from Claude Code stay\\.$`),
    deleteSomeChats: new RegExp(`^Delete (\\d+) chats?\\?\n\nThey go to ${TRASH_NAME} in one folder, "Model Loom chats" with the date, so they can be put back\\.$`),
    chatsPicked: /^(\d+) of (\d+), (.+)$/,
    chatsTrashed: new RegExp(`^(\\d+) chats? moved to ${TRASH_NAME}$`),
    trashHint: new RegExp(`^Deleted chats go to ${TRASH_NAME} in one folder, "Model Loom chats" with the date, so they can be put back\\. Chats from Claude Code are not deleted\\.$`),
    mediaModel: /^A (speech \(text to speech\)|speech recognition|video|image|media) model: give it that role in a Multi AI team, together with a text model as the Planner\. Saved\.$/,
    embedding: /^(\S+) is an embedding model: it turns text into vectors and cannot chat\. Pick a chat model in Settings → AI\.( For example: (.+)\.)?$/,
    noChatModel: /^(\S+) has no chat model (\S+)\. Check the name in Settings → AI \(as the server lists it\)\.( For example: (.+)\.)?$/,
    noTools: /^(\S+) does not support tool calls, which an agent needs to read files and run commands; pick a model that lists "tools"\.$/,
    waiting: /^(.+): waiting (\d+)s: the limit is (\d+) requests a minute$/,
    editX: /^Edit (.+)$/,
    budget: /^This chat reached its token budget: ([\d,]+) of ([\d,]+) tokens \(Settings → AI → Limits\)\. Raise or remove the budget to continue, or start a new chat\.$/,
    tokensField: /^(.+): a number of tokens, e\.g\. 8000 or 8k\.$/,
    wholeNumber: /^(.+): a whole number, e\.g\. 20\.$/,
    nowUses: /^This chat now uses (.+)$/,
    autoRunIn: /^Runs automatically in (\d+) s…$/,
    autoRunPaused: /^Auto-run paused after (\d+) steps in a row; run it yourself to go on\.$/,
    rate429: /^(.+?) is limiting requests \(HTTP 429: too many requests\)\. Retry (\d+) of (\d+) in (\d+)s\.( Free models on OpenRouter allow about 20 requests a minute and 50 a day \(1000 with \$10 of credits\)\.)? Another AI for this chat: the AI menu below\.$/,
    cantReachRetry: /^Can't reach (.+?) \((.+?)\)\. Retry (\d+) of (\d+) in (\d+)s — is that server running\? Another AI for this chat: the AI menu below\.$/,
    cantReach: /^Can't reach the model server: (.+)\. Check the address in Settings → AI\.$/,
    couldNotStart: /^Could not start the session: (.+)$/,
    couldNotChange: /^Could not change the AI: (.+)$/,
    forkFailed: /^Fork failed: (.+)$/,
    compressForPart: /^Compressing for (.+): part (\d+) of (\d+)$/,
    compressFor: /^Compressing for (.+)…$/,
    compressingRow: /^Compressing (\d+)\/(\d+)$/,
    modelLimit: /^Model's limit · (\S+)$/,
    weeklyModel: /^Weekly · (.+)$/,
    planUsage: /(?<=^(?:Claude · )?)Plan usage limits( · .+)?$/,
    accountAddedToast: /^Anthropic account added(?:: (\S+))?\. Add its models in Settings → AI\.$/,
    addedModels: /^Added: (.+)$/,
    couldNotSignOut: /^Could not sign out: (.+)$/,
    noContextWindow: /^(.+) does not say its context window; set it in Settings → AI → Limits, or use Custom context\.$/,
    noServerAddress: /^(.+) has no server address; pick one with its own server\.$/,
    emptySummary: /^The AI gave an empty summary for part (\d+) of (\d+)\.$/,
    compressedTokens: /^Compressed: (\S+) → (\S+) tokens$/,
    couldNotCompress: /^Could not compress: (.+)$/,
    checkingFinished: /^(.+): checking whether the work is finished…$/,
    skill: /^Skill: (.+)$/,
    left: /^(\S+) left$/,
    tokensOf: /^([\d ]+) of ([\d ]+) tokens( · compacts at ([\d ]+))?$/,
    showMore: /^Show more \((\d+)\)$/,
    variables: /^(\d+) variables?$/,
    requestsCount: /^(\d+) requests?$/,
    requestsDetail: /^(\d+) requests? to this model in this chat(?:, (\d+) failed)?\.$/,
    turnLine: /^(?=\d)(?:(\d+)h ?)?(?:(\d+)m ?)?(?:(\d+)s)? ?· (\d+) steps?$/,
    stoppedAfter: /^Stopped · (?:(\d+)h ?)?(?:(\d+)m ?)?(?:(\d+)s)?$/,
    variablesInvalid: /^Variables: line (.+) is not KEY=VALUE\.$/,
    versus: /^vs (.+)$/,
    resetsIn: /^Resets in (\d+) hr (\d+) min$/,
    resetsInMin: /^Resets in (\d+) min$/,
    budgetPer: /^Budget · (daily|weekly|monthly)$/,
    keyLimitPer: /^Key limit · (daily|weekly|monthly)$/,
    spentInAll: /^(\$[\d.,]+) spent in all$/,
    noAnswerFrom: /^No answer from (.+)$/,
    limitsFrom: /^Limits from (.+)$/,
    limitsReceived: /^Limits received from (.+)$/,
    requestsPerDayLabel: /^(\d+) requests per day$/,
    planningMoved: /^Planner moved from (.+) to (.+)$/,
    resetsOn: /^Resets (.+)$/,
    perPeriod: /^(\S+) per (\d+) (hour|day|month)s?$/,
    usageReached: /^(.+) reached its usage limit: ([\d,]+) of ([\d,]+) tokens per (\d+) (hours|days|months) \(Settings → AI → Limits\)\. It resets (.+); until then pick another AI for this chat in the menu below\.$/,
    editedFiles: /^Edited (\d+) files$/,
    seeAllN: /^See all (\d+)$/,
    connectedCount: /^(\d+) connected$/,
    // confirm() dialogs (window.i18n.t in app.js): the window cannot reach their text otherwise.
    deleteChat: new RegExp(`^Delete "([\\s\\S]+)"\\?\\n\\nThe chat file is moved to ${TRASH_NAME}\\. To restore it, .+\\.$`),
    deleteX: /^Delete (.+)\?$/,
    compressOffer: /^This chat has about (\S+) tokens, and (.+) sees (\S+)\. Compress it into a new chat for that AI\?\n\nThe AI summarizes the chat part by part; this chat stays as it is\. Cancel switches this chat as it is\.$/,
    presetExists: /^A preset named (.+) already exists\.$/,
    trashSkill: /^Move the skill "(.+)" to the Trash\?$/,
    trashRule: /^Move the rule "(.+)" to the Trash\?$/,
    movedTrash: /^(.+) moved to the Trash\.$/,
    refusedKey: /^(.+) refused the API key \(HTTP (\d+)(?:: (.+))?\)\. Check the key of this AI in Settings → AI\.$/,
    exists: /^A (skill|rule) named (.+) already exists\.$/,
    savedX: /^(.+) saved\.$/,
  };

  // Text the user or the model wrote: chat messages, code, inputs, chat and folder names, file names. The
  // Licenses tab stays in English in every language: license terms are read as written.
  // A chat's own title is left alone unless it is exactly an interface string ("New session").
  const CONTENT = '.text, .bubble-text, pre, code, .tool-arg, .tool-input, .tool-result, .viewer-text, '
    + '.server-label, .attachment-name, .skill-editor, figcaption, .md-image-missing, .tasks-list, .licenses-panel, .compact-summary-text, .notes-text';
  // Text nodes inside a field are its value (what the user typed); its placeholder and title are translated.
  const SKIP = `${CONTENT}, textarea, input`;
  const ATTRS = ['title', 'placeholder', 'aria-label'];
  let language = 'en';
  let observer = null;

  function translate(text) {
    const trimmed = text.trim();
    if (!trimmed) return null;
    const locale = LOCALES[language];
    if (!locale) return null;
    let out = locale.strings[trimmed];
    if (out === undefined) {
      const name = Object.keys(PATTERNS).find((key) => locale.patterns[key] && PATTERNS[key].test(trimmed));
      if (!name) return null;
      out = trimmed.replace(PATTERNS[name], locale.patterns[name]);
    }
    return text.replace(trimmed, out);
  }

  const skipped = (node) => {
    const element = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
    return !element || !!element.closest(SKIP);
  };

  // What was changed, with the English it replaced, so switching back restores it in place: the window
  // cannot reload (main.js stops every navigation) and a reload would drop the open chats' views anyway.
  // "written" is the translation put there, to tell our own change from the app writing new text.
  const texts = new Map();        // text node → { original, written }
  const attrs = new Map();        // element → Map(attribute → { original, written })
  const blocks = new Map();       // [data-i18n-html] element → its English markup

  function translateText(node) {
    if (skipped(node)) return;
    const seen = texts.get(node);
    if (seen && node.data === seen.written) return;
    const out = translate(node.data);
    if (out === null || out === node.data) {
      texts.delete(node);
      return;
    }
    texts.set(node, { original: node.data, written: out });
    node.data = out;
    if (texts.size > 5000) for (const old of texts.keys()) if (!old.isConnected) texts.delete(old);
  }

  function translateAttrs(element) {
    for (const attr of ATTRS) {
      const value = element.getAttribute(attr);
      if (!value) continue;
      const kept = attrs.get(element)?.get(attr);
      if (kept && value === kept.written) continue;
      // A title with a second line ("Saved …\nClick to view") is translated line by line.
      const out = value.split('\n').map((line) => translate(line) ?? line).join('\n');
      if (out === value) continue;
      if (!attrs.has(element)) {
        if (attrs.size > 2000) for (const old of attrs.keys()) if (!old.isConnected) attrs.delete(old);
        attrs.set(element, new Map());
      }
      attrs.get(element).set(attr, { original: value, written: out });
      element.setAttribute(attr, out);
    }
  }

  function translateNode(node) {
    if (node.nodeType === Node.TEXT_NODE) return translateText(node);
    if (node.nodeType !== Node.ELEMENT_NODE || node.closest(CONTENT)) return;
    translateAttrs(node);
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
    for (let next = walker.nextNode(); next; next = walker.nextNode()) {
      if (next.nodeType === Node.TEXT_NODE) translateText(next);
      else if (!next.closest(CONTENT)) translateAttrs(next);
    }
  }

  function restore() {
    observer?.disconnect();
    observer = null;
    for (const [element, html] of blocks) element.innerHTML = html;
    for (const [node, { original, written }] of texts) if (node.isConnected && node.data === written) node.data = original;
    for (const [element, kept] of attrs) {
      if (!element.isConnected) continue;
      for (const [attr, { original, written }] of kept) if (element.getAttribute(attr) === written) element.setAttribute(attr, original);
    }
    blocks.clear();
    texts.clear();
    attrs.clear();
  }

  function setLanguage(next) {
    const wanted = LOCALES[next] ? next : 'en';
    try { localStorage.setItem('language', wanted); } catch { /* the settings say it again next start */ }
    document.documentElement.lang = wanted;
    if (wanted === language) return;
    language = wanted;
    restore();
    if (wanted === 'en') return;
    for (const element of document.querySelectorAll('[data-i18n-html]')) {
      const html = LOCALES[wanted].html?.[element.dataset.i18nHtml];
      if (!html) continue;
      blocks.set(element, element.innerHTML);
      element.innerHTML = html;
    }
    translateNode(document.body);
    observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        if (mutation.type === 'childList') for (const node of mutation.addedNodes) translateNode(node);
        else translateNode(mutation.target);
      }
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ATTRS });
  }

  // A string for code that builds text without markup (e.g. a toast): the translation or the string itself.
  const t = (text) => (language === 'en' ? text : translate(text) ?? text);

  window.i18n = { setLanguage, t, get language() { return language; }, PATTERNS, LOCALES };
})();
