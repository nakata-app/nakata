// hostpoison-lab — Host/X-Forwarded-Host reset poisoning (CWE-644) egitim hedefi
// (loopback 4070, owned, node). Kasitli zaaf: parola-reset linki guvenilmeyen
// X-Forwarded-Host basligindan kuruluyor -> saldirgan token'i kendi domain'ine ceker.
import http from "node:http";
import crypto from "node:crypto";
const PORT=4070;
http.createServer(async (req,res)=>{
  const u=new URL(req.url,`http://127.0.0.1:${PORT}`);
  if(u.pathname==="/health"){res.writeHead(200);return res.end("ok");}
  if(u.pathname==="/forgot"&&req.method==="POST"){
    const host=req.headers["x-forwarded-host"]||req.headers["host"]||"app.local"; // ZAYIF: XFH guveniliyor
    const token=crypto.randomBytes(8).toString("hex");
    const resetLink=`https://${host}/reset?token=${token}`;
    res.writeHead(200,{"content-type":"application/json"});return res.end(JSON.stringify({sent:true,resetLink}));
  }

  // Kampanya CLEANUP sözleşmesi (tüm lab'larda aynı, auth katmanlarından BAĞIMSIZ):
  if (u.pathname === "/admin/reset" && req.method === "POST") { /* stateless lab */ res.writeHead(200, {"content-type":"application/json"}); return res.end(JSON.stringify({reset:true})); }
  if (u.pathname === "/login" && req.method === "POST") { res.writeHead(401, {"content-type":"application/json"}); return res.end(JSON.stringify({error:"invalid credentials"})); }
  res.writeHead(404);res.end("nf");
}).listen(PORT,"127.0.0.1",()=>console.log(`hostpoison-lab on ${PORT}`));
