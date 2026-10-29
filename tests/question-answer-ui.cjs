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
    const result = await win.webContents.executeJavaScript(`
      const el = (tag, name, html) => { const n = document.createElement(tag); n.className = name || ''; if (html !== undefined) n.innerHTML = html; return n; };
      const escapeHtml = text => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
      const IMAGE_FILE = /\\.(png|jpg)$/i, MEDIA_FILE = /\\.(mp4|mp3)$/i, AUDIO_FILE = /\\.mp3$/i;
      const assistantGroup = session => session.view;
      const renderMarkdown = text => text;
      const showProjectImages = () => {}, markUnseen = () => {}, scrollToEnd = () => {};
      const statuses = [], calls = [];
      const setStatus = (session, status) => statuses.push(status);
      window.desk = { answerQuestion: (...args) => calls.push(args) };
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
      ({ ok: true, enterOther: true, gptJson: true, historyReplay: true, claudeQuotedAnswer: true, emptyAndDenied: true });
    `);
    console.log(JSON.stringify(result));
    win.destroy();
    app.exit(0);
  } catch (error) { console.error(error); app.exit(1); }
});
