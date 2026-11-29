// Optional live regression: PUPPETEER_MODULE and CHROME_EXECUTABLE can point
// to an existing installation. No model calls, downloads or real user profile.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
(async () => {
  const puppeteer = require(process.env.PUPPETEER_MODULE || 'puppeteer-core');
  const harness = await import('../src/builtin-skills/browser-verification/scripts/browser-harness.mjs');
  const out = path.resolve('artifacts/multi-benchmark-verification');
  await fs.mkdir(out, {recursive:true});
  const report = await harness.withBrowser({puppeteer, executablePath:process.env.CHROME_EXECUTABLE,
    launchOptions:{headless:true}}, async ({page}) => {
    await page.setContent(`<!doctype html><style>body{margin:0;background:#151c29;color:#ead9b8;font:16px system-ui}
      canvas{width:100vw;height:65vh;display:block}.pending{padding:20px;white-space:normal;overflow-wrap:anywhere}
      </style><canvas></canvas><div id="progress"></div><script>
      window.app={state:'running',frames:0};
      function render(){
        const c=document.querySelector('canvas'),d=devicePixelRatio;
        c.width=Math.round(innerWidth*d);c.height=Math.round(innerHeight*.65*d);
        const x=c.getContext('2d');x.scale(d,d);x.fillStyle='#142b2a';x.fillRect(0,0,innerWidth,innerHeight);
        const p={x:innerWidth*.6,y:innerHeight*.3};window.light=p;
        const g=x.createRadialGradient(p.x,p.y,1,p.x,p.y,75);g.addColorStop(0,'#ffe6a6');g.addColorStop(1,'#142b2a');
        x.fillStyle=g;x.fillRect(p.x-75,p.y-75,150,150);window.app.frames++;requestAnimationFrame(render);
      }render();<\/script>`);
    await harness.waitForState(page,()=>window.app,{accept:s=>s.frames>1});
    const resize = await harness.checkCanvasResize(page,{probe:()=>{
      const c=document.querySelector('canvas'),d=devicePixelRatio;
      const v=c.getContext('2d').getImageData(Math.round(window.light.x*d),Math.round(window.light.y*d),1,1).data;
      return {ok:v[0]>220 && v[1]>180,center:window.light,pixel:Array.from(v)};
    }});
    assert.equal(resize.length,4);
    await assert.rejects(harness.waitForState(page,()=>window.missing.snapshot(),{timeoutMs:60000}),/snapshot/);
    const stats = await harness.sampleFrames(page,{samples:30});
    await page.addScriptTag({path:path.resolve('src/renderer/multi-progress.js')});
    const app = await fs.readFile('src/renderer/app.js','utf8');
    const progressCase = app.slice(app.indexOf("      case 'multi_progress':"),app.indexOf("      case 'multi_context':"));
    const pending = app.slice(app.indexOf('  function showPending('),app.indexOf('  function clearPending('));
    // Execute the real production event branch and showPending, with IPC/scroll
    // dependencies replaced by an isolated DOM fixture.
    await page.evaluate(({progressCase,pending})=>{
      const session={view:document.getElementById('progress'),status:'running'};
      const el=(tag,cls)=>{const n=document.createElement(tag);n.className=cls;return n;};
      const escapeHtml=s=>String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
      const scrollToEnd=()=>{};const announce=()=>{};
      const clearPending=s=>{s.pending?.remove();s.pending=null;};
      const showPending=eval('('+pending.trim()+')');
      const dispatch=event=>eval('switch(event.type){'+progressCase+'}');
      const task={id:'a',provider:'worker',stage:'visuals',phase:'running',updatedAt:1,elapsedMs:8500,
        lastCommand:'npm test',lastCommandResult:{exitCode:1,summary:'FAIL: light coordinates'}};
      dispatch({type:'multi_progress',agent:'Coder',task});
      window.progressSession=session;window.progressDispatch=dispatch;
    },{progressCase,pending});
    let ui = await page.$eval('.pending',e=>({text:e.textContent,title:e.title,rect:e.getBoundingClientRect().toJSON()}));
    assert.match(ui.text,/Coder · visuals/);assert.match(ui.text,/exit 1/);assert.match(ui.title,/FAIL: light coordinates/);
    assert.ok(ui.rect.width>0);
    await page.screenshot({path:path.join(out,'progress-desktop.png')});
    await page.setViewport({width:375,height:812,deviceScaleFactor:2});
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
    await page.screenshot({path:path.join(out,'progress-mobile.png')});
    await page.evaluate(()=>{
      const s=window.progressSession;
      window.progressDispatch({type:'multi_progress',agent:'Planner',task:{id:'b',provider:'planner',phase:'completed',updatedAt:2}});
      if(!s.pending.textContent.includes('Coder'))throw new Error('Sibling completion hid active task');
      s.status='idle';
      window.progressDispatch({type:'multi_progress',task:{...s.multiTasks.a,phase:'completed',updatedAt:3}});
      if(s.pending)throw new Error('Terminal progress did not clear');
    });
    return {resize,stats,ui,checks:'DPR 1/2 desktop/mobile, live light probe, bad state probe, production progress branch, sibling completion, terminal cleanup'};
  });
  assert.deepEqual(report.errors,[]);
  await harness.saveReport(path.join(out,'report.json'),report);
  console.log(JSON.stringify({ok:true,checks:report.result.checks,stats:report.result.stats,browser:report.metadata.browser,errors:report.errors.length,out}));
})().catch(e=>{console.error(e);process.exitCode=1;});
