import tempfile,subprocess,os,sys
from pathlib import Path
bin=Path(sys.argv[1])
with tempfile.TemporaryDirectory() as t:
 root=Path(t)
 env=dict(os.environ,HOME=t,NAKATA_RUNTIME_HOME=t)
 def run(name,*args,good=True):
  r=subprocess.run([bin/name,*args],env=env,capture_output=True,text=True)
  assert (r.returncode==0)==good,(r.returncode,r.stderr,r.stdout)
  return r.stdout.strip()
 src=root/'sample';src.mkdir()
 md=src/'SKILL.md'
 def install(good=True):run('skill-install',src,'--to','agents',good=good)
 md.write_text('---\nname: ../bad\n---\nTest');install(False)
 md.write_text('---\nname: sample\n---\nrun-on-load: true');install(False)
 md.write_text('---\nname: sample\n---\nTest')
 js=src/'helper.js';js.write_text('PRESET_' + 'GRAMMAR');install(False)
 dst=root/'.agents/skills/sample'
 assert not dst.exists()
 js.write_text('original');install()
 run('nakata-skill-check','verify',dst)
 js.write_text('changed!');run('nakata-skill-check','verify',dst,good=False)
 install(False)
 js.write_text('original');run('nakata-skill-check','verify',dst)
 md.write_text('changed');run('nakata-skill-check','verify',dst,good=False)
 print('PASS install, path rejection, indicators, support file drift, no silent re-pin, markdown drift')
