import { posix, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { ConnectedCli, Workspace } from '../../ports/computer.ts';
import { threadIdentity } from '../../ports/thread-identity.ts';
import {
  botAccount,
  pruneWorkspaceToolOutputs,
  retireWorkspaceBot,
  runWorkspaceCommand,
  WorkspaceCommandError,
  type BotAccount,
  type WorkspaceCommandLauncher,
} from './command.ts';

export function workspaceFile(id: string, path: string): string {
  const base = `/workspace/${threadIdentity(id)}`;
  if (!path || path.includes('\0') || path.includes('\\'))
    throw new Error('A workspace file path is required.');
  const full = posix.resolve(base, path);
  if (full !== base && !full.startsWith(base + '/'))
    throw new Error('Files must stay within the task workspace.');
  return full;
}

const artifactChunk = 8 * 1024 * 1024;

const artifactReadFailures = new Map([
  ['missing', 'No file exists at that workspace path.'],
  ['not_file', 'That workspace path is not a regular file.'],
  ['too_large', 'The workspace file is larger than the allowed size.'],
  ['no_space', 'The workspace file operation failed (out of disk space).'],
  ['permission', 'The workspace file operation failed (permission denied).'],
  ['read_only', 'The workspace file operation failed (read-only filesystem).'],
  ['name_too_long', 'The workspace file operation failed (filename too long).'],
  ['is_directory', 'The workspace file operation failed (path is a directory).'],
  ['not_directory', 'The workspace file operation failed (parent path is not a directory).'],
  ['symlink', 'The workspace file operation failed (symlink blocked).'],
  ['missing_base', 'The workspace file operation failed (workspace directory missing).'],
]);

export const artifactReadProgram = `import os,sys,json,stat
r=json.load(sys.stdin)
fds=[]
def fail(reason):
 sys.stderr.write(reason)
 sys.exit(1)
try:
 limit=int(r['maxBytes'])
 offset=int(r['offset'])
 if limit<1 or offset<0: raise ValueError()
 parts=r['path'].split('/')
 if not parts or any(p in ['', '.', '..'] for p in parts): raise ValueError()
 fd=os.open(r['base'],os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
 fds.append(fd)
 for part in parts[:-1]:
  fd=os.open(part,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=fd)
  fds.append(fd)
 fd=os.open(parts[-1],os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK,dir_fd=fd)
 fds.append(fd)
 info=os.fstat(fd)
 if not stat.S_ISREG(info.st_mode): fail('not_file')
 if info.st_size>limit: fail('too_large')
 if offset>info.st_size: raise ValueError()
 identity='%d:%d:%d:%d:%d'%(info.st_dev,info.st_ino,info.st_size,info.st_mtime_ns,info.st_ctime_ns)
 if r.get('identity') not in (None,identity): raise ValueError()
 want=min(${artifactChunk},info.st_size-offset)
 data=bytearray()
 while len(data)<want:
  chunk=os.pread(fd,want-len(data),offset+len(data))
  if not chunk: raise ValueError()
  data.extend(chunk)
 sys.stdout.buffer.write(identity.encode()+b'\\n'+data)
except FileNotFoundError:
 fail('missing')
except Exception:
 sys.exit(1)
finally:
 for fd in reversed(fds): os.close(fd)
`;

export const artifactWriteProgram = `import os,sys,json,stat,base64,errno
r=json.load(sys.stdin)
fds=[]
def fail(reason):
 sys.stderr.write(reason)
 sys.exit(1)
try:
 os.umask(0o022)
 parts=r['path'].split('/')
 if not parts or any(p in ['', '.', '..'] for p in parts): raise ValueError()
 temporary=r['temporary']
 if not temporary.startswith('.nod-upload-') or '/' in temporary: raise ValueError()
 try: fd=os.open(r['base'],os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
 except FileNotFoundError: fail('missing_base')
 fds.append(fd)
 for part in parts[:-1]:
  try: os.mkdir(part,mode=0o755,dir_fd=fd)
  except FileExistsError: pass
  fd=os.open(part,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=fd)
  fds.append(fd)
 if r.get('remove'):
  try: os.unlink(temporary,dir_fd=fd)
  except FileNotFoundError: pass
 else:
  offset=int(r['offset'])
  data=base64.b64decode(r['data'],validate=True)
  if offset<0 or len(data)>524288: raise ValueError()
  flags=os.O_WRONLY|os.O_NOFOLLOW|os.O_NONBLOCK
  flags=flags|(os.O_CREAT|os.O_EXCL if offset==0 else os.O_APPEND)
  file=os.open(temporary,flags,mode=0o644,dir_fd=fd)
  fds.append(file)
  info=os.fstat(file)
  if not stat.S_ISREG(info.st_mode) or info.st_size!=offset: raise ValueError()
  while data:
   written=os.write(file,data)
   if written<1: raise ValueError()
   data=data[written:]
  if r['done']:
   os.fsync(file)
   os.replace(temporary,parts[-1],src_dir_fd=fd,dst_dir_fd=fd)
   os.fsync(fd)
except OSError as e:
 codes={errno.ENOSPC:'no_space',errno.EDQUOT:'no_space',errno.EROFS:'read_only',errno.EACCES:'permission',errno.EPERM:'permission',errno.ENAMETOOLONG:'name_too_long',errno.EISDIR:'is_directory',errno.ENOTDIR:'not_directory',errno.ELOOP:'symlink'}
 code=codes.get(e.errno)
 if code: fail(code)
 sys.exit(1)
except Exception:
 sys.exit(1)
finally:
 for fd in reversed(fds): os.close(fd)
`;

const daemonUnavailable =
  /cannot connect to the docker daemon|failed to connect to the docker api|is the docker daemon running|error during connect|runtime unavailable\b|(?:write|unexpected) eof|\b(?:EPIPE|ECONNRESET)\b|connection (?:refused|reset by peer)|container .* is not running|no such container|container .* is restarting/i;
const daemonRecoveryTimeoutMs = 15_000;
const daemonRecoveryIntervalMs = 250;

export function createDockerWorkspace(options: {
  container: string;
  workspaceRoot: string;
  spawn?: WorkspaceCommandLauncher;
  ready?(signal?: AbortSignal): Promise<void>;
  available?(): boolean;
  recoveryTimeoutMs?: number;
  recoveryIntervalMs?: number;
}): Workspace {
  const ready = options.ready;
  const recoveryTimeoutMs = options.recoveryTimeoutMs ?? daemonRecoveryTimeoutMs;
  const recoveryIntervalMs = options.recoveryIntervalMs ?? daemonRecoveryIntervalMs;
  const command = async (threadId: string, args: string[], input: CommandInput) => {
    try {
      return await runWorkspaceCommand({
        container: options.container,
        threadId,
        args,
        ...input,
        spawn: options.spawn,
      });
    } catch (error) {
      if (error instanceof WorkspaceCommandError && error.uncertain && error.stop) {
        const stop = error.stop;
        error.stop = async (signal) => {
          const deadline = Date.now() + recoveryTimeoutMs;
          let waitMs = recoveryIntervalMs;
          while (true) {
            signal?.throwIfAborted();
            if (ready) await ready(signal);
            try {
              await stop(signal);
              return;
            } catch (cause) {
              const remaining = deadline - Date.now();
              if (
                signal?.aborted ||
                remaining <= 0 ||
                !(cause instanceof WorkspaceCommandError) ||
                (cause.uncertain && !daemonUnavailable.test(cause.message))
              )
                throw cause;
              const wait = Math.min(waitMs, deadline - Date.now());
              waitMs = Math.min(waitMs * 2, Math.max(recoveryIntervalMs, 1000));
              if (wait > 0) await delay(wait, undefined, { signal });
            }
          }
        };
      }
      throw error;
    }
  };
  const run = ready
    ? async (threadId: string, args: string[], input: CommandInput) => {
        await ready(input.signal);
        return command(threadId, args, input);
      }
    : command;
  return createCommandWorkspace({
    workspaceRoot: options.workspaceRoot,
    instructions:
      'Installed: Node, Python (pypdf, pdfplumber, pillow_heif, openpyxl, python-docx, python-pptx), LibreOffice (soffice), ffmpeg, yt-dlp, poppler-utils, qpdf, Ghostscript, Tesseract OCR, git, curl, ripgrep, jq and pipx. Install trusted Python libraries with pip install <package>, trusted CLIs with npm install -g <package> or pipx install <package>; /home/node persists across tasks and restarts. You have no sudo or display, so use a CLI or a web app in the browser, and IPv4 for internet access. Keep outputs in this workspace and never install on the owner\u2019s device.',
    runCommand: run,
    runConnectedCommand: run,
    retireBot: (id, bot) =>
      retireWorkspaceBot({
        container: options.container,
        threadId: id,
        bot,
        spawn: options.spawn,
      }),
    pruneToolOutputs: async (maxAgeMs, pruneOptions) => {
      if (ready) await ready(pruneOptions?.signal);
      pruneOptions?.signal?.throwIfAborted();
      const resolvedMaxAgeMs = typeof maxAgeMs === 'function' ? await maxAgeMs() : maxAgeMs;
      if (resolvedMaxAgeMs <= 0) return 0;
      pruneOptions?.signal?.throwIfAborted();
      return pruneWorkspaceToolOutputs({
        container: options.container,
        maxAgeMs: resolvedMaxAgeMs,
        signal: pruneOptions?.signal,
        keep: pruneOptions?.keep,
        spawn: options.spawn,
      });
    },
    available: options.available,
  });
}

type CommandInput = {
  input?: string;
  environment?: Record<string, string>;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxBytes?: number;
  onData?(chunk: Buffer): void;
  session?: boolean;
  bot?: BotAccount;
};
type CommandResult = { stdout: Buffer; stderr: Buffer; exitCode: number };

export function createCommandWorkspace(options: {
  workspaceRoot: string;
  instructions: string;
  runCommand(id: string, args: string[], input: CommandInput): Promise<CommandResult>;
  runConnectedCommand?(
    id: string,
    args: string[],
    input: CommandInput & { environment: Record<string, string>; cli: ConnectedCli },
  ): Promise<CommandResult>;
  retireBot?(id: string, bot: BotAccount): Promise<void>;
  pruneToolOutputs?(
    maxAgeMs: number | (() => Promise<number> | number),
    options?: { signal?: AbortSignal; keep?: ReadonlySet<string> },
  ): Promise<number>;
  available?(): boolean;
}): Workspace {
  type Stop = (signal?: AbortSignal) => Promise<void>;
  let fence: { message: string; reason: string; stops: Stop[] } | undefined;
  let disposed = false;
  let lifecycle = new AbortController();
  const shutdown = new AbortController();
  let recovery: Promise<void> | undefined;
  const pending = new Set<Promise<unknown>>();
  function guarded(task: () => Promise<void>) {
    const current = (async (previous) => {
      lifecycle.abort();
      await Promise.allSettled([previous, ...pending]);
      await task();
    })(recovery);
    recovery = current;
    void current.finally(() => {
      if (recovery === current) recovery = undefined;
    });
    return current;
  }
  async function confirm(message: string, stops: Stop[], signal: AbortSignal) {
    try {
      for (const stop of stops) await stop(signal);
      fence = undefined;
      lifecycle = new AbortController();
    } catch (cause) {
      if (fence && signal.aborted && !shutdown.signal.aborted) return;
      fence = {
        message,
        stops,
        reason: `${message} Nod could not confirm that its processes stopped: ${cause instanceof Error ? cause.message : String(cause)} Nod checks again before the next command and runs nothing until the check passes.`,
      };
    }
  }
  async function recover(error: WorkspaceCommandError) {
    const stop: Stop =
      error.stop ??
      (async () => {
        throw new Error('Its processes cannot be checked.');
      });
    const join = () => {
      fence?.stops.push(stop);
      return !!fence;
    };
    if (!join())
      await guarded(async () => {
        if (!join()) await confirm(error.message, [stop], shutdown.signal);
      });
    return fence?.reason;
  }
  async function supervise(
    run: (signal: AbortSignal) => Promise<CommandResult>,
    signal?: AbortSignal,
  ) {
    let waited = false;
    while (recovery) {
      waited = true;
      await recovery;
    }
    if (disposed) throw new Error('The workspace is unavailable. Restart Nod before continuing.');
    if (fence && !waited) {
      const { message, stops } = fence;
      await guarded(() =>
        confirm(
          message,
          stops,
          signal ? AbortSignal.any([signal, shutdown.signal]) : shutdown.signal,
        ),
      );
    }
    signal?.throwIfAborted();
    if (fence) throw new Error(fence.reason);
    const operation = run(signal ? AbortSignal.any([signal, lifecycle.signal]) : lifecycle.signal);
    pending.add(operation);
    try {
      return await operation;
    } catch (error) {
      if (!(error instanceof WorkspaceCommandError && error.uncertain)) throw error;
      throw new WorkspaceCommandError(
        true,
        (await recover(error)) ??
          `${error.message} Its processes are confirmed stopped and its result is unknown. The workspace is available.`,
      );
    } finally {
      pending.delete(operation);
    }
  }
  const command = (id: string, args: string[], input: CommandInput = {}) =>
    supervise((signal) => options.runCommand(id, args, { ...input, signal }), input.signal);
  async function helper(id: string, program: string, request: unknown, input: CommandInput) {
    const result = await command(id, ['/usr/bin/python3', '-I', '-c', program], {
      ...input,
      input: JSON.stringify(request),
    });
    if (result.exitCode)
      throw new Error(
        artifactReadFailures.get(result.stderr.toString().trim()) ??
          'The workspace file operation failed.',
      );
    return result;
  }
  const available = () => !disposed && !fence && options.available?.() !== false;
  return {
    connectedCliAvailable: Boolean(options.runConnectedCommand),
    ...(options.retireBot
      ? {
          retireBot: async (threadId: string, bot: BotAccount) => {
            if (disposed)
              throw new Error('The workspace is unavailable. Restart Nod before continuing.');
            const operation = options.retireBot!(threadIdentity(threadId), botAccount(bot));
            pending.add(operation);
            try {
              await operation;
            } finally {
              pending.delete(operation);
            }
          },
        }
      : {}),
    ...(options.pruneToolOutputs
      ? {
          pruneToolOutputs: async (
            maxAgeMs: number | (() => Promise<number> | number),
            pruneOptions?: { signal?: AbortSignal; keep?: ReadonlySet<string> },
          ) => {
            if (disposed) return 0;
            const combined = pruneOptions?.signal
              ? AbortSignal.any([lifecycle.signal, pruneOptions.signal])
              : lifecycle.signal;
            const operation = options.pruneToolOutputs!(maxAgeMs, {
              signal: combined,
              keep: pruneOptions?.keep,
            });
            pending.add(operation);
            try {
              return await operation;
            } finally {
              pending.delete(operation);
            }
          },
        }
      : {}),
    available,
    dispose: async () => {
      disposed = true;
      shutdown.abort();
      lifecycle.abort();
      await Promise.allSettled([...pending]);
    },
    async writeArtifact(id, path, bytes, signal) {
      threadIdentity(id);
      if (!bytes.byteLength) throw new Error('A file needs at least one byte.');
      const base = `/workspace/${id}`;
      const target = posix.relative(base, workspaceFile(id, path));
      const temporary = `.nod-upload-${randomUUID()}`;
      try {
        for (let offset = 0; offset < bytes.byteLength; offset += 512 * 1024) {
          const chunk = bytes.subarray(offset, offset + 512 * 1024);
          await helper(
            id,
            artifactWriteProgram,
            {
              base,
              path: target,
              temporary,
              offset,
              data: Buffer.from(chunk).toString('base64'),
              done: offset + chunk.byteLength === bytes.byteLength,
            },
            { maxBytes: 1024, signal },
          );
        }
      } catch (error) {
        await helper(
          id,
          artifactWriteProgram,
          { base, path: target, temporary, remove: true },
          { maxBytes: 1024 },
        ).catch(() => {});
        throw error;
      }
    },
    async readArtifact(id, path, maxBytes) {
      threadIdentity(id);
      if (!Number.isSafeInteger(maxBytes) || maxBytes < 1)
        throw new Error('The artifact size limit is invalid.');
      const base = `/workspace/${id}`;
      const full = workspaceFile(id, path);
      const target = posix.relative(base, full);
      const chunks: Buffer[] = [];
      let identity: string | undefined;
      let offset = 0;
      let size = 0;
      do {
        let stdout: Buffer;
        try {
          ({ stdout } = await helper(
            id,
            artifactReadProgram,
            { base, path: target, maxBytes, offset, identity },
            { maxBytes: artifactChunk + 1024 },
          ));
        } catch (error) {
          if (error instanceof Error && error.message === artifactReadFailures.get('missing'))
            throw new Error(`No file exists at ${full}.`);
          throw error;
        }
        const line = stdout.indexOf(10);
        const header = stdout.subarray(0, Math.max(line, 0)).toString();
        if (line < 0 || line > 1024 || (identity !== undefined && header !== identity))
          throw new Error('The workspace file changed while it was read.');
        identity = header;
        size = Number(header.split(':')[2]);
        const data = stdout.subarray(line + 1);
        if (
          !Number.isSafeInteger(size) ||
          size < 0 ||
          size > maxBytes ||
          data.byteLength > Math.min(artifactChunk, size - offset, maxBytes - offset) ||
          (!data.byteLength && offset < size)
        )
          throw new Error('The workspace file operation failed.');
        chunks.push(data);
        offset += data.byteLength;
      } while (offset < size);
      if (offset !== size) throw new Error('The workspace file operation failed.');
      return Buffer.concat(chunks, offset);
    },
    open(input) {
      const id = threadIdentity(input.threadId);
      if (resolve(input.workspacePath) !== resolve(options.workspaceRoot, id))
        throw new Error('The task workspace does not match its configured root.');
      const bot = input.bot && botAccount(input.bot);
      const root = `/workspace/${id}`;
      const path = bot ? `${root}/bots/${bot.id}` : root;
      const step = async (script: string, owner?: BotAccount) => {
        const result = await command(id, ['/bin/sh', '-c', script], {
          signal: input.signal,
          timeoutMs: 30_000,
          ...(owner ? { bot: owner } : {}),
        });
        if (result.exitCode)
          throw new Error(
            `The bot folders could not be prepared: ${result.stderr.toString().trim() || `exit code ${result.exitCode}`}.`,
          );
        return result.stdout.toString();
      };
      let ready: Promise<void> | undefined;
      const prepare = () =>
        (ready ??= (async () => {
          const own = [`bots/${bot!.id}`, `team/${bot!.id}.md`];
          const settle = async () =>
            (
              await step(
                `cd ${root} && taken=$(for p in ${own.join(' ')}; do if [ -e "$p" ] || [ -L "$p" ]; then [ "$(stat -c %u "$p")" = "$(id -u)" ] || echo "$p"; fi; done) && if [ -n "$taken" ]; then echo "$taken"; else mkdir -p ${path}/.home && [ "$(stat -c %u ${path})" = "$(id -u)" ] && ln -sfn ../../team ${path}/team; fi`,
                bot,
              )
            )
              .split('\n')
              .filter((name) => own.includes(name));
          await step(
            `chmod 755 ${root} && mkdir -p ${root}/team ${root}/bots && chmod 1777 ${root}/team ${root}/bots`,
          );
          const taken = await settle();
          if (!taken.length) return;
          await step(
            `cd ${root} && for p in ${taken.join(' ')}; do mv -- "$p" "$(dirname "$p")/.taken-$(date +%s%N)-$(basename "$p")"; done`,
          );
          if ((await settle()).length)
            throw new Error('The bot folders could not be prepared: another user holds them.');
        })().catch((error) => {
          ready = undefined;
          throw error;
        }));
      const connected = options.runConnectedCommand;
      return {
        path,
        instructions: options.instructions,
        available,
        async exec(script, { input: stdin, signal, timeoutMs = 600_000, onData, notices } = {}) {
          if (bot) await prepare();
          const result = await command(
            id,
            [
              '/bin/bash',
              '--noprofile',
              '--norc',
              '-p',
              '-c',
              `nod_workspace_path=$PATH\nexport PATH='/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'\n${script}`,
            ],
            {
              input: stdin,
              signal: signal ? AbortSignal.any([signal, input.signal]) : input.signal,
              timeoutMs: Math.max(1000, timeoutMs),
              onData: onData ?? (() => {}),
              session: notices,
              ...(bot ? { bot } : {}),
            },
          );
          return { exitCode: result.exitCode };
        },
        ...(connected
          ? {
              runConnectedCli: async (
                cli: ConnectedCli,
                args: string[],
                environment: Record<string, string>,
                timeoutSeconds = 3540,
              ) => {
                const result = await supervise(
                  (signal) =>
                    connected(id, args, {
                      cli,
                      environment,
                      signal,
                      timeoutMs: Math.max(1, timeoutSeconds) * 1000,
                    }),
                  input.signal,
                );
                return {
                  exitCode: result.exitCode,
                  output: Buffer.concat([result.stdout, result.stderr]).toString('utf8'),
                  stdout: result.stdout.toString('utf8'),
                  stderr: result.stderr.toString('utf8'),
                };
              },
            }
          : {}),
      };
    },
  };
}
