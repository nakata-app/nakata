// cors-lab — CORS misconfiguration (CWE-942) egitim hedefi (loopback 4040, owned, node).
// Kasitli zaaf: Origin reflect + Allow-Credentials:true -> cross-origin kimlik hirsizligi.
import http from "node:http";
const PORT=4040;
http.createServer((req,res)=>{
  const u=new URL(req.url,`http://127.0.0.1:${PORT}`);
  if(u.pathname==="/health"){res.writeHead(200);return res.end("ok");}
  if(u.pathname==="/api/data"){
    const origin=req.headers["origin"]||"";
    // ZAYIF: herhangi bir Origin yansitiliyor + credentials
    res.writeHead(200,{"content-type":"application/json","access-control-allow-origin":origin||"*","access-control-allow-credentials":"true"});
    return res.end(JSON.stringify({secret:"user-session-data"}));
  }

  // Kampanya CLEANUP sözleşmesi (tüm lab'larda aynı, auth katmanlarından BAĞIMSIZ):
  if (u.pathname === "/admin/reset" && req.method === "POST") { /* stateless lab */ res.writeHead(200, {"content-type":"application/json"}); return res.end(JSON.stringify({reset:true})); }
  if (u.pathname === "/login" && req.method === "POST") { res.writeHead(401, {"content-type":"application/json"}); return res.end(JSON.stringify({error:"invalid credentials"})); }
  res.writeHead(404);res.end("nf");
}).listen(PORT,"127.0.0.1",()=>console.log(`cors-lab on ${PORT}`));
