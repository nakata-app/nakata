/** Switch the look, never the mission, conversation, Swarm controller, or files.
 * Current is the original Nakata appearance; Signature is explicitly opt-in.
 */
export const INTERFACE_KEY="nakata.ui.interface.v1";
export const INTERFACE_MODES=Object.freeze(["current","signature"]);

export function readInterfaceMode(storage){
  try { return storage?.getItem(INTERFACE_KEY)==="signature"?"signature":"current"; }
  catch { return "current"; }
}
export function paintInterfaceMode(root,mode){
  const safe=mode==="signature"?"signature":"current";
  root.classList.toggle("ui-signature",safe==="signature");
  root.dataset.interface=safe;
  return safe;
}
export function setupInterfaceMode(doc=document,storage=localStorage){
  const root=doc.documentElement,select=doc.getElementById("settings-interface");
  if(!root || !select)return ()=>{};
  const saved=readInterfaceMode(storage);
  select.value=paintInterfaceMode(root,saved);
  const change=()=>{
    const next=select.value;
    if(!INTERFACE_MODES.includes(next)){
      select.value=root.dataset.interface||"current";
      return;
    }
    try {
      storage.setItem(INTERFACE_KEY,next);
      if(storage.getItem(INTERFACE_KEY)!==next)throw Error("Preference was not saved");
    }catch{
      select.value=root.dataset.interface||"current";
      return;
    }
    paintInterfaceMode(root,next);
    doc.dispatchEvent?.(new Event("nakata-interface-change"));
  };
  select.addEventListener("change",change);
  return ()=>select.removeEventListener("change",change);
}
