import {mkdtempSync,existsSync,readFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {pathToFileURL} from "node:url";

const pagePath = process.env.NAKATA_HARNESS_PAGE;
if (!pagePath) throw new Error("NAKATA_HARNESS_PAGE must identify the built harness");
const chromePath=process.env.CHROME_BIN ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const profile=mkdtempSync(join(tmpdir(),"nakata-gptweb-cdp-"));
const proc=Bun.spawn([chromePath,"--headless=new","--disable-gpu","--no-first-run","--no-default-browser-check","--remote-debugging-port=0","--remote-allow-origins=*","--window-size=1280,820",`--user-data-dir=${profile}`,"about:blank"],{stdout:"ignore",stderr:"ignore"});
let ws=null;
const started=Date.now();
const sleep=(n)=>new Promise(r=>setTimeout(r,n));
const fail=(m)=>{throw new Error(m)};
const pending=new Map();
let serial=0;
try {
 const active=join(profile,"DevToolsActivePort");
 for(let i=0;i<130 && !existsSync(active);i++) await sleep(100);
 if(!existsSync(active)) fail("Chrome did not start DevTools");
 const [port]=readFileSync(active,"utf8").trim().split("\n");
 const list=await fetch(`http://127.0.0.1:${port}/json/list`).then(x=>x.json());
 const target=list.find(x=>x.type==="page");
 if(!target) fail("No page target");
 ws=new WebSocket(target.webSocketDebuggerUrl);
 await new Promise((resolve,reject)=>{ws.addEventListener("open",resolve,{once:true});ws.addEventListener("error",reject,{once:true})});
 ws.addEventListener("message",ev=>{
  const msg=JSON.parse(String(ev.data));
  if(msg.id!==undefined && pending.has(msg.id)){
   const {resolve,reject}=pending.get(msg.id);pending.delete(msg.id);
   if(msg.error) reject(new Error(JSON.stringify(msg.error)));else resolve(msg.result);
  }
 });
 const send=(method,params={})=>new Promise((resolve,reject)=>{
  const id=++serial;pending.set(id,{resolve,reject});
  ws.send(JSON.stringify({id,method,params}));
 });
 await send("Page.enable");
 await send("Runtime.enable");
 const url=pathToFileURL(pagePath).href;
 await send("Page.navigate",{url});
 let report=null,lastURL="";
 for(let i=0;i<200;i++){
   await sleep(350);
   const r=await send("Runtime.evaluate",{expression:"({report:document.getElementById('harness-report')?.textContent??null,url:location.href,title:document.title})",returnByValue:true});
   const result=r?.result?.value??{};
   lastURL=result.url??lastURL;
   if(result.report!==null && result.report!==undefined){report=result.report;break;}
 }
 console.log("BROWSER","CHROME_CDP_HEADLESS","ELAPSED_MS",Date.now()-started,"URL",lastURL);
 if(report===null)fail("Harness report did not finish in bounded wait");
 const lines=report.split("\n");
 const fails=lines.filter(l=>l.startsWith("FAIL"));
 const passes=lines.filter(l=>l.startsWith("PASS"));
 console.log("HARNESS_PASS",passes.length,"HARNESS_FAIL",fails.length);
 for(const line of fails) console.log(line.slice(0,450));
 console.log("RESULT",fails.length?"FAIL":"PASS");
 await send("Browser.close").catch(()=>{});
 process.exitCode=fails.length?1:0;
}catch(e){console.log("CDP_ERROR",String(e));process.exitCode=2;}
finally{
 ws?.close();
 try{proc.kill("SIGTERM")}catch{}
 await sleep(150);
 // Test-owned temporary profile only; no user data or app touched.
 try{rmSync(profile,{recursive:true,force:true})}catch{}
}
