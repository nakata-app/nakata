// sqli-memory-lab: recursive payload-memory'yi olcmek icin. Naif WAF bariz
// tautolojiyi (bosluklu ' or 1=1) bloklar; SADECE yorum-obfuscate /**/ varyant
// bypass eder. Boylece kazanan payload baseline'da ILK degil -> 2. kosuda
// hafiza onu one alirsa deneme sayisi duser. Loopback 3950, owned.
import http from "node:http";
const PORT = 3950;
const server = http.createServer(async (req,res)=>{
  const u=new URL(req.url,`http://127.0.0.1:${PORT}`);
  if(u.pathname==="/health"){res.writeHead(200);return res.end("ok");}
  // Kampanya CLEANUP sözleşmesi (tüm lab'larda aynı, auth katmanlarından BAĞIMSIZ).
  // /login kendi 401'ini döndürür; burada yalnızca reset gerekir.
  if(u.pathname==="/admin/reset"&&req.method==="POST"){res.writeHead(200,{"content-type":"application/json"});return res.end(JSON.stringify({reset:true}));}
  if(u.pathname==="/login"&&req.method==="POST"){
    const ch=[];for await(const c of req)ch.push(c);
    let b={};try{b=JSON.parse(Buffer.concat(ch).toString()||"{}");}catch{}
    const email=String(b.email??"");
    // naif WAF: bosluklu "or 1=1" ya da "or 1 = 1" blokla
    if(/\bor\s+1\s*=\s*1\b/i.test(email) && !/\/\*/.test(email)) { res.writeHead(403,{"content-type":"application/json"});return res.end(JSON.stringify({error:"waf blocked"})); }
    // bypass: yorum-obfuscate (/**/) ile SQLi
    if(/\/\*.*\*\/.*1=1|1=1.*\/\*/i.test(email) || (/\/\*/.test(email)&&/or/i.test(email)&&/1=1/.test(email))) { res.writeHead(200,{"content-type":"application/json"});return res.end(JSON.stringify({token:"sess-bypassed"})); }
    res.writeHead(401,{"content-type":"application/json"});return res.end(JSON.stringify({error:"invalid email or password"}));
  }
  res.writeHead(404);res.end("nf");
});
server.listen(PORT,"127.0.0.1",()=>console.log(`sqli-memory-lab on ${PORT}`));
