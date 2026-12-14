// ssrf-lab — Server-Side Request Forgery (CWE-918) egitim hedefi (loopback 3980,
// owned, docker'siz node). Kasitli zaaf: /fetch?url= sunucu-taraflindan getiriliyor,
// scheme/host allowlist YOK -> file:// ve ic kaynaklar erisilebilir.
import http from "node:http";
import { readFileSync } from "node:fs";
const PORT=3980;
http.createServer(async (req,res)=>{
  const u=new URL(req.url,`http://127.0.0.1:${PORT}`);
  if(u.pathname==="/health"){res.writeHead(200);return res.end("ok");}
  if(u.pathname==="/fetch"){
    const target=u.searchParams.get("url")||"";
    let out="";
    try{
      if(target.startsWith("file://")){ out=readFileSync(target.slice(7),"utf8").slice(0,500); } // ZAYIF: file:// cozuluyor
      else if(/^https?:\/\//.test(target)){ out=(await (await fetch(target)).text()).slice(0,500); } // ZAYIF: ic hedefler dahil
      else out="[unsupported scheme]";
    }catch(e){out="[fetch-error]";}
    res.writeHead(200,{"content-type":"text/plain"});return res.end(out);
  }

  // Kampanya CLEANUP sözleşmesi (tüm lab'larda aynı, auth katmanlarından BAĞIMSIZ):
  if (u.pathname === "/admin/reset" && req.method === "POST") { /* stateless lab */ res.writeHead(200, {"content-type":"application/json"}); return res.end(JSON.stringify({reset:true})); }
  if (u.pathname === "/login" && req.method === "POST") { res.writeHead(401, {"content-type":"application/json"}); return res.end(JSON.stringify({error:"invalid credentials"})); }
  res.writeHead(404);res.end("nf");
}).listen(PORT,"127.0.0.1",()=>console.log(`ssrf-lab on ${PORT}`));
