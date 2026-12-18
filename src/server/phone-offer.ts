import type { FastifyInstance } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import type { PhoneOffer, PhoneOfferChannel, PhoneOfferTrigger } from '../shared/contracts.ts';
import { logFailure } from './failure-log.ts';

type ChannelState = {
  provider: string;
  status: string;
  ownerLinked: boolean;
  available?: boolean;
};

const phoneChannels: PhoneOfferChannel[] = ['telegram', 'whatsapp'];

export function channelConnected(channel: ChannelState) {
  return channel.status === 'configured' && channel.ownerLinked && channel.available !== false;
}

export function createPhoneOffer(dependencies: {
  pool: Pool;
  ownerId: string;
  channels(client: Pool | PoolClient): Promise<ChannelState[] | undefined>;
  refresh(): void;
}) {
  const { pool, ownerId } = dependencies;

  function quietly(check: () => Promise<PhoneOffer | undefined>) {
    return check().catch((error: unknown) => {
      logFailure('phone_offer_check_failed', error);
      return undefined;
    });
  }

  async function channels(client: Pool | PoolClient): Promise<PhoneOfferChannel[]> {
    const dismissed = (
      await client.query<{ dismissed: boolean }>(
        'SELECT phone_offer_dismissed AS dismissed FROM preferences WHERE owner_id=$1',
        [ownerId],
      )
    ).rows[0]?.dismissed;
    const states = dismissed ? [] : await dependencies.channels(client);
    if (!states) return [];
    const offered = states.some(channelConnected)
      ? []
      : phoneChannels.filter((provider) => states.some((channel) => channel.provider === provider));
    if (!offered.length)
      await client.query(
        'UPDATE preferences SET phone_offer_turn=NULL WHERE owner_id=$1 AND phone_offer_turn IS NOT NULL',
        [ownerId],
      );
    return offered;
  }

  async function saved(client: PoolClient, turnId: string) {
    try {
      await client.query('SAVEPOINT phone_offer');
      if ((await channels(client)).length) await record(client, turnId);
      await client.query('RELEASE SAVEPOINT phone_offer');
    } catch (error) {
      logFailure('phone_offer_record_failed', error);
      await client
        .query('ROLLBACK TO SAVEPOINT phone_offer; RELEASE SAVEPOINT phone_offer')
        .catch((rollback: unknown) => logFailure('phone_offer_rollback_failed', rollback));
    }
  }

  async function answered(client: PoolClient, turnId: string) {
    try {
      await client.query('SAVEPOINT phone_offer');
      const eligible = (
        await client.query<{ eligible: boolean }>(
          `WITH RECURSIVE chain(id,next,source,channel,depth) AS (
             SELECT id,parent_turn_id,source,channel,0 FROM turns
             WHERE id=$2 AND owner_id=$1 AND bot_id IS NULL
               AND NOT background AND session_id=thread_id
               AND COALESCE(source_id,'') NOT LIKE 'clear:%'
             UNION ALL
             SELECT u.id,u.parent_turn_id,u.source,u.channel,c.depth+1 FROM chain c
             JOIN turns u ON u.id=c.next AND u.owner_id=$1 WHERE c.depth<200
           )
           SELECT NOT COALESCE((SELECT phone_offer_dismissed OR phone_offer_first_answer_shown OR phone_offer_turn IS NOT NULL
             FROM preferences WHERE owner_id=$1),false)
             AND EXISTS (SELECT 1 FROM (SELECT source,channel FROM chain ORDER BY depth DESC LIMIT 1) root
               WHERE root.source='user' AND root.channel='web')
             AND NOT EXISTS (SELECT 1 FROM turns t WHERE t.owner_id=$1 AND t.bot_id IS NULL
               AND t.source IN ('user','resume') AND t.channel='web' AND NOT t.background
               AND t.session_id=t.thread_id AND t.status='succeeded' AND t.id<>$2
               AND COALESCE(t.source_id,'') NOT LIKE 'clear:%'
               AND EXISTS (SELECT 1 FROM messages m WHERE m.owner_id=$1 AND m.turn_id=t.id
                 AND m.role='assistant' AND m.hidden_at IS NULL))
             AND EXISTS (SELECT 1 FROM messages WHERE owner_id=$1 AND turn_id=$2
               AND role='assistant' AND hidden_at IS NULL) AS eligible`,
          [ownerId, turnId],
        )
      ).rows[0]?.eligible;
      if (eligible && (await channels(client)).length)
        await client.query(
          `INSERT INTO preferences(owner_id,phone_offer_turn,phone_offer_trigger,phone_offer_first_answer_shown)
           VALUES($1,$2,'first_answer',true)
           ON CONFLICT(owner_id) DO UPDATE SET
             phone_offer_turn=EXCLUDED.phone_offer_turn,
             phone_offer_trigger='first_answer',
             phone_offer_first_answer_shown=true
           WHERE NOT preferences.phone_offer_dismissed
             AND NOT preferences.phone_offer_first_answer_shown
             AND preferences.phone_offer_turn IS NULL`,
          [ownerId, turnId],
        );
      await client.query('RELEASE SAVEPOINT phone_offer');
    } catch (error) {
      logFailure('phone_offer_record_failed', error);
      await client
        .query('ROLLBACK TO SAVEPOINT phone_offer; RELEASE SAVEPOINT phone_offer')
        .catch((rollback: unknown) => logFailure('phone_offer_rollback_failed', rollback));
    }
  }

  async function record(client: PoolClient, turnId: string) {
    await client.query(
      `WITH RECURSIVE chain(id,next,source,depth) AS (
         SELECT id,parent_turn_id,source,0 FROM turns WHERE id=$2 AND owner_id=$1 AND bot_id IS NULL
           AND (session_id=thread_id OR EXISTS (SELECT 1 FROM tasks k WHERE k.owner_id=$1 AND k.session_id=turns.session_id))
         UNION ALL
         SELECT u.id,u.parent_turn_id,u.source,c.depth+1 FROM chain c
         JOIN turns u ON u.id=c.next AND u.owner_id=$1 WHERE c.depth<200
       )
       INSERT INTO preferences(owner_id,phone_offer_turn,phone_offer_trigger)
       SELECT $1,$2,'schedule' WHERE (SELECT source FROM chain ORDER BY depth DESC LIMIT 1)='user'
       ON CONFLICT(owner_id) DO UPDATE SET
         phone_offer_turn=EXCLUDED.phone_offer_turn,
         phone_offer_trigger='schedule'
       WHERE NOT preferences.phone_offer_dismissed`,
      [ownerId, turnId],
    );
  }

  function offer() {
    return quietly(async () => {
      const offered = await channels(pool);
      return offered.length ? { trigger: 'schedule' as const, channels: offered } : undefined;
    });
  }

  function pending() {
    return quietly(async () => {
      const saved = (
        await pool.query<{
          turnId: string | null;
          messageId: string | null;
          trigger: PhoneOfferTrigger | null;
        }>(
          `SELECT p.phone_offer_turn AS "turnId",p.phone_offer_trigger AS "trigger",CASE WHEN u.session_id<>u.thread_id THEN COALESCE(
             (SELECT a.confirmation_message_id FROM approvals a WHERE a.owner_id=$1 AND a.execution_turn_id=u.id LIMIT 1),
             (SELECT m.id FROM messages m JOIN turns s ON s.id=m.turn_id AND s.owner_id=m.owner_id
               WHERE m.owner_id=$1 AND m.thread_id=u.thread_id AND s.session_id=u.session_id
                 AND m.role='assistant' AND m.hidden_at IS NULL
               ORDER BY m.created_at DESC,m.id DESC LIMIT 1),
             (SELECT k.message_id FROM tasks k WHERE k.owner_id=$1 AND k.session_id=u.session_id LIMIT 1)) END AS "messageId"
           FROM preferences p LEFT JOIN turns u ON u.id=p.phone_offer_turn AND u.owner_id=p.owner_id
           WHERE p.owner_id=$1`,
          [ownerId],
        )
      ).rows[0];
      if (!saved?.turnId) return undefined;
      const offered = await channels(pool);
      return offered.length
        ? {
            turnId: saved.turnId,
            ...(saved.messageId ? { messageId: saved.messageId } : {}),
            ...(saved.trigger ? { trigger: saved.trigger } : {}),
            channels: offered,
          }
        : undefined;
    });
  }

  async function answer(choice: PhoneOfferChannel | 'not_now') {
    await pool.query(
      `INSERT INTO preferences(owner_id,phone_offer_dismissed) VALUES($1,$2)
       ON CONFLICT(owner_id) DO UPDATE SET phone_offer_turn=NULL,
       phone_offer_dismissed=preferences.phone_offer_dismissed OR EXCLUDED.phone_offer_dismissed`,
      [ownerId, choice === 'not_now'],
    );
    dependencies.refresh();
  }

  function registerRoutes(app: FastifyInstance) {
    app.post('/api/phone-offer', async (request) => {
      const { choice } = z
        .object({ choice: z.enum(['telegram', 'whatsapp', 'not_now']) })
        .strict()
        .parse(request.body);
      await answer(choice);
      return { ok: true };
    });
  }

  return { offer, saved, answered, pending, registerRoutes };
}
