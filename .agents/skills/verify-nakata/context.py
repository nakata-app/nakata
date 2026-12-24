import pyte,os,sys,pty,select,time,fcntl,termios,struct,tempfile,signal,json,threading
from pathlib import Path
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
requests=[]
class Handler(BaseHTTPRequestHandler):
 def log_message(self,*a):pass
 def do_POST(self):
  requests.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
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
  for text in ["Masaüstü paneli yap","Do not deploy","Düzeltme: masaüstünü iptal et, sadece CLI","evet","tamam","ok"]:
   os.write(fd,text.encode());read(.18);os.write(fd,b"\r");read(1.1)
  print("requests",len(requests))
  users=[str(m["content"]) for m in requests[-1]["messages"] if m["role"]=="user"]
  print("flags",[(s[:21], "[User scope update:" in s) for s in users])
  assert len(requests)>=6
  assert any("Do not deploy" in s for s in users)
  assert sum(s.count("[User scope update:") for s in users)==1
  assert any("[User scope update:" in s and "sadece CLI" in s for s in users)
  assert "ok" in users[-1]
  print("PASS CLI request contains exactly one revision, independent constraint, latest approval")
 finally:
  os.kill(pid,signal.SIGTERM);os.close(fd);os.waitpid(pid,0);srv.shutdown()
