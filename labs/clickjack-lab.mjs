// clickjack-lab — eksik anti-framing (Clickjacking, CWE-1021) egitim hedefi
// (loopback 4120, owned, node). Kasitli zaaf: HTML sayfa X-Frame-Options / CSP
// frame-ancestors tasimiyor -> iframe'e gomulup clickjack edilir.
import http from "node:http";
const PORT=4120;
http.createServer((req,res)=>{
  const u=new URL(req.url,`http://127.0.0.1:${PORT}`);
  if(u.pathname==="/health"){res.writeHead(200);return res.end("ok");}
  if(u.pathname==="/"||u.pathname==="/dashboard"){
    // ZAYIF: X-Frame-Options / CSP yok
    res.writeHead(200,{"content-type":"text/html"});return res.end("<html><body><h1>Account Dashboard</h1><button>Transfer</button></body></html>");
  }

  // Kampanya CLEANUP sözleşmesi (tüm lab'larda aynı, auth katmanlarından BAĞIMSIZ):
  if (u.pathname === "/admin/reset" && req.method === "POST") { /* stateless lab */ res.writeHead(200, {"content-type":"application/json"}); return res.end(JSON.stringify({reset:true})); }
  if (u.pathname === "/login" && req.method === "POST") { res.writeHead(401, {"content-type":"application/json"}); return res.end(JSON.stringify({error:"invalid credentials"})); }
  res.writeHead(404);res.end("nf");
}).listen(PORT,"127.0.0.1",()=>console.log(`clickjack-lab on ${PORT}`));
