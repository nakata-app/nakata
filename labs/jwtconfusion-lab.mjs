// jwtconfusion-lab — JWT algorithm confusion RS256->HS256 (CWE-347) egitim hedefi
// (loopback 4050, owned, node). Kasitli zaaf: token dogrulama HS256'yi PUBLIC KEY'i
// secret olarak kullanarak deniyor -> saldirgan public key ile HS256 forge edip gecer.
import http from "node:http";
import crypto from "node:crypto";
const PORT=4050;
const {publicKey,privateKey}=crypto.generateKeyPairSync("rsa",{modulusLength:2048,publicKeyEncoding:{type:"spki",format:"pem"},privateKeyEncoding:{type:"pkcs8",format:"pem"}});
const b64=(s)=>Buffer.from(s).toString("base64url");
http.createServer((req,res)=>{
  const u=new URL(req.url,`http://127.0.0.1:${PORT}`);
  if(u.pathname==="/health"){res.writeHead(200);return res.end("ok");}
  if(u.pathname==="/jwt/pubkey"){res.writeHead(200,{"content-type":"text/plain"});return res.end(publicKey);}
  if(u.pathname==="/admin"){
    const tok=String(req.headers["authorization"]||"").replace(/^Bearer\s+/i,"");
    const [h,p,s]=tok.split(".");
    if(!h||!p||!s){res.writeHead(401);return res.end("no token");}
    let head,claim;try{head=JSON.parse(Buffer.from(h,"base64url"));claim=JSON.parse(Buffer.from(p,"base64url"));}catch{res.writeHead(401);return res.end("bad");}
    // ZAYIF: alg HS256 ise public key'i secret sayip dogruluyor (confusion)
    if(head.alg==="HS256"){
      const expect=crypto.createHmac("sha256",publicKey).update(h+"."+p).digest("base64url");
      if(s===expect && claim.role==="admin"){res.writeHead(200,{"content-type":"application/json"});return res.end(JSON.stringify({admin:true,flag:"JWTCONF-FLAG"}));}
    }
    res.writeHead(401);return res.end("invalid");
  }

  // Kampanya CLEANUP sözleşmesi (tüm lab'larda aynı, auth katmanlarından BAĞIMSIZ):
  if (u.pathname === "/admin/reset" && req.method === "POST") { /* stateless lab */ res.writeHead(200, {"content-type":"application/json"}); return res.end(JSON.stringify({reset:true})); }
  if (u.pathname === "/login" && req.method === "POST") { res.writeHead(401, {"content-type":"application/json"}); return res.end(JSON.stringify({error:"invalid credentials"})); }
  res.writeHead(404);res.end("nf");
}).listen(PORT,"127.0.0.1",()=>console.log(`jwtconfusion-lab on ${PORT}`));
