import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertNoSymlinkAncestors } from "./private-path.ts";

test("private path preflight permits the OS temporary directory and missing descendants", () => {
 const home=mkdtempSync(join(tmpdir(),"private-path-"));
 try { expect(()=>assertNoSymlinkAncestors(join(home,"new","state.json"),"test")).not.toThrow(); }
 finally {rmSync(home,{recursive:true,force:true});}
});
test("private path preflight rejects custom and dangling ancestor symlinks",()=>{
 const home=realpathSync(mkdtempSync(join(tmpdir(),"private-path-")));
 try {
  mkdirSync(join(home,"actual"));symlinkSync(join(home,"actual"),join(home,"link"));
  expect(()=>assertNoSymlinkAncestors(join(home,"link","state.json"),"test")).toThrow("test refuses symlink");
  symlinkSync(join(home,"missing"),join(home,"dangling"));
  expect(()=>assertNoSymlinkAncestors(join(home,"dangling","state.json"),"test")).toThrow("test refuses symlink");
  symlinkSync(join(home,"actual"),join(home,"tmp"));
  expect(()=>assertNoSymlinkAncestors(join(home,"tmp","state.json"),"test")).toThrow("test refuses symlink");
 }finally{rmSync(home,{recursive:true,force:true});}
});
test.skipIf(process.platform!=="darwin")("only canonical Darwin aliases remain usable",()=>{
 for(const dir of ["/tmp","/var","/etc"])
  expect(()=>assertNoSymlinkAncestors(dir,"test")).not.toThrow();
});
