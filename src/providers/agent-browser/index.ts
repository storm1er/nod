import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, readlink, rm, stat, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import type {
  BrowserAction,
  BrowserDownloadInput,
  BrowserUploadInput,
  BrowserObservation,
  Computer,
  CardEntry,
  CardFields,
  CardExpiryField,
  CredentialInput,
  CredentialSubmission,
  BrowserControl,
  BrowserPage,
  BrowserViewFrame,
  TypedLogin,
} from '../../ports/computer.ts';
import { BrowserActionError } from '../../ports/computer.ts';
import { fileBytes } from '../../shared/files.ts';
import { isEnterKey } from '../../shared/browser-keys.ts';
import type { BrowserHandoffInput } from '../../shared/browser-handoff.ts';
import { threadIdentity } from '../../ports/thread-identity.ts';
import { runProcess, serviceEnvironment } from '../process.ts';
import { createBrowserProxy, browserUrl } from './network.ts';
import { credentialFields } from './credentials.ts';
import { openDevtools } from './devtools.ts';
import { watchBrowser } from './browser-watch.ts';
import {
  createScreenStore,
  daemonDeadline,
  existingDaemonCommand,
  navigationError,
  DaemonCommandError,
  DaemonTransportError,
  type StoredScreen,
} from './screens.ts';
import {
  completedDownloads,
  createDownloadCapture,
  nextDownload,
  decodeDownloadChunk,
  downloadFile,
  downloadName,
  fetchChunkBytes,
  fetchChunkScript,
  fetchDownloadScript,
  readDownload,
} from './downloads.ts';

interface BrowserState {
  id: string;
  queue: Promise<unknown>;
  injecting: boolean;
  secrets: Set<string>;
  refs: Map<string, BrowserControl>;
  refVersions: Map<string, number>;
  typed?: { value: string; origin: string; field: number; fresh: boolean; at: number };
  accounts?: { value: string; origin: string; at: number }[];
  pageSize?: [number, number];
  views?: Set<() => void>;
  privateDocument?: string;
  sealedDocument?: string;
  checkoutAmounts?: { document: string; amounts: Map<string, number> };
  uploads: Set<string>;
  root?: string;
  browser?: string;
  targetId?: string;
  seenTabs: Set<string>;
  started: boolean;
  lastUsed: number;
  busy: number;
  closed: boolean;
  closing: boolean;
  heldAt?: number;
  socket?: string;
  saved: StoredScreen;
}
export interface BrowserDiagnostic {
  at: string;
  phase: 'url' | 'screenshot' | 'snapshot' | 'cleanup' | 'command';
  outcome:
    'completed' | 'daemon_rejected' | 'action_rejected' | 'failed' | DaemonTransportError['kind'];
  elapsedMs: number;
}

const streamFrame = z.object({
  type: z.literal('frame'),
  seq: z.number().int(),
  data: z.string().max(4 * 1024 * 1024),
  metadata: z.object({
    deviceWidth: z.number().positive(),
    deviceHeight: z.number().positive(),
    pageScaleFactor: z.number().positive().default(1),
  }),
});

function jpegDimensions(image: Buffer): [number, number] | undefined {
  if (image.length < 4 || image[0] !== 0xff || image[1] !== 0xd8) return undefined;
  let offset = 2;
  while (offset + 8 < image.length) {
    if (image[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    while (offset < image.length && image[offset] === 0xff) offset += 1;
    if (offset >= image.length) break;
    const marker = image[offset]!;
    offset += 1;
    if (marker === 0xd9 || marker === 0xda) break;
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > image.length) break;
    const length = image.readUInt16BE(offset);
    if (length < 2 || offset + length > image.length) break;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (length < 7) break;
      const height = image.readUInt16BE(offset + 3);
      const width = image.readUInt16BE(offset + 5);
      return width > 0 && height > 0 ? [width, height] : undefined;
    }
    offset += length;
  }
}

function pageOrigin(url?: string) {
  try {
    const value = new URL(url ?? '');
    return ['http:', 'https:'].includes(value.protocol) ? value.origin : undefined;
  } catch {
    return undefined;
  }
}

const holdMs = 30 * 60_000;
const snapshotChars = 40_000;
const actionChars = 10_000;

const withoutPasskeys = `(() => {
  const container = window.CredentialsContainer && CredentialsContainer.prototype;
  if (!container) return;
  const unavailable = () =>
    Promise.reject(new DOMException('Passkeys are not available in this browser.', 'NotAllowedError'));
  const { get, create } = container;
  container.get = function (options) {
    return options && options.publicKey ? unavailable() : get.call(this, options);
  };
  container.create = function (options) {
    return options && options.publicKey ? unavailable() : create.call(this, options);
  };
  const key = window.PublicKeyCredential;
  if (!key) return;
  key.isUserVerifyingPlatformAuthenticatorAvailable = () => Promise.resolve(false);
  key.isConditionalMediationAvailable = () => Promise.resolve(false);
  const capabilities = key.getClientCapabilities;
  if (capabilities)
    key.getClientCapabilities = () =>
      capabilities.call(key).then((all) => Object.fromEntries(Object.keys(all).map((name) => [name, false])));
})();`;

class BrowserLockedError extends Error {
  statusCode = 423;
  constructor() {
    super('Browser observations are paused during credential entry.');
  }
}
export function browserSessionId(id: string): string {
  return `sk-${createHash('sha256').update(threadIdentity(id)).digest('hex').slice(0, 24)}`;
}

export function redactBrowserText(text: string, secrets: Iterable<string>): string {
  const variants = new Set<string>();
  for (const secret of secrets) {
    if (!secret) continue;
    variants.add(secret);
    variants.add(JSON.stringify(secret).slice(1, -1));
    try {
      variants.add(encodeURIComponent(secret));
      variants.add(encodeURI(secret));
      variants.add(new URLSearchParams({ value: secret }).toString().slice(6));
    } catch {}
  }
  for (const value of variants)
    variants.add(value.replace(/%[0-9A-F]{2}/g, (code) => code.toLowerCase()));
  for (const secret of secrets)
    if (/^\d{12,19}$/.test(secret))
      text = text.replace(new RegExp(secret.split('').join('\\D{0,3}'), 'g'), secret);
  let parts: Array<string | null> = [text];
  for (const value of [...variants].sort((a, b) => b.length - a.length))
    parts = parts.flatMap((part) => {
      if (part === null) return [null];
      return part.split(value).flatMap((section, index) => (index ? [null, section] : [section]));
    });
  return parts.map((part) => part ?? '[redacted]').join('');
}

const browserTabList = z.array(
  z.object({ tabId: z.string(), targetId: z.string(), active: z.boolean(), url: z.string() }),
);
const browserPoint = z
  .object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) })
  .strict();

function browserTimeZone(value: string | undefined) {
  if (!value || !/^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+){0,2}$/.test(value)) return;
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    return value;
  } catch {}
}

function browserLocale(value: string | undefined) {
  if (!value || !/^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8}){0,3}$/.test(value)) return;
  try {
    return Intl.getCanonicalLocales(value)[0];
  } catch {}
}

function visualGesture(input: BrowserAction) {
  if (input.x === undefined && input.y === undefined && input.points === undefined) {
    if (input.durationMs !== undefined) throw new Error('A pointer duration needs coordinates.');
    return;
  }
  if (input.selector !== undefined || input.targetSelector !== undefined)
    throw new Error('Choose either a selector or screenshot coordinates.');
  const points =
    input.action === 'click' && input.points === undefined
      ? [browserPoint.parse({ x: input.x, y: input.y })]
      : input.action === 'drag' && input.x === undefined && input.y === undefined
        ? z.array(browserPoint).min(2).parse(input.points)
        : undefined;
  if (!points) throw new Error('Use screenshot coordinates with click or drag.');
  const durationMs = z
    .number()
    .int()
    .min(0)
    .parse(input.durationMs ?? (input.action === 'click' ? 0 : 500));
  return { points, durationMs };
}

export function redactBrowserUrl(value: string, secrets: Iterable<string>): string {
  const url = new URL(value);
  url.username = '';
  url.password = '';
  const sensitive =
    /^(?:token|accesstoken|idtoken|refreshtoken|password|otp|session|sessionid|ticket|assertion|authorization|apikey|xapikey|clientsecret|signature|sig|xamzsignature|xamzcredential|xgoogsignature|xgoogcredential)$/i;
  const secret = (name: string) => sensitive.test(name.replace(/[-_]/g, ''));
  for (const name of url.searchParams.keys())
    if (secret(name)) url.searchParams.set(name, '[redacted]');
  if (
    url.hash
      .slice(1)
      .split(/[?&]/)
      .some((part) => {
        if (!part.includes('=')) return false;
        try {
          return secret(decodeURIComponent(part.split('=')[0]!));
        } catch {
          return true;
        }
      })
  )
    url.hash = '[redacted]';
  return redactBrowserText(url.href, secrets);
}

function nativeBinary() {
  if (process.platform === 'win32') return 'agent-browser-win32-x64.exe';
  const report = process.report?.getReport() as
    { header?: { glibcVersionRuntime?: string } } | undefined;
  const musl = process.platform === 'linux' && !report?.header?.glibcVersionRuntime;
  return `agent-browser-${process.platform}-${musl ? 'musl-' : ''}${process.arch}`;
}

export function createAgentBrowserComputer(options: {
  dataRoot: string;
  executable?: string;
  browserExecutable?: string;
  sandbox?: boolean;
  platform?: NodeJS.Platform;
  headless?: boolean;
  evictIdleMs?: number;
  submitReadyMs?: number;
  maxLiveSessions?: number;
  viewport?: { width: number; height: number };
  run?: typeof runProcess;
  daemonCommand?: typeof existingDaemonCommand;
  privateNetwork?: boolean;
  onDiagnostic?(event: BrowserDiagnostic): void;
}): Computer & { canCheckpoint(): boolean } {
  const browsers = new Map<string, BrowserState>();
  const targetKey = randomBytes(32);
  let refSequence = 0;
  const discarded = new Set<string>();
  const runtimeRoot = resolve(options.dataRoot, 'runtime');
  const ownerSession = 'owner';
  const ownerProfile = resolve(runtimeRoot, 'profiles', ownerSession);
  const attachOnly = resolve(runtimeRoot, 'attach-only');
  const incomingDownloads = resolve(runtimeRoot, 'incoming-downloads');
  const owner: {
    proxy?: ReturnType<typeof createBrowserProxy>;
    cdpUrl?: string;
    launching?: Promise<string>;
    replaced?: boolean;
    watch?: Awaited<ReturnType<typeof watchBrowser>>;
    socketDir?: string;
    restart?: Promise<boolean>;
    restarted?: number;
  } = {};
  const screens = createScreenStore(runtimeRoot);
  const screenStatuses = new Map<string, ReturnType<NonNullable<Computer['screenStatus']>>>();
  const namespace = `sk-${createHash('sha256').update(runtimeRoot).digest('hex').slice(0, 12)}`;
  const uploadRoot = resolve('/tmp/nod-browser-uploads', namespace);
  const cacheRoot = resolve('/tmp/nod-browser-cache', namespace);
  const internalPaths = new RegExp(
    `(?:${[runtimeRoot, uploadRoot, cacheRoot].map((path) => path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})[^\\s'"]*`,
    'g',
  );
  const executable =
    options.executable ?? resolve(process.cwd(), 'node_modules/agent-browser/bin', nativeBinary());
  const run = options.run ?? runProcess;
  const privateNetwork = options.privateNetwork;
  const requestDaemon = (...args: Parameters<typeof existingDaemonCommand>) =>
    diagnose(
      args[1].action === 'url' || args[1].action === 'screenshot' || args[1].action === 'snapshot'
        ? args[1].action
        : args[1].action === 'close'
          ? 'cleanup'
          : 'command',
      () => (options.daemonCommand ?? existingDaemonCommand)(...args),
    );
  const sandbox = options.sandbox !== false;
  const viewport = options.viewport;
  const platform = options.platform ?? process.platform;
  const headed = options.headless === undefined ? platform === 'darwin' : !options.headless;
  const evictIdleMs = options.evictIdleMs ?? 5 * 60_000;
  const maxLiveSessions =
    options.maxLiveSessions === undefined
      ? Number.POSITIVE_INFINITY
      : Math.max(1, options.maxLiveSessions);
  const holding = (state: BrowserState) =>
    Boolean(state.views?.size) ||
    (state.heldAt !== undefined && Date.now() - state.heldAt < holdMs);
  let disposed = false;
  let activeCalls = 0;
  let allocationQueue: Promise<void> = Promise.resolve();
  const restarting = new Set<BrowserState>();
  async function diagnose<T>(phase: BrowserDiagnostic['phase'], operation: () => Promise<T>) {
    const started = performance.now();
    const record = (outcome: BrowserDiagnostic['outcome']) => {
      const event: BrowserDiagnostic = {
        at: new Date().toISOString(),
        phase,
        outcome,
        elapsedMs: Math.round(performance.now() - started),
      };
      try {
        if (options.onDiagnostic) options.onDiagnostic(event);
        else console.warn(JSON.stringify({ event: 'browser_command', ...event }));
      } catch {}
    };
    try {
      const result = await operation();
      if (phase === 'cleanup') record('completed');
      return result;
    } catch (error) {
      record(
        error instanceof DaemonTransportError
          ? error.kind
          : error instanceof DaemonCommandError
            ? 'daemon_rejected'
            : error instanceof BrowserActionError
              ? 'action_rejected'
              : 'failed',
      );
      throw error;
    }
  }
  function allocate<T>(operation: () => Promise<T>): Promise<T> {
    const pending = allocationQueue.then(operation);
    allocationQueue = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending;
  }
  function tracked<Args extends unknown[], Result>(operation: (...args: Args) => Promise<Result>) {
    return async (...args: Args): Promise<Result> => {
      activeCalls += 1;
      try {
        return await operation(...args);
      } finally {
        activeCalls -= 1;
      }
    };
  }
  function assertNotDiscarded(id: string) {
    threadIdentity(id);
    if (discarded.has(id)) throw new Error('This conversation was reset. Its browser is gone.');
  }

  function stateFor(id: string): BrowserState {
    if (disposed) throw new Error('The browser service has stopped.');
    assertNotDiscarded(id);
    let state = browsers.get(id);
    if (!state) {
      state = {
        id,
        queue: Promise.resolve(),
        injecting: false,
        secrets: new Set(),
        refs: new Map(),
        refVersions: new Map(),
        uploads: new Set(),
        seenTabs: new Set(),
        started: false,
        lastUsed: Date.now(),
        busy: 0,
        closed: false,
        closing: false,
        saved: { version: 1, url: '', sensitive: false, active: false },
      };
      browsers.set(id, state);
    }
    return state;
  }

  function serialize<T>(
    state: BrowserState,
    operation: () => Promise<T>,
    { persist = true } = {},
  ): Promise<T> {
    state.busy += 1;
    const execute = async () => {
      if (state.closed || state.closing) {
        state.busy -= 1;
        throw new Error('The browser session has expired. Open the URL again.');
      }
      state.lastUsed = Date.now();
      try {
        const result = await operation();
        if (persist && state.started && !state.closed && !state.closing)
          await saveState(state).catch(() => {});
        return result;
      } finally {
        state.busy -= 1;
        state.lastUsed = Date.now();
      }
    };
    const pending = state.queue.then(execute, execute);
    state.queue = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending;
  }

  async function reserveBrowser(state: BrowserState, signal?: AbortSignal): Promise<void> {
    const waitDeadline = Date.now() + evictIdleMs + 500;
    const stopped = new Promise<never>((_, reject) => {
      if (signal?.aborted) reject(signal.reason);
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    stopped.catch(() => {});
    const reserve = () =>
      allocate(async () => {
        if (state.started || state.saved.navigationFailed) {
          state.started = true;
          return true;
        }
        if (signal?.aborted) return false;
        const occupied = () =>
          [...browsers.values()].filter((entry) => entry.started || entry.saved.navigationFailed);
        const attempted = new Set<string>();
        while (occupied().length >= maxLiveSessions) {
          const candidate = occupied()
            .filter(
              (entry) =>
                entry !== state &&
                !attempted.has(entry.id) &&
                !entry.busy &&
                !entry.closed &&
                !entry.closing &&
                !entry.injecting &&
                !holding(entry) &&
                Date.now() - entry.lastUsed >= evictIdleMs,
            )
            .sort((a, b) => a.lastUsed - b.lastUsed)[0];
          if (!candidate) return false;
          attempted.add(candidate.id);
          try {
            await closeBrowser(candidate.id, false, candidate.lastUsed);
          } catch (error) {
            throw new BrowserActionError(
              'browser_sessions_busy',
              error instanceof Error
                ? redactBrowserText(error.message, candidate.secrets).replace(
                    internalPaths,
                    '[browser data]',
                  )
                : undefined,
            );
          }
        }
        if (disposed || state.closed || state.closing)
          throw new Error('The browser session has expired. Open the URL again.');
        if (signal?.aborted) return false;
        state.started = true;
        return true;
      });
    while (!(await Promise.race([reserve(), stopped]))) {
      if (disposed || state.closed || state.closing)
        throw new Error('The browser session has expired. Open the URL again.');
      if (Date.now() >= waitDeadline) throw new BrowserActionError('browser_sessions_busy');
      await delay(500, undefined, { signal });
    }
  }

  function selector(value: string | undefined): string {
    if (!value?.trim() || value.includes('\0'))
      throw new Error('A valid observed selector or element reference is required.');
    return value;
  }

  const referenceOf = (value: string | undefined) =>
    /^@?(?:ref=)?(e\d+)$/.exec(value?.trim() ?? '')?.[1];

  async function shutDown(state: BrowserState) {
    const socket = state.socket ?? (await daemonSocket(state).catch(() => undefined));
    for (const tab of sessionTabs(state))
      if (tab !== state.targetId) await closeTab(tab).catch(() => {});
    try {
      await command(state, { action: 'tab_close' }, { timeoutMs: 5000 });
      await command(state, { action: 'close' }, { timeoutMs: 5000 });
    } catch {
      await kill(state);
    }
    if (socket) await rm(socket.replace(/\.sock$/, '.target'), { force: true });
    forgetTabs(state);
  }

  function sessionTabs(state: BrowserState) {
    if (state.root && owner.watch?.open()) return owner.watch.tabs(state.root);
    return state.targetId ? [state.targetId] : [];
  }

  function closeTab(tab: string) {
    if (owner.watch?.open()) return owner.watch.closeTab(tab);
    if (!owner.cdpUrl) return Promise.resolve({});
    return ownerCommand(['tab', 'close', tab]).then(() => ({}));
  }

  function forgetTabs(state: BrowserState) {
    delete state.root;
    delete state.targetId;
    state.seenTabs.clear();
  }

  async function followTabs(state: BrowserState, signal?: AbortSignal) {
    if (!state.socket || !state.root || !owner.watch?.open()) return;
    const tabs = owner.watch.tabs(state.root);
    const opened = tabs.filter((tab) => !state.seenTabs.has(tab));
    for (const tab of tabs) state.seenTabs.add(tab);
    const next =
      opened.at(-1) ??
      (state.targetId && tabs.includes(state.targetId) ? state.targetId : tabs.at(-1));
    if (!next || next === state.targetId) return;
    try {
      await requestDaemon(state.socket, { action: 'tab_switch', tabId: next }, signal);
      state.pageSize = undefined;
      if (viewport)
        await requestDaemon(
          state.socket,
          { action: 'viewport', width: viewport.width, height: viewport.height },
          signal,
        ).catch(() => {});
    } catch (error) {
      state.seenTabs.delete(next);
      if (
        signal?.aborted ||
        error instanceof DaemonTransportError ||
        !state.targetId ||
        !owner.watch.tabs(state.root).includes(state.targetId)
      )
        throw error;
      return;
    }
    state.targetId = next;
    for (const wake of state.views ?? []) wake();
  }

  async function owned(pid: number, file: string, marker: string) {
    return (
      Number.isInteger(pid) &&
      pid > 1 &&
      pid !== process.pid &&
      (process.platform !== 'linux' ||
        (await readFile(`/proc/${pid}/${file}`, 'utf8').catch(() => '')).includes(marker))
    );
  }

  function signalProcess(pid: number, value: NodeJS.Signals | 0) {
    try {
      process.kill(pid, value);
      return true;
    } catch {
      return false;
    }
  }

  async function killGroups(pids: number[]) {
    for (const pid of pids) {
      signalProcess(-pid, 'SIGKILL');
      signalProcess(pid, 'SIGKILL');
    }
    for (let waited = 0; waited < 5000 && pids.some((pid) => signalProcess(pid, 0)); waited += 50)
      await delay(50);
  }

  async function kill(state: BrowserState) {
    const socket = state.socket ?? (await daemonSocket(state).catch(() => undefined));
    const pidFile = socket?.replace(/\.sock$/, '.pid');
    const daemon = Number(pidFile ? await readFile(pidFile, 'utf8').catch(() => '') : '');
    await killGroups(
      (await owned(daemon, 'environ', `AGENT_BROWSER_SESSION=${browserSessionId(state.id)}\0`))
        ? [daemon]
        : [],
    );
    await Promise.all([socket, pidFile].map((path) => path && rm(path, { force: true })));
    delete state.socket;
    for (const tab of sessionTabs(state)) await closeTab(tab).catch(() => {});
    forgetTabs(state);
  }

  async function killOwnerDaemon() {
    if (!owner.socketDir) return;
    const base = resolve(owner.socketDir, browserSessionId(ownerSession));
    const socket = `${base}.sock`;
    const pidFile = `${base}.pid`;
    const daemon = Number(await readFile(pidFile, 'utf8').catch(() => ''));
    await killGroups(
      (await owned(daemon, 'environ', `AGENT_BROWSER_SESSION=${browserSessionId(ownerSession)}\0`))
        ? [daemon]
        : [],
    );
    await Promise.all([socket, pidFile].map((path) => rm(path, { force: true })));
  }

  async function restartOwner(state: BrowserState, signal?: AbortSignal) {
    const stopped = new Promise<never>((_, reject) =>
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true }),
    );
    stopped.catch(() => {});
    restarting.add(state);
    try {
      owner.restart ??= (async () => {
        const lock = /^(.+)-(\d+)$/.exec(
          await readlink(resolve(ownerProfile, 'SingletonLock')).catch(() => ''),
        );
        const browser = Number(lock?.[2]);
        if (
          lock?.[1] !== hostname() ||
          !(await owned(browser, 'cmdline', `--user-data-dir=${ownerProfile}\0`)) ||
          !signalProcess(browser, 0)
        )
          return false;
        const others = () => [...browsers.values()].filter((entry) => !restarting.has(entry));
        for (let waited = 0; others().some((entry) => entry.busy); waited += 250) {
          if (waited >= 60_000) return false;
          await delay(250);
        }
        if (others().some((entry) => entry.injecting || holding(entry))) return false;
        if (Date.now() - (owner.restarted ?? 0) < 600_000) return false;
        owner.restarted = Date.now();
        owner.watch?.close();
        delete owner.cdpUrl;
        await killGroups([browser]);
        await killOwnerDaemon();
        return true;
      })().finally(() => delete owner.restart);
      return await Promise.race([owner.restart, stopped]);
    } finally {
      restarting.delete(state);
    }
  }

  async function ownerCommand(args: string[], signal?: AbortSignal) {
    const result = await run(
      executable,
      ['--namespace', namespace, '--session', browserSessionId(ownerSession), '--json', ...args],
      { cwd: runtimeRoot, env: serviceEnvironment(), signal, timeoutMs: 15_000 },
    );
    const response = JSON.parse(result.stdout.trim() || '{}') as {
      success?: boolean;
      data?: Record<string, unknown>;
      error?: unknown;
    };
    if (result.exitCode || response.success === false)
      throw new DaemonCommandError(typeof response.error === 'string' ? response.error : undefined);
    return response.data ?? {};
  }

  async function browserFiles() {
    await mkdir(runtimeRoot, { recursive: true, mode: 0o700 });
    const config = resolve(runtimeRoot, 'browser-config.json');
    await writeFile(config, '{}', { mode: 0o600 });
    const initScript = resolve(runtimeRoot, 'browser-init.js');
    await writeFile(initScript, withoutPasskeys, { mode: 0o600 });
    return { config, initScript };
  }

  function ownerBrowser(saved: StoredScreen, signal?: AbortSignal): Promise<string> {
    owner.launching ??= (async () => {
      if (owner.cdpUrl) {
        if (!owner.watch?.open()) await watchOwner(owner.cdpUrl).catch(() => {});
        return owner.cdpUrl;
      }
      return launchOwner(saved, signal);
    })().finally(() => delete owner.launching);
    return owner.launching;
  }

  async function launchOwner(saved: StoredScreen, signal?: AbortSignal) {
    const { config, initScript } = await browserFiles();
    if (!owner.replaced) {
      owner.replaced = true;
      const service = { cwd: runtimeRoot, env: serviceEnvironment(), timeoutMs: 30_000 };
      await run(executable, ['--namespace', namespace, 'close', '--all'], service).catch(() => {});
      const info = await run(
        executable,
        [
          '--namespace',
          namespace,
          '--session',
          browserSessionId(ownerSession),
          'session',
          'info',
          '--json',
        ],
        service,
      ).catch(() => undefined);
      const socketDir = z
        .object({ data: z.object({ socketDir: z.string() }) })
        .safeParse(JSON.parse(info?.stdout.trim() || '{}')).data?.data.socketDir;
      owner.socketDir = socketDir;
      for (const profile of await readdir(resolve(runtimeRoot, 'profiles')).catch(() => []))
        if (profile !== ownerSession)
          await rm(resolve(runtimeRoot, 'profiles', profile), { recursive: true, force: true });
      if (socketDir)
        for (const file of await readdir(socketDir).catch(() => []))
          if (file.endsWith('.target')) await rm(resolve(socketDir, file), { force: true });
    }
    owner.proxy ??= createBrowserProxy({ privateNetwork });
    const proxyUrl = await owner.proxy.url();
    const lockHost = /^(.+)-\d+$/.exec(
      await readlink(resolve(ownerProfile, 'SingletonLock')).catch(() => ''),
    )?.[1];
    if (lockHost !== undefined && lockHost !== hostname())
      await rm(resolve(ownerProfile, 'SingletonLock'), { force: true });
    const timeZone = browserTimeZone(saved.timeZone);
    const locale = browserLocale(saved.locale);
    const result = await run(
      executable,
      [
        '--config',
        config,
        '--namespace',
        namespace,
        '--session',
        browserSessionId(ownerSession),
        '--profile',
        ownerProfile,
        ...(options.browserExecutable ? ['--executable-path', options.browserExecutable] : []),
        ...(headed ? ['--headed'] : []),
        '--no-webmcp',
        '--init-script',
        initScript,
        '--json',
        '--proxy',
        proxyUrl,
        '--proxy-bypass',
        '<-loopback>',
        '--download-path',
        incomingDownloads,
        '--args',
        '--disable-quic,--force-webrtc-ip-handling-policy=disable_non_proxied_udp,--disable-background-networking,--disable-crash-reporter,--disable-breakpad,--disable-blink-features=AutomationControlled,--disable-features=BackForwardCache,--disable-background-timer-throttling,--disable-renderer-backgrounding,--disable-backgrounding-occluded-windows' +
          (platform === 'linux' ? ',--disable-gpu-rasterization,--enable-unsafe-swiftshader' : '') +
          `,--disk-cache-dir=${cacheRoot},--disk-cache-size=67108864` +
          (locale ? `,--accept-lang=${locale}` : '') +
          (sandbox ? '' : ',--no-sandbox') +
          (headed && platform === 'darwin' ? ',--start-minimized' : ''),
        '--idle-timeout',
        '86400s',
        'open',
        'about:blank',
      ],
      {
        cwd: runtimeRoot,
        env: { ...serviceEnvironment(), ...(timeZone && { TZ: timeZone }) },
        signal,
        timeoutMs: 90_000,
      },
    );
    let response: { success?: boolean; error?: unknown };
    try {
      response = JSON.parse(result.stdout.trim());
    } catch {
      throw new Error(
        'The workspace browser could not respond. Restart its container and try again.',
      );
    }
    if (result.exitCode || response.success === false)
      throw new BrowserActionError(
        'browser_start_failed',
        typeof response.error === 'string'
          ? redactBrowserText(response.error, []).replace(internalPaths, '[browser data]')
          : undefined,
      );
    const { cdpUrl } = await ownerCommand(['get', 'cdp-url'], signal);
    if (typeof cdpUrl !== 'string' || !cdpUrl.startsWith('ws://127.0.0.1:'))
      throw new BrowserActionError('browser_start_failed');
    await watchOwner(cdpUrl).catch(() => {});
    owner.cdpUrl = cdpUrl;
    return cdpUrl;
  }

  async function watchOwner(cdpUrl: string) {
    owner.watch?.close();
    owner.watch = await watchBrowser({
      cdpUrl,
      closed: () => {
        if (owner.cdpUrl === cdpUrl) delete owner.cdpUrl;
      },
      changed: () => {
        for (const state of browsers.values()) for (const wake of state.views ?? []) wake();
      },
      incoming: incomingDownloads,
      initScript: withoutPasskeys,
      sessions: () =>
        [...browsers.values()].flatMap((state) =>
          state.root
            ? [{ root: state.root, directory: resolve(runtimeRoot, 'downloads', state.id) }]
            : [],
        ),
    });
  }

  async function downloadChannel() {
    if (owner.watch?.open()) return;
    if (!owner.cdpUrl) throw new Error('Open the file website first.');
    await watchOwner(owner.cdpUrl);
  }

  async function openWindow(state: BrowserState) {
    if (!owner.socketDir) return;
    const window = await owner.watch?.newWindow().catch(() => undefined);
    if (!window) return;
    try {
      await writeFile(
        resolve(owner.socketDir, `${browserSessionId(state.id)}.target`),
        JSON.stringify({ targetId: window, url: 'about:blank', pinned: true }),
        { mode: 0o600 },
      );
      return window;
    } catch {
      await closeTab(window).catch(() => {});
    }
  }

  async function closeInterruptedBrowser(state: BrowserState) {
    state.closing = true;
    await shutDown(state);
    state.started = false;
    state.closed = true;
    state.saved.fenced = true;
    await saveState(state);
  }

  const readOnlyActions = new Set([
    'url',
    'snapshot',
    'screenshot',
    'tab_list',
    'cdp_url',
    'isenabled',
    'getattribute',
    'boundingbox',
  ]);

  function isReadOnlyAction(request: Record<string, unknown>) {
    const action = String(request.action);
    return readOnlyActions.has(action) || (action === 'dialog' && request.response === 'status');
  }

  async function drainInterruptedCommand<T>(
    state: BrowserState,
    request: Record<string, unknown>,
    operation: () => Promise<T>,
    readOnly = false,
  ): Promise<T> {
    const action = String(request.action);
    try {
      return await operation();
    } catch (error) {
      if (
        action === 'close' ||
        action === 'tab_close' ||
        readOnly ||
        isReadOnlyAction(request) ||
        error instanceof DaemonCommandError ||
        error instanceof BrowserActionError
      )
        throw error;
      await closeInterruptedBrowser(state);
      throw error;
    }
  }

  async function command(
    state: BrowserState,
    request: Record<string, unknown>,
    options: {
      signal?: AbortSignal;
      maxBytes?: number;
      timeoutMs?: number;
      readOnly?: boolean;
    } = {},
  ): Promise<Record<string, unknown>> {
    options.signal?.throwIfAborted();
    const action = String(request.action);
    if (state.socket && !['tab_switch', 'tab_close', 'close'].includes(action))
      await followTabs(state, options.signal);
    if (state.socket) {
      const result = await drainInterruptedCommand(
        state,
        request,
        () =>
          requestDaemon(
            state.socket!,
            request,
            options.signal,
            options.timeoutMs,
            options.maxBytes,
          ),
        options.readOnly,
      );
      if (action === 'close') {
        const started = Date.now();
        while (await stat(state.socket!).catch(() => null)) {
          if (Date.now() - started > 5000) throw new Error('The previous browser did not stop.');
          await delay(50);
        }
      }
      return result;
    }
    if (action !== 'navigate' && action !== 'close')
      throw new Error('Reopen this page before continuing browser actions.');
    const { config, initScript } = await browserFiles();
    const cdpUrl = await ownerBrowser(state.saved, options.signal);
    const timeZone = browserTimeZone(state.saved.timeZone);
    const attach = [
      '--config',
      config,
      '--namespace',
      namespace,
      '--session',
      browserSessionId(state.id),
      '--cdp',
      cdpUrl,
      '--pin-tab',
      '--executable-path',
      attachOnly,
      '--init-script',
      initScript,
      '--json',
      '--idle-timeout',
      '2400s',
    ];
    const environment = {
      cwd: runtimeRoot,
      env: { ...serviceEnvironment(), ...(timeZone && { TZ: timeZone }) },
      signal: options.signal,
    };
    const window = action === 'close' ? undefined : await openWindow(state);
    try {
      const result = await drainInterruptedCommand(
        state,
        request,
        () =>
          run(
            executable,
            [...attach, ...(action === 'close' ? ['close'] : ['open', String(request.url)])],
            {
              ...environment,
              timeoutMs: options.timeoutMs ?? daemonDeadline(request) + 30_000,
              maxBytes: options.maxBytes ?? 16 * 1024 * 1024,
            },
          ),
        options.readOnly,
      );
      let response: { success?: boolean; data?: Record<string, unknown>; error?: unknown };
      try {
        response = JSON.parse(result.stdout.trim());
      } catch {
        throw new Error(
          'The workspace browser could not respond. Restart its container and try again.',
        );
      }
      const reason = typeof response.error === 'string' ? response.error : undefined;
      const failed = Boolean(result.exitCode) || response.success === false;
      const known =
        action === 'navigate' && response.success === false ? navigationError(reason) : undefined;
      if (action === 'navigate') {
        await drainInterruptedCommand(
          state,
          { action: 'connect' },
          () => daemonSocket(state, options.signal),
          options.readOnly,
        ).catch((error: unknown) => {
          if (!failed) throw error;
          throw (
            known ??
            new BrowserActionError(
              'browser_start_failed',
              reason &&
                redactBrowserText(reason, state.secrets).replace(internalPaths, '[browser data]'),
            )
          );
        });
        if (typeof response.data?.targetId === 'string') {
          state.root = state.targetId = response.data.targetId;
          state.seenTabs = new Set([state.root]);
        }
        state.browser = cdpUrl;
        state.pageSize = undefined;
        if (viewport)
          await command(
            state,
            { action: 'viewport', width: viewport.width, height: viewport.height },
            { signal: options.signal, readOnly: options.readOnly },
          );
      }
      if (known) throw known;
      if (failed) throw new DaemonCommandError(reason);
      return response.data ?? {};
    } finally {
      if (window && window !== state.root) await closeTab(window).catch(() => {});
      if (action !== 'close' && state.browser !== cdpUrl && !owner.watch?.open())
        delete owner.cdpUrl;
    }
  }

  async function evaluate(
    state: BrowserState,
    script: string,
    signal?: AbortSignal,
    options: { readOnly?: boolean } = {},
  ): Promise<unknown> {
    return (await command(state, { action: 'evaluate', script }, { signal, ...options })).result;
  }

  async function observationCommand(
    state: BrowserState,
    request: Record<string, unknown>,
    options: Parameters<typeof command>[2],
  ) {
    try {
      return await command(state, request, options);
    } catch (error) {
      if (!(error instanceof DaemonCommandError)) throw error;
      const scope = request.action === 'snapshot' ? request.selector : undefined;
      if (typeof scope === 'string') {
        if (error.detail === `Selector '${scope}' did not match any element`)
          throw new BrowserActionError('browser_snapshot_scope_missing');
        if (error.detail?.startsWith(`Invalid selector '${scope}': SyntaxError:`))
          throw new BrowserActionError('browser_snapshot_scope_invalid');
      }
      throw new BrowserActionError('browser_observation_failed');
    }
  }

  async function openDialog(state: BrowserState, signal?: AbortSignal) {
    const dialog = await observationCommand(
      state,
      { action: 'dialog', response: 'status' },
      { signal },
    );
    if (dialog.hasDialog !== true) return;
    return {
      type: String(dialog.type),
      message: redactBrowserText(String(dialog.message ?? ''), state.secrets),
    };
  }

  async function pendingDialog(state: BrowserState, signal?: AbortSignal) {
    const dialog = await openDialog(state, signal);
    if (dialog)
      return `A ${dialog.type} dialog blocks the page: "${dialog.message}". Use accept_dialog {text?} or dismiss_dialog.`;
  }

  async function dialogObservation(
    state: BrowserState,
    signal?: AbortSignal,
  ): Promise<BrowserObservation | undefined> {
    const dialog = await pendingDialog(state, signal);
    if (!dialog) return;
    let url = state.saved.url;
    try {
      url = redactBrowserUrl(await dialogPageUrl(state, signal), state.secrets);
    } catch (error) {
      if (signal?.aborted) throw error;
    }
    return { text: dialog, url };
  }

  async function currentUrl(state: BrowserState, signal?: AbortSignal): Promise<string> {
    if (await pendingDialog(state, signal)) throw new BrowserActionError('browser_dialog_open');
    const data = await observationCommand(state, { action: 'url' }, { signal });
    const url = String(data.url ?? data.value ?? '');
    const storedUrl = new URL(url);
    if (!['http:', 'https:'].includes(storedUrl.protocol)) return url;
    browserUrl(url);
    storedUrl.search = '';
    storedUrl.hash = '';
    if (redactBrowserText(storedUrl.pathname, state.secrets) !== storedUrl.pathname)
      storedUrl.pathname = '/';
    state.saved.url = storedUrl.href;
    return url;
  }

  async function browserTabs(state: BrowserState, signal?: AbortSignal) {
    const data = await command(state, { action: 'tab_list' }, { signal });
    return browserTabList.parse(data.tabs);
  }

  async function saveState(state: BrowserState) {
    state.saved.sensitive ||= state.secrets.size > 0;
    state.saved.active = state.started && !state.closed;
    await screens.save(state.id, state.saved);
  }

  async function daemonSocket(state: BrowserState, signal?: AbortSignal): Promise<string> {
    if (state.socket) return state.socket;
    const result = await run(
      executable,
      [
        '--namespace',
        namespace,
        '--session',
        browserSessionId(state.id),
        'session',
        'info',
        '--json',
      ],
      {
        env: serviceEnvironment(),
        timeoutMs: 5000,
        signal,
      },
    );
    const response = JSON.parse(result.stdout);
    const info = response.data;
    if (
      result.exitCode ||
      !response.success ||
      !info?.active ||
      info.namespace !== namespace ||
      info.session !== browserSessionId(state.id) ||
      typeof info.socketDir !== 'string'
    )
      throw new Error('The browser session is no longer available.');
    state.socket = resolve(info.socketDir, `${browserSessionId(state.id)}.sock`);
    return state.socket;
  }

  async function observe(
    state: BrowserState,
    signal?: AbortSignal,
    input?: BrowserAction,
  ): Promise<BrowserObservation> {
    if (state.injecting || (await privateDocumentOpen(state, signal)))
      throw new BrowserLockedError();
    let url: string;
    try {
      url = await currentUrl(state, signal);
    } catch (error) {
      const dialog =
        error instanceof BrowserActionError &&
        error.code === 'browser_dialog_open' &&
        (await dialogObservation(state, signal));
      if (dialog) return dialog;
      throw error;
    }
    if (url === 'about:blank')
      return {
        text: 'The page opened a new tab that has not loaded. Take a snapshot again.',
        url,
      };
    const full = input?.action === 'snapshot';
    const scope = full && input.selector ? selector(input.selector) : undefined;
    const offset = full ? (input.offset ?? 0) : 0;
    if (!Number.isInteger(offset) || offset < 0)
      throw new Error('Choose a non-negative page offset.');
    const snapshot = async () => {
      const devtools = state.secrets.size ? await inspector(state) : undefined;
      try {
        await devtools?.mask(true, [], false, true);
        return await observationCommand(
          state,
          {
            action: 'snapshot',
            ...(full ? { urls: true } : {}),
            ...(scope ? { selector: scope } : {}),
          },
          { signal },
        );
      } finally {
        await devtools?.mask(false, [], false).catch(() => {});
        devtools?.close();
      }
    };
    const data = await snapshot();
    if (await privateDocumentOpen(state, signal)) throw new BrowserLockedError();
    const incoming =
      data.refs && typeof data.refs === 'object' ? (data.refs as Record<string, unknown>) : {};
    if (!scope) {
      state.refs.clear();
      for (const ref of state.refVersions.keys())
        if (!(ref in incoming)) state.refVersions.delete(ref);
    }
    for (const ref of Array.isArray(data.removedRefs) ? data.removedRefs : []) {
      state.refs.delete(String(ref));
      state.refVersions.delete(String(ref));
    }
    for (const [ref, control] of Object.entries(incoming))
      if (control && typeof control === 'object') {
        if (!state.refVersions.has(ref)) state.refVersions.set(ref, ++refSequence);
        state.refs.set(ref, {
          role: String((control as { role?: unknown }).role ?? ''),
          name: redactBrowserText(
            String((control as { name?: unknown }).name ?? ''),
            state.secrets,
          ).slice(0, 300),
        });
      }
    const page = redactBrowserText(String(data.snapshot ?? ''), state.secrets);
    const end = Math.min(page.length, offset + (full ? snapshotChars : actionChars));
    const more = full
      ? end < page.length
        ? `; snapshot with offset ${end} continues`
        : ''
      : `, links without addresses; snapshot ${end < page.length ? 'reads more of the page with them' : 'adds them'}`;
    return {
      text: `Page (${offset}-${end} of ${page.length} characters${more}):\n${page.slice(offset, end)}`,
      url: redactBrowserUrl(url, state.secrets),
    };
  }

  async function movePointer(
    state: BrowserState,
    gesture: NonNullable<ReturnType<typeof visualGesture>>,
    signal?: AbortSignal,
  ) {
    const [width, height] = z
      .tuple([z.number().positive(), z.number().positive()])
      .parse(await evaluate(state, '[innerWidth, innerHeight]', signal, { readOnly: true }));
    const move = (point: { x: number; y: number }) =>
      command(
        state,
        {
          action: 'mousemove',
          x: Math.min(Math.ceil(width) - 1, Math.round(point.x * width)),
          y: Math.min(Math.ceil(height) - 1, Math.round(point.y * height)),
        },
        { signal },
      );
    await move(gesture.points[0]);
    try {
      await command(state, { action: 'mousedown', button: 'left' }, { signal });
      if (gesture.points.length === 1 && gesture.durationMs)
        await delay(gesture.durationMs, undefined, { signal });
      for (const point of gesture.points.slice(1)) {
        if (gesture.durationMs)
          await delay(gesture.durationMs / (gesture.points.length - 1), undefined, { signal });
        await move(point);
      }
    } finally {
      if (state.started && !state.closed && !state.closing) {
        try {
          await command(state, { action: 'mouseup', button: 'left' }, { timeoutMs: 5000 });
        } catch (error) {
          if (!state.closing) await closeInterruptedBrowser(state);
          throw error;
        }
      }
    }
  }

  async function alive(state: BrowserState) {
    if (!state.socket || state.browser !== owner.cdpUrl) return false;
    if (
      state.root &&
      owner.watch?.open() &&
      !(await owner.watch.openTabs(state.root).catch(() => [])).length
    )
      return false;
    return requestDaemon(
      state.socket,
      { action: 'dialog', response: 'status' },
      undefined,
      5000,
    ).then(
      () => true,
      (error: unknown) => !(error instanceof DaemonTransportError),
    );
  }

  async function reopen(id: string, signal?: AbortSignal) {
    const state = browsers.get(threadIdentity(id));
    if (state?.started && !state.closing && (await alive(state))) return;
    if (state?.started && !state.closing) await closeBrowser(id, true);
    const last = await screens.load(id);
    if (last?.url && /^https?:/.test(last.url) && !last.navigationFailed && !last.fenced)
      await browserAction(
        id,
        { action: 'open', url: last.url, timeZone: last.timeZone, locale: last.locale },
        signal,
        { reopen: true },
      );
  }

  async function liveBrowser(id: string, signal?: AbortSignal) {
    await reopen(id, signal);
    return browsers.get(threadIdentity(id));
  }

  async function browserAction(
    id: string,
    input: BrowserAction,
    signal?: AbortSignal,
    mode?: { reopen?: boolean },
  ): Promise<BrowserObservation> {
    if (disposed) throw new Error('The browser service has stopped.');
    const gesture = visualGesture(input);
    if (input.waitMs !== undefined && (!Number.isInteger(input.waitMs) || input.waitMs < 0))
      throw new Error('Choose a non-negative wait.');
    const existing = input.action === 'open' ? browsers.get(id) : undefined;
    const dead = existing?.started && !existing.closing && !(await alive(existing));
    if (
      existing &&
      (dead ||
        existing.closed ||
        existing.closing ||
        existing.saved.navigationFailed ||
        existing.privateDocument)
    )
      await closeBrowser(id, dead);
    if (input.action !== 'open') await reopen(id, signal);
    const state = stateFor(id);
    if (input.action !== 'open' && !state.started) {
      const saved = await screens.load(id);
      if (saved?.navigationFailed) state.saved = saved;
    }
    if (state.injecting) throw new BrowserLockedError();
    return serialize(state, async () => {
      if (state.injecting) throw new BrowserLockedError();
      signal?.throwIfAborted();
      if (input.action === 'open') {
        const url = browserUrl(input.url ?? '');
        if (state.closing || disposed) throw new BrowserLockedError();
        signal?.throwIfAborted();
        const resumeUrl = new URL(url);
        resumeUrl.search = '';
        resumeUrl.hash = '';
        if (redactBrowserText(resumeUrl.pathname, state.secrets) !== resumeUrl.pathname)
          resumeUrl.pathname = '/';
        state.saved.resumeUrl = resumeUrl.href;
        state.saved.fenced = false;
        await reserveBrowser(state, signal);
        if (!state.socket) {
          state.saved.timeZone = browserTimeZone(input.timeZone);
          state.saved.locale = browserLocale(input.locale);
        }
        try {
          if (!state.socket)
            await command(
              state,
              { action: 'navigate', url: 'about:blank' },
              { signal, readOnly: mode?.reopen },
            ).catch(async (error: unknown) => {
              if (!signal?.aborted && (await restartOwner(state, signal)))
                throw new BrowserActionError(
                  'browser_restarted',
                  error instanceof BrowserActionError ? error.detail : undefined,
                );
              throw error;
            });
          await command(
            state,
            { action: 'navigate', url: url.href, waitUntil: 'domcontentloaded' },
            { signal, readOnly: mode?.reopen },
          );
          state.saved.navigationFailed = false;
        } catch (error) {
          if (
            (error instanceof DaemonCommandError ||
              (error instanceof BrowserActionError &&
                error.code === 'browser_navigation_failed')) &&
            !signal?.aborted
          ) {
            try {
              if ((await currentUrl(state, signal)) === url.href) {
                const observation = await observe(state, signal);
                if (
                  observation.url === redactBrowserUrl(url.href, state.secrets) &&
                  observation.text.slice(observation.text.indexOf('\n') + 1).trim()
                ) {
                  state.saved.navigationFailed = false;
                  return {
                    ...observation,
                    text: `Opening ${redactBrowserUrl(url.href, state.secrets)} did not finish loading. This is the page the browser shows now.\n${observation.text}`,
                  };
                }
              }
            } catch {}
          }
          if (mode?.reopen) {
            state.started = false;
            state.closed = true;
            await shutDown(state).catch(() => {});
            if (browsers.get(id) === state) browsers.delete(id);
          }
          if (
            !mode?.reopen &&
            !signal?.aborted &&
            !state.closing &&
            error instanceof BrowserActionError &&
            error.code === 'browser_navigation_failed'
          ) {
            state.started = false;
            state.saved.navigationFailed = true;
            state.saved.url = resumeUrl.href;
            await saveState(state);
          }
          throw error;
        }
      } else {
        if (state.saved.navigationFailed) {
          if (input.action !== 'snapshot')
            throw new BrowserActionError('browser_navigation_failed');
          return {
            text: new BrowserActionError('browser_navigation_failed').message,
            url: state.saved.url,
          };
        }
        if (!state.started) throw new BrowserActionError('browser_not_open');
        if (input.action !== 'reload' && (await privateDocumentOpen(state, signal)))
          throw new BrowserActionError('browser_card_paused');
        await onTarget(state, input, signal);
        if (input.action === 'tab_list') {
          const own = sessionTabs(state);
          const tabs = (await browserTabs(state, signal)).filter((tab) =>
            own.includes(tab.targetId),
          );
          return {
            text: tabs
              .map(
                (tab) =>
                  `${tab.active ? 'Active' : 'Open'} ${tab.tabId}: ${redactBrowserUrl(tab.url, state.secrets)}`,
              )
              .join('\n'),
            url: redactBrowserUrl(await currentUrl(state, signal), state.secrets),
          };
        }
        if (input.action === 'tab_switch') {
          const own = sessionTabs(state);
          const tab = (await browserTabs(state, signal)).find(
            (entry) =>
              own.includes(entry.targetId) &&
              (entry.tabId === input.tabId || entry.targetId === input.tabId),
          );
          if (!tab) throw new Error('Choose a tab from tab_list.');
          await command(state, { action: 'tab_switch', tabId: tab.targetId }, { signal });
          state.targetId = tab.targetId;
          state.pageSize = undefined;
          if (viewport)
            await requestDaemon(
              await daemonSocket(state, signal),
              { action: 'viewport', width: viewport.width, height: viewport.height },
              signal,
            ).catch(() => {});
        }
        if (input.action === 'click') {
          if (gesture) await movePointer(state, gesture, signal);
          else
            await command(
              state,
              { action: 'click', selector: selector(input.selector) },
              { signal },
            );
        }
        if (input.action === 'fill' || input.action === 'type') {
          const target = selector(input.selector);
          const text = input.text ?? '';
          await command(
            state,
            input.action === 'fill'
              ? { action: 'fill', selector: target, value: text }
              : { action: 'type', selector: target, text },
            { signal },
          );
          if (
            input.action === 'fill' &&
            /^\d{4}-\d{2}(?:-\d{2})?(?:T\d{2}:\d{2}(?::\d{2})?)?$|^\d{4}-W\d{2}$|^\d{2}:\d{2}(?::\d{2})?$/.test(
              text,
            )
          ) {
            const devtools = await inspector(state, signal).catch(() => undefined);
            try {
              await devtools?.fillTemporal(text);
            } catch {
            } finally {
              devtools?.close();
            }
          }
        }
        if (input.action === 'scroll')
          await command(
            state,
            {
              action: 'scroll',
              direction: input.direction ?? 'down',
              amount: input.amount ?? 600,
              ...(input.selector ? { selector: selector(input.selector) } : {}),
            },
            { signal },
          );
        if (input.action === 'press') {
          if (!input.key) throw new Error('Choose a key to press.');
          await command(state, { action: 'press', key: input.key }, { signal });
        }
        if (input.action === 'accept_dialog' || input.action === 'dismiss_dialog') {
          const text = input.action === 'accept_dialog' ? input.text : undefined;
          await command(
            state,
            {
              action: 'dialog',
              response: input.action === 'accept_dialog' ? 'accept' : 'dismiss',
              ...(text ? { promptText: text } : {}),
            },
            { signal },
          );
        }
        if (input.action === 'wait') {
          const conditions = [input.text, input.url, input.load].filter(Boolean).length;
          if (
            conditions > 1 ||
            (conditions === 0 &&
              (typeof input.waitMs !== 'number' ||
                !Number.isFinite(input.waitMs) ||
                input.waitMs <= 0)) ||
            (input.load && !['load', 'domcontentloaded', 'networkidle'].includes(input.load))
          )
            throw new BrowserActionError('browser_wait_condition_required');
          if (conditions === 0) {
            await delay(Math.min(input.waitMs!, 10_000), undefined, { signal });
          } else {
            try {
              await command(
                state,
                {
                  ...(input.text
                    ? { action: 'wait', text: input.text }
                    : input.url
                      ? { action: 'waitforurl', url: input.url }
                      : { action: 'waitforloadstate', state: input.load }),
                  ...(input.waitMs === undefined ? {} : { timeout: input.waitMs }),
                },
                { signal },
              );
            } catch (error) {
              if (!(error instanceof DaemonCommandError)) throw error;
              const observation = await observe(state, signal);
              return {
                ...observation,
                text: `The wait condition was not met.\n${observation.text}`,
                unmet: true as const,
              };
            }
          }
        }
        if (input.action === 'select') {
          const value = input.text ?? '';
          if (!value) throw new Error('Choose a visible option.');
          await command(
            state,
            { action: 'select', selector: selector(input.selector), value },
            { signal },
          );
        }
        if (['check', 'uncheck', 'hover'].includes(input.action))
          await command(
            state,
            { action: input.action, selector: selector(input.selector) },
            { signal },
          );
        if (input.action === 'drag') {
          if (gesture) await movePointer(state, gesture, signal);
          else
            await command(
              state,
              {
                action: 'drag',
                source: selector(input.selector),
                target: selector(input.targetSelector),
              },
              { signal },
            );
        }
        if (['back', 'forward', 'reload'].includes(input.action)) {
          const devtools = await inspector(state, signal).catch(() => undefined);
          try {
            const before = await devtools?.document().catch(() => undefined);
            const entry =
              input.action === 'reload'
                ? await devtools?.navigation().catch(() => undefined)
                : undefined;
            const native =
              input.action !== 'reload' || (!!entry?.type && entry.type !== 'form_submit');
            const target = native
              ? undefined
              : browserUrl(entry?.url ?? (await currentUrl(state, signal))).href;
            const failure = await command(
              state,
              target ? { action: 'navigate', url: target } : { action: input.action },
              { signal },
            ).then(
              () => undefined,
              (error: unknown) => error,
            );
            let after = await devtools?.document().catch(() => undefined);
            if (!after && failure instanceof DaemonCommandError) {
              const fresh = await inspector(state, signal).catch(() => undefined);
              try {
                after = await fresh?.document().catch(() => undefined);
              } finally {
                fresh?.close();
              }
            }
            const moved = Boolean(before && after && before !== after);
            if (failure && !(failure instanceof DaemonCommandError && moved)) throw failure;
            if (moved && (state.saved.scripted || state.sealedDocument)) {
              delete state.saved.scripted;
              delete state.sealedDocument;
              await saveState(state);
            }
          } finally {
            devtools?.close();
          }
        }
        if (input.action === 'evaluate') {
          const script = input.script ?? '';
          if (!script.trim()) throw new Error('Provide a script.');
          const url = await currentUrl(state, signal);
          const devtools = await inspector(state);
          let read;
          try {
            if (state.sealedDocument) {
              const current = await devtools.document().catch(() => undefined);
              if (!current || current === state.sealedDocument)
                throw new BrowserActionError('browser_script_paused');
              delete state.sealedDocument;
            }
            if (state.secrets.size && (await devtools.holding()))
              throw new BrowserActionError('browser_script_paused');
            read = await devtools.readOnly(script);
            if (!read) {
              if (input.readOnly) throw new BrowserActionError('browser_script_writes');
              await devtools.scripted(true);
              await saveState(state);
            }
          } finally {
            devtools.close();
          }
          const value = read ? read.value : await evaluate(state, script, signal);
          if (!read) {
            await markScripted(state);
            await observe(state, signal).catch(() => state.refs.clear());
          }
          const result = redactBrowserText(JSON.stringify(value ?? null) ?? 'null', state.secrets);
          return {
            text: `Script result (JSON):\n${result}`,
            url: redactBrowserUrl(url, state.secrets),
          };
        }
      }
      if (input.waitMs && input.action !== 'wait') await delay(input.waitMs, undefined, { signal });
      if (input.observe === false) {
        if (state.injecting || (await privateDocumentOpen(state, signal)))
          throw new BrowserLockedError();
        try {
          const url = await currentUrl(state, signal);
          return { text: '', url: redactBrowserUrl(url, state.secrets) };
        } catch (error) {
          const dialog =
            error instanceof BrowserActionError &&
            error.code === 'browser_dialog_open' &&
            (await dialogObservation(state, signal));
          if (dialog) return dialog;
          throw error;
        }
      }
      return observe(state, signal, input);
    }).catch((error: unknown) => {
      if (error instanceof DaemonCommandError)
        throw new BrowserActionError(
          'browser_action_failed',
          error.detail ? redactBrowserText(error.detail, state.secrets) : undefined,
        );
      throw error;
    });
  }

  async function upload(id: string, input: BrowserUploadInput, signal?: AbortSignal) {
    if (
      !input.bytes.length ||
      input.bytes.length > fileBytes ||
      !/^[^/\\\u0000-\u001f\u007f]{1,200}$/.test(input.name)
    )
      throw new Error(`Choose a file of at most ${fileBytes / 1024 / 1024} MB.`);
    const state = await liveBrowser(id, signal);
    if (!state?.started) throw new Error('Open the upload website first.');
    if (state.injecting) throw new BrowserLockedError();
    return serialize(state, async () => {
      if (state.injecting) throw new BrowserLockedError();
      signal?.throwIfAborted();
      if (await privateDocumentOpen(state, signal))
        throw new BrowserActionError('browser_card_paused');
      await onTarget(state, input, signal);
      const directory = resolve(uploadRoot, randomUUID());
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const file = resolve(directory, input.name);
      try {
        await writeFile(file, input.bytes, { mode: 0o600 });
        await command(
          state,
          { action: 'upload', selector: selector(input.selector), file },
          { signal },
        );
        state.uploads.add(directory);
        return observe(state, signal);
      } catch (error) {
        if (!state.uploads.has(directory)) await rm(directory, { recursive: true, force: true });
        throw error;
      }
    });
  }

  async function download(id: string, input: BrowserDownloadInput, signal?: AbortSignal) {
    if (input.selector && input.url) throw new Error('Choose a download link or URL.');
    if (input.name !== undefined) downloadName(input.name);
    const state = await liveBrowser(id, signal);
    if (!state?.started) throw new Error('Open the file website first.');
    if (state.injecting) throw new BrowserLockedError();
    return serialize(state, async () => {
      if (state.injecting) throw new BrowserLockedError();
      signal?.throwIfAborted();
      if (await privateDocumentOpen(state, signal)) throw new BrowserLockedError();
      const current = await currentUrl(state, signal);
      const directory = resolve(runtimeRoot, 'downloads', state.id);
      let url = input.url;
      let target: string | undefined;
      if (input.selector) {
        const href = await command(
          state,
          { action: 'getattribute', selector: selector(input.selector), attribute: 'href' },
          { signal },
        );
        if (typeof href.value === 'string' && href.value.trim()) {
          const destination = new URL(href.value, current);
          const source = new URL(current);
          destination.hash = '';
          source.hash = '';
          if (
            !href.value.trim().startsWith('#') &&
            destination.protocol !== 'javascript:' &&
            destination.href !== source.href
          )
            url = new URL(href.value, current).href;
        }
        if (!url) {
          if (input.expectOrigin === undefined)
            throw new BrowserActionError('browser_download_control');
          await onTarget(state, input, signal);
          target = selector(input.selector);
        }
      }
      if (!url && !target) {
        const type = await evaluate(state, 'document.contentType', signal, { readOnly: true });
        if (type === 'application/pdf') url = current;
        else {
          await downloadChannel();
          const file =
            (await completedDownloads(directory))[0] ??
            (await nextDownload(directory, new Set(), signal));
          const result = await readDownload(directory, file, input.name);
          await rm(resolve(directory, file), { force: true });
          signal?.throwIfAborted();
          return result;
        }
      }
      const crossOrigin = url && new URL(url).origin !== new URL(current).origin;
      if (url) {
        if (!url.startsWith(`blob:${new URL(current).origin}/`)) browserUrl(url);
      }
      if (url && !crossOrigin) {
        const key = `nod-download-${randomUUID()}`;
        try {
          const fetched = z
            .object({ size: z.number().int().min(0).max(fileBytes), mimeType: z.string() })
            .nullable()
            .parse(await evaluate(state, fetchDownloadScript(url, key), signal));
          if (!fetched) throw new Error('The browser file is unavailable.');
          const chunks: Buffer[] = [];
          for (let offset = 0; offset < fetched.size; offset += fetchChunkBytes)
            chunks.push(
              decodeDownloadChunk(await evaluate(state, fetchChunkScript(key, offset), signal)),
            );
          const bytes = Buffer.concat(chunks);
          if (bytes.length !== fetched.size) throw new Error('The browser file is unavailable.');
          signal?.throwIfAborted();
          return downloadFile(bytes, input.name, fetched.mimeType);
        } finally {
          if (!state.closed && !state.closing)
            await evaluate(state, `delete window[${JSON.stringify(key)}]`).catch(() => {});
        }
      }
      await downloadChannel();
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const capture = await createDownloadCapture(directory);
      const anchor = target ? undefined : `nod-download-${randomUUID()}`;
      try {
        if (anchor)
          await evaluate(
            state,
            `(() => {
            const anchor = document.createElement('a');
            anchor.id = ${JSON.stringify(anchor)};
            anchor.href = ${JSON.stringify(url)};
            anchor.textContent = 'Download file';
            anchor.style.cssText = 'position:fixed;top:0;left:0;z-index:2147483647;background:white;color:black;padding:8px';
            document.documentElement.append(anchor);
          })()`,
            signal,
          );
        await command(state, { action: 'click', selector: target ?? `#${anchor}` }, { signal });
        const result = await readDownload(directory, await capture.next(signal), input.name);
        signal?.throwIfAborted();
        return result;
      } finally {
        try {
          if (anchor && !state.closed && !state.closing)
            await evaluate(state, `document.getElementById(${JSON.stringify(anchor)})?.remove()`);
        } finally {
          await capture.cleanup();
        }
      }
    });
  }

  async function privateEntry<T>(
    state: BrowserState,
    submitSelector: string | undefined,
    operation: (devtools: Awaited<ReturnType<typeof openDevtools>>, document: string) => Promise<T>,
    submitOrigins: string[] | undefined,
    signal?: AbortSignal,
    beforeSubmit?: (devtools: Awaited<ReturnType<typeof openDevtools>>) => Promise<void>,
  ): Promise<T> {
    if (state.injecting) throw new BrowserLockedError();
    const assertOpen = () => {
      signal?.throwIfAborted();
      if (state.closed || state.closing)
        throw new Error('The browser session has expired. Open the URL again.');
    };
    state.injecting = true;
    try {
      return await serialize(state, async () => {
        const devtools = await inspector(state, signal);
        try {
          const document = await checkout(state, devtools);
          state.privateDocument = document;
          state.saved.sensitive = true;
          await saveState(state);
          assertOpen();
          const result = await operation(devtools, document);
          if (submitSelector && (await devtools.document()) !== document)
            throw new BrowserActionError('browser_card_changed');
          if ((await devtools.document()) === document) {
            if (submitSelector) {
              const control = selector(submitSelector);
              assertOpen();
              await devtools.blur();
              const readyBy = performance.now() + (options.submitReadyMs ?? 30_000);
              for (;;) {
                assertOpen();
                if ((await devtools.document()) !== document)
                  throw new BrowserActionError('browser_card_changed');
                const { enabled } = z.object({ enabled: z.boolean() }).parse(
                  await command(
                    state,
                    { action: 'isenabled', selector: control },
                    { signal },
                  ).catch(async (error) => {
                    signal?.throwIfAborted();
                    if (!(error instanceof DaemonCommandError)) throw error;
                    const changed = await devtools.document().then(
                      (current) => current !== document,
                      () => false,
                    );
                    signal?.throwIfAborted();
                    if (changed) throw new BrowserActionError('browser_card_changed');
                    throw error;
                  }),
                );
                if (enabled) break;
                if (performance.now() >= readyBy)
                  throw new BrowserActionError('browser_card_disabled');
                await delay(100, undefined, { signal });
              }
              if (submitOrigins) {
                const field = await focusField(state, devtools, control);
                const origin = new URL(await currentUrl(state)).origin;
                if (
                  (field.origin !== origin && !submitOrigins.includes(field.origin)) ||
                  (await devtools.document()) !== document
                )
                  throw new Error('The submit control is not on this page.');
              }
              assertOpen();
              await command(
                state,
                {
                  action: 'scrollintoview',
                  selector: control,
                },
                { signal },
              );
              await beforeSubmit?.(devtools);
              assertOpen();
              await command(state, { action: 'click', selector: control }, { signal });
            }
          }
          state.privateDocument = undefined;
          if (state.secrets.size) state.sealedDocument = document;
          return result;
        } finally {
          devtools.close();
        }
      });
    } finally {
      state.injecting = false;
    }
  }

  async function injectCredentials(
    input: CredentialInput,
    signal?: AbortSignal,
  ): Promise<CredentialSubmission> {
    signal?.throwIfAborted();
    const state = browsers.get(threadIdentity(input.threadId));
    if (!state?.started) throw new Error('The browser session has expired. Reopen the login page.');
    if (browserUrl(input.origin).origin !== input.origin)
      throw new Error('An exact login origin is required.');
    const fields = credentialFields(input);
    return privateEntry(
      state,
      input.submitSelector,
      async (devtools, document) => {
        if (new URL(await currentUrl(state)).origin !== input.origin)
          throw new Error('The page is not on the website for this login.');
        for (const step of fields) {
          signal?.throwIfAborted();
          const secret = input.kind === 'otp' ? input.code! : step.value;
          const identifier = input.kind === 'identifier' || step.value === input.username;
          if (!identifier) state.secrets.add(secret);
          const field = await focusField(state, devtools, step.selector);
          if (field.origin !== input.origin)
            throw new Error('The login field is on a different origin.');
          signal?.throwIfAborted();
          if (step.code) {
            if (!(await devtools.code(field, step.selector, step.value)))
              throw new Error('The code fields changed during private entry.');
            continue;
          }
          if (!(await devtools.arm(field)))
            throw new Error('The login field is no longer available.');
          if (
            (await devtools.document()) !== document ||
            !(await devtools.insert(field, step.value))
          )
            throw new Error(
              'The login field changed during entry. Check the result before another attempt.',
            );
        }
        await saveState(state);
        return { status: 'submitted' as const };
      },
      undefined,
      signal,
    );
  }

  async function privateDocumentOpen(state: BrowserState, signal?: AbortSignal) {
    if (!state.privateDocument) return false;
    signal?.throwIfAborted();
    const devtools = await inspector(state).catch(() => undefined);
    if (!devtools) return true;
    try {
      const alive = await devtools.alive(state.privateDocument);
      if (!alive) state.privateDocument = undefined;
      return alive;
    } catch {
      return true;
    } finally {
      devtools.close();
    }
  }

  async function openDocument(state: BrowserState) {
    const devtools = await inspector(state).catch(() => undefined);
    try {
      return await devtools?.document().catch(() => undefined);
    } finally {
      devtools?.close();
    }
  }

  async function markScripted(state: BrowserState) {
    const devtools = await inspector(state).catch(() => undefined);
    try {
      if (!devtools || !(await devtools.scripted(true).catch(() => false))) {
        state.saved.scripted = true;
        await saveState(state);
      }
    } finally {
      devtools?.close();
    }
  }

  async function inspector(state: BrowserState, signal?: AbortSignal) {
    const { cdpUrl } = z
      .object({ cdpUrl: z.string() })
      .passthrough()
      .parse(await command(state, { action: 'cdp_url' }, { signal }));
    const tabs = z
      .array(z.object({ active: z.boolean(), targetId: z.string() }).passthrough())
      .parse((await command(state, { action: 'tab_list' }, { signal })).tabs);
    const tab = tabs.find((item) => item.active);
    if (!tab) throw new Error('The checkout tab is no longer open.');
    return openDevtools(cdpUrl, tab.targetId, signal);
  }

  async function focusField(
    state: BrowserState,
    devtools: Awaited<ReturnType<typeof openDevtools>>,
    selector: string,
  ) {
    await devtools.blur();
    await command(state, { action: 'focus', selector }).catch(() => {
      throw new BrowserActionError('browser_card_field');
    });
    const field = await devtools.focused();
    if (!field) throw new BrowserActionError('browser_card_field');
    return field;
  }

  async function checkout(state: BrowserState, devtools: Awaited<ReturnType<typeof openDevtools>>) {
    const document = await devtools.document();
    if (state.saved.scripted || (await devtools.scripted()))
      throw new BrowserActionError('browser_card_reload');
    return document;
  }

  const currency = String.raw`(?:\p{Sc}|\b(?:${Intl.supportedValuesOf('currency').join('|')})\b)`;
  const digits = String.raw`\d(?:[\d.,'\s\u00a0\u202f]*\d)?`;
  const moneyAmounts = new RegExp(
    String.raw`[-−]?${currency}[\s\u00a0\u202f]?${digits}|[-−]?${digits}[\s\u00a0\u202f]?${currency}`,
    'gu',
  );

  async function pageAmounts(devtools: Awaited<ReturnType<typeof openDevtools>>) {
    const read = await devtools.readOnly('document.body ? document.body.innerText : ""');
    if (typeof read?.value !== 'string') throw new BrowserActionError('browser_card_unread');
    const amounts = new Map<string, number>();
    for (const [token] of read.value.matchAll(moneyAmounts)) {
      const amount = token.replace(/[\s\u00a0\u202f]/g, '');
      amounts.set(amount, (amounts.get(amount) ?? 0) + 1);
    }
    return amounts;
  }

  async function cardDestinations(
    id: string,
    fields: CardFields,
  ): Promise<{ document: string; destinations: Partial<Record<keyof CardFields, string>> }> {
    const state = browsers.get(threadIdentity(id));
    if (!state?.started) throw new Error('The checkout page is no longer open.');
    if (state.injecting) throw new BrowserLockedError();
    return serialize(state, async () => {
      if (state.injecting || (await privateDocumentOpen(state))) throw new BrowserLockedError();
      const devtools = await inspector(state);
      try {
        const document = await checkout(state, devtools);
        const beforeFrames = await devtools.frameOrigins();
        const checkFrameRedirect = async () => {
          const afterFrames = await devtools.frameOrigins();
          const moved: Array<[string, string]> = [];
          for (const [frameId, beforeOrigin] of beforeFrames) {
            const afterOrigin = afterFrames.get(frameId);
            if (afterOrigin !== undefined && afterOrigin !== beforeOrigin)
              moved.push([beforeOrigin, afterOrigin]);
          }
          if (moved.length) {
            const from = [...new Set(moved.map(([origin]) => origin))].sort();
            const to = [...new Set(moved.map(([, origin]) => origin))].sort();
            throw new BrowserActionError(
              'browser_card_frame_moved',
              `Moved from ${from.join(', ')} to ${to.join(', ')}.`,
            );
          }
        };
        const destinations: Partial<Record<keyof CardFields, string>> = {};
        for (const [name, field] of Object.entries(fields) as Array<
          [keyof CardFields, CardExpiryField]
        >)
          if (field) {
            try {
              destinations[name] = (
                await focusField(
                  state,
                  devtools,
                  typeof field === 'string' ? field : field.selector,
                )
              ).origin;
            } catch (error) {
              if (error instanceof BrowserActionError && error.code === 'browser_card_field')
                await checkFrameRedirect();
              throw error;
            }
            await checkFrameRedirect();
          }
        await devtools.blur();
        const amounts = await pageAmounts(devtools);
        if ((await devtools.document()) !== document)
          throw new BrowserActionError('browser_card_changed');
        state.checkoutAmounts = { document, amounts };
        return { document, destinations };
      } finally {
        devtools.close();
      }
    });
  }

  async function checkoutImage(id: string): Promise<Uint8Array> {
    const state = browsers.get(threadIdentity(id));
    if (!state?.started) throw new Error('The checkout page is no longer open.');
    if (state.injecting) throw new BrowserLockedError();
    return serialize(state, async () => {
      if (await privateDocumentOpen(state)) throw new BrowserActionError('browser_card_paused');
      await mkdir(runtimeRoot, { recursive: true, mode: 0o700 });
      const path = resolve(runtimeRoot, `checkout-${state.id}.jpg`);
      const devtools = await inspector(state);
      try {
        await devtools.mask(true);
        await observationCommand(
          state,
          {
            action: 'screenshot',
            path,
            fullPage: true,
            annotate: false,
            format: 'jpeg',
            quality: 70,
          },
          {},
        );
        const bytes = await readFile(path);
        if (!bytes.byteLength || bytes.byteLength > 12 * 1024 * 1024)
          throw new Error('The checkout page could not be captured.');
        return new Uint8Array(bytes);
      } finally {
        await devtools.mask(false).catch(() => {});
        devtools.close();
        await rm(path, { force: true });
      }
    });
  }

  async function fillCard(input: CardEntry, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const state = browsers.get(threadIdentity(input.threadId));
    if (!state?.started) throw new Error('The checkout page is no longer open.');
    if (state.injecting) throw new BrowserLockedError();
    const { card, fields } = input;
    if (fields.securityCode && !card.securityCode)
      throw new Error('The security code is needed for this card.');
    const month = String(card.expiryMonth).padStart(2, '0');
    const year = String(card.expiryYear);
    const monthName = (length: 'long' | 'short', locale = 'en') =>
      new Intl.DateTimeFormat(locale, { month: length, timeZone: 'UTC' }).format(
        new Date(Date.UTC(card.expiryYear, card.expiryMonth - 1, 1)),
      );
    const expiry = (field: CardExpiryField | undefined, defaults: string[]) => {
      if (!field || typeof field === 'string') return defaults;
      return [
        field.format.replace(/MMMM|MMM|MM|M|YYYY|YY/g, (token) => {
          if (token === 'M') return String(card.expiryMonth);
          if (token === 'MM') return month;
          if (token === 'YYYY') return year;
          if (token === 'YY') return year.slice(-2);
          return monthName(token === 'MMM' ? 'short' : 'long', field.locale);
        }),
      ];
    };
    const plan: Array<{ field: keyof CardFields; values: string[] }> = [
      { field: 'number', values: [card.cardNumber] },
      { field: 'expiry', values: expiry(fields.expiry, [`${month}/${year.slice(-2)}`]) },
      {
        field: 'expiryMonth',
        values: expiry(fields.expiryMonth, [
          month,
          String(card.expiryMonth),
          monthName('long'),
          monthName('short'),
        ]),
      },
      { field: 'expiryYear', values: expiry(fields.expiryYear, [year, year.slice(-2)]) },
      { field: 'securityCode', values: card.securityCode ? [card.securityCode] : [] },
      { field: 'name', values: [card.cardholder] },
    ];
    const steps = plan.filter((step) => fields[step.field] && step.values.length);
    for (const step of steps)
      if (!input.destinations[step.field])
        throw new Error('The approved card destinations are missing.');
    const sameAmounts = async (devtools: Awaited<ReturnType<typeof openDevtools>>) => {
      const approved = state.checkoutAmounts;
      if (approved?.document !== input.document) throw new BrowserActionError('browser_card_total');
      for (const [amount, count] of await pageAmounts(devtools))
        if (count > (approved.amounts.get(amount) ?? 0))
          throw new BrowserActionError('browser_card_total');
    };
    await privateEntry(
      state,
      input.submitSelector,
      async (devtools, document) => {
        if (document !== input.document) throw new BrowserActionError('browser_card_changed');
        for (const step of steps) {
          signal?.throwIfAborted();
          const privateValue = step.field === 'number' || step.field === 'securityCode';
          if (privateValue) for (const value of step.values) state.secrets.add(value);
          const selection = fields[step.field]!;
          const field = await focusField(
            state,
            devtools,
            typeof selection === 'string' ? selection : selection.selector,
          );
          if (field.origin !== input.destinations[step.field])
            throw new BrowserActionError('browser_card_site');
          signal?.throwIfAborted();
          const tag = await devtools.arm(field, privateValue);
          if (!tag) throw new BrowserActionError('browser_card_field');
          if (tag === 'SELECT') {
            if (!(await devtools.choose(field, step.values)))
              throw new BrowserActionError('browser_card_field');
          } else if (
            (await devtools.document()) !== document ||
            !(await devtools.insert(field, step.values[0]!))
          )
            throw new BrowserActionError('browser_card_site');
        }
        await devtools.blur();
        await sameAmounts(devtools);
      },
      steps.map((step) => input.destinations[step.field]!),
      signal,
      sameAmounts,
    );
  }

  async function controlsOf(
    state: BrowserState,
    target: { selector?: string; point?: { x: number; y: number }; focused?: boolean },
  ) {
    const ref = referenceOf(target.selector);
    if (ref)
      return {
        controls: state.refs.has(ref) ? [state.refs.get(ref)!] : [],
        identity: state.refVersions.has(ref) ? { ref, version: state.refVersions.get(ref)! } : null,
      };
    if (!target.selector && !target.point && !target.focused)
      return { controls: [], identity: { kind: 'page' } };
    const devtools = await inspector(state).catch(() => undefined);
    try {
      const resolved = await devtools?.target(target).catch(() => undefined);
      return {
        controls: (resolved?.controls ?? []).slice(0, 100).map((control) => ({
          role: control.role,
          name: redactBrowserText(control.name, state.secrets).slice(0, 300),
        })),
        identity: resolved?.identity ?? null,
      };
    } finally {
      devtools?.close();
    }
  }

  async function pointOf(state: BrowserState, ref: string) {
    await command(state, { action: 'scrollintoview', selector: `@${ref}` });
    const box = z
      .object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() })
      .passthrough()
      .parse(await command(state, { action: 'boundingbox', selector: `@${ref}` }));
    const control = state.refs.get(ref);
    const same = [...state.refs.values()].filter(
      (item) => item.role === control?.role && item.name === control.name,
    );
    return {
      pixel: { x: box.x + box.width / 2, y: box.y + box.height / 2 },
      ...(same.length === 1 ? { control } : {}),
    };
  }

  async function effectOf(
    state: BrowserState,
    target: { selector?: string; point?: { x: number; y: number }; focused?: boolean },
    enter: boolean,
    link: boolean,
  ) {
    const ref = referenceOf(target.selector);
    if (ref && !state.refs.has(ref)) return {};
    const devtools = await inspector(state).catch(() => undefined);
    try {
      const query = ref ? await pointOf(state, ref).catch(() => undefined) : target;
      if (!devtools || !query) return { rawSubmits: 'unknown' as const };
      const submits = await devtools.submits(query, enter).catch(() => 'unknown' as const);
      const navigates = link && (await devtools.navigates(query).catch(() => false));
      return {
        ...(submits ? { rawSubmits: submits } : {}),
        ...(navigates ? { navigates: true as const } : {}),
      };
    } finally {
      devtools?.close();
    }
  }

  async function stepControls(state: BrowserState, step: BrowserAction) {
    const point =
      step.x !== undefined && step.y !== undefined ? { x: step.x, y: step.y } : step.points?.[0];
    const target =
      step.action === 'press'
        ? { focused: true }
        : step.selector
          ? { selector: step.selector }
          : point
            ? { point }
            : { focused: step.action === 'type' };
    const { controls, identity: sourceIdentity } = await controlsOf(state, target);
    const enter =
      (step.action === 'press' && isEnterKey(step.key)) ||
      (step.action === 'type' && /[\r\n]/.test(step.text ?? ''));
    const link = controls[0]?.role === 'link';
    const effect =
      step.action === 'click' || enter || (step.action === 'press' && link)
        ? await effectOf(state, target, enter, link)
        : {};
    if (step.action !== 'drag') return { controls, sourceIdentity, ...effect };
    const drop = step.targetSelector
      ? { selector: step.targetSelector }
      : step.points && step.points.length > 1
        ? { point: step.points.at(-1)! }
        : {};
    const dropResolved = await controlsOf(state, drop);
    return {
      controls,
      sourceIdentity,
      dropTarget: dropResolved.controls,
      dropIdentity: dropResolved.identity,
    };
  }

  async function targetDetails(
    state: BrowserState,
    step: BrowserAction,
    url: string,
    dialog?: string,
  ) {
    const details = step.action ? await stepControls(state, step) : undefined;
    const target = createHmac('sha256', targetKey)
      .update(
        JSON.stringify({
          url,
          dialog,
          action: step.action,
          key: step.key,
          details,
        }),
      )
      .digest('hex');
    return { target, details };
  }

  async function onTarget(
    state: BrowserState,
    input: Omit<BrowserAction, 'action'> & { action?: BrowserAction['action'] },
    signal?: AbortSignal,
  ) {
    if (
      input.expectOrigin === undefined &&
      input.expectUrl === undefined &&
      input.expectTarget === undefined
    )
      return;
    const dialog = input.action === 'accept_dialog' ? await openDialog(state, signal) : undefined;
    const at = dialog
      ? await dialogPageUrl(state, signal).catch(() => '')
      : await currentUrl(state, signal).catch(() => '');
    const refs = [referenceOf(input.selector), referenceOf(input.targetSelector)];
    const checked =
      input.expectTarget !== undefined && at
        ? await targetDetails(
            state,
            { ...input, action: input.action ?? 'click' },
            at,
            dialog?.message.slice(0, 2000),
          )
        : undefined;
    const unresolved =
      checked?.details &&
      (checked.details.sourceIdentity === null ||
        ('dropIdentity' in checked.details && checked.details.dropIdentity === null));
    if (
      !at ||
      (input.expectOrigin !== undefined && originOf(at) !== input.expectOrigin) ||
      (input.expectUrl !== undefined && redactBrowserUrl(at, state.secrets) !== input.expectUrl) ||
      (input.expectTarget !== undefined && checked?.target !== input.expectTarget) ||
      unresolved ||
      refs.some((ref) => ref !== undefined && !state.refs.has(ref))
    )
      throw new BrowserActionError('browser_target_changed');
  }

  async function dialogPageUrl(state: BrowserState, signal?: AbortSignal) {
    const active = (await browserTabs(state, signal)).find((tab) => tab.active);
    if (!active?.url) throw new BrowserActionError('browser_target_changed');
    return active.url;
  }

  function originOf(url: string) {
    try {
      return browserUrl(url).origin;
    } catch {
      return '';
    }
  }

  async function currentPage(id: string, step?: BrowserAction): Promise<BrowserPage> {
    const state = await liveBrowser(id);
    if (state?.saved.navigationFailed || (!state && (await screens.load(id))?.navigationFailed))
      throw new BrowserActionError('browser_navigation_failed');
    if (!state?.started) throw new BrowserActionError('browser_not_open');
    if (state.injecting) throw new BrowserLockedError();
    return serialize(state, async () => {
      if (state.injecting) throw new BrowserLockedError();
      if (await privateDocumentOpen(state)) throw new BrowserLockedError();
      const dialog = step?.action === 'accept_dialog' ? await openDialog(state) : undefined;
      const url = dialog ? await dialogPageUrl(state) : await currentUrl(state);
      const page = { origin: browserUrl(url).origin, url: redactBrowserUrl(url, state.secrets) };
      const { target, details } = await targetDetails(
        state,
        step ?? ({ action: 'snapshot' } as BrowserAction),
        url,
        dialog?.message.slice(0, 2000),
      );
      if (dialog) return { ...page, dialog: dialog.message.slice(0, 2000), target };
      const submits = details && 'rawSubmits' in details ? details.rawSubmits : undefined;
      const document = await openDocument(state);
      return {
        ...page,
        target,
        ...(document ? { document } : {}),
        ...(details?.controls ? { controls: details.controls } : {}),
        ...(details && 'navigates' in details ? { navigates: true } : {}),
        ...(submits
          ? {
              submits:
                submits === 'unknown'
                  ? 'unknown'
                  : { method: submits.method, to: redactBrowserUrl(submits.to, state.secrets) },
            }
          : {}),
        ...(details?.dropTarget ? { dropTarget: details.dropTarget } : {}),
      };
    });
  }

  async function hold(id: string, held: boolean): Promise<void> {
    const state = browsers.get(threadIdentity(id));
    if (!state?.started) return;
    await serialize(state, async () => {
      state.heldAt = held ? Date.now() : undefined;
      if (!held) return;
      await currentUrl(state);
      await captureScreen(state).catch((error: unknown) => {
        if (!(error instanceof BrowserLockedError)) throw error;
      });
    });
  }

  async function captureScreen(state: BrowserState, signal?: AbortSignal): Promise<Buffer> {
    if (state.saved.navigationFailed) throw new BrowserActionError('browser_navigation_failed');
    await currentUrl(state, signal);
    if (await privateDocumentOpen(state, signal)) throw new BrowserLockedError();
    const path = resolve(runtimeRoot, `screen-${state.id}.capture.png`);
    const devtools = state.secrets.size ? await inspector(state) : undefined;
    try {
      await devtools?.mask(true, [...state.secrets], false);
      await observationCommand(
        state,
        { action: 'screenshot', path, fullPage: false, annotate: false },
        { signal },
      );
      if (await privateDocumentOpen(state, signal)) {
        await rm(path, { force: true });
        throw new BrowserLockedError();
      }
    } finally {
      await devtools?.mask(false).catch(() => {});
      devtools?.close();
    }
    const buffer = await screens.accept(state.id, path);
    state.saved.capturedAt = new Date().toISOString();
    await saveState(state);
    screenStatuses.set(state.id, { state: 'live', capturedAt: state.saved.capturedAt });
    return buffer;
  }

  async function lastKnownScreen(id: string): Promise<Buffer | null> {
    const saved = await screens.load(id);
    if (saved?.navigationFailed) throw new BrowserActionError('browser_navigation_failed');
    const buffer = saved?.capturedAt ? await screens.read(id) : null;
    screenStatuses.set(
      id,
      buffer ? { state: 'last_known', capturedAt: saved?.capturedAt } : { state: 'unavailable' },
    );
    return buffer;
  }

  async function control(
    id: string,
    input: BrowserHandoffInput,
    signal?: AbortSignal,
  ): Promise<string | void> {
    const state = browsers.get(threadIdentity(id));
    if (!state) throw new BrowserActionError('browser_not_open');
    if (state.injecting) throw new BrowserLockedError();
    const applyInput = async () => {
      signal?.throwIfAborted();
      const socket = state.socket;
      if (!state.started || !socket || state.browser !== owner.cdpUrl)
        throw new BrowserActionError('browser_not_open');
      if (state.injecting) throw new BrowserLockedError();
      if (await privateDocumentOpen(state, signal)) throw new BrowserLockedError();
      await followTabs(state, signal);
      if (input.type === 'copy') {
        const devtools = await inspector(state, signal);
        try {
          return await devtools.copySelection();
        } finally {
          devtools.close();
        }
      }
      if (input.type === 'mouse') {
        const [width, height] = (state.pageSize ??= z
          .tuple([z.number().positive(), z.number().positive()])
          .parse(await evaluate(state, '[innerWidth, innerHeight]', signal, { readOnly: true })));
        await requestDaemon(
          socket,
          { action: 'mousemove', x: Math.round(input.x * width), y: Math.round(input.y * height) },
          signal,
        );
        if (input.event !== 'move')
          await requestDaemon(
            socket,
            { action: `mouse${input.event}`, button: input.button ?? 'left' },
            signal,
          );
      }
      if (input.type === 'wheel')
        await requestDaemon(
          socket,
          { action: 'wheel', deltaX: input.deltaX, deltaY: input.deltaY },
          signal,
        );
      if (input.type === 'text')
        await requestDaemon(
          socket,
          { action: 'keyboard', subaction: 'type', text: input.text },
          signal,
        );
      if (input.type === 'key')
        await requestDaemon(socket, { action: 'press', key: input.key }, signal);
      if (input.type !== 'text' && input.type !== 'key') return;
      const read = z
        .tuple([z.string(), z.string(), z.number().nullable()])
        .nullable()
        .catch(null)
        .parse(
          await evaluate(
            state,
            "(() => { const field = document.activeElement; if (!(field instanceof HTMLInputElement)) return null; if (field.type === 'password') return [location.origin, field.value, [...document.querySelectorAll('input[type=\"password\"]')].indexOf(field)]; return ['email', 'text', 'tel'].includes(field.type) ? [location.origin, field.value, null] : null; })()",
            signal,
            { readOnly: true },
          ).catch(() => null),
        );
      if (!read?.[1]) return;
      const [origin, value, field] = read;
      if (field === null) {
        state.accounts = [...(state.accounts ?? []), { value, origin, at: Date.now() }].slice(-5);
        return;
      }
      const earlier = state.typed;
      if (
        earlier?.fresh &&
        earlier.origin === origin &&
        earlier.field === field &&
        value.startsWith(earlier.value)
      )
        state.secrets.delete(earlier.value);
      state.typed = { value, origin, field, fresh: !state.secrets.has(value), at: Date.now() };
      state.secrets.add(value);
      await saveState(state);
    };
    return serialize(state, applyInput, { persist: false });
  }

  async function typedLogin(id: string, since: number): Promise<TypedLogin | undefined> {
    const state = browsers.get(threadIdentity(id));
    const typed = state?.typed;
    if (!typed || typed.at < since) return undefined;
    const account = state.accounts?.findLast(
      (entry) => entry.origin === typed.origin && entry.at >= since && entry.at <= typed.at,
    );
    return { origin: typed.origin, username: account?.value ?? '', password: typed.value };
  }

  async function* view(id: string, signal: AbortSignal): AsyncGenerator<BrowserViewFrame> {
    const state = await liveBrowser(id, signal);
    if (!state?.started) throw new Error('Open a page in this task browser first.');
    await serialize(state, () => followTabs(state, signal)).catch(() => {});
    const { port } = z
      .object({ port: z.number().int().min(1).max(65_535) })
      .parse(
        await requestDaemon(await daemonSocket(state, signal), { action: 'stream_status' }, signal),
      );
    let latest: z.infer<typeof streamFrame> | undefined;
    let shownTarget = state.targetId;
    let origin: string | undefined;
    let checked = 0;
    let tabsChanged = false;
    let open = true;
    let wake = () => {};
    const stop = () => {
      open = false;
      wake();
    };
    const notifyTabs = () => {
      tabsChanged = true;
      wake();
    };
    const connectStream = () => {
      const current = new WebSocket(`ws://127.0.0.1:${port}/?pacing=ack&maxFps=30`);
      current.addEventListener('message', (event) => {
        if (current !== socket) return;
        try {
          const message = JSON.parse(String(event.data));
          const frame = streamFrame.safeParse(message);
          if (!frame.success) return;
          latest = frame.data;
          wake();
        } catch {
          return;
        }
      });
      current.addEventListener('close', () => {
        if (current === socket) stop();
      });
      current.addEventListener('error', () => {
        if (current === socket) stop();
      });
      return current;
    };
    signal.throwIfAborted();
    let socket: WebSocket | undefined = connectStream();
    const rebindStream = async () => {
      const previous = socket;
      socket = undefined;
      latest = undefined;
      if (previous && previous.readyState !== WebSocket.CLOSED) {
        await new Promise<void>((resolve) => {
          const finish = () => {
            signal.removeEventListener('abort', finish);
            previous.removeEventListener('close', finish);
            resolve();
          };
          signal.addEventListener('abort', finish, { once: true });
          previous.addEventListener('close', finish, { once: true });
          previous.close();
          if (signal.aborted) finish();
        });
      }
      if (!open || signal.aborted) return;
      socket = connectStream();
    };
    signal.addEventListener('abort', stop, { once: true });
    (state.views ??= new Set()).add(notifyTabs);
    try {
      while (open) {
        const frame = latest;
        latest = undefined;
        if (!frame) {
          if (tabsChanged) {
            tabsChanged = false;
            const previous = shownTarget;
            origin = pageOrigin(
              await serialize(state, () => currentUrl(state, signal)).catch(() => undefined),
            );
            shownTarget = state.targetId;
            checked = Date.now();
            if (shownTarget !== previous) await rebindStream();
            continue;
          }
          await new Promise<void>((resolve) => (wake = resolve));
          continue;
        }
        const checkTabs = tabsChanged || Date.now() - checked > 500;
        tabsChanged = false;
        if (checkTabs) {
          const previous = shownTarget;
          checked = Date.now();
          origin = pageOrigin(
            await serialize(state, () => currentUrl(state, signal)).catch(() => undefined),
          );
          shownTarget = state.targetId;
          if (shownTarget !== previous) {
            await rebindStream();
            continue;
          }
        }
        const image = Buffer.from(frame.data, 'base64');
        const rendered = jpegDimensions(image);
        const scale = frame.metadata.pageScaleFactor;
        const device: [number, number] = [
          frame.metadata.deviceWidth / scale,
          frame.metadata.deviceHeight / scale,
        ];
        state.pageSize =
          rendered &&
          (Math.abs(rendered[0] - frame.metadata.deviceWidth) > 2 ||
            Math.abs(rendered[1] - frame.metadata.deviceHeight) > 2) &&
          Math.abs(rendered[0] * device[1] - rendered[1] * device[0]) >
            rendered[0] * device[1] * 0.02
            ? [rendered[0] / scale, rendered[1] / scale]
            : device;
        if (!open) break;
        if (!state.injecting && !(await privateDocumentOpen(state, signal)))
          yield { image, ...(origin ? { origin } : {}) };
        if (socket?.readyState === WebSocket.OPEN)
          socket.send(JSON.stringify({ type: 'ack', seq: frame.seq }));
      }
    } finally {
      state.views?.delete(notifyTabs);
      signal.removeEventListener('abort', stop);
      socket?.close();
    }
  }

  async function getScreenshot(id: string, signal?: AbortSignal): Promise<Buffer | null> {
    const state = browsers.get(threadIdentity(id));
    if (!state?.started) return lastKnownScreen(id);
    if (state.injecting) throw new BrowserLockedError();
    return serialize(state, async () => {
      if (state.injecting) throw new BrowserLockedError();
      signal?.throwIfAborted();
      return captureScreen(state, signal);
    });
  }

  async function closeBrowser(id: string, stale = false, idleAt?: number): Promise<void> {
    const state = browsers.get(threadIdentity(id));
    if (!state) return;
    if (idleAt === undefined) state.closing = true;
    const close = async () => {
      if (browsers.get(id) !== state) return;
      if (
        idleAt !== undefined &&
        (state.lastUsed !== idleAt || state.busy || state.injecting || holding(state))
      )
        return;
      state.closing = true;
      if (!stale && state.started && !state.closed && !state.injecting)
        await captureScreen(state).catch(() => {});
      state.closed = true;
      if (state.started || state.saved.navigationFailed) await shutDown(state);
      state.started = false;
      await saveState(state);
      state.secrets.clear();
      delete state.sealedDocument;
      for (const directory of state.uploads) await rm(directory, { recursive: true, force: true });
      state.uploads.clear();
      if (browsers.get(id) === state) browsers.delete(id);
      screenStatuses.set(
        id,
        state.saved.capturedAt
          ? { state: 'last_known', capturedAt: state.saved.capturedAt }
          : { state: 'unavailable' },
      );
    };
    const pending = state.queue.then(close, close);
    state.queue = pending.then(
      () => undefined,
      () => undefined,
    );
    await pending;
  }

  async function clear(rawId: string): Promise<void> {
    await remove(threadIdentity(rawId));
  }

  async function discard(rawId: string): Promise<void> {
    const id = threadIdentity(rawId);
    discarded.add(id);
    await remove(id);
  }

  async function remove(id: string): Promise<void> {
    await closeBrowser(id);
    await Promise.all([
      rm(resolve(runtimeRoot, 'downloads', id), { recursive: true, force: true }),
      rm(resolve(runtimeRoot, `screen-${id}.capture.png`), { force: true }),
      screens.delete(id),
    ]);
    screenStatuses.delete(id);
  }

  return {
    canCheckpoint: () =>
      !disposed &&
      !activeCalls &&
      [...browsers.values()].every(
        (state) => !state.busy && !state.closing && !state.injecting && !holding(state),
      ),
    act: tracked(browserAction),
    upload: tracked(upload),
    download: tracked(download),
    screenshot: tracked(getScreenshot),
    control: tracked(control),
    typedLogin,
    view,
    screenStatus: (id) => screenStatuses.get(threadIdentity(id)) ?? { state: 'unavailable' },
    injectCredentials: tracked(injectCredentials),
    fillCard: tracked(fillCard),
    cardDestinations: tracked(cardDestinations),
    checkoutImage: tracked(checkoutImage),
    currentPage: tracked(currentPage),
    hold: tracked(hold),
    close: tracked(closeBrowser),
    clear: tracked(clear),
    discard: tracked(discard),
    dispose: async () => {
      disposed = true;
      const results = await Promise.allSettled([...browsers.keys()].map((id) => closeBrowser(id)));
      owner.watch?.close();
      if (owner.cdpUrl) await ownerCommand(['close']).catch(() => {});
      await killOwnerDaemon();
      await rm(cacheRoot, { recursive: true, force: true }).catch(() => {});
      await owner.proxy?.dispose();
      if (results.some((result) => result.status === 'rejected'))
        throw new Error('The browser service could not finish closing its sessions.');
    },
  };
}
