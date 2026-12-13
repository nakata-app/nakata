#!/usr/bin/env bun
/** Bounded repeated *headless Chrome harness* regression run.
 * This is NOT a native WKWebView soak or a model/agent autonomy test.
 * Writes a machine-readable report and stops on first regression.
 */
import {spawnSync} from 'node:child_process';
import {mkdirSync,writeFileSync} from 'node:fs';
import {join,dirname,resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {evaluateSoakRun,summaryStats,validateSoakOptions} from './soak-core.mjs';
const appDir=resolve(import.meta.dir,'..');
let options;
try {
 const {values}=parseArgs({options:{cycles:{type:'string',default:'3'},'max-wall-minutes':{type:'string',default:'15'},'baseline-pass':{type:'string',default:'215'},report:{type:'string'}}});
 options=validateSoakOptions({cycles:values.cycles,maxWallMinutes:values['max-wall-minutes'],baselinePass:values['baseline-pass']});
 options.report=values.report ? resolve(values.report) : join(appDir,'dist','soak-report.json');
}catch(e){console.error(e.message);process.exit(2);}
const deadline=Date.now()+options.maxWallMinutes*60_000;
const started=new Date().toISOString(),runs=[];
let result='pass';
for(let index=1;index<=options.cycles;index++) {
 const remaining=deadline-Date.now();
 if(remaining<=5000){result='wall-clock limit exceeded';break;}
 const before=Date.now();
 const proc=spawnSync('bun',['frontend/run-harness.mjs'],{cwd:appDir,encoding:'utf8',
   timeout:Math.min(180_000,remaining),maxBuffer:8*1024*1024,env:{...process.env}});
 const output=`${proc.stdout||''}\n${proc.stderr||''}`;
 const run=evaluateSoakRun({elapsedMs:Date.now()-before,exitCode:proc.status,
   output,baselinePass:options.baselinePass,timedOut:proc.error?.code==='ETIMEDOUT'});
 const failingChecks=output.split(/\r?\n/).filter(line=>/^FAIL\b/.test(line)).slice(0,40).map(line=>line.slice(0,500));
 runs.push({cycle:index,...run,...(!run.ok?{failingChecks}: {})});
 console.log(`cycle ${index}/${options.cycles}: ${run.ok?'PASS':'FAIL'} · ${run.passed} passed / ${run.failed} failed · ${run.elapsedMs} ms`);
 if(!run.ok){console.error(run.reason);for(const line of failingChecks)console.error(line);result='regression';break;}
}
if(runs.length<options.cycles&&result==='pass')result='incomplete';
const report={schema:'nakata-desktop-headless-soak-v1',method:'headless Chrome frontend harness repeated',
 nativeWebviewSoak:false,started,finished:new Date().toISOString(),requestedCycles:options.cycles,
 baselinePass:options.baselinePass,maxWallMinutes:options.maxWallMinutes,
 verdict:result,statistics:summaryStats(runs),runs};
mkdirSync(dirname(options.report),{recursive:true});
writeFileSync(options.report,JSON.stringify(report,null,2)+'\n');
console.log(`report: ${options.report}\nverdict: ${result}`);
if(result!=='pass')process.exit(1);
