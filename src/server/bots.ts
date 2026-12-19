import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import {
  botAvatarSchema,
  botGreetingLimit,
  botInstructionsLimit,
  botJobLimit,
  botName,
  botNameLimit,
  botOpenSources,
  type BotOpenSource,
  type Bot,
  avatarUpload,
  type BotStatus,
} from '../shared/bots.ts';
import { pickBotClayAvatar } from '../shared/clay-avatar.ts';
import { plainText } from '../shared/plain-text.ts';
import type { ModelSelection } from '../shared/models.ts';
import { modelSelectionInput } from './models.ts';
import { activeThreadSql } from './history.ts';
import { cancellationTransaction } from './db.ts';
import { afterCommit, transaction } from './transaction.ts';
import { activeThread, cancelTurns, lockThread } from './thread.ts';
import { waitingTurnSql } from './turn-chain.ts';
import { refresh } from './events.ts';
import { localArtifacts } from './artifacts.ts';
import { logFailure } from './failure-log.ts';
import { snapshotAnalytics, type CaptureAnalytics } from './analytics.ts';

type Queryable = Pick<PoolClient, 'query'>;

export const botChange = z
  .object({
    name: z.string().optional(),
    job: z.string().trim().max(botJobLimit).optional(),
    instructions: z.string().trim().max(botInstructionsLimit).optional(),
    avatar: botAvatarSchema.optional(),
    model: modelSelectionInput.optional(),
  })
  .strict();

export const botAction = z
  .object({
    id: z.uuid(),
    name: z.string().optional(),
    job: z.string().trim().max(botJobLimit).optional(),
    instructions: z.string().trim().max(botInstructionsLimit).optional(),
    model: modelSelectionInput.optional(),
  })
  .strict();

export const botCreate = z
  .object({
    name: z.string(),
    job: z.string().trim().min(1).max(botJobLimit),
    instructions: z.string().trim().max(botInstructionsLimit).optional(),
    greeting: z.string().trim().min(1).max(botGreetingLimit).optional(),
    model: modelSelectionInput.optional(),
  })
  .strict();

export const botDelete = z.object({ id: z.uuid() }).strict();

type BotChange = z.infer<typeof botChange>;

function failure(message: string, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode, notRun: true });
}

const statusOf = (status: string | null): BotStatus =>
  status === 'queued' || status === 'running'
    ? 'working'
    : status === 'waiting'
      ? 'needs_you'
      : status === 'failed'
        ? 'failed'
        : 'idle';

const setup = (job: string, instructions: string) => ({
  job: job.trim() !== '',
  instructions: (!instructions.trim()
    ? 'none'
    : instructions.trim().length < 200
      ? 'short'
      : 'long') as 'none' | 'short' | 'long',
});

const ageOf = (created: Date) => {
  const hours = (Date.now() - created.getTime()) / 3_600_000;
  return hours < 1
    ? 'under_hour'
    : hours < 24
      ? 'under_day'
      : hours < 168
        ? 'under_week'
        : 'week_or_more';
};

const turnsOf = (count: number) =>
  count === 0 ? 'none' : count < 3 ? 'one_to_two' : count < 10 ? 'three_to_nine' : 'ten_or_more';

const line = (text: string, limit: number) => {
  const flat = plainText(text.slice(0, 4000));
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat;
};

export function createBots(options: {
  pool: Pool;
  ownerId: string;
  validateModel?: (choice: ModelSelection) => void;
  nodModel?: () => ModelSelection | null;
  clearBrowser?: (id: string) => Promise<unknown>;
  removeSchedule?: (id: string) => Promise<unknown>;
  retireWorkspace?: (bot: { id: string; uid: number }) => Promise<unknown>;
  offerThemes?: (id: string) => void;
  createSignalGroup?: (input: { name: string }) => Promise<string | undefined>;
  analytics?: CaptureAnalytics;
}) {
  const { pool, ownerId } = options;

  const groupCreations = new Set<string>();
  function ensureSignalGroup(id: string) {
    const createSignalGroup = options.createSignalGroup;
    if (!createSignalGroup || groupCreations.has(id)) return;
    groupCreations.add(id);
    void (async () => {
      const bot = (
        await pool.query<{ name: string }>(
          'SELECT name FROM bots WHERE id=$1 AND owner_id=$2 AND group_id IS NULL AND archived_at IS NULL',
          [id, ownerId],
        )
      ).rows[0];
      if (!bot) return;
      const groupId = await createSignalGroup({ name: bot.name });
      if (!groupId) return;
      await pool.query(
        'UPDATE bots SET group_id=$2,updated_at=now() WHERE id=$1 AND owner_id=$3 AND group_id IS NULL',
        [id, groupId, ownerId],
      );
      refresh();
    })()
      .catch((cause) => logFailure('bot_signal_group_failed', cause))
      .finally(() => groupCreations.delete(id));
  }

  async function list(db: Queryable = pool, id?: string): Promise<Bot[]> {
    const { rows } = await db.query<{
      id: string;
      name: string;
      job: string;
      instructions: string;
      avatar: string;
      model: ModelSelection;
      created_at: Date;
      group_id: string | null;
      status: string | null;
      question: string | null;
      last_role: string | null;
      last_text: string | null;
      last_at: Date | null;
      latest_id: string | null;
      latest_at: Date | null;
    }>(
      `SELECT b.id,b.name,b.job,b.instructions,b.avatar,b.model,b.created_at,b.group_id,t.status,q.text AS question,
         last.role AS last_role,last.text AS last_text,last.created_at AS last_at,latest.id AS latest_id,latest.created_at AS latest_at
       FROM bots b
       LEFT JOIN LATERAL (SELECT u.id,u.status FROM turns u WHERE u.owner_id=b.owner_id AND u.bot_id=b.id
         ORDER BY CASE WHEN ${waitingTurnSql('u')} THEN 0 WHEN u.status='running' THEN 1 ELSE 2 END,
           u.created_at DESC,u.id DESC LIMIT 1) t ON true
       LEFT JOIN LATERAL (SELECT m.text FROM messages m WHERE t.status='waiting' AND m.owner_id=b.owner_id
         AND m.turn_id=t.id AND m.role='assistant' AND m.hidden_at IS NULL AND m.text<>''
         ORDER BY m.created_at DESC,m.id DESC LIMIT 1) q ON true
       LEFT JOIN LATERAL (SELECT m.role,m.text,m.created_at FROM messages m WHERE m.owner_id=b.owner_id AND m.bot_id=b.id
         AND m.hidden_at IS NULL AND m.text<>'' AND ${activeThreadSql('m')}
         ORDER BY m.created_at DESC,m.id DESC LIMIT 1) last ON true
       LEFT JOIN LATERAL (SELECT m.id,m.created_at FROM messages m WHERE m.owner_id=b.owner_id AND m.bot_id=b.id
         AND m.role='assistant' AND NOT m.quiet AND m.hidden_at IS NULL AND ${activeThreadSql('m')}
         ORDER BY m.created_at DESC,m.id DESC LIMIT 1) latest ON true
       WHERE b.owner_id=$1 AND b.archived_at IS NULL AND ($2::uuid IS NULL OR b.id=$2)
       ORDER BY COALESCE(last.created_at,b.created_at) DESC,b.id`,
      [ownerId, id ?? null],
    );
    return rows.map((row) => {
      const status = statusOf(row.status);
      return {
        id: row.id,
        name: row.name,
        job: row.job,
        instructions: row.instructions,
        avatar: row.avatar,
        model: row.model,
        createdAt: row.created_at.toISOString(),
        status,
        groupId: row.group_id,
        question: status === 'needs_you' && row.question ? line(row.question, 400) : null,
        lastMessage: row.last_text
          ? {
              from: row.last_role === 'user' ? 'owner' : 'bot',
              text: line(row.last_text, 200),
              at: (row.last_at ?? row.created_at).toISOString(),
            }
          : null,
        latestReply:
          row.latest_id && row.latest_at
            ? { id: row.latest_id, at: row.latest_at.toISOString() }
            : null,
      };
    });
  }

  async function get(db: Queryable, id: string) {
    const bot = (await list(db, id))[0];
    if (!bot) throw failure('This bot was removed.', 404);
    return bot;
  }

  async function freeName(db: Queryable, wanted: string, except?: string) {
    const name = botName(wanted);
    if (!name) throw failure(`A bot's name needs 1 to ${botNameLimit} characters.`);
    const taken = (
      await db.query<{ name: string }>(
        `SELECT name FROM bots WHERE owner_id=$1 AND archived_at IS NULL AND lower(name)=lower($2)
           AND id IS DISTINCT FROM $3::uuid`,
        [ownerId, name, except ?? null],
      )
    ).rows[0];
    if (taken || name.toLowerCase() === 'nod')
      throw failure(`${taken?.name ?? 'Nod'} is already taken. Pick another name.`, 409);
    return name;
  }

  async function keepAvatar(client: PoolClient, avatar: string) {
    const upload = avatarUpload(avatar);
    if (!upload) return;
    const image = (
      await client.query<{ mime_type: string }>(
        'SELECT mime_type FROM artifacts WHERE id=$1 AND owner_id=$2 AND deleting_at IS NULL',
        [upload, ownerId],
      )
    ).rows[0];
    if (!/^image\/(png|jpeg|webp)$/.test(image?.mime_type ?? ''))
      throw failure('Choose a PNG, JPG or WebP image for the avatar.');
    await localArtifacts.retainArtifacts([upload], client);
  }

  function checkModel(model: ModelSelection) {
    try {
      options.validateModel?.(model);
    } catch (error) {
      throw Object.assign(error instanceof Error ? error : new Error(String(error)), {
        notRun: true,
      });
    }
  }

  async function create(
    client: PoolClient,
    profile: {
      name: string;
      job?: string;
      instructions?: string;
      greeting?: string;
      avatar?: string;
      model?: ModelSelection;
    },
    source?: BotOpenSource | 'chat',
  ) {
    const capture = snapshotAnalytics(options.analytics);
    const name = await freeName(client, profile.name);
    let avatar = profile.avatar;
    if (avatar === undefined) {
      const used = (
        await client.query<{ avatar: string }>(
          'SELECT avatar FROM bots WHERE owner_id=$1 AND archived_at IS NULL',
          [ownerId],
        )
      ).rows;
      avatar = pickBotClayAvatar(used.map((row) => row.avatar));
    } else await keepAvatar(client, avatar);
    const model = profile.model ?? options.nodModel?.();
    if (!model) throw failure('Connect a model in Settings before you add a bot.', 409);
    checkModel(model);
    const id = randomUUID();
    await client.query(
      `INSERT INTO bots(id,owner_id,name,job,instructions,avatar,model,uid)
       VALUES($1,$2,$3,$4,$5,$6,$7,(SELECT COALESCE(max(uid),99999)+1 FROM bots WHERE owner_id=$2))`,
      [
        id,
        ownerId,
        name,
        profile.job ?? '',
        profile.instructions ?? '',
        avatar,
        JSON.stringify(model),
      ],
    );
    const thread = await activeThread(client, ownerId);
    const job = profile.job?.trim() ?? '';
    const greeting =
      profile.greeting?.trim() ||
      (job
        ? `Hi, I’m ${name} — ${job.replace(/[.!?]+$/u, '')}. Want me to run a first check or adjust anything?`
        : `Hi, I’m ${name}. What can I take off your plate?`);
    await client.query(
      `INSERT INTO messages(id,owner_id,role,text,thread_id,bot_id,created_at)
       VALUES($1,$2,'assistant',$3,$4,$5,clock_timestamp())`,
      [randomUUID(), ownerId, greeting, thread.id, id],
    );
    afterCommit(client, () =>
      capture?.({
        event: 'bot_created',
        properties: {
          ...(source ? { source } : {}),
          ...setup(profile.job ?? '', profile.instructions ?? ''),
        },
      }),
    );
    afterCommit(client, () => ensureSignalGroup(id));
    return id;
  }

  async function update(client: PoolClient, id: string, change: BotChange) {
    const current = await client.query(
      'SELECT 1 FROM bots WHERE id=$1 AND owner_id=$2 AND archived_at IS NULL FOR UPDATE',
      [id, ownerId],
    );
    if (!current.rowCount) throw failure('This bot was removed.', 404);
    const name = change.name === undefined ? undefined : await freeName(client, change.name, id);
    if (change.avatar) await keepAvatar(client, change.avatar);
    if (change.model) checkModel(change.model);
    await client.query(
      `UPDATE bots SET name=COALESCE($3,name),job=COALESCE($4,job),instructions=COALESCE($5,instructions),
         avatar=COALESCE($6,avatar),model=COALESCE($7::jsonb,model),updated_at=now()
       WHERE id=$1 AND owner_id=$2`,
      [
        id,
        ownerId,
        name ?? null,
        change.job ?? null,
        change.instructions ?? null,
        change.avatar ?? null,
        change.model ? JSON.stringify(change.model) : null,
      ],
    );
  }

  async function remove(client: PoolClient, threadId: string, id: string, actor: 'user' | 'agent') {
    const capture = snapshotAnalytics(options.analytics);
    const current = (
      await client.query<{ created_at: Date; turns: number }>(
        `SELECT b.created_at,(SELECT count(*)::int FROM turns t WHERE t.owner_id=b.owner_id AND t.bot_id=b.id) AS turns
         FROM bots b WHERE b.id=$1 AND b.owner_id=$2 AND b.archived_at IS NULL`,
        [id, ownerId],
      )
    ).rows[0];
    if (!current) throw failure('This bot was already removed.', 404);
    const { browsers } = await cancelTurns(client, threadId, { botId: id });
    await client.query(
      'UPDATE bots SET archived_at=now(),updated_at=now() WHERE id=$1 AND owner_id=$2',
      [id, ownerId],
    );
    await client.query(
      "UPDATE tasks SET state='cancelled',closed_at=now(),updated_at=now() WHERE bot_id=$1 AND owner_id=$2 AND state='open'",
      [id, ownerId],
    );
    await client.query(
      'UPDATE schedules SET enabled=false,revision=revision+1 WHERE bot_id=$1 AND owner_id=$2',
      [id, ownerId],
    );
    await client.query(
      `UPDATE approvals a SET status='expired' FROM turns u
       WHERE u.id=a.turn_id AND u.owner_id=a.owner_id AND a.owner_id=$2 AND u.bot_id=$1 AND a.status='pending'`,
      [id, ownerId],
    );
    afterCommit(client, () => {
      capture?.({
        event: 'bot_deleted',
        properties: { actor, age: ageOf(current.created_at), turns: turnsOf(current.turns) },
      });
      for (const browser of browsers.filter((item) => item !== id))
        void options
          .clearBrowser?.(browser)
          ?.catch((error) => logFailure('bot_retire_failed', error));
      void retire().catch((error) => logFailure('bot_retire_failed', error));
    });
  }

  async function retire() {
    const { rows } = await pool.query<{ id: string; uid: number }>(
      'SELECT id,uid FROM bots WHERE owner_id=$1 AND archived_at IS NOT NULL AND retired_at IS NULL',
      [ownerId],
    );
    for (const bot of rows)
      try {
        const schedules = await pool.query<{ id: string }>(
          'SELECT id FROM schedules WHERE owner_id=$1 AND bot_id=$2',
          [ownerId, bot.id],
        );
        for (const schedule of schedules.rows) await options.removeSchedule?.(schedule.id);
        await options.retireWorkspace?.(bot);
        await options.clearBrowser?.(bot.id);
        await pool.query('UPDATE bots SET retired_at=now() WHERE id=$1 AND owner_id=$2', [
          bot.id,
          ownerId,
        ]);
      } catch (error) {
        logFailure('bot_retire_failed', error);
      }
  }

  function registerRoutes(app: FastifyInstance) {
    app.post('/api/bots', async (request) => {
      const profile = z
        .object({
          name: z.string(),
          avatar: botAvatarSchema.optional(),
          model: modelSelectionInput.optional(),
          source: z.enum(botOpenSources).optional(),
        })
        .strict()
        .parse(request.body ?? {});
      const { source, ...rest } = profile;
      const id = await transaction(async (client) => {
        await lockThread(client, ownerId);
        return create(client, rest, source);
      }, pool);
      refresh();
      options.offerThemes?.(id);
      return get(pool, id);
    });
    app.patch<{ Params: { id: string } }>('/api/bots/:id', async (request) => {
      const id = z.uuid().parse(request.params.id);
      const change = botChange.parse(request.body);
      await transaction(async (client) => {
        await lockThread(client, ownerId);
        await update(client, id, change);
      }, pool);
      refresh();
      return get(pool, id);
    });
    app.delete<{ Params: { id: string } }>('/api/bots/:id', async (request) => {
      const id = z.uuid().parse(request.params.id);
      await cancellationTransaction(async (client) => {
        await client.query('SELECT 1 FROM schedules WHERE owner_id=$1 AND bot_id=$2 FOR UPDATE', [
          ownerId,
          id,
        ]);
        await remove(client, (await lockThread(client, ownerId)).id, id, 'user');
      }, pool);
      refresh();
      return { ok: true };
    });
  }

  async function work(db: Queryable = pool) {
    const { rows } = await db.query<{
      bot_id: string;
      kind: 'task' | 'schedule';
      id: string;
      title: string;
      next: Date | null;
    }>(
      `SELECT bot_id,'task' AS kind,id,title,NULL::timestamptz AS next FROM tasks
         WHERE owner_id=$1 AND bot_id IS NOT NULL AND state='open'
       UNION ALL
       SELECT bot_id,'schedule',id,title,next_run_at FROM schedules
         WHERE owner_id=$1 AND bot_id IS NOT NULL AND enabled`,
      [ownerId],
    );
    return (botId: string) => ({
      openTasks: rows
        .filter((row) => row.bot_id === botId && row.kind === 'task')
        .map(({ id, title }) => ({ id, title })),
      schedules: rows
        .filter((row) => row.bot_id === botId && row.kind === 'schedule')
        .map(({ id, title, next }) => ({ id, title, nextRun: next?.toISOString() ?? null })),
    });
  }

  return { list, get, create, update, remove, work, retire, registerRoutes, ensureSignalGroup };
}
