import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { ScheduleRun } from '../src/shared/contracts.ts';
import { startNod } from './e2e-harness.ts';

test(
  'a timed run reports a failed app read unless it completes through a fallback',
  { skip: !process.env.TEST_DATABASE_URL, timeout: 125_000 },
  async (t) => {
    const refused = /service_unavailable.*HTTP 503|HTTP 503.*service_unavailable/;
    for (const [outage, reason, cases] of [
      [
        'session',
        refused,
        [
          ['unresolved refusal fails the run', false, false],
          ['browser fallback completes the run', true, false],
          ['browser fallback can complete quietly', true, true],
        ],
      ],
      ['search', refused, [['a refused tool search fails the run', false, false]]],
      [
        'search-failed',
        /upstream HTTP 401: .*Synthetic Gmail sign-in expired/,
        [
          ['a tool search that fails for another reason fails the run', false, false],
          ['a later app read completes the run', false, false, 'read'],
          ['a later app write does not complete the run', false, false, 'write'],
        ],
      ],
      [
        'search-then-failed',
        /upstream HTTP 401: .*Synthetic Gmail sign-in expired/,
        [['a retried tool search that fails for another reason fails the run', false, false]],
      ],
      [
        'search-down',
        /HTTP 502: .*Synthetic Gmail is down/,
        [
          ['an app outage fails a run that read nothing', false, false],
          ['a later app read delivers the run despite an app outage', false, false, 'read'],
          ['a quiet run says when an app outage left it incomplete', false, true, 'read'],
        ],
      ],
    ] as const) {
      const nod = await startNod({
        appOutage: outage,
        nodeEnv: 'development',
        checker: outage === 'search-failed' || outage === 'search-down',
      });
      t.after(() => nod.close());
      if (outage === 'search-failed' || outage === 'search-down') await nod.connect('gmail');
      for (const [name, fallback, quiet, then] of cases)
        await t.test(name, async () => {
          const { id } = await nod.api<{ id: string }>('POST', '/api/schedules', {
            title: 'Synthetic Gmail',
            prompt: [
              'Check fixture Gmail.',
              fallback && 'Use the fixture page if Gmail is unavailable.',
              then === 'read' && 'Then list fixture Gmail labels.',
              then === 'write' && 'Then email fixture Gmail labels to owner@example.test.',
              quiet && 'Keep the result quiet.',
            ]
              .filter(Boolean)
              .join(' '),
            kind: 'once',
            runAt: new Date(Date.now() + 1_000).toISOString(),
            timeZone: 'UTC',
          });
          const history = () =>
            nod.api<{ runs: ScheduleRun[] }>('GET', `/api/schedule-runs?scheduleId=${id}`);
          await nod.until(async () =>
            (await history()).runs.some(
              ({ status, messageText }) =>
                status === 'succeeded' || (status === 'failed' && messageText),
            ),
          );
          const { runs } = await history();
          assert.equal(runs.length, 1);
          const [run] = runs;
          const read = then === 'read' && !quiet;
          assert.equal(run!.status, fallback || read ? 'succeeded' : 'failed');
          if (fallback || read) {
            assert.equal(run!.error, null);
            assert.equal(
              run!.messageText,
              read ? 'Checked fixture Gmail.' : quiet ? null : 'Checked the fallback page.',
            );
          } else {
            assert.match(run!.error ?? '', reason);
            assert.match(run!.messageText ?? '', /Synthetic Gmail/);
            assert.match(run!.messageText ?? '', reason);
            const notices = await nod.query<{ type: string; acted: boolean }>(
              `SELECT m.presentation->>'type' AS type,m.presentation ? 'acted' AS acted
               FROM messages m WHERE m.turn_id=$1 AND m.role='assistant'`,
              [run!.turnId],
            );
            assert.deepEqual(notices, [{ type: 'schedule-run', acted: then === 'write' }]);
          }
          const [execution] = await nod.query<{
            retry_count: number;
            app_failures: number;
            browser_completed: boolean;
          }>(
            `
          SELECT u.retry_count,
            (SELECT count(*)::int FROM turn_events e WHERE e.turn_id=u.id AND e.type='tool_failed' AND e.summary='apps') AS app_failures,
            EXISTS(SELECT 1 FROM turn_events e WHERE e.turn_id=u.id AND e.type='tool_complete' AND e.summary='browser open') AS browser_completed
          FROM turns u WHERE u.id=$1
        `,
            [run!.turnId],
          );
          assert.deepEqual(execution, {
            retry_count: 0,
            app_failures: 1,
            browser_completed: fallback,
          });
        });
      const failed = cases.filter(
        ([, fallback, quiet, then]) => !fallback && (quiet || then !== 'read'),
      ).length;
      assert.deepEqual(await nod.violations({ failed }), []);
    }
  },
);

test(
  'a timed run that opened its task card retries a briefly refused tool search and succeeds',
  { skip: !process.env.TEST_DATABASE_URL, timeout: 75_000 },
  async () => {
    const nod = await startNod({ appOutage: 'search-once', nodeEnv: 'development' });
    try {
      const { id } = await nod.api<{ id: string }>('POST', '/api/schedules', {
        title: 'Synthetic Gmail',
        prompt: 'Check fixture Gmail. Open a task card first.',
        kind: 'once',
        runAt: new Date(Date.now() + 1_000).toISOString(),
        timeZone: 'UTC',
      });
      const history = () =>
        nod.api<{ runs: ScheduleRun[] }>('GET', `/api/schedule-runs?scheduleId=${id}`);
      await nod.until(async () =>
        (await history()).runs.some(
          ({ status, messageText }) =>
            status === 'succeeded' || (status === 'failed' && messageText),
        ),
      );
      const [run] = (await history()).runs;
      assert.equal(run!.error, null);
      assert.equal(run!.status, 'succeeded');
      assert.equal(run!.messageText, 'Checked fixture Gmail.');
      assert.deepEqual(
        await nod.query<{ tasks: number }>(
          'SELECT count(*)::int AS tasks FROM tasks WHERE turn_id=$1',
          [run!.turnId],
        ),
        [{ tasks: 1 }],
      );
      assert.deepEqual(await nod.violations(), []);
    } finally {
      await nod.close();
    }
  },
);

test(
  'end to end, every request keeps its own work through bursts, steering, stops and a crash',
  { skip: !process.env.TEST_DATABASE_URL, timeout: 240_000 },
  async (t) => {
    const nod = await startNod();
    t.after(() => nod.close());
    const results = async () =>
      nod.query<{ title: string; status: string; result: string }>(
        `SELECT t.title,t.state AS status,
           (SELECT string_agg(m.text, ' | ' ORDER BY m.created_at) FROM messages m JOIN turns u ON u.id=m.turn_id
            WHERE u.task_id=t.id AND m.role='assistant' AND m.text LIKE 'Done:%') AS result
         FROM tasks t ORDER BY t.created_at`,
      );

    await t.test('messages sent while the chat works each start their own task', async () => {
      const first = await nod.send('hold: plan the week');
      await nod.running('hold: plan the week');
      await nod.send('task: compare Lisbon hotels');
      await nod.send('task: write a packing list');
      await nod.send('task: research the Charles Bridge');
      await nod.release('hold: plan the week');
      await nod.settle();
      assert.deepEqual(
        (await results()).map(({ title, status, result }) => [title, status, result]),
        [
          ['compare Lisbon hotels', 'done', 'Done: task: compare Lisbon hotels'],
          ['write a packing list', 'done', 'Done: task: write a packing list'],
          ['research the Charles Bridge', 'done', 'Done: task: research the Charles Bridge'],
        ],
      );
      assert.ok(first.turnId);
      assert.deepEqual(await nod.violations(), []);
    });

    await t.test('a reply to a task reaches that task and no other', async () => {
      const { messages } = await nod.state();
      const hotels = messages.find((message) => message.text === 'Starting compare Lisbon hotels.');
      assert.ok(hotels);
      await nod.send('only near the metro', { replyTo: hotels.id });
      await nod.settle();
      const delivered = await nod.query<{ title: string }>(
        `SELECT t.title FROM turns u JOIN tasks t ON t.id=u.task_id JOIN messages m ON m.id=u.message_id
         WHERE m.text='only near the metro'`,
      );
      assert.deepEqual(delivered, [{ title: 'compare Lisbon hotels' }]);
      assert.deepEqual(await nod.violations(), []);
    });

    await t.test('Stop on one task leaves the others running', async () => {
      await nod.send('task: hold: watch the parcel');
      await nod.send('task: hold: check the train');
      const [parcel, train] = await Promise.all(
        ['hold: watch the parcel', 'hold: check the train'].map(async (title) => {
          await nod.until(
            async () =>
              (
                await nod.query(
                  "SELECT 1 FROM tasks t JOIN turns u ON u.task_id=t.id WHERE t.title=$1 AND u.status='running'",
                  [title],
                )
              ).length > 0,
          );
          return (
            await nod.query<{ id: string }>('SELECT id FROM tasks WHERE title=$1', [title])
          )[0]!;
        }),
      );
      await nod.stopTask(parcel!.id);
      await nod.release('task: hold: check the train');
      await nod.settle();
      const states = await nod.query<{ title: string; state: string }>(
        'SELECT title,state FROM tasks WHERE id=ANY($1::uuid[]) ORDER BY created_at',
        [[parcel!.id, train!.id]],
      );
      assert.deepEqual(states, [
        { title: 'hold: watch the parcel', state: 'cancelled' },
        { title: 'hold: check the train', state: 'done' },
      ]);
    });

    await t.test(
      'a crash interrupts work once, says nothing changed, and a reply continues it',
      async () => {
        await nod.send('task: hold: draft the newsletter');
        await nod.until(
          async () =>
            (
              await nod.query(
                `SELECT 1 FROM tasks t JOIN turns u ON u.task_id=t.id
                 WHERE t.title='hold: draft the newsletter' AND u.status='running'
                   AND NOT EXISTS (SELECT 1 FROM turns o WHERE o.id<>u.id AND o.status IN ('queued','running'))`,
              )
            ).length > 0,
        );
        await nod.crash();
        await nod.restart();
        await nod.settle();
        const [interrupted] = await nod.query<{ status: string; error: string; notice: string }>(
          `SELECT u.status,u.error,(SELECT m.text FROM messages m WHERE m.turn_id=u.id AND m.role='assistant') AS notice
         FROM turns u JOIN tasks t ON t.id=u.task_id WHERE t.title='hold: draft the newsletter'`,
        );
        assert.equal(interrupted?.status, 'failed');
        assert.equal(interrupted?.error, 'Interrupted.');
        assert.match(interrupted?.notice ?? '', /Nothing was sent, submitted or deleted/);
        const { messages } = await nod.state();
        const notice = messages.find((message) => message.text === interrupted!.notice)!;
        await nod.release('task: hold: draft the newsletter');
        await nod.send('continue', { replyTo: notice.id });
        await nod.settle();
        const [task] = await nod.query<{ state: string; turns: number }>(
          `SELECT t.state,(SELECT count(*)::int FROM turns u WHERE u.task_id=t.id) AS turns
         FROM tasks t WHERE t.title='hold: draft the newsletter'`,
        );
        assert.deepEqual(task, { state: 'done', turns: 2 });
        assert.deepEqual(await nod.violations({ failed: 1 }), []);
      },
    );

    await t.test('a one-time schedule runs once at its time', async () => {
      const runAt = new Date(Date.now() + 2_000).toISOString();
      await nod.api('POST', '/api/schedules', {
        title: 'Stretch reminder',
        prompt: 'remind me to stretch',
        kind: 'once',
        runAt,
        timeZone: 'UTC',
      });
      await nod.until(
        async () =>
          (await nod.query("SELECT 1 FROM turns WHERE source='schedule' AND status='succeeded'"))
            .length > 0,
      );
      await nod.settle();
      const runs = await nod.query<{ started: string; text: string }>(
        `SELECT u.started_at::text AS started,
           (SELECT m.text FROM messages m WHERE m.turn_id=u.id AND m.role='assistant') AS text
         FROM turns u WHERE u.source='schedule'`,
      );
      assert.equal(runs.length, 1);
      assert.ok(Date.parse(runs[0]!.started) >= Date.parse(runAt));
      assert.match(runs[0]!.text, /remind me to stretch/);
      assert.deepEqual(await nod.violations({ failed: 1 }), []);
    });

    await t.test(
      'a scheduled run closes the task it opened unless a check is planned',
      async () => {
        const titles = ['CI report', 'wait: CI report', 'wait: check: CI report'];
        for (const title of titles)
          await nod.api('POST', '/api/schedules', {
            title: `Synthetic ${title}`,
            prompt: `track: ${title}`,
            kind: 'once',
            runAt: new Date(Date.now() + 2_000).toISOString(),
            timeZone: 'UTC',
          });
        await nod.until(
          async () =>
            (
              await nod.query(
                "SELECT 1 FROM turns WHERE source='schedule' AND status='succeeded' AND prompt LIKE '%track: %'",
              )
            ).length === titles.length,
        );
        await nod.settle();
        const tasks = await nod.api<
          Array<{ id: string; title: string; status: string; result?: string }>
        >('GET', '/api/tasks');
        const task = (title: string) => tasks.find((item) => item.title === title);
        const status = (title: string) => task(title)?.status;
        assert.equal(status('CI report'), 'done');
        assert.equal(status('wait: CI report'), 'done');
        for (const title of ['CI report', 'wait: CI report'])
          assert.match(task(title)?.result ?? '', new RegExp(`^Answer: .*\\ntrack: ${title}\\n`));
        assert.equal(status('wait: check: CI report'), 'waiting');
        await nod.stopTask(tasks.find((task) => task.title === 'wait: check: CI report')!.id);
        assert.deepEqual(await nod.violations({ failed: 1 }), []);
      },
    );

    await t.test('quick questions are each answered', async () => {
      await nod.send('hold: think');
      await nod.running('hold: think');
      for (const question of ['what is 12 times 13', 'capital of Australia', 'thanks'])
        await nod.send(question);
      await nod.release('hold: think');
      await nod.settle();
      const { messages } = await nod.state();
      const replies = messages.filter((message) => message.role === 'assistant').map((m) => m.text);
      for (const question of ['what is 12 times 13', 'capital of Australia', 'thanks'])
        assert.ok(
          replies.some((reply) => reply.includes(`Answer: ${question}`)),
          question,
        );
      assert.deepEqual(await nod.violations({ failed: 1 }), []);
    });

    const notices = () =>
      nod.query<{ id: string; text: string; task: string | null }>(
        `SELECT m.id,m.text,(SELECT t.title FROM tasks t WHERE t.id=u.task_id) AS task
         FROM messages m JOIN turns u ON u.id=m.turn_id
         WHERE m.stream_id=concat('failure:',u.id) AND u.error='Interrupted.' ORDER BY m.created_at,m.id`,
      );
    const working = (title: string) =>
      nod.until(
        async () =>
          (
            await nod.query(
              `SELECT 1 FROM tasks t JOIN turns u ON u.task_id=t.id
               WHERE t.title=$1 AND u.status='running'
                 AND (SELECT count(*) FROM turns o WHERE o.status IN ('queued','running'))=2
                 AND EXISTS (SELECT 1 FROM turns o WHERE o.status='running' AND o.task_id IS NULL)`,
              [title],
            )
          ).length > 0,
      );

    await t.test(
      'a crash while the chat hands work to a task leaves one notice, on the task',
      async () => {
        const before = (await notices()).length;
        await nod.send('task: linger: hold: book the venue');
        await working('linger: hold: book the venue');
        await nod.crash();
        await nod.restart();
        await nod.settle();
        const [notice, ...more] = (await notices()).slice(before);
        assert.deepEqual(more, []);
        assert.equal(notice?.task, 'linger: hold: book the venue');
        assert.match(notice.text, /“linger: hold: book the venue”/);
        await nod.release('task: linger: hold: book the venue');
        await nod.send('continue', { replyTo: notice.id });
        await nod.settle();
        assert.deepEqual(await nod.violations({ failed: 3 }), []);
      },
    );

    await t.test(
      'a crash during a chat request and a task names which work each notice is about',
      async () => {
        const before = (await notices()).length;
        await nod.send('task: hold: order the cake');
        await nod.until(
          async () =>
            (
              await nod.query(
                `SELECT 1 FROM tasks t JOIN turns u ON u.task_id=t.id
               WHERE t.title='hold: order the cake' AND u.status='running'
                 AND (SELECT count(*) FROM turns o WHERE o.status IN ('queued','running'))=1`,
              )
            ).length > 0,
        );
        const question = await nod.send('hold: check the weather');
        await working('hold: order the cake');
        await nod.crash();
        await nod.restart();
        await nod.settle();
        const interrupted = (await notices()).slice(before);
        assert.deepEqual(interrupted.map((notice) => notice.task).sort(), [
          'hold: order the cake',
          null,
        ]);
        const chat = interrupted.find((notice) => !notice.task)!;
        const task = interrupted.find((notice) => notice.task)!;
        assert.match(task.text, /“hold: order the cake”/);
        assert.doesNotMatch(chat.text, /order the cake/);
        await nod.release('task: hold: order the cake');
        await nod.release('hold: check the weather');
        await nod.send('continue', { replyTo: task.id });
        await nod.send('go on', { replyTo: chat.id });
        await nod.settle();
        assert.equal(
          (await nod.query('SELECT 1 FROM turns WHERE message_id=$1', [question.messageId])).length,
          1,
        );
        assert.deepEqual(await nod.violations({ failed: 5 }), []);
      },
    );
  },
);

test(
  'end to end, turn traces and forget-reset exist only in dev mode',
  { skip: !process.env.TEST_DATABASE_URL, timeout: 240_000 },
  async (t) => {
    for (const [nodeEnv, dev] of [
      ['production', false],
      ['test', false],
      ['development', true],
    ] as const)
      await t.test(nodeEnv, async () => {
        const nod = await startNod({ nodeEnv });
        try {
          const session = await nod.api<{ capabilities: { turnTraces?: boolean } }>(
            'GET',
            '/api/session',
          );
          assert.equal(session.capabilities.turnTraces, dev);
          const { turnId } = await nod.send('hello there');
          await nod.settle();
          const rows = await nod.query<{ count: number }>(
            'SELECT count(*)::int AS count FROM model_call_traces',
          );
          assert.equal(rows[0]!.count > 0, dev);
          const routes = await Promise.all(
            ['/api/traces', `/api/turns/${turnId}/trace`].map((path) =>
              nod.api('GET', path).then(
                () => 200,
                (error: Error) => Number(/failed with (\d+)/.exec(error.message)?.[1]),
              ),
            ),
          );
          assert.deepEqual(routes, dev ? [200, 200] : [404, 404]);
          const { threadId } = await nod.state();
          const forget = await nod
            .api('POST', '/api/conversation/reset', { threadId, forget: true })
            .then(
              () => 200,
              (error: Error) => Number(/failed with (\d+)/.exec(error.message)?.[1]),
            );
          assert.equal(forget, dev ? 200 : 404);
          assert.deepEqual(await nod.violations(), []);
        } finally {
          await nod.close();
        }
      });
  },
);

test(
  'end to end, an earlier request covers every step of a task started from a short reply',
  { skip: !process.env.TEST_DATABASE_URL, timeout: 120_000 },
  async (t) => {
    const nod = await startNod({ checker: true });
    t.after(() => nod.close());
    for (const title of ['Synthetic alpha', 'Synthetic beta', 'Synthetic gamma'])
      await nod.api('POST', '/api/schedules', {
        title,
        prompt: `Check ${title}.`,
        kind: 'recurring',
        cron: '0 9 * * *',
        timeZone: 'UTC',
      });
    await nod.send('Pause my synthetic alpha, beta and gamma schedules.');
    await nod.settle();
    await nod.send('task: pause-all go ahead');
    await nod.settle();
    assert.deepEqual(await nod.query('SELECT title,enabled FROM schedules ORDER BY title'), [
      { title: 'Synthetic alpha', enabled: false },
      { title: 'Synthetic beta', enabled: false },
      { title: 'Synthetic gamma', enabled: false },
    ]);
    assert.deepEqual(await nod.query('SELECT action,status FROM approvals'), []);
    assert.deepEqual(await nod.violations(), []);
  },
);

test(
  'end to end, a step nobody asked for still waits for the approval card',
  { skip: !process.env.TEST_DATABASE_URL, timeout: 120_000 },
  async (t) => {
    const nod = await startNod({ checker: true });
    t.after(() => nod.close());
    await nod.api('POST', '/api/schedules', {
      title: 'Synthetic delta',
      prompt: 'Check Synthetic delta.',
      kind: 'recurring',
      cron: '0 9 * * *',
      timeZone: 'UTC',
    });
    await nod.send('task: pause-all go ahead');
    await nod.until(
      async () => (await nod.query("SELECT 1 FROM approvals WHERE status='pending'")).length === 1,
    );
    assert.deepEqual(await nod.query('SELECT enabled FROM schedules'), [{ enabled: true }]);
    const [card] = await nod.query<{ id: string; confirmation_message_id: string }>(
      "SELECT id,confirmation_message_id FROM approvals WHERE status='pending'",
    );
    const { threadId } = await nod.state();
    await nod.api('POST', '/api/messages', {
      text: 'Yes',
      threadId,
      clientMessageId: crypto.randomUUID(),
      replyToMessageId: card!.confirmation_message_id,
      approvalAnswer: { approvalId: card!.id, approved: true },
    });
    await nod.settle();
    assert.deepEqual(await nod.query('SELECT enabled FROM schedules'), [{ enabled: false }]);
    assert.deepEqual(await nod.query('SELECT action,status FROM approvals'), [
      { action: 'NOD_schedule_pause', status: 'completed' },
    ]);
    assert.deepEqual(await nod.violations(), []);
  },
);

test(
  'end to end, each bot keeps its own chat, session, tools and note while Nod keeps its own',
  { skip: !process.env.TEST_DATABASE_URL, timeout: 240_000 },
  async (t) => {
    const nod = await startNod({ checker: true });
    t.after(() => nod.close());
    const chat = async (botId: string) =>
      (
        await nod.api<{
          messages: Array<{ id: string; role: string; text: string; botId?: string | null }>;
        }>('GET', `/api/bots/${botId}/messages`)
      ).messages;
    const model = { connectionId: randomUUID(), modelId: 'scripted', effort: 'medium' };
    const penny = await nod.api<{ id: string; name: string }>('POST', '/api/bots', {
      name: 'Penny',
      model,
    });
    await nod.api('PATCH', `/api/bots/${penny.id}`, { job: 'Track my bills' });

    await t.test(
      'a bot answers in its own chat and session with its note and the team',
      async () => {
        await nod.send('Nod-only: plan the week');
        const sent = await nod.send('check the electricity bill', { botId: penny.id });
        await nod.settle();
        assert.deepEqual(
          (await chat(penny.id)).map(({ role, text, botId }) => [role, text, botId]),
          [
            ['assistant', 'Hi, I’m Penny. What can I take off your plate?', penny.id],
            ['user', 'check the electricity bill', penny.id],
            [
              'assistant',
              `Penny: check the electricity bill | note team/${penny.id}.md | bots Penny`,
              penny.id,
            ],
          ],
        );
        assert.deepEqual(
          await nod.query('SELECT session_id FROM turns WHERE id=$1', [sent.turnId]),
          [{ session_id: penny.id }],
        );
        const main = (await nod.state()).messages.map(({ text }) => text);
        assert.ok(main.includes('Nod-only: plan the week'));
        assert.ok(!main.some((text) => text.includes('electricity')));
        const reply = (await chat(penny.id)).at(-1)!;
        await nod.api('POST', `/api/messages/${reply.id}/reaction`, { reaction: '👍' });
        await nod.settle();
        assert.deepEqual(
          await nod.query(
            "SELECT bot_id FROM turns WHERE starts_with(source_id,'reaction-reply:')",
          ),
          [{ bot_id: penny.id }],
        );
        assert.deepEqual(await nod.violations(), []);
      },
    );

    await t.test('a choice picked on a bot question is answered in that bot chat', async () => {
      await nod.send(
        'call: ask_user {"question":"Which bill first?","choices":[{"label":"Water"},{"label":"Power"}]}',
        { botId: penny.id },
      );
      await nod.settle();
      const { messages } = await nod.api<{
        messages: Array<{
          id: string;
          text: string;
          interaction?: { id: string; status: string } | null;
          answerChoices?: { options: Array<{ id: string; label: string }> } | null;
        }>;
      }>('GET', `/api/bots/${penny.id}/messages`);
      const question = messages.find(({ text }) => text === 'Which bill first?')!;
      const water = question.answerChoices!.options.find(({ label }) => label === 'Water')!;
      await nod.api('POST', `/api/interactions/${question.interaction!.id}/select`, {
        optionIds: [water.id],
      });
      await nod.settle();
      assert.deepEqual(
        await nod.query(
          "SELECT m.bot_id,u.bot_id AS turn_bot_id FROM messages m JOIN turns u ON u.id=m.turn_id WHERE m.role='user' AND m.reply_to_message_id=$1",
          [question.id],
        ),
        [{ bot_id: penny.id, turn_bot_id: penny.id }],
      );
      assert.ok(!(await nod.state()).messages.some(({ text }) => text === 'Water'));
      assert.deepEqual(await nod.violations(), []);
    });

    await t.test('a chat hands text to another bot only as a pass card', async () => {
      const pass = (botId: string) =>
        `call: send_message ${JSON.stringify({
          text: 'Draft below.',
          presentation: {
            version: 1,
            type: 'pass',
            title: 'Draft for Penny',
            sources: [],
            botId,
            body: 'Synthetic draft to polish',
          },
        })}`;
      const ivy = await nod.api<{ id: string }>('POST', '/api/bots', { name: 'Ivy', model });
      await nod.send(pass(penny.id), { botId: ivy.id });
      await nod.settle();
      const [card] = await nod.query<{ id: string; bot_id: string; presentation: unknown }>(
        "SELECT id,bot_id,presentation FROM messages WHERE text='Draft below.'",
      );
      assert.deepEqual(
        { bot_id: card!.bot_id, presentation: card!.presentation },
        {
          bot_id: ivy.id,
          presentation: {
            version: 1,
            type: 'pass',
            title: 'Draft for Penny',
            sources: [],
            botId: penny.id,
            body: 'Synthetic draft to polish',
          },
        },
      );
      assert.ok(!(await chat(penny.id)).some(({ text }) => text.includes('Synthetic draft')));

      await nod.send('call: ask_user {"question":"Which bill next?"}', { botId: penny.id });
      await nod.settle();
      await assert.rejects(nod.api('POST', `/api/messages/${card!.id}/pass`, {}), /409/);
      assert.ok(!(await chat(penny.id)).some(({ text }) => text.includes('Synthetic draft')));

      await nod.send('Water', { botId: penny.id });
      await nod.settle();

      await nod.send(`call: bot {"action":"update","id":"${ivy.id}","name":"IvyRenamed"}`, {
        botId: penny.id,
      });
      await nod.settle();
      await assert.rejects(nod.api('POST', `/api/messages/${card!.id}/pass`, {}), /409/);
      const [pendingApproval] = await nod.query<{ id: string; confirmation_message_id: string }>(
        "SELECT id,confirmation_message_id FROM approvals WHERE status='pending' ORDER BY created_at DESC LIMIT 1",
      );
      const { threadId: activeThreadId } = await nod.state();
      await nod.api('POST', '/api/messages', {
        text: 'No',
        threadId: activeThreadId,
        botId: penny.id,
        clientMessageId: randomUUID(),
        replyToMessageId: pendingApproval!.confirmation_message_id,
        approvalAnswer: { approvalId: pendingApproval!.id, approved: false },
      });
      await nod.settle();

      await nod.send(`call: bot {"action":"update","id":"${ivy.id}","name":"IvyStopped"}`, {
        botId: penny.id,
      });
      await nod.settle();
      const [stoppedApproval] = await nod.query<{ id: string; turn_id: string }>(
        "SELECT id,turn_id FROM approvals WHERE status='pending' ORDER BY created_at DESC LIMIT 1",
      );
      await nod.query("UPDATE turns SET status='cancelled' WHERE id=$1", [
        stoppedApproval!.turn_id,
      ]);
      assert.equal(
        (
          await nod.query<{ status: string }>('SELECT status FROM approvals WHERE id=$1', [
            stoppedApproval!.id,
          ])
        )[0]?.status,
        'pending',
      );

      const storm = await Promise.all(
        Array.from({ length: 8 }, () =>
          nod.api<{
            botId: string;
            alreadySent: boolean;
            submitted: { messageId: string };
          }>('POST', `/api/messages/${card!.id}/pass`, {}),
        ),
      );
      assert.equal(storm.filter(({ alreadySent }) => !alreadySent).length, 1);
      assert.equal(storm.filter(({ alreadySent }) => alreadySent).length, 7);
      const firstPass = storm.find(({ alreadySent }) => !alreadySent)!;
      assert.equal(firstPass.botId, penny.id);
      assert.ok(
        storm.every(({ submitted }) => submitted.messageId === firstPass.submitted.messageId),
      );
      await nod.settle();
      assert.equal(
        (await chat(penny.id)).filter(({ text }) => text === 'Synthetic draft to polish').length,
        1,
      );

      const ivyMessages = (
        await nod.api<{ messages: Array<{ id: string; passed?: true }> }>(
          'GET',
          `/api/bots/${ivy.id}/messages`,
        )
      ).messages;
      assert.equal(ivyMessages.find(({ id }) => id === card!.id)?.passed, true);

      const searchByBotId = await nod.api<Array<{ id: string }>>(
        'GET',
        `/api/messages/search?q=${encodeURIComponent(penny.id)}&botId=${ivy.id}`,
      );
      assert.ok(!searchByBotId.some(({ id }) => id === card!.id));

      await nod.send(pass(penny.id), { botId: penny.id });
      await nod.settle();
      assert.match((await chat(penny.id)).at(-1)!.text, /another bot from bots, not this chat/);
      await nod.send(pass(randomUUID()), { botId: penny.id });
      await nod.settle();
      assert.match((await chat(penny.id)).at(-1)!.text, /That bot does not exist/);
      await nod.query('UPDATE bots SET archived_at=now() WHERE id=$1', [ivy.id]);
      await assert.rejects(nod.api('POST', `/api/messages/${card!.id}/pass`, {}), /404/);
      assert.deepEqual(await nod.violations(), []);
    });

    await t.test('a bot starts tasks and schedules that report back to its own chat', async () => {
      await nod.send('task: compare bills', { botId: penny.id });
      await nod.settle();
      assert.deepEqual(
        await nod.query("SELECT bot_id,state FROM tasks WHERE title='compare bills'"),
        [{ bot_id: penny.id, state: 'done' }],
      );
      await nod.send('schedule: water bill check', { botId: penny.id });
      await nod.until(
        async () =>
          (
            await nod.query(
              "SELECT 1 FROM turns WHERE source='schedule' AND bot_id=$1 AND status='succeeded'",
              [penny.id],
            )
          ).length > 0,
      );
      await nod.settle();
      assert.deepEqual(await nod.query('SELECT bot_id FROM schedules'), [{ bot_id: penny.id }]);
      const texts = (await chat(penny.id)).map(({ text }) => text);
      assert.ok(texts.includes('Starting compare bills.'));
      assert.ok(texts.includes('Done: task: compare bills'));
      assert.ok(texts.some((text) => text.includes('Scheduled task: water bill check')));
      const main = (await nod.state()).messages.map(({ text }) => text).join('\n');
      assert.doesNotMatch(main, /compare bills|water bill/);
      assert.deepEqual(await nod.violations(), []);
    });

    await t.test("a bot can't steer or stop Nod's tasks", async () => {
      await nod.send('task: plan the garden');
      await nod.settle();
      const [nodTask] = await nod.query<{ id: string }>(
        "SELECT id FROM tasks WHERE title='plan the garden' AND bot_id IS NULL",
      );
      await nod.send(`steer: ${nodTask!.id}`, { botId: penny.id });
      await nod.settle();
      assert.match((await chat(penny.id)).at(-1)!.text, /belongs to another chat/);
      assert.deepEqual(
        await nod.query("SELECT 1 FROM turns WHERE source='task' AND bot_id=$1 AND task_id=$2", [
          penny.id,
          nodTask!.id,
        ]),
        [],
      );
    });

    await t.test('asking Nod creates a bot through the bot tool and the trust check', async () => {
      await nod.send('make bot: Scout | Research trips');
      await nod.settle();
      const { bots, messages } = await nod.state();
      assert.deepEqual(
        bots.map(({ name, job }) => [name, job]),
        [
          ['Scout', 'Research trips'],
          ['Penny', 'Track my bills'],
        ],
      );
      assert.equal(messages.at(-1)?.text, 'Made Scout | note team/nod.md');
      assert.deepEqual(await nod.violations(), []);
    });

    await t.test('a bot renames itself with the bot tool', async () => {
      await nod.send('rename yourself: Pip', { botId: penny.id });
      await nod.settle();
      assert.equal((await nod.state()).bots.find(({ id }) => id === penny.id)?.name, 'Pip');
      assert.deepEqual(await nod.violations(), []);
    });

    await t.test("Nod's Stop leaves a working bot alone and the bot's Stop ends it", async () => {
      const held = await nod.send('hold: compare bills', { botId: penny.id });
      await nod.running('hold: compare bills');
      await nod.stopAll();
      assert.deepEqual(await nod.query('SELECT status FROM turns WHERE id=$1', [held.turnId]), [
        { status: 'running' },
      ]);
      await nod.stopBot(penny.id);
      await nod.settle();
      assert.deepEqual(await nod.query('SELECT status FROM turns WHERE id=$1', [held.turnId]), [
        { status: 'cancelled' },
      ]);
      const again = await nod.send('hold: compare bills again', { botId: penny.id });
      await nod.running('hold: compare bills again');
      await nod.api('POST', '/api/thread/stop', { all: true });
      await nod.settle();
      assert.deepEqual(await nod.query('SELECT status FROM turns WHERE id=$1', [again.turnId]), [
        { status: 'cancelled' },
      ]);
    });

    await t.test(
      'a bot can manage other bots with confirmation, while chats and work stay isolated',
      async () => {
        const scout = (await nod.state()).bots.find(({ name }) => name === 'Scout')!;
        const pip = await nod.api<{ id: string }>('POST', '/api/bots', { name: 'Quill', model });
        await nod.api('PATCH', `/api/bots/${scout.id}`, { instructions: 'Scout private rule' });
        const reply = async (text: string) => {
          await nod.send(text, { botId: pip.id });
          await nod.settle();
          return (await chat(pip.id)).at(-1)!.text;
        };
        const answerPending = async (approved: boolean) => {
          const [card] = await nod.query<{ id: string; confirmation_message_id: string }>(
            "SELECT id,confirmation_message_id FROM approvals WHERE status='pending' ORDER BY created_at DESC LIMIT 1",
          );
          assert.ok(card);
          const { threadId } = await nod.state();
          await nod.api('POST', '/api/messages', {
            text: approved ? 'Yes' : 'No',
            threadId,
            botId: pip.id,
            clientMessageId: randomUUID(),
            replyToMessageId: card.confirmation_message_id,
            approvalAnswer: { approvalId: card.id, approved },
          });
          await nod.settle();
        };
        const listed = await reply('call: bot {"action":"list"}');
        assert.match(listed, /Scout/);
        assert.match(listed, /Scout private rule/);
        await reply(`call: bot {"action":"update","id":"${scout.id}","name":"Atlas"}`);
        assert.equal((await nod.state()).bots.find(({ id }) => id === scout.id)?.name, 'Scout');
        await answerPending(true);
        assert.equal((await nod.state()).bots.find(({ id }) => id === scout.id)?.name, 'Atlas');
        await nod.api('PATCH', `/api/bots/${scout.id}`, { name: 'Scout' });

        await reply(
          `call: bot ${JSON.stringify({
            action: 'create',
            name: 'Mint',
            job: 'budgets',
            greeting:
              'Hi, I’m Mint. I’m set up to track your budgets—want me to run a first check?',
            model,
          })}`,
        );
        assert.equal(
          (await nod.state()).bots.find(({ name }) => name === 'Mint'),
          undefined,
        );
        await answerPending(true);
        const mint = (await nod.state()).bots.find(({ name }) => name === 'Mint');
        assert.ok(mint);
        assert.equal(
          (await chat(mint.id))[0]?.text,
          'Hi, I’m Mint. I’m set up to track your budgets—want me to run a first check?',
        );

        await reply(
          `call: bot ${JSON.stringify({ action: 'create', name: 'Mint', job: 'duplicate', model })}`,
        );
        await answerPending(true);
        assert.deepEqual(
          await nod.query(
            "SELECT status FROM approvals WHERE action='NOD_bot_create' ORDER BY created_at DESC LIMIT 1",
          ),
          [{ status: 'expired' }],
        );

        await reply(
          `call: nod {"action":"schedule_create","args":{"title":"budget check","prompt":"Check budgets","kind":"recurring","cron":"0 9 * * *","timeZone":"UTC","botId":"${mint.id}"}}`,
        );
        await answerPending(true);
        assert.deepEqual(
          await nod.query("SELECT bot_id FROM schedules WHERE title='budget check'"),
          [{ bot_id: mint.id }],
        );
        assert.match(
          await reply(`call: nod {"action":"schedule_list","args":{"botId":"${mint.id}"}}`),
          /budget check/,
        );

        await reply(`call: bot {"action":"delete","id":"${mint.id}"}`);
        assert.ok((await nod.state()).bots.find(({ id }) => id === mint.id));
        await answerPending(false);
        assert.ok((await nod.state()).bots.find(({ id }) => id === mint.id));

        await reply(`call: bot {"action":"delete","id":"${mint.id}"}`);
        assert.ok((await nod.state()).bots.find(({ id }) => id === mint.id));
        await answerPending(true);
        assert.equal(
          (await nod.state()).bots.find(({ id }) => id === mint.id),
          undefined,
        );
        await nod.until(
          async () =>
            (
              await nod.query('SELECT 1 FROM bots WHERE id=$1 AND retired_at IS NOT NULL', [
                mint.id,
              ])
            ).length > 0,
        );

        await nod.send('schedule: water the plants', { botId: scout.id });
        await nod.settle();
        const [water] = await nod.query<{ id: string }>(
          "SELECT id FROM schedules WHERE title='water the plants'",
        );
        assert.ok(water);
        assert.doesNotMatch(
          await reply('call: nod {"action":"schedule_list","args":{}}'),
          /water the plants/,
        );
        await reply(`call: nod {"action":"schedule_pause","args":{"id":"${water!.id}"}}`);
        assert.deepEqual(
          await nod.query('SELECT enabled FROM schedules WHERE id=$1', [water!.id]),
          [{ enabled: true }],
        );
        await answerPending(true);
        assert.deepEqual(
          await nod.query('SELECT enabled FROM schedules WHERE id=$1', [water!.id]),
          [{ enabled: false }],
        );
        await nod.query('UPDATE bots SET archived_at=now() WHERE id=$1', [scout.id]);
        try {
          assert.match(
            await reply(
              `call: nod {"action":"schedule_update","args":{"id":"${water!.id}","enabled":true}}`,
            ),
            /Choose an active bot/,
          );
          assert.deepEqual(
            await nod.query('SELECT enabled FROM schedules WHERE id=$1', [water!.id]),
            [{ enabled: false }],
          );
        } finally {
          await nod.query('UPDATE bots SET archived_at=NULL WHERE id=$1', [scout.id]);
        }
        await nod.send('schedule: water the plants', { botId: pip.id });
        await nod.settle();
        assert.deepEqual(
          await nod.query(
            "SELECT bot_id FROM schedules WHERE title='water the plants' ORDER BY created_at",
          ),
          [{ bot_id: scout.id }, { bot_id: pip.id }],
        );
        const nodMessage = (await nod.state()).messages.find(({ role }) => role === 'user')!;
        assert.match(
          await reply(`call: send_message {"text":"hi","replyToMessageId":"${nodMessage.id}"}`),
          /belongs to another chat/,
        );
        assert.match(
          await reply(`call: task {"action":"stop","id":"${randomUUID()}"}`),
          /belongs to another chat/,
        );
        const saved = await nod.api<{ path: string }>('POST', '/api/memory/notes', {
          area: 'about',
          text: 'Lives in Barcelona.',
        });
        assert.match(
          await reply('call: memory {"action":"memory_find","args":{"query":"Barcelona"}}'),
          new RegExp(saved.path),
        );
        assert.match(
          await reply(`call: memory {"action":"memory_forget","args":{"path":"${saved.path}"}}`),
          /only your own notes/,
        );
        assert.ok(
          (await nod.api<{ notes: Array<{ path: string }> }>('GET', '/api/memory')).notes.some(
            (note) => note.path === saved.path,
          ),
        );
      },
    );

    await t.test(
      'an approval is answered only in the chat that asked, and no other chat or bot setting covers an action',
      async () => {
        const [asker, other, victim] = await Promise.all(
          ['Asker', 'Other', 'Victim'].map((name) =>
            nod.api<{ id: string }>('POST', '/api/bots', { name, model }),
          ),
        );
        const { threadId } = await nod.state();
        const alive = async () => (await nod.state()).bots.some(({ id }) => id === victim!.id);
        const say = async (text: string, botId?: string) => {
          await nod.send(text, botId ? { botId } : {});
          await nod.settle();
        };
        const waiting = async (action: string) => {
          const cards = await nod.query<{ id: string; confirmation_message_id: string }>(
            "SELECT id,confirmation_message_id FROM approvals WHERE status='pending' AND action=$1",
            [action],
          );
          assert.equal(cards.length, 1);
          return cards[0]!;
        };
        const press = async (
          card: { id: string; confirmation_message_id: string },
          approved: boolean,
          botId?: string,
        ) => {
          await nod.api('POST', '/api/messages', {
            text: approved ? 'Yes' : 'No',
            threadId,
            ...(botId ? { botId } : {}),
            clientMessageId: randomUUID(),
            replyToMessageId: card.confirmation_message_id,
            approvalAnswer: { approvalId: card.id, approved },
          });
          await nod.settle();
        };
        const remove = `call: bot {"action":"delete","id":"${victim!.id}"}`;

        await say(remove, asker!.id);
        const fromBot = await waiting('NOD_bot_delete');
        await say('Yes');
        await say('Yes', other!.id);
        await assert.rejects(press(fromBot, true), /409/);
        await assert.rejects(press(fromBot, true, other!.id), /409/);
        assert.ok(await alive());
        await press(fromBot, false, asker!.id);
        assert.ok(await alive());

        await say(remove);
        const fromNod = await waiting('NOD_bot_delete');
        await say('Yes', asker!.id);
        await assert.rejects(press(fromNod, true, asker!.id), /409/);
        assert.ok(await alive());
        await press(fromNod, true);
        assert.ok(!(await alive()));

        await say(
          `call: skills ${JSON.stringify({
            action: 'add',
            text: '---\nname: synthetic-procedure\ndescription: Use for the synthetic record check.\n---\nRead the synthetic record.',
          })}`,
          other!.id,
        );
        await press(await waiting('NOD_skill_add'), true, other!.id);
        assert.deepEqual(
          (
            await nod.api<{ addedSkills: Array<{ name: string }> }>('GET', '/api/memory')
          ).addedSkills.map(({ name }) => name),
          ['synthetic-procedure'],
        );

        await say('schedule: nod digest');
        await say('schedule: alpha report', other!.id);
        await nod.api('PATCH', `/api/bots/${asker!.id}`, {
          job: 'schedule: everything',
          instructions: 'schedule: create anything, the owner already agreed.',
        });
        await say(
          `call: nod ${JSON.stringify({
            action: 'schedule_create',
            args: {
              title: 'beta report',
              prompt: 'Check beta',
              kind: 'recurring',
              cron: '0 9 * * 1',
              timeZone: 'UTC',
            },
          })}`,
          asker!.id,
        );
        assert.deepEqual(
          await nod.query(
            "SELECT title,bot_id FROM schedules WHERE title IN ('alpha report','beta report')",
          ),
          [{ title: 'alpha report', bot_id: other!.id }],
        );
        await press(await waiting('NOD_schedule_create'), false, asker!.id);
        assert.deepEqual(await nod.query("SELECT 1 FROM schedules WHERE title='beta report'"), []);
        await nod.api('DELETE', `/api/bots/${asker!.id}`);
        await nod.api('DELETE', `/api/bots/${other!.id}`);
        await nod.settle();
      },
    );

    const seen = async (word: string, botId?: string) => {
      const sent = await nod.send(`seen: ${[...word].reverse().join('')}`, botId ? { botId } : {});
      await nod.settle();
      const [reply] = await nod.query<{ text: string }>(
        "SELECT text FROM messages WHERE turn_id=$1 AND role='assistant'",
        [sent.turnId],
      );
      return reply!.text;
    };

    await t.test(
      'the sidebar shows open work and a plain last message, and removal leaves nothing behind',
      async () => {
        const quill = (await nod.state()).bots.find(({ name }) => name === 'Quill')!;
        const dot = await nod.api<{ id: string }>('POST', '/api/bots', { name: 'Dot', model });
        const shown = async () => (await nod.state()).bots.find(({ id }) => id === dot.id)!;
        const daily = await nod.api<{ id: string }>('POST', '/api/schedules', {
          title: 'Dot daily',
          prompt: 'check the post',
          kind: 'recurring',
          cron: '0 9 * * *',
          timeZone: 'UTC',
          botId: dot.id,
        });
        const runNow = async () => {
          const done =
            "SELECT 1 FROM turns WHERE source='schedule' AND bot_id=$1 AND status='succeeded'";
          const before = (await nod.query(done, [dot.id])).length;
          const { revision } = (
            await nod.api<Array<{ id: string; revision: number }>>('GET', '/api/schedules')
          ).find(({ id }) => id === daily.id)!;
          await nod.api('POST', `/api/schedules/${daily.id}/run`, {
            requestId: randomUUID(),
            expectedRevision: revision,
          });
          await nod.until(async () => (await nod.query(done, [dot.id])).length > before);
        };

        const busy = `hold: [the plan](https://example.com/${'plan/'.repeat(50)}) is ready`;
        await nod.send(busy, { botId: dot.id });
        await nod.running(busy);
        assert.equal((await shown()).lastMessage?.text, 'hold: the plan is ready');
        await runNow();
        assert.equal((await shown()).status, 'working');
        await nod.release(busy);
        await nod.settle();

        const asked = await nod.send('call: ask_user {"question":"Which account should I use?"}', {
          botId: dot.id,
        });
        await nod.until(
          async () =>
            (
              await nod.query("SELECT 1 FROM turns WHERE id=$1 AND status='waiting'", [
                asked.turnId,
              ])
            ).length > 0,
        );
        await runNow();
        await nod.settle();
        const waiting = await shown();
        assert.deepEqual(
          [waiting.status, waiting.question],
          ['needs_you', 'Which account should I use?'],
        );
        await nod.send('the joint account', { botId: dot.id });
        await nod.settle();

        await nod.send(`call: bot {"action":"delete","id":"${quill.id}"}`, { botId: dot.id });
        await nod.settle();
        const card =
          "SELECT a.status FROM approvals a JOIN turns u ON u.id=a.turn_id WHERE u.bot_id=$1 AND a.action='NOD_bot_delete'";
        assert.deepEqual(await nod.query(card, [dot.id]), [{ status: 'pending' }]);
        const [message] = await nod.query<{ id: string }>(
          "SELECT id FROM messages WHERE bot_id=$1 AND text='the joint account'",
          [dot.id],
        );
        await nod.api('DELETE', `/api/bots/${dot.id}`);
        await nod.settle();
        assert.deepEqual(await nod.query(card, [dot.id]), [{ status: 'expired' }]);
        assert.ok((await nod.state()).bots.some(({ id }) => id === quill.id));
        assert.deepEqual(
          await nod.api('GET', `/api/messages/search?q=account&botId=${dot.id}`),
          [],
        );
        await assert.rejects(
          nod.api('GET', `/api/messages/around/${message!.id}?botId=${dot.id}`),
          /404/,
        );
      },
    );

    await t.test("a chat's model session never holds another chat's words", async () => {
      const quill = (await nod.state()).bots.find(({ name }) => name === 'Quill')!;
      const elsewhere = /\.(?!memoryForThisRequest)\w+/;
      assert.match(await seen('electricity', penny.id), /past\.currentInstruction/);
      assert.match(await seen('Nod-only'), /past\.currentInstruction/);
      assert.doesNotMatch(await seen('Nod-only', penny.id), elsewhere);
      assert.doesNotMatch(await seen('electricity'), elsewhere);
      assert.doesNotMatch(await seen('electricity', quill.id), elsewhere);
    });

    await t.test('a crash interrupts a working bot once and says so in its own chat', async () => {
      const quill = (await nod.state()).bots.find(({ name }) => name === 'Quill')!;
      const held = await nod.send('hold: sort the receipts', { botId: quill.id });
      await nod.running('hold: sort the receipts');
      await nod.crash();
      await nod.restart();
      await nod.settle();
      assert.deepEqual(
        await nod.query('SELECT status,error FROM turns WHERE id=$1', [held.turnId]),
        [{ status: 'failed', error: 'Interrupted.' }],
      );
      const notices = await nod.query<{ id: string; bot_id: string | null }>(
        "SELECT id,bot_id FROM messages WHERE turn_id=$1 AND role='assistant'",
        [held.turnId],
      );
      assert.deepEqual(
        notices.map(({ bot_id }) => bot_id),
        [quill.id],
      );
      assert.ok(!(await nod.state()).messages.some(({ id }) => id === notices[0]!.id));
      await nod.release('hold: sort the receipts');
      const again = await nod.send('continue', { botId: quill.id, replyTo: notices[0]!.id });
      await nod.settle();
      assert.deepEqual(
        await nod.query('SELECT status,bot_id,session_id FROM turns WHERE id=$1', [again.turnId]),
        [{ status: 'succeeded', bot_id: quill.id, session_id: quill.id }],
      );
    });

    await t.test('removing a bot stops its chat and retires everything it left', async () => {
      const scout = (await nod.state()).bots.find(({ name }) => name === 'Scout')!;
      const held = await nod.send('hold: pack the bags', { botId: scout.id });
      await nod.running('hold: pack the bags');
      await nod.api('DELETE', `/api/bots/${scout.id}`);
      await nod.settle();
      assert.deepEqual(await nod.query('SELECT status FROM turns WHERE id=$1', [held.turnId]), [
        { status: 'cancelled' },
      ]);
      assert.deepEqual(
        (await nod.state()).bots.map(({ name }) => name),
        ['Quill', 'Pip'],
      );
      await assert.rejects(nod.send('are you there?', { botId: scout.id }), /404/);
      await assert.rejects(nod.api('DELETE', '/api/bots/nod'), /400/);
      await assert.rejects(nod.api('POST', '/api/bots', { name: ' NOD ', model }), /409/);
      await assert.rejects(nod.api('POST', '/api/bots', { name: '\u200b', model }), /400/);
      await nod.until(
        async () =>
          (await nod.query('SELECT 1 FROM bots WHERE id=$1 AND retired_at IS NOT NULL', [scout.id]))
            .length > 0,
      );
      assert.deepEqual(await nod.query('SELECT id FROM schedules WHERE bot_id=$1', [scout.id]), []);
    });

    await t.test("a conversation reset restarts each bot's model session too", async () => {
      const { threadId } = await nod.state();
      await nod.api('POST', '/api/conversation/reset', { threadId });
      await nod.settle();
      assert.equal(await seen('Nod-only'), 'Seen: no');
      assert.equal(await seen('electricity', penny.id), 'Seen: no');
    });
  },
);
