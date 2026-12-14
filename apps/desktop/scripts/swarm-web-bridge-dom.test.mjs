/** Execute the exact page-local JS extracted from the Tauri Rust WEB bridge
 * against a deterministic ChatGPT-like DOM. No network or real message sends.
 */
import {test,expect} from "bun:test";
import {readFileSync} from "node:fs";
import {runInNewContext} from "node:vm";
const rust=readFileSync(new URL("../src-tauri/src/swarm_web_bridge.rs",import.meta.url),"utf8");
const scripts=[...rust.matchAll(/let script = format!\(r#"([\s\S]*?)"#\);/g)].map(m=>m[1]);
if(scripts.length!==2)throw Error("Expected exactly the probe and send scripts in native bridge");
const [probeSource,sendSource]=scripts;
function compiled(source,content=""){
  // Match Rust's format! escapes for literal JS braces without modifying code.
  return source.replaceAll("{token}","23").replaceAll("{value}",JSON.stringify(content))
    .replaceAll("{{","{").replaceAll("}}","}");
}
function fakeDom({draft="",sendButton=true,streaming=false,lastUser="",lastAssistant=""}={}){
  const events=[];let clicked=0;
  const editor={isContentEditable:true,innerText:draft,textContent:draft,focus(){},dispatchEvent(){},
    closest(){return scope;}};
  const button={disabled:false,type:"submit",
    getAttribute:k=>k==="data-testid"?"send-button":null,
    getBoundingClientRect:()=>({width:24,height:24}),click(){clicked++;}};
  const scope={querySelectorAll:()=>sendButton?[button]:[]};
  const turns=[];
  if(lastUser)turns.push({innerText:lastUser,textContent:lastUser,
    getAttribute:()=> "user"});
  if(lastAssistant)turns.push({innerText:lastAssistant,textContent:lastAssistant,
    getAttribute:()=> "assistant"});
  const answer=lastAssistant?{innerText:lastAssistant, textContent:lastAssistant,
    closest:()=>null}:null;
  const document={
    querySelector:q=>q.includes("prompt-textarea")?editor:q.includes("stop-button")&&streaming?{}:null,
    querySelectorAll:q=>q==="[data-message-author-role]"?turns:
      q==="[data-message-author-role=\"assistant\"]"&&answer?[answer]:
      q===".markdown"&&answer?[answer]:[],
    createRange:()=>({selectNodeContents(){}}),
    execCommand:(_cmd,_unused,content)=>{editor.innerText=String(content);editor.textContent=String(content);return true;}
  };
  const location={href:"https://chatgpt.com/c/frozen",assign(url){events.push(JSON.parse(new URL(url).searchParams.get("data")));}};
  const ctx={location,document,
    window:{getSelection:()=>({removeAllRanges(){},addRange(){}})},
    InputEvent:class{},
    setTimeout:fn=>fn(),
    URL, Math, String};
  return {ctx,events,editor,get clicked(){return clicked}};
}
function execute(source,ctx){
  runInNewContext(compiled(source,"Builder review: verify exact safe handoff"),ctx,{timeout:1200});
}
test("native WEB probe reports actual last user fingerprint and completed answer",()=>{
  const f=fakeDom({lastUser:"Builder review: verify exact safe handoff",lastAssistant:"Independent findings"});
  execute(probeSource,f.ctx);
  expect(f.events).toHaveLength(1);
  expect(f.events[0].kind).toBe("probe");
  expect(f.events[0].last).toBe("Independent findings");
  expect(f.events[0].postUserReplies).toBe(1);
  expect(f.events[0].lastUserFingerprint).toMatch(/^\d+:[a-f0-9]+$/);
});
test("native send reports ATTEMPT only after one positively identified click",()=>{
  const f=fakeDom();
  execute(sendSource,f.ctx);
  expect(f.clicked).toBe(1);
  expect(f.events.map(x=>x.kind)).toEqual(["attempted"]);
});
test("native send never clicks over a draft or while previous reply streams",()=>{
  for(const cfg of [{draft:"Human message in progress"},{streaming:true}]){
    const f=fakeDom(cfg);execute(sendSource,f.ctx);
    expect(f.clicked).toBe(0);
    expect(f.events.at(-1)?.kind).toBe("error");
  }
});
test("native send never clicks an ambiguous or absent send button",()=>{
  const f=fakeDom({sendButton:false});
  execute(sendSource,f.ctx);
  expect(f.clicked).toBe(0);
  expect(f.editor.innerText).toContain("Builder review:");
  expect(f.events[0].kind).toBe("error");
  expect(f.events[0].message).toMatch(/button/i);
});
