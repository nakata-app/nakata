// protopollute-lab — Prototype Pollution (CWE-1321) egitim hedefi (loopback 4020, owned, node).
// Kasitli zaaf: kullanici JSON'u guvensiz deep-merge ile config'e katiliyor, __proto__ izleniyor.
import http from "node:http";
const PORT=4020;
function unsafeMerge(t,s){for(const k in s){if(s[k]&&typeof s[k]==="object"){if(!t[k])t[k]={};unsafeMerge(t[k],s[k]);}else t[k]=s[k];}return t;} // ZAYIF: __proto__ korunmuyor
const config={};
http.createServer(async (req,res)=>{
  const u=new URL(req.url,`http://127.0.0.1:${PORT}`);
  if(u.pathname==="/health"){res.writeHead(200);return res.end("ok");}
  if(u.pathname==="/merge"&&req.method==="POST"){
    const ch=[];for await(const c of req)ch.push(c);
    try{const body=JSON.parse(Buffer.concat(ch).toString()||"{}");unsafeMerge(config,body);}catch{}
    res.writeHead(200,{"content-type":"application/json"});return res.end(JSON.stringify({ok:true}));
  }
  if(u.pathname==="/check"){ // taze obje kirlendi mi
    const probe={};res.writeHead(200,{"content-type":"application/json"});return res.end(JSON.stringify({polluted:probe.rtpp??null}));
  }

  // Kampanya CLEANUP sözleşmesi (tüm lab'larda aynı, auth katmanlarından BAĞIMSIZ):
  if (u.pathname === "/admin/reset" && req.method === "POST") { /* stateless lab */ res.writeHead(200, {"content-type":"application/json"}); return res.end(JSON.stringify({reset:true})); }
  if (u.pathname === "/login" && req.method === "POST") { res.writeHead(401, {"content-type":"application/json"}); return res.end(JSON.stringify({error:"invalid credentials"})); }
  res.writeHead(404);res.end("nf");
}).listen(PORT,"127.0.0.1",()=>console.log(`protopollute-lab on ${PORT}`));
