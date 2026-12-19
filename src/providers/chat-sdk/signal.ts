import { randomInt, randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  MessagingAttachmentError,
  type InboundMessage,
  type InboundReaction,
  type MessagingAttachment,
  type MessagingChannel,
  type MessagingTransport,
} from '../../ports/messaging.ts';
import type { ChannelLinkStatus } from '../../shared/contracts.ts';
import { errorCode } from '../../shared/error-code.ts';
import {
  signalAccountId,
  signalAllowlist,
  signalAllowlistInvalid,
  signalGroupId,
  signalOwners,
  signalNumber,
} from '../../shared/signal-allowlist.ts';
import { signalText } from './format.ts';

const maxAttachmentBytes = 100 * 1024 * 1024;
const idleMs = 120_000;
const linkLifetimeMs = 5 * 60_000;
const claimMs = 5 * 60_000;
const claimAlphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

const attachment = z.object({
  id: z.string().min(1).max(512),
  contentType: z.string().max(200).optional(),
  filename: z.string().max(255).nullish(),
  size: z.number().int().nonnegative().optional(),
  voiceNote: z.boolean().optional(),
});
const dataMessage = z.object({
  timestamp: z.number().int().positive(),
  message: z.string().max(100_000).nullish(),
  attachments: z.array(attachment).max(32).optional(),
  sticker: z.object({ attachment: attachment.optional() }).passthrough().optional(),
  quote: z.object({ id: z.number().int().positive() }).passthrough().nullish(),
  reaction: z
    .object({
      emoji: z.string().max(32),
      targetSentTimestamp: z.number().int().positive(),
      isRemove: z.boolean().optional(),
    })
    .passthrough()
    .optional(),
  groupInfo: z.unknown().optional(),
  groupV2: z.unknown().optional(),
});
const envelope = z.object({
  sourceNumber: z.string().nullish(),
  source: z.string().nullish(),
  sourceUuid: z.string().max(200).nullish(),
  sourceName: z.string().nullish(),
  dataMessage: dataMessage.nullish(),
  syncMessage: z
    .object({
      sentMessage: dataMessage
        .extend({
          destinationNumber: z.string().nullish(),
          destination: z.string().nullish(),
        })
        .nullish(),
    })
    .passthrough()
    .nullish(),
});

export type SignalEnvironment = Record<string, string | undefined>;

const cliGroupId = /^[A-Za-z0-9+/]{4,96}={0,2}$/;

function nodGroupId(id: unknown) {
  return typeof id === 'string' && cliGroupId.test(id) ? `group.${id}` : undefined;
}

function inboundGroupId(value: unknown) {
  if (typeof value !== 'object' || value === null) return undefined;
  return nodGroupId((value as { groupId?: unknown }).groupId ?? (value as { id?: unknown }).id);
}

export interface SignalConnection {
  run(
    handlers: { ready(): void; event(payload: unknown): void },
    signal: AbortSignal,
  ): Promise<void>;
  rpc(method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
}

export type SignalProcess = {
  stdin: NodeJS.WritableStream;
  stdout: NodeJS.ReadableStream;
  on(event: 'exit', listener: (code: number | null) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  kill(): unknown;
};

class SignalRpcError extends Error {}

export function signalMode(env: SignalEnvironment) {
  if (env.SIGNAL_MODE === 'managed' || env.SIGNAL_MODE === 'external') return env.SIGNAL_MODE;
  return env.SIGNAL_HTTP_URL ? 'external' : 'managed';
}

export function signalEnabled(env: SignalEnvironment) {
  if (env.SIGNAL_ENABLED !== undefined && env.SIGNAL_ENABLED !== '')
    return env.SIGNAL_ENABLED === 'true';
  return Boolean(env.SIGNAL_HTTP_URL || env.SIGNAL_ACCOUNT || env.SIGNAL_MODE);
}

export function signalAllowlistSenders(env: SignalEnvironment) {
  return signalAllowlist([
    env.SIGNAL_ALLOWED_NUMBER,
    ...(env.SIGNAL_ALLOWED_SENDERS ?? '').split('\n'),
  ]);
}

function signalMissing(env: SignalEnvironment) {
  const missing: string[] = [];
  if (signalMode(env) === 'external') {
    try {
      if (!['http:', 'https:'].includes(new URL(env.SIGNAL_HTTP_URL ?? '').protocol))
        missing.push('SIGNAL_HTTP_URL');
    } catch {
      missing.push('SIGNAL_HTTP_URL');
    }
    if (!signalNumber.test(env.SIGNAL_ACCOUNT ?? '')) missing.push('SIGNAL_ACCOUNT');
  }
  if (env.SIGNAL_ALLOWED_NUMBER && !signalNumber.test(env.SIGNAL_ALLOWED_NUMBER))
    missing.push('SIGNAL_ALLOWED_NUMBER');
  if (signalAllowlistInvalid(env.SIGNAL_ALLOWED_SENDERS)) missing.push('SIGNAL_ALLOWED_SENDERS');
  return missing;
}

function redact(value: string) {
  return value.replace(/\+?\d{7,15}/g, '[number]').slice(0, 300);
}

function reason(cause: unknown) {
  if ((cause as { name?: unknown })?.name === 'TimeoutError') return 'timed out';
  const code = errorCode(cause);
  if (code) return code;
  return cause instanceof Error ? redact(cause.message) : undefined;
}

function rpcFailure(method: string, body: unknown, status?: number) {
  const parsed = z
    .object({
      error: z
        .object({ code: z.number().optional(), message: z.string().optional() })
        .passthrough()
        .optional(),
    })
    .safeParse(body);
  const error = parsed.success ? parsed.data.error : undefined;
  return new SignalRpcError(
    `Signal ${method} failed${status === undefined ? '' : ` with status ${status}`}${
      error?.code !== undefined ? `, code ${error.code}` : ''
    }${error?.message ? `: ${redact(error.message)}` : ''}.`,
  );
}

export function createSignalHttpConnection(
  url: string,
  account: string,
  request: typeof fetch = fetch,
): SignalConnection {
  const base = url.replace(/\/+$/, '');
  async function healthy(signal: AbortSignal) {
    const response = await request(`${base}/api/v1/check`, {
      signal: AbortSignal.any([AbortSignal.timeout(10_000), signal]),
      redirect: 'error',
    });
    await response.body?.cancel().catch(() => {});
    if (!response.ok) throw new Error(`signal-cli health check returned status ${response.status}`);
  }
  return {
    async rpc(method, params, signal) {
      let response: Response;
      try {
        response = await request(`${base}/api/v1/rpc`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method, params }),
          signal: AbortSignal.any([
            AbortSignal.timeout(method === 'send' ? 120_000 : 30_000),
            ...(signal ? [signal] : []),
          ]),
          redirect: 'error',
        });
      } catch (cause) {
        const detail = reason(cause);
        throw new SignalRpcError(
          `Signal ${method} could not reach signal-cli${detail ? `: ${detail}` : ''}.`,
          { cause },
        );
      }
      const body: unknown = await response.json().catch(() => undefined);
      const parsed = z
        .object({ result: z.unknown().optional(), error: z.unknown().optional() })
        .safeParse(body);
      if (!response.ok || !parsed.success || parsed.data.error !== undefined)
        throw rpcFailure(method, body, response.status);
      return parsed.data.result;
    },
    async run(handlers, signal) {
      const connection = new AbortController();
      const active = AbortSignal.any([connection.signal, signal]);
      let activity = Date.now();
      const watchdog = setInterval(() => {
        if (Date.now() - activity < idleMs) return;
        activity = Date.now();
        healthy(active).catch(() => connection.abort());
      }, 30_000);
      watchdog.unref();
      try {
        await healthy(active);
        const response = await request(
          `${base}/api/v1/events?account=${encodeURIComponent(account)}`,
          { headers: { Accept: 'text/event-stream' }, signal: active, redirect: 'error' },
        );
        if (!response.ok || !response.body)
          throw new Error(`signal-cli events returned status ${response.status}`);
        handlers.ready();
        const decoder = new TextDecoder();
        let buffer = '';
        let data: string[] = [];
        for await (const chunk of response.body) {
          activity = Date.now();
          buffer += decoder.decode(chunk, { stream: true });
          let newline: number;
          while ((newline = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, newline).replace(/\r$/, '');
            buffer = buffer.slice(newline + 1);
            if (!line) {
              if (data.length) {
                try {
                  handlers.event(JSON.parse(data.join('\n')));
                } catch {}
              }
              data = [];
            } else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
          }
          if (buffer.length > 8 * 1024 * 1024)
            throw new Error('signal-cli sent an oversized event');
        }
        throw new Error('signal-cli closed the event stream');
      } finally {
        clearInterval(watchdog);
        connection.abort();
      }
    },
  };
}

type Waiting = { method: string; resolve(value: unknown): void; reject(error: Error): void };

export function createSignalProcessConnection(launch: () => SignalProcess): SignalConnection {
  let current: { child: SignalProcess; pending: Map<string, Waiting> } | undefined;
  return {
    async rpc(method, params, signal) {
      const connection = current;
      if (!connection)
        throw new SignalRpcError(`Signal ${method} failed: signal-cli is not connected.`);
      const id = randomUUID();
      const timeout =
        method === 'finishLink' ? linkLifetimeMs + 30_000 : method === 'send' ? 120_000 : 30_000;
      const operation = AbortSignal.any([
        AbortSignal.timeout(timeout),
        ...(signal ? [signal] : []),
      ]);
      return new Promise((resolve, reject) => {
        const abort = () => {
          connection.pending.delete(id);
          const detail = reason(operation.reason);
          reject(
            new SignalRpcError(`Signal ${method} did not finish${detail ? `: ${detail}` : ''}.`),
          );
        };
        if (operation.aborted) return abort();
        operation.addEventListener('abort', abort, { once: true });
        const done = () => operation.removeEventListener('abort', abort);
        connection.pending.set(id, {
          method,
          resolve(value) {
            done();
            resolve(value);
          },
          reject(error) {
            done();
            reject(error);
          },
        });
        connection.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    },
    async run(handlers, signal) {
      const child = launch();
      const connection = { child, pending: new Map<string, Waiting>() };
      current = connection;
      const stop = () => child.kill();
      signal.addEventListener('abort', stop, { once: true });
      try {
        await new Promise<void>((_, reject) => {
          let buffer = '';
          let ready = false;
          child.on('error', reject);
          child.on('exit', (code) =>
            reject(
              new Error(`signal-cli bridge exited${code === null ? '' : ` with code ${code}`}`),
            ),
          );
          child.stdout.on('data', (chunk: Buffer | string) => {
            buffer += chunk.toString();
            if (buffer.length > 64 * 1024 * 1024) {
              child.kill();
              return;
            }
            let newline: number;
            while ((newline = buffer.indexOf('\n')) >= 0) {
              const line = buffer.slice(0, newline).trim();
              buffer = buffer.slice(newline + 1);
              if (!line) continue;
              let message: unknown;
              try {
                message = JSON.parse(line);
              } catch {
                continue;
              }
              const parsed = z
                .object({
                  id: z.union([z.string(), z.number()]).nullish(),
                  method: z.string().optional(),
                  params: z.unknown().optional(),
                  result: z.unknown().optional(),
                  error: z.unknown().optional(),
                })
                .safeParse(message);
              if (!parsed.success) continue;
              if (parsed.data.method === 'receive') {
                handlers.event(parsed.data.params);
                continue;
              }
              if (parsed.data.id === undefined || parsed.data.id === null) continue;
              const id = String(parsed.data.id);
              if (id === 'nod-ready') {
                if (!ready) {
                  ready = true;
                  handlers.ready();
                }
                continue;
              }
              const waiting = connection.pending.get(id);
              connection.pending.delete(id);
              if (!waiting) continue;
              if (parsed.data.error !== undefined)
                waiting.reject(rpcFailure(waiting.method, message));
              else waiting.resolve(parsed.data.result);
            }
          });
          child.stdin.write(
            `${JSON.stringify({ jsonrpc: '2.0', id: 'nod-ready', method: 'version' })}\n`,
          );
        });
      } finally {
        signal.removeEventListener('abort', stop);
        if (current === connection) current = undefined;
        for (const waiting of connection.pending.values())
          waiting.reject(
            new SignalRpcError(`Signal ${waiting.method} failed: signal-cli disconnected.`),
          );
        connection.pending.clear();
        child.kill();
      }
    },
  };
}

export function createSignalTransport(
  env: SignalEnvironment,
  options: {
    fetch?: typeof fetch;
    connection?: SignalConnection;
    retryMs?: (attempt: number) => number;
  } = {},
): MessagingTransport {
  const retryMs =
    options.retryMs ??
    ((attempt: number) => Math.min(2000 * 2 ** attempt, 60_000) * (1 + Math.random() * 0.2));
  const mode = signalMode(env);
  const missing = signalMissing(env);
  const registering = mode === 'managed' && env.SIGNAL_REGISTER === 'true';
  const linkedDevice = mode === 'managed' && !registering;
  const allowedSenders = linkedDevice ? [] : signalAllowlistSenders(env);
  const owners = signalOwners(allowedSenders, env.SIGNAL_OWNER);
  const senders = new Set(allowedSenders);
  const groups = new Set<string>();
  let account = mode === 'external' ? (env.SIGNAL_ACCOUNT ?? '') : '';
  let registration: { number: string } | undefined;
  let claim:
    | {
        token: string;
        expiresAt: number;
        candidate?: {
          sender: string;
          senderIds: string[];
          senderName?: string;
          text: string;
        };
      }
    | undefined;
  let discovered = false;
  const connection = missing.length
    ? undefined
    : (options.connection ??
      (mode === 'external'
        ? createSignalHttpConnection(env.SIGNAL_HTTP_URL!, account, options.fetch)
        : undefined));
  const channel: MessagingChannel = {
    id: 'signal',
    status: 'setup_required',
    missing: connection || missing.length ? missing : ['SIGNAL_CONTAINER'],
    allowedSenderIds: [],
    ownerSenderIds: [],
    ...(linkedDevice ? {} : { groupIds: [] }),
    supportsAttachments: true,
    presenceMs: 10_000,
    available: false,
  };
  const lifetime = new AbortController();
  const incoming: InboundMessage[] = [];
  const reactions: InboundReaction[] = [];
  const sent = new Map<number, number>();
  const reacted = new Map<string, string>();
  const authors = new Map<string, string>();
  let state: ChannelLinkStatus = { state: 'connecting' };
  let pairingId = randomUUID();
  let linking: string | undefined;
  let linkAbort: AbortController | undefined;
  let unlinks = 0;
  let listener: (() => void) | undefined;
  let loop: Promise<void> | undefined;
  let closed = false;
  const owner = () =>
    !linkedDevice && env.SIGNAL_ALLOWED_NUMBER && signalNumber.test(env.SIGNAL_ALLOWED_NUMBER)
      ? env.SIGNAL_ALLOWED_NUMBER
      : account;
  const noteToSelf = () => !registering && owner() === account;
  const allowed = (value: string | undefined) => Boolean(value && senders.has(value));

  function identify(next: string) {
    account = next;
    channel.accountId = next;
    channel.allowedSenderIds = noteToSelf()
      ? [...new Set([...senders, account])].filter(Boolean)
      : [...senders];
    channel.ownerSenderIds = noteToSelf() ? [...new Set([...owners, account])] : owners;
    channel.status = 'configured';
    state = { state: 'connected', accountHandle: next };
  }
  if (mode === 'external' && connection) identify(account);

  function remember(timestamp: number) {
    const now = Date.now();
    sent.set(timestamp, now);
    for (const [key, at] of sent) if (sent.size > 500 || now - at > 10 * 60_000) sent.delete(key);
  }

  async function rpc(method: string, params: Record<string, unknown>, signal?: AbortSignal) {
    if (!connection)
      throw new SignalRpcError(`Signal ${method} failed: signal-cli is not configured.`);
    return connection.rpc(
      method,
      { ...(account ? { account } : {}), ...params },
      AbortSignal.any([lifetime.signal, ...(signal ? [signal] : [])]),
    );
  }

  function target(input: { channelId: string; accountId: string; threadId: string }) {
    if (
      channel.status !== 'configured' ||
      input.channelId !== 'signal' ||
      input.accountId !== account
    )
      throw new Error('The Signal target is unavailable.');
    if (groups.has(input.threadId)) return { groupId: input.threadId.slice('group.'.length) };
    if (input.threadId !== owner() && !allowed(input.threadId))
      throw new Error('The Signal target is unavailable.');
    return input.threadId === owner() && noteToSelf()
      ? { noteToSelf: true }
      : { recipient: [input.threadId] };
  }

  async function send(params: Record<string, unknown>) {
    const result = z
      .object({
        timestamp: z.number().int().positive(),
        results: z.array(z.object({ type: z.string().optional() }).passthrough()).optional(),
      })
      .parse(await rpc('send', params));
    const failed = result.results?.find((item) => item.type && item.type !== 'SUCCESS');
    if (failed) throw new SignalRpcError(`Signal delivery failed: ${redact(String(failed.type))}.`);
    remember(result.timestamp);
    return String(result.timestamp);
  }

  function inboundAttachment(
    file: z.infer<typeof attachment>,
    source?: 'sticker',
  ): MessagingAttachment {
    return {
      name: file.filename || (source ? 'sticker.webp' : file.voiceNote ? 'voice.m4a' : 'file'),
      mimeType: file.contentType || 'application/octet-stream',
      size: file.size ?? 0,
      ...(file.voiceNote ? { voice: true } : {}),
      ...(source ? { source } : {}),
      async read(signal) {
        if ((file.size ?? 0) > maxAttachmentBytes)
          throw new MessagingAttachmentError(maxAttachmentBytes);
        const result = await rpc('getAttachment', { id: file.id }, signal);
        const data =
          typeof result === 'string' ? result : z.object({ data: z.string() }).parse(result).data;
        if (data.length > Math.ceil(maxAttachmentBytes / 3) * 4)
          throw new MessagingAttachmentError(maxAttachmentBytes);
        return Buffer.from(data, 'base64');
      },
    };
  }

  function handle(payload: unknown) {
    if (channel.status !== 'configured') return;
    const raw = z
      .object({ envelope: z.unknown(), account: z.string().nullish() })
      .safeParse(payload);
    if (raw.success && raw.data.account && raw.data.account !== account) return;
    const parsed = envelope.safeParse(raw.success ? raw.data.envelope : payload);
    if (!parsed.success) return;
    const value = parsed.data;
    let sender: string | undefined;
    let message: z.infer<typeof dataMessage> | undefined;
    let self = false;
    let ids: string[] = [];
    if (value.syncMessage) {
      const synced = value.syncMessage.sentMessage;
      if (!synced || !noteToSelf()) return;
      if ((synced.destinationNumber ?? synced.destination) !== account) return;
      if (inboundGroupId(synced.groupInfo ?? synced.groupV2)) return;
      if (sent.delete(synced.timestamp)) return;
      sender = account;
      message = synced;
      self = true;
    } else {
      const uuid = value.sourceUuid?.toLowerCase();
      ids = [
        value.sourceNumber ?? (signalNumber.test(value.source ?? '') ? value.source! : undefined),
        uuid && signalAccountId.test(uuid) ? uuid : undefined,
      ].filter((id): id is string => Boolean(id));
      sender = ids.find((id) => owners.includes(id)) ?? ids.find(allowed) ?? ids[0];
      if (!sender || sender === account) return;
      message = value.dataMessage ?? undefined;
    }
    const groupMessage = Boolean(message?.groupInfo ?? message?.groupV2);
    const group = groupMessage ? inboundGroupId(message!.groupInfo ?? message!.groupV2) : undefined;
    const thread = group ?? sender;
    if (!message) return;
    if (!self && !groupMessage && propose(ids, value.sourceName, message.message ?? '')) return;
    if (groupMessage) {
      if (!group || !groups.has(group)) return;
    } else if (!self && !allowed(sender)) return;
    if (message.reaction) {
      reactions.push({
        channelId: 'signal',
        accountId: account,
        senderId: sender,
        messageId: String(message.reaction.targetSentTimestamp),
        reaction: message.reaction.isRemove ? null : message.reaction.emoji || null,
      });
      listener?.();
      return;
    }
    const files = [
      ...(message.attachments ?? []).map((file) => inboundAttachment(file)),
      ...(message.sticker?.attachment
        ? [inboundAttachment(message.sticker.attachment, 'sticker')]
        : []),
    ].slice(0, 10);
    const text = (message.message ?? '').trim();
    if (!text && !files.length) return;
    if (sender) {
      authors.set(String(message.timestamp), sender);
      if (authors.size > 500) authors.delete(authors.keys().next().value!);
    }
    const senderName = self ? undefined : value.sourceName?.trim().slice(0, 120);
    incoming.push({
      channelId: 'signal',
      accountId: account,
      senderId: sender,
      ...(senderName ? { senderName } : {}),
      messageId: String(message.timestamp),
      threadId: thread!,
      text,
      ...(files.length ? { attachments: files } : {}),
      ...(message.quote ? { replyToMessageId: String(message.quote.id) } : {}),
      sentAt: new Date(message.timestamp),
    });
    listener?.();
  }

  function propose(entries: string[], name: string | null | undefined, text: string) {
    if (!claim || claim.candidate || !entries.length || Date.now() > claim.expiresAt) return false;
    if (!text.toUpperCase().includes(claim.token)) return false;
    claim.candidate = {
      sender: entries[0],
      senderIds: entries,
      text: text.trim().slice(0, 500),
      ...(name?.trim() ? { senderName: name.trim().slice(0, 120) } : {}),
    };
    claim.expiresAt = Date.now() + claimMs;
    listener?.();
    return true;
  }

  async function discover() {
    const accounts = z
      .array(z.object({ number: z.string().nullish() }).passthrough())
      .parse(await rpc('listAccounts', {}));
    const linked = accounts
      .map((item) => item.number)
      .find((number) => signalNumber.test(number ?? ''));
    if (linked) identify(linked);
  }

  async function link() {
    if (linking === pairingId || account || registration || registering || !channel.available)
      return;
    const id = (linking = pairingId);
    const generation = unlinks;
    const abort = new AbortController();
    linkAbort = abort;
    const stale = () =>
      pairingId !== id ||
      Boolean(account) ||
      Boolean(registration) ||
      closed ||
      generation !== unlinks;
    try {
      const started = z
        .object({ deviceLinkUri: z.string().startsWith('sgnl://linkdevice?').max(2048) })
        .parse(await rpc('startLink', {}));
      if (stale()) return;
      state = {
        state: 'awaiting_scan',
        qr: started.deviceLinkUri,
        expiresAt: new Date(Date.now() + linkLifetimeMs).toISOString(),
      };
      listener?.();
      const finished = z
        .object({ number: z.string().nullish() })
        .passthrough()
        .parse(
          await rpc(
            'finishLink',
            { deviceLinkUri: started.deviceLinkUri, deviceName: 'Nod' },
            abort.signal,
          ),
        );
      if (generation !== unlinks || closed) {
        if (finished.number && finished.number !== account)
          await rpc('deleteLocalAccountData', {
            account: finished.number,
            ignoreRegistered: true,
          }).catch(() => {});
        return;
      }
      if (finished.number && signalNumber.test(finished.number)) identify(finished.number);
      else await discover();
      if (!account && pairingId === id)
        state = { state: 'failed', error: 'Signal linked an account without a phone number.' };
    } catch (cause) {
      if (stale()) return;
      const detail = cause instanceof Error ? cause.message : undefined;
      state = /timed out|did not finish/i.test(detail ?? '')
        ? { state: 'expired' }
        : { state: 'failed', ...(detail ? { error: detail } : {}) };
    } finally {
      if (linking === id) linking = undefined;
      if (linkAbort === abort) linkAbort = undefined;
      listener?.();
    }
  }

  async function whenAvailable() {
    start();
    const deadline = Date.now() + 30_000;
    while (!closed && !channel.available) {
      if (Date.now() > deadline) throw new Error('signal-cli did not become ready in time.');
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 250);
        lifetime.signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
    }
  }

  async function registerAccount(input: { number: string; voice?: boolean; captcha?: string }) {
    if (
      account ||
      (registration && registration.number !== input.number) ||
      !connection ||
      !signalNumber.test(input.number)
    ) {
      state = { state: 'failed', error: 'Signal registration is unavailable for this account.' };
      listener?.();
      return { ...state, pairingId };
    }
    registration = { number: input.number };
    pairingId = randomUUID();
    linkAbort?.abort();
    state = { state: 'connecting' };
    listener?.();
    try {
      await whenAvailable();
      await rpc('register', {
        account: input.number,
        ...(input.voice ? { voice: true } : {}),
        ...(input.captcha ? { captcha: input.captcha } : {}),
      });
      state = { state: 'awaiting_code', accountHandle: input.number };
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : undefined;
      state = /captcha/i.test(detail ?? '')
        ? {
            state: 'captcha_required',
            accountHandle: input.number,
            ...(detail ? { error: detail } : {}),
          }
        : { state: 'failed', ...(detail ? { error: detail } : {}) };
    }
    listener?.();
    return { ...state, pairingId };
  }

  async function verifyAccount(input: { code: string; pin?: string }) {
    const number = registration?.number;
    if (!number || account || !connection) {
      state = { state: 'failed', error: 'No Signal registration is waiting for a code.' };
      listener?.();
      return { ...state, pairingId };
    }
    try {
      await rpc('verify', {
        account: number,
        verificationCode: input.code,
        ...(input.pin ? { pin: input.pin } : {}),
      });
      await discover();
      if (account) registration = undefined;
      else
        state = { state: 'failed', error: 'Signal registered an account without a phone number.' };
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : undefined;
      state = {
        state: 'awaiting_code',
        accountHandle: number,
        ...(detail ? { error: detail } : {}),
      };
    }
    listener?.();
    return { ...state, pairingId };
  }

  async function listen() {
    let attempt = 0;
    while (!closed && connection) {
      try {
        await connection.run(
          {
            ready() {
              channel.available = true;
              channel.error = undefined;
              attempt = 0;
              if (mode === 'managed')
                void discover()
                  .catch(() => {})
                  .finally(() => {
                    discovered = true;
                    listener?.();
                  });
              listener?.();
            },
            event: handle,
          },
          lifetime.signal,
        );
      } catch (cause) {
        if (closed) break;
        const detail = reason(cause);
        channel.available = false;
        channel.error = `Nod could not connect to signal-cli${detail ? `: ${detail}` : ''}. Check that the signal-cli daemon is running.`;
        if (!account && state.state !== 'expired' && state.state !== 'failed')
          state = { state: 'disconnected', error: channel.error };
        listener?.();
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, retryMs(attempt++));
        lifetime.signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
    }
  }

  function start() {
    if (closed || !connection) return;
    loop ??= listen();
  }

  return {
    get channels() {
      return [channel];
    },
    onInput(next) {
      listener = next;
    },
    async poll(accept, _pair, react) {
      start();
      while (!closed && incoming.length) {
        await accept(incoming[0]);
        incoming.shift();
      }
      while (!closed && reactions.length) {
        await react?.(reactions[0]);
        reactions.shift();
      }
    },
    async pairing() {
      start();
      if (mode === 'managed' && !account && !registration) {
        if (!registering && !['expired', 'failed'].includes(state.state)) void link();
        if (
          registering &&
          discovered &&
          channel.available &&
          ['connecting', 'disconnected', 'logged_out'].includes(state.state)
        )
          state = { state: 'awaiting_number' };
      }
      return { ...state, pairingId, ...(account ? { accountHandle: account } : {}) };
    },
    async cancelPairing(expected, restart = false) {
      if (expected !== pairingId || account) return false;
      const pending = registration?.number;
      if (pending && !restart) return true;
      pairingId = randomUUID();
      state = { state: registering && !pending ? 'awaiting_number' : 'connecting' };
      if (restart) {
        if (pending) void registerAccount({ number: pending }).catch(() => {});
        else void link();
      }
      return true;
    },
    async unlink() {
      if (mode !== 'managed' || !connection) return;
      unlinks++;
      if (account) {
        await rpc('unregister', {}).catch(() => {});
        await rpc('deleteLocalAccountData', { ignoreRegistered: true });
      }
      account = '';
      registration = undefined;
      claim = undefined;
      channel.accountId = undefined;
      channel.allowedSenderIds = [];
      channel.status = 'setup_required';
      incoming.length = 0;
      reactions.length = 0;
      pairingId = randomUUID();
      state = { state: 'logged_out' };
    },
    async receive() {
      return { status: 404, body: { error: 'Signal does not use a webhook.' } };
    },
    async register(input) {
      if (input.channelId !== 'signal') throw new Error('Signal registration is unavailable.');
      return registerAccount(input);
    },
    async verifyAccount(input) {
      if (input.channelId !== 'signal') throw new Error('Signal verification is unavailable.');
      return verifyAccount(input);
    },
    async post(input) {
      const destination = target(input);
      const ids: string[] = [];
      const quoteAuthor =
        authors.get(input.replyToMessageId ?? '') ??
        ('recipient' in destination ? (destination.recipient?.[0] ?? account) : account);
      const quote =
        input.replyToMessageId && /^\d{1,16}$/.test(input.replyToMessageId)
          ? { quoteTimestamp: Number(input.replyToMessageId), quoteAuthor }
          : {};
      const parts = signalText(input.text);
      const files: string[] = [];
      const unsent: string[] = [];
      for (const file of input.attachments ?? []) {
        try {
          if (!file.size || file.size > maxAttachmentBytes)
            throw new Error('The Signal file is too large.');
          const bytes = Buffer.from(await file.read(lifetime.signal));
          if (bytes.length !== file.size) throw new Error('The Signal file has changed.');
          const name = file.name.replace(/[;,\s]/g, '_');
          files.push(
            `data:${file.mimeType.split(';')[0]};filename=${name};base64,${bytes.toString('base64')}`,
          );
        } catch {
          lifetime.signal.throwIfAborted();
          unsent.push(file.name);
        }
      }
      const styled = (part: { text: string; styles: string[] } | undefined) => ({
        message: part?.text ?? '',
        ...(part?.styles.length ? { textStyle: part.styles } : {}),
      });
      const last = parts.length - 1;
      for (const [index, part] of parts.entries())
        if (index < last || !files.length)
          ids.push(await send({ ...destination, ...styled(part), ...(ids.length ? {} : quote) }));
      if (files.length)
        ids.push(
          await send({
            ...destination,
            ...styled(parts[last]),
            attachments: files,
            ...(ids.length ? {} : quote),
          }),
        );
      if (unsent.length) {
        const notice = await input.attachmentFailure?.(unsent.map((name) => ({ name })));
        for (const part of signalText(notice ?? ''))
          ids.push(await send({ ...destination, ...styled(part) }));
      }
      if (!ids.length) throw new Error('Signal delivery was not confirmed.');
      return { id: ids[0], ids };
    },
    async react(input) {
      const destination = target(input);
      if (!/^\d{1,16}$/.test(input.messageId)) return 'unsupported';
      const previous = reacted.get(input.messageId);
      if (!input.reaction && !previous) return 'sent';
      await rpc(
        'sendReaction',
        {
          ...destination,
          emoji: input.reaction ?? previous,
          targetAuthor:
            authors.get(input.messageId) ??
            ('recipient' in destination ? (destination.recipient?.[0] ?? account) : account),
          targetTimestamp: Number(input.messageId),
          ...(input.reaction ? {} : { remove: true }),
        },
        input.signal,
      );
      if (input.reaction) reacted.set(input.messageId, input.reaction);
      else reacted.delete(input.messageId);
      if (reacted.size > 500) reacted.delete(reacted.keys().next().value!);
      return 'sent';
    },
    async presence(input) {
      const destination = target(input);
      if (
        'noteToSelf' in destination ||
        ('groupId' in destination && !authors.has(input.messageId)) ||
        !channel.available
      )
        return;
      await rpc('sendTyping', destination, input.signal);
    },
    async createGroup(input) {
      if (input.channelId !== 'signal' || channel.status !== 'configured')
        throw new SignalRpcError('Signal group creation failed: the account is not configured.');
      if (linkedDevice)
        throw new SignalRpcError(
          'Signal group creation failed: Nod linked to your own account answers in Note to Self only.',
        );
      const members = [
        ...new Set(
          input.members.filter(
            (member) => signalNumber.test(member) || signalAccountId.test(member),
          ),
        ),
      ];
      await whenAvailable();
      const result = z
        .object({ groupId: z.string() })
        .parse(await rpc('updateGroup', { name: input.name, members }));
      const groupId = nodGroupId(result.groupId);
      if (!groupId)
        throw new SignalRpcError('Signal group creation failed: no group id was returned.');
      groups.add(groupId);
      channel.groupIds = [...groups];
      return { groupId };
    },
    async claim(input) {
      if (input.channelId !== 'signal') throw new Error('Sender confirmation is unavailable.');
      if (input.action === 'close') {
        claim = undefined;
        return { state: 'closed' };
      }
      if (input.action === 'start') {
        if (channel.status !== 'configured' || !account)
          throw new SignalRpcError('Signal sender confirmation needs a connected Signal account.');
        if (linkedDevice)
          throw new SignalRpcError(
            'Nod linked to your own Signal account answers in Note to Self only. Give Nod its own number to add people.',
          );
        claim = {
          token: `NOD-${Array.from({ length: 4 }, () => claimAlphabet[randomInt(claimAlphabet.length)]).join('')}`,
          expiresAt: Date.now() + claimMs,
        };
      }
      if (!claim) return { state: 'closed' };
      const view = {
        token: claim.token,
        address: account,
        expiresAt: new Date(claim.expiresAt).toISOString(),
      };
      if (Date.now() > claim.expiresAt) return { state: 'expired', ...view };
      return claim.candidate
        ? { state: 'received', ...view, ...claim.candidate }
        : { state: 'waiting', ...view };
    },
    adoptGroups(input) {
      if (input.channelId !== 'signal' || linkedDevice) return;
      for (const groupId of input.groupIds) if (signalGroupId.test(groupId)) groups.add(groupId);
      channel.groupIds = [...groups];
    },
    async close() {
      if (closed) return;
      closed = true;
      lifetime.abort();
      await loop;
      incoming.length = 0;
      reactions.length = 0;
    },
  };
}
