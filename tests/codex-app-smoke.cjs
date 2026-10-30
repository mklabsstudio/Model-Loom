// Start the real packaged app with an isolated, signed-out profile and exercise
// the renderer → IPC → createAgent → native Codex path. Never imports user data.
const { app } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-app-native-smoke-'));
const folder = path.join(profile, 'project');
fs.mkdirSync(folder);
fs.writeFileSync(path.join(profile, 'settings.json'), JSON.stringify({
  providers: [{ id: 'native', name: 'Codex test', model: 'gpt-6.1-sol', format: 'codex', baseUrl: '', apiKey: '' }],
  activeProvider: 'native', isolateConfig: true, claudeDefaults: false,
}));
app.setPath('userData', profile);
app.setName('Model Loom Native Integration Test');
let window;
const loaded = new Promise(resolve => app.once('browser-window-created', (_event, win) => {
  window = win;
  win.hide();
  win.webContents.once('did-finish-load', () => resolve(win));
}));
(async () => {
  try {
    const archive = process.argv[2];
    assert.ok(archive, 'Pass the app.asar path');
    await import(pathToFileURL(path.join(archive, 'src/main.js')).href);
    const win = await loaded;
    const result = await win.webContents.executeJavaScript(`(async()=>{
      const skills=await window.desk.skills.list();
      const computer=skills.find(skill=>skill.id==='computer-use');
      if(!computer?.enabled || computer.tool!=='agent-desk:computer-use') throw Error('Built-in Computer Use skill missing from packaged app');
      const loaded=await window.desk.skills.read(computer.id);
      if(!loaded.text?.startsWith('---\\nname: computer-use\\n')) throw Error('Built-in skill could not be read through IPC');
      const quotas=await window.desk.usage.reported();
      if(quotas.length) throw Error('Signed-out profile received account quotas');
      const reset=await window.desk.usage.codexReset();
      if(reset.ok || !reset.error?.includes('Sign in with ChatGPT')) throw Error('Signed-out reset action was not refused');
      const created=await window.desk.createSession({cwd:${JSON.stringify(folder)},provider:'native',permissionMode:'default',thinking:'low'});
      const answer=new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>reject(Error('Native session did not finish')),45000);
        window.desk.onEvent(({id,event})=>{if(id===created.id&&(event.type==='result'||event.type==='error')){clearTimeout(timer);resolve(event);}});
      });
      await window.desk.send(created.id,'Reply OK',[]);
      const event=await answer;
      await window.desk.closeSession(created.id);
      return {provider:created.provider,error:event.result||event.message};
    })()`);
    assert.equal(result.provider, 'native');
    assert.match(result.error, /Sign in with ChatGPT/);
    assert.doesNotMatch(result.error, /engine is not connected/);
    console.log(JSON.stringify({ ok: true, packagedAppStarts: true, builtinComputerSkill: true, nativeSessionCreated: true, ipcRouting: true, signedOutRecovery: true, usageIpc: true, resetIpc: true }));
    app.quit();
  } catch(error) { console.error(error.stack); app.exit(1); }
})();
app.on('quit',()=>fs.rmSync(profile,{recursive:true,force:true}));
