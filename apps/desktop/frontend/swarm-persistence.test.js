import { describe, test, expect } from "bun:test";
import { createSwarm, activeSwarmPrompt } from "./swarm-engine.js";
import { SWARM_STORE, restoreSwarmSnapshot, saveSwarmSnapshot } from "./swarm-persistence.js";
import { swarmMessageFingerprint } from "./swarm-autonomy.js";

describe("restart-safe Swarm storage",()=>{
  test("reopens the same mission paused without forgetting a pending send",()=>{
    const state=createSwarm("Review reproducible WEB bridge delivery");
    state.sessionKey="session-persistent";
    const assignment=activeSwarmPrompt(state,"agent-1");
    state.pendingSend={agentId:"agent-1",assignment,
      fingerprint:swarmMessageFingerprint(assignment),targetConversation:"https://chatgpt.com/c/pinned"};
    const storage=new Map();
    const store={setItem:(k,v)=>storage.set(k,v),getItem:k=>storage.get(k),removeItem:k=>storage.delete(k)};
    expect(saveSwarmSnapshot(store,state)).toBe(true);
    const first=restoreSwarmSnapshot(store.getItem(SWARM_STORE));
    const second=restoreSwarmSnapshot(JSON.stringify(first));
    expect(first.status).toBe("paused");
    expect(second.status).toBe("paused");
    expect(second.sessionKey).toBe(state.sessionKey);
    expect(second.queue).toEqual(state.queue);
    expect(second.pendingSend).toEqual(state.pendingSend);
    expect(second.messages).toEqual([]);
  });
  test("valid 4MB+ session history survives restore rather than silently disappearing",()=>{
    const state=createSwarm("Long, bounded multi-agent experiment");
    state.messages=Array.from({length:225},(_,i)=>({id:`m${i+1}`,agentId:"agent-1",from:"agent-2",text:"a".repeat(16000)}));
    const raw=JSON.stringify(state);
    expect(raw.length).toBeGreaterThan(3500000);
    expect(restoreSwarmSnapshot(raw)?.messages).toHaveLength(225);
  });
  test("bad versions, malformed sessions and extreme payloads fail closed",()=>{
    expect(restoreSwarmSnapshot('{"version":2}')).toBeNull();
    expect(restoreSwarmSnapshot('not-json')).toBeNull();
    expect(restoreSwarmSnapshot(JSON.stringify({version:1,agents:[],queue:[],events:[]}))).toBeNull();
    expect(restoreSwarmSnapshot("x".repeat(11_000_000))).toBeNull();
  });
  test("failed durable writes are detected without claiming success",()=>{
    const state=createSwarm("Protect a pending handoff");
    const broken={setItem(){throw Error("Storage quota exceeded");},getItem(){return null;}};
    expect(saveSwarmSnapshot(broken,state)).toBe(false);
    const lying={setItem(){},getItem(){return "outdated";}};
    expect(saveSwarmSnapshot(lying,state)).toBe(false);
  });
});
