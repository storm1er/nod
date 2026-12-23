import { resolveMentions } from '../shared/bot-mentions.ts';
import type { BotMention } from '../shared/contracts.ts';

import {
  mapFrame,
  pictureAlt,
  pictureSlots,
  presentationAttachments,
  presentationImages,
  presentationSchema,
  presentationText,
  scheduleRunText,
  type Presentation,
  type ScheduleRunPresentation,
  withPictures,
} from '../shared/presentation.ts';
import type { ScheduleDefaultKey } from '../shared/morning-brief.ts';
import {
  answerChoicesSchema,
  choiceAnswerText,
  writtenAnswer,
  questionAnswerSchema,
  questionWithChoices,
  type AnswerChoices,
  type QuestionAnswer,
} from '../shared/answer-choices.ts';
import { logFailure } from './failure-log.ts';
import { cancelTurnOperations } from './turn-cancellation.ts';
import { modelFailureAdvice, modelFailureReason } from '../shared/model-quota.ts';
import { appPages } from '../shared/app-links.ts';
import { errorCode } from '../shared/error-code.ts';
import { isQuietReply } from '../shared/quiet-reply.ts';
import { ownerText } from './texts.ts';
import { loopbackHost } from '../shared/loopback.ts';
import { pendingAnswerChoicesSql } from './answer-choices.ts';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { basename, join, posix } from 'node:path';
import { PgBoss } from 'pg-boss';
import type { Pool, PoolClient } from 'pg';
import { cancellationTransaction, pool, poolSize } from './db.ts';
import { afterCommit, afterRollback, transaction } from './transaction.ts';
import { fileBytes } from '../shared/files.ts';
import {
  laterSupersedingTurnSql,
  turnChainSql,
  withdrawnSql,
  workKindSql,
  workOriginSql,
  taskMessageSql,
} from './turn-chain.ts';
import { dataRoot, databaseUrl, ownerId } from './config.ts';
import { delta, refresh, working } from './events.ts';
import {
  artifactView,
  localArtifacts,
  replyFileReferences,
  type ArtifactService,
} from './artifacts.ts';
import { SpeechLanguageError, type SpeechService } from './speech.ts';
import type { GeneratedAudio } from '../ports/speech.ts';
import type { PreviewImage } from '../ports/link-preview.ts';
import type { Artifact, MessageReaction, SpeechReplyMode } from '../shared/contracts.ts';
import type { BrowserStep, RuntimeContext, RuntimeResult } from '../ports/agent.ts';
import { integrationResultSucceeded } from '../ports/integrations.ts';
import {
  appConfirmation,
  ContextLimitError,
  ModelRequestError,
  modelOutputFailure,
  OutputLimitError,
  ToolFailureError,
  type ModelFailure,
} from '../ports/agent.ts';
import { isMessageReaction, reactionEmoji } from '../shared/emoji.ts';
import { defaultPreferences, isQuietTime } from './preferences.ts';
import { formattingLocale, timeZoneRegion } from '../shared/date-locale.ts';
import type { AgentReactionInput } from './agent-reactions.ts';
import type { ChatConfirmationInput, ChatConfirmationResult } from './approvals.ts';
import type { WorkConsumers } from './work-admission.ts';
import {
  analyticsModel,
  snapshotAnalytics,
  turnAnalyticsSession,
  turnEvents,
  type AnalyticsEvent,
  type CaptureAnalytics,
} from './analytics.ts';
import { attachmentKind } from '../shared/attachment-kind.ts';
import { inlineAppResult, noMailCheck, type MailCheck } from './integration-result.ts';
import { saveIntegrationFiles } from './integration-files.ts';
import { limitReachedText, spendingLimitReached, spendingLimitText } from './ledger.ts';
import type { ExecutionEvent } from '../shared/execution.ts';
import { modelProviderNames, type ModelSelection, type WorkKind } from '../shared/models.ts';
import { lockKey } from './locks.ts';
import { redactSecretText } from './redaction.ts';
import {
  backgroundBoundarySql,
  backgroundVisibilitySql,
  loadConversationLanguage,
  ownerTaskSources,
} from './communication.ts';
import { resemblesTaskAcknowledgement } from '../shared/task-ack.ts';
import { createCardInteractions } from './card-interactions.ts';

const queue = 'thread-drain';
const cardInteractions = createCardInteractions(pool, ownerId);
const turnLeaseMs = 60_000;
const turnHeartbeatMs = 20_000;
const turnInactivityMs = 30 * 60_000;
const turnMaxWallClockMs = 4 * 60 * 60_000;
const maxReadOnlyRetries = 1;
const readOnlyRetryDelayMs = 2_000;
const rasterTypes = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif',
  'image/bmp',
]);
export const boss = new PgBoss({
  connectionString: databaseUrl,
  schema: process.env.PGBOSS_SCHEMA || 'pgboss',
  max: Math.min(4, Math.max(2, poolSize(process.env.DATABASE_POOL_MAX, 6))),
});
async function cardPictures(
  presentation: Presentation | undefined,
  fetchImage: ((url: string, signal: AbortSignal) => Promise<PreviewImage | null>) | undefined,
  signal: AbortSignal,
): Promise<Array<PreviewImage | null>> {
  if (!fetchImage) return [];
  const wanted = pictureSlots(presentation);
  if (!wanted.some(Boolean)) return [];
  const deadline = new Promise<null>((resolve) => setTimeout(resolve, 5000, null).unref());
  const stop = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
  const fetched = await Promise.all(
    wanted.map((want) =>
      want ? Promise.race([fetchImage(want.url, stop).catch(() => null), deadline]) : null,
    ),
  );
  const keys = fetched.map((picture) =>
    picture ? createHash('sha256').update(picture.bytes).digest('hex') : '',
  );
  const repeated = (key: string) => keys.filter((other) => other === key).length > 1;
  return fetched.map((picture, index) =>
    picture && !(wanted[index]?.fallback && repeated(keys[index]!)) ? picture : null,
  );
}

async function cardMap(
  presentation: Presentation | undefined,
  fetchTile:
    | ((zoom: number, x: number, y: number, signal: AbortSignal) => Promise<PreviewImage | null>)
    | undefined,
  signal: AbortSignal,
) {
  if (presentation?.type !== 'items' || !fetchTile || presentation.items.length < 2) return null;
  const locations = presentation.items.map((item) => item.location);
  if (!locations.every((location) => location)) return null;
  const frame = mapFrame(locations as Array<NonNullable<(typeof locations)[number]>>);
  if (!frame) return null;
  const deadline = new Promise<null>((resolve) => setTimeout(resolve, 5000, null).unref());
  const stop = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
  const tiles = await Promise.all(
    Array.from({ length: frame.columns * frame.rows }, (_, index) =>
      Promise.race([
        fetchTile(
          frame.zoom,
          frame.x + (index % frame.columns),
          frame.y + Math.floor(index / frame.columns),
          stop,
        ).catch(() => null),
        deadline,
      ]),
    ),
  );
  return tiles.every((tile) => tile) ? { frame, tiles: tiles as PreviewImage[] } : null;
}

const running = new Map<string, AbortController>();
const runningFences = new Map<string, { fenceToken: number; markLeaseLost: () => void }>();
const streamedTurns = new Set<string>();
export function turnStreamedReply(turnId: string): boolean {
  return streamedTurns.has(turnId);
}
export function runningTurnFence(turnId: string): number | undefined {
  return runningFences.get(turnId)?.fenceToken;
}
const inflight = new Set<Promise<void>>();
let stopping = false;
let nextStop = new AbortController();
let chatStop = new AbortController();
const intakeSignals = new WeakMap<AbortSignal, { stop: AbortSignal; chat: AbortSignal }>();
export const stopSignal = () => {
  const signals = { stop: nextStop.signal, chat: chatStop.signal };
  const arrival = AbortSignal.any([signals.stop]);
  intakeSignals.set(arrival, signals);
  return arrival;
};

const burstCoalesceMs = (() => {
  const raw = process.env.NOD_BURST_COALESCE_MS;
  if (raw !== undefined) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0) return Math.min(parsed, 5000);
  }
  return process.env.NODE_ENV === 'test' ||
    process.env.NODE_TEST_CONTEXT !== undefined ||
    process.execArgv.includes('--test') ||
    process.argv.some((arg) => /(?:^|\/)tests\//.test(arg) || arg.endsWith('.test.ts'))
    ? 0
    : 900;
})();

const delayedDrains = new Map<string, ReturnType<typeof setTimeout>>();

function scheduleDelayedWake(threadId: string, startAfter: Date) {
  const delay = Math.max(0, startAfter.getTime() - Date.now()) + 15;
  if (delay > 10_000) return;
  const previous = delayedDrains.get(threadId);
  if (previous) clearTimeout(previous);
  const timer = setTimeout(() => {
    if (delayedDrains.get(threadId) === timer) delayedDrains.delete(threadId);
    if (drainWorker && !stopping) boss.notifyWorker(drainWorker);
  }, delay);
  timer.unref();
  delayedDrains.set(threadId, timer);
}

export type TurnSource = 'user' | 'schedule' | 'event' | 'resume' | 'task';
export const ownerStarted = (turn = 'u') => `${turn}.source IN ('user','task','resume')`;
export interface TurnRef {
  scheduledRun?: boolean;
  threadId: string;
  turnId: string;
  browserId?: string;
  taskMessageId?: string;
  chat?: string | null;
  workspaceDir?: string;
}

export function turnWorkspaceDir(
  threadId: string,
  botId?: string | null,
  taskId?: string | null,
): string {
  const root = botId ? `/workspace/${threadId}/bots/${botId}` : `/workspace/${threadId}`;
  return taskId ? `${root}/tasks/${taskId}` : root;
}

export async function turnChat(turnId?: string | null, database: Pool | PoolClient = pool) {
  if (!turnId) return null;
  const { rows } = await database.query<{ bot_id: string | null }>(
    'SELECT bot_id FROM turns WHERE id=$1 AND owner_id=$2',
    [turnId, ownerId],
  );
  return rows[0]?.bot_id ?? null;
}
interface EnqueueTurnOptions {
  source: Exclude<TurnSource, 'user'>;
  sourceId?: string;
  channel?: string;
  channelSourceId?: string | null;
  background?: boolean;
  sessionId?: string;
  botId?: string | null;
  parentTurnId?: string;
  proactive?: boolean;
  startAfter?: Date;
  client?: PoolClient;
}
interface SubmitUserMessageOptions {
  mentions?: BotMention[];
  chatClearedAt?: string | null;
  threadId?: string;
  sourceId?: string;
  channel?: string;
  client?: PoolClient;
  displayText?: string;
  replyToMessageId?: string;
  replyQuote?: string;
  seenMessageId?: string;
  botId?: string;
  clientMessageId?: string;
  questionAnswer?: QuestionAnswer;
  cardChoice?: boolean;
  approvalAnswer?: { approvalId: string; approved: boolean };
  audioCaption?: string;
  prompt?: string;
  answer?: ChatConfirmationInput['answer'];
  skipConfirmation?: boolean;
  prepareAttachments?: (client: PoolClient, threadId: string) => Promise<Artifact[]>;
  persistSubmission?: (client: PoolClient, result: SubmitUserMessageResult) => Promise<void>;
  onInserted?: () => void;
  stopSignal?: AbortSignal;
}
export interface SubmitUserMessageResult {
  threadId: string;
  turnId: string;
  messageId: string;
}
type ConfirmAction = {
  answer(input: ChatConfirmationInput): Promise<ChatConfirmationInput['answer']>;
  accept(
    client: PoolClient,
    input: ChatConfirmationInput,
    onInserted?: () => void,
  ): Promise<ChatConfirmationResult>;
  close(client: PoolClient, sessionId: string, turnId: string): Promise<void>;
};

export interface ThreadDependencies {
  proactivity?: (turn: TurnRef, signal: AbortSignal) => Promise<RuntimeContext['proactivity']>;
  analytics?: CaptureAnalytics;
  currentModel?: () => { provider: string; name: string; configured: boolean };
  workModel?: (
    turnId: string,
  ) => Promise<{ selection: ModelSelection; provider: string; name: string } | undefined>;
  modelAlternative?: () => string | undefined;
  desktopRuntime?: boolean;
  turnInactivityMs?: number;
  turnMaxWallClockMs?: number;
  present?: (
    threadId: string,
    input:
      | { kind: 'interrupted'; work?: string; outsideAction: boolean }
      | { kind: 'failed'; error: string; next?: string; work?: string },
    signal?: AbortSignal,
    turnId?: string,
  ) => Promise<string>;
  observeTurn?: (
    turnId: string,
    operation: () => Promise<void>,
    sessionId: string,
    analyticsSession?: string,
  ) => Promise<void>;
  taskChecks?: (threadId: string) => Promise<void>;
  taskClassification?: boolean;
  activityLine?: (
    turnId: string,
    input: { text: string; question?: string },
    signal: AbortSignal,
  ) => Promise<string>;
  consumers?: WorkConsumers;
  artifacts?: ArtifactService;
  writeArtifact?: (
    threadId: string,
    path: string,
    bytes: Uint8Array,
    signal?: AbortSignal,
  ) => Promise<void>;
  readArtifact?: (
    threadId: string,
    path: string,
    maxBytes: number,
    purpose?: 'attachment' | 'publication',
  ) => Promise<Uint8Array>;
  workspaceAvailable?: () => boolean;
  cardImage?: (url: string, signal: AbortSignal) => Promise<PreviewImage | null>;
  mapTile?: (
    zoom: number,
    x: number,
    y: number,
    signal: AbortSignal,
  ) => Promise<PreviewImage | null>;
  mailCheck?: MailCheck;
  executeConfirmation?: (
    turnId: string,
    signal: AbortSignal,
  ) => Promise<{ prompt: string } | undefined>;
  stoppedOutcomes?: (turnId: string) => Promise<string[]>;
  phoneOfferAnswered?: (client: PoolClient, turnId: string) => Promise<void>;
  bindVerificationQuestion?: (
    turnId: string,
    messageId: string,
    client: PoolClient,
  ) => Promise<void>;
  spendingLimit?: () => Promise<{ monthlyUsd: number } | null>;
  checkIn?: (sessionId: string, turnId: string) => Promise<RuntimeContext['checkIn']>;
  scheduleCache?: (turnId: string) => Promise<RuntimeContext['scheduleCache']>;
  scheduleDefault?: (turnId: string) => Promise<ScheduleDefaultKey | undefined>;
  skipTurn?: (sourceId: string) => Promise<boolean>;
  accountProfile?: () => Promise<RuntimeContext['account']>;
  connectedApps?: () => Promise<NonNullable<RuntimeContext['connectedApps']>>;
  localFiles?: boolean;
  computerUse?: boolean;
  chromeBrowser?: boolean;
  mcpServers?: () => Promise<NonNullable<RuntimeContext['mcpServers']>>;
  memoryContext?: () => Promise<RuntimeContext['memory']>;
  recall?: (
    text: string,
    before: Date | undefined,
    exclude: string | null,
    bot: string | null,
  ) => Promise<NonNullable<RuntimeContext['relatedConversation']>>;
  learnedSkills?: () => Promise<RuntimeContext['learnedSkills']>;
  task?: (
    turn: TurnRef,
    input: unknown,
    sourceMessageId: string | null,
    priorMessageId?: string,
    priorHandoff?: boolean,
    sourcePrompt?: string,
  ) => Promise<unknown>;
  taskContext?: (turn: TurnRef) => Promise<RuntimeContext['taskContext']>;
  settleTask?: (turn: TurnRef, result: string, finishMessageId?: string) => Promise<void>;
  taskLedger?: (threadId: string) => Promise<NonNullable<RuntimeContext['tasks']>>;
  startTurn?: (turn: TurnRef) => Promise<void>;
  endTurn?: (turnId: string) => void;
  runTurn: (context: RuntimeContext) => Promise<RuntimeResult>;
  speech: Pick<SpeechService, 'synthesize'> & Partial<Pick<SpeechService, 'configured'>>;
  audioReplies?: () => Promise<SpeechReplyMode>;
  requestCredential: (
    turn: TurnRef,
    input: Parameters<RuntimeContext['requestCredential']>[0],
    admit?: (asks: boolean, read?: boolean) => Promise<void>,
  ) => ReturnType<RuntimeContext['requestCredential']>;
  requestPayment?: (
    turn: TurnRef,
    input: unknown,
    show: (image: Uint8Array) => Promise<void>,
    admit?: (asks: boolean, read?: boolean) => Promise<void>,
  ) => ReturnType<NonNullable<RuntimeContext['requestPayment']>>;
  integration: (
    turn: TurnRef,
    action: string,
    args: Record<string, unknown>,
    options: { signal: AbortSignal; admit?: (asks: boolean, read?: boolean) => Promise<void> },
  ) => Promise<unknown>;
  connections?: (
    action: 'list' | 'discover' | 'connect' | 'propose',
    service?: string,
    turn?: TurnRef,
    proposal?: unknown,
    newAccount?: boolean,
    query?: string,
    connectionId?: string,
  ) => Promise<unknown>;
  browserStep: (
    turn: TurnRef,
    request: BrowserStep,
    signal: AbortSignal,
    admit?: (asks: boolean, read?: boolean) => Promise<void>,
  ) => ReturnType<NonNullable<RuntimeContext['browserStep']>>;
  reactToMessage?: (
    input: AgentReactionInput,
  ) => ReturnType<NonNullable<RuntimeContext['reactToMessage']>>;
  manage: (
    turn: TurnRef,
    action: string,
    args: Record<string, unknown>,
    provenance: {
      sourceMessageId: string | null;
      signal: AbortSignal;
      admit?: (asks: boolean, read?: boolean) => Promise<void>;
    },
  ) => Promise<unknown>;
}

export async function activeThread(database: Pool | PoolClient = pool, owner = ownerId) {
  const select = () =>
    database.query('SELECT id FROM threads WHERE owner_id=$1 AND archived_at IS NULL', [owner]);
  const found = await select();
  if (found.rows[0]) return found.rows[0] as { id: string };
  await database.query(
    'INSERT INTO threads(id,owner_id) VALUES($1,$2) ON CONFLICT (owner_id) WHERE archived_at IS NULL DO NOTHING',
    [randomUUID(), owner],
  );
  return (await select()).rows[0] as { id: string };
}

export async function lockThread(client: PoolClient, owner = ownerId) {
  await lockKey(client, `thread:${owner}`);
  return activeThread(client, owner);
}

function httpError(message: string, statusCode = 409) {
  return Object.assign(new Error(message), { statusCode });
}

const turnStopped = () => httpError('This turn is no longer active.');
const messageIdInUse = () =>
  httpError('This message ID is already in use. Send this as a new message.');
const sameQuestionAnswer = (
  left: QuestionAnswer | null | undefined,
  right: QuestionAnswer | null | undefined,
) => {
  if (!left && !right) return true;
  if (!left || !right) return false;
  if (Boolean(left.custom) !== Boolean(right.custom)) return false;
  const leftIds = 'choiceIds' in left ? left.choiceIds : undefined;
  const rightIds = 'choiceIds' in right ? right.choiceIds : undefined;
  if (!leftIds && !rightIds) return true;
  if (!leftIds || !rightIds || leftIds.length !== rightIds.length) return false;
  return leftIds.every((id, index) => id === rightIds[index]);
};

export async function withTurnLock<T>(
  turn: string | { turnId: string; signal: AbortSignal; fenceToken?: number },
  operation: (client: PoolClient) => Promise<T>,
  database?: PoolClient,
) {
  const turnId = typeof turn === 'string' ? turn : turn.turnId;
  const signal = typeof turn === 'string' ? running.get(turn)?.signal : turn.signal;
  const expectedFence = typeof turn === 'string' ? undefined : turn.fenceToken;
  const execute = async (client: PoolClient) => {
    signal?.throwIfAborted();
    const { rows } = await client.query<{ status: string; fence_token: number; expired: boolean }>(
      `SELECT u.status,u.fence_token,(u.lease_expires_at IS NOT NULL AND u.lease_expires_at<=now()) AS expired
       FROM turns u JOIN threads th ON th.id=u.thread_id
       WHERE u.id=$1 AND u.owner_id=$2 AND th.archived_at IS NULL FOR NO KEY UPDATE OF u`,
      [turnId, ownerId],
    );
    signal?.throwIfAborted();
    if (rows[0]?.status !== 'running') throw turnStopped();
    if (expectedFence !== undefined && rows[0].fence_token !== expectedFence) throw turnStopped();
    if (rows[0].expired) {
      if (expectedFence !== undefined && !stopping && running.get(turnId)?.signal === signal) {
        await client.query(
          `UPDATE turns SET lease_expires_at=now()+($3::bigint * interval '1 millisecond')
           WHERE id=$1 AND owner_id=$2 AND status='running' AND fence_token=$4`,
          [turnId, ownerId, turnLeaseMs, expectedFence],
        );
      } else {
        throw turnStopped();
      }
    }
    return operation(client);
  };
  return database ? execute(database) : transaction(execute, pool, signal);
}

let drainWorker: string | undefined;

export async function wakeThreadAt(client: PoolClient, at: Date) {
  await sendDrain(client, (await lockThread(client)).id, at);
}

async function sendDrain(client: PoolClient | undefined, threadId: string, startAfter?: Date) {
  if (!client && stopping) return;
  await boss.send(
    queue,
    { threadId },
    {
      ...(client
        ? { db: { executeSql: (sql: string, values: unknown[]) => client.query(sql, values) } }
        : {}),
      ...(startAfter ? { startAfter } : {}),
      retryLimit: 2,
    },
  );
  if (!startAfter) afterCommit(client ?? {}, () => drainWorker && boss.notifyWorker(drainWorker));
  else afterCommit(client ?? {}, () => scheduleDelayedWake(threadId, startAfter));
}

async function insertEvent(
  client: PoolClient,
  turnId: string,
  type: string,
  summary: string,
  event?: ExecutionEvent,
) {
  await client.query(
    'INSERT INTO turn_events(id,turn_id,type,summary,run_id,parent_run_id,session_id,browser_id,call_id,site,command,detail) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)',
    [
      randomUUID(),
      turnId,
      type,
      summary,
      event?.execution.runId ?? null,
      event?.execution.parentRunId ?? null,
      event?.execution.sessionId ?? null,
      event?.execution.browserId ?? null,
      event?.callId ?? null,
      event?.site ?? null,
      event?.command ?? null,
      event?.detail ?? null,
    ],
  );
}

export async function recordIntent(client: PoolClient, turnId: string, line: string, steers = 0) {
  await client.query(
    `WITH s AS (SELECT COALESCE(max(created_at),'-infinity') AS at,count(*)::int AS n FROM turn_events
       WHERE turn_id=$2 AND type='steered')
     INSERT INTO turn_events(id,turn_id,type,summary) SELECT $1,$2,'intent',$3 FROM s
     WHERE s.n=$4
       AND NOT EXISTS (SELECT 1 FROM turn_events e WHERE e.turn_id=$2
         AND e.type IN ('intent','step','thought','retry','final') AND e.created_at>=s.at)
       AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.turn_id=$2 AND m.role='assistant'
         AND m.created_at>=s.at)`,
    [randomUUID(), turnId, line, steers],
  );
}

async function showIntent(
  turn: { id: string; owner_id: string; parent_turn_id: string | null },
  text: string,
  steers: number,
  write: NonNullable<ThreadDependencies['activityLine']>,
  signal: AbortSignal,
  current: <T>(operation: (client: PoolClient) => Promise<T>) => Promise<T>,
) {
  let question: string | undefined;
  if (turn.parent_turn_id && !steers) {
    const asked = (
      await pool.query<{ text: string }>(
        `SELECT m.text FROM turns p JOIN messages m ON m.turn_id=p.id AND m.owner_id=p.owner_id
         WHERE p.id=$1 AND p.owner_id=$2 AND p.waiting_reason='question' AND m.role='assistant'
         ORDER BY m.created_at DESC,m.id DESC LIMIT 1`,
        [turn.parent_turn_id, turn.owner_id],
      )
    ).rows[0];
    if (!asked) return;
    question = asked.text;
  }
  const line = await write(
    turn.id,
    { text, ...(question ? { question } : {}) },
    AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
  );
  if (!line) return;
  await current((client) => recordIntent(client, turn.id, line, steers));
  working();
}

async function assertReplyTarget(
  client: PoolClient,
  threadId: string,
  messageId?: string,
  lock = false,
  botId?: string | null,
) {
  if (!messageId) return;
  const target = await client.query<{ bot_id: string | null; parent_bot_id: string | null }>(
    `SELECT m.bot_id,
      (SELECT p.bot_id FROM messages p WHERE p.id=m.reply_to_message_id AND p.owner_id=m.owner_id AND p.thread_id=m.thread_id AND p.hidden_at IS NULL AND m.turn_id IS NULL AND m.role='assistant') AS parent_bot_id
     FROM messages m WHERE m.id=$1 AND m.owner_id=$2 AND m.thread_id=$3 AND m.hidden_at IS NULL${lock ? ' FOR SHARE' : ''}`,
    [messageId, ownerId, threadId],
  );
  if (!target.rowCount) throw httpError('The reply is unavailable in this conversation.', 404);
  const row = target.rows[0]!;
  if (
    botId !== undefined &&
    row.bot_id !== botId &&
    !(row.bot_id === null && row.parent_bot_id === botId)
  )
    throw Object.assign(httpError('That message belongs to another chat.', 409), {
      code: 'chat_mismatch',
    });
}

export { pendingAnswerChoicesSql };

export async function insertBugReportDraft(
  client: PoolClient,
  turn: TurnRef,
  text: string,
  summary: string,
  streamId?: string,
) {
  const draftId = randomUUID();
  await client.query(
    'INSERT INTO feedback_drafts(id,owner_id,thread_id,summary) VALUES($1,$2,$3,$4)',
    [draftId, ownerId, turn.threadId, summary],
  );
  return insertAssistantMessage(client, turn, text, [], streamId, undefined, {
    version: 1,
    title: ownerText()('server.thread.bugReportTitle'),
    sources: [],
    type: 'bug-report',
    draftId,
    summary,
  });
}

export async function validatePresentationImages(
  client: PoolClient,
  ownerId: string,
  threadId: string,
  visual: Presentation,
) {
  const images = presentationImages(visual);
  if (!images.length) return [];
  const rows = (
    await client.query(
      'SELECT * FROM artifacts WHERE id=ANY($1::uuid[]) AND owner_id=$2 AND thread_id=$3',
      [[...new Set(images.map((image) => image.artifactId.toLowerCase()))], ownerId, threadId],
    )
  ).rows;
  const owned = new Map(rows.map((row) => [row.id, row]));
  for (const image of images) {
    const stored = owned.get(image.artifactId.toLowerCase());
    if (!stored || !rasterTypes.has(stored.mime_type))
      throw new Error('The presentation image is unavailable in this conversation.');
    image.artifactId = stored.id;
  }
  return rows;
}

async function assertPassTarget(
  client: Pick<PoolClient, 'query'>,
  target: string,
  chat: string | null,
) {
  if (target.toLowerCase() === chat?.toLowerCase())
    throw new Error('A pass card names another bot from bots, not this chat.');
  const found = await client.query(
    'SELECT 1 FROM bots WHERE id=$1 AND owner_id=$2 AND archived_at IS NULL',
    [target, ownerId],
  );
  if (!found.rowCount)
    throw new Error('A pass card names a bot from bots. That bot does not exist.');
}

export async function insertAssistantMessage(
  client: PoolClient,
  turn: TurnRef,
  text: string,
  attachments: Artifact[] = [],
  streamId?: string,
  replyToMessageId?: string | null,
  presentation?: Presentation,
  answerChoices?: AnswerChoices,
  analytics?: CaptureAnalytics,
) {
  const visual =
    presentation === undefined
      ? streamId?.includes('failure:')
        ? undefined
        : await scheduleRunNotice(client, turn.turnId, { outcome: 'ran' })
      : presentationSchema.parse(presentation);
  const choices =
    answerChoices === undefined ? undefined : answerChoicesSchema.parse(answerChoices);
  if (choices) {
    const waiting = await client.query(
      `SELECT 1 FROM turns WHERE id=$1 AND owner_id=$2 AND thread_id=$3
        AND status='waiting' AND waiting_reason='question' AND handoff_browser_id IS NULL`,
      [turn.turnId, ownerId, turn.threadId],
    );
    if (!waiting.rowCount || !text.trim()) throw new Error('Choices require a waiting question.');
  }
  if (!text.trim() && !attachments.length && !visual)
    throw new Error('A message needs text, an attachment or a presentation.');
  if (visual) {
    const rows = await validatePresentationImages(client, ownerId, turn.threadId, visual);
    if (rows.length) {
      const attached = new Map(attachments.map((item) => [item.id, item]));
      const sharedIds = new Set(presentationAttachments(visual).map((image) => image.artifactId));
      for (const row of rows) {
        if (!sharedIds.has(row.id)) continue;
        attached.set(row.id, {
          ...artifactView(row),
          ...(attached.get(row.id)?.source ? { source: attached.get(row.id)!.source } : {}),
        });
      }
      attachments = [...attached.values()];
    }
  }
  if (replyToMessageId === undefined) replyToMessageId = turn.taskMessageId ?? null;
  const botId = turn.chat !== undefined ? turn.chat : await turnChat(turn.turnId, client);
  if (visual?.type === 'pass') await assertPassTarget(client, visual.botId, botId);
  if (replyToMessageId)
    await assertReplyTarget(client, turn.threadId, replyToMessageId, false, botId);
  const id = randomUUID();
  await client.query(
    'INSERT INTO messages(id,owner_id,role,text,thread_id,turn_id,attachments,stream_id,reply_to_message_id,presentation,answer_choices,bot_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)',
    [
      id,
      ownerId,
      'assistant',
      text,
      turn.threadId,
      turn.turnId,
      JSON.stringify(attachments),
      streamId ?? null,
      replyToMessageId ?? null,
      visual ? JSON.stringify(visual) : null,
      choices ? JSON.stringify(choices) : null,
      botId,
    ],
  );
  if (analytics) {
    const kinds = new Map<NonNullable<ReturnType<typeof attachmentKind>> | 'file', number>();
    for (const attachment of new Map(attachments.map((item) => [item.id, item])).values()) {
      const kind = attachmentKind(attachment.mimeType, attachment.name) ?? 'file';
      kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
    }
    afterCommit(client, () => {
      if (visual && visual.type !== 'bug-report' && visual.type !== 'schedule-run')
        analytics({
          event: 'output_created',
          properties: { presentation_kind: visual.type, count: 1 },
        });
      for (const [artifact_kind, count] of kinds)
        analytics({ event: 'output_created', properties: { artifact_kind, count } });
    });
  }
  return id;
}

export async function reply(
  turn: TurnRef,
  text: string,
  attachments: Artifact[] = [],
  streamId?: string,
  replyToMessageId?: string,
  presentation?: Presentation,
) {
  await withTurnLock(turn.turnId, (client) =>
    insertAssistantMessage(
      client,
      turn,
      text,
      attachments,
      streamId,
      replyToMessageId,
      presentation,
    ),
  );
  refresh();
}

function validateSource(sourceId?: string, channel?: string) {
  if (sourceId !== undefined && (!sourceId.trim() || sourceId.length > 500))
    throw new Error('Invalid turn source identity.');
  if (channel !== undefined && !/^[a-z][a-z0-9:_-]{0,79}$/.test(channel))
    throw new Error('Invalid conversation channel.');
}

export async function enqueueTurn(prompt: string, options: EnqueueTurnOptions) {
  validateSource(options.sourceId, options.channel);
  const create = async (client: PoolClient) => {
    const thread = await lockThread(client);
    const sessionId = options.proactive
      ? (
          await client.query<{ observer_session_id: string }>(
            'SELECT observer_session_id FROM threads WHERE id=$1 AND owner_id=$2',
            [thread.id, ownerId],
          )
        ).rows[0]!.observer_session_id
      : options.sessionId;
    const id = randomUUID();
    const inserted = await client.query(
      `INSERT INTO turns(id,owner_id,thread_id,source,source_id,prompt,channel,background,channel_source_id,session_id,parent_turn_id,proactive,start_after,bot_id)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,COALESCE($12,(SELECT proactive FROM turns WHERE id=$11 AND owner_id=$2),false),$13,$14)
       ON CONFLICT (owner_id,source_id) WHERE source_id IS NOT NULL DO NOTHING RETURNING id`,
      [
        id,
        ownerId,
        thread.id,
        options.source,
        options.sourceId ?? null,
        prompt,
        options.channel ?? 'web',
        options.background ?? options.source !== 'resume',
        options.channelSourceId ?? null,
        sessionId ?? null,
        options.parentTurnId ?? null,
        options.proactive ?? null,
        options.startAfter ?? null,
        options.botId ?? null,
      ],
    );
    if (!inserted.rowCount)
      return (
        await client.query('SELECT id FROM turns WHERE owner_id=$1 AND source_id=$2', [
          ownerId,
          options.sourceId,
        ])
      ).rows[0].id as string;
    await sendDrain(client, thread.id, options.startAfter);
    return id;
  };
  const turnId = options.client ? await create(options.client) : await transaction(create, pool);
  if (!options.client) refresh();
  return turnId;
}

export function createUserMessageService(
  options: {
    confirmAction?: ConfirmAction;
    taskReply?: TaskReply;
    accepted?: () => (channel: string) => void;
  } = {},
) {
  return {
    submit: (text: string, attachments: Artifact[] = [], input: SubmitUserMessageOptions = {}) =>
      submitUserMessage(
        text,
        attachments,
        input,
        options.confirmAction,
        options.taskReply,
        options.accepted?.(),
      ),
    answer: (text: string, input: SubmitUserMessageOptions = {}) =>
      readAnswer(text, false, input, options.confirmAction),
    accepted: options.accepted,
  };
}

async function repliesOutsideChat(
  database: Pool | PoolClient,
  threadId: string,
  messageId: string | undefined,
) {
  if (!messageId) return false;
  return Boolean(
    (
      await database.query(
        `SELECT 1 FROM messages m LEFT JOIN turns u ON u.id=m.turn_id AND u.owner_id=m.owner_id AND u.thread_id=m.thread_id
         LEFT JOIN turns mt ON mt.id=m.turn_id AND mt.owner_id=m.owner_id
         LEFT JOIN messages parent ON parent.id=m.reply_to_message_id AND parent.owner_id=m.owner_id AND parent.thread_id=m.thread_id
         LEFT JOIN turns pt ON pt.id=parent.turn_id AND pt.owner_id=parent.owner_id
     WHERE m.id=$1 AND m.owner_id=$2 AND m.thread_id=$3 AND m.hidden_at IS NULL AND (
       EXISTS(SELECT 1 FROM tasks t JOIN turns current ON current.id=t.turn_id AND current.owner_id=t.owner_id AND current.thread_id=m.thread_id
         WHERE t.owner_id=$2 AND t.session_id<>$3
         AND (${taskMessageSql} OR t.main_message_id=m.id))
       OR (u.session_id<>$3 AND u.status='waiting' AND u.waiting_reason IN ('question','approval')
         AND NOT ${laterSupersedingTurnSql}
         AND m.id=(SELECT q.id FROM messages q WHERE q.owner_id=$2 AND q.turn_id=u.id
           AND q.role='assistant' AND q.hidden_at IS NULL ORDER BY q.created_at DESC,q.id DESC LIMIT 1)))`,
        [messageId, ownerId, threadId],
      )
    ).rowCount,
  );
}

export async function messageIntakeSignal(
  arrival: AbortSignal,
  input: Pick<
    SubmitUserMessageOptions,
    'threadId' | 'replyToMessageId' | 'chatClearedAt' | 'botId'
  >,
  database: Pool | PoolClient = pool,
) {
  const chat = intakeSignals.get(arrival)?.chat;
  if (input.botId || (!chat && input.chatClearedAt === undefined)) return undefined;
  const threadId = input.threadId ?? (await activeThread(database)).id;
  if (await repliesOutsideChat(database, threadId, input.replyToMessageId)) return undefined;
  if (input.chatClearedAt !== undefined) {
    const current = await database.query<{ current: boolean }>(
      'SELECT chat_cleared_at IS NOT DISTINCT FROM $3::timestamptz AS current FROM threads WHERE id=$1 AND owner_id=$2',
      [threadId, ownerId, input.chatClearedAt],
    );
    if (current.rows[0]?.current === false) throw clearedIntakeError();
  }
  chat?.throwIfAborted();
  return chat;
}

const clearedIntakeError = () =>
  Object.assign(httpError('This message was cancelled when the chat was cleared.', 409), {
    code: 'chat_cleared',
    retryable: true,
  });

async function readAnswer(
  text: string,
  hasAttachments: boolean,
  options: SubmitUserMessageOptions,
  confirmAction?: ConfirmAction,
  arrival = options.stopSignal,
) {
  if (!confirmAction) return undefined;
  const threadId = options.threadId ?? (await activeThread(pool)).id;
  if (arrival) await messageIntakeSignal(arrival, { ...options, threadId });
  return confirmAction?.answer({
    text,
    channel: options.channel ?? 'web',
    threadId,
    replyToMessageId: options.replyToMessageId,
    seenMessageId: options.seenMessageId,
    botId: options.botId,
    hasAttachments,
    signal: arrival,
  });
}

type TaskReply = (
  client: PoolClient,
  threadId: string,
  messageId: string,
) => Promise<
  | {
      id: string;
      session_id: string;
      bot_id?: string | null;
      background: boolean;
      record(turnId: string): Promise<void>;
    }
  | undefined
>;

export async function submitUserMessage(
  text: string,
  attachments: Artifact[] = [],
  options: SubmitUserMessageOptions = {},
  confirmAction?: ConfirmAction,
  taskReply?: TaskReply,
  onAccepted?: (channel: string) => void,
): Promise<SubmitUserMessageResult> {
  const stop = options.stopSignal ?? stopSignal();
  validateSource(options.sourceId, options.channel);
  const channel = options.channel ?? 'web';
  const confirmation = {
    text,
    displayText: options.displayText,
    channel,
    replyToMessageId: options.replyToMessageId,
    seenMessageId: options.seenMessageId,
    botId: options.botId,
    clientMessageId: options.clientMessageId,
    sourceId: options.sourceId,
    hasAttachments: attachments.length > 0 || Boolean(options.prepareAttachments),
  };
  if (
    options.approvalAnswer &&
    (options.questionAnswer ||
      !options.replyToMessageId ||
      !text.trim() ||
      confirmation.hasAttachments)
  )
    throw httpError('Answer the approval with the button you chose.', 400);
  const answer =
    options.questionAnswer || options.skipConfirmation
      ? undefined
      : options.approvalAnswer
        ? options.approvalAnswer
        : options.client
          ? options.answer
          : await readAnswer(text, confirmation.hasAttachments, options, confirmAction, stop);
  let inserted = false;
  const markInserted = () => {
    inserted = true;
    options.onInserted?.();
  };
  const submit = async (client: PoolClient): Promise<SubmitUserMessageResult> => {
    const thread = await lockThread(client);
    if (options.threadId !== undefined && options.threadId !== thread.id)
      throw httpError('This conversation has been reset. Reload it before continuing.');
    const botId = options.botId ?? null;
    const session = botId ?? thread.id;
    if (
      botId &&
      !(
        await client.query(
          'SELECT 1 FROM bots WHERE id=$1 AND owner_id=$2 AND archived_at IS NULL FOR SHARE',
          [botId, ownerId],
        )
      ).rowCount
    )
      throw httpError('This bot was removed.', 404);
    if (options.clientMessageId) {
      const previous = (
        await client.query(
          'SELECT id,owner_id,role,text,display_text,audio_caption,thread_id,turn_id,bot_id,attachments,reply_to_message_id,reply_quote,question_answer,card_choice,approval_answer,(SELECT a.id FROM approvals a WHERE a.execution_turn_id=messages.turn_id AND a.owner_id=messages.owner_id LIMIT 1) AS approval_id FROM messages WHERE id=$1',
          [options.clientMessageId],
        )
      ).rows[0];
      if (previous) {
        if (
          previous.owner_id !== ownerId ||
          previous.role !== 'user' ||
          previous.thread_id !== thread.id ||
          (previous.bot_id ?? null) !== botId ||
          previous.text !== text ||
          previous.display_text !== (options.displayText ?? null) ||
          previous.audio_caption !== (options.audioCaption ?? null) ||
          previous.reply_to_message_id !== (options.replyToMessageId ?? null) ||
          previous.reply_quote !== (options.replyQuote ?? null) ||
          !sameQuestionAnswer(previous.question_answer, options.questionAnswer) ||
          Boolean(previous.card_choice) !== Boolean(options.cardChoice) ||
          previous.approval_answer !== (options.approvalAnswer?.approved ?? null) ||
          (options.approvalAnswer && previous.approval_id !== options.approvalAnswer.approvalId) ||
          JSON.stringify((previous.attachments as Artifact[]).map((item) => item.id)) !==
            JSON.stringify(attachments.map((item) => item.id))
        )
          throw messageIdInUse();
        return { threadId: thread.id, turnId: previous.turn_id, messageId: previous.id };
      }
    }
    if (options.sourceId) {
      const prior = (
        await client.query('SELECT id,message_id FROM turns WHERE owner_id=$1 AND source_id=$2', [
          ownerId,
          options.sourceId,
        ])
      ).rows[0];
      if (prior) return { threadId: thread.id, turnId: prior.id, messageId: prior.message_id };
    }
    await messageIntakeSignal(stop, { ...options, threadId: thread.id }, client);
    await assertReplyTarget(client, thread.id, options.replyToMessageId, false, botId);
    let choiceQuestion: { id: string; session_id: string; background: boolean } | undefined;
    if (options.questionAnswer !== undefined) {
      const submitted = questionAnswerSchema.parse(options.questionAnswer);
      if (
        !options.replyToMessageId ||
        !text.trim() ||
        (options.prompt !== undefined && options.prompt !== text)
      )
        throw httpError('Answer the question with the text you want to send.', 400);
      const question = (
        await client.query(
          `SELECT u.id,u.session_id,u.background,m.answer_choices FROM messages m
          JOIN turns u ON u.id=m.turn_id AND u.owner_id=m.owner_id
          WHERE m.id=$1 AND m.owner_id=$2 AND m.thread_id=$3 AND ${pendingAnswerChoicesSql}`,
          [options.replyToMessageId, ownerId, thread.id],
        )
      ).rows[0];
      if (!question)
        throw Object.assign(httpError('This question is no longer waiting for an answer.', 409), {
          code: 'question_unavailable',
        });
      const choices = answerChoicesSchema.parse(question.answer_choices);
      if ('choiceIds' in submitted) {
        const ids = new Set(submitted.choiceIds);
        const selected = choices.options.filter((option) => ids.has(option.id));
        if (
          ids.size !== submitted.choiceIds.length ||
          selected.length !== ids.size ||
          (!choices.multiple && (selected.length !== 1 || submitted.custom)) ||
          (submitted.custom ? !writtenAnswer(selected, text) : text !== choiceAnswerText(selected))
        )
          throw httpError('Choose an available answer or write your own.', 400);
      }
      choiceQuestion = question;
    }
    if (
      options.replyQuote !== undefined &&
      (!options.replyToMessageId || !options.replyQuote.trim() || options.replyQuote.length > 4000)
    )
      throw httpError('Select a passage of 4,000 characters or fewer.');
    const live = !stop.aborted;
    const confirmed =
      options.questionAnswer || options.skipConfirmation || !live
        ? undefined
        : await confirmAction?.accept(
            client,
            {
              ...confirmation,
              threadId: thread.id,
              answer,
              ...(options.approvalAnswer ? { clicked: true } : {}),
            },
            markInserted,
          );
    await assertReplyTarget(client, thread.id, options.replyToMessageId, true, botId);
    if (confirmed && 'turnId' in confirmed) return confirmed;
    if (options.approvalAnswer)
      throw Object.assign(httpError('This approval is no longer waiting for an answer.', 409), {
        code: 'approval_unavailable',
      });
    await localArtifacts.retainArtifacts(
      attachments.map((attachment) => attachment.id),
      client,
    );
    const messageId = options.clientMessageId ?? randomUUID();
    const turnId = randomUUID();
    const taskTarget =
      live &&
      options.replyToMessageId &&
      (await taskReply?.(client, thread.id, options.replyToMessageId));
    const question = live
      ? taskTarget ||
        choiceQuestion ||
        confirmed?.waiting ||
        (options.skipConfirmation
          ? undefined
          : (
              await client.query(
                `SELECT u.id,u.session_id,u.background FROM turns u JOIN messages m ON m.turn_id=u.id AND m.owner_id=u.owner_id
       WHERE u.owner_id=$1 AND u.thread_id=$2 AND (u.channel=$3 OR $4::uuid IS NOT NULL) AND u.status='waiting' AND u.waiting_reason='question'
         AND m.role='assistant' AND (($4::uuid IS NOT NULL AND m.id=$4) OR ($4::uuid IS NULL AND u.session_id=$5))
         AND m.id=(SELECT q.id FROM messages q WHERE q.turn_id=u.id AND q.owner_id=u.owner_id AND q.role='assistant' ORDER BY q.created_at DESC,q.id DESC LIMIT 1)
         AND NOT ${laterSupersedingTurnSql}
       ORDER BY m.created_at DESC,m.id DESC LIMIT 1`,
                [ownerId, thread.id, channel, options.replyToMessageId ?? null, session],
              )
            ).rows[0])
      : undefined;
    const sessionId = question?.session_id ?? session;
    const coalesce =
      live &&
      burstCoalesceMs > 0 &&
      !question &&
      !options.questionAnswer &&
      !options.approvalAnswer &&
      sessionId === session &&
      !String(options.sourceId ?? '').startsWith('reaction-reply:');
    const startAfter = coalesce ? new Date(Date.now() + burstCoalesceMs) : null;
    await client.query(
      `INSERT INTO turns(id,owner_id,thread_id,source,source_id,message_id,prompt,channel,session_id,background,parent_turn_id,status,finished_at,withdrawn,start_after,bot_id)
       VALUES($1,$2,$3,'user',$4,$5,$6,$7,$8,$9,$10,$11,CASE WHEN $11='cancelled' THEN now() END,$11='cancelled',$12,$13)`,
      [
        turnId,
        ownerId,
        thread.id,
        options.sourceId ?? null,
        messageId,
        options.prompt ?? text,
        channel,
        sessionId,
        question?.background ?? false,
        question?.id ?? null,
        live ? 'queued' : 'cancelled',
        startAfter,
        taskTarget ? (taskTarget.bot_id ?? botId) : botId,
      ],
    );
    if (taskTarget) await taskTarget.record(turnId);
    if (live) {
      await confirmAction?.close(client, sessionId, turnId);
      if (
        choiceQuestion &&
        options.replyToMessageId &&
        options.questionAnswer &&
        'choiceIds' in options.questionAnswer
      ) {
        await client.query(
          `UPDATE card_interactions SET status='selected',selected_option_ids=$3::jsonb,updated_at=now()
           WHERE owner_id=$1 AND message_id=$2 AND status='open'`,
          [ownerId, options.replyToMessageId, JSON.stringify(options.questionAnswer.choiceIds)],
        );
      } else {
        await cardInteractions.supersedeSession(client, sessionId, turnId, 'superseded');
      }
    }
    const prepared = (await options.prepareAttachments?.(client, thread.id)) ?? [];
    const activeBots =
      !botId && (text.includes('@') || options.mentions?.length)
        ? (
            await client.query<{ id: string; name: string }>(
              'SELECT id,name FROM bots WHERE owner_id=$1 AND archived_at IS NULL',
              [ownerId],
            )
          ).rows
        : [];
    const mentions =
      !botId && text.includes('@') ? resolveMentions(text, activeBots, options.mentions) : [];
    if (
      options.mentions?.some(
        (pin) => !mentions.some((m) => m.offset === pin.offset && m.botId === pin.botId),
      )
    )
      throw httpError('A tagged bot is unavailable. Remove the tag or select the bot again.', 409);
    await client.query(
      "INSERT INTO messages(id,owner_id,role,text,display_text,thread_id,turn_id,attachments,reply_to_message_id,reply_quote,audio_caption,question_answer,card_choice,bot_id,mentions) VALUES($1,$2,'user',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)",
      [
        messageId,
        ownerId,
        text,
        options.displayText ?? null,
        thread.id,
        turnId,
        JSON.stringify([...attachments, ...prepared]),
        options.replyToMessageId ?? null,
        options.replyQuote ?? null,
        options.audioCaption ?? null,
        options.questionAnswer ? JSON.stringify(options.questionAnswer) : null,
        options.cardChoice === true,
        botId,
        mentions.length ? JSON.stringify(mentions) : null,
      ],
    );
    if (live) await sendDrain(client, thread.id, startAfter ?? undefined);
    markInserted();
    return { threadId: thread.id, turnId, messageId };
  };
  let result: SubmitUserMessageResult;
  try {
    const persist = async (client: PoolClient) => {
      const result = await submit(client);
      await options.persistSubmission?.(client, result);
      return result;
    };
    result = options.client ? await persist(options.client) : await transaction(persist, pool);
  } catch (error) {
    const { code, constraint } = (error ?? {}) as { code?: string; constraint?: string };
    if (options.clientMessageId && code === '23505' && constraint === 'messages_pkey')
      throw messageIdInUse();
    throw error;
  }
  if (!options.client && inserted) {
    try {
      onAccepted?.(channel);
    } catch {}
  }
  if (!options.client) refresh();
  return result;
}

async function withdraw(
  client: PoolClient,
  turnIds: string[],
  { wholeRequest = false, requireOwnerWords = true, preserveShared = true } = {},
) {
  if (!turnIds.length) return;
  await client.query(
    `WITH RECURSIVE line(id,parent,session_id,start) AS (
       SELECT id,parent_turn_id,session_id,id FROM turns WHERE owner_id=$2 AND id=ANY($1::uuid[])
       UNION
       SELECT p.id,p.parent_turn_id,p.session_id,l.start FROM line l
       JOIN turns p ON $3 AND p.id=l.parent AND p.owner_id=$2 AND p.session_id=l.session_id),
     targets AS (
       SELECT id,start FROM line
       UNION ALL
       SELECT a.id,l.start FROM line l JOIN turns a ON a.parent_turn_id=l.id AND a.owner_id=$2 AND a.session_id=l.session_id
       WHERE a.source IN ('user','task') AND a.status='succeeded' AND a.started_at IS NULL AND a.message_id IS NOT NULL)
     UPDATE turns t SET withdrawn=true FROM targets l
     WHERE t.id=l.id AND t.owner_id=$2
       AND (NOT $4 OR EXISTS(SELECT 1 FROM targets said JOIN turns c ON c.id=said.id WHERE said.start=l.start
         AND (c.message_id IS NOT NULL OR EXISTS(SELECT 1 FROM messages m WHERE m.owner_id=c.owner_id AND m.turn_id=c.id AND m.role='user'))))
       AND (NOT $5 OR t.source<>'task' OR NOT EXISTS(SELECT 1 FROM tasks d
         WHERE d.id=t.session_id AND d.owner_id=t.owner_id AND d.main_message_id IS NOT NULL
           AND (d.source_message_id=t.message_id OR EXISTS(SELECT 1 FROM turns sibling
             WHERE sibling.owner_id=t.owner_id AND sibling.message_id=t.message_id AND sibling.task_id<>d.id))))`,
    [turnIds, ownerId, wholeRequest, requireOwnerWords, preserveShared],
  );
}

export async function cancelTurns(
  client: PoolClient,
  threadId: string,
  scope: {
    sessionId?: string;
    background?: boolean;
    botId?: string | null;
    all?: boolean;
    withdrawRequest?: boolean;
    withdrawWholeRequest?: boolean;
  } = {},
  analytics?: CaptureAnalytics,
  actor: 'owner' | 'agent' = 'owner',
) {
  const capture = snapshotAnalytics(analytics);
  if (scope.all || (!scope.sessionId && !scope.background && !scope.botId)) {
    nextStop.abort();
    nextStop = new AbortController();
  }
  const values = [
    threadId,
    ownerId,
    scope.sessionId ?? null,
    scope.background ?? false,
    scope.botId ?? null,
    scope.all ?? false,
  ];
  const scoped = (alias: string) =>
    `($3::uuid IS NULL OR ${alias}session_id=$3 OR EXISTS(SELECT 1 FROM tasks child
       WHERE child.owner_id=$2 AND child.coordinator_id=$3 AND child.state='open' AND child.session_id=${alias}session_id))
     AND ($6 OR $3::uuid IS NOT NULL OR ${alias}bot_id IS NOT DISTINCT FROM $5::uuid OR
       ($5::uuid IS NULL AND EXISTS(SELECT 1 FROM tasks delegated WHERE delegated.owner_id=$2 AND delegated.session_id=${alias}session_id AND (delegated.report_main OR delegated.coordinator_id IS NOT NULL))))
     AND (NOT $4 OR ${alias}session_id NOT IN ($1,COALESCE($5::uuid,$1)))`;
  const candidates = await client.query<{ id: string; live: boolean }>(
    `SELECT u.id,u.status<>'waiting' OR NOT ${laterSupersedingTurnSql} AS live FROM turns u
     WHERE u.thread_id=$1 AND u.owner_id=$2 AND ${scoped('u.')} AND u.status IN ('queued','running','waiting')`,
    values,
  );
  const cancelledIds = candidates.rows.map(({ id }) => id);
  abortTurns(cancelledIds);
  afterCommit(client, () => abortTurns(cancelledIds));
  const current = await client.query<{
    id: string;
    session_id: string;
    bot_id: string | null;
  }>(
    `UPDATE turns SET status='cancelled',finished_at=now() WHERE thread_id=$1 AND owner_id=$2
       AND ${scoped('turns.')} AND status IN ('queued','running','waiting') RETURNING id,session_id,bot_id`,
    values,
  );
  if (actor === 'owner' && scope.withdrawRequest !== false) {
    const stopped = new Set(current.rows.map((row) => row.id));
    await withdraw(
      client,
      candidates.rows.flatMap(({ id, live }) => (live && stopped.has(id) ? [id] : [])),
      {
        wholeRequest: scope.withdrawWholeRequest !== false,
        requireOwnerWords: scope.withdrawWholeRequest !== false,
        preserveShared: Boolean(scope.sessionId || scope.botId),
      },
    );
  }
  const taskIds = (
    await client.query(
      `SELECT DISTINCT to_jsonb(u)->>'task_id' AS id FROM turns u
       WHERE u.thread_id=$1 AND u.owner_id=$2
         AND ${scoped('u.')} AND to_jsonb(u)->>'task_id' IS NOT NULL`,
      values,
    )
  ).rows.map((row) => row.id);
  const cancelledTasks = taskIds.length
    ? (
        await client.query<{ title: string; session_id: string; bot_id: string | null }>(
          "UPDATE tasks SET state='cancelled',closed_at=now(),updated_at=now() WHERE id=ANY($1::uuid[]) AND owner_id=$2 AND state='open' RETURNING title,session_id,bot_id",
          [taskIds, ownerId],
        )
      ).rows
    : [];
  if (cancelledTasks.some((row) => row.bot_id) && (scope.botId || scope.sessionId))
    await sendDrain(client, threadId);
  const tasks = cancelledTasks.map((row) => ({ title: row.title, sessionId: row.session_id }));
  if (tasks.length)
    afterCommit(client, () => {
      for (const _task of tasks)
        capture?.({ event: 'task_finished', properties: { status: 'cancelled', actor } });
    });
  return {
    tasks,
    ids: current.rows.map((row) => row.id),
    browsers: [
      ...new Set([
        ...current.rows.flatMap((row) =>
          row.session_id !== threadId && row.session_id !== row.bot_id ? [row.session_id] : [],
        ),
        ...cancelledTasks.flatMap((row) =>
          row.session_id !== threadId && row.session_id !== row.bot_id ? [row.session_id] : [],
        ),
      ]),
    ],
  };
}

export function abortTurns(ids: string[]) {
  cancelTurnOperations(ids);
  for (const id of ids) running.get(id)?.abort();
}

export async function stopThread(
  analytics?: CaptureAnalytics,
  scope: { botId?: string; all?: boolean } = {},
) {
  const capture = snapshotAnalytics(analytics);
  const cancelled = await cancellationTransaction(
    async (client) => cancelTurns(client, (await lockThread(client)).id, scope, capture),
    pool,
  );
  abortTurns(cancelled.ids);
  refresh();
  return { browsers: cancelled.browsers };
}

export async function resetThread(expectedThreadId: string, analytics?: CaptureAnalytics) {
  const capture = snapshotAnalytics(analytics);
  const result = await cancellationTransaction(async (client) => {
    const thread = await lockThread(client);
    if (thread.id !== expectedThreadId)
      throw httpError('This conversation has changed. Reload it before clearing messages.');
    const cancelled = await cancelTurns(client, thread.id, { all: true }, capture);
    await client.query('UPDATE threads SET archived_at=now(),updated_at=now() WHERE id=$1', [
      thread.id,
    ]);
    return { cancelled, previousThreadId: thread.id, threadId: (await activeThread(client)).id };
  }, pool);
  abortTurns(result.cancelled.ids);
  const { browsers } = result.cancelled;
  refresh();
  return {
    ok: true,
    threadId: result.threadId,
    previousThreadId: result.previousThreadId,
    browsers,
  };
}

export async function chatRecovery(threadId: string, database: Pool | PoolClient = pool) {
  const { rows } = await database.query<{ turnId: string }>(
    `SELECT u.id AS "turnId" FROM (
       SELECT id,status,context_exhausted,created_at FROM turns
       WHERE owner_id=$1 AND thread_id=$2 AND session_id=$2
       ORDER BY created_at DESC,id DESC LIMIT 1
     ) u JOIN threads th ON th.id=$2 AND th.owner_id=$1 AND th.archived_at IS NULL
     WHERE u.status='failed' AND u.context_exhausted
       AND u.created_at>COALESCE(th.chat_restarted_at,'-infinity')
       AND NOT EXISTS (SELECT 1 FROM turns active WHERE active.owner_id=$1 AND active.thread_id=$2
         AND active.session_id=$2 AND active.status IN ('queued','running'))`,
    [ownerId, threadId],
  );
  return rows[0];
}

export async function restartChatContext(threadId: string, turnId: string) {
  await transaction(async (client) => {
    if (
      (await lockThread(client)).id !== threadId ||
      (await chatRecovery(threadId, client))?.turnId !== turnId
    )
      throw httpError(
        'This chat no longer needs a context restart. Reload it before trying again.',
      );
    await client.query(
      'UPDATE threads SET chat_restarted_at=now(),updated_at=now() WHERE id=$1 AND owner_id=$2',
      [threadId, ownerId],
    );
  }, pool);
  refresh();
  return { ok: true };
}

export const chatClearedMessage =
  'Started a fresh chat. Your tasks, files, accounts and memory are still here. Previous messages are available in search.';

export async function clearChatContext(
  expectedThreadId: string | undefined,
  messageId: string,
  options: { channel?: string; client?: PoolClient; acknowledge?: boolean } = {},
): Promise<SubmitUserMessageResult> {
  const channel = options.channel ?? 'web';
  const clear = async (client: PoolClient) => {
    const thread = await lockThread(client);
    if (expectedThreadId !== undefined && expectedThreadId !== thread.id)
      throw httpError('This conversation changed. Reload it before starting a fresh chat.', 409);
    const previous = (
      await client.query(
        'SELECT m.owner_id,m.thread_id,m.turn_id,u.source_id,u.channel FROM messages m LEFT JOIN turns u ON u.id=m.turn_id WHERE m.id=$1',
        [messageId],
      )
    ).rows[0];
    if (previous) {
      if (
        previous.owner_id !== ownerId ||
        previous.thread_id !== thread.id ||
        previous.source_id !== `clear:${messageId}` ||
        previous.channel !== channel
      )
        throw httpError('This message ID was already used for another request.', 409);
      return { threadId: thread.id, turnId: previous.turn_id as string, messageId };
    }
    afterCommit(client, () => {
      const previous = chatStop;
      chatStop = new AbortController();
      previous.abort(clearedIntakeError());
    });
    await cancelTurns(client, thread.id, { sessionId: thread.id, withdrawRequest: false });
    const turnId = randomUUID();
    await client.query(
      `INSERT INTO turns(id,owner_id,thread_id,session_id,source,source_id,message_id,prompt,channel,status,finished_at)
       VALUES($1,$2,$3,$3,'user',$4,$5,'/clear',$6,'succeeded',now())`,
      [turnId, ownerId, thread.id, `clear:${messageId}`, messageId, channel],
    );
    await client.query(
      'UPDATE threads SET chat_restarted_at=clock_timestamp(),chat_cleared_at=clock_timestamp(),updated_at=now() WHERE id=$1 AND owner_id=$2',
      [thread.id, ownerId],
    );
    await client.query(
      'UPDATE preferences SET phone_offer_turn=NULL WHERE owner_id=$1 AND phone_offer_turn IS NOT NULL',
      [ownerId],
    );
    await client.query(
      "INSERT INTO messages(id,owner_id,thread_id,turn_id,role,text,created_at) VALUES($1,$2,$3,$4,'user','/clear',clock_timestamp())",
      [messageId, ownerId, thread.id, turnId],
    );
    if (options.acknowledge !== false)
      await client.query(
        "INSERT INTO messages(id,owner_id,thread_id,turn_id,role,text,created_at) VALUES($1,$2,$3,$4,'assistant',$5,clock_timestamp())",
        [randomUUID(), ownerId, thread.id, turnId, chatClearedMessage],
      );
    afterCommit(client, refresh);
    return { threadId: thread.id, turnId, messageId };
  };
  return options.client ? clear(options.client) : cancellationTransaction(clear, pool);
}

export async function reactToAssistantMessage(
  messageId: string,
  reaction: MessageReaction | null,
  wake = true,
  messages: Pick<
    ReturnType<typeof createUserMessageService>,
    'answer' | 'submit' | 'accepted'
  > = createUserMessageService(),
  replyChannel?: string,
) {
  if (reaction !== null && !isMessageReaction(reaction))
    throw httpError('Choose one emoji reaction.', 400);
  validateSource(undefined, replyChannel);
  const arrival = stopSignal();
  const target =
    reaction && wake
      ? (
          await pool.query<{ channel: string; bot_id: string | null }>(
            `SELECT COALESCE(u.channel,m.delivered_channel,'web') AS channel,m.bot_id FROM messages m
             JOIN threads th ON th.id=m.thread_id AND th.owner_id=m.owner_id
             LEFT JOIN turns u ON u.id=m.turn_id AND u.owner_id=m.owner_id
             WHERE m.id=$1 AND m.owner_id=$2 AND m.role='assistant' AND th.archived_at IS NULL AND m.hidden_at IS NULL`,
            [messageId, ownerId],
          )
        ).rows[0]
      : undefined;
  const answer =
    reaction && wake && target
      ? await messages.answer(reaction, {
          channel: replyChannel ?? target.channel,
          replyToMessageId: messageId,
          ...(target.bot_id ? { botId: target.bot_id } : {}),
        })
      : undefined;
  let accepted: ((channel: string) => void) | undefined;
  let acceptedChannel: string | undefined;
  const result = await transaction(async (client) => {
    const thread = await lockThread(client);
    const message = (
      await client.query(
        `SELECT m.id,m.reaction,m.reaction_revision,m.bot_id,COALESCE(u.channel,m.delivered_channel,'web') AS channel FROM messages m LEFT JOIN turns u ON u.id=m.turn_id AND u.owner_id=m.owner_id
         WHERE m.id=$1 AND m.owner_id=$2 AND m.role='assistant' AND m.thread_id=$3 AND m.hidden_at IS NULL`,
        [messageId, ownerId, thread.id],
      )
    ).rows[0];
    if (!message) throw httpError('Message not found.', 404);
    if (
      message.reaction === reaction ||
      (message.reaction && reaction && reactionEmoji(message.reaction) === reactionEmoji(reaction))
    )
      return { ok: true, reaction: message.reaction };
    const revision = message.reaction_revision + 1;
    if (reaction && wake) {
      const channel = replyChannel ?? message.channel;
      accepted = messages.accepted?.();
      await messages.submit(reaction, [], {
        sourceId: `reaction-reply:${messageId}:${revision}`,
        channel,
        client,
        replyToMessageId: messageId,
        ...(message.bot_id ? { botId: message.bot_id } : {}),
        answer,
        stopSignal: arrival,
      });
      acceptedChannel = channel;
    }
    const updated = await client.query(
      'UPDATE messages SET reaction=$2,reaction_revision=$3 WHERE id=$1 AND owner_id=$4 AND thread_id=$5 AND hidden_at IS NULL',
      [messageId, reaction, revision, ownerId, thread.id],
    );
    if (!updated.rowCount) throw httpError('Message not found.', 404);
    return { ok: true, reaction };
  }, pool);
  if (acceptedChannel) {
    try {
      accepted?.(acceptedChannel);
    } catch {}
  }
  refresh();
  return result;
}

export async function workOrigin(turnId: string, client: Pool | PoolClient = pool) {
  const row = (
    await client.query<{
      kind: WorkKind;
      task: ModelSelection | null;
      schedule: ModelSelection | null;
    }>(
      `SELECT ${workKindSql('cur')} AS kind,COALESCE(work_task.model,CASE WHEN work_schedule.model IS NULL THEN (SELECT b.model FROM bots b WHERE b.id=cur.bot_id AND b.owner_id=cur.owner_id) END) AS task,work_schedule.model AS schedule
       FROM turns cur ${workOriginSql('cur')} WHERE cur.id=$1 AND cur.owner_id=$2`,
      [turnId, ownerId],
    )
  ).rows[0];
  return row && { kind: row.kind, task: row.task, schedule: row.schedule };
}

export async function resumeTurn(
  turnId: string,
  sourceId: string,
  prompt: string,
  pendingOnly = false,
  client?: PoolClient,
) {
  const create = async (client: PoolClient) => {
    await lockThread(client);
    const turn = (
      await client.query(
        `WITH RECURSIVE copied AS (
           SELECT id,parent_turn_id,session_id,source,withdrawn FROM turns WHERE id=$1 AND owner_id=$2
           UNION
           SELECT p.id,p.parent_turn_id,p.session_id,p.source,p.withdrawn FROM turns p JOIN copied c
             ON c.source='resume' AND p.id=c.parent_turn_id AND p.session_id=c.session_id WHERE p.owner_id=$2
         )
         SELECT u.channel,u.status,u.background,u.prompt,u.session_id,
           EXISTS(SELECT 1 FROM copied WHERE withdrawn) AS withdrawn,th.archived_at IS NULL AS active FROM turns u JOIN threads th ON th.id=u.thread_id
         WHERE u.id=$1 AND u.owner_id=$2`,
        [turnId, ownerId],
      )
    ).rows[0];
    if (pendingOnly && (!turn?.active || !['running', 'waiting'].includes(turn.status)))
      return false;
    await enqueueTurn(
      turn?.background && !turn.withdrawn ? `${prompt}\nThe request was: ${turn.prompt}` : prompt,
      {
        source: 'resume',
        sourceId,
        channel: turn?.channel ?? 'web',
        background: turn?.background ?? false,
        sessionId: turn?.session_id,
        parentTurnId: turnId,
        client,
      },
    );
    return true;
  };
  const resumed = client ? await create(client) : await transaction(create, pool);
  if (resumed && !client) refresh();
  return resumed;
}

export async function resumeAfterPayment(turnId: string, prompt: string, client?: PoolClient) {
  await resumeTurn(turnId, `credentials:${turnId}`, prompt, true, client);
}

export const activeHandoffSql = `u.status='waiting' AND u.waiting_reason='question' AND u.handoff_browser_id IS NOT NULL
    AND NOT ${laterSupersedingTurnSql}`;

export async function resumeAfterHandoff(turnId: string) {
  const resumed = await transaction(async (client) => {
    await lockThread(client);
    const open = await client.query(
      `SELECT 1 FROM turns u JOIN threads th ON th.id=u.thread_id AND th.owner_id=u.owner_id
       WHERE u.owner_id=$1 AND u.id=$2 AND th.archived_at IS NULL AND ${activeHandoffSql}`,
      [ownerId, turnId],
    );
    return (
      Boolean(open.rowCount) &&
      resumeTurn(
        turnId,
        `handoff:${turnId}`,
        'The owner returned control of the browser you handed them. Look at the current page to see what they did there, if anything, then continue the request.',
        false,
        client,
      )
    );
  }, pool);
  if (resumed) refresh();
  return resumed;
}

export function stagedUploadName(id: string, fileName: string): string {
  const rawBase = basename(Buffer.from(fileName, 'utf8').toString('utf8').replace(/\\/g, '/'))
    .replace(/\0/g, '')
    .trim();
  const safeBase = !rawBase || rawBase === '.' || rawBase === '..' ? 'file' : rawBase;
  const dot = safeBase.lastIndexOf('.');
  const candidateExt = dot > 0 ? safeBase.slice(dot) : '';
  const ext = candidateExt && Buffer.byteLength(candidateExt) <= 32 ? candidateExt : '';
  const stem = ext ? safeBase.slice(0, dot) : safeBase;
  const budget = Math.max(16, 200 - Buffer.byteLength(ext));
  let trimmed = '';
  let used = 0;
  for (const ch of stem) {
    const size = Buffer.byteLength(ch);
    if (used + size > budget) break;
    trimmed += ch;
    used += size;
  }
  return `${id}-${trimmed || 'file'}${ext}`;
}

export function resumeAfterConnection(turnId: string, service: string) {
  return resumeTurn(
    turnId,
    `connection:${turnId}`,
    `The ${service} connection is ready. Continue the request.`,
    true,
  );
}

export async function initializeThreads() {
  stopping = false;
  boss.on('error', (error) => logFailure('thread_queue_failed', error));
  await boss.start();
  await boss.createQueue(queue);
}

async function finishTurn(
  client: PoolClient,
  turnId: string,
  status: string,
  fields: {
    waitingReason?: string;
    error?: string;
    handoffBrowserId?: string;
    contextExhausted?: boolean;
  } = {},
) {
  const updated = await client.query(
    "UPDATE turns SET status=$2,waiting_reason=$3,error=$4,handoff_browser_id=$5,context_exhausted=$6,lease_expires_at=NULL,fence_token=fence_token+1,finished_at=now() WHERE id=$1 AND status='running' RETURNING id",
    [
      turnId,
      status,
      fields.waitingReason ?? null,
      fields.error ?? null,
      fields.handoffBrowserId ?? null,
      fields.contextExhausted ?? false,
    ],
  );
  if (updated.rowCount)
    await insertEvent(
      client,
      turnId,
      status,
      status === 'succeeded'
        ? 'Turn finished.'
        : status === 'waiting'
          ? 'Waiting for your input.'
          : (fields.error ?? status),
    );
  return Boolean(updated.rowCount);
}

const interrupted = 'Interrupted.';

function interruption(paused: boolean, desktop: boolean | undefined) {
  const t = ownerText();
  if (!paused) return { reason: t('server.thread.interruptedClosed') };
  return desktop
    ? {
        reason: t('server.thread.interruptedSleep'),
        link: 'server' as const,
      }
    : { reason: t('server.thread.interruptedPaused') };
}

const inactivityLimitCause = () => ({ reason: ownerText()('server.thread.inactivity') });

const runtimeLimitCause = () => ({ reason: ownerText()('server.thread.runtimeLimit') });

const offlineCause =
  /\(transport cause: (ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ENETDOWN)\)\s*\[request phase: [^\]]*\]$/;
const offlineHint = () => ownerText()('server.thread.offlineHint');

function offlineFailure(error: unknown, provider: string | undefined) {
  if (
    !(error instanceof ModelRequestError) ||
    ['compatible', 'bifrost', 'azure', 'amazon-bedrock'].includes(String(provider))
  )
    return;
  const code = offlineCause.exec(error.message)?.[1];
  if (!code) return;
  const name =
    (modelProviderNames as Record<string, string>)[provider ?? ''] ?? 'the model provider';
  return {
    reason: ownerText()('server.thread.offline', { name }),
    code,
  };
}

let scheduleRunsReady = false;

async function scheduleRuns(client: PoolClient) {
  return (scheduleRunsReady ||= Boolean(
    (
      await client.query(
        "SELECT 1 FROM pg_attribute WHERE attrelid=to_regclass('schedule_runs') AND attname='model_failed'",
      )
    ).rowCount,
  ));
}

async function scheduleRunNotice(
  client: PoolClient,
  turnId: string,
  run: Pick<ScheduleRunPresentation, 'outcome' | 'reason' | 'code' | 'link' | 'acted'>,
) {
  if (!(await scheduleRuns(client))) return;
  const row = (
    await client.query<{
      scheduleId: string;
      revision: number;
      title: string;
      dueAt: Date;
      startedAt: Date;
      skipped: ScheduleRunPresentation['skipped'];
      timeZone: string;
      nextRunAt: Date | null;
    }>(
      `UPDATE schedule_runs r SET notice_shown=true FROM turns u, schedules s
       WHERE u.id=$1 AND u.owner_id=$2 AND r.owner_id=u.owner_id AND r.turn_id=u.session_id AND NOT r.notice_shown
         AND s.id=r.schedule_id AND s.owner_id=r.owner_id
         AND ${run.outcome === 'failed' ? 'u.id=u.session_id' : "(jsonb_array_length(r.skipped)>0 OR r.created_at-r.scheduled_for>interval '10 minutes')"}
       RETURNING r.schedule_id AS "scheduleId",r.schedule_revision AS revision,r.title,r.scheduled_for AS "dueAt",r.created_at AS "startedAt",
         r.skipped,r.time_zone AS "timeZone",CASE WHEN s.enabled THEN s.next_run_at END AS "nextRunAt"`,
      [turnId, ownerId],
    )
  ).rows[0];
  if (!row) return;
  return presentationSchema.parse({
    version: 1,
    type: 'schedule-run',
    title: row.title.slice(0, 120).replace(/[\uD800-\uDBFF]$/, ''),
    sources: [],
    scheduleId: row.scheduleId,
    revision: row.revision,
    dueAt: row.dueAt.toISOString(),
    startedAt: row.startedAt.toISOString(),
    skipped: row.skipped,
    timeZone: row.timeZone,
    ...(run.outcome === 'failed' && row.nextRunAt
      ? { nextRunAt: row.nextRunAt.toISOString() }
      : {}),
    ...Object.fromEntries(Object.entries(run).filter(([, value]) => value !== undefined)),
  });
}

async function tookOutsideAction(turnId: string, threadId: string) {
  return Boolean(
    (
      await pool.query(
        `${turnChainSql()} SELECT 1 FROM chain c JOIN turns x ON x.id=c.id AND x.owner_id=$2
         WHERE x.outside_action_at IS NOT NULL
           OR EXISTS (SELECT 1 FROM approvals a WHERE a.owner_id=$2 AND c.id IN (a.turn_id,a.execution_turn_id)
             AND a.status IN ('executing','uncertain','completed'))
           OR EXISTS (SELECT 1 FROM tasks t WHERE t.owner_id=$2 AND t.turn_id=c.id)
         LIMIT 1`,
        [turnId, ownerId, threadId],
      )
    ).rowCount,
  );
}

function failureText(error: unknown) {
  let text = error instanceof Error ? error.message || error.name : String(error);
  if (error instanceof ModelRequestError) text = modelFailureReason(text);
  const advice = error instanceof ModelRequestError ? modelFailureAdvice(text) : '';
  const safe = redactSecretText(text).trim().slice(0, 2_000);
  if (!advice || safe.length + advice.length >= 2_000) return safe || 'Unknown error.';
  return `${safe} ${advice}`;
}

function hostFailure(error: unknown) {
  for (const value of [error, (error as { cause?: unknown } | null | undefined)?.cause]) {
    const { code, address, syscall } = (value ?? {}) as {
      code?: unknown;
      address?: unknown;
      syscall?: unknown;
    };
    if (code === 'ENOSPC' || code === 'EDQUOT')
      return {
        expected: true,
        text: ownerText()('server.thread.diskFull', { detail: failureText(error) }),
      };
    if (syscall === 'connect' && typeof address === 'string' && loopbackHost(address))
      return {
        expected: false,
        text: ownerText()('server.thread.serviceLost', { detail: failureText(error) }),
      };
  }
}

function errorType(error: unknown) {
  const name = !(error instanceof Error)
    ? undefined
    : error.name === 'Error'
      ? error.constructor.name
      : error.name;
  return (
    errorCode(error) ??
    (name && name !== 'Error' && /^[A-Z][A-Za-z]{0,39}Error$/.test(name) ? name : undefined)
  );
}

async function failTurn(
  turnId: string,
  present: ThreadDependencies['present'],
  error = interrupted,
  {
    next,
    failure,
    contextExhausted,
    cause,
    onlyExpired = false,
    expected = false,
    type,
  }: {
    next?: string;
    failure?: 'model' | 'offline' | 'connection_service' | 'preparation_limit' | 'unknown';
    contextExhausted?: boolean;
    cause?: Pick<ScheduleRunPresentation, 'reason' | 'code' | 'link'>;
    onlyExpired?: boolean;
    expected?: boolean;
    type?: string;
  } = {},
) {
  const modelFailure = failure === 'model' || failure === 'offline';
  const failureStream = contextExhausted
    ? 'context-failure'
    : failure === 'offline'
      ? 'offline-failure'
      : modelFailure
        ? 'model-failure'
        : 'failure';
  const turn = await transaction(async (client) => {
    const thread = await lockThread(client);
    const turn = (
      await client.query<{
        thread_id: string;
        owner_started: boolean;
        task_id: string | null;
        work: string | null;
        latest_user_message_id: string | null;
        outside_action: boolean;
        handed_off: boolean;
      }>(
        `${turnChainSql()}, origin AS (
          SELECT u.created_at,u.id FROM turns u JOIN chain c ON c.id=u.id
          ORDER BY u.created_at,u.id LIMIT 1
        ) SELECT u.thread_id,${ownerStarted()} AS owner_started,to_jsonb(u)->>'task_id' AS task_id,
         COALESCE((SELECT t.title FROM tasks t WHERE t.id=(to_jsonb(u)->>'task_id')::uuid AND t.owner_id=u.owner_id),
           CASE WHEN u.source='schedule' THEN split_part(u.prompt,E'\n',1) END) AS work,
         (SELECT m.id FROM messages m LEFT JOIN turns author ON author.id=m.turn_id AND author.owner_id=m.owner_id
          WHERE m.owner_id=$2 AND m.thread_id=u.thread_id AND m.role='user'
            AND (m.turn_id IN (SELECT id FROM chain)
              OR (author.created_at,author.id)<(SELECT created_at,id FROM origin)
              OR (author.id IS NULL AND m.created_at<(SELECT created_at FROM origin)))
          ORDER BY m.created_at DESC,m.id DESC LIMIT 1) AS latest_user_message_id
         ,(EXISTS (SELECT 1 FROM turns x JOIN chain c ON c.id=x.id WHERE x.outside_action_at IS NOT NULL)
           OR EXISTS (SELECT 1 FROM approvals a JOIN chain c ON c.id IN (a.turn_id,a.execution_turn_id)
             WHERE a.owner_id=u.owner_id AND a.status IN ('executing','uncertain','completed'))) AS outside_action
         ,(to_jsonb(u)->>'task_id' IS NULL
           AND EXISTS (SELECT 1 FROM messages m JOIN chain c ON c.id=m.turn_id WHERE m.owner_id=$2 AND m.role='user')
           AND NOT EXISTS (SELECT 1 FROM messages m JOIN chain c ON c.id=m.turn_id
             WHERE m.owner_id=$2 AND m.role='user'
               AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.owner_id=$2 AND t.source_message_id=m.id AND t.state='open'))) AS handed_off
         FROM turns u WHERE u.id=$1 AND u.owner_id=$2 AND u.status='running'
           AND (NOT $4::boolean OR (u.lease_expires_at IS NOT NULL AND u.lease_expires_at<=now()))
         FOR UPDATE`,
        [turnId, ownerId, thread.id, onlyExpired],
      )
    ).rows[0];
    if (!turn) return;
    await finishTurn(client, turnId, 'failed', { error, contextExhausted });
    if (modelFailure || failure === 'preparation_limit') await withdraw(client, [turnId]);
    const task = turn.task_id
      ? (
          await client.query(
            'UPDATE tasks SET updated_at=now() WHERE id=$1 AND owner_id=$2 RETURNING message_id',
            [turn.task_id, ownerId],
          )
        ).rows[0]
      : undefined;
    return { ...turn, taskMessageId: task?.message_id as string | undefined };
  }, pool);
  if (!turn) return false;
  if (!turn.owner_started && !turn.work) return true;
  if (error === interrupted && turn.handed_off) return true;
  const work = turn.owner_started && !turn.task_id ? undefined : (turn.work ?? undefined);
  const acted = Boolean(turn.outside_action && work && !turn.task_id);
  const advice = [next, acted && ownerText()('server.thread.failedOutside')]
    .filter(Boolean)
    .join(' ');
  const presented = modelFailure
    ? undefined
    : await present?.(
        turn.thread_id,
        error === interrupted
          ? { kind: 'interrupted', outsideAction: turn.outside_action, ...(work ? { work } : {}) }
          : {
              kind: 'failed',
              error,
              ...(advice ? { next: advice } : {}),
              ...(work ? { work } : {}),
            },
        undefined,
        turnId,
      ).catch(() => undefined);
  const body =
    typeof presented === 'string' && presented.trim()
      ? presented
      : error === interrupted
        ? `${ownerText()(work ? 'server.thread.interruptedWork' : 'server.thread.interruptedPlain', work ? { work } : {})} ${ownerText()(turn.outside_action ? 'server.thread.interruptedOutside' : 'server.thread.interruptedSafe')}`
        : `${ownerText()(work ? 'server.thread.failedWork' : 'server.thread.failedPlain', work ? { work } : {})} ${error}${advice && (work || failure !== 'offline') ? ` ${advice}` : ''}`;
  const message =
    failure === 'model'
      ? `${body}\n\n[Change the model or check its connection in ${appPages['/settings/models']}](/settings/models).`
      : body;
  await transaction(async (client) => {
    if ((await lockThread(client)).id !== turn.thread_id) return;
    const current = await client.query(
      `SELECT u.id FROM turns u WHERE u.id=$1 AND u.owner_id=$2 AND u.thread_id=$3
       AND status='failed' AND error=$7
       AND ((NOT $6::boolean AND (SELECT id FROM messages WHERE owner_id=$2 AND thread_id=$3 AND role='user'
            ORDER BY created_at DESC,id DESC LIMIT 1) IS NOT DISTINCT FROM $5::uuid)
         OR ($6::boolean AND NOT ${laterSupersedingTurnSql}))
       AND NOT EXISTS (SELECT 1 FROM messages WHERE owner_id=$2 AND thread_id=$3 AND stream_id=$4) FOR UPDATE`,
      [
        turnId,
        ownerId,
        turn.thread_id,
        `${failureStream}:${turnId}`,
        turn.latest_user_message_id,
        Boolean(turn.task_id || work),
        error,
      ],
    );
    if (!current.rowCount) return;
    const ref = { threadId: turn.thread_id, turnId, taskMessageId: turn.taskMessageId };
    const streamId = `${failureStream}:${turnId}`;
    if (failure === 'unknown' && !expected)
      await insertBugReportDraft(
        client,
        ref,
        message.trim(),
        ownerText()('server.thread.unexpectedError', { detail: type ? ` (${type})` : '' }),
        streamId,
      );
    else
      await insertAssistantMessage(
        client,
        ref,
        message.trim(),
        [],
        streamId,
        undefined,
        cause
          ? await scheduleRunNotice(client, turnId, {
              outcome: 'failed',
              ...cause,
              ...(acted ? { acted } : {}),
            })
          : undefined,
      );
    if (modelFailure && (await scheduleRuns(client)))
      await client.query(
        `UPDATE schedule_runs r SET model_failed=true FROM turns u
         WHERE u.id=$1 AND u.owner_id=$2 AND r.owner_id=u.owner_id AND r.turn_id=u.session_id`,
        [turnId, ownerId],
      );
  }, pool);
  return true;
}

function failAtLimit(turnId: string, monthlyUsd?: number) {
  const reason = monthlyUsd === undefined ? limitReachedText() : spendingLimitText(monthlyUsd);
  return failTurn(turnId, undefined, reason, {
    next: ownerText()('server.thread.limitNext'),
    cause: { reason, link: 'usage' },
  });
}

export async function startThreadWorkers(dependencies: ThreadDependencies) {
  const stranded = await pool.query("SELECT id FROM turns WHERE owner_id=$1 AND status='running'", [
    ownerId,
  ]);
  for (const turn of stranded.rows)
    await failTurn(turn.id, dependencies.present, interrupted, {
      cause: interruption(false, dependencies.desktopRuntime),
    });
  await sendDrain(undefined, (await activeThread()).id);
  const start = async () =>
    (drainWorker = await boss.work<{ threadId: string }>(
      queue,
      { localConcurrency: 1, pollingIntervalSeconds: 0.5, batchSize: 20, burstWhenBatchFull: true },
      async (jobs) => {
        for (const threadId of new Set(jobs.map((job) => job.data.threadId)))
          await drainThread(threadId, dependencies);
      },
    ));
  if (dependencies.consumers)
    await dependencies.consumers.register({
      start,
      stop: async (id) => {
        await boss.offWork(queue, { id, wait: true });
        await Promise.allSettled([...inflight]);
      },
    });
  else await start();
}

async function claimTurns(threadId: string) {
  return transaction(async (client) => {
    if ((await lockThread(client)).id !== threadId) return [];
    const busy = await client.query(
      "SELECT session_id,proactive FROM turns WHERE thread_id=$1 AND owner_id=$2 AND status='running'",
      [threadId, ownerId],
    );
    const { rows } = await client.query(
      `SELECT * FROM turns u WHERE thread_id=$1 AND owner_id=$2 AND status='queued'
       AND NOT EXISTS (SELECT 1 FROM turns d WHERE d.owner_id=$2 AND d.session_id=u.session_id AND d.status='queued' AND d.start_after>now())
       ORDER BY created_at,id FOR UPDATE`,
      [threadId, ownerId],
    );
    const sessions = new Set(busy.rows.map((row) => row.session_id as string));
    const claimed = rows.filter((row) => {
      if (sessions.has(row.session_id)) return false;
      sessions.add(row.session_id);
      return true;
    });
    const updated = await client.query<{ id: string; fence_token: number }>(
      `UPDATE turns SET status='running',started_at=now(),fence_token=fence_token+1,
       lease_expires_at=now()+($2::bigint * interval '1 millisecond')
       WHERE id=ANY($1::uuid[]) RETURNING id,fence_token`,
      [claimed.map((row) => row.id), turnLeaseMs],
    );
    const fences = new Map(updated.rows.map((row) => [row.id, row.fence_token]));
    return claimed.map((row) => ({
      ...row,
      fence_token: fences.get(row.id) ?? row.fence_token ?? 0,
    }));
  }, pool);
}

export async function sweepExpiredTurns({
  present,
  desktop,
}: { present?: ThreadDependencies['present']; desktop?: boolean } = {}) {
  await cardInteractions.expireOffers().catch(() => {});
  const { rows } = await pool.query<{ id: string; thread_id: string }>(
    `SELECT id,thread_id FROM turns
     WHERE owner_id=$1 AND status='running' AND lease_expires_at IS NOT NULL AND lease_expires_at<=now()`,
    [ownerId],
  );
  let swept = 0;
  const sweptThreads = new Set<string>();
  for (const row of rows) {
    const active = running.get(row.id);
    const fenced = runningFences.get(row.id);
    if (active && fenced && !stopping && !active.signal.aborted) {
      const renewed = await pool.query(
        `UPDATE turns SET lease_expires_at=now()+($3::bigint * interval '1 millisecond')
         WHERE id=$1 AND owner_id=$2 AND status='running' AND fence_token=$4`,
        [row.id, ownerId, turnLeaseMs, fenced.fenceToken],
      );
      if (renewed.rowCount) continue;
    }
    const cause = interruption(running.has(row.id), desktop);
    if (await failTurn(row.id, present, interrupted, { cause, onlyExpired: true })) {
      swept++;
      sweptThreads.add(row.thread_id);
      fenced?.markLeaseLost();
      abortTurns([row.id]);
    }
  }
  for (const threadId of sweptThreads) await sendDrain(undefined, threadId);
  return swept;
}

export async function reconcileQueuedTurns() {
  if (stopping) return;
  const { rows } = await pool.query<{ thread_id: string }>(
    `SELECT DISTINCT u.thread_id FROM turns u JOIN threads th ON th.id=u.thread_id
     WHERE u.owner_id=$1 AND th.archived_at IS NULL AND u.status='queued'
       AND (u.start_after IS NULL OR u.start_after<=now())
       AND NOT EXISTS (
         SELECT 1 FROM turns r WHERE r.owner_id=$1 AND r.thread_id=u.thread_id
           AND r.session_id=u.session_id AND r.status='running'
       )
       AND NOT EXISTS (
         SELECT 1 FROM turns d WHERE d.owner_id=$1 AND d.session_id=u.session_id
           AND d.status='queued' AND d.start_after>now()
       )`,
    [ownerId],
  );
  for (const row of rows) await sendDrain(undefined, row.thread_id);
}

export async function sweepTurns({
  present,
  desktop,
}: { present?: ThreadDependencies['present']; desktop?: boolean } = {}) {
  await sweepExpiredTurns({ present, desktop }).catch((error) =>
    logFailure('turn_lease_sweep', error),
  );
  await reconcileQueuedTurns().catch((error) => logFailure('thread_drain_failed', error));
}

export async function takeQueuedMessages(turnId: string, sessionId: string, channel: string) {
  return transaction(async (client) => {
    const thread = await lockThread(client);
    const { rows } = await client.query(
      `SELECT u.id,u.status,u.source,u.channel,u.message_id,u.prompt,to_jsonb(u)->>'task_id' AS task_id,(to_jsonb(u)->>'task_revision')::integer AS task_revision FROM turns u
       WHERE u.thread_id=$1 AND u.owner_id=$2 AND u.session_id=$4 AND (u.status='queued' OR u.id=$3)
       ORDER BY u.created_at,u.id FOR UPDATE OF u`,
      [thread.id, ownerId, turnId, sessionId],
    );
    if (!rows.some((row) => row.id === turnId && row.status === 'running')) throw turnStopped();
    const queued = rows.filter((row) => row.status === 'queued');
    const end = queued.findIndex(
      (row) => !['user', 'task'].includes(row.source) || row.channel !== channel || !row.message_id,
    );
    const taken = end < 0 ? queued : queued.slice(0, end);
    if (!taken.length) return [];
    const ids = taken.map((row) => row.id);
    await client.query(
      'UPDATE messages SET turn_id=$1 WHERE turn_id=ANY($2::uuid[]) AND owner_id=$3',
      [turnId, ids, ownerId],
    );
    await client.query(
      "UPDATE turns SET status='succeeded',finished_at=now(),parent_turn_id=$2 WHERE id=ANY($1::uuid[]) AND owner_id=$3",
      [ids, turnId, ownerId],
    );
    for (const row of taken) {
      if (row.task_id)
        await client.query(
          `UPDATE tasks SET applied_revision=GREATEST(applied_revision,$2),
           turn_id=CASE WHEN turn_id=ANY($4::uuid[]) THEN $5 ELSE turn_id END WHERE id=$1 AND owner_id=$3`,
          [row.task_id, row.task_revision, ownerId, ids, turnId],
        );
    }
    return taken.map((row) => ({
      id: row.message_id as string,
      text: row.prompt as string,
    }));
  }, pool);
}

async function hasQueuedMessages(sessionId: string, channel: string) {
  const { rows } = await pool.query<{ source: string; channel: string; message_id: string | null }>(
    `SELECT u.source,u.channel,u.message_id FROM turns u
     WHERE u.owner_id=$1 AND u.session_id=$2 AND u.status='queued'
     ORDER BY u.created_at,u.id LIMIT 1`,
    [ownerId, sessionId],
  );
  const next = rows[0];
  return Boolean(
    next && ['user', 'task'].includes(next.source) && next.channel === channel && next.message_id,
  );
}

async function drainThread(threadId: string, dependencies: ThreadDependencies) {
  if (stopping) return;
  await dependencies.taskChecks?.(threadId).catch(async (error) => {
    logFailure('task_check_failed', error, { threadId });
    await sendDrain(undefined, threadId, new Date(Date.now() + 60_000)).catch(() => {});
  });
  const claimed = await claimTurns(threadId);
  if (claimed.length) refresh();
  for (const turn of claimed) {
    const execute = () => executeTurn(turn, dependencies);
    const work = (
      dependencies.observeTurn
        ? dependencies.observeTurn(turn.id, execute, turn.session_id, turnAnalyticsSession(turn))
        : execute()
    )
      .catch((error) => logFailure('turn_unfinished', error, { threadId, turnId: turn.id }))
      .then(() => drainNext(threadId))
      .finally(refresh);
    inflight.add(work);
    void work.finally(() => inflight.delete(work));
  }
}

async function drainNext(threadId: string) {
  let failure: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await sendDrain(undefined, threadId);
    } catch (error) {
      failure = error;
      await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** attempt));
    }
  }
  logFailure('thread_drain_failed', failure, { threadId });
}

type StoredAttachment = Partial<Pick<Artifact, 'id' | 'name' | 'mimeType' | 'source'>>;

async function loadMessage(messageId: string | null) {
  const message = messageId
    ? (
        await pool.query(
          `SELECT s.mentions,s.attachments,s.audio_caption,r.audio_caption AS reply_audio_caption,r.id,r.role,COALESCE(s.reply_quote,r.text) AS text,r.attachments AS reply_attachments,r.presentation,r.answer_choices,
           s.role='user' AND NOT EXISTS (
             SELECT 1 FROM messages earlier WHERE earlier.owner_id=s.owner_id AND earlier.thread_id=s.thread_id
               AND earlier.role='user' AND (earlier.created_at,earlier.id)<(s.created_at,s.id)
           ) AS first_conversation_turn
           FROM messages s LEFT JOIN messages r ON r.id=s.reply_to_message_id AND r.owner_id=s.owner_id AND r.thread_id=s.thread_id AND r.hidden_at IS NULL
           WHERE s.id=$1 AND s.owner_id=$2`,
          [messageId, ownerId],
        )
      ).rows[0]
    : undefined;
  const replyTo = message?.id
    ? {
        id: message.id as string,
        role: message.role as string,
        text: message.text as string,
        ...(typeof message.reply_audio_caption === 'string'
          ? { audioCaption: message.reply_audio_caption }
          : {}),
        attachments: message.reply_attachments,
        presentation: message.presentation,
        answerChoices: message.answer_choices,
      }
    : undefined;
  return {
    mentions: (message?.mentions ?? []) as BotMention[],
    ...(typeof message?.audio_caption === 'string'
      ? { audioCaption: message.audio_caption as string }
      : {}),
    voice: ((message?.attachments ?? []) as StoredAttachment[]).some((file) =>
      file.mimeType?.startsWith('audio/'),
    ),
    firstConversationTurn: message?.first_conversation_turn === true,
    inputAttachments: (message?.attachments ?? []) as StoredAttachment[],
    uploads: [
      ...((message?.attachments ?? []) as StoredAttachment[]),
      ...((replyTo?.attachments ?? []) as StoredAttachment[]),
    ],
    replyTo,
  };
}

async function loadTurnContext(turn: any, dependencies: ThreadDependencies) {
  const threadId = turn.thread_id as string;
  const sourceMessageId: string | null = turn.message_id ?? null;
  const [
    source,
    history,
    previous,
    preferences,
    account,
    memory,
    learnedSkills,
    connectedApps,
    mcpServers,
    confirmedActions,
    restarted,
    language,
    team,
    approvals,
  ] = await Promise.all([
    loadMessage(sourceMessageId),
    pool.query(
      `WITH seen AS (SELECT max(started_at) AS at FROM turns
         WHERE owner_id=$1 AND thread_id=$2 AND session_id=$6 AND id<>$4),
       ${backgroundBoundarySql('$1', '$2', '$4')}
       SELECT id,role,text,audio_caption AS "audioCaption",created_at AS "createdAt",reaction,attachments,presentation,answer_choices AS "answerChoices",unseen,turn_id AS "turnId" FROM (
       SELECT m.role,m.text,m.audio_caption,m.created_at,m.id,m.reaction,m.attachments,m.presentation,m.answer_choices,m.turn_id,
       COALESCE(u.background AND m.created_at > COALESCE(seen.at,'-infinity'),false) AS unseen
       FROM messages m JOIN threads th ON th.id=m.thread_id CROSS JOIN seen CROSS JOIN boundary
       LEFT JOIN turns u ON u.id=m.turn_id AND u.owner_id=m.owner_id
       WHERE m.owner_id=$1 AND m.thread_id=$2 AND m.hidden_at IS NULL AND m.id IS DISTINCT FROM $3::uuid
       AND m.approval_answer IS NULL AND NOT (m.role='user' AND ${withdrawnSql('m')})
       AND NOT (m.role='user' AND u.status='queued')
       AND ($6::uuid<>$2::uuid OR m.created_at>COALESCE(th.chat_restarted_at,'-infinity'))
       AND (NOT $5::boolean OR ${backgroundVisibilitySql('$6')})
       AND m.bot_id IS NOT DISTINCT FROM (SELECT cur.bot_id FROM turns cur WHERE cur.id=$4 AND cur.owner_id=$1)
       ORDER BY m.created_at DESC,m.id DESC LIMIT 30) m ORDER BY created_at,id`,
      [ownerId, threadId, sourceMessageId, turn.id, Boolean(turn.background), turn.session_id],
    ),
    pool.query<{ status: string; error: string | null; withdrawn: boolean }>(
      `SELECT status,error,withdrawn FROM turns WHERE owner_id=$1 AND session_id=$2 AND id<>$3 AND started_at IS NOT NULL
         AND (created_at,id)<(SELECT created_at,id FROM turns WHERE id=$3)
         ORDER BY created_at DESC,id DESC LIMIT 1`,
      [ownerId, turn.session_id, turn.id],
    ),
    pool.query(
      'SELECT time_zone,locale,hour_cycle,notification_rule,rules,quiet_hours_enabled,quiet_start,quiet_end,computer_use,chrome_browser FROM preferences WHERE owner_id=$1',
      [ownerId],
    ),
    dependencies.accountProfile?.().catch(() => undefined),
    dependencies.memoryContext?.().catch(() => ''),
    dependencies.learnedSkills?.().catch(() => undefined),
    turn.background
      ? dependencies.connectedApps?.()
      : dependencies.connectedApps?.().catch(() => undefined),
    dependencies.mcpServers?.().catch(() => undefined),
    dependencies.stoppedOutcomes?.(turn.id),
    turn.session_id === threadId
      ? pool.query<{ at: Date | null }>(
          'SELECT chat_restarted_at AS at FROM threads WHERE id=$1 AND owner_id=$2',
          [threadId, ownerId],
        )
      : turn.bot_id && turn.session_id === turn.bot_id
        ? pool.query<{ at: Date | null }>(
            `SELECT th.created_at AS at FROM threads th JOIN bots b ON b.owner_id=th.owner_id AND b.id=$3
             WHERE th.id=$1 AND th.owner_id=$2 AND th.created_at>b.created_at`,
            [threadId, ownerId, turn.bot_id],
          )
        : undefined,
    loadConversationLanguage(
      pool,
      ownerId,
      threadId,
      undefined,
      turn.background ? { turnId: turn.id, sessionId: turn.session_id } : undefined,
      turn.bot_id ?? null,
    ),
    pool.query<{ id: string; uid: number; name: string; job: string; instructions: string }>(
      'SELECT id,uid,name,job,instructions FROM bots WHERE owner_id=$1 AND archived_at IS NULL ORDER BY created_at,id',
      [ownerId],
    ),
    pool.query<{ title: string; status: string; createdAt: Date }>(
      `SELECT COALESCE(a.title,a.action) AS title,a.status,a.created_at AS "createdAt" FROM approvals a
         LEFT JOIN turns t ON t.id=a.turn_id AND t.owner_id=a.owner_id
         WHERE a.owner_id=$1 AND a.thread_id=$2 AND a.created_at>now()-interval '24 hours'
           AND t.bot_id IS NOT DISTINCT FROM $3::uuid
         ORDER BY a.created_at DESC,a.id DESC LIMIT 10`,
      [ownerId, threadId, turn.bot_id ?? null],
    ),
  ]);
  const preference = preferences.rows[0];
  const bot = team.rows.find((row) => row.id === turn.bot_id);
  if (turn.bot_id && !bot) throw turnStopped();
  const related =
    !turn.background && sourceMessageId && dependencies.recall
      ? await dependencies
          .recall(
            String(turn.prompt ?? ''),
            history.rows[0]?.createdAt,
            sourceMessageId,
            turn.bot_id ?? null,
          )
          .catch(() => [])
      : [];
  const timeZone: string | undefined = preference?.time_zone || undefined;
  return {
    sourceMessageId,
    ...source,
    history: history.rows,
    context: {
      ...(restarted?.rows[0]?.at ? { contextRestart: restarted.rows[0].at.toISOString() } : {}),
      firstConversationTurn: source.firstConversationTurn,
      timeZone,
      locale: preference?.locale || formattingLocale(timeZone ? timeZoneRegion(timeZone) : null),
      hourCycle: preference?.hour_cycle || defaultPreferences.hourCycle,
      notificationRule: preference?.notification_rule ?? defaultPreferences.notificationRule,
      rules: preference?.rules ?? defaultPreferences.rules,
      quietHours: isQuietTime({
        ...defaultPreferences,
        timeZone: timeZone ?? null,
        quietHoursEnabled: preference?.quiet_hours_enabled ?? defaultPreferences.quietHoursEnabled,
        quietStart: preference?.quiet_start ?? defaultPreferences.quietStart,
        quietEnd: preference?.quiet_end ?? defaultPreferences.quietEnd,
      }),
      ...(account ? { account } : {}),
      memory: memory ?? '',
      ...(previous.rows[0]?.status === 'failed' && previous.rows[0].error
        ? { previousFailure: previous.rows[0].error }
        : {}),
      ...(previous.rows[0]?.withdrawn
        ? {
            withdrawnRequest:
              previous.rows[0].status === 'failed' ? ('failed' as const) : ('stopped' as const),
          }
        : {}),
      ...(confirmedActions?.length ? { confirmedActions } : {}),
      ...(approvals.rows.length
        ? {
            approvals: approvals.rows.map(({ title, status, createdAt }) => ({
              title,
              status,
              createdAt: createdAt.toISOString(),
            })),
          }
        : {}),
      ...(related.length ? { relatedConversation: related } : {}),
      conversationLanguage: language,
      ...(learnedSkills?.length ? { learnedSkills } : {}),
      ...(connectedApps ? { connectedApps } : {}),
      ...(dependencies.localFiles ? { localFiles: true } : {}),
      ...(dependencies.computerUse
        ? preference?.computer_use
          ? { computerUse: true }
          : { computerUseOff: true }
        : {}),
      ...(dependencies.chromeBrowser
        ? preference?.chrome_browser
          ? { chromeBrowser: true }
          : { chromeBrowserOff: true }
        : {}),
      ...(mcpServers?.length ? { mcpServers } : {}),
      ...(bot ? { bot } : {}),
      mentions: source.mentions.flatMap((pin) =>
        team.rows
          .filter((b) => b.id === pin.botId)
          .map(({ id, name, job }) => ({ id, name, job, label: pin.name })),
      ),
      bots: team.rows.map(({ id, name, job }) => ({ id, name, job })),
    },
  };
}

async function analyticsWork(turn: any) {
  const chain = await pool.query<{
    source: TurnSource;
    background: boolean;
    session_id: string;
    depth: number;
    owner_requested: boolean;
  }>(
    `WITH RECURSIVE chain AS (
      SELECT u.id,u.parent_turn_id,u.source,u.background,u.session_id,u.message_id,0 AS depth,ARRAY[u.id] AS path
      FROM turns u WHERE u.id=$1 AND u.owner_id=$2 AND u.thread_id=$3
      UNION ALL
      SELECT u.id,u.parent_turn_id,u.source,u.background,u.session_id,u.message_id,c.depth+1,c.path||u.id
      FROM chain c JOIN turns u ON u.id=c.parent_turn_id AND u.owner_id=$2 AND u.thread_id=$3
      WHERE NOT u.id=ANY(c.path)
    ) SELECT source,background,session_id,depth,
      source='user' OR (source IN ('task','resume') AND EXISTS (
        SELECT 1 FROM messages m WHERE m.id=chain.message_id AND m.owner_id=$2 AND m.thread_id=$3 AND m.role='user'
      )) AS owner_requested
      FROM chain WHERE session_id=$4 ORDER BY depth`,
    [turn.id, ownerId, turn.thread_id, turn.session_id],
  );
  const root = chain.rows.at(-1) ?? turn;
  const request = chain.rows.find((row) => row.source !== 'resume' || row.owner_requested);
  return {
    work_type: (root.source === 'schedule'
      ? 'scheduled'
      : root.background || root.source === 'event' || root.source === 'task'
        ? 'background'
        : 'immediate') as 'immediate' | 'scheduled' | 'background',
    owner_requested: request?.owner_requested ?? turn.source === 'user',
  };
}

async function executeTurn(turn: any, dependencies: ThreadDependencies) {
  const startedAt = Date.now();
  const providerChannel = String(turn.channel).split(':')[0];
  let routed: Awaited<ReturnType<NonNullable<ThreadDependencies['workModel']>>>;
  let routeError: unknown;
  try {
    routed = await dependencies.workModel?.(turn.id);
  } catch (error) {
    routeError = error;
  }
  const selectedModel = routed
    ? { provider: routed.provider, name: routed.name, configured: true }
    : dependencies.currentModel?.();
  const model = selectedModel?.configured
    ? analyticsModel(selectedModel.provider, selectedModel.name)
    : undefined;
  const work = dependencies.analytics
    ? await analyticsWork(turn).catch(() => undefined)
    : undefined;
  const scheduleDefault =
    work?.work_type === 'scheduled'
      ? await dependencies.scheduleDefault?.(turn.id as string).catch(() => undefined)
      : undefined;
  const analyticsProperties = {
    ...work,
    ...(dependencies.taskClassification ? { task_taxonomy_version: 1 as const } : {}),
    source: turn.source as TurnSource,
    channel: (['web', 'telegram', 'whatsapp'].includes(providerChannel)
      ? providerChannel
      : 'other') as 'web' | 'telegram' | 'whatsapp' | 'other',
    background: Boolean(turn.background),
    chat: (turn.bot_id ? 'bot' : 'nod') as 'nod' | 'bot',
    ...model,
  };
  let outcome: Extract<AnalyticsEvent, { event: 'turn_completed' }>['properties']['outcome'] =
    'failed';
  let waitingReason: 'question' | 'approval' | 'credentials' | undefined;
  let limited = false;
  let failure: 'model' | 'offline' | 'connection_service' | 'preparation_limit' | 'unknown' =
    'unknown';
  let modelFailure: { kind: Exclude<ModelFailure['kind'], 'preparation_limit'>; status?: number } =
    {
      kind: 'unknown',
    };
  let modelOutput = false;
  let settledTurn = false;
  if (work)
    dependencies.analytics?.({
      event: 'turn_started',
      properties: { ...analyticsProperties, ...work },
    });
  const turnId = turn.id as string;
  const fenceToken = typeof turn.fence_token === 'number' ? turn.fence_token : undefined;
  const threadId = turn.thread_id as string;
  const ref: TurnRef = { threadId, turnId, browserId: turn.session_id, chat: turn.bot_id ?? null };
  const artifacts = dependencies.artifacts ?? localArtifacts;
  const controller = new AbortController();
  const { signal } = controller;
  running.set(turnId, controller);
  if (stopping) controller.abort();
  let leaseLost = false;
  if (fenceToken !== undefined)
    runningFences.set(turnId, {
      fenceToken,
      markLeaseLost: () => {
        leaseLost = true;
      },
    });
  const renewLease = () => {
    if (settledTurn || signal.aborted || stopping) return;
    void pool
      .query(
        `UPDATE turns SET lease_expires_at=now()+($3::bigint * interval '1 millisecond')
         WHERE id=$1 AND owner_id=$2 AND status='running'
           AND (($4::integer IS NOT NULL AND fence_token=$4)
             OR ($4::integer IS NULL AND (lease_expires_at IS NULL OR lease_expires_at>now())))`,
        [turnId, ownerId, turnLeaseMs, fenceToken ?? null],
      )
      .then(({ rowCount }) => {
        if (
          !rowCount &&
          !settledTurn &&
          !signal.aborted &&
          !stopping &&
          running.get(turnId) === controller
        ) {
          leaseLost = true;
          abortTurns([turnId]);
        }
      })
      .catch(() => {});
  };
  const leaseTimer = setInterval(renewLease, turnHeartbeatMs);
  leaseTimer.unref();
  const inactivityTimeoutMs = dependencies.turnInactivityMs ?? turnInactivityMs;
  const maxWallClockMs = dependencies.turnMaxWallClockMs ?? turnMaxWallClockMs;
  let timeoutKind: 'inactivity' | 'ceiling' | undefined;
  let lastProgressAt = performance.now();
  let activeBoundedCalls = 0;
  let inactivityTimer: ReturnType<typeof setTimeout> | undefined;
  const touchProgress = () => {
    lastProgressAt = performance.now();
  };
  const scheduleInactivityCheck = () => {
    clearTimeout(inactivityTimer);
    inactivityTimer = undefined;
    if (settledTurn || signal.aborted || stopping || activeBoundedCalls > 0) return;
    const remaining = inactivityTimeoutMs - (performance.now() - lastProgressAt);
    if (remaining <= 0) {
      timeoutKind ??= 'inactivity';
      abortTurns([turnId]);
      return;
    }
    inactivityTimer = setTimeout(scheduleInactivityCheck, remaining);
    inactivityTimer.unref();
  };
  const holdProgress = async <T>(work: () => Promise<T>) => {
    activeBoundedCalls++;
    clearTimeout(inactivityTimer);
    inactivityTimer = undefined;
    try {
      return await work();
    } finally {
      activeBoundedCalls = Math.max(0, activeBoundedCalls - 1);
      touchProgress();
      scheduleInactivityCheck();
    }
  };
  const timeoutFailure = () =>
    timeoutKind === 'ceiling'
      ? {
          message: 'This turn reached its 4-hour runtime limit and was stopped.',
          cause: runtimeLimitCause(),
        }
      : {
          message: 'This turn made no progress for 30 minutes and was stopped.',
          cause: inactivityLimitCause(),
        };
  scheduleInactivityCheck();
  const wallClockTimer = setTimeout(() => {
    timeoutKind ??= 'ceiling';
    abortTurns([turnId]);
  }, maxWallClockMs);
  wallClockTimer.unref();
  const current = async <T>(operation: (client: PoolClient) => Promise<T>) => {
    if (signal.aborted) throw turnStopped();
    return withTurnLock({ turnId, signal, fenceToken }, operation);
  };
  const ensureCurrent = () => current(async () => {});
  const intentLine =
    dependencies.activityLine && !turn.background && providerChannel === 'web'
      ? dependencies.activityLine
      : undefined;
  const intentFailed = (error: unknown) => {
    if (!signal.aborted) logFailure('activity_line_failed', error, { threadId, turnId });
  };
  if (
    intentLine &&
    turn.source === 'user' &&
    !String(turn.source_id ?? '').startsWith('reaction-reply:') &&
    String(turn.prompt ?? '').trim()
  )
    void showIntent(turn, turn.prompt, 0, intentLine, signal, current).catch(intentFailed);
  const fenced =
    <A extends unknown[], R>(call: (...args: A) => Promise<R>) =>
    async (...args: A) => {
      await ensureCurrent();
      touchProgress();
      try {
        return await call(...args);
      } finally {
        touchProgress();
      }
    };
  const replies: Array<{ id: string; text: string; source: string }> = [];
  const filed: Array<{ id: string; name: string }> = [];
  let replyCommitted = false;
  let taskStarted = false;
  let assignmentResult: string | undefined;
  let explicitAudio = false;
  const published = new Map<string, Artifact>();
  let sourceMessageId: string | null = null;
  const ownerMessageIds: string[] = [];
  const burst: string[] = [];
  const merged = (id: string) => (burst.includes(id) ? burst.at(-1)! : id);
  const ownerRequest = (request: unknown) => {
    if (request !== undefined) {
      if (typeof request !== 'string' || !ownerMessageIds.includes(request))
        throw new Error(
          'request must be currentMessageId or the messageId of an owner message sent while you worked.',
        );
      return merged(request);
    }
    if (new Set(ownerMessageIds.map(merged)).size > 1)
      throw new Error(
        'The owner sent several messages during this turn. Set request to the messageId of the one this work serves.',
      );
    return sourceMessageId;
  };
  const plainReplies: Array<{
    id: string;
    text: string;
    sourceMessageId: string | null;
    handoff: boolean;
  }> = [];
  const fetchPresentationAssets = async (presentation?: Presentation) => {
    const [pictures, map] = await Promise.all([
      cardPictures(presentation, dependencies.cardImage, signal),
      cardMap(presentation, dependencies.mapTile, signal),
    ]);
    return { pictures, map };
  };
  const storePresentationAssets = async (
    client: PoolClient,
    presentation: Presentation | undefined,
    assets: Awaited<ReturnType<typeof fetchPresentationAssets>>,
    cleanup: Array<() => Promise<void>>,
  ) => {
    if (!presentation) return undefined;
    const stored = [];
    for (const [index, picture] of assets.pictures.entries()) {
      if (!picture) {
        stored.push(null);
        continue;
      }
      const alt = pictureAlt(presentation, index);
      const artifact = await artifacts.storeArtifact(
        Buffer.from(picture.bytes),
        `${alt}.${picture.mimeType.split('/')[1]}`,
        picture.mimeType,
        threadId,
        client,
        (remove) => cleanup.push(remove),
      );
      stored.push({ artifactId: artifact.id, alt });
    }
    let next = withPictures(presentation, stored);
    if (next.type === 'items') {
      const { map: _map, ...card } = next;
      const tiles = [];
      for (const [index, tile] of (assets.map?.tiles ?? []).entries()) {
        const storedTile = await artifacts.storeArtifact(
          Buffer.from(tile.bytes),
          `map-tile-${index + 1}.${tile.mimeType.split('/')[1]}`,
          tile.mimeType,
          threadId,
          client,
          (remove) => cleanup.push(remove),
        );
        tiles.push({ artifactId: storedTile.id, alt: 'Map tile' });
      }
      next = {
        ...card,
        ...(assets.map && {
          map: {
            zoom: assets.map.frame.zoom,
            x: assets.map.frame.x,
            y: assets.map.frame.y,
            columns: assets.map.frame.columns,
            tiles,
          },
        }),
      };
    }
    return next;
  };
  const post = async (
    text: string,
    attachments: Artifact[] = [],
    streamId?: string,
    replyToMessageId?: string | null,
    presentation?: Presentation,
    handoff = false,
  ) => {
    const source = text;
    const postedFor = sourceMessageId;
    let plain = !attachments.length && !presentation;
    const created = new Map<string, Artifact>();
    const cleanup: Array<() => Promise<void>> = [];
    let rolledBack = false;
    let posted: string | undefined;
    const assets = await fetchPresentationAssets(presentation);
    const references = replyFileReferences(text);
    const stagedFiles = new Map<
      string,
      { bytes: Buffer; resolved: ReturnType<typeof artifacts.resolvePublication> }
    >();
    const skippedPaths = new Set<string>();
    for (const reference of references) {
      const path = posix.resolve(`/workspace/${threadId}`, reference.path);
      if (published.has(path) || stagedFiles.has(path) || skippedPaths.has(path)) continue;
      const read = dependencies.readArtifact;
      if (!read) throw new Error('Workspace file delivery is unavailable.');
      await ensureCurrent();
      try {
        const resolved = artifacts.resolvePublication(threadId, path);
        const bytes = Buffer.from(
          await read(threadId, resolved.relativePath, fileBytes, 'publication'),
        );
        stagedFiles.set(path, { bytes, resolved });
      } catch (error) {
        if (signal.aborted) throw error;
        skippedPaths.add(path);
        logFailure('reply_file_skipped', error, { threadId, turnId });
      }
    }
    try {
      const id = await current(async (client) => {
        afterRollback(client, () => {
          rolledBack = true;
        });
        presentation = await storePresentationAssets(client, presentation, assets, cleanup);
        const files = new Map(attachments.map((file) => [file.id, file]));
        const replacements: Array<{ start: number; end: number; artifact: Artifact }> = [];
        for (const reference of references) {
          const path = posix.resolve(`/workspace/${threadId}`, reference.path);
          if (skippedPaths.has(path)) continue;
          let artifact = created.get(path) ?? published.get(path);
          if (!artifact) {
            const staged = stagedFiles.get(path);
            if (!staged) continue;
            await client.query('SAVEPOINT reply_file');
            try {
              const plan = await artifacts.planArtifact(
                threadId,
                staged.resolved,
                staged.bytes,
                client,
              );
              artifact =
                plan.existing ??
                (await artifacts.storeArtifact(
                  staged.bytes,
                  staged.resolved.fileName,
                  staged.resolved.mimeType,
                  threadId,
                  client,
                  (remove) => cleanup.push(remove),
                  false,
                  plan.version,
                ));
              await client.query('RELEASE SAVEPOINT reply_file');
            } catch (error) {
              if (signal.aborted) throw error;
              await client.query('ROLLBACK TO SAVEPOINT reply_file');
              await client.query('RELEASE SAVEPOINT reply_file');
              logFailure('reply_file_skipped', error, { threadId, turnId });
              continue;
            }
            created.set(path, artifact);
          }
          files.set(artifact.id, artifact);
          replacements.push({ ...reference, artifact });
        }
        if (files.size) plain = false;
        for (const { start, end, artifact } of replacements.reverse()) {
          const label = artifact.name.replace(/([\\`*_<>\[\]])/g, '\\$1');
          text = `${text.slice(0, start)}[${label}](${artifact.url})${text.slice(end)}`;
        }
        signal.throwIfAborted();
        return insertAssistantMessage(
          client,
          ref,
          text,
          [...files.values()],
          streamId,
          replyToMessageId,
          presentation,
          undefined,
          dependencies.analytics,
        );
      });
      const spoken = presentation && !text.trim() ? presentationText(presentation) : text;
      replyCommitted ||= Boolean(text.trim() || attachments.length || created.size || presentation);
      if (spoken.trim()) replies.push({ id, text: spoken, source });
      if (plain && spoken.trim())
        plainReplies.push({ id, text: spoken, sourceMessageId: postedFor, handoff });
      posted = id;
    } catch (error) {
      if (rolledBack) await Promise.allSettled(cleanup.map((remove) => remove()));
      throw error;
    }
    for (const [path, artifact] of created) published.set(path, artifact);
    refresh();
    return posted!;
  };
  const shared: Artifact[] = [];
  try {
    if (
      (turn.source_id && (await dependencies.skipTurn?.(turn.source_id))) ||
      (turn.bot_id &&
        !(
          await pool.query(
            'SELECT 1 FROM bots WHERE id=$1 AND owner_id=$2 AND archived_at IS NULL',
            [turn.bot_id, ownerId],
          )
        ).rowCount)
    ) {
      await current((client) => finishTurn(client, turnId, 'cancelled'));
      outcome = 'skipped';
      return;
    }
    await dependencies.startTurn?.(ref);
    const taskContext = await dependencies.taskContext?.(ref);
    if (taskContext?.messageId) ref.taskMessageId = taskContext.messageId;
    const workspaceDir = turnWorkspaceDir(threadId, turn.bot_id, taskContext?.id);
    ref.workspaceDir = workspaceDir;
    const resolveWorkspacePath = (path: string) =>
      path && !path.includes('\0') && !path.includes('\\')
        ? posix.resolve(workspaceDir, path)
        : path;
    const ownerTask = Boolean(taskContext) && ownerTaskSources.includes(turn.source);
    const tasks = await dependencies.taskLedger?.(threadId);
    const workspacePath = join(dataRoot, 'workspaces', threadId);
    await mkdir(workspacePath, { recursive: true });
    const workspaceReference = (path: string) =>
      taskContext || turn.bot_id ? `/workspace/${threadId}/${path}` : path;
    const stage = async (
      id: string,
      fileName: string,
      bytes: Uint8Array,
      operation?: AbortSignal,
    ) => {
      operation?.throwIfAborted();
      const name = stagedUploadName(id, fileName);
      if (dependencies.writeArtifact)
        await dependencies.writeArtifact(threadId, name, bytes, operation);
      else
        await writeFile(join(workspacePath, name), bytes, {
          mode: 0o644,
          flag: constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW,
          signal: operation,
        });
      operation?.throwIfAborted();
      return name;
    };
    const inline = async (action: string, result: unknown, operation = signal, nested = false) => {
      operation.throwIfAborted();
      const value = await inlineAppResult(
        result,
        async (text) => {
          if (dependencies.workspaceAvailable?.() === false)
            throw new Error('Nod’s workspace is unavailable right now');
          return workspaceReference(
            await stage(
              randomUUID(),
              `${action.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80)}.json`,
              Buffer.from(text),
              operation,
            ),
          );
        },
        dependencies.mailCheck ?? noMailCheck,
        operation,
        nested,
      );
      operation.throwIfAborted();
      return value;
    };
    const confirmed = await dependencies.executeConfirmation?.(turnId, signal);
    if (confirmed) turn.prompt = confirmed.prompt;
    await ensureCurrent();
    const loaded = await loadTurnContext(turn, dependencies);
    const proactivity = await dependencies.proactivity?.(ref, signal);
    sourceMessageId = loaded.sourceMessageId;
    if (sourceMessageId) {
      ownerMessageIds.push(sourceMessageId);
      burst.push(sourceMessageId);
    }
    let initialPrompt = String(turn.prompt ?? '');
    if (
      burstCoalesceMs > 0 &&
      turn.source === 'user' &&
      !turn.background &&
      turn.session_id === (turn.bot_id ?? threadId)
    ) {
      const extra = await takeQueuedMessages(turnId, turn.session_id, turn.channel);
      if (extra.length) {
        sourceMessageId = extra.at(-1)!.id;
        ownerMessageIds.push(...extra.map((message) => message.id));
        burst.push(...extra.map((message) => message.id));
        const parts = [{ text: initialPrompt, audioCaption: loaded.audioCaption }];
        for (const message of extra) {
          const loadedExtra = await loadMessage(message.id);
          loaded.uploads.push(...loadedExtra.uploads);
          loaded.inputAttachments.push(...loadedExtra.inputAttachments);
          loaded.voice ||= loadedExtra.voice;
          loaded.replyTo ??= loadedExtra.replyTo;
          parts.push({ text: message.text, audioCaption: loadedExtra.audioCaption });
        }
        const join = (lines: string[]) => lines.filter((part) => part.trim()).join('\n');
        initialPrompt = join(parts.map((part) => part.text));
        if (parts.some((part) => part.audioCaption !== undefined))
          loaded.audioCaption = join(parts.map((part) => part.audioCaption ?? part.text));
        refresh();
      }
    }
    let voice = loaded.voice;
    let ownerMessage = turn.source === 'user';
    const stagedFiles = new Map<string, string>();
    const stageUploads = async (
      items: StoredAttachment[],
      inputAttachments: StoredAttachment[] = [],
    ) => {
      const ids = items.map((item) => String(item?.id ?? '')).filter(Boolean);
      const uploads = ids.length
        ? (
            await pool.query(
              'SELECT id,name,mime_type,artifact_group_id,artifact_version FROM artifacts WHERE owner_id=$1 AND id=ANY($2::uuid[]) AND deleting_at IS NULL',
              [ownerId, ids],
            )
          ).rows
        : [];
      const staged: RuntimeContext['attachments'] = [];
      for (const upload of uploads) {
        const name = await stage(
          upload.id,
          upload.name,
          await artifacts.readArtifact(upload.id),
          signal,
        ).catch((error: unknown) => {
          if (signal.aborted || dependencies.workspaceAvailable?.() !== false) throw error;
          logFailure('attachment_staging_skipped', error, { threadId, turnId });
        });
        if (name) stagedFiles.set(upload.id, name);
        const source = items.find((item) => item.id === upload.id)?.source;
        staged.push({
          id: upload.id,
          input: inputAttachments.some((file) => file.id === upload.id),
          path: join(workspacePath, name ?? `${upload.id}-${basename(upload.name)}`),
          mimeType: upload.mime_type,
          ...(name ? { workspaceFile: `/workspace/${threadId}/${name}` } : {}),
          ...(source ? { source } : {}),
          ...(upload.artifact_group_id
            ? { version: { id: upload.artifact_group_id, version: upload.artifact_version } }
            : {}),
        });
      }
      return staged;
    };
    const readAttachment = async (
      file: { id: string; mimeType: string },
      maxBytes: number,
      requestSignal: AbortSignal,
      kind = 'image/',
    ) => {
      const operation = AbortSignal.any([signal, requestSignal]);
      operation.throwIfAborted();
      await ensureCurrent();
      const stored = (
        await pool.query(
          `SELECT a.mime_type,a.size FROM artifacts a WHERE a.id=$1 AND a.owner_id=$2 AND a.deleting_at IS NULL
           AND EXISTS (SELECT 1 FROM messages m WHERE m.owner_id=$2 AND m.thread_id=$3
             AND m.attachments @> jsonb_build_array(jsonb_build_object('id',a.id::text)))`,
          [file.id, ownerId, threadId],
        )
      ).rows[0];
      if (
        !stored ||
        stored.mime_type !== file.mimeType ||
        !stored.mime_type.startsWith(kind) ||
        stored.size > maxBytes
      )
        throw new Error(
          kind === 'audio/' ? 'This recording is unavailable.' : 'This attachment is unavailable.',
        );
      const bytes = await artifacts.readArtifact(file.id);
      operation.throwIfAborted();
      await ensureCurrent();
      return bytes;
    };
    const attachments = await stageUploads(loaded.uploads, loaded.inputAttachments);
    const describe = ({
      attachments,
      presentation,
      answerChoices,
      ...row
    }: Record<string, any>): any => {
      const visual =
        row.role === 'assistant' ? presentationSchema.safeParse(presentation) : undefined;
      if (visual?.success)
        row.text = [row.text, presentationText(visual.data)].filter(Boolean).join('\n\n');
      const choices =
        row.role === 'assistant' ? answerChoicesSchema.safeParse(answerChoices) : undefined;
      if (choices?.success) row.text = questionWithChoices(row.text, choices.data);
      const files = (Array.isArray(attachments) ? attachments : []) as StoredAttachment[];
      return files.length
        ? {
            ...row,
            attachments: files.map((file) => ({
              name: String(file?.name ?? ''),
              mimeType: String(file?.mimeType ?? ''),
              ...(file.source ? { source: file.source } : {}),
              ...(file?.id && stagedFiles.has(file.id)
                ? { workspaceFile: workspaceReference(stagedFiles.get(file.id)!) }
                : {}),
            })),
          }
        : row;
    };
    const attach = async (
      bytes: Uint8Array,
      name: string,
      mimeType: string,
      text = '',
      publish = true,
      source?: Artifact['source'],
    ) => {
      const { artifact, messageId } = await current(async (client) => {
        const artifact = {
          ...(await artifacts.storeArtifact(Buffer.from(bytes), name, mimeType, threadId, client)),
          ...(source ? { source } : {}),
        };
        const messageId = publish
          ? await insertAssistantMessage(
              client,
              ref,
              text,
              [artifact],
              undefined,
              undefined,
              undefined,
              undefined,
              dependencies.analytics,
            )
          : undefined;
        return { artifact, messageId };
      });
      if (messageId && !source) filed.push({ id: messageId, name });
      if (publish) replyCommitted = true;
      refresh();
      return artifact;
    };
    const attachFile = async (file: { bytes: Uint8Array; name: string; mimeType: string }) => {
      const withReply = !turn.background && rasterTypes.has(file.mimeType);
      const artifact = await attach(
        file.bytes,
        file.name,
        file.mimeType,
        '',
        !turn.background && !withReply,
      );
      if (withReply) shared.push(artifact);
      return {
        ...artifact,
        workspaceFile: workspaceReference(
          await stage(artifact.id, artifact.name, file.bytes, turn.background ? signal : undefined),
        ),
      };
    };
    const emit = async (type: string, summary: string, event?: ExecutionEvent) => {
      touchProgress();
      await current((client) => insertEvent(client, turnId, type, summary, event));
      working();
    };
    const { reactToMessage, connections } = dependencies;
    const limit = await dependencies.spendingLimit?.();
    if (limit && turn.source !== 'user') {
      limited = true;
      await failAtLimit(turnId, limit.monthlyUsd);
      return;
    }
    await emit('started', 'Turn started.');
    const checkIn = await dependencies.checkIn?.(turn.session_id, turnId);
    const speech = {
      mode: (await dependencies.audioReplies?.()) ?? defaultPreferences.speechReply,
      available: Boolean(dependencies.speech.configured),
    };
    let scheduleCache: RuntimeContext['scheduleCache'];
    if (turn.source === 'schedule')
      try {
        scheduleCache = await dependencies.scheduleCache?.(turnId);
      } catch (error) {
        logFailure('schedule_cache_policy_failed', error, { threadId, turnId });
      }
    const scheduledRun =
      turn.source === 'schedule' ||
      (Boolean(turn.background) &&
        (work
          ? work.work_type === 'scheduled'
          : turn.session_id !== threadId &&
            Boolean(
              (
                await pool.query(
                  "SELECT 1 FROM turns WHERE id=$1 AND owner_id=$2 AND source='schedule'",
                  [turn.session_id, ownerId],
                )
              ).rowCount,
            )));
    if (routeError) throw routeError;
    const ran = await dependencies.runTurn({
      threadId,
      turnId,
      sessionId: turn.session_id,
      resumed: turn.source === 'resume' || Boolean(turn.parent_turn_id),
      prompt: initialPrompt,
      ...(['user', 'task'].includes(turn.source) ? { promptFrom: 'owner' } : {}),
      background: turn.background,
      ...(scheduledRun ? { scheduledRun: true } : {}),
      ...(scheduleCache ? { scheduleCache } : {}),
      ...(routed ? { model: routed.selection } : {}),
      channel: String(turn.channel).split(':')[0],
      ...loaded.context,
      speech,
      ...(proactivity ? { proactivity } : {}),
      taskContext,
      tasks,
      ...(checkIn ? { checkIn } : {}),
      ...(limit ? { spendingLimitReached: { monthlyUsd: limit.monthlyUsd } } : {}),
      currentMessageId: burst.at(-1),
      automatic:
        !loaded.sourceMessageId &&
        (turn.source !== 'resume' || String(turn.source_id).startsWith('task-check:')),
      ...(loaded.audioCaption !== undefined ? { audioCaption: loaded.audioCaption } : {}),
      replyTo: loaded.replyTo && describe(loaded.replyTo),
      history: loaded.history.map(describe),
      workspacePath,
      signal,
      attachments,
      readAttachment,
      readAudio: (audio, requestSignal) =>
        readAttachment(audio, 25 * 1024 * 1024, requestSignal, 'audio/'),
      emit,
      reply: async (text, streamId, replyToMessageId, presentation, handoff) => {
        touchProgress();
        const pending = shared.slice();
        await post(text, pending, streamId, replyToMessageId, presentation, handoff);
        shared.splice(0, pending.length);
      },
      validatePresentation: async (presentation) => {
        const visual = presentationSchema.parse(presentation);
        if (!presentationImages(visual).length) return;
        await current(async (client) => {
          await validatePresentationImages(client, ownerId, threadId, visual);
        });
      },
      progress: touchProgress,
      holdProgress,
      delta: (text, streamId, done) => {
        touchProgress();
        if (!signal.aborted && !turn.background && turn.channel === 'web') {
          if (text) streamedTurns.add(turnId);
          delta({
            ownerId,
            channel: turn.channel,
            threadId,
            turnId,
            botId: turn.bot_id ?? null,
            text,
            streamId,
            done,
          });
        }
      },
      reactToMessage:
        reactToMessage &&
        fenced((messageId, reaction) =>
          reactToMessage({ threadId, turnId, messageId, reaction, signal }),
        ),
      connections:
        connections &&
        fenced((action, service, proposal, newAccount, query, connectionId) =>
          connections(action, service, ref, proposal, newAccount, query, connectionId),
        ),
      requestCredential: fenced((input, admit) =>
        dependencies.requestCredential(ref, input, admit),
      ),
      browserStep: fenced(
        (request: BrowserStep, admit?: (asks: boolean, read?: boolean) => Promise<void>) => {
          if (request.step.action !== 'upload')
            return dependencies.browserStep(ref, request, signal, admit);
          const base = `/workspace/${threadId}`;
          const targetPath = resolveWorkspacePath(request.step.path);
          if (!targetPath.startsWith(base + '/'))
            throw new Error(`Files must stay within the task workspace (${base}).`);
          return dependencies.browserStep(
            ref,
            { ...request, step: { ...request.step, path: posix.relative(base, targetPath) } },
            signal,
            admit,
          );
        },
      ),
      ...(dependencies.requestPayment
        ? {
            requestPayment: fenced(
              (input: unknown, admit?: (asks: boolean, read?: boolean) => Promise<void>) =>
                dependencies.requestPayment!(
                  ref,
                  input,
                  async (image) => {
                    if (turn.channel === 'web')
                      await attach(
                        image,
                        'checkout.jpg',
                        'image/jpeg',
                        '',
                        true,
                        'browser_screenshot',
                      );
                  },
                  admit,
                ),
            ),
          }
        : {}),
      integration: fenced(
        async (action, args, callSignal?: AbortSignal, admit?, nested?, onReadResult?) => {
          const operation = callSignal ? AbortSignal.any([signal, callSignal]) : signal;
          operation.throwIfAborted();
          const result = await dependencies.integration(ref, action, args, {
            signal: operation,
            admit,
          });
          operation.throwIfAborted();
          if (result && typeof result === 'object' && appConfirmation in result) return result;
          onReadResult?.(integrationResultSucceeded(action, result));
          const saved = await saveIntegrationFiles(result, async (file) =>
            workspaceReference(await stage(randomUUID(), file.name, file.bytes, operation)),
          );
          const value = await inline(action, saved.value, operation, nested);
          return saved.images.length
            ? { content: [{ type: 'text', text: JSON.stringify(value) }, ...saved.images] }
            : value;
        },
      ),
      manage: fenced((action, args, admit) =>
        dependencies.manage(ref, action, args, { sourceMessageId, signal, admit }),
      ),
      saveOffers: fenced((kind, offers) =>
        cardInteractions.saveOffers(pool, threadId, kind, offers),
      ),
      loadOffers: fenced((kind, ids) => cardInteractions.loadOffers(pool, threadId, kind, ids)),
      task:
        dependencies.task &&
        fenced(async (raw) => {
          const { request, ...input } = (raw ?? {}) as {
            request?: unknown;
            status?: string;
            result?: string;
            action?: unknown;
            message?: string;
            now?: string;
            title?: string;
          };
          const bound =
            input.action === 'start' || input.action === 'reply'
              ? ownerRequest(request)
              : sourceMessageId;
          const prior =
            input.action === 'start' && bound
              ? plainReplies.findLast(
                  (reply) =>
                    reply.sourceMessageId === bound &&
                    resemblesTaskAcknowledgement(
                      reply.text,
                      String(input.message ?? input.now ?? input.title ?? ''),
                      reply.handoff,
                    ),
                )
              : undefined;
          const sourcePrompt =
            bound && burst.length > 1 && bound === burst.at(-1) ? initialPrompt : undefined;
          return dependencies.task!(
            scheduledRun ? { ...ref, scheduledRun } : ref,
            input,
            bound,
            prior?.id,
            prior?.handoff,
            sourcePrompt,
          ).then((res) => {
            if (input.action === 'start') taskStarted = true;
            if (taskContext?.assigned && input.action === 'finish') assignmentResult = input.result;
            return res;
          });
        }),
      takeMessages:
        turn.background && !taskContext
          ? undefined
          : async () => {
              if (signal.aborted) throw turnStopped();
              try {
                if (await dependencies.spendingLimit?.()) return [];
              } catch (error) {
                logFailure('queued_message_limit_failed', error, { threadId, turnId });
                return [];
              }
              const taken = await takeQueuedMessages(turnId, turn.session_id, turn.channel);
              if (taken.length) {
                sourceMessageId = taken.at(-1)!.id;
                ownerMessageIds.push(...taken.map((message) => message.id));
                refresh();
                if (intentLine && taken.at(-1)!.text.trim()) {
                  const steers = (
                    await pool.query<{ n: number }>(
                      "SELECT count(*)::int AS n FROM turn_events WHERE turn_id=$1 AND type='steered'",
                      [turnId],
                    )
                  ).rows[0]!.n;
                  void showIntent(
                    turn,
                    taken.at(-1)!.text,
                    steers + 1,
                    intentLine,
                    signal,
                    current,
                  ).catch(intentFailed);
                }
              }
              const messages = [];
              for (const message of taken) {
                const loadedMessage = await loadMessage(message.id);
                const { uploads, replyTo } = loadedMessage;
                voice ||= loadedMessage.voice;
                ownerMessage = true;
                messages.push({
                  ...message,
                  ...(loadedMessage.audioCaption !== undefined
                    ? { audioCaption: loadedMessage.audioCaption }
                    : {}),
                  attachments: await stageUploads(uploads, loadedMessage.inputAttachments),
                  ...(replyTo ? { replyTo: describe(replyTo) } : {}),
                });
              }
              return messages;
            },
      hasQueuedMessages:
        turn.background && !taskContext
          ? undefined
          : async () =>
              !(await Promise.resolve(dependencies.spendingLimit?.()).catch(() => true)) &&
              hasQueuedMessages(turn.session_id, turn.channel),
      currentLanguage:
        turn.background && ownerTask
          ? () =>
              loadConversationLanguage(
                pool,
                ownerId,
                threadId,
                undefined,
                {
                  turnId,
                  sessionId: turn.session_id,
                },
                turn.bot_id ?? null,
              )
          : undefined,
      createAudio: async (text) => {
        explicitAudio = true;
        const audio = await fenced(() => dependencies.speech.synthesize(text, signal))();
        return attach(audio.bytes, audio.fileName, audio.mimeType);
      },
      publish: async (path, name, target) => {
        const read = dependencies.readArtifact;
        if (!read) throw new Error('Workspace file delivery is unavailable.');
        const targetPath = resolveWorkspacePath(path);
        const resolved = artifacts.resolvePublication(threadId, targetPath, name, target);
        await ensureCurrent();
        const bytes = Buffer.from(
          await read(threadId, resolved.relativePath, fileBytes, 'publication'),
        );
        const artifact = await current(async (client) => {
          const plan = await artifacts.planArtifact(threadId, resolved, bytes, client, target);
          return (
            plan.existing ??
            artifacts.storeArtifact(
              bytes,
              resolved.fileName,
              resolved.mimeType,
              threadId,
              client,
              undefined,
              false,
              plan.version,
            )
          );
        });
        published.set(resolved.sourcePath, artifact);
        shared.push(artifact);
        return artifact;
      },
      readWorkspaceFile:
        dependencies.readArtifact &&
        fenced((path, maxBytes) => {
          const base = `/workspace/${threadId}`;
          const targetPath = resolveWorkspacePath(path);
          if (!targetPath.startsWith(base + '/'))
            throw new Error(`Files must stay within the task workspace (${base}).`);
          return dependencies.readArtifact!(threadId, posix.relative(base, targetPath), maxBytes);
        }),
      publishScreenshot: async (bytes, name) => {
        const fileName =
          name && /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}\.png$/.test(name) ? name : 'screenshot.png';
        const artifact = await attach(
          bytes,
          fileName,
          'image/png',
          '',
          false,
          'browser_screenshot',
        );
        shared.push(artifact);
        return artifact;
      },
      publishBrowserFile: attachFile,
    });
    const result: RuntimeResult =
      ran.failure === 'no_message' && (await tookOutsideAction(turnId, threadId))
        ? { status: 'succeeded' }
        : ran;
    if (
      result.status === 'failed' &&
      result.failure === 'no_message' &&
      result.cause !== undefined &&
      (result.cause instanceof ModelRequestError ||
        (result.cause instanceof Error && result.cause.message === spendingLimitReached) ||
        Boolean(offlineFailure(result.cause, selectedModel?.provider)))
    )
      throw result.cause;
    if (!['succeeded', 'failed', 'waiting_credentials', 'waiting_user'].includes(result.status))
      throw new Error('Invalid turn result.');
    if (taskContext && result.status === 'succeeded' && result.result)
      await post(result.result, shared.splice(0));
    if (
      taskContext?.assigned &&
      result.status === 'succeeded' &&
      !replies.length &&
      (assignmentResult || result.completed)
    )
      await post(assignmentResult || result.completed!, shared.splice(0));
    if (shared.length && (result.status === 'succeeded' || !result.message)) {
      const files = shared.splice(0);
      filed.push({ id: await post('', files), name: files.map(({ name }) => name).join(', ') });
    }
    const finish = replies.findLast(({ text }) => !isQuietReply(text));
    const finishMessageId = finish?.id ?? filed.at(-1)?.id;
    const delivered =
      [result.completed, finish?.text]
        .map((text) => text?.trim())
        .find((text) => text && !isQuietReply(text)) ??
      filed.at(-1)?.name ??
      '';
    if (
      taskContext
        ? result.completed || result.status === 'succeeded'
        : result.status === 'succeeded' && (await dependencies.taskContext?.(ref))
    )
      await dependencies.settleTask?.(ref, delivered, finishMessageId);
    const finalReply = result.spokenReply
      ? replies.findLast(({ source }) => source.trim() === result.spokenReply!.trim())
      : replies.at(-1);
    const questionText =
      result.status === 'waiting_user' &&
      (result.waitingFor ?? 'question') === 'question' &&
      !result.handoffBrowserId
        ? result.message
        : undefined;
    const answerChoices =
      questionText && result.answerChoices
        ? answerChoicesSchema.parse(result.answerChoices)
        : undefined;
    const questionPresentation =
      questionText && result.presentation ? result.presentation : undefined;
    const questionPresentationAssets = questionPresentation
      ? await fetchPresentationAssets(questionPresentation)
      : undefined;
    let questionAudio: GeneratedAudio | undefined;
    const speechText = (
      questionText && answerChoices
        ? questionWithChoices(questionText, answerChoices)
        : (questionText ?? finalReply?.text)
    )
      ?.replace(/```[\s\S]*?```/g, '')
      .replace(/!?\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/https?:\/\/\S+/g, '')
      .replace(/:[ \t]*$/gm, '')
      .replace(/^[ \t]*(?:#{1,6}|>|[-*+]|\d+\.)[ \t]+/gm, '')
      .replace(/(\*\*|__|`)(.*?)\1/g, '$2')
      .trim();
    if (
      (result.status === 'succeeded' || questionText) &&
      ownerMessage &&
      speechText &&
      speechText.length <= 4096 &&
      !explicitAudio &&
      dependencies.speech.configured
    ) {
      try {
        const mode = await dependencies.audioReplies?.();
        if (mode === 'always' || (mode === 'voice' && voice)) {
          const audio = await fenced(() => dependencies.speech.synthesize(speechText, signal))();
          if (questionText) questionAudio = audio;
          else if (finalReply) {
            await current(async (client) => {
              const artifact = await artifacts.storeArtifact(
                audio.bytes,
                audio.fileName,
                audio.mimeType,
                threadId,
                client,
              );
              await insertAssistantMessage(
                client,
                ref,
                '',
                [artifact],
                undefined,
                finalReply.id,
                undefined,
                undefined,
                dependencies.analytics,
              );
            });
            refresh();
          }
        }
      } catch (error) {
        signal.throwIfAborted();
        if (!(error instanceof SpeechLanguageError))
          logFailure('speech_reply_failed', error, { threadId, turnId });
      }
    }
    const questionCleanup: Array<() => Promise<void>> = [];
    let questionRolledBack = false;
    await current(async (client) => {
      afterRollback(client, () => {
        questionRolledBack = true;
      });
      if (result.status === 'failed') return;
      if (result.status === 'succeeded') {
        await cardInteractions.fulfillSession(client, turn.session_id);
        if (!(await finishTurn(client, turnId, 'succeeded'))) return;
        const notice = await scheduleRunNotice(client, turnId, { outcome: 'ran' });
        if (notice?.type === 'schedule-run')
          await insertAssistantMessage(
            client,
            ref,
            scheduleRunText(notice),
            [],
            undefined,
            undefined,
            notice,
          );
        if (
          (turn.source === 'user' || turn.source === 'resume') &&
          !turn.background &&
          !turn.bot_id &&
          providerChannel === 'web'
        )
          await dependencies.phoneOfferAnswered?.(client, turnId);
        return;
      }
      const waiting = await finishTurn(client, turnId, 'waiting', {
        waitingReason:
          result.status === 'waiting_credentials'
            ? 'credentials'
            : (result.waitingFor ?? 'question'),
        handoffBrowserId: result.handoffBrowserId,
      });
      if (waiting && result.message) {
        if (questionAudio)
          shared.push(
            await artifacts.storeArtifact(
              questionAudio.bytes,
              questionAudio.fileName,
              questionAudio.mimeType,
              threadId,
              client,
            ),
          );
        const storedPresentation = questionPresentationAssets
          ? await storePresentationAssets(
              client,
              questionPresentation,
              questionPresentationAssets,
              questionCleanup,
            )
          : undefined;
        const messageId = await insertAssistantMessage(
          client,
          ref,
          result.message,
          shared.splice(0),
          undefined,
          result.replyToMessageId,
          storedPresentation,
          answerChoices,
          dependencies.analytics,
        );
        if (answerChoices) {
          await cardInteractions.openInteraction(client, {
            threadId,
            messageId,
            turnId,
            sessionId: turn.session_id,
            taskId: taskContext?.id ?? null,
            taskRevision: taskContext?.revision ?? null,
            options: answerChoices.options.map((opt) => ({
              id: opt.id,
              label: opt.label,
              ...(opt.description ? { description: opt.description } : {}),
            })),
            multiple: answerChoices.multiple,
          });
        }
        if (result.status === 'waiting_credentials' || result.waitingFor === 'credentials')
          await dependencies.bindVerificationQuestion?.(turnId, messageId, client);
      }
    }).catch(async (error) => {
      if (questionRolledBack) await Promise.allSettled(questionCleanup.map((remove) => remove()));
      if (!signal.aborted || timeoutKind) throw error;
    });
    if (timeoutKind) {
      outcome = 'failed';
      const limit = timeoutFailure();
      await failTurn(turnId, dependencies.present, limit.message, {
        expected: true,
        failure: 'unknown',
        cause: limit.cause,
      });
      return;
    }
    settledTurn = true;
    if (result.status === 'failed' && !signal.aborted) {
      outcome = 'failed';
      failure = result.failure === 'connection_service' ? 'connection_service' : 'unknown';
      const error = result.error ?? 'A scheduled app read failed.';
      await failTurn(turnId, dependencies.present, error, {
        expected: true,
        failure,
        cause: { reason: error.slice(0, 2_000) },
      });
      return;
    }
    outcome = signal.aborted ? 'cancelled' : result.status;
    if (outcome === 'waiting_credentials') waitingReason = 'credentials';
    else if (outcome === 'waiting_user') waitingReason = result.waitingFor ?? 'question';
  } catch (error) {
    if (stopping) {
      outcome = 'interrupted';
      return;
    }
    if (shared.length) await post('', shared.splice(0)).catch(() => {});
    if (signal.aborted) {
      if (timeoutKind) {
        outcome = 'failed';
        const limit = timeoutFailure();
        await failTurn(turnId, dependencies.present, limit.message, {
          expected: true,
          failure: 'unknown',
          cause: limit.cause,
        });
        return;
      }
      if (leaseLost) {
        outcome = 'interrupted';
        await failTurn(turnId, dependencies.present, interrupted, {
          cause: interruption(true, dependencies.desktopRuntime),
        });
        return;
      }
      outcome = 'cancelled';
      return;
    }
    if (error instanceof Error && error.message === spendingLimitReached) {
      limited = true;
      const limit = await dependencies.spendingLimit?.().catch(() => null);
      await failAtLimit(turnId, limit?.monthlyUsd);
    } else if (
      error instanceof Error &&
      'code' in error &&
      error.code === 'owner_instruction_unavailable' &&
      'notRun' in error &&
      error.notRun === true
    ) {
      const reason = failureText(error);
      await failTurn(turnId, undefined, reason, {
        expected: true,
        cause: { reason, code: error.code },
      });
    } else if (error instanceof ModelRequestError && error.failure?.kind === 'preparation_limit') {
      failure = 'preparation_limit';
      settledTurn = true;
      const text = failureText(error);
      await failTurn(turnId, dependencies.present, text, {
        failure,
        expected: true,
        cause: { reason: text, link: 'usage' },
      });
    } else {
      const offline = offlineFailure(error, selectedModel?.provider);
      failure = offline ? 'offline' : error instanceof ModelRequestError ? 'model' : 'unknown';
      if (error instanceof ModelRequestError) {
        const status = Number(error.failure?.status);
        const kind = error.failure?.kind;
        modelFailure = {
          kind:
            error instanceof ContextLimitError
              ? 'context_too_large'
              : kind === undefined || kind === 'preparation_limit'
                ? 'unknown'
                : kind,
          ...(Number.isInteger(status) && status >= 100 && status <= 599 ? { status } : {}),
        };
      }
      const output = modelOutputFailure(error);
      if (output) {
        modelOutput = true;
        modelFailure = { kind: output };
      }
      const host = failure === 'unknown' ? hostFailure(error) : undefined;
      const text = offline
        ? `${offline.reason} (${offline.code}).`
        : (host?.text ?? failureText(error));
      const alternative =
        failure === 'model' || output ? dependencies.modelAlternative?.() : undefined;
      const server = Boolean(offline && dependencies.desktopRuntime);
      logFailure('turn_failed', error, {
        threadId,
        turnId,
        sessionId: turn.session_id,
        databasePool: {
          max: pool.options.max,
          total: pool.totalCount,
          idle: pool.idleCount,
          waiting: pool.waitingCount,
        },
      });
      const retryableReadOnly =
        (failure === 'offline' ||
          (failure === 'model' &&
            ['rate_limited', 'timeout', 'unavailable'].includes(modelFailure.kind))) &&
        !replyCommitted &&
        !taskStarted &&
        ownerMessageIds.length <= 1 &&
        !(error instanceof ContextLimitError) &&
        !(error instanceof OutputLimitError) &&
        !modelOutput &&
        Number(turn.retry_count ?? 0) < maxReadOnlyRetries;
      if (
        retryableReadOnly &&
        !(
          turn.source_id &&
          (await Promise.resolve()
            .then(() => dependencies.skipTurn?.(turn.source_id!))
            .catch(() => true))
        )
      ) {
        const requeued = await transaction(async (client) => {
          if ((await lockThread(client)).id !== threadId) return false;
          const safe = await client.query<{ id: string }>(
            `${turnChainSql()}
             SELECT u.id FROM turns u
             WHERE u.id=$1 AND u.owner_id=$2 AND u.status='running'
               AND ($4::integer IS NULL OR u.fence_token=$4)
               AND u.outside_action_at IS NULL
               AND NOT EXISTS (SELECT 1 FROM turns x JOIN chain c ON c.id=x.id WHERE x.outside_action_at IS NOT NULL)
               AND NOT EXISTS (SELECT 1 FROM approvals a JOIN chain c ON c.id IN (a.turn_id,a.execution_turn_id)
                 WHERE a.owner_id=u.owner_id AND a.status IN ('confirmed','executing','uncertain','completed'))
               AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.owner_id=u.owner_id AND t.turn_id=u.id)
             FOR UPDATE`,
            [turnId, ownerId, threadId, fenceToken ?? null],
          );
          if (!safe.rowCount) return false;
          const retryAt = new Date(Date.now() + readOnlyRetryDelayMs);
          await client.query(
            `UPDATE turns SET status='queued',retry_count=retry_count+1,started_at=NULL,
             lease_expires_at=NULL,fence_token=fence_token+1,start_after=$3
             WHERE id=$1 AND owner_id=$2`,
            [turnId, ownerId, retryAt],
          );
          await insertEvent(client, turnId, 'retry', `Retrying after transient failure: ${text}`);
          await sendDrain(client, threadId, retryAt);
          return true;
        }, pool).catch(() => false);
        if (requeued) {
          settledTurn = true;
          outcome = 'retried';
          refresh();
          return;
        }
      }
      settledTurn = true;
      await failTurn(turnId, dependencies.present, text, {
        failure,
        expected:
          error instanceof ToolFailureError || error instanceof OutputLimitError || host?.expected,
        type: errorType(error),
        next: alternative ?? (server ? offlineHint() : undefined),
        contextExhausted: error instanceof ContextLimitError,
        cause: offline
          ? { ...offline, ...(server ? { link: 'server' as const } : {}) }
          : failure === 'model'
            ? { reason: [text, alternative].filter(Boolean).join(' '), link: 'models' }
            : undefined,
      });
    }
  } finally {
    settledTurn = true;
    clearInterval(leaseTimer);
    clearTimeout(inactivityTimer);
    clearTimeout(wallClockTimer);
    if (signal.aborted && !stopping && !timeoutKind && !leaseLost)
      await cancellationTransaction((client) =>
        client.query(
          "UPDATE turns SET status='cancelled',lease_expires_at=NULL,fence_token=fence_token+1,finished_at=now() WHERE id=$1 AND owner_id=$2 AND status='running'",
          [turnId, ownerId],
        ),
      )
        .then(({ rowCount }) => {
          if (rowCount) refresh();
        })
        .catch((error: unknown) => logFailure('turn_cancellation_failed', error));
    if (work)
      for (const event of turnEvents({
        ...analyticsProperties,
        ...work,
        outcome,
        result:
          outcome === 'succeeded'
            ? replyCommitted
              ? 'reply'
              : taskStarted
                ? 'task_started'
                : 'no_reply'
            : outcome === 'waiting_user' || outcome === 'waiting_credentials'
              ? 'needs_owner'
              : outcome,
        duration_ms: Math.max(0, Date.now() - startedAt),
        queue_duration_ms: Math.max(0, startedAt - new Date(turn.created_at).getTime()),
        ...(scheduleDefault ? { schedule_default: scheduleDefault } : {}),
        ...(waitingReason ? { waiting_reason: waitingReason } : {}),
        ...(outcome === 'failed'
          ? {
              failure_reason: limited
                ? ('spending_limit' as const)
                : modelOutput
                  ? ('model' as const)
                  : failure,
              ...(failure === 'model' || modelOutput
                ? {
                    failure_class: modelFailure.kind,
                    ...(modelFailure.status ? { provider_status: modelFailure.status } : {}),
                  }
                : {}),
            }
          : {}),
      }))
        dependencies.analytics?.(event);
    running.delete(turnId);
    runningFences.delete(turnId);
    streamedTurns.delete(turnId);
    dependencies.endTurn?.(turnId);
  }
}

export async function stopThreadWorkers() {
  stopping = true;
  for (const timer of delayedDrains.values()) clearTimeout(timer);
  delayedDrains.clear();
  cancelTurnOperations();
  for (const controller of running.values()) controller.abort();
  await boss.stop({ graceful: true, timeout: 5000 });
  await Promise.race([
    Promise.allSettled([...inflight]),
    new Promise((resolve) => setTimeout(resolve, 5000).unref()),
  ]);
}
