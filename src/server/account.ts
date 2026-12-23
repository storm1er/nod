import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type {
  AccountUpdate,
  AccountUser,
  SessionResponse,
  ToolOutputRetentionDays,
} from '../shared/account.ts';
import { logFailure } from '../ports/failure-log.ts';
import type { AppState } from '../shared/contracts.ts';
import type { AccountStore } from './account-store.ts';
import { analyticsModel, snapshotAnalytics, type Analytics } from './analytics.ts';
import { captureSettingChanges } from './analytics-settings.ts';
import { redactSecretText } from './redaction.ts';

const surveyActiveDays = 3;
const notifyActiveDaysCap = 14;

export interface AccountUsageContext {
  connectedApps: number;
  schedules: number;
  completedTasks: number;
  connectedChannels: number;
}

function activeDaysBucket(days: number): '0' | '1-2' | '3-6' | '7-13' | '14+' {
  if (days <= 0) return '0';
  if (days <= 2) return '1-2';
  if (days <= 6) return '3-6';
  if (days <= 13) return '7-13';
  return '14+';
}

const accountUpdate = z
  .object({
    theme: z.enum(['light', 'dark', 'system']).optional(),
    onboardingCompleted: z.literal(true).optional(),
    usageData: z.boolean().optional(),
    traces: z.boolean().optional(),
    teamBotsNotified: z.literal(true).optional(),
    teamBotsDismissed: z.literal(true).optional(),
    botsIntroSeen: z.literal(true).optional(),
    toolOutputRetentionDays: z
      .union([z.literal(0), z.literal(7), z.literal(30), z.literal(90)])
      .optional(),
  })
  .strict();

export function createAccountSession(options: {
  accounts: AccountStore;
  localUser: AccountUser;
  developerIds?: ReadonlySet<string>;
  turnTraceIds?: ReadonlySet<string>;
  analytics?: Analytics;
  model?(): { provider: string; name: string; configured: boolean; issue?: unknown };
  start?(): Promise<void>;
  onboardingMissing?(): Promise<'brain' | 'email' | null>;
  traces?: boolean;
  onTraces?(enabled: boolean): void;
  onToolOutputRetention?(days: ToolOutputRetentionDays): void;
  updatesEmail?: boolean;
  usageContext?(): Promise<AccountUsageContext>;
}) {
  const user = options.localUser;
  const owner = user.id;
  let accountVersion = 0;
  let pending: Promise<unknown> | undefined;
  let usageVersion = 0;
  let usagePublication: { version: number; revision: string; usageVersion: number } | undefined;
  function applyConsent(consent: { enabled: boolean; revision: string }) {
    const current = options.analytics?.consent(owner);
    options.analytics?.setUsageData(owner, consent.enabled, consent.revision);
    const publication = usagePublication;
    usagePublication = undefined;
    if (
      publication &&
      consent.enabled &&
      publication.version === current?.version &&
      publication.revision === consent.revision &&
      publication.usageVersion === usageVersion
    )
      options.analytics?.capture(owner, {
        event: 'setting_changed',
        properties: { setting: 'usage_data', actor: 'owner', state: 'on' },
      });
  }
  async function readAccount() {
    for (;;) {
      await pending?.catch(() => {});
      const version = accountVersion;
      const account = await options.accounts.read(owner);
      const consent = await options.accounts.readConsent(owner);
      if (accountVersion !== version || pending) continue;
      applyConsent(consent);
      options.onTraces?.(account.traces);
      return { ...account, usageData: consent.enabled, usageDataRevision: consent.revision };
    }
  }
  async function updateAccount(input: AccountUpdate) {
    const version = ++accountVersion;
    const initialConsent = options.analytics?.consent(owner);
    const capture = snapshotAnalytics(options.analytics?.forOwner(owner));
    if (input.usageData === false) {
      usageVersion++;
      usagePublication = undefined;
    }
    const currentUsageVersion = usageVersion;
    if (input.usageData === false) options.analytics?.setUsageData(owner, false);
    if (input.traces === false) options.onTraces?.(false);
    const update = (pending ?? Promise.resolve())
      .catch(() => {})
      .then(async () => {
        const before = await options.accounts.read(owner);
        const account = await options.accounts.update(owner, input);
        const consent = await options.accounts.readConsent(owner);
        if (
          input.usageData === true &&
          !before.usageData &&
          initialConsent &&
          currentUsageVersion === usageVersion
        )
          usagePublication = {
            version: initialConsent.version,
            revision: consent.revision,
            usageVersion: currentUsageVersion,
          };
        if (accountVersion === version) {
          applyConsent(consent);
          options.onTraces?.(account.traces);
          if (input.toolOutputRetentionDays !== undefined)
            options.onToolOutputRetention?.(account.toolOutputRetentionDays);
        }
        captureSettingChanges(capture, 'owner', before, account, {
          theme: 'theme',
          traces: 'conversation_traces',
        });
        return {
          ...account,
          usageData: consent.enabled,
          teamBotsNotifiedNow: Boolean(
            input.teamBotsNotified && !before.teamBotsNotified && account.teamBotsNotified,
          ),
        };
      });
    pending = update;
    return update.finally(() => {
      if (pending === update) pending = undefined;
    });
  }
  async function response(): Promise<SessionResponse> {
    for (;;) {
      const version = accountVersion;
      const account = await readAccount();
      const analytics = options.analytics?.configuration(owner);
      const surveys =
        analytics?.enabled &&
        (await options.accounts.activeDays(owner, surveyActiveDays)) >= surveyActiveDays;
      const seenSurveys = surveys ? await options.accounts.seenSurveys(owner) : [];
      if (accountVersion !== version || pending) continue;
      return {
        user,
        ...(options.analytics?.distinctId ? { analyticsId: options.analytics.distinctId } : {}),
        settings: {
          theme: account.theme,
          onboardingCompleted: account.onboardingCompleted,
          usageData: account.usageData,
          usageDataRevision: account.usageDataRevision,
          traces: account.traces,
          teamBotsNotified: account.teamBotsNotified,
          teamBotsDismissed: account.teamBotsDismissed,
          botsIntroSeen: account.botsIntroSeen,
          toolOutputRetentionDays: account.toolOutputRetentionDays,
        },
        capabilities: {
          developer: Boolean(options.developerIds?.has(owner)),
          turnTraces: Boolean(options.turnTraceIds?.has(owner)),
          traces: options.traces === true,
          updatesEmail: options.updatesEmail === true,
        },
        ...(analytics && {
          analytics: analytics.enabled ? { ...analytics, surveys, seenSurveys } : analytics,
        }),
      };
    }
  }
  function guard(request: FastifyRequest, reply: FastifyReply) {
    const expected = request.headers['x-nod-account'];
    if (expected !== undefined && expected !== owner) {
      reply.code(401).send({ error: 'Sign in to continue.' });
      return false;
    }
    return true;
  }
  function setupFailed(reply: FastifyReply, error: unknown, what: string) {
    logFailure('setup_failed', error);
    const reason =
      error instanceof Error ? redactSecretText(error.message).trim().slice(0, 500) : '';
    return reply.code(503).send({ error: reason ? `${what} ${reason}` : what });
  }
  async function start(reply: FastifyReply, complete?: () => Promise<unknown>) {
    try {
      await options.start?.();
      await complete?.();
      return true;
    } catch (error) {
      setupFailed(reply, error, 'Setup could not be completed.');
      return false;
    }
  }
  function register(
    app: FastifyInstance,
    chat?: { ownerId: string; readState(): Promise<AppState> },
  ) {
    app.get('/api/session', async (request, reply) => {
      reply.header('cache-control', 'no-store');
      if (!guard(request, reply)) return;
      const version = accountVersion;
      const session = await response();
      if (
        request.headers['x-nod-initial-state'] !== 'chat' ||
        !session.settings?.onboardingCompleted ||
        chat?.ownerId !== owner
      )
        return session;
      let initialState: AppState | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        initialState = await Promise.race([
          chat.readState(),
          new Promise<undefined>((resolve) => {
            timer = setTimeout(() => resolve(undefined), 100);
          }),
        ]);
      } catch (cause) {
        logFailure('initial_chat_failed', cause);
      } finally {
        clearTimeout(timer);
      }
      if (version !== accountVersion || pending) return response();
      return initialState ? { ...session, initialState } : session;
    });
    app.post('/api/account/model-setup', async (request, reply) => {
      if (!guard(request, reply)) return;
      z.object({})
        .strict()
        .parse(request.body ?? {});
      if ((await readAccount()).onboardingCompleted)
        return reply.code(409).send({ error: 'Setup is already complete.' });
      const model = options.model?.();
      if (!model?.configured)
        return reply.code(409).send({ error: 'Connect an AI provider before continuing.' });
      const selected = analyticsModel(model.provider, model.name);
      if (!selected.model)
        return reply.code(409).send({ error: 'Choose an AI model before continuing.' });
      snapshotAnalytics(options.analytics?.forOwner(owner))?.({
        event: 'model_setup_completed',
        properties: {
          provider: selected.provider,
          model: selected.model,
          check_failed: Boolean(model.issue),
        },
      });
      reply.header('cache-control', 'no-store');
      return { ok: true };
    });
    app.patch('/api/account', async (request, reply) => {
      if (!guard(request, reply)) return;
      const input = accountUpdate.parse(request.body);
      const capture = snapshotAnalytics(options.analytics?.forOwner(owner));
      if (input.traces === true && options.traces !== true)
        return reply.code(400).send({ error: 'Conversation traces are not available here.' });
      let onboardingCompletedNow = false;
      let teamBotsNotifiedNow = false;
      if (input.onboardingCompleted) {
        if (
          options.onboardingMissing &&
          !(await options.accounts.read(owner)).onboardingCompleted
        ) {
          try {
            const step = await options.onboardingMissing();
            if (step)
              return reply.code(409).send({
                error:
                  step === 'brain'
                    ? 'Connect an AI provider before finishing setup.'
                    : 'Connect Gmail before finishing setup.',
                step,
              });
          } catch (error) {
            return setupFailed(reply, error, 'Could not verify setup.');
          }
        }
        if (
          !(await start(reply, async () => {
            const account = await updateAccount(input);
            onboardingCompletedNow = account.onboardingCompletedNow === true;
            teamBotsNotifiedNow = account.teamBotsNotifiedNow === true;
          }))
        )
          return;
      } else {
        const account = await updateAccount(input);
        teamBotsNotifiedNow = account.teamBotsNotifiedNow === true;
      }
      if (onboardingCompletedNow) {
        const model = options.model?.();
        const selected = model?.configured ? analyticsModel(model.provider, model.name) : undefined;
        const completed = snapshotAnalytics(options.analytics?.forOwner(owner));
        if (selected?.model)
          completed?.({
            event: 'model_setup_completed',
            properties: {
              provider: selected.provider,
              model: selected.model,
              check_failed: Boolean(model?.issue),
            },
          });
        completed?.({
          event: 'onboarding_completed',
          ...(selected ? { properties: { provider: selected.provider } } : {}),
        });
      }
      if (teamBotsNotifiedNow) {
        const notifyConsent = options.analytics?.consent(owner);
        if (notifyConsent?.enabled) {
          const [days, usage] = await Promise.all([
            options.accounts.activeDays(owner, notifyActiveDaysCap).catch(() => undefined),
            options.usageContext?.().catch(() => undefined),
          ]);
          capture?.({
            event: 'team_bots_notify_requested',
            properties: {
              ...(usage
                ? {
                    connected_app_count: usage.connectedApps,
                    schedule_count: usage.schedules,
                    completed_task_count: usage.completedTasks,
                    connected_channel_count: usage.connectedChannels,
                  }
                : {}),
              ...(days !== undefined ? { active_days_bucket: activeDaysBucket(days) } : {}),
            },
          });
          void options.analytics?.setTeamBotsNotifyRequested(
            owner,
            new Date().toISOString(),
            notifyConsent,
          );
        }
      }
      if (input.theme !== undefined)
        capture?.({
          event: 'settings_updated',
          properties: { section: 'account', operation: 'update' },
        });
      reply.header('cache-control', 'no-store');
      return response();
    });
    app.post('/api/account/survey-seen', async (request, reply) => {
      if (!guard(request, reply)) return;
      const { survey } = z
        .object({ survey: z.string().regex(/^[0-9a-f-]{36}(_\d{1,9})?$/i) })
        .strict()
        .parse(request.body);
      await options.accounts.markSurveySeen(owner, survey);
      reply.header('cache-control', 'no-store');
      return { ok: true };
    });
    app.post('/api/account/welcome', async (request, reply) => {
      if (!guard(request, reply)) return;
      z.object({})
        .strict()
        .parse(request.body ?? {});
      if (!(await options.accounts.read(owner)).onboardingCompleted)
        return reply.code(409).send({ error: 'Finish setup first.' });
      if (!(await start(reply))) return;
      reply.header('cache-control', 'no-store');
      return { ok: true };
    });
  }
  return { register };
}
