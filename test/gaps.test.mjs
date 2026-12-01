import {nearestSample} from '../ui/hover.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {missingIntervals, liveIntervals} from '../ui/gaps.mjs';
const M=60_000;
test('exact half-open missing ranges including partial, leading and trailing minutes', () => {
  const gaps=missingIntervals('44013204',8*M);
  assert.deepEqual(gaps.all,[[0,2*M],[7*M,8*M]]);
  assert.deepEqual(gaps.cpu,[[0,2*M],[3*M,5*M],[7*M,8*M]]);
  assert.deepEqual(gaps.network,[[0,2*M],[4*M,6*M],[7*M,8*M]]);
  assert.deepEqual(liveIntervals([{at:M},{at:2*M,memory:{},cpu:0}],3*M,'cpu'),[[M,2*M]]);
});

test('hover follows line segments, snaps to observations and skips broken segments', () => {
  const a = {x:0,y:0,linked:false}, b = {x:100,y:100,linked:true}, c = {x:200,y:100,linked:false};
  const traces = [{series:'example',points:[a,b,c]}];
  assert.equal(nearestSample(traces,35,32,6)?.sample,a);
  assert.equal(nearestSample(traces,71,72,6)?.sample,b);
  assert.equal(nearestSample(traces,150,100,6),null);
  assert.equal(nearestSample(traces,0,50,6),null);
});
