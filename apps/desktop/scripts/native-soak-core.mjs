/** Pure guards for an isolated, foreground-preserving native Tauri smoke run. */
export function parseNativeSoakOptions(args) {
  const opts={cycles:5, maxWallMinutes:10, dwellMs:1100, navigation:0};
  for(const arg of args){
    const match=arg.match(/^--(cycles|max-wall-minutes|dwell-ms|navigation)=(\d+)$/);
    if(!match)throw Error(`Unsupported native soak option: ${arg}`);
    const name=({'cycles':'cycles','max-wall-minutes':'maxWallMinutes','dwell-ms':'dwellMs','navigation':'navigation'})[match[1]];
    opts[name]=Number(match[2]);
  }
  for(const [name,lo,hi] of [['cycles',1,20],['maxWallMinutes',1,120],['dwellMs',300,10000],['navigation',0,1]]){
    const n=opts[name];if(!Number.isSafeInteger(n)||n<lo||n>hi)throw Error(`${name} must be ${lo}–${hi}`);
  }
  return opts;
}
export function exactIsolatedPids(psOutput, binary) {
  const out=[];
  for(const line of String(psOutput).split('\n')){
    const match=line.trim().match(/^(\d+)\s+(.+)$/);
    if(match&&match[2].trim()===binary)out.push(Number(match[1]));
  }
  return out;
}
export function nativeStats(cycles) {
  const sorted=cycles.map(c=>c.elapsedMs).sort((a,b)=>a-b);
  const percent=p=>sorted[Math.max(0,Math.ceil(sorted.length*p)-1)];
  return {cycles:cycles.length,passed:cycles.filter(c=>c.ok).length,
    failed:cycles.filter(c=>!c.ok).length,medianMs:sorted.length?percent(.5):null,
    p95Ms:sorted.length?percent(.95):null,maxMs:sorted.at(-1)??null};
}

// macOS Accessibility returns radio values in positional order. A navigation
// step only counts as passed if exactly the requested, known radio is selected.
export function selectedNativeTab(names, values) {
  const labels=String(names).split(/,\s*/).map(x=>x.trim());
  const flags=String(values).split(/,\s*/).map(x=>x.trim());
  if(labels.length!==6 || flags.length!==6 ||
    labels.join('|')!=='Files|Preview|Live|Web|Multi|Terminal' ||
    flags.some(x=>x!=='true'&&x!=='false') || flags.filter(x=>x==='true').length!==1)
    throw Error('Native navigation tabs missing or selection ambiguous');
  return labels[flags.indexOf('true')];
}
