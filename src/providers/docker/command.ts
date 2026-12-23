import { logFailure } from '../../ports/failure-log.ts';
import {
  spawn,
  type ChildProcessWithoutNullStreams,
  type SpawnOptionsWithoutStdio,
} from 'node:child_process';
import { createHash } from 'node:crypto';
import { serviceEnvironment } from '../process.ts';
import type { ConnectedCli } from '../../ports/computer.ts';
import { botIdentity, threadIdentity } from '../../ports/thread-identity.ts';
import {
  appEnvironmentNamePattern,
  appEnvironmentNameMaxLength,
} from '../../shared/app-definitions.ts';
import type { CommandProcess } from '../command-process.ts';

const cliInstallProgram = `import bz2,fcntl,gzip,hashlib,json,lzma,os,shutil,subprocess,sys
prefix=os.path.realpath(sys.argv[1])
cli=json.loads(sys.argv[2])
command=cli['command']
source=cli['source']
executable=prefix+'/bin/'+command
lock=os.open(prefix+'.lock',os.O_RDWR|os.O_CREAT|os.O_NOFOLLOW,0o600)
fcntl.flock(lock,fcntl.LOCK_EX)
if os.path.isfile(prefix+'/.installed') and os.access(executable,os.X_OK): sys.exit()
def run(*args,**env): subprocess.run(args,check=True,stdin=subprocess.DEVNULL,env={**os.environ,**env})
def head(path,size):
 with open(path,'rb') as file: return file.read(size)
try:
 shutil.rmtree(prefix,ignore_errors=True)
 os.mkdir(prefix,0o700)
 os.mkdir(prefix+'/bin',0o700)
 if 'npm' in source: run('npm','install','--global','--prefix',prefix,'--no-audit','--no-fund','--no-update-notifier',source['npm'])
 elif 'pypi' in source: run('pipx','install',source['pypi'],PIPX_HOME=prefix+'/pipx',PIPX_BIN_DIR=prefix+'/bin',PIPX_MAN_DIR=prefix+'/man')
 else:
  download=prefix+'/download'
  files=prefix+'/files'
  run('curl','--fail','--silent','--show-error','--location','--proto','=https','--proto-redir','=https','--output',download,source['url'])
  digest=hashlib.sha256()
  with open(download,'rb') as file:
   for chunk in iter(lambda: file.read(1048576),b''): digest.update(chunk)
  if source.get('sha256',digest.hexdigest())!=digest.hexdigest(): raise ValueError('The download does not match its sha256.')
  for magic,module in [(b'\\x1f\\x8b',gzip),(b'BZh',bz2),(b'\\xfd7zXZ',lzma)]:
   if head(download,6).startswith(magic):
    with module.open(download) as packed, open(download+'.raw','wb') as raw: shutil.copyfileobj(packed,raw)
    os.replace(download+'.raw',download)
  start=head(download,262)
  if start.startswith((b'\\x7fELF',b'#!')):
   os.replace(download,executable)
   os.chmod(executable,0o700)
  else:
   if start.startswith(b'PK\\x03\\x04'): run('unzip','-q',download,'-d',files)
   elif start[257:]==b'ustar':
    os.mkdir(files,0o700)
    run('tar','-xf',download,'-C',files)
   else: raise ValueError('The download is not a program or a tar or zip archive.')
   found=[path for path in (os.path.join(folder,name) for folder,_,names in os.walk(files) for name in names) if os.path.isfile(path) and os.path.realpath(path).startswith(files+'/')]
   named=sorted((path.count('/'),path) for path in found if os.path.basename(path)==command)
   runnable=[path for path in found if os.access(path,os.X_OK)]
   if not named and len(runnable)!=1: raise ValueError(f'The download has no {command} program.')
   chosen=named[0][1] if named else runnable[0]
   os.chmod(os.path.realpath(chosen),0o700)
   os.symlink(os.path.relpath(chosen,prefix+'/bin'),executable)
   os.remove(download)
 if not os.access(executable,os.X_OK): raise ValueError(f'The source has no {command} command.')
 open(prefix+'/.installed','x').close()
except Exception as error:
 shutil.rmtree(prefix,ignore_errors=True)
 sys.exit(str(error) if isinstance(error,ValueError) else f'Could not install {command} from its source.')
`;

const cliInstallTimeoutMs = 600_000;

export const connectedUser = (cli: ConnectedCli) =>
  20_000 + (createHash('sha256').update(cli.id).digest().readUInt32BE() % 40_000);

const botGroup = 1003;

export interface BotAccount {
  id: string;
  uid: number;
}

export function botAccount(bot: BotAccount): BotAccount {
  if (!Number.isInteger(bot.uid) || bot.uid < 100_000 || bot.uid > 1_000_000_000)
    throw new Error('Invalid bot user.');
  return { id: botIdentity(bot.id), uid: bot.uid };
}

function botEnvironment(home: string) {
  return [
    `HOME=${home}`,
    `NPM_CONFIG_PREFIX=${home}/.local`,
    `PIPX_HOME=${home}/.local/pipx`,
    `PIPX_BIN_DIR=${home}/.local/bin`,
    `PATH=${home}/.local/bin:/opt/nod-artifacts/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
  ].flatMap((value) => ['--env', value]);
}

const workspaceCommandProgram = `import os,sys,json,base64,selectors,subprocess,signal,time,threading,re,tempfile,shutil,glob
import ctypes
try: ctypes.CDLL(None,use_errno=True).prctl(36,1,0,0,0)
except Exception: pass
sys.stdout.write('{"type":"ready"}\\n')
sys.stdout.flush()
def read_request():
 buf=bytearray()
 while True:
  chunk=sys.stdin.buffer.raw.read(65536)
  if not chunk: return bytes(buf),b''
  nl=chunk.find(b'\\n')
  if nl>=0:
   buf.extend(chunk[:nl+1])
   return bytes(buf),chunk[nl+1:]
  buf.extend(chunk)
  if len(buf)>1048576: raise ValueError('request_too_large')
home=None
def sealed(path):
 path=os.path.realpath(path)
 part=path
 while True:
  info=os.lstat(part)
  if info.st_uid not in (0,os.getuid()) or info.st_mode&0o022 and not info.st_mode&0o1000: raise ValueError()
  if part=='/': return path
  part=os.path.dirname(part)
try:
 line,control=read_request()
 if not line: raise ValueError('empty_request')
 r=json.loads(line)
 if not isinstance(r['args'],list) or not all(isinstance(v,str) for v in r['args']): raise ValueError()
 env=r.get('environment',{})
 if not isinstance(env,dict) or not all(isinstance(k,str) and len(k)<=${appEnvironmentNameMaxLength} and re.fullmatch(${JSON.stringify(appEnvironmentNamePattern.source)},k) and isinstance(v,str) and v for k,v in env.items()): raise ValueError()
 limit=int(r['maxBytes'])
 timeout=float(r['timeoutMs'])/1000
 if limit<1 or not 0<timeout: raise ValueError()
 cli=r.get('cli')
 if cli is None:
  if not r['args'] or env: raise ValueError()
  steps=[(r['args'],os.environ.copy(),timeout)]
 else:
  install=float(r['installTimeoutMs'])/1000
  if not re.fullmatch(r'[0-9a-f-]{36}',cli['id']) or not re.fullmatch(r'[A-Za-z][A-Za-z0-9_-]{0,63}',cli['command']) or not env or not 0<install: raise ValueError()
  prefix=sealed('.')+'/nod-cli-'+cli['id']
  os.close(os.open(prefix+'.lock',os.O_RDWR|os.O_CREAT|os.O_NOFOLLOW,0o600))
  home=tempfile.mkdtemp(prefix='nod-cli-')
  system='/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'
  base={'HOME':home,'XDG_CONFIG_HOME':home+'/.config','LANG':'C.UTF-8'}
  steps=[([sys.executable,'-I','-c',${JSON.stringify(cliInstallProgram)},prefix,json.dumps(cli)],{**base,'PATH':system},install),([prefix+'/bin/'+cli['command'],*r['args']],{**base,'PATH':prefix+'/bin:'+system,**env},timeout)]
except Exception as error:
 if home: shutil.rmtree(home,ignore_errors=True)
 text=str(error)
 detail=text if re.fullmatch(r'[A-Za-z][A-Za-z0-9_]{0,63}',text) else type(error).__name__
 print(json.dumps({'type':'error','reason':'invalid_request','detail':detail}),flush=True)
 sys.exit(1)
sel=selectors.DefaultSelector()
sel.register(sys.stdin.buffer.raw,selectors.EVENT_READ,'control')
reason=None
stopping=None
last_kill=0.0
sent=0
connected=True
p=None
code=-15
last=True
log=b''
def send(value):
 global connected
 try:
  sys.stdout.write(json.dumps(value)+'\\n')
  sys.stdout.flush()
 except (BrokenPipeError,OSError):
  connected=False
  cancel('connection')
def output(kind,data):
 if connected: send({'type':kind,'data':base64.b64encode(data).decode('ascii')})
def finish(frame):
 if home: shutil.rmtree(home,ignore_errors=True)
 if connected: send(frame)
 sys.exit(frame['type']!='exit')
def members():
 found=[]
 if not os.path.isdir('/proc'): return found
 for name in os.listdir('/proc'):
  if not name.isdigit(): continue
  try:
   with open('/proc/'+name+'/stat') as f: values=f.read().rsplit(')',1)[1].split()
   if p.pid in [int(values[2]),int(values[3])] and values[0] not in ['Z','X']: found.append(int(name))
  except (OSError,ValueError,IndexError): pass
 return found
def descendants():
 table={}
 if not os.path.isdir('/proc'): return []
 for name in os.listdir('/proc'):
  if not name.isdigit(): continue
  try:
   with open('/proc/'+name+'/stat') as f: values=f.read().rsplit(')',1)[1].split()
  except (OSError,ValueError,IndexError): continue
  if values[0] in ['Z','X']: continue
  table[int(name)]=int(values[1])
 tree={os.getpid(),p.pid}
 grow=True
 while grow:
  grow=False
  for pid,ppid in table.items():
   if pid in tree: continue
   if ppid in tree: tree.add(pid); grow=True
 return sorted(tree-{os.getpid(),p.pid})
def kill(value):
 try: os.killpg(p.pid,value)
 except ProcessLookupError: pass
 if os.path.isdir('/proc'):
  for pid in set(members())|set(descendants()):
   try: os.kill(pid,value)
   except OSError: pass
def cancel(value):
 global reason,stopping
 if reason is not None: return
 reason=value
 stopping=time.monotonic()
 if p: kill(signal.SIGTERM)
def input_data():
 try: p.stdin.write(r.get('input','').encode('utf-8'));p.stdin.close()
 except (BrokenPipeError,OSError): pass
def group_running():
 if os.path.isdir('/proc'): return bool(members())
 try: os.killpg(p.pid,0);return True
 except ProcessLookupError: return False
 except PermissionError: return True
if len(control)>1024 or b'\\n' in control: cancel('cancelled')
for index,(args,child_env,seconds) in enumerate(steps):
 if reason: break
 last=index==len(steps)-1
 try:
  if cli is not None:
   if any(os.lstat(path).st_uid==os.getuid() for path in glob.glob(os.path.dirname(prefix)+'/nod-cli-*') if not path.startswith(prefix)): raise ValueError()
   if last: sealed(args[0])
 except (OSError,ValueError):
  output('stderr',b'The connected CLI install is not sealed. Propose it again.\\n')
  finish({'type':'exit','code':126,'reason':None})
 try: p=subprocess.Popen(args,stdin=subprocess.PIPE if last else subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.PIPE,start_new_session=True,env=child_env,cwd=home)
 except (OSError,ValueError) as error:
  output('stderr',(str(error)+'\\n').encode())
  finish({'type':'exit','code':127,'reason':None})
 sel.register(p.stdout,selectors.EVENT_READ,'stdout')
 sel.register(p.stderr,selectors.EVENT_READ,'stderr')
 if last: threading.Thread(target=input_data,daemon=True).start()
 log=b''
 deadline=time.monotonic()+seconds
 while True:
  now=time.monotonic()
  if now>=deadline: cancel('timeout' if last else 'install')
  if reason and now-stopping>=2 and now-last_kill>=0.25:
   kill(signal.SIGKILL)
   last_kill=now
  if reason and now-stopping>=6: finish({'type':'error','reason':'stop_timeout'})
  for key,_ in sel.select(0.05):
   try: chunk=os.read(key.fileobj.fileno(),16384)
   except OSError: chunk=b''
   if not chunk:
    sel.unregister(key.fileobj)
    if key.data=='control': cancel('connection')
    continue
   if key.data=='control':
    control+=chunk
    if len(control)>1024 or b'\\n' in control: cancel('cancelled')
   elif not last: log=(log+chunk)[-16384:]
   else:
    sent+=len(chunk)
    if sent>limit: cancel('limit')
    else: output(key.data,chunk)
  code=p.poll()
  if code is not None:
   try:
    while os.waitpid(-1,os.WNOHANG)[0]: pass
   except (ChildProcessError,OSError): pass
  streams=any(key.data in ['stdout','stderr'] for key in sel.get_map().values())
  if code is not None and not streams:
   if reason:
    if not members() and not descendants(): break
   elif not group_running():
    for pid in descendants():
     try: os.kill(pid,signal.SIGKILL)
     except OSError: pass
    break
 p.wait()
 if reason or code: break
if code and not last and not reason: output('stderr',log[-limit:])
finish({'type':'exit','code':code if p else -15,'reason':reason})
`;

const commandStopProgram = `import os,sys,signal,time
proc=sys.argv[1]
user=os.getuid()
if not os.path.isdir(proc): sys.exit('The workspace has no %s to check its processes.'%proc)
def scan():
 table={}
 for name in os.listdir(proc):
  if not name.isdigit(): continue
  try:
   owner=os.stat(proc+'/'+name).st_uid
   with open(proc+'/'+name+'/stat') as f: values=f.read().rsplit(')',1)[1].split()
   table[int(name)]=(owner,values[0],int(values[1]),int(values[19]))
  except (FileNotFoundError,ProcessLookupError): pass
  except Exception as error: sys.exit('Nod could not read process %s: %s.'%(name,error))
 ancestors=set()
 pid=os.getpid()
 while pid in table and pid not in ancestors:
  ancestors.add(pid)
  pid=table[pid][2]
 try:
  with open(proc+'/1/cmdline','rb') as f: init=os.path.basename(f.read().split(b'\\0')[0]) in [b'docker-init',b'tini']
 except Exception as error: sys.exit('Nod could not read the workspace init process: %s.'%error)
 children=sorted((started,pid) for pid,(_,_,parent,started) in table.items() if parent==1)
 main=children[0][1] if init and children else None
 return {pid:state for pid,(owner,state,_,_) in table.items() if owner==user and state not in ['Z','X'] and pid not in ancestors and pid not in [1,main]}
deadline=time.monotonic()+10
while True:
 found=scan()
 if not found: sys.exit(0)
 if time.monotonic()>deadline:
  counts={}
  for state in found.values(): counts[state]=counts.get(state,0)+1
  states=','.join('%s=%d'%(state,counts[state]) for state in sorted(counts))
  sys.exit('%d workspace processes are still running after SIGKILL (states: %s).'%(len(found),states))
 for pid in found:
  try: os.kill(pid,signal.SIGKILL)
  except ProcessLookupError: pass
  except OSError as error: sys.exit('Nod could not stop process %d: %s.'%(pid,error))
 time.sleep(0.1)
`;

const byteSize = (bytes: number) =>
  bytes % 1048576 === 0
    ? `${bytes / 1048576} MB`
    : bytes % 1024 === 0
      ? `${bytes / 1024} KB`
      : `${bytes}-byte`;

export class WorkspaceCommandError extends Error {
  stop?: (signal?: AbortSignal) => Promise<void>;
  constructor(
    readonly uncertain: boolean,
    message: string,
  ) {
    super(message);
  }
}

export type WorkspaceCommandLauncher = (
  command: string,
  args: string[],
  options: SpawnOptionsWithoutStdio,
) => ChildProcessWithoutNullStreams;

function launcher(options: {
  container: string;
  threadId: string;
  cli?: ConnectedCli;
  bot?: BotAccount;
  spawn?: WorkspaceCommandLauncher;
}) {
  if (!/^nod-workspace(?:-[a-zA-Z0-9_-]+)?$/.test(options.container))
    throw new Error('WORKSPACE_CONTAINER must identify a Nod workspace.');
  const id = threadIdentity(options.threadId);
  const bot = !options.cli && options.bot ? botAccount(options.bot) : undefined;
  return (workdir: string) => () =>
    (options.spawn ?? spawn)(
      'docker',
      [
        'exec',
        '-i',
        '--user',
        options.cli
          ? `${connectedUser(options.cli)}:1002`
          : bot
            ? `${bot.uid}:${botGroup}`
            : 'node',
        ...(bot ? botEnvironment(`/workspace/${id}/bots/${bot.id}/.home`) : []),
        '--workdir',
        workdir,
        options.container,
        '/usr/bin/python3',
        '-I',
        '-u',
        '-c',
        workspaceCommandProgram,
      ],
      { env: serviceEnvironment(), shell: false },
    );
}

async function stopUser(launch: () => CommandProcess, signal?: AbortSignal) {
  const result = await runSupervisedCommand({
    args: ['/usr/bin/python3', '-I', '-c', commandStopProgram, '/proc'],
    signal,
    timeoutMs: 30_000,
    maxBytes: 4096,
    launch,
  });
  if (result.exitCode)
    throw new Error(
      result.stderr.toString().trim() || `The process check exited with code ${result.exitCode}.`,
    );
}

export async function runWorkspaceCommand(options: {
  container: string;
  threadId: string;
  args: string[];
  input?: string;
  environment?: Record<string, string>;
  cli?: ConnectedCli;
  bot?: BotAccount;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxBytes?: number;
  onData?(chunk: Buffer): void;
  spawn?: WorkspaceCommandLauncher;
  drainTimeoutMs?: number;
  transportGraceMs?: number;
}): Promise<{ stdout: Buffer; stderr: Buffer; exitCode: number }> {
  const launch = launcher(options);
  try {
    return await runSupervisedCommand({
      ...options,
      launch: launch(options.cli ? '/var/tmp' : `/workspace/${threadIdentity(options.threadId)}`),
    });
  } catch (error) {
    if (error instanceof WorkspaceCommandError && error.uncertain)
      error.stop = (signal) => stopUser(launch('/var/tmp'), signal);
    throw error;
  }
}

export const pruneToolOutputsProgram = `import json,os,re,stat,sys,time
r=json.load(sys.stdin)
cutoff=time.time()-float(r['maxAgeMs'])/1000.0
keep=set(r.get('keep') or [])
legacy_re=re.compile(r'\\.nod/outputs/([0-9a-f]{64})(?=[.-])')
serialized_re=re.compile(r'(?:^|\\n\\n)\\[(?:User|Assistant|Assistant tool calls|Tool result)\\]: ')
max_read_bytes=16*1024*1024
chunk_bytes=65536
removed=0
bots=[]
def open_dir(parent_fd,name):
 try: return os.open(name,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=parent_fd)
 except OSError: return None
def list_dirs(dir_fd):
 names=[]
 try:
  with os.scandir(dir_fd) as it:
   for entry in it:
    try:
     if entry.is_dir(follow_symlinks=False): names.append(entry.name)
    except OSError: pass
 except OSError: pass
 return names
def stem_of(name):
 if len(name)<64 or (len(name)>64 and name[64] not in '.-'): return None
 s=name[:64]
 return s if all(c in '0123456789abcdef' for c in s) else None
def read_text(dir_fd,name):
 fd=None
 try:
  fd=os.open(name,os.O_RDONLY|os.O_NOFOLLOW,dir_fd=dir_fd)
  info=os.fstat(fd)
  if not stat.S_ISREG(info.st_mode) or info.st_size<=0 or info.st_size>max_read_bytes: return ''
  chunks=[]
  total=0
  with os.fdopen(fd,'rb') as f:
   fd=None
   while total<max_read_bytes:
    chunk=f.read(min(chunk_bytes,max_read_bytes-total))
    if not chunk: break
    chunks.append(chunk)
    total+=len(chunk)
  return b''.join(chunks).decode('utf-8','ignore')
 except (OSError,MemoryError): return ''
 finally:
  if fd is not None: os.close(fd)
def recovery_prefix(text):
 m=serialized_re.search(text)
 return text[:m.start()] if m else text
def collect_hashes(text,into,queue=None):
 if '.nod/outputs/' not in text: return
 for m in legacy_re.finditer(text):
  h=m.group(1)
  if h not in into:
   into.add(h)
   if queue is not None: queue.append(h)
def prune_outputs(nod_fd):
 global removed
 out_fd=open_dir(nod_fd,'outputs')
 if out_fd is None: return
 try:
  local_keep=set(keep)
  rec_fd=open_dir(nod_fd,'recovery')
  if rec_fd is not None:
   try:
    with os.scandir(rec_fd) as it:
     for entry in it:
      try:
       if entry.is_file(follow_symlinks=False): collect_hashes(recovery_prefix(read_text(rec_fd,entry.name)),local_keep)
      except OSError: pass
   finally: os.close(rec_fd)
  names=[]
  with os.scandir(out_fd) as it:
   for entry in it:
    try:
     if entry.is_file(follow_symlinks=False): names.append(entry.name)
    except OSError: pass
  if local_keep:
   by_stem={}
   for name in names:
    s=stem_of(name)
    if s: by_stem.setdefault(s,[]).append(name)
   scanned=set()
   queue=list(local_keep)
   while queue:
    s=queue.pop()
    if s in scanned: continue
    scanned.add(s)
    for name in by_stem.get(s,()):
     collect_hashes(recovery_prefix(read_text(out_fd,name)),local_keep,queue)
  for name in names:
   try:
    s=stem_of(name)
    if s and s in local_keep: continue
    info=os.lstat(name,dir_fd=out_fd)
    if not stat.S_ISREG(info.st_mode) or info.st_mtime>cutoff: continue
    os.unlink(name,dir_fd=out_fd)
    removed+=1
   except OSError: pass
 finally: os.close(out_fd)
def prune_dir(base_fd):
 nod_fd=open_dir(base_fd,'.nod')
 if nod_fd is None: return
 try:
  prune_outputs(nod_fd)
  runs_fd=open_dir(nod_fd,'runs')
  if runs_fd is not None:
   try:
    for run in list_dirs(runs_fd):
     run_fd=open_dir(runs_fd,run)
     if run_fd is not None:
      try:
       run_nod_fd=open_dir(run_fd,'.nod')
       if run_nod_fd is not None:
        try: prune_outputs(run_nod_fd)
        finally: os.close(run_nod_fd)
      finally: os.close(run_fd)
   finally: os.close(runs_fd)
 finally: os.close(nod_fd)
def prune_workspace(base_fd):
 prune_dir(base_fd)
 tasks_fd=open_dir(base_fd,'tasks')
 if tasks_fd is not None:
  try:
   for task in list_dirs(tasks_fd):
    task_fd=open_dir(tasks_fd,task)
    if task_fd is not None:
     try: prune_dir(task_fd)
     finally: os.close(task_fd)
  finally: os.close(tasks_fd)
target=r.get('bot')
if target:
 fd=open_dir(None,target)
 if fd is not None:
  try: prune_workspace(fd)
  finally: os.close(fd)
else:
 root_fd=open_dir(None,'/workspace')
 if root_fd is not None:
  try:
   for thread in list_dirs(root_fd):
    t_fd=open_dir(root_fd,thread)
    if t_fd is None: continue
    try:
     prune_workspace(t_fd)
     bots_fd=open_dir(t_fd,'bots')
     if bots_fd is not None:
      try:
       for bot in list_dirs(bots_fd):
        b_fd=open_dir(bots_fd,bot)
        if b_fd is not None:
         try:
          uid=os.fstat(b_fd).st_uid
          if uid==os.geteuid(): prune_workspace(b_fd)
          elif 100000<=uid<=1000000000: bots.append([thread,bot,uid])
         finally: os.close(b_fd)
      finally: os.close(bots_fd)
    finally: os.close(t_fd)
  finally: os.close(root_fd)
sys.stdout.write(json.dumps({'removed':removed,'bots':bots}))
`;

export async function pruneWorkspaceToolOutputs(options: {
  container: string;
  maxAgeMs: number;
  signal?: AbortSignal;
  keep?: ReadonlySet<string>;
  spawn?: WorkspaceCommandLauncher;
}): Promise<number> {
  if (options.maxAgeMs <= 0) return 0;
  if (!/^nod-workspace(?:-[a-zA-Z0-9_-]+)?$/.test(options.container))
    throw new Error('WORKSPACE_CONTAINER must identify a Nod workspace.');
  const keep = options.keep?.size ? [...options.keep] : [];
  const runAs = (user: string, payload: Record<string, unknown>, extraArgs: string[] = []) =>
    runSupervisedCommand({
      args: ['/usr/bin/python3', '-I', '-c', pruneToolOutputsProgram],
      input: JSON.stringify(payload),
      signal: options.signal,
      timeoutMs: 30_000,
      maxBytes: 65_536,
      launch: () =>
        (options.spawn ?? spawn)(
          'docker',
          [
            'exec',
            '-i',
            '--user',
            user,
            ...extraArgs,
            '--workdir',
            '/var/tmp',
            options.container,
            '/usr/bin/python3',
            '-I',
            '-u',
            '-c',
            workspaceCommandProgram,
          ],
          { env: serviceEnvironment(), shell: false },
        ),
    });
  const main = await runAs('node', { maxAgeMs: options.maxAgeMs, keep });
  if (main.exitCode) return 0;
  const parsed = JSON.parse(main.stdout.toString() || '{}') as {
    removed?: number;
    bots?: Array<[string, string, number]>;
  };
  let removed = typeof parsed.removed === 'number' ? parsed.removed : 0;
  for (const [thread, bot, uid] of parsed.bots ?? []) {
    if (!Number.isInteger(uid) || uid < 100_000 || uid > 1_000_000_000) continue;
    try {
      const id = threadIdentity(thread);
      const botId = botIdentity(bot);
      const botPath = `/workspace/${id}/bots/${botId}`;
      const res = await runAs(
        `${uid}:${botGroup}`,
        {
          maxAgeMs: options.maxAgeMs,
          keep,
          bot: botPath,
        },
        botEnvironment(`${botPath}/.home`),
      );
      if (!res.exitCode) {
        const sub = JSON.parse(res.stdout.toString() || '{}') as { removed?: number };
        if (typeof sub.removed === 'number') removed += sub.removed;
      }
    } catch {}
  }
  return removed;
}

export async function retireWorkspaceBot(options: {
  container: string;
  threadId: string;
  bot: BotAccount;
  spawn?: WorkspaceCommandLauncher;
}) {
  const bot = botAccount(options.bot);
  await stopUser(launcher(options)('/var/tmp'));
  const removed = await runSupervisedCommand({
    args: [
      '/bin/rm',
      '-f',
      '--',
      `/workspace/${threadIdentity(options.threadId)}/team/${bot.id}.md`,
    ],
    timeoutMs: 30_000,
    maxBytes: 4096,
    launch: launcher({ ...options, bot: undefined })('/var/tmp'),
  });
  if (removed.exitCode)
    throw new Error(
      `The bot's team note could not be removed: ${removed.stderr.toString().trim() || `exit code ${removed.exitCode}`}.`,
    );
}

function runSupervisedCommand(options: {
  args: string[];
  input?: string;
  environment?: Record<string, string>;
  cli?: ConnectedCli;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxBytes?: number;
  onData?(chunk: Buffer): void;
  drainTimeoutMs?: number;
  transportGraceMs?: number;
  launch(): CommandProcess;
}): Promise<{ stdout: Buffer; stderr: Buffer; exitCode: number }> {
  options.signal?.throwIfAborted();
  const transportGraceMs = options.transportGraceMs ?? (process.platform === 'win32' ? 15_000 : 0);
  if (!Number.isInteger(transportGraceMs) || transportGraceMs < 0 || transportGraceMs > 300_000)
    throw new Error('The workspace transport grace period is invalid.');
  const timeoutMs = Math.max(1, options.timeoutMs ?? 30_000);
  const maxBytes = Math.max(1, options.maxBytes ?? 16 * 1024 * 1024);
  const request =
    JSON.stringify({
      args: options.args,
      input: options.input ?? '',
      environment: options.environment ?? {},
      timeoutMs,
      maxBytes,
      ...(options.cli && { cli: options.cli, installTimeoutMs: cliInstallTimeoutMs }),
    }) + '\n';
  if (Buffer.byteLength(request) > 1024 * 1024)
    throw new Error('The workspace command is too large.');
  return new Promise((resolve, reject) => {
    let child: CommandProcess;
    try {
      child = options.launch();
    } catch (error) {
      return reject(
        new WorkspaceCommandError(
          false,
          `The workspace command did not run: Docker could not be started (${error instanceof Error ? error.message : String(error)}).`,
        ),
      );
    }
    const output: Buffer[] = [];
    const errors: Buffer[] = [];
    let incoming = '';
    let size = 0;
    let settled = false;
    let started = false;
    let cancelling = false;
    let response: { code: number; reason: string | null } | undefined;
    let drain: ReturnType<typeof setTimeout> | undefined;
    let exceeded: 'timeout' | 'limit' | undefined;
    const timer = setTimeout(
      () => {
        exceeded ??= 'timeout';
        cancel();
      },
      Math.min(
        transportGraceMs + timeoutMs + (options.cli ? cliInstallTimeoutMs : 0) + 1000,
        2 ** 31 - 1,
      ),
    );
    const cleanup = () => {
      clearTimeout(timer);
      clearTimeout(drain);
      options.signal?.removeEventListener('abort', cancel);
    };
    let transportError = '';
    const fail = (uncertain: boolean, message: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      child.stdin.destroy();
      child.kill('SIGKILL');
      reject(new WorkspaceCommandError(uncertain, message));
    };
    const notRun = (reason: string) => {
      logFailure('workspace_command_not_run', new Error(reason));
      fail(false, `The workspace command did not run: ${reason}.`);
    };
    const unavailable = (reason: string) => {
      if (!started) return notRun(reason);
      logFailure('workspace_command_failed', new Error(reason));
      fail(true, `The workspace command did not stop safely: ${reason}.`);
    };
    function cancel() {
      if (!started) {
        if (exceeded !== 'timeout' || options.signal?.aborted) fail(false, 'Task cancelled.');
        else notRun('its supervisor did not start in time');
        return;
      }
      if (settled || cancelling) return;
      cancelling = true;
      clearTimeout(timer);
      if (!response) child.stdin.write('{"type":"cancel"}\n');
      const drainMs = options.drainTimeoutMs ?? 8000;
      drain = setTimeout(() => {
        const detail = transportError.trim();
        unavailable(
          `it did not confirm it stopped within ${drainMs / 1000} seconds${detail ? ` (${detail})` : ''}`,
        );
      }, drainMs);
    }
    options.signal?.addEventListener('abort', cancel, { once: true });
    child.on('error', (error) => unavailable(`its command stream failed (${error.message})`));
    child.stdin.on('error', (error) => unavailable(`its command stream failed (${error.message})`));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      transportError = (transportError + chunk).slice(-500);
    });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      incoming += chunk;
      for (let end = incoming.indexOf('\n'); end >= 0; end = incoming.indexOf('\n')) {
        const line = incoming.slice(0, end);
        incoming = incoming.slice(end + 1);
        try {
          const frame = JSON.parse(line);
          if (response) throw new Error();
          if (!started) {
            if (frame.type !== 'ready' || Object.keys(frame).length !== 1) throw new Error();
            started = true;
            child.stdin.write(request);
            if (options.signal?.aborted) cancel();
            continue;
          }
          if (
            frame.type === 'error' &&
            typeof frame.reason === 'string' &&
            ['invalid_request', 'stop_timeout'].includes(frame.reason)
          ) {
            const detail =
              typeof frame.detail === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(frame.detail)
                ? `: ${frame.detail}`
                : '';
            return frame.reason === 'stop_timeout'
              ? unavailable('its command did not stop within 6 seconds after cancellation')
              : (size ? unavailable : notRun)(
                  `its supervisor rejected the command request (${frame.reason}${detail})`,
                );
          } else if (
            frame.type === 'exit' &&
            Number.isInteger(frame.code) &&
            (frame.reason === null ||
              ['cancelled', 'timeout', 'install', 'limit', 'connection'].includes(frame.reason))
          ) {
            response = { code: frame.code, reason: frame.reason };
          } else if (
            ['stdout', 'stderr'].includes(frame.type) &&
            typeof frame.data === 'string' &&
            /^[A-Za-z0-9+/]*={0,2}$/.test(frame.data) &&
            frame.data.length <= 22000
          ) {
            const bytes = Buffer.from(frame.data, 'base64');
            size += bytes.length;
            if (size > maxBytes) {
              exceeded ??= 'limit';
              cancel();
            } else if (options.onData) options.onData(bytes);
            else (frame.type === 'stdout' ? output : errors).push(bytes);
          } else throw new Error();
        } catch {
          const detail = transportError.trim();
          return unavailable(
            `its supervisor sent an invalid response${detail ? ` (${detail})` : ''}`,
          );
        }
      }
      if (Buffer.byteLength(incoming) > 32768)
        unavailable('its supervisor sent an invalid response');
    });
    child.on('close', (code) => {
      if (settled) return;
      if (code !== 0 || !response || incoming) {
        const detail = [code === null ? '' : `exit code ${code}`, transportError.trim()]
          .filter(Boolean)
          .join(': ');
        return unavailable(
          `${started ? 'its command stream closed before the command confirmed it finished' : 'its command stream closed before the supervisor started'}${detail ? ` (${detail})` : ''}`,
        );
      }
      settled = true;
      cleanup();
      const reason =
        response.reason && response.reason !== 'cancelled'
          ? response.reason
          : (exceeded ?? response.reason);
      if (options.signal?.aborted || reason === 'cancelled')
        return reject(new WorkspaceCommandError(false, 'Task cancelled.'));
      if (reason)
        return reject(
          new WorkspaceCommandError(
            false,
            reason === 'timeout'
              ? `Workspace command ran longer than its ${timeoutMs / 1000}-second limit.`
              : reason === 'install'
                ? `The connected CLI install ran longer than its ${cliInstallTimeoutMs / 1000}-second limit.`
                : reason === 'limit'
                  ? `Workspace command output passed its ${byteSize(maxBytes)} limit.`
                  : 'Workspace command stopped because its connection to Nod closed.',
          ),
        );
      resolve({
        stdout: Buffer.concat(output),
        stderr: Buffer.concat(errors),
        exitCode: response.code,
      });
    });
    if (options.signal?.aborted) cancel();
  });
}
