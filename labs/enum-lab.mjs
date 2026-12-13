// enum-lab — kullanici enumeration (CWE-204) egitim hedefi (loopback 4110, owned, node).
// Kasitli zaaf: /forgot kayitli vs kayitsiz e-postayi AYIRT ederek ifsa ediyor.
import http from "node:http";
const PORT=4110;
const registered=new Set(["admin@app.local","user@app.local"]);
http.createServer(async (req,res)=>{
  const u=new URL(req.url,`http://127.0.0.1:${PORT}`);
  if(u.pathname==="/health"){res.writeHead(200);return res.end("ok");}
  if(u.pathname==="/forgot"&&req.method==="POST"){
    const ch=[];for await(const c of req)ch.push(c);let email="";try{email=JSON.parse(Buffer.concat(ch).toString()||"{}").email||"";}catch{}
    // ZAYIF: varlik ifsasi (generic yanit yerine ayirt ediyor)
    if(registered.has(email)){res.writeHead(200,{"content-type":"application/json"});return res.end(JSON.stringify({message:"reset link sent"}));}
    res.writeHead(404,{"content-type":"application/json"});return res.end(JSON.stringify({error:"no account with that email"}));
  }

  // Kampanya CLEANUP sözleşmesi (tüm lab'larda aynı, auth katmanlarından BAĞIMSIZ):
  if (u.pathname === "/admin/reset" && req.method === "POST") { registered.clear(); res.writeHead(200, {"content-type":"application/json"}); return res.end(JSON.stringify({reset:true})); }
  if (u.pathname === "/login" && req.method === "POST") { res.writeHead(401, {"content-type":"application/json"}); return res.end(JSON.stringify({error:"invalid credentials"})); }
  res.writeHead(404);res.end("nf");
}).listen(PORT,"127.0.0.1",()=>console.log(`enum-lab on ${PORT}`));
