// cmdi-lab — OS command injection egitim hedefi (loopback 127.0.0.1:3960, owned,
// docker'siz duz node). Kasitli zaaf: /diag/ping?host= girdisi sanitize edilmeden
// shell'e veriliyor -> komut enjeksiyonu.
import http from "node:http";
import { execSync } from "node:child_process";
const PORT=3960;
http.createServer((req,res)=>{
  const u=new URL(req.url,`http://127.0.0.1:${PORT}`);
  if(u.pathname==="/health"){res.writeHead(200);return res.end("ok");}
  if(u.pathname==="/diag/ping"){
    const host=u.searchParams.get("host")||"127.0.0.1";
    // ZAYIF: host dogrudan shell'e (enjekte edilebilir)
    let out;try{out=execSync(`ping -c1 ${host}`,{timeout:2500,encoding:"utf8"});}catch(e){out=String(e.stdout||e.message).slice(0,300);}
    res.writeHead(200,{"content-type":"text/plain"});return res.end(out);
  }

  // Kampanya CLEANUP sözleşmesi (tüm lab'larda aynı, auth katmanlarından BAĞIMSIZ):
  if (u.pathname === "/admin/reset" && req.method === "POST") { /* stateless lab */ res.writeHead(200, {"content-type":"application/json"}); return res.end(JSON.stringify({reset:true})); }
  if (u.pathname === "/login" && req.method === "POST") { res.writeHead(401, {"content-type":"application/json"}); return res.end(JSON.stringify({error:"invalid credentials"})); }
  res.writeHead(404);res.end("nf");
}).listen(PORT,"127.0.0.1",()=>console.log(`cmdi-lab on ${PORT}`));
