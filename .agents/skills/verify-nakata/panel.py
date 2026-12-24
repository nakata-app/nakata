import pyte,os,sys,pty,select,time,fcntl,termios,struct,tempfile,signal,json,threading
from pathlib import Path
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
class Handler(BaseHTTPRequestHandler):
 def log_message(self,*a):pass
 def do_POST(self):
  self.rfile.read(int(self.headers["Content-Length"]))
  data={"id":"local","object":"chat.completion.chunk","created":0,"model":"mock-model","choices":[{"index":0,"delta":{"content":"[Benchmark sonucunu ac](./other.md)\n\n[Benchmark sonucunu ac](./sonuc.md)"},"finish_reason":"stop"}]}
  self.send_response(200);self.send_header("Content-type","text/event-stream");self.end_headers()
  self.wfile.write(("data: "+json.dumps(data)+"\n\ndata: [DONE]\n\n").encode())
srv=ThreadingHTTPServer(("127.0.0.1",0),Handler)
with tempfile.TemporaryDirectory() as d:
 (Path(d)/"sonuc.md").write_text("# Clicked-OK\n\n| Örnek | İlk | Son |\n|---|---|---|\n| A | 32 | 89 |\n\nsatır\nsatır\nsatır\nsatır\nsatır\nsatır\nsatır\nsatır\nsatır\nsatır\nsatır\nsatır\nsatır\nsatır\nsatır\nsatır\nsatır\nsatır\nsatır\nsatır\nsatır\nsatır\nsatır\nsatır\nsatır\nsatır\nsatır\nsatır\nsatır\nsatır\nsatır\nsatır\nsatır\nsatır\nsatır\nsatır\n")
 (Path(d)/"other.md").write_text("# WRONG FILE")
 pid,fd=pty.fork()
 if pid==0:
  fcntl.ioctl(1,termios.TIOCSWINSZ,struct.pack("HHHH",32,136,0,0))
  os.chdir(d)
  os.execvpe(sys.argv[1],sys.argv[1:],dict(PATH=os.environ["PATH"],HOME=d,TERM="xterm-256color",LANG="en_US.UTF-8",NAKATA_PROVIDER="custom",NAKATA_MODEL="mock-model",NAKATA_PROVIDER_KEY="test",CUSTOM_LLM_BASE_URL="http://127.0.0.1:%d/v1"%srv.server_port,NAKATA_LEAN="1",NAKATA_NO_UPDATE="1"))
 threading.Thread(target=srv.serve_forever,daemon=True).start()
 screen=pyte.Screen(136,32); stream=pyte.ByteStream(screen)
 def read(sec):
  end=time.time()+sec
  while time.time()<end:
   if select.select([fd],[],[],.08)[0]:
    try:stream.feed(os.read(fd,65536))
    except OSError:break
  return screen.display
 try:
  read(1.6)
  os.write(fd,b"Benchmark sonucunu ac");read(.18);os.write(fd,b"\r");lines=read(2)
  label="Benchmark sonucunu ac"
  hit=next(((n+1,l.index(label)+4) for n,l in enumerate(lines) if label in l),None)
  if not hit: print("\n".join(l.strip() for l in lines if l.strip())[-600:]);raise Exception("link missing")
  hits=[(n+1,l.index(label)+4) for n,l in enumerate(lines) if label in l]
  print("user and two links",hits)
  assert len(hits)==3
  row,col=hits[0]
  for end in "Mm":
   os.write(fd,("\x1b[<0;%d;%d%s"%(col,row,end)).encode());read(.15)
  assert not any("ÖNİZLEME" in l for l in read(.4))
  row,col=hits[-1]
  print("link at",row,col)
  for end in "Mm":
   os.write(fd,("\x1b[<0;%d;%d%s"%(col,row,end)).encode());read(.15)
  lines=read(.75)
  print("\n".join(l.rstrip() for l in lines[:5]))
  assert any("Clicked-OK" in l for l in lines)
  def hit(text):
   lines=screen.display
   row,col=next((n+1,l.index(text)+1) for n,l in enumerate(lines) if text in l)
   for end in "Mm":
    os.write(fd,("\x1b[<0;%d;%d%s"%(col,row,end)).encode());read(.15)
   return read(.3)
  os.write(fd,b"gefsq"); lines=read(.45)
  assert any("gefsq" in l for l in lines)
  os.write(fd,b"\x1b[<65;112;11M"); lines=read(.45)
  assert not any("Clicked-OK" in l for l in lines)
  lines=hit("[Grafik]")
  assert any("GRAFİK" in l for l in lines)
  lines=hit("[‹]")
  assert any("İlk" in l for l in lines)
  os.write(fd,b"xyz");lines=read(.35)
  assert any("gefsqxyz" in l for l in lines)
  hit("[Rapor]")
  hit("[Tam]")
  lines=hit("[Sohbet]")
  assert any("gefsqxyz" in l for l in lines)
  lines=hit("×")
  assert not any("sonuc.md" in l and "ÖNİZLEME" in l for l in lines)
  assert any("gefsqxyz" in l for l in lines)
  print("PASS link, typing, scrolling, chart, metric, fullscreen, chat and close without F6")
 finally:
  os.kill(pid,signal.SIGTERM);os.close(fd);os.waitpid(pid,0);srv.shutdown()
