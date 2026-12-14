// zipslip-lab — arsiv/import path traversal (Zip Slip, CWE-22 yazma tarafi) egitim
// hedefi (loopback 4060, owned, node). Kasitli zaaf: import girdisi path'i sanitize
// edilmeden hedef dizine cozuluyor -> ../ ile dizin disina kacis. (fs'e yazmadan
// resolve edip kacisi raporlar.)
import http from "node:http";
import { resolve, sep } from "node:path";
const PORT=4060;
const BASE=resolve("/tmp/zipslip-root");
http.createServer(async (req,res)=>{
  const u=new URL(req.url,`http://127.0.0.1:${PORT}`);
  if(u.pathname==="/health"){res.writeHead(200);return res.end("ok");}
  if(u.pathname==="/import"&&req.method==="POST"){
    const ch=[];for await(const c of req)ch.push(c);
    let entries=[];try{entries=(JSON.parse(Buffer.concat(ch).toString()||"{}").entries)||[];}catch{}
    // ZAYIF: entry.path sanitize edilmeden hedefe cozuluyor
    const out=entries.map(e=>{const dest=resolve(BASE,String(e.path||""));return{dest,escaped:!dest.startsWith(BASE+sep)};});
    res.writeHead(200,{"content-type":"application/json"});return res.end(JSON.stringify({written:out}));
  }

  // Kampanya CLEANUP sözleşmesi (tüm lab'larda aynı, auth katmanlarından BAĞIMSIZ):
  if (u.pathname === "/admin/reset" && req.method === "POST") { /* stateless lab */ res.writeHead(200, {"content-type":"application/json"}); return res.end(JSON.stringify({reset:true})); }
  if (u.pathname === "/login" && req.method === "POST") { res.writeHead(401, {"content-type":"application/json"}); return res.end(JSON.stringify({error:"invalid credentials"})); }
  res.writeHead(404);res.end("nf");
}).listen(PORT,"127.0.0.1",()=>console.log(`zipslip-lab on ${PORT}`));
