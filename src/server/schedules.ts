import { afterCommit, transaction as inTransaction } from './transaction.ts';
import { ownerText } from './texts.ts';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { cancellationTransaction } from './db.ts';
import type { FastifyInstance } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import type { Job, PgBoss } from 'pg-boss';
import { z } from 'zod';
import type {
  PhoneOffer,
  Schedule,
  ScheduleObservation,
  ScheduleRun,
  ScheduleRunDelivery,
  TurnStatus,
} from '../shared/contracts.ts';
import { channelBlockReasons } from './channels.ts';
import { abortTurns, cancelTurns, lockThread, type enqueueTurn } from './thread.ts';
import { modelSelectionInput } from './models.ts';
import {
  canReuseWorkCost,
  repriceUsd,
  type ModelChoice,
  type ModelSelection,
  type WorkUsage,
} from '../shared/models.ts';
import { scheduleLateAfterMs } from '../shared/presentation.ts';
import { shorten } from '../shared/text.ts';
import { activeThreadSql } from './history.ts';
import { waitingTurnSql } from './turn-chain.ts';
import type { WorkConsumers } from './work-admission.ts';
import { snapshotAnalytics, type CaptureAnalytics } from './analytics.ts';
import { logFailure } from './failure-log.ts';
import { ianaTimeZone } from './preferences.ts';
import { lockKey } from './locks.ts';
import { awakeMs } from './awake.ts';
import { firstBrief, morningBriefCron, type ScheduleDefaultKey } from '../shared/morning-brief.ts';
import {
  hasOwnerInstructions,
  mergeOwnerInstructions,
  ownerEdit,
  validateInstructionChange,
  type OwnerInstructions,
  type InstructionChange,
} from './owner-instructions.ts';

const queue = 'scheduled-task';
const skippedCountLimit = 100;
const recordSkip = `skipped=(CASE WHEN jsonb_array_length(skipped)>=${skippedCountLimit} THEN skipped-0 ELSE skipped END)
  ||jsonb_build_array(jsonb_build_object('at',$3::text,'reason',$4::text))`;
const settleAfterWakeMs = 90_000;
export const scheduleStartSpreadMs = 90_000;
const runTurn = `JOIN LATERAL (
  SELECT u.* FROM turns u WHERE u.owner_id=r.owner_id AND (u.id=r.turn_id OR u.session_id=r.turn_id)
    AND (u.id=r.turn_id OR NOT (u.status='succeeded' AND u.started_at IS NULL
      AND u.message_id IS NOT NULL AND u.source IN ('user','task')))
  ORDER BY CASE WHEN u.status='running' THEN 0 WHEN u.status='queued' THEN 1
    WHEN ${waitingTurnSql('u')} THEN 2 ELSE 3 END,u.created_at DESC,u.id DESC LIMIT 1
) u ON true`;
const runColumns = `r.id,r.schedule_id AS "scheduleId",r.title,r.turn_id AS "turnId",
  r.scheduled_for AS "scheduledFor",r.time_zone AS "timeZone",r.created_at AS "createdAt",
  u.status,u.error,r.model_failed AS "modelFailed",r.observation,r.observed_at AS "observedAt",
  m.id AS "messageId",m.text AS "messageText",files.id AS "attachmentMessageId",
  (u.status='succeeded' AND u.error IS NULL AND r.observation IS NULL AND NOT EXISTS (
    SELECT 1 FROM turns st JOIN messages sm ON sm.turn_id=st.id AND sm.owner_id=st.owner_id
    WHERE st.owner_id=r.owner_id AND (st.id=r.turn_id OR st.session_id=r.turn_id) AND sm.role='assistant'
  )) AS quiet,
  to_char(r.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "cursorAt"`;
const runJoins = `${runTurn}
  LEFT JOIN LATERAL (
    SELECT m.id,left(m.text,4000) AS text
    FROM turns st JOIN messages m ON m.turn_id=st.id AND m.owner_id=st.owner_id
    WHERE st.owner_id=r.owner_id AND (st.id=r.turn_id OR st.session_id=r.turn_id)
      AND m.role='assistant' AND m.hidden_at IS NULL AND ${activeThreadSql('m')}
    ORDER BY (m.text<>'') DESC,st.created_at DESC,m.created_at DESC,m.id DESC LIMIT 1
  ) m ON true
  LEFT JOIN LATERAL (
    SELECT m.id
    FROM turns st JOIN messages m ON m.turn_id=st.id AND m.owner_id=st.owner_id
    WHERE st.owner_id=r.owner_id AND (st.id=r.turn_id OR st.session_id=r.turn_id)
      AND m.role='assistant' AND m.hidden_at IS NULL AND ${activeThreadSql('m')}
      AND jsonb_array_length(m.attachments)>0
    ORDER BY st.created_at DESC,m.created_at DESC,m.id DESC LIMIT 1
  ) files ON true`;
const timingSchema = z.object({
  kind: z.enum(['once', 'recurring']).default('recurring'),
  cron: z.string().trim().min(1).nullable().optional(),
  runAt: z.iso.datetime({ offset: true }).nullable().optional(),
  timeZone: z.string().trim().min(1),
});
const observationFields = {
  sourceUrl: z.url({ protocol: /^https?$/ }),
  summary: z.string().trim().min(1),
};
const verifiedObservationSchema = z
  .object({
    status: z.literal('verified'),
    ...observationFields,
    value: z.string().trim().min(1),
  })
  .strict();
const observationSchema = z.discriminatedUnion('status', [
  verifiedObservationSchema,
  z.object({ status: z.literal('unavailable'), ...observationFields, value: z.null() }).strict(),
]);
const watchSchema = z.array(z.uuid()).min(1).max(10);
const createSchema = timingSchema
  .extend({
    title: z.string().trim().min(1),
    prompt: z.string().trim().min(1),
    botId: z.uuid().optional(),
    baselineObservation: verifiedObservationSchema.optional(),
    watch: watchSchema.optional(),
    model: modelSelectionInput.optional(),
  })
  .strict();
const updateSchema = createSchema
  .omit({ kind: true, watch: true, model: true, botId: true })
  .partial()
  .extend({
    kind: z.enum(['once', 'recurring']).optional(),
    enabled: z.boolean().optional(),
    watch: watchSchema.nullable().optional(),
  })
  .strict();
const cursorSchema = z.object({ createdAt: z.iso.datetime(), id: z.uuid() }).strict();
const historySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(20),
    cursor: z.string().min(1).max(500).optional(),
    scheduleId: z.uuid().optional(),
  })
  .strict();
const columns =
  'id,title,prompt,kind,cron,run_at AS "runAt",time_zone AS "timeZone",enabled,revision,next_run_at AS "nextRun",job_id AS "jobId",authority,baseline_observation AS "baselineObservation",watch,watch_marker AS "watchMarker",model,default_key AS "defaultKey",bot_id AS "botId"';

export interface ScheduleDependencies {
  analytics?: CaptureAnalytics;
  consumers?: WorkConsumers;
  pool: Pool;
  ownerId: string;
  scheduler: Pick<
    PgBoss,
    'createQueue' | 'work' | 'send' | 'cancel' | 'getJobById' | 'previewSchedule'
  >;
  stopConsumer?: (id: string) => Promise<void>;
  enqueueTurn: typeof enqueueTurn;
  ownerChannel?(client: PoolClient): Promise<string>;
  channelPaired?(): boolean;
  refresh(): void;
  clearBrowser?(id: string): Promise<void>;
  retireScheduleConfirmations?(client: PoolClient, id: string, waitForSend: boolean): Promise<void>;
  now?: () => Date;
  firstBrief?: {
    connected(): Promise<boolean>;
    modelReady(): boolean;
    timeZone(): Promise<string | null>;
  };
  awakeMs?: () => number;
  sessionCosts?(
    sessionIds: string[],
    client?: Pick<Pool, 'query'>,
  ): Promise<Record<string, number | null>>;
  watchable?(connectionIds: string[], client?: PoolClient): Promise<boolean>;
  watchState?(connectionIds: string[]): Promise<string | null>;
  modelPaused?(model: ModelSelection | null): boolean;
  recentTurnUsage?(
    turnId?: string,
    projectAtApiRates?: boolean,
    client?: Pick<Pool, 'query'>,
  ): Promise<Array<WorkUsage & { recordedUsd: number; work?: boolean }>>;
  validateModel?(choice: ModelSelection): ModelSelection;
  sessionUsage?(
    sessionIds: string[],
    client?: Pick<Pool, 'query'>,
  ): Promise<Record<string, WorkUsage & { unpriced: boolean }>>;
  workPricing?(own: ModelSelection | null): WorkPrice | undefined;
  phoneOffer?: {
    offer(): Promise<PhoneOffer | undefined>;
    saved(client: PoolClient, turnId: string): Promise<void>;
  };
}

type WorkPrice = {
  modelId: string;
  pricing: ModelChoice['pricing'];
  audio?: boolean;
  plan?: boolean;
};

interface ScheduleRow {
  id: string;
  botId: string | null;
  title: string;
  prompt: string;
  kind: 'once' | 'recurring';
  cron: string | null;
  runAt: Date | null;
  timeZone: string;
  enabled: boolean;
  revision: number;
  nextRun: Date | null;
  jobId: string | null;
  authority: OwnerInstructions | null;
  baselineObservation: ScheduleObservation | null;
  watch: string[] | null;
  watchMarker: string | null;
  model: ModelSelection | null;
  defaultKey: ScheduleDefaultKey | null;
}

interface ScheduleJob {
  scheduleId: string;
  revision: number;
  scheduledFor: string;
}

interface ScheduleProvenance {
  turnId?: string;
  sourceMessageId: string | null;
  expectedRevision?: number;
  instructionChange?: InstructionChange;
}

interface RunRow {
  id: string;
  scheduleId: string;
  title: string;
  turnId: string;
  scheduledFor: Date;
  timeZone: string;
  createdAt: Date;
  status: TurnStatus;
  error: string | null;
  modelFailed: boolean;
  messageId: string | null;
  messageText: string | null;
  attachmentMessageId: string | null;
  quiet: boolean;
  cursorAt: string;
  observation: ScheduleObservation | null;
  observedAt: Date | null;
}

function needsInstruction(authority: OwnerInstructions | null) {
  return authority?.requiresReplacement || !hasOwnerInstructions(authority);
}

function requireInstruction(authority: OwnerInstructions | null) {
  if (needsInstruction(authority))
    throw Object.assign(ownerText()('server.schedules.editBeforeStart'), { notRun: true });
}

function invalid(message: string) {
  return Object.assign(new Error(message), { statusCode: 400 });
}

function preview(text: string) {
  return shorten(text.replace(/\s+/g, ' ').trim(), 160);
}

function cadenceOf(kind: string, cron: string | null | undefined) {
  const [minute, hour, day, month, weekday] = cron?.trim().split(/\s+/) ?? [];
  const numeric = (value: string | undefined) => value !== undefined && /^\d+$/.test(value);
  let cadence: 'once' | 'hourly' | 'daily' | 'weekly' | 'monthly' | 'custom' = 'custom';
  if (kind === 'once') cadence = 'once';
  else if (numeric(minute) && month === '*') {
    if (hour === '*' && day === '*' && weekday === '*') cadence = 'hourly';
    else if (numeric(hour)) {
      if (day === '*' && weekday === '*') cadence = 'daily';
      else if (day === '*' && numeric(weekday)) cadence = 'weekly';
      else if (numeric(day) && weekday === '*') cadence = 'monthly';
    }
  }
  return cadence;
}

function scheduleAnalytics(row: ScheduleRow) {
  return {
    schedule_kind: row.kind,
    cadence: cadenceOf(row.kind, row.cron),
    ...(row.defaultKey ? { default_key: row.defaultKey } : {}),
  };
}

interface DeliveryRow {
  id: string;
  channel: string;
  hasMessage: boolean;
  state: string | null;
  reason: string | null;
}

function deliveryValue(row: DeliveryRow | undefined): ScheduleRunDelivery | null {
  if (!row) return null;
  const provider = row.channel.split(':')[0];
  const result: ScheduleRunDelivery['result'] = !row.hasMessage
    ? 'nothing_sent'
    : row.state === 'blocked'
      ? 'blocked'
      : row.state === 'uncertain'
        ? 'not_confirmed'
        : row.state === 'pending' || row.state === 'preparing' || row.state === 'sending'
          ? 'waiting'
          : row.state === 'sent'
            ? 'sent'
            : 'not_routed';
  return {
    target: provider === 'telegram' || provider === 'whatsapp' ? provider : 'web',
    result,
    reason:
      result === 'blocked'
        ? (channelBlockReasons.find((reason) => reason === row.reason) ?? null)
        : null,
  };
}

function runValue(row: RunRow, delivery?: DeliveryRow): ScheduleRun {
  return {
    id: row.id,
    scheduleId: row.scheduleId,
    title: row.title,
    turnId: row.turnId,
    scheduledFor: row.scheduledFor.toISOString(),
    timeZone: row.timeZone,
    createdAt: row.createdAt.toISOString(),
    status: row.status,
    error: row.error,
    ...(row.modelFailed ? { modelFailed: true } : {}),
    observation: row.observation
      ? { ...row.observation, checkedAt: row.observedAt!.toISOString() }
      : null,
    messageId: row.messageId,
    messagePreview: row.messageText && preview(row.messageText),
    messageText: row.messageText,
    attachmentMessageId: row.attachmentMessageId,
    quiet: row.quiet,
    delivery: row.status === 'queued' || row.status === 'running' ? null : deliveryValue(delivery),
  };
}

export function createSchedules(dependencies: ScheduleDependencies) {
  const { pool, ownerId, scheduler, enqueueTurn, refresh } = dependencies;
  const now = dependencies.now ?? (() => new Date());
  const awake = dependencies.awakeMs ?? awakeMs;
  let workerStarted = false;
  const runsPerMonthCache = new Map<string, number | null>();

  const transaction = <T>(operation: (client: PoolClient) => Promise<T>, shared?: PoolClient) =>
    shared ? operation(shared) : inTransaction(operation, pool);

  const retirementTransaction = <T>(
    operation: (client: PoolClient) => Promise<T>,
    shared?: PoolClient,
  ) => (shared ? operation(shared) : cancellationTransaction(operation, pool));

  function validateTiming(
    input: z.infer<typeof timingSchema> & { watch?: string[] | null },
    enabled: boolean,
    zoneChanged = true,
  ) {
    if (zoneChanged && !ianaTimeZone(input.timeZone))
      throw invalid(ownerText()('server.validation.chooseValidTimeZone'));
    if (input.kind === 'once') {
      if (input.watch) throw invalid(ownerText()('server.schedules.watchRecurringOnly'));
      if (!input.runAt || input.cron) throw invalid(ownerText()('server.schedules.onceNeedsExact'));
      if (enabled && new Date(input.runAt).getTime() <= now().getTime())
        throw invalid(ownerText()('server.schedules.chooseFuture'));
    } else {
      if (!input.cron || input.runAt || input.cron.split(/\s+/).length !== 5)
        throw invalid(ownerText()('server.schedules.cronFiveFields'));
      try {
        scheduler.previewSchedule(input.cron, { tz: input.timeZone, count: 1 });
      } catch {
        throw invalid(ownerText()('server.schedules.checkScheduleZone'));
      }
    }
  }

  function nextOccurrence(schedule: ScheduleRow, after = now()) {
    if (!schedule.enabled) return null;
    if (schedule.kind === 'once') return schedule.runAt;
    return scheduler.previewSchedule(schedule.cron!, {
      tz: schedule.timeZone,
      count: 1,
      from: after,
    })[0]!;
  }

  async function scheduleDefault(turnId: string, client: Pool | PoolClient = pool) {
    const row = (
      await client.query<{ key: ScheduleDefaultKey | null }>(
        `WITH RECURSIVE chain AS (
           SELECT id,parent_turn_id,ARRAY[id] AS path FROM turns WHERE id=$1 AND owner_id=$2
           UNION ALL
           SELECT u.id,u.parent_turn_id,c.path||u.id FROM chain c
           JOIN turns u ON u.id=c.parent_turn_id AND u.owner_id=$2 WHERE NOT u.id=ANY(c.path)
         ) SELECT s.default_key AS key FROM chain c
         JOIN schedule_runs r ON r.turn_id=c.id AND r.owner_id=$2
         JOIN schedules s ON s.id=r.schedule_id AND s.owner_id=r.owner_id LIMIT 1`,
        [turnId, ownerId],
      )
    ).rows[0];
    return row?.key ?? undefined;
  }

  async function scheduleCache(turnId: string): Promise<'short' | 'long' | undefined> {
    const row = (
      await pool.query<{ cron: string; timeZone: string; scheduledFor: Date }>(
        `SELECT s.cron,s.time_zone AS "timeZone",r.scheduled_for AS "scheduledFor"
         FROM schedule_runs r JOIN schedules s ON s.id=r.schedule_id AND s.owner_id=r.owner_id
         WHERE r.turn_id=$1 AND r.owner_id=$2 AND r.schedule_revision=s.revision
           AND s.enabled AND s.kind='recurring' AND s.cron IS NOT NULL`,
        [turnId, ownerId],
      )
    ).rows[0];
    if (!row) return;
    const next = scheduler.previewSchedule(row.cron, {
      tz: row.timeZone,
      count: 1,
      from: row.scheduledFor,
    })[0];
    const gap = next ? next.getTime() - row.scheduledFor.getTime() : Number.NaN;
    if (!Number.isFinite(gap) || gap <= 0 || gap > 55 * 60_000) return;
    return gap > 5 * 60_000 ? 'long' : 'short';
  }

  function missedFires(schedule: ScheduleRow, due: Date, started: Date) {
    const fires: Date[] = [];
    if (schedule.kind === 'recurring' && started.getTime() - due.getTime() > scheduleLateAfterMs)
      for (
        let next = nextOccurrence(schedule, due)!;
        next <= started && fires.length < skippedCountLimit;
        next = nextOccurrence(schedule, next)!
      )
        fires.push(next);
    return fires;
  }

  function lateNote(schedule: ScheduleRow, due: Date, started: Date, skipped: number) {
    if (started.getTime() - due.getTime() <= scheduleLateAfterMs) return '';
    const format = new Intl.DateTimeFormat('en-GB', {
      timeZone: schedule.timeZone,
      weekday: 'short',
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
      timeZoneName: 'short',
    });
    const gap = skipped
      ? ` ${skipped >= skippedCountLimit ? `${skippedCountLimit} or more` : skipped} later ${skipped === 1 ? 'run was' : 'runs were'} skipped.`
      : '';
    return `\nThis run was due at ${format.format(due)} and started at ${format.format(started)}.${gap}`;
  }

  function spreadStart(schedule: ScheduleRow, due: Date) {
    if (schedule.kind !== 'recurring') return due;
    const offset =
      createHash('sha256').update(schedule.id).digest().readUInt32BE(0) % scheduleStartSpreadMs;
    return new Date(due.getTime() + offset);
  }

  async function enqueue(
    client: PoolClient,
    schedule: ScheduleRow,
    due: Date | null,
    startAfter?: Date,
  ) {
    let jobId: string | null = null;
    if (due) {
      jobId = await scheduler.send(
        queue,
        {
          scheduleId: schedule.id,
          revision: schedule.revision,
          scheduledFor: due.toISOString(),
        },
        {
          startAfter: startAfter ?? spreadStart(schedule, due),
          retryLimit: 5,
          retryDelay: 15,
          retryBackoff: true,
          expireInSeconds: 60,
          db: { executeSql: (sql, values) => client.query(sql, values) },
        },
      );
      if (!jobId) throw new Error('The schedule could not be queued.');
    }
    await client.query(
      'UPDATE schedules SET job_id=$3,next_run_at=$4 WHERE id=$1 AND owner_id=$2',
      [schedule.id, ownerId, jobId, due],
    );
    return { ...schedule, jobId, nextRun: due };
  }

  async function cancelPending(client: PoolClient, schedule: ScheduleRow) {
    if (schedule.jobId)
      await scheduler.cancel(queue, schedule.jobId, {
        db: { executeSql: (sql, values) => client.query(sql, values) },
      });
  }

  async function activeRun(client: Pick<Pool, 'query'>, scheduleId: string) {
    const { rows } = await client.query<NonNullable<Schedule['activeRun']>>(
      `SELECT r.id AS "runId",u.id AS "turnId",u.status,
          (SELECT m.id FROM messages m WHERE u.status='waiting'
            AND m.owner_id=u.owner_id AND m.thread_id=u.thread_id AND m.turn_id=u.id
            AND m.role='assistant' AND m.text<>'' AND m.hidden_at IS NULL AND ${activeThreadSql('m')}
            ORDER BY m.created_at DESC,m.id DESC LIMIT 1) AS "questionMessageId"
          FROM schedule_runs r
         JOIN turns u ON u.owner_id=r.owner_id AND u.session_id=r.turn_id
         WHERE r.owner_id=$1 AND r.schedule_id=$2 AND (u.status IN ('queued','running')
           OR (${waitingTurnSql('u')}))
         ORDER BY (u.status='running') DESC,(u.status='queued') DESC,u.created_at DESC,u.id DESC LIMIT 1`,
      [ownerId, scheduleId],
    );
    return rows[0] ?? null;
  }

  async function startRun(
    client: PoolClient,
    row: ScheduleRow,
    jobId: string,
    scheduledFor: Date,
    note = '',
    missed: Date[] = [],
  ) {
    const channel = row.botId ? 'web' : ((await dependencies.ownerChannel?.(client)) ?? 'web');
    const paired =
      channel === 'web' && !row.botId ? (dependencies.channelPaired?.() ?? false) : false;
    const noticed = channel === 'web' && !paired;
    const turnId = await enqueueTurn(
      `Scheduled task: ${row.title}\n${row.prompt}\nDo this run now; the schedule already decided its timing. Deliver what this schedule asks for in this run with send_message (or ask_user when blocked on a necessary question), even when an earlier message covered the same ground. The owner sees only what you send with it, never your final text. When it asks for nothing to be sent, message the owner only about a useful result, a problem or a necessary question, and otherwise reply with NO_REPLY.${note}`,
      {
        sourceId: `schedule:${row.id}:${jobId}`,
        source: 'schedule',
        channel,
        background: true,
        botId: row.botId,
        client,
      },
    );
    const paused =
      (
        await client.query<{ skipped: { at: string; reason: 'paused' | 'instruction' }[] }>(
          `UPDATE schedules s SET skipped='[]'::jsonb FROM (SELECT skipped FROM schedules WHERE id=$1 AND owner_id=$2) old
           WHERE s.id=$1 AND s.owner_id=$2 RETURNING old.skipped`,
          [row.id, ownerId],
        )
      ).rows[0]?.skipped ?? [];
    const skipped = [
      ...paused,
      ...missed.map((at) => ({ at: at.toISOString(), reason: 'stopped' as const })),
    ].slice(-skippedCountLimit);
    await client.query(
      `INSERT INTO schedule_runs(id,owner_id,schedule_id,schedule_revision,job_id,title,turn_id,scheduled_for,time_zone,authority,baseline_observation,skipped,delivery_noticed)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [
        randomUUID(),
        ownerId,
        row.id,
        row.revision,
        jobId,
        row.title,
        turnId,
        scheduledFor,
        row.timeZone,
        row.authority ? JSON.stringify(row.authority) : null,
        row.baselineObservation ? JSON.stringify(row.baselineObservation) : null,
        JSON.stringify(skipped),
        noticed,
      ],
    );
    return { turnId };
  }

  async function runNow(id: string, raw: unknown) {
    z.uuid().parse(id);
    const input = z
      .object({
        requestId: z.uuid(),
        expectedRevision: z.number().int().nonnegative(),
      })
      .strict()
      .parse(raw);
    const run = await transaction(async (client) => {
      const row = (
        await client.query<ScheduleRow>(
          `SELECT ${columns} FROM schedules WHERE id=$1 AND owner_id=$2 FOR UPDATE`,
          [id, ownerId],
        )
      ).rows[0];
      if (!row) throw Object.assign(new Error('Schedule not found.'), { statusCode: 404 });
      const previous = (
        await client.query<{ turnId: string }>(
          'SELECT turn_id AS "turnId" FROM schedule_runs WHERE job_id=$1 AND schedule_id=$2 AND owner_id=$3',
          [input.requestId, id, ownerId],
        )
      ).rows[0];
      if (previous) return previous;
      assertRevision(row, input.expectedRevision);
      if (await activeRun(client, id))
        throw Object.assign(
          new Error('This schedule already has a run in progress or waiting for your answer.'),
          { statusCode: 409 },
        );
      return startRun(
        client,
        row,
        input.requestId,
        now(),
        '\nThe owner started this run with Run now.',
      );
    });
    refresh();
    return { ...run, activeRun: await activeRun(pool, id) };
  }

  async function stopRun(id: string, turnId: string) {
    z.uuid().parse(id);
    z.uuid().parse(turnId);
    const capture = snapshotAnalytics(dependencies.analytics);
    const cancelled = await cancellationTransaction(async (client) => {
      const thread = await lockThread(client, ownerId);
      const run = (
        await client.query<{ sessionId: string }>(
          `SELECT r.turn_id AS "sessionId" FROM schedule_runs r
           JOIN turns u ON u.session_id=r.turn_id AND u.owner_id=r.owner_id
           WHERE r.owner_id=$1 AND r.schedule_id=$2 AND u.id=$3 AND u.thread_id=$4`,
          [ownerId, id, turnId, thread.id],
        )
      ).rows[0];
      if (!run) throw Object.assign(new Error('Schedule run not found.'), { statusCode: 404 });
      return cancelTurns(client, thread.id, { sessionId: run.sessionId }, capture, 'owner');
    }, pool);
    abortTurns(cancelled.ids);
    await Promise.allSettled(cancelled.browsers.map((id) => dependencies.clearBrowser?.(id)));
    refresh();
    return { ok: true };
  }

  async function cancelWaitingRun(id: string) {
    const capture = snapshotAnalytics(dependencies.analytics);
    const cancelled = await cancellationTransaction(async (client) => {
      const thread = await lockThread(client, ownerId);
      const run = await activeRun(client, id);
      const session =
        run?.status === 'waiting'
          ? (
              await client.query<{ sessionId: string }>(
                `SELECT r.turn_id AS "sessionId" FROM schedule_runs r
                 JOIN turns u ON u.session_id=r.turn_id AND u.owner_id=r.owner_id
                 WHERE r.owner_id=$1 AND r.schedule_id=$2 AND u.id=$3 AND u.thread_id=$4`,
                [ownerId, id, run.turnId, thread.id],
              )
            ).rows[0]?.sessionId
          : undefined;
      if (!session) return { ids: [], browsers: [] };
      await client.query(
        `UPDATE approvals a SET status='expired' FROM turns u
         WHERE u.id=a.turn_id AND u.owner_id=a.owner_id AND a.owner_id=$1 AND u.session_id=$2 AND a.status='pending'`,
        [ownerId, session],
      );
      return cancelTurns(client, thread.id, { sessionId: session }, capture, 'agent');
    }, pool);
    abortTurns(cancelled.ids);
    await Promise.allSettled(cancelled.browsers.map((id) => dependencies.clearBrowser?.(id)));
    if (cancelled.ids.length) refresh();
  }

  function current(row: ScheduleRow, job: Job<ScheduleJob>) {
    return (
      row.enabled &&
      row.jobId === job.id &&
      row.revision === job.data.revision &&
      row.nextRun?.toISOString() === job.data.scheduledFor
    );
  }

  async function dispatch(job: Job<ScheduleJob>) {
    job.signal.throwIfAborted();
    const settle = settleAfterWakeMs - awake();
    if (settle > 0) {
      await transaction(async (client) => {
        const row = (
          await client.query<ScheduleRow>(
            `SELECT ${columns} FROM schedules WHERE id=$1 AND owner_id=$2 FOR UPDATE`,
            [job.data.scheduleId, ownerId],
          )
        ).rows[0];
        if (!row || !current(row, job)) return;
        await enqueue(client, row, row.nextRun, new Date(now().getTime() + settle));
      });
      return;
    }
    const watched = (
      await pool.query<Pick<ScheduleRow, 'watch' | 'kind' | 'authority'>>(
        'SELECT watch,kind,authority FROM schedules WHERE id=$1 AND owner_id=$2 AND enabled AND job_id=$3 AND revision=$4 AND next_run_at=$5',
        [job.data.scheduleId, ownerId, job.id, job.data.revision, job.data.scheduledFor],
      )
    ).rows[0];
    if (!watched) return;
    const recurring = watched.kind === 'recurring' && !needsInstruction(watched.authority);
    const marker =
      recurring && watched.watch?.length
        ? await dependencies.watchState?.(watched.watch).catch(() => null)
        : null;
    job.signal.throwIfAborted();
    if (recurring) await cancelWaitingRun(job.data.scheduleId);
    job.signal.throwIfAborted();
    const accepted = await transaction(async (client) => {
      const row = (
        await client.query<ScheduleRow>(
          `SELECT ${columns} FROM schedules WHERE id=$1 AND owner_id=$2 FOR UPDATE`,
          [job.data.scheduleId, ownerId],
        )
      ).rows[0];
      if (!row || !current(row, job)) return false;
      job.signal.throwIfAborted();
      if (needsInstruction(row.authority)) {
        await client.query(
          `UPDATE schedules SET ${recordSkip},enabled=false,job_id=NULL,next_run_at=NULL,revision=revision+1
           WHERE id=$1 AND owner_id=$2`,
          [row.id, ownerId, job.data.scheduledFor, 'instruction'],
        );
        await dependencies.retireScheduleConfirmations?.(client, row.id, true);
        job.signal.throwIfAborted();
        return true;
      }
      const busy = await activeRun(client, row.id);
      if (row.kind === 'once' && busy) {
        await enqueue(client, row, new Date(now().getTime() + 60_000));
        job.signal.throwIfAborted();
        return true;
      }
      if (row.kind === 'once') {
        await client.query('UPDATE schedules SET enabled=false WHERE id=$1 AND owner_id=$2', [
          row.id,
          ownerId,
        ]);
        await enqueue(client, { ...row, enabled: false }, null);
      } else {
        await enqueue(
          client,
          row,
          nextOccurrence(row, new Date(Math.max(now().getTime(), row.nextRun!.getTime()))),
        );
      }
      if (busy) return true;
      if (
        row.kind === 'recurring' &&
        dependencies.modelPaused?.(row.model) &&
        (
          await client.query<{ modelFailed: boolean }>(
            `SELECT model_failed AS "modelFailed" FROM schedule_runs WHERE owner_id=$1 AND schedule_id=$2
             ORDER BY created_at DESC,id DESC LIMIT 1`,
            [ownerId, row.id],
          )
        ).rows[0]?.modelFailed
      ) {
        await client.query(`UPDATE schedules SET ${recordSkip} WHERE id=$1 AND owner_id=$2`, [
          row.id,
          ownerId,
          row.nextRun!.toISOString(),
          'paused',
        ]);
        return true;
      }
      const unchanged = marker ? `${row.revision}:${marker}` : null;
      if (unchanged) {
        if (
          row.watchMarker === unchanged &&
          (
            await client.query<{ status: TurnStatus }>(
              `SELECT u.status FROM schedule_runs r ${runTurn}
               WHERE r.owner_id=$1 AND r.schedule_id=$2 ORDER BY r.scheduled_for DESC,r.created_at DESC,r.id DESC LIMIT 1`,
              [ownerId, row.id],
            )
          ).rows[0]?.status === 'succeeded'
        )
          return true;
        await client.query('UPDATE schedules SET watch_marker=$3 WHERE id=$1 AND owner_id=$2', [
          row.id,
          ownerId,
          unchanged,
        ]);
      }
      const due = row.kind === 'once' ? row.runAt! : row.nextRun!;
      const started = now();
      const missed = missedFires(row, due, started);
      await startRun(client, row, job.id, due, lateNote(row, due, started, missed.length), missed);
      job.signal.throwIfAborted();
      return true;
    });
    if (accepted) refresh();
  }

  async function initialize(options: { workers?: boolean } = {}) {
    const fresh = (
      await pool.query<{ fresh: boolean }>("SELECT to_regclass('first_briefs') IS NULL AS fresh")
    ).rows[0]!.fresh;
    await pool.query(`
      CREATE TABLE IF NOT EXISTS schedules (
        id uuid PRIMARY KEY, owner_id text NOT NULL, title text NOT NULL, prompt text NOT NULL,
        cron text, time_zone text NOT NULL, enabled boolean NOT NULL DEFAULT true,
        created_at timestamptz NOT NULL DEFAULT now(), kind text NOT NULL DEFAULT 'recurring',
        run_at timestamptz, revision integer NOT NULL DEFAULT 0, next_run_at timestamptz,
        job_id uuid,
        authority jsonb, baseline_observation jsonb
      );
      CREATE TABLE IF NOT EXISTS schedule_runs (
        id uuid PRIMARY KEY, owner_id text NOT NULL, schedule_id uuid NOT NULL,
        schedule_revision integer NOT NULL, job_id uuid UNIQUE NOT NULL,
        title text NOT NULL, turn_id uuid REFERENCES turns(id), scheduled_for timestamptz NOT NULL,
        time_zone text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
        authority jsonb,
        baseline_observation jsonb, observation jsonb, observed_at timestamptz
      );
      ALTER TABLE schedule_runs DROP CONSTRAINT IF EXISTS schedule_runs_schedule_id_schedule_revision_scheduled_for_key;
      ALTER TABLE schedules ADD COLUMN IF NOT EXISTS baseline_observation jsonb;
      ALTER TABLE schedules ADD COLUMN IF NOT EXISTS authority jsonb;
      ALTER TABLE schedules ADD COLUMN IF NOT EXISTS bot_id uuid;
      ALTER TABLE schedule_runs ADD COLUMN IF NOT EXISTS authority jsonb;
      UPDATE schedules s SET authority=jsonb_build_object('messages',jsonb_build_array(jsonb_build_object(
        'id',to_jsonb(s)->'authority_source_message_id',
        'at',COALESCE((SELECT m.created_at FROM messages m WHERE m.owner_id=s.owner_id AND m.id::text=to_jsonb(s)->>'authority_source_message_id'),s.created_at),
        'text',to_jsonb(s)->>'authority_instruction')),
        'requiresReplacement',COALESCE(jsonb_array_length(to_jsonb(s)->'authority_context'->'changes'),0)>0)
        WHERE authority IS NULL AND to_jsonb(s)->>'authority_instruction' IS NOT NULL;
      UPDATE schedule_runs s SET authority=jsonb_build_object('messages',jsonb_build_array(jsonb_build_object(
        'id',to_jsonb(s)->'authority_source_message_id',
        'at',COALESCE((SELECT m.created_at FROM messages m WHERE m.owner_id=s.owner_id AND m.id::text=to_jsonb(s)->>'authority_source_message_id'),s.created_at),
        'text',to_jsonb(s)->>'authority_instruction')),
        'requiresReplacement',COALESCE(jsonb_array_length(to_jsonb(s)->'authority_context'->'changes'),0)>0)
        WHERE authority IS NULL AND to_jsonb(s)->>'authority_instruction' IS NOT NULL;
      ALTER TABLE schedules DROP COLUMN IF EXISTS authority_instruction, DROP COLUMN IF EXISTS authority_source_message_id, DROP COLUMN IF EXISTS authority_context;
      ALTER TABLE schedule_runs DROP COLUMN IF EXISTS authority_instruction, DROP COLUMN IF EXISTS authority_source_message_id, DROP COLUMN IF EXISTS authority_context;
      ALTER TABLE schedules ADD COLUMN IF NOT EXISTS watch jsonb, ADD COLUMN IF NOT EXISTS watch_marker text;
      ALTER TABLE schedules ADD COLUMN IF NOT EXISTS model jsonb;
      ALTER TABLE schedules ADD COLUMN IF NOT EXISTS default_key text;
      CREATE TABLE IF NOT EXISTS first_briefs (
        owner_id text PRIMARY KEY, created_at timestamptz NOT NULL DEFAULT now()
      );
      ALTER TABLE schedules ADD COLUMN IF NOT EXISTS skipped jsonb NOT NULL DEFAULT '[]'::jsonb;
      ALTER TABLE schedules DROP COLUMN IF EXISTS delivery_channel, DROP COLUMN IF EXISTS channel_source_id;
      ALTER TABLE schedule_runs ADD COLUMN IF NOT EXISTS skipped jsonb NOT NULL DEFAULT '[]'::jsonb,
        ADD COLUMN IF NOT EXISTS notice_shown boolean NOT NULL DEFAULT true,
        ADD COLUMN IF NOT EXISTS model_failed boolean NOT NULL DEFAULT false;
      ALTER TABLE schedule_runs ALTER COLUMN notice_shown SET DEFAULT false;
      ALTER TABLE schedule_runs ADD COLUMN IF NOT EXISTS delivery_noticed boolean NOT NULL DEFAULT true;
      ALTER TABLE schedule_runs ALTER COLUMN delivery_noticed SET DEFAULT false;
      ALTER TABLE schedule_runs ADD COLUMN IF NOT EXISTS baseline_observation jsonb,
        ADD COLUMN IF NOT EXISTS observation jsonb, ADD COLUMN IF NOT EXISTS observed_at timestamptz;
      CREATE INDEX IF NOT EXISTS schedule_runs_owner_time ON schedule_runs(owner_id,created_at DESC,id DESC);
      CREATE INDEX IF NOT EXISTS schedule_runs_schedule ON schedule_runs(owner_id,schedule_id,created_at DESC,id DESC);
      CREATE INDEX IF NOT EXISTS schedule_runs_schedule_scheduled ON schedule_runs(owner_id,schedule_id,scheduled_for DESC,created_at DESC,id DESC);
      CREATE INDEX IF NOT EXISTS schedule_runs_turn ON schedule_runs(owner_id,turn_id);
    `);
    if (fresh)
      await pool.query(
        'INSERT INTO first_briefs(owner_id) SELECT DISTINCT owner_id FROM messages ON CONFLICT DO NOTHING',
      );
    await scheduler.createQueue(queue, { retryLimit: 5, retryDelay: 15, retryBackoff: true });
    const schedules = await pool.query<{ id: string }>(
      'SELECT id FROM schedules WHERE owner_id=$1 ORDER BY id',
      [ownerId],
    );
    for (const { id } of schedules.rows) {
      await transaction(async (client) => {
        const row = (
          await client.query<ScheduleRow>(
            `SELECT ${columns} FROM schedules WHERE id=$1 AND owner_id=$2 FOR UPDATE`,
            [id, ownerId],
          )
        ).rows[0];
        if (!row) return;
        const existing = row.jobId
          ? await scheduler.getJobById(queue, row.jobId, {
              db: { executeSql: (sql, values) => client.query(sql, values) },
            })
          : null;
        if (row.enabled && existing && ['created', 'retry', 'active'].includes(existing.state))
          return;
        await cancelPending(client, row);
        await enqueue(client, row, row.enabled ? (row.nextRun ?? nextOccurrence(row)) : null);
      });
    }
    if (options.workers !== false) await startWorkers();
  }

  async function startWorkers() {
    if (workerStarted) return;
    const start = () =>
      scheduler.work<ScheduleJob>(queue, async (jobs) => {
        for (const job of jobs) await dispatch(job);
      });
    if (dependencies.consumers) {
      if (!dependencies.stopConsumer)
        throw invalid(ownerText()('server.schedules.consumerControlUnavailable'));
      await dependencies.consumers.register({ start, stop: dependencies.stopConsumer });
    } else await start();
    workerStarted = true;
  }

  async function deliveries(connection: Pick<Pool, 'query'>, runIds: string[]) {
    if (!runIds.length) return new Map<string, DeliveryRow>();
    const outbox = Boolean(
      (await connection.query("SELECT to_regclass('channel_outbox') AS name")).rows[0]?.name,
    );
    const { rows } = await connection.query<DeliveryRow>(
      `SELECT r.id,COALESCE(last_msg.channel,root.channel) AS channel,
         last_msg.id IS NOT NULL AS "hasMessage",
         ${outbox ? 'o.state AS state,o.reason AS reason' : 'NULL::text AS state,NULL::text AS reason'}
       FROM schedule_runs r
       JOIN turns root ON root.id=r.turn_id AND root.owner_id=r.owner_id
       LEFT JOIN LATERAL (
         SELECT m.id,st.channel
         FROM turns st
         JOIN messages m ON m.turn_id=st.id AND m.owner_id=st.owner_id AND m.role='assistant' AND m.hidden_at IS NULL
         WHERE st.owner_id=r.owner_id AND (st.id=r.turn_id OR st.session_id=r.turn_id)
         ORDER BY m.created_at DESC,m.id DESC
         LIMIT 1
       ) last_msg ON true
       ${outbox ? 'LEFT JOIN channel_outbox o ON o.message_id=last_msg.id' : ''}
       WHERE r.owner_id=$1 AND r.id=ANY($2::uuid[])`,
      [ownerId, runIds],
    );
    return new Map(rows.map((row) => [row.id, row]));
  }

  async function history(raw: unknown = {}, includeCosts = true, shared?: Pick<Pool, 'query'>) {
    const input = historySchema.parse(raw);
    let cursor: z.infer<typeof cursorSchema> | null = null;
    if (input.cursor) {
      try {
        cursor = cursorSchema.parse(
          JSON.parse(Buffer.from(input.cursor, 'base64url').toString('utf8')),
        );
      } catch {
        throw invalid(ownerText()('server.schedules.historyCursorInvalid'));
      }
    }
    const connection = shared ?? pool;
    const rows = (
      await connection.query<RunRow>(
        `SELECT ${runColumns}
         FROM schedule_runs r ${runJoins}
         WHERE r.owner_id=$1 AND ($2::uuid IS NULL OR r.schedule_id=$2)
           AND ($3::timestamptz IS NULL OR (r.created_at,r.id)<($3::timestamptz,$4::uuid))
         ORDER BY r.created_at DESC,r.id DESC LIMIT $5`,
        [
          ownerId,
          input.scheduleId ?? null,
          cursor?.createdAt ?? null,
          cursor?.id ?? null,
          input.limit + 1,
        ],
      )
    ).rows;
    const page = rows.slice(0, input.limit);
    const last = page.at(-1);
    const delivered = await deliveries(
      connection,
      page.map((run) => run.id),
    );
    const costs = includeCosts
      ? await dependencies
          .sessionCosts?.(
            page.map((run) => run.turnId),
            connection,
          )
          .catch((cause) => {
            logFailure('schedule_costs_unavailable', cause);
            return undefined;
          })
      : undefined;
    return {
      runs: page.map((row) => ({
        ...runValue(row, delivered.get(row.id)),
        ...(costs ? { costUsd: costs[row.turnId] ?? null } : {}),
      })),
      nextCursor:
        rows.length > input.limit && last
          ? Buffer.from(JSON.stringify({ createdAt: last.cursorAt, id: last.id })).toString(
              'base64url',
            )
          : null,
    };
  }

  async function recordObservation(turnId: string, raw: unknown, shared?: PoolClient) {
    z.uuid().parse(turnId);
    const input = observationSchema.parse(raw);
    const result = await transaction(async (client) => {
      const row = (
        await client.query<{
          id: string;
          scheduleId: string;
          baselineObservation: ScheduleObservation | null;
          observation: ScheduleObservation | null;
        }>(
          `SELECT r.id,r.schedule_id AS "scheduleId",r.baseline_observation AS "baselineObservation",
             r.observation
           FROM schedule_runs r JOIN turns u ON u.session_id=r.turn_id AND u.owner_id=r.owner_id
           JOIN threads th ON th.id=u.thread_id AND th.owner_id=u.owner_id AND th.archived_at IS NULL
           WHERE u.id=$1 AND r.owner_id=$2 AND u.status='running'
           FOR UPDATE OF r,u`,
          [turnId, ownerId],
        )
      ).rows[0];
      if (!row) throw invalid(ownerText()('server.schedules.noActiveRun'));
      if (row.observation) throw invalid(ownerText()('server.schedules.runHasObservation'));
      const previous = (
        await client.query<{ observation: ScheduleObservation }>(
          `SELECT observation FROM schedule_runs
           WHERE owner_id=$1 AND schedule_id=$2 AND observation->>'status'='verified'
           ORDER BY observed_at DESC,id DESC LIMIT 1`,
          [ownerId, row.scheduleId],
        )
      ).rows[0]?.observation;
      const prior = [previous, row.baselineObservation]
        .filter((item): item is ScheduleObservation => Boolean(item))
        .toSorted((a, b) => b.checkedAt.localeCompare(a.checkedAt))[0];
      const checkedAt = now().toISOString();
      const observation = { ...input, checkedAt };
      await client.query(
        'UPDATE schedule_runs SET observation=$3,observed_at=$4 WHERE id=$1 AND owner_id=$2',
        [row.id, ownerId, JSON.stringify(observation), checkedAt],
      );
      return {
        observation,
        previous: prior,
      };
    }, shared);
    afterCommit(shared ?? pool, refresh);
    return result;
  }

  async function monthlyCosts(rows: ScheduleRow[], turnId?: string, shared?: Pick<Pool, 'query'>) {
    const recurring = rows.filter((row) => row.kind === 'recurring' && row.enabled && row.cron);
    const monthly = new Map<string, { monthlyUsd: number; runUsd: number }>();
    if (!recurring.length || !dependencies.sessionCosts) return monthly;
    const connection = shared ?? pool;
    const runs = (
      await connection.query<{ schedule_id: string; turn_id: string; latest: boolean }>(
        `SELECT schedule_id,turn_id,latest FROM (
           SELECT r.schedule_id,r.turn_id,
             row_number() OVER (PARTITION BY r.schedule_id ORDER BY r.scheduled_for DESC,r.created_at DESC,r.id DESC) AS recent,
             row_number() OVER (ORDER BY r.scheduled_for DESC,r.created_at DESC,r.id DESC)<=10 AS latest
           FROM schedule_runs r ${runTurn}
           WHERE r.owner_id=$2 AND u.status NOT IN ('queued','running','waiting')) runs
         WHERE (recent<=10 AND schedule_id=ANY($1::uuid[])) OR latest`,
        [recurring.map((row) => row.id), ownerId],
      )
    ).rows;
    const sessions = runs.map((run) => run.turn_id);
    const usage = dependencies.workPricing
      ? await dependencies.sessionUsage?.(sessions, connection)
      : undefined;
    const costs = usage ? {} : await dependencies.sessionCosts(sessions, connection);
    const forecast = (
      spent: WorkUsage | undefined,
      recorded: number | null | undefined,
      target: WorkPrice | undefined,
    ) => {
      if (!spent || !target) return typeof recorded === 'number' && recorded > 0 ? recorded : null;
      if (canReuseWorkCost(spent, target.modelId, target.pricing)) return recorded;
      const cost = repriceUsd(spent, target.pricing, target.audio);
      const tokens = spent.input + spent.output + spent.cacheRead + spent.cacheWrite;
      return cost === 0 && tokens === 0 ? null : cost;
    };
    const hasPrice = (cost: number | null | undefined): cost is number =>
      typeof cost === 'number' && Number.isFinite(cost) && cost >= 0;
    const pricedRuns = (
      target: WorkPrice | undefined,
      keep: (run: (typeof runs)[number]) => boolean,
    ) =>
      runs.flatMap((run) => {
        const spent = usage?.[run.turn_id];
        const recorded = spent ? spent.agentUsd + spent.otherUsd : costs[run.turn_id];
        if (!keep(run) || spent?.unpriced) return [];
        const cost = forecast(spent, recorded, target);
        return hasPrice(cost) ? [cost] : [];
      });
    let fallback: Promise<Array<WorkUsage & { recordedUsd: number; work?: boolean }>> | undefined;
    const recentTurnMedian = async (target: WorkPrice | undefined) => {
      const recent = await (fallback ??=
        dependencies.recentTurnUsage?.(turnId, target !== undefined, connection) ??
        Promise.resolve([]));
      const priced = recent.flatMap((sample) => {
        const cost = forecast(sample, sample.recordedUsd, target);
        return hasPrice(cost) ? [{ cost, work: sample.work }] : [];
      });
      const work = priced.filter((sample) => sample.work);
      return (work.length ? work : priced).map((sample) => sample.cost);
    };
    const from = now();
    const month = 30 * 86_400_000;
    const dayBucket = Math.floor(from.getTime() / 86_400_000);
    const runsPerMonth = (row: ScheduleRow) => {
      const cacheKey = `${row.cron!}\0${row.timeZone}\0${dayBucket}`;
      if (runsPerMonthCache.has(cacheKey)) return runsPerMonthCache.get(cacheKey)!;
      const times: number[] = [];
      try {
        while (
          times.length < 200 &&
          (times.length < 2 || times.at(-1)! - times[0]! < 365 * 86_400_000)
        ) {
          const page = scheduler.previewSchedule(row.cron!, {
            tz: row.timeZone,
            count: times.length ? Math.min(20, 200 - times.length) : 2,
            from: new Date(times.at(-1) ?? from.getTime()),
          });
          if (!page.length) break;
          times.push(...page.map((date) => date.getTime()));
        }
      } catch {
        if (times.length < 2) {
          runsPerMonthCache.set(cacheKey, null);
          return null;
        }
      }
      const rate =
        times.length < 2 ? null : ((times.length - 1) * month) / (times.at(-1)! - times[0]!);
      if (runsPerMonthCache.size > 512) runsPerMonthCache.clear();
      runsPerMonthCache.set(cacheKey, rate);
      return rate;
    };
    for (const row of recurring) {
      const target = dependencies.workPricing?.(row.model);
      if (target?.plan || (dependencies.workPricing && !target)) continue;
      const own = pricedRuns(target, (run) => run.schedule_id === row.id);
      const recent = pricedRuns(target, (run) => run.latest);
      const priced = runs.some((run) => run.schedule_id === row.id)
        ? own
        : recent.length
          ? recent
          : await recentTurnMedian(target);
      if (!priced.some((cost) => cost > 0)) continue;
      const count = runsPerMonth(row);
      if (count === null) continue;
      const sorted = priced.toSorted((a, b) => a - b);
      const runUsd =
        (sorted[Math.floor(sorted.length / 2)]! + sorted[Math.ceil(sorted.length / 2) - 1]!) / 2;
      monthly.set(row.id, { monthlyUsd: runUsd * count, runUsd });
    }
    return monthly;
  }

  const estimate = (cost: { monthlyUsd: number; runUsd: number } | undefined) => ({
    monthlyUsd: cost?.monthlyUsd ?? null,
    runUsd: cost?.runUsd ?? null,
  });

  async function value(
    row: ScheduleRow,
    monthly?: Awaited<ReturnType<typeof monthlyCosts>>,
    turnId?: string,
    shared?: Pick<Pool, 'query'>,
  ): Promise<Schedule> {
    const connection = shared ?? pool;
    return {
      id: row.id,
      title: row.title,
      prompt: row.prompt,
      kind: row.kind,
      cron: row.cron,
      runAt: row.runAt?.toISOString() ?? null,
      timeZone: row.timeZone,
      enabled: row.enabled,
      needsInstruction: needsInstruction(row.authority),
      revision: row.revision,
      nextRun: row.nextRun?.toISOString() ?? null,
      lastRun: (await history({ limit: 1, scheduleId: row.id }, false, connection)).runs[0] ?? null,
      activeRun: await activeRun(connection, row.id),
      baselineObservation: row.baselineObservation,
      watch: row.watch,
      model: row.model,
      ...estimate((monthly ?? (await monthlyCosts([row], turnId, connection))).get(row.id)),
      botId: row.botId,
    };
  }

  async function latestRunsBySchedule(scheduleIds: string[]) {
    const map = new Map<string, ScheduleRun>();
    if (!scheduleIds.length) return map;
    const rows = (
      await pool.query<RunRow>(
        `SELECT DISTINCT ON (r.schedule_id)
           ${runColumns}
         FROM (
           SELECT DISTINCT ON (schedule_id) *
           FROM schedule_runs
           WHERE owner_id=$1 AND schedule_id=ANY($2::uuid[])
           ORDER BY schedule_id,created_at DESC,id DESC
         ) r ${runJoins}
         ORDER BY r.schedule_id`,
        [ownerId, scheduleIds],
      )
    ).rows;
    const delivered = await deliveries(
      pool,
      rows.map((row) => row.id),
    );
    for (const row of rows) map.set(row.scheduleId, runValue(row, delivered.get(row.id)));
    return map;
  }

  async function activeRunsBySchedule(scheduleIds: string[]) {
    const map = new Map<string, NonNullable<Schedule['activeRun']>>();
    if (!scheduleIds.length) return map;
    const { rows } = await pool.query<NonNullable<Schedule['activeRun']> & { scheduleId: string }>(
      `SELECT DISTINCT ON (r.schedule_id)
         r.schedule_id AS "scheduleId",r.id AS "runId",u.id AS "turnId",u.status,
         (SELECT m.id FROM messages m WHERE u.status='waiting'
           AND m.owner_id=u.owner_id AND m.thread_id=u.thread_id AND m.turn_id=u.id
           AND m.role='assistant' AND m.text<>'' AND m.hidden_at IS NULL AND ${activeThreadSql('m')}
           ORDER BY m.created_at DESC,m.id DESC LIMIT 1) AS "questionMessageId"
       FROM schedule_runs r
       JOIN turns u ON u.owner_id=r.owner_id AND u.session_id=r.turn_id
       WHERE r.owner_id=$1 AND r.schedule_id=ANY($2::uuid[]) AND (u.status IN ('queued','running')
         OR (${waitingTurnSql('u')}))
       ORDER BY r.schedule_id,(u.status='running') DESC,(u.status='queued') DESC,u.created_at DESC,u.id DESC`,
      [ownerId, scheduleIds],
    );
    for (const { scheduleId, ...run } of rows) map.set(scheduleId, run);
    return map;
  }

  async function list(page = false): Promise<Schedule[]> {
    const rows = (
      await pool.query<ScheduleRow>(
        `SELECT ${columns} FROM schedules
         WHERE owner_id=$1 AND NOT ($2 AND default_key IS NOT DISTINCT FROM 'first-brief')
         ORDER BY created_at DESC,id`,
        [ownerId, page],
      )
    ).rows;
    if (!rows.length) return [];
    const ids = rows.map((row) => row.id);
    const [monthly, lastRuns, activeRuns] = await Promise.all([
      monthlyCosts(rows),
      latestRunsBySchedule(ids),
      activeRunsBySchedule(ids),
    ]);
    return rows.map((row) => ({
      id: row.id,
      title: row.title,
      prompt: row.prompt,
      kind: row.kind,
      cron: row.cron,
      runAt: row.runAt?.toISOString() ?? null,
      timeZone: row.timeZone,
      enabled: row.enabled,
      needsInstruction: needsInstruction(row.authority),
      revision: row.revision,
      nextRun: row.nextRun?.toISOString() ?? null,
      lastRun: lastRuns.get(row.id) ?? null,
      activeRun: activeRuns.get(row.id) ?? null,
      baselineObservation: row.baselineObservation,
      watch: row.watch,
      botId: row.botId,
      model: row.model,
      ...estimate(monthly.get(row.id)),
    }));
  }

  async function validateWatch(watch: string[] | null | undefined, client?: PoolClient) {
    if (!watch) return;
    if (!(await dependencies.watchable?.(watch, client)))
      throw invalid(ownerText()('server.schedules.watchUnavailable'));
  }

  function validateModel<T extends { model?: ModelSelection | null }>(input: T) {
    if (!input.model) return input;
    if (!dependencies.validateModel)
      throw invalid(ownerText()('server.schedules.modelChoicesUnavailable'));
    return { ...input, model: dependencies.validateModel(input.model) };
  }

  function validateCreate(raw: unknown) {
    const input = validateModel(createSchema.parse(raw));
    validateTiming(input, true);
    return input;
  }

  function updateValue(previous: ScheduleRow, input: z.infer<typeof updateSchema>) {
    if (input.enabled === true && input.prompt === undefined)
      requireInstruction(previous.authority);
    const inheritedWatch =
      previous.kind === 'once' || input.kind === 'once' ? null : previous.watch;
    const next = {
      ...previous,
      ...(input.kind && input.kind !== previous.kind ? { cron: null, runAt: null } : {}),
      ...input,
      watch: input.watch === undefined ? inheritedWatch : input.watch,
      runAt:
        input.runAt === undefined
          ? input.kind === 'recurring'
            ? null
            : previous.runAt?.toISOString()
          : input.runAt,
    };
    validateTiming(
      next,
      next.enabled && (input.enabled === true || input.runAt !== undefined),
      input.timeZone !== undefined,
    );
    return next;
  }

  async function read(id: string, client?: PoolClient) {
    z.uuid().parse(id);
    const row = (
      await (client ?? pool).query<ScheduleRow>(
        `SELECT ${columns} FROM schedules WHERE id=$1 AND owner_id=$2`,
        [id, ownerId],
      )
    ).rows[0];
    if (!row) throw Object.assign(new Error('Schedule not found.'), { statusCode: 404 });
    return row;
  }

  function assertRevision(previous: ScheduleRow, expectedRevision?: number) {
    if (expectedRevision !== undefined && previous.revision !== expectedRevision)
      throw Object.assign(new Error('The schedule changed. Review it before asking again.'), {
        statusCode: 409,
      });
  }

  async function validateUpdate(
    id: string,
    raw: unknown,
    expectedRevision?: number,
    client?: PoolClient,
  ) {
    const input = updateSchema.parse(raw);
    if (!Object.keys(input).length)
      throw invalid(ownerText()('server.schedules.chooseDetailToUpdate'));
    const previous = await read(id, client);
    if (previous.botId) await activeBotName(client ?? pool, previous.botId);
    assertRevision(previous, expectedRevision);
    updateValue(previous, input);
    return input;
  }

  async function sourceProvenance(client: PoolClient, provenance?: ScheduleProvenance) {
    if (!provenance?.turnId) return provenance;
    if (!provenance.sourceMessageId) {
      const turn = (
        await client.query(
          `SELECT 1 FROM turns u JOIN threads th ON th.id=u.thread_id
           WHERE u.id=$1 AND u.owner_id=$2 AND th.archived_at IS NULL FOR SHARE OF u`,
          [z.uuid().parse(provenance.turnId), ownerId],
        )
      ).rows[0];
      if (!turn) throw invalid(ownerText()('server.schedules.instructionUnavailable'));
      return provenance;
    }
    const source = (
      await client.query<{ turn_id: string }>(
        `SELECT m.turn_id FROM turns u JOIN messages m ON m.thread_id=u.thread_id AND m.owner_id=u.owner_id
         JOIN threads th ON th.id=u.thread_id AND th.archived_at IS NULL
         WHERE u.id=$1 AND u.owner_id=$2 AND m.id=$3 AND m.role='user' AND m.turn_id IS NOT NULL FOR SHARE OF u`,
        [z.uuid().parse(provenance.turnId), ownerId, z.uuid().parse(provenance.sourceMessageId)],
      )
    ).rows[0];
    if (!source) throw invalid(ownerText()('server.schedules.instructionUnavailable'));
    return { turnId: source.turn_id, sourceMessageId: provenance.sourceMessageId };
  }

  async function authority(
    client: PoolClient,
    input: Record<string, unknown>,
    provenance?: ScheduleProvenance,
  ): Promise<OwnerInstructions | null> {
    if (!provenance) return ownerEdit(input);
    if (provenance.instructionChange) {
      await validateInstructionChange(client, ownerId, provenance.instructionChange);
      return provenance.instructionChange.evidence;
    }
    throw Object.assign(
      new Error('The schedule change has no checked owner instruction. Ask for this change again.'),
      { notRun: true },
    );
  }

  async function activeBotName(client: Pick<Pool, 'query'>, id: string) {
    const row = (
      await client.query<{ name: string }>(
        'SELECT name FROM bots WHERE id=$1 AND owner_id=$2 AND archived_at IS NULL',
        [id, ownerId],
      )
    ).rows[0];
    if (!row)
      throw Object.assign(invalid(ownerText()('server.schedules.chooseActiveBot')), {
        notRun: true,
      });
    return row.name;
  }

  function definition(row: {
    title: string;
    prompt: string;
    kind: 'once' | 'recurring';
    timeZone: string;
    cron?: string | null;
    runAt?: Date | string | null;
    enabled?: boolean;
    watch?: string[] | null;
    botId?: string | null;
  }): Record<string, unknown> {
    return {
      title: row.title,
      prompt: row.prompt,
      kind: row.kind,
      cron: row.cron ?? null,
      runAt: row.runAt instanceof Date ? row.runAt.toISOString() : (row.runAt ?? null),
      timeZone: row.timeZone,
      enabled: row.enabled ?? true,
      watch: row.watch ?? null,
      ...(row.botId ? { botId: row.botId } : {}),
    };
  }

  async function prepareChange(action: string, args: Record<string, unknown>) {
    if (action === 'schedule_create') {
      const input = validateCreate(args);
      const botName = input.botId ? await activeBotName(pool, input.botId) : undefined;
      return {
        input,
        before: null,
        changes: input,
        after: definition(input),
        revision: undefined as number | undefined,
        ...(botName ? { botName } : {}),
      };
    }
    const { id, ...fields } = args;
    const input =
      action === 'schedule_pause' || action === 'schedule_cancel'
        ? { enabled: false }
        : updateSchema.parse(fields);
    const previous = await read(z.uuid().parse(id));
    const botName = previous.botId ? await activeBotName(pool, previous.botId) : undefined;
    return {
      input:
        action === 'schedule_pause' || action === 'schedule_cancel'
          ? { id: String(id) }
          : { id: String(id), ...input },
      evidence: previous.authority ?? { messages: [] },
      before: definition(previous),
      changes: input,
      after: definition(updateValue(previous, input)),
      revision: previous.revision,
      ...(botName ? { botName } : {}),
    };
  }

  function assertChange(
    provenance: ScheduleProvenance | undefined,
    next: Parameters<typeof definition>[0],
  ) {
    if (
      provenance?.instructionChange &&
      !isDeepStrictEqual(provenance.instructionChange.after, definition(next))
    )
      throw Object.assign(
        new Error(
          'The proposed schedule differs from the schedule that was checked. The change did not run.',
        ),
        { notRun: true },
      );
  }

  async function duplicate(
    client: PoolClient,
    input: ReturnType<typeof validateCreate>,
    turnId: string | null,
  ) {
    await lockKey(client, `schedules:${ownerId}`);
    return (
      await client.query<ScheduleRow>(
        `SELECT ${columns} FROM schedules WHERE owner_id=$1 AND enabled AND kind=$2
           AND cron IS NOT DISTINCT FROM $3 AND run_at IS NOT DISTINCT FROM $4::timestamptz AND time_zone=$5
           AND watch IS NOT DISTINCT FROM $8::jsonb
           AND bot_id IS NOT DISTINCT FROM COALESCE($10::uuid, (SELECT u.bot_id FROM turns u WHERE u.id=$9::uuid AND u.owner_id=$1))
           AND (lower(btrim(title))=lower(btrim($6)) OR prompt=$7) ORDER BY created_at LIMIT 1`,
        [
          ownerId,
          input.kind,
          input.cron ?? null,
          input.runAt ?? null,
          input.timeZone,
          input.title,
          input.prompt,
          input.watch ? JSON.stringify(input.watch) : null,
          turnId,
          input.botId ?? null,
        ],
      )
    ).rows[0];
  }

  async function create(
    raw: unknown,
    provenance?: ScheduleProvenance,
    shared?: PoolClient,
    planned?: 'first-brief',
  ) {
    const input = validateCreate(raw);
    await validateWatch(input.watch, shared);
    const created = await transaction(async (client) => {
      await sourceProvenance(client, provenance);
      assertChange(provenance, input);
      if (input.botId) await activeBotName(client, input.botId);
      const authorized = await authority(client, input, provenance);
      const key =
        planned ??
        (cadenceOf(input.kind, input.cron) === 'daily' &&
        (await answersFirstBrief(client, authorized))
          ? 'morning-brief'
          : null);
      const existing = provenance && (await duplicate(client, input, provenance.turnId ?? null));
      if (existing) {
        const updated = input.model
          ? (
              await client.query<ScheduleRow>(
                `UPDATE schedules SET model=$3::jsonb WHERE id=$1 AND owner_id=$2 AND model IS DISTINCT FROM $3::jsonb RETURNING ${columns}`,
                [existing.id, ownerId, JSON.stringify(input.model)],
              )
            ).rows[0]
          : undefined;
        if (updated) modelChanged(client, 'agent', input.model ?? null);
        return { row: updated ?? existing, existing: true };
      }
      const saved = (
        await client.query<ScheduleRow>(
          `INSERT INTO schedules(id,owner_id,title,prompt,kind,cron,run_at,time_zone,authority,baseline_observation,watch,model,default_key,bot_id)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,
             COALESCE($15::uuid, (SELECT u.bot_id FROM turns u WHERE u.id=$14::uuid AND u.owner_id=$2))) RETURNING ${columns}`,
          [
            randomUUID(),
            ownerId,
            input.title,
            input.prompt,
            input.kind,
            input.cron ?? null,
            input.runAt ?? null,
            input.timeZone,
            authorized ? JSON.stringify(authorized) : null,
            input.baselineObservation
              ? JSON.stringify({ ...input.baselineObservation, checkedAt: now().toISOString() })
              : null,
            input.watch ? JSON.stringify(input.watch) : null,
            input.model ? JSON.stringify(input.model) : null,
            key,
            provenance?.turnId ?? null,
            input.botId ?? null,
          ],
        )
      ).rows[0]!;
      if (provenance?.turnId) await dependencies.phoneOffer?.saved(client, provenance.turnId);
      return { row: await enqueue(client, saved, nextOccurrence(saved)), existing: false };
    }, shared);
    const { row, existing } = created;
    if (existing) return { ...(await value(row, undefined, undefined, shared)), existing };
    afterCommit(shared ?? pool, () => {
      refresh();
      dependencies.analytics?.({
        event: 'schedule_changed',
        properties: {
          operation: 'create',
          ...scheduleAnalytics(row),
          actor: planned ? 'system' : provenance ? 'agent' : 'user',
        },
      });
    });
    return value(row, undefined, provenance?.turnId, shared);
  }

  async function answersFirstBrief(client: PoolClient, instructions: OwnerInstructions | null) {
    const replies = (instructions?.messages ?? []).flatMap(({ replyTo }) =>
      replyTo && z.uuid().safeParse(replyTo.id).success ? [replyTo.id] : [],
    );
    if (!replies.length) return false;
    const turns = await client.query<{ turnId: string }>(
      `SELECT turn_id AS "turnId" FROM messages
       WHERE owner_id=$1 AND id=ANY($2::uuid[]) AND role='assistant' AND turn_id IS NOT NULL`,
      [ownerId, replies],
    );
    for (const { turnId } of turns.rows)
      if ((await scheduleDefault(turnId, client)) === 'first-brief') return true;
    return false;
  }

  async function planFirstBrief() {
    const planning = dependencies.firstBrief;
    if (!planning) return;
    const settled = await pool.query('SELECT 1 FROM first_briefs WHERE owner_id=$1', [ownerId]);
    if (settled.rowCount) return;
    if (!planning.modelReady() || !(await planning.connected())) return;
    await inTransaction(async (client) => {
      await lockKey(client, `schedules:${ownerId}`);
      const claim = await client.query(
        'INSERT INTO first_briefs(owner_id) VALUES($1) ON CONFLICT DO NOTHING',
        [ownerId],
      );
      if (!claim.rowCount) return;
      const own = await client.query('SELECT 1 FROM schedules WHERE owner_id=$1 LIMIT 1', [
        ownerId,
      ]);
      if (own.rowCount) return;
      const timeZone =
        (await planning.timeZone()) ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
      const day = (at: Date) => new Intl.DateTimeFormat('en-CA', { timeZone }).format(at);
      const runAt = scheduler
        .previewSchedule(morningBriefCron, { tz: timeZone, count: 2, from: now() })
        .find((at) => day(at) !== day(now()))!;
      await create(
        { ...firstBrief, kind: 'once', runAt: runAt.toISOString(), timeZone },
        undefined,
        client,
        'first-brief',
      );
    }, pool);
  }

  async function update(
    id: string,
    raw: unknown,
    provenance?: ScheduleProvenance,
    expectedRevision?: number,
    shared?: PoolClient,
  ) {
    z.uuid().parse(id);
    const input = updateSchema.parse(raw);
    if (!Object.keys(input).length)
      throw invalid(ownerText()('server.schedules.chooseDetailToUpdate'));
    const mutate = input.enabled === false ? retirementTransaction : transaction;
    const row = await mutate(async (client) => {
      const previous = (
        await client.query<ScheduleRow>(
          `SELECT ${columns} FROM schedules WHERE id=$1 AND owner_id=$2 FOR UPDATE`,
          [id, ownerId],
        )
      ).rows[0];
      if (!previous) throw Object.assign(new Error('Schedule not found.'), { statusCode: 404 });
      if (previous.botId) await activeBotName(client, previous.botId);
      assertRevision(previous, provenance?.expectedRevision ?? expectedRevision);
      if (!previous.enabled && input.enabled === false && Object.keys(input).length === 1)
        return previous;
      const next = updateValue(previous, input);
      await validateWatch(input.watch, client);
      if (provenance) await sourceProvenance(client, provenance);
      assertChange(provenance, next);
      const fresh = await authority(client, input, provenance);
      const authorized =
        (!provenance && input.prompt !== undefined) ||
        provenance?.instructionChange?.replaceInstruction
          ? fresh
          : fresh
            ? mergeOwnerInstructions(previous.authority, fresh)
            : previous.authority;
      if (input.enabled === true) requireInstruction(authorized);
      await cancelPending(client, previous);
      const timingChanged = ['kind', 'cron', 'runAt', 'timeZone', 'enabled'].some(
        (key) => key in input,
      );
      const saved = (
        await client.query<ScheduleRow>(
          `UPDATE schedules SET title=$3,prompt=$4,kind=$5,cron=$6,run_at=$7,time_zone=$8,
             enabled=$9,authority=$10::jsonb,
             baseline_observation=COALESCE($11::jsonb,baseline_observation),
             watch=$12::jsonb,skipped=CASE WHEN $13 THEN jsonb_path_query_array(skipped,'$[*] ? (@.reason == "instruction")') ELSE skipped END,
             revision=revision+1 WHERE id=$1 AND owner_id=$2 RETURNING ${columns}`,
          [
            id,
            ownerId,
            next.title,
            next.prompt,
            next.kind,
            next.cron,
            next.runAt ?? null,
            next.timeZone,
            next.enabled,
            authorized ? JSON.stringify(authorized) : null,
            input.baselineObservation
              ? JSON.stringify({ ...input.baselineObservation, checkedAt: now().toISOString() })
              : null,
            next.watch ? JSON.stringify(next.watch) : null,
            timingChanged,
          ],
        )
      ).rows[0]!;
      const updated = await enqueue(
        client,
        saved,
        !timingChanged && saved.enabled && previous.nextRun
          ? previous.nextRun
          : nextOccurrence(saved),
      );
      if (input.enabled === false)
        await dependencies.retireScheduleConfirmations?.(client, id, !shared);
      return updated;
    }, shared);
    afterCommit(shared ?? pool, () => {
      refresh();
      void cancelWaitingRun(id).catch((error: unknown) =>
        logFailure('schedule_run_cancel_failed', error),
      );
      dependencies.analytics?.({
        event: 'schedule_changed',
        properties: {
          operation: 'update',
          ...scheduleAnalytics(row),
          actor: provenance ? 'agent' : 'user',
        },
      });
    });
    return value(row, undefined, provenance?.turnId, shared);
  }

  async function setModel(
    id: string,
    model: ModelSelection | null,
    actor: 'owner' | 'agent',
    shared?: PoolClient,
  ) {
    z.uuid().parse(id);
    const choice = validateModel({ model }).model ?? null;
    const changed = await transaction(async (client) => {
      const { rowCount } = await client.query(
        'UPDATE schedules SET model=$3::jsonb WHERE id=$1 AND owner_id=$2 AND model IS DISTINCT FROM $3::jsonb',
        [id, ownerId, choice ? JSON.stringify(choice) : null],
      );
      if (!rowCount) await read(id, client);
      return Boolean(rowCount);
    }, shared);
    if (changed) modelChanged(shared ?? pool, actor, choice);
    return value(await read(id, shared), undefined, undefined, shared);
  }

  function modelChanged(client: object, actor: 'owner' | 'agent', choice: ModelSelection | null) {
    afterCommit(client, () => {
      refresh();
      dependencies.analytics?.({
        event: 'setting_changed',
        properties: { setting: 'schedule_model', actor, state: choice ? 'configured' : 'default' },
      });
    });
  }

  async function remove(id: string) {
    z.uuid().parse(id);
    const row = await retirementTransaction(async (client) => {
      const row = (
        await client.query<ScheduleRow>(
          `SELECT ${columns} FROM schedules WHERE id=$1 AND owner_id=$2 FOR UPDATE`,
          [id, ownerId],
        )
      ).rows[0];
      if (!row) throw Object.assign(new Error('Schedule not found.'), { statusCode: 404 });
      await cancelPending(client, row);
      await client.query('DELETE FROM schedules WHERE id=$1 AND owner_id=$2', [id, ownerId]);
      await dependencies.retireScheduleConfirmations?.(client, id, true);
      return row;
    });
    await cancelWaitingRun(id);
    refresh();
    dependencies.analytics?.({
      event: 'schedule_changed',
      properties: { operation: 'delete', ...scheduleAnalytics(row), actor: 'user' },
    });
    return { ok: true };
  }

  function registerRoutes(app: FastifyInstance) {
    app.get('/api/schedules', () => list(true));
    app.post<{ Params: { id: string } }>('/api/schedules/:id/run', (request) =>
      runNow(request.params.id, request.body),
    );
    app.post<{ Params: { id: string; turnId: string } }>(
      '/api/schedules/:id/runs/:turnId/stop',
      (request) => stopRun(request.params.id, request.params.turnId),
    );
    app.post<{ Params: { id: string } }>('/api/schedules/:id/preview', async (request) => {
      const previous = await read(z.uuid().parse(request.params.id));
      const input = updateSchema
        .pick({ cron: true, runAt: true, timeZone: true })
        .parse(request.body);
      const next = updateValue(previous, input);
      validateTiming(next, false);
      if (next.kind === 'once' && next.runAt && new Date(next.runAt) <= now())
        return { nextRun: null };
      return {
        nextRun:
          nextOccurrence({
            ...previous,
            cron: next.cron,
            timeZone: next.timeZone,
            runAt: next.runAt ? new Date(next.runAt) : null,
            enabled: true,
          })?.toISOString() ?? null,
      };
    });
    app.post('/api/schedules', async (request) => {
      const schedule = await create(request.body);
      const phoneOffer = await dependencies.phoneOffer?.offer();
      return phoneOffer ? { ...schedule, phoneOffer } : schedule;
    });
    app.patch<{ Params: { id: string } }>('/api/schedules/:id', (request) => {
      const { expectedRevision, ...body } = updateSchema
        .extend({ expectedRevision: z.number().int().nonnegative().optional() })
        .parse(request.body);
      return update(request.params.id, body, undefined, expectedRevision);
    });
    app.put<{ Params: { id: string } }>('/api/schedules/:id/model', (request) => {
      const { model } = z
        .object({ model: modelSelectionInput.nullable() })
        .strict()
        .parse(request.body);
      return setModel(request.params.id, model, 'owner');
    });
    app.delete<{ Params: { id: string } }>('/api/schedules/:id', (request) =>
      remove(request.params.id),
    );
    app.get('/api/schedule-runs', (request) => history(request.query));
  }

  return {
    initialize,
    startWorkers,
    scheduleCache,
    list,
    get: async (id: string, shared?: PoolClient) =>
      value(await read(id, shared), undefined, undefined, shared),
    create,
    update,
    setModel,
    remove,
    history,
    registerRoutes,
    planFirstBrief,
    scheduleDefault,
    validateCreate,
    validateUpdate,
    prepareChange,
    recordObservation,
  };
}
