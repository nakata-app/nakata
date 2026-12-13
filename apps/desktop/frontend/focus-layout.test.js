import { describe, test, expect } from "bun:test";
import { FOCUS_KEY, focusPreference, setupFocusLayout } from "./focus-layout.js";
function fixture(stored=null){
  const attrs=new Map();
  const classes=new Set();
  const label={textContent:"Focus"};
  const button={setAttribute(k,v){attrs.set(k,v);},
    querySelector(q){return q===".m-focus-label"?label:null;},
    addEventListener(_,f){this.click=f;},removeEventListener(){this.click=null;}};
  const doc={documentElement:{classList:{
    contains:x=>classes.has(x),toggle:(x,on)=>on?classes.add(x):classes.delete(x)
  }},getElementById:id=>id==="m-focus"?button:null};
  const map=new Map(stored===null?[]:[[FOCUS_KEY,stored]]);
  const storage={getItem:k=>map.get(k)??null,setItem:(k,v)=>map.set(k,v)};
  return {doc,storage,button,attrs,label,classes,map};
}
describe("Nakata optional ZCode-inspired focus layout",()=>{
  test("defaults to complete workbench with the tool rail visible",()=>{
    const f=fixture();setupFocusLayout(f.doc,f.storage);
    expect(f.classes.has("m-focus")).toBe(false);
    expect(f.attrs.get("aria-pressed")).toBe("false");
    expect(f.label.textContent).toBe("Focus");
  });
  test("hides tool rail only on request, persists and restores without unmount",()=>{
    const f=fixture();const unmount=setupFocusLayout(f.doc,f.storage);
    f.button.click();
    expect(f.classes.has("m-focus")).toBe(true);
    expect(f.map.get(FOCUS_KEY)).toBe("true");
    expect(f.attrs.get("aria-pressed")).toBe("true");
    expect(f.label.textContent).toBe("Show tools");
    unmount();setupFocusLayout(f.doc,f.storage);
    expect(f.classes.has("m-focus")).toBe(true);
    f.button.click();
    expect(f.map.get(FOCUS_KEY)).toBe("false");
    expect(f.classes.has("m-focus")).toBe(false);
  });
  test("does not pretend to persist a preference if storage is unavailable",()=>{
    const f=fixture();
    const broken={getItem(){throw Error("denied");},setItem(){throw Error("quota");}};
    expect(focusPreference(broken)).toBe(false);
    setupFocusLayout(f.doc,broken);f.button.click();
    expect(f.classes.has("m-focus")).toBe(false);
  });
  test("missing button is safe in the legacy UI harness",()=>{
    const f=fixture();
    expect(()=>setupFocusLayout({...f.doc,getElementById:()=>null},f.storage)()).not.toThrow();
  });
});
