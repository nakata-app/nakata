import {describe,test,expect} from 'bun:test';
import {parseNativeSoakOptions,exactIsolatedPids,nativeStats,selectedNativeTab} from './native-soak-core.mjs';
describe('native soak process isolation guards',()=>{
 test('bounded explicit options',()=>{
  expect(parseNativeSoakOptions([]).cycles).toBe(5);
  expect(parseNativeSoakOptions(['--cycles=10','--max-wall-minutes=30','--dwell-ms=500','--navigation=1'])).toEqual({cycles:10,maxWallMinutes:30,dwellMs:500,navigation:1});
  for(const arg of ['--cycles=0','--cycles=100','--max-wall-minutes=900','--dwell-ms=10','--unsafe=true','--navigation=2'])expect(()=>parseNativeSoakOptions([arg])).toThrow();
 });
 test('never confuses the production Nakata process with isolated copy',()=>{
  const bin='/tmp/nakata-isolated/Nakata.app/Contents/MacOS/nakata-desktop';
  const output=' 101 /Applications/Nakata.app/Contents/MacOS/nakata-desktop\n 102 '+bin+'\n 103 '+bin+' --flag\n 104 /tmp/nakata-isolated/Nakata.app/Contents/MacOS/nakata-desktop-other';
  expect(exactIsolatedPids(output,bin)).toEqual([102]);
 });
 test('checks the unique native AX tab state after navigation',()=>{
   const n='Files, Preview, Live, Web, Multi, Terminal';
   expect(selectedNativeTab(n,'false, false, false, true, false, false')).toBe('Web');
   expect(selectedNativeTab(n,'false, false, false, false, true, false')).toBe('Multi');
   expect(()=>selectedNativeTab(n,'false, false, false, false, false, false')).toThrow();
   expect(()=>selectedNativeTab(n,'false, false, false, true, true, false')).toThrow();
   expect(()=>selectedNativeTab('Files, Preview, Web','false, false, true')).toThrow();
 });
 test('records first error as failed cycle and p95 using nearest rank',()=>{
  const runs=[{ok:true,elapsedMs:100},{ok:false,elapsedMs:400},{ok:true,elapsedMs:220}];
  expect(nativeStats(runs)).toEqual({cycles:3,passed:2,failed:1,medianMs:220,p95Ms:400,maxMs:400});
 });
});
