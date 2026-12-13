/** Calm optional two-pane writing layout. The right tool rail is preserved,
 * not unmounted; a second click restores every tool and its current state.
 */
export const FOCUS_KEY = "nakata.ui.focus.v1";
export function focusPreference(storage) {
  try { return storage?.getItem(FOCUS_KEY) === "true"; }
  catch { return false; }
}
export function setupFocusLayout(doc = document, storage = localStorage) {
  const root=doc.documentElement;
  const button=doc.getElementById("m-focus");
  if(!root || !button) return () => {};
  const apply=(enabled)=>{
    root.classList.toggle("m-focus",enabled);
    button.setAttribute("aria-pressed",String(enabled));
    button.setAttribute("title",enabled?"Show files and tools":"Focus on conversation");
    button.setAttribute("aria-label",enabled?"Show files and tools":"Focus on conversation");
    const text=button.querySelector(".m-focus-label");
    if(text)text.textContent=enabled?"Show tools":"Focus";
  };
  apply(focusPreference(storage));
  const click=()=>{
    const next=!root.classList.contains("m-focus");
    try { storage?.setItem(FOCUS_KEY,String(next)); }
    catch { return; } // refuse a UI preference that would be forgotten
    apply(next);
  };
  button.addEventListener("click",click);
  return ()=>button.removeEventListener("click",click);
}
