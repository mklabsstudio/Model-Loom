// Exercise the real usage renderer in Electron. Fixtures never invoke inference or credentials.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-usage-ui-'));
app.setPath('userData', profile);
app.whenReady().then(async () => {
  try {
    const root = path.join(__dirname, '..');
    const source = fs.readFileSync(path.join(root, 'src/renderer/app.js'), 'utf8');
    const css = fs.readFileSync(path.join(root, 'src/renderer/style.css'), 'utf8');
    const code = source.slice(source.indexOf('  state.usage = [];'), source.indexOf('  // The card stays open'));
    const settings = source.slice(source.indexOf('  function openUsageSettings()'), source.indexOf('  // ---------------------------------------------------------------- SDK events'));
    const win = new BrowserWindow({ width: 820, height: 690, show: false, webPreferences: { contextIsolation: true, sandbox: true } });
    await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(`<!doctype html><html data-theme="light" lang="en"><style>${css} body{display:block;padding:32px;overflow:auto} #context-card{position:static;width:100%;margin:20px 0;box-sizing:border-box} #context{position:static;display:flex;width:80px} #settings-dialog{position:static;width:100%;padding:20px;margin:0;border:0}</style><body><h2>Codex · ChatGPT usage</h2><div id="context"><svg viewBox="0 0 20 20" width="28" height="28"><circle id="context-ring" cx="10" cy="10" r="8" fill="none" stroke="currentColor"/></svg><span id="context-label"></span></div><div id="context-card"></div><dialog id="settings-dialog" open><div class="tab active" data-tab="usage">Usage</div><div id="usage-list" class="usage-list"></div></dialog></body></html>`));
    await win.webContents.executeJavaScript(`
      const $ = id => document.getElementById(id);
      const el = (tag,name,html) => { const n=document.createElement(tag); if(name)n.className=name; if(html!==undefined)n.innerHTML=html; return n; };
      const escapeHtml = text => String(text).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
      const active = () => null, knownWindow = () => null, shortTokens = n => String(n), MULTI='multi:';
      const state={settings:{providers:[{id:'sol',name:'GPT Sol',format:'codex'},{id:'astra',name:'GPT Astra',format:'codex'},{id:'local',name:'Local'}],multis:[{id:'team',members:[{provider:'sol'},{provider:'astra'}]}]},draft:{provider:'sol'}};
      window.i18n={t:text=>text};
      let changed, reported=[], calls=0, resetCalls=0, finishReset;
      const toasts=[]; const showToast=text=>toasts.push(text);
      window.desk={usage:{status:async()=>[],reported:async()=>{calls++;return reported;},onChanged:fn=>changed=fn,codexReset:()=>{resetCalls++;return new Promise(resolve=>finishReset=resolve);}}};
      ${code}
      ${settings}
      void 0;
    `);
    const result = await win.webContents.executeJavaScript(`(async()=>{
      const check=(condition,message)=>{if(!condition)throw Error(message);};
      const now=Date.now();
      const resetCredits={availableCount:1,credits:[{expiresAt:now+5*86400000}]};
      const windows=[{sharedWindow:'codex:codex:primary',label:'5-hour limit',percent:56,resetsAt:now+2*3600000},{sharedWindow:'codex:codex:secondary',label:'Weekly limit',percent:34,resetsAt:now+3*86400000}];
      reported=['sol','astra'].map(id=>({id,source:'codex',title:'Codex · ChatGPT · plus',name:id,windows,resetCredits,notes:['Usage shared across Codex models on this ChatGPT account.']}));
      await refreshUsage();
      check($('context-label').textContent==='56%','Ring did not show subscription quota');
      check($('context-card').querySelectorAll('.usage-row').length===2,'Hover card missing quota windows');
      check($('context-card').textContent.includes('5-hour limit') && $('context-card').textContent.includes('Weekly limit'),'Quota labels missing');
      check($('context-card').textContent.includes('Resets'),'Missing reset time');
      check($('usage-list').querySelectorAll('.usage-card').length===2,'Saved GPT models missing in Settings Usage');
      check($('usage-list').querySelectorAll('.usage-row').length===4,'Settings Usage missing quota bars');
      check($('usage-list').textContent.includes('Usage Limit Resets') && $('usage-list').textContent.includes('Available: 1') && $('usage-list').textContent.includes('Next expiry'),'Reset count or expiry missing');
      check(!$('usage-list').querySelector('.usage-reset-button').disabled,'Available reset cannot be used');
      state.draft.provider='multi:team'; await refreshUsage();
      check(chatUsage().length===2 && $('context-card').querySelectorAll('.usage-row').length===2,'Multi AI duplicates the shared account quota');
      check($('context-card').querySelectorAll('.usage-reset-button').length===1,'Multi AI duplicated the shared reset action');
      const reset=$('context-card').querySelector('.usage-reset-button').onclick();
      check(resetCalls===1 && [...document.querySelectorAll('.usage-reset-button')].every(b=>b.disabled),'Concurrent reset actions are still enabled');
      await $('usage-list').querySelector('.usage-reset-button').onclick();
      check(resetCalls===1,'Double action sent another reset request');
      finishReset({ok:true,cancelled:true}); await reset;
      check(resetCredits.availableCount===1 && toasts.length===0,'Cancellation spent a reset or showed success');
      const use=$('usage-list').querySelector('.usage-reset-button').onclick();
      resetCredits.availableCount=0;
      windows[0].percent=17;
      finishReset({ok:true,outcome:'reset'}); await use;
      check(toasts.at(-1)==='Usage limits reset.' && $('context-label').textContent==='34%','Successful reset did not refresh real quota windows');
      check([...document.querySelectorAll('.usage-reset-button')].every(b=>b.disabled),'No-credit reset action is enabled');
      reported.forEach(r=>r.resetPending=true); await refreshUsage();
      check($('context-card').querySelector('.usage-reset-button').textContent==='Check reset' && !$('context-card').querySelector('.usage-reset-button').disabled,'Uncertain reset cannot be checked with zero remaining credits');
      const retry=$('context-card').querySelector('.usage-reset-button').onclick();
      reported.forEach(r=>r.resetPending=false);
      finishReset({ok:true,outcome:'alreadyRedeemed'}); await retry;
      check(toasts.at(-1)==='This reset was already applied.','Idempotent success missing');
      reported[0].windows[0].percent=94; await changed();
      check($('context-label').textContent==='94%' && $('context').classList.contains('high'),'Push update did not refresh ring and warning color');
      state.draft.provider='local'; await refreshUsage();
      check(!$('context').classList.contains('usage'),'Unrelated local model received ChatGPT quotas');
      state.draft.provider='sol';
      reported=[{id:'sol',source:'codex',name:'GPT Sol',windows:[],notes:['Could not refresh ChatGPT usage limits.']}];
      await refreshUsage();
      check(!$('context').classList.contains('usage'),'Unavailable limits became 0% or retained a stale value');
      check($('usage-list').textContent.includes('Could not refresh ChatGPT usage limits.'),'Usage hid the unavailable state');
      reported=[]; await refreshUsage();
      check($('usage-list').querySelectorAll('.usage-card').length===0,'Signed-out account retained quotas');
      reported=['sol','astra'].map(id=>({id,source:'codex',title:'Codex · ChatGPT · plus',name:id,resetCredits:{availableCount:1,credits:resetCredits.credits},windows:windows.map(w=>({...w,percent:w.label==='5-hour limit'?56:34})),notes:['Usage shared across Codex models on this ChatGPT account.']}));
      state.draft.provider='multi:team'; await refreshUsage();
      return {ok:true,ring:true,hover:true,usage:true,multiDeduplicated:true,pushRefresh:true,unavailable:true,logout:true,resets:true,cancellation:true,doubleClickBlocked:true,idempotentRetry:true};
    })()`);
    if (process.argv[2]) fs.writeFileSync(process.argv[2], (await win.webContents.capturePage()).toPNG());
    console.log(JSON.stringify(result));
    app.quit();
  } catch (error) { console.error(error.stack); app.exit(1); }
});
app.on('quit', () => fs.rmSync(profile, { recursive: true, force: true }));
