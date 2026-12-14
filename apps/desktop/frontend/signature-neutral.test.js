import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";

const css=readFileSync(new URL("./focus-studio.css",import.meta.url),"utf8");
test("Signature palette is neutral while Current colors remain untouched",()=>{
  expect(css).toContain("--signal: #d5d8df;");
  expect(css).toContain("--signal:#343942;");
  expect(css).not.toMatch(/#df9572|#ac5334|#d97757|#c6613f/i);
  expect(css).toContain("html.minimal.ui-signature .wordmark svg");
  expect(css).toContain("html.minimal.ui-signature .onboarding-mark svg");
  expect(css).toContain("filter:none;");
  expect(css).not.toContain("filter:grayscale(1)");
  expect(css).toContain("--m-on-accent: #0c0e12;");
  expect(css).toContain("--amber: #a5a9b2;");
  expect(css).toContain("--fault: #c7cad1;");
  expect(css).toContain("html.minimal.ui-signature .app-switch button.active");
  expect(css).toContain("html.minimal.ui-signature #web-expand:hover");
  expect(css).toContain("html.minimal.ui-signature .git-filter.active");
  expect(css).toContain("html.minimal.ui-signature .git-badge.staged { color:var(--ok); background:var(--graphite); }");
  expect(css).toContain("html.minimal.ui-signature .message.error");
  expect(css).toContain("html.minimal.ui-signature .send-area .stop-button:hover");
});
test("Signature-only selectors preserve the original Current mode",()=>{
  const lines=css.split("\n").filter(x=>x.includes("html.minimal"));
  expect(lines.length).toBeGreaterThan(40);
  expect(lines.every(x=>x.includes("ui-signature")||x.trim()==="html.minimal #m-focus { display:none; }")).toBe(true);
});

test("Signature light theme shadows the original warm body accent",()=>{
  expect(css).toContain('html.minimal.ui-signature body[data-theme="light"]');
  expect(css.split('html.minimal.ui-signature body[data-theme="light"]')[1]).toContain('--signal:#343942');
});

test("Signature palette has one root definition per theme without losing unique tokens",()=>{
  const dark=[...css.matchAll(/html\.minimal\.ui-signature:not\(\[data-theme="light"\]\) \{([^}]+)\}/g)];
  const light=[...css.matchAll(/html\.minimal\.ui-signature\[data-theme="light"\] \{([^}]+)\}/g)];
  expect(dark).toHaveLength(1);
  expect(light).toHaveLength(1);
  expect(dark[0][1]).toContain("--m-shadow: 0 15px 35px -18px #0008;");
  expect(light[0][1]).toContain("--m-side-ink:#363839;");
});

test("Signature full-window Swarm stays in flexible grid track on narrow windows",()=>{
  expect(css).toContain('html.minimal.ui-signature body.multi-max .right-rail {');
  expect(css.split('html.minimal.ui-signature body.multi-max .right-rail {').at(-1)).toContain('grid-column: 6;');
});

test("Signature graph has a full-width stage below 1220px without a fixed height",()=>{
  expect(css).toContain("@media(max-width:1220px){\n html.minimal.ui-signature .swarm-columns {grid-template-columns:minmax(0,1fr);}");
  expect(css.split("html.minimal.ui-signature #swarm-network.signature-architecture {")[1]).toContain("height:auto;");
  const renderer=readFileSync(new URL("./swarm-ui.js",import.meta.url),"utf8");
  expect(renderer).not.toContain("Math.max(540, Math.round(layout.height*.78))");
});

test("Signature muted labels remain readable on every light surface",()=>{
  const lightBlocks=[...css.matchAll(/html\.minimal\.ui-signature(?: body)?\[data-theme="light"\] \{([^}]+)\}/g)].filter(([,block])=>block.includes("--muted:"));
  expect(lightBlocks).toHaveLength(2);
  const luminance=hex=>{
    const rgb=hex.match(/[a-f\d]{2}/gi).map(x=>parseInt(x,16)/255);
    return rgb.reduce((sum,value,index)=>sum+(value<=.04045?value/12.92:((value+.055)/1.055)**2.4)*[.2126,.7152,.0722][index],0);
  };
  for(const [,block] of lightBlocks){
    const muted=block.match(/--muted:\s*#([a-f\d]{6})/i)?.[1];
    const sidebar=block.match(/--m-side-muted:\s*#([a-f\d]{6})/i)?.[1];
    expect(muted).toBeTruthy();
    expect(sidebar).toBeTruthy();
    for(const surface of ["fafbfc","f6f7f8","eceef0"]){
      expect((luminance(surface)+.05)/(luminance(muted)+.05)).toBeGreaterThanOrEqual(4.5);
    }
    expect((luminance("e8e9eb")+.05)/(luminance(sidebar)+.05)).toBeGreaterThanOrEqual(4.5);
  }
});

test("Signature diffs and small secondary text use the neutral palette",()=>{
  const diff=css.match(/html\.minimal\.ui-signature \.diff-card \{([^}]+)\}/)?.[1];
  expect(diff).toContain("--diff-add-fg:var(--porcelain)");
  expect(diff).toContain("--diff-del-fg:var(--porcelain)");
  expect(diff).toContain("--diff-add-bg:color-mix(in srgb,var(--signal)");
  expect(diff).toContain("--diff-del-bg:color-mix(in srgb,var(--signal)");
  expect(css).toContain(".git-badge.staged { color:var(--ok); background:var(--graphite); }");
  expect(css).toContain(".artifact-status.accepted,.artifact-status.rejected) { background:var(--graphite); }");
  expect(css).toContain(".artifact-action.accept,.artifact-action.reject,.git-commit-row button) { border-color:var(--line); }");
  expect(css).toContain(".tl-entry.tl-tool { border-left-color:var(--line); }");
  expect(css).toMatch(/\.scheduled-hint[^{}]*\{\s*color:var\(--muted\);\s*opacity:1;/);
  expect(css).toContain(".swarm-mission-card textarea::placeholder,");
  expect(css).toContain(".multi-field textarea::placeholder,");
});

test("Signature inspector keeps prompts readable and keyboard actions visible",()=>{
  expect(css).toContain("html.minimal.ui-signature #swarm-agent-prompt { min-height:160px; }");
  expect(css).toContain("html.minimal.ui-signature #swarm-agent-reply { min-height:112px;font:13px/1.6 var(--font-ui); }");
  expect(css).toContain("html.minimal.ui-signature .swarm-url-actions { display:grid;grid-template-columns:repeat(2,minmax(0,1fr)); }");
  expect(css).toContain("html.minimal.ui-signature .swarm-url-actions input { grid-column:1/-1;font-size:12px; }");
  expect(css).toMatch(/\.swarm-inspector-panel :is\(button,textarea,input\):focus-visible \{\s*outline:2px solid var\(--signal\);\s*outline-offset:2px;/);
  expect(css).toContain("html.minimal.ui-signature .swarm-inspector-panel button { min-height:40px;font-size:12px;white-space:normal; }");
});

test("Signature SVG agent focus has a distinct high-contrast ring without motion",()=>{
  const ring=css.match(/html\.minimal\.ui-signature \.swarm-sig-focus-ring \{([^}]+)\}/)?.[1];
  expect(ring).toContain("stroke:var(--signal)");
  expect(ring).toContain("stroke-width:2");
  expect(css).toContain(".swarm-sig-agent:focus-visible .swarm-sig-focus-ring {opacity:1;}");
  expect(css).toContain(".swarm-sig-agent > rect:first-child {transition:none;}");
  const luminance=hex=>{
    const rgb=hex.match(/[a-f\d]{2}/gi).map(x=>parseInt(x,16)/255);
    return rgb.reduce((sum,value,index)=>sum+(value<=.04045?value/12.92:((value+.055)/1.055)**2.4)*[.2126,.7152,.0722][index],0);
  };
  const palettes=[
    [...css.matchAll(/html\.minimal\.ui-signature:not\(\[data-theme="light"\]\) \{([^}]+)\}/g)].at(-1)?.[1],
    [...css.matchAll(/html\.minimal\.ui-signature\[data-theme="light"\] \{([^}]+)\}/g)].at(-1)?.[1],
  ];
  for(const palette of palettes){
    const ringColor=palette.match(/--signal:\s*#([a-f\d]{6})/i)?.[1];
    const surface=palette.match(/--m-center:\s*#([a-f\d]{6})/i)?.[1];
    expect(ringColor).toBeTruthy();
    expect(surface).toBeTruthy();
    const values=[luminance(ringColor),luminance(surface)].sort((a,b)=>b-a);
    expect((values[0]+.05)/(values[1]+.05)).toBeGreaterThanOrEqual(3);
  }
});

test("Signature keeps prose in readable sans and reserves monospace for metadata",()=>{
  const rule=selector=>css.split(`${selector} {`).at(-1)?.split("}")[0];
  const metadata=css.match(/html\.minimal\.ui-signature \.multi-eyebrow,[\s\S]*?html\.minimal\.ui-signature \.multi-operation-title \{([^}]+)\}/)?.[1];
  expect(rule("html.minimal.ui-signature .swarm-inspector-panel textarea")).toContain("font:13px/1.6 var(--font-ui)");
  expect(rule("html.minimal.ui-signature .multi-operation-card textarea")).toContain("font:13px/1.6 var(--font-ui)");
  expect(rule("html.minimal.ui-signature .multi-agent-preview")).toContain("line-height:1.6");
  expect(rule("html.minimal.ui-signature .swarm-add-agent label")).toContain("font-size:11px !important");
  expect(metadata).toContain("font-family:var(--font-mono)");
  expect(metadata).toContain("font-size:11px");
  expect(metadata).toContain("letter-spacing:.04em !important");
});

test("Signature tool controls share neutral surfaces and visible keyboard focus",()=>{
  const rule=selector=>css.split(`${selector} {`).at(-1)?.split("}")[0];
  const tabs=rule("html.minimal.ui-signature :is(.rail-tab,.editor-tab).active");
  const inputs=rule("html.minimal.ui-signature :is(.setting-row input,.setting-row select,.file-search,.webpane-url,.git-commit-row input)");
  const buttons=rule("html.minimal.ui-signature :is(.webpane-btn,.terminal-actions button,.git-action,.git-commit-row button)");
  expect(tabs).toContain("border-bottom-color:var(--signal)");
  expect(inputs).toContain("background-color:var(--graphite)");
  expect(inputs).toContain("border-radius:8px");
  expect(buttons).toContain("min-height:30px");
  expect(buttons).toContain("border-radius:8px");
  for(const selector of [
    "html.minimal.ui-signature :is(.rail-tab,.editor-tab):focus-visible",
    "html.minimal.ui-signature :is(.setting-row input,.setting-row select,.file-search,.webpane-url,.git-commit-row input):focus-visible",
    "html.minimal.ui-signature :is(.webpane-btn,.terminal-actions button,.git-action,.git-commit-row button):focus-visible",
  ]) expect(rule(selector)).toContain("outline:2px solid var(--signal)");
});
