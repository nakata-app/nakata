import { expect, test } from "bun:test";
const modulePath = new URL("./headless-options.ts", import.meta.url).pathname;
function invoke(name: string, argv: string[]) {
 const source = `import * as options from ${JSON.stringify(modulePath)}; process.argv=["bun","fixture",...${JSON.stringify(argv)}]; console.log(JSON.stringify(options[${JSON.stringify(name)}]()));`;
 const result = Bun.spawnSync([process.execPath, "-e", source], {env:{PATH:process.env.PATH ?? "", HOME:process.env.HOME ?? ""}});
 return {code:result.exitCode, out:result.stdout.toString().trim(), error:result.stderr.toString()};
}

test("headless option policy can be imported without starting an agent", () => {
 expect(invoke("resolveOutputFormat", [])).toMatchObject({code:0,out:JSON.stringify("text")});
 expect(invoke("resolveOutputFormat", ["--output-format","stream-json"])).toMatchObject({code:0,out:JSON.stringify("stream-json")});
 expect(invoke("resolveMaxTurns", ["--max-turns","7"])).toMatchObject({code:0,out:"7"});
 expect(invoke("resolveMaxMs", ["--max-time","1.25"])).toMatchObject({code:0,out:"1250"});
});

test("--model and its -m alias both override the run model", () => {
 expect(invoke("resolveModelArg", ["--model", "deepseek-v4-pro"]).out).toBe(JSON.stringify("deepseek-v4-pro"));
 expect(invoke("resolveModelArg", ["-m", "deepseek-v4-pro"]).out).toBe(JSON.stringify("deepseek-v4-pro"));
});

test("permission arguments preserve rule spaces and explicit deny rules", () => {
 const result=invoke("resolvePermissionFlags",["--allowedTools","Read,Bash(git status:*)","--disallowedTools","Bash(git push:*)","--permission-mode","plan"]);
 expect(result.code).toBe(0);
 expect(JSON.parse(result.out)).toEqual({mode:"plan",allow:["Read","Bash(git status:*)"],deny:["Bash(git push:*)"]});
});

test("invalid flags fail before provider or session bootstrap", () => {
 for (const [name, argv] of [["resolveMaxTurns",["--max-turns","0"]],["resolveMaxMs",["--max-time","Infinity"]],["resolveOutputFormat",["--output-format","bad"]],["resolveJsonSchema",["--json-schema","[]"]],["resolveModelArg",["--model"]]] as const) {
  const result=invoke(name,[...argv]); expect(result.code).toBe(2); expect(result.error).toContain("error:");
 }
});
