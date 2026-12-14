/** Pure helpers for bounded, repeatable Nakata Desktop headless soak runs. */
export function parseHarnessSummary(output) {
  const text=String(output??'');
  const matches=[...text.matchAll(/(?:^|\n)harness:\s*(\d+) passed,\s*(\d+) failed\s*(?=\n|$)/g)];
  if(matches.length!==1)throw Error(`Expected one harness summary; found ${matches.length}`);
  const passed=Number(matches[0][1]),failed=Number(matches[0][2]);
  if(!Number.isSafeInteger(passed)||!Number.isSafeInteger(failed))throw Error('Invalid harness totals');
  return {passed,failed};
}
export function summaryStats(runs) {
  if(!Array.isArray(runs)||runs.length===0)return null;
  const durations=runs.map(r=>r.elapsedMs).sort((a,b)=>a-b);
  const percentile=p=>durations[Math.max(0,Math.ceil(p*durations.length)-1)];
  return {runs:runs.length,passedRuns:runs.filter(r=>r.ok).length,failedRuns:runs.filter(r=>!r.ok).length,
    minMs:durations[0],medianMs:percentile(.5),p95Ms:percentile(.95),maxMs:durations.at(-1)};
}
export function validateSoakOptions({cycles,maxWallMinutes,baselinePass}) {
  const integer=(v,lo,hi,label)=>{
    const n=Number(v);
    if(!Number.isInteger(n)||n<lo||n>hi)throw Error(`${label} must be an integer ${lo}–${hi}`);
    return n;
  };
  return {cycles:integer(cycles,1,40,'cycles'),maxWallMinutes:integer(maxWallMinutes,1,120,'max-wall-minutes'),
    baselinePass:integer(baselinePass,1,10000,'baseline-pass')};
}
export function evaluateSoakRun({elapsedMs,exitCode,output,baselinePass,timedOut=false}) {
  if(timedOut)return {elapsedMs,exitCode,passed:0,failed:null,ok:false,reason:'harness timed out'};
  try {
    const {passed,failed}=parseHarnessSummary(output);
    const ok=exitCode===0&&failed===0&&passed>=baselinePass;
    return {elapsedMs,exitCode,passed,failed,ok,reason:ok?'passed':
      `expected ≥${baselinePass} passes with zero failures; got ${passed} passes, ${failed} failures, exit ${exitCode}`};
  }catch(e){return {elapsedMs,exitCode,passed:0,failed:null,ok:false,reason:String(e.message)};}
}
