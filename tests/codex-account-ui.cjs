// Electron DOM smoke test for the actual account markup, CSS and renderer code.
// All account responses are fixtures; this never signs in or opens a browser.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const root = path.join(__dirname, '..');
const output = process.argv[2] || os.tmpdir();
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-account-ui-'));
app.setPath('userData', profile);
app.whenReady().then(async () => {
  let win;
  try {
    const html = fs.readFileSync(path.join(root, 'src/renderer/index.html'), 'utf8');
    const css = fs.readFileSync(path.join(root, 'src/renderer/style.css'), 'utf8');
    const source = fs.readFileSync(path.join(root, 'src/renderer/app.js'), 'utf8');
    const panel = html.slice(html.indexOf('      <div id="claude-account"'), html.indexOf('      <div id="ai-list"'))
      .replace('class="claude-account" hidden', 'class="claude-account"')
      .replace('<span id="claude-account-state" class="claude-account-state on"></span>', '<span id="claude-account-state" class="claude-account-state on">Account added · pro</span>');
    const code = source.slice(source.indexOf('  // ChatGPT sign-in is owned'), source.indexOf('  // Anthropic account (Settings'));
    const cardCode = source.slice(source.indexOf('  function aiCard('), source.indexOf('  function checkSavedProvider('));
    win = new BrowserWindow({ width: 960, height: 900, show: false, webPreferences: { contextIsolation: true, sandbox: true } });
    await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(`<!doctype html><html data-platform="darwin" data-theme="light"><style>${css}</style><body style="display:block;padding:32px;overflow:auto"><dialog id="settings-dialog" open style="position:static;width:100%;height:auto;max-width:none;max-height:none;margin:0;border:0;padding:0;background:none;color:inherit"><h2 style="margin-bottom:28px">Settings · AI accounts</h2>${panel}<div id="test-ai-list"></div></dialog><dialog id="ai-editor"></dialog></body></html>`));
    await win.webContents.executeJavaScript(`
      const $ = id => document.getElementById(id);
      const el = (tag, name, html) => {const node=document.createElement(tag); if(name)node.className=name; if(html!==undefined)node.innerHTML=html; return node;};
      const escapeHtml = text => String(text).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
      const state = {settings:{providers:[{id:'existing',name:'GPT fixture A',model:'gpt-fixture-a',format:'codex'},{id:'claude',name:'Claude',model:'opus'}],activeProvider:'claude'},draft:{provider:'claude'}};
      const providerName = id => state.settings.providers.find(p=>p.id===id)?.name;
      const active = () => null;
      const showServer = () => {}, renderMultiList = () => {}, renderAiSelect = () => {};
      const showToast = text => calls.push(['toast',text]);
      const renderAiList = () => $('test-ai-list').replaceChildren(...state.settings.providers.map(p=>aiCard(p)));
      const checkSavedProvider = () => {};
      const calls = []; let changed, finishLogin;
      window.i18n = {t: text => text};
      window.desk = {codexAccount:{
        status:async()=>({loggedIn:false,pending:false}),
        login:async()=>{calls.push('login'); return {ok:true,pending:true};},
        cancel:async()=>{calls.push('cancel'); return {ok:true};},
        logout:async()=>{calls.push('logout'); return {ok:true,status:{loggedIn:false,pending:false}};},
        models:async()=>[{value:'gpt-fixture-a',name:'GPT fixture A',description:'Already added'}, {value:'gpt-fixture-b',name:'GPT fixture B',description:'Another model',isDefault:true}],
        addModels:async selected=>{
          calls.push(['addModels',selected]);
          const added=selected.map((model,index)=>({id:'added-'+index,name:'GPT fixture B',model,format:'codex'}));
          return {ok:true,settings:{...state.settings,providers:[...state.settings.providers,...added]},added:added.map(p=>p.id)};
        },
        onChanged:handler=>{changed=handler;}
      }};
      ${cardCode}
      ${code}
      void 0;
    `);
    const result = await win.webContents.executeJavaScript(`(async()=>{
      const check = (value,message)=>{if(!value)throw Error(message);};
      const tick = ()=>new Promise(resolve=>setTimeout(resolve,0));
      await showCodexAccount();
      check(!$('codex-signin').hidden && $('codex-signout').hidden,'Wrong signed-out buttons');
      check($('codex-add-ai').hidden,'Model picker visible without login');
      $('codex-signin').click(); await tick();
      check(calls.at(-1)==='login' && !$('codex-cancel').hidden && $('codex-signin').hidden,'Login did not become pending');
      $('codex-cancel').click(); await tick();
      check(calls.at(-1)==='cancel' && !$('codex-signin').hidden,'Cancel did not restore sign-in');
      // A completion event can beat the IPC result: the later result must not reset it.
      window.desk.codexAccount.login=()=>new Promise(resolve=>{finishLogin=resolve;});
      $('codex-signin').click(); await tick();
      check($('codex-signin').disabled,'Double sign-in allowed');
      changed({loggedIn:true,email:'test@example.test',plan:'plus',pending:false});
      finishLogin({ok:true,pending:true}); await tick();
      check(!$('codex-signout').hidden && $('codex-cancel').hidden,'Late login response replaced successful login');
      check($('codex-account-state').textContent.includes('test@example.test'),'Account metadata missing');
      check(!$('codex-add-ai').hidden,'Missing Add models after login');
      $('codex-add-ai').click(); await tick();
      const checks=[...$('codex-models-list').querySelectorAll('input')];
      check(checks.length===1 && checks[0].value==='gpt-fixture-b','Saved Codex model is still in Add models');
      check($('codex-models-add').disabled,'Add enabled without a selection');
      checks[0].click();
      check(!$('codex-models-add').disabled,'Picking a model did not enable Add');
      const addModels=window.desk.codexAccount.addModels;
      window.desk.codexAccount.addModels=async()=>({error:'Could not add the Codex models.'});
      $('codex-models-add').click(); await tick();
      check(!$('codex-models').hidden && !$('codex-models-add').disabled,'Failed save lost selection or prevented retry');
      window.desk.codexAccount.addModels=addModels;
      $('codex-models-add').click(); await tick();
      check(calls.some(call=>Array.isArray(call)&&call[0]==='addModels'&&call[1].join()==='gpt-fixture-b'),'Wrong model selection sent');
      check($('codex-models').hidden,'Picker stayed open after Add');
      const saved=state.settings.providers.find(p=>p.model==='gpt-fixture-b');
      check(saved?.format==='codex' && $('test-ai-list').textContent.includes('GPT fixture B'),'New model missing from the AI list');
      const editor=aiCard(saved,{editor:true});
      check(editor.elements.format.value==='codex' && editor.elements.format.disabled,'Editor converted Codex to Anthropic');
      check(editor.elements.apiKey.closest('label').hidden && editor.elements.baseUrl.closest('label').hidden,'Codex editor asks for API credentials');
      editor.elements.name.value='Renamed GPT';
      window.desk.saveProvider=async values=>{
        check(values.format==='codex' && values.model==='gpt-fixture-b' && !values.apiKey && !values.baseUrl,'Saving editor lost the Codex engine');
        return {settings:state.settings,id:saved.id};
      };
      await editor.onsubmit({preventDefault(){}});
      $('codex-add-ai').click(); await tick();
      check($('codex-models-list').querySelectorAll('input').length===0,'Added model is still in Add models');
      check($('codex-models-list').textContent.includes('All Codex models are already added.') && $('codex-models-add').disabled,'Missing all-added state');
      $('codex-models-cancel').click();
      const existing=state.settings.providers.find(p=>p.id==='existing');
      state.settings.providers=state.settings.providers.filter(p=>p.id!=='existing');
      $('codex-add-ai').click(); await tick();
      const restored=$('codex-models-list').querySelectorAll('input');
      check(restored.length===1 && restored[0].value==='gpt-fixture-a' && !restored[0].disabled,'Deleted model did not return to Add models');
      $('codex-models-cancel').click();
      state.settings.providers.push({...existing,name:'Renamed saved GPT'});
      $('codex-add-ai').click(); await tick();
      check(!$('codex-models-list').querySelector('input'),'Renaming the AI bypassed model identity filtering');
      $('codex-models-cancel').click();
      // Closed or signed-out pickers must ignore a late catalog response.
      let finishModels;
      window.desk.codexAccount.models=()=>new Promise(resolve=>{finishModels=resolve;});
      $('codex-add-ai').click(); await tick();
      changed({loggedIn:false,pending:false});
      finishModels([{value:'late-model',name:'Late model'}]); await tick();
      check($('codex-models').hidden && !$('codex-models-list').textContent.includes('Late model'),'Late response reopened signed-out picker');
      changed({loggedIn:true,email:'test@example.test',plan:'plus',pending:false});
      const logout=window.desk.codexAccount.logout;
      window.desk.codexAccount.logout=async()=>({ok:false,error:'Storage unavailable'});
      $('codex-signout').click(); await tick();
      check(!$('codex-signout').hidden && !$('codex-account-error').hidden,'Failed logout claimed success');
      window.desk.codexAccount.logout=logout;
      $('codex-signout').click(); await tick();
      check(!$('codex-signin').hidden && $('codex-signout').hidden,'Logout did not restore sign-in');
      // Old status fetches must not overwrite newer notifications.
      let finishStatus;
      window.desk.codexAccount.status=()=>new Promise(resolve=>{finishStatus=resolve;});
      const request=showCodexAccount();
      changed({loggedIn:true,email:'test@example.test',plan:'pro',pending:false});
      finishStatus({loggedIn:false}); await request;
      check(!$('codex-signout').hidden,'Stale status overwrote account event');
      const a=$('claude-account').getBoundingClientRect(), b=$('codex-account').getBoundingClientRect();
      check(b.top>=a.bottom,'Codex is not below Anthropic');
      check(b.right<=innerWidth,'Account card overflows');
      for(const id of ['codex-signin','codex-signout','codex-cancel'])check(!$(id).disabled,'Action stayed disabled');
      return {ok:true,login:true,cancel:true,logout:true,failedLogout:true,completionRace:true,statusRace:true,layout:true,modelPicker:true,addToAiList:true,noDuplicates:true,codexEditor:true,lateCatalog:true};
    })()`);
    fs.mkdirSync(output, { recursive: true });
    await win.webContents.executeJavaScript(`(async()=>{
      window.desk.codexAccount.models=async()=>[
        {value:'gpt-fixture-a',name:'GPT fixture A',description:'Already in your AI list'},
        {value:'gpt-fixture-c',name:'GPT fixture C',description:'Available to add',isDefault:true}
      ];
      $('codex-add-ai').click();
      await new Promise(resolve=>setTimeout(resolve,0));
      await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
    })()`);
    fs.writeFileSync(path.join(output, 'codex-models-picker.png'), (await win.webContents.capturePage()).toPNG());
    fs.writeFileSync(path.join(output, 'codex-account-signed-in.png'), (await win.webContents.capturePage()).toPNG());
    await win.webContents.executeJavaScript('renderCodexAccount({loggedIn:false,pending:false}); new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));');
    fs.writeFileSync(path.join(output, 'codex-account-signed-out.png'), (await win.webContents.capturePage()).toPNG());
    console.log(JSON.stringify(result));
    win.destroy();
    app.quit();
  } catch(error) { console.error(error.stack); win?.destroy(); app.exit(1); }
});
app.on('quit',()=>fs.rmSync(profile,{recursive:true,force:true}));
