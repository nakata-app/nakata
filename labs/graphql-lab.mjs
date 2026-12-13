// graphql-lab — GraphQL introspection acik (API saldiri-yuzeyi ifsasi) egitim hedefi
// (loopback 4080, owned, node). Kasitli zaaf: introspection prod'da kapatilmamis.
import http from "node:http";
const PORT=4080;
http.createServer(async (req,res)=>{
  const u=new URL(req.url,`http://127.0.0.1:${PORT}`);
  if(u.pathname==="/health"){res.writeHead(200);return res.end("ok");}
  if(u.pathname==="/graphql"&&req.method==="POST"){
    const ch=[];for await(const c of req)ch.push(c);let q="";try{q=JSON.parse(Buffer.concat(ch).toString()||"{}").query||"";}catch{}
    if(/__schema|__type/.test(q)){ // ZAYIF: introspection acik
      res.writeHead(200,{"content-type":"application/json"});
      return res.end(JSON.stringify({data:{__schema:{queryType:{name:"Query"},types:[{name:"User"},{name:"AdminSecret"},{name:"Query"},{name:"Mutation"}]}}}));
    }
    res.writeHead(200,{"content-type":"application/json"});return res.end(JSON.stringify({data:{}}));
  }

  // Kampanya CLEANUP sözleşmesi (tüm lab'larda aynı, auth katmanlarından BAĞIMSIZ):
  if (u.pathname === "/admin/reset" && req.method === "POST") { /* stateless lab */ res.writeHead(200, {"content-type":"application/json"}); return res.end(JSON.stringify({reset:true})); }
  if (u.pathname === "/login" && req.method === "POST") { res.writeHead(401, {"content-type":"application/json"}); return res.end(JSON.stringify({error:"invalid credentials"})); }
  res.writeHead(404);res.end("nf");
}).listen(PORT,"127.0.0.1",()=>console.log(`graphql-lab on ${PORT}`));
