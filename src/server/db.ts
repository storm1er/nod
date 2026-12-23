import { logFailure } from './failure-log.ts';
import pg from 'pg';
import { databaseUrl, ownerId } from './config.ts';
import { createTimeZoneFunction } from './preferences.ts';
import { locksTable } from './locks.ts';
import { transaction } from './transaction.ts';

export function poolSize(value: string | undefined, fallback: number) {
  const size = value === undefined ? fallback : Number(value);
  if (!Number.isSafeInteger(size) || size < 1)
    throw new Error('The database pool size must be a positive whole number.');
  return size;
}

export function createPool(config: pg.PoolConfig) {
  const created = new pg.Pool({
    connectionTimeoutMillis: 10_000,
    idleTimeoutMillis: 15_000,
    query_timeout: 30_000,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
    ...config,
  });
  created.on('error', (error) => logFailure('database_idle_error', error));
  return created;
}

export const pool = createPool({
  connectionString: databaseUrl,
  max: poolSize(process.env.DATABASE_POOL_MAX, 6),
});

const cancellationQueues = new WeakMap<pg.Pool, Promise<void>>();
const cancellationPools = new WeakMap<pg.Pool, pg.Pool>();

export async function cancellationTransaction<T>(
  action: (client: pg.PoolClient) => Promise<T>,
  database = pool,
) {
  const previous = cancellationQueues.get(database);
  let resume!: () => void;
  const queued = new Promise<void>((resolve) => {
    resume = resolve;
  });
  cancellationQueues.set(database, queued);
  await previous;
  try {
    let control = cancellationPools.get(database);
    if (!control || control.ending || control.ended) {
      control = createPool({
        ...database.options,
        password: database.options.password,
        max: 1,
        min: 0,
        idleTimeoutMillis: 15_000,
        allowExitOnIdle: true,
      });
      cancellationPools.set(database, control);
    }
    return await transaction(action, control);
  } finally {
    resume();
    if (cancellationQueues.get(database) === queued) cancellationQueues.delete(database);
  }
}

export async function initializeDatabase() {
  if (!databaseUrl)
    throw new Error('Run pnpm run dev to configure the local database, or set DATABASE_URL.');
  await pool.query(`
    ${locksTable};
    ${createTimeZoneFunction}
    CREATE TABLE IF NOT EXISTS threads (
      id uuid PRIMARY KEY, owner_id text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
      archived_at timestamptz
    );
    CREATE UNIQUE INDEX IF NOT EXISTS threads_active_owner ON threads(owner_id) WHERE archived_at IS NULL;
    ALTER TABLE threads ADD COLUMN IF NOT EXISTS observer_session_id uuid NOT NULL DEFAULT gen_random_uuid();
    ALTER TABLE threads ADD COLUMN IF NOT EXISTS chat_restarted_at timestamptz;
    ALTER TABLE threads ADD COLUMN IF NOT EXISTS chat_cleared_at timestamptz;
    CREATE TABLE IF NOT EXISTS turns (
      id uuid PRIMARY KEY, owner_id text NOT NULL, thread_id uuid NOT NULL REFERENCES threads(id),
      session_id uuid NOT NULL, source text NOT NULL, source_id text, message_id uuid, prompt text NOT NULL,
      channel text NOT NULL DEFAULT 'web', channel_source_id text, status text NOT NULL DEFAULT 'queued', waiting_reason text,
      background boolean NOT NULL DEFAULT false, error text,
      created_at timestamptz NOT NULL DEFAULT now(), started_at timestamptz, finished_at timestamptz
    );
    ALTER TABLE turns ADD COLUMN IF NOT EXISTS channel_source_id text;
    ALTER TABLE turns ADD COLUMN IF NOT EXISTS parent_turn_id uuid;
    ALTER TABLE turns ADD COLUMN IF NOT EXISTS proactive boolean NOT NULL DEFAULT false;
    ALTER TABLE turns ADD COLUMN IF NOT EXISTS start_after timestamptz;
    ALTER TABLE turns ADD COLUMN IF NOT EXISTS withdrawn boolean NOT NULL DEFAULT false;
    ALTER TABLE turns ADD COLUMN IF NOT EXISTS context_exhausted boolean NOT NULL DEFAULT false;
    ALTER TABLE turns ADD COLUMN IF NOT EXISTS outside_action_at timestamptz;
    ALTER TABLE turns ADD COLUMN IF NOT EXISTS lease_expires_at timestamptz;
    ALTER TABLE turns ADD COLUMN IF NOT EXISTS fence_token integer NOT NULL DEFAULT 0;
    ALTER TABLE turns ADD COLUMN IF NOT EXISTS retry_count integer NOT NULL DEFAULT 0;
    CREATE INDEX IF NOT EXISTS turns_running_lease ON turns(owner_id,lease_expires_at) WHERE status='running';
    CREATE INDEX IF NOT EXISTS turns_withdrawn_message ON turns(message_id) WHERE withdrawn;
    CREATE INDEX IF NOT EXISTS turns_reaction_message ON turns(owner_id,message_id) WHERE starts_with(source_id,'reaction-reply:');
    ALTER TABLE turns ADD COLUMN IF NOT EXISTS bot_id uuid;
    CREATE INDEX IF NOT EXISTS turns_session_bot ON turns(session_id) WHERE bot_id IS NOT NULL;
    CREATE OR REPLACE FUNCTION turns_session() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      NEW.session_id := COALESCE(NEW.session_id, CASE WHEN NEW.background THEN NEW.id ELSE NEW.thread_id END);
      IF NEW.bot_id IS NULL AND to_regclass('bots') IS NOT NULL THEN
        NEW.bot_id := COALESCE(
          (SELECT p.bot_id FROM turns p WHERE p.id=NEW.parent_turn_id AND p.owner_id=NEW.owner_id),
          (SELECT b.id FROM bots b WHERE b.id=NEW.session_id AND b.owner_id=NEW.owner_id),
          (SELECT s.bot_id FROM turns s WHERE s.session_id=NEW.session_id AND s.owner_id=NEW.owner_id
             AND s.bot_id IS NOT NULL LIMIT 1));
      END IF;
      RETURN NEW;
    END $$;
    DROP TRIGGER IF EXISTS turns_session ON turns;
    CREATE TRIGGER turns_session BEFORE INSERT ON turns FOR EACH ROW EXECUTE FUNCTION turns_session();
    CREATE INDEX IF NOT EXISTS turns_session_queue ON turns(session_id,status);
    CREATE INDEX IF NOT EXISTS turns_owner_session_time ON turns(owner_id,session_id,created_at DESC,id DESC);
    CREATE INDEX IF NOT EXISTS turns_owner_thread_time ON turns(owner_id,thread_id,created_at DESC,id DESC);
    CREATE INDEX IF NOT EXISTS turns_owner_parent ON turns(owner_id,parent_turn_id) WHERE parent_turn_id IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS turns_owner_source ON turns(owner_id,source_id) WHERE source_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS turns_thread_queue ON turns(thread_id,status,created_at,id);
    CREATE INDEX IF NOT EXISTS turns_owner_time ON turns(owner_id,created_at,id);
    CREATE INDEX IF NOT EXISTS turns_owner_session_time ON turns(owner_id,session_id,created_at DESC,id DESC);
    CREATE INDEX IF NOT EXISTS turns_parent ON turns(owner_id,parent_turn_id) WHERE parent_turn_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS turns_owner_started ON turns(owner_id,started_at DESC,id DESC) WHERE started_at IS NOT NULL;
    CREATE INDEX IF NOT EXISTS turns_owner_active ON turns(owner_id) WHERE status IN ('queued','running','waiting');
    CREATE UNIQUE INDEX IF NOT EXISTS turns_proactive_queued ON turns(owner_id,thread_id) WHERE proactive AND source='event' AND status='queued';
    CREATE TABLE IF NOT EXISTS turn_events (
      id uuid PRIMARY KEY, turn_id uuid NOT NULL REFERENCES turns(id), type text NOT NULL,
      summary text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS turn_events_turn_time ON turn_events(turn_id,created_at);
    CREATE INDEX IF NOT EXISTS turn_events_type_time ON turn_events(type,created_at DESC);
    CREATE INDEX IF NOT EXISTS turn_events_progress ON turn_events(turn_id,created_at,id) WHERE type IN ('step','steered');
    ALTER TABLE turn_events ADD COLUMN IF NOT EXISTS run_id uuid;
    ALTER TABLE turn_events ADD COLUMN IF NOT EXISTS parent_run_id uuid;
    ALTER TABLE turn_events ADD COLUMN IF NOT EXISTS session_id uuid;
    ALTER TABLE turn_events ADD COLUMN IF NOT EXISTS browser_id text;
    ALTER TABLE turn_events ADD COLUMN IF NOT EXISTS detail text;
    ALTER TABLE turn_events ADD COLUMN IF NOT EXISTS call_id uuid;
    ALTER TABLE turn_events ADD COLUMN IF NOT EXISTS site text;
    ALTER TABLE turn_events ADD COLUMN IF NOT EXISTS command jsonb;
    CREATE INDEX IF NOT EXISTS turn_events_call ON turn_events(turn_id,call_id) WHERE call_id IS NOT NULL;
    CREATE TABLE IF NOT EXISTS model_call_traces (
      id uuid PRIMARY KEY, owner_id text NOT NULL, turn_id uuid NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
      call jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS model_call_traces_turn ON model_call_traces(turn_id,created_at);
    CREATE INDEX IF NOT EXISTS model_call_traces_age ON model_call_traces(created_at);
    CREATE TABLE IF NOT EXISTS messages (
      id uuid PRIMARY KEY, owner_id text NOT NULL, role text NOT NULL, text text NOT NULL,
      display_text text,
      thread_id uuid REFERENCES threads(id), turn_id uuid REFERENCES turns(id),
      attachments jsonb NOT NULL DEFAULT '[]', created_at timestamptz NOT NULL DEFAULT now(),
      stream_id text, reaction text, assistant_reaction text, assistant_reacted_at timestamptz,
      reaction_revision integer NOT NULL DEFAULT 0, reply_to_message_id uuid REFERENCES messages(id),
      hidden_at timestamptz
    );
    ALTER TABLE messages ADD COLUMN IF NOT EXISTS reply_quote text;
    CREATE TABLE IF NOT EXISTS bots (
      id uuid PRIMARY KEY, owner_id text NOT NULL, name text NOT NULL, job text NOT NULL DEFAULT '',
      instructions text NOT NULL DEFAULT '', avatar text NOT NULL DEFAULT '', model jsonb NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
      uid integer NOT NULL CHECK (uid>=100000), archived_at timestamptz, retired_at timestamptz
    );
    CREATE UNIQUE INDEX IF NOT EXISTS bots_name ON bots(owner_id,lower(name)) WHERE archived_at IS NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS bots_uid ON bots(owner_id,uid);
    ALTER TABLE messages ADD COLUMN IF NOT EXISTS bot_id uuid;
    ALTER TABLE messages ADD COLUMN IF NOT EXISTS speaker_bot_id uuid;
    ALTER TABLE messages ADD COLUMN IF NOT EXISTS mentions jsonb;
    ALTER TABLE messages ADD COLUMN IF NOT EXISTS quiet boolean NOT NULL DEFAULT false;
    CREATE INDEX IF NOT EXISTS messages_bot ON messages(owner_id,bot_id,created_at) WHERE bot_id IS NOT NULL;
    CREATE OR REPLACE FUNCTION messages_bot() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.bot_id IS NULL AND NEW.turn_id IS NOT NULL AND NEW.speaker_bot_id IS NULL AND NOT (NEW.role='user' AND EXISTS(SELECT 1 FROM messages r WHERE r.id=NEW.reply_to_message_id AND r.owner_id=NEW.owner_id AND r.bot_id IS NULL)) THEN
        SELECT u.bot_id INTO NEW.bot_id FROM turns u WHERE u.id=NEW.turn_id AND u.owner_id=NEW.owner_id;
      END IF;
      RETURN NEW;
    END $$;
    DROP TRIGGER IF EXISTS messages_bot ON messages;
    CREATE TRIGGER messages_bot BEFORE INSERT ON messages FOR EACH ROW EXECUTE FUNCTION messages_bot();
    CREATE TABLE IF NOT EXISTS feedback_drafts (
      id uuid PRIMARY KEY, owner_id text NOT NULL, thread_id uuid NOT NULL,
      summary text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS feedback_drafts_thread ON feedback_drafts(owner_id,thread_id,created_at);
    ALTER TABLE messages ADD COLUMN IF NOT EXISTS display_text text;
    ALTER TABLE messages ADD COLUMN IF NOT EXISTS audio_caption text;
    ALTER TABLE messages ADD COLUMN IF NOT EXISTS suggestions jsonb;
    CREATE INDEX IF NOT EXISTS messages_task_suggestions ON messages(thread_id) WHERE suggestions IS NOT NULL;
    ALTER TABLE messages ADD COLUMN IF NOT EXISTS presentation jsonb;
    ALTER TABLE messages ADD COLUMN IF NOT EXISTS answer_choices jsonb;
    ALTER TABLE messages ADD COLUMN IF NOT EXISTS question_answer jsonb;
    ALTER TABLE messages ADD COLUMN IF NOT EXISTS card_choice boolean NOT NULL DEFAULT false;
    ALTER TABLE messages ADD COLUMN IF NOT EXISTS approval_answer boolean;
    CREATE INDEX IF NOT EXISTS messages_question_answer_reply ON messages(reply_to_message_id) WHERE question_answer IS NOT NULL;
    ALTER TABLE messages ADD COLUMN IF NOT EXISTS delivered_channel text;
    ALTER TABLE messages ADD COLUMN IF NOT EXISTS hidden_at timestamptz;
    ALTER TABLE turns ADD COLUMN IF NOT EXISTS handoff_browser_id text;
    DROP INDEX IF EXISTS messages_hidden_thread;
    CREATE INDEX IF NOT EXISTS messages_hidden_thread_recent ON messages(owner_id,thread_id,hidden_at DESC,id DESC) WHERE hidden_at IS NOT NULL;
    DROP INDEX IF EXISTS messages_owner_agent_reaction_time;
    CREATE TABLE IF NOT EXISTS approvals (
      id uuid PRIMARY KEY, owner_id text NOT NULL, thread_id uuid REFERENCES threads(id),
      turn_id uuid REFERENCES turns(id), execution_turn_id uuid REFERENCES turns(id),
      action text NOT NULL, args jsonb NOT NULL, status text NOT NULL DEFAULT 'pending',
      created_at timestamptz NOT NULL DEFAULT now(),
      source_message_id uuid REFERENCES messages(id) ON DELETE SET NULL,
      confirmation_message_id uuid REFERENCES messages(id) ON DELETE SET NULL,
      result jsonb
    );
    ALTER TABLE approvals ADD COLUMN IF NOT EXISTS instruction_change jsonb;
    ALTER TABLE approvals ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now(),
      ADD COLUMN IF NOT EXISTS expected_revision integer,
      ADD COLUMN IF NOT EXISTS details jsonb,
      ADD COLUMN IF NOT EXISTS title text,
      ADD COLUMN IF NOT EXISTS decline text,
      ADD COLUMN IF NOT EXISTS card_question text;
    CREATE INDEX IF NOT EXISTS approvals_turn ON approvals(turn_id);
    CREATE INDEX IF NOT EXISTS approvals_execution_turn ON approvals(execution_turn_id);
    CREATE INDEX IF NOT EXISTS approvals_confirmation_message ON approvals(confirmation_message_id);
    CREATE INDEX IF NOT EXISTS approvals_memory_save ON approvals(owner_id,source_message_id) WHERE action='NOD_memory_save';
    CREATE TABLE IF NOT EXISTS card_offers (
      id text NOT NULL, owner_id text NOT NULL, thread_id uuid NOT NULL REFERENCES threads(id),
      kind text NOT NULL, payload jsonb NOT NULL,
      valid_until timestamptz, created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY(owner_id,thread_id,id)
    );
    CREATE INDEX IF NOT EXISTS card_offers_expiry ON card_offers(valid_until) WHERE valid_until IS NOT NULL;
    CREATE TABLE IF NOT EXISTS card_interactions (
      id uuid PRIMARY KEY, owner_id text NOT NULL, thread_id uuid NOT NULL REFERENCES threads(id),
      message_id uuid NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      turn_id uuid REFERENCES turns(id), session_id uuid NOT NULL,
      task_id uuid, task_revision integer,
      options jsonb NOT NULL, multiple boolean NOT NULL DEFAULT false,
      status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','selected','fulfilled','superseded','expired','cancelled')),
      selected_option_ids jsonb, valid_until timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS card_interactions_message ON card_interactions(owner_id,message_id);
    CREATE INDEX IF NOT EXISTS card_interactions_session_open ON card_interactions(owner_id,session_id) WHERE status='open';
    CREATE TABLE IF NOT EXISTS artifacts (
      id uuid PRIMARY KEY, owner_id text NOT NULL, thread_id uuid REFERENCES threads(id), name text NOT NULL,
      mime_type text NOT NULL, size integer NOT NULL, storage_path text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS audio_messages (
      owner_id text NOT NULL, message_id uuid NOT NULL, thread_id uuid NOT NULL REFERENCES threads(id),
      fingerprint text NOT NULL, response jsonb, created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY(owner_id,message_id)
    );
    CREATE TABLE IF NOT EXISTS preferences (
      owner_id text PRIMARY KEY, notification_rule text NOT NULL DEFAULT '', time_zone text,
      quiet_start text NOT NULL DEFAULT '22:00', quiet_end text NOT NULL DEFAULT '08:00',
      quiet_hours_enabled boolean NOT NULL DEFAULT true, locale text,
      hour_cycle text NOT NULL DEFAULT 'auto' CHECK (hour_cycle IN ('auto','h12','h23'))
    );
    ALTER TABLE preferences ADD COLUMN IF NOT EXISTS rules text NOT NULL DEFAULT '';
    ALTER TABLE preferences ADD COLUMN IF NOT EXISTS speech_voice text;
    ALTER TABLE preferences ADD COLUMN IF NOT EXISTS speech_reply text NOT NULL DEFAULT 'auto' CHECK (speech_reply IN ('auto','voice','always','never'));
    ALTER TABLE preferences ADD COLUMN IF NOT EXISTS proactive_paused boolean NOT NULL DEFAULT true;
    ALTER TABLE preferences ALTER COLUMN proactive_paused SET DEFAULT true;
    ALTER TABLE preferences ADD COLUMN IF NOT EXISTS local_keep_out text[] NOT NULL DEFAULT '{}';
    ALTER TABLE preferences ADD COLUMN IF NOT EXISTS local_files_enabled boolean NOT NULL DEFAULT false;
    ALTER TABLE preferences ADD COLUMN IF NOT EXISTS computer_use boolean NOT NULL DEFAULT false;
    ALTER TABLE preferences ADD COLUMN IF NOT EXISTS computer_keep_out text[] NOT NULL DEFAULT '{}';
    ALTER TABLE preferences ADD COLUMN IF NOT EXISTS chrome_browser boolean NOT NULL DEFAULT false;
    ALTER TABLE preferences ADD COLUMN IF NOT EXISTS chrome_allowed_hosts text[] NOT NULL DEFAULT '{}';
    ALTER TABLE preferences ADD COLUMN IF NOT EXISTS chrome_allow_all_sites boolean NOT NULL DEFAULT true;
    ALTER TABLE preferences ADD COLUMN IF NOT EXISTS phone_offer_dismissed boolean NOT NULL DEFAULT false;
    ALTER TABLE preferences ADD COLUMN IF NOT EXISTS phone_offer_turn uuid REFERENCES turns(id) ON DELETE SET NULL;
    ALTER TABLE preferences ADD COLUMN IF NOT EXISTS phone_offer_trigger text NOT NULL DEFAULT 'schedule' CHECK (phone_offer_trigger IN ('schedule','first_answer'));
    ALTER TABLE preferences ADD COLUMN IF NOT EXISTS phone_offer_first_answer_shown boolean NOT NULL DEFAULT false;
    ALTER TABLE preferences ADD COLUMN IF NOT EXISTS sleep_notice_seen boolean NOT NULL DEFAULT false;
    CREATE TABLE IF NOT EXISTS workspace_network_settings (
      owner_id text PRIMARY KEY, lan_access_enabled boolean NOT NULL DEFAULT false,
      updated_at timestamptz NOT NULL DEFAULT now()
    );
    ALTER TABLE preferences ADD COLUMN IF NOT EXISTS language text;
    CREATE INDEX IF NOT EXISTS messages_owner_time ON messages(owner_id,created_at);
    CREATE INDEX IF NOT EXISTS messages_thread_time ON messages(thread_id,created_at);
    CREATE INDEX IF NOT EXISTS messages_thread_visible_owner ON messages(owner_id,thread_id) WHERE hidden_at IS NULL;
    CREATE INDEX IF NOT EXISTS messages_thread_visible_time ON messages(owner_id,thread_id,created_at,id) WHERE hidden_at IS NULL;
    CREATE INDEX IF NOT EXISTS messages_thread_visible_ms ON messages(owner_id,thread_id,date_trunc('milliseconds',created_at AT TIME ZONE 'UTC') DESC,id DESC) WHERE hidden_at IS NULL;
    DROP TABLE IF EXISTS draft_instructions;
    DROP TABLE IF EXISTS browser_connections;
    DROP TABLE IF EXISTS credential_requests, credential_account_selections, password_manager_accounts;
    CREATE INDEX IF NOT EXISTS messages_turn_time ON messages(turn_id,created_at);
    CREATE INDEX IF NOT EXISTS messages_attachments ON messages USING gin (attachments jsonb_path_ops);
    CREATE INDEX IF NOT EXISTS messages_text_search ON messages USING gin (to_tsvector('english',text));
  `);
  await pool.query(
    `UPDATE turns SET status='cancelled',finished_at=now()
     WHERE owner_id=$1 AND source='event' AND starts_with(source_id,'activity-check:') AND status='queued'`,
    [ownerId],
  );
  await transaction(async (artifacts) => {
    await artifacts.query('LOCK TABLE artifacts IN ACCESS EXCLUSIVE MODE');
    const existing = await artifacts.query(
      "SELECT 1 FROM pg_attribute WHERE attrelid='artifacts'::regclass AND attname='expires_at' AND NOT attisdropped",
    );
    await artifacts.query(`
      ALTER TABLE artifacts ADD COLUMN IF NOT EXISTS expires_at timestamptz;
      ALTER TABLE artifacts ADD COLUMN IF NOT EXISTS deleting_at timestamptz;
      CREATE INDEX IF NOT EXISTS artifacts_cleanup ON artifacts(owner_id,COALESCE(deleting_at,expires_at),id)
        WHERE expires_at IS NOT NULL OR deleting_at IS NOT NULL;
      ALTER TABLE artifacts ADD COLUMN IF NOT EXISTS artifact_group_id uuid;
      ALTER TABLE artifacts ADD COLUMN IF NOT EXISTS artifact_version integer;
      ALTER TABLE artifacts ADD COLUMN IF NOT EXISTS artifact_title text;
      ALTER TABLE artifacts ADD COLUMN IF NOT EXISTS source_path text;
      ALTER TABLE artifacts ADD COLUMN IF NOT EXISTS artifact_type text;
      CREATE UNIQUE INDEX IF NOT EXISTS artifacts_versions ON artifacts(owner_id,artifact_group_id,artifact_version)
        WHERE artifact_group_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS artifacts_sources ON artifacts(owner_id,thread_id,source_path)
        WHERE artifact_group_id IS NOT NULL;
    `);
    if (!existing.rowCount)
      await artifacts.query(
        `UPDATE artifacts a SET expires_at=clock_timestamp()+interval '24 hours'
         WHERE a.owner_id=$1 AND a.thread_id IS NULL
         AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.owner_id=$1
           AND m.attachments @> jsonb_build_array(jsonb_build_object('id',a.id::text)))`,
        [ownerId],
      );
  }, pool);
}
