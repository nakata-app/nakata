import { createMultiRun, currentRole, currentPrompt, recordMultiReply, stopMultiRun, saveChatUrl, multiReport, MULTI_AGENT_LIMIT } from "./multi-agent-state.js";

async function copyMultiText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* WKWebView clipboard permission varies. */ }
  const field = document.createElement("textarea");
  field.value = text;
  field.style.cssText = "position:fixed;top:-9999px;left:-9999px";
  document.body.append(field);
  field.select();
  const ok = document.execCommand("copy");
  field.remove();
  return ok;
}

export function setupMultiAgentStudio({ openChat, getWebUrl }) {
  const $ = (id) => document.getElementById(id);
  const task = $("multi-task"), prompt = $("multi-prompt-output"), reply = $("multi-reply");
  let run = null;
  let note = "";

  function showLog() {
    const timeline = $("multi-timeline");
    timeline.replaceChildren();
    if (!run) {
      const empty = document.createElement("div");
      empty.className = "multi-empty-timeline";
      empty.textContent = "No activity yet. Controller is standing by.";
      timeline.append(empty);
      return;
    }
    const events = [{ title: "Controller · Mission started", text: run.task },
      ...run.replies.map((item,i) => ({ title: `Agent ${item.role} · Message ${i+1} recorded`, text: item.text }))];
    if (run.stopped) events.push({ title: "Controller · Stopped", text: "No more messages will be accepted." });
    if (run.stage === "complete") events.push({ title: "Controller · Limit reached", text: "3 / 3 messages. Ready for independent human verification; no further delegation." });
    events.forEach((item, i) => {
      const row = document.createElement("div"); row.className = "multi-log-item";
      const number = document.createElement("span"); number.className = "multi-log-number"; number.textContent = String(i+1).padStart(2,"0");
      const body = document.createElement("div"); body.className = "multi-log-body";
      const title = document.createElement("strong"); title.textContent = item.title;
      const text = document.createElement("p"); text.textContent = item.text;
      body.append(title,text); row.append(number,body); timeline.append(row);
    });
  }

  function render() {
    const active = currentRole(run);
    const complete = run?.stage === "complete";
    const stopped = run?.stopped;
    const started = Boolean(run);
    $("multi-guided").dataset.stage = run?.stage ?? "idle";
    const stageLabels = { await_a: "AWAITING ARCHITECT", await_b: "AWAITING REVIEWER", await_final: "AWAITING FINAL REVISION", complete: "HANDOFF COMPLETE", stopped: "STOPPED" };
    $("multi-counter").textContent = `${run?.replies.length ?? 0} / ${MULTI_AGENT_LIMIT}`;
    $("multi-controller-status").textContent = !run ? "Awaiting mission" : complete ? "Three messages complete · verification pending" : stopped ? "Stopped by operator" : `Waiting for Agent ${active} response`;
    $("multi-phase").textContent = stageLabels[run?.stage] ?? "IDLE";
    $("multi-task").disabled = started && !complete && !stopped;
    $("multi-start").disabled = started && !complete && !stopped;
    $("multi-stop").disabled = !started || complete || stopped;
    $("multi-copy").disabled = !active;
    $("multi-open").disabled = !active;
    $("multi-accept").disabled = !active;
    $("multi-reply").disabled = !active;
    $("multi-report").disabled = !started;
    $("multi-chat-url").disabled = !active;
    $("multi-link-save").disabled = !active;
    $("multi-capture-url").disabled = !active;
    $("multi-instructions").textContent = !run ? "Start a mission to generate the first Agent A instruction." : complete ? "All three replies were recorded. Human verification is still required." : stopped ? "Stopped. Reset to start another run." : active === "B" ? "Open a DIFFERENT ChatGPT conversation for Reviewer B. Paste A's actual reply below before advancing." : run.replies.length === 2 ? "Return to the ORIGINAL Agent A conversation for the final response. No fourth handoff." : "Open a ChatGPT conversation for Architect A. Paste the actual reply before advancing.";
    prompt.value = currentPrompt(run);
    $("multi-a-card").classList.toggle("multi-active", active === "A");
    $("multi-b-card").classList.toggle("multi-active", active === "B");
    $("multi-a-status").textContent = active === "A" ? "Awaiting reply" : run?.replies.some(r=>r.role==="A") ? "Responded" : "Standby";
    $("multi-b-status").textContent = active === "B" ? "Awaiting reply" : run?.replies.some(r=>r.role==="B") ? "Reviewed" : "Standby";
    $("multi-a-preview").textContent = run?.replies.filter(r=>r.role==="A").at(-1)?.text ?? (active === "A" ? "Instruction prepared. Open the Architect conversation." : "Waiting for a mission.");
    $("multi-b-preview").textContent = run?.replies.find(r=>r.role==="B")?.text ?? (active === "B" ? "Agent A handoff ready. Start the independent review." : "Awaiting the Architect handoff.");
    $("multi-a-link-state").textContent = run?.urls.a ? "Conversation saved" : "No saved chat";
    $("multi-b-link-state").textContent = run?.urls.b ? "Conversation saved" : "No saved chat";
    $("multi-gate-title").textContent = !started ? "Not started" : stopped ? "Run safely stopped" : complete ? "Handoff complete · unverified" : "Controller safeguards active";
    $("multi-gate-desc").textContent = !started ? "No answer is accepted as verified without independent evidence." : complete ? "Three replies captured; review the claims and run the proposed tests before trusting them." : stopped ? "The run can no longer accept replies. No source files were changed." : "Each reply advances one stage. No recursive agent calls or automatic approvals.";
    $("multi-rule-limit").classList.toggle("multi-rule-ok", started);
    $("multi-rule-review").classList.toggle("multi-rule-ok", Boolean(run?.replies.some(r=>r.role==="B")));
    $("multi-result").textContent = note || (!started ? "No task running" : complete ? "Review required — no automatic pass" : stopped ? "Stopped" : `Waiting · ${run.replies.length}/${MULTI_AGENT_LIMIT} replies`);
    showLog();
  }

  function displayError(message) { note = message; render(); }
  function openRole(role) {
    const url = run?.urls[role.toLowerCase()] || "https://chatgpt.com/";
    openChat(url);
  }

  $("multi-start").addEventListener("click", () => {
    try { run = createMultiRun(task.value); note = "Mission started · copy the instruction into ChatGPT"; reply.value = ""; render(); }
    catch (err) { displayError(err.message); task.focus(); }
  });
  $("multi-stop").addEventListener("click", () => { run = stopMultiRun(run); note = "Controller stopped · no more handoffs"; render(); });
  $("multi-reset").addEventListener("click", () => { run = null; note = "Reset — previous handoffs cleared locally"; task.disabled = false; reply.value = ""; $("multi-chat-url").value = ""; render(); });
  $("multi-copy").addEventListener("click", async () => {
    const text = currentPrompt(run);
    if (!text) return;
    displayError(await copyMultiText(text) ? "Instruction copied. Paste it into the correct ChatGPT conversation." : "Clipboard unavailable. Select and copy the instruction manually.");
  });
  $("multi-open").addEventListener("click", async () => {
    if (!currentRole(run)) return;
    const role = currentRole(run);
    const copied = await copyMultiText(currentPrompt(run));
    note = copied ? `Agent ${role} prompt copied · paste into ChatGPT yourself` : "Copy the prompt manually in ChatGPT";
    render(); openRole(role);
  });
  $("multi-a-open").addEventListener("click", () => openRole("A"));
  $("multi-b-open").addEventListener("click", () => openRole("B"));
  $("multi-accept").addEventListener("click", () => {
    try {
      const role = currentRole(run); run = recordMultiReply(run, reply.value);
      note = run.stage === "complete" ? "3 / 3 replies recorded · human review required" : `Agent ${role} handoff recorded`;
      reply.value = ""; $("multi-chat-url").value = run.urls[currentRole(run)?.toLowerCase()] ?? "";
      render();
    } catch (err) { displayError(err.message); reply.focus(); }
  });
  $("multi-link-save").addEventListener("click", () => {
    try { const role = currentRole(run)?.toLowerCase(); run = saveChatUrl(run,role,$("multi-chat-url").value); note = `Agent ${role.toUpperCase()} chat linked`; render(); }
    catch (err) { displayError(err.message); }
  });
  $("multi-capture-url").addEventListener("click", async () => {
    try {
      const url = await getWebUrl();
      if (!url) throw new Error("No WEB conversation found. Open ChatGPT first.");
      const role = currentRole(run)?.toLowerCase();
      run = saveChatUrl(run,role,url);
      $("multi-chat-url").value = url;
      note = `Agent ${role.toUpperCase()} WEB conversation captured`;
      render();
    } catch (err) { displayError(err.message); }
  });
  $("multi-report").addEventListener("click", async () => {
    displayError(await copyMultiText(multiReport(run)) ? "Audit report copied" : "Clipboard unavailable. Unable to copy report.");
  });
  render();
}
