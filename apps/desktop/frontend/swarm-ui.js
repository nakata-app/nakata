import { parseBuilderArtifact, canStageBuilder } from "./swarm-builder.js";
import { signatureGraphLayout } from "./swarm-signature-layout.js";
import { SWARM_STORE, restoreSwarmSnapshot, saveSwarmSnapshot } from "./swarm-persistence.js";
import { canSendToCleanComposer, handoffMatchesConversation, canRecoverPendingRoute, swarmMessageFingerprint, assistantCountBeforeCurrentUser, nextQueuedAgent, chatgptConversationUrl, responseTracker, boundedAutoConfig } from "./swarm-autonomy.js";
import { createSwarm, activeSwarmPrompt, queuedFor, recordSwarmReply, recordBuilderCandidate, pauseSwarm, resumeSwarm, stopSwarm, addSwarmAgent, saveSwarmChat, addSwarmMemory, setSwarmRecalled, markSwarmMemorySynced, swarmReport, SWARM_ROLES } from "./swarm-engine.js";

const SVG_NS = "http://www.w3.org/2000/svg";
const STORE = SWARM_STORE;
export const SWARM_SELECTION_STORE="nakata.swarm.selected.v1";
export function readSwarmSelection(storage,state) {
  if(!state)return null;
  try {
    const saved=JSON.parse(storage.getItem(SWARM_SELECTION_STORE));
    if(saved?.sessionKey===state.sessionKey && state.agents.some(a=>a.id===saved.agentId))return saved.agentId;
  }catch{}
  return state.agents[0]?.id??null;
}
export function saveSwarmSelection(storage,state,agentId) {
  try {
    if(!state){storage.removeItem(SWARM_SELECTION_STORE);return;}
    storage.setItem(SWARM_SELECTION_STORE,JSON.stringify({sessionKey:state.sessionKey,agentId}));
  }catch{}
}
export function signatureAgentStatus(agent, queued, runStatus="running") {
  if(queued)return runStatus==="paused"?"Paused":"Queued";
  return agent.messageCount>0?"Responded":"No reply";
}
export function signatureAgentSummary(agent, queued, runStatus="running") {
  const replies=agent.messageCount;
  const status=signatureAgentStatus(agent,queued,runStatus);
  return `${status} · ${replies} ${replies===1?"reply":"replies"}`;
}
export function signatureVerificationSummary(state) {
  const candidate=state?.candidates?.at(-1);
  if(!candidate)return state?"No candidate · unverified":"No mission · unverified";
  const stage={"tester-pending":"Tester","reviewer-pending":"Reviewer"}[candidate.status];
  if(stage)return `${stage} ${state.status==="paused"?"paused":state.status==="running"?"pending":"interrupted"} · unverified`;
  const label={"staged-unverified":"Staged","tester-reported-unverified":"Tester reported","reviewed-unverified":"Review reported","blocked-no-tester":"Tester blocked","blocked-review-queue":"Review blocked"}[candidate.status];
  return `${label??"Status unknown"} · unverified`;
}
function makeSvg(tag,attrs={}) {
  const node=document.createElementNS(SVG_NS,tag);
  for (const [k,v] of Object.entries(attrs)) node.setAttribute(k,String(v));
  return node;
}
async function copyText(content) {
  try { await navigator.clipboard.writeText(content); return true; } catch { /* fallback for WKWebView */ }
  const field=document.createElement("textarea"); field.value=content;
  field.style.cssText="position:fixed;left:-9999px;top:-9999px";
  document.body.append(field);field.select();
  const ok=document.execCommand("copy");field.remove();return ok;
}
function restore() {
  try { return restoreSwarmSnapshot(localStorage.getItem(STORE)); }
  catch { return null; }
}
export function setupSwarmStudio({ openChat, getWebUrl, exit, invoke }) {
  const $=(id)=>document.getElementById(id);
  let state=restore(),info="";
  if (state && !state.sessionKey) state.sessionKey = `s${Date.now().toString(36)}`;
  let selected=readSwarmSelection(localStorage,state);
  let mnemonicsStatus = "checking", epoch=0, syncing=false;
  let resetArmed = false;
  let bridgeReady=false;
  let bridgeStatus="not tested";
  let autoWorking=false,autoGeneration=0;
  const webResults=new Map(),webWaiters=new Map();
  let webListenReady=Promise.resolve();
  let recallReady=Promise.resolve();
  const slots={ edges:$("swarm-edge-layer"), nodes:$("swarm-node-layer"),center:$("swarm-center-layer") };

  function save() {
    if(!saveSwarmSnapshot(localStorage,state)){
      // A persisted intent is essential to exactly-once recovery. If quota or
      // storage verification fails, stop autonomous delegation immediately.
      info="Local Swarm checkpoint failed. Autonomous work stopped; copy the audit before closing Nakata.";
      if(autoWorking){
        autoGeneration++;autoWorking=false;
        bridgeStatus="storage failure · autonomous stopped";
      }
    }else saveSwarmSelection(localStorage,state,selected);
  }
  const findAgent=()=>state?.agents.find(a=>a.id===selected);
  function positions() {
    const map=new Map();if (!state) return map;
    const n=state.agents.length;
    for(let i=0;i<n;i++){
      const ang=(-Math.PI/2)+(Math.PI*2*i/n);
      map.set(state.agents[i].id,{x:500+Math.cos(ang)*339,y:215+Math.sin(ang)*151});
    }
    return map;
  }
  function drawSignatureGraph() {
    const svg=$("swarm-network");
    const agents=state?.agents??[];
    const layout=signatureGraphLayout(agents);
    svg.setAttribute("viewBox",`0 0 ${layout.width} ${layout.height}`);
    svg.setAttribute("role","group");
    svg.setAttribute("aria-label","Agent network. Select an agent to inspect its assignment");
    svg.style.height="";
    svg.classList.add("signature-architecture");
    // The connector is a neutral system route, not a claim of completed work.
    slots.edges.append(makeSvg("path",{d:`M500 136 V${layout.gate.y}`,class:"swarm-sig-spine"}));
    const nodes=new Map(layout.nodes.map(p=>[p.id,p]));
    for(const p of layout.nodes){
      const top=p.y-p.height/2;
      slots.edges.append(makeSvg("path",{d:`M500 ${top-22} H${p.x} V${top}`,class:"swarm-sig-link"}));
    }
    const events=state?.events?.filter(e=>e.type==="handoff"&&nodes.has(e.from)&&nodes.has(e.to))??[];
    const shown=new Set();
    for(const event of events.slice(-24).reverse()){
      const route=`${event.from}:${event.to}`;
      if(shown.has(route))continue;
      shown.add(route);
      const a=nodes.get(event.from),b=nodes.get(event.to);
      const bend=Math.max(26,Math.abs(b.y-a.y)*.5);
      slots.edges.append(makeSvg("path",{d:`M${a.x} ${a.y} C${a.x} ${a.y-bend} ${b.x} ${b.y-bend} ${b.x} ${b.y}`,class:"swarm-network-edge active swarm-sig-handoff"}));
    }
    const addText=(parent,attrs,value)=>{
      const label=makeSvg("text",attrs);label.textContent=value;parent.append(label);
    };
    const c=layout.controller;
    const center=makeSvg("g",{class:"swarm-sig-controller"});
    center.append(makeSvg("rect",{x:c.x,y:c.y,width:c.width,height:c.height,rx:18}));
    center.append(makeSvg("circle",{cx:c.x+31,cy:c.y+46,r:13,class:"swarm-sig-controller-mark"}));
    center.append(makeSvg("path",{d:`M${c.x+25} ${c.y+46} h12 M${c.x+31} ${c.y+40} v12`,class:"swarm-sig-controller-glyph"}));
    addText(center,{x:c.x+55,y:c.y+37,class:"swarm-sig-kicker"},"CONTROL PLANE");
    addText(center,{x:c.x+55,y:c.y+65,class:"swarm-sig-center-name"},"Nakata Controller");
    slots.center.append(center);
    for(let i=0;i<agents.length;i++){
      const a=agents[i],p=layout.nodes[i],queued=Boolean(queuedFor(state,a.id));
      const summary=signatureAgentSummary(a,queued,state.status);
      const g=makeSvg("g",{class:`swarm-sig-agent ${queued?"queued":a.messageCount>0?"responded":"idle"} ${selected===a.id?"selected":""}`,role:"button",tabindex:0,"data-agent-id":a.id,"aria-pressed":selected===a.id,"aria-label":`${a.name}, ${summary}`});
      g.append(makeSvg("rect",{x:p.x-p.width/2,y:p.y-p.height/2,width:p.width,height:p.height,rx:15}));
      g.append(makeSvg("rect",{x:p.x-p.width/2-4,y:p.y-p.height/2-4,width:p.width+8,height:p.height+8,rx:19,class:"swarm-sig-focus-ring"}));
      g.append(makeSvg("rect",{x:p.x-p.width/2+17,y:p.y-26,width:43,height:43,rx:11,class:"swarm-sig-agent-icon"}));
      addText(g,{x:p.x-p.width/2+38.5,y:p.y+2,class:"swarm-sig-agent-index"},String(i+1).padStart(2,"0"));
      addText(g,{x:p.x-p.width/2+72,y:p.y-12,class:"swarm-sig-agent-name"},a.name);
      addText(g,{x:p.x-p.width/2+72,y:p.y+11,class:"swarm-sig-agent-meta"},summary);
      const pick=()=>{selected=a.id;saveSwarmSelection(localStorage,state,selected);$("swarm-agent-reply").value="";info=`${a.name} selected`;render();};
      g.addEventListener("click",pick);
      g.addEventListener("keydown",event=>{
        if(event.key==="Enter"||event.key===" "){event.preventDefault();pick();}
      });
      slots.nodes.append(g);
    }
    const gate=layout.gate;
    const g=makeSvg("g",{class:"swarm-sig-gate"});
    g.append(makeSvg("rect",{x:gate.x,y:gate.y,width:gate.width,height:gate.height,rx:18}));
    g.append(makeSvg("rect",{x:gate.x+20,y:gate.y+23,width:40,height:40,rx:11,class:"swarm-sig-gate-mark"}));
    g.append(makeSvg("path",{d:`M${gate.x+32} ${gate.y+43} h16`,class:"swarm-sig-gate-glyph"}));
    addText(g,{x:gate.x+76,y:gate.y+39,class:"swarm-sig-gate-title"},"Verification Gate");
    addText(g,{x:gate.x+76,y:gate.y+61,class:"swarm-sig-gate-subtitle"},signatureVerificationSummary(state));
    slots.center.append(g);
  }
  function drawGraph() {
    const focusedAgentId=slots.nodes.contains(document.activeElement)?document.activeElement.getAttribute("data-agent-id"):null;
    slots.edges.replaceChildren();slots.nodes.replaceChildren();slots.center.replaceChildren();
    if(document.documentElement.classList.contains("ui-signature")){
      drawSignatureGraph();
      if(focusedAgentId){
        for(const node of slots.nodes.children){
          if(node.getAttribute("data-agent-id")===focusedAgentId){node.focus({preventScroll:true});break;}
        }
      }
      return;
    }
    const svg=$("swarm-network");
    svg.classList.remove("signature-architecture");
    svg.setAttribute("viewBox","0 0 1000 440");
    svg.setAttribute("role","img");
    svg.setAttribute("aria-label","Interactive diagram of live agent assignments");
    svg.style.height="";
    const loc=positions();
    if(state){
      for(const a of state.agents){
        const p=loc.get(a.id);
        slots.edges.append(makeSvg("path",{d:`M500 215 L${p.x.toFixed(1)} ${p.y.toFixed(1)}`,class:"swarm-network-edge assigned"}));
      }
      const connections=state.events.filter(e=>e.type==="handoff"||e.type==="spawn"&&e.from!=="controller");
      for(const e of connections.slice(-30)) {
        const from=loc.get(e.from),to=loc.get(e.to);
        if(!from||!to)continue;
        slots.edges.append(makeSvg("path",{d:`M${from.x} ${from.y} L${to.x} ${to.y}`,class:"swarm-network-edge active"}));
      }
      for(let i=0;i<state.agents.length;i++){
        const a=state.agents[i],p=loc.get(a.id);
        const g=makeSvg("g",{class:`swarm-network-node ${queuedFor(state,a.id)?"queued":"responded"} ${selected===a.id?"selected":""}`,role:"button",tabindex:0,"data-agent-id":a.id,"aria-pressed":selected===a.id,"aria-label":`${a.name}, ${a.messageCount} replies`});
        g.append(makeSvg("circle",{cx:p.x,cy:p.y,r:27}));
        const idText=makeSvg("text",{x:p.x,y:p.y+5,class:"swarm-node-id"});idText.textContent=String(i+1).padStart(2,"0");g.append(idText);
        const title=makeSvg("text",{x:p.x,y:p.y+46,class:"swarm-node-name"});title.textContent=a.name;g.append(title);
        const meta=makeSvg("text",{x:p.x,y:p.y+59,class:"swarm-node-meta"});meta.textContent=`${a.messageCount} MESSAGES`;g.append(meta);
        const pick=()=>{selected=a.id;saveSwarmSelection(localStorage,state,selected);$("swarm-agent-reply").value="";info=`${a.name} selected`;render();};
        g.addEventListener("click",pick);g.addEventListener("keydown",e=>{if(e.key==="Enter"||e.key===" "){e.preventDefault();pick();}});
        slots.nodes.append(g);
      }
    }
    slots.center.append(makeSvg("circle",{cx:500,cy:215,r:57,class:"swarm-center-ring"}));
    slots.center.append(makeSvg("circle",{cx:500,cy:215,r:49,class:"swarm-center-circle"}));
    const text=makeSvg("text",{x:500,y:209,class:"swarm-center-name"});text.textContent="NAKATA";slots.center.append(text);
    const sub=makeSvg("text",{x:500,y:227,class:"swarm-center-sub"});sub.textContent=state?state.status.toUpperCase():"STANDBY";slots.center.append(sub);
    if(focusedAgentId){
      for(const node of slots.nodes.children){
        if(node.getAttribute("data-agent-id")===focusedAgentId){node.focus({preventScroll:true});break;}
      }
    }
  }
  function renderMemory() {
    const root=$("swarm-memory-list");root.replaceChildren();
    if(!state?.memory.length){const p=document.createElement("p");p.className="swarm-muted";p.textContent="No confirmed findings yet.";root.append(p);return;}
    for(const record of state.memory.slice(-8)){
      const el=document.createElement("div");el.className="swarm-memory-item";
      el.dataset.synced=String(record.synced===true);
      const content=document.createElement("span");content.textContent=record.text;
      const status=document.createElement("span");status.className="swarm-sync-label";
      status.textContent=record.synced?"● Mnemonics":"○ Pending sync";
      el.append(content,status);root.append(el);
    }
  }
  function renderRecalled() {
    const root=$("swarm-recalled-list");root.replaceChildren();
    for(const item of (state?.retrieved??[]).slice(0,8)){
      const el=document.createElement("div");el.className="swarm-recalled-note";
      el.textContent=`Mnemonics · Unverified · ${item.text}`;
      root.append(el);
    }
  }
  function renderActivity() {
    const root=$("swarm-activity");root.replaceChildren();
    if(!state){const p=document.createElement("p");p.className="swarm-muted";p.textContent="Events appear when real work is recorded.";root.append(p);return;}
    for(const event of state.events.slice(-15).reverse()){
      const row=document.createElement("div");row.className="swarm-activity-row";
      const dot=document.createElement("span");dot.className=`swarm-activity-dot ${event.type}`;
      const body=document.createElement("div");body.textContent=event.message;
      row.append(dot,body);root.append(row);
    }
  }
  function render() {
    const s=state,a=findAgent(),working=s?.status==="running",pending=a&&queuedFor(s,a.id), active=Boolean(working&&pending);
    $("swarm-status").textContent=s?.status.toUpperCase() ?? "STANDBY";
    $("swarm-count").textContent=`${String(s?.agents.length??0).padStart(2,"0")} / ${String(s?.limits.maxAgents??8).padStart(2,"0")}`;
    $("swarm-message-count").textContent=`${String(s?.messages.length??0).padStart(2,"0")} / ${s?.limits.maxMessages??60}`;
    const candidates=s?.candidates??[];
    const lastCandidate=candidates.at(-1);
    $("swarm-evaluation-status").textContent=lastCandidate
      ? `${candidates.length} ${candidates.length===1?"candidate":"candidates"} · ${signatureVerificationSummary(s)}`
      : signatureVerificationSummary(s);
    $("swarm-memory-count").textContent=`${String(s?.memory.length??0).padStart(2,"0")} NOTES`;
    $("swarm-network-hint").textContent=s?`${s.queue.length} queued · ${s.agents.length} agents`:"Waiting for mission";
    $("swarm-start").disabled=Boolean(s&&!["stopped","budget"].includes(s.status));
    $("swarm-mission").disabled=Boolean(s&&!["stopped","budget"].includes(s.status));
    $("swarm-pause").disabled=!s||!["running","paused"].includes(s.status);
    $("swarm-pause").textContent=s?.status==="paused"?"Resume":"Pause";
    $("swarm-stop").disabled=!s||!["running","paused"].includes(s.status);
    $("swarm-report").disabled=!s;
    $("swarm-spawn").disabled=!working||s.agents.length>=s.limits.maxAgents;
    $("swarm-memory-add").disabled=!s||!["running","paused","budget"].includes(s.status);
    $("swarm-builder-enabled").disabled=Boolean(s && !["stopped","budget"].includes(s.status));
    $("swarm-mnemonics-status").textContent=`Mnemonics · ${mnemonicsStatus}`;
    $("swarm-web-status").textContent=`WEB bridge · ${bridgeStatus}`;
    $("swarm-auto").dataset.running=String(autoWorking);
    $("swarm-auto").textContent=autoWorking?"● Autonomous running":"▶ Autonomous run";
    $("swarm-auto").disabled=autoWorking;
    $("swarm-start").disabled=autoWorking||Boolean(s&&!["stopped","budget"].includes(s.status));
    $("swarm-mnemonics-recall").disabled=!s||syncing;
    $("swarm-mnemonics-sync").disabled=!s||syncing||!s.memory.some(note=>note.synced!==true);
    $("swarm-agent-title").textContent=a?`${a.name} · ${a.id.split("-")[1]}`:"Select an agent";
    $("swarm-agent-state").textContent=a?signatureAgentStatus(a,Boolean(pending),s.status).toUpperCase():"IDLE";
    $("swarm-agent-goal").textContent=a?a.goal:"Click an agent node to inspect its assigned work.";
    $("swarm-agent-prompt").value=a?activeSwarmPrompt(s,a.id):"";
    $("swarm-copy").disabled=!active;
    $("swarm-open").disabled=!active;
    $("swarm-accept").disabled=!active;
    $("swarm-chat-url").disabled=!a;
    $("swarm-save-url").disabled=!a;
    $("swarm-capture-url").disabled=!a;
    $("swarm-agent-reply").disabled=!active;
    $("swarm-chat-url").value=a?.chatUrl??"";
    $("swarm-notice").textContent=info||(!a?"Only genuine replies create communication edges.":active?"Awaiting a real reply from this ChatGPT conversation.":"Select a queued agent to see its next assignment.");
    drawGraph();renderMemory();renderRecalled();renderActivity();
  }
  document.addEventListener("nakata-interface-change",()=>drawGraph());
  function notice(message){info=message;render();}
  function commit(next, message=""){
    resetArmed=false;
    $("swarm-reset").textContent="Reset";
    state=next; info=message;
    if(selected&&!state.agents.some(a=>a.id===selected))selected=state.agents[0]?.id??null;
    save();render();
  }
  async function healthCheck(){
    try{
      const result=await invoke("swarm_mnemonics_health",{});
      mnemonicsStatus=result?.status==="ok"?"connected":"unavailable";
    }catch{mnemonicsStatus="offline";}
    render();
  }
  async function recall(){
    const current=state, runEpoch=epoch;
    if(!current)return;
    mnemonicsStatus="recalling";render();
    try{
      const result=await invoke("swarm_mnemonics_retrieve",{query:current.mission});
      if(state!==current||epoch!==runEpoch)return;
      mnemonicsStatus="connected";
      commit(setSwarmRecalled(state,result),`Mnemonics retrieved ${(result?.results??[]).length} relevant entries (unverified).`);
    }catch(e){
      if(state!==current||epoch!==runEpoch)return;
      mnemonicsStatus="offline";notice(`Mnemonics recall unavailable: ${String(e).slice(0,110)}`);
    }
  }
  async function syncPending(){
    if(syncing||!state)return;
    syncing=true;render();
    const currentKey=state.sessionKey, runEpoch=epoch;
    let count=0,failed=0;
    for(const note of state.memory.filter(item=>item.synced!==true)) {
      if(epoch!==runEpoch||!state||state.sessionKey!==currentKey)break;
      try{
        const result=await invoke("swarm_mnemonics_save",{text:note.text,key:`${currentKey}_${note.id}`});
        if(epoch!==runEpoch||!state||state.sessionKey!==currentKey)break;
        if(!result?.canonical)throw Error("No canonical ingest acknowledgement");
        commit(markSwarmMemorySynced(state,note.id));count++;
      }catch{
        // A cold Mnemonics encoder can finish the canonical write after
        // the HTTP client gives up. Reconcile against the persisted exact
        // text before labeling the note failed; canonical keys make retry safe.
        let confirmed=false;
        try {
          const result=await invoke("swarm_mnemonics_retrieve",{query:note.text});
          confirmed=Boolean(result?.results?.some(row=>row?.text===note.text));
        }catch{ /* no evidence of a completed write: keep it locally pending */ }
        if(confirmed&&epoch===runEpoch&&state?.sessionKey===currentKey){
          commit(markSwarmMemorySynced(state,note.id));count++;
        } else {failed++;}
      }
    }
    syncing=false;
    mnemonicsStatus=failed?"sync failed":"connected";
    notice(failed?`Mnemonics: ${count} synced; ${failed} locally pending. Retry when service is ready.`:`Mnemonics confirmed ${count} saved notes.`);
  }
  async function stageBuilderReply(agentId,response) {
    if(!canStageBuilder(state,agentId))return state;
    const artifact=parseBuilderArtifact(response);
    const sessionKey=state.sessionKey;
    const receipt=await invoke("swarm_builder_stage",{
      sessionId:sessionKey,agentId,path:artifact.path,content:artifact.source,
    });
    if(!receipt?.stored || receipt.path!==artifact.path || receipt.bytes!==new TextEncoder().encode(artifact.source).length || state?.sessionKey!==sessionKey){
      throw Error("Native Builder write did not confirm the exact isolated artifact.");
    }
    return recordBuilderCandidate(state,agentId,receipt);
  }
  function mode(swarm){
    $("swarm-view").hidden=!swarm;$("multi-guided").hidden=swarm;
    $("swarm-mode").classList.toggle("active",swarm);
    $("guided-mode").classList.toggle("active",!swarm);
    $("swarm-mode").setAttribute("aria-pressed",String(swarm));
    $("guided-mode").setAttribute("aria-pressed",String(!swarm));
  }
  $("swarm-mode").addEventListener("click",()=>mode(true));
  $("guided-mode").addEventListener("click",()=>mode(false));
  $("swarm-close").addEventListener("click",exit);
  $("swarm-start").addEventListener("click",()=>{
    try {
      const result=createSwarm($("swarm-mission").value,{maxAgents:$("swarm-agents-limit").value,maxMessages:$("swarm-message-limit").value,builderEnabled:$("swarm-builder-enabled").checked});
      result.sessionKey=`s${Date.now().toString(36)}_${Math.random().toString(36).slice(2,10)}`;
      epoch++;selected=result.agents[0].id;$("swarm-agent-reply").value="";
      commit(result,"Collective created. Recalling relevant Mnemonics notes…");
      recallReady=recall();
    }catch(e){notice(e.message);$("swarm-mission").focus();}
  });
  $("swarm-pause").addEventListener("click",()=>{
    if(state.status==="running"&&autoWorking){autoGeneration++;autoWorking=false;}
    commit(state.status==="paused"?resumeSwarm(state):pauseSwarm(state),"Controller paused/resumed by operator.");
  });
  $("swarm-stop").addEventListener("click",()=>{
    autoGeneration++;autoWorking=false;
    commit(stopSwarm(state),"Stop All applied. A message already sent in ChatGPT cannot be unsent.");
  });
  $("swarm-reset").addEventListener("click",()=>{
    if(state?.status==="running"||state?.status==="paused"){
      if(!resetArmed){
        resetArmed=true;
        $("swarm-reset").textContent="Confirm reset";
        notice("Press Confirm reset again to delete the local session history. Stop All only stops controller routing; it cannot cancel already-sent ChatGPT replies.");
        return;
      }
    }
    resetArmed=false;
    $("swarm-reset").textContent="Reset";
    epoch++;autoGeneration++;autoWorking=false;state=null;selected=null;$("swarm-agent-reply").value="";info="Session reset locally";save();render();
  });
  $("swarm-copy").addEventListener("click",async()=>notice(await copyText(activeSwarmPrompt(state,selected))?"Assignment copied; paste it into this agent's ChatGPT conversation.":"Clipboard unavailable. Select the assignment text manually."));
  $("swarm-open").addEventListener("click",async()=>{
    const content=activeSwarmPrompt(state,selected);
    if(!content)return;
    const copied=await copyText(content);
    const url=findAgent()?.chatUrl||"https://chatgpt.com/";
    notice(copied?"Assignment copied; paste it in ChatGPT. Returning to Swarm will preserve your session.":"Opening ChatGPT; copy the instruction manually.");
    openChat(url);
  });
  $("swarm-accept").addEventListener("click",async()=>{
    try{
      const reply=$("swarm-agent-reply").value;
      const actor=selected;
      let next=await stageBuilderReply(actor,reply);
      if(state?.status!=="running" || !queuedFor(state,actor))throw Error("Assignment is no longer active.");
      next=recordSwarmReply(next,actor,reply);
      $("swarm-agent-reply").value="";
      selected=next.queue[0]?.agentId??actor;
      commit(next,next.status==="running"?"Real reply recorded; Builder candidate staged separately when applicable.":"Swarm paused by controller guard.");
    }catch(e){notice(e.message);}
  });
  $("swarm-save-url").addEventListener("click",()=>{
    try{commit(saveSwarmChat(state,selected,$("swarm-chat-url").value),"ChatGPT conversation linked to this agent.");}
    catch(e){notice(e.message);}
  });
  $("swarm-web-probe").addEventListener("click",async()=>{
    bridgeStatus="probing ChatGPT…";render();
    try {await invoke("swarm_web_probe",{});}
    catch(e){bridgeStatus=`unavailable: ${String(e).slice(0,90)}`;render();}
  });
  const eventApi=window.__TAURI__?.event;
  if(eventApi?.listen) {
    webListenReady=eventApi.listen("nakata://swarm-web-result",({payload})=>{
      try {
        const data=JSON.parse(payload.data);
        const waiter=webWaiters.get(payload.token);
        if(waiter){ webWaiters.delete(payload.token);waiter.resolve(data); }
        else {webResults.set(payload.token,data);if(webResults.size>12)webResults.delete(webResults.keys().next().value);}
        bridgeReady=data.kind==="probe"&&data.ready;
        bridgeStatus=data.kind==="probe"?`connected · ${data.count} replies · ${data.ready?"composer ready":"login needed"}`:
          data.kind==="sent"?"prompt submitted":data.kind==="error"?data.message:`${data.kind}`;
      }catch {bridgeStatus="invalid response";}
      render();
    }).catch(err=>{bridgeStatus=`events unavailable: ${String(err).slice(0,65)}`;render();});
  }

  async function webRequest(command,payload={}) {
    if(!eventApi?.listen) throw Error("Native web bridge events are unavailable");
    await webListenReady;
    const token=await invoke(command,payload);
    const immediate=webResults.get(token);
    if(immediate){webResults.delete(token);return immediate;}
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{
        webWaiters.delete(token);
        reject(Error("ChatGPT did not acknowledge the browser bridge request within 9 seconds"));
      },9000);
      webWaiters.set(token,{resolve:(data)=>{clearTimeout(timer);resolve(data);}});
    });
  }
  const wait=(ms)=>new Promise(resolve=>setTimeout(resolve,ms));
  const isCurrent=(id)=> autoGeneration===id&&state?.status==="running";

  async function autonomousLoop(id){
    const session=state?.sessionKey, started=Date.now();
    const limits=boundedAutoConfig({...state?.limits,maxRuntimeMinutes:Number($("swarm-runtime-limit").value)});
    const deadlineAt=Number(state?.autoRunDeadlineAt)||started+limits.maxRuntimeMs;
    const expired=()=>Date.now()>=deadlineAt;
    const stopAtDeadline=()=>{
      if(!isCurrent(id)||!expired())return false;
      autoGeneration++;autoWorking=false;
      bridgeStatus="experiment deadline reached · stopped";
      commit(stopSwarm(state),"RSI wall-clock deadline reached; no new handoffs permitted.");
      return true;
    };
    const guard=setInterval(stopAtDeadline,10000);
    const setStage=(label)=>{bridgeStatus=label;render();};
    try{
      await recallReady; // Include retrieved Mnemonics context before first agent prompt.
      if(!isCurrent(id)||state?.sessionKey!==session)return;
      while(isCurrent(id)&&state?.sessionKey===session){
        if(stopAtDeadline())break;
        const agentId=nextQueuedAgent(state);
        if(!agentId){throw Error("No pending agent assignment. Controller needs a new task before continuing.");}
        selected=agentId;
        const agent=state.agents.find(a=>a.id===agentId);
        const pending=state.pendingSend;
        // Reuse the exact frozen assignment after restart: newly recalled
        // Mnemonics notes must not change which already-sent message we seek.
        const assignment=pending?.assignment??activeSwarmPrompt(state,agentId);
        if(!assignment)throw Error("Agent assignment disappeared");
        if(pending && (pending.agentId!==agentId || pending.fingerprint!==swarmMessageFingerprint(assignment)))
          throw Error("An earlier ChatGPT submission is unresolved. Manual reconciliation required; no new message sent.");
        setStage(pending?`recovering ${agent.name} pending message…`:`opening ${agent.name} chat…`);
        if(pending && !chatgptConversationUrl(pending.targetConversation||agent.chatUrl))
          throw Error("Unresolved new-chat send: link the actual ChatGPT conversation before recovery. No duplicate message sent.");
        // A known, exact route can safely be reopened after app restart.
        // Never reopen the homepage for a pending submission.
        const target=pending ? pending.targetConversation||agent.chatUrl : agent.chatUrl||"https://chatgpt.com/";
        await invoke("swarm_web_navigate",{url:target});
        let ready=null;
        for(let i=0;i<16&&isCurrent(id);i++){
          await wait(1500);
          let probe;
          try{probe=await webRequest("swarm_web_probe");}catch{continue;}
          if(probe.kind==="error")throw Error(probe.message||"Web probe failed");
          if(probe.kind!=="probe"||!probe.ready)continue;
          // For pending submissions, preserve the current WEB conversation:
          // navigating to the homepage could erase our only delivery evidence.
          const same=pending ? canRecoverPendingRoute(probe,pending,agent.chatUrl) : agent.chatUrl ?
            chatgptConversationUrl(probe.url)===chatgptConversationUrl(agent.chatUrl) :
            (()=>{try{return new URL(probe.url).pathname==="/";}catch{return false;}})();
          if(same){ready=probe;break;}
        }
        if(!isCurrent(id)||stopAtDeadline())break;
        if(!ready)throw Error("ChatGPT never became ready; check login or connection in the WEB panel");
        let confirmation=handoffMatchesConversation(ready,assignment,agent.chatUrl)?ready:null;
        // Reopening a conversation after a timeout must not submit the same
        // prompt twice. Existing matching user turns can be reconciled.
        if(!confirmation){
          if(pending)throw Error("Previous send attempt remains unresolved. Inspect the existing ChatGPT conversation; no duplicate message sent.");
          if(!canSendToCleanComposer(ready))throw Error("WEB composer has an unsent draft. Inspect it before resuming; no duplicate submission made.");
          // Durable write-ahead intent: survive app closure or page navigation
          // before any attempt to post the message. A pending intent is never
          // resent without explicit operator reconciliation.
          const fingerprint=swarmMessageFingerprint(assignment);
          commit({...state,pendingSend:{agentId,fingerprint,assignment,targetConversation:chatgptConversationUrl(agent.chatUrl),attemptedAt:Date.now()}},
            `Pending ${agent.name} send; awaiting confirmation before retrying.`);
          // Fail closed if local storage did not durably accept this intent.
          // Without a verified write-ahead record, restarting the app could
          // silently submit the same assignment to a second ChatGPT chat.
          let durable=null;
          try {durable=JSON.parse(localStorage.getItem(STORE)||"null")?.pendingSend;}catch{}
          if(durable?.agentId!==agentId || durable.fingerprint!==fingerprint || durable.assignment!==assignment)
            throw Error("Local persistence failed before WEB send. No ChatGPT message submitted.");
          setStage(`submitting to ${agent.name}…`);
          try {
            const attempt=await webRequest("swarm_web_send",{prompt:assignment});
            if(attempt.kind!=="attempted")throw Error(attempt.message||"WEB rejected the send attempt");
          } catch(e) {
            // The new chat may have navigated before the ATTEMPT event arrived.
            // Do not retry the click; instead inspect the posted user message.
            setStage(`reconciling ${agent.name} chat navigation…`);
          }
          for(let i=0;i<22&&isCurrent(id);i++){
            await wait(1500);
            let probe;
            try {probe=await webRequest("swarm_web_probe");}catch{continue;}
            if(handoffMatchesConversation(probe,assignment,agent.chatUrl)){confirmation=probe;break;}
          }
        }
        if(!isCurrent(id)||stopAtDeadline())break;
        if(!confirmation)throw Error("Send is not confirmed in the ChatGPT user-message history. Paused without retrying.");
        let conversation=chatgptConversationUrl(confirmation.url);
        if(!conversation)throw Error("ChatGPT did not produce a valid conversation URL after submission.");
        // Persist immediately, BEFORE waiting on a potentially slow answer.
        // Any later resume will revisit /c/<id> instead of creating a new chat.
        const linked=saveSwarmChat({...state,pendingSend:null},agentId,conversation);
        commit(linked,`Confirmed ${agent.name} user message in ${conversation}; awaiting answer.`);
        const priorCount=assistantCountBeforeCurrentUser(confirmation,Number(ready.count)||0);
        const track=responseTracker(priorCount,{conversation,assignment});
        const deadline=Date.now()+limits.maxAgentWaitMs;
        let answer="";
        while(isCurrent(id)&&Date.now()<deadline){
          await wait(limits.probeIntervalMs);
          let probe;
          try{probe=await webRequest("swarm_web_probe");}catch{continue;}
          if(probe.kind==="error")throw Error(probe.message||"ChatGPT response probe error");
          const completed=track(probe);
          setStage(`${agent.name} · ${probe.count??0} reply(s) · ${probe.stop?"generating":"observing"}`);
          if(completed){answer=completed;conversation=chatgptConversationUrl(probe.url);break;}
        }
        if(!isCurrent(id)||stopAtDeadline())break;
        if(!answer)throw Error(`Agent ${agent.name} timed out without a stable completed response`);
        let next=await stageBuilderReply(agentId,answer);
        if(!isCurrent(id)||state?.sessionKey!==session)break;
        if(conversation) next=saveSwarmChat(next,agentId,conversation);
        next=recordSwarmReply(next,agentId,answer);
        selected=next.queue[0]?.agentId??agentId;
        commit(next,`Autonomous: ${agent.name} replied. Recorded ${next.messages.length}/${next.limits.maxMessages} messages; next agent queued.`);
        if(next.status!=="running")break;
        await wait(1800);
      }
    }catch(err){
      if(isCurrent(id))commit(pauseSwarm(state),`Autonomous paused: ${String(err?.message??err).slice(0,190)}. Review WEB and resume explicitly.`);
    }finally{
      clearInterval(guard);
      // A superseded loop must not clear the status of a new run.
      if(autoGeneration===id){
        autoWorking=false;
        bridgeStatus=state?.status==="budget"?"message budget reached":"autonomous idle";
        render();
      }
    }
  }
  $("swarm-auto").addEventListener("click",()=>{
    if(autoWorking)return;
    try{
      if(!state||["stopped","budget"].includes(state.status)) $("swarm-start").click();
      if(!state)return;
      if(state.status==="paused")commit(resumeSwarm(state),"Autonomous resumed by operator");
      if(state.status!=="running")throw Error("Start or resume the swarm first");
      const requested=boundedAutoConfig({...state.limits,maxRuntimeMinutes:Number($("swarm-runtime-limit").value)});
      if(!state.autoRunDeadlineAt){
        const began=Date.now();
        commit({...state,autoRunStartedAt:began,autoRunDeadlineAt:began+requested.maxRuntimeMs,
          autoRunMinutes:requested.maxRuntimeMs/60000},"Autonomous experiment started; time limit fixed for this session.");
      }
      if(Date.now()>=state.autoRunDeadlineAt){
        commit(stopSwarm(state),"Experiment deadline already passed. Create a new collective for a new run.");
        return;
      }
      autoGeneration++;
      autoWorking=true;
      const id=autoGeneration;
      notice("Autonomous WEB relay starting. Pause or Stop All interrupts further handoffs.");
      void autonomousLoop(id);
    }catch(err){notice(String(err?.message??err));}
  });
  $("swarm-capture-url").addEventListener("click",async()=>{
    try{
      const url=await getWebUrl();
      commit(saveSwarmChat(state,selected,url),"Current WEB ChatGPT conversation linked.");
    }catch(e){notice(e.message);}
  });
  $("swarm-spawn").addEventListener("click",()=>{
    try{const next=addSwarmAgent(state,$("swarm-new-role").value,"Operator-approved specialist");selected=next.agents.at(-1).id;commit(next,"Specialist added within agent budget.");}
    catch(e){notice(e.message);}
  });
  $("swarm-memory-add").addEventListener("click",()=>{
    try{
      const next=addSwarmMemory(state,$("swarm-memory-input").value);
      $("swarm-memory-input").value="";
      commit(next,"Finding saved locally. Synchronizing with Mnemonics…");
      void syncPending();
    }catch(e){notice(e.message);}
  });
  $("swarm-mnemonics-recall").addEventListener("click",()=>{recallReady=recall();});
  $("swarm-mnemonics-sync").addEventListener("click",()=>{void syncPending();});
  $("swarm-memory-input").addEventListener("keydown",e=>{if(e.key==="Enter"){$("swarm-memory-add").click();}});
  $("swarm-report").addEventListener("click",async()=>notice(await copyText(swarmReport(state))?"Audit report copied to clipboard.":"Clipboard unavailable. Audit could not be copied."));
  if(state){
    $("swarm-mission").value=state.mission;
    $("swarm-agents-limit").value=String(state.limits.maxAgents);
    $("swarm-message-limit").value=String(state.limits.maxMessages);
    if(state.autoRunMinutes)$("swarm-runtime-limit").value=String(state.autoRunMinutes);
    $("swarm-builder-enabled").checked=state.builderEnabled===true;
    info=state.pendingSend ? "A previous WEB send is unresolved: inspect the open ChatGPT conversation before resuming. It will not resend automatically." :
      "Previous local session restored in PAUSED state. Resume explicitly to continue.";
  }
  mode(true);render();
  void healthCheck();
}
