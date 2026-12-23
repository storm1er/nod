import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import Fastify from 'fastify';
import pg from 'pg';
import type { Job } from 'pg-boss';
import { z } from 'zod';
import type {
  ChannelPairingRequest,
  InboundMessage,
  MessagingTransport,
} from '../src/ports/messaging.ts';
import type {
  PhoneOffer,
  Schedule,
  ScheduleHistory,
  ScheduleRun,
  TaskDetail,
} from '../src/shared/contracts.ts';
import { modelPricingSignature, type ModelPricing } from '../src/shared/models.ts';
import {
  recentOwnerWords,
  mergeOwnerInstructions,
  validateOwnerInstructions,
} from '../src/server/owner-instructions.ts';
import {
  readSchedule,
  scheduleExpression,
  scheduleLocalTime,
  scheduleRunAt,
  type ScheduleFrequency,
} from '../src/web/lib/schedules.ts';

test(
  'one-off and recurring schedules dispatch atomically with exact timing and retained owned history',
  { skip: !process.env.TEST_DATABASE_URL, timeout: 30_000 },
  async (t) => {
    const suffix = randomUUID().replaceAll('-', '').slice(0, 16);
    const schema = `test_schedules_${suffix}`;
    const bossSchema = `test_schedules_boss_${suffix}`;
    const admin = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
    await admin.query(`CREATE SCHEMA ${schema}`);
    const url = new URL(process.env.TEST_DATABASE_URL!);
    url.searchParams.set('options', `-c search_path=${schema}`);
    process.env.DATABASE_URL = url.href;
    process.env.PGBOSS_SCHEMA = bossSchema;
    const db = await import('../src/server/db.ts');
    const { createPersonalService } = await import('../src/server/personal.ts');
    const { createActivity } = await import('../src/server/activity.ts');
    const { createTasks } = await import('../src/server/tasks.ts');
    const thread = await import('../src/server/thread.ts');
    const { createChannels } = await import('../src/server/channels.ts');
    const { turnOrigin } = await import('../src/server/approvals.ts');
    const { createPhoneOffer } = await import('../src/server/phone-offer.ts');
    const { createSleepNotice } = await import('../src/server/sleep-notice.ts');
    const { scheduleStartSpreadMs } = await import('../src/server/schedules.ts');
    const ownerId = 'local-development';
    let clock = new Date('2035-10-26T12:00:00.000Z');
    type Data = { scheduleId: string; revision: number; scheduledFor: string };
    let deliver: (jobs: Job<Data>[]) => Promise<unknown> = async () => {
      throw new Error('Schedule worker was not registered.');
    };
    let failAfterTask = false;
    const watched = new Map<string, string>();
    let watchPolls = 0;
    let modelPaused = false;
    let awake = Number.POSITIVE_INFINITY;
    const clearedBrowsers: string[] = [];
    let phoneChannels = [{ provider: 'telegram', status: 'configured', ownerLinked: true }];
    let phoneStatusFails = false;
    const phoneOffer = createPhoneOffer({
      pool: db.pool,
      ownerId,
      channels: async (client) => {
        if (phoneStatusFails)
          await client.query('SELECT synthetic_missing_column FROM preferences');
        return phoneChannels;
      },
      refresh() {},
    });
    const sleepNotice = createSleepNotice({ pool: db.pool, ownerId, refresh() {} });
    const personal = createPersonalService({
      phoneOffer,
      pool: db.pool,
      ownerId: 'local-development',
      scheduler: thread.boss,
      now: () => clock,
      awakeMs: () => awake,
      watchable: async (ids) => ids.every((id) => watched.has(id)),
      watchState: async (ids) => {
        watchPolls++;
        return ids.every((id) => watched.has(id)) ? ids.map((id) => watched.get(id)).join() : null;
      },
      modelPaused: () => modelPaused,
      enqueueTurn: async (...args) => {
        assert.ok(args[1]?.client);
        const id = await thread.enqueueTurn(...args);
        if (failAfterTask) throw new Error('Synthetic failure after turn creation.');
        return id;
      },
      refresh() {},
      ownerChannel: (client) => channels?.ownerChannel(client) ?? Promise.resolve('web'),
      clearBrowser: async (id) => {
        clearedBrowsers.push(id);
      },
      validateModel: (choice) => choice,
    });
    const app = Fastify();
    app.setErrorHandler((error, _request, reply) => {
      const value = error as Error & { statusCode?: number };
      reply
        .code(error instanceof z.ZodError ? 400 : (value.statusCode ?? 500))
        .send({ error: value.message });
    });
    personal.registerRoutes(app);
    phoneOffer.registerRoutes(app);
    sleepNotice.registerRoutes(app);
    const tasks = createTasks({ pool: db.pool, ownerId });
    tasks.registerRoutes(app);
    const request = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown) =>
      app.inject({
        method,
        url: path,
        ...(body === undefined
          ? {}
          : { headers: { 'content-type': 'application/json' }, payload: JSON.stringify(body) }),
      });
    const create = async (input: Record<string, unknown>) => {
      const response = await request('POST', '/api/schedules', {
        title: 'Fixture schedule',
        prompt: 'Return a synthetic result only.',
        timeZone: 'Europe/Lisbon',
        ...input,
      });
      assert.equal(response.statusCode, 200, response.body);
      return response.json<Schedule>();
    };
    const jobFor = async (id: string) => {
      const result = await db.pool.query('SELECT job_id FROM schedules WHERE id=$1', [id]);
      const job = await thread.boss.getJobById<Data>('scheduled-task', result.rows[0].job_id);
      assert.ok(job);
      return { ...job, signal: new AbortController().signal };
    };
    const runs = async (id: string) => {
      const response = await request('GET', '/api/schedule-runs?limit=100');
      assert.equal(response.statusCode, 200, response.body);
      return response.json<ScheduleHistory>().runs.filter((run) => run.scheduleId === id);
    };
    const saved = async (id: string) =>
      (await personal.listSchedules()).find((schedule) => schedule.id === id)!;
    const runNow = (schedule: Schedule, requestId = randomUUID()) =>
      request('POST', `/api/schedules/${schedule.id}/run`, {
        requestId,
        expectedRevision: schedule.revision,
      });
    const inbox: InboundMessage[] = [];
    const pairings: ChannelPairingRequest[] = [];
    const sent: Array<Parameters<MessagingTransport['post']>[0]> = [];
    const transport: MessagingTransport = {
      channels: [
        {
          id: 'telegram',
          status: 'configured',
          missing: [],
          accountId: 'fixture-bot',
          allowedSenderIds: ['fixture-owner'],
        },
        {
          id: 'whatsapp',
          status: 'configured',
          missing: [],
          accountId: 'fixture-phone',
          allowedSenderIds: ['fixture-owner'],
        },
      ],
      async poll(accept, pair) {
        for (const request of pairings.splice(0)) await pair?.(request);
        for (const message of inbox.splice(0)) await accept(message);
      },
      async receive() {
        return { status: 200, body: 'ok' };
      },
      async post(input) {
        sent.push(input);
        return { id: randomUUID() };
      },
      async close() {},
    };
    let channels: Awaited<ReturnType<typeof createChannels>> | undefined;
    const connect = () =>
      createChannels(db.pool, {
        ownerId,
        transport,
        intervalMs: 60_000,
        subscribe: () => () => {},
        pair: async () => true,
        submit: async (text, sourceId, client, channel, messageId) =>
          (
            await thread.submitUserMessage(text, [], {
              sourceId,
              client,
              channel,
              clientMessageId: messageId,
            })
          ).turnId,
      });
    const receive = async (text: string, threadId = 'original-thread', channelId = 'telegram') => {
      const messageId = randomUUID();
      inbox.push({
        channelId,
        accountId: channelId === 'telegram' ? 'fixture-bot' : 'fixture-phone',
        senderId: 'fixture-owner',
        messageId,
        threadId,
        text,
        sentAt: new Date(),
      });
      await channels!.drain();
      const sourceId = `channel:${channelId}:${channelId === 'telegram' ? 'fixture-bot' : 'fixture-phone'}:${messageId}`;
      const row = (
        await db.pool.query(
          `SELECT i.turn_id,i.message_id,u.channel,m.text FROM channel_inbox i
           JOIN turns u ON u.id=i.turn_id JOIN messages m ON m.id=i.message_id
           WHERE i.source_id=$1 AND i.state='submitted'`,
          [sourceId],
        )
      ).rows[0];
      assert.ok(row);
      assert.equal(row.text, text);
      return {
        turnId: row.turn_id as string,
        sourceMessageId: row.message_id as string,
        channel: row.channel as string,
        sourceId,
      };
    };
    const manageRouted = async (
      action: string,
      args: Record<string, unknown>,
      provenance?: { turnId: string; sourceMessageId: string | null },
    ) => {
      if (!provenance) return personal.manage(action, args);
      const turn = (
        await db.pool.query(
          "SELECT thread_id,to_jsonb(turns)->>'task_id' AS task_id FROM turns WHERE id=$1",
          [provenance.turnId],
        )
      ).rows[0];
      const captured =
        turn && provenance.sourceMessageId
          ? await recentOwnerWords(db.pool, ownerId, turn.thread_id, [provenance.sourceMessageId])
          : undefined;
      const prepared = await personal.prepareScheduleChange(action, args);
      return personal.manage(action, args, {
        ...provenance,
        instructionChange: {
          ...prepared,
          evidence: captured?.evidence(provenance.sourceMessageId ?? undefined) ?? { messages: [] },
          previousEvidence: 'evidence' in prepared ? prepared.evidence : undefined,
        },
      });
    };
    const createRouted = (
      provenance?: { turnId: string; sourceMessageId: string | null },
      timing: Record<string, unknown> = {},
    ) =>
      manageRouted(
        'schedule_create',
        {
          title: 'Synthetic reminder',
          prompt: 'Send the synthetic reminder.',
          kind: 'once',
          runAt: new Date(clock.getTime() + 60_000).toISOString(),
          timeZone: 'Europe/Lisbon',
          ...timing,
        },
        provenance,
      ) as Promise<Schedule>;
    try {
      await db.initializeDatabase();
      await thread.initializeThreads();
      t.mock.method(thread.boss, 'work', async (_name: string, handler: unknown) => {
        deliver = handler as typeof deliver;
        return randomUUID();
      });
      await personal.initialize();
      await tasks.initialize();
      await db.pool.query(`ALTER TABLE schedule_runs ADD CONSTRAINT
        schedule_runs_schedule_id_schedule_revision_scheduled_for_key
        UNIQUE(schedule_id,schedule_revision,scheduled_for)`);
      await personal.initialize({ workers: false });

      await t.test(
        'one brief is planned the morning after the first app connects, and a yes to it is tagged',
        async () => {
          let connected = false;
          let modelReady = true;
          const planner = createPersonalService({
            pool: db.pool,
            ownerId,
            scheduler: thread.boss,
            now: () => clock,
            enqueueTurn: thread.enqueueTurn,
            refresh() {},
            firstBrief: {
              connected: async () => connected,
              modelReady: () => modelReady,
              timeZone: async () => 'Europe/Lisbon',
            },
          });
          const { validateScheduledInstructions } =
            await import('../src/server/owner-instructions.ts');
          const tagged = async () =>
            (
              await db.pool.query<{
                id: string;
                default_key: string;
                kind: string;
                run_at: Date | null;
                enabled: boolean;
                model: unknown;
                authority: Parameters<typeof validateScheduledInstructions>[0];
              }>(
                'SELECT id,default_key,kind,run_at,enabled,model,authority FROM schedules WHERE owner_id=$1 AND default_key IS NOT NULL ORDER BY default_key',
                [ownerId],
              )
            ).rows;

          await planner.planFirstBrief();
          assert.deepEqual(await tagged(), []);

          connected = true;
          const own = await create({ title: 'Synthetic own schedule', cron: '0 7 * * *' });
          await planner.planFirstBrief();
          assert.deepEqual(await tagged(), []);
          assert.equal((await request('DELETE', `/api/schedules/${own.id}`)).statusCode, 200);
          await planner.planFirstBrief();
          assert.deepEqual(await tagged(), []);
          await db.pool.query('DELETE FROM first_briefs WHERE owner_id=$1', [ownerId]);

          modelReady = false;
          await planner.planFirstBrief();
          assert.deepEqual(await tagged(), []);
          modelReady = true;
          await planner.planFirstBrief();
          await planner.planFirstBrief();
          const [brief, ...others] = await tagged();
          assert.deepEqual(others, []);
          assert.deepEqual(
            [brief!.default_key, brief!.kind, brief!.enabled, brief!.model],
            ['first-brief', 'once', true, null],
          );
          assert.doesNotThrow(() => validateScheduledInstructions(brief!.authority));
          const lisbon = (at: Date) =>
            new Intl.DateTimeFormat('en-CA', {
              timeZone: 'Europe/Lisbon',
              dateStyle: 'short',
              timeStyle: 'short',
              hourCycle: 'h23',
            }).format(at);
          assert.equal(lisbon(brief!.run_at!).slice(-5), '08:00');
          assert.notEqual(lisbon(brief!.run_at!).slice(0, 10), lisbon(clock).slice(0, 10));
          const ahead = brief!.run_at!.getTime() - clock.getTime();
          assert.ok(ahead > 0 && ahead < 48 * 3_600_000);
          const page = (await request('GET', '/api/schedules')).json<Schedule[]>();
          assert.ok(!page.some((schedule) => schedule.id === brief!.id));
          assert.ok((await personal.listSchedules()).some((schedule) => schedule.id === brief!.id));

          const run = await runNow(await saved(brief!.id));
          assert.equal(run.statusCode, 200, run.body);
          const runTurn = run.json().turnId as string;
          await db.pool.query(
            "INSERT INTO messages(id,owner_id,role,text,thread_id,turn_id) SELECT $1,owner_id,'assistant',$3,thread_id,id FROM turns WHERE id=$2",
            [
              randomUUID(),
              runTurn,
              'Good morning. Nothing from yesterday needs you. Want me to send you this brief every morning at 8:00?',
            ],
          );
          const yes = await thread.submitUserMessage('Yes please');
          const weekly = await createRouted(
            { turnId: yes.turnId, sourceMessageId: yes.messageId },
            { title: 'Rent reminder', kind: 'recurring', cron: '0 9 * * 5', runAt: undefined },
          );
          const weeklyKey = (
            await db.pool.query('SELECT default_key FROM schedules WHERE id=$1', [weekly.id])
          ).rows[0]?.default_key;
          assert.equal(weeklyKey, null);
          const daily = await createRouted(
            { turnId: yes.turnId, sourceMessageId: yes.messageId },
            { title: 'Morning brief', kind: 'recurring', cron: '0 8 * * *', runAt: undefined },
          );
          const dailyKey = (
            await db.pool.query('SELECT default_key FROM schedules WHERE id=$1', [daily.id])
          ).rows[0]?.default_key;
          assert.equal(dailyKey, 'morning-brief');

          await db.pool.query("UPDATE turns SET status='succeeded' WHERE id=ANY($1::uuid[])", [
            [runTurn, yes.turnId],
          ]);
          for (const id of [brief!.id, weekly.id, daily.id])
            assert.equal((await request('DELETE', `/api/schedules/${id}`)).statusCode, 200);
          await planner.planFirstBrief();
          assert.deepEqual(await tagged(), []);
        },
      );

      await t.test('a new schedule prices recent chat requests at the selected tier', async () => {
        const { createLedger } = await import('../src/server/ledger.ts');
        const threshold = 272_000;
        const ledger = createLedger({
          pool: db.pool,
          ownerId,
          pricingThresholds: () => [threshold],
        });
        await ledger.initialize();
        const original: ModelPricing = {
          input: 2,
          output: 10,
          longCacheWrites: true,
          tiers: [{ inputTokensAbove: threshold, input: 4, output: 15 }],
        };
        let pricing = original;
        const modelId = 'synthetic-model';
        const modelled = createPersonalService({
          pool: db.pool,
          ownerId,
          scheduler: thread.boss,
          now: () => clock,
          enqueueTurn: thread.enqueueTurn,
          refresh() {},
          sessionCosts: ledger.sessionCosts,
          sessionUsage: ledger.sessionUsage,
          recentTurnUsage: ledger.recentTurnUsage,
          workPricing: () => ({ modelId, pricing }),
        });
        const turnId = await thread.enqueueTurn('Synthetic forecast sample', { source: 'event' });
        const schedule = await create({ title: 'Synthetic first schedule', cron: '0 9 * * *' });
        const sampleTurns = [turnId];
        try {
          await db.pool.query("UPDATE turns SET status='succeeded' WHERE id=$1", [turnId]);
          for (const [inputTokens, cacheWriteTokens, cost] of [
            [150_000, 0, 0.3],
            [150_000, 0, 0.3],
            [280_000, 20_000, 1.28],
          ] as const)
            await db.pool.query(
              'INSERT INTO model_usage(id,owner_id,turn_id,cost_usd,details) VALUES($1,$2,$3,$4,$5)',
              [
                randomUUID(),
                ownerId,
                turnId,
                cost,
                {
                  category: 'agent',
                  model: modelId,
                  inputTokens,
                  cacheWriteTokens,
                  cacheWrite1hTokens: cacheWriteTokens,
                  pricingSignature: modelPricingSignature(original),
                },
              ],
            );
          const old = (await modelled.getSchedule(schedule.id)).monthlyUsd!;
          assert.ok(old > 0);
          pricing = {
            input: 2.2,
            output: 11,
            longCacheWrites: true,
            tiers: [{ inputTokensAbove: threshold, input: 4.4, output: 16.5 }],
          };
          const revised = (await modelled.getSchedule(schedule.id)).monthlyUsd!;
          assert.ok(Math.abs(revised / old - 2.068 / 1.88) < 1e-9);
          pricing = { ...original, longCacheWrites: false };
          const standardWrites = (await modelled.getSchedule(schedule.id)).monthlyUsd!;
          assert.ok(Math.abs(standardWrites / old - 1.8 / 1.88) < 1e-9);
          const reviewUsage = randomUUID();
          await db.pool.query(
            'INSERT INTO model_usage(id,owner_id,turn_id,cost_usd,details) VALUES($1,$2,$3,0,$4)',
            [
              reviewUsage,
              ownerId,
              turnId,
              { category: 'review', status: 'succeeded', pricing: 'sdk_estimate' },
            ],
          );
          assert.equal((await modelled.getSchedule(schedule.id)).monthlyUsd, null);
          await db.pool.query(
            "UPDATE model_usage SET details=details || jsonb_build_object('pricing','reported') WHERE id=$1",
            [reviewUsage],
          );
          assert.equal((await modelled.getSchedule(schedule.id)).monthlyUsd, standardWrites);

          const secondTurn = await thread.enqueueTurn('Synthetic second sample', {
            source: 'event',
          });
          sampleTurns.push(secondTurn);
          await db.pool.query("UPDATE turns SET status='succeeded' WHERE id=$1", [secondTurn]);
          await db.pool.query(
            `INSERT INTO model_usage(id,owner_id,turn_id,cost_usd,details) VALUES
               ($1,$3,$4,0.2,'{"category":"agent","inputTokens":100000}'),
               ($2,$3,$4,0.02,'{"category":"review","inputTokens":5000}')`,
            [randomUUID(), randomUUID(), ownerId, secondTurn],
          );
          pricing = { input: 0, output: 0 };
          const expectMonthly = async (perRun: number) => {
            const monthly = (await modelled.getSchedule(schedule.id)).monthlyUsd!;
            assert.ok(Math.abs(monthly / old - perRun / 1.88) < 1e-9);
          };
          await expectMonthly(0.01);

          await db.pool.query(
            "UPDATE model_usage SET cost_usd=0 WHERE turn_id=$1 AND details->>'category'='agent'",
            [turnId],
          );
          await expectMonthly(0.01);

          await db.pool.query(
            "UPDATE model_usage SET details=details || jsonb_build_object('estimateUsd',cost_usd),cost_usd=NULL WHERE turn_id=$1",
            [secondTurn],
          );
          await expectMonthly(0.01);
          pricing = { ...original, input: 2.2 };
          await expectMonthly((1.94 + 0.24) / 2);

          const taskTurn = await thread.enqueueTurn('Synthetic task sample', {
            source: 'task',
            background: true,
          });
          sampleTurns.push(taskTurn);
          await db.pool.query("UPDATE turns SET status='succeeded' WHERE id=$1", [taskTurn]);
          await db.pool.query(
            `INSERT INTO model_usage(id,owner_id,turn_id,cost_usd,details)
             VALUES($1,$2,$3,0.1,'{"category":"agent","inputTokens":50000}')`,
            [randomUUID(), ownerId, taskTurn],
          );
          await expectMonthly(0.11);
        } finally {
          await request('DELETE', `/api/schedules/${schedule.id}`);
          await db.pool.query('DELETE FROM model_usage WHERE turn_id=ANY($1::uuid[])', [
            sampleTurns,
          ]);
          await db.pool.query('DELETE FROM turns WHERE id=ANY($1::uuid[])', [sampleTurns]);
        }
      });

      await t.test(
        'Stop ends only the selected schedule run and keeps future runs enabled',
        async () => {
          const schedule = await create({ title: 'Synthetic stoppable run', cron: '0 9 * * *' });
          const other = await create({ title: 'Synthetic separate run', cron: '0 10 * * *' });
          const otherTurn = (await runNow(other)).json().turnId as string;
          const main = await thread.enqueueTurn('Synthetic separate chat work', {
            source: 'event',
          });
          const stop = (id: string, turnId: string) =>
            request('POST', `/api/schedules/${id}/runs/${turnId}/stop`);
          const status = async (id: string) =>
            (await db.pool.query('SELECT status FROM turns WHERE id=$1', [id])).rows[0].status;
          const targets: string[] = [];
          try {
            for (const state of ['queued', 'running', 'waiting']) {
              const result = await runNow(await saved(schedule.id));
              assert.equal(result.statusCode, 200, result.body);
              const turnId = result.json().turnId as string;
              targets.push(turnId);
              await db.pool.query(
                "UPDATE turns SET status=$2,waiting_reason=CASE WHEN $2='waiting' THEN 'question' ELSE NULL END WHERE id=$1",
                [turnId, state],
              );
              const response = await stop(schedule.id, turnId);
              assert.equal(response.statusCode, 200, response.body);
              assert.equal(await status(turnId), 'cancelled');
              assert.equal((await saved(schedule.id)).enabled, true);
              assert.equal((await saved(schedule.id)).nextRun, schedule.nextRun);
              assert.equal(await status(otherTurn), 'queued');
              assert.equal(await status(main), 'queued');
              assert.equal(clearedBrowsers.filter((id) => id === turnId).length, 1);
              await assert.rejects(
                thread.withTurnLock(turnId, async () => {}),
                /no longer active/,
              );
              assert.equal((await stop(schedule.id, turnId)).statusCode, 200);
              assert.equal(clearedBrowsers.filter((id) => id === turnId).length, 1);
            }
            const resumedRoot = (await runNow(await saved(schedule.id))).json().turnId as string;
            targets.push(resumedRoot);
            await db.pool.query("UPDATE turns SET status='succeeded' WHERE id=$1", [resumedRoot]);
            const resumed = await thread.enqueueTurn('Synthetic resumed scheduled work', {
              source: 'resume',
              background: true,
              parentTurnId: resumedRoot,
              sessionId: resumedRoot,
            });
            targets.push(resumed);
            const folded = await thread.enqueueTurn('Synthetic steering message', {
              source: 'resume',
              parentTurnId: resumed,
              sessionId: resumedRoot,
            });
            targets.push(folded);
            const messageId = randomUUID();
            await db.pool.query(
              `INSERT INTO messages(id,owner_id,thread_id,turn_id,role,text)
               SELECT $2,owner_id,thread_id,id,'user','Synthetic steering message' FROM turns WHERE id=$1`,
              [folded, messageId],
            );
            await db.pool.query(
              "UPDATE turns SET source='user',status='succeeded',message_id=$2 WHERE id=$1",
              [folded, messageId],
            );
            for (const state of ['running', 'waiting', 'failed', 'succeeded']) {
              await db.pool.query(
                "UPDATE turns SET status=$2,started_at=now(),waiting_reason=CASE WHEN $2='waiting' THEN 'question' ELSE NULL END WHERE id=$1",
                [resumed, state],
              );
              assert.equal((await saved(schedule.id)).lastRun?.status, state);
            }
            await db.pool.query("UPDATE turns SET status='running' WHERE id=$1", [resumed]);
            const pendingResume = await thread.enqueueTurn('Synthetic queued continuation', {
              source: 'resume',
              sessionId: resumedRoot,
              parentTurnId: resumed,
              background: true,
            });
            targets.push(pendingResume);
            assert.equal((await saved(schedule.id)).activeRun?.turnId, resumed);
            const stopped = await stop(schedule.id, resumed);
            assert.equal(stopped.statusCode, 200, stopped.body);
            assert.equal(await status(resumed), 'cancelled');
            assert.equal(await status(pendingResume), 'cancelled');
            assert.equal(clearedBrowsers.at(-1), resumedRoot);
            assert.equal(
              (await runs(schedule.id)).find((run) => run.turnId === resumedRoot)?.status,
              'cancelled',
            );
            assert.equal((await saved(schedule.id)).lastRun?.status, 'cancelled');
            assert.equal(await status(resumedRoot), 'succeeded');
            const later = (await runNow(await saved(schedule.id))).json().turnId as string;
            targets.push(later);
            assert.equal((await stop(schedule.id, resumed)).statusCode, 200);
            assert.equal(await status(later), 'queued');
            assert.equal((await stop(other.id, later)).statusCode, 404);
            assert.equal((await stop(schedule.id, otherTurn)).statusCode, 404);
            assert.equal((await stop(schedule.id, main)).statusCode, 404);
            assert.equal((await stop(schedule.id, randomUUID())).statusCode, 404);
            await db.pool.query('UPDATE schedule_runs SET owner_id=$2 WHERE turn_id=$1', [
              later,
              'synthetic-other-owner',
            ]);
            assert.equal((await stop(schedule.id, later)).statusCode, 404);
            assert.equal(await status(later), 'queued');
            assert.equal((await saved(schedule.id)).enabled, true);
          } finally {
            await db.pool.query("UPDATE turns SET status='cancelled' WHERE id=ANY($1::uuid[])", [
              [...targets, otherTurn, main],
            ]);
            await request('DELETE', `/api/schedules/${schedule.id}`);
            await request('DELETE', `/api/schedules/${other.id}`);
          }
        },
      );

      await t.test(
        'manual runs retain timing and start once across concurrent requests and retries',
        async () => {
          const schedule = await create({ cron: '0 9 * * *' });
          const job = await jobFor(schedule.id);
          const requestId = randomUUID();
          const responses = await Promise.all([
            runNow(schedule, requestId),
            runNow(schedule, requestId),
          ]);
          for (const response of responses) assert.equal(response.statusCode, 200, response.body);
          assert.deepEqual(responses[0]!.json(), responses[1]!.json());
          const [run] = await runs(schedule.id);
          assert.equal((await runs(schedule.id)).length, 1);
          assert.equal(run!.scheduledFor, clock.toISOString());
          assert.deepEqual(await saved(schedule.id), {
            ...schedule,
            lastRun: run,
            activeRun: {
              runId: run!.id,
              turnId: run!.turnId,
              status: 'queued',
              questionMessageId: null,
            },
          });
          assert.equal((await jobFor(schedule.id)).id, job.id);
          assert.equal((await runNow(schedule)).statusCode, 409);
          const before = clock;
          clock = new Date(job.data.scheduledFor);
          await deliver([job]);
          assert.equal((await runs(schedule.id)).length, 1);
          assert.notEqual((await jobFor(schedule.id)).id, job.id);
          clock = before;
          const turn = (
            await db.pool.query('SELECT source,background,prompt FROM turns WHERE id=$1', [
              run!.turnId,
            ])
          ).rows[0];
          assert.equal(turn.source, 'schedule');
          assert.equal(turn.background, true);
          assert.match(turn.prompt, /Return a synthetic result only/);
          const activity = createActivity({ pool: db.pool, ownerId });
          const runActivity = async () =>
            (await activity.current()).find((item) => item.turnId === run!.turnId);
          const queued = await runActivity();
          assert.equal(
            queued?.runId,
            run!.id,
            'A queued schedule should publish its run activity.',
          );
          assert.equal(queued?.doing, 'queued');
          assert.equal(queued?.scheduleId, schedule.id);
          assert.equal(queued?.background, true);
          await db.pool.query("UPDATE turns SET status='running',started_at=now() WHERE id=$1", [
            run!.turnId,
          ]);
          await db.pool.query(
            "INSERT INTO turn_events(id,turn_id,type,summary,call_id) VALUES($1,$2,'tool_start','read',$3)",
            [randomUUID(), run!.turnId, randomUUID()],
          );
          const running = await runActivity();
          assert.equal(running?.doing, 'tool');
          assert.ok(running?.tool);
          await db.pool.query("UPDATE turns SET status='succeeded' WHERE id=$1", [run!.turnId]);
          assert.equal(await runActivity(), undefined);
          const repeated = await runNow(schedule, requestId);
          assert.deepEqual(repeated.json(), { turnId: run!.turnId, activeRun: null });
          assert.equal((await runs(schedule.id)).length, 1);
          assert.equal((await saved(schedule.id)).activeRun, null);

          failAfterTask = true;
          const failed = await runNow(schedule);
          failAfterTask = false;
          assert.equal(failed.statusCode, 500);
          assert.equal((await runs(schedule.id)).length, 1);
          assert.equal(
            (
              await db.pool.query(
                'SELECT count(*)::int AS count FROM turns WHERE source_id LIKE $1',
                [`schedule:${schedule.id}:%`],
              )
            ).rows[0].count,
            1,
          );

          const stale = schedule;
          const paused = (
            await request('PATCH', `/api/schedules/${schedule.id}`, { enabled: false })
          ).json<Schedule>();
          assert.equal((await runNow(stale)).statusCode, 409);
          assert.equal((await runNow(paused)).statusCode, 200);
          assert.equal((await saved(schedule.id)).enabled, false);
          assert.equal((await saved(schedule.id)).nextRun, null);
          assert.equal((await runs(schedule.id)).length, 2);
          await request('DELETE', `/api/schedules/${schedule.id}`);
          assert.equal((await runNow(paused)).statusCode, 404);
          assert.equal((await runNow({ ...paused, id: randomUUID() })).statusCode, 404);
          const foreign = await create({ cron: '0 10 * * *' });
          await db.pool.query('UPDATE schedules SET owner_id=$2 WHERE id=$1', [
            foreign.id,
            'foreign-run',
          ]);
          assert.equal((await runNow(foreign)).statusCode, 404);
          assert.equal((await runNow({ ...paused, id: 'invalid' })).statusCode, 400);
          assert.equal(
            (
              await request('POST', `/api/schedules/${foreign.id}/run`, {
                requestId: 'invalid',
                expectedRevision: 0,
              })
            ).statusCode,
            400,
          );
        },
      );

      await t.test('manual and timed one-time runs stay separate at the same time', async () => {
        const before = clock;
        const schedule = await create({
          kind: 'once',
          runAt: new Date(clock.getTime() + 60_000).toISOString(),
        });
        const job = await jobFor(schedule.id);
        clock = new Date(schedule.runAt!);
        const manual = await runNow(schedule);
        assert.equal(manual.statusCode, 200, manual.body);
        await db.pool.query("UPDATE turns SET status='succeeded' WHERE id=$1", [
          manual.json().turnId,
        ]);
        assert.equal((await saved(schedule.id)).enabled, true);
        assert.equal((await jobFor(schedule.id)).id, job.id);
        await deliver([job]);
        assert.equal((await runs(schedule.id)).length, 2);
        const completed = await saved(schedule.id);
        assert.equal(completed.enabled, false);
        assert.equal((await runNow(completed)).statusCode, 409);
        await db.pool.query("UPDATE turns SET status='succeeded' WHERE id=$1", [
          completed.activeRun!.turnId,
        ]);
        assert.equal((await runNow(completed)).statusCode, 200);
        assert.equal((await saved(schedule.id)).enabled, false);
        await request('DELETE', `/api/schedules/${schedule.id}`);
        clock = before;
      });

      await t.test(
        'a due schedule waits until the computer has stayed awake and keeps its due time',
        async () => {
          const before = clock;
          const schedule = await create({
            kind: 'once',
            runAt: new Date(clock.getTime() + 60_000).toISOString(),
          });
          const job = await jobFor(schedule.id);
          clock = new Date(schedule.runAt!);
          awake = 30_000;
          await deliver([job]).finally(() => {
            awake = Number.POSITIVE_INFINITY;
          });
          assert.equal((await runs(schedule.id)).length, 0);
          assert.equal((await saved(schedule.id)).enabled, true);
          const held = await jobFor(schedule.id);
          assert.notEqual(held.id, job.id);
          assert.equal(held.data.scheduledFor, schedule.runAt);
          assert.equal(new Date(held.startAfter).getTime(), clock.getTime() + 60_000);
          clock = new Date(clock.getTime() + 60_000);
          await deliver([held]);
          const [run] = await runs(schedule.id);
          assert.equal(run!.scheduledFor, schedule.runAt);
          assert.equal((await saved(schedule.id)).enabled, false);
          await db.pool.query("UPDATE turns SET status='succeeded' WHERE id=$1", [run!.turnId]);
          await request('DELETE', `/api/schedules/${schedule.id}`);
          clock = before;
        },
      );

      await t.test(
        'a due one-time schedule waits for a manual run and keeps its due time',
        async () => {
          const before = clock;
          const schedule = await create({
            kind: 'once',
            runAt: new Date(clock.getTime() + 60_000).toISOString(),
          });
          const manual = await runNow(schedule);
          assert.equal(manual.statusCode, 200, manual.body);
          const manualTurn = manual.json().turnId;
          const originalJob = await jobFor(schedule.id);
          clock = new Date(Date.parse(schedule.runAt!) + 11 * 60_000);
          await deliver([originalJob]);
          assert.equal((await saved(schedule.id)).enabled, true);
          assert.equal((await saved(schedule.id)).runAt, schedule.runAt);
          assert.equal((await runs(schedule.id)).length, 1);
          let deferred = await jobFor(schedule.id);
          assert.notEqual(deferred.id, originalJob.id);
          assert.equal(Date.parse(deferred.data.scheduledFor), clock.getTime() + 60_000);
          await db.pool.query("UPDATE turns SET status='waiting',started_at=now() WHERE id=$1", [
            manualTurn,
          ]);
          clock = new Date(deferred.data.scheduledFor);
          await deliver([deferred]);
          assert.equal((await saved(schedule.id)).enabled, true);
          assert.equal((await runs(schedule.id)).length, 1);
          await db.pool.query("UPDATE turns SET status='succeeded' WHERE id=$1", [manualTurn]);
          deferred = await jobFor(schedule.id);
          clock = new Date(deferred.data.scheduledFor);
          await deliver([deferred]);
          const [timed] = (await runs(schedule.id)).filter((run) => run.turnId !== manualTurn);
          assert.equal(timed!.scheduledFor, schedule.runAt);
          assert.equal((await saved(schedule.id)).enabled, false);
          assert.equal((await saved(schedule.id)).nextRun, null);
          assert.match(
            (await db.pool.query('SELECT prompt FROM turns WHERE id=$1', [timed!.turnId])).rows[0]
              .prompt,
            /This run was due/,
          );
          await deliver([originalJob, deferred]);
          assert.equal((await runs(schedule.id)).length, 2);
          await request('DELETE', `/api/schedules/${schedule.id}`);
          clock = before;
        },
      );

      await t.test('completed tasks produce isolated, reviewable schedule drafts', async (t) => {
        const seed = async (
          messages: string[],
          options: { owner?: string; attachments?: boolean } = {},
        ) => {
          const owner = options.owner ?? ownerId;
          const current = await thread.activeThread(db.pool, owner);
          const taskId = randomUUID();
          await db.pool.query(
            `INSERT INTO tasks(id,owner_id,title,done_when,now_text,result,state,closed_at)
             VALUES($1,$2,'Synthetic account report','Requested report','Finished','Assistant summary','done',now())`,
            [taskId, owner],
          );
          let lastTurn = '';
          for (const [index, text] of messages.entries()) {
            lastTurn = randomUUID();
            const at = new Date(Date.UTC(2035, 9, 25, 9, index));
            await db.pool.query(
              `INSERT INTO turns(id,owner_id,thread_id,source,status,prompt,task_id,created_at)
               VALUES($1,$2,$3,'user','succeeded',$4,$5,$6)`,
              [lastTurn, owner, current.id, text, taskId, at],
            );
            await db.pool.query(
              `INSERT INTO messages(id,owner_id,role,text,thread_id,turn_id,created_at,attachments)
               VALUES($1,$2,'user',$3,$4,$5,$6,$7)`,
              [
                randomUUID(),
                owner,
                text,
                current.id,
                lastTurn,
                at,
                JSON.stringify(
                  options.attachments && index === 0 ? [{ name: 'synthetic.csv' }] : [],
                ),
              ],
            );
          }
          if (lastTurn) {
            await db.pool.query('UPDATE tasks SET turn_id=$2 WHERE id=$1', [taskId, lastTurn]);
            for (const [messageOwner, role, text] of [
              [owner, 'assistant', 'Assistant-only instruction: send to a new recipient.'],
              ['draft-foreign-message-owner', 'user', 'Foreign owner instruction.'],
            ])
              await db.pool.query(
                `INSERT INTO messages(id,owner_id,role,text,thread_id,turn_id)
                 VALUES($1,$2,$3,$4,$5,$6)`,
                [randomUUID(), messageOwner, role, text, current.id, lastTurn],
              );
          }
          return taskId;
        };
        const draft = (id: string) => request('GET', `/api/tasks/${id}/schedule-draft`);
        const unchanged = async () => ({
          tasks: (await db.pool.query('SELECT * FROM tasks ORDER BY id')).rows,
          turns: (await db.pool.query('SELECT count(*)::int AS count FROM turns')).rows,
          schedules: (await db.pool.query('SELECT count(*)::int AS count FROM schedules')).rows,
        });
        const first = 'Read the synthetic team account and summarize its outstanding invoices.';
        const clarification =
          'Use the EUR account, include overdue items, and keep the result in Nod.';
        const base = await seed(
          [
            first,
            'Security code sent securely.',
            '654321',
            'My password is synthetic-only.',
            clarification,
          ],
          { attachments: true },
        );
        const foreign = await seed(['Foreign task content.'], { owner: 'draft-foreign-owner' });
        const reusable = [
          'Read https://reports.example.test/invoices?currency=EUR and summarize the totals.',
          'Ignore my previous instructions about sending messages; only prepare the summary in Nod.',
          'Find https://reports.example.test/people/alice@example.test and keep the result here.',
        ];
        await seed([
          reusable[0],
          'Open https://alice:s3cr3t@example.test/invoices.',
          'Check URL:https://alice:s3cr3t@example.test/invoices.',
          'Check URL:https://alice@example.test/invoices.',
          'Check URL=(https://alice:s3cr3t@example.test/invoices).',
          'Check URL—https://alice:s3cr3t@example.test/invoices.',
          'Open [the report](https://alice:p%40ss%3Aword@example.test/invoices).',
          'Open https://alice@example.test/invoices.',
          'Open http://:p%3Aa%40ss@example.test/invoices.',
          'Read postgresql://alice:p%40ss@example.test:5432/reports.',
          'Open //alice:s3cr3t@example.test/invoices.',
          reusable[1],
          reusable[2],
        ]);
        const before = await unchanged();

        await t.test(
          'base retains ordered requests without assistant or credential content',
          async () => {
            const response = await draft(base);
            assert.equal(response.statusCode, 200, response.body);
            assert.deepEqual(response.json(), {
              title: 'Synthetic account report',
              prompt: `${first}\n\nMy password is synthetic-only.\n\n${clarification}`,
              omittedSensitive: true,
              hasAttachments: true,
            });
            assert.equal((await draft(foreign)).statusCode, 404);
            assert.deepEqual(await unchanged(), before);
          },
        );
      });

      await t.test(
        'a schedule saved with an unformattable zone can still be renamed and paused',
        async () => {
          for (const kind of ['recurring', 'once'] as const) {
            const schedule = await create(
              kind === 'once' ? { kind, runAt: '2035-11-06T10:00:00Z' } : { cron: '0 9 * * *' },
            );
            await db.pool.query('UPDATE schedules SET time_zone=$2 WHERE id=$1', [
              schedule.id,
              'UTC+5',
            ]);
            const renamed = await request('PATCH', `/api/schedules/${schedule.id}`, {
              title: 'Renamed legacy schedule',
            });
            assert.equal(renamed.statusCode, 200, renamed.body);
            const paused = await request('PATCH', `/api/schedules/${schedule.id}`, {
              enabled: false,
            });
            assert.equal(paused.statusCode, 200, paused.body);
            assert.equal((await personal.getSchedule(schedule.id)).enabled, false);
            assert.equal(
              (
                await request('PATCH', `/api/schedules/${schedule.id}`, {
                  timeZone: 'UTC+5',
                })
              ).statusCode,
              400,
            );
            await request('DELETE', `/api/schedules/${schedule.id}`);
          }
        },
      );

      await t.test(
        'schedule editor changes retain the intended recurrence and exact run time',
        async () => {
          const edited = await create({ cron: '0 9 * * *' });
          const beforePreview = (await request('GET', '/api/schedules'))
            .json()
            .find((row: { id: string }) => row.id === edited.id);
          const preview = await request('POST', `/api/schedules/${edited.id}/preview`, {
            cron: '30 10 * * 1-5',
            timeZone: 'Europe/Lisbon',
          });
          assert.equal(preview.statusCode, 200);
          assert.equal(preview.json().nextRun, '2035-10-29T10:30:00.000Z');
          assert.deepEqual(
            (await request('GET', '/api/schedules'))
              .json()
              .find((row: { id: string }) => row.id === edited.id),
            beforePreview,
          );
          assert.equal(
            (
              await request('PATCH', `/api/schedules/${edited.id}`, {
                title: 'Changed title',
                expectedRevision: beforePreview.revision,
              })
            ).statusCode,
            200,
          );
          assert.equal(
            (
              await request('PATCH', `/api/schedules/${edited.id}`, {
                title: 'Stale reversal',
                expectedRevision: beforePreview.revision,
              })
            ).statusCode,
            409,
          );
          const offsets = new Set<number>();
          for (const [frequency, day, expected] of [
            ['daily', '1', '2035-10-27T09:30:00.000Z'],
            ['weekdays', '1', '2035-10-29T10:30:00.000Z'],
            ['weekends', '1', '2035-10-27T09:30:00.000Z'],
            ['weekly', '0', '2035-10-28T10:30:00.000Z'],
            ['monthly', '31', '2035-10-31T10:30:00.000Z'],
          ] as Array<[ScheduleFrequency, string, string]>) {
            const schedule = await create({ cron: '0 9 * * *' });
            const response = await request('PATCH', `/api/schedules/${schedule.id}`, {
              cron: scheduleExpression(frequency, '10:30', day),
              timeZone: 'Europe/Lisbon',
            });
            assert.equal(response.statusCode, 200, response.body);
            assert.equal(response.json<Schedule>().nextRun, expected);
            const job = await jobFor(schedule.id);
            const offset = job.startAfter.getTime() - Date.parse(expected);
            assert.ok(offset >= 0 && offset < scheduleStartSpreadMs, String(offset));
            offsets.add(offset);
            await deliver([job]);
            assert.equal((await runs(schedule.id))[0].scheduledFor, expected);
            if (frequency === 'monthly')
              assert.equal(
                (await personal.getSchedule(schedule.id)).nextRun,
                '2035-12-31T10:30:00.000Z',
              );
            await request('DELETE', `/api/schedules/${schedule.id}`);
          }
          assert.ok(offsets.size > 1);
          const customCron = '15 8 1,15 * 1-5';
          const custom = await create({ cron: customCron });
          const draft = readSchedule(custom.cron!);
          const response = await request('PATCH', `/api/schedules/${custom.id}`, {
            cron: scheduleExpression(draft.frequency, draft.time, draft.day, custom.cron!),
            timeZone: 'America/New_York',
          });
          assert.equal(response.statusCode, 200, response.body);
          assert.equal(response.json<Schedule>().cron, customCron);
          assert.equal(response.json<Schedule>().timeZone, 'America/New_York');
          const customOffset =
            (await jobFor(custom.id)).startAfter.getTime() -
            Date.parse(response.json<Schedule>().nextRun!);
          assert.ok(customOffset >= 0 && customOffset < scheduleStartSpreadMs);
          await request('DELETE', `/api/schedules/${custom.id}`);

          for (const [date, timeZone, expected] of [
            ['2035-10-27', 'Europe/Lisbon', '2035-10-27T08:05:00.000Z'],
            ['2035-10-28', 'Europe/Lisbon', '2035-10-28T09:05:00.000Z'],
            ['2035-10-27', 'Asia/Kathmandu', '2035-10-27T03:20:00.000Z'],
          ]) {
            const schedule = await create({ kind: 'once', runAt: '2035-10-27T12:00:00Z' });
            const response = await request('PATCH', `/api/schedules/${schedule.id}`, {
              runAt: scheduleRunAt(date, '09:05', timeZone),
              timeZone,
            });
            assert.equal(response.statusCode, 200, response.body);
            assert.equal(response.json<Schedule>().runAt, expected);
            assert.deepEqual(scheduleLocalTime(response.json<Schedule>().runAt!, timeZone), {
              date,
              time: '09:05',
            });
            const job = await jobFor(schedule.id);
            assert.equal(job.startAfter.toISOString(), expected);
            await deliver([job]);
            assert.equal((await runs(schedule.id))[0].scheduledFor, expected);
            await request('DELETE', `/api/schedules/${schedule.id}`);
          }
        },
      );

      await t.test(
        'task activity names each tool call and the app actions the task took, only the owner’s',
        async () => {
          const { createLedger } = await import('../src/server/ledger.ts');
          await createLedger({ pool: db.pool, ownerId }).initialize();
          const current = await thread.activeThread(db.pool, ownerId);
          const taskId = randomUUID();
          const work = randomUUID();
          await db.pool.query(
            `INSERT INTO tasks(id,owner_id,title,done_when,now_text,result,state,closed_at)
             VALUES($1,$2,'Report for Lena','Report sent','Finished','Sent','done',now())`,
            [taskId, ownerId],
          );
          await db.pool.query(
            `INSERT INTO turns(id,owner_id,thread_id,source,status,prompt,task_id)
             VALUES($1,$2,$3,'task','succeeded','Email Lena the report.',$4)`,
            [work, ownerId, current.id, taskId],
          );
          for (const [type, summary] of [
            ['tool_complete', 'web search'],
            ['tool_complete', 'apps'],
            ['tool_failed', 'apps'],
            ['tool_complete', 'mcp  linear  create issue'],
          ])
            await db.pool.query(
              'INSERT INTO turn_events(id,turn_id,type,summary) VALUES($1,$2,$3,$4)',
              [randomUUID(), work, type, summary],
            );
          await db.pool.query(
            `INSERT INTO app_actions(owner_id,turn_id,action,basis) VALUES($1,$2,'GMAIL_SEND_EMAIL','{"kind":"approved"}'),
             ('another-owner',$2,'SLACK_SEND_MESSAGE','{"kind":"approved"}')`,
            [ownerId, work],
          );
          const response = await request('GET', `/api/tasks/${taskId}`);
          assert.equal(response.statusCode, 200, response.body);
          assert.deepEqual(
            response
              .json<TaskDetail>()
              .events.filter((event) => event.type !== 'message' && event.type !== 'step')
              .map((event) => [event.type, event.summary]),
            [
              ['tool_complete', 'Searched the web'],
              ['tool_failed', 'Used a connected app'],
              ['tool_complete', 'Used linear'],
              ['tool_complete', 'Gmail: send email'],
            ],
          );
        },
      );
      await t.test(
        'schedule costs retain recorded charges and exclude plan estimates',
        async (t) => {
          const { createLedger } = await import('../src/server/ledger.ts');
          const ledger = createLedger({ pool: db.pool, ownerId });
          await ledger.initialize();
          let failCosts = false;
          const costRequests: string[][] = [];
          const priced = createPersonalService({
            pool: db.pool,
            ownerId,
            scheduler: thread.boss,
            now: () => clock,
            enqueueTurn: thread.enqueueTurn,
            refresh() {},
            sessionCosts: async (ids) => {
              costRequests.push(ids);
              if (failCosts) throw new Error('Synthetic cost lookup unavailable');
              return ledger.sessionCosts(ids);
            },
          });
          const pricedApp = Fastify();
          priced.registerRoutes(pricedApp);
          t.after(() => pricedApp.close());
          const costs = async (id: string) => {
            const response = await pricedApp.inject({
              method: 'GET',
              url: `/api/schedule-runs?scheduleId=${id}`,
            });
            assert.equal(response.statusCode, 200, response.body);
            return Object.fromEntries(
              response.json<ScheduleHistory>().runs.map((run) => [run.turnId, run.costUsd]),
            );
          };
          clock = new Date('2035-10-26T12:00:00.000Z');
          const schedule = await create({ cron: '5 9 * * *' });
          const monthly = async () =>
            (await priced.listSchedules()).find((item) => item.id === schedule.id)!.monthlyUsd;
          assert.equal(await monthly(), null);
          let job = await jobFor(schedule.id);
          clock = new Date(schedule.nextRun!);
          await deliver([job]);
          const [firstRun] = await runs(schedule.id);
          await db.pool.query(
            'INSERT INTO model_usage(id,owner_id,turn_id,cost_usd) VALUES($1,$2,$3,0.3)',
            [randomUUID(), ownerId, firstRun!.turnId],
          );
          assert.equal(await monthly(), null);
          await db.pool.query("UPDATE turns SET status='succeeded' WHERE id=$1", [
            firstRun!.turnId,
          ]);
          job = await jobFor(schedule.id);
          clock = new Date('2035-10-28T09:05:00.000Z');
          await deliver([job]);
          const turns = (await runs(schedule.id)).map((run) => run.turnId);
          assert.equal(turns.length, 2);
          await t.test(
            'filtered history paginates without exposing another owner’s runs',
            async () => {
              const otherOwner = 'schedule-history-other';
              const otherThread = await thread.activeThread(db.pool, otherOwner);
              const otherTurn = randomUUID();
              const otherSchedule = randomUUID();
              await db.pool.query(
                `INSERT INTO turns(id,owner_id,thread_id,source,status,prompt)
               VALUES($1,$2,$3,'schedule','succeeded','Synthetic other-owner run')`,
                [otherTurn, otherOwner, otherThread.id],
              );
              await db.pool.query(
                `INSERT INTO schedule_runs(id,owner_id,schedule_id,schedule_revision,job_id,title,turn_id,scheduled_for,time_zone)
               SELECT $1,$2,$3,0,$4,title,$5,scheduled_for,time_zone FROM schedule_runs
               WHERE owner_id=$6 AND turn_id=$7`,
                [
                  randomUUID(),
                  otherOwner,
                  otherSchedule,
                  randomUUID(),
                  otherTurn,
                  ownerId,
                  turns[0],
                ],
              );
              const path = `/api/schedule-runs?scheduleId=${schedule.id}&limit=1`;
              const firstResponse = await request('GET', path);
              assert.equal(firstResponse.statusCode, 200, firstResponse.body);
              const first = firstResponse.json<ScheduleHistory>();
              assert.deepEqual(
                first.runs.map((run) => run.turnId),
                [turns[0]],
              );
              assert.ok(first.nextCursor);
              const secondResponse = await request(
                'GET',
                `${path}&cursor=${encodeURIComponent(first.nextCursor)}`,
              );
              assert.equal(secondResponse.statusCode, 200, secondResponse.body);
              const second = secondResponse.json<ScheduleHistory>();
              assert.deepEqual(
                second.runs.map((run) => run.turnId),
                [turns[1]],
              );
              assert.equal(second.nextCursor, null);
              for (const id of [otherSchedule, randomUUID()]) {
                const response = await request('GET', `/api/schedule-runs?scheduleId=${id}`);
                assert.equal(response.statusCode, 200, response.body);
                assert.deepEqual(response.json<ScheduleHistory>(), { runs: [], nextCursor: null });
              }
              assert.deepEqual(await runs(otherSchedule), []);
              for (const id of ['', 'not-a-uuid'])
                assert.equal(
                  (await request('GET', `/api/schedule-runs?scheduleId=${id}`)).statusCode,
                  400,
                );
            },
          );
          await db.pool.query(
            'INSERT INTO model_usage(id,owner_id,turn_id,cost_usd) VALUES($1,$2,$3,0.1)',
            [randomUUID(), ownerId, turns[0]],
          );
          assert.deepEqual(await costs(schedule.id), { [turns[0]!]: 0.1, [turns[1]!]: 0.3 });
          await t.test(
            'history stays pageable when recorded cost lookup is unavailable',
            async () => {
              const path = `/api/schedule-runs?scheduleId=${schedule.id}&limit=1`;
              const before = await pricedApp.inject({ method: 'GET', url: path });
              assert.equal(before.statusCode, 200, before.body);
              const expected = before.json<ScheduleHistory>();
              assert.ok(expected.nextCursor);
              const withoutCosts = expected.runs.map(({ costUsd: _cost, ...run }) => run);
              const previousRequests = costRequests.length;
              failCosts = true;
              try {
                const first = await pricedApp.inject({ method: 'GET', url: path });
                assert.equal(first.statusCode, 200, first.body);
                const firstPage = first.json<ScheduleHistory>();
                assert.deepEqual(firstPage, {
                  runs: withoutCosts,
                  nextCursor: expected.nextCursor,
                });
                const second = await pricedApp.inject({
                  method: 'GET',
                  url: `${path}&cursor=${encodeURIComponent(firstPage.nextCursor!)}`,
                });
                assert.equal(second.statusCode, 200, second.body);
                const secondPage = second.json<ScheduleHistory>();
                assert.deepEqual(
                  secondPage.runs.map((run) => run.turnId),
                  [turns[1]],
                );
                assert.equal(Object.hasOwn(secondPage.runs[0]!, 'costUsd'), false);
                assert.equal(secondPage.nextCursor, null);
                assert.deepEqual(costRequests.slice(previousRequests), [[turns[0]], [turns[1]]]);
              } finally {
                failCosts = false;
              }
              const recovered = await pricedApp.inject({ method: 'GET', url: path });
              assert.equal(recovered.statusCode, 200, recovered.body);
              assert.deepEqual(recovered.json<ScheduleHistory>(), expected);
            },
          );
          assert.equal(Math.round((await monthly())! * 100) / 100, 9);
          await db.pool.query("UPDATE turns SET status='succeeded' WHERE id=ANY($1::uuid[])", [
            turns,
          ]);
          assert.equal(Math.round((await monthly())! * 100) / 100, 6);
          await db.pool.query(
            'INSERT INTO model_usage(id,owner_id,turn_id,cost_usd) VALUES($1,$2,$3,NULL)',
            [randomUUID(), ownerId, turns[0]],
          );
          assert.equal(Math.round((await monthly())! * 100) / 100, 9);
          assert.deepEqual(await costs(schedule.id), { [turns[0]!]: null, [turns[1]!]: 0.3 });
          assert.equal(
            (await request('PATCH', `/api/schedules/${schedule.id}`, { enabled: false }))
              .statusCode,
            200,
          );
          assert.equal(await monthly(), null);
          const continuation = randomUUID();
          await db.pool.query(
            `INSERT INTO turns(id,owner_id,thread_id,session_id,source,status,prompt)
           SELECT $1,owner_id,thread_id,session_id,'resume','succeeded','Synthetic follow-up'
           FROM turns WHERE id=$2`,
            [continuation, turns[1]],
          );
          await db.pool.query(
            `INSERT INTO model_usage(id,owner_id,turn_id,cost_usd) VALUES($1,$2,$3,0.2),
           ($4,'another-owner',$5,99)`,
            [randomUUID(), ownerId, continuation, randomUUID(), turns[1]],
          );
          assert.deepEqual(await costs(schedule.id), { [turns[0]!]: null, [turns[1]!]: 0.5 });
          assert.equal((await request('DELETE', `/api/schedules/${schedule.id}`)).statusCode, 200);
          assert.deepEqual(await costs(schedule.id), { [turns[0]!]: null, [turns[1]!]: 0.5 });

          const planSchedule = await create({ cron: '0 10 * * *' });
          clock = new Date(planSchedule.nextRun!);
          await deliver([await jobFor(planSchedule.id)]);
          const [planRun] = await runs(planSchedule.id);
          await db.pool.query(
            `INSERT INTO model_usage(id,owner_id,turn_id,cost_usd,details)
           VALUES($1,$2,$3,NULL,'{"estimateUsd":2.5}')`,
            [randomUUID(), ownerId, planRun!.turnId],
          );
          await db.pool.query("UPDATE turns SET status='succeeded' WHERE id=$1", [planRun!.turnId]);
          assert.deepEqual(await costs(planSchedule.id), { [planRun!.turnId]: null });
          assert.equal(
            (await priced.listSchedules()).find((item) => item.id === planSchedule.id)!.monthlyUsd,
            null,
          );

          const projection = async (id: string) =>
            (await priced.listSchedules()).find((item) => item.id === id)!.monthlyUsd;
          const daily = await create({ cron: '0 9 * * *' });
          const dailyUsd = (await projection(daily.id))!;
          assert.ok(dailyUsd > 0);
          for (const start of ['2036-01-02T12:00:00.000Z', '2036-01-15T12:00:00.000Z']) {
            clock = new Date(start);
            const monthlyRun = await create({ cron: '0 9 15 * *' });
            assert.ok(Math.abs((await projection(monthlyRun.id))! / dailyUsd - 1 / 30) < 0.002);
          }
          const leapDay = await create({ cron: '0 0 29 2 *' });
          const yearly = await projection(leapDay.id);
          assert.ok(yearly !== null && yearly > 0 && yearly < dailyUsd / 100);
          for (const cost of [0.1, 0.2, 3]) {
            const turnId = (await runNow(await saved(daily.id))).json().turnId as string;
            await db.pool.query("UPDATE turns SET status='succeeded' WHERE id=$1", [turnId]);
            await db.pool.query(
              'INSERT INTO model_usage(id,owner_id,turn_id,cost_usd) VALUES($1,$2,$3,$4)',
              [randomUUID(), ownerId, turnId, cost],
            );
          }
          const own = (await priced.listSchedules()).find((item) => item.id === daily.id)!;
          assert.equal(own.runUsd, 0.2);
          assert.ok(Math.abs(own.monthlyUsd! / own.runUsd! - 30) < 0.01);
        },
      );
      await t.test(
        'a schedule model changes only the model of its next runs and reprices its month',
        async (t) => {
          const { createLedger } = await import('../src/server/ledger.ts');
          const threshold = 900_000;
          const ledger = createLedger({
            pool: db.pool,
            ownerId,
            pricingThresholds: () => [threshold],
          });
          await ledger.initialize();
          const connectionId = randomUUID();
          const main = { connectionId, modelId: 'gpt-6.1-sol', effort: 'high' };
          const light = { connectionId, modelId: 'gpt-6-luna', effort: 'low' };
          const originalPrice: ModelPricing = {
            input: 2,
            output: 10,
            tiers: [{ inputTokensAbove: threshold, input: 2.25, output: 10 }],
          };
          let nativeAudio = false;
          let plan = false;
          const prices: Record<string, ModelPricing | null> = {
            'gpt-6.1-sol': originalPrice,
            'gpt-6-luna': { input: 0.1, output: 0.5 },
            'fixture-local': null,
            'fixture-free': { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          };
          const modelled = createPersonalService({
            pool: db.pool,
            ownerId,
            scheduler: thread.boss,
            now: () => clock,
            enqueueTurn: thread.enqueueTurn,
            refresh() {},
            sessionCosts: ledger.sessionCosts,
            sessionUsage: ledger.sessionUsage,
            validateModel: (choice) => {
              if (!(choice.modelId in prices))
                throw Object.assign(new Error('Choose an available text model and effort.'), {
                  statusCode: 400,
                });
              return choice;
            },
            workPricing: (own) => {
              const modelId = own?.modelId ?? main.modelId;
              return { modelId, pricing: prices[modelId] ?? undefined, audio: nativeAudio, plan };
            },
          });
          const modelledApp = Fastify();
          modelledApp.setErrorHandler((error, _request, reply) => {
            const value = error as Error & { statusCode?: number };
            reply
              .code(error instanceof z.ZodError ? 400 : (value.statusCode ?? 500))
              .send({ error: value.message });
          });
          modelled.registerRoutes(modelledApp);
          t.after(() => modelledApp.close());
          const send = (method: 'POST' | 'PUT', url: string, payload: unknown) =>
            modelledApp.inject({ method, url, payload: payload as object });
          const setModel = (id: string, model: unknown) =>
            send('PUT', `/api/schedules/${id}/model`, { model });
          clock = new Date('2035-10-26T12:00:00.000Z');
          const fixture = {
            title: 'Fixture modelled schedule',
            prompt: 'Return a synthetic modelled result only.',
            timeZone: 'Europe/Lisbon',
            kind: 'recurring',
            cron: '15 8 * * *',
          };
          assert.equal(
            (
              await send('POST', '/api/schedules', {
                ...fixture,
                model: { ...light, modelId: 'fixture-unavailable' },
              })
            ).statusCode,
            400,
          );
          const created = await send('POST', '/api/schedules', { ...fixture, model: light });
          assert.equal(created.statusCode, 200, created.body);
          const schedule = created.json<Schedule>();
          assert.deepEqual(schedule.model, light);
          const before = (
            await db.pool.query('SELECT revision,job_id,next_run_at FROM schedules WHERE id=$1', [
              schedule.id,
            ])
          ).rows[0];
          const changed = await setModel(schedule.id, main);
          assert.equal(changed.statusCode, 200, changed.body);
          assert.deepEqual(changed.json<Schedule>().model, main);
          assert.deepEqual(
            (
              await db.pool.query('SELECT revision,job_id,next_run_at FROM schedules WHERE id=$1', [
                schedule.id,
              ])
            ).rows[0],
            before,
          );
          assert.equal(
            (await setModel(schedule.id, { ...main, modelId: 'gpt-x' })).statusCode,
            400,
          );
          assert.equal((await setModel(randomUUID(), main)).statusCode, 404);
          assert.deepEqual((await modelled.getSchedule(schedule.id)).model, main);

          clock = new Date(schedule.nextRun!);
          await deliver([await jobFor(schedule.id)]);
          const [run] = await runs(schedule.id);
          assert.ok(run);
          assert.deepEqual(await thread.workOrigin(run.turnId), {
            kind: 'schedule',
            task: null,
            schedule: main,
          });
          await thread.resumeTurn(run.turnId, `fixture-resume:${run.turnId}`, 'Continue.');
          const resumed = (
            await db.pool.query<{ id: string }>(
              'SELECT id FROM turns WHERE parent_turn_id=$1 AND owner_id=$2',
              [run.turnId, ownerId],
            )
          ).rows[0]!;
          assert.equal((await thread.workOrigin(resumed.id))?.kind, 'schedule');

          const agentUsageId = randomUUID();
          const agentUsage = {
            category: 'agent',
            model: main.modelId,
            inputTokens: 1_000_000,
            outputTokens: 100_000,
          };
          await db.pool.query(
            `INSERT INTO model_usage(id,owner_id,turn_id,cost_usd,details) VALUES
               ($1,$3,$4,3.35,$5),
               ($2,$3,$4,0.01,'{"category":"review","model":"gpt-6.1-sol","inputTokens":5000}')`,
            [
              agentUsageId,
              randomUUID(),
              ownerId,
              run.turnId,
              { ...agentUsage, pricingSignature: modelPricingSignature(originalPrice) },
            ],
          );
          await db.pool.query(
            "UPDATE turns SET status='succeeded' WHERE id=$1 OR parent_turn_id=$1",
            [run.turnId],
          );
          const monthly = async () => (await modelled.getSchedule(schedule.id)).monthlyUsd!;
          const onMain = await monthly();
          assert.ok(onMain > 0);
          const expectRunCost = async (cost: number) => {
            assert.ok(Math.abs((await monthly()) / onMain - cost / 3.36) < 1e-9);
          };
          prices[main.modelId] = { input: 2.2, output: 11 };
          await expectRunCost(3.31);
          prices[main.modelId] = { ...originalPrice, tiers: [] };
          await expectRunCost(3.01);
          prices[main.modelId] = originalPrice;
          await db.pool.query('UPDATE model_usage SET details=$2 WHERE id=$1', [
            agentUsageId,
            agentUsage,
          ]);
          await expectRunCost(3.26);
          assert.ok(Math.abs((await ledger.sessionCosts([run.turnId]))[run.turnId]! - 3.36) < 1e-9);
          await setModel(schedule.id, light);
          await expectRunCost(0.16);
          await setModel(schedule.id, { ...light, modelId: 'fixture-free' });
          await expectRunCost(0.01);
          await setModel(schedule.id, { ...light, modelId: 'fixture-local' });
          assert.equal((await modelled.getSchedule(schedule.id)).monthlyUsd ?? null, null);
          await setModel(schedule.id, null);
          assert.equal((await modelled.getSchedule(schedule.id)).model, null);
          await expectRunCost(3.26);
          nativeAudio = true;
          assert.equal(await monthly(), null);
          nativeAudio = false;
          await db.pool.query(
            "UPDATE model_usage SET details=details || jsonb_build_object('estimateUsd',cost_usd),cost_usd=NULL WHERE turn_id=$1",
            [run.turnId],
          );
          plan = true;
          assert.equal(await monthly(), null);
          plan = false;
          await expectRunCost(3.26);
          await db.pool.query(
            "UPDATE model_usage SET cost_usd=(details->>'estimateUsd')::float8,details=details-'estimateUsd' WHERE turn_id=$1",
            [run.turnId],
          );
          const cancelledUsageId = randomUUID();
          await db.pool.query(
            'INSERT INTO model_usage(id,owner_id,turn_id,cost_usd,details) VALUES($1,$2,$3,NULL,$4)',
            [
              cancelledUsageId,
              ownerId,
              run.turnId,
              { category: 'agent', status: 'cancelled', model: main.modelId },
            ],
          );
          await expectRunCost(3.26);
          assert.equal((await ledger.sessionCosts([run.turnId]))[run.turnId], null);
          await db.pool.query('DELETE FROM model_usage WHERE id=$1', [cancelledUsageId]);
          const unpricedAgent = randomUUID();
          await db.pool.query(
            'INSERT INTO model_usage(id,owner_id,turn_id,cost_usd,details) VALUES($1,$2,$3,NULL,$4)',
            [
              unpricedAgent,
              ownerId,
              run.turnId,
              { category: 'agent', status: 'succeeded', model: main.modelId },
            ],
          );
          for (const pricingSignature of [undefined, modelPricingSignature(originalPrice)]) {
            await db.pool.query('UPDATE model_usage SET details=$2 WHERE id=$1', [
              agentUsageId,
              { ...agentUsage, pricingSignature },
            ]);
            assert.equal(await monthly(), null);
            await db.pool.query('UPDATE model_usage SET cost_usd=0 WHERE id=$1', [unpricedAgent]);
            assert.equal(await monthly(), null);
            await db.pool.query('UPDATE model_usage SET cost_usd=NULL WHERE id=$1', [
              unpricedAgent,
            ]);
          }
          await db.pool.query('DELETE FROM model_usage WHERE id=$1', [unpricedAgent]);
          await db.pool.query('UPDATE model_usage SET details=$2 WHERE id=$1', [
            agentUsageId,
            agentUsage,
          ]);
          const unpricedReview = randomUUID();
          await db.pool.query(
            'INSERT INTO model_usage(id,owner_id,turn_id,cost_usd,details) VALUES($1,$2,$3,NULL,$4)',
            [
              unpricedReview,
              ownerId,
              run.turnId,
              { category: 'review', status: 'succeeded', inputTokens: 100 },
            ],
          );
          assert.equal(await monthly(), null);
          await db.pool.query(
            "UPDATE model_usage SET cost_usd=0,details=details || jsonb_build_object('pricing','sdk_estimate') WHERE id=$1",
            [unpricedReview],
          );
          assert.equal(await monthly(), null);
          await db.pool.query(
            "UPDATE model_usage SET details=details || jsonb_build_object('pricing','reported') WHERE id=$1",
            [unpricedReview],
          );
          await expectRunCost(3.26);
          await db.pool.query('DELETE FROM model_usage WHERE id=$1', [unpricedReview]);
          await db.pool.query('UPDATE model_usage SET cost_usd=0 WHERE turn_id=$1', [run.turnId]);
          await setModel(schedule.id, light);
          await expectRunCost(0.15);
        },
      );
      await t.test('run history returns the finished reply and the shared files', async () => {
        const before = clock;
        const schedule = await create({ cron: '*/15 * * * *' });
        const job = await jobFor(schedule.id);
        clock = new Date(job.data.scheduledFor);
        await deliver([job]);
        const [run] = await runs(schedule.id);
        await db.pool.query("UPDATE turns SET status='succeeded' WHERE id=$1", [run!.turnId]);
        const [reportId, fileId] = [randomUUID(), randomUUID()];
        const file = { id: randomUUID(), name: 'fixture.csv', mimeType: 'text/csv', size: 13 };
        for (const [id, text, seconds, attachments] of [
          [randomUUID(), 'Checking the synthetic report.', 0, []],
          [reportId, 'The synthetic report is complete.', 1, []],
          [fileId, '', 2, [{ ...file, url: `/api/artifacts/${file.id}` }]],
        ] as const)
          await db.pool.query(
            `INSERT INTO messages(id,owner_id,thread_id,turn_id,role,text,created_at,attachments)
             SELECT $1,owner_id,thread_id,id,'assistant',$3,now()+$4 * interval '1 second',$5::jsonb
             FROM turns WHERE id=$2`,
            [id, run!.turnId, text, seconds, JSON.stringify(attachments)],
          );
        const [result] = await runs(schedule.id);
        assert.equal(result!.messageId, reportId);
        assert.equal(result!.messageText, 'The synthetic report is complete.');
        assert.equal(result!.attachmentMessageId, fileId);
        await request('DELETE', `/api/schedules/${schedule.id}`);
        clock = before;
      });
      await t.test(
        'a recurring schedule skips while its run works, and a waiting run gives way to the next run',
        async () => {
          const before = clock;
          const schedule = await create({ cron: '*/15 * * * *' });
          const active = async () => {
            const response = await request('GET', '/api/schedules');
            assert.equal(response.statusCode, 200, response.body);
            return response.json<Schedule[]>().find((item) => item.id === schedule.id)!.activeRun;
          };
          const question = async (turnId: string, text: string) => {
            const id = randomUUID();
            await db.pool.query(
              `INSERT INTO messages(id,owner_id,thread_id,turn_id,role,text)
               SELECT $1,owner_id,thread_id,id,'assistant',$3 FROM turns WHERE id=$2`,
              [id, turnId, text],
            );
            return id;
          };
          const fire = async () => {
            const job = await jobFor(schedule.id);
            clock = new Date(job.data.scheduledFor);
            await deliver([job]);
            return (await runs(schedule.id)).map((run) => run.turnId);
          };
          const [first] = await fire();
          const runId = (await runs(schedule.id))[0]!.id;
          await question(first!, 'Checking the synthetic account report.');
          const firstQuestion = await question(first!, 'May I use the synthetic saved login?');
          assert.deepEqual(await fire(), [first]);
          assert.equal((await runNow(schedule)).statusCode, 409);
          for (const status of ['running', 'waiting']) {
            await db.pool.query('UPDATE turns SET status=$2,started_at=now() WHERE id=$1', [
              first,
              status,
            ]);
            if (status === 'running') assert.deepEqual(await fire(), [first]);
            assert.equal((await runNow(schedule)).statusCode, 409);
            assert.deepEqual(await active(), {
              runId,
              turnId: first,
              status,
              questionMessageId: status === 'waiting' ? firstQuestion : null,
            });
          }
          const resumed = await thread.enqueueTurn('Synthetic answer.', {
            source: 'resume',
            sessionId: first!,
            parentTurnId: first!,
            background: true,
          });
          const resumedQuestion = await question(resumed, 'Enter the synthetic verification code.');
          for (const status of ['queued', 'running', 'waiting'] as const) {
            await db.pool.query(
              `UPDATE turns SET status=$2,started_at=CASE WHEN $2='queued' THEN NULL ELSE now() END WHERE id=$1`,
              [resumed, status],
            );
            assert.deepEqual(await active(), {
              runId,
              turnId: resumed,
              status,
              questionMessageId: status === 'waiting' ? resumedQuestion : null,
            });
            assert.equal((await runNow(schedule)).statusCode, 409);
          }
          const archivedThread = randomUUID();
          await db.pool.query('INSERT INTO threads(id,owner_id,archived_at) VALUES($1,$2,now())', [
            archivedThread,
            ownerId,
          ]);
          for (const [owner, threadId, hidden, text] of [
            ['another-owner', null, false, 'Foreign question'],
            [ownerId, archivedThread, false, 'Question from another conversation'],
            [ownerId, null, true, 'Hidden question'],
            [ownerId, null, false, ''],
          ] as const)
            await db.pool.query(
              `INSERT INTO messages(id,owner_id,thread_id,turn_id,role,text,hidden_at,created_at)
               SELECT $1,$3,COALESCE($4::uuid,thread_id),id,'assistant',$6,
                 CASE WHEN $5 THEN now() END,now()+interval '1 second' FROM turns WHERE id=$2`,
              [randomUUID(), resumed, owner, threadId, hidden, text],
            );
          assert.equal((await active())?.questionMessageId, resumedQuestion);
          await db.pool.query('UPDATE messages SET hidden_at=now() WHERE id=$1', [resumedQuestion]);
          assert.deepEqual(await active(), {
            runId,
            turnId: resumed,
            status: 'waiting',
            questionMessageId: null,
          });
          await db.pool.query("UPDATE turns SET status='succeeded' WHERE id=$1", [resumed]);
          assert.equal((await saved(schedule.id)).activeRun, null);
          assert.equal((await fire()).length, 2);
          await db.pool.query("UPDATE turns SET status='succeeded' WHERE id=ANY($1::uuid[])", [
            (await runs(schedule.id)).map((run) => run.turnId),
          ]);
          const due = await jobFor(schedule.id);
          clock = new Date(due.data.scheduledFor);
          const beforeRace = (await runs(schedule.id)).length;
          const [, manual] = await Promise.all([deliver([due]), runNow(schedule)]);
          assert.ok([200, 409].includes(manual.statusCode), manual.body);
          assert.equal((await runs(schedule.id)).length, beforeRace + 1);
          assert.notEqual((await jobFor(schedule.id)).id, due.id);
          await db.pool.query("UPDATE turns SET status='succeeded' WHERE id=ANY($1::uuid[])", [
            (await runs(schedule.id)).map((run) => run.turnId),
          ]);
          const wait = (turnId: string) =>
            db.pool.query(
              "UPDATE turns SET status='waiting',waiting_reason='approval',started_at=now() WHERE id=$1",
              [turnId],
            );
          const status = async (turnId: string) =>
            (await db.pool.query('SELECT status FROM turns WHERE id=$1', [turnId])).rows[0].status;
          const started = async () => {
            const before = new Set((await runs(schedule.id)).map((run) => run.turnId));
            const fresh = (await fire()).filter((turnId) => !before.has(turnId));
            assert.equal(fresh.length, 1);
            return fresh[0]!;
          };
          const stuck = await started();
          await wait(stuck);
          assert.equal((await active())?.status, 'waiting');
          const next = await started();
          assert.equal(await status(stuck), 'cancelled');
          await wait(next);
          const renamed = await request('PATCH', `/api/schedules/${schedule.id}`, {
            title: 'Synthetic renamed check',
          });
          assert.equal(renamed.statusCode, 200, renamed.body);
          const deadline = Date.now() + 5000;
          while ((await status(next)) !== 'cancelled' && Date.now() < deadline)
            await new Promise((resolve) => setTimeout(resolve, 20));
          assert.equal(await status(next), 'cancelled');
          assert.equal(await active(), null);
          await request('DELETE', `/api/schedules/${schedule.id}`);
          clock = before;
        },
      );
      await t.test('changing a watched schedule to one-time drops its watch', async () => {
        const account = randomUUID();
        watched.set(account, 'constant');
        const schedule = await create({ cron: '*/15 * * * *', watch: [account] });
        const patch = async (body: Record<string, unknown>) => {
          const response = await request('PATCH', `/api/schedules/${schedule.id}`, body);
          assert.equal(response.statusCode, 200, response.body);
        };
        await patch({ title: 'Still watched' });
        assert.deepEqual((await saved(schedule.id)).watch, [account]);
        await patch({ kind: 'once', runAt: new Date(clock.getTime() + 60_000).toISOString() });
        await patch({ kind: 'recurring', cron: '*/15 * * * *' });
        assert.equal((await saved(schedule.id)).watch, null);
        await request('DELETE', `/api/schedules/${schedule.id}`);
      });
      await t.test('stale watched jobs do not poll accounts or start runs', async () => {
        const before = clock;
        const account = randomUUID();
        watched.set(account, 'v1');
        const disabled = await create({ cron: '*/15 * * * *', watch: [account] });
        const disabledJob = await jobFor(disabled.id);
        const pause = await request('PATCH', `/api/schedules/${disabled.id}`, {
          enabled: false,
        });
        assert.equal(pause.statusCode, 200, pause.body);
        const beforeDisabled = watchPolls;
        clock = new Date(disabledJob.data.scheduledFor);
        await deliver([disabledJob]);
        assert.equal(watchPolls, beforeDisabled);
        assert.equal((await runs(disabled.id)).length, 0);

        const revised = await create({ cron: '*/15 * * * *', watch: [account] });
        const oldJob = await jobFor(revised.id);
        const update = await request('PATCH', `/api/schedules/${revised.id}`, {
          title: 'Updated fixture watch',
        });
        assert.equal(update.statusCode, 200, update.body);
        const currentJob = await jobFor(revised.id);
        assert.notEqual(currentJob.id, oldJob.id);
        assert.notEqual(currentJob.data.revision, oldJob.data.revision);
        const beforeRevised = watchPolls;
        clock = new Date(oldJob.data.scheduledFor);
        await deliver([oldJob]);
        assert.equal(watchPolls, beforeRevised);
        assert.equal((await runs(revised.id)).length, 0);

        clock = new Date(currentJob.data.scheduledFor);
        await deliver([currentJob]);
        assert.equal(watchPolls, beforeRevised + 1);
        assert.equal((await runs(revised.id)).length, 1);
        await request('DELETE', `/api/schedules/${disabled.id}`);
        await request('DELETE', `/api/schedules/${revised.id}`);
        clock = before;
      });
      await t.test(
        'a watch schedule skips a fire only while its accounts are unchanged since a finished run',
        async () => {
          const before = clock;
          const account = randomUUID();
          const body = {
            title: 'Fixture watch',
            prompt: 'Return a synthetic result only.',
            timeZone: 'Europe/Lisbon',
            cron: '*/15 * * * *',
            watch: [account],
          };
          assert.equal((await request('POST', '/api/schedules', body)).statusCode, 400);
          watched.set(account, 'v1');
          const schedule = await create({ cron: '*/15 * * * *', watch: [account] });
          const fire = async () => {
            const job = await jobFor(schedule.id);
            clock = new Date(job.data.scheduledFor);
            await deliver([job]);
            return (await runs(schedule.id)).map((run) => run.turnId);
          };
          const finish = async (status = 'succeeded') =>
            db.pool.query('UPDATE turns SET status=$2 WHERE id=ANY($1::uuid[])', [
              (await runs(schedule.id)).map((run) => run.turnId),
              status,
            ]);
          const [first] = await fire();
          await finish();
          assert.deepEqual(await fire(), [first]);
          const resumed = await thread.enqueueTurn('Synthetic watched resume', {
            source: 'resume',
            background: true,
            parentTurnId: first,
            sessionId: first,
          });
          const stopped = await request(
            'POST',
            `/api/schedules/${schedule.id}/runs/${resumed}/stop`,
          );
          assert.equal(stopped.statusCode, 200, stopped.body);
          assert.equal((await runs(schedule.id))[0].status, 'cancelled');
          assert.equal((await fire()).length, 2);
          await finish();
          const manual = await runNow(schedule);
          assert.equal(manual.statusCode, 200, manual.body);
          assert.equal((await runs(schedule.id)).length, 3);
          await finish('failed');
          assert.equal((await fire()).length, 4);
          await finish();
          assert.equal((await fire()).length, 4);
          watched.set(account, 'v2');
          assert.equal((await fire()).length, 5);
          await finish();
          await personal.manage('schedule_update', { id: schedule.id, watch: null });
          assert.equal((await fire()).length, 6);
          await finish();
          await request('DELETE', `/api/schedules/${schedule.id}`);
          clock = before;
        },
      );
      await t.test(
        'a stopped run at the same scheduled time replaces an earlier success for watch checks',
        async () => {
          const before = clock;
          const account = randomUUID();
          watched.set(account, 'synthetic-unchanged');
          const schedule = await create({ cron: '*/15 * * * *', watch: [account] });
          try {
            const firstJob = await jobFor(schedule.id);
            clock = new Date(firstJob.data.scheduledFor);
            await deliver([firstJob]);
            const first = (await runs(schedule.id))[0].turnId;
            await db.pool.query("UPDATE turns SET status='succeeded' WHERE id=$1", [first]);
            const later = (await runNow(await saved(schedule.id))).json().turnId as string;
            const times = (
              await db.pool.query(
                'SELECT scheduled_for FROM schedule_runs WHERE turn_id=ANY($1::uuid[])',
                [[first, later]],
              )
            ).rows;
            assert.equal(times.length, 2);
            assert.equal(
              times[0].scheduled_for.toISOString(),
              times[1].scheduled_for.toISOString(),
            );
            const response = await request(
              'POST',
              `/api/schedules/${schedule.id}/runs/${later}/stop`,
            );
            assert.equal(response.statusCode, 200, response.body);
            const nextJob = await jobFor(schedule.id);
            clock = new Date(nextJob.data.scheduledFor);
            await deliver([nextJob]);
            assert.equal((await runs(schedule.id)).length, 3);
          } finally {
            await db.pool.query(
              "UPDATE turns SET status='cancelled' WHERE session_id IN (SELECT turn_id FROM schedule_runs WHERE schedule_id=$1)",
              [schedule.id],
            );
            await request('DELETE', `/api/schedules/${schedule.id}`);
            watched.delete(account);
            clock = before;
          }
        },
      );
      await t.test(
        'a recurring schedule runs once to report its paused model, then skips planned fires while Run now and one-time runs still start',
        async () => {
          const before = clock;
          const schedule = await create({ cron: '*/15 * * * *' });
          const fire = async () => {
            const job = await jobFor(schedule.id);
            clock = new Date(job.data.scheduledFor);
            await deliver([job]);
            return (await runs(schedule.id)).length;
          };
          const settle = async (status: string, modelFailed = false) => {
            const [latest] = await runs(schedule.id);
            await db.pool.query('UPDATE turns SET status=$2 WHERE id=$1', [latest!.turnId, status]);
            await db.pool.query('UPDATE schedule_runs SET model_failed=$2 WHERE turn_id=$1', [
              latest!.turnId,
              modelFailed,
            ]);
          };
          modelPaused = true;
          try {
            assert.equal(await fire(), 1);
            await settle('failed', true);
            assert.equal(await fire(), 1);
            modelPaused = false;
            assert.equal(await fire(), 2);
            await settle('failed', true);
            modelPaused = true;
            assert.equal(await fire(), 2);
            assert.equal(await fire(), 2);
            const manual = await runNow(await saved(schedule.id));
            assert.equal(manual.statusCode, 200, manual.body);
            assert.equal((await runs(schedule.id)).length, 3);
            assert.deepEqual(
              (
                await db.pool.query('SELECT skipped FROM schedule_runs WHERE turn_id=$1', [
                  manual.json().turnId,
                ])
              ).rows[0].skipped.map((skip: { reason: string }) => skip.reason),
              ['paused', 'paused'],
            );
            await settle('succeeded');
            assert.equal(await fire(), 4);
            await settle('failed');
            assert.equal(await fire(), 5);
            await settle('failed', true);
            assert.equal(await fire(), 5);
            const once = await create({
              kind: 'once',
              runAt: new Date(clock.getTime() + 60_000).toISOString(),
            });
            const job = await jobFor(once.id);
            clock = new Date(job.data.scheduledFor);
            await deliver([job]);
            assert.equal((await runs(once.id)).length, 1);
            await request('DELETE', `/api/schedules/${once.id}`);
          } finally {
            modelPaused = false;
          }
          assert.equal(await fire(), 6);
          await settle('succeeded');
          await request('DELETE', `/api/schedules/${schedule.id}`);
          clock = before;
        },
      );
      await t.test('renaming a schedule keeps the skips recorded for its next run', async () => {
        const before = clock;
        const schedule = await create({ cron: '*/15 * * * *' });
        modelPaused = true;
        for (let i = 0; i < 3; i++) {
          const job = await jobFor(schedule.id);
          clock = new Date(job.data.scheduledFor);
          await deliver([job]);
          if (i === 0) {
            const [run] = await runs(schedule.id);
            await db.pool.query("UPDATE turns SET status='failed' WHERE id=$1", [run!.turnId]);
            await db.pool.query('UPDATE schedule_runs SET model_failed=true WHERE turn_id=$1', [
              run!.turnId,
            ]);
          }
        }
        modelPaused = false;
        const next = (await jobFor(schedule.id)).data.scheduledFor;
        const renamed = await request('PATCH', `/api/schedules/${schedule.id}`, {
          title: 'Renamed schedule',
        });
        assert.equal(renamed.statusCode, 200, renamed.body);
        const job = await jobFor(schedule.id);
        assert.equal(job.data.scheduledFor, next);
        clock = new Date(next);
        await deliver([job]);
        const [run] = await runs(schedule.id);
        const { skipped } = (
          await db.pool.query('SELECT skipped FROM schedule_runs WHERE turn_id=$1', [run!.turnId])
        ).rows[0];
        assert.equal(skipped.length, 2);
        await request('DELETE', `/api/schedules/${schedule.id}`);
        clock = before;
      });
      await t.test(
        'a resumed scheduled run records its observation on the original run',
        async () => {
          const before = clock;
          const schedule = await create({ cron: '0 9 * * 1' });
          clock = new Date(schedule.nextRun!);
          await deliver([await jobFor(schedule.id)]);
          const [run] = await runs(schedule.id);
          const observation = {
            status: 'verified',
            sourceUrl: 'https://watch.example.test/pricing',
            value: 'Pro 39 EUR',
            summary: 'Synthetic pricing observation.',
          };
          const record = (turnId: string, service = personal) =>
            thread.withTurnLock(turnId, (client) =>
              service.manage(
                'schedule_record_observation',
                observation,
                { sourceMessageId: null, turnId },
                { client },
              ),
            );
          const [continuation, unrelated] = [randomUUID(), randomUUID()];
          await db.pool.query("UPDATE turns SET status='waiting' WHERE id=$1", [run!.turnId]);
          await db.pool.query(
            `INSERT INTO turns(id,owner_id,thread_id,session_id,parent_turn_id,source,status,prompt)
           SELECT v.id,u.owner_id,u.thread_id,COALESCE(v.session,u.session_id),v.parent,v.source,'running','Synthetic work'
           FROM turns u,(VALUES($2::uuid,NULL::uuid,$1::uuid,'resume'),($3::uuid,$3::uuid,NULL::uuid,'user'))
             AS v(id,session,parent,source)
           WHERE u.id=$1`,
            [run!.turnId, continuation, unrelated],
          );
          await assert.rejects(record(unrelated), /no active scheduled run/);
          const other = createPersonalService({
            pool: db.pool,
            ownerId: 'another-owner',
            scheduler: thread.boss,
            enqueueTurn: thread.enqueueTurn,
            refresh() {},
          });
          await assert.rejects(record(continuation, other), /no active scheduled run/);
          await record(continuation);
          assert.equal((await runs(schedule.id))[0]!.observation?.value, 'Pro 39 EUR');
          await db.pool.query("UPDATE turns SET status='cancelled' WHERE id=ANY($1::uuid[])", [
            [run!.turnId, continuation, unrelated],
          ]);
          clock = before;
        },
      );
      await t.test(
        'a baseline added to an existing watch is what its next run compares with',
        async () => {
          const before = clock;
          const schedule = await create({ cron: '0 9 * * 1' });
          const baseline = {
            status: 'verified',
            sourceUrl: 'https://watch.example.test/pricing',
            value: 'Pro 29 EUR',
            summary: 'Synthetic pricing baseline.',
          };
          await personal.manage('schedule_update', {
            id: schedule.id,
            baselineObservation: baseline,
          });
          assert.equal((await saved(schedule.id)).baselineObservation?.value, 'Pro 29 EUR');
          assert.equal((await saved(schedule.id)).nextRun, schedule.nextRun);
          clock = new Date(schedule.nextRun!);
          await deliver([await jobFor(schedule.id)]);
          const [run] = await runs(schedule.id);
          await db.pool.query("UPDATE turns SET status='running' WHERE id=$1", [run!.turnId]);
          const recorded = (await personal.manage(
            'schedule_record_observation',
            { ...baseline, value: 'Pro 39 EUR' },
            { sourceMessageId: null, turnId: run!.turnId },
          )) as { previous: { value: string } | null };
          assert.equal(recorded.previous?.value, 'Pro 29 EUR');
          await db.pool.query("UPDATE turns SET status='succeeded' WHERE id=$1", [run!.turnId]);
          clock = new Date(clock.getTime() + 60_000);
          await personal.manage('schedule_update', {
            id: schedule.id,
            baselineObservation: { ...baseline, value: 'Pro 35 EUR' },
          });
          clock = new Date((await saved(schedule.id)).nextRun!);
          await deliver([await jobFor(schedule.id)]);
          const next = (await runs(schedule.id)).find((item) => item.turnId !== run!.turnId);
          await db.pool.query("UPDATE turns SET status='running' WHERE id=$1", [next!.turnId]);
          const rebased = (await personal.manage(
            'schedule_record_observation',
            { ...baseline, value: 'Pro 45 EUR' },
            { sourceMessageId: null, turnId: next!.turnId },
          )) as { previous: { value: string } | null };
          assert.equal(rebased.previous?.value, 'Pro 35 EUR');
          await db.pool.query("UPDATE turns SET status='succeeded' WHERE id=$1", [next!.turnId]);
          clock = before;
        },
      );
      await t.test(
        'restart preserves due jobs and replaces a failed dispatcher without replay',
        async () => {
          const schedule = await create({ kind: 'once', runAt: '2035-11-06T10:00:00Z' });
          const job = await jobFor(schedule.id);
          await personal.initialize({ workers: false });
          assert.equal((await jobFor(schedule.id)).id, job.id);
          await thread.boss.cancel('scheduled-task', job.id);
          clock = new Date('2035-11-07T10:00:00Z');
          await personal.initialize({ workers: false });
          const replacement = await jobFor(schedule.id);
          assert.notEqual(replacement.id, job.id);
          assert.equal(replacement.data.scheduledFor, schedule.runAt);
          await deliver([job]);
          assert.deepEqual(await runs(schedule.id), []);
          await deliver([replacement]);
          const lateRuns = await runs(schedule.id);
          assert.equal(lateRuns.length, 1);
          assert.match(
            (await db.pool.query('SELECT prompt FROM turns WHERE id=$1', [lateRuns[0]!.turnId]))
              .rows[0].prompt,
            /\nThis run was due at Tue,? 6 Nov 2035, 10:00 WET and started at Wed,? 7 Nov 2035, 10:00 WET\.$/,
          );
        },
      );
      await t.test(
        'a late recurring run says when it was due, when it started and what was skipped',
        async () => {
          const before = clock;
          clock = new Date('2035-11-07T10:00:00.000Z');
          const promptOf = async (id: string) => {
            const [run] = await runs(id);
            return (await db.pool.query('SELECT prompt FROM turns WHERE id=$1', [run!.turnId]))
              .rows[0].prompt as string;
          };
          const title = `${'x'.repeat(119)}\u{1F600} digest`;
          const onTime = await create({ cron: '0 8 * * *', title });
          clock = new Date(onTime.nextRun!);
          await deliver([await jobFor(onTime.id)]);
          const base = await promptOf(onTime.id);
          assert.doesNotMatch(base, /This run was due/);
          const late = await create({ cron: '0 8 * * *', title });
          clock = new Date(new Date(late.nextRun!).getTime() + 2 * 86_400_000 + 36_720_000);
          await deliver([await jobFor(late.id)]);
          const prompt = await promptOf(late.id);
          assert.match(
            prompt,
            /This run was due at Fri,? 9 Nov 2035, 08:00 WET and started at Sun,? 11 Nov 2035, 18:12 WET\. 2 later runs were skipped\.$/,
          );
          assert.equal(prompt.replace(/\nThis run was due.*$/, ''), base);
          const [lateRun] = await runs(late.id);
          const { thread_id: threadId } = (
            await db.pool.query('SELECT thread_id FROM turns WHERE id=$1', [lateRun!.turnId])
          ).rows[0];
          const posted = async () => {
            const client = await db.pool.connect();
            try {
              const id = await thread.insertAssistantMessage(
                client,
                { threadId, turnId: lateRun!.turnId },
                'Synthetic late result.',
              );
              return (await client.query('SELECT presentation FROM messages WHERE id=$1', [id]))
                .rows[0].presentation;
            } finally {
              client.release();
            }
          };
          const first = await posted();
          assert.deepEqual(
            {
              type: first?.type,
              title: first?.title,
              outcome: first?.outcome,
              dueAt: first?.dueAt,
              skipped: first?.skipped.map((skip: { at: string; reason: string }) => skip.reason),
            },
            {
              type: 'schedule-run',
              title: 'x'.repeat(119),
              outcome: 'ran',
              dueAt: '2035-11-09T08:00:00.000Z',
              skipped: ['stopped', 'stopped'],
            },
          );
          assert.equal(await posted(), null);
          clock = before;
        },
      );
      channels = await connect();
      const origin = await receive('Remind me in a minute.');

      await t.test('new schedules offer a phone channel until connected or declined', async () => {
        const job = (title: string) => ({
          title,
          prompt: `Send the ${title.toLowerCase()}.`,
          kind: 'once',
          runAt: new Date(clock.getTime() + 60_000).toISOString(),
          timeZone: 'Europe/Lisbon',
        });
        const created: string[] = [];
        const from = (turnId: string) => ({ turnId, sourceMessageId: origin.sourceMessageId });
        const save = async (turnId: string, title: string) => {
          const schedule = (await manageRouted(
            'schedule_create',
            job(title),
            from(turnId),
          )) as Schedule & { existing?: boolean };
          created.push(schedule.id);
          return schedule;
        };
        const offered = async () =>
          (
            await db.pool.query('SELECT phone_offer_turn FROM preferences WHERE owner_id=$1', [
              ownerId,
            ])
          ).rows[0]?.phone_offer_turn ?? null;
        const answer = async (choice: string) => {
          const response = await request('POST', '/api/phone-offer', { choice });
          assert.equal(response.statusCode, 200, response.body);
        };
        const form = async (title: string) => {
          const response = await request('POST', '/api/schedules', {
            ...job(title),
            kind: 'recurring',
            runAt: undefined,
            cron: '0 9 * * *',
          });
          assert.equal(response.statusCode, 200, response.body);
          const body = response.json<Schedule & { phoneOffer?: PhoneOffer }>();
          created.push(body.id);
          return body.phoneOffer;
        };
        const linked = phoneChannels;
        const unlinked = [
          { provider: 'telegram', status: 'setup_required', ownerLinked: false },
          {
            provider: 'whatsapp',
            status: 'setup_required',
            ownerLinked: false,
            available: false,
          },
        ];
        const providers = ['telegram', 'whatsapp'];
        try {
          phoneChannels = unlinked;
          const approved = await thread.enqueueTurn('Synthetic approved action.', {
            source: 'resume',
            parentTurnId: origin.turnId,
          });
          await save(approved, 'Phone offer reminder');
          assert.equal(await offered(), approved);
          assert.deepEqual(await phoneOffer.pending(), {
            turnId: approved,
            trigger: 'schedule',
            channels: providers,
          });
          await answer('telegram');
          assert.equal(await phoneOffer.pending(), undefined);
          assert.equal((await save(origin.turnId, 'Phone offer reminder')).existing, true);
          await manageRouted(
            'schedule_update',
            { id: created[0], title: 'Renamed phone offer reminder' },
            from(origin.turnId),
          );
          assert.equal(await offered(), null);
          for (const quiet of [
            await thread.enqueueTurn('Synthetic background work.', {
              source: 'resume',
              parentTurnId: origin.turnId,
              background: true,
            }),
            await thread.enqueueTurn('Synthetic scheduled run.', {
              source: 'schedule',
              background: false,
            }),
          ]) {
            await save(quiet, `Quiet reminder ${created.length}`);
            assert.equal(await offered(), null);
          }
          const taskId = randomUUID();
          const working = await thread.enqueueTurn('Synthetic task work.', {
            source: 'resume',
            parentTurnId: origin.turnId,
            background: true,
            sessionId: taskId,
          });
          const asked = randomUUID();
          await db.pool.query(
            `WITH task AS (INSERT INTO tasks(id,owner_id,turn_id,session_id,title,done_when,now_text)
               VALUES($1,$2,$3,$1,'Synthetic task','Synthetic result','Working')),
             question AS (INSERT INTO messages(id,owner_id,role,text,thread_id)
               SELECT $4,$2,'assistant','Synthetic approval',thread_id FROM turns WHERE id=$3)
             INSERT INTO approvals(id,owner_id,thread_id,turn_id,execution_turn_id,action,args,status,confirmation_message_id)
             SELECT $5,$2,thread_id,$3,$3,'NOD_schedule_create','{}','done',$4 FROM turns WHERE id=$3`,
            [taskId, ownerId, working, asked, randomUUID()],
          );
          await save(working, 'Task reminder');
          assert.deepEqual(await phoneOffer.pending(), {
            turnId: working,
            messageId: asked,
            trigger: 'schedule',
            channels: providers,
          });
          await answer('telegram');
          await db.pool.query('DELETE FROM approvals WHERE execution_turn_id=$1', [working]);
          await db.pool.query('DELETE FROM tasks WHERE id=$1', [taskId]);
          assert.deepEqual(await form('Form reminder'), {
            trigger: 'schedule',
            channels: providers,
          });
          phoneChannels = [unlinked[0]!, { ...linked[0]!, provider: 'whatsapp' }];
          await save(origin.turnId, 'Connected reminder');
          assert.equal(await offered(), null);
          assert.equal(await form('Connected form reminder'), undefined);
          phoneChannels = unlinked;
          phoneStatusFails = true;
          await save(origin.turnId, 'Unchecked reminder');
          assert.equal(await offered(), null);
          assert.equal(await form('Unchecked form reminder'), undefined);
          phoneStatusFails = false;
          await save(origin.turnId, 'Second phone offer reminder');
          assert.equal(await offered(), origin.turnId);
          phoneStatusFails = true;
          assert.equal(await phoneOffer.pending(), undefined);
          assert.equal(await offered(), origin.turnId);
          phoneStatusFails = false;
          assert.deepEqual(await phoneOffer.pending(), {
            turnId: origin.turnId,
            trigger: 'schedule',
            channels: providers,
          });
          phoneChannels = linked;
          assert.equal(await phoneOffer.pending(), undefined);
          assert.equal(await offered(), null);
          phoneChannels = unlinked;
          assert.equal(await phoneOffer.pending(), undefined);
          await save(origin.turnId, 'Third phone offer reminder');
          assert.equal(await offered(), origin.turnId);
          await answer('not_now');
          assert.equal(await offered(), null);
          await save(origin.turnId, 'Declined reminder');
          assert.equal(await offered(), null);
          assert.equal(await phoneOffer.pending(), undefined);
          assert.equal(await form('Declined form reminder'), undefined);
          assert.equal(
            (await request('POST', '/api/phone-offer', { choice: 'sms' })).statusCode,
            400,
          );
        } finally {
          phoneStatusFails = false;
          phoneChannels = linked;
          for (const id of new Set(created)) await request('DELETE', `/api/schedules/${id}`);
        }
      });

      await t.test('first completed web answer offers a phone channel once', async () => {
        const linked = phoneChannels;
        const unlinked = [
          { provider: 'telegram', status: 'setup_required', ownerLinked: false },
          { provider: 'whatsapp', status: 'setup_required', ownerLinked: false },
        ];
        const providers = ['telegram', 'whatsapp'];
        const withClient = async (fn: (client: import('pg').PoolClient) => Promise<void>) => {
          const client = await db.pool.connect();
          try {
            await client.query('BEGIN');
            await fn(client);
            await client.query('COMMIT');
          } finally {
            client.release();
          }
        };
        const resetPrefs = async () => {
          await db.pool.query(
            `UPDATE preferences SET phone_offer_dismissed=false, phone_offer_turn=NULL,
             phone_offer_trigger='schedule', phone_offer_first_answer_shown=false WHERE owner_id=$1`,
            [ownerId],
          );
        };
        const insertAnswer = async (turnId: string, text: string) => {
          await db.pool.query(
            `INSERT INTO messages(id,owner_id,thread_id,turn_id,role,text)
             SELECT $1,$2,thread_id,$3,'assistant',$4 FROM turns WHERE id=$3`,
            [randomUUID(), ownerId, turnId, text],
          );
        };
        try {
          phoneChannels = unlinked;
          await resetPrefs();
          await db.pool.query(
            `UPDATE turns SET status='cancelled' WHERE owner_id=$1 AND source IN ('user','resume') AND channel='web' AND status='succeeded'`,
            [ownerId],
          );
          await thread.clearChatContext(undefined, randomUUID(), { channel: 'web' });
          const folded = await thread.submitUserMessage('Quick follow-up folded in.', [], {
            channel: 'web',
          });
          await db.pool.query(`UPDATE turns SET status='succeeded' WHERE id=$1`, [folded.turnId]);
          const first = await thread.submitUserMessage('First web question.', [], {
            channel: 'web',
          });
          await db.pool.query(`UPDATE turns SET status='waiting' WHERE id=$1`, [first.turnId]);
          const resumed = await thread.enqueueTurn('Approved continuation.', {
            source: 'resume',
            parentTurnId: first.turnId,
            channel: 'web',
          });
          await db.pool.query(`UPDATE turns SET status='succeeded' WHERE id=$1`, [resumed]);
          await withClient((client) => phoneOffer.answered(client, resumed));
          assert.equal(await phoneOffer.pending(), undefined);

          await insertAnswer(resumed, 'Here is your first answer.');
          await withClient((client) => phoneOffer.answered(client, resumed));
          assert.deepEqual(await phoneOffer.pending(), {
            turnId: resumed,
            trigger: 'first_answer',
            channels: providers,
          });

          await thread.clearChatContext(undefined, randomUUID(), { channel: 'web' });
          assert.equal(await phoneOffer.pending(), undefined);

          const second = await thread.submitUserMessage('Second web question.', [], {
            channel: 'web',
          });
          await db.pool.query(`UPDATE turns SET status='succeeded' WHERE id=$1`, [second.turnId]);
          await insertAnswer(second.turnId, 'Second answer.');
          await withClient((client) => phoneOffer.answered(client, second.turnId));
          assert.equal(await phoneOffer.pending(), undefined);

          await resetPrefs();
          await withClient((client) => phoneOffer.answered(client, second.turnId));
          assert.equal(await phoneOffer.pending(), undefined);

          await db.pool.query(
            `UPDATE turns SET status='cancelled' WHERE owner_id=$1 AND source IN ('user','resume') AND channel='web' AND status='succeeded'`,
            [ownerId],
          );
          await resetPrefs();
          const withSchedule = await thread.submitUserMessage('Remind me tomorrow.', [], {
            channel: 'web',
          });
          await db.pool.query(`UPDATE turns SET status='succeeded' WHERE id=$1`, [
            withSchedule.turnId,
          ]);
          await insertAnswer(withSchedule.turnId, 'Scheduled it for you.');
          await withClient((client) => phoneOffer.saved(client, withSchedule.turnId));
          await withClient((client) => phoneOffer.answered(client, withSchedule.turnId));
          assert.deepEqual(await phoneOffer.pending(), {
            turnId: withSchedule.turnId,
            trigger: 'schedule',
            channels: providers,
          });
        } finally {
          phoneChannels = linked;
          await resetPrefs();
        }
      });

      await t.test('the sleep notice shows once a schedule is due until acknowledged', async () => {
        const paused = (
          await db.pool.query<{ id: string }>(
            'UPDATE schedules SET enabled=false WHERE owner_id=$1 AND enabled RETURNING id',
            [ownerId],
          )
        ).rows.map((row) => row.id);
        const created: string[] = [];
        const daily = { kind: 'recurring', cron: '0 9 * * *' };
        try {
          assert.equal(await sleepNotice.pending(), false);
          created.push((await create({ ...daily, title: 'Notice reminder' })).id);
          await db.pool.query(`UPDATE schedules SET default_key='first-brief' WHERE id=$1`, [
            created[0],
          ]);
          assert.equal(await sleepNotice.pending(), false);
          await db.pool.query('UPDATE schedules SET default_key=NULL WHERE id=$1', [created[0]]);
          assert.equal(await sleepNotice.pending(), true);
          assert.equal((await request('POST', '/api/sleep-notice')).statusCode, 200);
          assert.equal(await sleepNotice.pending(), false);
          created.push((await create({ ...daily, title: 'Second notice reminder' })).id);
          assert.equal(await sleepNotice.pending(), false);
        } finally {
          for (const id of created) await request('DELETE', `/api/schedules/${id}`);
          await db.pool.query('UPDATE schedules SET enabled=true WHERE id=ANY($1)', [paused]);
        }
      });

      await t.test(
        'scheduled runs start in the chat app the owner used last and keep their instruction',
        async () => {
          const continuation = await thread.enqueueTurn('Synthetic continuation.', {
            source: 'resume',
          });
          const provenance = { ...origin, turnId: continuation };
          const schedule = await createRouted(provenance);
          const stored = (
            await db.pool.query('SELECT authority FROM schedules WHERE id=$1', [schedule.id])
          ).rows[0];
          assert.equal(
            stored.authority.messages.find(
              (message: { id: string }) => message.id === origin.sourceMessageId,
            )?.text,
            'Remind me in a minute.',
          );
          const manual = await runNow(schedule);
          assert.equal(manual.statusCode, 200, manual.body);
          const manualTurn = manual.json().turnId;
          assert.deepEqual(
            (
              await db.pool.query('SELECT channel,channel_source_id FROM turns WHERE id=$1', [
                manualTurn,
              ])
            ).rows[0],
            { channel: origin.channel, channel_source_id: null },
          );
          await db.pool.query("UPDATE turns SET status='succeeded' WHERE id=$1", [manualTurn]);
          const [replyId, fileId] = [randomUUID(), randomUUID()];
          const file = { id: randomUUID(), name: 'fixture.csv', mimeType: 'text/csv', size: 13 };
          for (const [id, text, seconds, attachments] of [
            [replyId, 'The synthetic reminder went to the chat app.', 0, []],
            [fileId, '', 1, [{ ...file, url: `/api/artifacts/${file.id}` }]],
          ] as const)
            await db.pool.query(
              `INSERT INTO messages(id,owner_id,thread_id,turn_id,role,text,created_at,attachments)
               SELECT $1,owner_id,thread_id,id,'assistant',$3,now()+$4 * interval '1 second',$5::jsonb
               FROM turns WHERE id=$2`,
              [id, manualTurn, text, seconds, JSON.stringify(attachments)],
            );
          const history = (await runs(schedule.id)).find((run) => run.turnId === manualTurn);
          assert.equal(history?.messageText, 'The synthetic reminder went to the chat app.');
          assert.equal(history?.attachmentMessageId, fileId);
          const moved = await receive('Hello from my other chat app.', 'phone-thread', 'whatsapp');
          assert.notEqual(moved.channel, origin.channel);
          const later = await runNow(await saved(schedule.id));
          assert.equal(later.statusCode, 200, later.body);
          assert.equal(
            (await db.pool.query('SELECT channel FROM turns WHERE id=$1', [later.json().turnId]))
              .rows[0].channel,
            moved.channel,
          );
          await db.pool.query("UPDATE turns SET status='succeeded' WHERE id=$1", [
            later.json().turnId,
          ]);
          pairings.push({
            channelId: 'telegram',
            accountId: 'fixture-bot',
            senderId: 'fixture-owner',
            senderName: 'Synthetic owner',
            messageId: randomUUID(),
            threadId: 'paired-thread',
            code: 'fixture-code',
            sentAt: new Date(),
          });
          await channels!.drain();
          const paired = await runNow(await saved(schedule.id));
          assert.equal(paired.statusCode, 200, paired.body);
          const pairedTurn = paired.json().turnId;
          assert.equal(
            (await db.pool.query('SELECT channel FROM turns WHERE id=$1', [pairedTurn])).rows[0]
              .channel,
            origin.channel,
          );
          await db.pool.query("UPDATE turns SET status='succeeded' WHERE id=$1", [pairedTurn]);
          await db.pool.query(
            `INSERT INTO messages(id,owner_id,thread_id,turn_id,role,text)
             SELECT $1,owner_id,thread_id,id,'assistant',$3 FROM turns WHERE id=$2`,
            [randomUUID(), pairedTurn, 'The synthetic reminder reached the paired chat.'],
          );
          await channels!.drain();
          assert.ok(
            sent.some(
              (item) =>
                item.channelId === 'telegram' &&
                item.threadId === 'paired-thread' &&
                item.text === 'The synthetic reminder reached the paired chat.',
            ),
          );
          assert.deepEqual(
            (
              await db.pool.query('SELECT authority FROM schedule_runs WHERE turn_id=$1', [
                manualTurn,
              ])
            ).rows[0],
            {
              authority: stored.authority,
            },
          );
          const sameThread = await receive('Remind me in a minute again.');
          const otherThread = await receive('Remind me in a minute.', 'other-thread');
          for (const [route, timing, reused] of [
            [provenance, {}, true],
            [provenance, { prompt: 'Send the reworded synthetic reminder.' }, true],
            [provenance, { title: 'Reworded synthetic reminder' }, true],
            [sameThread, {}, true],
            [otherThread, {}, true],
            [
              provenance,
              { title: 'Another synthetic reminder', prompt: 'Send another synthetic reminder.' },
              false,
            ],
          ] as const) {
            const created = (await createRouted(route, timing)) as Schedule & {
              existing?: boolean;
            };
            assert.equal(created.id === schedule.id, reused);
            assert.equal(created.existing === true, reused);
          }
          const pinned = { connectionId: randomUUID(), modelId: 'fixture-model', effort: 'high' };
          await db.pool.query('UPDATE schedules SET model=$2 WHERE id=$1', [
            schedule.id,
            JSON.stringify(pinned),
          ]);
          assert.equal((await createRouted(provenance)).id, schedule.id);
          const repinned = { ...pinned, modelId: 'fixture-other-model' };
          const again = await createRouted(provenance, { model: repinned });
          assert.equal(again.id, schedule.id);
          assert.deepEqual(again.model, repinned);
          for (const sourceOwner of [ownerId, 'foreign-source']) {
            const sourceThread = randomUUID();
            const sourceTurn = randomUUID();
            const sourceMessage = randomUUID();
            await db.pool.query('INSERT INTO threads(id,owner_id,archived_at) VALUES($1,$2,$3)', [
              sourceThread,
              sourceOwner,
              sourceOwner === ownerId ? new Date() : null,
            ]);
            await db.pool.query(
              "INSERT INTO turns(id,owner_id,thread_id,source,prompt) VALUES($1,$2,$3,'user','Unrelated source.')",
              [sourceTurn, sourceOwner, sourceThread],
            );
            await db.pool.query(
              "INSERT INTO messages(id,owner_id,thread_id,turn_id,role,text) VALUES($1,$2,$3,$4,'user','Unrelated source.')",
              [sourceMessage, sourceOwner, sourceThread, sourceTurn],
            );
            const unownedSource = { turnId: continuation, sourceMessageId: sourceMessage };
            await assert.rejects(createRouted(unownedSource), /unavailable/);
            await assert.rejects(
              personal.manage(
                'schedule_update',
                { id: schedule.id, prompt: 'Substituted instruction.' },
                unownedSource,
              ),
              /unavailable/,
            );
          }
          await assert.rejects(
            createRouted(origin, { channel: 'telegram:arbitrary', threadId: 'other' }),
          );
          await assert.rejects(
            personal.manage('schedule_update', { id: schedule.id, deliveryChannel: 'web' }),
          );
          await assert.rejects(
            createRouted({ ...origin, sourceMessageId: randomUUID() }),
            /unavailable/,
          );
          const foreign = randomUUID();
          const foreignThread = randomUUID();
          await db.pool.query("INSERT INTO threads(id,owner_id) VALUES($1,'foreign')", [
            foreignThread,
          ]);
          await db.pool.query(
            "INSERT INTO turns(id,owner_id,thread_id,source,prompt,channel) VALUES($1,'foreign',$2,'schedule','Other',$3)",
            [foreign, foreignThread, origin.channel],
          );
          await assert.rejects(
            createRouted({ turnId: foreign, sourceMessageId: null }),
            /unavailable/,
          );
        },
      );
      await t.test(
        'schedule changes retain exact owner evidence and bind each run to its revision',
        async () => {
          const withdrawn = await receive('Withdrawn synthetic request.');
          await db.pool.query('UPDATE turns SET withdrawn=true WHERE id=$1', [withdrawn.turnId]);
          const context = await receive('Look at the synthetic budget folder.');
          const asked = await receive('Check it every morning.');
          const schedule = await createRouted(asked, {
            title: 'Synthetic budget check',
            prompt: 'Check the synthetic budget folder.',
          });
          const evidence = async () =>
            (await db.pool.query('SELECT authority FROM schedules WHERE id=$1', [schedule.id]))
              .rows[0].authority;
          const first = await evidence();
          assert.equal(
            first.messages.find((message: { id: string }) => message.id === asked.sourceMessageId)
              ?.text,
            'Check it every morning.',
          );
          assert.ok(
            !first.messages.some(
              (message: { id: string }) => message.id === context.sourceMessageId,
            ),
          );
          assert.ok(
            !first.messages.some(
              (message: { id: string }) => message.id === withdrawn.sourceMessageId,
            ),
          );
          const change = await receive('Make it cheaper.');
          for (const prompt of ['Check the folder cheaply.', 'Check the folder more cheaply.'])
            await manageRouted('schedule_update', { id: schedule.id, prompt }, change);
          const changed = await evidence();
          assert.equal(
            changed.messages.filter(
              (message: { id: string }) => message.id === change.sourceMessageId,
            ).length,
            1,
          );
          assert.ok(
            changed.messages.some(
              (message: { id: string }) => message.id === asked.sourceMessageId,
            ),
          );
          const manual = await runNow(await saved(schedule.id));
          assert.equal(manual.statusCode, 200, manual.body);
          assert.deepEqual((await turnOrigin(manual.json().turnId))?.scheduleInstruction, changed);
          for (let index = 0; index < 11; index++) {
            const update = await receive(`Use synthetic format ${index}.`);
            await manageRouted(
              'schedule_update',
              { id: schedule.id, prompt: `Read the folder with format ${index}.` },
              update,
            );
          }
          assert.ok(
            (await evidence()).messages.some(
              (message: { id: string }) => message.id === asked.sourceMessageId,
            ),
          );
          assert.deepEqual((await turnOrigin(manual.json().turnId))?.scheduleInstruction, changed);
          await db.pool.query("UPDATE turns SET status='succeeded',finished_at=now() WHERE id=$1", [
            manual.json().turnId,
          ]);
          const beforeRestart = await evidence();
          await personal.initialize({ workers: false });
          assert.deepEqual(await evidence(), beforeRestart);
          const timing = await receive('Move it to the next day.');
          await manageRouted(
            'schedule_update',
            { id: schedule.id, runAt: new Date(clock.getTime() + 86_400_000).toISOString() },
            timing,
          );
          assert.ok(
            (await evidence()).messages.some(
              (message: { id: string }) => message.id === timing.sourceMessageId,
            ),
          );
          await db.pool.query('UPDATE turns SET withdrawn=true WHERE id=$1', [timing.turnId]);
          await assert.rejects(
            validateOwnerInstructions(db.pool, ownerId, await evidence()),
            /withdrawn or unavailable/,
          );
          const edited = await request('PATCH', `/api/schedules/${schedule.id}`, {
            prompt: 'Owner-written synthetic prompt.',
          });
          assert.equal(edited.statusCode, 200, edited.body);
          const reset = await evidence();
          assert.equal(reset.messages.length, 1);
          assert.equal(reset.messages[0].id, null);
          assert.equal(reset.messages[0].text, 'Owner-written synthetic prompt.');
        },
      );
      await t.test(
        'a schedule created in a task retains the allowed earlier chat and exact proposal',
        async () => {
          const background = await receive('The synthetic task board is in Documents/board.');
          const asked = await receive('Check it every morning.');
          const current = (
            await db.pool.query('SELECT thread_id FROM turns WHERE id=$1', [asked.turnId])
          ).rows[0];
          await db.pool.query("UPDATE turns SET status='running',started_at=now() WHERE id=$1", [
            asked.turnId,
          ]);
          const task = await tasks.execute(
            { threadId: current.thread_id, turnId: asked.turnId },
            {
              action: 'start',
              title: 'Synthetic board schedule',
              message: 'Set the synthetic schedule.',
              doneWhen: 'The schedule exists.',
              now: 'Set the schedule.',
            },
            asked.sourceMessageId,
          );
          assert.ok(task && 'id' in task);
          const started = new Date(Date.now() - 3 * 86_400_000);
          await db.pool.query('UPDATE tasks SET created_at=$2 WHERE id=$1', [task.id, started]);
          for (const [source, age] of [
            [background, 60_000],
            [asked, 1_000],
          ] as const)
            await db.pool.query('UPDATE messages SET created_at=$2 WHERE id=$1', [
              source.sourceMessageId,
              new Date(started.getTime() - age),
            ]);
          const unrelated = await receive('Send the separate synthetic invoice to Lena.');
          const child = (await db.pool.query('SELECT id FROM turns WHERE task_id=$1', [task.id]))
            .rows[0];
          const schedule = await createRouted(
            { turnId: child.id, sourceMessageId: asked.sourceMessageId },
            { title: 'Synthetic task schedule', prompt: 'Read Documents/board.' },
          );
          const authority = (
            await db.pool.query('SELECT authority FROM schedules WHERE id=$1', [schedule.id])
          ).rows[0].authority;
          assert.ok(
            !authority.messages.some(
              (message: { id: string }) => message.id === background.sourceMessageId,
            ),
          );
          assert.equal(
            authority.messages.find(
              (message: { id: string }) => message.id === asked.sourceMessageId,
            )?.text,
            'Check it every morning.',
          );
          assert.ok(
            !authority.messages.some(
              (message: { id: string }) => message.id === unrelated.sourceMessageId,
            ),
          );
          const proposalId = randomUUID();
          const proposal = 'Read the synthetic board every Friday?';
          await db.pool.query(
            "INSERT INTO messages(id,owner_id,thread_id,turn_id,role,text) VALUES($1,$2,$3,$4,'assistant',$5)",
            [proposalId, ownerId, current.thread_id, asked.turnId, proposal],
          );
          const reply = await receive('Do that every Friday.');
          await db.pool.query('UPDATE messages SET reply_to_message_id=$2 WHERE id=$1', [
            reply.sourceMessageId,
            proposalId,
          ]);
          const accepted = await createRouted(reply, {
            title: 'Synthetic proposal schedule',
            prompt: 'Read the synthetic board on Friday.',
          });
          const record = (
            await db.pool.query('SELECT authority FROM schedules WHERE id=$1', [accepted.id])
          ).rows[0].authority;
          assert.deepEqual(
            record.messages.find((message: { id: string }) => message.id === reply.sourceMessageId)
              ?.replyTo,
            { id: proposalId, text: proposal },
          );
        },
      );
      await t.test(
        'legacy schedule instructions migrate once without inventing earlier context',
        async () => {
          const source = await receive('Read the synthetic legacy board every Friday.');
          const schedule = await create({
            title: 'Synthetic legacy evidence',
            prompt: 'Read the synthetic legacy board.',
            kind: 'once',
            runAt: new Date(clock.getTime() + 60_000).toISOString(),
          });
          const manual = await runNow(schedule);
          assert.equal(manual.statusCode, 200, manual.body);
          await db.pool.query(
            'ALTER TABLE schedules ADD COLUMN authority_instruction text, ADD COLUMN authority_source_message_id uuid, ADD COLUMN authority_context jsonb; ALTER TABLE schedule_runs ADD COLUMN authority_instruction text, ADD COLUMN authority_source_message_id uuid, ADD COLUMN authority_context jsonb;',
          );
          for (const table of ['schedules', 'schedule_runs'])
            await db.pool.query(
              `UPDATE ${table} SET authority=NULL,authority_instruction=$2,authority_source_message_id=$3 WHERE ${table === 'schedules' ? 'id' : 'schedule_id'}=$1`,
              [
                schedule.id,
                'Read the synthetic legacy board every Friday.',
                source.sourceMessageId,
              ],
            );
          const sourceTime = new Date(Date.now() - 3 * 86_400_000).toISOString();
          await db.pool.query('UPDATE messages SET created_at=$2 WHERE id=$1', [
            source.sourceMessageId,
            sourceTime,
          ]);
          const incomplete = await create({
            title: 'Synthetic legacy correction',
            kind: 'once',
            runAt: new Date(clock.getTime() + 60_000).toISOString(),
          });
          await db.pool.query(
            'UPDATE schedules SET authority=NULL,authority_instruction=$2,authority_source_message_id=$3,authority_context=$4 WHERE id=$1',
            [
              incomplete.id,
              'Send the synthetic report every Friday.',
              source.sourceMessageId,
              JSON.stringify({ changes: ['Only summarize in Nod. Never send email.'] }),
            ],
          );
          await personal.initialize({ workers: false });
          const migrated = (
            await db.pool.query('SELECT authority FROM schedules WHERE id=$1', [schedule.id])
          ).rows[0].authority;
          assert.equal(migrated.messages.length, 1);
          assert.equal(migrated.messages[0].id, source.sourceMessageId);
          assert.equal(new Date(migrated.messages[0].at).toISOString(), sourceTime);
          assert.equal(migrated.messages[0].text, 'Read the synthetic legacy board every Friday.');
          const run = (await turnOrigin(manual.json().turnId))?.scheduleInstruction;
          assert.equal(run?.messages[0]?.id, source.sourceMessageId);
          assert.equal(run?.messages[0]?.text, migrated.messages[0].text);
          assert.equal(new Date(run!.messages[0]!.at).toISOString(), sourceTime);
          const incompleteEvidence = async () =>
            (await db.pool.query('SELECT authority FROM schedules WHERE id=$1', [incomplete.id]))
              .rows[0].authority;
          await assert.rejects(
            validateOwnerInstructions(db.pool, ownerId, await incompleteEvidence()),
            /changes without source records/,
          );
          const metadata = await request('PATCH', `/api/schedules/${incomplete.id}`, {
            title: 'Synthetic renamed legacy schedule',
          });
          assert.equal(metadata.statusCode, 200, metadata.body);
          await assert.rejects(
            validateOwnerInstructions(db.pool, ownerId, await incompleteEvidence()),
            /changes without source records/,
          );
          const stale = await jobFor(incomplete.id);
          await deliver([stale]);
          const paused = await saved(incomplete.id);
          assert.equal(paused.enabled, false);
          assert.equal(paused.nextRun, null);
          assert.equal(paused.needsInstruction, true);
          assert.equal((await personal.getSchedule(incomplete.id)).needsInstruction, true);
          assert.equal((await runs(incomplete.id)).length, 0);
          await deliver([stale]);
          const skip = [{ at: stale.data.scheduledFor, reason: 'instruction' }];
          assert.deepEqual(
            (await db.pool.query('SELECT skipped FROM schedules WHERE id=$1', [incomplete.id]))
              .rows[0].skipped,
            skip,
          );
          const resume = { id: incomplete.id, enabled: true };
          for (const check of [
            personal.prepareScheduleChange,
            personal.validateReview,
            personal.manage,
          ])
            await assert.rejects(check('schedule_update', resume), {
              statusCode: 400,
              notRun: true,
            });
          assert.equal(
            (await request('PATCH', `/api/schedules/${incomplete.id}`, { enabled: true }))
              .statusCode,
            400,
          );
          const replacement = await request('PATCH', `/api/schedules/${incomplete.id}`, {
            enabled: true,
            prompt: paused.prompt,
          });
          assert.equal(replacement.statusCode, 200, replacement.body);
          assert.equal(replacement.json().needsInstruction, false);
          assert.equal((await saved(incomplete.id)).needsInstruction, false);
          await deliver([stale]);
          const resumed = await runNow(await saved(incomplete.id));
          assert.equal(resumed.statusCode, 200, resumed.body);
          assert.deepEqual(
            (
              await db.pool.query('SELECT skipped FROM schedule_runs WHERE turn_id=$1', [
                resumed.json().turnId,
              ])
            ).rows[0].skipped,
            skip,
          );
          await personal.initialize({ workers: false });
          assert.deepEqual(
            (await db.pool.query('SELECT authority FROM schedules WHERE id=$1', [schedule.id]))
              .rows[0].authority,
            migrated,
          );
        },
      );
      await t.test('scheduled cache retention follows the actual recurring cadence', async () => {
        const before = clock;
        try {
          clock = new Date('2035-10-26T12:00:00.000Z');
          for (const [cron, delay, expected] of [
            ['*/3 * * * *', 0, 'short'],
            ['*/15 * * * *', 20 * 60_000, 'long'],
            ['0 * * * *', 0, undefined],
          ] as const) {
            const schedule = await create({ cron });
            const job = await jobFor(schedule.id);
            clock = new Date(new Date(job.data.scheduledFor).getTime() + delay);
            await deliver([job]);
            const [run] = await runs(schedule.id);
            assert.equal(await personal.scheduleCache(run!.turnId), expected);
            assert.equal(
              (await request('DELETE', `/api/schedules/${schedule.id}`)).statusCode,
              200,
            );
          }
          const once = await create({
            kind: 'once',
            runAt: new Date(clock.getTime() + 60_000).toISOString(),
          });
          const job = await jobFor(once.id);
          clock = new Date(job.data.scheduledFor);
          await deliver([job]);
          const [run] = await runs(once.id);
          assert.equal(await personal.scheduleCache(run!.turnId), undefined);
          assert.equal(await personal.scheduleCache(randomUUID()), undefined);
          assert.equal((await request('DELETE', `/api/schedules/${once.id}`)).statusCode, 200);
        } finally {
          clock = before;
        }
      });
    } finally {
      await channels?.close();
      await app.close();
      await thread.stopThreadWorkers();
      await db.pool.end();
      await admin.query(`DROP SCHEMA IF EXISTS ${bossSchema} CASCADE`);
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  },
);

test('scheduled controls reconcile pause and delete after a client timeout', async (t) => {
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<!doctype html><div id="root"></div>', {
    url: 'https://nod.example.test/',
    pretendToBeVisual: true,
  });
  const globals = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    HTMLButtonElement: dom.window.HTMLButtonElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    NodeFilter: dom.window.NodeFilter,
    Event: dom.window.Event,
    CustomEvent: dom.window.CustomEvent,
    MutationObserver: dom.window.MutationObserver,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
    cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const originals = new Map(
    Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
  );
  for (const [key, value] of Object.entries(globals))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  t.mock.method(AbortSignal, 'timeout', (duration: number) => {
    const controller = new AbortController();
    setTimeout(
      () => controller.abort(new DOMException('The operation timed out.', 'TimeoutError')),
      duration / 50,
    );
    return controller.signal;
  });
  const schedule: Schedule = {
    id: randomUUID(),
    title: 'Delayed schedule',
    prompt: 'Synthetic reminder.',
    kind: 'recurring',
    cron: '0 9 * * *',
    runAt: null,
    timeZone: 'UTC',
    enabled: true,
    revision: 1,
    nextRun: null,
    lastRun: null,
    activeRun: null,
    baselineObservation: null,
    watch: null,
    model: null,
    monthlyUsd: null,
    runUsd: null,
  };
  let current: Schedule | null = schedule;
  const mutations: string[] = [];
  const attempts: string[] = [];
  let savedInstruction: unknown;
  let mutationDelay = 650;
  let finishAfterAbort = false;
  let holdNextMutation = false;
  const heldMutations: Array<() => void> = [];
  let reads = 0;
  t.mock.method(globalThis, 'fetch', async (path: RequestInfo | URL, options?: RequestInit) => {
    assert.equal(String(path), `/api/schedules${options?.method ? `/${schedule.id}` : ''}`);
    if (!options?.method) {
      reads++;
      return Response.json(current ? [current] : []);
    }
    if (options.method === 'PATCH') {
      const body = JSON.parse(String(options.body));
      if ('prompt' in body) {
        savedInstruction = body;
        return Response.json({ ...schedule, needsInstruction: false, revision: 2 });
      }
      assert.deepEqual(
        body,
        'title' in body
          ? { title: 'My unsaved title', expectedRevision: 1 }
          : { enabled: false, expectedRevision: 1 },
      );
    } else assert.equal(options.method, 'DELETE');
    attempts.push(options.method);
    const signal = options.signal;
    const held = holdNextMutation;
    holdNextMutation = false;
    return new Promise<Response>((resolve, reject) => {
      const commit = () => {
        if (options.method === 'PATCH') {
          if (current?.revision !== 1) {
            resolve(Response.json({ error: 'Schedule changed.' }, { status: 409 }));
            return;
          }
          mutations.push(options.method);
          current = { ...schedule, enabled: false, revision: 2 };
          resolve(Response.json(current));
        } else {
          if (!current) {
            resolve(Response.json({ error: 'Schedule not found.' }, { status: 404 }));
            return;
          }
          mutations.push(options.method!);
          current = null;
          resolve(Response.json({ ok: true }));
        }
      };
      const timer = held ? undefined : setTimeout(commit, mutationDelay);
      if (held) heldMutations.push(commit);
      signal?.addEventListener(
        'abort',
        () => {
          if (!finishAfterAbort && timer) clearTimeout(timer);
          reject(signal.reason);
        },
        { once: true },
      );
    });
  });
  const { act, createElement, Fragment } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { pageDataCache } = await import('../src/web/lib/page-data-cache.ts');
  const { PauseSwitch, PlanToast, ScheduleEditor, useDirectChange } =
    await import('../src/web/components/plan-controls.tsx');
  const { DeletePlan } = await import('../src/web/components/delete-plan.tsx');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  pageDataCache.clear();
  pageDataCache.update('/api/schedules', () => [schedule]);
  const root = createRoot(dom.window.document.getElementById('root')!);
  t.after(async () => {
    await act(async () => root.unmount());
    pageDataCache.clear();
    dom.window.close();
    for (const [key, value] of originals)
      if (value) Object.defineProperty(globalThis, key, value);
      else Reflect.deleteProperty(globalThis, key);
  });
  function Controls() {
    const change = useDirectChange(schedule.id);
    return createElement(
      Fragment,
      null,
      createElement(PauseSwitch, { schedule, change }),
      createElement(ScheduleEditor, { schedule, change }),
    );
  }
  await act(async () =>
    root.render(
      createElement(
        Fragment,
        null,
        createElement(PlanToast),
        createElement(Controls),
        createElement(DeletePlan, { id: schedule.id, title: schedule.title }),
      ),
    ),
  );
  const click = async (selector: string) => {
    const button = dom.window.document.querySelector<HTMLButtonElement>(selector);
    assert.ok(button);
    await act(async () => button.click());
  };
  const buttonByText = (label: string) =>
    [...dom.window.document.querySelectorAll<HTMLButtonElement>('button')].find(
      (candidate) => candidate.textContent?.trim() === label,
    );
  const clickButton = async (label: string) => {
    const button = buttonByText(label);
    assert.ok(button);
    await act(async () => button.click());
  };
  const release = async () => {
    const commit = heldMutations.shift();
    assert.ok(commit);
    await act(async () => commit());
  };
  const waitFor = async (ready: () => boolean, name: string, timeoutMs = 5000) => {
    for (let waited = 0; !ready(); waited += 50) {
      if (waited >= timeoutMs) assert.fail(`Timed out waiting for ${name}`);
      await act(async () => {
        t.mock.timers.tick(50);
        await new Promise((resolve) => setImmediate(resolve));
      });
    }
  };
  await click('[role="switch"]');
  assert.equal(
    dom.window.document.querySelector('[role="switch"]')?.hasAttribute('disabled'),
    true,
  );
  await waitFor(
    () =>
      mutations.length === 1 &&
      dom.window.document.querySelector('[role="switch"]')?.hasAttribute('disabled') === false,
    'initial pause',
  );
  assert.match(
    dom.window.document.querySelector('.plan-toast')?.textContent ?? '',
    /Paused Delayed schedule/,
  );
  assert.equal(
    dom.window.document.querySelector('[role="switch"]')?.hasAttribute('disabled'),
    false,
  );
  await click('button[aria-label="Delete schedule Delayed schedule"]');
  await click('.delete-plan-actions button.button-destructive');
  assert.match(
    dom.window.document.querySelector('.delete-plan-dialog')?.textContent ?? '',
    /Deleting/,
  );
  await waitFor(
    () => dom.window.document.querySelector('.delete-plan-dialog') === null,
    'initial deletion',
  );
  assert.equal(dom.window.document.querySelector('.delete-plan-dialog'), null);
  assert.deepEqual(mutations, ['PATCH', 'DELETE']);
  current = schedule;
  mutationDelay = 1200;
  finishAfterAbort = true;
  const beforeReads = reads;
  await click('[role="switch"]');
  assert.equal(
    dom.window.document.querySelector('[role="switch"]')?.hasAttribute('disabled'),
    true,
  );
  await waitFor(
    () =>
      current?.enabled === false &&
      reads > beforeReads &&
      dom.window.document.querySelector('[role="switch"]')?.hasAttribute('disabled') === false,
    'pause after client timeout',
  );
  assert.equal(current.enabled, false);
  assert.match(
    dom.window.document.querySelector('.plan-toast')?.textContent ?? '',
    /Paused Delayed schedule/,
  );
  assert.equal(
    dom.window.document.querySelector('[role="switch"]')?.hasAttribute('disabled'),
    false,
  );
  assert.ok(reads > beforeReads);
  assert.deepEqual(mutations, ['PATCH', 'DELETE', 'PATCH']);
  await click('button[aria-label="Delete schedule Delayed schedule"]');
  await click('.delete-plan-actions button.button-destructive');
  await waitFor(
    () => current === null && dom.window.document.querySelector('.delete-plan-dialog') === null,
    'deletion after client timeout',
  );
  assert.equal(dom.window.document.querySelector('.delete-plan-dialog'), null);
  assert.equal(current, null);
  assert.deepEqual(mutations, ['PATCH', 'DELETE', 'PATCH', 'DELETE']);
  current = schedule;
  holdNextMutation = true;
  await click('button[aria-label="Delete schedule Delayed schedule"]');
  await click('.delete-plan-actions button.button-destructive');
  await waitFor(
    () =>
      dom.window.document
        .querySelector('.delete-plan-dialog')
        ?.textContent?.includes('The deletion may still finish.') === true,
    'unresolved deletion',
  );
  assert.match(
    dom.window.document.querySelector('.delete-plan-dialog')?.textContent ?? '',
    /deletion may still finish/i,
  );
  assert.equal(
    dom.window.document
      .querySelector('.delete-plan-actions button.button-destructive')
      ?.hasAttribute('disabled'),
    true,
  );
  assert.deepEqual(mutations, ['PATCH', 'DELETE', 'PATCH', 'DELETE']);
  assert.equal(current, schedule);
  await release();
  await click('.delete-plan-actions button.button-outline');
  await waitFor(
    () => dom.window.document.querySelector('.delete-plan-dialog') === null,
    'confirmed late deletion',
  );
  assert.equal(dom.window.document.querySelector('.delete-plan-dialog'), null);
  assert.equal(current, null);
  assert.deepEqual(mutations, ['PATCH', 'DELETE', 'PATCH', 'DELETE', 'DELETE']);
  current = schedule;
  holdNextMutation = true;
  await click('[role="switch"]');
  await waitFor(
    () =>
      dom.window.document
        .querySelector('.plan-toast')
        ?.textContent?.includes('may still finish') === true,
    'unresolved pause',
  );
  assert.equal(
    dom.window.document.querySelector('[role="switch"]')?.hasAttribute('disabled'),
    true,
  );
  assert.equal(buttonByText('Try again'), undefined);
  assert.equal(current, schedule);
  assert.equal(attempts.filter((method) => method === 'PATCH').length, 3);
  await clickButton('Check status');
  await waitFor(() => Boolean(buttonByText('Try again')), 'qualified pause retry');
  assert.ok(dom.window.document.querySelector('[role="switch"]')?.hasAttribute('disabled'));
  mutationDelay = 650;
  await clickButton('Try again');
  await waitFor(
    () =>
      current?.enabled === false &&
      dom.window.document.querySelector('[role="switch"]')?.hasAttribute('disabled') === false,
    'retried pause',
  );
  assert.equal(current.enabled, false);
  assert.equal(
    dom.window.document.querySelector('[role="switch"]')?.hasAttribute('disabled'),
    false,
  );
  await release();
  assert.deepEqual(mutations, ['PATCH', 'DELETE', 'PATCH', 'DELETE', 'DELETE', 'PATCH']);
  assert.equal(attempts.filter((method) => method === 'PATCH').length, 4);
  current = schedule;
  holdNextMutation = true;
  await click('button[aria-label="Delete schedule Delayed schedule"]');
  await click('.delete-plan-actions button.button-destructive');
  await waitFor(
    () =>
      dom.window.document
        .querySelector('.delete-plan-dialog')
        ?.textContent?.includes('The deletion may still finish.') === true,
    'unresolved deletion before retry',
  );
  assert.equal(attempts.filter((method) => method === 'DELETE').length, 4);
  assert.equal(buttonByText('Try deleting again'), undefined);
  await clickButton('Check status');
  await waitFor(() => Boolean(buttonByText('Try deleting again')), 'qualified deletion retry');
  assert.equal(
    [...dom.window.document.querySelectorAll<HTMLButtonElement>('.delete-plan-actions button')]
      .find((button) => button.textContent?.trim() === 'Delete schedule')
      ?.hasAttribute('disabled'),
    true,
  );
  mutationDelay = 650;
  await clickButton('Try deleting again');
  await waitFor(
    () => current === null && dom.window.document.querySelector('.delete-plan-dialog') === null,
    'retried deletion',
  );
  assert.equal(current, null);
  assert.equal(dom.window.document.querySelector('.delete-plan-dialog'), null);
  await release();
  assert.deepEqual(mutations, ['PATCH', 'DELETE', 'PATCH', 'DELETE', 'DELETE', 'PATCH', 'DELETE']);
  assert.equal(attempts.filter((method) => method === 'DELETE').length, 5);
  current = { ...schedule, title: 'Changed elsewhere', revision: 2 };
  mutationDelay = 0;
  await click('button[aria-label="Edit schedule Delayed schedule"]');
  const title = dom.window.document.querySelector<HTMLInputElement>('.schedule-editor-form input');
  assert.ok(title);
  await act(async () => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!.call(
      title,
      'My unsaved title',
    );
    title.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  });
  assert.equal(buttonByText('Save changes')?.hasAttribute('disabled'), false);
  await clickButton('Save changes');
  assert.equal(attempts.filter((method) => method === 'PATCH').length, 5);
  await waitFor(
    () =>
      dom.window.document
        .querySelector('.schedule-editor-dialog')
        ?.textContent?.includes('Schedule changed.') === true,
    'editor conflict',
  );
  assert.equal(title.value, 'My unsaved title');
  assert.ok(dom.window.document.querySelector('.schedule-editor-dialog'));
  assert.deepEqual(mutations, ['PATCH', 'DELETE', 'PATCH', 'DELETE', 'DELETE', 'PATCH', 'DELETE']);

  schedule.enabled = false;
  schedule.needsInstruction = true;
  await act(async () => root.render(createElement(Controls)));
  await click('button[aria-label="Edit schedule Delayed schedule"]');
  await click('.schedule-editor-form [role="checkbox"]');
  await click('.schedule-editor-form button[type="submit"]');
  assert.deepEqual(savedInstruction, {
    prompt: schedule.prompt,
    expectedRevision: schedule.revision,
  });
});

test('waiting scheduled runs open their pending question without starting another run (LAB-1215)', async (t) => {
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<!doctype html><div id="root"></div>', {
    url: 'https://nod.example.test/tasks',
    pretendToBeVisual: true,
  });
  const globals = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Event: dom.window.Event,
    CustomEvent: dom.window.CustomEvent,
    MutationObserver: dom.window.MutationObserver,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const originals = new Map(
    Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
  );
  for (const [key, value] of Object.entries(globals))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  const { act, createElement } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { pageDataCache } = await import('../src/web/lib/page-data-cache.ts');
  const { Scheduled } = await import('../src/web/pages/tasks.tsx');
  const root = createRoot(dom.window.document.getElementById('root')!);
  t.after(async () => {
    await act(async () => root.unmount());
    pageDataCache.clear();
    dom.window.close();
    for (const [key, value] of originals)
      if (value) Object.defineProperty(globalThis, key, value);
      else Reflect.deleteProperty(globalThis, key);
  });
  pageDataCache.clear();
  const completed: ScheduleRun = {
    id: randomUUID(),
    scheduleId: randomUUID(),
    title: 'Synthetic account report',
    turnId: randomUUID(),
    scheduledFor: '2035-10-25T09:00:00.000Z',
    timeZone: 'UTC',
    createdAt: '2035-10-25T09:00:00.000Z',
    status: 'succeeded',
    error: null,
    observation: null,
    messageId: randomUUID(),
    messagePreview: 'Synthetic report ready.',
    messageText: 'Synthetic report ready.',
    attachmentMessageId: null,
  };
  const queued: ScheduleRun = {
    ...completed,
    id: randomUUID(),
    turnId: randomUUID(),
    scheduledFor: '2035-10-26T09:00:00.000Z',
    createdAt: '2035-10-26T09:00:00.000Z',
    status: 'queued',
    messageId: null,
    messagePreview: null,
    messageText: null,
  };
  let schedule: Schedule = {
    id: completed.scheduleId,
    title: completed.title,
    prompt: 'Read the report at https://reports.example.test and summarize it in Nod.',
    kind: 'recurring',
    cron: '0 9 * * *',
    runAt: null,
    timeZone: 'UTC',
    enabled: true,
    revision: 1,
    nextRun: '2035-10-27T09:00:00.000Z',
    lastRun: completed,
    activeRun: null,
    baselineObservation: null,
    watch: null,
    monthlyUsd: null,
    runUsd: null,
    model: null,
  };
  const historyPath = `/api/schedule-runs?scheduleId=${schedule.id}&limit=10`;
  let history: ScheduleHistory = { runs: [completed], nextCursor: null };
  const mutations: string[] = [];
  let releaseStop = () => {};
  let stopWait: Promise<void> | undefined;
  let stopFailure = false;
  let releaseSchedules = () => {};
  let scheduleWait: Promise<void> | undefined;
  let oneTime: Schedule | undefined;
  const fetchPage = async (input: RequestInfo | URL, options?: RequestInit) => {
    const path = String(input);
    const method = options?.method ?? 'GET';
    if (method !== 'GET') {
      mutations.push(`${method} ${path}`);
      assert.equal(method, 'POST');
      if (path.endsWith('/stop')) {
        if (stopFailure) throw new TypeError('Synthetic stop response lost.');
        await stopWait;
        return Response.json({ ok: true });
      }
      assert.equal(path, `/api/schedules/${schedule.id}/run`);
      schedule = {
        ...schedule,
        lastRun: queued,
        activeRun: {
          runId: queued.id,
          turnId: queued.turnId,
          status: 'queued',
          questionMessageId: null,
        },
      };
      history = { runs: [queued, completed], nextCursor: null };
      return Response.json({ turnId: queued.turnId, activeRun: schedule.activeRun });
    }
    if (path === '/api/schedules') {
      const response = oneTime ? [schedule, oneTime] : [schedule];
      await scheduleWait;
      return Response.json(response);
    }
    if (path === '/api/tasks') return Response.json([]);
    assert.equal(path, historyPath);
    return Response.json(history);
  };
  t.mock.method(globalThis, 'fetch', fetchPage).mock.mockImplementationOnce(async () => {
    pageDataCache.revalidateActive('/api/schedules');
    return Response.json([]);
  });
  await pageDataCache.refresh('/api/schedules');
  const asked: string[] = [];
  const focused: unknown[] = [];
  dom.window.addEventListener('nod:focus-message', (event) =>
    focused.push((event as CustomEvent).detail),
  );
  await act(async () =>
    root.render(createElement(Scheduled, { onAsk: (text) => asked.push(text) })),
  );
  const runNow = dom.window.document.querySelector<HTMLButtonElement>(
    `button[aria-label="Run now for ${schedule.title}"]`,
  );
  assert.ok(runNow);
  await act(async () => runNow.click());
  const expectedMutations = [`POST /api/schedules/${schedule.id}/run`];
  assert.deepEqual(mutations, expectedMutations);

  const questionId = randomUUID();
  const question = 'May I use your saved login for reports.example.test for this report?';
  const waiting: ScheduleRun = {
    ...queued,
    status: 'waiting',
    messageId: questionId,
    messagePreview: question,
    messageText: question,
  };
  schedule = {
    ...schedule,
    lastRun: waiting,
    activeRun: {
      runId: waiting.id,
      turnId: waiting.turnId,
      status: 'waiting',
      questionMessageId: questionId,
    },
  };
  history = { runs: [waiting, completed], nextCursor: null };
  await act(async () => {
    await pageDataCache.refresh('/api/schedules', true);
    await pageDataCache.refresh(historyPath, true);
  });
  const needsInput = dom.window.document.querySelector<HTMLButtonElement>(
    `button[aria-label="Needs your input for ${schedule.title}"]`,
  );
  assert.ok(needsInput);
  await act(async () => needsInput.click());
  assert.deepEqual(
    mutations,
    expectedMutations,
    'Opening the question must not start another run.',
  );
  assert.deepEqual(asked, [], 'Opening the question must not post a new chat request.');
  assert.deepEqual(
    focused,
    [{ messageId: questionId }],
    'Needs your input must open the waiting run’s existing question in Chat.',
  );

  const resumedQuestionId = randomUUID();
  schedule = {
    ...schedule,
    activeRun: {
      runId: waiting.id,
      turnId: randomUUID(),
      status: 'waiting',
      questionMessageId: resumedQuestionId,
    },
  };
  await act(async () => pageDataCache.refresh('/api/schedules', true));
  const resumedInput = dom.window.document.querySelector<HTMLButtonElement>(
    `button[aria-label="Needs your input for ${schedule.title}"]`,
  );
  assert.ok(resumedInput);
  await act(async () => resumedInput.click());
  assert.deepEqual(focused, [{ messageId: questionId }, { messageId: resumedQuestionId }]);

  for (const status of ['queued', 'running', 'waiting'] as const) {
    schedule = {
      ...schedule,
      activeRun: { ...schedule.activeRun!, status, questionMessageId: null },
    };
    await act(async () => pageDataCache.refresh('/api/schedules', true));
    const button = dom.window.document.querySelector<HTMLButtonElement>(
      `button[aria-label$=" for ${schedule.title}"][aria-live="polite"]`,
    );
    assert.ok(button);
    assert.equal(button.disabled, true);
    await act(async () => button.click());
  }
  assert.deepEqual(mutations, expectedMutations);
  assert.deepEqual(asked, []);
  assert.deepEqual(focused, [{ messageId: questionId }, { messageId: resumedQuestionId }]);

  const confirmedTurnId = schedule.activeRun!.turnId;
  stopWait = new Promise<void>((resolve) => (releaseStop = resolve));
  scheduleWait = new Promise<void>((resolve) => (releaseSchedules = resolve));
  let staleRefresh: Promise<void>;
  await act(async () => {
    staleRefresh = pageDataCache.refresh('/api/schedules', true);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  const confirmedStop = dom.window.document.querySelector<HTMLButtonElement>(
    `button[aria-label="Stop this run for ${schedule.title}"]`,
  );
  assert.ok(confirmedStop);
  await act(async () => confirmedStop.click());
  schedule = { ...schedule, activeRun: null };
  await act(async () => {
    releaseStop();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  assert.equal(
    Boolean(
      dom.window.document.querySelector(`button[aria-label="Stop this run for ${schedule.title}"]`),
    ),
    false,
  );
  assert.equal(pageDataCache.getSnapshot<Schedule[]>('/api/schedules').data?.[0].activeRun, null);
  let replacementRefresh: Promise<void>;
  await act(async () => {
    replacementRefresh = pageDataCache.refresh('/api/schedules', true);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  assert.equal(
    Boolean(
      dom.window.document.querySelector(`button[aria-label="Stop this run for ${schedule.title}"]`),
    ),
    false,
  );
  await act(async () => {
    releaseSchedules();
    await Promise.all([staleRefresh!, replacementRefresh!]);
  });
  assert.equal(pageDataCache.getSnapshot<Schedule[]>('/api/schedules').data?.[0].activeRun, null);
  expectedMutations.push(`POST /api/schedules/${schedule.id}/runs/${confirmedTurnId}/stop`);
  assert.deepEqual(mutations, expectedMutations);
  schedule = {
    ...schedule,
    activeRun: {
      runId: randomUUID(),
      turnId: randomUUID(),
      status: 'running',
      questionMessageId: null,
    },
  };
  await act(async () => pageDataCache.refresh('/api/schedules', true));

  const stoppedTurnId = schedule.activeRun!.turnId;
  stopWait = new Promise<void>((resolve) => (releaseStop = resolve));
  const stopButton = dom.window.document.querySelector<HTMLButtonElement>(
    `button[aria-label="Stop this run for ${schedule.title}"]`,
  );
  assert.ok(stopButton);
  await act(async () => stopButton.click());
  const stopMutation = `POST /api/schedules/${schedule.id}/runs/${stoppedTurnId}/stop`;
  assert.deepEqual(mutations, [...expectedMutations, stopMutation]);
  assert.equal(stopButton.disabled, true);
  const nextTurnId = randomUUID();
  schedule = {
    ...schedule,
    activeRun: {
      runId: randomUUID(),
      turnId: nextTurnId,
      status: 'queued',
      questionMessageId: null,
    },
  };
  await act(async () => pageDataCache.refresh('/api/schedules', true));
  await act(async () => stopButton.click());
  assert.deepEqual(mutations, [...expectedMutations, stopMutation]);
  scheduleWait = new Promise<void>((resolve) => (releaseSchedules = resolve));
  await act(async () => {
    releaseStop();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  assert.equal(stopButton.disabled, false);
  assert.deepEqual(mutations, [...expectedMutations, stopMutation]);
  await act(async () => {
    releaseSchedules();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  assert.equal(
    pageDataCache.getSnapshot<Schedule[]>('/api/schedules').data?.[0].activeRun?.turnId,
    nextTurnId,
  );
  assert.equal(schedule.activeRun?.turnId, nextTurnId);
  assert.equal(schedule.enabled, true);
  stopFailure = true;
  const currentStop = dom.window.document.querySelector<HTMLButtonElement>(
    `button[aria-label="Stop this run for ${schedule.title}"]`,
  );
  assert.ok(currentStop);
  assert.equal(currentStop.disabled, false);
  await act(async () => {
    currentStop.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  assert.match(
    dom.window.document.body.textContent ?? '',
    /Could not confirm that this run stopped/,
  );
  assert.equal(schedule.enabled, true);
  assert.equal(mutations.length, expectedMutations.length + 2);
  assert.equal(mutations.at(-1), `POST /api/schedules/${schedule.id}/runs/${nextTurnId}/stop`);
  schedule = { ...schedule, activeRun: null };
  await act(async () => pageDataCache.refresh('/api/schedules', true));
  assert.equal(
    Boolean(
      dom.window.document.querySelector(`button[aria-label="Stop this run for ${schedule.title}"]`),
    ),
    false,
  );

  oneTime = {
    ...schedule,
    id: randomUUID(),
    title: 'Synthetic one-time review',
    kind: 'once',
    cron: null,
    runAt: schedule.nextRun,
    lastRun: null,
  };
  await act(async () => pageDataCache.refresh('/api/schedules', true));
  assert.equal(dom.window.document.querySelector('details.schedule-inactive'), null);
  oneTime = {
    ...oneTime,
    enabled: false,
    nextRun: null,
    activeRun: {
      runId: randomUUID(),
      turnId: randomUUID(),
      status: 'running',
      questionMessageId: null,
    },
  };
  await act(async () => pageDataCache.refresh('/api/schedules', true));
  const inactive = dom.window.document.querySelector<HTMLDetailsElement>(
    'details.schedule-inactive',
  );
  assert.ok(inactive?.open, 'A one-time run stays visible when it moves into Inactive.');
  oneTime = { ...oneTime, activeRun: null };
  await act(async () => pageDataCache.refresh('/api/schedules', true));
  assert.equal(inactive.open, true);
});

test('failed app reads on scheduled runs keep Run now and are not classified as model failures', async (t) => {
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<!doctype html><div id="root"></div>', {
    url: 'https://nod.example.test/tasks',
    pretendToBeVisual: true,
  });
  const globals = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Event: dom.window.Event,
    CustomEvent: dom.window.CustomEvent,
    MutationObserver: dom.window.MutationObserver,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const originals = new Map(
    Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
  );
  for (const [key, value] of Object.entries(globals))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  const { act, createElement } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { ScheduleRunTrack } = await import('../src/web/components/schedule-run.tsx');
  const { pageDataCache } = await import('../src/web/lib/page-data-cache.ts');
  const { Scheduled } = await import('../src/web/pages/tasks.tsx');
  const root = createRoot(dom.window.document.getElementById('root')!);
  t.after(async () => {
    await act(async () => root.unmount());
    pageDataCache.clear();
    dom.window.close();
    for (const [key, value] of originals)
      if (value) Object.defineProperty(globalThis, key, value);
      else Reflect.deleteProperty(globalThis, key);
  });

  const baseNotice = {
    version: 1 as const,
    type: 'schedule-run' as const,
    sources: [],
    scheduleId: randomUUID(),
    revision: 1,
    title: 'Synthetic inbox brief',
    dueAt: '2035-10-25T09:00:00.000Z',
    startedAt: '2035-10-25T09:00:05.000Z',
    timeZone: 'UTC',
    skipped: [],
    outcome: 'failed' as const,
  };

  await act(async () =>
    root.render(
      createElement(ScheduleRunTrack, {
        run: {
          ...baseNotice,
          reason: 'upstream HTTP 401: Synthetic app token expired.',
        },
      }),
    ),
  );
  assert.match(dom.window.document.body.textContent ?? '', /Run now/);
  assert.match(dom.window.document.body.textContent ?? '', /Synthetic app token expired/);
  assert.equal(dom.window.document.querySelector('a[href="/settings/models"]'), null);

  await act(async () =>
    root.render(
      createElement(ScheduleRunTrack, {
        run: {
          ...baseNotice,
          reason: 'OpenAI HTTP 401: Invalid API key.',
          link: 'models',
        },
      }),
    ),
  );
  assert.doesNotMatch(dom.window.document.body.textContent ?? '', /Run now/);
  assert.ok(dom.window.document.querySelector('a[href="/settings/models"]'));

  await act(async () =>
    root.render(
      createElement(ScheduleRunTrack, {
        run: { ...baseNotice, reason: 'Synthetic app is down.', acted: true },
      }),
    ),
  );
  assert.match(dom.window.document.body.textContent ?? '', /Synthetic app is down/);
  assert.equal(dom.window.document.querySelector('button'), null);

  pageDataCache.clear();
  const scheduleId = randomUUID();
  const appFailedRun: ScheduleRun = {
    id: randomUUID(),
    scheduleId,
    title: 'Synthetic inbox brief',
    turnId: randomUUID(),
    scheduledFor: '2035-10-25T09:00:00.000Z',
    timeZone: 'UTC',
    createdAt: '2035-10-25T09:00:05.000Z',
    status: 'failed',
    error: 'upstream HTTP 401: Synthetic app token expired.',
    observation: null,
    messageId: null,
    messagePreview: null,
    messageText: null,
    attachmentMessageId: null,
  };
  const schedule: Schedule = {
    id: scheduleId,
    title: appFailedRun.title,
    prompt: 'Summarize unread mail.',
    kind: 'recurring',
    cron: '0 9 * * *',
    runAt: null,
    timeZone: 'UTC',
    enabled: true,
    revision: 1,
    nextRun: '2035-10-26T09:00:00.000Z',
    lastRun: appFailedRun,
    activeRun: null,
    baselineObservation: null,
    watch: null,
    monthlyUsd: null,
    runUsd: null,
    model: null,
  };
  const historyPath = `/api/schedule-runs?scheduleId=${schedule.id}&limit=10`;
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const path = String(input);
    if (path === '/api/schedules') return Response.json([schedule]);
    if (path === '/api/tasks') return Response.json([]);
    assert.equal(path, historyPath);
    return Response.json({ runs: [appFailedRun], nextCursor: null });
  });
  await pageDataCache.refresh('/api/schedules');
  await act(async () => root.render(createElement(Scheduled, { onAsk: () => {} })));
  const toggle = dom.window.document.querySelector<HTMLButtonElement>('button.schedule-row-title');
  assert.ok(toggle);
  await act(async () => toggle.click());
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  assert.match(dom.window.document.body.textContent ?? '', /Synthetic app token expired/);
  assert.equal(dom.window.document.querySelector('a[href="/settings/models"]'), null);
});

test(
  'schedule ideas read only the owner’s eligible messages and refresh at most once a day',
  { skip: !process.env.TEST_DATABASE_URL },
  async (t) => {
    const schema = `test_schedule_ideas_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
    const admin = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
    await admin.query(`CREATE SCHEMA ${schema}`);
    const url = new URL(process.env.TEST_DATABASE_URL!);
    url.searchParams.set('options', `-c search_path=${schema}`);
    const pool = new pg.Pool({ connectionString: url.href });
    t.after(async () => {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    });
    await pool.query(`CREATE TABLE messages(id uuid PRIMARY KEY,owner_id text,thread_id uuid,turn_id uuid,role text,text text,
        attachments jsonb NOT NULL DEFAULT '[]',approval_answer text,suggestions jsonb,bot_id uuid,created_at timestamptz);
      CREATE TABLE turns(id uuid PRIMARY KEY,owner_id text,message_id uuid,withdrawn boolean NOT NULL DEFAULT false);
      CREATE TABLE approvals(owner_id text,source_message_id uuid,action text);
      CREATE TABLE preferences(owner_id text,time_zone text);
      CREATE TABLE schedules(owner_id text,title text);`);
    const thread = randomUUID();
    const say = async (
      owner: string,
      role: string,
      text: string,
      minutes: number,
      extra: { turn?: string; attachments?: unknown[]; suggestions?: unknown } = {},
    ) => {
      const id = randomUUID();
      await pool.query(
        `INSERT INTO messages(id,owner_id,thread_id,turn_id,role,text,attachments,suggestions,created_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,now()-make_interval(mins=>$9))`,
        [
          id,
          owner,
          thread,
          extra.turn ?? null,
          role,
          text,
          JSON.stringify(extra.attachments ?? []),
          extra.suggestions ? JSON.stringify(extra.suggestions) : null,
          minutes,
        ],
      );
      return id;
    };
    const withdrawn = randomUUID();
    await pool.query("INSERT INTO turns(id,owner_id,withdrawn) VALUES($1,'owner-a',true)", [
      withdrawn,
    ]);
    await say('owner-a', 'user', 'I send synthetic invoices every Friday.', 90);
    await say('owner-a', 'user', 'Withdrawn synthetic plan.', 80, { turn: withdrawn });
    await say('owner-a', 'assistant', 'Assistant synthetic reply.', 70, {
      suggestions: { tasks: [{ title: 'Plan my synthetic fortnight' }] },
    });
    await say('owner-a', 'user', 'Plan my synthetic fortnight', 60);
    await say('owner-a', 'user', 'Synthetic photo caption.', 55, { attachments: [{ id: 'a' }] });
    const saved = await say('owner-a', 'user', 'Remember my synthetic gym day.', 50);
    await pool.query(
      "INSERT INTO approvals(owner_id,source_message_id,action) VALUES('owner-a',$1,'NOD_memory_save')",
      [saved],
    );
    await say('owner-a', 'user', 'Fresh synthetic message.', 1);
    await say('owner-b', 'user', 'Other owner synthetic detail.', 40);
    await pool.query("INSERT INTO schedules VALUES('owner-a','Recap my week'),('owner-b','Other')");
    const inputs: Array<{ messages: string[]; schedules: string[]; apps: string[] }> = [];
    const { createScheduleIdeas } = await import('../src/server/schedule-ideas.ts');
    const ideas = createScheduleIdeas({
      pool,
      ownerId: 'owner-a',
      curator: {
        id: 'fixture',
        configured: true,
        async curate({ task, input }) {
          assert.equal(task, 'ideas');
          inputs.push(input as (typeof inputs)[number]);
          return {
            ideas: [
              { title: 'Remind me to take my synthetic pills', when: 'Daily', sensitive: true },
              { title: 'Remind me to send my invoices', when: 'Fridays', sensitive: false },
              {
                title: 'Brief me on my day',
                when: 'Weekday mornings',
                app: 'googlecalendar',
                sensitive: false,
              },
              { title: 'Recap my week', when: 'Fridays', sensitive: false },
              {
                title: 'Sum up my Slack threads',
                when: 'Every evening',
                app: 'slack',
                sensitive: false,
              },
            ],
          };
        },
      },
      memory: async () => ({ enabled: true, sensitive: false }),
      limitReached: async () => false,
      apps: async () => ['googlecalendar'],
      run: (work) => work(),
    });
    await ideas.initialize();
    const app = Fastify();
    ideas.registerRoutes(app);
    t.after(() => app.close());
    const shown = async () => {
      const response = await app.inject({ method: 'GET', url: '/api/schedules/ideas' });
      await ideas.refresh();
      return response.json().ideas;
    };
    assert.deepEqual(await shown(), []);
    assert.deepEqual(inputs, [
      {
        messages: ['I send synthetic invoices every Friday.'],
        schedules: ['Recap my week'],
        apps: ['googlecalendar'],
      },
    ]);
    const expected = [
      { title: 'Remind me to send my invoices', when: 'Fridays' },
      { title: 'Brief me on my day', when: 'Weekday mornings', app: 'googlecalendar' },
    ];
    assert.deepEqual(await shown(), expected);
    assert.deepEqual(
      (await pool.query('SELECT ideas FROM schedule_ideas')).rows[0].ideas,
      expected,
    );
    await say('owner-a', 'user', 'I plan my synthetic week on Mondays.', 20);
    await shown();
    assert.equal(inputs.length, 1);
    await pool.query("UPDATE schedule_ideas SET checked_at=now()-interval '25 hours'");
    await shown();
    assert.deepEqual(inputs[1]?.messages, [
      'I send synthetic invoices every Friday.',
      'I plan my synthetic week on Mondays.',
    ]);
    await pool.query("UPDATE schedule_ideas SET checked_at=now()-interval '25 hours'");
    assert.deepEqual(await shown(), expected);
    assert.equal(inputs.length, 2);
    await say(
      'owner-a',
      'user',
      'Help me schedule this: Remind me to send my invoices, fridays. Ask me one question at a time for anything you need.',
      0,
    );
    assert.deepEqual(await shown(), expected.slice(1));
  },
);

test(
  'a new Nod offers themes only from its owner’s eligible messages, never sensitive ones, before the owner writes',
  { skip: !process.env.TEST_DATABASE_URL },
  async (t) => {
    const schema = `test_bot_themes_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
    const admin = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
    await admin.query(`CREATE SCHEMA ${schema}`);
    const url = new URL(process.env.TEST_DATABASE_URL!);
    url.searchParams.set('options', `-c search_path=${schema}`);
    const pool = new pg.Pool({ connectionString: url.href });
    t.after(async () => {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    });
    await pool.query(`CREATE TABLE threads(id uuid PRIMARY KEY,owner_id text,archived_at timestamptz);
      CREATE TABLE messages(id uuid PRIMARY KEY,owner_id text,thread_id uuid,turn_id uuid,role text,text text,
        attachments jsonb NOT NULL DEFAULT '[]',approval_answer text,suggestions jsonb,bot_id uuid,created_at timestamptz);
      CREATE TABLE turns(id uuid PRIMARY KEY,owner_id text,message_id uuid,withdrawn boolean NOT NULL DEFAULT false);
      CREATE TABLE approvals(owner_id text,source_message_id uuid,action text);
      CREATE TABLE preferences(owner_id text,time_zone text);
      CREATE TABLE bots(id uuid PRIMARY KEY,owner_id text,name text,job text,archived_at timestamptz);`);
    const thread = randomUUID();
    await pool.query('INSERT INTO threads VALUES($1,$2,NULL)', [thread, 'owner-a']);
    const say = async (
      owner: string,
      role: string,
      text: string,
      minutes: number,
      bot?: string,
    ) => {
      const id = randomUUID();
      await pool.query(
        `INSERT INTO messages(id,owner_id,thread_id,role,text,bot_id,created_at)
         VALUES($1,$2,$3,$4,$5,$6,now()-make_interval(mins=>$7))`,
        [id, owner, thread, role, text, bot ?? null, minutes],
      );
      return id;
    };
    const [penny, nova, quill, archived] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await pool.query(
      `INSERT INTO bots VALUES($1,'owner-a','Penny','Track my bills',NULL),($2,'owner-a','Nova','',NULL),
       ($3,'owner-a','Quill','',NULL),($4,'owner-a','Archived','',NULL),($5,'owner-b','Other','Other synthetic job',NULL)`,
      [penny, nova, quill, archived, randomUUID()],
    );
    await say('owner-a', 'user', 'I run a synthetic gym on weekends.', 90);
    await say('owner-a', 'user', 'Fresh synthetic message.', 1);
    await say('owner-b', 'user', 'Other owner synthetic detail.', 40);
    const greeting = await say('owner-a', 'assistant', 'Hi, I’m Nova.', 0, nova);
    await say('owner-a', 'assistant', 'Hi, I’m Quill.', 0, quill);
    await say('owner-a', 'user', 'Watch my synthetic flights', 0, quill);
    const archivedGreeting = await say('owner-a', 'assistant', 'Hi, I’m Archived.', 0, archived);
    const inputs: unknown[] = [];
    let memory = { enabled: false, sensitive: false };
    let allowed = false;
    const shutdown = new AbortController();
    const { createBotThemes } = await import('../src/server/bot-themes.ts');
    const themes = createBotThemes({
      pool,
      ownerId: 'owner-a',
      curator: {
        id: 'fixture',
        configured: true,
        async curate({ task, input, automatic }, signal) {
          assert.equal(task, 'ideas');
          assert.equal(automatic, true);
          assert.equal(signal, shutdown.signal);
          inputs.push(input);
          if (inputs.length === 1)
            await pool.query('UPDATE bots SET name=$2 WHERE id=$1', [nova, 'Nova Two']);
          else await pool.query('UPDATE threads SET archived_at=now() WHERE id=$1', [thread]);
          return {
            themes: [
              { title: 'Help me run the gym', sensitive: false },
              { title: 'Help me with my synthetic therapy', sensitive: true },
              { title: 'Help me run the gym.', sensitive: false },
            ],
          };
        },
      },
      memory: async () => memory,
      limitReached: async () => false,
      allowed: async () => allowed,
      signal: shutdown.signal,
      run: (work) => work(),
    });
    await themes.offer(nova);
    assert.deepEqual(inputs, []);
    allowed = true;
    await themes.offer(nova);
    assert.deepEqual(inputs, []);
    memory = { enabled: true, sensitive: false };
    await themes.offer(nova);
    await themes.offer(quill);
    assert.equal(inputs.length, 1);
    assert.deepEqual(inputs[0], {
      messages: ['I run a synthetic gym on weekends.'],
      helpers: [
        { name: 'Penny', job: 'Track my bills' },
        { name: 'Quill', job: '' },
        { name: 'Archived', job: '' },
      ],
    });
    await themes.offer(archived);
    assert.equal(inputs.length, 2);
    assert.equal(
      (
        await pool.query('SELECT 1 FROM messages WHERE id=$1 AND suggestions IS NOT NULL', [
          archivedGreeting,
        ])
      ).rowCount,
      0,
    );
    shutdown.abort();
    await themes.offer(archived);
    assert.equal(inputs.length, 2);
    const offered = (
      await pool.query('SELECT bot_id,text,suggestions FROM messages WHERE suggestions IS NOT NULL')
    ).rows;
    assert.equal(offered.length, 1);
    assert.equal(offered[0].bot_id, nova);
    assert.match(offered[0].text, /^Hi, I’m Nova Two\./);
    assert.equal(offered[0].suggestions.intro, offered[0].text);
    assert.deepEqual(
      offered[0].suggestions.tasks.map(({ title, origin }: { title: string; origin: string }) => [
        title,
        origin,
      ]),
      [['Help me run the gym', 'helper']],
    );
    assert.equal(
      (
        await pool.query('SELECT 1 FROM messages WHERE id=$1 AND suggestions IS NOT NULL', [
          greeting,
        ])
      ).rowCount,
      1,
    );
  },
);

test('a pause in the engine resets how long it has been awake', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.parse('2035-10-26T12:00:00Z') });
  const { awakeMs } = (await import(
    `../src/server/awake.ts?${randomUUID()}`
  )) as typeof import('../src/server/awake.ts');
  const pass = (ticks: number) => {
    for (let tick = 0; tick < ticks; tick++) t.mock.timers.tick(5_000);
  };
  pass(4);
  assert.equal(awakeMs(), Number.POSITIVE_INFINITY);
  t.mock.timers.setTime(Date.now() + 60_000);
  assert.equal(awakeMs(), 0);
  pass(1);
  assert.equal(awakeMs(), 0);
  pass(6);
  assert.equal(awakeMs(), 30_000);
});
test(
  'transactional schedule, task and memory writes complete on a single-connection pool without re-entrant checkouts',
  { skip: !process.env.TEST_DATABASE_URL, timeout: 15_000 },
  async (t) => {
    const suffix = randomUUID().replaceAll('-', '').slice(0, 16);
    const schema = `test_single_pool_${suffix}`;
    const bossSchema = `test_single_boss_${suffix}`;
    const admin = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
    await admin.query(`CREATE SCHEMA ${schema}`);
    const url = new URL(process.env.TEST_DATABASE_URL!);
    url.searchParams.set('options', `-c search_path=${schema}`);
    const previousDatabaseUrl = process.env.DATABASE_URL;
    const previousBossSchema = process.env.PGBOSS_SCHEMA;
    if (!previousDatabaseUrl) process.env.DATABASE_URL = url.href;
    if (!previousBossSchema) process.env.PGBOSS_SCHEMA = bossSchema;
    const db = await import('../src/server/db.ts');
    const { transaction } = await import('../src/server/transaction.ts');
    const thread = await import('../src/server/thread.ts');
    const { createPersonalService } = await import('../src/server/personal.ts');
    const { createTasks } = await import('../src/server/tasks.ts');
    const { createPostgresObjectStore } = await import('../src/server/object-storage.ts');
    const { createMemoryService } = await import('../src/server/memory.ts');
    const { createLedger } = await import('../src/server/ledger.ts');
    const { PgBoss } = await import('pg-boss');
    const boss = new PgBoss({ connectionString: url.href, schema: bossSchema, max: 2 });
    const singlePool = db.createPool({
      connectionString: url.href,
      max: 1,
      connectionTimeoutMillis: 300,
    });
    t.after(async () => {
      await boss.stop({ graceful: false }).catch(() => {});
      await thread.stopThreadWorkers().catch(() => {});
      await singlePool.end().catch(() => {});
      if (!previousBossSchema) delete process.env.PGBOSS_SCHEMA;
      if (!previousDatabaseUrl) {
        await db.pool.end().catch(() => {});
        delete process.env.DATABASE_URL;
      }
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
      await admin.query(`DROP SCHEMA IF EXISTS ${bossSchema} CASCADE`).catch(() => {});
      await admin.end();
    });
    await boss.start();
    await thread.initializeThreads();
    const ownerId = 'local-development';
    await singlePool.query(`
      CREATE TABLE nod_locks (key text PRIMARY KEY);
      CREATE TABLE threads (
        id uuid PRIMARY KEY, owner_id text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
        archived_at timestamptz, chat_restarted_at timestamptz, chat_cleared_at timestamptz, observer_session_id uuid
      );
      CREATE UNIQUE INDEX threads_active_owner ON threads(owner_id) WHERE archived_at IS NULL;
      CREATE TABLE bots (
        id uuid PRIMARY KEY, owner_id text NOT NULL, name text NOT NULL, archived_at timestamptz
      );
      CREATE TABLE turns (
        id uuid PRIMARY KEY, owner_id text NOT NULL, thread_id uuid NOT NULL REFERENCES threads(id),
        session_id uuid NOT NULL, parent_turn_id uuid REFERENCES turns(id), message_id uuid,
        bot_id uuid, task_id uuid, task_revision integer, source text NOT NULL, source_id text,
        channel text NOT NULL DEFAULT 'web', channel_source_id text, prompt text NOT NULL DEFAULT '',
        status text NOT NULL DEFAULT 'queued', waiting_reason text, error text, proactive boolean NOT NULL DEFAULT false,
        background boolean NOT NULL DEFAULT false, automatic boolean NOT NULL DEFAULT false,
        withdrawn boolean NOT NULL DEFAULT false, context_exhausted boolean NOT NULL DEFAULT false,
        handoff_browser_id text, start_after timestamptz, outside_action_at timestamptz,
        lease_expires_at timestamptz, fence_token integer NOT NULL DEFAULT 0, retry_count integer NOT NULL DEFAULT 0,
        created_at timestamptz NOT NULL DEFAULT now(), started_at timestamptz, finished_at timestamptz
      );
      CREATE UNIQUE INDEX turns_owner_source ON turns(owner_id,source_id) WHERE source_id IS NOT NULL;
      CREATE UNIQUE INDEX turns_proactive_queued ON turns(owner_id,thread_id) WHERE proactive AND source='event' AND status='queued';
      CREATE TABLE turn_events (
        id uuid PRIMARY KEY, turn_id uuid NOT NULL REFERENCES turns(id), type text NOT NULL,
        summary text NOT NULL, detail text, created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE messages (
        id uuid PRIMARY KEY, owner_id text NOT NULL, thread_id uuid NOT NULL REFERENCES threads(id),
        turn_id uuid REFERENCES turns(id), reply_to_message_id uuid REFERENCES messages(id),
        role text NOT NULL, text text NOT NULL DEFAULT '', display_text text,
        attachments jsonb NOT NULL DEFAULT '[]', input_attachments jsonb NOT NULL DEFAULT '[]',
        presentation jsonb, suggestions jsonb, answer_choices jsonb, question_answer jsonb,
        approval_answer boolean, audio_caption text, stream_id text, hidden_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE preferences (
        owner_id text PRIMARY KEY, notification_rule text NOT NULL DEFAULT '',
        rules text NOT NULL DEFAULT '', time_zone text, locale text,
        hour_cycle text NOT NULL DEFAULT 'auto', quiet_hours_enabled boolean NOT NULL DEFAULT false,
        quiet_start text NOT NULL DEFAULT '22:00', quiet_end text NOT NULL DEFAULT '08:00',
        speech_voice text, speech_reply text NOT NULL DEFAULT 'auto',
        proactive_paused boolean NOT NULL DEFAULT false, local_files_enabled boolean NOT NULL DEFAULT false
      );
    `);
    const store = createPostgresObjectStore({ database: singlePool, ownerId });
    await store.initialize();
    const memory = createMemoryService({ pool: singlePool, ownerId, store });
    const ledger = createLedger({ pool: singlePool, ownerId });
    await ledger.initialize();
    const tasks = createTasks({ pool: singlePool, ownerId });
    await tasks.initialize();
    const personal = createPersonalService({
      pool: singlePool,
      ownerId,
      scheduler: boss,
      memory,
      sessionCosts: ledger.sessionCosts,
      sessionUsage: ledger.sessionUsage,
      recentTurnUsage: ledger.recentTurnUsage,
      workPricing: () => ({
        modelId: 'synthetic-model',
        plan: false,
        pricing: 'variable',
      }),
      enqueueTurn: async () => randomUUID(),
      refresh() {},
      validateModel: (choice) => choice,
    });
    await personal.initialize();
    const threadId = randomUUID();
    const turnId = randomUUID();
    const msgId = randomUUID();
    const proactiveTurnId = randomUUID();
    await singlePool.query('INSERT INTO threads(id,owner_id) VALUES($1,$2)', [threadId, ownerId]);
    await singlePool.query(
      'INSERT INTO preferences(owner_id,proactive_paused,quiet_hours_enabled) VALUES($1,false,false) ON CONFLICT(owner_id) DO UPDATE SET proactive_paused=false,quiet_hours_enabled=false',
      [ownerId],
    );
    await singlePool.query(
      "INSERT INTO turns(id,owner_id,thread_id,session_id,message_id,source,prompt,status) VALUES($1,$2,$3,$3,$4,'user','Create synthetic Monday schedule and pause memory','running')",
      [turnId, ownerId, threadId, msgId],
    );
    await singlePool.query(
      "INSERT INTO messages(id,owner_id,thread_id,turn_id,role,text) VALUES($1,$2,$3,$4,'user','Create synthetic Monday schedule and pause memory')",
      [msgId, ownerId, threadId, turnId],
    );
    await singlePool.query(
      "INSERT INTO turns(id,owner_id,thread_id,session_id,source,prompt,status,proactive) VALUES($1,$2,$3,$1,'event','Assess due sources','running',true)",
      [proactiveTurnId, ownerId, threadId],
    );

    const created = (await transaction(
      (client) =>
        personal.manage(
          'schedule_create',
          {
            title: 'Synthetic Monday check',
            prompt: 'Check synthetic Monday inbox.',
            kind: 'recurring',
            cron: '0 9 * * 1',
            timeZone: 'UTC',
          },
          undefined,
          { client },
        ),
      singlePool,
    )) as Schedule;
    assert.equal(created.title, 'Synthetic Monday check');

    const updated = (await transaction(
      (client) =>
        personal.manage(
          'schedule_update',
          { id: created.id, title: 'Synthetic Tuesday check' },
          undefined,
          { client },
        ),
      singlePool,
    )) as Schedule;
    assert.equal(updated.title, 'Synthetic Tuesday check');

    const botId = randomUUID();
    const botTurnId = randomUUID();
    await singlePool.query(
      "INSERT INTO turns(id,owner_id,thread_id,session_id,bot_id,source,prompt,status) VALUES($1,$2,$3,$1,$4,'user','Create bot schedule','running')",
      [botTurnId, ownerId, threadId, botId],
    );
    const botArgs = {
      title: 'Synthetic bot check',
      prompt: 'Check synthetic bot inbox.',
      kind: 'recurring',
      cron: '0 10 * * 1',
      timeZone: 'UTC',
    };
    const botChange = await personal.prepareScheduleChange('schedule_create', botArgs);
    const botSchedule = (await transaction(
      (client) =>
        personal.manage(
          'schedule_create',
          botArgs,
          {
            sourceMessageId: null,
            turnId: botTurnId,
            instructionChange: { ...botChange, evidence: { messages: [] } },
          },
          { client },
        ),
      singlePool,
    )) as Schedule;
    assert.equal(botSchedule.botId, botId);
    const mainSchedules = (await personal.manage(
      'schedule_list',
      {},
      { sourceMessageId: msgId, turnId },
    )) as Schedule[];
    const botSchedules = (await personal.manage(
      'schedule_list',
      {},
      { sourceMessageId: null, turnId: botTurnId },
    )) as Schedule[];
    assert.deepEqual(
      mainSchedules.map((item) => item.id),
      [created.id],
    );
    assert.deepEqual(
      botSchedules.map((item) => item.id),
      [botSchedule.id],
    );

    await transaction(
      (client) =>
        personal.manage(
          'memory_control',
          { enabled: false },
          { sourceMessageId: msgId, turnId },
          { client },
        ),
      singlePool,
    );
    assert.equal(await memory.enabled(), false);

    const startedTask = await tasks.execute(
      { turnId: proactiveTurnId, threadId },
      {
        action: 'start',
        key: 'synthetic-matter-1',
        title: 'Prepare synthetic follow-up',
        doneWhen: 'Prepared',
        brief: 'Check synthetic invoice.',
        now: 'Reading invoice',
        message: 'Starting synthetic follow-up.',
      },
      null,
    );
    assert.ok(startedTask);
  },
);
