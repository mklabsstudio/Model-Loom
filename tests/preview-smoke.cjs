const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const resultPath = process.argv[3] || path.join(require('node:os').tmpdir(), 'loom-preview-smoke-' + process.platform + '.json');
app.setPath('userData', path.join(path.dirname(resultPath), 'preview-smoke-profile-' + process.platform));
app.whenReady().then(async () => {
  try {
    const archive = process.argv[2];
    if (!archive) throw Error('Pass the packaged app.asar path');
    const source = fs.readFileSync(path.join(archive, 'src', 'renderer', 'app.js'), 'utf8');
    const panel = fs.readFileSync(path.join(archive, 'src', 'renderer', 'panel.js'), 'utf8');
    const css = fs.readFileSync(path.join(archive, 'src', 'renderer', 'style.css'), 'utf8');
    const menuCode = source.slice(source.indexOf('  let menuItems = [];'), source.indexOf('  // ---------------------------------------------------------------- history'));
    const viewerCode = source.slice(source.indexOf('  let viewerReturn = null;'), source.indexOf('  function renderAttachments('));
    const panelCode = panel.slice(panel.indexOf('  async function previewFile('), panel.indexOf('  // From Outputs:'));
    const html = '<!doctype html><style>' + css + '</style><main style="width:100%;height:100vh"><input id="input"><div id="messages"></div><div id="viewer" class="viewer" hidden><div class="viewer-card"><div class="viewer-head"><b id="viewer-name"></b><button id="viewer-open">Open</button><button id="viewer-reveal">Show in File Explorer</button><button id="viewer-close">Close</button></div><div id="viewer-body"></div></div></div><div id="files-preview"></div></main><div id="menu" class="menu" hidden></div><div id="submenu" class="menu" hidden></div>';
    const win = new BrowserWindow({ width: 1000, height: 800, show: false, webPreferences: { contextIsolation: true, sandbox: true } });
    await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
    const setup = [
      "const $ = id => document.getElementById(id);",
      "const el = (tag, className, html) => { const node = document.createElement(tag); if(className)node.className=className; if(html!==undefined)node.innerHTML=html; return node; };",
      "const escapeHtml = text => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;');",
      "const calls = []; const showToast = text => calls.push(['toast', text]);",
      "const addAttachments = items => { calls.push(['attach', items]); $('input').focus(); };",
      "const SHOW_IN_FILES = 'Show in File Explorer'; const MEDIA_FILE = /\\.(mp4|mp3)$/i;",
      "const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';",
      "const folder = () => 'C:/Demo Project'; const filesRoot = folder; const panel = { imageFiles: ['assets/first.png', 'assets/logo.png', 'assets/last.png'] };",
      "window.desk = { files: { open: async (...args) => calls.push(['open', ...args]), reveal: async (...args) => calls.push(['reveal', ...args]), preview: async () => ({ kind:'image', mediaType:'image/png', data:png }), media: async (root,name) => ({kind:name.endsWith('.mp3')?'audio':'video', url:'data:audio/wav;base64,'}) }, clipboard: { writeImage: async src => calls.push(['copy',src]) }, saveImage: async (...args) => { calls.push(['save',...args]); return {ok:true,path:'copy.png'}; } };",
      menuCode, viewerCode, panelCode,
    ].join('\n');
    await win.webContents.executeJavaScript(setup);
    const result = await win.webContents.executeJavaScript(`(async () => {
      const check = (value, message) => { if(!value)throw Error(message); };
      const rightClick = selector => { const node = document.querySelector(selector); check(node, 'Missing media '+selector); node.dispatchEvent(new MouseEvent('contextmenu', {bubbles:true,cancelable:true,clientX:980,clientY:750})); };
      const labels = () => [...$('menu').querySelectorAll('button')].map(node=>node.textContent);
      const click = label => { const row = [...$('menu').querySelectorAll('button')].find(node=>node.textContent===label); check(row, 'Missing action '+label); row.click(); };
      const image = {kind:'image', name:'logo.png', path:'C:/Demo Project/assets/logo.png', mediaType:'image/png', data:png};
      await showAttachment(image);
      rightClick('#viewer-body img');
      check(labels().join('|')==='Open|Add to chat|Copy image|Show in File Explorer|Save a copy…', 'Wrong image actions: '+labels());
      const box = $('menu').getBoundingClientRect();
      check(box.left>=0 && box.top>=0 && box.right<=innerWidth && box.bottom<=innerHeight, 'Menu outside viewport');
      check(document.elementFromPoint(box.left+20,box.top+20)?.closest('#menu'), 'Menu covered by preview');
      document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
      check($('menu').hidden && !$('viewer').hidden, 'Escape closed preview with menu');
      rightClick('#viewer-body img'); click('Copy image'); await Promise.resolve();
      check(calls.some(call=>call[0]==='copy'), 'Copy did not run');
      rightClick('#viewer-body img'); click('Show in File Explorer');
      check(calls.some(call=>call[0]==='reveal' && call[1]==='C:/Demo Project/assets/' && call[2]==='logo.png'), 'Wrong reveal target');
      rightClick('#viewer-body img'); click('Save a copy…'); await Promise.resolve();
      check(calls.some(call=>call[0]==='save' && call[2]===png), 'Save lost image');
      rightClick('#viewer-body img'); click('Add to chat');
      check($('viewer').hidden && calls.at(-1)[0]==='attach' && document.activeElement===$('input'), 'Attach did not return to composer');
      await showAttachment({...image,path:undefined}); rightClick('#viewer-body img');
      check(labels().join('|')==='Add to chat|Copy image|Save a copy…', 'Pasted image has file actions');
      closeViewer();
      await previewFile('assets/logo.png'); rightClick('#files-preview img'); click('Show in File Explorer');
      check(calls.at(-1)[1]==='C:/Demo Project/assets/', 'Panel lost path');
      for(const name of ['clip.mp4','voice.mp3']) {
        await showAttachment({kind:'file',name,path:'C:/Demo Project/'+name});
        rightClick('#viewer-body video, #viewer-body audio');
        check(labels().join('|')==='Open|Add to chat|Show in File Explorer', 'Wrong video/audio actions');
        document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
        check(!$('viewer').hidden && $('menu').hidden, 'Media Escape closed viewer');
        document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
        check($('viewer').hidden, 'Second Escape did not close viewer');
      }
      const chatImage = Object.assign(document.createElement('img'), {src:'data:image/png;base64,'+png});
      chatImage.dataset.path=image.path; $('messages').append(chatImage); rightClick('#messages img'); click('Open image');
      check(!$('viewer').hidden && $('viewer-body').querySelector('img'), 'Chat preview regressed');
      closeViewer();

      const key = (key, options = {}, target = document) => {
        const event = new KeyboardEvent('keydown', {key, bubbles:true, cancelable:true, ...options});
        target.dispatchEvent(event); return event;
      };
      const scope = el('div', 'session-view'); $('messages').append(scope);
      const items = ['first.png','middle.png','last.png'].map(name => ({...image, name, path:'C:/Demo Project/assets/'+name}));
      const thumbs = items.map(item => {
        const img = Object.assign(el('img'), {src:'data:image/png;base64,'+png, alt:item.name});
        img.dataset.path=item.path; scope.append(img); return img;
      });
      const duplicate = thumbs[0].cloneNode(); scope.append(duplicate);
      const gallery = imageGallery(thumbs[1], items[1]);
      check(gallery.length===3, 'Duplicate image in gallery');
      $('input').focus();
      await showAttachment(items[1], gallery);
      key('ArrowRight'); check($('viewer-name').textContent==='last.png', 'Right did not show next image');
      key('ArrowRight'); check($('viewer-name').textContent==='last.png', 'Gallery wrapped past last image');
      key('ArrowLeft', {repeat:true}); check($('viewer-name').textContent==='middle.png', 'Held arrow did not navigate');
      key('ArrowLeft'); check($('viewer-name').textContent==='first.png', 'Left did not show previous image');
      key('ArrowLeft'); check($('viewer-name').textContent==='first.png', 'Gallery wrapped before first image');
      check(!key('ArrowRight', {ctrlKey:true}).defaultPrevented, 'Ctrl+arrow intercepted');
      check(!key('ArrowRight', {}, $('input')).defaultPrevented, 'Text editing arrow intercepted');
      check(!key('ArrowDown').defaultPrevented, 'Vertical arrow intercepted');
      check($('viewer-name').textContent==='first.png', 'Excluded key changed image');
      rightClick('#viewer-body img');
      key('ArrowRight'); check($('viewer-name').textContent==='first.png', 'Arrow navigated behind context menu');
      key('Escape');
      $('viewer-reveal').click(); check(calls.at(-1)[2]==='first.png', 'Navigation left stale file actions');
      closeViewer(); check(document.activeElement===$('input'), 'Gallery lost return focus');
      await showAttachment(image); check(!key('ArrowRight').defaultPrevented, 'Single image swallowed arrow'); closeViewer();
      await previewFile('assets/logo.png');
      check(document.activeElement===$('files-preview'), 'File preview did not take keyboard focus');
      key('ArrowRight', {}, $('files-preview')); await new Promise(resolve=>setTimeout(resolve,0));
      check($('files-preview').querySelector('img').dataset.path.endsWith('/assets/last.png'), 'Panel right arrow failed');
      key('ArrowRight', {}, $('files-preview')); await new Promise(resolve=>setTimeout(resolve,0));
      check(panel.previewImage==='assets/last.png', 'Panel wrapped at last image');
      key('ArrowLeft', {}, $('files-preview')); await new Promise(resolve=>setTimeout(resolve,0));
      check(panel.previewImage==='assets/logo.png', 'Panel left arrow failed');
      const previewWaiters = new Map();
      const originalPreview = window.desk.files.preview;
      window.desk.files.preview = (root,name) => new Promise(resolve=>previewWaiters.set(name,resolve));
      key('ArrowRight', {}, $('files-preview'));
      key('ArrowLeft', {}, $('files-preview'));
      previewWaiters.get('assets/logo.png')({kind:'image',mediaType:'image/png',data:png});
      await new Promise(resolve=>setTimeout(resolve,0));
      previewWaiters.get('assets/last.png')({kind:'image',mediaType:'image/png',data:png});
      await new Promise(resolve=>setTimeout(resolve,0));
      check($('files-preview').querySelector('img').dataset.path.endsWith('/assets/logo.png'), 'Late preview replaced newer image');
      window.desk.files.preview = originalPreview;
      return {ok:true,imageMenu:true,menuAbovePreview:true,menuInsideViewport:true,escape:true,copy:true,save:true,reveal:true,attach:true,pastedImage:true,filePanel:true,video:true,audio:true,chat:true,galleryArrows:true,galleryBoundaries:true,galleryDeduplication:true,returnFocus:true,keyboardGuards:true,panelArrows:true,rapidNavigation:true};
    })()`);
    result.version = JSON.parse(fs.readFileSync(path.join(archive, 'package.json'))).version;
    fs.writeFileSync(resultPath, JSON.stringify(result));
    win.destroy();
    app.quit();
  } catch (error) {
    fs.writeFileSync(resultPath, JSON.stringify({ok:false,error:error.stack}));
    app.exit(1);
  }
});
