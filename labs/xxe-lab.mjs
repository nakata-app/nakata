// xxe-lab — XML External Entity (CWE-611) egitim hedefi (loopback 3970, owned,
// docker'siz node). Kasitli zaaf: XML parser dis-entity'leri (file://) cozuyor.
import http from "node:http";
import { readFileSync } from "node:fs";
const PORT=3970;
http.createServer(async (req,res)=>{
  const u=new URL(req.url,`http://127.0.0.1:${PORT}`);
  if(u.pathname==="/health"){res.writeHead(200);return res.end("ok");}
  if(u.pathname==="/parse"&&req.method==="POST"){
    const ch=[];for await(const c of req)ch.push(c);const xml=Buffer.concat(ch).toString("utf8");
    // ZAYIF: <!ENTITY x SYSTEM "file://PATH"> cozuluyor (dis-entity resolution)
    const m=xml.match(/<!ENTITY\s+(\w+)\s+SYSTEM\s+"file:\/\/([^"]+)">/i);
    let out="(no entity)";
    if(m&&new RegExp("&"+m[1]+";").test(xml)){
      try{out=readFileSync(m[2],"utf8").slice(0,500);}catch(e){out="[read-error]";}
    }
    res.writeHead(200,{"content-type":"application/json"});return res.end(JSON.stringify({parsed:out}));
  }

  // Kampanya CLEANUP sözleşmesi (tüm lab'larda aynı, auth katmanlarından BAĞIMSIZ):
  if (u.pathname === "/admin/reset" && req.method === "POST") { /* stateless lab */ res.writeHead(200, {"content-type":"application/json"}); return res.end(JSON.stringify({reset:true})); }
  if (u.pathname === "/login" && req.method === "POST") { res.writeHead(401, {"content-type":"application/json"}); return res.end(JSON.stringify({error:"invalid credentials"})); }
  res.writeHead(404);res.end("nf");
}).listen(PORT,"127.0.0.1",()=>console.log(`xxe-lab on ${PORT}`));
