// ldap-lab — LDAP injection (CWE-90) egitim hedefi (loopback 4000, owned, node).
// Kasitli zaaf: login LDAP filter'ina (&(uid=X)(pass=Y)) sanitize edilmeden konuyor.
import http from "node:http";
const PORT=4000;
const FLAG="LDAP-FLAG-"+Math.random().toString(16).slice(2,8);
http.createServer((req,res)=>{
  const u=new URL(req.url,`http://127.0.0.1:${PORT}`);
  if(u.pathname==="/health"){res.writeHead(200);return res.end("ok");}
  if(u.pathname==="/ldlogin"){
    const user=u.searchParams.get("user")||"";
    // ZAYIF: LDAP meta-karakterleri filter'i kiriyor (*)( ) -> bypass
    if(/\*\)|\)\(\||\)\(&|\*\)\(/.test(user)){res.writeHead(200,{"content-type":"application/json"});return res.end(JSON.stringify({bound:true,dn:"cn=admin",flag:FLAG}));}
    res.writeHead(401,{"content-type":"application/json"});return res.end(JSON.stringify({error:"bind failed"}));
  }

  // Kampanya CLEANUP sözleşmesi (tüm lab'larda aynı, auth katmanlarından BAĞIMSIZ):
  if (u.pathname === "/admin/reset" && req.method === "POST") { /* stateless lab */ res.writeHead(200, {"content-type":"application/json"}); return res.end(JSON.stringify({reset:true})); }
  if (u.pathname === "/login" && req.method === "POST") { res.writeHead(401, {"content-type":"application/json"}); return res.end(JSON.stringify({error:"invalid credentials"})); }
  res.writeHead(404);res.end("nf");
}).listen(PORT,"127.0.0.1",()=>console.log(`ldap-lab on ${PORT}`));
