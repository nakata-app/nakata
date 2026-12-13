import {describe,test,expect} from 'bun:test';
import {parseHarnessSummary,summaryStats,validateSoakOptions,evaluateSoakRun} from './soak-core.mjs';
describe('Nakata headless soak verdicts',()=>{
 test('parses exactly one authoritative harness summary',()=>{
  expect(parseHarnessSummary('setup\nharness: 214 passed, 0 failed\n')).toEqual({passed:214,failed:0});
  expect(()=>parseHarnessSummary('harness: 1 passed, 0 failed\nharness: 2 passed, 0 failed')).toThrow();
  expect(()=>parseHarnessSummary('harness completed maybe')).toThrow();
 });
 test('fails closed on missing reports, errors, timeouts and baseline regression',()=>{
  const base={elapsedMs:8000,exitCode:0,output:'harness: 214 passed, 0 failed',baselinePass:214};
  expect(evaluateSoakRun(base).ok).toBe(true);
  expect(evaluateSoakRun({...base,output:'harness: 213 passed, 0 failed'}).ok).toBe(false);
  expect(evaluateSoakRun({...base,output:'harness: 214 passed, 1 failed'}).ok).toBe(false);
  expect(evaluateSoakRun({...base,exitCode:1}).ok).toBe(false);
  expect(evaluateSoakRun({...base,output:''}).ok).toBe(false);
  expect(evaluateSoakRun({...base,timedOut:true}).reason).toBe('harness timed out');
 });
 test('bounded execution options reject unlimited runs',()=>{
  expect(validateSoakOptions({cycles:3,maxWallMinutes:20,baselinePass:214}).cycles).toBe(3);
  expect(()=>validateSoakOptions({cycles:999,maxWallMinutes:20,baselinePass:214})).toThrow();
  expect(()=>validateSoakOptions({cycles:0,maxWallMinutes:20,baselinePass:214})).toThrow();
  expect(()=>validateSoakOptions({cycles:3,maxWallMinutes:0,baselinePass:214})).toThrow();
 });
 test('summaries use deterministic nearest-rank percentiles',()=>{
  const runs=[{elapsedMs:8,ok:true},{elapsedMs:11,ok:false},{elapsedMs:15,ok:true}];
  expect(summaryStats(runs)).toEqual({runs:3,passedRuns:2,failedRuns:1,minMs:8,medianMs:11,p95Ms:15,maxMs:15});
  expect(summaryStats([])).toBe(null);
 });
});
