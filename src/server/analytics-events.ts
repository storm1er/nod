import { z } from 'zod';
import { scheduleDefaultKeys } from '../shared/morning-brief.ts';
import { modelProviders } from '../shared/models.ts';
import { botOpenSources } from '../shared/bots.ts';
import { toolFailureReasons } from '../ports/agent.ts';

export const analyticsVersion = z
  .string()
  .max(80)
  .regex(/^(?:[a-f0-9]{7,64}|\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.-]+)?)$/);

const serviceFailureReason = z.enum([
  'authentication',
  'permission',
  'rate_limited',
  'timeout',
  'unavailable',
  'invalid_request',
  'cancelled',
  'unknown',
]);
const connectionProperties = z.object({
  app: z.string().regex(/^[a-z][a-z0-9_-]{0,79}$/),
  connection_method: z.enum(['managed_app', 'browser', 'http', 'mcp', 'cli', 'local']),
});
const duration = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const taskType = z.enum([
  'research',
  'communication',
  'content_creation',
  'data_analysis',
  'file_management',
  'scheduling',
  'monitoring',
  'app_setup',
  'translation',
  'software_development',
  'transaction',
  'advice',
  'other',
  'unknown',
]);
export const analyticsTool = z.enum([
  'apps',
  'ask_user',
  'browser',
  'browser_run',
  'chrome',
  'computer',
  'create_audio',
  'delegate',
  'files',
  'flights',
  'manage_apps',
  'memory',
  'nod',
  'pay',
  'react_to_message',
  'send_message',
  'share_file',
  'sign_in',
  'skills',
  'task',
  'workspace',
  'web',
  'other',
]);
export const analyticsModelProvider = z.enum([...modelProviders, 'typesafe', 'other']);
export const analyticsMemoryOperation = z.enum([
  'reflect',
  'remember',
  'recall',
  'style',
  'skill',
  'brief',
]);
export const skillRefusals = [
  'invalid_link',
  'link_not_sent',
  'fetch_unavailable',
  'fetch_failed',
  'empty',
  'missing_name',
  'missing_description',
  'no_steps',
  'too_long',
  'unsupported_text',
  'secret',
  'hidden_order',
  'name_taken',
  'already_added',
  'limit_reached',
  'changed_during_review',
  'draft_expired',
  'not_found',
  'up_to_date',
  'source_gone',
  'no_source',
  'renamed',
  'owner_edited',
  'memory_off',
  'nothing_reusable',
  'prepare_failed',
] as const;
export type SkillRefusal = (typeof skillRefusals)[number];
const skillType = z.enum(['learned', 'added']);
const skillSource = z.enum(['paste', 'file', 'link', 'chat', 'nod']);
const skillChat = z.enum(['nod', 'bot']);
const botActor = z.enum(['user', 'agent']);
const botSetup = {
  job: z.boolean(),
  instructions: z.enum(['none', 'short', 'long']),
};
const analyticsModel = z.string().regex(/^[a-z0-9][a-z0-9._:/-]{0,119}$/);
export const modelSignInReasons = [
  'callback_server_failed',
  'claude_cli_missing',
  'claude_cli_outdated',
  'claude_logged_out',
  'claude_login_incomplete',
  'claude_metered_login',
  'timeout',
] as const;
const modelCost = z.number().nonnegative().max(1_000_000);
const seconds = z
  .number()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER / 1000);
const modelRequestKind = z.enum([
  'chat',
  'task',
  'observer',
  'helper',
  'compaction',
  'cache_warm',
  'auxiliary',
  'memory',
  'review',
  'tasks',
  'task_classification',
  'unclassified',
]);
const modelRequest = z.object({
  purpose: z.enum(['agent', 'memory', 'review', 'tasks', 'task_classification']),
  memory_operation: analyticsMemoryOperation.optional(),
  request_kind: modelRequestKind.optional(),
  attempt: z.number().int().min(1).max(4).optional(),
  outcome: z.enum(['succeeded', 'failed', 'cancelled']),
  pricing: z.enum(['api', 'plan_estimate', 'unavailable']),
});
const memoryRequest = [
  ({ purpose, memory_operation }: { purpose: string; memory_operation?: string }) =>
    memory_operation === undefined || purpose === 'memory',
  { message: 'Memory operations require a memory request.', path: ['memory_operation'] },
] satisfies [unknown, unknown];
const modelConnectionProperties = z.object({
  provider: z.enum(modelProviders),
  method: z.enum(['api_key', 'subscription', 'oauth']),
});
const turnProperties = z.object({
  source: z.enum(['user', 'schedule', 'event', 'resume', 'task']),
  channel: z.enum(['web', 'telegram', 'whatsapp', 'signal', 'other']),
  background: z.boolean(),
  work_type: z.enum(['immediate', 'scheduled', 'background']),
  owner_requested: z.boolean(),
  chat: skillChat.optional(),
  provider: analyticsModelProvider.optional(),
  model: analyticsModel.optional(),
  task_taxonomy_version: z.literal(1).optional(),
});
const turnOutcome = z.enum([
  'succeeded',
  'waiting_credentials',
  'waiting_user',
  'failed',
  'cancelled',
  'interrupted',
  'retried',
  'skipped',
]);
const turnResult = z.enum([
  'reply',
  'task_started',
  'needs_owner',
  'no_reply',
  'failed',
  'cancelled',
  'interrupted',
  'retried',
  'skipped',
]);
const turnWaitingReason = z.enum(['question', 'approval', 'credentials']);
const turnFailureReason = z.enum([
  'spending_limit',
  'preparation_limit',
  'model',
  'offline',
  'connection_service',
  'unknown',
]);
export const analyticsEvent = z.discriminatedUnion('event', [
  z
    .object({
      event: z.literal('task_classified'),
      properties: z
        .object({
          task_type: taskType,
          classification_status: z.enum(['classified', 'unavailable', 'failed', 'not_applicable']),
          task_taxonomy_version: z.literal(1),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      event: z.literal('onboarding_completed'),
      properties: z.object({ provider: analyticsModelProvider }).strict().optional(),
    })
    .strict(),
  z
    .object({
      event: z.literal('model_setup_completed'),
      properties: z
        .object({
          provider: analyticsModelProvider,
          model: analyticsModel,
          check_failed: z.boolean().optional(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      event: z.literal('model_check_failed'),
      properties: z
        .object({
          provider: analyticsModelProvider,
          alternative_offered: z.boolean(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      event: z.literal('owner_message_accepted'),
      properties: z
        .object({ channel: z.enum(['web', 'telegram', 'whatsapp', 'signal', 'other']) })
        .strict(),
    })
    .strict(),
  z
    .object({
      event: z.literal('channel_connection_observed'),
      properties: z
        .object({
          channel: z.enum(['telegram', 'whatsapp']),
          state: z.enum(['disabled', 'setup_pending', 'connected', 'configured_unverified']),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      event: z.literal('output_created'),
      properties: z.union([
        z
          .object({
            presentation_kind: z.enum([
              'image',
              'map',
              'flights',
              'seats',
              'booking',
              'chart',
              'apps',
              'diagram',
              'items',
              'schedule',
              'facts',
              'compare',
              'draft',
              'pass',
            ]),
            count: z.literal(1),
          })
          .strict(),
        z
          .object({
            artifact_kind: z.enum([
              'image',
              'sticker',
              'audio',
              'video',
              'pdf',
              'markdown',
              'html',
              'csv',
              'spreadsheet',
              'document',
              'presentation',
              'archive',
              'n8n-workflow',
              'text',
              'file',
            ]),
            count: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
          })
          .strict(),
      ]),
    })
    .strict(),
  z.object({ event: z.literal('conversation_reset') }).strict(),
  z.object({ event: z.literal('chat_stopped') }).strict(),
  z.object({ event: z.literal('task_stopped') }).strict(),
  z
    .object({
      event: z.literal('bot_created'),
      properties: z
        .object({ source: z.enum([...botOpenSources, 'chat']).optional(), ...botSetup })
        .strict(),
    })
    .strict(),
  z
    .object({
      event: z.literal('bot_deleted'),
      properties: z
        .object({
          actor: botActor,
          age: z.enum(['under_hour', 'under_day', 'under_week', 'week_or_more']),
          turns: z.enum(['none', 'one_to_two', 'three_to_nine', 'ten_or_more']),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      event: z.literal('task_finished'),
      properties: z
        .object({ status: z.enum(['done', 'cancelled']), actor: z.enum(['owner', 'agent']) })
        .strict(),
    })
    .strict(),
  z
    .object({
      event: z.literal('prepared_work_saved'),
      properties: z.object({ outcome: z.enum(['prepared', 'notified']) }).strict(),
    })
    .strict(),
  z
    .object({
      event: z.literal('prepared_work_updated'),
      properties: z
        .object({ action: z.enum(['useful', 'not_useful', 'handled', 'dismiss', 'snooze']) })
        .strict(),
    })
    .strict(),
  z
    .object({
      event: z.literal('feedback_sent'),
      properties: z
        .object({
          category: z.enum(['bug', 'feature', 'other']).optional(),
          has_attachments: z.boolean(),
          has_report: z.boolean(),
        })
        .strict(),
    })
    .strict(),
  z.object({ event: z.literal('turn_started'), properties: turnProperties.strict() }).strict(),
  z
    .object({
      event: z.literal('turn_completed'),
      properties: turnProperties
        .extend({
          outcome: turnOutcome,
          duration_ms: duration,
          queue_duration_ms: duration.optional(),
          schedule_default: z.enum(scheduleDefaultKeys).optional(),
          result: turnResult.optional(),
          waiting_reason: turnWaitingReason.optional(),
          failure_reason: turnFailureReason.optional(),
          failure_class: z
            .enum([
              ...serviceFailureReason.exclude(['cancelled']).options,
              'tools_unsupported',
              'quota_exhausted',
              'context_too_large',
              'output_limit',
              'invalid_tool_calls',
            ])
            .optional(),
          provider_status: z.number().int().min(100).max(599).optional(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      event: z.literal('$ai_trace'),
      properties: z
        .object({
          $ai_span_name: turnProperties.shape.source,
          $ai_latency: seconds,
          $ai_is_error: z.boolean(),
          outcome: turnOutcome,
          result: turnResult.optional(),
          waiting_reason: turnWaitingReason.optional(),
          failure_reason: turnFailureReason.optional(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      event: z.literal('settings_updated'),
      properties: z
        .object({
          section: z.enum(['account', 'preferences', 'channels', 'models', 'trust', 'memory']),
          operation: z.enum(['update', 'connect_started', 'disconnect']),
          channel: z.enum(['telegram', 'whatsapp', 'signal']).optional(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      event: z.literal('setting_changed'),
      properties: z
        .object({
          setting: z.enum([
            'theme',
            'conversation_traces',
            'usage_data',
            'speech_voice',
            'speech_reply',
            'notification_rule',
            'rules',
            'time_zone',
            'locale',
            'hour_cycle',
            'quiet_hours',
            'quiet_start',
            'quiet_end',
            'proactivity_paused',
            'local_files_access',
            'memory_enabled',
            'memory_sensitive',
            'monthly_spending_limit',
            'task_spending_limit',
            'preparation_spending_limit',
            'model_selection',
            'model_effort',
            'model_route_schedule',
            'schedule_model',
            'task_model',
          ]),
          actor: z.enum(['owner', 'agent', 'system']),
          state: z
            .enum([
              'on',
              'off',
              'configured',
              'default',
              'cleared',
              'system',
              'light',
              'dark',
              'auto',
              'voice',
              'always',
              'never',
              'h12',
              'h23',
              'minimal',
              'low',
              'medium',
              'high',
              'xhigh',
              'max',
            ])
            .optional(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      event: z.literal('schedule_changed'),
      properties: z
        .object({
          operation: z.enum(['create', 'update', 'delete']),
          schedule_kind: z.enum(['once', 'recurring']).optional(),
          cadence: z.enum(['once', 'hourly', 'daily', 'weekly', 'monthly', 'custom']).optional(),
          actor: z.enum(['user', 'agent', 'system']).optional(),
          default_key: z.enum(scheduleDefaultKeys).optional(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      event: z.literal('connection_changed'),
      properties: connectionProperties
        .extend({
          status: z.enum(['started', 'connected', 'failed', 'disconnected']),
          failure_reason: z
            .union([
              serviceFailureReason,
              z.enum(['invalid_configuration', 'authorization_failed', 'verification_failed']),
            ])
            .optional(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      event: z.literal('source_read'),
      properties: z
        .object({
          source_type: z.enum(['connected_app', 'tasks', 'other']),
          operation: z.enum(['discovery', 'records']),
          outcome: z.enum(['succeeded', 'failed', 'cancelled']),
          duration_ms: duration,
          record_count: z.number().int().nonnegative().max(20).optional(),
          unavailable_count: z.number().int().nonnegative().max(20).optional(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      event: z.literal('service_used'),
      properties: connectionProperties
        .extend({
          operation_phase: z.literal('preparation').optional(),
          outcome: z.enum(['succeeded', 'failed', 'cancelled']),
          duration_ms: duration,
          failure_reason: serviceFailureReason.optional(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      event: z.literal('connection_observed'),
      properties: connectionProperties.strict(),
    })
    .strict(),
  z
    .object({
      event: z.literal('connection_inventory_observed'),
      properties: z
        .object({
          connected_app_types: z.array(connectionProperties.shape.app).max(1000),
          connected_app_type_count: z.number().int().nonnegative().max(1000),
        })
        .strict()
        .refine(
          ({ connected_app_types, connected_app_type_count }) =>
            connected_app_type_count === connected_app_types.length &&
            new Set(connected_app_types).size === connected_app_types.length,
        ),
    })
    .strict(),
  z
    .object({
      event: z.literal('onboarding_offer_sent'),
      properties: z
        .object({
          kind: z.enum(['immediate', 'ongoing']),
          trigger: z.enum(['quiet', 'connected']),
          source: z.enum(['conversation', 'ideas']),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      event: z.literal('onboarding_offer_answered'),
      properties: z.object({ started: z.boolean() }).strict(),
    })
    .strict(),
  z
    .object({
      event: z.literal('runtime_active'),
      properties: z.object({ started_today: z.boolean() }).strict(),
    })
    .strict(),
  z
    .object({
      event: z.literal('runtime_stopped'),
      properties: z.object({ uptime: z.enum(['under_1h', 'under_1d', 'over_1d']) }).strict(),
    })
    .strict(),
  z
    .object({
      event: z.literal('vault_imported'),
      properties: z
        .object({
          count: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      event: z.literal('vault_changed'),
      properties: z
        .object({
          item_type: z.enum(['login', 'card']),
          operation: z.enum(['create', 'update', 'delete']),
          source: z.enum(['user', 'agent']).optional(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      event: z.literal('memory_changed'),
      properties: z
        .object({
          kind: z.enum(['note', 'skill']),
          operation: z.enum(['create', 'save', 'forget', 'archive', 'clear']),
          actor: z.enum(['owner', 'agent', 'background']),
          skill_type: skillType.optional(),
          skill_source: skillSource.optional(),
          skill_change: z.enum(['new', 'update']).optional(),
          chat: skillChat.optional(),
        })
        .strict()
        .refine(
          ({ kind, skill_type, skill_source, skill_change, chat }) =>
            (kind === 'skill' || skill_type === undefined) &&
            (skill_type === 'added' || skill_source === undefined) &&
            (skill_type === 'learned' || (skill_change === undefined && chat === undefined)),
          {
            message:
              'Only a skill has a type, only an added skill has a source, and only a learned skill has a change and a chat.',
          },
        ),
    })
    .strict(),
  z
    .object({
      event: z.literal('skill_read'),
      properties: z.object({ skill_type: skillType, chat: skillChat }).strict(),
    })
    .strict(),
  z
    .object({
      event: z.literal('skill_refused'),
      properties: z
        .object({
          skill_type: skillType,
          actor: z.enum(['owner', 'agent', 'background']),
          reason: z.enum(skillRefusals),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      event: z.literal('skill_update_checked'),
      properties: z
        .object({
          actor: z.enum(['owner', 'agent']),
          outcome: z.enum([
            'changed',
            'up_to_date',
            'source_gone',
            'no_source',
            'renamed',
            'not_found',
            'fetch_failed',
            'refused',
            'failed',
          ]),
          skill_source: skillSource.optional(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      event: z.literal('tool_used'),
      properties: z
        .object({
          tool: analyticsTool,
          outcome: z.enum(['succeeded', 'failed', 'cancelled']),
          failure_reason: z.enum(toolFailureReasons).optional(),
          duration_ms: duration,
          subagent: z.boolean(),
        })
        .strict()
        .refine(
          ({ outcome, failure_reason }) => failure_reason === undefined || outcome === 'failed',
          {
            message: 'Only a failed tool call has a failure reason.',
            path: ['failure_reason'],
          },
        ),
    })
    .strict(),
  z
    .object({
      event: z.literal('$ai_span'),
      properties: z
        .object({
          $ai_span_name: analyticsTool,
          $ai_latency: seconds,
          $ai_is_error: z.boolean(),
          outcome: z.enum(['succeeded', 'failed', 'cancelled']),
          subagent: z.boolean(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      event: z.literal('confirmation_changed'),
      properties: z
        .object({
          status: z.enum(['asked', 'approved', 'declined', 'executed', 'expired', 'uncertain']),
          action_kind: z.enum(['app', 'browser', 'sign_in', 'settings', 'memory']),
          source: z.enum(['user', 'schedule', 'event', 'resume', 'task']),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      event: z.literal('model_used'),
      properties: modelRequest
        .extend({
          provider: analyticsModelProvider,
          model: analyticsModel.optional(),
          input_tokens: duration,
          output_tokens: duration,
          cached_input_tokens: duration.optional(),
          cost_usd: modelCost.optional(),
          duration_ms: duration.optional(),
        })
        .strict()
        .refine(...memoryRequest),
    })
    .strict(),
  z
    .object({
      event: z.literal('$ai_generation'),
      properties: modelRequest
        .extend({
          request_kind: modelRequestKind,
          $ai_provider: analyticsModelProvider,
          $ai_model: analyticsModel.optional(),
          $ai_span_name: modelRequestKind,
          $ai_input_tokens: duration,
          $ai_output_tokens: duration,
          $ai_cache_read_input_tokens: duration.optional(),
          $ai_cache_creation_input_tokens: duration.optional(),
          $ai_cache_reporting_exclusive: z.literal(true),
          $ai_latency: seconds.optional(),
          $ai_is_error: z.boolean(),
          $ai_total_cost_usd: modelCost,
          $ai_cost_passthrough: z.literal(true),
        })
        .strict()
        .refine(...memoryRequest),
    })
    .strict(),
  z
    .object({
      event: z.literal('model_connection_changed'),
      properties: modelConnectionProperties
        .extend({
          status: z.enum(['connected', 'disconnected', 'failed']),
          reason: z.enum([...modelSignInReasons, 'other']).optional(),
          phase: z.enum(['start', 'waiting', 'completing']).optional(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      event: z.literal('model_connection_observed'),
      properties: modelConnectionProperties
        .extend({
          selected: z.boolean(),
          model: analyticsModel.optional(),
          effort: z.enum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']).optional(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      event: z.literal('link_opened'),
      properties: z
        .object({
          source: z.enum(['text', 'tooltip']),
          position: z.number().int().min(1).max(20).optional(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      event: z.literal('secure_entry_changed'),
      properties: z
        .object({
          kind: z.enum(['sign_in', 'payment', 'code']),
          status: z.enum([
            'requested',
            'superseded',
            'approved',
            'submitted',
            'failed',
            'uncertain',
          ]),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      event: z.literal('team_bots_notify_requested'),
      properties: z
        .object({
          connected_app_count: z.number().int().nonnegative().max(10_000).optional(),
          schedule_count: z.number().int().nonnegative().max(10_000).optional(),
          completed_task_count: z.number().int().nonnegative().max(100_000).optional(),
          connected_channel_count: z.number().int().nonnegative().max(100).optional(),
          active_days_bucket: z.enum(['0', '1-2', '3-6', '7-13', '14+']).optional(),
        })
        .strict(),
    })
    .strict(),
]);

export type AnalyticsEvent = z.infer<typeof analyticsEvent>;
