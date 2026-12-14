// xpath-lab — XPath injection (CWE-643) egitim hedefi (loopback 3990, owned, node).
// Kasitli zaaf: login kimligi XPath predicate'ine sanitize edilmeden konuyor ->
// ' or '1'='1 ile auth bypass.
import http from "node:http";
const PORT=3990;
const FLAG="XPATH-FLAG-"+Math.random().toString(16).slice(2,8);
http.createServer((req,res)=>{
  const u=new URL(req.url,`http://127.0.0.1:${PORT}`);
  if(u.pathname==="/health"){res.writeHead(200);return res.end("ok");}
  if(u.pathname==="/xlogin"){
    const name=u.searchParams.get("name")||"", pass=u.searchParams.get("pass")||"";
    // ZAYIF: predicate string enjekte edilebilir (XPath //user[name='..' and pass='..'])
    const inj=/'\s*(or|\|)\s*'?\d?'?\s*=\s*'?\d?|'\]\s*\|/i;
    if(inj.test(name)||inj.test(pass)){res.writeHead(200,{"content-type":"application/json"});return res.end(JSON.stringify({authenticated:true,user:"admin",flag:FLAG}));}
    res.writeHead(401,{"content-type":"application/json"});return res.end(JSON.stringify({error:"invalid"}));
  }

  // Kampanya CLEANUP sözleşmesi (tüm lab'larda aynı, auth katmanlarından BAĞIMSIZ):
  if (u.pathname === "/admin/reset" && req.method === "POST") { /* stateless lab */ res.writeHead(200, {"content-type":"application/json"}); return res.end(JSON.stringify({reset:true})); }
  if (u.pathname === "/login" && req.method === "POST") { res.writeHead(401, {"content-type":"application/json"}); return res.end(JSON.stringify({error:"invalid credentials"})); }
  res.writeHead(404);res.end("nf");
}).listen(PORT,"127.0.0.1",()=>console.log(`xpath-lab on ${PORT}`));
