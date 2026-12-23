import { createHmac, randomBytes } from 'node:crypto';
import {
  InMemoryCredentialStore,
  getSupportedThinkingLevels,
  hasApi,
  isRetryableAssistantError,
  type Api,
  type AssistantMessage,
  type Context,
  type Model,
} from '@earendil-works/pi-ai';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { retryAssistantCall } from '@earendil-works/pi-ai/utils/retry';
import { createPiModelRuntime } from './models.ts';
import { cacheInput } from './prompt-cache.ts';
import { failedBeforeAnswer } from './fallback.ts';
import type { ModelAccess } from '../../ports/models.ts';
import {
  lighterEffort,
  lightestEffort,
  modelPricingSignature,
  type ModelSelection,
} from '../../shared/models.ts';
import type { MemoryCurator } from '../../ports/memory-curator.ts';
import { modelFailureReason } from '../../shared/model-quota.ts';
import { agentModels, memoryModels } from '../../shared/model-defaults.ts';
import { piUsageMetrics } from './usage.ts';
import { capturePiModelCall, piModelTrace } from './traces.ts';
import type { ProviderUsageEvent } from '../../ports/provider-usage.ts';
import type { ModelTraces } from '../../ports/traces.ts';

const untraced = new Set([
  'access',
  'attention',
  'reflect',
  'remember',
  'recall',
  'review',
  'style',
  'skill',
  'ideas',
  'classify',
  'check',
]);

const longCache = 55 * 60_000;
const recentInstructions = new Map<string, number>();
const curatorCacheSecret = randomBytes(32);

function keepInstructions(key: string) {
  const now = Date.now();
  const last = recentInstructions.get(key);
  recentInstructions.set(key, now);
  if (recentInstructions.size > 200)
    for (const [entry, at] of recentInstructions)
      if (now - at >= longCache) recentInstructions.delete(entry);
  return last !== undefined && now - last < longCache;
}

const sharedCache = 270_000;
const sharedReplies = new Map<string, { at?: number; started?: Promise<void> }>();

function appReadInput(input: object) {
  if (!('action' in input)) return;
  const { action, ...rules } = input;
  if (!action || typeof action !== 'object' || !('arguments' in action)) return;
  const { arguments: args, ...operation } = action;
  const full = JSON.stringify({ ...rules, action: { ...operation, arguments: args } });
  const tail = JSON.stringify({ arguments: args }).slice(1) + '}';
  const end = full.length - tail.length;
  if (end >= 2048 && full.endsWith(tail)) return [full.slice(0, end), tail] as const;
}

function sharedInput(input: object, varies: string | undefined) {
  if (!varies) return undefined;
  if (varies === 'action.arguments') return appReadInput(input);
  const entries = Object.entries(input).flatMap(([key, value]) => {
    const text = JSON.stringify(value);
    return text === undefined ? [] : [{ key, text: `${JSON.stringify(key)}:${text}` }];
  });
  const at = entries.findIndex(({ key }) => key === varies);
  if (at < 1) return undefined;
  const join = (part: typeof entries) => part.map(({ text }) => text).join(',');
  const parts = [`{${join(entries.slice(0, at))},`, `${join(entries.slice(at))}}`] as const;
  return parts.join('') === JSON.stringify(input) ? parts : undefined;
}

async function afterSharedReply(key: string, signal: AbortSignal | undefined) {
  for (;;) {
    const entry = sharedReplies.get(key);
    if (!entry?.started) {
      const now = Date.now();
      if (entry?.at !== undefined && now - entry.at < sharedCache) {
        entry.at = now;
        return undefined;
      }
      if (sharedReplies.size > 200)
        for (const [other, { at, started }] of sharedReplies)
          if (!started && (at === undefined || now - at >= sharedCache))
            sharedReplies.delete(other);
      let begin = () => {};
      const started = new Promise<void>((resolve) => (begin = resolve));
      const lead: { at?: number; started?: Promise<void> } = { started };
      sharedReplies.set(key, lead);
      return (replied: boolean) => {
        if (!lead.started) return;
        lead.started = undefined;
        if (replied) lead.at = Date.now();
        else if (sharedReplies.get(key) === lead) sharedReplies.delete(key);
        begin();
      };
    }
    const waited = AbortSignal.any([AbortSignal.timeout(10_000), ...(signal ? [signal] : [])]);
    await Promise.race([
      entry.started,
      new Promise<void>((resolve) => {
        if (waited.aborted) resolve();
        else waited.addEventListener('abort', () => resolve(), { once: true });
      }),
    ]);
    signal?.throwIfAborted();
    if (waited.aborted) return undefined;
  }
}

function reviewInput(input: object, shared: readonly [string, string]) {
  const messages = 'userMessages' in input && input.userMessages;
  if (!Array.isArray(messages) || !messages.length || messages.length > 64) return shared;
  const history = JSON.stringify(messages);
  if (history.length < 4096) return shared;
  const [prefix, tail] = shared;
  const at = prefix.indexOf(history);
  if (at < 0) return shared;
  const parts = messages.map(
    (message, index) => (index ? ',' : prefix.slice(0, at + 1)) + JSON.stringify(message),
  );
  parts.push(prefix.slice(at + history.length - 1));
  return parts.join('') === prefix ? [...parts, tail] : shared;
}

function cachedInput(payload: unknown, parts: number) {
  const request = payload as {
    messages?: Array<{ content?: unknown }>;
  } | null;
  if (!Array.isArray(request?.messages)) return undefined;
  const lastShared = parts - 2;
  return {
    ...request,
    messages: request.messages.map((message, at) =>
      Array.isArray(message.content)
        ? {
            ...message,
            content: message.content.map((block: Record<string, unknown>, index: number) => {
              const { cache_control: _, ...rest } = block;
              return at === 0 && (index === lastShared || index === lastShared - 1)
                ? { ...rest, cache_control: { type: 'ephemeral' } }
                : rest;
            }),
          }
        : message,
    ),
  };
}

function json(text: string) {
  const parse = (body: string) => {
    const start = body.indexOf('{');
    try {
      return start < 0 ? null : JSON.parse(body.slice(start, body.lastIndexOf('}') + 1));
    } catch {
      return null;
    }
  };
  return parse(text) ?? parse(/```(?:json)?\s*([\s\S]*)```/.exec(text)?.[1] ?? '');
}

export function createPiMemoryCurator(options: {
  provider: string;
  resolve?: (model?: ModelSelection) => Promise<ModelAccess | ModelAccess[] | undefined>;
  retry?: boolean;
  configured?: () => boolean;
  model?: string;
  lightest?: boolean;
  apiKey?: string;
  runtime?: ModelRuntime;
  traces?: ModelTraces;
  estimateRequestUsd?: (model: Model<Api>, body: RequestInit['body']) => number | null;
  estimateAnthropicRequestUsd?: (model: Model<Api>, body: RequestInit['body']) => number | null;
}): MemoryCurator {
  let loaded: ReturnType<typeof load> | undefined;
  async function load(automatic: boolean, resolved: ModelAccess | ModelAccess[] | undefined) {
    const access = [resolved ?? []].flat()[0];
    if (options.resolve && !access) throw new Error('The selected model is unavailable.');
    if (access)
      await access.prepareRequest?.(
        access.textModel?.definition.choice.id ?? access.definition.choice.id,
        automatic,
      );
    if (access)
      return {
        ...(await createPiModelRuntime(access, { automatic })),
        effort: access.effort,
        hasTextCompanion: Boolean(access.textModel),
        subscription: access.method === 'subscription',
      };
    const runtime =
      options.runtime ??
      (await ModelRuntime.create({
        credentials: new InMemoryCredentialStore(),
        modelsPath: null,
        refreshOnCreate: false,
        allowModelNetwork: false,
      }));
    await runtime.setRuntimeApiKey(options.provider, options.apiKey!);
    const model = (
      options.model
        ? [options.model]
        : [
            memoryModels[options.provider as keyof typeof memoryModels],
            agentModels[options.provider as keyof typeof agentModels],
          ]
    ).flatMap((id) => (id ? (runtime.getModel(options.provider, id) ?? []) : []))[0];
    if (!model) throw new Error('The memory model is not present in the installed Pi catalog.');
    return {
      runtime,
      model,
      effort: options.lightest ? lightestEffort(getSupportedThinkingLevels(model)) : undefined,
      hasTextCompanion: false,
      subscription: false,
      requestFacts: undefined,
    };
  }
  return {
    get id() {
      return options.provider;
    },
    get configured() {
      return options.configured?.() ?? Boolean(options.apiKey);
    },
    async curate(
      {
        task,
        instructions,
        input,
        varies,
        responseSchema,
        images,
        automatic = true,
        model: choice,
      },
      signal,
      report,
    ) {
      signal?.throwIfAborted();
      const candidates = await options.resolve?.(choice);
      if (Array.isArray(candidates) && candidates.length > 1)
        for (const [index, access] of candidates.entries()) {
          const last = index === candidates.length - 1;
          try {
            return await createPiMemoryCurator({
              ...options,
              resolve: async () => access,
              retry: last,
            }).curate(
              { task, instructions, input, varies, responseSchema, images, automatic },
              signal,
              report,
            );
          } catch (error) {
            if (last || signal?.aborted || (error as { movesOn?: boolean }).movesOn === false)
              throw error;
          }
        }
      const traceTurnId = crypto.randomUUID();
      const bounded = task === 'classify' || task === 'attention' || task === 'activity';
      const turnBound =
        signal !== undefined && ['review', 'access', 'skill', 'remember'].includes(task);
      if (options.resolve) loaded = undefined;
      loaded ??= load(automatic, candidates).catch((error) => {
        loaded = undefined;
        throw error;
      });
      const { runtime, model, effort, hasTextCompanion, subscription, requestFacts } = await loaded;
      const sessionId = ['opencode', 'opencode-go'].includes(model.provider)
        ? crypto.randomUUID()
        : !subscription && model.api === 'openai-responses'
          ? createHmac('sha256', curatorCacheSecret)
              .update(`${task}:${instructions}`)
              .digest('base64url')
          : undefined;
      const explicitCache =
        !subscription &&
        hasApi(model, 'openai-responses') &&
        Boolean(model.compat?.supportsExplicitPromptCacheMode);
      const stable = task !== 'vision' ? sharedInput(input, varies) : undefined;
      const shared = model.api === 'anthropic-messages' || explicitCache ? stable : undefined;
      const parts =
        shared && task === 'review' && !subscription && model.api === 'anthropic-messages'
          ? reviewInput(input, shared)
          : shared;
      const sharedKey =
        task === 'review' &&
        varies === 'action' &&
        shared &&
        shared[0].length >= instructions.length
          ? createHmac('sha256', curatorCacheSecret)
              .update(`${model.provider}\n${model.id}\n${instructions}\n${shared[0]}`)
              .digest('base64')
          : undefined;
      let attempt = 0;
      const complete = async (overrideEffort?: typeof effort) => {
        attempt++;
        const supportedEfforts = getSupportedThinkingLevels(model);
        const activeEffort =
          overrideEffort ??
          (task === 'check' || task === 'classify' || task === 'attention' || task === 'activity'
            ? lightestEffort(supportedEfforts)
            : task === 'plan' || task === 'recall'
              ? lighterEffort(supportedEfforts, effort ?? 'medium')
              : effort);
        const replyStarted = sharedKey ? await afterSharedReply(sharedKey, signal) : undefined;
        const context: Context = {
          systemPrompt: instructions,
          messages: [
            {
              role: 'user',
              content:
                task === 'vision'
                  ? [{ type: 'text', text: JSON.stringify(input) }, ...(images ?? [])]
                  : parts
                    ? parts.map((text) => ({ type: 'text' as const, text }))
                    : (stable?.join('') ?? JSON.stringify(input)),
              timestamp: Date.now(),
            },
          ],
        };
        const startedAt = new Date().toISOString();
        const started = performance.now();
        let reply: AssistantMessage | undefined;
        const estimate = options.estimateRequestUsd ?? options.estimateAnthropicRequestUsd;
        const dispatched: RequestInit['body'][] | undefined =
          estimate &&
          requestFacts &&
          !subscription &&
          task !== 'vision' &&
          ['anthropic-messages', 'openai-responses', 'openai-completions'].includes(model.api)
            ? []
            : undefined;
        try {
          reply = await runtime.completeSimple(model, context, {
            ...(dispatched || replyStarted
              ? {
                  fetch: async (url: string | URL | Request, init?: RequestInit) => {
                    if (!init?.signal?.aborted) dispatched?.push(init?.body);
                    const response = await fetch(url, init);
                    replyStarted?.(response.ok);
                    return response;
                  },
                }
              : {}),
            ...(model.api === 'anthropic-messages' &&
            keepInstructions(`${model.provider}:${model.id}:${instructions}`)
              ? { cacheRetention: 'long' as const }
              : {}),
            onPayload: (payload: unknown, target: Model<Api>) => {
              if (target.api === 'anthropic-messages')
                return cachedInput(payload, parts?.length ?? 0);
              const cached =
                explicitCache &&
                hasApi(target, 'openai-responses') &&
                target.compat?.supportsExplicitPromptCacheMode
                  ? cacheInput(payload, shared, task === 'review' ? instructions : undefined)
                  : undefined;
              if (target.provider !== 'openai' || target.api !== 'openai-responses') return cached;
              const strict = responseSchema && /^gpt-(?:5|6)(?:[.-]|$)/.test(target.id);
              if (!strict) return cached;
              const body = (cached ?? payload) as { text?: Record<string, unknown> };
              return {
                ...body,
                text: {
                  ...body.text,
                  format: {
                    type: 'json_schema',
                    name: 'response',
                    strict: true,
                    schema: responseSchema,
                  },
                },
              };
            },
            signal: turnBound
              ? signal
              : AbortSignal.any([
                  AbortSignal.timeout(bounded ? 10_000 : 45_000),
                  ...(signal ? [signal] : []),
                ]),
            maxTokens: bounded ? 512 : task === 'ideas' ? 2048 : 8192,
            ...(sessionId ? { sessionId } : {}),
            ...(bounded ? { maxRetries: 0, timeoutMs: 10_000 } : {}),
            reasoning: activeEffort === 'off' ? undefined : activeEffort,
          });
        } finally {
          replyStarted?.(
            reply !== undefined && reply.stopReason !== 'error' && reply.stopReason !== 'aborted',
          );
          const metrics = piUsageMetrics(reply?.usage);
          const target = reply && (runtime.getModel(reply.provider, reply.model) ?? model);
          const status: ProviderUsageEvent['status'] =
            reply?.stopReason === 'aborted' || (!reply && signal?.aborted)
              ? 'cancelled'
              : !reply || reply.stopReason === 'error'
                ? 'failed'
                : 'succeeded';
          let budgetEstimateUsd: number | null | undefined;
          if (status === 'cancelled' && dispatched && estimate) {
            budgetEstimateUsd = 0;
            for (const body of dispatched) {
              const cost = estimate(model, body);
              if (cost === null) {
                budgetEstimateUsd = null;
                break;
              }
              budgetEstimateUsd += cost;
            }
          }
          const usage = {
            id: crypto.randomUUID(),
            attempt,
            provider: reply?.provider ?? model.provider,
            model: reply?.model ?? model.id,
            durationMs: performance.now() - started,
            ...metrics,
            pricingSignature: modelPricingSignature(target?.cost, target?.api),
            status,
            costUsd: subscription ? null : (metrics.costUsd ?? null),
            ...(subscription ? { estimateUsd: metrics.costUsd ?? null } : {}),
            pricing: subscription ? ('unavailable' as const) : (metrics.pricing ?? 'unavailable'),
            ...(budgetEstimateUsd === undefined ? {} : { budgetEstimateUsd }),
          };
          report?.(usage);
        }
        const target = runtime.getModel(reply.provider, reply.model) ?? model;
        const call = {
          model: target,
          context,
          message: reply,
          startedAt,
          request: requestFacts?.(reply),
        };
        if (!untraced.has(task) && options.traces?.active())
          options.traces.record(
            piModelTrace(call, {
              source: 'curator',
              task,
              session_id: traceTurnId,
              turn_id: traceTurnId,
            }),
          );
        capturePiModelCall(options.traces, call, { source: 'curator', task });
        return reply;
      };
      const retryOptions = {
        enabled: options.retry !== false && task !== 'vision' && task !== 'ideas' && !bounded,
        maxRetries: 2,
        baseDelayMs: 250,
      };
      let reply = await retryAssistantCall(() => complete(), retryOptions, signal);
      let retriedAfterLength = false;
      if (
        reply.stopReason === 'length' &&
        task === 'review' &&
        !hasTextCompanion &&
        !signal?.aborted
      ) {
        const lighter = lightestEffort(getSupportedThinkingLevels(model));
        if (lighter !== effort) {
          retriedAfterLength = true;
          reply = await retryAssistantCall(() => complete(lighter), retryOptions, signal);
        }
      }
      if (
        reply.stopReason === 'error' ||
        reply.stopReason === 'aborted' ||
        reply.stopReason === 'length'
      ) {
        const label =
          task === 'vision'
            ? 'The image model is unavailable.'
            : task === 'classify' || task === 'attention' || task === 'activity'
              ? 'The classification model is unavailable.'
              : task === 'review' || task === 'access'
                ? 'The action review model is unavailable.'
                : task === 'check'
                  ? 'The selected model is unavailable.'
                  : 'The memory model is unavailable.';
        const retryNote = retriedAfterLength
          ? ' Retried at lightest reasoning effort after stopping at the token limit.'
          : '';
        const detail =
          reply.stopReason === 'error' && reply.errorMessage
            ? `${retryNote} The provider said: ${reply.errorMessage.trim().slice(0, 300)}`
            : reply.stopReason === 'length'
              ? `${retryNote} The reply stopped at the token limit.`
              : retryNote;
        const status = [...(reply.errorMessage ?? '').matchAll(/\(HTTP (\d{3})\)/g)].at(-1)?.[1];
        throw Object.assign(
          new Error(`${label} Task: ${task}. Model: ${model.provider}/${model.id}.${detail}`),
          {
            movesOn: failedBeforeAnswer(reply, requestFacts?.(reply)?.requestPhase),
            providerModel: `${model.provider}/${model.id}`,
            ...(reply.stopReason === 'error' && reply.errorMessage
              ? { providerReason: modelFailureReason(reply.errorMessage) }
              : {}),
          },
          status
            ? {
                providerStatus: Number(status),
                providerRetryable: isRetryableAssistantError(reply),
              }
            : {},
        );
      }
      return json(
        reply.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join(''),
      );
    },
  };
}
