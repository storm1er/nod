import { laterSupersedingTurnSql, waitingTurnSql } from './turn-chain.ts';
import { presentationSchema, presentationText } from '../shared/presentation.ts';
import {
  answerChoicesSchema,
  choiceAnswerText,
  questionWithChoices,
} from '../shared/answer-choices.ts';
import { createHash, randomUUID } from 'node:crypto';
import type { Artifact, SubmitMessageResponse } from '../shared/contracts.ts';
import type { FastifyInstance } from 'fastify';
import pg, { type Pool, type PoolClient } from 'pg';
import { z } from 'zod';
import { classifyVerificationReply, securityCodeIn } from '../shared/verification-code.ts';
import { isMessageReaction } from '../shared/emoji.ts';
import { transaction } from './transaction.ts';
import { logFailure, logRepeatedFailure } from './failure-log.ts';
import { languageText } from './communication.ts';
import { ChannelMediaFailure, type ChannelMedia } from './channel-media.ts';
import type { WorkAdmission } from './work-admission.ts';
import type { LiveWork } from './activity.ts';
import { MessagingConnectionError } from '../ports/messaging.ts';
import type {
  ChannelPairingRequest,
  InboundApproval,
  InboundInteraction,
  InboundMessage,
  InboundReaction,
  MessagingAttachment,
  MessagingChannel,
  MessagingTransport,
  TapResult,
} from '../ports/messaging.ts';
import { createCardInteractions } from './card-interactions.ts';
import type { ChatConfirmationInput } from './approvals.ts';
import { channelText } from './channel-text.ts';
import { appPages } from '../shared/app-links.ts';
import { pendingAnswerChoicesSql } from './answer-choices.ts';

const replyCommand = /^\/(memory|context|usage)(?:@[A-Za-z0-9_]+)?$/i;
const taskCommand = /^\/(tasks|status|stop|clear)(?:@[A-Za-z0-9_]+)?$/i;

export async function channelReplyBot(
  client: Pick<Pool, 'query'>,
  ownerId: string,
  channel: string,
  id?: string,
) {
  if (!id) return undefined;
  return (
    await client.query<{ bot_id: string }>(
      `SELECT b.id AS bot_id FROM messages m
       JOIN channel_outbox o ON o.message_id=m.id AND o.state='sent'
       JOIN channel_inbox i ON i.source_id=o.source_id AND i.owner_id=m.owner_id
       LEFT JOIN messages p ON p.id=m.reply_to_message_id AND p.owner_id=m.owner_id
         AND p.thread_id=m.thread_id AND p.hidden_at IS NULL AND m.turn_id IS NULL AND m.role='assistant'
       JOIN bots b ON b.owner_id=m.owner_id AND b.id=COALESCE(m.bot_id, p.bot_id) AND b.archived_at IS NULL
       WHERE m.owner_id=$1 AND m.id=$2 AND i.channel=$3 AND m.hidden_at IS NULL`,
      [ownerId, id, channel],
    )
  ).rows[0]?.bot_id;
}

export async function channelGroupBot(
  client: Pick<Pool, 'query'>,
  ownerId: string,
  sourceId: string,
) {
  return (
    await client.query<{ bot_id: string }>(
      `SELECT b.id AS bot_id FROM bots b
       JOIN channel_inbox i ON i.thread_id=b.group_id AND i.owner_id=$2
       WHERE i.source_id=$1 AND b.owner_id=$2 AND b.archived_at IS NULL`,
      [sourceId, ownerId],
    )
  ).rows[0]?.bot_id;
}
const ownGroupSql = (message: string, inbox: string) =>
  `EXISTS (SELECT 1 FROM bots gb WHERE gb.id=${message}.bot_id AND gb.owner_id=${message}.owner_id
    AND gb.archived_at IS NULL AND ${inbox}.provider='signal' AND gb.group_id=${inbox}.thread_id
    AND ${inbox}.turn_id=${message}.turn_id)`;
const activeRelaySql = `m.bot_id=t.bot_id AND t.state='open' AND NOT ${laterSupersedingTurnSql}
  AND (t.report_main OR EXISTS (SELECT 1 FROM tasks parent
    WHERE parent.owner_id=t.owner_id AND parent.id=t.coordinator_id AND parent.state='open'))`;

export type ChannelPresentation =
  | {
      kind: 'delivery';
      text: string;
      attachments: 'none' | 'pending' | 'in_nod';
      secureAction: boolean;
      files?: string[];
    }
  | { kind: 'verification_refused' }
  | {
      kind: 'media_failure';
      reason: ChannelMediaFailure['reason'];
      fileLimitMb?: number;
      languageMessage?: { at: string; text: string };
    }
  | { kind: 'paired'; channel: string }
  | {
      kind: 'command';
      command: 'memory' | 'usage' | 'tasks' | 'status' | 'stop';
      data: object;
      attachments?: 'none' | 'pending' | 'in_nod';
    };

interface ChannelOptions {
  present?: (threadId: string | null, input: ChannelPresentation) => Promise<string>;
  admission?: WorkAdmission;
  ownerId: string;
  transport: MessagingTransport;
  acceptVerification?: (
    text: string,
    input: {
      clientMessageId: string;
      channel: string;
      threadId?: string;
      replyToMessageId?: string;
      receiptOnly?: boolean;
      persistOrdinary: (client: PoolClient) => Promise<void>;
    },
  ) => Promise<
    | {
        turnId?: string | null;
        threadId?: string;
        messageText?: string;
        verificationStatus?: SubmitMessageResponse['verificationStatus'];
      }
    | undefined
  >;
  submit: (
    text: string,
    sourceId: string,
    client: PoolClient,
    channel: string,
    messageId: string,
    answer?: ChatConfirmationInput['answer'],
    replyToMessageId?: string,
    attachments?: Artifact[],
    onInserted?: () => void,
    stopSignal?: AbortSignal,
    delegate?: { sender: string; name?: string },
  ) => Promise<string>;
  stopSignal?: () => AbortSignal;
  messageAccepted?: () => (channel: string) => void;
  answer?: (
    text: string,
    channel: string,
    replyToMessageId?: string,
  ) => Promise<ChatConfirmationInput['answer']>;
  acceptApproval?: (
    client: PoolClient,
    input: {
      threadId: string;
      messageId: string;
      approvalId: string;
      channel: string;
      approved: boolean;
      label?: string;
      stopSignal?: AbortSignal;
    },
  ) => Promise<void>;
  acceptInteraction?: (
    client: PoolClient,
    input: {
      threadId: string;
      sourceId: string;
      channel: string;
      messageId: string;
      replyToMessageId: string;
      text: string;
      choiceIds: string[];
      stopSignal?: AbortSignal;
    },
  ) => Promise<string>;
  reacted?: (messageId: string, reaction: string | null) => Promise<unknown>;
  subscribe: (listener: () => void) => () => void;
  refresh?: () => void;
  intervalMs?: number;
  resolveAttachments?: (threadId: string, ids: string[]) => Promise<MessagingAttachment[]>;
  media?: ChannelMedia;
  modelConfigured?: () => boolean;
  verificationPending?: (channel: string) => Promise<boolean>;
  isRetirableScheduleConfirmation?: (messageId: string) => Promise<boolean>;
  classifyRetiredReply?: (
    text: string,
    expiredConfirmation: string,
  ) => Promise<'new' | 'stale' | 'uncertain'>;
  attributeMediaUsage?(client: PoolClient, ids: string[], turnId: string): Promise<void>;
  pair?: (request: ChannelPairingRequest, signal: AbortSignal) => Promise<boolean>;
  activeThread?: (client: PoolClient) => Promise<{ id: string }>;
  activity?: () => Promise<LiveWork[]>;
  commandReply?: (
    command: 'memory' | 'usage',
  ) => Promise<
    (
      client: PoolClient,
      threadId: string | null,
    ) => Promise<{ text: string; attachments: Artifact[]; presentation?: ChannelPresentation }>
  >;
  taskCommand?: (
    client: PoolClient,
    command: 'tasks' | 'status' | 'stop' | 'clear',
    replyToMessageId?: string,
    hasReply?: boolean,
    channel?: string,
  ) => Promise<{
    threadId: string;
    replies: Array<{ text: string; replyToMessageId?: string; presentation?: ChannelPresentation }>;
    afterCommit?: () => Promise<void>;
  }>;
}
interface ChannelIdentity {
  provider: string;
  account_id: string;
  sender_id: string;
  thread_id?: string;
}
interface InboxRow extends ChannelIdentity {
  source_id: string;
  thread_id: string;
  sender_name: string | null;
  provider_reply_id: string | null;
  text: string;
  message_id: string | null;
  attachments: Artifact[];
  conversation_thread_id: string | null;
  media_usage_ids: string[];
}
interface OutboxRow extends ChannelIdentity {
  speaker: string | null;
  message_id: string;
  owner_id: string;
  message_thread_id: string | null;
  thread_id: string;
  text: string;
  attachments: unknown[];
  reply_to_message_id: string | null;
  presentation: ChannelPresentation | null;
  message_presentation: unknown;
  answer_choices: unknown;
  answer_choices_pending: boolean;
  browser_handoff: boolean;
}
const messageSchema = z
  .object({
    channelId: z.string().regex(/^[a-z][a-z0-9_-]{0,50}$/),
    accountId: z.string().min(1),
    senderId: z.string().min(1),
    senderName: z.string().trim().max(120).optional(),
    messageId: z.string().min(1),
    threadId: z.string().min(1),
    text: z.string().trim().max(100_000),
    attachments: z
      .array(
        z.object({
          name: z.string().min(1).max(255),
          mimeType: z.string().min(1).max(200),
          size: z.number().int().nonnegative(),
          voice: z.boolean().optional(),
          source: z.enum(['sticker', 'sticker-preview', 'location', 'contact']).optional(),
          read: z.custom<MessagingAttachment['read']>((value) => typeof value === 'function'),
        }),
      )
      .max(10)
      .optional(),
    sentAt: z.date(),
    replyToMessageId: z.string().min(1).optional(),
    quotesUnknownNod: z.boolean().optional(),
  })
  .refine((message) => Boolean(message.text || message.attachments?.length));
const reactionSchema = z.object({
  channelId: z.string().regex(/^[a-z][a-z0-9_-]{0,50}$/),
  accountId: z.string().min(1).max(256),
  senderId: z.string().min(1).max(256),
  messageId: z.string().min(1).max(256),
  reaction: z.string().max(64).refine(isMessageReaction).nullable(),
});

function conversationChannel(row: ChannelIdentity) {
  const identity = createHash('sha256')
    .update(JSON.stringify([row.account_id, row.sender_id]))
    .digest('hex')
    .slice(0, 32);
  return `${row.provider}:${identity}`;
}

function inboundMessageId(ownerId: string, sourceId: string) {
  const bytes = createHash('sha256')
    .update(JSON.stringify([ownerId, sourceId]))
    .digest();
  bytes[6] = (bytes[6] & 0x0f) | 0x80;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const id = bytes.subarray(0, 16).toString('hex');
  return `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`;
}

async function presentChannelText(
  threadId: string | null,
  input: ChannelPresentation,
  present: ChannelOptions['present'],
) {
  if (!present) throw new Error('Channel presentation is unavailable.');
  const text = z
    .string()
    .trim()
    .min(1)
    .parse(await present(threadId, input));
  const safe = channelText(text);
  if (safe.secureAction || safe.artifact)
    throw new Error('Channel presentation contains a private link.');
  return safe.text;
}

export async function channelReply(
  text: string,
  options: {
    threadId: string | null;
    hasAttachments?: boolean;
    deliversAttachments?: boolean;
    browserHandoff?: boolean;
    present?: ChannelOptions['present'];
    fallbackText?: string;
  },
) {
  const safe = channelText(text);
  const fallback = options.fallbackText ? channelText(options.fallbackText).text : '';
  safe.secureAction ||= options.browserHandoff === true;
  const attachments = options.deliversAttachments
    ? 'pending'
    : options.hasAttachments || safe.artifact
      ? 'in_nod'
      : 'none';
  const needsPresentation =
    safe.secureAction ||
    attachments === 'in_nod' ||
    (attachments === 'pending' && Boolean(safe.text)) ||
    (!safe.text && !fallback && attachments === 'none');
  return needsPresentation
    ? await presentChannelText(
        options.threadId,
        { kind: 'delivery', text: safe.text, attachments, secureAction: safe.secureAction },
        options.present,
      )
    : safe.text || fallback;
}

export async function createChannels(pool: Pool, options: ChannelOptions) {
  const { ownerId } = options;
  let sendFencePool: Pool | undefined;
  const fencePool = () => {
    if (!sendFencePool) {
      sendFencePool = new pg.Pool({
        ...pool.options,
        password: pool.options.password,
        max: 1,
        idleTimeoutMillis: 1000,
      });
      sendFencePool.on('error', (error) => logFailure('database_idle_error', error));
    }
    return sendFencePool;
  };
  let transport = options.transport;
  let channels = transport.channels.map((channel) => ({
    ...channel,
    allowedSenderIds: [...channel.allowedSenderIds],
  }));
  let configuration: Array<{
    provider: string;
    status: MessagingChannel['status'];
    missing: string[];
    available?: boolean;
    error?: string;
  }> = channels.map((channel) => ({
    provider: channel.id,
    status: channel.status,
    missing: channel.missing,
  }));
  function updateConfiguration() {
    for (const channel of transport.channels)
      if (
        channel.error &&
        channel.error !== channels.find((previous) => previous.id === channel.id)?.error
      )
        logRepeatedFailure(
          'channel_connection_failed',
          `${channel.id}:${channel.error}`,
          new MessagingConnectionError(channel.error),
          { provider: channel.id },
        );
    channels = transport.channels.map((channel) => ({
      ...channel,
      allowedSenderIds: [...channel.allowedSenderIds],
    }));
    configuration = channels.map((channel) => ({
      provider: channel.id,
      status: channel.status,
      missing: channel.missing,
      ...(channel.available === undefined ? {} : { available: channel.available }),
      ...(channel.error ? { error: channel.error } : {}),
    }));
    void adoptSignalGroupsLogged();
  }
  await pool.query(`CREATE TABLE IF NOT EXISTS channel_inbox (
    source_id text PRIMARY KEY, provider text NOT NULL, account_id text NOT NULL, sender_id text NOT NULL,
    thread_id text NOT NULL, text text NOT NULL, received_at timestamptz NOT NULL,
    turn_id uuid REFERENCES turns(id), state text NOT NULL DEFAULT 'pending', created_at timestamptz NOT NULL DEFAULT now(),
    message_id uuid, owner_id text NOT NULL, channel text
  );
  CREATE TABLE IF NOT EXISTS channel_outbox (
    message_id uuid PRIMARY KEY, source_id text NOT NULL REFERENCES channel_inbox(source_id),
    state text NOT NULL DEFAULT 'pending', provider_message_id text, reason text,
    created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
  );
  ALTER TABLE channel_inbox ADD COLUMN IF NOT EXISTS provider_reply_id text;
  ALTER TABLE channel_inbox ADD COLUMN IF NOT EXISTS attachments jsonb NOT NULL DEFAULT '[]';
  ALTER TABLE channel_inbox ADD COLUMN IF NOT EXISTS conversation_thread_id uuid;
  ALTER TABLE channel_inbox ADD COLUMN IF NOT EXISTS media_usage_ids text[] NOT NULL DEFAULT '{}';
  ALTER TABLE channel_inbox ADD COLUMN IF NOT EXISTS sender_name text;
  ALTER TABLE channel_outbox ADD COLUMN IF NOT EXISTS provider_message_ids text[] NOT NULL DEFAULT '{}';
  ALTER TABLE channel_outbox ADD COLUMN IF NOT EXISTS approval_delivery text
    CHECK (approval_delivery IN ('buttons','written'));
  ALTER TABLE channel_outbox ADD COLUMN IF NOT EXISTS presentation jsonb;
  ALTER TABLE channel_outbox ADD COLUMN IF NOT EXISTS claim_id uuid;
  ALTER TABLE channel_outbox ADD COLUMN IF NOT EXISTS live_status text;
  CREATE INDEX IF NOT EXISTS channel_inbox_pending ON channel_inbox(state,created_at);
  CREATE INDEX IF NOT EXISTS channel_outbox_pending ON channel_outbox(state,created_at);
  CREATE INDEX IF NOT EXISTS channel_outbox_source ON channel_outbox(source_id);
  CREATE INDEX IF NOT EXISTS channel_inbox_turn ON channel_inbox(turn_id);
  CREATE INDEX IF NOT EXISTS channel_inbox_channel ON channel_inbox(owner_id,channel,state,received_at DESC)`);
  await pool.query(
    `UPDATE channel_outbox o SET
       state=CASE WHEN o.state='sending' THEN 'uncertain' ELSE 'pending' END,
       reason=CASE WHEN o.state='sending' THEN 'interrupted_send' ELSE NULL END,
       claim_id=NULL,updated_at=now()
     FROM channel_inbox i WHERE o.source_id=i.source_id AND i.owner_id=$1
       AND o.state IN ('preparing','sending')`,
    [ownerId],
  );
  let adoptedSignalKey: string | undefined;
  async function signalGroupSource(groupId: string) {
    const channel = channels.find((candidate) => candidate.id === 'signal');
    if (channel?.status !== 'configured' || !channel.accountId) return undefined;
    const sender =
      channel.allowedSenderIds.find((sender) => !sender.startsWith('group.')) ?? channel.accountId;
    const sourceId = `channel:signal:${channel.accountId}:group:${groupId}`;
    await pool.query(
      `INSERT INTO channel_inbox(source_id,provider,account_id,sender_id,thread_id,text,received_at,state,owner_id,channel)
       VALUES($1,'signal',$2,$3,$4,'',now(),'discarded',$5,'signal') ON CONFLICT(source_id) DO NOTHING`,
      [sourceId, channel.accountId, sender, groupId, ownerId],
    );
    return sourceId;
  }
  async function adoptSignalGroups() {
    const channel = channels.find((candidate) => candidate.id === 'signal');
    if (channel?.status !== 'configured' || !channel.accountId) return;
    const key = `${channel.accountId}\u0000${channel.allowedSenderIds.join('\u0000')}`;
    if (key === adoptedSignalKey) return;
    const { rows } = await pool.query<{ group_id: string }>(
      `SELECT group_id FROM bots WHERE owner_id=$1 AND group_id IS NOT NULL AND archived_at IS NULL`,
      [ownerId],
    );
    const groupIds = rows.map((row) => row.group_id);
    adoptedSignalKey = key;
    transport.adoptGroups?.({ channelId: 'signal', groupIds });
    for (const groupId of groupIds) await signalGroupSource(groupId);
  }
  const adoptSignalGroupsLogged = () =>
    adoptSignalGroups().catch((cause) => logFailure('channel_group_adoption_failed', cause));
  void adoptSignalGroupsLogged();
  let closed = false;
  let replacing = false;
  let replacingSettled: Promise<void> = Promise.resolve();
  let running: Promise<void> | undefined;
  let drainRequested = false;
  let lastError: string | null = null;
  let receiving = new AbortController();
  const pendingMedia = new Map<string, Promise<void>>();
  async function saveReply(
    client: PoolClient,
    sourceId: string,
    threadId: string | null,
    reply: {
      text: string;
      attachments?: Artifact[];
      replyToMessageId?: string;
      presentation?: ChannelPresentation;
    },
  ) {
    const replyId = randomUUID();
    await client.query(
      "INSERT INTO messages(id,owner_id,role,text,thread_id,attachments,reply_to_message_id,created_at) VALUES($1,$2,'assistant',$3,$4,$5,$6,clock_timestamp())",
      [
        replyId,
        ownerId,
        reply.text,
        threadId,
        JSON.stringify(reply.attachments ?? []),
        reply.replyToMessageId ?? null,
      ],
    );
    await client.query(
      'INSERT INTO channel_outbox(message_id,source_id,presentation) VALUES($1,$2,$3)',
      [replyId, sourceId, reply.presentation ? JSON.stringify(reply.presentation) : null],
    );
  }

  async function replyWithoutTurn(
    client: PoolClient,
    inbox: ChannelIdentity & {
      sourceId: string;
      threadId: string;
      sentAt: Date | string;
      text: string;
    },
    compose: (
      threadId: string | null,
    ) =>
      | Promise<{ text: string; attachments?: Artifact[]; presentation?: ChannelPresentation }>
      | { text: string; attachments?: Artifact[]; presentation?: ChannelPresentation },
  ) {
    if (closed || replacing || !permitted(inbox)) throw new Error('Channel configuration changed.');
    const receipt = await client.query(
      `INSERT INTO channel_inbox(source_id,provider,account_id,sender_id,thread_id,text,received_at,message_id,state,owner_id,channel)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,'discarded',$9,$10) ON CONFLICT(source_id) DO NOTHING`,
      [
        inbox.sourceId,
        inbox.provider,
        inbox.account_id,
        inbox.sender_id,
        inbox.threadId,
        inbox.text,
        inbox.sentAt,
        inboundMessageId(ownerId, inbox.sourceId),
        ownerId,
        conversationChannel(inbox),
      ],
    );
    if (!receipt.rowCount) return;
    const thread: string | null = options.activeThread
      ? (await options.activeThread(client)).id
      : ((
          await client.query('SELECT id FROM threads WHERE owner_id=$1 AND archived_at IS NULL', [
            ownerId,
          ])
        ).rows[0]?.id ?? null);
    const reply = await compose(thread);
    await saveReply(client, inbox.sourceId, thread, reply);
    if (closed || replacing || !permitted(inbox)) throw new Error('Channel configuration changed.');
  }

  async function acceptReaction(input: InboundReaction, channelId: string) {
    const parsed = reactionSchema.safeParse(input);
    if (!parsed.success || parsed.data.channelId !== channelId || !options.reacted) return;
    const { accountId, senderId, messageId, reaction } = parsed.data;
    const identity = { provider: channelId, account_id: accountId, sender_id: senderId };
    if (closed || replacing || !permitted(identity) || delegated(identity)) return;
    try {
      const target = await pool.query<{ id: string }>(
        `SELECT m.id FROM messages m JOIN threads th ON th.id=m.thread_id
         WHERE m.owner_id=$5 AND th.owner_id=$5 AND th.archived_at IS NULL AND m.role='assistant' AND m.hidden_at IS NULL AND m.id IN (
           SELECT o.message_id FROM channel_outbox o JOIN channel_inbox i ON i.source_id=o.source_id
           WHERE $4=ANY(o.provider_message_ids) AND o.state='sent'
             AND i.provider=$1 AND i.account_id=$2 AND i.sender_id=$3 AND i.owner_id=$5)
         LIMIT 1`,
        [channelId, accountId, senderId, messageId, ownerId],
      );
      if (target.rows[0]) await options.reacted(target.rows[0].id, reaction);
    } catch (cause) {
      logFailure('channel_reaction_failed', cause);
    }
  }

  async function react(messageId: string, reaction: string | null, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const row = (
      await pool.query<ChannelIdentity & { source_id: string; thread_id: string; at: Date }>(
        'SELECT provider,account_id,sender_id,source_id,thread_id,received_at AS at FROM channel_inbox WHERE message_id=$1 AND owner_id=$2',
        [messageId, ownerId],
      )
    ).rows[0];
    if (!row) return 'absent' as const;
    const prefix = `channel:${row.provider}:${row.account_id}:`;
    const replyWindowMs = channels.find((channel) => channel.id === row.provider)?.replyWindowMs;
    if (
      closed ||
      replacing ||
      !transport.react ||
      !permitted(row) ||
      !row.source_id.startsWith(prefix) ||
      (replyWindowMs !== undefined && Date.now() - row.at.getTime() >= replyWindowMs)
    )
      return 'unsupported' as const;
    signal?.throwIfAborted();
    return transport.react({
      channelId: row.provider,
      accountId: row.account_id,
      threadId: row.thread_id,
      messageId: row.source_id.slice(prefix.length),
      reaction,
      signal,
    });
  }

  function permitted(row: ChannelIdentity) {
    updateConfiguration();
    return channels.some(
      (channel) =>
        channel.id === row.provider &&
        channel.status === 'configured' &&
        channel.accountId === row.account_id &&
        (channel.allowedSenderIds.includes(row.sender_id) ||
          Boolean(row.thread_id && channel.groupIds?.includes(row.thread_id))),
    );
  }

  function delegated(row: ChannelIdentity) {
    const owners = channels.find((channel) => channel.id === row.provider)?.ownerSenderIds;
    return Boolean(owners && !owners.includes(row.sender_id));
  }

  function owned(row: ChannelIdentity) {
    updateConfiguration();
    const channel = channels.find((item) => item.id === row.provider);
    if (!channel || channel.status === 'disabled') return false;
    return channel.allowedSenderIds.length && channel.accountId
      ? permitted(row)
      : channel.status === 'setup_required';
  }

  async function recentOwners(client: Pool | PoolClient, handled: boolean) {
    const rows = await client.query<ChannelIdentity & { channel: string; at: Date }>(
      `SELECT provider,account_id,sender_id,channel,max(created_at) AS at FROM channel_inbox
       WHERE owner_id=$1 AND channel IS NOT NULL ${handled ? "AND state<>'pending'" : ''}
       GROUP BY provider,account_id,sender_id,channel ORDER BY max(created_at) DESC LIMIT 20`,
      [ownerId],
    );
    return rows.rows.filter((row) => owned(row) && !delegated(row));
  }

  async function status(client: Pool | PoolClient = pool) {
    const recent = await recentOwners(client, false);
    return configuration.map((channel) => ({
      ...channel,
      ownerLinked: Boolean(
        channels.find((item) => item.id === channel.provider)?.allowedSenderIds.length,
      ),
      lastMessageAt:
        recent.find((row) => row.provider === channel.provider)?.at.toISOString() ?? null,
    }));
  }

  async function ownerChannel(client: Pool | PoolClient = pool) {
    return (await recentOwners(client, true))[0]?.channel ?? 'web';
  }

  async function accept(message: InboundMessage, channelId: string) {
    if (!message.attachments?.length) return acceptMessage(message, channelId);
    const source = `${channelId}:${message.accountId}:${message.messageId}`;
    const existing = pendingMedia.get(source);
    if (existing) return existing;
    if (pendingMedia.size >= 4)
      throw Object.assign(new Error('Channel media is busy. Try again.'), { statusCode: 503 });
    const pending = acceptMessage(message, channelId);
    pendingMedia.set(source, pending);
    try {
      await pending;
    } finally {
      if (pendingMedia.get(source) === pending) pendingMedia.delete(source);
    }
  }

  async function nativeReply(
    identity: { provider: string; account_id: string; sender_id: string },
    threadId: string,
    providerId: string,
  ): Promise<string | undefined> {
    return (
      await pool.query(
        `SELECT o.message_id FROM channel_outbox o JOIN channel_inbox i ON i.source_id=o.source_id
         JOIN messages m ON m.id=o.message_id AND m.owner_id=i.owner_id
         WHERE i.owner_id=$1 AND i.provider=$2 AND i.account_id=$3 AND i.sender_id=$4
           AND i.thread_id=$5 AND $6=ANY(o.provider_message_ids) AND o.state='sent'
         UNION ALL
         SELECT message_id FROM channel_inbox WHERE owner_id=$1 AND provider=$2 AND account_id=$3
           AND sender_id=$4 AND thread_id=$5 AND source_id=$7 AND state='submitted'
         LIMIT 1`,
        [
          ownerId,
          identity.provider,
          identity.account_id,
          identity.sender_id,
          threadId,
          providerId,
          `channel:${identity.provider}:${identity.account_id}:${providerId}`,
        ],
      )
    ).rows[0]?.message_id;
  }

  async function pendingTelegramApproval(database: Pool | PoolClient, messageId: string) {
    const { rows } = await database.query<{
      approval_id: string;
      thread_id: string;
      text: string;
      title: string | null;
      decline: string | null;
    }>(
      `SELECT a.id AS approval_id,m.thread_id,m.text,a.title,a.decline FROM messages m
       JOIN approvals a ON a.confirmation_message_id=m.id AND a.owner_id=m.owner_id
         AND a.thread_id=m.thread_id AND a.turn_id=m.turn_id
       JOIN turns u ON u.id=m.turn_id AND u.owner_id=m.owner_id AND u.thread_id=m.thread_id
       WHERE m.id=$1 AND m.owner_id=$2 AND m.role='assistant' AND m.hidden_at IS NULL
         AND m.attachments='[]'::jsonb AND a.status='pending' AND a.action<>'NOD_vault_allow'
         AND u.status IN ('running','waiting') AND u.handoff_browser_id IS NULL
       LIMIT 1`,
      [messageId, ownerId],
    );
    const approval = rows[0];
    if (approval && channelText(approval.text).text === approval.text.trim()) return approval;
  }

  async function settledTelegramApproval(database: Pool | PoolClient, messageId: string) {
    const row = (
      await database.query<{ status: string; active: boolean }>(
        `SELECT a.status,u.status IN ('running','waiting') AS active FROM approvals a
         JOIN turns u ON u.id=a.turn_id AND u.owner_id=a.owner_id
         WHERE a.confirmation_message_id=$1 AND a.owner_id=$2
         ORDER BY (a.status='pending' AND u.status IN ('running','waiting')) DESC,a.id LIMIT 1`,
        [messageId, ownerId],
      )
    ).rows[0];
    if (!row || (row.status === 'pending' && row.active)) return undefined;
    return row.status === 'pending' || row.status === 'expired'
      ? ('expired' as const)
      : ('answered' as const);
  }

  async function pendingTelegramInteraction(database: Pool | PoolClient, messageId: string) {
    try {
      const { rows } = await database.query<{ id: string; options: Array<{ label: string }> }>(
        `SELECT id,options FROM card_interactions
         WHERE owner_id=$1 AND message_id=$2 AND status='open' AND NOT multiple
         ORDER BY created_at DESC LIMIT 1`,
        [ownerId, messageId],
      );
      const row = rows[0];
      if (!row || !Array.isArray(row.options) || !row.options.length || row.options.length > 6)
        return undefined;
      return row;
    } catch (error) {
      if ((error as { code?: string })?.code === '42P01') return undefined;
      throw error;
    }
  }

  const cardInteractions = createCardInteractions(pool, ownerId);

  async function acceptInteraction(input: InboundInteraction, channelId: string) {
    if (channelId !== 'telegram' || input.channelId !== channelId) return;
    const identity = {
      provider: channelId,
      account_id: input.accountId,
      sender_id: input.senderId,
      thread_id: input.threadId,
    };
    const stop = options.stopSignal?.();
    const signal = stop ? AbortSignal.any([receiving.signal, stop]) : receiving.signal;
    const active = () =>
      !signal.aborted &&
      !options.admission?.paused &&
      !options.admission?.closed &&
      permitted(identity);
    let result: Parameters<InboundInteraction['acknowledge']>[0] = 'unavailable';
    if (active()) {
      result = await transaction<Parameters<InboundInteraction['acknowledge']>[0]>(
        async (client) => {
          const current = await options.activeThread?.(client);
          const row = (
            await client.query<{
              options: Array<{ id: string; label: string }>;
              thread_id: string;
            }>(
              "SELECT options,thread_id FROM card_interactions WHERE id=$1 AND owner_id=$2 AND status='open' FOR UPDATE",
              [input.interactionId, ownerId],
            )
          ).rows[0];
          if (!row || (current && current.id !== row.thread_id) || !active()) return 'unavailable';
          const option = row.options?.[input.optionIndex];
          if (!option) return 'unavailable';
          const outcome = await cardInteractions.selectInteraction(client, input.interactionId, [
            option.id,
          ]);
          if (!outcome.ok) return 'unavailable';
          if (!outcome.alreadySelected) {
            const text = choiceAnswerText(outcome.selected);
            const channel = conversationChannel(identity);
            const sourceId = `interaction:${input.interactionId}:${option.id}`;
            const messageId = randomUUID();
            const turnId = options.acceptInteraction
              ? await options.acceptInteraction(client, {
                  threadId: row.thread_id,
                  sourceId,
                  channel,
                  messageId,
                  replyToMessageId: outcome.interaction.messageId,
                  text,
                  choiceIds: outcome.selected.map((opt) => opt.id),
                  stopSignal: stop,
                })
              : await options.submit(
                  text,
                  sourceId,
                  client,
                  channel,
                  messageId,
                  undefined,
                  outcome.interaction.messageId,
                  undefined,
                  undefined,
                  stop,
                );
            await client.query(
              `INSERT INTO channel_inbox(source_id,provider,account_id,sender_id,thread_id,text,received_at,message_id,state,turn_id,owner_id,channel,conversation_thread_id)
               VALUES($1,$2,$3,$4,$5,$6,now(),$7,'submitted',$8,$9,$10,$11) ON CONFLICT(source_id) DO NOTHING`,
              [
                sourceId,
                channelId,
                input.accountId,
                input.senderId,
                input.threadId,
                text,
                messageId,
                turnId,
                ownerId,
                channel,
                row.thread_id,
              ],
            );
          }
          return 'recorded';
        },
        pool,
        signal,
      ).catch((cause) => {
        logFailure('channel_interaction_failed', cause);
        return 'unavailable' as const;
      });
    }
    await input.acknowledge(result).catch((cause) => {
      logRepeatedFailure('channel_interaction_ack_failed', channelId, cause, {
        provider: channelId,
      });
    });
  }

  async function acceptApproval(input: InboundApproval, channelId: string) {
    if (channelId !== 'telegram' || input.channelId !== channelId) return;
    const identity = {
      provider: channelId,
      account_id: input.accountId,
      sender_id: input.senderId,
      thread_id: input.threadId,
    };
    const stop = options.stopSignal?.();
    const signal = stop ? AbortSignal.any([receiving.signal, stop]) : receiving.signal;
    const messageAccepted = options.messageAccepted?.();
    const active = () =>
      !signal.aborted &&
      !options.admission?.paused &&
      !options.admission?.closed &&
      permitted(identity);
    const record = options.acceptApproval;
    let result: TapResult = 'unavailable';
    if (record && active()) {
      result = await transaction<TapResult>(
        async (client) => {
          const route = [ownerId, input.accountId, input.senderId, input.threadId];
          const { rows } = await client.query<{ message_id: string; state: 'sent' | 'sending' }>(
            `SELECT o.message_id,o.state FROM channel_outbox o JOIN channel_inbox i ON i.source_id=o.source_id
           WHERE i.owner_id=$1 AND i.provider='telegram' AND i.account_id=$2
             AND i.sender_id=$3 AND i.thread_id=$4
             AND ((o.state='sent' AND o.approval_delivery='buttons' AND o.provider_message_ids=ARRAY[$5::text])
               OR (o.state='sending' AND EXISTS (SELECT 1 FROM approvals a
                 WHERE a.confirmation_message_id=o.message_id AND a.owner_id=$1 AND a.status='pending')))
           ORDER BY (o.state='sent') DESC LIMIT 1`,
            [...route, input.messageId],
          );
          const target = rows[0];
          if (!target) return 'unavailable';
          if (target.state === 'sending') return 'retry';
          const current = await options.activeThread?.(client);
          const approval = await pendingTelegramApproval(client, target.message_id);
          if (!approval)
            return (await settledTelegramApproval(client, target.message_id)) ?? 'unavailable';
          if ((current && current.id !== approval.thread_id) || !active()) return 'unavailable';
          const earlier = await client.query(
            `SELECT 1 FROM channel_inbox WHERE owner_id=$1 AND provider='telegram' AND account_id=$2
           AND sender_id=$3 AND thread_id=$4 AND state='pending' LIMIT 1`,
            route,
          );
          if (earlier.rowCount) return 'retry';
          await record(client, {
            threadId: approval.thread_id,
            messageId: target.message_id,
            approvalId: approval.approval_id,
            channel: conversationChannel(identity),
            approved: input.approved,
            label:
              approval.title && approval.decline
                ? input.approved
                  ? approval.title
                  : approval.decline
                : undefined,
            stopSignal: stop,
          });
          return 'recorded';
        },
        pool,
        signal,
      ).catch((cause: unknown) => {
        if (signal.aborted) return 'unavailable' as const;
        if (
          cause &&
          typeof cause === 'object' &&
          'statusCode' in cause &&
          (cause.statusCode === 404 || cause.statusCode === 409)
        )
          return 'unavailable' as const;
        throw cause;
      });
    }
    if (result === 'recorded') {
      try {
        messageAccepted?.(channelId);
      } catch {}
      options.refresh?.();
    }
    await input.acknowledge(result).catch((cause: unknown) => {
      logFailure('channel_approval_acknowledgement_failed', cause);
    });
  }

  async function hiddenReplyTarget(database: Pool | PoolClient, messageId: string) {
    const result = await database.query<{ text: string }>(
      'SELECT text FROM messages WHERE id=$1 AND owner_id=$2 AND hidden_at IS NOT NULL',
      [messageId, ownerId],
    );
    return result.rows[0];
  }

  async function acceptMessage(message: InboundMessage, channelId: string) {
    const receiveSignal = receiving.signal;
    const parsed = messageSchema.safeParse(message);
    const dropped = (reason: string) =>
      logRepeatedFailure('channel_inbound_dropped', `${channelId}:${reason}`, undefined, {
        provider: channelId,
        reason,
      });
    if (!parsed.success || parsed.data.channelId !== channelId) return dropped('invalid_message');
    const { accountId, senderId, messageId, threadId, sentAt, replyToMessageId } = parsed.data;
    let { text } = parsed.data;
    const identity = {
      provider: channelId,
      account_id: accountId,
      sender_id: senderId,
      thread_id: threadId,
    };
    const delegate = delegated(identity);
    if (closed || replacing) return;
    if (!permitted(identity)) return dropped('not_linked');
    let media: Awaited<ReturnType<ChannelMedia['prepare']>> | undefined;
    try {
      if (
        parsed.data.quotesUnknownNod &&
        !(
          await pool.query(
            `SELECT 1 FROM channel_outbox o JOIN channel_inbox i ON i.source_id=o.source_id
             WHERE i.owner_id=$1 AND i.provider=$2 AND $3=ANY(o.provider_message_ids) LIMIT 1`,
            [ownerId, channelId, replyToMessageId],
          )
        ).rowCount
      )
        return dropped('other_nod');
      const sourceId = `channel:${channelId}:${accountId}:${messageId}`;
      const recorded = (
        await pool.query('SELECT state FROM channel_inbox WHERE source_id=$1 AND owner_id=$2', [
          sourceId,
          ownerId,
        ])
      ).rows[0];
      const hasMedia = Boolean(parsed.data.attachments?.length);
      const modelMissingAtIntake = hasMedia && options.modelConfigured?.() === false;
      if (recorded && hasMedia) return;
      const mediaThreadId = hasMedia
        ? (await transaction(async (client) => options.activeThread?.(client), pool))?.id
        : undefined;
      async function currentConversation(client: PoolClient) {
        if (!mediaThreadId || (await options.activeThread?.(client))?.id === mediaThreadId)
          return true;
        await client.query(
          `INSERT INTO channel_inbox(source_id,provider,account_id,sender_id,thread_id,text,received_at,state,owner_id,channel,conversation_thread_id)
           VALUES($1,$2,$3,$4,$5,'',$6,'discarded',$7,$8,$9) ON CONFLICT(source_id) DO NOTHING`,
          [
            sourceId,
            channelId,
            accountId,
            senderId,
            threadId,
            sentAt,
            ownerId,
            conversationChannel(identity),
            mediaThreadId,
          ],
        );
        return false;
      }
      if (closed || replacing || receiveSignal.aborted || !permitted(identity)) return;
      const requestModelSetup = async () => {
        await transaction(async (client) => {
          if (!(await currentConversation(client))) return;
          await replyWithoutTurn(
            client,
            { ...identity, sourceId, threadId, sentAt, text: '' },
            () => ({
              text: `Connect a model service and choose a model in ${appPages['/settings/models']}.`,
            }),
          );
        }, pool);
        options.refresh?.();
      };
      if (
        hasMedia &&
        modelMissingAtIntake &&
        !(
          parsed.data.attachments?.some((file) => file.voice) &&
          (await options.verificationPending?.(conversationChannel(identity)))
        )
      ) {
        await requestModelSetup();
        return;
      }
      if (hasMedia) {
        try {
          if (!options.media) throw new ChannelMediaFailure('unavailable');
          media = await options.media.prepare(
            parsed.data.attachments!,
            AbortSignal.any([receiveSignal, AbortSignal.timeout(120_000)]),
            async () => {
              if (!(await transaction(currentConversation, pool)))
                throw new ChannelMediaFailure('unavailable');
            },
          );
          text = [text, media.text].filter(Boolean).join('\n\n');
          if (text.length > 100_000) throw new ChannelMediaFailure('text_too_long');
        } catch (error) {
          if (closed || replacing || receiveSignal.aborted || !permitted(identity)) return;
          if (error instanceof ChannelMediaFailure && error.cause)
            logFailure('channel_attachment_unavailable', error.cause);
          if (modelMissingAtIntake || options.modelConfigured?.() === false) {
            await requestModelSetup();
            return;
          }
          const caption =
            classifyVerificationReply(parsed.data.text).kind === 'ordinary' &&
            !securityCodeIn(parsed.data.text)
              ? languageText(parsed.data.text)
              : '';
          await transaction(async (client) => {
            if (!(await currentConversation(client))) return;
            return replyWithoutTurn(
              client,
              { ...identity, sourceId, threadId, sentAt, text: '' },
              () => ({
                text: '',
                presentation: {
                  kind: 'media_failure',
                  ...(caption
                    ? { languageMessage: { at: sentAt.toISOString(), text: caption } }
                    : {}),
                  reason: error instanceof ChannelMediaFailure ? error.reason : 'unavailable',
                  ...(error instanceof ChannelMediaFailure && error.fileLimitMb
                    ? { fileLimitMb: error.fileLimitMb }
                    : {}),
                },
              }),
            );
          }, pool);
          options.refresh?.();
          return;
        }
      }
      const verificationReply =
        !delegate &&
        (classifyVerificationReply(text).kind !== 'ordinary' || Boolean(securityCodeIn(text)));
      if (
        recorded &&
        (recorded.state === 'discarded' || !verificationReply || !options.acceptVerification)
      )
        return;
      const acceptedMessageId = inboundMessageId(ownerId, sourceId);
      let verification: Awaited<ReturnType<NonNullable<ChannelOptions['acceptVerification']>>>;
      let ordinaryPersisted = false;
      const persist = async (database: PoolClient, strict = true) => {
        if (closed || replacing || receiveSignal.aborted || !permitted(identity)) {
          if (!strict) return false;
          throw new Error('Channel configuration changed.');
        }
        if (!(await currentConversation(database))) return true;
        let attachments: Artifact[] = [];
        let conversationThreadId: string | undefined;
        if (media && !verification) {
          await database.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [sourceId]);
          if (
            (
              await database.query(
                'SELECT 1 FROM channel_inbox WHERE source_id=$1 AND owner_id=$2',
                [sourceId, ownerId],
              )
            ).rowCount
          )
            return true;
          conversationThreadId = mediaThreadId;
          attachments = await media.save(database, mediaThreadId);
        }
        if (verification?.turnId && media?.usageIds.length)
          await options.attributeMediaUsage?.(database, media.usageIds, verification.turnId);
        await database.query(
          `INSERT INTO channel_inbox(source_id,provider,account_id,sender_id,thread_id,text,received_at,message_id,state,turn_id,owner_id,channel,provider_reply_id,attachments,conversation_thread_id,media_usage_ids,sender_name)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) ON CONFLICT(source_id) DO NOTHING`,
          [
            sourceId,
            channelId,
            accountId,
            senderId,
            threadId,
            verification ? (verification.messageText ?? '') : text,
            sentAt,
            acceptedMessageId,
            verification ? 'submitted' : 'pending',
            verification?.turnId ?? null,
            ownerId,
            conversationChannel(identity),
            replyToMessageId ?? null,
            JSON.stringify(attachments),
            conversationThreadId ?? null,
            media?.usageIds ?? [],
            parsed.data.senderName ?? null,
          ],
        );
        if (strict && (closed || replacing || receiveSignal.aborted || !permitted(identity)))
          throw new Error('Channel configuration changed.');
        return true;
      };
      const commandReply = options.commandReply;
      const command = replyCommand.exec(text.trim())?.[1]?.toLowerCase();
      if (command && commandReply && !hasMedia && !delegate) {
        const name = command === 'usage' ? 'usage' : 'memory';
        if (closed || replacing || receiveSignal.aborted || !permitted(identity))
          throw new Error('Channel configuration changed.');
        const existing = await pool.query(
          'SELECT 1 FROM channel_inbox WHERE source_id=$1 AND owner_id=$2',
          [sourceId, ownerId],
        );
        if (!existing.rowCount) {
          const compose = await commandReply(name);
          await transaction(
            (client) =>
              replyWithoutTurn(
                client,
                { ...identity, sourceId, threadId, sentAt, text },
                (thread) => compose(client, thread),
              ),
            pool,
          );
        }
        options.refresh?.();
        void drain();
        return;
      }
      if (verificationReply && options.acceptVerification) {
        try {
          const target = replyToMessageId
            ? await nativeReply(identity, threadId, replyToMessageId)
            : undefined;
          if (replyToMessageId && !target)
            throw Object.assign(new Error('The verification reply is unavailable.'), {
              statusCode: 409,
            });
          verification = await options.acceptVerification(text, {
            clientMessageId: acceptedMessageId,
            channel: conversationChannel(identity),
            ...(mediaThreadId ? { threadId: mediaThreadId } : {}),
            ...(target ? { replyToMessageId: target } : {}),
            ...(recorded ? { receiptOnly: true } : {}),
            persistOrdinary: async (client) => {
              if (
                recorded ||
                (hasMedia && (modelMissingAtIntake || options.modelConfigured?.() === false))
              )
                return;
              await persist(client);
              ordinaryPersisted = true;
            },
          });
        } catch (cause) {
          const conflict =
            cause instanceof Error && 'statusCode' in cause && cause.statusCode === 409;
          if (!conflict) throw cause;
          if (recorded) return;
          if (hasMedia && (modelMissingAtIntake || options.modelConfigured?.() === false)) {
            await requestModelSetup();
            return;
          }
          await transaction(async (client) => {
            if (!(await currentConversation(client))) return;
            return replyWithoutTurn(
              client,
              { ...identity, sourceId, threadId, sentAt, text: '' },
              () => ({ text: '', presentation: { kind: 'verification_refused' } }),
            );
          }, pool);
          return;
        }
      }
      if (recorded) return;
      if (
        !verification &&
        !ordinaryPersisted &&
        hasMedia &&
        (modelMissingAtIntake || options.modelConfigured?.() === false)
      ) {
        await requestModelSetup();
        return;
      }
      if (!ordinaryPersisted) await transaction(persist, pool);
    } catch (cause) {
      logFailure('channel_accept_failed', cause);
      throw Object.assign(new Error('Channel processing is temporarily unavailable. Try again.'), {
        statusCode: 503,
      });
    } finally {
      await media?.dispose().catch((error) => logFailure('channel_media_cleanup_failed', error));
    }
  }

  async function completePairing(request: ChannelPairingRequest) {
    if (closed || !options.pair) return;
    const current = transport;
    try {
      if (!(await options.pair(request, receiving.signal))) return;
    } catch (cause) {
      logFailure('channel_pairing_failed', cause);
      throw Object.assign(new Error('Channel processing is temporarily unavailable. Try again.'), {
        statusCode: 503,
      });
    }
    if (closed || replacing || transport !== current) return;
    transport.link?.(request);
    updateConfiguration();
    await announcePairing(request).catch((cause) =>
      logFailure('channel_pairing_notice_failed', cause),
    );
  }

  async function announcePairing(request: ChannelPairingRequest) {
    const identity = {
      provider: request.channelId,
      account_id: request.accountId,
      sender_id: request.senderId,
    };
    await transaction(
      (client) =>
        replyWithoutTurn(
          client,
          {
            ...identity,
            sourceId: `channel:${request.channelId}:${request.accountId}:${request.messageId}`,
            threadId: request.threadId,
            sentAt: request.sentAt,
            text: '',
          },
          () => ({ text: '', presentation: { kind: 'paired', channel: request.channelId } }),
        ),
      pool,
    );
    void drain();
  }

  async function inboxStep() {
    if (closed || replacing) return false;
    const pending = (
      await pool.query<InboxRow>(
        "SELECT * FROM channel_inbox WHERE state='pending' AND owner_id=$1 ORDER BY created_at LIMIT 1",
        [ownerId],
      )
    ).rows[0];
    if (!pending) return false;
    const stopSignal = options.stopSignal?.();
    const messageAccepted = options.messageAccepted?.();
    const channel = conversationChannel(pending);
    if (closed || replacing) return false;
    const permittedBeforeAnswer = permitted(pending);
    const delegate = delegated(pending);
    const latestOutbox = async (database: Pick<Pool, 'query'>) =>
      (
        await database.query<{ id: string | null; bot: boolean }>(
          `WITH latest AS (
      SELECT o.message_id,o.updated_at FROM channel_outbox o JOIN channel_inbox i ON i.source_id=o.source_id
      WHERE i.owner_id=$1 AND i.channel=$2 AND i.thread_id=$3 AND o.state='sent'
        AND o.updated_at<=(SELECT created_at FROM channel_inbox WHERE source_id=$4 AND owner_id=$1)
      ORDER BY o.updated_at DESC LIMIT 1)
      SELECT CASE WHEN m.hidden_at IS NULL AND ${activeRelaySql}
        AND ${waitingTurnSql('u', 'question')} AND u.handoff_browser_id IS NULL
        AND NOT EXISTS(SELECT 1 FROM channel_inbox i WHERE i.owner_id=$1 AND i.channel=$2 AND i.thread_id=$3 AND i.state='submitted' AND i.created_at>l.updated_at)
        THEN m.id END AS id,
        m.bot_id IS NOT NULL AS bot
      FROM latest l JOIN messages m ON m.id=l.message_id AND m.owner_id=$1
      LEFT JOIN turns u ON u.id=m.turn_id AND u.owner_id=m.owner_id
      LEFT JOIN tasks t ON t.id=u.task_id AND t.owner_id=u.owner_id`,
          [ownerId, channel, pending.thread_id, pending.source_id],
        )
      ).rows[0];
    const implicit =
      !pending.provider_reply_id &&
      !taskCommand.test(pending.text.trim()) &&
      !/(?:^|\s)@/u.test(pending.text);
    const latest = !pending.provider_reply_id ? await latestOutbox(pool) : undefined;
    const replyToMessageId = pending.provider_reply_id
      ? await nativeReply(pending, pending.thread_id, pending.provider_reply_id)
      : implicit
        ? (latest?.id ?? undefined)
        : undefined;
    const hiddenBeforeAnswer = replyToMessageId
      ? await hiddenReplyTarget(pool, replyToMessageId)
      : undefined;
    const retiredBeforeAnswer =
      hiddenBeforeAnswer && replyToMessageId && options.isRetirableScheduleConfirmation
        ? await options.isRetirableScheduleConfirmation(replyToMessageId)
        : false;
    const command =
      !pending.attachments?.length && options.taskCommand && !delegate
        ? (taskCommand.exec(pending.text.trim())?.[1]?.toLowerCase() as
            'tasks' | 'status' | 'stop' | 'clear' | undefined)
        : undefined;
    const retiredAnswer =
      permittedBeforeAnswer && retiredBeforeAnswer && hiddenBeforeAnswer && !command
        ? ((await options
            .classifyRetiredReply?.(pending.text, hiddenBeforeAnswer.text)
            .catch(() => 'uncertain' as const)) ?? 'uncertain')
        : undefined;
    const answer =
      !permittedBeforeAnswer ||
      delegate ||
      hiddenBeforeAnswer ||
      command ||
      pending.attachments?.length ||
      (pending.provider_reply_id && !replyToMessageId) ||
      (!replyToMessageId && latest?.bot)
        ? undefined
        : await options.answer?.(pending.text, channel, replyToMessageId).catch(() => undefined);
    let afterCommit: (() => Promise<void>) | undefined;
    const replyTargetChanged = Symbol('reply target changed');
    const submitted = await transaction(async (client) => {
      const result = await client.query<InboxRow>(
        "SELECT * FROM channel_inbox WHERE state='pending' AND source_id=$1 AND owner_id=$2 FOR UPDATE SKIP LOCKED",
        [pending.source_id, ownerId],
      );
      const row = result.rows[0];
      if (!row) return;
      const currentThread = row.conversation_thread_id
        ? await options.activeThread?.(client)
        : undefined;
      if (
        !permitted(row) ||
        (row.conversation_thread_id && currentThread?.id !== row.conversation_thread_id) ||
        (row.provider === 'signal' &&
          (
            await client.query(
              'SELECT 1 FROM bots WHERE owner_id=$1 AND group_id=$2 AND archived_at IS NOT NULL',
              [ownerId, row.thread_id],
            )
          ).rowCount)
      ) {
        await client.query(
          "UPDATE channel_inbox SET state='discarded' WHERE source_id=$1 AND owner_id=$2",
          [row.source_id, ownerId],
        );
        return false;
      }
      const hiddenNow = replyToMessageId
        ? await hiddenReplyTarget(client, replyToMessageId)
        : undefined;
      if (Boolean(hiddenNow) !== Boolean(hiddenBeforeAnswer)) throw replyTargetChanged;
      if (implicit && replyToMessageId && replyToMessageId !== (await latestOutbox(client))?.id)
        throw replyTargetChanged;
      if (!replyToMessageId && answer && (await latestOutbox(client))?.bot)
        throw replyTargetChanged;
      if (hiddenNow && retiredBeforeAnswer && !command && retiredAnswer === 'uncertain') {
        const threadId =
          currentThread?.id ??
          (options.activeThread
            ? (await options.activeThread(client)).id
            : ((
                await client.query(
                  'SELECT id FROM threads WHERE owner_id=$1 AND archived_at IS NULL',
                  [ownerId],
                )
              ).rows[0]?.id ?? null));
        await saveReply(client, row.source_id, threadId, {
          text: 'That confirmation has expired. Please send your request again as a new message.',
        });
        await client.query(
          "UPDATE channel_inbox SET state='submitted',channel=$3 WHERE source_id=$1 AND owner_id=$2",
          [row.source_id, ownerId, channel],
        );
        return true;
      }
      if (hiddenNow && (!retiredBeforeAnswer || (!command && retiredAnswer !== 'new'))) {
        await client.query(
          "UPDATE channel_inbox SET state='discarded' WHERE source_id=$1 AND owner_id=$2",
          [row.source_id, ownerId],
        );
        return true;
      }
      if (command) {
        if (replyToMessageId) {
          const target = await client.query(
            'SELECT hidden_at FROM messages WHERE id=$1 AND owner_id=$2 FOR SHARE',
            [replyToMessageId, ownerId],
          );
          if (target.rows[0]?.hidden_at && !retiredBeforeAnswer) throw replyTargetChanged;
        }
        const reply = await options.taskCommand!(
          client,
          command,
          retiredBeforeAnswer ? undefined : replyToMessageId,
          retiredBeforeAnswer ? command === 'stop' : Boolean(row.provider_reply_id),
          channel,
        );
        for (const message of reply.replies)
          await saveReply(client, row.source_id, reply.threadId, message);
        await client.query(
          "UPDATE channel_inbox SET state='submitted',channel=$3 WHERE source_id=$1 AND owner_id=$2",
          [row.source_id, ownerId, channel],
        );
        afterCommit = reply.afterCommit;
        return true;
      }
      const messageId = row.message_id ?? randomUUID();
      let inserted = false;
      const turnId = await options.submit(
        row.text,
        row.source_id,
        client,
        channel,
        messageId,
        retiredBeforeAnswer ? undefined : answer,
        retiredBeforeAnswer ? undefined : replyToMessageId,
        row.attachments ?? [],
        () => {
          inserted = true;
        },
        stopSignal,
        delegate
          ? { sender: row.sender_id, ...(row.sender_name ? { name: row.sender_name } : {}) }
          : undefined,
      );
      await options.attributeMediaUsage?.(client, row.media_usage_ids ?? [], turnId);
      await client.query(
        "UPDATE channel_inbox SET state='submitted',turn_id=$2,message_id=$3,channel=$5 WHERE source_id=$1 AND owner_id=$4",
        [row.source_id, turnId, messageId, ownerId, channel],
      );
      return { acceptedChannel: inserted ? row.provider : undefined };
    }, pool).catch(async (cause) => {
      if (cause === replyTargetChanged) return true;
      if (
        retiredBeforeAnswer ||
        !replyToMessageId ||
        !(cause instanceof Error) ||
        !('statusCode' in cause) ||
        cause.statusCode !== 404
      )
        throw cause;
      if (!(await hiddenReplyTarget(pool, replyToMessageId))) throw cause;
      return true;
    });
    if (submitted === undefined) return false;
    if (submitted && typeof submitted !== 'boolean' && submitted.acceptedChannel) {
      try {
        messageAccepted?.(submitted.acceptedChannel);
      } catch {}
    }
    await afterCommit?.();
    if (submitted) options.refresh?.();
    return true;
  }

  async function enqueueOutbox() {
    await pool.query(
      `INSERT INTO channel_outbox(message_id,source_id)
      SELECT DISTINCT ON (m.id) m.id,i.source_id FROM messages m
      JOIN turns u ON u.id=m.turn_id AND u.owner_id=m.owner_id
      JOIN tasks t ON t.id=u.task_id AND t.owner_id=u.owner_id
      JOIN messages ack ON ack.id=t.main_message_id AND ack.owner_id=t.owner_id
      JOIN turns origin ON origin.id=ack.turn_id AND origin.owner_id=t.owner_id
      JOIN channel_inbox i ON i.owner_id=t.owner_id AND i.state='submitted' AND (
        (u.channel<>'web' AND i.channel=u.channel AND i.created_at<=m.created_at AND (u.channel_source_id IS NULL OR i.source_id=u.channel_source_id))
        OR (u.channel='web' AND origin.channel<>'web' AND i.channel=origin.channel AND i.created_at<=m.created_at AND (origin.channel_source_id IS NULL OR i.source_id=origin.channel_source_id))
      )
      WHERE m.owner_id=$1 AND m.role='assistant' AND m.hidden_at IS NULL
        AND (m.speaker_bot_id=t.bot_id OR (${activeRelaySql} AND NOT m.quiet AND u.status IN ('waiting','failed')
        AND m.id=(SELECT q.id FROM messages q WHERE q.turn_id=u.id AND q.owner_id=u.owner_id AND q.role='assistant' ORDER BY q.created_at DESC,q.id DESC LIMIT 1)))
        AND NOT EXISTS(SELECT 1 FROM channel_outbox o WHERE o.message_id=m.id)
        ORDER BY m.id,(i.turn_id IS NOT DISTINCT FROM m.turn_id) DESC,i.received_at DESC,i.source_id ON CONFLICT(message_id) DO NOTHING`,
      [ownerId],
    );
    await pool.query(
      `INSERT INTO channel_outbox(message_id,source_id)
      SELECT DISTINCT ON (m.id) m.id,i.source_id FROM messages m
      JOIN turns u ON u.id=m.turn_id AND u.owner_id=m.owner_id
      JOIN channel_inbox i ON i.channel=u.channel AND i.owner_id=m.owner_id AND i.created_at<=m.created_at
        AND (u.channel_source_id IS NULL OR i.source_id=u.channel_source_id)
      WHERE m.role='assistant' AND m.owner_id=$1 AND m.hidden_at IS NULL AND i.state<>'pending' AND u.channel<>'web'
        AND (m.bot_id IS NULL OR ${ownGroupSql('m', 'i')}) AND m.speaker_bot_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM channel_outbox q WHERE q.message_id=m.id)
      ORDER BY m.id,(i.turn_id IS NOT DISTINCT FROM m.turn_id) DESC,i.received_at DESC,i.source_id
      ON CONFLICT(message_id) DO NOTHING`,
      [ownerId],
    );
    const approvals = Boolean(
      (await pool.query("SELECT to_regclass('approvals') AS name")).rows[0]?.name,
    );
    await pool.query(
      `INSERT INTO channel_outbox(message_id,source_id)
      SELECT DISTINCT ON (m.id) m.id,i.source_id FROM messages m
      JOIN turns u ON u.id=m.turn_id AND u.owner_id=m.owner_id AND u.channel='web'
      CROSS JOIN LATERAL (SELECT lu.channel FROM messages lm
          JOIN turns lu ON lu.id=lm.turn_id AND lu.owner_id=lm.owner_id
          WHERE lm.owner_id=m.owner_id AND lm.thread_id=m.thread_id AND lm.role='user'
            AND lm.bot_id IS NULL AND lm.delegate IS NULL AND lm.created_at<=m.created_at
          ORDER BY lm.created_at DESC,lm.id DESC LIMIT 1) owner
      JOIN channel_inbox i ON i.channel=owner.channel AND i.owner_id=m.owner_id AND i.created_at<=m.created_at
      WHERE m.role='assistant' AND m.owner_id=$1 AND m.hidden_at IS NULL AND i.state='submitted'
        AND owner.channel<>'web' AND m.bot_id IS NULL
        AND (m.id IN (SELECT q.id FROM turns u CROSS JOIN LATERAL (SELECT q.id FROM messages q
              WHERE q.turn_id=u.id AND q.owner_id=u.owner_id AND q.role='assistant'
              ORDER BY q.created_at DESC,q.id DESC LIMIT 1) q
            WHERE u.owner_id=$1 AND u.thread_id IN (SELECT th.id FROM threads th
                WHERE th.owner_id=$1 AND th.archived_at IS NULL)
              AND u.status='waiting' AND u.waiting_reason='question' AND u.handoff_browser_id IS NULL
              AND u.channel='web' AND NOT ${laterSupersedingTurnSql})${
                approvals
                  ? ` OR m.id IN (SELECT a.confirmation_message_id FROM approvals a
              WHERE a.owner_id=$1 AND a.status='pending')`
                  : ''
              })
        AND NOT EXISTS (SELECT 1 FROM channel_outbox q WHERE q.message_id=m.id)
      ORDER BY m.id,i.received_at DESC,i.source_id
      ON CONFLICT(message_id) DO NOTHING`,
      [ownerId],
    );
    await pool.query(
      `INSERT INTO channel_outbox(message_id,source_id)
      SELECT m.id,a.source_id FROM messages m
      JOIN bots b ON b.id=m.bot_id AND b.owner_id=m.owner_id AND b.group_id IS NOT NULL AND b.archived_at IS NULL
      JOIN turns u ON u.id=m.turn_id AND u.owner_id=m.owner_id
      JOIN tasks t ON t.id=u.task_id AND t.owner_id=u.owner_id
      CROSS JOIN LATERAL (SELECT i.source_id FROM channel_inbox i
          WHERE i.owner_id=m.owner_id AND i.channel='signal' AND i.thread_id=b.group_id
          ORDER BY (i.state='discarded'),i.received_at DESC,i.source_id LIMIT 1) a
      WHERE m.owner_id=$1 AND m.role='assistant' AND m.hidden_at IS NULL
        AND ${activeRelaySql} AND NOT m.quiet AND u.status IN ('waiting','failed')
        AND m.id=(SELECT q.id FROM messages q WHERE q.turn_id=u.id AND q.owner_id=u.owner_id AND q.role='assistant' ORDER BY q.created_at DESC,q.id DESC LIMIT 1)
        AND NOT EXISTS(SELECT 1 FROM channel_outbox o WHERE o.message_id=m.id)
      ON CONFLICT(message_id) DO NOTHING`,
      [ownerId],
    );
  }

  async function currentMessage(
    row: OutboxRow,
    claimId: string,
    state: 'preparing' | 'sending',
    database: Pool | PoolClient = pool,
  ) {
    const result = await database.query(
      `SELECT 1 FROM messages m JOIN channel_outbox o ON o.message_id=m.id
       WHERE m.id=$1 AND m.owner_id=$2 AND m.hidden_at IS NULL AND o.claim_id=$4 AND o.state=$5
       AND m.thread_id IS NOT DISTINCT FROM $3::uuid
       AND (m.bot_id IS NULL OR EXISTS (
         SELECT 1 FROM turns u JOIN tasks t ON t.id=u.task_id AND t.owner_id=u.owner_id
         WHERE u.id=m.turn_id AND u.owner_id=m.owner_id
           AND u.status IN ('waiting','failed') AND ${activeRelaySql})
         OR EXISTS (SELECT 1 FROM channel_inbox i WHERE i.source_id=o.source_id AND i.owner_id=m.owner_id
           AND ${ownGroupSql('m', 'i')}))
       AND (m.answer_choices IS NULL OR ${pendingAnswerChoicesSql})
       AND (m.thread_id IS NULL OR EXISTS (
         SELECT 1 FROM threads th WHERE th.id=m.thread_id AND th.owner_id=$2 AND th.archived_at IS NULL FOR SHARE))`,
      [row.message_id, ownerId, row.message_thread_id, claimId, state],
    );
    return Boolean(result.rowCount);
  }

  async function outboxStep() {
    if (closed || replacing) return false;
    updateConfiguration();
    const unavailable = channels
      .filter((channel) => channel.available === false)
      .map((channel) => channel.id);
    const claimId = randomUUID();
    const result = await pool.query<OutboxRow>(
      `WITH claimed AS (
      UPDATE channel_outbox SET state='preparing',claim_id=$2,updated_at=now() WHERE message_id=(
        SELECT o.message_id FROM channel_outbox o JOIN channel_inbox i ON i.source_id=o.source_id JOIN messages m ON m.id=o.message_id WHERE o.state='pending' AND i.owner_id=$1 AND m.owner_id=$1 AND NOT(i.provider=ANY($3::text[])) ORDER BY m.created_at,m.id FOR UPDATE OF o SKIP LOCKED LIMIT 1
      ) RETURNING message_id,source_id,presentation
    ) SELECT c.message_id,m.owner_id,m.thread_id AS message_thread_id,i.provider,i.account_id,i.sender_id,i.thread_id,m.text,m.attachments,m.reply_to_message_id,c.presentation,m.presentation AS message_presentation,m.answer_choices,(${pendingAnswerChoicesSql}) AS answer_choices_pending,
      (SELECT b.name FROM bots b WHERE b.id=COALESCE(m.speaker_bot_id,m.bot_id) AND b.owner_id=m.owner_id
        AND b.group_id IS DISTINCT FROM i.thread_id) AS speaker,
      EXISTS (SELECT 1 FROM turns u WHERE u.id=m.turn_id AND u.owner_id=m.owner_id AND u.handoff_browser_id IS NOT NULL
        AND m.id=(SELECT id FROM messages WHERE turn_id=u.id AND owner_id=u.owner_id AND role='assistant' ORDER BY created_at DESC,id DESC LIMIT 1)) AS browser_handoff
      FROM claimed c JOIN channel_inbox i ON i.source_id=c.source_id JOIN messages m ON m.id=c.message_id`,
      [ownerId, claimId, unavailable],
    );
    const row = result.rows[0];
    if (!row) return false;
    const block = (
      reason: string,
      state: 'preparing' | 'sending' = 'preparing',
      database: Pool | PoolClient = pool,
    ) =>
      database.query(
        `UPDATE channel_outbox SET state='blocked',reason=$2,claim_id=NULL,updated_at=now()
         WHERE message_id=$1 AND claim_id=$3 AND state=$4`,
        [row.message_id, reason, claimId, state],
      );
    let reason: string | null =
      row.owner_id !== ownerId
        ? 'message_owner_changed'
        : row.answer_choices && !row.answer_choices_pending
          ? 'question_closed'
          : permitted(row)
            ? null
            : 'channel_access_changed';
    const replyWindowMs = channels.find((channel) => channel.id === row.provider)?.replyWindowMs;
    if (!reason && replyWindowMs !== undefined) {
      const latest = await pool.query(
        `SELECT max(received_at) AS at FROM channel_inbox
        WHERE provider=$1 AND account_id=$2 AND sender_id=$3 AND owner_id=$4`,
        [row.provider, row.account_id, row.sender_id, ownerId],
      );
      if (
        !latest.rows[0]?.at ||
        Date.now() - new Date(latest.rows[0].at).getTime() >= replyWindowMs
      )
        reason = 'reply_window_closed';
    }
    if (reason) {
      await block(reason);
      return true;
    }
    if (!(await currentMessage(row, claimId, 'preparing'))) {
      await block('message_changed');
      return true;
    }
    let attachments: MessagingAttachment[] | undefined;
    const canDeliverAttachments = channels.find(
      (channel) => channel.id === row.provider,
    )?.supportsAttachments;
    if (row.attachments?.length) {
      try {
        const requested = z
          .array(z.object({ id: z.uuid() }))
          .min(1)
          .parse(row.attachments);
        const unique = [...new Map(requested.map((item) => [item.id, item])).values()];
        if (!options.resolveAttachments || !row.message_thread_id)
          throw new Error('Attachment delivery is unavailable.');
        const resolved = await options.resolveAttachments(
          row.message_thread_id,
          unique.map(({ id }) => id),
        );
        if (resolved.length !== unique.length)
          throw new Error('Attachment delivery is unavailable.');
        if (canDeliverAttachments) attachments = resolved;
      } catch (cause) {
        logFailure('channel_attachment_unavailable', cause);
        attachments = undefined;
      }
    }
    let text: string;
    let generated: string | undefined;
    try {
      if (row.presentation && !row.text.trim()) {
        const input =
          row.presentation.kind === 'command'
            ? {
                ...row.presentation,
                attachments: attachments
                  ? ('pending' as const)
                  : row.attachments?.length
                    ? ('in_nod' as const)
                    : ('none' as const),
              }
            : row.presentation;
        generated = await presentChannelText(row.message_thread_id, input, options.present);
      }
      const visual = presentationSchema.safeParse(row.message_presentation);
      const fallback = visual.success ? channelText(presentationText(visual.data)).text : '';
      const choices = answerChoicesSchema.safeParse(row.answer_choices);
      const question = generated ?? row.text;
      text = await channelReply(
        choices.success ? questionWithChoices(question, choices.data) : question,
        {
          threadId: row.message_thread_id,
          hasAttachments: !row.presentation && Boolean(row.attachments?.length),
          deliversAttachments: !row.presentation && Boolean(attachments),
          browserHandoff: row.browser_handoff,
          present: options.present,
          fallbackText: fallback,
        },
      );
      if (fallback && text !== fallback) text = [text, fallback].filter(Boolean).join('\n\n');
    } catch (cause) {
      logFailure('channel_presentation_failed', cause);
      await block('presentation_unavailable');
      return true;
    }
    if (generated && !closed && !replacing && permitted(row)) {
      const saved = await transaction(async (client) => {
        const current = await client.query(
          `SELECT 1 FROM channel_outbox WHERE message_id=$1 AND claim_id=$2
           AND state='preparing' FOR UPDATE`,
          [row.message_id, claimId],
        );
        if (!current.rowCount) return false;
        const result = await client.query(
          `UPDATE messages m SET text=$2 WHERE m.id=$1 AND m.owner_id=$3 AND m.hidden_at IS NULL
           AND (m.thread_id IS NULL OR EXISTS (
             SELECT 1 FROM threads th WHERE th.id=m.thread_id AND th.owner_id=$3 AND th.archived_at IS NULL))`,
          [row.message_id, generated, ownerId],
        );
        return Boolean(result.rowCount);
      }, pool);
      if (!saved) {
        await block('thread_changed');
        return true;
      }
      options.refresh?.();
    }
    if (closed || replacing || !permitted(row)) {
      await block('channel_access_changed');
      return true;
    }
    const sending = await transaction(async (client) => {
      const result = await client.query(
        `UPDATE channel_outbox o SET state='sending',updated_at=now() FROM messages m
         WHERE o.message_id=$1 AND o.claim_id=$2 AND o.state='preparing'
           AND m.id=o.message_id AND m.owner_id=$3 AND m.hidden_at IS NULL
           AND m.thread_id IS NOT DISTINCT FROM $4::uuid
           AND (m.thread_id IS NULL OR EXISTS (
             SELECT 1 FROM threads th WHERE th.id=m.thread_id AND th.owner_id=$3 AND th.archived_at IS NULL))
         RETURNING o.message_id`,
        [row.message_id, claimId, ownerId, row.message_thread_id],
      );
      if (!result.rowCount) {
        await block('thread_changed', 'preparing', client);
        return false;
      }
      if (!(await currentMessage(row, claimId, 'sending', client))) {
        await block('thread_changed', 'sending', client);
        return false;
      }
      if (closed || replacing || !permitted(row)) {
        await block('channel_access_changed', 'sending', client);
        return false;
      }
      return true;
    }, pool);
    if (!sending) return true;
    if (closed || replacing || !permitted(row)) {
      await block('channel_access_changed', 'sending');
      return true;
    }
    let postStarted = false;
    try {
      const target = row.reply_to_message_id
        ? ((
            await pool.query(
              `SELECT o.provider_message_id,m.text FROM channel_outbox o JOIN channel_inbox i ON i.source_id=o.source_id JOIN messages m ON m.id=o.message_id AND m.owner_id=i.owner_id AND m.hidden_at IS NULL
         WHERE o.message_id=$1 AND o.state='sent' AND i.owner_id=$2 AND i.provider=$3 AND i.account_id=$4 AND i.sender_id=$5 AND i.thread_id=$6`,
              [
                row.reply_to_message_id,
                ownerId,
                row.provider,
                row.account_id,
                row.sender_id,
                row.thread_id,
              ],
            )
          ).rows[0] as { provider_message_id: string; text: string } | undefined)
        : undefined;
      const approval =
        row.provider === 'telegram' &&
        options.acceptApproval &&
        text === row.text.trim() &&
        (await pendingTelegramApproval(pool, row.message_id));
      const interaction =
        row.provider === 'telegram' && !approval
          ? await pendingTelegramInteraction(pool, row.message_id)
          : undefined;
      const post = (database: Pool | PoolClient) => {
        if (channels.find((channel) => channel.id === row.provider)?.available === false)
          return null;
        const input = {
          ...(target
            ? {
                replyToMessageId: target.provider_message_id,
                ...(row.provider === 'whatsapp'
                  ? { replyToText: channelText(target.text).text }
                  : {}),
              }
            : {}),
          channelId: row.provider,
          accountId: row.account_id,
          threadId: row.thread_id,
          text: row.speaker ? `From ${row.speaker} - ${text}` : text,
          ...(approval
            ? {
                approval:
                  approval.title && approval.decline
                    ? { approve: approval.title, decline: approval.decline }
                    : { approve: 'Approve', decline: 'Cancel' },
              }
            : {}),
          ...(interaction ? { interaction } : {}),
          ...(attachments
            ? {
                attachments,
                attachmentFailure: async (files: { name: string; reason?: string }[]) => {
                  const notice = await presentChannelText(
                    row.message_thread_id,
                    {
                      kind: 'delivery',
                      text: '',
                      attachments: 'in_nod',
                      secureAction: false,
                      files: files.map(({ name }) => channelText(name).text),
                    },
                    options.present,
                  );
                  if (
                    !(await currentMessage(row, claimId, 'sending', database)) ||
                    closed ||
                    replacing ||
                    !permitted(row)
                  )
                    return undefined;
                  return [
                    notice,
                    ...files.flatMap(({ name, reason }) =>
                      reason ? [channelText(`${name}: ${reason}`).text] : [],
                    ),
                  ].join('\n\n');
                },
              }
            : {}),
        };
        postStarted = true;
        return transport.post(input);
      };
      const sent = (await options.isRetirableScheduleConfirmation?.(row.message_id))
        ? await transaction(async (client) => {
            const visible = await client.query(
              'SELECT 1 FROM messages WHERE id=$1 AND owner_id=$2 AND hidden_at IS NULL FOR SHARE',
              [row.message_id, ownerId],
            );
            if (
              !visible.rowCount ||
              !(await currentMessage(row, claimId, 'sending', client)) ||
              closed ||
              replacing ||
              !permitted(row)
            )
              return undefined;
            return post(client);
          }, fencePool())
        : (await currentMessage(row, claimId, 'sending')) && !closed && !replacing && permitted(row)
          ? await post(pool)
          : undefined;
      if (sent === null && !postStarted) {
        await pool.query(
          `UPDATE channel_outbox SET state='pending',claim_id=NULL,updated_at=now()
           WHERE message_id=$1 AND claim_id=$2 AND state='sending'`,
          [row.message_id, claimId],
        );
        return true;
      }
      if (!sent) {
        await block('message_changed', 'sending');
        return true;
      }
      await pool.query(
        `WITH sent AS (UPDATE channel_outbox SET state='sent',provider_message_id=$2,provider_message_ids=$3,approval_delivery=$5,claim_id=NULL,updated_at=now()
           WHERE message_id=$1 AND claim_id=$4 AND state='sending' RETURNING message_id)
         UPDATE messages m SET delivered_channel=$6 FROM sent WHERE m.id=sent.message_id AND m.owner_id=$7 AND m.turn_id IS NULL`,
        [
          row.message_id,
          sent.id,
          sent.ids ?? [sent.id],
          claimId,
          approval ? (sent.approvalButtons ? 'buttons' : 'written') : null,
          conversationChannel(row),
          ownerId,
        ],
      );
    } catch (cause) {
      logFailure('channel_send_failed', cause);
      await pool.query(
        `UPDATE channel_outbox SET state=$3,reason=$4,claim_id=NULL,updated_at=now()
         WHERE message_id=$1 AND claim_id=$2 AND state='sending'`,
        [
          row.message_id,
          claimId,
          postStarted ? 'uncertain' : 'pending',
          postStarted ? 'send_not_confirmed' : null,
        ],
      );
      if (!postStarted) return false;
    }
    return true;
  }

  const presence = new Map<string, { at: number; status: string }>();
  const confirmedProgress = new Map<string, string>();
  const acknowledged = new Set<string>();
  let presenceRunning: Promise<void> | undefined;
  let nextPresence: LiveWork[] | undefined;
  let progressCall: { turnId: string; controller: AbortController } | undefined;
  let presenceCall: { turnIds: string[]; controller: AbortController } | undefined;
  const presenceUnavailable = () =>
    closed || replacing || options.admission?.paused || options.admission?.closed;
  const activityStatus = (item?: LiveWork) => {
    const site = item?.doing === 'tool' ? item.site : null;
    const tool = item?.doing === 'tool' ? item.tool : null;
    return [item?.title, item?.step?.trim() || (site && `Using ${site}`) || tool]
      .filter(Boolean)
      .join(': ');
  };

  async function progressStep(work: LiveWork[]) {
    if (!transport.progress || presenceUnavailable()) return;
    const targets = new Map(
      work
        .filter((item) => item.messageId && item.channel.startsWith('telegram:'))
        .map((item) => [item.messageId!, item]),
    );
    for (const id of confirmedProgress.keys()) if (!targets.has(id)) confirmedProgress.delete(id);
    const { rows } = await pool.query<
      ChannelIdentity & {
        message_id: string;
        provider_message_id: string;
        thread_id: string;
        text: string;
        live_status: string | null;
      }
    >(
      `SELECT o.message_id,o.provider_message_id,o.live_status,i.provider,i.account_id,i.sender_id,i.thread_id,m.text
       FROM channel_outbox o JOIN channel_inbox i ON i.source_id=o.source_id
       JOIN messages m ON m.id=o.message_id AND m.owner_id=i.owner_id
       JOIN threads th ON th.id=m.thread_id AND th.owner_id=m.owner_id
       WHERE m.owner_id=$1 AND i.provider='telegram' AND o.state='sent'
         AND (th.archived_at IS NULL OR o.live_status IS NOT NULL)
         AND cardinality(o.provider_message_ids)=1 AND m.attachments='[]'::jsonb
         AND m.presentation IS NULL AND o.presentation IS NULL AND o.approval_delivery IS NULL
         AND (o.live_status IS NOT NULL OR o.message_id=ANY($2::uuid[]))`,
      [ownerId, [...targets.keys()]],
    );
    for (const row of rows) {
      if (presenceUnavailable()) return;
      if (!permitted(row)) continue;
      const item = targets.get(row.message_id);
      if (item && item.channel !== conversationChannel(row)) continue;
      const original = channelText(row.text);
      const current = channelText(activityStatus(item));
      const status =
        item &&
        !original.secureAction &&
        !original.artifact &&
        original.text.length <= 2500 &&
        !current.secureAction &&
        !current.artifact
          ? Array.from(
              new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(current.text),
              ({ segment }) => segment,
            )
              .slice(0, 1000)
              .join('') || null
          : null;
      if (
        status === row.live_status &&
        (status === null || confirmedProgress.get(row.message_id) === status)
      )
        continue;
      const claimed = await pool.query(
        `UPDATE channel_outbox o SET live_status=COALESCE($3,o.live_status) FROM messages m,channel_inbox i,threads th
         WHERE o.message_id=$1 AND m.id=o.message_id AND m.owner_id=$2 AND i.source_id=o.source_id AND i.owner_id=$2
           AND th.id=m.thread_id AND th.owner_id=$2 AND o.state='sent'
           AND o.live_status IS NOT DISTINCT FROM $4
           AND ($3::text IS NULL OR (th.archived_at IS NULL AND EXISTS (SELECT 1 FROM turns u WHERE u.id=$5 AND u.owner_id=$2
             AND u.thread_id=m.thread_id AND u.channel=$6 AND u.status IN ('queued','running'))))
         RETURNING o.message_id`,
        [
          row.message_id,
          ownerId,
          status,
          row.live_status,
          item?.turnId ?? null,
          item?.channel ?? null,
        ],
      );
      if (!claimed.rowCount) continue;
      if (presenceUnavailable() || !permitted(row)) continue;
      const controller = new AbortController();
      progressCall = { turnId: item?.turnId ?? '', controller };
      const signal = AbortSignal.any([
        receiving.signal,
        controller.signal,
        AbortSignal.timeout(5000),
      ]);
      try {
        await Promise.race([
          transport.progress({
            channelId: row.provider,
            accountId: row.account_id,
            threadId: row.thread_id,
            messageId: row.provider_message_id,
            text: original.text,
            status,
            signal,
          }),
          new Promise<never>((_, reject) => {
            if (signal.aborted) reject(signal.reason);
            else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          }),
        ]);
        signal.throwIfAborted();
        if (status === null) {
          confirmedProgress.delete(row.message_id);
          await pool.query(
            `UPDATE channel_outbox o SET live_status=NULL FROM messages m
             WHERE o.message_id=$1 AND m.id=o.message_id AND m.owner_id=$2 AND o.live_status=$3`,
            [row.message_id, ownerId, row.live_status],
          );
        } else confirmedProgress.set(row.message_id, status);
      } catch (cause) {
        if (!signal.aborted) logFailure('channel_presence_failed', cause);
      } finally {
        progressCall = undefined;
      }
    }
  }

  async function presenceStep(work: LiveWork[]) {
    if (
      closed ||
      replacing ||
      !transport.presence ||
      !options.activity ||
      !channels.some((channel) => channel.status === 'configured' && channel.presenceMs)
    )
      return;
    const live = new Map<string, string>();
    for (const item of work)
      if (item.channel !== 'web') live.set(item.channel, activityStatus(item));
    for (const channel of presence.keys()) if (!live.has(channel)) presence.delete(channel);
    for (const [channel, text] of live) {
      const safe = channelText(text);
      const status = safe.secureAction || safe.artifact ? '' : safe.text;
      const row = (
        await pool.query<ChannelIdentity & { source_id: string; thread_id: string; at: Date }>(
          `SELECT provider,account_id,sender_id,source_id,thread_id,received_at AS at FROM channel_inbox
           WHERE owner_id=$1 AND channel=$2 AND state='submitted' ORDER BY received_at DESC LIMIT 1`,
          [ownerId, channel],
        )
      ).rows[0];
      if (!row || !permitted(row)) continue;
      const settings = channels.find((item) => item.id === row.provider);
      const prefix = `channel:${row.provider}:${row.account_id}:`;
      const last = presence.get(channel);
      if (
        !settings?.presenceMs ||
        (!row.source_id.startsWith(prefix) && !row.source_id.startsWith('interaction:')) ||
        (settings.replyWindowMs !== undefined &&
          Date.now() - row.at.getTime() >= settings.replyWindowMs) ||
        (last?.status === status && Date.now() - last.at < settings.presenceMs)
      )
        continue;
      if (presenceUnavailable()) return;
      presence.set(channel, { at: Date.now(), status });
      const controller = new AbortController();
      presenceCall = {
        turnIds: work.filter((item) => item.channel === channel).map((item) => item.turnId),
        controller,
      };
      const signal = AbortSignal.any([
        receiving.signal,
        controller.signal,
        AbortSignal.timeout(5000),
      ]);
      try {
        await Promise.race([
          transport.presence({
            channelId: row.provider,
            accountId: row.account_id,
            threadId: row.thread_id,
            messageId: row.source_id.slice(prefix.length),
            ...(status ? { status } : {}),
            signal,
          }),
          new Promise<never>((_, reject) => {
            if (signal.aborted) reject(signal.reason);
            else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          }),
        ]);
      } catch (cause) {
        if (!signal.aborted) logFailure('channel_presence_failed', cause);
      } finally {
        presenceCall = undefined;
      }
    }
  }

  async function acknowledgeStep(work: LiveWork[]) {
    const pending = new Set(work.flatMap((item) => item.receivedMessageIds ?? []));
    const changes: Array<[string, string | null]> = [
      ...[...pending]
        .filter((id) => !acknowledged.has(id))
        .map((id) => [id, '👀'] as [string, string]),
      ...[...acknowledged]
        .filter((id) => !pending.has(id))
        .map((id) => [id, null] as [string, null]),
    ];
    for (const [messageId, reaction] of changes) {
      if (presenceUnavailable()) return;
      const free = await pool.query(
        "SELECT 1 FROM messages WHERE id=$1 AND owner_id=$2 AND role='user' AND assistant_reaction IS NULL",
        [messageId, ownerId],
      );
      const sent = free.rowCount
        ? await react(messageId, reaction, AbortSignal.timeout(5000)).then(
            () => true,
            (cause) => {
              logFailure('channel_reaction_failed', cause);
              return false;
            },
          )
        : true;
      if (!sent) continue;
      if (reaction) acknowledged.add(messageId);
      else acknowledged.delete(messageId);
    }
  }

  async function requestPresence() {
    if (!options.activity || presenceUnavailable()) return;
    const work = (await options.activity()).filter((item) => !item.background);
    if (presenceUnavailable()) return;
    nextPresence = work;
    if (progressCall?.turnId && !work.some((item) => item.turnId === progressCall!.turnId))
      progressCall.controller.abort();
    if (presenceCall && !work.some((item) => presenceCall!.turnIds.includes(item.turnId)))
      presenceCall.controller.abort();
    if (presenceRunning) return;
    const release = options.admission?.enter();
    if (options.admission && !release) return;
    presenceRunning = (async () => {
      while (nextPresence && !presenceUnavailable()) {
        const current = nextPresence;
        nextPresence = undefined;
        await progressStep(current);
        if (!nextPresence && !presenceUnavailable()) await presenceStep(current);
        if (!nextPresence && !presenceUnavailable()) await acknowledgeStep(current);
      }
    })()
      .catch((cause) => logFailure('channel_presence_failed', cause))
      .finally(() => {
        presenceRunning = undefined;
        release?.();
      });
  }

  function drain() {
    if (closed || replacing || options.admission?.paused || options.admission?.closed)
      return Promise.resolve();
    if (presenceRunning)
      void requestPresence().catch((cause) => logFailure('channel_presence_failed', cause));
    drainRequested = true;
    if (running) return running;
    const release = options.admission?.enter();
    if (options.admission && !release) return Promise.resolve();
    running = (async () => {
      let pollingError: string | null = null;
      let processingFailed = false;
      try {
        while (drainRequested && !closed && !replacing && !options.admission?.paused) {
          drainRequested = false;
          try {
            await transport.poll?.(
              (message) => accept(message, message.channelId),
              completePairing,
              (reaction) => acceptReaction(reaction, reaction.channelId),
              (approval) => acceptApproval(approval, approval.channelId),
              (interaction) => acceptInteraction(interaction, interaction.channelId),
            );
            pollingError = null;
          } catch (cause) {
            pollingError =
              cause instanceof MessagingConnectionError
                ? cause.message
                : 'Channels could not check for new messages. Check the channel setup.';
            logRepeatedFailure(
              'channel_poll_failed',
              cause instanceof Error ? cause.message : String(cause),
              cause,
            );
          }
          const attempt = async (step: () => Promise<unknown>) => {
            try {
              return Boolean(await step());
            } catch (cause) {
              processingFailed = true;
              logFailure('channel_drain_failed', cause);
              return false;
            }
          };
          await attempt(enqueueOutbox);
          let inbox = true;
          let outbox = true;
          while ((inbox || outbox) && !closed && !replacing) {
            if (inbox && (inbox = await attempt(inboxStep))) {
              await attempt(enqueueOutbox);
              outbox = true;
            }
            if (outbox) outbox = await attempt(outboxStep);
          }
          void requestPresence().catch((cause) => logFailure('channel_presence_failed', cause));
        }
      } finally {
        lastError = processingFailed
          ? 'Channel processing needs attention. Check the local database and thread service.'
          : pollingError;
        running = undefined;
        release?.();
      }
    })();
    return running;
  }
  const unsubscribe = options.subscribe(() => {
    void drain();
  });
  transport.onInput?.(() => void drain());
  const timer = setInterval(() => {
    void drain();
  }, options.intervalMs ?? 2000);
  timer.unref();

  async function close() {
    if (closed) return;
    closed = true;
    receiving.abort();
    clearInterval(timer);
    unsubscribe();
    await running;
    await presenceRunning;
    await Promise.allSettled(pendingMedia.values());
    await sendFencePool?.end();
    await transport.close();
  }

  async function replaceTransport(next: MessagingTransport) {
    if (closed || replacing) {
      await next.close();
      throw new Error('Channel configuration is unavailable.');
    }
    replacing = true;
    const settled = (async () => {
      receiving.abort();
      await running;
      await presenceRunning;
      await Promise.allSettled(pendingMedia.values());
      await transport.close();
      transport = next;
      next.onInput?.(() => void drain());
      confirmedProgress.clear();
      channels = next.channels.map((channel) => ({
        ...channel,
        allowedSenderIds: [...channel.allowedSenderIds],
      }));
      configuration = channels.map((channel) => ({
        provider: channel.id,
        status: channel.status,
        missing: channel.missing,
        ...(channel.available === undefined ? {} : { available: channel.available }),
        ...(channel.error ? { error: channel.error } : {}),
      }));
      lastError = null;
      adoptedSignalKey = undefined;
      void adoptSignalGroupsLogged();
    })();
    replacingSettled = settled.catch(() => {});
    try {
      await settled;
    } finally {
      receiving = new AbortController();
      replacing = false;
    }
    void drain();
  }

  function registerRoutes(app: FastifyInstance) {
    app.addHook('onClose', close);
    app.get('/api/channels', async () => {
      return {
        channels: await status(),
        error: lastError,
        inbox: (
          await pool.query(
            'SELECT state,count(*)::int AS count FROM channel_inbox WHERE owner_id=$1 GROUP BY state',
            [ownerId],
          )
        ).rows,
        deliveries: (
          await pool.query(
            'SELECT o.state,count(*)::int AS count FROM channel_outbox o JOIN channel_inbox i ON i.source_id=o.source_id WHERE i.owner_id=$1 GROUP BY o.state',
            [ownerId],
          )
        ).rows,
      };
    });
    app.register(async (scope) => {
      scope.removeAllContentTypeParsers();
      scope.addContentTypeParser(
        '*',
        { parseAs: 'buffer', bodyLimit: 256 * 1024 },
        (_request, body, done) => done(null, body),
      );
      scope.route<{ Params: { provider: string } }>({
        method: ['GET', 'POST'],
        url: '/api/webhooks/:provider',
        async handler(request, reply) {
          if (replacing || closed)
            return reply.code(503).send({ error: 'Channel configuration is changing. Try again.' });
          const channelId = request.params.provider;
          if (
            !channels.some((channel) => channel.id === channelId && channel.status === 'configured')
          )
            return reply.code(404).send({ error: 'Channel is not configured.' });
          const currentTransport = transport;
          const result = await currentTransport.receive({
            channelId,
            method: request.method,
            headers: request.headers,
            query: request.query,
            body: Buffer.isBuffer(request.body) ? request.body : new Uint8Array(),
          });
          if (replacing || currentTransport !== transport)
            return reply.code(503).send({ error: 'Channel configuration changed. Try again.' });
          if (result.status >= 200 && result.status < 300) {
            for (const message of result.messages ?? []) await accept(message, channelId);
            for (const reaction of result.reactions ?? [])
              await acceptReaction(reaction, channelId);
            for (const approval of result.approvals ?? [])
              await acceptApproval(approval, channelId);
            for (const interaction of result.interactions ?? [])
              await acceptInteraction(interaction, channelId);
            if (result.messages?.length) void drain();
            if (result.pairing?.channelId === channelId) await completePairing(result.pairing);
          }
          if (result.contentType) reply.type(result.contentType);
          return reply.code(result.status).send(result.body);
        },
      });
    });
  }

  return {
    registerRoutes,
    drain,
    close,
    replaceTransport,
    ownerChannel,
    status,
    react,
    async pairing(channelId?: string) {
      await replacingSettled;
      if (closed || replacing || !transport.pairing) throw new Error('QR pairing is unavailable.');
      return transport.pairing(channelId);
    },
    async unlink(channelId: string) {
      if (closed || replacing) throw new Error('Channel configuration is unavailable.');
      await transport.unlink?.(channelId);
    },
    async register(input: {
      channelId: string;
      number: string;
      voice?: boolean;
      captcha?: string;
    }) {
      if (closed || replacing) throw new Error('Channel configuration is unavailable.');
      if (!transport.register) throw new Error('Channel registration is unavailable.');
      return transport.register(input);
    },
    async verifyAccount(input: { channelId: string; code: string; pin?: string }) {
      if (closed || replacing) throw new Error('Channel configuration is unavailable.');
      if (!transport.verifyAccount) throw new Error('Channel verification is unavailable.');
      return transport.verifyAccount(input);
    },
    async claim(action: 'start' | 'read' | 'close') {
      await replacingSettled;
      if (closed || replacing || !transport.claim)
        throw new Error('Sender confirmation is unavailable.');
      return transport.claim({ channelId: 'signal', action });
    },
    async createSignalGroup(name: string) {
      const channel = channels.find((candidate) => candidate.id === 'signal');
      if (
        closed ||
        replacing ||
        !transport.createGroup ||
        channel?.status !== 'configured' ||
        !channel.groupIds
      )
        return undefined;
      const members = channel.allowedSenderIds.filter((sender) => sender !== channel.accountId);
      if (!members.length) return undefined;
      const { groupId } = await transport.createGroup({ channelId: 'signal', name, members });
      await signalGroupSource(groupId);
      return groupId;
    },
    async cancelPairing(pairingId: string, restart = false, channelId?: string) {
      if (closed || replacing) return false;
      return (await transport.cancelPairing?.(pairingId, restart, channelId)) ?? false;
    },
  };
}
