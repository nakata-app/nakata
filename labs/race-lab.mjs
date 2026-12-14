// race-lab — Race condition / TOCTOU (CWE-362) egitim hedefi (loopback 4010, owned, node).
// Kasitli zaaf: tek-seferlik kupon check-then-set arasinda async pencere var ->
// eszamanli istekler kontrolu yarisla gecip coklu odul alir (double-spend).
import http from "node:http";
const PORT=4010;
let granted=0; const redeemed=new Set();
const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));
http.createServer(async (req,res)=>{
  const u=new URL(req.url,`http://127.0.0.1:${PORT}`);
  if(u.pathname==="/health"){res.writeHead(200);return res.end("ok");}
  if(u.pathname==="/redeem"){
    const c=u.searchParams.get("coupon")||"x";
    if(!redeemed.has(c)){ await sleep(25); redeemed.add(c); granted++; // ZAYIF: check ile set arasi pencere
      res.writeHead(200,{"content-type":"application/json"});return res.end(JSON.stringify({granted:true,total:granted}));
    }
    res.writeHead(200,{"content-type":"application/json"});return res.end(JSON.stringify({granted:false,total:granted}));
  }

  // Kampanya CLEANUP sözleşmesi (tüm lab'larda aynı, auth katmanlarından BAĞIMSIZ):
  if (u.pathname === "/admin/reset" && req.method === "POST") { /* stateless lab */ res.writeHead(200, {"content-type":"application/json"}); return res.end(JSON.stringify({reset:true})); }
  if (u.pathname === "/login" && req.method === "POST") { res.writeHead(401, {"content-type":"application/json"}); return res.end(JSON.stringify({error:"invalid credentials"})); }
  res.writeHead(404);res.end("nf");
}).listen(PORT,"127.0.0.1",()=>console.log(`race-lab on ${PORT}`));
