import { presentationSchema, presentationText } from '../shared/presentation.ts';
import { ownerText } from './texts.ts';
import {
  answerChoicesSchema,
  choiceAnswerText,
  questionAnswerSchema,
  writtenAnswer,
  type AnswerChoice,
} from '../shared/answer-choices.ts';
import { approvalContent, approvalTitle } from './action-presentation.ts';
import Fastify, { type FastifyReply } from 'fastify';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import { randomUUID } from 'node:crypto';
import { registerCompression } from './compression.ts';
import type { PoolClient } from 'pg';
import type { createAccountSession } from './account.ts';
import type { SpeechService } from './speech.ts';
import { messageInput, registerAudioMessages } from './audio-messages.ts';
import { messageTextLimit } from '../shared/message-limits.ts';
import type { ServerResponse } from 'node:http';
import { z } from 'zod';
import { cancellationTransaction, pool } from './db.ts';
import {
  accessOrigin,
  authToken,
  configuration,
  dataRoot,
  desktopAccess,
  desktopMode,
  ownerId,
  port,
  webRoot,
} from './config.ts';
import { events, refresh, type ServerEvent } from './events.ts';
import { afterCommit, transaction } from './transaction.ts';
import { artifactSorts, artifactTypes } from '../shared/attachment-kind.ts';
import { artifactView, localArtifacts, type ArtifactService } from './artifacts.ts';
import {
  abortTurns,
  activeHandoffSql,
  activeThread,
  cancelTurns,
  chatRecovery,
  lockThread,
  ownerStarted,
  pendingAnswerChoicesSql,
  reactToAssistantMessage,
  resetThread,
  restartChatContext,
  clearChatContext,
  resumeAfterHandoff,
  stopSignal,
  messageIntakeSignal,
  stopThread,
  submitUserMessage,
} from './thread.ts';
import { laterSupersedingTurnSql, reactionReplySql } from './turn-chain.ts';
import { VaultError } from './vault.ts';
import { loopbackHost } from '../shared/loopback.ts';
import { isMessageReaction } from '../shared/emoji.ts';
import { accessKey, registerLocalAccess, type SaveAccessLanguage } from './access.ts';
import { registerAuditLog, type AuditLogSink } from './audit-log.ts';
import { logFailure, withFailureLog, type FailureLogSink } from './failure-log.ts';
import { fileBytes } from '../shared/files.ts';
import {
  askReasons,
  trustErrorClasses,
  trustFailureCodes,
  trustRejections,
} from '../shared/trust.ts';
import { askReasonVersion } from './trust.ts';
import { BrowserActionError, type BrowserViewFrame, type Computer } from '../ports/computer.ts';
import { browserErrorMessage } from '../shared/browser-errors.ts';
import { browserHandoffInputs } from '../shared/browser-handoff.ts';
import type {
  Activity,
  ApprovalState,
  Configuration,
  Message,
  MessageHistoryPage,
  MessageReaction,
  PhoneOffer,
  Turn,
} from '../shared/contracts.ts';
import type { createChatVerification } from './chat-verification.ts';
import { registerWorkAdmission, type WorkAdmission } from './work-admission.ts';
import { registerAnalyticsRoutes, snapshotAnalytics, type CaptureAnalytics } from './analytics.ts';
import { messagePreview } from './message-preview.ts';
import { validateRequestText } from './request-text.ts';
import { confirmationChangedEvent } from './approvals.ts';
import { createCardInteractions } from './card-interactions.ts';

const messageFields = `m.id,m.mentions,m.speaker_bot_id AS "speakerBotId",(SELECT b.name FROM bots b WHERE b.owner_id=m.owner_id AND b.id=m.speaker_bot_id) AS "speakerName",m.role,m.text,m.bot_id AS "botId",CASE WHEN m.role='user' THEN m.display_text END AS "displayText",m.audio_caption AS "audioCaption",m.turn_id AS "turnId",m.created_at AS "createdAt",m.attachments,m.stream_id AS "streamId",m.reaction,m.assistant_reaction AS "assistantReaction",m.reply_to_message_id AS "replyToMessageId",m.suggestions,m.presentation,m.answer_choices AS "answerChoices",(${pendingAnswerChoicesSql}) AS "answerChoicesPending",
 (m.role='user' AND (m.approval_answer IS NOT NULL OR (m.question_answer IS NOT NULL AND m.text<>'' AND jsonb_array_length(m.attachments)=0))) AS "cardAnswer",
 (m.role='user' AND m.card_choice) AS "cardChoice",
 CASE WHEN m.role='assistant' AND m.answer_choices IS NOT NULL THEN (SELECT json_build_object('answer',a.question_answer,'text',a.text) FROM messages a
   WHERE a.reply_to_message_id=m.id AND a.owner_id=m.owner_id AND a.role='user' AND a.question_answer IS NOT NULL AND a.text<>'' AND jsonb_array_length(a.attachments)=0 ORDER BY a.created_at,a.id LIMIT 1) END AS "choiceAnswer",
 CASE WHEN m.role='assistant' THEN (SELECT json_build_object('id',ci.id,'status',ci.status,'selectedOptionIds',ci.selected_option_ids,'validUntil',ci.valid_until) FROM card_interactions ci
   WHERE ci.message_id=m.id AND ci.owner_id=m.owner_id ORDER BY ci.created_at DESC LIMIT 1) END AS "interaction",
 (m.role='assistant' AND m.stream_id LIKE 'failure:%' AND EXISTS (
   WITH RECURSIVE chain(id,next,thread_id) AS (
     SELECT u.id,u.parent_turn_id,u.thread_id FROM turns u WHERE u.id=m.turn_id AND u.owner_id=m.owner_id AND u.thread_id=m.thread_id
     UNION
     SELECT u.id,u.parent_turn_id,u.thread_id FROM chain c
     JOIN turns u ON u.id=c.next AND u.owner_id=m.owner_id AND u.thread_id=c.thread_id
   )
   SELECT 1 FROM turns u WHERE u.id=m.turn_id AND u.owner_id=m.owner_id
     AND u.status='failed' AND u.outside_action_at IS NULL
     AND NOT EXISTS (SELECT 1 FROM turns x JOIN chain c ON c.id=x.id WHERE x.outside_action_at IS NOT NULL)
     AND NOT EXISTS (SELECT 1 FROM approvals a JOIN chain c ON c.id IN (a.turn_id,a.execution_turn_id)
       WHERE a.owner_id=u.owner_id AND a.status IN ('confirmed','executing','uncertain','completed'))
 )) AS "retryable",
 CASE WHEN m.role='assistant' THEN (SELECT json_build_object('id',a.id,'status',a.status,'action',a.action,'title',a.title,'decline',a.decline,'cardQuestion',a.card_question,'reason',a.details->'reason','reasonVersion',a.details->'reasonVersion','trustCheck',a.details->'trustCheck','args',a.args,'failure',CASE WHEN a.status IN ('expired','uncertain') AND jsonb_typeof(a.result->'error')='string' THEN a.result->>'error' END,'active',u.status IN ('running','waiting'),'executionActive',e.status IN ('queued','running','waiting')) FROM approvals a
   JOIN turns u ON u.id=a.turn_id AND u.owner_id=a.owner_id LEFT JOIN turns e ON e.id=a.execution_turn_id AND e.owner_id=a.owner_id
   WHERE a.confirmation_message_id=m.id AND a.owner_id=m.owner_id LIMIT 1) END AS "approval",
 CASE WHEN m.role='assistant' AND (m.answer_choices IS NOT NULL OR EXISTS (SELECT 1 FROM approvals a WHERE a.confirmation_message_id=m.id AND a.owner_id=m.owner_id))
   THEN (SELECT COALESCE(
     (SELECT json_build_object('kind','task','id',k.id,'title',k.title) FROM tasks k WHERE k.owner_id=m.owner_id AND k.session_id=w.session_id ORDER BY k.created_at DESC LIMIT 1),
     (SELECT json_build_object('kind','schedule','id',r.id,'title',r.title) FROM schedule_runs r WHERE r.owner_id=m.owner_id AND r.turn_id=w.session_id LIMIT 1))
     FROM turns w WHERE w.id=m.turn_id AND w.owner_id=m.owner_id)
   WHEN m.role='user' THEN (SELECT json_build_object('kind','task','id',k.id,'title',k.title,'turnId',d.id) FROM turns d
     JOIN tasks k ON k.id=d.task_id AND k.owner_id=d.owner_id
     WHERE d.owner_id=m.owner_id AND d.message_id=m.id AND d.task_id IS NOT NULL AND d.task_revision>1
     ORDER BY d.created_at DESC,d.id DESC LIMIT 1) END AS "work",
 CASE WHEN m.role='assistant' AND m.turn_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM messages n
     WHERE n.owner_id=m.owner_id AND n.turn_id=m.turn_id AND n.role='assistant' AND (n.created_at,n.id)>(m.created_at,m.id))
   THEN (SELECT s.id FROM turn_events e JOIN turns t ON t.id=e.turn_id AND t.owner_id=m.owner_id
     JOIN schedules s ON s.owner_id=m.owner_id AND s.id::text=e.detail
     WHERE e.turn_id=m.turn_id AND e.type='schedule_saved' ORDER BY e.created_at DESC LIMIT 1) END AS "scheduleId",
 (m.role='assistant' AND m.presentation->>'type'='pass' AND EXISTS (
   SELECT 1 FROM turns pt WHERE pt.owner_id=m.owner_id AND pt.source_id='pass:' || m.id::text
 )) AS "passed",
 CASE WHEN target.id IS NULL OR ${reactionReplySql('target')} THEN NULL ELSE COALESCE(
   CASE WHEN m.role='assistant' AND target.role='assistant' THEN (SELECT json_build_object('id',o.id,'role','user','text','','isQuote',false)
     FROM tasks k JOIN messages o ON o.owner_id=k.owner_id AND o.role='user' AND o.hidden_at IS NULL AND o.id=COALESCE(
       (SELECT d.message_id FROM turns d WHERE d.owner_id=k.owner_id AND d.task_id=k.id AND d.task_revision>1
         AND d.message_id IS NOT NULL AND COALESCE(d.started_at,d.finished_at)<=m.created_at
         AND NOT starts_with(COALESCE(d.source_id,''),'reaction-reply:')
         ORDER BY COALESCE(d.started_at,d.finished_at) DESC,d.id DESC LIMIT 1),
       k.source_message_id)
     WHERE k.owner_id=m.owner_id AND k.message_id=target.id LIMIT 1) END,
   json_build_object('id',target.id,'role',target.role,'text',COALESCE(m.reply_quote,''),'isQuote',m.reply_quote IS NOT NULL)) END AS "replyTo"`;
const chatScopeSql = (bot: string) =>
  `NOT ${reactionReplySql('m')} AND m.bot_id IS NOT DISTINCT FROM ${bot}::uuid
   AND (m.bot_id IS NULL OR EXISTS (SELECT 1 FROM bots b WHERE b.id=m.bot_id AND b.owner_id=m.owner_id AND b.archived_at IS NULL))`;
const chatMessageSql = `NOT ${reactionReplySql('m')} AND m.bot_id IS NULL`;
const textMessageOptions = {
  bodyLimit: 8 * 1024 * 1024,
  config: { rateLimit: { max: 120, timeWindow: '1 minute' } },
};
function visualText(presentation: unknown) {
  const visual = presentationSchema.safeParse(presentation);
  return visual.success ? presentationText(visual.data) : '';
}

type ApprovalRow = {
  id: string;
  status: string;
  action: string;
  args: unknown;
  title?: string | null;
  decline?: string | null;
  cardQuestion?: string | null;
  reason?: unknown;
  reasonVersion?: unknown;
  trustCheck?: unknown;
  active: boolean;
  executionActive: boolean | null;
  failure?: string | null;
};
type ChoiceAnswerRow = { answer: unknown; text: string };

const askedSchema = z.object({
  reason: z.enum(askReasons),
  reasonVersion: z.number().int().optional().catch(undefined),
  trustCheck: z
    .union([
      z.strictObject({
        errorClass: z.enum(trustErrorClasses),
        status: z.number().int().min(400).max(599).optional(),
        code: z.enum(trustFailureCodes).optional(),
      }),
      z.strictObject({ rejection: z.enum(trustRejections) }),
    ])
    .optional()
    .catch(undefined),
});

function askedView(row: ApprovalRow) {
  const asked = askedSchema.safeParse({
    reason: row.reason,
    reasonVersion: row.reasonVersion ?? undefined,
    trustCheck: row.trustCheck ?? undefined,
  });
  if (!asked.success) return {};
  const { reason, reasonVersion, trustCheck } = asked.data;
  if (reason === 'unrequested' && (reasonVersion ?? 0) < askReasonVersion) return {};
  return { reason, ...(trustCheck ? { trustCheck } : {}) };
}

function approvalState(row: ApprovalRow): ApprovalState {
  if (row.status === 'pending') return row.active ? 'pending' : 'expired';
  if (row.status === 'confirmed') return row.executionActive ? 'working' : 'expired';
  if (row.status === 'executing') return row.executionActive ? 'working' : 'uncertain';
  if (row.status === 'completed') return 'done';
  if (row.status === 'declined' || row.status === 'uncertain') return row.status;
  return 'expired';
}

function choiceAnswerView(options: AnswerChoice[], row: ChoiceAnswerRow | null | undefined) {
  const answer = questionAnswerSchema.safeParse(row?.answer);
  if (!row || !answer.success) return undefined;
  if (!('choiceIds' in answer.data)) return { choiceIds: [], text: row.text };
  const { choiceIds, custom } = answer.data;
  const text =
    custom &&
    writtenAnswer(
      options.filter((option) => choiceIds.includes(option.id)),
      row.text,
    );
  return { choiceIds, ...(text ? { text } : {}) };
}

type InteractionRow = {
  id: string;
  status: 'open' | 'selected' | 'fulfilled' | 'superseded' | 'expired' | 'cancelled';
  selectedOptionIds?: string[] | null;
  validUntil?: string | null;
};

type MessageRow = Omit<
  Message,
  | 'approval'
  | 'choiceAnswer'
  | 'cardAnswer'
  | 'cardChoice'
  | 'work'
  | 'interaction'
  | 'scheduleId'
  | 'passed'
> & {
  work?: Message['work'] | null;
  scheduleId?: string | null;
  passed?: boolean | null;
  assistantReaction?: MessageReaction | null;
  approval?: ApprovalRow | null;
  choiceAnswer?: ChoiceAnswerRow | null;
  interaction?: InteractionRow | null;
  cardAnswer?: boolean | null;
  cardChoice?: boolean | null;
  retryable?: boolean | null;
};

function messageView(row: MessageRow): Message {
  const {
    assistantReaction,
    presentation,
    displayText,
    audioCaption,
    answerChoices,
    answerChoicesPending,
    approval,
    choiceAnswer,
    interaction,
    cardAnswer,
    cardChoice,
    retryable,
    work,
    scheduleId,
    passed,
    ...message
  } = row;
  const visual =
    message.role === 'assistant' ? presentationSchema.safeParse(presentation) : undefined;
  const choices =
    message.role === 'assistant' ? answerChoicesSchema.safeParse(answerChoices) : undefined;
  const answered = choices?.success
    ? choiceAnswerView(choices.data.options, choiceAnswer)
    : undefined;
  return {
    ...message,
    ...(message.role === 'user' && typeof displayText === 'string' ? { displayText } : {}),
    ...(typeof audioCaption === 'string' ? { audioCaption } : {}),
    ...(visual?.success ? { presentation: visual.data } : {}),
    ...(choices?.success
      ? { answerChoices: choices.data, answerChoicesPending: answerChoicesPending === true }
      : {}),
    ...(answered ? { choiceAnswer: answered } : {}),
    ...(typeof scheduleId === 'string' ? { scheduleId } : {}),
    ...(passed ? { passed: true as const } : {}),
    ...(interaction
      ? {
          interaction: {
            id: interaction.id,
            status: interaction.status,
            ...(Array.isArray(interaction.selectedOptionIds)
              ? { selectedOptionIds: interaction.selectedOptionIds }
              : {}),
            ...(interaction.validUntil ? { validUntil: interaction.validUntil } : {}),
          },
        }
      : {}),
    ...(approval
      ? {
          approval: {
            id: approval.id,
            state: approvalState(approval),
            ...(approval.failure ? { failure: approval.failure } : {}),
            ...approvalTitle(approval.action),
            ...(approval.title ? { title: approval.title } : {}),
            ...(approval.decline ? { decline: approval.decline } : {}),
            ...approvalContent(approval.action, approval.args),
            ...(approval.cardQuestion ? { cardQuestion: approval.cardQuestion } : {}),
            ...askedView(approval),
          },
        }
      : {}),
    ...(cardAnswer ? { cardAnswer: true as const } : {}),
    ...(cardChoice ? { cardChoice: true as const } : {}),
    ...(retryable ? { retryable: true } : {}),
    ...(work ? { work } : {}),
    reactions: [
      ...(message.reaction ? [{ actor: 'user' as const, reaction: message.reaction }] : []),
      ...(assistantReaction ? [{ actor: 'assistant' as const, reaction: assistantReaction }] : []),
    ],
  };
}

export interface AppDependencies {
  accountSession?: ReturnType<typeof createAccountSession>;
  saveLanguage?: SaveAccessLanguage;
  auditLog?: AuditLogSink;
  failureLog?: FailureLogSink;
  analytics?: CaptureAnalytics;
  admission?: WorkAdmission;
  artifacts?: ArtifactService;
  speech?: SpeechService;
  attributeAudioUsage?: (client: PoolClient, ids: string[], turnId: string) => Promise<void>;
  submitMessage?: typeof submitUserMessage;
  reactToMessage?: (
    messageId: string,
    reaction: MessageReaction | null,
    wake: boolean,
    replyChannel: string,
  ) => ReturnType<typeof reactToAssistantMessage>;
  verification?: Awaited<ReturnType<typeof createChatVerification>>;
  computer?: Pick<
    Computer,
    'act' | 'screenshot' | 'control' | 'view' | 'typedLogin' | 'screenStatus' | 'clear' | 'discard'
  >;
  saveLogin?: (login: {
    origin: string;
    label: string;
    username: string;
    password: string;
  }) => Promise<unknown>;
  configuration?: () => Configuration;
  onboard?: (timeZone?: string, threadId?: string) => Promise<unknown>;
  forgetLearned?: () => Promise<void>;
  taskLedger?: (threadId?: string) => Promise<import('../shared/contracts.ts').Task[]>;
  bots?: { list(): Promise<import('../shared/bots.ts').Bot[]> };
  activity?: () => Promise<Activity[]>;
  planningTasks?: () => string | undefined;
  phoneOffer?: () => Promise<PhoneOffer | undefined>;
  sleepNotice?: () => Promise<boolean>;
  rateLimit?: boolean;
}

export async function createApp(dependencies: AppDependencies = {}) {
  const publicConfiguration = dependencies.configuration ?? configuration;
  const artifacts = dependencies.artifacts ?? localArtifacts;
  async function messageViews(rows: MessageRow[]) {
    const replyIds = [
      ...new Set(
        rows.flatMap((row) => (row.replyTo && !row.replyTo.isQuote ? [row.replyTo.id] : [])),
      ),
    ];
    const targets = replyIds.length
      ? await pool.query<{ id: string; role: string; text: string; presentation: unknown }>(
          "SELECT id,role,COALESCE(CASE WHEN role='user' THEN display_text END,audio_caption,text) AS text,presentation FROM messages WHERE owner_id=$1 AND id=ANY($2::uuid[]) AND hidden_at IS NULL",
          [ownerId, replyIds],
        )
      : { rows: [] };
    const previews = new Map(
      targets.rows.map((target) => [
        target.id,
        messagePreview(
          target.text.trim() || target.role !== 'assistant'
            ? target.text
            : visualText(target.presentation),
        ),
      ]),
    );
    return rows.map((message) =>
      messageView(
        message.replyTo && !message.replyTo.isQuote
          ? {
              ...message,
              replyTo: { ...message.replyTo, text: previews.get(message.replyTo.id) ?? '' },
            }
          : message,
      ),
    );
  }
  const app = Fastify({
    logger: false,
    bodyLimit: 256 * 1024,
    requestTimeout: 300_000,
    trustProxy: false,
    forceCloseConnections: true,
  });
  const streams = new Set<ServerResponse>();
  await registerCompression(app, {
    compressAssets: !desktopMode,
    root: process.env.NODE_ENV === 'production' ? webRoot : undefined,
  });
  const browserFrameAcks = new Map<
    string,
    { turnId: string; browserId: string; origin?: string; acknowledge(): void }
  >();
  if (dependencies.failureLog)
    app.addHook('onRequest', (_request, _reply, done) =>
      withFailureLog(dependencies.failureLog!, done),
    );
  if (dependencies.analytics) registerAnalyticsRoutes(app, dependencies.analytics);
  let stopEventFanout = () => {};
  app.addHook('preClose', async () => {
    stopEventFanout();
    for (const stream of streams) stream.end();
  });
  registerAuditLog(app, dependencies.auditLog);
  registerLocalAccess(
    app,
    port,
    desktopAccess
      ? { key: desktopAccess.token, desktop: true }
      : {
          key: authToken ?? (await accessKey(dataRoot)),
          origin: accessOrigin,
          bearer: authToken !== undefined,
          saveLanguage: dependencies.saveLanguage,
        },
  );
  app.addHook('preValidation', async (request) => {
    validateRequestText([request.body, request.query, request.params]);
  });
  if (desktopAccess && dependencies.admission) registerWorkAdmission(app, dependencies.admission);
  app.setErrorHandler((error, request, reply) => {
    const known =
      error instanceof Error
        ? (error as Error & { statusCode?: number; retryable?: boolean; code?: string })
        : undefined;
    const status = error instanceof z.ZodError ? 400 : known?.statusCode || 500;
    const messageTooLong =
      (request.routeOptions.url === '/api/messages' ||
        request.routeOptions.url === '/api/messages/audio') &&
      (known?.code === 'message_too_long' ||
        (error instanceof z.ZodError &&
          error.issues.some(
            (issue) =>
              issue.code === 'too_big' && issue.path.length === 1 && issue.path[0] === 'text',
          )));
    if (status >= 500)
      logFailure('request_failed', error, {
        method: request.method,
        operation: request.routeOptions.url?.split('/').filter(Boolean).join(' '),
        status,
      });
    reply.code(status).send({
      ...(known?.retryable === true ? { retryable: true } : {}),
      ...(status === 409 && known?.code === 'question_unavailable'
        ? { code: 'question_unavailable' }
        : {}),
      ...(messageTooLong ? { code: 'message_too_long' } : {}),
      error: messageTooLong
        ? ownerText()('chat.messageTooLong', { limit: messageTextLimit })
        : error instanceof z.ZodError
          ? ownerText()('server.validation.checkSuppliedValues')
          : status < 500
            ? known?.message
            : ownerText()('server.validation.requestFailed'),
    });
  });
  await app.register(rateLimit, {
    global: false,
    keyGenerator: () => ownerId,
    allowList: () => dependencies.rateLimit === false,
  });
  await app.register(multipart, { limits: { fileSize: fileBytes, files: 1, fields: 5 } });
  const audioMessages = registerAudioMessages(app, dependencies);
  app.get('/api/health', async () => {
    await pool.query('SELECT 1');
    return { ok: true };
  });
  if (desktopAccess)
    app.get('/api/desktop/status', async () => {
      const result = await pool.query<{ source: string; visible: boolean; task: boolean }>(
        `SELECT u.source,${ownerStarted()} AS visible,to_jsonb(u)->>'task_id' IS NOT NULL AS task
         FROM turns u WHERE u.owner_id=$1 AND u.status='running'`,
        [ownerId],
      );
      const tables = (
        await pool.query<{ schedules: boolean; channels: boolean }>(
          `SELECT to_regclass('schedules') IS NOT NULL AS schedules,to_regclass('channel_settings') IS NOT NULL AS channels`,
        )
      ).rows[0]!;
      const next = tables.schedules
        ? (
            await pool.query<{ title: string; at: Date }>(
              `SELECT title,next_run_at AS at FROM schedules
               WHERE owner_id=$1 AND enabled AND next_run_at > now() ORDER BY next_run_at LIMIT 1`,
              [ownerId],
            )
          ).rows[0]
        : undefined;
      const channels = tables.channels
        ? (
            await pool.query<{ provider: string }>(
              'SELECT provider FROM channel_settings WHERE owner_id=$1 AND enabled ORDER BY provider',
              [ownerId],
            )
          ).rows.map((row) => row.provider)
        : [];
      return {
        running: result.rows,
        next: next ? { title: next.title, at: next.at.toISOString() } : null,
        channels,
      };
    });
  const turnFields = `u.id,u.status,u.source,u.error,u.created_at AS "createdAt",u.finished_at AS "finishedAt",
    u.bot_id AS "botId",
    CASE WHEN ${activeHandoffSql}
      THEN (SELECT m.id FROM messages m WHERE m.turn_id=u.id AND m.owner_id=u.owner_id AND m.role='assistant' ORDER BY m.created_at DESC,m.id DESC LIMIT 1) END AS "handoffMessageId"`;
  async function messageTurns(threadId: string, ids: string[]): Promise<Turn[]> {
    if (!ids.length) return [];
    const result = await pool.query(
      `SELECT ${turnFields} FROM turns u WHERE u.owner_id=$1 AND u.thread_id=$2 AND u.id=ANY($3::uuid[])`,
      [ownerId, threadId, [...new Set(ids)]],
    );
    return result.rows;
  }
  app.get('/api/configuration', async () => publicConfiguration());
  let revision: string | undefined;
  const currentRevision = () => (revision ??= randomUUID());
  async function readState() {
    const eventRevision = currentRevision();
    const existingThread = (
      await pool.query<{ id: string; at: string | null }>(
        `SELECT id,to_char(chat_cleared_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at
         FROM threads WHERE owner_id=$1 AND archived_at IS NULL`,
        [ownerId],
      )
    ).rows[0];
    const thread = existingThread ? { id: existingThread.id } : await activeThread(pool);
    const cleared = existingThread?.at ?? undefined;
    const messageRows = pool.query(
      `SELECT ${messageFields} FROM (SELECT m.* FROM messages m WHERE m.owner_id=$1 AND m.thread_id=$2 AND m.hidden_at IS NULL AND m.created_at>=COALESCE($3::timestamptz,'-infinity') AND ${chatMessageSql} ORDER BY date_trunc('milliseconds',m.created_at AT TIME ZONE 'UTC') DESC,m.id DESC LIMIT 151) m
         LEFT JOIN messages target ON target.id=m.reply_to_message_id AND target.owner_id=m.owner_id AND target.hidden_at IS NULL ORDER BY date_trunc('milliseconds',m.created_at AT TIME ZONE 'UTC'),m.id`,
      [ownerId, thread.id, cleared ?? null],
    );
    const hiddenMetadata = messageRows.then(({ rows }) =>
      pool.query<{ count: number; ids: string[]; visibleIds: string[] }>(
        `SELECT
          (SELECT count(*)::int FROM messages WHERE owner_id=$1 AND thread_id=$2 AND hidden_at IS NOT NULL AND bot_id IS NULL) AS count,
          ARRAY(SELECT id FROM messages WHERE owner_id=$1 AND thread_id=$2 AND hidden_at IS NOT NULL AND bot_id IS NULL
            ORDER BY hidden_at DESC,id DESC LIMIT 150) AS ids,
          ARRAY(SELECT id FROM messages WHERE owner_id=$1 AND thread_id=$2
            AND id=ANY($3::uuid[]) AND hidden_at IS NULL) AS "visibleIds"`,
        [ownerId, thread.id, rows.map((message) => message.id)],
      ),
    );
    const [
      messages,
      hiddenMessages,
      turns,
      pendingChoices,
      verificationRequests,
      activity,
      recovery,
      phoneOffer,
      sleepNotice,
      tasks,
      bots,
    ] = await Promise.all([
      messageRows,
      hiddenMetadata,
      pool.query(
        `SELECT ${turnFields} FROM turns u WHERE u.owner_id=$1 AND u.thread_id=$2 ORDER BY u.created_at DESC LIMIT 50`,
        [ownerId, thread.id],
      ),
      pool.query<{ id: string }>(
        `SELECT m.id FROM turns waiting JOIN LATERAL (
          SELECT m.* FROM messages m WHERE m.turn_id=waiting.id AND m.owner_id=waiting.owner_id
            AND m.thread_id=waiting.thread_id AND m.role='assistant' AND m.hidden_at IS NULL
          ORDER BY m.created_at DESC,m.id DESC LIMIT 1
        ) m ON true
        WHERE waiting.owner_id=$1 AND waiting.thread_id=$2 AND waiting.status='waiting'
          AND waiting.waiting_reason='question' AND ${pendingAnswerChoicesSql}`,
        [ownerId, thread.id],
      ),
      dependencies.verification?.pending() ?? [],
      dependencies.activity?.() ?? [],
      chatRecovery(thread.id),
      dependencies.phoneOffer?.(),
      dependencies.sleepNotice?.(),
      dependencies.taskLedger?.(thread.id),
      dependencies.bots?.list(),
    ]);
    const hasEarlierMessages = messages.rows.length > 150;
    const visibleIds = new Set(hiddenMessages.rows[0]!.visibleIds);
    const visibleMessages = messages.rows
      .slice(hasEarlierMessages ? 1 : 0)
      .filter((message) => visibleIds.has(message.id));
    const recentIds = new Set(turns.rows.map((turn) => turn.id));
    const [olderTurns, renderedMessages] = await Promise.all([
      messageTurns(
        thread.id,
        visibleMessages.map((message) => message.turnId).filter((id) => id && !recentIds.has(id)),
      ),
      messageViews(visibleMessages),
    ]);
    const planning = dependencies.planningTasks?.();
    return {
      eventRevision,
      threadId: thread.id,
      ...(cleared ? { chatClearedAt: cleared } : {}),
      ...(recovery ? { chatRecovery: recovery } : {}),
      tasks,
      bots: bots ?? [],
      hasEarlierMessages,
      hiddenMessageCount: hiddenMessages.rows[0]!.count,
      hiddenMessageIds: hiddenMessages.rows[0]!.ids,
      pendingAnswerChoiceMessageIds: pendingChoices.rows.map(({ id }) => id),
      messages: renderedMessages,
      turns: [...turns.rows, ...olderTurns],
      activity,
      verificationRequests,
      planningTasks: planning !== undefined,
      ...(planning ? { planningStep: planning } : {}),
      ...(phoneOffer ? { phoneOffer } : {}),
      ...(sleepNotice ? { sleepNotice: true as const } : {}),
      configuration: publicConfiguration(),
    };
  }
  app.get('/api/state', readState);
  dependencies.accountSession?.register(app, { ownerId, readState });
  app.get('/api/messages/search', async (request) => {
    const { q, botId } = z
      .object({ q: z.string().trim().min(1).max(200), botId: z.uuid().optional() })
      .parse(request.query);
    const thread = await activeThread(pool);
    const { rows } = await pool.query(
      `SELECT ${messageFields},ts_headline('english',m.text,websearch_to_tsquery('english',$3),'StartSel="", StopSel="", MaxWords=35, MinWords=15, ShortWord=0') AS snippet
       FROM messages m LEFT JOIN messages target ON target.id=m.reply_to_message_id AND target.owner_id=m.owner_id AND target.hidden_at IS NULL
       LEFT JOIN LATERAL (
         SELECT jsonb_path_query_array(m.presentation,'strict $.** ? (@.type() == "object").keyvalue() ? (@.key != "version" && @.key != "type" && @.key != "id" && @.key != "artifactId" && @.key != "sectionId" && @.key != "botId" && @.key != "from" && @.key != "to" && @.key != "chart").value ? (@.type() == "string" || @.type() == "number")')
           || jsonb_path_query_array(m.presentation,'strict $.** ? (@.type() == "array")[*] ? (@.type() == "string" || @.type() == "number")') AS content
         WHERE m.role='assistant' AND m.presentation->>'version'='1'
       ) visual ON true
       WHERE m.owner_id=$1 AND m.thread_id=$2 AND m.hidden_at IS NULL AND ${chatScopeSql('$4')} AND (
         to_tsvector('english',m.text) @@ websearch_to_tsquery('english',$3) OR strpos(lower(m.text),lower($3))>0
         OR jsonb_to_tsvector('english',visual.content,'["string","numeric"]') @@ websearch_to_tsquery('english',$3)
         OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(visual.content) value WHERE strpos(lower(value),lower($3))>0)
       ) ORDER BY m.created_at DESC,m.id DESC LIMIT 50`,
      [ownerId, thread.id, q, botId ?? null],
    );
    const visualTexts = rows.flatMap((row) => {
      const fallback = row.role === 'assistant' ? visualText(row.presentation) : '';
      if (!fallback) return [];
      return [{ id: row.id, text: [row.text, fallback].filter(Boolean).join('\n\n') }];
    });
    const visualSnippets = new Map(
      (visualTexts.length
        ? (
            await pool.query<{ id: string; snippet: string }>(
              `SELECT id,ts_headline('english',text,websearch_to_tsquery('english',$2),'StartSel="", StopSel="", MaxWords=35, MinWords=15, ShortWord=0') AS snippet
             FROM jsonb_to_recordset($1::jsonb) AS content(id text,text text)`,
              [JSON.stringify(visualTexts), q],
            )
          ).rows
        : []
      ).map((row) => [row.id, row.snippet]),
    );
    const messages = await messageViews(rows);
    return messages.map((message, index) => ({
      ...message,
      snippet: visualSnippets.get(message.id) ?? (rows[index].snippet as string),
    }));
  });
  app.get('/api/messages/around/:id', async (request) => {
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    const { botId, limit } = z
      .object({
        botId: z.uuid().optional(),
        limit: z.coerce.number().int().min(1).max(60).optional(),
      })
      .parse(request.query);
    const thread = await activeThread(pool);
    if (limit === 1) {
      const { rows } = await pool.query(
        `SELECT ${messageFields} FROM messages m LEFT JOIN messages target ON target.id=m.reply_to_message_id AND target.owner_id=m.owner_id AND target.hidden_at IS NULL WHERE m.id=$1 AND m.owner_id=$2 AND m.thread_id=$3 AND m.hidden_at IS NULL AND ${chatScopeSql('$4')}`,
        [id, ownerId, thread.id, botId ?? null],
      );
      if (!rows.length) throw Object.assign(new Error('Message not found.'), { statusCode: 404 });
      return messageViews(rows);
    }
    const hit = (
      await pool.query(
        `SELECT m.created_at FROM messages m WHERE m.id=$1 AND m.owner_id=$2 AND m.thread_id=$3 AND m.hidden_at IS NULL AND ${chatScopeSql('$4')}`,
        [id, ownerId, thread.id, botId ?? null],
      )
    ).rows[0];
    if (!hit) throw Object.assign(new Error('Message not found.'), { statusCode: 404 });
    const { rows } = await pool.query(
      `SELECT ${messageFields} FROM messages m LEFT JOIN messages target ON target.id=m.reply_to_message_id AND target.owner_id=m.owner_id AND target.hidden_at IS NULL WHERE m.owner_id=$1 AND m.thread_id=$2 AND m.hidden_at IS NULL AND ${chatScopeSql('$5')} AND m.created_at BETWEEN $3::timestamptz-interval '1 day' AND $3::timestamptz+interval '1 day' ORDER BY (m.id=$4) DESC,abs(extract(epoch FROM m.created_at-$3::timestamptz)),m.id LIMIT $6`,
      [ownerId, thread.id, hit.created_at, id, botId ?? null, limit ?? 60],
    );
    return messageViews(rows);
  });
  app.get('/api/messages', async (request) => {
    const query = z
      .object({
        before: z.iso.datetime({ offset: true }).optional(),
        beforeId: z.uuid().optional(),
        threadId: z.uuid().optional(),
      })
      .parse(request.query);
    const thread = await activeThread(pool);
    if (query.threadId !== undefined && query.threadId !== thread.id)
      throw Object.assign(
        new Error('This conversation has been reset. Reload it before continuing.'),
        { statusCode: 409 },
      );
    const rows = await pool.query(
      `SELECT ${messageFields} FROM messages m LEFT JOIN messages target ON target.id=m.reply_to_message_id AND target.owner_id=m.owner_id AND target.hidden_at IS NULL
      WHERE m.owner_id=$1 AND m.thread_id=$4 AND m.hidden_at IS NULL AND m.created_at>=COALESCE((SELECT chat_cleared_at FROM threads WHERE id=$4 AND owner_id=$1),'-infinity') AND ${chatMessageSql}
        AND ($2::timestamptz IS NULL
          OR ($3::uuid IS NULL AND date_trunc('milliseconds',m.created_at AT TIME ZONE 'UTC') < date_trunc('milliseconds',$2::timestamptz AT TIME ZONE 'UTC'))
          OR ($3::uuid IS NOT NULL AND (date_trunc('milliseconds',m.created_at AT TIME ZONE 'UTC'),m.id) < (date_trunc('milliseconds',$2::timestamptz AT TIME ZONE 'UTC'),$3::uuid)))
      ORDER BY date_trunc('milliseconds',m.created_at AT TIME ZONE 'UTC') DESC,m.id DESC LIMIT 61`,
      [ownerId, query.before ?? null, query.beforeId ?? null, thread.id],
    );
    const page = rows.rows.slice(0, 60);
    return {
      messages: await messageViews(page.reverse()),
      hasMore: rows.rows.length > 60,
    } satisfies MessageHistoryPage;
  });
  app.get<{ Params: { id: string } }>('/api/bots/:id/messages', async (request) => {
    const botId = z.uuid().parse(request.params.id);
    const query = z
      .object({
        before: z.iso.datetime({ offset: true }).optional(),
        beforeId: z.uuid().optional(),
      })
      .parse(request.query);
    const thread = await activeThread(pool);
    if (
      !(
        await pool.query('SELECT 1 FROM bots WHERE id=$1 AND owner_id=$2 AND archived_at IS NULL', [
          botId,
          ownerId,
        ])
      ).rowCount
    )
      throw Object.assign(new Error('This bot was removed.'), { statusCode: 404 });
    const rows = await pool.query(
      `SELECT ${messageFields} FROM messages m
      LEFT JOIN messages target ON target.id=m.reply_to_message_id AND target.owner_id=m.owner_id AND target.hidden_at IS NULL
      WHERE m.owner_id=$1 AND m.thread_id=$4 AND m.hidden_at IS NULL AND ${chatScopeSql('$5')}
        AND ($2::timestamptz IS NULL
          OR ($3::uuid IS NULL AND date_trunc('milliseconds',m.created_at AT TIME ZONE 'UTC') < date_trunc('milliseconds',$2::timestamptz AT TIME ZONE 'UTC'))
          OR ($3::uuid IS NOT NULL AND (date_trunc('milliseconds',m.created_at AT TIME ZONE 'UTC'),m.id) < (date_trunc('milliseconds',$2::timestamptz AT TIME ZONE 'UTC'),$3::uuid)))
      ORDER BY date_trunc('milliseconds',m.created_at AT TIME ZONE 'UTC') DESC,m.id DESC LIMIT 61`,
      [ownerId, query.before ?? null, query.beforeId ?? null, thread.id, botId],
    );
    const page = rows.rows.slice(0, 60);
    return {
      messages: await messageViews(page.reverse()),
      hasMore: rows.rows.length > 60,
    } satisfies MessageHistoryPage;
  });
  app.post<{ Params: { id: string } }>('/api/messages/:id/reaction', async (request) => {
    const { reaction } = z
      .object({ reaction: z.string().max(64).refine(isMessageReaction).nullable() })
      .strict()
      .parse(request.body);
    const react =
      dependencies.reactToMessage ??
      ((id: string, value: MessageReaction | null, wake: boolean, channel: string) =>
        reactToAssistantMessage(id, value, wake, undefined, channel));
    return react(
      z.uuid().parse(request.params.id),
      reaction,
      publicConfiguration().llmReady,
      'web',
    );
  });
  app.post('/api/conversation/reset', async (request, reply) => {
    const capture = snapshotAnalytics(dependencies.analytics);
    if (!configuration().conversationResetEnabled)
      return reply.code(404).send({ error: 'Not found.' });
    const { threadId, forget } = z
      .object({ threadId: z.uuid(), forget: z.boolean().default(false) })
      .strict()
      .parse(request.body);
    if (forget && !dependencies.forgetLearned) return reply.code(404).send({ error: 'Not found.' });
    return audioMessages.pause(async () => {
      if (forget) await dependencies.forgetLearned!();
      const { previousThreadId, browsers, ...reset } = await resetThread(threadId, capture);
      for (const id of [previousThreadId, ...browsers])
        void dependencies.computer?.discard(id).catch(() => {});
      return reset;
    }, threadId);
  });
  const cardInteractions = createCardInteractions(pool, ownerId);
  app.post('/api/interactions/:id/select', async (request, reply) => {
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    const { optionIds } = z
      .object({ optionIds: z.array(z.string().min(1)).min(1).max(6) })
      .strict()
      .parse(request.body);
    if (!publicConfiguration().llmReady)
      return reply.code(503).send({
        error: 'Choose a model in Models before sending a message.',
        code: 'model_required',
      });
    const result = await transaction(async (client) => {
      await lockThread(client);
      const outcome = await cardInteractions.selectInteraction(client, id, optionIds);
      if (!outcome.ok) return outcome;
      if (outcome.alreadySelected) return outcome;
      const text = choiceAnswerText(outcome.selected);
      const submitted = await (dependencies.submitMessage ?? submitUserMessage)(text, [], {
        replyToMessageId: outcome.interaction.messageId,
        questionAnswer: { choiceIds: outcome.selected.map((opt) => opt.id) },
        botId: outcome.interaction.botId ?? undefined,
        channel: 'web',
        client,
      });
      return { ...outcome, submitted };
    }, pool);
    if (!result.ok) {
      const status =
        result.code === 'not_found' ? 404 : result.code === 'invalid_option' ? 400 : 409;
      return reply.code(status).send({
        error:
          result.code === 'expired'
            ? 'This card option has expired.'
            : result.code === 'closed'
              ? 'This card is no longer open for selection.'
              : result.code === 'invalid_option'
                ? 'Choose an available option.'
                : 'Interaction not found.',
        code: `interaction_${result.code}`,
        status: result.status,
      });
    }
    refresh();
    return {
      interactionId: result.interaction.id,
      status: result.interaction.status,
      selectedOptionIds: result.interaction.selectedOptionIds,
      alreadySelected: result.alreadySelected,
      ...('submitted' in result ? { submitted: result.submitted } : {}),
    };
  });
  async function cancelDismissedSession(
    client: PoolClient,
    threadId: string,
    sessionId: string,
    capture: CaptureAnalytics | undefined,
  ) {
    const expired = await client.query<{ action: string; source: string }>(
      `UPDATE approvals a SET status='expired' FROM turns u
       WHERE u.id=a.turn_id AND u.owner_id=a.owner_id AND a.owner_id=$1 AND u.session_id=$2 AND a.status='pending'
       RETURNING a.action,u.source`,
      [ownerId, sessionId],
    );
    if (expired.rows.length) {
      afterCommit(client, () => {
        for (const row of expired.rows) {
          const event = confirmationChangedEvent('expired', row.action, row.source);
          if (event) capture?.(event);
        }
      });
    }
    return cancelTurns(
      client,
      threadId,
      { sessionId, withdrawRequest: true, withdrawWholeRequest: false },
      capture,
      'owner',
    );
  }
  app.post('/api/messages/:id/dismiss', async (request, reply) => {
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    const capture = snapshotAnalytics(dependencies.analytics);
    const result = await cancellationTransaction(async (client) => {
      const thread = await lockThread(client);
      const found = await client.query<{
        id: string;
        session_id: string | null;
        pending: boolean;
      }>(
        `SELECT m.id,u.session_id,(${pendingAnswerChoicesSql}) AS pending
         FROM messages m
         LEFT JOIN turns u ON u.id=m.turn_id AND u.owner_id=m.owner_id
         WHERE m.id=$1 AND m.owner_id=$2 AND m.thread_id=$3 AND m.role='assistant' AND m.answer_choices IS NOT NULL`,
        [id, ownerId, thread.id],
      );
      const row = found.rows[0];
      if (!row) return { ok: false as const, code: 'not_found' as const };
      if (!row.pending || !row.session_id)
        return { ok: false as const, code: 'unavailable' as const };
      await client.query(
        "UPDATE card_interactions SET status='cancelled',updated_at=now() WHERE message_id=$1 AND owner_id=$2 AND status='open'",
        [id, ownerId],
      );
      const cancelled = await cancelDismissedSession(client, thread.id, row.session_id, capture);
      return { ok: true as const, cancelled };
    }, pool);
    if (!result.ok) {
      const status = result.code === 'not_found' ? 404 : 409;
      return reply.code(status).send({
        error:
          result.code === 'unavailable'
            ? 'This question is no longer open.'
            : 'Question not found.',
        code: result.code === 'unavailable' ? 'question_unavailable' : 'question_not_found',
      });
    }
    abortTurns(result.cancelled.ids);
    await Promise.allSettled(
      result.cancelled.browsers.map((browserId) => dependencies.computer?.clear(browserId)),
    );
    refresh();
    return { messageId: id, status: 'cancelled' };
  });
  app.post('/api/messages/:id/pass', async (request, reply) => {
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    if (!publicConfiguration().llmReady)
      return reply.code(503).send({
        error: 'Choose a model in Models before sending a message.',
        code: 'model_required',
      });
    const sourceId = `pass:${id}`;
    const result = await transaction(async (client) => {
      const thread = await lockThread(client);
      const found = await client.query<{
        presentation: unknown;
        bot_id: string | null;
        created_at: Date;
      }>(
        `SELECT presentation,bot_id,created_at FROM messages
         WHERE id=$1 AND owner_id=$2 AND thread_id=$3 AND role='assistant' AND hidden_at IS NULL`,
        [id, ownerId, thread.id],
      );
      const row = found.rows[0];
      if (!row) return { ok: false as const, code: 'not_found' as const };
      const visual = presentationSchema.safeParse(row.presentation);
      if (!visual.success || visual.data.type !== 'pass')
        return { ok: false as const, code: 'not_found' as const };
      if (row.bot_id) {
        const sourceBot = await client.query(
          'SELECT 1 FROM bots WHERE id=$1 AND owner_id=$2 AND archived_at IS NULL',
          [row.bot_id, ownerId],
        );
        if (!sourceBot.rowCount) return { ok: false as const, code: 'not_found' as const };
      } else {
        const cleared = await client.query<{ chat_cleared_at: Date | null }>(
          'SELECT chat_cleared_at FROM threads WHERE id=$1 AND owner_id=$2',
          [thread.id, ownerId],
        );
        const clearedAt = cleared.rows[0]?.chat_cleared_at;
        if (clearedAt && row.created_at < clearedAt)
          return { ok: false as const, code: 'not_found' as const };
      }
      const targetId = visual.data.botId;
      const prior = (
        await client.query<{ id: string; message_id: string | null }>(
          'SELECT id,message_id FROM turns WHERE owner_id=$1 AND source_id=$2',
          [ownerId, sourceId],
        )
      ).rows[0];
      if (prior) {
        return {
          ok: true as const,
          alreadySent: true,
          botId: targetId,
          submitted: { threadId: thread.id, turnId: prior.id, messageId: prior.message_id },
        };
      }
      const target = (
        await client.query<{ id: string; name: string }>(
          'SELECT id,name FROM bots WHERE id=$1 AND owner_id=$2 AND archived_at IS NULL FOR SHARE',
          [targetId, ownerId],
        )
      ).rows[0];
      if (!target) return { ok: false as const, code: 'bot_removed' as const };
      const waiting = await client.query(
        `SELECT 1 FROM turns u
         WHERE u.owner_id=$1 AND u.thread_id=$2 AND u.session_id=$3
           AND ((u.status='waiting' AND NOT ${laterSupersedingTurnSql})
             OR (u.status IN ('running','waiting')
               AND EXISTS (SELECT 1 FROM approvals a WHERE a.owner_id=$1 AND a.turn_id=u.id AND a.status='pending')))
         LIMIT 1`,
        [ownerId, thread.id, target.id],
      );
      if (waiting.rowCount)
        return {
          ok: false as const,
          code: 'bot_waiting' as const,
          botId: target.id,
          botName: target.name,
        };
      let accepted = false;
      const submitted = await (dependencies.submitMessage ?? submitUserMessage)(
        visual.data.body,
        [],
        {
          botId: target.id,
          sourceId,
          channel: 'web',
          skipConfirmation: true,
          onInserted: () => {
            accepted = true;
          },
          client,
        },
      );
      if (accepted && dependencies.analytics) {
        const capture = snapshotAnalytics(dependencies.analytics);
        afterCommit(client, () => {
          capture?.({ event: 'owner_message_accepted', properties: { channel: 'web' } });
        });
      }
      return { ok: true as const, alreadySent: false, botId: target.id, submitted };
    }, pool);
    if (!result.ok) {
      if (result.code === 'not_found')
        return reply.code(404).send({ error: 'Message not found.', code: 'pass_not_found' });
      if (result.code === 'bot_removed')
        return reply.code(404).send({ error: 'This bot was removed.', code: 'bot_removed' });
      return reply.code(409).send({
        error: `${result.botName} is waiting for your answer in its chat.`,
        code: 'bot_waiting',
      });
    }
    refresh();
    return {
      botId: result.botId,
      alreadySent: result.alreadySent,
      submitted: result.submitted,
    };
  });
  app.post('/api/interactions/:id/dismiss', async (request, reply) => {
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    const capture = snapshotAnalytics(dependencies.analytics);
    const result = await cancellationTransaction(async (client) => {
      const thread = await lockThread(client);
      const cancelledInteraction = await cardInteractions.cancelInteraction(client, id);
      if (!cancelledInteraction.ok || cancelledInteraction.alreadyCancelled) {
        return { cancelledInteraction, cancelled: null };
      }
      const pending = await client.query<{ pending: boolean }>(
        `SELECT (${pendingAnswerChoicesSql}) AS pending
         FROM messages m
         WHERE m.id=$1 AND m.owner_id=$2 AND m.thread_id=$3`,
        [cancelledInteraction.interaction.messageId, ownerId, thread.id],
      );
      if (!pending.rows[0]?.pending) {
        return { cancelledInteraction, cancelled: null };
      }
      const cancelled = await cancelDismissedSession(
        client,
        thread.id,
        cancelledInteraction.interaction.sessionId,
        capture,
      );
      return { cancelledInteraction, cancelled };
    }, pool);
    if (!result.cancelledInteraction.ok) {
      const status = result.cancelledInteraction.code === 'not_found' ? 404 : 409;
      return reply.code(status).send({
        error:
          result.cancelledInteraction.code === 'closed'
            ? 'This card is no longer open.'
            : 'Interaction not found.',
        code: `interaction_${result.cancelledInteraction.code}`,
        status: result.cancelledInteraction.status,
      });
    }
    if (result.cancelled) {
      abortTurns(result.cancelled.ids);
      await Promise.allSettled(
        result.cancelled.browsers.map((browserId) => dependencies.computer?.clear(browserId)),
      );
    }
    refresh();
    return {
      interactionId: result.cancelledInteraction.interaction.id,
      status: result.cancelledInteraction.interaction.status,
      alreadyCancelled: result.cancelledInteraction.alreadyCancelled,
    };
  });
  app.post('/api/conversation/restart-context', async (request) => {
    const { threadId, turnId } = z
      .object({ threadId: z.uuid(), turnId: z.uuid() })
      .strict()
      .parse(request.body);
    return restartChatContext(threadId, turnId);
  });
  app.post('/api/messages', textMessageOptions, async (request) => {
    const arrival = stopSignal();
    const input = messageInput
      .refine((value) => value.text.length > 0 || value.attachmentIds.length > 0)
      .refine(
        (value) =>
          !value.questionAnswer ||
          (Boolean(value.replyToMessageId) && !value.verificationRequestId),
      )
      .refine(
        (value) =>
          !value.approvalAnswer ||
          (Boolean(value.replyToMessageId) &&
            !value.questionAnswer &&
            !value.verificationRequestId &&
            value.attachmentIds.length === 0),
      )
      .refine(
        (value) =>
          !value.cardChoice ||
          (Boolean(value.replyToMessageId) &&
            !value.questionAnswer &&
            !value.approvalAnswer &&
            !value.verificationRequestId &&
            value.attachmentIds.length === 0),
      )
      .parse(request.body);
    const clientMessageId = input.clientMessageId ?? randomUUID();
    if (
      input.text.trim().toLowerCase() === '/clear' &&
      (!input.questionAnswer ||
        ('custom' in input.questionAnswer && input.questionAnswer.custom === true)) &&
      !input.approvalAnswer &&
      !input.verificationRequestId
    ) {
      if (input.botId)
        throw Object.assign(new Error('/clear works in Nod’s chat only.'), { statusCode: 400 });
      if (input.attachmentIds.length)
        throw Object.assign(new Error('Send /clear as a text message without attachments.'), {
          statusCode: 400,
        });
      return clearChatContext(input.threadId, clientMessageId);
    }
    const signal = await messageIntakeSignal(arrival, input);
    const verification =
      (input.questionAnswer && !('custom' in input.questionAnswer)) || input.approvalAnswer
        ? undefined
        : await dependencies.verification?.accept(input.text, {
            ...input,
            clientMessageId,
            channel: 'web',
            signal,
          });
    if (verification) return verification;
    if (input.verificationRequestId)
      throw Object.assign(new Error('This verification request is no longer available.'), {
        statusCode: 409,
      });
    if (!publicConfiguration().llmReady)
      throw Object.assign(
        new Error('Configure an agent provider before starting a conversation.'),
        { statusCode: 503 },
      );
    const result = await pool.query(
      'SELECT * FROM artifacts WHERE id=ANY($1::uuid[]) AND owner_id=$2 AND deleting_at IS NULL',
      [input.attachmentIds, ownerId],
    );
    if (result.rowCount !== input.attachmentIds.length)
      throw Object.assign(new Error('An attachment is unavailable.'), { statusCode: 400 });
    const submitted = await (dependencies.submitMessage ?? submitUserMessage)(
      input.text,
      input.attachmentIds.map((id) =>
        artifactView(result.rows.find((artifact) => artifact.id === id)!),
      ),
      {
        channel: 'web',
        displayText: input.displayText,
        mentions: input.mentions,
        replyToMessageId: input.replyToMessageId,
        replyQuote: input.replyQuote,
        seenMessageId: input.seenMessageId,
        botId: input.botId,
        threadId: input.threadId,
        chatClearedAt: input.chatClearedAt,
        clientMessageId,
        questionAnswer: input.questionAnswer,
        cardChoice: input.cardChoice,
        approvalAnswer: input.approvalAnswer,
        stopSignal: arrival,
      },
    );
    return {
      ...submitted,
      ...(input.displayText !== undefined ? { displayText: input.displayText } : {}),
    };
  });
  app.post('/api/thread/stop', (request) => {
    const capture = snapshotAnalytics(dependencies.analytics);
    const scope = z
      .object({ botId: z.uuid().optional(), all: z.literal(true).optional() })
      .strict()
      .parse(request.body ?? {});
    return audioMessages.pause(async () => {
      const { browsers } = await stopThread(capture, scope);
      await Promise.allSettled(browsers.map((id) => dependencies.computer?.clear(id)));
      return { ok: true };
    });
  });
  const clientEvent = (event: ServerEvent) =>
    event.type === 'refresh'
      ? { type: 'refresh' }
      : event.type === 'activity' && event.ownerId === ownerId
        ? { type: 'activity', items: event.items }
        : event.type === 'delta' && event.ownerId === ownerId && event.channel === 'web'
          ? {
              type: 'delta',
              threadId: event.threadId,
              turnId: event.turnId,
              ...(event.botId ? { botId: event.botId } : {}),
              text: event.text,
              streamId: event.streamId,
              done: event.done,
            }
          : event.type === 'trace' && event.ownerId === ownerId
            ? { type: 'trace', turnId: event.turnId }
            : event.type === 'chrome' && event.ownerId === ownerId
              ? { type: 'chrome' }
              : undefined;
  const eventStreams = new Set<ServerResponse>();
  let keepalive: ReturnType<typeof setInterval> | undefined;
  const writable = (stream: ServerResponse) => !stream.destroyed && !stream.writableEnded;
  const broadcast = (event: ServerEvent) => {
    if (!eventStreams.size && !revision) return;
    const payload = clientEvent(event);
    if (!payload) return;
    if (event.type !== 'trace' && event.type !== 'chrome') revision = undefined;
    if (!eventStreams.size) return;
    const frame = `data: ${JSON.stringify(payload)}\n\n`;
    for (const stream of eventStreams) {
      if (writable(stream)) stream.write(frame);
    }
  };
  function stopKeepalive() {
    if (keepalive) {
      clearInterval(keepalive);
      keepalive = undefined;
    }
  }
  app.addHook('onReady', async () => {
    events.on('event', broadcast);
  });
  stopEventFanout = () => {
    events.off('event', broadcast);
    stopKeepalive();
    eventStreams.clear();
  };
  app.get('/api/events', async (_request, reply) => {
    reply.hijack();
    if (!writable(reply.raw)) return;
    const cleanup = () => {
      streams.delete(reply.raw);
      eventStreams.delete(reply.raw);
      if (!eventStreams.size) stopKeepalive();
    };
    reply.raw.on('close', cleanup);
    if (!eventStreams.size) {
      keepalive = setInterval(() => {
        for (const stream of eventStreams) {
          if (writable(stream)) stream.write(': keepalive\n\n');
        }
      }, 15000);
      keepalive.unref();
    }
    streams.add(reply.raw);
    eventStreams.add(reply.raw);
    try {
      reply.raw.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-store, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      reply.raw.flushHeaders();
      if (writable(reply.raw))
        reply.raw.write(
          `data: ${JSON.stringify({ type: 'refresh', eventRevision: currentRevision() })}\n\n`,
        );
    } catch (error) {
      cleanup();
      throw error;
    }
    if (!writable(reply.raw)) cleanup();
  });
  app.post('/api/uploads', async (request) => {
    const file = await request.file();
    if (!file) throw Object.assign(new Error('Choose a file to upload.'), { statusCode: 400 });
    return artifacts.storeUpload(await file.toBuffer(), file.filename, file.mimetype);
  });
  app.post('/api/uploads/renew', async (request) => {
    const { ids } = z
      .object({ ids: z.array(z.uuid()).max(100) })
      .strict()
      .parse(request.body);
    return artifacts.renewUploads(ids);
  });
  app.get<{ Querystring: { before?: string; q?: string; type?: string; sort?: string } }>(
    '/api/artifacts',
    (request) => {
      const sort = z.enum(artifactSorts).optional().parse(request.query.sort) ?? 'newest';
      return artifacts.listArtifacts(
        z
          .string()
          .max(1000)
          .refine((value) => {
            const split = value.lastIndexOf('_');
            return (
              split >= 0 &&
              z.uuid().safeParse(value.slice(split + 1)).success &&
              (sort === 'title' || z.iso.datetime().safeParse(value.slice(0, split)).success)
            );
          })
          .optional()
          .parse(request.query.before),
        z.string().trim().min(1).max(200).optional().parse(request.query.q),
        50,
        z.enum(artifactTypes).optional().parse(request.query.type),
        sort,
      );
    },
  );
  app.get<{ Params: { id: string } }>('/api/artifacts/:id/versions', async (request, reply) => {
    const versions = await artifacts.readArtifactVersions(request.params.id);
    if (!versions.length) return reply.code(404).send({ error: 'Artifact not found.' });
    return { versions };
  });
  app.put<{ Params: { id: string } }>('/api/artifacts/:id', async (request) => {
    const file = await request.file();
    if (!file) throw Object.assign(new Error('Choose a file to save.'), { statusCode: 400 });
    const saved = await artifacts.saveArtifactVersion(request.params.id, await file.toBuffer());
    refresh();
    return saved;
  });
  app.delete<{ Params: { id: string } }>('/api/artifacts/:id', async (request, reply) => {
    if (!(await artifacts.deleteArtifact(request.params.id)))
      return reply.code(404).send({ error: 'Artifact not found.' });
    refresh();
    return { ok: true };
  });
  app.get<{ Params: { id: string } }>('/api/artifacts/:id/metadata', async (request, reply) => {
    const { rows } = await pool.query(
      'SELECT * FROM artifacts WHERE id=$1 AND owner_id=$2 AND deleting_at IS NULL',
      [z.uuid().parse(request.params.id), ownerId],
    );
    if (!rows[0]) return reply.code(404).send({ error: 'File not found.' });
    return artifactView(rows[0]);
  });
  app.get<{ Params: { id: string } }>('/api/artifacts/:id', async (request, reply) => {
    const result = await pool.query(
      'SELECT * FROM artifacts WHERE id=$1 AND owner_id=$2 AND deleting_at IS NULL',
      [z.uuid().parse(request.params.id), ownerId],
    );
    const file = result.rows[0];
    if (!file) return reply.code(404).send({ error: 'File not found.' });
    const inline =
      /^(image\/(png|jpeg|webp|gif|avif|bmp|svg\+xml)|audio\/(mpeg|wav|x-wav|webm|ogg|mp4|aac|flac)|video\/(mp4|webm|ogg)|application\/pdf)$/.test(
        file.mime_type,
      );
    reply
      .header('Content-Type', file.mime_type)
      .header('Cache-Control', 'private, no-store')
      .header('X-Content-Type-Options', 'nosniff')
      .header('Accept-Ranges', 'bytes')
      .header(
        'Content-Disposition',
        `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(file.name)}`,
      )
      .header('Content-Security-Policy', "default-src 'none'; sandbox");
    const range = request.headers.range;
    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      const start = match?.[1] ? Number(match[1]) : Math.max(0, file.size - Number(match?.[2]));
      const end =
        match?.[1] && match[2] ? Math.min(Number(match[2]), file.size - 1) : file.size - 1;
      if (
        !match ||
        (!match[1] && !match[2]) ||
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        start < 0 ||
        start > end ||
        start >= file.size
      )
        return reply.code(416).header('Content-Range', `bytes */${file.size}`).send();
      return reply
        .code(206)
        .header('Content-Range', `bytes ${start}-${end}/${file.size}`)
        .header('Content-Length', end - start + 1)
        .send((await artifacts.readArtifact(file.id)).subarray(start, end + 1));
    }
    reply.header('Content-Length', file.size);
    return reply.send(await artifacts.readArtifact(file.id));
  });
  async function readCurrentBrowser() {
    const thread = await activeThread(pool);
    const latest = await pool.query(
      `SELECT u.session_id AS "browserId",left(COALESCE(m.text,u.prompt),100) AS title,u.status,COALESCE(e.created_at,u.created_at) AS "lastActivityAt"
       FROM turns u LEFT JOIN messages m ON m.id=u.message_id
       LEFT JOIN LATERAL (SELECT created_at FROM turn_events WHERE turn_id=u.id AND type IN ('tool_start','tool_complete') AND (summary='browser' OR summary='browser run' OR summary LIKE 'browser %') ORDER BY created_at DESC LIMIT 1) e ON true
       WHERE u.owner_id=$1 AND u.thread_id=$2 AND e.created_at IS NOT NULL
       ORDER BY e.created_at IS NULL,COALESCE(e.created_at,u.created_at) DESC LIMIT 1`,
      [ownerId, thread.id],
    );
    const row = latest.rows[0];
    if (!row) return undefined;
    return {
      browserId: row.browserId as string,
      title: row.title,
      status: row.status,
      lastActivityAt: row.lastActivityAt,
    };
  }
  app.get('/api/browser', async () => ({ currentBrowser: (await readCurrentBrowser()) ?? null }));
  async function credentialEntryOpen(threadId: string, sessionId: string) {
    const latest = await pool.query(
      "SELECT status,waiting_reason FROM turns WHERE owner_id=$1 AND thread_id=$2 AND session_id=$3 AND status<>'queued' ORDER BY created_at DESC,id DESC LIMIT 1",
      [ownerId, threadId, sessionId],
    );
    return latest.rows[0]?.status === 'waiting' && latest.rows[0].waiting_reason === 'credentials';
  }
  async function handoffBrowser(turnId: string) {
    const latest = await pool.query(
      `SELECT u.handoff_browser_id FROM turns u
       JOIN threads th ON th.id=u.thread_id AND th.owner_id=u.owner_id
       WHERE u.owner_id=$1 AND u.id=$2 AND th.archived_at IS NULL AND ${activeHandoffSql}`,
      [ownerId, turnId],
    );
    return latest.rows[0]?.handoff_browser_id as string | undefined;
  }
  const handoffClosed = 'The browser opens here when Nod hands it to you.';
  const savableLogins = new Map<string, { origin: string; username: string; password: string }>();
  async function typedHandoffLogin(turnId: string) {
    const typedLogin = dependencies.computer?.typedLogin;
    if (!typedLogin) return undefined;
    const { rows } = await pool.query<{ browser: string; since: Date }>(
      `SELECT u.handoff_browser_id AS browser,u.finished_at AS since FROM turns u
       JOIN threads th ON th.id=u.thread_id AND th.owner_id=u.owner_id
       WHERE u.owner_id=$1 AND u.id=$2 AND th.archived_at IS NULL
       AND u.handoff_browser_id IS NOT NULL AND u.finished_at IS NOT NULL`,
      [ownerId, turnId],
    );
    return rows[0] ? typedLogin(rows[0].browser, rows[0].since.getTime()) : undefined;
  }
  async function readBrowserScreen(reply: FastifyReply) {
    const thread = await activeThread(pool);
    const browserId = (await readCurrentBrowser())?.browserId ?? thread.id;
    const blocked = () => credentialEntryOpen(thread.id, browserId);
    const paused = 'Browser observations are paused during credential entry.';
    if (await blocked()) return reply.code(423).send({ error: paused });
    let screen: Buffer | null | undefined;
    try {
      screen = await dependencies.computer?.screenshot(browserId);
    } catch (error) {
      const message =
        error instanceof BrowserActionError ? browserErrorMessage(error.code) : undefined;
      if (message && error instanceof BrowserActionError)
        return reply.code(409).send({ code: error.code, error: message });
      throw error;
    }
    const current = await activeThread(pool);
    if (current.id !== thread.id)
      return reply.code(409).send({ error: 'The browser session changed. Request a new view.' });
    if (await blocked()) return reply.code(423).send({ error: paused });
    if (!screen) return reply.code(404).send({ error: 'There is no browser screen yet.' });
    const screenStatus = dependencies.computer?.screenStatus(browserId);
    reply.header('X-Screen-State', screenStatus?.state ?? 'live');
    if (screenStatus?.capturedAt) reply.header('X-Screen-Captured-At', screenStatus.capturedAt);
    return reply.type('image/png').send(screen);
  }
  app.get('/api/browser/screen', (_request, reply) => readBrowserScreen(reply));
  app.get('/api/browser-handoff/stream', async (request, reply) => {
    const view = dependencies.computer?.view;
    if (!view) return reply.code(404).send({ error: 'The browser is unavailable.' });
    const { turnId, view: viewId } = z
      .object({ turnId: z.uuid(), view: z.string().min(1).max(120).optional() })
      .parse(request.query);
    const browserId = await handoffBrowser(turnId);
    if (!browserId) return reply.code(423).send({ error: handoffClosed });
    const controller = new AbortController();
    reply.raw.on('close', () => controller.abort());
    const open = () => view(browserId, controller.signal)[Symbol.asyncIterator]();
    let frames = open();
    let closed = false;
    let timedOut = false;
    const check = setInterval(
      () =>
        void handoffBrowser(turnId).then(
          (open) => {
            if (open === browserId) return;
            closed = true;
            controller.abort();
          },
          () => controller.abort(),
        ),
      1000,
    );
    async function firstFrame() {
      const opening = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, 10_000);
      let abortOpening = () => {};
      try {
        return await Promise.race([
          new Promise<IteratorResult<BrowserViewFrame>>((resolve) => {
            abortOpening = () => resolve({ done: true, value: undefined });
            controller.signal.addEventListener('abort', abortOpening, { once: true });
            if (controller.signal.aborted) abortOpening();
          }),
          frames.next().catch(() => ({ done: true as const, value: undefined })),
        ]);
      } finally {
        clearTimeout(opening);
        controller.signal.removeEventListener('abort', abortOpening);
      }
    }
    try {
      let next = await firstFrame();
      if (closed) return reply.code(423).send({ error: handoffClosed });
      if (next.done)
        return reply.code(409).send({
          error: timedOut
            ? 'The browser view did not start. Try opening it again.'
            : "Nod's browser is not showing a page.",
        });
      if ((await handoffBrowser(turnId)) !== browserId)
        return reply.code(423).send({ error: handoffClosed });
      if (controller.signal.aborted) return;
      reply.hijack();
      streams.add(reply.raw);
      reply.raw.on('close', () => streams.delete(reply.raw));
      reply.raw.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Cache-Control': 'no-store, no-transform',
        'X-Content-Type-Options': 'nosniff',
        'X-Accel-Buffering': 'no',
      });
      reply.raw.flushHeaders();
      while (!next.done && !controller.signal.aborted) {
        const length = Buffer.alloc(4);
        length.writeUInt32BE(next.value.image.length);
        let acknowledge: Promise<void> | undefined;
        if (viewId) {
          acknowledge = new Promise<void>((resolve) => {
            const finish = () => {
              if (browserFrameAcks.get(viewId)?.acknowledge === finish)
                browserFrameAcks.delete(viewId);
              controller.signal.removeEventListener('abort', finish);
              resolve();
            };
            browserFrameAcks.set(viewId, {
              turnId,
              browserId,
              origin: next.value.origin,
              acknowledge: finish,
            });
            controller.signal.addEventListener('abort', finish, { once: true });
            if (controller.signal.aborted) finish();
          });
        }
        reply.raw.write(length);
        if (!reply.raw.write(next.value.image) && !controller.signal.aborted)
          await new Promise<void>((resolve) => {
            const done = () => {
              reply.raw.off('drain', done);
              reply.raw.off('close', done);
              controller.signal.removeEventListener('abort', done);
              resolve();
            };
            reply.raw.once('drain', done);
            reply.raw.once('close', done);
            controller.signal.addEventListener('abort', done, { once: true });
            if (controller.signal.aborted) done();
          });
        if (acknowledge) {
          const nudge = setInterval(() => {
            if (!controller.signal.aborted && reply.raw.writableLength === 0)
              reply.raw.write(Buffer.alloc(4));
          }, 200);
          await acknowledge.finally(() => clearInterval(nudge));
        }
        if (controller.signal.aborted) break;
        next = await frames.next();
        if (next.done && !controller.signal.aborted) {
          frames = open();
          next = await firstFrame();
        }
      }
    } catch (error) {
      if (!reply.raw.headersSent) throw error;
    } finally {
      clearInterval(check);
      controller.abort();
      void frames.return?.().catch(() => {});
      if (reply.raw.headersSent) reply.raw.end();
    }
  });
  app.post('/api/browser-handoff/frame-ack', async (request, reply) => {
    const { turnId, view } = z
      .object({ turnId: z.uuid(), view: z.string().min(1).max(120) })
      .strict()
      .parse(request.body);
    const pending = browserFrameAcks.get(view);
    if (!pending || pending.turnId !== turnId)
      return reply.code(409).send({ error: 'The browser frame is no longer waiting.' });
    if ((await handoffBrowser(turnId)) !== pending.browserId)
      return reply.code(423).send({ error: handoffClosed });
    pending.acknowledge();
    return { ok: true, ...(pending.origin ? { origin: pending.origin } : {}) };
  });
  app.post('/api/browser-handoff', async (request, reply) => {
    const body = z
      .object({ turnId: z.uuid(), inputs: browserHandoffInputs })
      .strict()
      .safeParse(request.body);
    if (!body.success)
      return reply.code(400).send({ error: 'Send pointer, wheel, key, text or copy input.' });
    const control = dependencies.computer?.control;
    if (!control) return reply.code(404).send({ error: 'The browser is unavailable.' });
    const browserId = await handoffBrowser(body.data.turnId);
    if (!browserId) return reply.code(423).send({ error: handoffClosed });
    try {
      let copiedText: string | undefined;
      for (const input of body.data.inputs) {
        if ((await handoffBrowser(body.data.turnId)) !== browserId)
          return reply.code(423).send({ error: handoffClosed });
        const result = await control(browserId, input);
        if (input.type === 'copy') copiedText = typeof result === 'string' ? result : undefined;
      }
      if ((await handoffBrowser(body.data.turnId)) !== browserId)
        return reply.code(423).send({ error: handoffClosed });
      return { ok: true, ...(copiedText === undefined ? {} : { copiedText }) };
    } catch (error) {
      const code = error instanceof BrowserActionError ? error.code : undefined;
      return reply.code(409).send({
        error:
          browserErrorMessage(code) ??
          'The browser did not finish that input. Check the page before trying again.',
      });
    }
  });
  app.post('/api/browser-handoff/done', async (request, reply) => {
    const body = z.object({ turnId: z.uuid() }).strict().safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: 'Choose a browser handoff.' });
    const typed = dependencies.saveLogin
      ? await typedHandoffLogin(body.data.turnId).catch(() => undefined)
      : undefined;
    const login =
      typed &&
      (new URL(typed.origin).protocol === 'https:' || loopbackHost(new URL(typed.origin).hostname))
        ? typed
        : undefined;
    if (!(await resumeAfterHandoff(body.data.turnId)))
      return reply.code(423).send({ error: handoffClosed });
    if (!login) return { ok: true };
    savableLogins.set(body.data.turnId, login);
    setTimeout(() => savableLogins.delete(body.data.turnId), 10 * 60_000).unref();
    return { ok: true, savableLogin: { host: new URL(login.origin).host } };
  });
  app.post('/api/browser-handoff/save-login', async (request, reply) => {
    const body = z.object({ turnId: z.uuid() }).strict().safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: 'Choose a browser handoff.' });
    if (!dependencies.saveLogin) return reply.code(404).send({ error: 'Vault is unavailable.' });
    const login = savableLogins.get(body.data.turnId);
    if (!login)
      return reply.code(409).send({
        error:
          'This login is no longer available to save. Sign in again and save it right after you return.',
      });
    try {
      await dependencies.saveLogin({
        origin: login.origin,
        label: new URL(login.origin).hostname.slice(0, 100),
        username: login.username,
        password: login.password,
      });
    } catch (error) {
      if (error instanceof VaultError)
        return reply.code(error.statusCode).send({ error: error.message });
      throw error;
    }
    savableLogins.delete(body.data.turnId);
    return { ok: true };
  });
  app.post('/api/browser-handoff/navigate', async (request, reply) => {
    const body = z
      .object({ turnId: z.uuid(), action: z.enum(['back', 'reload']) })
      .strict()
      .safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: 'Choose back or reload.' });
    const act = dependencies.computer?.act;
    if (!act) return reply.code(404).send({ error: 'The browser is unavailable.' });
    const browserId = await handoffBrowser(body.data.turnId);
    if (!browserId) return reply.code(423).send({ error: handoffClosed });
    try {
      await act(browserId, { action: body.data.action });
    } catch (error) {
      const code = error instanceof BrowserActionError ? error.code : undefined;
      return reply
        .code(409)
        .send({ error: browserErrorMessage(code) ?? 'The page did not finish loading.' });
    }
    return { ok: true };
  });
  return app;
}
