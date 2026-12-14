// errordisc-lab — verbose hata / stack-trace ifsasi (CWE-209) egitim hedefi
// (loopback 4100, owned, node). Kasitli zaaf: hata yakalanip err.stack dondurulüyor.
import http from "node:http";
const PORT=4100;
http.createServer(async (req,res)=>{
  const u=new URL(req.url,`http://127.0.0.1:${PORT}`);
  if(u.pathname==="/health"){res.writeHead(200);return res.end("ok");}
  if(u.pathname==="/api/process"&&req.method==="POST"){
    const ch=[];for await(const c of req)ch.push(c);
    try{const b=JSON.parse(Buffer.concat(ch).toString());const x=b.id.toFixed(2);res.writeHead(200);return res.end(JSON.stringify({ok:x}));}
    catch(e){res.writeHead(500,{"content-type":"application/json"});return res.end(JSON.stringify({error:String(e&&e.stack||e)}));} // ZAYIF: stack sizar
  }

  // Kampanya CLEANUP sözleşmesi (tüm lab'larda aynı, auth katmanlarından BAĞIMSIZ):
  if (u.pathname === "/admin/reset" && req.method === "POST") { /* stateless lab */ res.writeHead(200, {"content-type":"application/json"}); return res.end(JSON.stringify({reset:true})); }
  if (u.pathname === "/login" && req.method === "POST") { res.writeHead(401, {"content-type":"application/json"}); return res.end(JSON.stringify({error:"invalid credentials"})); }
  res.writeHead(404);res.end("nf");
}).listen(PORT,"127.0.0.1",()=>console.log(`errordisc-lab on ${PORT}`));
