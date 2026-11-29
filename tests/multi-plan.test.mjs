import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizePlan, hasInlinePlan } from '../src/multi-plan.js';

test('structured steps normalize and empty/placeholder plans do not suppress planning', () => {
  assert.equal(normalizePlan({steps:[' Read callers ', 'Fix units'], checks:['Measure speed']}), '1. Read callers\n2. Fix units\n\nChecks:\n- Measure speed');
  for (const value of ['', 'none yet', 'missing', 'TBD', {}, {steps:[]}, {steps:['']}]) assert.equal(normalizePlan(value), '');
});
test('benchmark inline plan with bare numbers skips redundant planning', () => {
  assert.equal(hasInlinePlan('Build simulation. Implementation plan: 1 establish physics. 2 Build renderer.'), true);
  assert.equal(hasInlinePlan('Implementation plan:\n1. Read cart\n2. Test checkout'), true);
  assert.equal(hasInlinePlan('Implementation plan:\n- Read cart'), true);
  for (const text of ['Implementation plan: none yet', 'Implementation plan: missing\n\n# Other\n1. unrelated', 'Explain the implementation plan: 1. example']) assert.equal(hasInlinePlan(text), false);
});
