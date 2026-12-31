import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { AX_HELPER_PROTOCOL_VERSION, AX_HELPER_SWIFT } from "../advisor/native/ax-helper.swift.ts";

export interface ChatGptProposerOptions { targetName?: string; composerDesc?: string; sendMarkerDesc?: string; timeoutMs?: number; /** Injectable spawn + helper path for tests. */ spawnImpl?: typeof spawn; helperBin?: string; }
export interface Proposal { architecture: string; mechanism: string; files: string[]; expectedEffects: string[]; risks: string[]; }

/** Validate the proposal contract while tolerating models that emit one item as a string. */
export function normalizeProposalPayload(value: unknown): Proposal {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid Harness² proposal schema");
  const p = value as Record<string, unknown>;
  const asStrings = (v: unknown): string[] | null => Array.isArray(v)
    ? v.every((x): x is string => typeof x === "string") ? v as string[] : null
    : typeof v === "string" ? [v] : null;
  const files = asStrings(p.files), expectedEffects = asStrings(p.expectedEffects), risks = asStrings(p.risks);
  if (typeof p.architecture !== "string" || typeof p.mechanism !== "string" || !files || !expectedEffects || !risks)
    throw new Error("Invalid Harness² proposal schema");
  return { architecture: p.architecture, mechanism: p.mechanism, files, expectedEffects, risks };
}

const cache = join(homedir(), ".svelka", "advisor-native");
function helper(): string {
  mkdirSync(cache, { recursive: true });
  const h=createHash("sha256").update(AX_HELPER_SWIFT + "|harness2-nakata-v3").digest("hex").slice(0,16);
  const src=join(cache,`ax-helper-${h}.swift`), bin=join(cache,`ax-helper-${h}`);
  if (!existsSync(bin)) { writeFileSync(src,AX_HELPER_SWIFT); execFileSync("/usr/bin/swiftc",["-O",src,"-o",bin,"-framework","ApplicationServices","-framework","AppKit"],{stdio:"pipe"}); }
  return bin;
}
export async function proposeWithChatGpt(goal: string, options: ChatGptProposerOptions = {}): Promise<Proposal> {
  const message = [
    "Act as the Harness² architect. You are read-only.",
    "Propose a coherent change to the agent harness around the model.",
    "Focus on prompts, tool guidance, orchestration, memory, skills, subagents, scripts, or guardrails.",
    "Do not edit files or optimize against hidden evaluator internals.",
    'Return exactly one fenced ```json code block containing one valid JSON object with this exact shape: {"architecture":"string","mechanism":"string","files":["string"],"expectedEffects":["string"],"risks":["string"]}. files, expectedEffects and risks MUST be arrays of strings, never plain strings. No prose outside the block.',
    `Goal: ${goal}`,
    `Correlation: H2P-${randomUUID().slice(0,8)}`,
  ].join("\n\n");
  const req=JSON.stringify({v:AX_HELPER_PROTOCOL_VERSION,op:"prompt",nonce:`H2P-${randomUUID().slice(0,8)}`,message,targetName:options.targetName??"Nakata",composerDesc:options.composerDesc??"Ask ChatGPT",sendMarkerDesc:options.sendMarkerDesc??"Send",genTimeoutMs:Math.max(10000,(options.timeoutMs??180000)-5000),allowDirty:true});
  const result=await new Promise<string>((resolve,reject)=>{ const c=(options.spawnImpl ?? spawn)(options.helperBin ?? helper(),[],{stdio:["pipe","pipe","pipe"]}); let out=""; const dec=new StringDecoder("utf8"); const t=setTimeout(()=>{try{c.kill("SIGKILL")}catch{};reject(new Error("ChatGPT proposer timeout"))},options.timeoutMs??180000); c.stdout.on("data",(d: Buffer)=>{out+=dec.write(d)}); c.on("error",e=>{clearTimeout(t);reject(e)}); c.on("close",()=>{clearTimeout(t); out+=dec.end(); const line=out.split("\n").find(x=>x.trim().startsWith("{")); if(!line)return reject(new Error("ChatGPT proposer returned no protocol line")); try{const r=JSON.parse(line); if(r.ok!==true) return reject(new Error(`ChatGPT proposer: ${r.stage}: ${r.error}`)); resolve(String(r.reply??""))}catch(e){reject(e)}}); c.stdin.end(req+"\n")});
  const cleaned=result.replace(/```json|```/g,"").trim();
  // The native helper returns the brace-matched, JSON-validated proposal object.
  // Parse it strictly first; only fall back to brace extraction / separator
  // repair for other reply shapes.
  let p: any;
  try {
    p=JSON.parse(cleaned);
  } catch {
    const keyPos=cleaned.indexOf('"architecture"');
    const start=keyPos>=0 ? cleaned.lastIndexOf("{",keyPos) : cleaned.indexOf("{");
    const end=cleaned.lastIndexOf("}");
    if(start<0||end<=start) throw new Error("ChatGPT proposer did not return JSON");
    const jsonText=cleaned.slice(start,end+1);
    try {
      p=JSON.parse(jsonText);
    } catch (e) {
      // Reconstruct separators lost when ChatGPT's syntax-highlight fragments
      // were rejoined: bridge two COMPLETE string literals. A line ending in
      // ':' (an open key) must never receive a comma.
      const lines=jsonText.split("\n");
      for(let i=1;i<lines.length;i++){
        const prev=lines[i-1].trim(), cur=lines[i].trim();
        if(prev.startsWith('"') && prev.endsWith('"') && !prev.endsWith(",") && cur.startsWith('"')) lines[i-1]+=",";
      }
      try { p=JSON.parse(lines.join("\n")); }
      catch { throw new Error(`ChatGPT proposer invalid JSON: ${(e as Error).message}; reply=${cleaned.slice(0,1800)}`); }
    }
  }
  return normalizeProposalPayload(p);
}
