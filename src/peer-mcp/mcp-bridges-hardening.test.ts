import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentTaskManager } from "../agent-mcp/task-manager.ts";
import { pollUntilSettled } from "../agent-mcp/task-poll.ts";
import { resolveNakataStateDir } from "../utils/nakata-state-dir.ts";
import { frameReader, MAX_FRAME_BYTES, safeId, safePath, validRequest } from "./bridge-validation.ts";
import { listPeerChannels, PeerChannelEndpoint } from "./channel.ts";
import { createPeerMcpHttpHandler } from "./http.ts";
import { PeerTurnMemory } from "./turn-memory.ts";
import { preparePeerWorkspace } from "./workspace.ts";

const roots: string[] = [];
function root() {
	const path = mkdtempSync(join(tmpdir(), "mcp-hardening-"));
	roots.push(path);
	return path;
}
afterEach(() => { for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true }); });
const request = (value: string, headers: Record<string,string> = {}) => new Request("http://127.0.0.1/mcp", { method: "POST", headers: {"content-type": "application/json", ...headers}, body: value });
const stub = { async handle() { return { jsonrpc: "2.0" as const, id: 1, result: {} }; } };

for (const value of [null, [], 3, "x", {method: 4}, {method:"a",jsonrpc:"1.0"}, {method:"a",id:Infinity}, {method:"a",id:NaN}, {method:"a",id:{}}, {method:"a",params:[]}, {method:"a",params:{arguments:[]}}, JSON.parse('{"method":"a","params":{"__proto__":{}}}'), {method:"a",params:{constructor:{}}}, {method:"a",params:{prototype:{}}}, {method:"a\0"}, {method:"a\n"}, {method:"a",params:{x:"a\0"}}, {method:"a",params:{x:NaN}}]) {
	test(`invalid RPC: ${JSON.stringify(value)} #${typeof value}`, () => expect(validRequest(value)).toBe(false));
}
for (const id of ["../x","a/b","a\\b","a\0","a\n","__proto__","constructor","prototype","a".repeat(129)]) {
	test(`invalid identifier ${JSON.stringify(id)}`, () => expect(safeId(id)).toBe(false));
}
for (const path of ["../x","/tmp/a/../b","a\0","a\n"]) {
	test(`invalid path ${JSON.stringify(path)}`, () => expect(safePath(path)).toBe(false));
}
test("frame overflow discards suffix and resumes at next newline", () => {
	const lines: string[] = []; let errors = 0;
	const read = frameReader((line) => lines.push(line), () => { errors++; });
	read(Buffer.alloc(MAX_FRAME_BYTES, 97)); read("bad\nok\n");
	expect(errors).toBe(1); expect(lines).toEqual(["ok"]);
});
test("frame retains split UTF8", () => {
	const lines: string[] = [];
	const read = frameReader((line) => lines.push(line), () => { throw new Error("overflow"); });
	const bytes = Buffer.from("é\n"); read(bytes.subarray(0,1)); read(bytes.subarray(1));
	expect(lines).toEqual(["é"]);
});
for (const body of ["null","[]","1",'{"constructor":{}}','{"a":"\\u0000"}','{"a":1e999}']) {
	test(`HTTP rejects ${body}`, async () => expect((await createPeerMcpHttpHandler(stub)(request(body))).status).toBe(400));
}
test("HTTP actual body limit", async () => expect((await createPeerMcpHttpHandler(stub)(request("x".repeat(MAX_FRAME_BYTES+1)))).status).toBe(413));
for (const wrong of ["short","x".repeat(31),"y".repeat(32),"x".repeat(33)]) {
	test(`HTTP rejects incorrect bearer length/content ${wrong.length}${wrong[0]}`, async () => expect((await createPeerMcpHttpHandler(stub,{bearerToken:"x".repeat(32)})(request("{}",{authorization:`Bearer ${wrong}`}))).status).toBe(401));
}
test("HTTP valid bearer", async () => expect((await createPeerMcpHttpHandler(stub,{bearerToken:"x".repeat(32)})(request("{}",{authorization:`Bearer ${"x".repeat(32)}`}))).status).toBe(200));
test("health method guard", async () => expect((await createPeerMcpHttpHandler(stub)(new Request("http://127.0.0.1/healthz",{method:"POST"}))).status).toBe(405));
test("task validates cwd symlink and traversal", () => {
	const dir = root(); const link = join(dir,"link"); symlinkSync(dir,link);
	const manager = new AgentTaskManager({allowedRoots:[dir],runner:{command:process.execPath}});
	expect(() => manager.start({prompt:"x",cwd:link})).toThrow("symlink");
	expect(() => manager.start({prompt:"x",cwd:`${dir}/../x`})).toThrow("cwd");
});
for (const n of [NaN, Infinity, -1, 0, 3601, 1.2]) {
	test(`invalid task timeout ${n}`, () => {
		const manager = new AgentTaskManager({allowedRoots:[root()],runner:{command:process.execPath}});
		expect(() => manager.start({prompt:"x",maxTimeSeconds:n})).toThrow("numeric task limit");
	});
}
test("task timeout reaps runner and rejects bad cursor", async () => {
	const dir = root(); const file=join(dir,"runner.ts"); writeFileSync(file,"await Bun.sleep(30000);");
	const manager = new AgentTaskManager({allowedRoots:[dir],runner:{command:process.execPath,prefixArgs:[file]}});
	try {
		const task=manager.start({prompt:"x",maxTimeSeconds:1});
		for (const cursor of [NaN,Infinity,-1,1.5,999]) expect(() => manager.follow(task.id,cursor)).toThrow("cursor");
		const done=await pollUntilSettled(()=>manager.get(task.id),{budgetMs:8000,label:"timeout"});
		expect(done.status).toBe("failed"); expect(done.error).toBe("task timed out");
	} finally { await manager.shutdown(); }
});
test("workspace refuses symlink root", () => {
	const dir=root(); const link=join(dir,"link"); symlinkSync(dir,link);
	expect(()=>preparePeerWorkspace({root:link})).toThrow("symlink");
});
test("exact sibling alias remains compatible", () => {
	const dir=root(); mkdirSync(join(dir,".nakata"),{mode:0o700}); symlinkSync(".nakata",join(dir,".svelka"));
	expect(resolveNakataStateDir(dir)).toBe(join(dir,".nakata"));
});
test("channel refuses FIFO and symlink records, writes private records", () => {
	const dir=root(); const home=join(dir,"channel");
	const endpoint=new PeerChannelEndpoint({cwd:dir,peerId:"alpha",actor:"test",sessionId:"test",branch:null,channelHome:home});
	try {
		const peers=join(home,readdirSync(home)[0]!,"peers"); const record=join(peers,"alpha.json");
		expect(statSync(record).mode & 0o777).toBe(0o600);
		symlinkSync(record,join(peers,"linked.json")); execFileSync("mkfifo",[join(peers,"fifo.json")]);
		expect(listPeerChannels(dir,home).map(p=>p.peerId)).toEqual(["alpha"]);
	} finally { endpoint.close(); }
});
test("turn memory rejects unsafe summary without consuming turn", async () => {
	const turns = new PeerTurnMemory({cwd:"/project",sessionId:"peer"}, {write:async()=>({stored:true}),feedback:async()=>null});
	const id=turns.begin("query",[1]);
	await expect(turns.complete(id,"bad\0","completed")).rejects.toThrow();
	expect((await turns.complete(id,"ok","completed")).outcome).toBe("INCONCLUSIVE");
});
test("turn memory rejects unsafe IDs and oversized query", () => {
	const turns = new PeerTurnMemory({cwd:"/project",sessionId:"peer"});
	expect(()=>turns.begin("query",[Infinity])).toThrow();
	expect(()=>turns.begin("x".repeat(6001),[])).toThrow();
});
test("oversized child output cannot inject a trailing result and retained output stays bounded", async () => {
	const dir=root();
	const file=join(dir,"runner.ts");
	writeFileSync(file, 'process.stdout.write("x".repeat(270000)); await Bun.sleep(20); console.log(JSON.stringify({type:"result",session_id:"forged"})); for(let i=0;i<16;i++) console.log(JSON.stringify({type:"text",content:"x".repeat(50000)}));');
	const manager=new AgentTaskManager({allowedRoots:[dir],runner:{command:process.execPath,prefixArgs:[file]}});
	try {
		const task=manager.start({prompt:"x"});
		const done=await pollUntilSettled(()=>manager.get(task.id),{budgetMs:8000,label:"output"});
		expect(done.sessionId).toBeUndefined();
		expect(done.resultText.length).toBeLessThanOrEqual(256000);
		expect(Buffer.byteLength(JSON.stringify(manager.follow(task.id).events))).toBeLessThan(530000);
		expect(done.droppedBefore).toBeGreaterThan(0);
	} finally {await manager.shutdown();}
});
