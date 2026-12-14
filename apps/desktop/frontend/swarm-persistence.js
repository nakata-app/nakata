/** Durable Swarm snapshot contract for the Tauri WKWebView localStorage.
 * Failed writes must not be mistaken for a safe checkpoint before WEB sends.
 */
export const SWARM_STORE="nakata.swarm.local.v1";
const MAX_SNAPSHOT_CHARS=10_000_000;

export function restoreSwarmSnapshot(raw) {
  try {
    if(typeof raw!=="string" || !raw || raw.length>MAX_SNAPSHOT_CHARS) return null;
    const s=JSON.parse(raw);
    if(s?.version!==1 || !Array.isArray(s.agents) || !Array.isArray(s.queue) ||
       !Array.isArray(s.events) || !Array.isArray(s.messages) ||
       !Array.isArray(s.memory) || !s.limits) return null;
    // Restarts never silently delegate fresh work; the operator must resume.
    return s.status==="running" ? {...s,status:"paused"} : s;
  } catch {return null;}
}

export function saveSwarmSnapshot(storage, state) {
  try {
    if(!state) {
      storage.removeItem(SWARM_STORE);
      return storage.getItem(SWARM_STORE)===null;
    }
    const raw=JSON.stringify(state);
    if(raw.length>MAX_SNAPSHOT_CHARS) return false;
    storage.setItem(SWARM_STORE,raw);
    // A successful API call is not proof of a durable intent; verify readback.
    return storage.getItem(SWARM_STORE)===raw;
  } catch {return false;}
}
