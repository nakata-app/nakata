import {test,expect} from "bun:test";
import {readFileSync} from "node:fs";
const css=readFileSync(new URL("./focus-studio.css",import.meta.url),"utf8");
const html=readFileSync(new URL("./index.html",import.meta.url),"utf8");
const app=readFileSync(new URL("./app.js",import.meta.url),"utf8");
test("fresh desktop storage never silently enrolls the user in Signature",()=>{
  expect(html).not.toContain('localStorage.setItem("nakata.ui.interface.v1", "signature")');
  expect(html).toContain('if (localStorage.getItem("nakata.ui.interface.v1") === "signature")');
});
test("Signature stylesheet never leaks its visual overrides into Current",()=>{
  const lines=css.split("\n").filter(line=>line.includes("html.minimal"));
  expect(lines.length).toBeGreaterThan(40);
  for(const line of lines){
    expect(line.includes("ui-signature")||line.trim()==="html.minimal #m-focus { display:none; }").toBe(true);
  }
  expect(css).toContain(".swarm-evaluation { display:none; }");
  expect(css).toContain("html.minimal.ui-signature .swarm-evaluation {");
});
test("switch is accessible in settings without replacing dark/light or existing modes",()=>{
  expect(html).toContain('id="settings-interface"');
  expect(html).toContain('option value="current"');
  expect(html).toContain('option value="signature"');
  expect(html).toContain('id="settings-theme"');
  expect(html).toContain('id="swarm-evaluation-status"');
  expect(html).toContain('localStorage.getItem("nakata.ui.interface.v1")');
});
test("Signature shows only wired new-thread shortcuts beside their actions",()=>{
  expect(html).toContain('id="m-new" aria-keyshortcuts="Meta+N"');
  expect(html).toContain('<kbd class="signature-shortcut" aria-hidden="true">⌘N</kbd>');
  expect(html).toContain('id="new-thread-worktree" class="new-thread" type="button" aria-keyshortcuts="Meta+Shift+N"');
  expect(html).toContain('<span data-i18n>New isolated thread</span><kbd>⇧⌘N</kbd>');
  expect(html).toContain('mNew.addEventListener("click", function () { home(); realNewThread.click(); });');
  expect(app).toContain('else if (meta && key === "n") action = event.shiftKey ? "new-worktree" : "new";');
  expect(app).toContain('newThreadWorktreeButton?.addEventListener("click", () =>');
  expect(css).toContain('.signature-shortcut { display: none; }');
  expect(css).toContain('html.minimal.ui-signature .signature-shortcut {');
  expect(css).toContain('html.minimal.ui-signature #new-thread-worktree {');
});

test("Signature status and Workflow / Access are scoped to real UI state",()=>{
  expect(html).toContain('id="m-customize" aria-keyshortcuts="Meta+,"');
  expect(html).toContain('<kbd class="signature-shortcut" aria-hidden="true">⌘,</kbd>');
  expect(html).toContain('id="signature-workflow-access"');
  expect(html).toContain('id="signature-access-description"');
  expect(html).toContain('id="signature-guided-status"');
  expect(html).toContain('id="signature-swarm-status"');
  expect(css).toContain('.signature-workflow-access { display:none; }');
  expect(css).toContain('html.minimal.ui-signature .signature-workflow-access {');
  expect(css).toContain('html.minimal.ui-signature .toast {');
  expect(app).toContain('["multi-gate-title", signatureGuidedStatus]');
  expect(app).toContain('["swarm-evaluation-status", signatureSwarmStatus]');
  expect(app).toContain('destination.textContent = source.textContent;');
  expect(app).toContain('else if (toast.dataset.signatureNotice === "true") toast.hidden = true;');
  expect(app).toContain('else if (event.metaKey && key === ",") action = "settings";');
});

test("Guided Review connectors meet the centers of both agent cards",()=>{
  const branch=html.match(/<svg class="multi-signature-branch"[^>]*>(.*?)<\/svg>/s)?.[1];
  const converge=html.match(/<svg class="multi-signature-converge"[^>]*>(.*?)<\/svg>/s)?.[1];
  expect(branch).toContain('class="multi-connector-wide multi-route-a" d="M500 22 H250 V90"');
  expect(branch).toContain('class="multi-connector-wide multi-route-b" d="M500 22 H750 V90"');
  expect(converge).toContain('M250 0');
  expect(converge).toContain('M750 0');
  expect(converge).toContain('V74');
  const gap=Number(css.match(/--multi-diagram-gap:(\d+)px;/)?.[1]);
  expect(gap).toBeGreaterThan(0);
  expect(css).toContain('width:calc(100% + var(--multi-diagram-gap));');
  expect(css).toContain('margin-inline:calc(var(--multi-diagram-gap) / -2);');
  for(const width of [681,890,1100]){
    const svgWidth=width+gap;
    const overhang=-gap/2;
    expect(overhang+svgWidth*.25).toBe((width-gap)/4);
    expect(overhang+svgWidth*.75).toBe(width-(width-gap)/4);
  }
  const narrow=css.split('@media(max-width:680px){').at(-1).split('@media (prefers-reduced-motion')[0];
  expect(narrow).toContain('.multi-agents {grid-template-columns:minmax(0,1fr);}');
  expect(narrow).toContain('width:100%;margin-inline:0;');
  expect(narrow).toContain('.multi-connector-wide {display:none;}');
  expect(narrow).toContain('.multi-connector-narrow {display:block;}');
  expect(narrow).toContain('#multi-b-card {position:relative;}');
  expect(narrow).toContain('#multi-b-card::before {');
  expect(narrow).not.toContain('.multi-agent-card + .multi-agent-card');
  expect(html.match(/id="multi-b-card"/g)).toHaveLength(1);
  expect(narrow).toContain('left:50%;');
  expect(narrow).toContain('top:calc(-1 * var(--multi-diagram-gap) - 1px);');
  expect(narrow).toContain('height:calc(var(--multi-diagram-gap) + 2px);');
  expect(branch).toContain('class="multi-connector-narrow multi-route-narrow" d="M500 0 V90"');
  expect(converge).toContain('class="multi-connector-narrow multi-route-gate" d="M500 0 V74"');
  const branchCenter=Number(branch.match(/multi-route-narrow" d="M(\d+)/)?.[1]);
  const gateCenter=Number(converge.match(/multi-connector-narrow multi-route-gate" d="M(\d+)/)?.[1]);
  for(const width of [280,320,520,680]){
    expect(width*branchCenter/1000).toBe(width/2);
    expect(width*gateCenter/1000).toBe(width/2);
  }
});
test("Guided Review SVG route changes follow real stages and stop for reduced motion",()=>{
  const renderer=readFileSync(new URL("./multi-agent-ui.js",import.meta.url),"utf8");
  expect(renderer).toContain('$("multi-guided").dataset.stage = run?.stage ?? "idle";');
  expect(css).toContain('#multi-guided[data-stage="await_b"] .multi-route-b');
  expect(css).toContain('#multi-guided[data-stage="complete"] .multi-signature-converge .multi-route-gate');
  expect(css).toContain('transition:stroke-opacity var(--duration-base) var(--ease-out);');
  const reduced=css.split('@media (prefers-reduced-motion:reduce){').at(-1).split('\n}')[0];
  expect(reduced).toContain('.multi-signature-branch :is(.multi-route-a,.multi-route-b,.multi-route-narrow)');
  expect(reduced).toContain('.multi-signature-converge .multi-route-gate {transition:none;}');
});

test("Signature reserves layout space for its persistent session action control",()=>{
  const minimal=readFileSync(new URL("./minimal.css",import.meta.url),"utf8");
  const moreStyle=minimal.match(/html\.minimal \.thread \.session-more \{([^}]*)\}/s)?.[1];
  const signatureRow=css.match(/html\.minimal\.ui-signature \.thread\.session-thread \{([^}]*)\}/s)?.[1];
  const width=Number(moreStyle?.match(/width:\s*(\d+)px/)?.[1]);
  const right=Number(moreStyle?.match(/right:\s*(\d+)px/)?.[1]);
  const gutter=Number(signatureRow?.match(/padding-right:\s*(\d+)px/)?.[1]);
  expect(width).toBe(26);
  expect(right).toBe(6);
  expect(gutter).toBeGreaterThanOrEqual(width+right+6);
  expect(css).toContain("html.minimal.ui-signature .session-thread .session-snippet {");
  expect(css).toContain("flex: 1 1 auto;");
  expect(css).toContain("html.minimal.ui-signature .session-thread .session-meta {");
  expect(css).toContain("flex: 0 0 auto;");
  // All overrides are mode-scoped: Current retains its existing session row.
  expect(signatureRow).not.toBeUndefined();
});
