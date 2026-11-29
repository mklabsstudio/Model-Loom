import test from 'node:test';
import assert from 'node:assert/strict';
import { bounded, waitForState, sampleFrames, withBrowser, checkCanvasResize } from '../src/builtin-skills/browser-verification/scripts/browser-harness.mjs';

test('bad live state probes fail immediately, not after the journey timeout', async () => {
  let calls=0;
  await assert.rejects(waitForState({evaluate:async()=>{calls++;throw new Error('missing __sim.sim');}},()=>null,{timeoutMs:60000}),/missing __sim/);
  assert.equal(calls,1);
});
test('state polling completes, times out, and respects cancellation', async () => {
  let calls=0;
  assert.equal(await waitForState({evaluate:async()=>++calls},()=>null,{accept:v=>v===2,intervalMs:1}),2);
  await assert.rejects(waitForState({evaluate:async()=>false},()=>null,{timeoutMs:10,intervalMs:1}),/timed out/);
  const controller=new AbortController();controller.abort(new Error('cancelled'));
  await assert.rejects(waitForState({},()=>null,{signal:controller.signal}),/cancelled/);
  await assert.rejects(bounded(()=>new Promise(()=>{}),5),/timed out/);
});
test('RAF metric validates samples rather than accepting NaN', async () => {
  const stats=await sampleFrames({evaluate:async()=>[16,17,16,18]},{samples:4});
  assert.equal(stats.medianMs,17);assert.equal(stats.p95Ms,18);
  await assert.rejects(sampleFrames({evaluate:async()=>[NaN,16]},{samples:2}),/Invalid/);
});
test('browser closes on failed checks without forcing backend flags', async () => {
  let closed=false,options;
  const page={setViewport:async()=>{},on:()=>{}};
  const puppeteer={launch:async o=>{options=o;return {newPage:async()=>page,close:async()=>{closed=true;}};}};
  await assert.rejects(withBrowser({puppeteer,executablePath:'/chrome'},async()=>{throw new Error('bad light');}),/bad light/);
  assert.equal(closed,true);assert.equal(options.args,undefined);
});
test('canvas failure restores original viewport', async () => {
  const original={width:800,height:600};
  let viewport=original;
  const page={viewport:()=>original,setViewport:async v=>{viewport=v;},
    evaluate:async(_fn,arg)=>typeof arg==='number'?[16,16]:arg==='canvas'?
      {width:1,height:1,cssWidth:375,cssHeight:812,dpr:2,overflow:0}:{ready:true}};
  await assert.rejects(checkCanvasResize(page,{viewports:[{width:375,height:812,deviceScaleFactor:2}]}),/geometry mismatch/);
  assert.deepEqual(viewport,original);
});
