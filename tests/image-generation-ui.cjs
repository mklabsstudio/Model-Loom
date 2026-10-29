// Real renderer/CSS in an isolated Electron window. No images are generated.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-image-ui-'));
app.setPath('userData', profile);
app.whenReady().then(async () => {
  try {
    const root = path.join(__dirname, '..');
    const source = fs.readFileSync(path.join(root, 'src/renderer/app.js'), 'utf8');
    const css = fs.readFileSync(path.join(root, 'src/renderer/style.css'), 'utf8');
    const tools = source.slice(source.indexOf('  function toolSummary('), source.indexOf('  // Markdown images with a project path'));
    const previews = source.slice(source.indexOf('  async function showGeneratedImages('), source.indexOf('  // ---------------------------------------------------------------- questions'));
    const status = source.slice(source.indexOf('  function setStatus('), source.indexOf('  function updateHeader('));
    const stop = source.slice(source.indexOf("  $('stop').onclick ="), source.indexOf("  $('mode-select').onchange"));
    const win = new BrowserWindow({ width: 540, height: 600, show: false, webPreferences: { contextIsolation: true, sandbox: true, backgroundThrottling: false } });
    await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(`<!doctype html><html data-theme="code-light"><style>${css} body{display:block;padding:32px;overflow:auto} #test-view{width:100%}</style><body><div id="test-view"></div><button id="stop" hidden>Stop</button><span id="status" hidden></span></body></html>`));
    await win.webContents.executeJavaScript(`
      const $=id=>document.getElementById(id);
      const el=(tag,name,html)=>{const n=document.createElement(tag);if(name)n.className=name;if(html!==undefined)n.innerHTML=html;return n;};
      const escapeHtml=text=>String(text).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
      window.i18n={t:text=>text};
      const FILE_TOOLS={}, TASK_TOOLS=new Set(), projectImages=new Map(), imageKey=(cwd,file)=>cwd+file;
      const state={activeId:null};
      const session={id:'demo',cwd:'/project',tools:new Map(),taskCalls:new Map(),skillCalls:new Map(),questions:new Map(),view:$('test-view'),replaying:false};
      const active=()=>session, assistantGroup=()=>session.view, startTurn=s=>s.turn={images:[]};
      const renderOpenList=()=>{}, updateHeader=()=>{}, clearPending=()=>{}, scrollToEnd=()=>{};
      let interrupts=0, resolvePreview;
      window.desk={interrupt:()=>interrupts++, files:{preview:()=>new Promise(resolve=>resolvePreview=resolve)}};
      const showAttachment=()=>{}, imageGallery=()=>[];
      ${tools}
      ${previews}
      ${status}
      ${stop}
      void 0;
    `);
    const result = await win.webContents.executeJavaScript(`(async()=>{
      const check=(value,message)=>{if(!value)throw Error(message);};
      const tick=()=>new Promise(resolve=>setTimeout(resolve,0));
      const add=(id,name='image_gen',input={})=>addToolCard(session,{id,name,input});
      const failed=id=>attachToolResult(session,{tool_use_id:id,is_error:true,content:'Test error'});
      const native=add('native');
      check(native.imagePending?.getAttribute('role')==='status' && native.imagePending.getAttribute('aria-busy')==='true','Missing accessible pending state');
      check(Math.round(native.imagePending.getBoundingClientRect().width)===356,'Placeholder does not match reference dimensions');
      check(getComputedStyle(native.imagePending.firstElementChild).animationName==='image-generation-breathe','Dots are not animated');
      add('native');check(document.querySelectorAll('.image-generation-pending').length===1,'Duplicate native event duplicated the placeholder');
      add('edit','mcp__images__edit_image',{size:'1536x1024'});
      check(session.tools.get('edit').imagePending.style.aspectRatio==='1536 / 1024','Known image ratio was ignored');
      failed('edit');check(!session.tools.get('edit').imagePending,'Failed image left animation running');
      const ordinary=add('read','Read');check(!ordinary.imagePending,'A file read triggered an image animation');
      session.replaying=true;const historical=add('history');check(!historical.imagePending,'Reopened history animates old generation');session.replaying=false;
      attachToolResult(session,{tool_use_id:'native',content:'Saved image:\\n- assets/img/cat.png (1024x1024, 1 KB)'});
      check(!!native.imagePending,'Preview loading removed the animation too early');
      resolvePreview({kind:'image',mediaType:'image/png',data:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a4y8AAAAASUVORK5CYII='});await tick();
      check(!native.imagePending && document.querySelector('.generated-image img'),'Image result did not replace pending state');
      const missing=add('missing');attachToolResult(session,{tool_use_id:'missing',content:'Saved image:\\n- assets/img/missing.png (1024x1024, 1 KB)'});resolvePreview(null);await tick();check(!missing.imagePending,'Unreadable result left animation running');
      const noFile=add('no-file');attachToolResult(session,{tool_use_id:'no-file',content:'No file returned'});check(!noFile.imagePending,'Empty result left animation running');
      add('cancelled');$('stop').onclick();check(interrupts===1 && !document.querySelector('.image-generation-pending'),'Stop did not immediately clear animation');
      add('late-after-stop');check(!document.querySelector('.image-generation-pending'),'A late start event revived stopped animation');session.stopping=false;
      for(const status of ['idle','error','ended']){add(status);setStatus(session,status);check(!document.querySelector('.image-generation-pending'),'Terminal state '+status+' left an animation');}
      session.view.replaceChildren();session.tools.clear();add('screenshot');
      await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
      return {ok:true,native:true,localTools:true,replay:true,success:true,failure:true,stop:true,terminalStates:true};
    })()`);
    win.webContents.debugger.attach('1.3');
    await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    const reduced = await win.webContents.executeJavaScript(`getComputedStyle(document.querySelector('.image-generation-dots')).animationName==='none' && getComputedStyle(document.querySelector('.image-generation-dots'),'::after').animationName==='none'`);
    if (!reduced) throw Error('Reduced motion still animates the dots');
    await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
    win.webContents.debugger.detach();
    if (process.argv[2]) {
      fs.writeFileSync(process.argv[2], (await win.webContents.capturePage()).toPNG());
      await win.webContents.executeJavaScript(`document.documentElement.dataset.theme='claude-dark';new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))`);
      fs.writeFileSync(process.argv[2].replace(/\.png$/, '-dark.png'), (await win.webContents.capturePage()).toPNG());
    }
    result.reducedMotion = reduced;
    console.log(JSON.stringify(result));
    app.quit();
  } catch (error) { console.error(error.stack); app.exit(1); }
});
app.on('quit', () => fs.rmSync(profile, { recursive: true, force: true }));
