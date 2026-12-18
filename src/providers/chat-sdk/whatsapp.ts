import makeWASocket, {
  BufferJSON,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestWaWebVersion,
  generateMessageIDV2,
  initAuthCreds,
  jidNormalizedUser,
  normalizeMessageContent,
  proto,
  type AuthenticationState,
  type SocketConfig,
  type WASocket,
  type WAMessage,
} from '@whiskeysockets/baileys';
import { createHash, randomUUID } from 'node:crypto';
import { splitMessage } from '@chat-adapter/whatsapp';
import type { ChannelSession, ChannelSessionStore } from '../../ports/channel-session.ts';
import { MessagingAttachmentError } from '../../ports/messaging.ts';
import type {
  ChannelPairingRequest,
  InboundMessage,
  InboundReaction,
  MessagingAttachment,
  MessagingChannel,
  MessagingTransport,
} from '../../ports/messaging.ts';
import type { ChannelLinkStatus } from '../../shared/contracts.ts';
import { contactAttachment, locationAttachment } from './content.ts';
import { whatsappText } from './format.ts';
import { contactCards, sharedLocation } from '../../shared/channel-content.ts';
import { errorCode } from '../../shared/error-code.ts';

const silent: SocketConfig['logger'] = {
  level: 'silent',
  child() {
    return this;
  },
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
};
const numberOf = (jid: string | null | undefined) => {
  const normalized = jid ? jidNormalizedUser(jid) : '';
  return /^\d{7,15}@s\.whatsapp\.net$/.test(normalized) ? normalized.split('@')[0] : undefined;
};
const qrLifetimeMs = 60_000;

function nodTag(prefix: string) {
  return createHash('sha256')
    .update(`nod-whatsapp:${prefix}`)
    .digest('hex')
    .slice(0, 8)
    .toUpperCase();
}

export function nodMessageId(userId?: string) {
  const prefix = generateMessageIDV2(userId).slice(0, 14);
  return prefix + nodTag(prefix);
}

export function isNodMessageId(id: string) {
  return /^3EB0[0-9A-F]{18}$/.test(id) && id.slice(14) === nodTag(id.slice(0, 14));
}

export type WhatsAppDrop = {
  reason:
    | 'unsupported_chat'
    | 'not_owner'
    | 'from_me'
    | 'own_echo'
    | 'other_nod'
    | 'missing_id'
    | 'lid_lookup_failed'
    | 'decrypt_failed'
    | 'unsupported_type'
    | 'resend_ignored'
    | 'queue_full';
  addressing: 'lid' | 'phone' | 'other';
  suppressed: number;
};

type Socket = Pick<
  WASocket,
  'ev' | 'sendMessage' | 'sendPresenceUpdate' | 'logout' | 'end' | 'user' | 'signalRepository'
>;

export function createWhatsAppLinkedTransport(options: {
  allowedNumber?: string;
  allowedLid?: string;
  store: ChannelSessionStore;
  createSocket?: (configuration: Parameters<typeof makeWASocket>[0]) => Socket | Promise<Socket>;
  download?: typeof downloadMediaMessage;
  onDrop?: (drop: WhatsAppDrop) => void;
}): MessagingTransport {
  let socket: Socket | undefined;
  let session: ChannelSession | undefined;
  let cleared: Promise<void> | undefined;
  let logoutStarted = false;
  let auth: AuthenticationState;
  let starting: Promise<void> | undefined;
  let closed = false;
  let halted = false;
  let writes = Promise.resolve();
  let reconnect: ReturnType<typeof setTimeout> | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let attempt = 0;
  let linkedAt = 0;
  let learnedLid: string | undefined;
  const revokedLids = new Set<string>();
  let state: ChannelLinkStatus = { state: 'connecting' };
  const lifetime = new AbortController();
  let versionChecked = true;
  let refused = 0;
  let retrySessionAfter = 0;
  const createSocket =
    options.createSocket ??
    (async (configuration: Parameters<typeof makeWASocket>[0]) => {
      const latest = await fetchLatestWaWebVersion({
        signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(10_000)]),
      });
      versionChecked = latest.isLatest;
      return makeWASocket({ ...configuration, version: latest.version });
    });
  const pairingId = randomUUID();
  const sentIds = new Set<string>();
  const incoming: InboundMessage[] = [];
  const reactions: InboundReaction[] = [];
  const pending: Array<{ message: WAMessage; socket: Socket }> = [];
  let pairing: ChannelPairingRequest | undefined;
  let inputListener: (() => void) | undefined;
  let allowedNumber = options.allowedNumber;
  let allowedLid = options.allowedLid;
  let otherPhone = allowedNumber ?? allowedLid;
  let received = Promise.resolve();
  const drops = new Map<string, { at: number; suppressed: number }>();
  const channel: MessagingChannel = {
    id: 'whatsapp',
    status: 'setup_required',
    missing: [],
    allowedSenderIds: [],
    supportsAttachments: true,
    presenceMs: 4000,
    available: false,
  };

  function stop(next: ChannelLinkStatus['state'], error: string, cause?: unknown) {
    const code = errorCode(cause);
    if (code) error += ` Error code: ${code}.`;
    halted = true;
    pending.length = 0;
    pairing = undefined;
    channel.available = false;
    state = {
      state: next,
      accountHandle: state.accountHandle,
      accountName: state.accountName,
      error,
    };
    channel.error = error;
    clearTimeout(reconnect);
    clearTimeout(expiry);
    socket?.end(undefined);
  }
  function save(values: Record<string, string | null>) {
    const pending = writes.then(async () => {
      if (closed || !session) throw new Error('The WhatsApp session is closed.');
      await session.set(values);
    });
    writes = pending.catch((cause) => {
      if (!closed && !halted)
        stop('failed', 'Nod could not save the WhatsApp device keys. Select Reconnect.', cause);
    });
    return pending;
  }
  function clearSaved() {
    if (!cleared) {
      const pending = (async () => {
        await writes;
        session ??= await options.store.open();
        await session.clear();
      })();
      cleared = pending;
      void pending.catch(() => {
        if (cleared === pending) cleared = undefined;
      });
    }
    return cleared;
  }
  function ownNumber() {
    return numberOf(auth?.creds.me?.id ?? socket?.user?.id);
  }
  function ownLid(current?: Socket) {
    return jidNormalizedUser(auth?.creds.me?.lid ?? (current ?? socket)?.user?.lid ?? '');
  }
  function selfChat(jid: string) {
    return jid === `${ownNumber()}@s.whatsapp.net` || jid === ownLid();
  }
  function identity() {
    const own = ownNumber();
    if (!own) return false;
    channel.accountId = `linked:${own}`;
    channel.allowedSenderIds = otherPhone && otherPhone !== own ? [own, otherPhone] : [own];
    channel.status = 'configured';
    state.accountHandle = `+${own}`;
    state.accountName = auth.creds.me?.name?.slice(0, 200);
    return true;
  }
  function drop(reason: WhatsAppDrop['reason'], message?: WAMessage) {
    const jid = message?.key.remoteJid ?? '';
    const addressing = jid.endsWith('@lid')
      ? 'lid'
      : jid.endsWith('@s.whatsapp.net')
        ? 'phone'
        : 'other';
    const key = `${reason}:${addressing}`;
    const now = Date.now();
    const last = drops.get(key);
    if (last && now - last.at < 60_000) {
      last.suppressed++;
      return;
    }
    drops.set(key, { at: now, suppressed: 0 });
    options.onDrop?.({ reason, addressing, suppressed: last?.suppressed ?? 0 });
  }
  async function sender(
    message: WAMessage,
    current: Socket,
  ): Promise<
    { phone: string; jid: string } | { stranger: string; jid: string } | WhatsAppDrop['reason']
  > {
    const jid = message.key.remoteJid;
    if (!jid || message.key.participant || !/^\d+(?::\d+)?@(s\.whatsapp\.net|lid)$/.test(jid))
      return 'unsupported_chat';
    const normalizedJid = jidNormalizedUser(jid);
    const own = ownNumber();
    if (message.key.fromMe)
      return own && (normalizedJid === `${own}@s.whatsapp.net` || normalizedJid === ownLid(current))
        ? { phone: own, jid: normalizedJid }
        : 'from_me';
    if (revokedLids.has(normalizedJid)) return { stranger: normalizedJid, jid: normalizedJid };
    if (allowedLid && normalizedJid === allowedLid)
      return { phone: otherPhone!, jid: normalizedJid };
    let phone = numberOf(jid) ?? numberOf(message.key.remoteJidAlt);
    if (!phone && jid.endsWith('@lid'))
      phone = numberOf(
        await current.signalRepository.lidMapping.getPNForLID(jid).catch(() => null),
      );
    if (!phone && allowedNumber && jid.endsWith('@lid')) {
      const lid = await current.signalRepository.lidMapping
        .getLIDForPN(`${allowedNumber}@s.whatsapp.net`)
        .catch(() => false as const);
      if (lid === false) return 'lid_lookup_failed';
      if (lid ? jidNormalizedUser(lid) === normalizedJid : normalizedJid === learnedLid)
        phone = allowedNumber;
    }
    if (phone && phone === allowedNumber) return { phone, jid: normalizedJid };
    return { stranger: phone ?? normalizedJid, jid: normalizedJid };
  }
  function attachment(message: WAMessage): MessagingAttachment[] {
    const content = normalizeMessageContent(message.message);
    const location = content?.locationMessage ?? content?.liveLocationMessage;
    if (location)
      return locationAttachment({
        latitude: location.degreesLatitude,
        longitude: location.degreesLongitude,
        ...('name' in location && location.name ? { name: location.name.slice(0, 200) } : {}),
        ...('address' in location && location.address
          ? { address: location.address.slice(0, 500) }
          : {}),
      });
    const contacts = content?.contactMessage
      ? [content.contactMessage]
      : content?.contactsArrayMessage?.contacts;
    if (contacts) return contactAttachment(contacts.map((contact) => contact.vcard ?? ''));
    const media =
      content?.imageMessage ??
      content?.documentMessage ??
      content?.videoMessage ??
      content?.audioMessage ??
      content?.stickerMessage;
    if (!media) return [];
    const image = Boolean(content?.imageMessage || content?.stickerMessage);
    const sticker = Boolean(content?.stickerMessage);
    const audio = Boolean(content?.audioMessage);
    const voice = Boolean(content?.audioMessage?.ptt);
    const mimeType =
      media.mimetype ??
      (sticker
        ? 'image/webp'
        : image
          ? 'image/jpeg'
          : audio
            ? 'audio/ogg'
            : content?.videoMessage
              ? 'video/mp4'
              : 'application/octet-stream');
    const name =
      content?.documentMessage?.fileName?.slice(0, 255) ||
      (sticker
        ? 'sticker.webp'
        : image
          ? 'image.jpg'
          : audio
            ? 'voice.ogg'
            : content?.videoMessage
              ? 'video.mp4'
              : 'file');
    return [
      {
        name,
        mimeType,
        size: Number(media.fileLength ?? 0),
        voice,
        ...(sticker ? { source: 'sticker' as const } : {}),
        async read(signal) {
          const operation = AbortSignal.any([
            lifetime.signal,
            AbortSignal.timeout(60_000),
            ...(signal ? [signal] : []),
          ]);
          operation.throwIfAborted();
          if (media.url) {
            const url = new URL(media.url);
            if (
              url.protocol !== 'https:' ||
              url.username ||
              url.password ||
              url.port ||
              !/^(mmg|mmg-fna)\.whatsapp\.net$/.test(url.hostname)
            )
              throw new Error('The WhatsApp file address is invalid.');
          }
          if (
            media.directPath &&
            (!media.directPath.startsWith('/') || media.directPath.startsWith('//'))
          )
            throw new Error('The WhatsApp file address is invalid.');
          if (Number(media.fileLength ?? 0) > 50 * 1024 * 1024)
            throw new MessagingAttachmentError(50 * 1024 * 1024);
          const stream = await (options.download ?? downloadMediaMessage)(
            { ...message, message: content },
            'stream',
            { host: 'mmg.whatsapp.net', options: { signal: operation, redirect: 'error' } },
          );
          const bytes: Uint8Array[] = [];
          let size = 0;
          const abort = () => stream.destroy(new Error('The WhatsApp download stopped.'));
          operation.addEventListener('abort', abort, { once: true });
          try {
            operation.throwIfAborted();
            for await (const part of stream) {
              operation.throwIfAborted();
              size += part.length;
              if (size > 50 * 1024 * 1024) throw new MessagingAttachmentError(50 * 1024 * 1024);
              bytes.push(part);
            }
            return Buffer.concat(bytes, size);
          } finally {
            operation.removeEventListener('abort', abort);
            stream.destroy();
          }
        },
      },
    ];
  }
  async function intake(message: WAMessage, current: Socket, allowPairing: boolean) {
    if (closed || halted || socket !== current || !identity()) return;
    const id = message.key.id;
    const at = Number(message.messageTimestamp) * 1000 || Date.now();
    if (!id) return drop('missing_id', message);
    if (sentIds.has(id)) return drop('own_echo', message);
    if (isNodMessageId(id)) return drop('other_nod', message);
    const source = await sender(message, current);
    if (closed || halted || socket !== current) return;
    if (typeof source === 'string') return drop(source, message);
    if (!('stranger' in source) && revokedLids.has(source.jid)) return drop('not_owner', message);
    const content = normalizeMessageContent(message.message);
    if ('stranger' in source) {
      const code = /^[A-Za-z0-9_-]{32}$/.exec(
        (content?.conversation ?? content?.extendedTextMessage?.text ?? '').trim(),
      )?.[0];
      if (!code || !allowPairing) return drop('not_owner', message);
      pairing = {
        channelId: 'whatsapp',
        accountId: channel.accountId!,
        senderId: source.stranger,
        senderName: message.pushName?.trim().slice(0, 200) || 'Your other phone',
        messageId: id,
        threadId: source.jid,
        code,
        sentAt: new Date(at),
      };
      inputListener?.();
      return;
    }
    if (!content)
      return drop(
        message.messageStubType === proto.WebMessageInfo.StubType.CIPHERTEXT
          ? 'decrypt_failed'
          : 'unsupported_type',
        message,
      );
    const reaction = content.reactionMessage;
    if (reaction?.key?.id) {
      if (reactions.length < 1000)
        reactions.push({
          channelId: 'whatsapp',
          accountId: channel.accountId!,
          senderId: source.phone,
          messageId: reaction.key.id,
          reaction: reaction.text || null,
        });
      inputListener?.();
      return;
    }
    const text =
      content.conversation ??
      content.extendedTextMessage?.text ??
      content.imageMessage?.caption ??
      content.videoMessage?.caption ??
      content.documentMessage?.caption ??
      '';
    const files = attachment(message);
    if (!text && !files.length) return drop('unsupported_type', message);
    if (incoming.length >= 1000) return drop('queue_full', message);
    const context =
      content.extendedTextMessage?.contextInfo ??
      content.imageMessage?.contextInfo ??
      content.videoMessage?.contextInfo ??
      content.audioMessage?.contextInfo ??
      content.stickerMessage?.contextInfo ??
      content.locationMessage?.contextInfo ??
      content.liveLocationMessage?.contextInfo ??
      content.contactMessage?.contextInfo ??
      content.contactsArrayMessage?.contextInfo ??
      content.documentMessage?.contextInfo;
    const quoted = context?.stanzaId;
    incoming.push({
      channelId: 'whatsapp',
      accountId: channel.accountId!,
      senderId: source.phone,
      messageId: id,
      threadId: source.jid,
      text,
      sentAt: new Date(at),
      ...(quoted ? { replyToMessageId: quoted } : {}),
      ...(quoted && isNodMessageId(quoted) && !sentIds.has(quoted)
        ? { quotesUnknownNod: true }
        : {}),
      ...(files.length ? { attachments: files } : {}),
    });
    inputListener?.();
  }
  function readPending(allowPairing = true) {
    received = received
      .then(async () => {
        while (!closed && !halted && !pairing && pending.length) {
          const next = pending.shift()!;
          await intake(next.message, next.socket, allowPairing);
        }
      })
      .catch((cause) => {
        if (!closed && !halted)
          stop('failed', 'Nod could not read a WhatsApp message. Select Reconnect.', cause);
      });
    return received;
  }
  async function connect() {
    if (closed || halted) return;
    state = {
      ...state,
      state: 'connecting',
      qr: undefined,
      expiresAt: undefined,
      error: undefined,
    };
    channel.error = undefined;
    const current = await createSocket({
      auth,
      logger: silent,
      browser: ['nod', 'Chrome', '1.0'],
      syncFullHistory: false,
      shouldSyncHistoryMessage: () => false,
      markOnlineOnConnect: false,
      emitOwnEvents: false,
      getMessage: async () => undefined,
      connectTimeoutMs: 30_000,
      defaultQueryTimeoutMs: 30_000,
      qrTimeout: qrLifetimeMs,
      shouldIgnoreJid: (jid) =>
        jid === 'status@broadcast' || jid.endsWith('@g.us') || jid.endsWith('@newsletter'),
    });
    if (closed || halted) {
      current.end(undefined);
      return;
    }
    socket = current;
    let ended = false;
    const active = () => !ended && !closed && !halted && socket === current;
    learnedLid = undefined;
    current.ev.on('lid-mapping.update', ({ lid, pn }) => {
      if (!active() || !allowedNumber || !/^\d+(?::\d+)?@lid$/.test(lid)) return;
      const phone = numberOf(pn);
      if (!phone) return;
      const jid = jidNormalizedUser(lid);
      if (phone === allowedNumber) {
        revokedLids.delete(jid);
        learnedLid = jid;
      } else {
        revokedLids.add(jid);
        if (learnedLid === jid) learnedLid = undefined;
      }
    });
    current.ev.on('creds.update', (update) => {
      if (!active()) return;
      Object.assign(auth.creds, update);
      if (auth.creds.me) clearTimeout(expiry);
      else if (update.advSecretKey) state = { ...state, rescan: true };
      void save({ creds: JSON.stringify(auth.creds, BufferJSON.replacer) }).catch(() => {});
    });
    current.ev.on('messages.upsert', (event) => {
      if (!active()) return;
      if (event.requestId && event.type !== 'notify')
        return drop('resend_ignored', event.messages[0]);
      const idle = !pending.length && !pairing;
      const messages = event.messages.slice(0, Math.max(0, 1000 - pending.length));
      if (messages.length < event.messages.length)
        drop('queue_full', event.messages[messages.length]);
      for (const message of messages) pending.push({ message, socket: current });
      if (idle && messages.length) void readPending();
    });
    current.ev.on('connection.update', (update) => {
      if (!active()) return;
      if (update.isNewLogin) {
        clearTimeout(expiry);
        state = { ...state, state: 'connecting', qr: undefined, expiresAt: undefined };
      } else if (update.qr)
        state = {
          ...state,
          state: 'awaiting_scan',
          qr: update.qr,
          expiresAt: new Date(Date.now() + qrLifetimeMs).toISOString(),
        };
      if (update.connection === 'open') {
        if (!identity()) {
          stop('failed', 'WhatsApp did not provide a usable account number. Select Reconnect.');
          return;
        }
        clearTimeout(expiry);
        attempt = 0;
        refused = 0;
        if (retrySessionAfter === Infinity) retrySessionAfter = Date.now() + 60_000;
        quiet(current);
        state = {
          ...state,
          state: 'connected',
          qr: undefined,
          expiresAt: undefined,
          error: undefined,
        };
        channel.available = true;
        channel.error = undefined;
        if (!linkedAt) {
          linkedAt = Date.now() - 2000;
          void save({ 'intake-start': String(linkedAt) }).catch(() => {});
        }
        state.linkedAt = new Date(linkedAt).toISOString();
        inputListener?.();
      }
      if (update.connection === 'close') {
        ended = true;
        channel.available = false;
        state = { ...state, state: 'disconnected', qr: undefined, expiresAt: undefined };
        const code = (
          update.lastDisconnect?.error as { output?: { statusCode?: number } } | undefined
        )?.output?.statusCode;
        if (code === DisconnectReason.loggedOut) {
          stop('logged_out', `WhatsApp signed out this device (${code}). Start again to link it.`);
          void clearSaved().catch(() => {
            stop(
              'failed',
              'Nod could not remove the signed-out WhatsApp device keys. Select Reconnect.',
            );
          });
        } else if (
          code === DisconnectReason.connectionReplaced ||
          (code === DisconnectReason.badSession &&
            (!auth.creds.me || Date.now() < retrySessionAfter)) ||
          code === DisconnectReason.forbidden ||
          code === DisconnectReason.multideviceMismatch
        ) {
          const reason =
            code === DisconnectReason.connectionReplaced
              ? 'WhatsApp replaced this connection with another session'
              : code === DisconnectReason.badSession
                ? 'WhatsApp could not keep the device session open'
                : code === DisconnectReason.forbidden
                  ? 'WhatsApp refused this device'
                  : 'WhatsApp rejected the device version';
          stop(
            'failed',
            `${reason} (${code}). Select Reconnect. If it still fails, check Linked Devices in WhatsApp.`,
          );
        } else if (code === 405 && ++refused >= 3) {
          stop(
            'failed',
            versionChecked
              ? 'WhatsApp turned down this version of Nod (405). Update Nod, then select Reconnect.'
              : 'WhatsApp turned down this version of Nod (405). Nod could not check the current WhatsApp version at web.whatsapp.com. Check the internet connection or firewall, then select Reconnect.',
          );
        } else {
          if (code === DisconnectReason.badSession) retrySessionAfter = Infinity;
          if (code !== 405) refused = 0;
          const restart = () =>
            void connect().catch((cause) =>
              stop('failed', 'Nod could not reconnect to WhatsApp. Select Reconnect.', cause),
            );
          if (code === DisconnectReason.restartRequired && auth.creds.me && attempt === 0) {
            attempt++;
            clearTimeout(expiry);
            state.state = 'connecting';
            void writes.then(restart);
            return;
          }
          state.error = `WhatsApp disconnected${Number.isInteger(code) ? ` (${code})` : ''}. Nod is trying to reconnect.`;
          channel.error = state.error;
          clearTimeout(reconnect);
          reconnect = setTimeout(restart, Math.min(60_000, 1000 * 2 ** Math.min(attempt++, 6)));
          reconnect.unref();
        }
      }
    });
  }
  async function start() {
    if (closed || halted) return;
    starting ??= (async () => {
      session = await options.store.open();
      if (closed) {
        await session.close();
        return;
      }
      const credentials = await session.get('creds');
      auth = {
        creds: credentials ? JSON.parse(credentials, BufferJSON.reviver) : initAuthCreds(),
        keys: {
          async get(type, ids) {
            const values = Object.create(null);
            for (const id of ids) {
              const saved = await session!.get(`${type}:${id}`);
              if (saved !== undefined) {
                let value = JSON.parse(saved, BufferJSON.reviver);
                if (type === 'app-state-sync-key')
                  value = proto.Message.AppStateSyncKeyData.fromObject(value);
                values[id] = value;
              }
            }
            return values;
          },
          async set(data) {
            const values: Record<string, string | null> = Object.create(null);
            for (const [type, entries] of Object.entries(data))
              for (const [id, value] of Object.entries(entries ?? {}))
                values[`${type}:${id}`] =
                  value == null ? null : JSON.stringify(value, BufferJSON.replacer);
            await save(values);
          },
        },
      };
      linkedAt = Number((await session.get('intake-start')) ?? 0);
      for (const id of JSON.parse((await session.get('sent-ids')) ?? '[]') as string[])
        sentIds.add(id);
      identity();
      if (!credentials) await save({ creds: JSON.stringify(auth.creds, BufferJSON.replacer) });
      if (!auth.creds.me) {
        expiry = setTimeout(() => {
          stop('expired', 'The WhatsApp QR setup expired. Start again to get a new code.');
          void clearSaved().catch(() => {
            stop(
              'failed',
              'Nod could not remove the expired WhatsApp device keys. Select Reconnect.',
            );
          });
        }, 5 * 60_000);
        expiry.unref();
      }
      await connect();
    })().catch((cause) => {
      if (!closed && !halted)
        stop(
          'failed',
          'Nod could not start the saved WhatsApp connection. Select Reconnect.',
          cause,
        );
    });
    await starting;
  }
  async function send(
    jid: string,
    content: Parameters<Socket['sendMessage']>[1],
    quote?: { id: string; text: string },
  ) {
    if (closed || halted || !channel.available || !socket)
      throw new Error('WhatsApp is disconnected.');
    const current = socket;
    const id = nodMessageId(auth.creds.me?.id);
    sentIds.add(id);
    while (sentIds.size > 2000) sentIds.delete(sentIds.values().next().value!);
    await save({ 'sent-ids': JSON.stringify([...sentIds]) });
    if (closed || halted || socket !== current || !channel.available)
      throw new Error('WhatsApp is disconnected.');
    const result = await current.sendMessage(jid, content, {
      messageId: id,
      mediaUploadTimeoutMs: 60_000,
      ...(quote
        ? {
            quoted: {
              key: { remoteJid: jid, fromMe: true, id: quote.id },
              message: { conversation: quote.text },
            },
          }
        : {}),
    });
    if (!result?.key.id || result.key.id !== id)
      throw new Error('WhatsApp delivery was not confirmed.');
    quiet(current, jid);
    return id;
  }
  function quiet(current: Socket, jid?: string) {
    void (async () => {
      if (jid && !selfChat(jid)) await current.sendPresenceUpdate('paused', jid);
      await current.sendPresenceUpdate('unavailable');
    })().catch(() => {});
  }
  const target = (input: { channelId: string; accountId: string; threadId: string }) => {
    if (
      input.channelId !== 'whatsapp' ||
      input.accountId !== channel.accountId ||
      !/^\d+@(s\.whatsapp\.net|lid)$/.test(input.threadId) ||
      (!otherPhone && !selfChat(input.threadId))
    )
      throw new Error('The WhatsApp target is unavailable.');
  };
  return {
    get channels() {
      return [channel];
    },
    async pairing() {
      await start();
      return { ...state, pairingId };
    },
    onInput(listener) {
      inputListener = listener;
    },
    link(request) {
      if (request.channelId !== 'whatsapp') return;
      allowedNumber = request.senderId.endsWith('@lid') ? undefined : request.senderId;
      allowedLid = request.threadId.endsWith('@lid') ? request.threadId : undefined;
      otherPhone = allowedNumber ?? allowedLid;
      learnedLid = undefined;
      revokedLids.clear();
      identity();
    },
    async poll(accept, pair, react) {
      await start();
      await received;
      if (!closed && !halted && !pairing && pending.length) await readPending();
      let attempts = 0;
      while (!closed && !halted && pairing) {
        await pair?.(pairing);
        pairing = undefined;
        attempts++;
        await readPending(attempts < 10);
      }
      while (!closed && !halted && incoming.length) {
        await accept(incoming[0]);
        incoming.shift();
      }
      while (!closed && !halted && reactions.length) {
        await react?.(reactions[0]);
        reactions.shift();
      }
    },
    async receive() {
      return { status: 404, body: { error: 'WhatsApp linked devices do not use a webhook.' } };
    },
    async post(input) {
      target(input);
      const quote = input.replyToMessageId
        ? { id: input.replyToMessageId, text: input.replyToText ?? '' }
        : undefined;
      const ids: string[] = [];
      const unsent: string[] = [];
      const text = whatsappText(input.text);
      const caption =
        input.attachments?.length === 1 &&
        !input.attachments[0].mimeType.startsWith('audio/') &&
        !/^(?:text\/(?:x-)?vcard)$/.test(input.attachments[0].mimeType) &&
        input.attachments[0].name !== 'location.json' &&
        text.length <= 1024
          ? text
          : '';
      for (const part of splitMessage(caption ? '' : text))
        if (part.trim())
          ids.push(await send(input.threadId, { text: part, linkPreview: null }, quote));
      for (const file of input.attachments ?? []) {
        let bytes: Buffer;
        try {
          if (!file.size || file.size > 50 * 1024 * 1024)
            throw new Error('The WhatsApp file is too large.');
          bytes = Buffer.from(await file.read(lifetime.signal));
          if (bytes.length !== file.size) throw new Error('The WhatsApp file has changed.');
        } catch {
          lifetime.signal.throwIfAborted();
          unsent.push(file.name);
          continue;
        }
        if (file.name === 'location.json' && bytes.length <= 4096) {
          let location;
          try {
            location = sharedLocation.safeParse(JSON.parse(bytes.toString('utf8')));
          } catch {}
          if (location?.success) {
            ids.push(
              await send(
                input.threadId,
                {
                  location: {
                    degreesLatitude: location.data.latitude,
                    degreesLongitude: location.data.longitude,
                    ...(location.data.name ? { name: location.data.name } : {}),
                    ...(location.data.address ? { address: location.data.address } : {}),
                  },
                },
                quote,
              ),
            );
            continue;
          }
        }
        const contacts = /^(?:text\/(?:x-)?vcard)$/.test(file.mimeType)
          ? contactCards(bytes.toString('utf8'))
          : [];
        if (
          contacts.length &&
          contacts.every((contact) =>
            contact.phones.some((phone) => /^\+?(?:[\s().-]*\d)+[\s().-]*$/.test(phone)),
          )
        ) {
          ids.push(
            await send(
              input.threadId,
              {
                contacts: {
                  displayName: contacts[0].name,
                  contacts: contacts.map((contact) => ({
                    displayName: contact.name,
                    vcard: contact.vcard,
                  })),
                },
              },
              quote,
            ),
          );
          continue;
        }
        const opus = 27 + (bytes[26] ?? 0);
        const media = file.mimeType.startsWith('image/')
          ? { image: bytes, mimetype: file.mimeType }
          : file.mimeType.startsWith('video/')
            ? { video: bytes, mimetype: file.mimeType }
            : file.mimeType.startsWith('audio/') &&
                bytes.subarray(0, 4).toString('latin1') === 'OggS' &&
                bytes.subarray(opus, opus + 8).toString('latin1') === 'OpusHead' &&
                bytes[opus + 9] === 1
              ? { audio: bytes, mimetype: 'audio/ogg; codecs=opus', ptt: true }
              : /^audio\/(?:mpeg|mp4|aac|amr)\s*(?:;|$)/i.test(file.mimeType)
                ? { audio: bytes, mimetype: file.mimeType }
                : { document: bytes, mimetype: file.mimeType, fileName: file.name };
        ids.push(await send(input.threadId, { ...media, ...(caption ? { caption } : {}) }, quote));
      }
      if (unsent.length) {
        if (caption)
          for (const part of splitMessage(text))
            if (part.trim())
              ids.push(await send(input.threadId, { text: part, linkPreview: null }, quote));
        const notice = await input.attachmentFailure?.(unsent.map((name) => ({ name })));
        for (const part of splitMessage(whatsappText(notice ?? '')))
          if (part.trim())
            ids.push(await send(input.threadId, { text: part, linkPreview: null }, quote));
      }
      if (!ids.length) throw new Error('WhatsApp delivery was not confirmed.');
      return { id: ids[0], ids };
    },
    async react(input) {
      target(input);
      input.signal?.throwIfAborted();
      await send(input.threadId, {
        react: {
          key: {
            remoteJid: input.threadId,
            fromMe: selfChat(input.threadId),
            id: input.messageId,
          },
          text: input.reaction ?? '',
        },
      });
      return 'sent';
    },
    async presence(input) {
      target(input);
      if (selfChat(input.threadId)) return;
      if (socket && channel.available) await socket.sendPresenceUpdate('composing', input.threadId);
    },
    async unlink() {
      if (cleared) {
        await cleared;
        return;
      }
      halted = true;
      channel.available = false;
      channel.error = undefined;
      state = { state: 'failed' };
      clearTimeout(reconnect);
      clearTimeout(expiry);
      lifetime.abort();
      pending.length = 0;
      pairing = undefined;
      incoming.length = 0;
      reactions.length = 0;
      try {
        if (socket && !logoutStarted) {
          logoutStarted = true;
          await Promise.race([
            socket.logout(),
            new Promise<never>((_, reject) => {
              const timer = setTimeout(
                () => reject(new Error('WhatsApp sign-out did not finish.')),
                5000,
              );
              timer.unref();
            }),
          ]).catch(() => {});
        }
      } finally {
        socket?.end(undefined);
        await starting;
        try {
          await clearSaved();
        } catch (cause) {
          stop('failed', 'Nod could not remove the WhatsApp device keys.', cause);
          throw cause;
        }
        channel.available = false;
        channel.status = 'setup_required';
        state = { state: 'logged_out' };
      }
    },
    async cancelPairing(expected, restart = false) {
      if (
        expected !== pairingId ||
        state.state === 'connected' ||
        (!restart && (linkedAt || auth?.creds.me))
      )
        return false;
      await this.unlink!('whatsapp');
      return true;
    },
    async close() {
      if (closed) return;
      closed = true;
      halted = true;
      lifetime.abort();
      clearTimeout(reconnect);
      clearTimeout(expiry);
      socket?.end(undefined);
      await starting;
      await writes;
      await received;
      await session?.close();
      pending.length = 0;
      pairing = undefined;
      incoming.length = 0;
      reactions.length = 0;
    },
  };
}
