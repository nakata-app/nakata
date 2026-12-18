import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { inspectRefactor } from "./refactor-integrity.mjs";
import * as integrity from "./refactor-integrity.mjs";

function fixture(run, initial = "export const retained = 1;\n") {
 const cwd = mkdtempSync(join(tmpdir(), "refactor-integrity-test-"));
 // Isolate disposable fixture commits from the operator's global hooks/signing.
 const git = (...args) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], {cwd, encoding:"utf8", stdio:["ignore","pipe","pipe"]}).trim();
 const write = (path, text) => writeFileSync(join(cwd,path),text);
 try {
  git("init", "--template=", "-b", "fixture");
  git("config", "user.name", "Refactor test"); git("config", "user.email", "test@example.invalid");
  write("module.ts", initial); git("add", "module.ts"); git("commit", "-m", "fixture baseline");
  const base = git("rev-parse", "HEAD");
  run({cwd, base, git, write, inspect:() => inspectRefactor({cwd, base})});
 } finally { rmSync(cwd,{recursive:true,force:true}); }
}

test("clean scan is read-only and includes untracked TypeScript", () => fixture(({cwd,write,git,inspect}) => {
 write("new.ts", "export const added = 2;\n");
 const before = {status:git("status","--porcelain"), text:readFileSync(join(cwd,"module.ts"),"utf8"), mtime:statSync(join(cwd,"module.ts")).mtimeMs};
 const report=inspect(); assert.equal(report.ok,true); assert.equal(report.checkedFiles,2);
 assert.deepEqual({status:git("status","--porcelain"),text:readFileSync(join(cwd,"module.ts"),"utf8"),mtime:statSync(join(cwd,"module.ts")).mtimeMs},before);
}));

test("same-name facade re-exports preserve the explicit API", () => fixture(({write,inspect}) => {
 write("module.ts", 'export { retained } from "./impl.ts";\n');
 write("impl.ts", "export const retained = 1;\n");
 assert.equal(inspect().ok,true);
}));

test("removed exports are rejected", () => fixture(({write,inspect}) => {
 write("module.ts", "export const replacement = 1;\n");
 const report=inspect(); assert.equal(report.ok,false);
 assert.ok(report.apiErrors.some(e=>e.name==="retained"&&e.kind==="removed-export"));
}));

test("a runtime value cannot become type-only silently", () => fixture(({write,inspect}) => {
 write("module.ts", 'export type { retained } from "./types.ts";\n');
 write("types.ts", "export type retained = string;\n");
 assert.ok(inspect().apiErrors.some(e=>e.kind==="value-became-type-only"));
}));

test("destructured export bindings are included", () => fixture(({write,inspect}) => {
 write("module.ts", "export const { kept } = { kept: 1 };\n");
 assert.ok(inspect().apiErrors.some(e=>e.name==="nested"&&e.kind==="removed-export"));
}, "export const { kept, inner: { nested } } = { kept: 1, inner: { nested: 2 } };\n"));

test("syntax errors in added files cannot escape the guard", () => fixture(({write,inspect}) => {
 write("broken.ts", "export function broken( {\n");
 const report=inspect(); assert.equal(report.ok,false); assert.equal(report.syntaxErrors[0].path,"broken.ts");
}));

test("staged module deletion is rejected", () => fixture(({git,inspect}) => {
 git("rm","module.ts"); assert.ok(inspect().apiErrors.some(e=>e.kind==="deleted-module"));
}));

test("changed export-star routing requires review", () => fixture(({write,inspect}) => {
 write("module.ts", 'export * from "./replacement.ts";\n');
 write("replacement.ts", "export const retained=1;\n");
 assert.ok(inspect().apiErrors.some(e=>e.kind==="export-star-routing-changed"));
}, 'export * from "./original.ts";\n'));

test("source symlinks are rejected without modifying their target", () => fixture(({cwd,inspect}) => {
 const outside=mkdtempSync(join(tmpdir(),"refactor-outside-test-"));
 try {
  const target=join(outside,"outside.ts"); writeFileSync(target,"export const outside = 1;\n");
  symlinkSync(target,join(cwd,"link.ts"));
  const report=inspect(); assert.equal(report.ok,false); assert.ok(report.syntaxErrors.some(e=>e.path==="link.ts"));
  assert.equal(readFileSync(target,"utf8"),"export const outside = 1;\n");
 } finally {rmSync(outside,{recursive:true,force:true});}
}));

test("project Babel configuration is not executed", () => fixture(({write,inspect}) => {
 write("babel.config.cjs", 'throw new Error("project configuration must not run");');
 assert.equal(inspect().ok,true);
}));

test("path-like and option-like baselines are rejected", () => fixture(({cwd}) => {
 for(const base of ["--help","HEAD","../../outside",undefined]) assert.throws(()=>inspectRefactor({cwd,base}),/commit SHA/);
}));

test("ambient Git directory overrides cannot redirect inspection", () => fixture(({cwd,inspect}) => {
 const keys=["GIT_DIR","GIT_WORK_TREE","GIT_INDEX_FILE"];
 const before=new Map(keys.map(k=>[k,process.env[k]]));
 try {for(const key of keys)process.env[key]=join(cwd,"missing"); assert.equal(inspect().ok,true);}
 finally {for(const [key,value] of before)if(value===undefined)delete process.env[key];else process.env[key]=value;}
}));

test("repository policy permits only the five reviewed voice API retirements", () => {
 assert.equal(typeof integrity.isReviewedApiRetirement, "function");
 for (const name of ["startRealtime", "RealtimeCallbacks", "RealtimeOptions"]) {
  assert.equal(integrity.isReviewedApiRetirement({path:"src/voice/index.ts",name,kind:"removed-export"}),true);
 }
 assert.equal(integrity.isReviewedApiRetirement({path:"src/voice/realtime.ts",kind:"deleted-module"}),true);
 assert.equal(integrity.isReviewedApiRetirement({path:"src/voice/scripts.ts",name:"VOICE_REALTIME_SCRIPT",kind:"removed-export"}),true);
 for (const error of [
  {path:"src/voice/index.ts",name:"speak",kind:"removed-export"},
  {path:"src/voice/index.ts",name:"startRealtime",kind:"value-became-type-only"},
  {path:"src/agent/index.ts",name:"startRealtime",kind:"removed-export"},
  {path:"src/voice/index.ts",kind:"deleted-module"},
 ]) assert.equal(integrity.isReviewedApiRetirement(error),false);
});

test("repository verify runs the actual pinned API scan as well as its self-tests", () => {
 const pkg=JSON.parse(readFileSync(new URL("../package.json",import.meta.url),"utf8"));
 assert.match(pkg.scripts["test:refactor"], /node scripts\/refactor-integrity\.mjs --repository-policy/);
 assert.match(pkg.scripts.verify, /bun run test:refactor/);
});

test("repository policy refuses an alternate baseline", () => {
 assert.throws(() => inspectRefactor({base:"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",repositoryPolicy:true}), /baseline cannot be overridden/);
});

test("parallel-reviewed retirements (2026-11-18) are permitted", () => {
 // Sample pins from the 138-entry reviewed set (see REVIEWED_EXPORT_REMOVALS);
 // every entry was verified per-entry by parallel review agents: removal
 // commit identified, zero live references repo-wide.
 for (const [path,name] of [
  ["src/agent/ultrathink.ts","detectThinkTier"],
  ["src/lsp/types.ts","TextDocumentIdentifier"],
  ["src/tui2/shared/App.tsx","TUTORIAL_CARDS"],
  ["src/session/sqlite-store.ts","searchMessages"],
  ["src/telemetry/index.ts","Metric"],
 ]) assert.equal(integrity.isReviewedApiRetirement({path,name,kind:"removed-export"}),true);
 // Fabricated siblings must stay unreviewed.
 assert.equal(integrity.isReviewedApiRetirement({path:"src/agent/ultrathink.ts",name:"notReviewedByAnyone",kind:"removed-export"}),false);
 assert.equal(integrity.isReviewedApiRetirement({path:"src/tui2/shared/App.tsx",kind:"deleted-module"}),false);
});

test("repository policy accepts either pinned baseline but nothing else", () => {
 assert.throws(() => inspectRefactor({base:"468a95de",repositoryPolicy:true}), /baseline cannot be overridden/);
});

test("repository baseline falls back to the first pinned commit present in the clone", () => fixture(({cwd,base,git,write}) => {
 const missing="0".repeat(40);
 assert.equal(integrity.selectRepositoryBaseline(cwd,[missing,base]),base);
 write("module.ts","export const retained = 1;\nexport const later = 2;\n"); git("commit","-am","later");
 const later=git("rev-parse","HEAD");
 // Order is precedence: the historical base wins whenever it exists.
 assert.equal(integrity.selectRepositoryBaseline(cwd,[base,later]),base);
 assert.equal(integrity.selectRepositoryBaseline(cwd,[later,base]),later);
}));

test("missing repository baselines report cleanly instead of a raw git failure", () => fixture(({cwd}) => {
 const missing=["0".repeat(40),"1".repeat(40)];
 assert.throws(() => integrity.selectRepositoryBaseline(cwd,missing), err => {
  assert.match(err.message,/repository policy baseline not found/);
  assert.match(err.message,/git fetch --unshallow/);
  for (const sha of missing) assert.ok(err.message.includes(sha));
  return true;
 });
}));

test("the OSS-tree enterprise plugin filter removal is reviewed", () => {
 assert.equal(integrity.isReviewedApiRetirement({path:"src/cli/headless-runtime-setup.ts",name:"filterEnterprisePlugins",kind:"removed-export"}),true);
 assert.equal(integrity.isReviewedApiRetirement({path:"src/cli/headless-runtime-setup.ts",name:"setupHeadlessHooksAndPlugins",kind:"removed-export"}),false);
});
