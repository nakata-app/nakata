/** Browser-agnostic state checks used by the Nakata ChatGPT WEB driver. */
export function nextQueuedAgent(state) {
  if (state?.status !== "running") return null;
  const agentId = state.queue?.[0]?.agentId;
  if (!agentId) return null;
  return state.agents?.some(a => a.id === agentId) ? agentId : null;
}

export function chatgptConversationUrl(raw) {
  try {
    const url = new URL(String(raw));
    if (url.protocol !== "https:" || url.hostname !== "chatgpt.com" || !/^\/c\/[\w-]+\/?$/.test(url.pathname)) return "";
    return `${url.origin}${url.pathname.replace(/\/$/, "")}`;
  } catch { return ""; }
}

export function responseTracker(priorCount, correlation={}) {
  let last = "", stable = 0;
  return (probe) => {
    if (!probe || probe.kind !== "probe" || !Number.isFinite(probe.count) || probe.count <= priorCount ||
        probe.stop || typeof probe.last !== "string" || !probe.last.trim() ||
        (correlation.assignment && (!handoffMatchesConversation(probe,correlation.assignment,correlation.conversation) ||
          !Number.isInteger(probe.postUserReplies) || probe.postUserReplies < 1))) {
      stable = 0;
      return null;
    }
    const now = probe.last.trim();
    stable = now === last ? stable+1 : 0;
    last = now;
    // 3 readings with 2.5+ seconds between them. Never accept a transient response.
    return stable >= 2 ? now : null;
  };
}

export function boundedAutoConfig(limits) {
  return {
    maxMessages: Math.min(500,Math.max(8,Number(limits?.maxMessages)||60)),
    maxAgentWaitMs: 480000,
    probeIntervalMs: 2800,
    // Operator-set, wall-clock bounded run: 55 min default; up to 6 hours.
    maxRuntimeMs: Math.min(360, Math.max(30, Number(limits?.maxRuntimeMinutes)||55))*60*1000,
  };
}

// Fail closed when WEB contains any unsent text from a prior run or a human.
export function canSendToCleanComposer(probe) {
  return probe?.kind === "probe" && probe.ready === true &&
    probe.stop === false && probe.draftSize === 0;
}

// A send attempt may redirect a new chat from / to /c/<id> before the
// page-local acknowledgement executes. Reconcile the last actual user turn
// to avoid both phantom success and duplicate submissions on resume.
// Lightweight deterministic full-message fingerprint, used only for reliable
// UI handoff identity. This is not a cryptographic authentication mechanism.
export function swarmMessageFingerprint(value) {
  const normalized = String(value ?? '').replace(/[\u200B-\u200D\uFEFF]/g,'').replace(/\s+/g,' ').trim();
  let hash = 2166136261;
  for(let i=0;i<normalized.length;i++) {
    hash ^= normalized.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `${normalized.length}:${(hash>>>0).toString(16)}`;
}

export function userMessageMatchesAssignment(probe, assignment) {
  return probe?.kind === "probe" && typeof probe.lastUserFingerprint === "string" &&
    probe.lastUserFingerprint === swarmMessageFingerprint(assignment) &&
    String(assignment??'').trim().length >= 24;
}

// A matching text fingerprint is not enough: an unrelated WEB chat can
// contain the same prompt. Bind acknowledgement to the intended conversation.
export function handoffMatchesConversation(probe, assignment, expectedConversation="") {
  const observed=chatgptConversationUrl(probe?.url);
  const expected=expectedConversation ? chatgptConversationUrl(expectedConversation) : observed;
  return Boolean(observed && expected && observed===expected &&
    userMessageMatchesAssignment(probe,assignment));
}

// After a crashed send, an unknown new-chat URL is intentionally NOT guessed.
// The operator can explicitly link the actual /c/<id> before a safe resume.
export function canRecoverPendingRoute(probe, pending, linkedConversation="") {
  if(probe?.kind!=="probe" || !pending?.agentId) return false;
  const expected=chatgptConversationUrl(pending.targetConversation || linkedConversation);
  return Boolean(expected && chatgptConversationUrl(probe.url)===expected);
}

export function assistantCountBeforeCurrentUser(probe, fallback=0) {
  const count=Number(probe?.count);
  const after=Number(probe?.postUserReplies);
  if(Number.isInteger(count) && count >= 0 && Number.isInteger(after) && after >= 0 && after <= count) return count-after;
  return fallback;
}
