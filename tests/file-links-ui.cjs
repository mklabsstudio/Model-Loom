// Real app entry point, isolated profile; no user sessions or clipboard are touched.
const { app } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-file-links-ui-'));
const project = path.join(profile, 'project');
const outside = path.join(profile, 'Other Folder');
fs.mkdirSync(project); fs.mkdirSync(outside);
fs.mkdirSync(path.join(outside, 'Model Loom.app'));
fs.writeFileSync(path.join(outside, 'a b_file.txt'), 'First file contents');
fs.writeFileSync(path.join(outside, 'second.txt'), 'Second file contents');
app.setPath('userData', profile);
app.setName('Model Loom File Links Test');
const loaded = new Promise(resolve => app.once('browser-window-created', (_event, win) => {
  win.hide(); win.webContents.once('did-finish-load', () => resolve(win));
}));
async function exercise({project, outside}) {
  const check = (value, message) => { if (!value) throw Error(message); };
  const until = async (condition, stage) => { for (let i=0;i<100;i++) { if(condition()) return; await new Promise(r=>setTimeout(r,20)); } throw Error('Timed out: ' + stage + ' panel=' + document.getElementById('panel').hidden + ' path=' + document.getElementById('files-path').textContent + ' list=' + document.getElementById('files-list').outerHTML + ' preview=' + document.getElementById('files-preview').textContent); };
  await window.desk.getSettings();
  await new Promise(resolve => {
    document.addEventListener('desk:session', resolve, { once: true });
    setTimeout(resolve, 1000);
  });
  const chat = window.agentDesk;
  chat.draft().folder = project;
  const message = document.createElement('div');
  message.className = 'bubble-text';
  message.innerHTML = renderMarkdown('[File](' + outside.replaceAll(' ', '%20') + '/a%20b_file.txt:12)\n\n[App](<' + outside + '/Model Loom.app>)');
  document.getElementById('messages').append(message);
  const link = message.querySelector('a.md-file-link');
  check(link, 'Local path did not become a hyperlink');
  link.click();
  await until(()=>document.querySelector('#files-list li.selected')?.dataset.path==='a b_file.txt' && document.querySelector('#files-preview pre')?.textContent==='First file contents', 'first file');
  check(!document.getElementById('panel').hidden, 'File panel did not open');
  check(chat.draft().folder===project, 'External file changed the chat project');
  document.getElementById('messages').append(message);
  link.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:150,clientY:180}));
  await until(()=>!document.getElementById('menu').hidden, 'context menu');
  const labels=[...document.querySelectorAll('#menu .menu-item')].map(n=>n.textContent.trim());
  for(const label of ['Open file','Save as…','Copy path','Copy file contents','Reveal in Finder']) check(labels.some(text=>text.includes(label)), 'Missing menu action '+label);
  const apps=await window.desk.openApps();
  if(apps.includes('vscode')) check(labels.some(text=>text.includes('Open in VS Code')), 'Installed VS Code was not offered');
  for (const language of Object.keys(window.i18n.LOCALES)) {
    window.i18n.setLanguage(language);
    await new Promise(resolve => setTimeout(resolve, 0));
    const menuText = document.getElementById('menu').textContent;
    for (const label of ['Open file', 'Save as…', 'Copy path', 'Copy file contents', 'Reveal in Finder']) {
      const translated = window.i18n.t(label);
      check(translated !== label && menuText.includes(translated), language + ': untranslated menu action ' + label);
    }
    if(apps.includes('vscode')) check(menuText.includes(window.i18n.t('Open in VS Code')), language + ': VS Code action was not translated');
  }
  window.i18n.setLanguage('en');
  document.getElementById('menu').hidden=true;
  await chat.openInFiles(outside+'/Model Loom.app');
  check(document.querySelector('#files-list li.selected')?.dataset.path==='Model Loom.app','App bundle not selected');
  check(document.getElementById('files-preview').hidden,'Folder tried to load a text preview');
  await Promise.all([chat.openInFiles(outside+'/a b_file.txt'),chat.openInFiles(outside+'/second.txt')]);
  check(document.querySelector('#files-list li.selected')?.dataset.path==='second.txt','Old list overwrote selection');
  await until(()=>document.querySelector('#files-preview pre')?.textContent==='Second file contents', 'second file');
  const coded = document.createElement('div');
  coded.className = 'bubble-text';
  coded.innerHTML = renderMarkdown('Built: ' + String.fromCharCode(96) + outside + '/a b_file.txt' + String.fromCharCode(96));
  document.getElementById('messages').append(coded);
  const codeLink = coded.querySelector('a.md-file-link code');
  check(codeLink, 'Path written as code did not become a hyperlink');
  codeLink.click();
  await until(()=>document.querySelector('#files-list li.selected')?.dataset.path==='a b_file.txt' && document.querySelector('#files-preview pre')?.textContent==='First file contents', 'path written as code');
  return {ok:true, hyperlink:true, externalPath:true, selection:true, contextMenu:true, installedEditors:true, bundle:true, lastClickWins:true};
}
(async () => {
  try {
    const root = path.resolve(__dirname, '..');
    await import(pathToFileURL(path.join(root, 'src/main.js')).href);
    const win = await loaded;
    const errors = [];
    win.webContents.on('console-message', (_event, level, message) => { if (level === 3) errors.push(message); });
    const result = await win.webContents.executeJavaScript('(' + exercise.toString() + ')(' + JSON.stringify({project, outside}) + ')');
    assert.equal(result.ok, true);
    for (const width of [1280, 375]) {
      win.setMinimumSize(0, 0); win.setSize(width, 900);
      await new Promise(resolve => setTimeout(resolve, 150));
      fs.writeFileSync(path.join(profile, 'file-links-' + width + '.png'), (await win.webContents.capturePage()).toPNG());
    }
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ ...result, screenshots: profile, consoleErrors: errors.length }));
    app.quit();
  } catch(error) { console.error(error.stack); app.exit(1); }
})();
