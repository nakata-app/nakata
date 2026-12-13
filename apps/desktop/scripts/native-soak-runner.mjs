#!/usr/bin/env bun
/** Native M12 smoke: a real signed Nakata.app copy with its OWN bundle ID.
 * No focus switching, no ChatGPT messages, no model calls, no source writes.
 * App receives a unique isolated macOS bundle identity. Never kills main app.
 */
import {execFileSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,rmSync,writeFileSync,existsSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {performance} from 'node:perf_hooks';
import {parseNativeSoakOptions,exactIsolatedPids,nativeStats,selectedNativeTab} from './native-soak-core.mjs';
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const run=(cmd,args,timeout=15000)=>execFileSync(cmd,args,{encoding:'utf8',timeout,stdio:['ignore','pipe','pipe']}).trim();
const frontend=()=>run('/usr/bin/osascript',['-e','tell application "System Events" to get name of first application process whose frontmost is true'],7000);
const listProcesses=()=>run('/bin/ps',['ax','-o','pid=,command='],8000);
const safeChild=(pid,binary)=>pid&&exactIsolatedPids(listProcesses(),binary).includes(pid);
const namedApp='/Applications/Nakata.app';
const opts=parseNativeSoakOptions(process.argv.slice(2));
const outputDir=join(homedir(),'.cache','nakata');
mkdirSync(outputDir,{recursive:true});
const stamp=new Date().toISOString().replace(/[:.]/g,'-');
const reportPath=join(outputDir,`m12-native-isolated-${stamp}.json`);
const temp=mkdtempSync(join(outputDir,'native-tauri-soak-'));
const app=join(temp,'Nakata-Soak.app');
const binary=join(app,'Contents','MacOS','nakata-desktop');
const identity='com.nakata.desktop.m12soak'+String(process.pid);
const originalBinary=join(namedApp,'Contents','MacOS','nakata-desktop');
const productionPids=exactIsolatedPids(listProcesses(),originalBinary);
const report={schema:'m12-native-tauri-soak-v1',start:new Date().toISOString(),
  options:opts,originalBundle:namedApp,isolatedBundleIdentifier:identity,
  productionPids,coverage:['real signed Tauri app launch','native window accessibility','WKWebView AXWebArea ready','actual frontend buttons hydrated','foreground preservation','isolated exact-PID termination',...(opts.navigation?['AX-driven WEB → MULTI → Preview native navigation']:[])],
  notCovered:[...(opts.navigation?[]:['WEB/MULTI native AX tab selection']),'ChatGPT network handoff','persistent localStorage contents','full app restart with pending agent reply'],
  cycles:[],summary:null,status:'running',reason:''};
let pid=null;
function stopOwned(){
  if(!pid)return;
  try{if(safeChild(pid,binary))process.kill(pid,'SIGTERM');}catch{}
}
async function reap(){
  if(!pid)return;
  stopOwned();
  for(let i=0;i<20;i++){if(!safeChild(pid,binary)){pid=null;return true;}await sleep(150);}
  if(safeChild(pid,binary))process.kill(pid,'SIGKILL');
  for(let i=0;i<10;i++){if(!safeChild(pid,binary)){pid=null;return true;}await sleep(150);}
  return false;
}
async function oneCycle(n,end){
  const started=performance.now();
  const record={index:n,ok:false,elapsedMs:0,window:'',webView:'',frontendReady:false,navigation:[],focusUnchanged:false,rssKb:0,terminated:false,reason:''};
  const before=frontend();
  try{
    run('/usr/bin/open',['-gj','-n',app],8000);
    for(let j=0;j<24;j++){
      const matches=exactIsolatedPids(listProcesses(),binary);
      if(matches.length>1)throw Error('Multiple isolated app processes detected; refusing ambiguous actions');
      if(matches.length===1){pid=matches[0];break;}
      if(performance.now()>end)throw Error('Global wall-clock limit reached');
      await sleep(350);
    }
    if(!pid)throw Error('Isolated application process did not start');
    for(let j=0;j<15;j++){
      if(!safeChild(pid,binary))throw Error('Isolated Tauri process exited before window became ready');
      try{
        const win=run('/usr/bin/osascript',['-e',`tell application "System Events" to tell (first process whose unix id is ${pid}) to get {name,role} of first window`],7000);
        const area=run('/usr/bin/osascript',['-e',`tell application "System Events" to tell (first process whose unix id is ${pid}) to get role of first UI element of first scroll area of first group of first group of first window`],7000);
        if(win.includes('Nakata')&&win.includes('AXWindow')&&area==='AXWebArea'){
          const buttons=run('/usr/bin/osascript',['-e',`tell application "System Events" to tell (first process whose unix id is ${pid}) to get name of every button of first group of first group of first UI element of first scroll area of first group of first group of first window`],7000);
          if(buttons.includes('Chat')&&buttons.includes('Coding')){
            record.window=win;record.webView=area;record.frontendReady=true;break;
          }
        }
      }catch{}
      await sleep(300);
    }
    if(!record.frontendReady)throw Error('Native WKWebView frontend did not expose hydrated Chat/Coding controls');
    if(opts.navigation===1){
      const appEl=`tell application "System Events" to tell (first process whose unix id is ${pid}) to `;
      const root='first group of first UI element of first scroll area of first group of first group of first window';
      const tabEl=`first tab group of last group of ${root}`;
      const selected=()=>selectedNativeTab(
        run('/usr/bin/osascript',['-e',`${appEl}get name of every radio button of ${tabEl}`],7000),
        run('/usr/bin/osascript',['-e',`${appEl}get value of every radio button of ${tabEl}`],7000));
      let coding=false;
      for(let attempt=0;attempt<10;attempt++){
        try{
          run('/usr/bin/osascript',['-e',`${appEl}click button "Coding" of first group of ${root}`],7000);
          await sleep(300);
          selected();coding=true;break;
        }catch{await sleep(250);}
      }
      if(!coding)throw Error('Coding native workspace / AX tab group did not become accessible');
      for(const name of ['Multi','Web','Multi','Preview']){
        let passed=false;
        for(let attempt=0;attempt<5;attempt++){
          try{
            run('/usr/bin/osascript',['-e',`${appEl}click radio button "${name}" of ${tabEl}`],7000);
            await sleep(300);
            if(selected()===name){passed=true;record.navigation.push(name);break;}
          }catch{}
          await sleep(300);
        }
        if(!passed)throw Error(`Native ${name} tab activation was not verifiable`);
        if(!safeChild(pid,binary))throw Error('Isolated native process died during tab navigation');
        if(performance.now()>end)throw Error('Global wall-clock limit reached during native navigation');
      }
    }
    await sleep(opts.dwellMs);
    record.focusUnchanged=frontend()===before;
    if(!record.focusUnchanged)throw Error('Isolated native app stole foreground (or user changed focus during cycle)');
    if(!safeChild(pid,binary))throw Error('Isolated app crashed during dwell');
    try{record.rssKb=Number(run('/bin/ps',['-p',String(pid),'-o','rss='],3000))||0;}catch{}
    record.terminated=await reap();
    if(!record.terminated)throw Error('Isolated native app did not terminate promptly');
    if(!productionPids.every(p=>safeChild(p,originalBinary)))throw Error('Previously running installed Nakata app was interrupted');
    record.ok=true;
  }catch(e){record.reason=String(e.message??e).slice(0,350);await reap();}
  record.elapsedMs=Math.round(performance.now()-started);
  return record;
}
const end=performance.now()+opts.maxWallMinutes*60000;
try{
  if(process.platform!=='darwin')throw Error('macOS required');
  if(!existsSync(originalBinary))throw Error('Installed Nakata.app is missing');
  run('/usr/bin/ditto',[namedApp,app],30000);
  const plist=join(app,'Contents','Info.plist');
  run('/usr/libexec/PlistBuddy',['-c',`Set :CFBundleIdentifier ${identity}`,plist]);
  run('/usr/libexec/PlistBuddy',['-c','Add :LSUIElement bool true',plist]);
  run('/usr/bin/codesign',['--force','--deep','--sign','-',app],25000);
  run('/usr/bin/codesign',['--verify','--deep','--strict',app],25000);
  for(let i=1;i<=opts.cycles;i++){
    if(performance.now()>end)throw Error('Overall wall-clock limit reached');
    const entry=await oneCycle(i,end);report.cycles.push(entry);
    console.log(`native-soak ${i}/${opts.cycles}: ${entry.ok?'PASS':'FAIL'} ${entry.elapsedMs}ms ${entry.reason}`);
    if(!entry.ok){report.reason=entry.reason;break;}
  }
  report.summary=nativeStats(report.cycles);
  report.status=report.summary.passed===opts.cycles?'passed':'failed';
}catch(e){report.status='failed';report.reason=String(e.message??e).slice(0,350);report.summary=nativeStats(report.cycles);}
finally{
  await reap();
  report.end=new Date().toISOString();
  writeFileSync(reportPath,JSON.stringify(report,null,2)+'\n');
  // This unique directory only contains our duplicate app. Never remove any
  // installed application, real user data or unrecognized paths.
  if(temp.startsWith(join(outputDir,'native-tauri-soak-')))rmSync(temp,{recursive:true,force:true});
  console.log(`native-soak status=${report.status}, report=${reportPath}`);
}
if(report.status!=='passed')process.exitCode=1;
