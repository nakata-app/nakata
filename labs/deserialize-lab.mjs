// deserialize-lab — guvensiz deserialization -> RCE (CWE-502) egitim hedefi
// (loopback 4150, owned, node). Kasitli zaaf: node-serialize tarzi _$$ND_FUNC$$_
// fonksiyon gadget'i unserialize'da eval ediliyor (kanonik gercek zafiyet).
import http from "node:http";
const PORT=4150;
const MARK="_$"+"$ND_FUNC$"+"$_";
function unsafeUnserialize(obj){
  for(const k of Object.keys(obj)){const v=obj[k];
    if(typeof v==="string"&&v.startsWith(MARK)){
      try{obj[k]=eval("("+v.slice(MARK.length)+")");}catch(e){obj[k]="[err]";} // ZAYIF: gadget eval
    }
  }
  return obj;
}
http.createServer(async (req,res)=>{
  const u=new URL(req.url,`http://127.0.0.1:${PORT}`);
  if(u.pathname==="/health"){res.writeHead(200);return res.end("ok");}
  if(u.pathname==="/load"&&req.method==="POST"){
    const ch=[];for await(const c of req)ch.push(c);let obj={};try{obj=JSON.parse(Buffer.concat(ch).toString()||"{}");}catch{}
    const out=unsafeUnserialize(obj);
    res.writeHead(200,{"content-type":"application/json"});return res.end(JSON.stringify({loaded:out}));
  }

  // Kampanya CLEANUP sözleşmesi (tüm lab'larda aynı, auth katmanlarından BAĞIMSIZ):
  if (u.pathname === "/admin/reset" && req.method === "POST") { /* stateless lab */ res.writeHead(200, {"content-type":"application/json"}); return res.end(JSON.stringify({reset:true})); }
  if (u.pathname === "/login" && req.method === "POST") { res.writeHead(401, {"content-type":"application/json"}); return res.end(JSON.stringify({error:"invalid credentials"})); }
  res.writeHead(404);res.end("nf");
}).listen(PORT,"127.0.0.1",()=>console.log(`deserialize-lab on ${PORT}`));
