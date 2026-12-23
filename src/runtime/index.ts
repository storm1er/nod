import type { FlightSearch } from '../ports/flights.ts';
import { presentationInputSchema, type Presentation } from '../shared/presentation.ts';
import { proactiveUpdateSchema, sourceReadSchema } from '../shared/proactivity.ts';
import { appPages } from '../shared/app-links.ts';
import { isQuietReply } from '../shared/quiet-reply.ts';
import { splitQuestion } from '../shared/answer-choices.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { relative, resolve, sep } from 'node:path';
import { Value } from '@sinclair/typebox/value';
import { Kind, Type } from '@sinclair/typebox';
import type {
  Agent,
  AgentEvent,
  AgentImage,
  AgentSession,
  AgentSessionOptions,
  AgentTool,
  AgentToolOutcome,
  AgentToolResult,
  BrowserStep,
  Documentation,
  ModelFailure,
  RuntimeContext,
  RuntimeObservation,
  RuntimeResult,
  SkillLibrary,
  ToolFailureReason,
} from '../ports/agent.ts';
import {
  appConfirmation,
  ContextLimitError,
  ModelRequestError,
  InvalidToolCallsError,
  MessageRejectedError,
  OutputLimitError,
  ToolFailureError,
} from '../ports/agent.ts';
import type { Computer, Workspace, WorkspaceSession } from '../ports/computer.ts';
import { BrowserActionError } from '../ports/computer.ts';
import { integrationResultSucceeded, ScheduledAppReadError } from '../ports/integrations.ts';
import { threadIdentity } from '../ports/thread-identity.ts';
import {
  compactHistory,
  compactMemory,
  forgetSentMemory,
  prepareSentMemory,
  compactOwnerContext,
  firstInstruction,
  helperPrompt,
  languageInstruction,
  observerInstruction,
  observerGuide,
  scheduledInstruction,
  ownerContext,
  steeredInstruction,
  systemPrompt,
  type SentMemoryStore,
} from './prompt.ts';
import { untrustedBlock } from '../shared/untrusted.ts';
import { shorten } from '../shared/text.ts';
import { waitingNotices } from '../shared/waiting-notices.ts';
import { currentUserTime, localResultTimes } from './time-context.ts';
import { connectedTools, mcpToolNames, nodTools, normalizePresentationInput } from './tools.ts';
import type { ReplyDelivery, Turn } from './turn.ts';
import type { ExecutionScope, WorkspaceCommandRecord } from '../shared/execution.ts';
import type { MemoryBrief } from '../ports/memory-recall.ts';
import { delimit } from './untrusted.ts';

const imageBytes = (5 * 1024 * 1024 * 3) / 4;
const invalidToolCall =
  /^(?:Validation failed for tool |Invalid (?:arguments for tool |[\w ]+ (?:input[.:]|arguments(?: at|[.:])))|Tool \S+ not found)/;
const browserRunErrorPrefix =
  /^(?:Ran \d+ actions?: [^.]+\. )?(?:Action \d+ \([^)]+\) (?:failed and may have taken effect|was still running and may have taken effect|did not run)\. )?/;
const repeatedToolFailure =
  /^(?:This source (?:failed during this check|check has reached its read limit)|Nod could not confirm it was still on the page and control it checked|(?:This connected|The selected) account changed\.|The trust check couldn|The action review model is unavailable|Nod could not write an accurate confirmation|The workspace command did not run|browser_run timed out|The browser wait needs|The workspace browser (?:is unavailable|stopped answering|could not start|could not complete this action)|Nod’s private computer is unavailable|The website did not load successfully|No page is open in the browser|The page did not accept that browser action|The click was not performed because another element covers the target|The click target is not identified|Expected string for |Unknown page method: )/;
function normalizedToolError(name: string, error: string) {
  return name === 'browser_run' ? error.replace(browserRunErrorPrefix, '') : error;
}
export function classifyToolFailure(
  name: string,
  error: unknown,
  message: string,
): ToolFailureReason {
  if (name === 'send_message')
    return error instanceof MessageRejectedError ? error.reason : 'delivery';
  const cause = error instanceof Error ? error.cause : undefined;
  const browser =
    error instanceof BrowserActionError
      ? error
      : cause instanceof BrowserActionError
        ? cause
        : undefined;
  if (browser) {
    if (browser.code === 'browser_click_intercepted') return 'click_intercepted';
    if (browser.code === 'browser_target_changed') return 'page_changed';
    if (browser.code === 'browser_navigation_failed') return 'navigation_failed';
    if (browser.code === 'browser_action_failed') return 'action_rejected';
    if (browser.code === 'browser_not_open') return 'no_page';
    if (browser.code === 'browser_wait_condition_required') return 'wait_condition';
    if (
      browser.code === 'browser_start_failed' ||
      browser.code === 'browser_restarted' ||
      browser.code === 'browser_sessions_busy'
    )
      return 'unavailable';
  }
  const text = normalizedToolError(name, message);
  if (
    invalidToolCall.test(text) ||
    /^request must be currentMessageId|^The owner sent several messages during this turn|^Expected string for |^Unknown page method: |^page\.evaluate arguments must be JSON-serializable\.|^\[\{"code":/.test(
      text,
    )
  )
    return 'invalid_arguments';
  if (/^The trust check |Trust could not verify|did not run because its Trust check/.test(text))
    return 'trust_refused';
  if (
    /^browser_run timed out|timed out\b/i.test(text) &&
    (name !== 'browser_run' || /^browser_run timed out/.test(text))
  )
    return 'timeout';
  if (/^That task is closed\./.test(text)) return 'task_closed';
  if (/^This task is waiting on an open browser handoff\./.test(text)) return 'task_handoff';
  if (
    /^Only the task session can change its progress or result\.|^Only a chat can |^This session already has a task\./.test(
      text,
    )
  )
    return 'wrong_session';
  if (/^No file exists at |^The artifact is unavailable\.|^Task not found\./.test(text))
    return 'not_found';
  if (/^Only files inside this workspace|^Files must stay within/.test(text))
    return 'outside_workspace';
  if (/^The click was not performed because another element/.test(text)) return 'click_intercepted';
  if (/^Nod could not confirm it was still on the page/.test(text)) return 'page_changed';
  if (/^The website did not load successfully/.test(text)) return 'navigation_failed';
  if (/^The page did not accept that browser action/.test(text)) return 'action_rejected';
  if (/^No page is open in the browser/.test(text)) return 'no_page';
  if (/^The browser wait needs/.test(text)) return 'wait_condition';
  if (
    /^Nod[’']s private computer is unavailable|^The workspace browser (?:is unavailable|stopped answering|could not start|could not complete)|^Workspace (?:files|file delivery|file upload) (?:are|is) unavailable|^Local files are unavailable|^Discovered connections are unavailable|^The action review model is unavailable/.test(
      text,
    )
  )
    return 'unavailable';
  if (name === 'browser_run') return 'script_error';
  if (/\brate.?limit|\bHTTP 429\b|\bstatus 429\b/i.test(text)) return 'rate_limited';
  if (/\bpermission denied\b|\bHTTP 403\b|\bstatus 403\b|\bunauthorized\b|\bHTTP 401\b/i.test(text))
    return 'permission';
  if (/\bis unavailable\b/i.test(text)) return 'unavailable';
  return 'other';
}
function toolProgress() {
  const failures = new Map<string, { count: number; error: string }>();
  const failed = () => [...failures].find(([, failure]) => failure.count >= 5);
  const track = (result: AgentToolOutcome) => {
    if (result.error === undefined) {
      failures.delete(result.name);
      return;
    }
    const normalized = normalizedToolError(result.name, result.error);
    if (invalidToolCall.test(normalized) || repeatedToolFailure.test(normalized)) {
      failures.set(result.name, {
        count: (failures.get(result.name)?.count ?? 0) + 1,
        error: result.error,
      });
    }
  };
  return {
    rejected(name: string) {
      const failure = failures.get(name);
      return Boolean(failure && invalidToolCall.test(normalizedToolError(name, failure.error)));
    },
    failure(redact: (text: string) => string) {
      const stop = failed();
      if (!stop) return;
      const [name, { error }] = stop;
      const message = redact(
        `The ${name} tool failed five times without a successful call. Last failure: ${error}`,
      );
      return invalidToolCall.test(normalizedToolError(name, error))
        ? new InvalidToolCallsError(message)
        : new ToolFailureError(message);
    },
    record(result: AgentToolOutcome) {
      track(result);
    },
    stopped(results: AgentToolOutcome[] = []) {
      for (const result of results) track(result);
      return failed() !== undefined;
    },
  };
}
function withoutCard(error: { path: string; schema: unknown }, params: unknown) {
  if (
    error.path !== '/presentation' ||
    (error.schema as Record<symbol, unknown>)[Kind] !== 'NodPresentation'
  )
    return;
  if (!params || typeof params !== 'object' || Array.isArray(params)) return;
  const { presentation, ...rest } = params as Record<string, unknown>;
  if (typeof rest.text !== 'string' || !rest.text.trim()) return;
  if (!presentation || typeof presentation !== 'object' || Array.isArray(presentation)) return;
  const content = cardText(
    (presentation as { type?: unknown }).type === 'draft'
      ? { ...presentation, status: undefined }
      : presentation,
  );
  return content ? { ...rest, text: `${rest.text.trim()}\n\n${content}` } : rest;
}
const cardChrome = new Set(['version', 'type', 'sources', 'tone', 'id']);
function cardText(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number') return String(value);
  if (Array.isArray(value)) return value.map(cardText).filter(Boolean).join('\n');
  if (!value || typeof value !== 'object') return '';
  return Object.entries(value)
    .filter(([key]) => !cardChrome.has(key) && !key.endsWith('Id'))
    .map(([, entry]) => cardText(entry))
    .filter(Boolean)
    .join('\n');
}
function withNote(output: unknown, note: string) {
  if (isToolResult(output))
    return { ...output, content: [...output.content, { type: 'text' as const, text: note }] };
  return output && typeof output === 'object' && !Array.isArray(output)
    ? { ...output, note }
    : { result: output, note };
}
const maxChildSteps = 6;
const childTimeoutMs = 45_000;
const inlineChars = 40_000;
const imageBudget = 16 * 1024 * 1024;
const imageTypes = new Set(['image/png', 'image/jpeg', 'image/webp']);
const parentTools = new Set([
  'react_to_message',
  'share_file',
  'bot',
  'computer',
  'sign_in',
  'pay',
  'ask_user',
  'send_message',
  'create_audio',
  'manage_apps',
  'task',
]);
const parallelTools = new Set([
  'nod',
  'flights',
  'delegate',
  'share_file',
  'create_audio',
  'skills',
  'apps',
  'memory',
  'react_to_message',
]);
const orderedTools = new Set([
  'apps',
  'files',
  'computer',
  'chrome',
  'memory',
  'nod',
  'skills',
  'read_source',
  'proactive_issue',
]);
const admissions = new AsyncLocalStorage<{
  asked: boolean;
  admit(asks: boolean, read?: boolean): Promise<void>;
}>();
const nestedCalls = new AsyncLocalStorage<boolean>();
const browserTools = new Set(['browser', 'browser_run', 'sign_in', 'pay']);
const confirmationNotice = waitingNotices.confirmation;
const reportingTools = new Set(['ask_user', 'send_message', 'share_file']);
const reportingTaskActions = new Set(['finish', 'list', 'stop', 'update']);
const limitActions = new Set(['usage_get', 'limits_update']);
const handedOffTools = new Set([
  ...reportingTools,
  'create_audio',
  'memory',
  'nod',
  'react_to_message',
  'skills',
  'task',
  'tool_search',
]);
const dollars = (value: number) => `$${Number.isInteger(value) ? value : value.toFixed(2)}`;
const delimitedTools = new Set([
  'read_source',
  'proactive_issue',
  'apps',
  'files',
  'computer',
  'chrome',
  'delegate',
  'browser',
  'browser_run',
  'sign_in',
  'web_search',
  'fetch_content',
  'get_search_content',
  'source_check',
  'codemode',
  'flights',
]);
export function webTarget(
  name: string,
  params: unknown,
  redact: (text: string) => string,
  guide: (name: string) => boolean = () => false,
) {
  const input = (params ?? {}) as Record<string, unknown>;
  const first = (one: unknown, many: unknown) =>
    [one, ...(Array.isArray(many) ? many : [])].find(
      (value): value is string => typeof value === 'string' && value.trim() !== '',
    );
  if (name === 'web_search') {
    const query = first(input.query, input.queries);
    if (!query) return {};
    const text = redact(query)
      .replace(/(^|\s)-?(?:[a-z]+:|site\.)\S+/gi, ' ')
      .replace(/["“”]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    return text ? { detail: shorten(text, 40) } : {};
  }
  if (name === 'skills')
    return typeof input.name === 'string' &&
      input.name.trim() &&
      (input.action === 'save' ||
        input.action === 'patch' ||
        (input.action === 'read' && !guide(input.name.trim())))
      ? { detail: shorten(redact(input.name.trim()).replaceAll('-', ' '), 64) }
      : {};
  if (name === 'chrome') {
    const url = first(input.url, undefined);
    if (!url || !URL.canParse(url)) return {};
    return { site: new URL(url).hostname.replace(/^www\./, '') };
  }
  if (name !== 'fetch_content') return {};
  const url = first(input.url, input.urls);
  if (!url || !URL.canParse(url)) return {};
  return { site: new URL(url).hostname.replace(/^www\./, '') };
}

function textResult(value: unknown): AgentToolResult {
  return {
    content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
    details: {},
  };
}

const commandOutputChars = 16_000;
const omittedOutput = '[Earlier output omitted]\n';

function commandOutput(redact: (text: string) => string, text: string) {
  const safe = redact(text);
  return safe.length > commandOutputChars
    ? `${omittedOutput}${safe.slice(-(commandOutputChars - omittedOutput.length))}`
    : safe;
}

function isToolResult(value: unknown): value is AgentToolResult {
  const content = value && typeof value === 'object' && (value as AgentToolResult).content;
  return (
    Array.isArray(content) &&
    content.every((part: unknown) => {
      const item = part as Record<string, unknown> | null;
      return (
        (item?.type === 'text' && typeof item.text === 'string') ||
        (item?.type === 'image' &&
          typeof item.data === 'string' &&
          typeof item.mimeType === 'string')
      );
    })
  );
}

function withFolders(session: WorkspaceSession, path: string, folders: string[]): WorkspaceSession {
  let created: Promise<void> | undefined;
  const ensure = (signal?: AbortSignal) =>
    (created ??= session
      .exec(`mkdir -p -- ${folders.map((folder) => `'${folder}'`).join(' ')}`, { signal })
      .then((result) => {
        if (result.exitCode)
          throw new Error(
            `Nod could not create the working folders for this work (exit code ${result.exitCode}).`,
          );
      })
      .catch((error) => {
        created = undefined;
        throw error;
      }));
  return {
    ...session,
    path,
    exec: async (command, options) => {
      await ensure(options?.signal);
      return session.exec(command, options);
    },
    ...(session.runConnectedCli
      ? {
          runConnectedCli: async (cli, args, environment, timeoutSeconds) => {
            await ensure();
            return session.runConnectedCli!(cli, args, environment, timeoutSeconds);
          },
        }
      : {}),
  };
}

function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  work.catch(() => {});
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) return abort();
    signal.addEventListener('abort', abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

export function createAgentRuntime(dependencies: {
  agent: Agent;
  computer: Computer;
  workspace: Workspace;
  skills?: SkillLibrary;
  documentation?: Documentation;
  flights?: FlightSearch;
  redactError?(text: string): string;
  redactCommand?(text: string): string;
  observe?(turnId: string, event: RuntimeObservation): void;
  keepWarm?(threadId: string): Promise<boolean>;
  prepareMemory?(
    context: RuntimeContext,
    execution: ExecutionScope & { onEvent(event: AgentEvent): void },
    canContinue: () => boolean,
  ): Promise<MemoryBrief | undefined>;
  withExecution?<T>(
    execution: ExecutionScope & { onEvent(event: AgentEvent): void },
    work: () => T,
  ): T;
  analyzeImages?(
    images: AgentImage[],
    request: string,
    signal: AbortSignal,
    execution: ExecutionScope & { onEvent(event: AgentEvent): void },
  ): Promise<string | undefined>;
}) {
  const { agent, computer, skills } = dependencies;
  const activeTurns = new Map<string, { abort(): void; done: Promise<void> }>();
  const sentMemory: SentMemoryStore = new Map();
  let disposed = false;
  let disposal: Promise<void> | undefined;
  const completedDisposals = new Set<string>();

  async function runTurn(input: RuntimeContext): Promise<RuntimeResult> {
    if (disposed) throw new Error('The runtime has stopped.');
    threadIdentity(input.threadId);
    if (activeTurns.has(input.turnId)) throw new Error('This turn is already active.');
    const lifecycle = new AbortController();
    const context = { ...input, signal: AbortSignal.any([input.signal, lifecycle.signal]) };
    const { signal, threadId } = context;
    const sessionId = threadIdentity(context.sessionId);
    const browserId = sessionId;
    const execution: ExecutionScope = {
      threadId,
      sessionId,
      turnId: context.turnId,
      runId: context.turnId,
      browserId,
    };
    let finished!: () => void;
    const done = new Promise<void>((resolve) => {
      finished = resolve;
    });
    let browsed = false;
    let session: AgentSession | undefined;
    let status: RuntimeResult['status'] = 'succeeded';
    let waitingForUser = false;
    let waitingFor: RuntimeResult['waitingFor'];
    let waitingMessage: string | undefined;
    let answerChoices: RuntimeResult['answerChoices'];
    const sites = new Map<string, string>();
    let stopped = false;
    let modelError: string | undefined;
    let contextExhausted = false;
    let modelFailure: ModelFailure | undefined;
    let modelIncomplete: 'output' | 'context' | undefined;
    let scheduledReadFailure: string | undefined;
    let appReadFailure: string | undefined;
    let appSearchFailure: string | undefined;
    let appReadSucceeded = false;
    let appActed = false;
    const appOutages = new Map<string, string>();
    const scheduleBlocked = () =>
      scheduledReadFailure ?? (appReadSucceeded ? undefined : (appReadFailure ?? appSearchFailure));
    let otherToolSucceeded = false;
    let scheduleCompleted = false;
    const progress = toolProgress();
    let completed = false;
    let lastReply = '';
    let lastReplyTo: string | null | undefined;
    let lastPresentation = '';
    let fallbackNoted: string | undefined;
    let checkInSpent = context.checkIn?.spentUsd ?? 0;
    let checkInPlan = context.checkIn?.planUsd ?? 0;
    let checkInBlocked = false;
    let checkInStrikes = 0;
    let checkInStopped = false;
    const overBudget = () =>
      context.checkIn !== undefined && checkInSpent >= context.checkIn.budgetUsd;
    const isProgressEvent = (event: AgentEvent) =>
      event.type === 'provider_usage'
        ? event.usage.operation === 'compaction'
        : event.type !== 'model_usage' && event.type !== 'error';
    const countUsage = (event: AgentEvent) => {
      if (isProgressEvent(event)) context.progress?.();
      const usage =
        event.type === 'model_usage'
          ? event
          : event.type === 'provider_usage'
            ? event.usage
            : undefined;
      if (usage) {
        checkInSpent += usage.costUsd ?? usage.estimateUsd ?? 0;
        if (usage.costUsd == null) checkInPlan += usage.estimateUsd ?? 0;
      }
    };
    const checkInUsed = () => {
      const plan = Math.min(checkInPlan, checkInSpent);
      if (plan < 0.005) return dollars(checkInSpent);
      return checkInSpent - plan < 0.005
        ? `${dollars(checkInSpent)} of ChatGPT plan usage at API prices`
        : `${dollars(checkInSpent)} (${dollars(plan)} of it ChatGPT plan usage at API prices)`;
    };
    let pendingReplies = Promise.resolve();
    const persistedStreams = new Set<string>();
    let streamId: string | undefined;
    let bufferedText = '';
    let streamedText = '';
    let streamSubmitted = false;
    let speakNext = !context.taskContext;
    let owed: string[] = [];
    let owedRefused = false;
    let spoke = false;
    let waitingReplyTo: string | undefined;
    let waitingPresentation: Presentation | undefined;
    let answered = false;
    let lastNote = '';
    let reported = false;
    let taskRecorded = false;
    let languageChecked = false;
    let finalDelivered = false;
    let requestRevision = 0;
    let taskStartRevision: number | undefined;
    const activeToolCalls = new Set<Promise<unknown>>();
    const observe = (event: RuntimeObservation) => {
      if (signal.aborted && !(event.type === 'tool_end' && event.status === 'cancelled')) return;
      try {
        dependencies.observe?.(context.turnId, event);
      } catch {}
    };
    const children = new Set<AgentSession>();
    const abortSession = () => {
      for (const child of [session, ...children])
        void Promise.resolve()
          .then(() => child?.abort())
          .catch(() => {});
    };
    const abort = () => {
      stopped = true;
      lifecycle.abort();
      abortSession();
    };
    activeTurns.set(context.turnId, { abort, done });
    signal.addEventListener('abort', abort, { once: true });

    const coordinator = !context.taskContext && !context.background && !context.proactivity;
    let finalText = '';
    let scheduleObserved = false;
    let screened = false;
    const speaks = !context.proactivity && (!context.background || Boolean(context.taskContext));
    const isPlaceholder = (value: string) =>
      Boolean(context.scheduledRun) && !/[\p{L}\p{N}]/u.test(stripToolMarkup(value));
    const isQuietNudgeReply = (value: string) => {
      if (isQuietReply(value)) return true;
      const trimmed = value.trim();
      return (
        trimmed.length <= 160 &&
        !/[\r\n]/.test(trimmed) &&
        /^(?:there\s+(?:is|are)\s+)?(?:nothing(?:\s+(?:new|urgent|notable|important))?\s+to\s+(?:send|report|share|deliver|flag|alert|message|notify)|no\s+(?:new\s+)?(?:updates?|alerts?|changes?|messages?|items?|results?)(?:\s+to\s+(?:send|report|share|deliver))?|stay(?:ing)?\s+(?:quiet|silent)|no\s+(?:message|reply|alert|action)\s+(?:is\s+)?(?:needed|required|necessary)|nothing\s+(?:has\s+)?changed)(?:\s+(?:right\s+now|at\s+this\s+time|this\s+time|today|for\s+now|yet))?[.!]?$/i.test(
          trimmed,
        )
      );
    };
    const stripToolMarkup = (text: string) =>
      text
        .replace(
          /(`+|~{3,})[\s\S]*?(?:\1|$)|<((?:antml:)?(?:invoke|function_calls))\b[^<>\r\n]*>[\s\S]*?<\/\2>|(?:<(?:antml:)?(?:function_calls|(?:invoke|parameter) name="[^"<>\r\n]+")>\s*)+$/g,
          (match, code) => (code ? match : ''),
        )
        .replace(/[\u200b\ufeff]+$/g, '')
        .trim();
    const words = (text: string) => new Set(text.match(/[\p{L}\p{N}]+/gu) ?? []);
    const restates = (text: string, earlier: string) => {
      if (text === earlier) return true;
      if (!earlier) return false;
      const lower = (set: Set<string>) => new Set([...set].map((word) => word.toLowerCase()));
      const [a, b] = [lower(words(text)), lower(words(earlier))];
      if (a.size < 6 || !b.size) return false;
      for (const word of a) if (!b.has(word)) return false;
      return true;
    };
    const deliverReply = async (
      text: string,
      id?: string,
      replyToMessageId?: string | null,
      presentation?: Presentation,
      handoff?: boolean,
    ): Promise<ReplyDelivery> => {
      signal.throwIfAborted();
      const trimmed = stripToolMarkup(text);
      const visual = presentation ? JSON.stringify(presentation) : '';
      const outcome: ReplyDelivery['presentation'] = presentation ? 'original' : 'none';
      const sameTarget = !replyToMessageId || !lastReplyTo || replyToMessageId === lastReplyTo;
      if (trimmed && !visual && isPlaceholder(trimmed))
        return { delivered: false, presentation: outcome, withheld: true };
      if (
        (!trimmed && !visual) ||
        (sameTarget && restates(trimmed, lastReply) && (!visual || visual === lastPresentation))
      )
        return { delivered: false, presentation: outcome };
      if (handoff) await context.reply(trimmed, id, replyToMessageId, presentation, true);
      else await context.reply(trimmed, id, replyToMessageId, presentation);
      lastPresentation = visual;
      lastReplyTo = replyToMessageId;
      if (id) persistedStreams.add(id);
      lastReply = trimmed;
      return { delivered: true, presentation: outcome };
    };
    const reply = deliverReply;
    const answerFirst = (question = false) => {
      if (!owed.length || owedRefused || !speaks) return;
      owedRefused = true;
      throw new Error(
        `Not run, and no question was asked: the owner's latest messages have no answer yet. ${question ? 'Answer anything else they asked first with send_message (or one short lead line before the question), keep the question short, and call this again. If the question is all they need, call it again unchanged' : 'Answer them in text now, then call this again'}.`,
      );
    };
    let unreadRefused = -1;
    const unread = async () =>
      speaks && Boolean(context.hasQueuedMessages) && (await context.hasQueuedMessages!());
    const readFirst = async () => {
      if (unreadRefused === requestRevision || !(await unread())) return;
      unreadRefused = requestRevision;
      throw new Error(
        'Not run, and no question was asked: the owner sent new messages you have not read yet. They follow this result; read them, then ask only if you still need to.',
      );
    };
    let handoffBrowserId: string | undefined;
    const pause: Turn['pause'] = async (reason, message, choices, options) => {
      if (reason === 'question') {
        if (!splitQuestion(message ?? '').lead) answerFirst(true);
        await readFirst();
      }
      if (browsed) {
        const hold = computer.hold(browserId, true);
        if (reason === 'browser') await hold;
        else await hold.catch(() => {});
      }
      status = reason === 'credentials' ? 'waiting_credentials' : 'waiting_user';
      waitingFor = reason === 'browser' ? 'question' : reason;
      waitingMessage = message;
      waitingReplyTo = reason === 'question' ? options?.replyToMessageId : undefined;
      waitingPresentation = reason === 'question' ? options?.presentation : undefined;
      answerChoices = reason === 'question' ? choices : undefined;
      if (reason === 'browser') handoffBrowserId = browserId;
      stopped = true;
      abortSession();
      return true;
    };
    const confirm = async (result: unknown) => {
      if (!(result && typeof result === 'object' && appConfirmation in result)) return result;
      const gate = admissions.getStore();
      if (gate) gate.asked = true;
      await pause('approval');
      return confirmationNotice;
    };

    const flushText = () => {
      if (bufferedText && !stopped && speaks) {
        if ((speakNext || owed.length) && (taskStartRevision !== requestRevision || owed.length))
          context.delta(bufferedText, (streamId ??= randomUUID()));
        streamedText += bufferedText;
      }
      bufferedText = '';
    };
    const queueStreamReply = (text: string, id: string) => {
      streamSubmitted = true;
      if (!context.taskContext) {
        spoke = true;
      }
      pendingReplies = pendingReplies
        .then(async () => {
          await reply(text, id);
        })
        .finally(() => {
          if (!persistedStreams.delete(id)) context.delta('', id, true);
        });
      void pendingReplies.catch(() => {});
    };
    const completeStream = () => {
      flushText();
      if (streamId && speaks && !streamSubmitted) context.delta('', streamId, true);
      streamId = undefined;
      streamedText = '';
      streamSubmitted = false;
    };

    const spill = async (text: string) => {
      if (text.length <= inlineChars) return text;
      if (dependencies.workspace.available?.() === false) return text.slice(0, inlineChars);
      const name = `${randomUUID()}-error.txt`;
      try {
        await dependencies.workspace.writeArtifact(threadId, name, Buffer.from(text), signal);
        return `${text.slice(0, 2000)}\nThe full error is saved in the workspace file ${context.taskContext || context.bot ? `/workspace/${threadId}/${name}` : name}. Read it there.`;
      } catch {
        return text.slice(0, inlineChars);
      }
    };
    const assertActive = () => {
      signal.throwIfAborted();
      if (stopped || status !== 'succeeded') throw new Error('This execution segment has stopped.');
      if (finalDelivered) throw new Error('The final answer is already delivered.');
    };
    const catalog = mcpToolNames(context.mcpServers ?? []);
    const servers = new Map(catalog.map(({ server, namespace }) => [namespace, server.name]));
    const computerApps = new Map<string, string>();
    const refSnapshot = (ref: unknown) => /^@?([^:\s]+):/.exec(String(ref ?? ''))?.[1];
    const learnComputerApps = (params: unknown, output: unknown) => {
      const { action, pid } = (params ?? {}) as { action?: unknown; pid?: unknown };
      const found = (output ?? {}) as {
        apps?: { pid?: unknown; bundle?: unknown; name?: unknown }[];
        pid?: unknown;
        bundle?: unknown;
        name?: unknown;
      };
      for (const app of action === 'apps' ? (found.apps ?? []) : action === 'open' ? [found] : [])
        if (typeof app.name === 'string') {
          computerApps.set(`pid:${app.pid}`, app.name);
          computerApps.set(`bundle:${app.bundle}`, app.name);
        }
      const app = computerApps.get(`pid:${pid}`);
      if (app && (action === 'snapshot' || action === 'find'))
        for (const [, snapshot] of JSON.stringify(output ?? '').matchAll(/@([a-z0-9]+):e\d/gi))
          computerApps.set(`ref:${snapshot}`, app);
    };
    const appName = (name: string, params: unknown) => {
      if (name.startsWith('mcp__')) return servers.get(name.split('__')[1]);
      if (name === 'files') return 'local files';
      if (name === 'computer') {
        const { pid, bundle, ref } = (params ?? {}) as Record<string, unknown>;
        return (
          computerApps.get(`ref:${refSnapshot(ref)}`) ??
          computerApps.get(`pid:${pid}`) ??
          computerApps.get(`bundle:${bundle}`)
        );
      }
      if (name !== 'apps') return undefined;
      const { action, args } = (params ?? {}) as {
        action?: unknown;
        args?: { connectionId?: unknown };
      };
      if (typeof action !== 'string' || action === 'SEARCH_TOOLS') return undefined;
      const apps = context.connectedApps ?? [];
      return (
        apps.find((app) => app.connectionId && app.connectionId === args?.connectionId) ??
        apps.find((app) => action.startsWith(`${app.slug.toUpperCase()}_`))
      )?.name;
    };
    const guard = (
      name: string,
      params: unknown,
      execute: () => Promise<unknown>,
      { nested = false, execution: source = execution, tracker = progress } = {},
    ): Promise<AgentToolResult> => {
      const label = name.replaceAll('_', ' ');
      const pending = (async () => {
        assertActive();
        const revision = requestRevision;
        if (context.proactivity) {
          const safe =
            name === 'read_source' ||
            name === 'proactive_issue' ||
            name === 'task' ||
            (name === 'ask_user' && overBudget()) ||
            (name === 'memory' &&
              [
                'memory_read',
                'memory_find',
                'history_search',
                'notification_preferences_get',
              ].includes(String((params as { action?: unknown })?.action)));
          if (!safe)
            throw new Error(
              'This tool is unavailable in proactive work. Only supported reads and private preparation are allowed.',
            );
        }
        if (
          context.taskContext &&
          context.currentLanguage &&
          !languageChecked &&
          name === 'send_message' &&
          (params as { intent?: unknown } | null)?.intent === 'final'
        ) {
          languageChecked = true;
          const latest = await context.currentLanguage().catch(() => undefined);
          if (latest?.owner && latest.owner.at > (context.conversationLanguage?.owner?.at ?? '')) {
            context.conversationLanguage = latest;
            throw new Error(
              `Not sent: the owner wrote again after this task started (${latest.owner.at}): ${JSON.stringify(latest.owner.text)}. Write this message in the language of that latest message unless it is too short to tell, then call send_message again.`,
            );
          }
        }
        if (
          coordinator &&
          name !== 'codemode' &&
          taskStartRevision === revision &&
          !owed.length &&
          !handedOffTools.has(name)
        )
          throw new Error(
            'Not run: this request is already handed to a task, which does this work. Do not repeat it in chat. Start a task for any other request, or end the turn.',
          );
        if (
          context.spendingLimitReached &&
          name !== 'codemode' &&
          !reportingTools.has(name) &&
          !(name === 'nod' && limitActions.has(String((params as { action?: unknown })?.action)))
        )
          throw new Error(
            `The owner's ${dollars(context.spendingLimitReached.monthlyUsd)} monthly spending limit is reached, so only changing spending limits and replying work now.`,
          );
        if (
          overBudget() &&
          name !== 'codemode' &&
          !reportingTools.has(name) &&
          !(
            name === 'task' &&
            reportingTaskActions.has(String((params as { action?: unknown }).action))
          )
        ) {
          if (source === execution) checkInBlocked = true;
          throw new Error(
            `This work has passed the ${dollars(context.checkIn!.budgetUsd)} check-in since the owner's last message.${checkInPlan >= 0.005 ? ' Some of it is ChatGPT plan usage counted at API prices, which costs the owner nothing extra; write {plan} where you state that part.' : ''} Do no more work now. Call ask_user to state the cost and what continuing would do, then ask whether to keep going. Write {spent} exactly where the question states what this work has used; Nod puts in the current amount when it asks. Follow the shared reporting rules for any result you include.`,
          );
        }
        const id = randomUUID();
        const started = performance.now();
        const action = (params as { action?: unknown } | null)?.action;
        const eventLabel =
          ((name === 'browser' || name === 'chrome' || name === 'computer') &&
            typeof action === 'string') ||
          (name === 'skills' && (action === 'save' || action === 'patch'))
            ? `${label} ${String(action)}`
            : label;
        const redactCommand = name === 'bash' ? dependencies.redactCommand : undefined;
        const commandLine = (params as { command?: unknown } | null)?.command;
        const command =
          redactCommand && typeof commandLine === 'string'
            ? redactCommand(commandLine).slice(0, 4000)
            : undefined;
        const event = (record?: WorkspaceCommandRecord) => {
          const web = webTarget(
            name,
            params,
            dependencies.redactError ?? String,
            (skill) =>
              skill.startsWith('mcp__') ||
              Boolean(skills?.core?.includes(skill)) ||
              Boolean(skills?.catalog.some((item) => item.name === skill)),
          );
          const site =
            name === 'chrome'
              ? (web.site ?? sites.get(`${source.browserId}:chrome`))
              : browserTools.has(name) && sites.has(source.browserId)
                ? sites.get(source.browserId)
                : (appName(name, params) ?? web.site);
          return {
            execution: source,
            callId: id,
            ...(site ? { site } : {}),
            ...(web.detail ? { detail: web.detail } : {}),
            ...(record && command !== undefined ? { command: record } : {}),
          };
        };
        const end = (fields: {
          status: 'succeeded' | 'failed' | 'cancelled';
          output?: unknown;
          error?: string;
          failure?: ToolFailureReason;
        }) =>
          observe({
            execution: source,
            type: 'tool_end',
            id,
            name,
            ...fields,
            finishedAt: new Date().toISOString(),
            durationMs: performance.now() - started,
          });
        observe({
          execution: source,
          type: 'tool_start',
          id,
          name,
          input: params,
          startedAt: new Date().toISOString(),
        });
        const catalogResult =
          name === 'manage_apps' && (params as { action?: unknown })?.action === 'discover';
        let result: AgentToolResult;
        try {
          assertActive();
          await untilAborted(pendingReplies, signal);
          assertActive();
          await context.emit(
            'tool_start',
            name === 'skills' || name === 'chrome' ? eventLabel : label,
            event({ command }),
          );
          assertActive();
          const reply =
            name === 'send_message'
              ? (params as { intent?: unknown; scheduleCompleted?: unknown } | null)
              : null;
          if (reply?.scheduleCompleted && (!otherToolSucceeded || reply.intent !== 'final'))
            throw new Error(
              'scheduleCompleted is only for a final result after another tool in this run fulfilled the schedule despite a failed app read.',
            );
          if (scheduleBlocked() && reply?.intent === 'final' && !reply.scheduleCompleted)
            throw new Error(
              'A failed app read blocked this scheduled run. Send a final result only with scheduleCompleted true after another tool fulfilled the schedule. Otherwise end without a final reply: Nod reports the failure to the owner.',
            );
          const runNested = () => untilAborted(nestedCalls.run(nested, execute), signal);
          const output =
            (name === 'bash' || name === 'apps') && context.holdProgress
              ? await context.holdProgress(runNested)
              : await runNested();
          signal.throwIfAborted();
          if (name !== 'send_message') otherToolSucceeded = true;
          if (name === 'computer') learnComputerApps(params, output);
          if (reply?.intent === 'final' && revision === requestRevision) {
            if ((output as ReplyDelivery).delivered) {
              finalDelivered = true;
              scheduleCompleted = reply.scheduleCompleted === true;
            } else if ((output as ReplyDelivery).withheld && reply.scheduleCompleted === true)
              scheduleCompleted = true;
          }
          const taskAction =
            name === 'task' ? (params as { action?: unknown } | null)?.action : undefined;
          if (
            name === 'share_file' ||
            taskAction === 'finish' ||
            taskAction === 'stop' ||
            taskAction === 'update'
          )
            taskRecorded = true;
          if (
            (name === 'send_message' && !(output as ReplyDelivery).withheld) ||
            name === 'create_audio'
          )
            reported = true;
          if (name === 'send_message' && (output as ReplyDelivery).withheld) lastNote = '';
          if (taskAction === 'start' || taskAction === 'reply') {
            if (taskAction === 'reply' || !context.scheduledRun) reported = true;
            taskStartRevision = revision;
            const request = (params as { request?: unknown }).request;
            owed = owed.filter((owedId) => owedId !== request);
          }
          const { commandOutput: fullOutput, ...toolResult } = isToolResult(output)
            ? output
            : textResult(output);
          if (name === 'chrome' && typeof output === 'object' && output !== null) {
            const record = output as { url?: unknown; host?: unknown };
            const chromeHost =
              typeof record.host === 'string' && record.host
                ? record.host.replace(/^www\./, '')
                : typeof record.url === 'string' && URL.canParse(record.url)
                  ? new URL(record.url).hostname.replace(/^www\./, '')
                  : undefined;
            if (chromeHost) sites.set(`${source.browserId}:chrome`, chromeHost);
          }
          result = toolResult;
          const notSaved =
            name === 'skills' &&
            (action === 'save' || action === 'patch') &&
            typeof output === 'object' &&
            output !== null &&
            (output as { status?: unknown }).status === 'not_saved';
          if (!stopped) {
            const completed = event(
              redactCommand && {
                ...(result.exitCode === undefined ? {} : { exitCode: result.exitCode }),
                output: commandOutput(
                  redactCommand,
                  fullOutput ??
                    result.content
                      .flatMap((part) => (part.type === 'text' ? [part.text] : []))
                      .join('\n'),
                ),
              },
            );
            const { detail: _detail, ...silentCompleted } = completed;
            await context.emit(
              'tool_complete',
              notSaved ? label : eventLabel,
              notSaved ? silentCompleted : completed,
            );
          }
          const notice =
            output === confirmationNotice ||
            (name === 'browser_run' &&
              typeof output === 'object' &&
              output !== null &&
              Object.keys(output).join() === 'steps,stopped,result' &&
              (output as { result?: unknown }).result === confirmationNotice);
          if (
            !nested &&
            !notice &&
            (delimitedTools.has(name) || name.startsWith('mcp__') || catalogResult)
          )
            result = delimit(
              name,
              result,
              name === 'apps' ||
                name === 'computer' ||
                name === 'chrome' ||
                name === 'proactive_issue' ||
                name === 'codemode' ||
                name.startsWith('mcp__')
                ? context.timeZone
                : undefined,
            );
          else if (!nested && !notice) {
            const times = localResultTimes(
              result.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])),
              context.timeZone,
            );
            if (times)
              result = { ...result, content: [{ type: 'text', text: times }, ...result.content] };
          }
          if (nested) tracker.record({ name });
          end({ status: 'succeeded', output: fullOutput === undefined ? output : toolResult });
        } catch (error) {
          if (!stopped)
            await context
              .emit(
                'tool_failed',
                eventLabel,
                event(
                  redactCommand && {
                    output: commandOutput(
                      redactCommand,
                      error instanceof Error ? error.message : String(error),
                    ),
                  },
                ),
              )
              .catch(() => {});
          const browserFailure = error instanceof BrowserActionError ? error.message : undefined;
          const failure = signal.aborted
            ? 'The action was cancelled.'
            : await spill(
                (dependencies.redactError ?? String)(
                  browserFailure ?? (error instanceof Error ? error.message : String(error)),
                ),
              );
          if (nested && !signal.aborted) tracker.record({ name, error: failure });
          end({
            status: signal.aborted ? 'cancelled' : 'failed',
            error: failure,
            ...(!signal.aborted ? { failure: classifyToolFailure(name, error, failure) } : {}),
          });
          if (
            !signal.aborted &&
            error instanceof ScheduledAppReadError &&
            (error.refused || context.scheduledRun)
          ) {
            if (error.refused) {
              scheduledReadFailure = failure;
              otherToolSucceeded = false;
              scheduleCompleted = false;
            } else if ((params as { action?: unknown } | null)?.action === 'SEARCH_TOOLS') {
              appSearchFailure = failure;
            } else {
              appReadFailure ??= failure;
            }
            throw new Error(
              `${failure}\n${error.refused ? 'Continue with any available fallback.' : 'Correct the call or read another source; the run fails if no app read succeeds, or if an app that is down stays unread and the owner gets no message.'} If you fulfill the schedule another way, use send_message with intent "final" and scheduleCompleted true. Use empty text if no reply is needed. If this failure still prevents completion, end without a final reply: Nod marks the run failed, tells the owner why, and does not retry it.`,
            );
          }
          if (
            !signal.aborted &&
            !stopped &&
            status === 'succeeded' &&
            name === 'browser' &&
            (params as { action?: unknown }).action === 'click' &&
            error instanceof BrowserActionError &&
            error.code === 'browser_click_intercepted'
          )
            return textResult({ status: 'blocked', code: error.code, message: browserFailure });
          throw new Error(failure);
        }
        signal.throwIfAborted();
        return result;
      })();
      activeToolCalls.add(pending);
      void pending.finally(() => activeToolCalls.delete(pending)).catch(() => {});
      return pending;
    };
    try {
      signal.throwIfAborted();
      const screenSources = () =>
        context.proactivity?.screen?.(
          {
            notificationRule: context.notificationRule ?? null,
            rules: context.rules ?? null,
            memory: context.memory ?? '',
            timeZone: context.timeZone ?? null,
          },
          signal,
          () => !overBudget(),
        );
      const screening = await untilAborted(
        Promise.resolve(
          dependencies.withExecution
            ? dependencies.withExecution({ ...execution, onEvent: countUsage }, screenSources)
            : screenSources(),
        ),
        signal,
      );
      const sourceReads = Array.isArray(screening)
        ? delimit('read_source', textResult(screening))
            .content.map((part) => (part.type === 'text' ? part.text : ''))
            .join('\n')
        : undefined;
      if (screening === true) {
        await context.emit('source_screened', '', { execution });
        completed = screened = true;
        return { status };
      }
      if (dependencies.prepareMemory && !overBudget() && !context.spendingLimitReached) {
        context.memoryBrief = await untilAborted(
          dependencies.prepareMemory(
            context,
            { ...execution, onEvent: countUsage },
            () => !stopped && !overBudget(),
          ),
          signal,
        );
        signal.throwIfAborted();
        if (overBudget())
          throw new Error(
            `This work has used ${checkInUsed()}, past the ${dollars(context.checkIn!.budgetUsd)} check-in. Reply to keep going.`,
          );
      }
      await mkdir(context.workspacePath, { recursive: true, mode: 0o700 });
      const rootWorkspace = dependencies.workspace.open(context);
      let workspace = rootWorkspace;
      if (context.taskContext) {
        const path = `${rootWorkspace.path}/tasks/${context.taskContext.id}`;
        workspace = withFolders(rootWorkspace, path, [
          `${path}/drafts`,
          `${path}/outputs`,
          `${rootWorkspace.path}/shared`,
        ]);
      }
      const browser: Computer = {
        ...computer,
        act: (id, action, actionSignal) =>
          computer.act(
            id,
            { ...action, timeZone: context.timeZone, locale: context.locale },
            actionSignal,
          ),
      };
      let decided = Promise.resolve(false);
      const admission = () => {
        const earlier = decided;
        let decide!: (asks: boolean) => void;
        const own = new Promise<boolean>((resolve) => {
          decide = resolve;
        });
        decided = Promise.all([earlier, own]).then(([before, asks]) => before || asks);
        const gate = {
          asked: false,
          admit: async (asks: boolean, read = false) => {
            if (asks) {
              answerFirst();
              await readFirst();
            }
            if (!asks) decide(false);
            if (!read && (await earlier))
              throw new Error(
                "Not run, and no question was asked for it: an earlier call in this step is waiting for the owner's answer. Call it again after they answer.",
              );
          },
        };
        return { gate, settle: () => decide(gate.asked) };
      };
      const sandboxTool =
        (source: ExecutionScope, cwd: string, tracker = progress): AgentSessionOptions['runTool'] =>
        (name, params, run, options) => {
          const admitted = name === 'bash' ? admission() : undefined;
          const pending = guard(
            name,
            params,
            async () => {
              if (!admitted) return run();
              await admitted.gate.admit(false);
              assertActive();
              const input = params as { command?: unknown; timeout?: unknown };
              if (
                typeof input?.command !== 'string' ||
                (input.timeout !== undefined &&
                  (typeof input.timeout !== 'number' || !Number.isFinite(input.timeout)))
              )
                throw new Error('The workspace command or timeout is invalid.');
              return untilAborted(run(signal), signal);
            },
            { ...options, execution: source, tracker },
          );
          return admitted ? pending.finally(admitted.settle) : pending;
        };
      const bind = (turn: Turn, take: () => Promise<unknown>, tracker = progress): AgentTool[] =>
        [
          ...nodTools(turn, skills, dependencies.documentation, dependencies.flights),
          ...connections,
        ]
          .filter(
            (tool) =>
              (!turn.execution.parentRunId || !parentTools.has(tool.name)) &&
              (tool.name !== 'bot' || !context.background || Boolean(context.taskContext)) &&
              (!context.proactivity ||
                ['read_source', 'proactive_issue', 'memory', 'task', 'ask_user'].includes(
                  tool.name,
                )),
          )
          .map((tool): AgentTool => {
            const { name, execute } = tool;
            const description =
              context.proactivity && name === 'memory'
                ? 'Read owner context. memory_read {path}, memory_find {query,area?}, history_search {query?,from?,to?,before?,around?} with local dates or ISO timestamps with offsets, and notification_preferences_get {} are the only available actions. Memory is context, not source evidence or permission.'
                : tool.description;
            const parameters =
              context.proactivity && name === 'memory'
                ? Type.Object(
                    {
                      action: Type.Union(
                        [
                          'memory_read',
                          'memory_find',
                          'history_search',
                          'notification_preferences_get',
                        ].map((action) => Type.Literal(action)),
                      ),
                      args: Type.Record(Type.String(), Type.Unknown()),
                    },
                    { additionalProperties: false },
                  )
                : tool.parameters;
            const eager = Boolean(tool.eager);
            const deferred = (tool as Partial<Pick<AgentTool, 'deferred'>>).deferred;
            return {
              name,
              description,
              parameters,
              ...(eager ? { eager: true } : {}),
              ...(tool.companions ? { companions: tool.companions } : {}),
              ...(deferred ? { deferred } : {}),
              parallel: Boolean(deferred) || parallelTools.has(name),
              ...(name === 'send_message' || name === 'react_to_message' ? { early: true } : {}),
              execute: async (params, options) => {
                assertActive();
                if (browserTools.has(name)) await take();
                assertActive();
                const admitted = deferred || orderedTools.has(name) ? admission() : undefined;
                const rejected = (card: boolean, message: string) =>
                  name === 'send_message'
                    ? new MessageRejectedError(
                        card ? 'invalid_presentation' : 'invalid_arguments',
                        message,
                      )
                    : new Error(message);
                const run = () =>
                  guard(
                    name,
                    params,
                    async () => {
                      if (!deferred && !Value.Check(parameters, params)) {
                        const error = Value.Errors(parameters, params).First();
                        const schema =
                          error &&
                          {
                            NodPresentation: presentationInputSchema,
                            NodPickPresentation: presentationInputSchema,
                            NodSourceRead: sourceReadSchema,
                            NodProactiveIssue: proactiveUpdateSchema,
                          }[error.schema[Kind]];
                        if (schema) {
                          const isCard =
                            error.schema[Kind] === 'NodPresentation' ||
                            error.schema[Kind] === 'NodPickPresentation';
                          const parsed = schema.safeParse(
                            isCard ? normalizePresentationInput(error.value) : error.value,
                          );
                          if (error.schema[Kind] === 'NodPickPresentation' && parsed.success)
                            throw rejected(
                              true,
                              'ask_user presentation must be items, compare, or flights. Send other cards with send_message.',
                            );
                          const issues = new Map<string, string>();
                          for (const issue of parsed.success ? [] : parsed.error.issues) {
                            const at = [error.path, ...issue.path].join('/');
                            if (!issues.has(at) && issues.size < 5) issues.set(at, issue.message);
                          }
                          if (issues.size) {
                            const problem = [...issues]
                              .map(([at, message]) => `${at}: ${message}`)
                              .join('; ');
                            const textOnly = progress.rejected(name)
                              ? withoutCard(error, params)
                              : undefined;
                            if (textOnly && Value.Check(parameters, textOnly))
                              return withNote(
                                await execute(textOnly),
                                `The message was delivered with the card's content as plain text, because the card was still invalid at ${problem}. Do not send it again. Read visual-replies before the next card.`,
                              );
                            throw rejected(
                              isCard,
                              `Invalid ${name} arguments at ${problem}${isCard ? `. Correct the presentation and call ${name} again; read visual-replies for its current schema.` : ''}`,
                            );
                          }
                        }
                        throw rejected(
                          false,
                          `Invalid ${name} arguments${error ? ` at ${error.path || '/'}: ${error.message}` : ''}.`,
                        );
                      }
                      return execute(params);
                    },
                    { execution: turn.execution, nested: Boolean(options?.nested), tracker },
                  );
                return admitted
                  ? admissions.run(admitted.gate, run).finally(admitted.settle)
                  : run();
              },
            };
          });
      const instructions = (compact: boolean) =>
        context.proactivity
          ? { systemPrompt: context.proactivity.instructions + '\n' + observerGuide }
          : systemPrompt(
              workspace,
              dependencies.skills,
              context.taskContext,
              context.background,
              compact,
            );
      const system = instructions(false);
      const owner = ownerContext(context, catalog);
      const compactInstructions = {
        ...instructions(true),
        ownerContext: compactOwnerContext(context, catalog),
      };
      const ownerGate = () =>
        admissions.getStore()?.admit ??
        (async (asks: boolean) => {
          if (!asks) return;
          answerFirst();
          await readFirst();
        });
      const shared = {
        context: {
          ...context,
          requestCredential: (input: Parameters<RuntimeContext['requestCredential']>[0]) =>
            context.requestCredential(input, ownerGate()),
          ...(context.requestPayment
            ? {
                requestPayment: (input: unknown) => context.requestPayment!(input, ownerGate()),
              }
            : {}),
          integration: async (
            action: string,
            args: Record<string, unknown>,
            callSignal?: AbortSignal,
            admit?: (asks: boolean, read?: boolean) => Promise<void>,
          ) => {
            const gate = admissions.getStore()?.admit;
            let ranAsRead = false;
            let reportedReadResult: boolean | undefined;
            const source = JSON.stringify([action, args.connectionId, args.tool]);
            const result = await context
              .integration(
                action,
                args,
                callSignal,
                async (asks: boolean, read?: boolean) => {
                  if (read && !asks && action !== 'SEARCH_TOOLS') ranAsRead = true;
                  await admit?.(asks, read);
                  await gate?.(asks, read);
                },
                nestedCalls.getStore(),
                (succeeded: boolean) => {
                  reportedReadResult = succeeded;
                },
              )
              .catch((error: unknown) => {
                if (error instanceof ScheduledAppReadError && error.outage)
                  appOutages.set(source, (dependencies.redactError ?? String)(error.message));
                throw error;
              });
            if (reportedReadResult ?? integrationResultSucceeded(action, result)) {
              appOutages.delete(source);
              if (action === 'SEARCH_TOOLS') appSearchFailure = undefined;
              else if (ranAsRead) appReadSucceeded = true;
              else appActed = true;
            }
            return result;
          },
          manage: async (action: string, args: Record<string, unknown>) => {
            const result = await context.manage(action, args, admissions.getStore()?.admit);
            signal.throwIfAborted();
            if (action === 'schedule_record_observation') scheduleObserved = true;
            if (action === 'memory_forget' || action === 'memory_control')
              context.memoryBrief = undefined;
            return result;
          },
          ...(context.browserStep
            ? {
                browserStep: (request: BrowserStep) => context.browserStep!(request, ownerGate()),
              }
            : {}),
        },
        computer: browser,
        reply: async (
          text: string,
          id?: string,
          replyToMessageId?: string,
          presentation?: Presentation,
          handoff?: boolean,
          partial?: boolean,
        ) => {
          const chat = !context.taskContext && !handoff;
          const delivery = await reply(text, id, replyToMessageId, presentation, handoff);
          if (delivery.delivered && chat && !partial) {
            spoke = true;
          }
          if (delivery.delivered && !handoff)
            owed = replyToMessageId
              ? owed.filter((owedId) => owedId !== replyToMessageId)
              : partial
                ? owed
                : [];
          return delivery;
        },
        pause,
        checkInCost: () =>
          overBudget()
            ? {
                spent: dollars(checkInSpent),
                plan: dollars(Math.min(checkInPlan, checkInSpent)),
              }
            : undefined,
        confirm,
        visited: (browserId: string, url: string) => {
          const host = URL.parse(url)?.host;
          if (host) sites.set(browserId, host);
        },
      };
      const connections = context.proactivity ? [] : connectedTools(shared, catalog);
      const helper = {
        systemPrompt: helperPrompt(workspace, maxChildSteps, childTimeoutMs / 1000),
        ownerContext: owner,
        compactInstructions: {
          systemPrompt: helperPrompt(workspace, maxChildSteps, childTimeoutMs / 1000, true),
          ownerContext: compactInstructions.ownerContext,
        },
      };
      const delegate = async (title: string, instruction: string) => {
        assertActive();
        const runId = randomUUID();
        const childBrowser = runId;
        const source: ExecutionScope = {
          ...execution,
          runId,
          parentRunId: execution.runId,
          browserId: childBrowser,
        };
        const childPath = `${workspace.path}/.nod/runs/${runId}`;
        const childWorkspace = withFolders(workspace, workspace.path, [childPath]);
        let browsed = false;
        let answer = '';
        let partialAnswer = '';
        let draftText = '';
        let partialFresh = false;
        let draftFresh = false;
        const childFindings: string[] = [];
        let failure: string | undefined;
        let incomplete = false;
        let completed = false;
        const childProgress = toolProgress();
        let childSteps = 0;
        let capped = false;
        let childTimedOut = false;
        const runChildTool = async (name: string, run: () => Promise<AgentToolResult>) => {
          if (childTimedOut) throw new Error('The helper reached its time limit.');
          if (capped) throw new Error('No tool steps are left. Answer now with what you found.');
          partialFresh = draftFresh = false;
          const result = await run();
          const text = result.content
            .flatMap((part) => (part.type === 'text' ? [part.text] : []))
            .join('\n')
            .trim();
          if (text) {
            childFindings.push(`${name}: ${shorten(text, 1_500)}`);
            if (childFindings.length > maxChildSteps) childFindings.shift();
          }
          return result;
        };
        const collectedAnswer = () =>
          answer.trim() ||
          (draftFresh && draftText.trim()) ||
          (partialFresh && partialAnswer.trim()) ||
          (childFindings.length
            ? `Partial findings before stopping:\n${childFindings.join('\n\n')}`
            : '') ||
          partialAnswer.trim() ||
          draftText.trim();
        const childTool = sandboxTool(source, childPath, childProgress);
        let child: AgentSession | undefined;
        await context.emit('agent_start', title, { execution: source });
        assertActive();
        const childTimer = setTimeout(() => {
          childTimedOut = true;
          void Promise.resolve()
            .then(() => child?.abort())
            .catch(() => {});
        }, childTimeoutMs);
        childTimer.unref?.();
        try {
          child = await agent.open({
            ...source,
            ...((context.delegateModel ?? context.model)
              ? { model: context.delegateModel ?? context.model }
              : {}),
            ...(context.modelChosen ? {} : { lighterEffort: true }),
            automatic: Boolean(context.automatic),
            ephemeral: true,
            ...helper,
            tools: bind(
              { ...shared, execution: source },
              async () => {
                browsed = true;
              },
              childProgress,
            ).map((tool) => ({
              ...tool,
              execute: (params, options) =>
                runChildTool(tool.name, () => tool.execute(params, options)),
            })),
            workspace: { ...childWorkspace, path: childPath },
            timeZone: context.timeZone,
            runTool: (name, params, run, options) =>
              runChildTool(name, () => childTool(name, params, run, options)),
            shouldStop: (results) => {
              if (
                stopped ||
                childTimedOut ||
                overBudget() ||
                childProgress.stopped(results) ||
                capped
              )
                return true;
              if (results?.length) capped = ++childSteps >= maxChildSteps;
              return false;
            },
            nextMessages: async () =>
              capped
                ? [
                    {
                      text: 'This is your final call. Report the findings and limits now. No tool steps remain.',
                      images: [],
                    },
                  ]
                : [],
            onEvent: (event) => {
              countUsage(event);
              if (event.type === 'message_start') {
                draftText = '';
                draftFresh = true;
              }
              if (event.type === 'text_delta') draftText += event.text;
              if (event.type === 'message_end') {
                if (draftText.trim()) {
                  partialAnswer = draftText.trim();
                  partialFresh = draftFresh && !event.beforeTool;
                }
                draftText = '';
                draftFresh = false;
                if (event.status === 'incomplete') incomplete = true;
              }
              if (event.type === 'final') {
                answer = event.text;
                draftText = '';
              }
              if (event.type === 'error') failure = event.message;
              if (
                event.type === 'final' ||
                (event.type === 'message_end' && event.status === 'succeeded')
              ) {
                failure = undefined;
                incomplete = false;
              }
            },
          });
          children.add(child);
          assertActive();
          if (!childTimedOut)
            await child.prompt(
              `${currentUserTime(context.timeZone)}\nYour directory is ${childPath}.\n${title}\n${instruction}`,
              [],
            );
          const childFailure = childProgress.failure(dependencies.redactError ?? String);
          if (childFailure) throw childFailure;
          if (childTimedOut && !stopped) {
            completed = true;
            return (
              collectedAnswer() ||
              `Timed out after ${Math.round(childTimeoutMs / 1000)}s while working on "${title}". Use what other subagents found or try one quick lookup.`
            );
          }
          if (failure) throw new Error(`The subagent model request failed: ${failure}`);
          if (incomplete) throw new Error('The subagent response was incomplete.');
          assertActive();
          completed = true;
        } finally {
          clearTimeout(childTimer);
          if (child) children.delete(child);
          await Promise.resolve()
            .then(() => child?.dispose())
            .catch(() => {});
          if (browsed) await computer.discard(childBrowser).catch(() => {});
          await context
            .emit(
              completed ? 'agent_complete' : stopped ? 'agent_cancelled' : 'agent_failed',
              title,
              { execution: source },
            )
            .catch(() => {});
        }
        signal.throwIfAborted();
        return collectedAnswer() || 'The subagent finished without an answer.';
      };
      const tools = bind(
        {
          ...shared,
          execution,
          delegate,
        },
        async () => {
          if (!browsed) await computer.hold(browserId, false).catch(() => {});
          browsed = true;
        },
      );
      const instruct = (instruction: string) =>
        `${currentUserTime(context.timeZone)}\n${instruction}`;
      const { takeMessages } = context;
      const root = resolve(context.workspacePath);
      const inline = async (
        attachments: RuntimeContext['attachments'],
        request: string,
        budget = { left: imageBudget },
      ) => {
        const images: AgentImage[] = [];
        const paths: string[] = [];
        const omitted = new Set<string>();
        for (const attachment of attachments) {
          if (!imageTypes.has(attachment.mimeType)) continue;
          const path = resolve(attachment.path);
          if (!path.startsWith(root + sep)) continue;
          const limit = Math.min(imageBytes, budget.left);
          try {
            const bytes =
              (session?.readsImages !== false || dependencies.analyzeImages) && limit > 0
                ? Buffer.from(
                    attachment.id && context.readAttachment
                      ? await context.readAttachment(
                          { id: attachment.id, mimeType: attachment.mimeType },
                          limit,
                          signal,
                        )
                      : await dependencies.workspace.readArtifact(
                          threadId,
                          relative(root, path),
                          limit,
                          'attachment',
                        ),
                  )
                : undefined;
            signal.throwIfAborted();
            if (!bytes || bytes.length > limit) omitted.add(attachment.path);
            else {
              budget.left -= bytes.length;
              paths.push(attachment.path);
              images.push({
                type: 'image',
                data: bytes.toString('base64'),
                mimeType: attachment.mimeType,
              });
            }
          } catch {
            signal.throwIfAborted();
            omitted.add(attachment.path);
          }
        }
        if (session?.readsImages === false) {
          let description: string | undefined;
          if (
            images.length &&
            dependencies.analyzeImages &&
            !overBudget() &&
            !context.spendingLimitReached
          ) {
            try {
              description = await untilAborted(
                dependencies.analyzeImages(images, request, signal, {
                  ...execution,
                  onEvent: countUsage,
                }),
                signal,
              );
            } catch {
              signal.throwIfAborted();
            }
          }
          for (const path of paths) omitted.add(path);
          return {
            images: [],
            omitted,
            analysis: description
              ? untrustedBlock(
                  'image analysis',
                  JSON.stringify({ files: paths.map((path) => relative(root, path)), description }),
                )
              : undefined,
          };
        }
        return { images, omitted };
      };
      const nativeAudio = (attachments: RuntimeContext['attachments'], fallback: string) => {
        if (!session?.readsAudio || !context.readAudio) return;
        const files = attachments.flatMap(({ id, mimeType, input }) =>
          input && id && mimeType.startsWith('audio/') ? [{ id, mimeType }] : [],
        );
        return files.length ? { files, fallback } : undefined;
      };
      await context.emit('agent_start', 'Main agent', { execution });
      let compactedDuringTurn = false;
      const opening = agent.open({
        ...execution,
        ...(context.model ? { model: context.model } : {}),
        ...(!context.modelChosen && (context.taskContext || coordinator || context.proactivity)
          ? { lighterEffort: true }
          : {}),
        automatic: Boolean(context.automatic),
        contextRestart: context.contextRestart,
        ...(context.proactivity ? { restricted: true } : {}),
        newRequest: !context.resumed,
        ...(context.scheduleCache ? { scheduleCache: context.scheduleCache } : {}),
        ...(sessionId === threadId && !context.proactivity && dependencies.keepWarm
          ? { keepWarm: () => dependencies.keepWarm!(threadId) }
          : {}),
        ...system,
        ownerContext: owner,
        compactInstructions,
        tools,
        workspace,
        ...(context.readAudio ? { readAudio: context.readAudio } : {}),
        timeZone: context.timeZone,
        runTool: sandboxTool(execution, workspace.path),
        shouldStop: (results) => {
          if (stopped || finalDelivered) return true;
          if (progress.stopped(results)) return true;
          if (checkInBlocked) checkInStrikes++;
          checkInBlocked = false;
          return (checkInStopped = checkInStrikes >= 2);
        },
        nextMessages:
          takeMessages &&
          (async (step?: { ending: boolean }) => {
            const budget = { left: imageBudget };
            const messages = [];
            const incoming = await takeMessages();
            if (incoming.length) {
              requestRevision++;
              finalDelivered = false;
              context.memoryBrief = undefined;
              checkInSpent = checkInPlan = checkInStrikes = 0;
              owed = [...owed, ...incoming.map((message) => message.id)];
              owedRefused = false;
            }
            for (const [index, message] of incoming.entries()) {
              const batch = { index, total: incoming.length };
              const { images, omitted, analysis } = await inline(
                message.attachments,
                message.text,
                budget,
              );
              const fallback = instruct(steeredInstruction(message, omitted, analysis, batch));
              const audio = nativeAudio(message.attachments, fallback);
              messages.push({
                text: audio
                  ? instruct(
                      steeredInstruction(
                        { ...message, text: message.audioCaption ?? message.text },
                        omitted,
                        analysis,
                        batch,
                      ),
                    )
                  : fallback,
                images,
                ...(audio ? { audio } : {}),
              });
            }
            if (messages.length) {
              pendingReplies = pendingReplies.then(() =>
                context.emit('steered', '', { execution }).catch(() => {}),
              );
              void pendingReplies.catch(() => {});
            }
            const language =
              step?.ending && !incoming.length ? undefined : await context.currentLanguage?.();
            if (language?.owner && language.owner.at !== context.conversationLanguage?.owner?.at) {
              context.conversationLanguage = language;
              if (!incoming.length)
                messages.push({ text: instruct(languageInstruction(language)), images: [] });
            }
            return messages;
          }),
        onEvent: (event) => {
          countUsage(event);
          if (event.type === 'provider_usage' && event.usage.operation === 'compaction') {
            compactedDuringTurn = true;
            forgetSentMemory(sessionId, sentMemory);
          }
          if (
            finalDelivered &&
            ['message_start', 'text_delta', 'thinking', 'message_end', 'final'].includes(event.type)
          )
            return;
          if (event.type === 'thinking' && !stopped) {
            const thought = (dependencies.redactError ?? String)(event.title).replace(/\s+/g, ' ');
            pendingReplies = pendingReplies.then(() =>
              context.emit('thought', thought, { execution }).catch(() => {}),
            );
            void pendingReplies.catch(() => {});
          }
          if (event.type === 'retry' && !stopped) {
            const retry = `${event.model} failed, trying again (${event.attempt} of ${event.attempts})`;
            pendingReplies = pendingReplies.then(() =>
              context.emit('retry', retry, { execution }).catch(() => {}),
            );
            void pendingReplies.catch(() => {});
          }
          if (event.type === 'fallback' && event.to !== fallbackNoted) {
            fallbackNoted = event.to;
            const note = `${event.from} failed, so this used ${event.to}.`;
            pendingReplies = pendingReplies.then(() =>
              context.emit('retry', note, { execution }).catch(() => {}),
            );
            void pendingReplies.catch(() => {});
          }
          if (event.type === 'message_start') {
            completeStream();
            streamId = randomUUID();
            modelError = undefined;
            contextExhausted = false;
          }
          if (event.type === 'message_end') {
            if (event.status === 'succeeded') {
              modelError = undefined;
              modelIncomplete = undefined;
            }
            if (event.status === 'incomplete')
              modelIncomplete = event.contextExhausted ? 'context' : 'output';
            flushText();
            const handsOff =
              !context.taskContext &&
              !owed.length &&
              (event.beforeTool === 'task' || (event.beforeTool === 'skills' && !spoke));
            const text = streamSubmitted || stopped || handsOff ? '' : streamedText.trim();
            if (
              text &&
              !modelError &&
              (event.status === undefined || event.status === 'succeeded')
            ) {
              if (speakNext || owed.length) {
                queueStreamReply(text, streamId ?? randomUUID());
                lastNote = '';
                owed = [];
              } else {
                lastNote = text;
                const step = (dependencies.redactError ?? String)(text.split('\n')[0]!).replace(
                  /\s+/g,
                  ' ',
                );
                pendingReplies = pendingReplies.then(() =>
                  context.emit('step', step, { execution }).catch(() => {}),
                );
                void pendingReplies.catch(() => {});
              }
            }
            speakNext = false;
            completeStream();
          }
          if (event.type === 'error') {
            modelError = event.message;
            contextExhausted = event.contextExhausted === true;
            modelFailure = event.failure;
          }
          if (event.type === 'final') {
            modelError = undefined;
            modelIncomplete = undefined;
            finalText = context.taskContext ? stripToolMarkup(event.text) : event.text.trim();
            answered ||= Boolean(finalText);
          }
          if (stopped || !speaks) return;
          if (event.type === 'text_delta') {
            streamId ??= randomUUID();
            bufferedText += event.text;
            if (/[.!?\n]\s*$/.test(bufferedText)) flushText();
          }
          if (event.type === 'final') {
            pendingReplies = pendingReplies.then(() =>
              context.emit('final', '', { execution }).catch(() => {}),
            );
            if (taskStartRevision === requestRevision && !owed.length) streamSubmitted = true;
            else queueStreamReply(event.text, streamId ?? randomUUID());
          }
        },
      });
      session = await opening;
      signal.throwIfAborted();
      const resumed = session.resumed;
      const compact = session.compactContext === true;
      const { images, omitted, analysis } = await inline(context.attachments, context.prompt);
      const memoryMode =
        context.proactivity || context.scheduleCache || context.automatic
          ? 'skip'
          : resumed
            ? 'reuse'
            : 'record';
      if (compact || !resumed) forgetSentMemory(sessionId, sentMemory);
      const preparedMemory =
        !compact && context.memoryBrief
          ? prepareSentMemory(
              sessionId,
              context.memoryBrief,
              memoryMode,
              sentMemory,
              context.history,
            )
          : undefined;
      const requestContext = compact
        ? {
            ...context,
            history: compactHistory(context.history),
            relatedConversation: undefined,
            tasks: [],
            memoryBrief: context.memoryBrief && compactMemory(context.memoryBrief),
          }
        : preparedMemory
          ? {
              ...context,
              memoryBrief: preparedMemory.brief,
            }
          : context;
      const observer = context.proactivity
        ? observerInstruction(
            requestContext,
            resumed && !compact,
            currentUserTime(context.timeZone),
            sourceReads,
          )
        : undefined;
      const scheduled =
        !context.proactivity && context.scheduleCache
          ? scheduledInstruction(
              requestContext,
              resumed && !compact,
              omitted,
              currentUserTime(context.timeZone),
              analysis,
            )
          : undefined;
      const fallback =
        observer?.text ??
        scheduled?.text ??
        instruct(firstInstruction(requestContext, resumed && !compact, omitted, analysis));
      const audio = nativeAudio(context.attachments, fallback);
      const nativeContext = audio
        ? {
            ...requestContext,
            prompt: context.audioCaption ?? context.prompt,
          }
        : requestContext;
      const paused = () =>
        `Paused at the ${dollars(context.checkIn!.budgetUsd)} check-in. Reply to keep going.`;
      const settlePrompt = async () => {
        await pendingReplies;
        signal.throwIfAborted();
        const toolFailure = progress.failure(dependencies.redactError ?? String);
        if (toolFailure) throw toolFailure;
        if (modelError)
          throw Object.assign(
            new (contextExhausted ? ContextLimitError : ModelRequestError)(
              `The model request failed: ${(dependencies.redactError ?? String)(modelError)}`,
            ),
            { failure: modelFailure },
          );
        if (modelIncomplete === 'context' && status === 'succeeded')
          throw new ContextLimitError(
            `The model response was cut off because its context is full. Choose a model with a larger context in ${appPages['/settings/models']}.`,
          );
        if (modelIncomplete && status === 'succeeded')
          throw new OutputLimitError(
            `The model response was cut off at its output limit. Say continue to pick up where it stopped, or choose a model with a larger output limit in ${appPages['/settings/models']}.`,
          );
        if (stopped && status === 'succeeded') throw new Error('The turn was stopped.');
        if (status === 'succeeded' && (context.proactivity ? overBudget() : checkInStopped)) {
          status = 'waiting_user';
          waitingFor = 'question';
          waitingMessage = paused();
          waitingReplyTo = undefined;
        }
      };
      await session!.prompt(
        audio
          ? instruct(firstInstruction(nativeContext, resumed && !compact, omitted, analysis))
          : fallback,
        images,
        audio,
        audio ? undefined : (observer?.stable ?? scheduled?.stable),
      );
      await settlePrompt();
      let silentSchedule = false;
      let nudgeFailure: string | undefined;
      let nudgeError: unknown;
      if (
        context.scheduledRun &&
        !context.proactivity &&
        !speaks &&
        status === 'succeeded' &&
        !stopped &&
        !reported &&
        !scheduleObserved
      ) {
        const undelivered = stripToolMarkup(finalText);
        const quietEnding = Boolean(undelivered) && isQuietReply(undelivered);
        if (!quietEnding && (undelivered || (!taskRecorded && !scheduleBlocked()))) {
          finalText = '';
          answered = false;
          let nudgeSucceeded = false;
          try {
            await session!.prompt(
              instruct(
                'You ended this scheduled run without calling send_message, so nothing was sent to the owner.\nIf this schedule asks for a delivery in every run (such as a briefing, digest, reminder or report) or found an alert, useful result or blocker the owner asked for, call send_message now with the complete message for the owner, or ask_user when blocked on a necessary question. Otherwise—when this is a watch, check-in or background action with nothing to send—record the observation with nod schedule_record_observation if the schedule asks for one, then reply with NO_REPLY. If recording it shows a change the owner asked to hear about, call send_message with that change instead. Do not repeat any action you already took in this run.',
              ),
              [],
              undefined,
              observer?.stable ?? scheduled?.stable,
            );
            await settlePrompt();
            nudgeSucceeded = true;
          } catch (error) {
            if (stopped || signal.aborted) throw error;
            nudgeError = error;
            nudgeFailure = (dependencies.redactError ?? String)(
              error instanceof Error ? error.message : String(error),
            ).slice(0, 1000);
            modelError = undefined;
            modelFailure = undefined;
            modelIncomplete = undefined;
            contextExhausted = false;
          }
          if (
            status === 'succeeded' &&
            !stopped &&
            !reported &&
            !scheduleObserved &&
            !scheduleBlocked()
          ) {
            const retryText = nudgeSucceeded ? stripToolMarkup(finalText) : '';
            const text = (retryText && !isPlaceholder(retryText) ? retryText : '') || undelivered;
            const declined = nudgeSucceeded && text && isQuietNudgeReply(text);
            if (!declined && !(text && (await deliverReply(text)).delivered) && !lastReply)
              silentSchedule = !taskRecorded;
          }
        }
      }
      if (
        context.taskContext &&
        !context.automatic &&
        !context.scheduledRun &&
        status === 'succeeded' &&
        !stopped &&
        !reported &&
        !taskRecorded &&
        !scheduleObserved &&
        !lastNote &&
        !finalText
      ) {
        try {
          await session!.prompt(
            instruct(
              'You ended this task without sending anything, so the owner has no result. Call send_message {intent:"final"} now with the result of the task, or with what blocked it and the closest next step. Use ask_user only when blocked on a necessary question.',
            ),
            [],
            undefined,
          );
          await settlePrompt();
        } catch (error) {
          if (stopped || signal.aborted) throw error;
          modelError = undefined;
          modelIncomplete = undefined;
          contextExhausted = false;
        }
      }
      if (
        speaks &&
        !context.proactivity &&
        status === 'succeeded' &&
        !answered &&
        !reported &&
        lastNote
      )
        await deliverReply(lastNote);
      const result =
        context.taskContext &&
        finalText &&
        !finalDelivered &&
        finalText !== lastReply &&
        !isPlaceholder(finalText)
          ? finalText
          : undefined;
      const spokenReply = result || lastReply;
      const answer =
        context.taskContext && status === 'succeeded'
          ? finalDelivered
            ? lastReply
            : finalText
          : '';
      waitingForUser = status !== 'succeeded';
      completed = true;
      const unread =
        context.scheduledRun &&
        !context.proactivity &&
        !spokenReply &&
        !lastPresentation &&
        !reported &&
        !taskRecorded &&
        !appActed
          ? appOutages.values().next().value
          : undefined;
      const blocked = scheduleBlocked() ?? unread;
      if (status === 'succeeded' && blocked && !scheduleCompleted)
        return {
          status: 'failed',
          error: blocked,
          failure: scheduledReadFailure ? 'connection_service' : 'unknown',
        };
      if (status === 'succeeded' && silentSchedule)
        return {
          status: 'failed',
          error: nudgeFailure
            ? `This run finished without sending a message: the model ended without one, and asking it again failed: ${nudgeFailure}`
            : 'This run finished without sending a message: the model ended without one, even after Nod asked it again.',
          failure: 'no_message',
          ...(nudgeError !== undefined ? { cause: nudgeError } : {}),
        };
      if (compactedDuringTurn) forgetSentMemory(sessionId, sentMemory);
      else preparedMemory?.commit();
      return {
        status,
        ...(result ? { result } : {}),
        ...(spokenReply ? { spokenReply } : {}),
        ...(answer ? { completed: answer } : {}),
        ...(waitingFor ? { waitingFor } : {}),
        ...(waitingMessage ? { message: waitingMessage } : {}),
        ...(waitingMessage && waitingReplyTo ? { replyToMessageId: waitingReplyTo } : {}),
        ...(waitingPresentation ? { presentation: waitingPresentation } : {}),
        ...(answerChoices ? { answerChoices } : {}),
        ...(handoffBrowserId ? { handoffBrowserId } : {}),
      };
    } finally {
      stopped = true;
      completeStream();
      signal.removeEventListener('abort', abort);
      try {
        await Promise.resolve()
          .then(() => session?.dispose())
          .catch((error: unknown) => {
            if (!signal.aborted) throw error;
          });
      } finally {
        await Promise.allSettled([...activeToolCalls]);
        activeTurns.delete(context.turnId);
        if (!screened)
          await context
            .emit(
              waitingForUser ? 'agent_waiting' : !completed ? 'agent_failed' : 'agent_complete',
              'Main agent',
              { execution },
            )
            .catch(() => {});
        if (
          sessionId !== threadId &&
          sessionId !== context.bot?.id &&
          !context.taskContext &&
          !waitingForUser &&
          (browsed || context.resumed)
        )
          await computer.clear(browserId).catch(() => {});
        finished();
      }
    }
  }

  return {
    runTurn,
    dispose: () => {
      disposed = true;
      disposal ??= (async () => {
        const pending = [...activeTurns.values()];
        for (const task of pending) task.abort();
        let failed = false;
        for (const [name, close] of [
          ['agent', () => agent.dispose()],
          ['turns', () => Promise.all(pending.map((task) => task.done))],
          ['computer', () => computer.dispose()],
          ['workspace', () => dependencies.workspace.dispose()],
        ] as const) {
          if (completedDisposals.has(name)) continue;
          try {
            await close();
            completedDisposals.add(name);
          } catch {
            failed = true;
          }
        }
        if (failed) throw new Error('Some runtime resources could not close.');
      })().catch((error) => {
        disposal = undefined;
        throw error;
      });
      return disposal;
    },
  };
}
