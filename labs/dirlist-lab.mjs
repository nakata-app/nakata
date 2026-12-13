// dirlist-lab — dizin listeleme acik (CWE-548) egitim hedefi (loopback 4130, owned, node).
// Kasitli zaaf: /files/ dizin indeksini (autoindex) ifsa ediyor.
import http from "node:http";
const PORT=4130;
http.createServer((req,res)=>{
  const u=new URL(req.url,`http://127.0.0.1:${PORT}`);
  if(u.pathname==="/health"){res.writeHead(200);return res.end("ok");}
  if(u.pathname==="/files/"||u.pathname==="/uploads/"){
    // ZAYIF: autoindex acik
    res.writeHead(200,{"content-type":"text/html"});
    return res.end("<html><head><title>Index of /files</title></head><body><h1>Index of /files</h1><ul><li><a href='backup.zip'>backup.zip</a></li><li><a href='users.csv'>users.csv</a></li><li><a href='.env'>.env</a></li></ul></body></html>");
  }

  // Kampanya CLEANUP sözleşmesi (tüm lab'larda aynı, auth katmanlarından BAĞIMSIZ):
  if (u.pathname === "/admin/reset" && req.method === "POST") { /* stateless lab */ res.writeHead(200, {"content-type":"application/json"}); return res.end(JSON.stringify({reset:true})); }
  if (u.pathname === "/login" && req.method === "POST") { res.writeHead(401, {"content-type":"application/json"}); return res.end(JSON.stringify({error:"invalid credentials"})); }
  res.writeHead(404);res.end("nf");
}).listen(PORT,"127.0.0.1",()=>console.log(`dirlist-lab on ${PORT}`));
