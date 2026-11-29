import test from 'node:test';
import assert from 'node:assert/strict';
import { ProbeHints, probeKey, probeHint } from '../src/probe-hints.js';

const bash = (command) => ({ tool_name: 'Bash', tool_input: { command } });
const jeep = (i) => `node -e "\n require('./js/util.js'); const T=require('./js/terrain.js'); const P=require('./js/physics.js'); const t=T.build(${i}); const v=new P.Vehicle({});\n for (let k=0;k<600;k++) v.step(1/120); console.log(v.x)"`;

test('a probe is a node -e that loads the project\'s own modules; packages, scripts and checks are not', () => {
  assert.equal(probeKey(jeep(1)), './js/physics.js ./js/terrain.js ./js/util.js');
  assert.equal(probeKey(`cd /p && node -e "const D=require('./js/driver.js'); console.log(D)"`), './js/driver.js');
  assert.equal(probeKey(`node --input-type=module -e "import { a } from './lib/a.mjs'; console.log(a)"`), './lib/a.mjs');
  assert.equal(probeKey(`node -e "console.log(require('fs').existsSync('x'))"`), '', 'a package only');
  assert.equal(probeKey('node tools/sim-test.js --seeds 8'), '', 'a script with arguments is what the hint asks for');
  assert.equal(probeKey('node --check js/main.js'), '');
});

test('the hint comes at the 4th probe and once more at the 15th, across slightly different module sets', () => {
  const h = new ProbeHints();
  const out = [];
  for (let i = 1; i <= 20; i++) out.push(h.check(bash(i % 3 ? jeep(i) : `node -e "require('./js/terrain.js').build(${i})"`)));
  out.splice(5, 0, h.check(bash('grep -n x js/main.js')));
  const at = out.map((v, i) => (v ? i : -1)).filter((i) => i >= 0);
  assert.equal(at.length, 2);
  assert.match(out[at[0]], /^This is your 4th one-off `node -e` probe/);
  assert.match(out[at[1]], /15th/);
  assert.match(out[at[0]], /ONE script with arguments/);
  assert.match(out[at[0]], /several questions at once/);
});

test('the hint names the modules of the probe that triggered it', () => {
  assert.match(probeHint(4, './js/a.js ./js/b.js'), /this one loads \.\/js\/a\.js \.\/js\/b\.js/);
});
