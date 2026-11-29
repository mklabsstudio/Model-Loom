// Exercise the real question renderer and Enter handler in an isolated Electron window.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'loom-question-ui-')));
app.whenReady().then(async () => {
  try {
    const root = path.join(__dirname, '..');
    const source = fs.readFileSync(path.join(root, 'src/renderer/app.js'), 'utf8');
    const questions = source.slice(source.indexOf('  function parseQuestions('), source.indexOf('  // ---------------------------------------------------------------- Next step'));
    const css = fs.readFileSync(path.join(root, 'src/renderer/style.css'), 'utf8');
    const win = new BrowserWindow({ show: false, webPreferences: { contextIsolation: true, sandbox: true } });
    await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent('<style>' + css + '</style><div id="messages"></div>'));
    const result = await win.webContents.executeJavaScript(`(async () => {
      const el = (tag, name, html) => { const n = document.createElement(tag); n.className = name || ''; if (html !== undefined) n.innerHTML = html; return n; };
      const escapeHtml = text => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
      const IMAGE_FILE = /\\.(png|jpg)$/i, MEDIA_FILE = /\\.(mp4|mp3)$/i, AUDIO_FILE = /\\.mp3$/i;
      const assistantGroup = session => session.view;
      const renderMarkdown = text => text;
      const showProjectImages = () => {}, markUnseen = () => {}, scrollToEnd = () => {}, regroupAround = () => {};
      const statuses = [], calls = [];
      const setStatus = (session, status) => statuses.push(status);
      const saved = [];
      let clipboardPaths = [];
      window.desk = {
        answerQuestion: (...args) => calls.push(args),
        clipboardFiles: async () => clipboardPaths.map((p) => ({ kind: 'file', name: p.split('/').pop(), path: p })),
        saveQuestionAttachment: async (item) => { saved.push(item); return '/data/question-attachments/1-shot.png'; },
      };
      const attachmentChip = (item, onRemove) => {
        const chip = el('div', 'attachment ' + item.kind, '<span class="attachment-name">' + escapeHtml(item.name) + '</span>');
        if (onRemove) { const x = el('button', 'attachment-remove', 'x'); x.onclick = onRemove; chip.append(x); }
        return chip;
      };
      const state = { activeId: 'test' };
      const active = () => session;
      const paste = (target, dt) => { const e = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }); target.dispatchEvent(e); return e; };
      const until = async (fn) => { for (let i = 0; i < 100 && !fn(); i++) await new Promise((r) => setTimeout(r, 10)); return fn(); };
      const session = { id: 'test', cwd: '/project', questions: new Map(), view: document.getElementById('messages') };
      const check = (ok, message) => { if (!ok) throw new Error(message); };
      ${questions}
      const question = 'Якого "зайця" обираєш?';
      const prompt = 'Зроби тільки реалістичні варіанти рудого зайця в лісі взимку';
      const raw = [{ question, options: [{ label: 'Variant 1', description: 'First' }, { label: 'Variant 2', description: 'Second' }] }];
      askQuestion(session, { requestId: 'other', questions: raw });
      const card = session.questions.get('other');
      card.querySelector('.q-option.other').click();
      const input = card.querySelector('.q-other');
      input.value = prompt;
      input.dispatchEvent(new Event('input'));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      check(calls.length === 1 && calls[0][2][question] === prompt, 'Enter did not submit Other verbatim');
      check(statuses.at(-1) === 'running', 'Enter did not resume running state');
      finishQuestion(card, JSON.stringify(calls[0][2]), false);
      check(card.querySelector('.q-status').textContent === 'Answered', 'GPT JSON displayed No answer');
      check(input.value === prompt && !input.hidden, 'Other answer was lost');
      check(card.querySelector('.q-option.other').getAttribute('aria-pressed') === 'true', 'Other selection was lost');
      askQuestion(session, { requestId: 'replay', questions: raw });
      const replay = session.questions.get('replay');
      finishQuestion(replay, JSON.stringify({ [question]: prompt }), false);
      check(replay.querySelector('.q-other').value === prompt, 'JSON history replay lost Other');
      const legacy = JSON.stringify(question) + '=' + JSON.stringify('Variant 2');
      finishQuestion(replay, 'User has answered: ' + legacy, false);
      check(replay.querySelectorAll('.q-option')[1].getAttribute('aria-pressed') === 'true', 'Claude escaped answer regressed');
      finishQuestion(replay, '{}', false);
      check(replay.querySelector('.q-status').textContent === 'No answer', 'Empty answer incorrectly accepted');
      finishQuestion(replay, 'Denied', true);
      check(replay.querySelector('.q-status').textContent === 'Not answered', 'Denied answer incorrectly accepted');
      const warning = 'Роздуми AI перевищили 64 000 символів за одну відповідь. Продовжити коротшими кроками?';
      const proceed = 'Продовжити коротшими кроками';
      askQuestion(session, { requestId: 'context-safety', questions: [{ question: warning, options: [
        { label: proceed }, { label: 'Завершити поточний хід' },
      ] }] });
      const safety = session.questions.get('context-safety');
      check(statuses.at(-1) === 'waiting', 'Safety Ask did not pause the session');
      const callsBefore = calls.length;
      safety.querySelector('.q-option').click();
      check(calls.length === callsBefore, 'Selecting an option resumed before Send answer');
      safety.querySelector('.q-send').click();
      check(calls.at(-1)[2][warning] === proceed, 'Safety confirmation was not sent');
      check(statuses.at(-1) === 'running', 'Safety confirmation did not resume');

      // ⌘V of a screenshot: saved to a file, shown as a chip, its path sent with the answer; text paste stays text.
      const shotQ = 'Що не так на екрані?';
      askQuestion(session, { requestId: 'paste', questions: [{ question: shotQ, options: [{ label: 'Кнопка' }, { label: 'Текст' }] }] });
      const pc = session.questions.get('paste');
      check(pc.querySelector('.q-paste-hint'), 'No paste hint on a live card');
      check(pc.querySelector('.q-send').disabled, 'Send enabled with nothing chosen');
      const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0));
      const shotDt = new DataTransfer();
      shotDt.items.add(new File([png], 'image.png', { type: 'image/png' }));
      const ev = paste(pc.querySelector('.q-option'), shotDt);
      check(ev.defaultPrevented, 'Image paste was not taken by the card');
      check(await until(() => pc.files[0].length === 1), 'Pasted screenshot was not attached');
      check(saved[0].mediaType === 'image/png' && saved[0].data.length > 20, 'Screenshot data not saved');
      check(pc.querySelector('.q-files .attachment-name').textContent === '1-shot.png', 'Chip not shown');
      check(!pc.querySelector('.q-send').disabled, 'Attachment alone did not enable Send');
      const textDt = new DataTransfer(); textDt.setData('text/plain', 'hello');
      check(!paste(pc.querySelector('.q-option'), textDt).defaultPrevented, 'Text paste was swallowed');
      // Finder files via the document (focus outside the card)
      clipboardPaths = ['/Users/x/report.pdf'];
      const fileDt = new DataTransfer(); fileDt.items.add(new File(['x'], 'report.pdf', { type: 'application/pdf' }));
      paste(document.body, fileDt);
      check(await until(() => pc.files[0].length === 2), 'Finder file paste via document not attached');
      pc.querySelectorAll('.q-option')[1].click();
      pc.querySelector('.q-send').click();
      const sent = calls.at(-1)[2][shotQ];
      check(sent === 'Текст — Attached files: /data/question-attachments/1-shot.png, /Users/x/report.pdf', 'Wrong answer text: ' + sent);
      check(!pc.querySelector('.q-paste-hint'), 'Hint stayed after answering');
      askQuestion(session, { requestId: 'paste-replay', questions: [{ question: shotQ, options: [{ label: 'Кнопка' }, { label: 'Текст' }] }] });
      const pr = session.questions.get('paste-replay');
      finishQuestion(pr, JSON.stringify({ [shotQ]: sent }), false);
      check(pr.querySelectorAll('.q-option')[1].getAttribute('aria-pressed') === 'true', 'Replay lost the option');
      check(pr.querySelector('.q-other').hidden, 'Replay showed the paths as Other');
      check(pr.querySelectorAll('.q-files .attachment').length === 2 && !pr.querySelector('.q-files .attachment-remove'), 'Replay chips wrong');
      return { ok: true, pasteScreenshot: true, pasteFinderFile: true, pasteReplay: true, enterOther: true, gptJson: true, historyReplay: true, claudeQuotedAnswer: true, emptyAndDenied: true, contextSafetyAsk: true };
    })()`);
    console.log(JSON.stringify(result));
    win.destroy();
    app.exit(0);
  } catch (error) { console.error(error); app.exit(1); }
});
