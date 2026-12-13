import {test,expect} from "bun:test";
import {SWARM_SELECTION_STORE,readSwarmSelection,saveSwarmSelection} from "./swarm-ui.js";

function fixture(){
  const map=new Map();
  return {map,storage:{getItem:key=>map.get(key)??null,setItem:(key,value)=>map.set(key,value),removeItem:key=>map.delete(key)}};
}

test("selected agent survives a restart only for its original mission",()=>{
  const {map,storage}=fixture();
  const mission={sessionKey:"mission-a",agents:[{id:"agent-1"},{id:"agent-2"}]};
  saveSwarmSelection(storage,mission,"agent-2");
  expect(readSwarmSelection(storage,mission)).toBe("agent-2");
  expect(readSwarmSelection(storage,{...mission,sessionKey:"mission-b"})).toBe("agent-1");
  expect(readSwarmSelection(storage,{...mission,agents:[{id:"agent-1"}]})).toBe("agent-1");
  saveSwarmSelection(storage,null,null);
  expect(map.has(SWARM_SELECTION_STORE)).toBe(false);
});

test("invalid or unavailable selection storage leaves the mission usable",()=>{
  const mission={sessionKey:"mission-a",agents:[{id:"agent-1"}]};
  expect(readSwarmSelection({getItem:()=>"{"},mission)).toBe("agent-1");
  expect(readSwarmSelection({getItem:()=>{throw Error("denied");}},mission)).toBe("agent-1");
  expect(()=>saveSwarmSelection({setItem:()=>{throw Error("denied");}},mission,"agent-1")).not.toThrow();
  expect(readSwarmSelection(null,null)).toBeNull();
});
