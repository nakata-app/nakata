import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadMcpServers } from "./config.ts";

test("MCP optional args normalize before enforcing array bounds",()=>{
 const home=mkdtempSync(join(tmpdir(),"mcp-optional-args-"));
 try {
  writeFileSync(join(home,".mcp.json"),JSON.stringify({mcpServers:{
   absent:{command:"bun"},nullable:{command:"bun",args:null},
   empty:{command:"bun",args:[]},invalid:{command:"bun",args:"not-an-array"},
   oversized:{command:"bun",args:Array(513).fill("x")},
   bounded:{command:"bun",args:Array(512).fill("x")}
  }}));
  const previous=process.env.SVELKA_PROFILE;delete process.env.SVELKA_PROFILE;
  try {
   const servers=loadMcpServers(home,home);
   expect(servers.map(s=>s.name)).toEqual(["absent","nullable","empty","bounded"]);
   for(const server of servers.slice(0,3))expect(server.args).toEqual([]);
   expect(servers[3]!.args).toHaveLength(512);
  }finally{if(previous===undefined)delete process.env.SVELKA_PROFILE;else process.env.SVELKA_PROFILE=previous;}
 }finally{rmSync(home,{recursive:true,force:true});}
});
