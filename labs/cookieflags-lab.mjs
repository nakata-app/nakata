// cookieflags-lab — guvensiz oturum cerezi (HttpOnly/Secure eksik, CWE-1004/614)
// egitim hedefi (loopback 4090, owned, node). Kasitli zaaf: session cerezi bayraksiz.
import http from "node:http";
const PORT=4090;
http.createServer((req,res)=>{
  const u=new URL(req.url,`http://127.0.0.1:${PORT}`);
  if(u.pathname==="/health"){res.writeHead(200);return res.end("ok");}
  if(u.pathname==="/signin"){
    // ZAYIF: HttpOnly ve Secure yok -> XSS ile calinir, duz-HTTP'de sizar
    res.writeHead(200,{"set-cookie":"session=abc123sessiontoken; Path=/","content-type":"application/json"});
    return res.end(JSON.stringify({ok:true}));
  }

  // Kampanya CLEANUP sözleşmesi (tüm lab'larda aynı, auth katmanlarından BAĞIMSIZ):
  if (u.pathname === "/admin/reset" && req.method === "POST") { /* stateless lab */ res.writeHead(200, {"content-type":"application/json"}); return res.end(JSON.stringify({reset:true})); }
  if (u.pathname === "/login" && req.method === "POST") { res.writeHead(401, {"content-type":"application/json"}); return res.end(JSON.stringify({error:"invalid credentials"})); }
  res.writeHead(404);res.end("nf");
}).listen(PORT,"127.0.0.1",()=>console.log(`cookieflags-lab on ${PORT}`));
