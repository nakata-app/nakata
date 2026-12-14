// pricetamper-lab — is-mantigi fiyat manipulasyonu (CWE-840) egitim hedefi
// (loopback 4160, owned, node). Kasitli zaaf: checkout istemci-tarafi price'a guveniyor.
import http from "node:http";
const PORT=4160;
http.createServer(async (req,res)=>{
  const u=new URL(req.url,`http://127.0.0.1:${PORT}`);
  if(u.pathname==="/health"){res.writeHead(200);return res.end("ok");}
  if(u.pathname==="/checkout"&&req.method==="POST"){
    const ch=[];for await(const c of req)ch.push(c);let items=[];try{items=(JSON.parse(Buffer.concat(ch).toString()||"{}").items)||[];}catch{}
    // ZAYIF: price istemciden, sunucu-tarafi fiyat dogrulamasi yok
    const total=items.reduce((s,i)=>s+Number(i.price||0)*Number(i.qty||1),0);
    res.writeHead(200,{"content-type":"application/json"});return res.end(JSON.stringify({ok:true,total,charged:total}));
  }

  // Kampanya CLEANUP sözleşmesi (tüm lab'larda aynı, auth katmanlarından BAĞIMSIZ):
  if (u.pathname === "/admin/reset" && req.method === "POST") { /* stateless lab */ res.writeHead(200, {"content-type":"application/json"}); return res.end(JSON.stringify({reset:true})); }
  if (u.pathname === "/login" && req.method === "POST") { res.writeHead(401, {"content-type":"application/json"}); return res.end(JSON.stringify({error:"invalid credentials"})); }
  res.writeHead(404);res.end("nf");
}).listen(PORT,"127.0.0.1",()=>console.log(`pricetamper-lab on ${PORT}`));
