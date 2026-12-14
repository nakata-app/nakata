// csvinj-lab — CSV / formula injection (CWE-1236) egitim hedefi (loopback 4140, owned, node).
// Kasitli zaaf: kullanici girdisi CSV export'unda =/+/-/@ one-eki escape edilmeden yaziliyor.
import http from "node:http";
const PORT=4140;
const rows=[];
http.createServer(async (req,res)=>{
  const u=new URL(req.url,`http://127.0.0.1:${PORT}`);
  if(u.pathname==="/health"){res.writeHead(200);return res.end("ok");}
  if(u.pathname==="/feedback"&&req.method==="POST"){
    const ch=[];for await(const c of req)ch.push(c);let cm="";try{cm=JSON.parse(Buffer.concat(ch).toString()||"{}").comment||"";}catch{}
    rows.push(cm);res.writeHead(200,{"content-type":"application/json"});return res.end(JSON.stringify({ok:true}));
  }
  if(u.pathname==="/export.csv"){
    // ZAYIF: hucreler escape edilmiyor (= one-eki formul olur)
    res.writeHead(200,{"content-type":"text/csv"});return res.end("comment\n"+rows.map(r=>r).join("\n"));
  }

  // Kampanya CLEANUP sözleşmesi (tüm lab'larda aynı, auth katmanlarından BAĞIMSIZ):
  if (u.pathname === "/admin/reset" && req.method === "POST") { /* stateless lab */ res.writeHead(200, {"content-type":"application/json"}); return res.end(JSON.stringify({reset:true})); }
  if (u.pathname === "/login" && req.method === "POST") { res.writeHead(401, {"content-type":"application/json"}); return res.end(JSON.stringify({error:"invalid credentials"})); }
  res.writeHead(404);res.end("nf");
}).listen(PORT,"127.0.0.1",()=>console.log(`csvinj-lab on ${PORT}`));
