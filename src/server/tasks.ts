import type { FastifyInstance } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Task, TaskDetail, TaskStatus } from '../shared/contracts.ts';
import type { ModelSelection, WorkKind } from '../shared/models.ts';
import { modelSelectionInput } from './models.ts';
import { recordedAction, toolTitle } from './action-presentation.ts';
import { workspaceCommandsSql, workspaceCommand } from './workspace-commands.ts';
import type { ChannelPresentation } from './channels.ts';
import { classifyVerificationReply } from '../shared/verification-code.ts';
import { previewableUrl } from '../shared/link-preview.ts';
import { logFailure } from './failure-log.ts';
import {
  abortTurns,
  activeHandoffSql,
  cancelTurns,
  enqueueTurn,
  insertAssistantMessage,
  lockThread,
  resumeTurn,
  clearChatContext,
  chatClearedMessage,
  wakeThreadAt,
  withTurnLock,
  type TurnRef,
} from './thread.ts';
import { afterCommit, transaction } from './transaction.ts';
import { cancellationTransaction } from './db.ts';
import { snapshotAnalytics, type CaptureAnalytics } from './analytics.ts';
import { createPreferencesStore, deliveryTime, isQuietTime } from './preferences.ts';
import { personalSecret } from './memory-tree.ts';
import { texts as codeTexts } from './chat-verification.ts';
import {
  reactionReplySql,
  waitingTurnSql,
  withdrawnSql,
  workKindSql,
  workOriginSql,
  taskMessageSql,
} from './turn-chain.ts';
import { resemblesTaskAcknowledgement } from '../shared/task-ack.ts';
import { bareConfirmationAnswer } from './owner-instructions.ts';

const now = z.string().trim().min(1);
const waits = z.array(
  z.object({ who: z.string().trim().min(1), via: z.string().trim().min(1) }).strict(),
);
const nextCheck = z.iso.datetime({ offset: true });
const wakeCheck = z
  .object({
    kind: z.enum(['url_change', 'file_exists']),
    target: z.string().trim().min(1).max(2000),
    baseline: z.string().max(256).optional(),
    intervalMinutes: z.number().int().min(1).max(1440).optional(),
    failures: z.number().int().min(0).max(10).optional(),
  })
  .strict();
const credentialUrl = /(?<![\w/])(?:[a-z][a-z\d+.-]*:)?\/\/[^/\s?#<>]*@/iu;
const input = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list') }).strict(),
  z
    .object({
      action: z.literal('reply'),
      ids: z.array(z.uuid()).min(1),
      retry: z.boolean().optional(),
    })
    .strict(),
  z
    .object({ action: z.literal('stop'), id: z.uuid().optional(), botId: z.uuid().optional() })
    .strict(),
  z
    .object({
      action: z.literal('start'),
      botId: z.uuid().optional(),
      assignments: z
        .array(
          z.strictObject({ botId: z.uuid(), title: now, doneWhen: now, brief: now.optional() }),
        )
        .min(1)
        .max(20)
        .optional(),
      title: z.string().trim().min(1),
      key: z.string().trim().min(1).max(200).optional(),
      message: z.string().trim().min(1).optional(),
      doneWhen: z.string().trim().min(1),
      now: now.optional(),
      brief: z.string().trim().min(1).optional(),
      steps: z.array(now).optional(),
      waitingFor: waits.optional(),
      nextCheck: nextCheck.optional(),
      model: modelSelectionInput.optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal('update'),
      id: z.uuid(),
      title: z.string().trim().min(1).optional(),
      now: now.optional(),
      steps: z.array(now).optional(),
      stepIndex: z.number().int().nonnegative().optional(),
      waitingFor: waits.optional(),
      nextCheck: nextCheck.optional(),
      wakeCheck: wakeCheck.nullable().optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal('finish'),
      id: z.uuid(),
      status: z.enum(['done', 'cancelled']),
      result: z.string().trim().min(1),
      verified: z.string().trim().min(1).max(500).optional(),
    })
    .strict(),
]);
type Row = {
  id: string;
  message_id: string | null;
  steps: string[];
  step_index: number;
  revision: number;
  applied_revision: number;
  title: string;
  done_when: string;
  now_text: string;
  result: string;
  state: 'open' | 'done' | 'cancelled';
  waiting_for: Task['waitingFor'];
  next_check: Date | null;
  created_at: Date;
  updated_at: Date;
  closed_at: Date | null;
  turn_status: string | null;
  answered: boolean;
  question: string | null;
  question_message_id: string | null;
  finish_message_id: string | null;
  handoff: boolean;
  model: ModelSelection | null;
  bot_id: string | null;
  main_message_id: string | null;
  main_result_id: string | null;
  coordinator_id: string | null;
  bot_name: string;
  work: WorkKind | null;
  schedule_model: ModelSelection | null;
};

function failure(message: string, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

export function taskStatus(row: {
  state: 'open' | 'done' | 'cancelled';
  turn_status: string | null;
  answered: boolean;
  waiting_for: unknown[];
  next_check: Date | null;
}): TaskStatus {
  if (row.state !== 'open') return row.state;
  if (row.turn_status === 'queued') return 'queued';
  if (row.turn_status === 'running') return 'working';
  if (row.turn_status === 'failed') return 'failed';
  if (row.turn_status === 'waiting' && !row.answered) return 'needs_you';
  if (row.waiting_for.length) return 'waiting';
  if (row.next_check) return 'scheduled';
  return 'needs_you';
}

function taskFacts(task: Task, detail: boolean) {
  const index = task.stepIndex ?? 0;
  return {
    title: task.delegation ? `${task.delegation.name}: ${task.title}` : task.title,
    status: task.status,
    now: task.now,
    ...(task.question ? { question: task.question } : {}),
    ...(task.browserHandoff ? { browserHandoff: true } : {}),
    ...(task.result ? { result: task.result } : {}),
    ...(detail
      ? {
          doneWhen: task.doneWhen,
          ...(task.steps?.length ? { steps: task.steps, stepIndex: index } : {}),
        }
      : task.steps?.[index]
        ? { step: task.steps[index], stepNumber: index + 1, stepCount: task.steps.length }
        : {}),
    ...(task.waitingFor.length ? { waitingFor: task.waitingFor } : {}),
    ...(task.nextCheck ? { nextCheck: task.nextCheck } : {}),
  };
}

export function createTasks(options: {
  pool: Pool;
  ownerId: string;
  analytics?: CaptureAnalytics;
  refresh?: () => void;
  clearBrowser?: (id: string) => Promise<void>;
  validateModel?: (choice: ModelSelection) => ModelSelection;
  evaluateWakeCheck?: (
    threadId: string,
    taskId: string,
    check: z.infer<typeof wakeCheck>,
  ) => Promise<{ changed: boolean; baseline?: string; summary?: string }>;
  onTaskDone?: (taskId: string) => void;
}) {
  const { pool, ownerId } = options;
  const refresh = options.refresh ?? (() => {});
  const validateModel = (choice: ModelSelection) => {
    if (!options.validateModel) throw failure('Model choices are unavailable.');
    return options.validateModel(choice);
  };
  const preferences = createPreferencesStore(pool, ownerId);

  async function read(
    client: Pick<PoolClient, 'query'>,
    filter: { id?: string; closed?: boolean; thread?: string } = {},
  ): Promise<Task[]> {
    const rows = (
      await client.query<Row>(
        `WITH ranked AS (
           SELECT t.*,row_number() OVER (ORDER BY t.state='open' DESC,COALESCE(t.closed_at,t.updated_at) DESC,t.id) AS position
           FROM tasks t LEFT JOIN turns u ON u.id=t.turn_id AND u.owner_id=t.owner_id
           WHERE t.owner_id=$1 AND ($2::uuid IS NULL OR t.id=$2) AND ($3 OR t.state='open')
             AND ($4::uuid IS NULL OR u.thread_id=$4)
         )
         SELECT t.id,t.title,t.done_when,t.now_text,t.result,t.state,t.waiting_for,t.next_check,
           t.message_id,t.steps,t.step_index,t.revision,t.applied_revision,
           t.created_at,t.updated_at,t.closed_at,COALESCE((SELECT r.status FROM turns r WHERE r.owner_id=t.owner_id AND r.session_id=t.session_id AND r.status='running'),u.status) AS turn_status,
           EXISTS(SELECT 1 FROM turns n WHERE n.owner_id=u.owner_id AND n.thread_id=u.thread_id
             AND n.session_id=u.session_id AND n.parent_turn_id=u.id) AS answered,
           COALESCE(${activeHandoffSql},false) AS handoff,
           COALESCE(q.text,CASE WHEN u.status='cancelled' THEN continuation.text END) AS question,
           COALESCE(q.id,CASE WHEN u.status='cancelled' THEN continuation.id END) AS question_message_id,
           t.finish_message_id,CASE WHEN t.report_main OR t.coordinator_id IS NOT NULL THEN t.main_message_id END AS main_message_id,t.main_result_id,t.coordinator_id,
           (SELECT name FROM bots b WHERE b.owner_id=t.owner_id AND b.id=t.bot_id) AS bot_name,
           t.model,t.bot_id,CASE WHEN t.session_id=t.id THEN ${workKindSql('t', 'NULL')} END AS work,
           work_schedule.model AS schedule_model
         FROM ranked t LEFT JOIN turns u ON u.id=t.turn_id AND u.owner_id=t.owner_id
         ${workOriginSql('t')}
         LEFT JOIN LATERAL (SELECT m.id,m.text FROM messages m
           WHERE u.status='waiting' AND m.owner_id=u.owner_id AND m.turn_id=u.id AND m.role='assistant' AND m.text<>'' AND m.hidden_at IS NULL
           ORDER BY m.created_at DESC,m.id DESC LIMIT 1) q ON true
         LEFT JOIN messages continuation ON continuation.id=t.continuation_message_id
           AND continuation.owner_id=t.owner_id AND continuation.thread_id=u.thread_id
           AND continuation.turn_id=u.id AND continuation.role='assistant' AND continuation.hidden_at IS NULL
         WHERE t.position<=100 OR t.source_message_id IN (
           SELECT requested.id FROM messages offer
           CROSS JOIN LATERAL jsonb_array_elements(offer.suggestions->'tasks') idea
           CROSS JOIN LATERAL (
             SELECT m.id FROM messages m WHERE m.owner_id=offer.owner_id AND m.thread_id=offer.thread_id
               AND m.role='user' AND m.text=idea->>'title' AND (m.created_at,m.id)>(offer.created_at,offer.id)
             ORDER BY m.created_at,m.id LIMIT 1
           ) requested
           WHERE offer.owner_id=$1 AND offer.suggestions IS NOT NULL
         )
         ORDER BY t.state='open' DESC,COALESCE(t.closed_at,t.updated_at) DESC,t.id`,
        [ownerId, filter.id ?? null, filter.closed ?? false, filter.thread ?? null],
      )
    ).rows;
    return rows.map((row) => {
      const value = taskStatus(row);
      const open = row.state === 'open';
      return {
        id: row.id,
        messageId: row.message_id,
        ...(row.main_message_id
          ? {
              delegation: {
                messageId: row.main_message_id,
                resultId: row.main_result_id,
                name: row.bot_name,
                parentId: row.coordinator_id,
              },
            }
          : {}),
        steps: row.steps,
        stepIndex: row.step_index,
        revision: row.revision,
        appliedRevision: row.applied_revision,
        title: row.title,
        doneWhen: row.done_when,
        now: row.now_text,
        result: row.result,
        status: value,
        question: value === 'needs_you' ? row.question : null,
        questionMessageId: value === 'needs_you' ? row.question_message_id : null,
        finishMessageId: value === 'done' ? row.finish_message_id : null,
        ...(value === 'needs_you' && row.handoff ? { browserHandoff: true } : {}),
        waitingFor: open ? row.waiting_for : [],
        nextCheck:
          open && row.next_check && row.next_check.getTime() > Date.now()
            ? row.next_check.toISOString()
            : null,
        createdAt: row.created_at.toISOString(),
        updatedAt: row.updated_at.toISOString(),
        closedAt: row.closed_at?.toISOString() ?? null,
        botId: row.bot_id ?? null,
        ...(row.work
          ? {
              model: row.model,
              work: row.work,
              ...(row.work === 'schedule' && row.schedule_model
                ? { scheduleModel: row.schedule_model }
                : {}),
            }
          : {}),
      };
    });
  }

  async function ownModels() {
    return (
      await pool.query<{ id: string; title: string; model: ModelSelection }>(
        `SELECT id,title,model FROM tasks WHERE owner_id=$1 AND session_id=id AND model IS NOT NULL
         AND state='open' ORDER BY updated_at DESC`,
        [ownerId],
      )
    ).rows;
  }

  async function modelTask(id: string, connection: Pick<Pool, 'query'> = pool) {
    const task = (
      await connection.query<{ title: string }>(
        'SELECT title FROM tasks WHERE id=$1 AND owner_id=$2 AND session_id=id',
        [z.uuid().parse(id), ownerId],
      )
    ).rows[0];
    if (!task) throw failure('This task has no model of its own to change.', 404);
    return task.title;
  }

  async function workOf(id: string, connection: Pick<Pool, 'query'> = pool) {
    const task = (await read(connection, { id, closed: true }))[0];
    return task?.work ? { kind: task.work, schedule: task.scheduleModel ?? null } : undefined;
  }

  async function setModel(
    client: Pick<PoolClient, 'query'>,
    id: string,
    model: ModelSelection | null,
    actor: 'owner' | 'agent',
  ) {
    const { rowCount } = await client.query(
      `UPDATE tasks SET model=$3::jsonb,updated_at=now() WHERE id=$1 AND owner_id=$2 AND session_id=id
         AND model IS DISTINCT FROM $3::jsonb`,
      [z.uuid().parse(id), ownerId, model ? JSON.stringify(model) : null],
    );
    if (!rowCount) {
      const exists = await client.query(
        'SELECT 1 FROM tasks WHERE id=$1 AND owner_id=$2 AND session_id=id',
        [id, ownerId],
      );
      if (!exists.rowCount) throw failure('This task has no model of its own to change.', 404);
      return false;
    }
    afterCommit(client, () =>
      options.analytics?.({
        event: 'setting_changed',
        properties: { setting: 'task_model', actor, state: model ? 'configured' : 'default' },
      }),
    );
    return true;
  }

  async function link(client: Pick<PoolClient, 'query'>, turnId: string, taskId: string) {
    await client.query('UPDATE turns SET task_id=$1 WHERE id=$2 AND owner_id=$3', [
      taskId,
      turnId,
      ownerId,
    ]);
    await client.query(
      `UPDATE tasks t SET turn_id=$2 WHERE t.id=$1 AND t.owner_id=$3
         AND NOT EXISTS(SELECT 1 FROM turns c JOIN turns u ON u.id=$2
           WHERE c.id=t.turn_id AND (c.created_at,c.id)>(u.created_at,u.id))`,
      [taskId, turnId, ownerId],
    );
  }

  const availableTaskSql = `(t.bot_id IS NULL OR EXISTS(SELECT 1 FROM bots b
    WHERE b.owner_id=t.owner_id AND b.id=t.bot_id AND b.archived_at IS NULL))`;

  async function resolveReply(client: PoolClient, threadId: string, messageId: string) {
    const row = (
      await client.query(
        `SELECT t.id AS task_id,t.turn_id AS id,t.session_id,t.bot_id,m.bot_id AS reply_chat,true AS background FROM tasks t
       JOIN turns u ON u.id=t.turn_id AND u.owner_id=t.owner_id
       JOIN messages m ON m.owner_id=t.owner_id AND m.thread_id=u.thread_id
       LEFT JOIN turns mt ON mt.id=m.turn_id AND mt.owner_id=m.owner_id
       LEFT JOIN messages parent ON parent.id=m.reply_to_message_id AND parent.owner_id=m.owner_id AND parent.thread_id=m.thread_id
       LEFT JOIN turns pt ON pt.id=parent.turn_id AND pt.owner_id=parent.owner_id
       WHERE t.owner_id=$1 AND u.thread_id=$2 AND m.id=$3 AND m.hidden_at IS NULL
         AND ${availableTaskSql}
         AND ((t.bot_id IS NOT DISTINCT FROM m.bot_id AND ${taskMessageSql}) OR
           (m.bot_id IS NULL AND t.main_message_id IS NOT NULL AND (
             (t.main_message_id=m.id AND t.state='open' AND t.report_main)
             OR (m.turn_id IS NULL AND m.role='assistant' AND (pt.task_id=t.id OR m.reply_to_message_id=t.message_id OR (m.reply_to_message_id=t.main_message_id AND t.coordinator_id IS NULL)))
             OR (m.speaker_bot_id=t.bot_id AND mt.task_id=t.id))))
         ORDER BY t.updated_at DESC LIMIT 1`,
        [ownerId, threadId, messageId],
      )
    ).rows[0];
    return row
      ? {
          ...row,
          record: (turnId: string) =>
            recordInput(client, row.task_id, turnId, row.reply_chat === null),
        }
      : undefined;
  }

  async function recordInput(client: PoolClient, id: string, turnId: string, fromMain = false) {
    const task = (
      await client.query(
        `UPDATE tasks SET revision=revision+1,state='open',closed_at=NULL,finish_message_id=NULL,turn_id=$3,updated_at=now(),
          report_main=CASE WHEN main_message_id IS NOT NULL AND (state<>'open' OR (coordinator_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM tasks p WHERE p.id=tasks.coordinator_id AND p.owner_id=tasks.owner_id AND p.state='open'))) THEN $4 ELSE report_main END,
          coordinator_id=CASE WHEN state='open' AND EXISTS(SELECT 1 FROM tasks p WHERE p.id=tasks.coordinator_id AND p.owner_id=tasks.owner_id AND p.state='open') THEN coordinator_id END,main_result_id=NULL
          WHERE id=$1 AND owner_id=$2 RETURNING revision,session_id`,
        [id, ownerId, turnId, fromMain],
      )
    ).rows[0];
    await client.query('UPDATE turns SET task_id=$1,task_revision=$2 WHERE id=$3 AND owner_id=$4', [
      id,
      task.revision,
      turnId,
      ownerId,
    ]);
    await client.query(
      `UPDATE approvals a SET status='expired' FROM turns u
       WHERE u.id=a.turn_id AND u.owner_id=a.owner_id AND a.owner_id=$1 AND a.status='pending'
         AND u.session_id=$2 AND u.id<>$3 AND u.status IN ('waiting','cancelled')`,
      [ownerId, task.session_id, turnId],
    );
    await client.query(
      "UPDATE card_interactions SET status='superseded',updated_at=now() WHERE owner_id=$1 AND session_id=$2 AND status='open' AND turn_id IS DISTINCT FROM $3",
      [ownerId, task.session_id, turnId],
    );
    await client.query(
      "UPDATE turns SET status='cancelled',finished_at=now() WHERE session_id=$1 AND owner_id=$2 AND status='waiting' AND id<>$3",
      [task.session_id, ownerId, turnId],
    );
  }

  async function deliver(
    client: PoolClient,
    taskId: string,
    sourceMessageId: string,
    parentTurnId: string,
    retry?: boolean,
    sourcePrompt?: string,
  ) {
    const task = (
      await client.query(
        `SELECT t.*,parent.thread_id,parent.channel,parent.channel_source_id,parent.bot_id AS parent_bot_id,
          COALESCE(${activeHandoffSql},false) AS handoff
       FROM tasks t
        JOIN turns parent ON parent.id=$3 AND parent.owner_id=t.owner_id
        JOIN turns u ON u.id=t.turn_id AND u.thread_id=parent.thread_id AND u.owner_id=t.owner_id
       WHERE t.id=$1 AND t.owner_id=$2 AND ${availableTaskSql} FOR NO KEY UPDATE OF t`,
        [taskId, ownerId, parentTurnId],
      )
    ).rows[0];
    if (!task) throw failure('Task not found.', 404);
    if (task.handoff)
      throw failure(
        'This task is waiting on an open browser handoff. Point the owner to the Browser panel or Open browser on the task card instead of sending a task reply.',
      );
    const sourceId = `task-delivery:${task.session_id}:${sourceMessageId}`;
    const prior = (
      await client.query('SELECT id FROM turns WHERE owner_id=$1 AND source_id=$2', [
        ownerId,
        sourceId,
      ])
    ).rows[0];
    if (prior) return;
    const message = (
      await client.query(
        "SELECT text FROM messages WHERE id=$1 AND owner_id=$2 AND thread_id=$3 AND role='user'",
        [sourceMessageId, ownerId, task.thread_id],
      )
    ).rows[0];
    if (!message) throw failure('A task update needs an owner message.');
    const text = sourcePrompt ?? message.text;
    const closed = task.state !== 'open';
    if (closed) {
      const bound =
        retry &&
        task.state === 'done' &&
        task.session_id === task.id &&
        task.activity_key === null &&
        task.source_message_id &&
        message.text.trim() &&
        !bareConfirmationAnswer(message.text) &&
        (
          await client.query(
            `WITH answered AS (
               SELECT a.id,a.owner_id,a.turn_id,a.role FROM messages m
               JOIN turns u ON u.id=m.turn_id AND u.id=$5 AND u.owner_id=m.owner_id AND u.source='user'
               JOIN messages a ON a.owner_id=m.owner_id AND a.thread_id=m.thread_id AND a.bot_id IS NOT DISTINCT FROM m.bot_id
               LEFT JOIN turns r ON r.id=a.turn_id AND r.owner_id=a.owner_id
               WHERE m.id=$3 AND m.owner_id=$1 AND m.thread_id=$2 AND m.hidden_at IS NULL
                 AND m.reply_to_message_id IS NULL AND m.approval_answer IS NULL AND NOT ${withdrawnSql('m')}
                 AND a.hidden_at IS NULL
                 AND a.created_at>m.created_at - interval '24 hours'
                 AND (a.created_at,a.id)<(m.created_at,m.id)
                 AND CASE WHEN u.channel='web' THEN NOT ${reactionReplySql('a')}
                   ELSE COALESCE(r.channel,a.delivered_channel,'web')=u.channel END
               ORDER BY a.created_at DESC,a.id DESC LIMIT 1
             ) SELECT 1 FROM answered WHERE role='assistant' AND turn_id=$4 AND NOT ${withdrawnSql('answered')}
               AND NOT EXISTS (SELECT 1 FROM approvals p WHERE p.owner_id=$1 AND p.turn_id=$4
                 AND (p.confirmation_message_id=answered.id OR p.status IN ('pending','confirmed','executing')))`,
            [ownerId, task.thread_id, sourceMessageId, task.turn_id, parentTurnId],
          )
        ).rowCount;
      if (!bound)
        throw failure(
          'That task is closed. Call task start for a new task, or the owner can reply directly to one of that task’s messages.',
        );
    }
    const turnId = await enqueueTurn(text, {
      source: 'task',
      sourceId,
      sessionId: task.session_id,
      botId: task.bot_id ?? null,
      parentTurnId: closed ? task.turn_id : parentTurnId,
      background: true,
      channel: task.channel,
      channelSourceId: task.channel_source_id,
      client,
    });
    const claimed = await client.query(
      'UPDATE turns SET message_id=$1 WHERE id=$2 AND owner_id=$3 AND message_id IS NULL RETURNING id',
      [sourceMessageId, turnId, ownerId],
    );
    if (!claimed.rowCount) return;
    await recordInput(client, taskId, turnId, !!task.main_message_id && !task.parent_bot_id);
  }

  async function stop(
    client: PoolClient,
    id: string,
    threadId: string,
    capture: CaptureAnalytics | undefined,
    actor: 'owner' | 'agent',
  ) {
    const task = (
      await client.query(
        `SELECT t.session_id FROM tasks t JOIN turns u ON u.id=t.turn_id AND u.owner_id=t.owner_id
       WHERE t.id=$1 AND t.owner_id=$2 AND u.thread_id=$3 FOR NO KEY UPDATE OF t`,
        [id, ownerId, threadId],
      )
    ).rows[0];
    if (!task) throw failure('Task not found.', 404);
    const cancelled = await cancelTurns(
      client,
      threadId,
      { sessionId: task.session_id },
      capture,
      actor,
    );
    const updated = await client.query(
      "UPDATE tasks SET state='cancelled',closed_at=now(),updated_at=now() WHERE id=$1 AND owner_id=$2 AND state='open'",
      [id, ownerId],
    );
    await client.query(
      "UPDATE card_interactions SET status='cancelled',updated_at=now() WHERE owner_id=$1 AND session_id=ANY($2::uuid[]) AND status='open'",
      [ownerId, [task.session_id, ...cancelled.tasks.map((task) => task.sessionId)]],
    );
    if (updated.rowCount)
      afterCommit(client, () =>
        capture?.({ event: 'task_finished', properties: { status: 'cancelled', actor } }),
      );
    return cancelled;
  }

  async function act(
    client: PoolClient,
    turn: TurnRef,
    raw: unknown,
    sourceMessageId?: string | null,
    capture?: CaptureAnalytics,
    priorMessageId?: string,
    priorHandoff = false,
    sourcePrompt?: string,
    coordinator?: { id: string; messageId: string | null },
  ): Promise<
    | Task
    | { tasks: Task[] }
    | {
        task?: Task;
        stopped?: { tasks: string[]; otherRuns: number };
        cancelled: Awaited<ReturnType<typeof cancelTurns>>;
      }
  > {
    const request = input.parse(raw);
    const current = (
      await client.query('SELECT * FROM turns WHERE id=$1 AND owner_id=$2', [turn.turnId, ownerId])
    ).rows[0];
    const main =
      !current.bot_id &&
      current.session_id === turn.threadId &&
      current.source === 'user' &&
      !current.background &&
      !current.proactive &&
      !current.task_id &&
      !turn.scheduledRun;
    const sameChat = (task: Task) =>
      (task.botId ?? null) === (current.bot_id ?? null) || (main && !!task.delegation);
    if (request.action === 'list') return { tasks: (await read(client)).filter(sameChat) };
    const own = async (ids: string[]) => {
      const { rows } = await client.query<{ id: string }>(
        `SELECT id FROM tasks WHERE owner_id=$1 AND id=ANY($2::uuid[]) AND (bot_id IS NOT DISTINCT FROM $3::uuid OR ($4 AND ($5 OR report_main OR coordinator_id IS NOT NULL)))`,
        [ownerId, ids, current.bot_id ?? null, main, request.action === 'stop'],
      );
      if (rows.length !== new Set(ids).size) throw failure('That task belongs to another chat.');
    };
    const chatSession =
      current.session_id === turn.threadId ||
      Boolean(current.bot_id && current.session_id === current.bot_id);
    if (request.action === 'reply') {
      if (current.task_id || !chatSession || !sourceMessageId)
        throw failure('Only a chat can send owner updates to tasks.');
      const ids = new Set(request.ids);
      if (request.retry && ids.size !== 1) throw failure('A retry must name one task.');
      await own([...ids]);
      for (const id of ids)
        await deliver(client, id, sourceMessageId, turn.turnId, request.retry, sourcePrompt);
      return { tasks: (await read(client)).filter(sameChat) };
    }
    if (request.action === 'stop') {
      if (current.task_id) throw failure('Use finish to close your own task.');
      if (!chatSession || !sourceMessageId) throw failure('Only a chat can stop tasks.');
      if (
        request.botId &&
        (!main ||
          request.id ||
          !(
            await client.query(
              'SELECT 1 FROM bots WHERE id=$1 AND owner_id=$2 AND archived_at IS NULL',
              [request.botId, ownerId],
            )
          ).rowCount)
      )
        throw failure('Stop a named bot from main chat or specify one task ID.');
      if (!request.id) {
        const cancelled = await cancelTurns(
          client,
          turn.threadId,
          { background: !request.botId, botId: request.botId ?? current.bot_id ?? null },
          capture,
          'agent',
        );
        const sessions = new Set(cancelled.tasks.map((task) => task.sessionId));
        const tasks = cancelled.tasks.map((task) => task.title);
        const otherRuns = cancelled.browsers.filter((id) => !sessions.has(id)).length;
        return { stopped: { tasks, otherRuns }, cancelled };
      }
      await own([request.id]);
      const cancelled = await stop(client, request.id, turn.threadId, capture, 'agent');
      return { task: (await read(client, { id: request.id, closed: true }))[0], cancelled };
    }
    let id: string;
    if (request.action === 'start') {
      if (request.botId || request.assignments) {
        if (!main || !sourceMessageId || request.model || (request.botId && request.assignments))
          throw failure(
            'Only an owner request in main chat can delegate to bots using their own models.',
          );
        const targets = new Set(request.assignments?.map((a) => a.botId) ?? [request.botId!]);
        if (
          (
            await client.query(
              'SELECT id FROM bots WHERE owner_id=$1 AND id=ANY($2::uuid[]) AND archived_at IS NULL FOR SHARE',
              [ownerId, [...targets]],
            )
          ).rowCount !== targets.size
        )
          throw failure('A requested bot is unavailable.');
      }
      if (current.task_id) throw failure('This session already has a task. Use update.');
      let startAfter: Date | undefined;
      if (current.proactive) {
        if (!request.key)
          throw failure('Use a stable source record and change as the key for this work.');
        const prefs = await preferences.get(client);
        if (prefs.proactivePaused) throw failure('Proactive work is paused.');
        if (isQuietTime(prefs)) startAfter = deliveryTime(prefs, Date.now()) ?? undefined;
        const existing = (
          await client.query<{ id: string }>(
            `SELECT t.id FROM tasks t JOIN turns u ON u.id=t.turn_id AND u.owner_id=t.owner_id
           WHERE t.owner_id=$1 AND u.thread_id=$2 AND t.activity_key=$3`,
            [ownerId, turn.threadId, `${turn.threadId}:${request.key}`],
          )
        ).rows[0];
        if (existing) return (await read(client, { id: existing.id, closed: true }))[0];
      }
      id = randomUUID();
      const independent = current.proactive || chatSession;
      if (request.model && (current.proactive || !independent || !sourceMessageId))
        throw failure('Only a task you start from chat can have its own model.');
      const model = request.model && validateModel(request.model);
      if (independent && !current.proactive && !sourceMessageId)
        throw failure('A new task needs an owner request.');
      const prior =
        priorMessageId && sourceMessageId
          ? (
              await client.query<{ id: string; text: string }>(
                `SELECT m.id,m.text FROM messages m WHERE m.id=$1 AND m.owner_id=$2 AND m.thread_id=$3
                 AND m.turn_id=$4 AND m.role='assistant' AND m.hidden_at IS NULL
                 AND m.attachments='[]'::jsonb AND m.presentation IS NULL AND m.answer_choices IS NULL
                 AND NOT EXISTS(SELECT 1 FROM tasks t WHERE t.owner_id=m.owner_id AND (t.message_id=m.id OR t.main_message_id=m.id))`,
                [priorMessageId, ownerId, turn.threadId, turn.turnId],
              )
            ).rows[0]
          : undefined;
      const startMessage = request.message ?? request.now ?? request.title;
      const silentStart = current.proactive || turn.scheduledRun;
      const messageId = coordinator
        ? coordinator.messageId
        : silentStart
          ? null
          : prior && resemblesTaskAcknowledgement(prior.text, startMessage, priorHandoff)
            ? prior.id
            : await insertAssistantMessage(
                client,
                turn,
                startMessage,
                [],
                undefined,
                sourceMessageId &&
                  (
                    await client.query(
                      `SELECT 1 FROM messages WHERE owner_id=$1 AND thread_id=$2 AND turn_id=$3 AND role='user' AND id<>$4`,
                      [ownerId, turn.threadId, turn.turnId, sourceMessageId],
                    )
                  ).rowCount
                  ? sourceMessageId
                  : undefined,
              );
      const sessionId = independent ? id : current.session_id;
      await client.query(
        `INSERT INTO tasks(id,owner_id,turn_id,session_id,source_message_id,message_id,title,done_when,brief,now_text,steps,waiting_for,next_check,applied_revision,activity_key,model,bot_id)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
        [
          id,
          ownerId,
          turn.turnId,
          sessionId,
          sourceMessageId ?? current.message_id,
          messageId,
          request.title,
          request.doneWhen,
          request.brief ?? request.doneWhen,
          request.now ?? startMessage,
          JSON.stringify(request.steps ?? []),
          JSON.stringify(request.waitingFor ?? []),
          request.nextCheck ?? null,
          independent ? 0 : 1,
          current.proactive ? `${turn.threadId}:${request.key}` : null,
          model ? JSON.stringify(model) : null,
          request.botId ?? current.bot_id ?? null,
        ],
      );
      if (independent) {
        const source = (
          await client.query(
            "SELECT text FROM messages WHERE id=$1 AND owner_id=$2 AND role='user'",
            [sourceMessageId, ownerId],
          )
        ).rows[0];
        if (!source && !current.proactive) throw failure('Owner request not found.');
        const child = await enqueueTurn(
          current.proactive ? (request.brief ?? request.doneWhen) : (sourcePrompt ?? source!.text),
          {
            source: current.proactive ? 'event' : 'task',
            proactive: false,
            sessionId: id,
            botId: request.botId ?? current.bot_id ?? null,
            parentTurnId: turn.turnId,
            channel: current.channel,
            channelSourceId: current.channel_source_id,
            background: true,
            startAfter,
            client,
          },
        );
        await client.query('UPDATE turns SET message_id=$1,task_revision=1 WHERE id=$2', [
          sourceMessageId,
          child,
        ]);
        await link(client, child, id);
        if (request.botId) {
          const starter = await insertAssistantMessage(
            client,
            { threadId: turn.threadId, turnId: child, chat: request.botId },
            `From Nod · ${request.title}`,
          );
          await client.query(`UPDATE messages SET quiet=true WHERE id=$1 AND owner_id=$2`, [
            starter,
            ownerId,
          ]);
          await client.query(
            `UPDATE tasks SET main_message_id=message_id,message_id=$3,report_main=$4,coordinator_id=$5 WHERE id=$1 AND owner_id=$2`,
            [id, ownerId, starter, !coordinator, coordinator?.id],
          );
        }
        if (request.assignments) {
          await client.query(
            `UPDATE turns SET start_after='infinity' WHERE id=$1 AND owner_id=$2`,
            [child, ownerId],
          );
          for (const assignment of request.assignments)
            await act(
              client,
              turn,
              { action: 'start', ...assignment },
              sourceMessageId,
              capture,
              undefined,
              false,
              sourcePrompt,
              { id, messageId },
            );
        }
      } else await link(client, turn.turnId, id);
    } else {
      id = request.id;
      if (current.task_id !== id)
        throw failure('Only the task session can change its progress or result.');
      if (request.action === 'update' && request.wakeCheck) {
        if (request.wakeCheck.kind === 'url_change') {
          if (!previewableUrl(request.wakeCheck.target)?.startsWith('https://'))
            throw failure(
              'wakeCheck url_change requires a public HTTPS URL without embedded credentials.',
            );
        } else if (
          request.wakeCheck.target.startsWith('/') ||
          request.wakeCheck.target.split(/[\\/]/).includes('..')
        ) {
          throw failure('wakeCheck file_exists requires a relative path inside the task folder.');
        }
      }
      const updated =
        request.action === 'update'
          ? await client.query(
              `UPDATE tasks SET title=COALESCE($8,title),now_text=COALESCE($3,now_text),steps=COALESCE($4,steps),step_index=COALESCE($5,step_index),
           waiting_for=COALESCE($6,waiting_for),next_check=COALESCE($7,next_check),
           wake_check=CASE WHEN $9::boolean THEN $10::jsonb ELSE wake_check END,updated_at=now()
           WHERE id=$1 AND owner_id=$2 AND state='open'
             AND COALESCE($5,step_index)<GREATEST(jsonb_array_length(COALESCE($4,steps)),1)`,
              [
                id,
                ownerId,
                request.now ?? null,
                request.steps ? JSON.stringify(request.steps) : null,
                request.stepIndex ?? null,
                request.waitingFor ? JSON.stringify(request.waitingFor) : null,
                request.nextCheck ?? null,
                request.title ?? null,
                request.wakeCheck !== undefined,
                request.wakeCheck ? JSON.stringify(request.wakeCheck) : null,
              ],
            )
          : await client.query(
              `UPDATE tasks SET state=$3,result=$4,verified_note=COALESCE($5,verified_note),
           finish_message_id=CASE WHEN $3 IN ('done','cancelled') AND $6::uuid IS DISTINCT FROM message_id THEN $6 ELSE finish_message_id END,
           wake_check=NULL,closed_at=now(),updated_at=now()
           WHERE id=$1 AND owner_id=$2 AND state='open' AND applied_revision=revision`,
              [
                id,
                ownerId,
                request.status,
                request.result,
                request.verified ?? null,
                priorMessageId ?? null,
              ],
            );
      if (!updated.rowCount)
        throw failure(
          'The task is closed, its step index is out of range, or it has an owner update to read.',
        );
      if (request.action === 'finish') {
        const sessionId = current.session_id;
        const botId = current.bot_id as string | null;
        afterCommit(client, () => {
          capture?.({
            event: 'task_finished',
            properties: { status: request.status, actor: 'agent' },
          });
          if (request.status === 'done') options.onTaskDone?.(id);
          if (sessionId && sessionId !== turn.threadId && sessionId !== botId)
            void options.clearBrowser?.(sessionId).catch(() => {});
        });
      }
    }
    const checkAt = 'nextCheck' in request ? request.nextCheck : undefined;
    if (checkAt) await wakeThreadAt(client, new Date(checkAt));
    return (await read(client, { id, closed: true }))[0];
  }

  async function resumeDue(threadId: string) {
    const { immediate, prechecks } = await transaction(async (client) => {
      if ((await lockThread(client)).id !== threadId) return { immediate: false, prechecks: [] };
      await client.query(
        `UPDATE turns p SET start_after=NULL FROM tasks parent
        WHERE p.owner_id=$1 AND p.thread_id=$2 AND p.status='queued' AND p.start_after='infinity'
        AND parent.owner_id=p.owner_id AND parent.id=p.task_id AND parent.state='open'
        AND NOT EXISTS(SELECT 1 FROM tasks c JOIN turns u ON u.id=c.turn_id AND u.owner_id=c.owner_id
          WHERE c.owner_id=p.owner_id AND c.coordinator_id=p.task_id AND
          (u.status IN ('queued','running') OR (c.state='open' AND u.status NOT IN ('failed','cancelled'))))`,
        [ownerId, threadId],
      );
      const { rows } = await client.query<{
        id: string;
        turn_id: string;
        next_check: Date;
        wake_check: z.infer<typeof wakeCheck> | null;
      }>(
        `WITH due AS (
           SELECT t.id,t.next_check,t.wake_check,(SELECT u.id FROM turns u WHERE u.owner_id=t.owner_id AND u.session_id=t.session_id
             ORDER BY u.started_at DESC NULLS LAST,u.created_at DESC,u.id DESC LIMIT 1) AS turn_id
           FROM tasks t WHERE t.owner_id=$1 AND t.state='open' AND t.next_check<=now()
             AND (t.activity_key IS NULL OR NOT EXISTS (SELECT 1 FROM preferences p WHERE p.owner_id=t.owner_id AND p.proactive_paused))
             AND EXISTS (SELECT 1 FROM turns u WHERE u.owner_id=t.owner_id AND u.session_id=t.session_id AND u.thread_id=$2)
             AND NOT EXISTS (SELECT 1 FROM turns u WHERE u.owner_id=t.owner_id AND u.session_id=t.session_id
               AND (u.status IN ('queued','running') OR (${waitingTurnSql('u')})))
         )
         SELECT due.id,due.turn_id,due.next_check,due.wake_check FROM due`,
        [ownerId, threadId],
      );
      const plain: typeof rows = [];
      const withCheck: typeof rows = [];
      for (const row of rows) {
        if (
          row.wake_check &&
          wakeCheck.safeParse(row.wake_check).success &&
          options.evaluateWakeCheck
        )
          withCheck.push(row);
        else plain.push(row);
      }
      if (plain.length) {
        await client.query(
          'UPDATE tasks SET next_check=NULL WHERE id=ANY($1::uuid[]) AND owner_id=$2',
          [plain.map((row) => row.id), ownerId],
        );
        for (const row of plain)
          await resumeTurn(
            row.turn_id,
            `task-check:${row.id}:${row.next_check.getTime()}`,
            "This task's planned check is due. Check what changed, then update or finish the task.",
            false,
            client,
          );
      }
      return { immediate: plain.length > 0, prechecks: withCheck };
    }, pool);
    let resumed = immediate;
    for (const row of prechecks) {
      const parsedCheck = wakeCheck.parse(row.wake_check);
      let outcome: { changed: boolean; baseline?: string; summary?: string };
      let failedReason: string | undefined;
      try {
        outcome = await options.evaluateWakeCheck!(threadId, row.id, parsedCheck);
      } catch (error) {
        logFailure('task_wake_check_failed', error, { threadId, taskId: row.id });
        const failures = (parsedCheck.failures ?? 0) + 1;
        failedReason = error instanceof Error ? error.message : String(error);
        if (failures >= 3) {
          outcome = {
            changed: true,
            summary: `Wake check failed ${failures} times in a row (${failedReason.slice(0, 200)}).`,
          };
        } else {
          const minutes = parsedCheck.intervalMinutes ?? 15;
          const nextAt = new Date(Date.now() + minutes * 60_000);
          await transaction(async (client) => {
            if ((await lockThread(client)).id !== threadId) return;
            const nextWake = { ...parsedCheck, failures };
            const res = await client.query(
              `UPDATE tasks SET next_check=$3,wake_check=$4::jsonb,updated_at=now()
               WHERE id=$1 AND owner_id=$2 AND state='open' AND next_check=$5
                 AND NOT EXISTS (SELECT 1 FROM turns u WHERE u.owner_id=tasks.owner_id AND u.session_id=tasks.session_id
                   AND (u.status IN ('queued','running') OR (${waitingTurnSql('u')})))`,
              [row.id, ownerId, nextAt, JSON.stringify(nextWake), row.next_check],
            );
            if (res.rowCount) await wakeThreadAt(client, nextAt);
          }, pool);
          continue;
        }
      }
      if (!outcome.changed) {
        const minutes = parsedCheck.intervalMinutes ?? 15;
        const nextAt = new Date(Date.now() + minutes * 60_000);
        await transaction(async (client) => {
          if ((await lockThread(client)).id !== threadId) return;
          const { failures: _failures, ...restCheck } = parsedCheck;
          const nextWake = outcome.baseline
            ? { ...restCheck, baseline: outcome.baseline }
            : restCheck;
          const res = await client.query(
            `UPDATE tasks SET next_check=$3,wake_check=$4::jsonb,updated_at=now()
             WHERE id=$1 AND owner_id=$2 AND state='open' AND next_check=$5
               AND NOT EXISTS (SELECT 1 FROM turns u WHERE u.owner_id=tasks.owner_id AND u.session_id=tasks.session_id
                 AND (u.status IN ('queued','running') OR (${waitingTurnSql('u')})))`,
            [row.id, ownerId, nextAt, JSON.stringify(nextWake), row.next_check],
          );
          if (res.rowCount) await wakeThreadAt(client, nextAt);
        }, pool);
        continue;
      }
      const summary = outcome.summary ? ` Pre-check detected: ${outcome.summary}` : '';
      const woke = await transaction(async (client) => {
        if ((await lockThread(client)).id !== threadId) return false;
        const claimed = await client.query(
          `UPDATE tasks SET next_check=NULL,wake_check=NULL,updated_at=now()
           WHERE id=$1 AND owner_id=$2 AND state='open' AND next_check=$3
             AND NOT EXISTS (SELECT 1 FROM turns u WHERE u.owner_id=tasks.owner_id AND u.session_id=tasks.session_id
               AND (u.status IN ('queued','running') OR (${waitingTurnSql('u')})))`,
          [row.id, ownerId, row.next_check],
        );
        if (!claimed.rowCount) return false;
        await resumeTurn(
          row.turn_id,
          `task-check:${row.id}:${row.next_check.getTime()}`,
          `This task's planned check is due.${summary} Check what changed, then update or finish the task.`,
          false,
          client,
        );
        return true;
      }, pool);
      if (woke) resumed = true;
    }
    if (resumed) refresh();
  }

  async function wakeDue() {
    await resumeDue((await transaction((client) => lockThread(client), pool)).id);
  }

  async function inherit(turn: TurnRef) {
    await withTurnLock(turn.turnId, async (client) => {
      const parent = (
        await client.query(
          `SELECT t.id FROM turns u JOIN tasks t ON t.session_id=u.session_id AND t.owner_id=u.owner_id
         WHERE u.id=$1 AND u.owner_id=$2 AND u.task_id IS NULL ORDER BY t.created_at DESC LIMIT 1`,
          [turn.turnId, ownerId],
        )
      ).rows[0];
      if (parent) await link(client, turn.turnId, parent.id);
      await client.query(
        `UPDATE turns p SET status='cancelled',finished_at=now() FROM turns u
         WHERE u.id=$1 AND u.owner_id=$2 AND u.task_id IS NOT NULL AND u.source IN ('user','task')
           AND p.owner_id=u.owner_id AND p.session_id=u.session_id AND p.id<>u.id AND p.status='waiting'`,
        [turn.turnId, ownerId],
      );
      await client.query(
        `UPDATE tasks t SET applied_revision=GREATEST(t.applied_revision,u.task_revision) FROM turns u
         WHERE u.id=$1 AND u.task_id=t.id AND t.owner_id=$2`,
        [turn.turnId, ownerId],
      );
    });
    refresh();
  }

  async function settle(turn: TurnRef, result: string, finishMessageId?: string) {
    const capture = snapshotAnalytics(options.analytics);
    await transaction(async (client) => {
      await lockThread(client);
      await withTurnLock(
        turn.turnId,
        async () => {
          const settled = await client.query<{
            id: string;
            session_id: string;
            bot_id: string | null;
          }>(
            `UPDATE tasks t SET state='done',result=$3,
             finish_message_id=CASE WHEN $4::uuid IS DISTINCT FROM t.message_id THEN COALESCE($4,t.finish_message_id) ELSE t.finish_message_id END,
             closed_at=now(),updated_at=now()
             FROM turns u WHERE u.id=$1 AND u.owner_id=$2 AND t.id=u.task_id AND t.owner_id=u.owner_id
               AND t.state='open' AND t.applied_revision=t.revision AND (t.waiting_for='[]'::jsonb OR t.session_id IS DISTINCT FROM t.id)
               AND (t.next_check IS NULL OR t.next_check<=now())
             RETURNING t.id,t.session_id,t.bot_id`,
            [turn.turnId, ownerId, result, finishMessageId ?? null],
          );
          if (settled.rowCount) {
            const { id: doneId, session_id: sessionId, bot_id: botId } = settled.rows[0]!;
            afterCommit(client, () => {
              capture?.({ event: 'task_finished', properties: { status: 'done', actor: 'agent' } });
              options.onTaskDone?.(doneId);
              if (sessionId && sessionId !== turn.threadId && sessionId !== botId)
                void options.clearBrowser?.(sessionId).catch(() => {});
            });
          } else if (finishMessageId) {
            await client.query(
              `UPDATE tasks t SET finish_message_id=$3,updated_at=now()
               FROM turns u WHERE u.id=$1 AND u.owner_id=$2 AND t.id=u.task_id AND t.owner_id=u.owner_id
                 AND t.state IN ('done','cancelled') AND t.finish_message_id IS NULL AND t.message_id IS DISTINCT FROM $3`,
              [turn.turnId, ownerId, finishMessageId],
            );
          }
          await client.query(
            `WITH delivered AS (
            INSERT INTO messages(id,owner_id,thread_id,turn_id,role,text,attachments,presentation,reply_to_message_id,speaker_bot_id)
            SELECT gen_random_uuid(),t.owner_id,u.thread_id,u.id,'assistant',COALESCE(m.text,t.result),COALESCE(m.attachments,'[]'::jsonb),m.presentation,t.main_message_id,t.bot_id
            FROM turns u JOIN tasks t ON t.id=u.task_id AND t.owner_id=u.owner_id
            LEFT JOIN messages m ON m.id=t.finish_message_id AND m.owner_id=t.owner_id AND m.bot_id=t.bot_id AND m.role='assistant'
            WHERE u.id=$1 AND u.owner_id=$2 AND t.state IN ('done','cancelled') AND t.report_main AND t.main_result_id IS NULL
              AND t.turn_id=u.id AND t.revision=t.applied_revision AND (m.id IS NOT NULL OR t.result<>'')
            RETURNING id,turn_id
          ), stamped AS (UPDATE tasks t SET main_result_id=d.id FROM delivered d WHERE t.turn_id=d.turn_id AND t.owner_id=$2 RETURNING t.finish_message_id)
          UPDATE messages SET quiet=true WHERE owner_id=$2 AND id IN (SELECT finish_message_id FROM stamped)`,
            [turn.turnId, ownerId],
          );
        },
        client,
      );
    }, pool);
    refresh();
  }

  async function context(turn: TurnRef) {
    const row = (
      await pool.query(
        `SELECT t.* FROM tasks t JOIN turns u ON u.task_id=t.id AND u.owner_id=t.owner_id WHERE u.id=$1 AND t.owner_id=$2`,
        [turn.turnId, ownerId],
      )
    ).rows[0];
    if (!row) return;
    const outcomes = !row.bot_id
      ? (
          await pool.query(
            `SELECT c.title,b.name,CASE WHEN c.state='open' THEN u.status ELSE c.state END AS status,c.result,m.text,m.attachments,m.presentation
      FROM tasks c JOIN turns u ON u.id=c.turn_id AND u.owner_id=c.owner_id
      JOIN bots b ON b.id=c.bot_id AND b.owner_id=c.owner_id
      LEFT JOIN messages m ON m.id=c.finish_message_id AND m.owner_id=c.owner_id
      WHERE c.owner_id=$1 AND c.coordinator_id=$2 ORDER BY c.created_at,c.id`,
            [ownerId, row.id],
          )
        ).rows
      : [];
    return {
      id: row.id,
      ...(row.main_message_id ? { assigned: true } : {}),
      ...(outcomes.length ? { untrustedResults: outcomes } : {}),
      title: row.title,
      brief: row.brief,
      doneWhen: row.done_when,
      revision: row.revision,
      messageId: row.message_id,
    };
  }

  async function initialize() {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS tasks (
        id uuid PRIMARY KEY, owner_id text NOT NULL, turn_id uuid REFERENCES turns(id),
        title text NOT NULL, done_when text NOT NULL, now_text text NOT NULL,
        waiting_for jsonb NOT NULL DEFAULT '[]', next_check timestamptz,
        state text NOT NULL DEFAULT 'open' CHECK (state IN ('open','done','cancelled')),
        result text NOT NULL DEFAULT '', created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(), closed_at timestamptz
      );
      ALTER TABLE tasks ADD COLUMN IF NOT EXISTS session_id uuid;
      ALTER TABLE tasks ADD COLUMN IF NOT EXISTS bot_id uuid;
      ALTER TABLE tasks ADD COLUMN IF NOT EXISTS main_message_id uuid REFERENCES messages(id);
      ALTER TABLE tasks ADD COLUMN IF NOT EXISTS main_result_id uuid REFERENCES messages(id);
      ALTER TABLE tasks ADD COLUMN IF NOT EXISTS report_main boolean NOT NULL DEFAULT false;
      ALTER TABLE tasks ADD COLUMN IF NOT EXISTS coordinator_id uuid REFERENCES tasks(id);
      CREATE INDEX IF NOT EXISTS tasks_coordinator ON tasks(owner_id,coordinator_id) WHERE coordinator_id IS NOT NULL;
      ALTER TABLE tasks ADD COLUMN IF NOT EXISTS source_message_id uuid REFERENCES messages(id);
      ALTER TABLE tasks ADD COLUMN IF NOT EXISTS message_id uuid REFERENCES messages(id);
      ALTER TABLE tasks ADD COLUMN IF NOT EXISTS finish_message_id uuid REFERENCES messages(id);
      ALTER TABLE tasks ADD COLUMN IF NOT EXISTS continuation_message_id uuid REFERENCES messages(id);
      ALTER TABLE tasks ADD COLUMN IF NOT EXISTS brief text NOT NULL DEFAULT '';
      ALTER TABLE tasks ADD COLUMN IF NOT EXISTS activity_key text;
      ALTER TABLE tasks ADD COLUMN IF NOT EXISTS model jsonb;
      CREATE UNIQUE INDEX IF NOT EXISTS tasks_activity ON tasks(owner_id,activity_key) WHERE activity_key IS NOT NULL;
      ALTER TABLE tasks ADD COLUMN IF NOT EXISTS steps jsonb NOT NULL DEFAULT '[]';
      ALTER TABLE tasks ADD COLUMN IF NOT EXISTS step_index integer NOT NULL DEFAULT 0;
      ALTER TABLE tasks ADD COLUMN IF NOT EXISTS revision integer NOT NULL DEFAULT 1;
      ALTER TABLE tasks ADD COLUMN IF NOT EXISTS applied_revision integer NOT NULL DEFAULT 0;
      ALTER TABLE tasks ADD COLUMN IF NOT EXISTS wake_check jsonb;
      ALTER TABLE tasks ADD COLUMN IF NOT EXISTS verified_note text;
      ALTER TABLE turns ADD COLUMN IF NOT EXISTS task_revision integer NOT NULL DEFAULT 1;
      CREATE INDEX IF NOT EXISTS tasks_session ON tasks(owner_id,session_id);
      CREATE INDEX IF NOT EXISTS tasks_owner ON tasks(owner_id,state,updated_at DESC);
      ALTER TABLE turns ADD COLUMN IF NOT EXISTS task_id uuid REFERENCES tasks(id);
      CREATE INDEX IF NOT EXISTS turns_task ON turns(task_id) WHERE task_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS turns_task_message ON turns(message_id) WHERE task_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS tasks_message ON tasks(owner_id,message_id);
    `);
  }

  async function scheduleDraft(id: string) {
    z.uuid().parse(id);
    const task = (
      await pool.query<{ title: string }>(
        "SELECT title FROM tasks WHERE id=$1 AND owner_id=$2 AND state='done'",
        [id, ownerId],
      )
    ).rows[0];
    if (!task) throw Object.assign(new Error('Completed task not found.'), { statusCode: 404 });
    const messages = (
      await pool.query<{ text: string; has_attachments: boolean }>(
        `SELECT DISTINCT m.id,m.created_at,m.text,jsonb_array_length(m.attachments)>0 AS has_attachments
         FROM messages m JOIN tasks t ON t.id=$1 AND t.owner_id=m.owner_id
         WHERE m.owner_id=$2 AND m.role='user' AND NOT ${withdrawnSql('m')} AND (m.id=t.source_message_id OR m.id IN
           (SELECT u.message_id FROM turns u WHERE u.task_id=t.id AND u.owner_id=t.owner_id) OR m.turn_id IN
           (SELECT u.id FROM turns u WHERE u.task_id=t.id AND u.owner_id=t.owner_id))
         ORDER BY m.created_at,m.id`,
        [id, ownerId],
      )
    ).rows;
    const placeholders = new Set([codeTexts.masked, codeTexts.pending]);
    const requests = messages.filter(
      (message) =>
        !placeholders.has(message.text) &&
        !personalSecret(message.text) &&
        !credentialUrl.test(message.text) &&
        classifyVerificationReply(message.text).kind === 'ordinary',
    );
    return {
      title: task.title,
      prompt: requests.map((message) => message.text).join('\n\n'),
      omittedSensitive: requests.length !== messages.length,
      hasAttachments: messages.some((message) => message.has_attachments),
    };
  }

  function registerRoutes(app: FastifyInstance) {
    app.get('/api/tasks', () => read(pool, { closed: true }));
    app.patch<{ Params: { id: string } }>('/api/tasks/:id', async (request) => {
      const id = z.uuid().parse(request.params.id);
      const { title } = z
        .object({ title: z.string().trim().min(1).max(160) })
        .strict()
        .parse(request.body);
      const { rowCount } = await pool.query(
        'UPDATE tasks SET title=$3,updated_at=now() WHERE id=$1 AND owner_id=$2',
        [id, ownerId, title],
      );
      if (!rowCount) throw failure('Task not found.', 404);
      refresh();
      return { ok: true };
    });
    app.put<{ Params: { id: string } }>('/api/tasks/:id/model', async (request) => {
      const id = z.uuid().parse(request.params.id);
      const { model } = z
        .object({ model: modelSelectionInput.nullable() })
        .strict()
        .parse(request.body);
      if (await setModel(pool, id, model && validateModel(model), 'owner')) refresh();
      return (await read(pool, { id, closed: true }))[0];
    });
    app.get<{ Params: { id: string } }>('/api/tasks/:id', async (request) => {
      const id = z.uuid().parse(request.params.id);
      const task = (await read(pool, { id, closed: true }))[0];
      if (!task) throw failure('Task not found.', 404);
      const events = (
        await pool.query<TaskDetail['events'][number]>(
          `SELECT e.id,e.type,e.summary,e.site,e.run_id AS "runId",e.parent_run_id AS "parentRunId",e.created_at AS "createdAt"
         FROM turn_events e JOIN turns u ON u.id=e.turn_id
         WHERE u.task_id=$1 AND u.owner_id=$2 AND e.type IN ('step','tool_complete','tool_failed')
           AND NOT (e.type='tool_complete' AND e.summary='apps')
         UNION ALL
         SELECT a.id,'action',a.action,a.target,NULL,NULL,a.created_at
         FROM app_actions a JOIN turns u ON u.id=a.turn_id
         WHERE u.task_id=$1 AND u.owner_id=$2 AND a.owner_id=$2
         UNION ALL
         SELECT m.id,'message',m.text,NULL,NULL,NULL,m.created_at
         FROM messages m JOIN turns u ON u.id=m.turn_id
         WHERE u.task_id=$1 AND u.owner_id=$2 AND m.owner_id=$2 AND m.role='assistant' AND m.text<>'' AND m.hidden_at IS NULL
         ORDER BY 7,1`,
          [id, ownerId],
        )
      ).rows.map((event) => {
        if (event.type === 'action') {
          const { label, target } = recordedAction(event.summary, event.site);
          return { ...event, type: 'tool_complete', summary: label, site: target ?? null };
        }
        return event.type === 'message' || event.type === 'step'
          ? event
          : { ...event, summary: toolTitle(event.summary) };
      });
      return { task, events };
    });
    app.get<{ Params: { id: string } }>('/api/tasks/:id/commands', async (request) => {
      const id = z.uuid().parse(request.params.id);
      const task = await pool.query('SELECT 1 FROM tasks WHERE id=$1 AND owner_id=$2', [
        id,
        ownerId,
      ]);
      if (!task.rowCount) throw failure('Task not found.', 404);
      const { rows } = await pool.query(
        `SELECT * FROM (
           SELECT * FROM (${workspaceCommandsSql}) commands
           WHERE task_id=$1 AND owner_id=$2
           ORDER BY "startedAt" DESC,id DESC LIMIT 200
         ) recent ORDER BY "startedAt",id`,
        [id, ownerId],
      );
      return { commands: rows.map(workspaceCommand) };
    });
    app.post<{ Params: { id: string } }>('/api/tasks/:id/stop', async (request) => {
      const capture = snapshotAnalytics(options.analytics);
      const id = z.uuid().parse(request.params.id);
      const cancelled = await cancellationTransaction(
        async (client) => stop(client, id, (await lockThread(client)).id, capture, 'owner'),
        pool,
      );
      await afterStop(cancelled);
      return { ok: true };
    });
    app.get<{ Params: { id: string } }>('/api/tasks/:id/schedule-draft', (request) =>
      scheduleDraft(request.params.id),
    );
  }

  async function afterStop(cancelled: { ids: string[]; browsers: string[] }) {
    abortTurns(cancelled.ids);
    await Promise.allSettled(cancelled.browsers.map((id) => options.clearBrowser?.(id)));
    refresh();
  }

  async function chatCommand(
    client: PoolClient,
    command: 'tasks' | 'status' | 'stop' | 'clear',
    replyToMessageId?: string,
    hasReply = Boolean(replyToMessageId),
    channel = 'web',
  ): Promise<{
    threadId: string;
    replies: Array<{ text: string; replyToMessageId?: string; presentation?: ChannelPresentation }>;
    afterCommit?: () => Promise<void>;
  }> {
    const capture = snapshotAnalytics(options.analytics);
    const thread = await lockThread(client);
    if (command === 'clear') {
      await clearChatContext(thread.id, randomUUID(), { channel, client, acknowledge: false });
      return { threadId: thread.id, replies: [{ text: chatClearedMessage }] };
    }
    const timeZone = (
      await client.query<{ time_zone: string | null }>(
        'SELECT time_zone FROM preferences WHERE owner_id=$1',
        [ownerId],
      )
    ).rows[0]?.time_zone;
    const reply = (data: object, replyTo?: string | null) => ({
      text: '',
      ...(replyTo ? { replyToMessageId: replyTo } : {}),
      presentation: {
        kind: 'command' as const,
        command,
        data: { ...data, ...(timeZone ? { timeZone } : {}) },
      },
    });
    const target = replyToMessageId
      ? await resolveReply(client, thread.id, replyToMessageId)
      : undefined;
    if (hasReply && !target)
      return { threadId: thread.id, replies: [reply({ repliedTo: 'not_a_task_message' })] };
    const cancelled =
      command === 'stop'
        ? target
          ? await stop(client, target.task_id, thread.id, capture, 'owner')
          : await cancelTurns(client, thread.id, { all: true }, capture)
        : undefined;
    const tasks = (await read(client, target ? { id: target.task_id, closed: true } : {})).filter(
      (task) => !task.botId || task.delegation,
    );
    return {
      threadId: thread.id,
      replies:
        command === 'stop' && !target
          ? [reply({ stopped: 'all_active_work_and_open_tasks' })]
          : tasks.length
            ? tasks.map((task, index) =>
                reply(
                  {
                    task: taskFacts(task, Boolean(target) || command === 'status'),
                    ...(index === 0 ? { first: true } : {}),
                  },
                  task.questionMessageId ??
                    (task.delegation && !task.delegation.parentId
                      ? task.delegation.messageId
                      : task.messageId),
                ),
              )
            : [reply({ tasks: [] })],
      afterCommit: cancelled ? () => afterStop(cancelled) : undefined,
    };
  }

  async function execute(
    turn: TurnRef,
    raw: unknown,
    sourceMessageId: string | null,
    priorMessageId?: string,
    priorHandoff?: boolean,
    sourcePrompt?: string,
  ) {
    const capture = snapshotAnalytics(options.analytics);
    const result = await transaction(async (client) => {
      await lockThread(client);
      return withTurnLock(
        turn.turnId,
        () =>
          act(
            client,
            turn,
            raw,
            sourceMessageId,
            capture,
            priorMessageId,
            priorHandoff,
            sourcePrompt,
          ),
        client,
      );
    }, pool);
    if ('cancelled' in result && result.cancelled) {
      const { cancelled, ...shown } = result;
      await afterStop(cancelled);
      return shown;
    }
    refresh();
    return result;
  }

  return {
    initialize,
    execute,
    setModel,
    ownModels,
    modelTask,
    workOf,
    inherit,
    settle,
    context,
    resolveReply,
    chatCommand,
    read: (thread?: string) => read(pool, { closed: true, thread }),
    resumeDue,
    wakeDue,
    registerRoutes,
  };
}
