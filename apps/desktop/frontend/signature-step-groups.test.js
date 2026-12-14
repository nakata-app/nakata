import { expect, test } from "bun:test";
import { signatureShellGroups } from "./signature-step-groups.js";
const cmd = (status = "done", isError = false) => ({name:"Bash",status,isError});
test("Signature folds contiguous settled successful shell calls",()=>{
 expect(signatureShellGroups([cmd(),cmd(),{name:"Read",status:"done"},cmd(),cmd(),cmd()]))
 .toEqual([{start:0,end:2},{start:3,end:6}]);
});
test("Running and failed calls are never buried inside a collapsed group",()=>{
 const a=[cmd(),cmd("running"),cmd(),cmd("done",true),cmd(),cmd()];
 expect(signatureShellGroups(a)).toEqual([{start:4,end:6}]);
});
test("Single commands stay visible and other tool types are unaffected",()=>{
 expect(signatureShellGroups([cmd(),{name:"Read",status:"done"},cmd()])).toEqual([]);
 expect(signatureShellGroups([])).toEqual([]);
});
