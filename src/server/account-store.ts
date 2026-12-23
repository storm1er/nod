import type { Pool, PoolClient } from 'pg';
import { transaction } from './transaction.ts';
import type { AccountSettings, AccountUpdate } from '../shared/account.ts';

export interface AccountStore {
  readConsent(ownerId: string): Promise<{ enabled: boolean; revision: string }>;
  read(ownerId: string): Promise<AccountSettings>;
  activeDays(ownerId: string, limit: number): Promise<number>;
  seenSurveys(ownerId: string): Promise<string[]>;
  markSurveySeen(ownerId: string, survey: string): Promise<void>;
  update(
    ownerId: string,
    input: AccountUpdate,
  ): Promise<AccountSettings & { onboardingCompletedNow?: boolean }>;
}

export function createAccountStore(
  database: Pool,
  options: { onboard?(client: PoolClient): Promise<void> } = {},
): AccountStore & {
  initialize(): Promise<void>;
} {
  async function save(connection: Pick<Pool, 'query'>, ownerId: string, input: AccountUpdate) {
    const result = await connection.query<AccountSettings>(
      `INSERT INTO account_settings (owner_id,theme,onboarding_completed,usage_data,usage_data_revision,traces,team_bots_notified,team_bots_dismissed,bots_intro_seen,tool_output_retention_days)
       VALUES ($1,COALESCE($2,'system'),COALESCE($3,false),COALESCE($4,true),CASE WHEN COALESCE($4,true) THEN 1 ELSE 2 END,COALESCE($5,false),COALESCE($6,false),COALESCE($7,false),COALESCE($8,false),COALESCE($9,0))
       ON CONFLICT (owner_id) DO UPDATE SET
         theme=COALESCE($2,account_settings.theme),
         onboarding_completed=COALESCE($3,account_settings.onboarding_completed),
         usage_data=COALESCE($4,account_settings.usage_data),
         usage_data_revision=account_settings.usage_data_revision +
           CASE WHEN $4 IS NOT NULL AND $4 IS DISTINCT FROM account_settings.usage_data THEN 1 ELSE 0 END,
         traces=COALESCE($5,account_settings.traces),
         team_bots_notified=COALESCE($6,account_settings.team_bots_notified),
         team_bots_dismissed=COALESCE($7,account_settings.team_bots_dismissed),
         bots_intro_seen=COALESCE($8,account_settings.bots_intro_seen),
         tool_output_retention_days=COALESCE($9,account_settings.tool_output_retention_days),
         updated_at=now()
       RETURNING theme,onboarding_completed AS "onboardingCompleted",usage_data AS "usageData",traces,team_bots_notified AS "teamBotsNotified",team_bots_dismissed AS "teamBotsDismissed",bots_intro_seen AS "botsIntroSeen",tool_output_retention_days AS "toolOutputRetentionDays"`,
      [
        ownerId,
        input.theme ?? null,
        input.onboardingCompleted ?? null,
        input.usageData ?? null,
        input.traces ?? null,
        input.teamBotsNotified ?? null,
        input.teamBotsDismissed ?? null,
        input.botsIntroSeen ?? null,
        input.toolOutputRetentionDays ?? null,
      ],
    );
    return result.rows[0];
  }
  return {
    async initialize() {
      await database.query(`CREATE TABLE IF NOT EXISTS account_settings (
        owner_id text PRIMARY KEY,
        theme text NOT NULL DEFAULT 'system' CHECK (theme IN ('light','dark','system')),
        onboarding_completed boolean NOT NULL DEFAULT false,
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      ALTER TABLE account_settings ADD COLUMN IF NOT EXISTS usage_data boolean NOT NULL DEFAULT false;
      ALTER TABLE account_settings ADD COLUMN IF NOT EXISTS usage_data_revision bigint NOT NULL DEFAULT 0;
      ALTER TABLE account_settings ADD COLUMN IF NOT EXISTS traces boolean NOT NULL DEFAULT false;
      ALTER TABLE account_settings ADD COLUMN IF NOT EXISTS seen_surveys text[] NOT NULL DEFAULT '{}';
      ALTER TABLE account_settings ADD COLUMN IF NOT EXISTS team_bots_notified boolean NOT NULL DEFAULT false;
      ALTER TABLE account_settings ADD COLUMN IF NOT EXISTS team_bots_dismissed boolean NOT NULL DEFAULT false;
      ALTER TABLE account_settings ADD COLUMN IF NOT EXISTS bots_intro_seen boolean NOT NULL DEFAULT false;
      ALTER TABLE account_settings ADD COLUMN IF NOT EXISTS tool_output_retention_days integer NOT NULL DEFAULT 0 CHECK (tool_output_retention_days IN (0, 7, 30, 90))`);
    },
    async seenSurveys(ownerId) {
      const result = await database.query<{ seen: string[] }>(
        'SELECT seen_surveys AS seen FROM account_settings WHERE owner_id=$1',
        [ownerId],
      );
      return result.rows[0]?.seen ?? [];
    },
    async markSurveySeen(ownerId, survey) {
      await database.query(
        `UPDATE account_settings
         SET seen_surveys=(array_append(seen_surveys,$2))[greatest(cardinality(seen_surveys)-98,1):]
         WHERE owner_id=$1 AND NOT $2=ANY(seen_surveys)`,
        [ownerId, survey],
      );
    },
    async readConsent(ownerId) {
      const result = await database.query<{ enabled: boolean; revision: string }>(
        `SELECT usage_data AS enabled,usage_data_revision::text AS revision
         FROM account_settings WHERE owner_id=$1`,
        [ownerId],
      );
      return result.rows[0] ?? { enabled: true, revision: '1' };
    },
    async activeDays(ownerId, limit) {
      const result = await database.query<{ days: number }>(
        `SELECT count(*)::int AS days FROM (
           SELECT DISTINCT (created_at AT TIME ZONE 'UTC')::date FROM messages
           WHERE owner_id=$1 AND role='user' LIMIT $2
         ) used`,
        [ownerId, limit],
      );
      return result.rows[0]?.days ?? 0;
    },
    async read(ownerId) {
      const result = await database.query<AccountSettings>(
        `SELECT theme, onboarding_completed AS "onboardingCompleted", usage_data AS "usageData",traces,team_bots_notified AS "teamBotsNotified",team_bots_dismissed AS "teamBotsDismissed",bots_intro_seen AS "botsIntroSeen",tool_output_retention_days AS "toolOutputRetentionDays"
         FROM account_settings WHERE owner_id=$1`,
        [ownerId],
      );
      return (
        result.rows[0] ?? {
          theme: 'system',
          onboardingCompleted: false,
          usageData: true,
          traces: false,
          teamBotsNotified: false,
          teamBotsDismissed: false,
          botsIntroSeen: false,
          toolOutputRetentionDays: 0,
        }
      );
    },
    async update(ownerId, input) {
      if (!input.onboardingCompleted) return save(database, ownerId, input);
      return transaction(async (connection) => {
        await connection.query(
          'INSERT INTO account_settings (owner_id,usage_data,usage_data_revision) VALUES ($1,true,1) ON CONFLICT (owner_id) DO NOTHING',
          [ownerId],
        );
        const previous = await connection.query<{ onboardingCompleted: boolean }>(
          'SELECT onboarding_completed AS "onboardingCompleted" FROM account_settings WHERE owner_id=$1 FOR UPDATE',
          [ownerId],
        );
        const onboardingCompletedNow = !previous.rows[0].onboardingCompleted;
        const account = await save(
          connection,
          ownerId,
          onboardingCompletedNow ? { ...input, botsIntroSeen: true } : input,
        );
        if (onboardingCompletedNow) await options.onboard?.(connection);
        return { ...account, onboardingCompletedNow };
      }, database);
    },
  };
}
