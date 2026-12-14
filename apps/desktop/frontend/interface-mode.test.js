import {describe,test,expect} from "bun:test";
import {INTERFACE_KEY,readInterfaceMode,paintInterfaceMode,setupInterfaceMode} from "./interface-mode.js";
function fixture(value=null){
 const map=new Map(value===null?[]:[[INTERFACE_KEY,value]]);
 const storage={getItem:key=>map.get(key)??null,setItem:(key,v)=>map.set(key,v)};
 const classes=new Set();const dataset={};
 const root={dataset,classList:{toggle:(c,on)=>on?classes.add(c):classes.delete(c)}};
 const handlers=new Map();
 const select={value:"",addEventListener:(k,fn)=>handlers.set(k,fn),removeEventListener:k=>handlers.delete(k)};
 const doc={documentElement:root,getElementById:id=>id==="settings-interface"?select:null};
 const change=next=>{select.value=next;handlers.get("change")?.();};
 return {map,storage,classes,dataset,root,select,doc,change};
}
describe("two visually independent desktop interface modes",()=>{
 test("defaults to the original UI, never applies Signature automatically",()=>{
   const x=fixture();
   setupInterfaceMode(x.doc,x.storage);
   expect(x.select.value).toBe("current");
   expect(x.dataset.interface).toBe("current");
   expect(x.classes.has("ui-signature")).toBe(false);
   expect(readInterfaceMode(x.storage)).toBe("current");
 });
 test("Signature activates immediately and remembers the selection",()=>{
   const x=fixture();const dispose=setupInterfaceMode(x.doc,x.storage);
   x.change("signature");
   expect(x.map.get(INTERFACE_KEY)).toBe("signature");
   expect(x.classes.has("ui-signature")).toBe(true);
   dispose();
   setupInterfaceMode(x.doc,x.storage);
   expect(x.select.value).toBe("signature");
   x.change("current");
   expect(x.classes.has("ui-signature")).toBe(false);
   expect(x.map.get(INTERFACE_KEY)).toBe("current");
 });
 test("invalid values and storage errors revert to original appearance",()=>{
   expect(readInterfaceMode({getItem:()=> "untrusted"})).toBe("current");
   const x=fixture();setupInterfaceMode(x.doc,x.storage);
   x.change("whatever");
   expect(x.select.value).toBe("current");
   expect(x.classes.has("ui-signature")).toBe(false);
   const broken={getItem:()=>null,setItem:()=>{throw Error("quota")}};
   const y=fixture();setupInterfaceMode(y.doc,broken);
   y.change("signature");expect(y.classes.has("ui-signature")).toBe(false);
   expect(y.select.value).toBe("current");
   expect(paintInterfaceMode(y.root,"unknown")).toBe("current");
 });
 test("can be mounted with no settings select in legacy harness",()=>{
   const x=fixture();
   expect(()=>setupInterfaceMode({...x.doc,getElementById:()=>null},x.storage)()).not.toThrow();
 });
 test("switching appearances preserves theme, pane state and unrelated preferences",()=>{
   const x=fixture();
   x.classes.add("minimal");
   x.classes.add("m-focus");
   x.dataset.theme="light";
   x.dataset.pane="swarm";
   x.map.set("svelka.prefs.theme","light");
   x.map.set("nakata.swarm.selected.v1","agent-2");
   const writes=[];
   const events=[];
   x.storage.setItem=(key,value)=>{writes.push(key);x.map.set(key,value);};
   x.doc.dispatchEvent=event=>events.push(event.type);
   const dispose=setupInterfaceMode(x.doc,x.storage);
   x.change("signature");
   x.change("current");
   expect(writes).toEqual([INTERFACE_KEY,INTERFACE_KEY]);
   expect(events).toEqual(["nakata-interface-change","nakata-interface-change"]);
   expect(x.classes).toEqual(new Set(["minimal","m-focus"]));
   expect(x.dataset).toEqual({theme:"light",pane:"swarm",interface:"current"});
   expect(x.map.get("svelka.prefs.theme")).toBe("light");
   expect(x.map.get("nakata.swarm.selected.v1")).toBe("agent-2");
   dispose();
   x.change("signature");
   expect(writes).toHaveLength(2);
   expect(events).toHaveLength(2);
 });
});
