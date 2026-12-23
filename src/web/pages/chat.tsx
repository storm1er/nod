import i18n from '../lib/i18n';
import { useTranslation } from 'react-i18next';
import { Tooltip } from '../ui/tooltip';
const ResetChat = lazy(() =>
  import('../components/reset-chat').then((m) => ({ default: m.ResetChat })),
);
import {
  Fragment,
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type SetStateAction,
} from 'react';
import { createPortal, flushSync } from 'react-dom';
import { ArrowDown, Check, CornerUpLeft, LoaderCircle, Repeat, Route } from '../ui/common-icons';
import { readUiPreference, writeUiPreference } from '../lib/ui-preferences';

const TraceDrawer = lazy(() =>
  import('../components/trace-drawer').then((m) => ({ default: m.TraceDrawer })),
);
import type {
  Activity,
  AppState,
  Artifact,
  Connection,
  Message,
  MessageHistoryPage,
  SubmitMessageResponse,
  Task,
} from '../../shared/contracts';
import { useTaskHeadline } from '../lib/task-status';
import type { SuggestedTask, TaskSuggestions } from '../../shared/onboarding';
import type { TrustView } from '../../shared/trust';
import { describeModelFailure } from '../../shared/model-quota';
import { choiceAnswerText } from '../../shared/answer-text';
import type { QuestionAnswer } from '../../shared/answer-choices';
import { integrationMetadata, integrationServices } from '../../shared/integrations';
import { senderApps } from '../../shared/sender-apps';
import { reconnectable } from '../../shared/onboarding';
import { SignInActions, signInIssue } from '../components/connect-row';
import { useAppSignIn } from '../hooks/use-app-sign-in';
import { navigate } from '../lib/navigation';
import { usePresentations } from '../hooks/use-presentations';
import { classifyVerificationReply, securityCodeIn } from '../../shared/verification-code';
import { ChatTools } from '../components/chat-tools';
import { ServiceLogo } from '../components/service-logo';
import { Composer, type ComposerHandle, type ComposerSendResult } from '../components/composer';
import type { Bot } from '../lib/bots';
import { usePanel } from '../components/bots';
import { AnswerChoices, MessageBubble, type MessageWork } from '../components/message';
import { conversationFiles, reuseFile } from '../components/attachment-files';
import { ArtifactWorkspace } from '../components/artifact-workspace';
import { PrivateEntryWorkspace } from '../components/private-entry';
const PhoneOfferCard = lazy(() =>
  import('../components/phone-offer').then((m) => ({ default: m.PhoneOfferCard })),
);
import { BrandMark } from '../components/brand';
import { BotAvatar, NodAvatar } from '../components/bot-avatar';
import { FeedbackLauncher } from '../components/feedback-discovery';
import { Button, Notice } from '../ui/ui';
import type { ModelSelection } from '../../shared/models';
import { desktopSettingsAvailable } from '../lib/desktop';
import { usePageData } from '../hooks/use-page-data';
import { api, apiResponse, ApiError, errorMessage, post, responseError } from '../lib/api';
import { analyticsForCurrentSession, captureAnalytics } from '../lib/analytics';
import {
  collapseScreenshotMessages,
  mergeMessages,
  messagesAreGrouped,
  suggestedTaskStatus,
} from '../lib/chat-messages';
import { formatDayLabel, isSameDay, useDateFormat } from '../lib/date-format';
import { Rise, prefersReducedMotion } from '../ui/motion';
import { LiveLine } from '../components/live-line';
const TaskChip = lazy(() =>
  import('../components/task-stack').then((m) => ({ default: m.TaskChip })),
);
import { recordingSource } from '../lib/recording';
import { money } from '../lib/money';
import type { ImagePreview } from '../components/attachment-images';

import { ownedArtifactUrl } from '../lib/attachment-url';
import {
  hasUnreadHistory,
  loadUnreadChatBoundary,
  unreadChatMessageIds,
  type ChatReadCursor,
} from '../lib/chat-unread';
import './chat.css';
import '../components/schedule-ideas.css';

type ComposerReply = NonNullable<Message['replyTo']> & { answerQuestion?: true; from?: string };
type UnreadVisit = {
  ownerId: string;
  threadId: string;
  chatClearedAt: string | null;
  cursor: ChatReadCursor | null;
  messages: Message[];
  hasEarlier: boolean;
};

function verificationFailure(
  status: SubmitMessageResponse['verificationStatus'],
  ambiguous: boolean,
) {
  if (ambiguous) return i18n.t('chat.paymentAmbiguous');
  if (status === 'unavailable') return i18n.t('chat.paymentUnconfirmed');
  return i18n.t('chat.codeUnconfirmed');
}
function scrollBehavior(): ScrollBehavior {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth';
}
function scrollPosition(element: HTMLElement | null) {
  const viewport = element?.getBoundingClientRect();
  const anchor =
    element &&
    Array.from(element.querySelectorAll<HTMLElement>('[data-message-id]')).find(
      (message) => message.getBoundingClientRect().bottom > viewport!.top,
    );
  return {
    top: element?.scrollTop ?? 0,
    id: anchor?.dataset.messageId,
    offset: anchor && viewport ? anchor.getBoundingClientRect().top - viewport.top : 0,
  };
}
function restoreScrollPosition(element: HTMLElement, position: ReturnType<typeof scrollPosition>) {
  const anchor = Array.from(element.querySelectorAll<HTMLElement>('[data-message-id]')).find(
    (message) => message.dataset.messageId === position.id,
  );
  if (anchor)
    element.scrollTop +=
      anchor.getBoundingClientRect().top - element.getBoundingClientRect().top - position.offset;
  else element.scrollTop = position.top;
}
function positionInView(element: HTMLElement, position: ReturnType<typeof scrollPosition>) {
  const anchor = Array.from(element.querySelectorAll<HTMLElement>('[data-message-id]')).find(
    (message) => message.dataset.messageId === position.id,
  );
  if (!anchor) return Math.abs(element.scrollTop - position.top) < element.clientHeight / 2;
  const viewport = element.getBoundingClientRect();
  const rect = anchor.getBoundingClientRect();
  return rect.bottom > viewport.top && rect.top < viewport.bottom;
}
function atOrBefore(
  message: Pick<Message, 'id' | 'createdAt'>,
  boundary: Pick<Message, 'id' | 'createdAt'>,
) {
  const difference = Date.parse(message.createdAt) - Date.parse(boundary.createdAt);
  return difference < 0 || (difference === 0 && message.id <= boundary.id);
}
function Welcome() {
  return (
    <div className="welcome">
      <NodAvatar size="xl" ground pokeable paused />
      <h2>{i18n.t('chat.skeletonWelcome')}</h2>
    </div>
  );
}
const asksYou = (task: Task) => task.status === 'needs_you' || task.status === 'failed';
const askWords = (task: Task) =>
  task.status === 'failed'
    ? i18n.t('chat.taskFailed', { title: task.title })
    : i18n.t('chat.taskNeedsYou', { title: task.title });

function openTask(task: Task, botId?: string) {
  const opened = !window.dispatchEvent(
    new CustomEvent('nod:open-task', { detail: { taskId: task.id }, cancelable: true }),
  );
  if (!opened && task.messageId)
    window.dispatchEvent(
      new CustomEvent('nod:focus-message', {
        detail: { messageId: task.messageId, taskId: task.id, ...(botId ? { botId } : {}) },
      }),
    );
}

function TaskBadge({ tasks }: { tasks: Task[] }) {
  const panel = usePanel();
  const asking = tasks.find(asksYou);
  const words = asking
    ? askWords(asking)
    : tasks.length === 1
      ? i18n.t('chat.taskRunning', { title: tasks[0]!.title })
      : i18n.t('chat.tasksRunning', { count: tasks.length });
  return (
    <Tooltip content={words}>
      <button
        type="button"
        className="working-badge"
        data-needs={asking ? true : undefined}
        aria-label={i18n.t('chat.showTasksAria', { words })}
        aria-expanded={panel.shown}
        aria-controls="bot-panel"
        onClick={panel.toggle}
      >
        {asking ? '?' : tasks.length}
      </button>
    </Tooltip>
  );
}

function WorkingAvatar({ chat, tasks = [] }: { chat?: Bot; tasks?: Task[] }) {
  return (
    <span className="working-avatar">
      {chat ? (
        <BotAvatar name={chat.name} avatar={chat.avatar} size="md" state="thinking" />
      ) : (
        <NodAvatar size="md" state="thinking" />
      )}
      {tasks.length > 0 && (
        <TaskBadge key={tasks.map((task) => `${task.id}:${asksYou(task)}`).join()} tasks={tasks} />
      )}
    </span>
  );
}

function TaskLine({ task, item, bot }: { task: Task; item?: Activity; bot?: Bot }) {
  const headline = useTaskHeadline();
  const asking = asksYou(task);
  const step = asking ? headline(task) : item?.step || task.now;
  return (
    <Tooltip content={i18n.t('chat.goToTask')}>
      <button
        type="button"
        className={`working-task${asking ? '' : ' live-line-current'}`}
        data-needs={asking ? true : undefined}
        onClick={() => openTask(task, bot?.id)}
      >
        <span className="working-task-title">{asking ? askWords(task) : task.title}</span>
        {step && <span className="working-task-step"> · {step}</span>}
      </button>
    </Tooltip>
  );
}

function Working({
  bot,
  items = [],
  tasks = [],
  label,
  sending = false,
  writing = false,
  quiet = true,
}: {
  bot?: Bot;
  items?: Activity[];
  tasks?: Task[];
  label?: string;
  sending?: boolean;
  writing?: boolean;
  quiet?: boolean;
}) {
  const found = items.find((item) => !item.background && !item.taskId);
  const chat = found?.doing === 'queued' ? undefined : found;
  const thinking = !writing && (Boolean(found) || sending);
  const receipt = items.some((item) => !item.background && !item.taskId && item.received)
    ? i18n.t('liveLine.gotMessage')
    : null;
  const lead = tasks[0];
  if (!thinking && !label && !receipt && !writing && lead)
    return (
      <div className="thinking">
        <WorkingAvatar chat={bot} tasks={tasks.slice(1)} />
        <div className="working-details">
          <div className="working-text">
            <TaskLine task={lead} item={items.find((item) => item.taskId === lead.id)} bot={bot} />
          </div>
        </div>
      </div>
    );
  if (!thinking && !label && !receipt && !found) return null;
  return (
    <div className="thinking" hidden={!thinking && !label && !receipt}>
      <WorkingAvatar chat={bot} tasks={tasks} />
      <div className="working-details">
        <div className="working-text">
          <div hidden={!thinking}>
            <LiveLine item={chat} quiet={quiet && thinking} clipped />
          </div>
          {!thinking && (
            <span className="live-line-current" role="status">
              {label ?? receipt}
            </span>
          )}
        </div>
        {thinking && receipt && (
          <span className="working-receipt" role="status">
            {receipt}
          </span>
        )}
      </div>
    </div>
  );
}

function SenderOffer({ apps, standalone }: { apps: string[]; standalone?: boolean }) {
  const { t } = useTranslation('common');
  const connections = usePageData<Connection[]>('/api/apps');
  const catalog = usePageData<Connection[]>('/api/apps/catalog');
  const signIn = useAppSignIn({
    entry: 'suggestions',
    connection: (slug) => connections.data?.find((item) => item.slug === slug),
    name: (slug) => senderApps[slug]?.name ?? slug,
    onSettled: () => void connections.refresh(),
    onSetup: (url) => navigate(url),
  });
  const offered = connections.data
    ? apps
        .filter(
          (slug) =>
            Object.hasOwn(senderApps, slug) &&
            catalog.data?.some((entry) => entry.slug === slug) &&
            !connections.data!.some(
              (entry) =>
                entry.slug === slug && entry.status === 'connected' && !entry.reconnectRequired,
            ),
        )
        .slice(0, 3)
    : [];
  if (!offered.length)
    return standalone ? null : <p className="task-bubble">{t('senderApps.moreIdeas')}</p>;
  const start = (slug: string) =>
    void signIn.connect({
      service: slug,
      connectionId: connections.data?.find((item) => item.slug === slug && reconnectable(item))
        ?.connectionId,
    });
  const issue = signInIssue(signIn) || signIn.error;
  const content = (
    <>
      <p className="task-bubble">
        {!standalone && `${t('senderApps.moreIdeas')} `}
        {t('senderApps.emailFromLead')}{' '}
        {offered.map((slug, index) => (
          <Fragment key={slug}>
            {index > 0 &&
              (index === offered.length - 1 ? t('senderApps.joinAnd') : t('senderApps.joinComma'))}
            <button
              type="button"
              className="sender-app"
              aria-label={t('presentation.connectAria', {
                action: t('settings:apps.connect'),
                name: senderApps[slug]!.name,
              })}
              disabled={Boolean(signIn.pending)}
              onClick={() => start(slug)}
            >
              <ServiceLogo
                slug={slug}
                logoUrl={catalog.data?.find((entry) => entry.slug === slug)?.logoUrl}
                size={14}
              />
              {senderApps[slug]!.name}
            </button>
          </Fragment>
        ))}
        . {t('senderApps.offerClose', { count: offered.length })}
      </p>
      {signIn.pending && signIn.service && (
        <SignInActions signIn={signIn} onRestart={() => start(signIn.service!)} />
      )}
      {issue && (
        <p className="sender-offer-issue" role="alert">
          {issue}
        </p>
      )}
    </>
  );
  return standalone ? (
    <article className="message message-assistant message-grouped" aria-label="Nod">
      <div className="task-suggestions">{content}</div>
    </article>
  ) : (
    content
  );
}

const helperQuestion = () => i18n.t('chat.helperQuestion');

function HelperChoices({
  id,
  grouped,
  speakerName = 'Nod',
  suggestions,
  answered,
  disabled,
  onPick,
}: {
  id: string;
  grouped: boolean;
  speakerName?: string;
  suggestions: TaskSuggestions;
  answered: boolean;
  disabled: boolean;
  onPick(text: string, position: number): Promise<boolean>;
}) {
  const choices = {
    multiple: false,
    options: suggestions.tasks.map((task) => ({ id: task.id, label: task.title })),
  };
  return (
    <article
      className={`message message-assistant${grouped ? ' message-grouped' : ''}`}
      aria-label={speakerName}
      data-message-id={id}
      tabIndex={-1}
    >
      <div className="task-suggestions">
        <p className="task-bubble">{suggestions.intro}</p>
        {!answered && (
          <AnswerChoices
            choices={choices}
            question={{ id, text: helperQuestion() }}
            title={helperQuestion()}
            disabled={disabled}
            track={false}
            onAnswer={(text, selection) =>
              onPick(
                text,
                'choiceIds' in selection
                  ? choices.options.findIndex((option) => option.id === selection.choiceIds[0])
                  : -1,
              )
            }
          />
        )}
      </div>
    </article>
  );
}

function TaskCards({
  id,
  grouped,
  suggestions,
  connections,
  status,
  disabled,
  onStart,
}: {
  id: string;
  grouped: boolean;
  suggestions: TaskSuggestions;
  connections: Connection[];
  status(task: SuggestedTask): 'idle' | 'working' | 'needs_you' | 'waiting' | 'sent' | 'done';
  disabled: boolean;
  onStart(task: SuggestedTask, position: number): void;
}) {
  const { t } = useTranslation('common');
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const frame = requestAnimationFrame(() => setShown(true));
    return () => cancelAnimationFrame(frame);
  }, []);
  const card = (task: SuggestedTask, index: number) => {
    const state = status(task);
    const connection = connections.find((entry) => entry.slug === task.source);
    const label =
      state === 'working'
        ? t('chat.statusOnIt')
        : state === 'needs_you'
          ? t('chat.statusWaitingForYou')
          : state === 'waiting'
            ? t('chat.statusWaiting')
            : state === 'sent'
              ? t('chat.statusRequestSent')
              : task.kind === 'ongoing'
                ? t('chat.statusSetUp')
                : t('chat.statusDone');
    return (
      <Rise key={task.id} show={shown} index={index} className="task-card-rise">
        <button
          type="button"
          className="task-card"
          data-state={state}
          disabled={disabled || state !== 'idle'}
          onClick={() => onStart(task, suggestions.tasks.indexOf(task))}
        >
          <span className="task-title">{task.title}</span>
          {(task.source !== 'web' || task.kind === 'ongoing' || state !== 'idle') && (
            <span className="task-meta">
              {task.source !== 'web' && (
                <Tooltip
                  content={
                    task.source === 'telegram'
                      ? 'Telegram'
                      : integrationMetadata(task.source, connection).name
                  }
                >
                  <span className="task-card-logo">
                    <ServiceLogo
                      slug={task.source}
                      logoUrl={
                        task.source === 'telegram' ? '/logos/telegram.svg' : connection?.logoUrl
                      }
                      connectionId={connection?.connectionId}
                      size={16}
                    />
                    <span className="sr-only">
                      {task.source === 'telegram'
                        ? 'Telegram'
                        : integrationMetadata(task.source, connection).name}
                    </span>
                  </span>
                </Tooltip>
              )}
              {task.source !== 'web' && task.kind === 'ongoing' && (
                <span className="task-dot" aria-hidden="true" />
              )}
              {task.kind === 'ongoing' && (
                <>
                  <Repeat size={12} aria-hidden="true" />
                  {t('chat.repeats')}
                </>
              )}
              {state !== 'idle' && (
                <>
                  {(task.source !== 'web' || task.kind === 'ongoing') && (
                    <span className="task-dot" aria-hidden="true" />
                  )}
                  <span className="task-state">
                    {state === 'working' ? (
                      <LoaderCircle size={12} className="spin" aria-hidden="true" />
                    ) : state === 'done' || state === 'sent' ? (
                      <Check size={12} aria-hidden="true" />
                    ) : null}
                    {label}
                  </span>
                </>
              )}
            </span>
          )}
        </button>
        <span className="sr-only" aria-live="polite">
          {state === 'idle' ? '' : `${task.title}: ${label}`}
        </span>
      </Rise>
    );
  };
  return (
    <article
      className={`message message-assistant${grouped ? ' message-grouped' : ''}`}
      aria-label="Nod"
      data-message-id={id}
      tabIndex={-1}
    >
      <div className="task-suggestions">
        <p className="task-bubble">{suggestions.intro}</p>
        <div className="task-cards">{suggestions.tasks.map(card)}</div>
        <Rise show={shown} index={suggestions.tasks.length} className="task-follow-up">
          {suggestions.apps?.length ? (
            <SenderOffer apps={suggestions.apps} />
          ) : (
            <p className="task-bubble">{t('senderApps.moreIdeas')}</p>
          )}
        </Rise>
      </div>
    </article>
  );
}
type MessageRowActions = {
  stopTask(taskId: string): Promise<void>;
  retry(message: Message): void;
  recover(useAlternative: boolean): void;
  choose(message: Message, value: string): Promise<boolean>;
  answer(message: Message, value: string, answer: QuestionAnswer): Promise<boolean | 'unavailable'>;
  dismiss(message: Message): Promise<boolean>;
  approve(message: Message, approved: boolean, label: string): Promise<boolean | 'unavailable'>;
  pass(message: Message): Promise<{ botId: string; alreadySent: boolean }>;
  reply(message: Message, quote?: string): void;
  openTask(taskId: string, messageId: string): void;
};

const MemoizedMessageRow = memo(function MemoizedMessageRow({
  message,
  speakerName,
  replyFrom,
  workTitle,
  workStatus,
  workDone,
  workLive,
  workTaskId,
  workTaskMessageId,
  startedTasks,
  startedRunning,
  startedAnswerId,
  approvalTaskId,
  taskStopped,
  answersDisabled,
  canRetry,
  recovery,
  chosenText,
  canChoose,
  canPass,
  canReply,
  codeRequest,
  pendingAudio,
  handoffPaused,
  connectedAppIds,
  arriving,
  grouped,
  handoff,
  actionsRef,
}: {
  message: Message;
  speakerName?: string;
  replyFrom?: string;
  workTitle?: string;
  workStatus?: MessageWork['status'];
  workDone?: boolean;
  workLive?: Activity;
  workTaskId?: string;
  workTaskMessageId?: string;
  startedTasks?: Task[];
  startedRunning?: string;
  startedAnswerId?: string;
  approvalTaskId?: string;
  taskStopped: boolean;
  answersDisabled: boolean;
  canRetry: boolean;
  recovery?: { tryAgain: boolean; alternative?: string; disabled: boolean };
  chosenText?: string;
  canChoose: boolean;
  canPass: boolean;
  canReply: boolean;
  codeRequest: boolean;
  pendingAudio?: ImagePreview;
  handoffPaused: boolean;
  connectedAppIds?: ReadonlySet<string>;
  arriving: boolean;
  grouped: boolean;
  handoff: boolean;
  actionsRef: { current: MessageRowActions };
}) {
  const work: MessageWork | undefined =
    workTitle && workStatus
      ? {
          title: workTitle,
          status: workStatus,
          ...(workDone ? { done: true } : {}),
          live: workLive,
          ...(workTaskId && workTaskMessageId
            ? {
                onOpen: () => actionsRef.current.openTask(workTaskId, workTaskMessageId),
              }
            : {}),
        }
      : undefined;
  return (
    <MessageBubble
      message={message}
      speakerName={speakerName}
      replyFrom={replyFrom}
      work={work}
      task={startedTasks?.map((task, index) => (
        <Suspense key={task.id} fallback={null}>
          <TaskChip
            task={task}
            running={startedRunning?.[index] === '1'}
            answerId={task.delegation?.parentId ? undefined : startedAnswerId}
          />
        </Suspense>
      ))}
      onStopTask={approvalTaskId ? () => actionsRef.current.stopTask(approvalTaskId) : undefined}
      taskStopped={taskStopped}
      answersDisabled={answersDisabled}
      onRetry={canRetry ? () => actionsRef.current.retry(message) : undefined}
      modelRecovery={
        recovery
          ? {
              ...(recovery.tryAgain ? { tryAgain: () => actionsRef.current.recover(false) } : {}),
              ...(recovery.alternative
                ? {
                    alternative: {
                      label: recovery.alternative,
                      use: () => actionsRef.current.recover(true),
                    },
                  }
                : {}),
              disabled: recovery.disabled,
            }
          : undefined
      }
      chosenText={chosenText}
      onChoose={canChoose ? (value) => actionsRef.current.choose(message, value) : undefined}
      onPass={canPass ? () => actionsRef.current.pass(message) : undefined}
      onAnswer={(value, answer) => actionsRef.current.answer(message, value, answer)}
      onDismiss={() => actionsRef.current.dismiss(message)}
      onApprove={
        message.approval
          ? (approved, label) => actionsRef.current.approve(message, approved, label)
          : undefined
      }
      codeRequest={codeRequest}
      pendingAudio={pendingAudio}
      handoffPaused={handoffPaused}
      connectedAppIds={connectedAppIds}
      streaming={false}
      arriving={arriving}
      grouped={grouped}
      handoff={handoff}
      onReply={canReply ? (quote) => actionsRef.current.reply(message, quote) : undefined}
    />
  );
});

function ChatComposer({
  ready,
  modelReady,
  onEdit,
  ...props
}: Omit<ComponentProps<typeof Composer>, 'text' | 'setText'> & {
  modelReady: boolean;
  onEdit?(): void;
}) {
  const [text, setText] = useState('');
  return (
    <Composer
      {...props}
      ready={ready && (modelReady || text.trim().toLowerCase() === '/clear')}
      text={text}
      setText={(value) => {
        setText(value);
        onEdit?.();
      }}
    />
  );
}

export function Chat({
  ownerId,
  state,
  streams,
  connected = true,
  refresh,
  initialFocusMessageId,
  toolbarActions,
  visible = true,
  covered = false,
  readCursor,
  readUnavailable = false,
  onReadLatest,
  requestedMessage,
  onRequestHandled,
  requestedAttachment,
  onAttachmentHandled,
  onFeedback,
  onDismissFeedbackDiscovery,
  onReturnToMemory,
  chat,
  turnTraces = false,
  onReset,
}: {
  chat?: Bot;
  turnTraces?: boolean;
  onReset?(threadId: string): Promise<unknown>;
  ownerId: string;
  state: AppState;
  streams: Record<string, string>;
  connected?: boolean;
  refresh(): Promise<void>;
  initialFocusMessageId?: string;
  toolbarActions?: HTMLElement | null;
  visible?: boolean;
  covered?: boolean;
  readCursor?: ChatReadCursor | null;
  readUnavailable?: boolean;
  onReadLatest?(threadId: string): void;
  requestedMessage?: { id: string; text: string };
  onRequestHandled?(id: string): void;
  requestedAttachment?: { id: string; artifact: Artifact };
  onAttachmentHandled?(id: string): void;
  onFeedback?(): void;
  onDismissFeedbackDiscovery?(): void;
  onReturnToMemory?(): void;
}) {
  const { t } = useTranslation('common');
  const dateFormat = useDateFormat();
  const messagesUrl = chat ? `/api/bots/${chat.id}/messages` : '/api/messages';
  const aroundScope = chat ? `?botId=${chat.id}` : '';
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const [traceOpen, setTraceOpen] = useState(() => readUiPreference('nod.trace-open') === 'true');
  const tracing = turnTraces && traceOpen;
  function toggleTrace(open: boolean) {
    setTraceOpen(open);
    writeUiPreference('nod.trace-open', String(open));
  }
  const { data: connections } = usePageData<Connection[]>('/api/apps');
  const { data: trust, refresh: refreshTrust } = usePageData<TrustView>('/api/trust');
  const trustRefreshKey = state.turns.map((turn) => `${turn.id}:${turn.status}`).join(',');
  const spendingPaused = trust?.limit?.reached === true;
  const modelSetup = (
    <div className="welcome model-setup">
      <BrandMark />
      <h2>
        {state.configuration.modelReconnect
          ? t('chat.reconnectModel')
          : t('chat.chooseModelToStart')}
      </h2>
      <Button variant="outline" render={<a href="/settings/models" />}>
        {t('openPage', { name: t('settings:sections.models') })}
      </Button>
    </div>
  );
  useEffect(() => {
    void refreshTrust();
    if (!spendingPaused) return;
    const timer = window.setInterval(() => void refreshTrust(), 60_000);
    return () => window.clearInterval(timer);
  }, [refreshTrust, spendingPaused, trustRefreshKey]);
  const connectedAppIds = useMemo(
    () =>
      new Set(
        connections
          ?.filter((connection) => connection.status === 'connected')
          .flatMap(
            (connection) => connection.accessPaths?.map((path) => path.id) ?? [connection.slug],
          ) ?? [],
      ),
    [connections],
  );
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [recovering, setRecovering] = useState(false);
  const [recovered, setRecovered] = useState<string>();
  const [connectionNotice, setConnectionNotice] = useState<{
    text: string;
    kind: 'success' | 'error';
  } | null>(null);
  const [replyTo, setReplyTo] = useState<ComposerReply | null | undefined>(null);
  const [replyNotice, setReplyNotice] = useState('');
  const [unavailableQuestions, setUnavailableQuestions] = useState<ReadonlySet<string>>(new Set());
  const taskReply = useRef<string | null>(null);
  const [focusTarget, setFocusTarget] = useState<{
    id: string;
    pages: number;
    taskId?: string;
  } | null>(() => (initialFocusMessageId ? { id: initialFocusMessageId, pages: 0 } : null));
  const [optimistic, setOptimistic] = useState<
    Array<{ threadId: string; message: Message; audio?: ImagePreview }>
  >([]);
  const audioPreviews = useRef(new Map<string, string>());
  const [stopping, setStopping] = useState(false);
  const composer = useRef<ComposerHandle>(null);
  const emptyChat = Boolean(chat) && state.messages.length === 0;
  useEffect(() => {
    if (emptyChat) requestAnimationFrame(() => composer.current?.focus());
  }, [chat?.id, emptyChat]);
  useEffect(() => {
    const focus = (event: Event) => {
      if (!visibleRef.current || !composer.current) return;
      event.preventDefault();
      composer.current.focus();
    };
    window.addEventListener('nod:focus-composer', focus);
    return () => window.removeEventListener('nod:focus-composer', focus);
  }, []);
  const sendQueue = useRef(Promise.resolve(true));
  const sendCount = useRef(0);
  const pendingSends = useRef(0);
  const outstandingSends = useRef(0);
  const retry = useRef<{
    id: string;
    threadId: string;
    signature: string;
    plainSignature: string;
    replyId?: string;
    retired?: boolean;
    warned?: boolean;
    recording?: File;
    body?: string;
  } | null>(null);
  const recordingIds = useRef(new WeakMap<File, string>());
  const handledRequest = useRef<string | null>(null);
  const requestedSends = useRef<Array<{ text: string; result?: ComposerSendResult }>>([]);
  const historyVersion = useRef(0);
  const threadId = state.threadId;
  const hiddenCount = state.hiddenMessageCount ?? state.hiddenMessageIds?.length ?? 0;
  const hiddenIds = useMemo(() => new Set(state.hiddenMessageIds ?? []), [state.hiddenMessageIds]);
  const hiddenMessageIds = useRef<ReadonlySet<string>>(hiddenIds);
  hiddenMessageIds.current = hiddenIds;
  const activeReplySends = useRef(new Map<string, Set<{ retired: boolean }>>());
  function retireReplyTarget(id: string) {
    for (const send of activeReplySends.current.get(id) ?? []) send.retired = true;
    if (taskReply.current === id) taskReply.current = null;
    if (retry.current?.replyId === id)
      retry.current = {
        ...retry.current,
        replyId: undefined,
        body: undefined,
        retired: true,
      };
    setReplyTo((current) => (current?.id === id ? null : current));
    setOptimistic((current) => {
      const next = current.map((item) =>
        item.threadId === threadId && item.message.replyTo?.id === id
          ? { ...item, message: { ...item.message, replyTo: undefined } }
          : item,
      );
      return next.some((item, index) => item !== current[index]) ? next : current;
    });
  }
  useLayoutEffect(() => {
    const hidden = hiddenMessageIds.current;
    const targets = new Set([
      replyTo?.id,
      taskReply.current,
      retry.current?.replyId,
      ...optimistic
        .filter((item) => item.threadId === threadId)
        .map((item) => item.message.replyTo?.id),
    ]);
    for (const id of targets) if (id && hidden.has(id)) retireReplyTarget(id);
  }, [replyTo?.id, hiddenIds, optimistic, threadId]);
  const [foreground, setForeground] = useState(
    () => document.visibilityState === 'visible' && document.hasFocus(),
  );
  useEffect(() => {
    const update = () =>
      setForeground(document.visibilityState === 'visible' && document.hasFocus());
    window.addEventListener('focus', update);
    window.addEventListener('blur', update);
    document.addEventListener('visibilitychange', update);
    return () => {
      window.removeEventListener('focus', update);
      window.removeEventListener('blur', update);
      document.removeEventListener('visibilitychange', update);
    };
  }, []);
  const chatClearedAt = state.chatClearedAt ?? null;
  const retainedUnreadVisit = useRef<UnreadVisit | null>(null);
  const previousUnreadVisit = retainedUnreadVisit.current;
  const unreadVisit = useMemo(() => {
    const previous = retainedUnreadVisit.current;
    if (!visible || readCursor === undefined) return null;
    const sameThread = previous?.ownerId === ownerId && previous.threadId === threadId;
    if (sameThread && previous.chatClearedAt === chatClearedAt) return previous;
    const visit: UnreadVisit | null =
      foreground || sameThread
        ? {
            ownerId,
            threadId,
            chatClearedAt,
            cursor: readCursor,
            messages: state.messages,
            hasEarlier: state.hasEarlierMessages === true,
          }
        : null;
    return visit;
  }, [ownerId, threadId, chatClearedAt, visible, foreground, readCursor !== undefined]);
  retainedUnreadVisit.current = unreadVisit;
  if (unreadVisit && !unreadVisit.cursor && readCursor) unreadVisit.cursor = readCursor;
  const currentUnreadVisit = useRef(unreadVisit);
  currentUnreadVisit.current = unreadVisit;
  const unreadPositioned = useRef<typeof unreadVisit | 'target'>(
    initialFocusMessageId ? 'target' : null,
  );
  if (
    unreadVisit &&
    previousUnreadVisit &&
    unreadVisit !== previousUnreadVisit &&
    previousUnreadVisit.ownerId === unreadVisit.ownerId &&
    previousUnreadVisit.threadId === unreadVisit.threadId &&
    unreadPositioned.current === previousUnreadVisit
  )
    unreadPositioned.current = unreadVisit;
  const [unreadHistory, setUnreadHistory] = useState<{
    visit: NonNullable<typeof unreadVisit>;
    messageIds: string[];
  } | null>(null);
  const [unreadFailure, setUnreadFailure] = useState<{
    visit: NonNullable<typeof unreadVisit>;
    error: string;
  } | null>(null);
  const [unreadAttempt, setUnreadAttempt] = useState(0);
  const visitUnreadIds =
    unreadHistory?.visit === unreadVisit
      ? unreadHistory.messageIds
      : unreadVisit?.cursor &&
          !hasUnreadHistory(unreadVisit.messages, unreadVisit.hasEarlier, unreadVisit.cursor)
        ? [...unreadChatMessageIds(unreadVisit.messages, unreadVisit.cursor)]
        : undefined;
  const unreadPending = !!unreadVisit && visitUnreadIds === undefined && !readUnavailable;
  const unreadError = unreadFailure?.visit === unreadVisit ? unreadFailure.error : '';
  const unreadDivider = useRef<HTMLDivElement>(null);
  const initializedThread = useRef(threadId);
  const threadRef = useRef(threadId);
  threadRef.current = threadId;
  const [historyPage, setHistoryPage] = useState<{
    threadId: string;
    epoch: number;
    messages: Message[];
    hasMore?: boolean;
  }>({
    threadId,
    epoch: 0,
    messages: [],
  });
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [historyError, setHistoryError] = useState('');
  const historyRequest = useRef<{
    version: number;
    cursor: string;
    controller: AbortController;
  } | null>(null);
  const historyReload = useRef<{ epoch: number; controller: AbortController } | null>(null);
  const historyCursor = useRef<string | null>(null);
  const historyAnchor = useRef<{
    version: number;
    position: ReturnType<typeof scrollPosition>;
    height: number;
    following: boolean;
  } | null>(null);
  const focusLoading = useRef(false);
  const [away, setAway] = useState<{ since: number } | null>(null);
  const returning = useRef(false);
  const bottom = useRef<HTMLDivElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const returnPosition = useRef<ReturnType<typeof scrollPosition> | null>(null);
  const focusRequest = useRef(0);
  const [canReturn, setCanReturn] = useState(false);
  const stickToBottom = useRef(true);
  const scrollSize = useRef({ content: 0, viewport: 0 });
  const latestScrollUpdate = useRef(updateAway);
  latestScrollUpdate.current = updateAway;
  const streamTimes = useRef(new Map<string, string>());
  const known = useRef<{ threadId: string; messages: Message[] }>({ threadId, messages: [] });
  const hiddenHistory = useRef<{
    threadId: string;
    count: number;
    epoch: number;
    oldest: Pick<Message, 'id' | 'createdAt'> | null;
  }>({ threadId, count: hiddenCount, epoch: 0, oldest: null });
  const clearedHistory = useRef({ threadId, at: state.chatClearedAt });
  if (clearedHistory.current.threadId !== threadId)
    clearedHistory.current = { threadId, at: state.chatClearedAt };
  else if (clearedHistory.current.at !== state.chatClearedAt) {
    clearedHistory.current = { threadId, at: state.chatClearedAt };
    hiddenHistory.current = {
      threadId,
      count: hiddenCount,
      epoch: hiddenHistory.current.epoch + 1,
      oldest: null,
    };
    known.current = { threadId, messages: [] };
  }
  useEffect(() => {
    if (!state.chatClearedAt) return;
    cancelFocusedMessage();
    setReplyTo(null);
    setOptimistic((current) => current.filter((item) => item.threadId !== threadId));
    const previous = retry.current;
    if (previous && !previous.replyId) {
      if (previous.recording) recordingIds.current.delete(recordingSource(previous.recording));
      retry.current = null;
    } else if (previous) retry.current = { ...previous, warned: true };
  }, [threadId, state.chatClearedAt]);
  if (hiddenHistory.current.threadId !== threadId)
    hiddenHistory.current = { threadId, count: hiddenCount, epoch: 0, oldest: null };
  else if (hiddenHistory.current.count !== hiddenCount) {
    const capped = hiddenCount > (state.hiddenMessageIds?.length ?? 0);
    const currentIds = new Set(state.messages.map((message) => message.id));
    hiddenHistory.current = {
      ...hiddenHistory.current,
      count: hiddenCount,
      ...(capped
        ? {
            epoch: hiddenHistory.current.epoch + 1,
            oldest:
              known.current.threadId === threadId
                ? (known.current.messages.find((message) => !currentIds.has(message.id)) ?? null)
                : null,
          }
        : {}),
    };
    if (capped) known.current = { threadId, messages: [] };
  }
  const historyEpoch = hiddenHistory.current.epoch;
  const [failedReplyValidation, setFailedReplyValidation] = useState<{
    threadId: string;
    epoch: number;
    id: string;
  } | null>(null);
  const replyValidationFailed = (id: string) =>
    failedReplyValidation?.threadId === threadId &&
    failedReplyValidation.epoch === historyEpoch &&
    failedReplyValidation.id === id;
  const [confirmedReplyTargets, setConfirmedReplyTargets] = useState<{
    threadId: string;
    epoch: number;
    ids: ReadonlySet<string>;
  }>({ threadId, epoch: historyEpoch, ids: new Set() });
  const confirmedTargetIds =
    confirmedReplyTargets.threadId === threadId && confirmedReplyTargets.epoch === historyEpoch
      ? confirmedReplyTargets.ids
      : new Set<string>();
  const activeHistoryPage =
    historyPage.threadId === threadId && historyPage.epoch === historyEpoch ? historyPage : null;
  const hasEarlier = activeHistoryPage?.hasMore ?? state.hasEarlierMessages === true;
  const persistedMessages = useMemo(() => {
    const merged = mergeMessages(
      known.current.threadId === threadId ? known.current.messages : [],
      [...(activeHistoryPage?.messages ?? []), ...state.messages],
      hiddenIds,
    );
    const pending = state.pendingAnswerChoiceMessageIds
      ? new Set(state.pendingAnswerChoiceMessageIds)
      : null;
    const messages = merged.map((message) =>
      message.answerChoices
        ? {
            ...message,
            answerChoicesPending:
              !unavailableQuestions.has(message.id) &&
              (pending ? pending.has(message.id) : message.answerChoicesPending),
          }
        : message,
    );
    known.current = { threadId, messages };
    return messages;
  }, [
    threadId,
    historyPage,
    historyEpoch,
    state.messages,
    hiddenIds,
    state.pendingAnswerChoiceMessageIds,
    unavailableQuestions,
  ]);
  const persistedIds = useMemo(
    () => new Set(persistedMessages.map((message) => message.id)),
    [persistedMessages],
  );
  const unreadBoundary =
    visitUnreadIds === undefined
      ? undefined
      : (visitUnreadIds.find((id) => !hiddenIds.has(id) && persistedIds.has(id)) ?? null);
  const targetValidation = useRef({
    capped: hiddenCount > (state.hiddenMessageIds?.length ?? 0),
    persistedIds,
    confirmedTargetIds,
  });
  targetValidation.current = {
    capped: hiddenCount > (state.hiddenMessageIds?.length ?? 0),
    persistedIds,
    confirmedTargetIds,
  };
  const replyNeedsValidation = (id: string) =>
    targetValidation.current.capped &&
    !targetValidation.current.persistedIds.has(id) &&
    !targetValidation.current.confirmedTargetIds.has(id) &&
    !hiddenMessageIds.current.has(id);
  function confirmReplyTarget(id: string, epoch: number) {
    if (threadRef.current !== threadId || hiddenHistory.current.epoch !== epoch) return;
    if (targetValidation.current.confirmedTargetIds.has(id)) return;
    const confirmedTargetIds = new Set(targetValidation.current.confirmedTargetIds);
    confirmedTargetIds.add(id);
    const active = new Set([
      replyTo?.id,
      taskReply.current,
      retry.current?.replyId,
      focusTarget?.id,
      ...optimistic
        .filter((item) => item.threadId === threadId)
        .map((item) => item.message.replyToMessageId),
      ...activeReplySends.current.keys(),
    ]);
    for (const candidate of confirmedTargetIds) {
      if (confirmedTargetIds.size <= 150) break;
      if (!active.has(candidate)) confirmedTargetIds.delete(candidate);
    }
    targetValidation.current = { ...targetValidation.current, confirmedTargetIds };
    setConfirmedReplyTargets({ threadId, epoch, ids: confirmedTargetIds });
  }
  const acknowledgedIds = useRef(persistedIds);
  acknowledgedIds.current = persistedIds;
  const retiredHistoryEpoch = useRef({ threadId, epoch: historyEpoch });
  useLayoutEffect(() => {
    if (
      retiredHistoryEpoch.current.threadId === threadId &&
      retiredHistoryEpoch.current.epoch === historyEpoch
    )
      return;
    retiredHistoryEpoch.current = { threadId, epoch: historyEpoch };
    if (historyEpoch === 0) return;
    setUnreadHistory(null);
    setUnreadFailure(null);
  }, [threadId, historyEpoch]);
  const allMessages = useMemo(
    () => [
      ...persistedMessages,
      ...optimistic
        .filter((item) => item.threadId === threadId && !persistedIds.has(item.message.id))
        .map((item) =>
          item.message.replyToMessageId &&
          (hiddenMessageIds.current.has(item.message.replyToMessageId) ||
            (hiddenCount > (state.hiddenMessageIds?.length ?? 0) &&
              !persistedIds.has(item.message.replyToMessageId) &&
              !confirmedTargetIds.has(item.message.replyToMessageId)))
            ? { ...item.message, replyTo: undefined }
            : item.message,
        ),
    ],
    [
      persistedMessages,
      optimistic,
      threadId,
      persistedIds,
      hiddenCount,
      state.hiddenMessageIds,
      confirmedTargetIds,
    ],
  );
  const live = state.activity ?? [];
  const working = live.some((item) => !item.background);
  const lastMessage = allMessages.at(-1);
  const beforeLast = allMessages.at(-2);
  const failureKind = lastMessage?.streamId?.split(':')[0];
  const modelAdvice = failureKind !== 'offline-failure' || Boolean(state.configuration.modelIssue);
  const modelFailed =
    lastMessage?.role === 'assistant' &&
    lastMessage.id !== recovered &&
    (failureKind === 'model-failure' || failureKind === 'offline-failure') &&
    beforeLast?.role === 'user' &&
    beforeLast.turnId === lastMessage.turnId;
  const failedRequest =
    modelFailed &&
    beforeLast &&
    !beforeLast.attachments.length &&
    !beforeLast.replyToMessageId &&
    !beforeLast.choiceAnswer &&
    !beforeLast.cardAnswer
      ? beforeLast.text
      : undefined;
  const cardRecovery =
    modelFailed && !state.configuration.modelIssue && describeModelFailure(lastMessage.text)
      ? {
          tryAgain: Boolean(failedRequest),
          ...(modelAdvice && state.configuration.modelAlternative
            ? { alternative: state.configuration.modelAlternative.label }
            : {}),
          disabled: recovering || working || sending,
        }
      : undefined;
  const chatWork = connected
    ? live.find((item) => !item.background && !item.taskId && !item.runId)
    : undefined;
  const panel = usePanel();
  const openTasks = connected ? panel.open : [];
  const bottomTaskId = chatWork ? undefined : openTasks[0]?.id;
  const tasksByMessage = useMemo(() => {
    const groups = new Map<string, Task[]>();
    for (const task of state.tasks ?? []) {
      if (!task.messageId) continue;
      const group = groups.get(task.messageId) ?? [];
      if (task.delegation?.parentId) group.push(task);
      else group.unshift(task);
      groups.set(task.messageId, group);
    }
    return groups;
  }, [state.tasks]);
  const approvalTask = (message: Message) =>
    message.approval && message.work?.kind === 'task'
      ? state.tasks?.find((task) => task.id === message.work!.id)
      : undefined;
  const labelOf = (
    work: NonNullable<Message['work']>,
    status: MessageWork['status'],
    item: Activity | undefined,
  ): MessageWork => {
    const task =
      work.kind === 'task' ? state.tasks?.find((entry) => entry.id === work.id) : undefined;
    return {
      title: work.title,
      status,
      ...(task?.status === 'done' ? { done: true } : {}),
      live: item,
      ...(task?.messageId ? { onOpen: () => openTask(task, chat?.id) } : {}),
    };
  };
  const lastChatWork = useRef<{ threadId: string; item: Activity } | null>(null);
  if (chatWork) lastChatWork.current = { threadId, item: chatWork };
  const finishing = lastChatWork.current?.threadId === threadId ? lastChatWork.current.item : null;
  const finishingTurn = finishing && state.turns.find((turn) => turn.id === finishing.turnId);
  const [expiredTurn, setExpiredTurn] = useState<string | null>(null);
  const holding = Boolean(
    connected &&
    !stopping &&
    !chatWork &&
    finishing &&
    expiredTurn !== finishing.turnId &&
    (finishingTurn?.status === 'queued' || finishingTurn?.status === 'running') &&
    !allMessages.some(
      (message) =>
        message.role === 'assistant' &&
        message.turnId === finishing.turnId &&
        Date.parse(message.createdAt) >= Date.parse(finishing.quietSince),
    ),
  );
  useLayoutEffect(() => {
    if (!chatWork && !holding) lastChatWork.current = null;
  });
  useEffect(() => {
    if (!holding || !finishing) return;
    const turnId = finishing.turnId;
    const timer = window.setTimeout(() => setExpiredTurn(turnId), 6000);
    return () => window.clearTimeout(timer);
  }, [holding, finishing?.turnId]);
  const [welcoming, setWelcoming] = useState(
    () => !chat && allMessages.length === 0 && !working && state.configuration.llmReady,
  );
  useEffect(() => {
    if (!welcoming) return;
    void post('/api/account/welcome', {})
      .then(() => refresh())
      .catch((cause) => setError(errorMessage(cause)))
      .finally(() => setWelcoming(false));
  }, []);
  const persistedStreams = useMemo(
    () => new Set(allMessages.map((message) => message.streamId).filter(Boolean)),
    [allMessages],
  );
  const streamEntries = useMemo(
    () => Object.entries(streams).filter(([id, value]) => value && !persistedStreams.has(id)),
    [streams, persistedStreams],
  );
  const streamIds = new Set(streamEntries.map(([id]) => id));
  const arrivals = useRef({ threadId, keys: new Set<string>() });
  if (arrivals.current.threadId !== threadId) arrivals.current = { threadId, keys: new Set() };
  const arriving = (message: Message) => {
    const key = message.streamId ?? message.id;
    if (
      message.role === 'assistant' &&
      (streamIds.has(key) ||
        (finishing &&
          message.turnId === finishing.turnId &&
          Date.parse(message.createdAt) >= Date.parse(finishing.since)))
    )
      arrivals.current.keys.add(key);
    return arrivals.current.keys.has(key);
  };
  for (const id of streamTimes.current.keys())
    if (!streamIds.has(id)) streamTimes.current.delete(id);
  const codeRequests = useMemo(
    () =>
      new Set(
        (state.verificationRequests ?? []).flatMap((request) => {
          const target = allMessages.findLast(
            (message) => message.role === 'assistant' && message.turnId === request.turnId,
          );
          return target ? [target.id] : [];
        }),
      ),
    [state.verificationRequests, allMessages],
  );
  const persistedDisplayMessages = useMemo(
    () => allMessages.filter((message) => !message.cardAnswer),
    [allMessages],
  );
  const streamingMessages = useMemo(
    (): Message[] =>
      streamEntries.map(([id, value]): Message => {
        if (!streamTimes.current.has(id)) streamTimes.current.set(id, new Date().toISOString());
        return {
          id,
          streamId: id,
          role: 'assistant',
          text: value,
          turnId: null,
          attachments: [],
          createdAt: streamTimes.current.get(id)!,
        };
      }),
    [streamEntries],
  );
  const hasActiveStreams = streamingMessages.length > 0;
  const visiblePersistedMessages = useMemo(() => {
    const persistedUnreadIndex = persistedDisplayMessages.findIndex(
      (message) => message.id === unreadBoundary,
    );
    return persistedUnreadIndex > 0
      ? [
          ...collapseScreenshotMessages(persistedDisplayMessages.slice(0, persistedUnreadIndex)),
          ...collapseScreenshotMessages(persistedDisplayMessages.slice(persistedUnreadIndex)),
        ]
      : collapseScreenshotMessages(persistedDisplayMessages);
  }, [persistedDisplayMessages, unreadBoundary]);
  const visibleMessages = useMemo(
    () =>
      streamingMessages.length
        ? [...visiblePersistedMessages, ...streamingMessages]
        : visiblePersistedMessages,
    [visiblePersistedMessages, streamingMessages],
  );
  const phoneOffer = state.phoneOffer;
  const phoneOfferTurn = phoneOffer?.turnId;
  const phoneOfferMessageId =
    phoneOffer?.messageId ??
    (phoneOfferTurn &&
    !state.turns.some(
      (turn) => turn.id === phoneOfferTurn && ['queued', 'running'].includes(turn.status),
    )
      ? visibleMessages.findLast(
          (message) => message.role === 'assistant' && message.turnId === phoneOfferTurn,
        )?.id
      : undefined);
  const hasPresentations = useMemo(
    () => visiblePersistedMessages.some((message) => message.presentation),
    [visiblePersistedMessages],
  );
  const presentations = usePresentations(hasPresentations);
  const cardChoices = useMemo(() => {
    const optionTexts = new Map<string, Set<string>>();
    for (const message of visiblePersistedMessages) {
      if (
        !presentations ||
        message.role !== 'assistant' ||
        !message.presentation ||
        message.answerChoices
      )
        continue;
      const choices = presentations.presentationChoices(message.presentation);
      if (choices.length)
        optionTexts.set(
          message.id,
          new Set(
            choices.map((choice, index) => choiceAnswerText([{ ...choice, id: String(index) }])),
          ),
        );
    }
    const chosen = new Map<string, string>();
    for (const message of visiblePersistedMessages)
      if (
        message.role === 'user' &&
        message.replyTo?.role === 'assistant' &&
        !chosen.has(message.replyTo.id) &&
        optionTexts.has(message.replyTo.id) &&
        (message.cardChoice || optionTexts.get(message.replyTo.id)!.has(message.text))
      )
        chosen.set(message.replyTo.id, message.text);
    return chosen;
  }, [visiblePersistedMessages, presentations]);
  const lastOwnerIndex = useMemo(
    () => visiblePersistedMessages.findLastIndex((message) => message.role === 'user'),
    [visiblePersistedMessages],
  );
  const files = useMemo(
    () => conversationFiles(visiblePersistedMessages, presentations?.presentationSchema),
    [visiblePersistedMessages, presentations],
  );
  const planning =
    state.planningTasks === true && !allMessages.some((message) => message.suggestions);
  const unseen = away
    ? persistedMessages.filter(
        (message) => message.role === 'assistant' && Date.parse(message.createdAt) > away.since,
      ).length
    : 0;
  useLayoutEffect(() => {
    const element = scroll.current;
    const page = element?.parentElement;
    if (!element || !page) return;
    const update = () =>
      page.style.setProperty(
        '--chat-scrollbar-width',
        `${Math.max(0, element.offsetWidth - element.clientWidth)}px`,
      );
    update();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update);
    observer?.observe(element);
    window.addEventListener('resize', update);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', update);
    };
  }, [visible]);
  useLayoutEffect(() => {
    const anchor = historyAnchor.current;
    const element = scroll.current;
    historyAnchor.current = null;
    if (!anchor || !element || anchor.version !== historyVersion.current) return;
    if (anchor.following || returning.current) element.scrollTop = element.scrollHeight;
    else
      restoreScrollPosition(element, {
        ...anchor.position,
        top: anchor.position.top + element.scrollHeight - anchor.height,
      });
    scrollSize.current = { content: element.scrollHeight, viewport: element.clientHeight };
    updateAway();
  }, [historyPage]);
  const wasForeground = useRef(foreground);
  const readHeld = useRef<UnreadVisit | null>(null);
  const lineAnchor = useRef<ReturnType<typeof scrollPosition> | null>(null);
  useLayoutEffect(() => {
    const returned = foreground && !wasForeground.current;
    wasForeground.current = foreground;
    if (!returned || !unreadVisit || unreadPositioned.current !== unreadVisit || !readCursor)
      return;
    const unreadIds = [...unreadChatMessageIds(persistedMessages, readCursor)];
    const first = unreadIds[0];
    if (!first) return;
    readHeld.current = unreadVisit;
    if (!hasUnreadHistory(persistedMessages, state.hasEarlierMessages === true, readCursor)) {
      if (unreadBoundary !== first)
        lineAnchor.current = stickToBottom.current ? null : scrollPosition(scroll.current);
      setUnreadHistory({ visit: unreadVisit, messageIds: unreadIds });
    }
  }, [foreground]);
  useLayoutEffect(() => {
    const position = lineAnchor.current;
    const element = scroll.current;
    lineAnchor.current = null;
    if (!position || !element) return;
    restoreScrollPosition(element, position);
    updateAway();
  }, [unreadBoundary]);
  useLayoutEffect(() => {
    if (!foreground) return;
    if (unreadVisit && (readUnavailable || unreadPositioned.current === 'target')) {
      unreadPositioned.current = unreadVisit;
      return;
    }
    if (
      !unreadVisit ||
      unreadPending ||
      unreadPositioned.current === unreadVisit ||
      focusTarget ||
      focusLoading.current
    )
      return;
    unreadPositioned.current = unreadVisit;
    if (unreadBoundary && unreadDivider.current) {
      stickToBottom.current = false;
      unreadDivider.current.scrollIntoView({ block: 'start', behavior: 'instant' });
      updateAway();
    }
  }, [
    unreadVisit,
    unreadBoundary,
    unreadPending,
    historyPage,
    focusTarget,
    readUnavailable,
    foreground,
  ]);
  useLayoutEffect(() => {
    if (unreadPending && unreadPositioned.current !== unreadVisit) return;
    if (stickToBottom.current && !window.getSelection()?.toString())
      bottom.current?.scrollIntoView({ behavior: 'instant', block: 'end' });
    else updateAway();
    reportRead();
  }, [
    state.messages,
    state.activity,
    holding,
    streams,
    sending,
    optimistic,
    visible,
    focusTarget,
    unreadPending,
  ]);
  useEffect(() => {
    let frame = 0;
    const update = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(reportRead);
    };
    update();
    const dialogs = new MutationObserver(update);
    dialogs.observe(document.body, { childList: true });
    window.addEventListener('focus', update);
    document.addEventListener('visibilitychange', update);
    return () => {
      cancelAnimationFrame(frame);
      dialogs.disconnect();
      window.removeEventListener('focus', update);
      document.removeEventListener('visibilitychange', update);
    };
  }, [visible, covered, threadId, onReadLatest, focusTarget]);
  useEffect(() => {
    const ids = new Set(state.messages.map((message) => message.id));
    setOptimistic((current) => {
      const next = current.filter(
        (item) => item.threadId === threadId && !ids.has(item.message.id),
      );
      return next.length === current.length ? current : next;
    });
  }, [state.messages, threadId]);
  useEffect(() => {
    const retained = new Set(
      optimistic.flatMap((item) =>
        item.threadId === threadId && item.audio ? [item.audio.url] : [],
      ),
    );
    for (const [id, url] of audioPreviews.current) {
      if (retained.has(url)) continue;
      URL.revokeObjectURL(url);
      audioPreviews.current.delete(id);
    }
  }, [optimistic, threadId]);
  useEffect(
    () => () => {
      for (const url of audioPreviews.current.values()) URL.revokeObjectURL(url);
      audioPreviews.current.clear();
    },
    [],
  );
  useEffect(() => {
    if (initializedThread.current === threadId) return;
    initializedThread.current = threadId;
    returnPosition.current = null;
    focusRequest.current++;
    setCanReturn(false);
    historyVersion.current++;
    cancelHistory();
    historyReload.current?.controller.abort();
    historyReload.current = null;
    historyCursor.current = null;
    focusLoading.current = false;
    setHistoryError('');
    setHistoryPage({ threadId, epoch: historyEpoch, messages: [] });
    setLoadingHistory(false);
    setAway(null);
    setReplyTo(null);
    setUnavailableQuestions(new Set());
    setOptimistic([]);
    sendQueue.current = Promise.resolve(true);
    pendingSends.current = 0;
    retry.current = null;
    requestedSends.current = [];
    setReplyNotice('');
    composer.current?.clearText();
    setSending(false);
    setError('');
    setStopping(false);
    stickToBottom.current = true;
  }, [threadId]);
  useEffect(() => {
    const url = new URL(window.location.href);
    if (url.pathname !== '/') return;
    const outcome = url.searchParams.get('connection');
    if (!outcome) return;
    const slug = url.searchParams.get('service');
    const name =
      slug && Object.hasOwn(integrationServices, slug)
        ? integrationServices[slug as keyof typeof integrationServices].name
        : 'App';
    setConnectionNotice(
      outcome === 'continued'
        ? null
        : {
            text:
              outcome === 'connected'
                ? `${name} connected.`
                : outcome === 'cancelled'
                  ? `${name} connection cancelled. Try again in chat.`
                  : `${name} could not connect. Try again in chat.`,
            kind: outcome === 'connected' ? 'success' : 'error',
          },
    );
    url.searchParams.delete('connection');
    url.searchParams.delete('service');
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
  }, []);
  useEffect(() => {
    if (connectionNotice?.kind !== 'success') return;
    const timer = setTimeout(() => setConnectionNotice(null), 6000);
    return () => clearTimeout(timer);
  }, [connectionNotice]);
  useEffect(() => {
    const notice = (event: Event) => {
      if (visibleRef.current) setError((event as CustomEvent<string>).detail);
    };
    window.addEventListener('nod:file-notice', notice);
    return () => window.removeEventListener('nod:file-notice', notice);
  }, []);
  useEffect(() => {
    const focusMessage = (event: Event) => {
      const detail = (
        event as CustomEvent<{ messageId?: unknown; taskId?: unknown; botId?: unknown }>
      ).detail;
      if ((detail?.botId ?? undefined) !== chat?.id) return;
      if (typeof detail?.messageId === 'string') {
        unreadPositioned.current = 'target';
        const shown = Boolean(scroll.current?.getClientRects().length);
        returnPosition.current = shown ? scrollPosition(scroll.current) : null;
        cancelHistory();
        setFocusTarget(null);
        focusLoading.current = true;
        setCanReturn(shown);
        const expectedThread = threadRef.current;
        const expectedEpoch = hiddenHistory.current.epoch;
        const version = ++focusRequest.current;
        const id = detail.messageId;
        const taskId = typeof detail.taskId === 'string' ? detail.taskId : undefined;
        void api<Message[]>(`/api/messages/around/${id}${aroundScope}`)
          .then((messages) => {
            if (
              expectedThread !== threadRef.current ||
              expectedEpoch !== hiddenHistory.current.epoch ||
              version !== focusRequest.current
            )
              return;
            focusLoading.current = false;
            anchorHistoryPage((current) => ({
              threadId: expectedThread,
              epoch: expectedEpoch,
              messages: mergeMessages(
                current.threadId === expectedThread && current.epoch === expectedEpoch
                  ? current.messages
                  : [],
                messages,
                hiddenMessageIds.current,
              ),
              hasMore:
                current.threadId === expectedThread && current.epoch === expectedEpoch
                  ? current.hasMore
                  : undefined,
            }));
            setFocusTarget({ id, pages: 0, taskId });
          })
          .catch((cause) => {
            if (
              expectedThread === threadRef.current &&
              expectedEpoch === hiddenHistory.current.epoch &&
              version === focusRequest.current
            ) {
              focusLoading.current = false;
              setError(errorMessage(cause));
            }
          });
      }
    };
    window.addEventListener('nod:focus-message', focusMessage);
    return () => window.removeEventListener('nod:focus-message', focusMessage);
  }, []);
  useEffect(() => {
    if (!visible || !focusTarget || loadingHistory) return;
    if (hiddenIds.has(focusTarget.id)) {
      setFocusTarget(null);
      setCanReturn(false);
      returnPosition.current = null;
      return;
    }
    if (replyNeedsValidation(focusTarget.id)) return;
    if (focusTarget.pages && historyError) {
      setFocusTarget(null);
      return;
    }
    const target = Array.from(
      scroll.current?.querySelectorAll<HTMLElement>('[data-message-id]') ?? [],
    ).find((element) => element.dataset.messageId === focusTarget.id);
    if (target) {
      stickToBottom.current = false;
      const version = focusRequest.current;
      const { taskId } = focusTarget;
      requestAnimationFrame(() => {
        if (version !== focusRequest.current || !target.isConnected) return;
        target.scrollIntoView({ block: 'center', behavior: 'instant' });
        if (
          scroll.current &&
          returnPosition.current &&
          positionInView(scroll.current, returnPosition.current)
        ) {
          returnPosition.current = null;
          setCanReturn(false);
        }
        target.focus({ preventScroll: true });
        target.classList.add('message-focused');
        setTimeout(() => target.classList.remove('message-focused'), 1600);
        setFocusTarget(null);
        if (taskId)
          window.dispatchEvent(
            new CustomEvent('nod:open-task', { detail: { taskId }, cancelable: true }),
          );
      });
      return;
    }
    if (hasEarlier && persistedMessages.length && focusTarget.pages < 5) {
      setFocusTarget({ ...focusTarget, pages: focusTarget.pages + 1 });
      void history();
      return;
    }
    setFocusTarget(null);
    setError(i18n.t('chat.messageNotFound'));
  }, [focusTarget, loadingHistory, historyPage, hasEarlier, historyError, visible]);
  async function recover(selection?: ModelSelection) {
    setRecovering(true);
    try {
      if (selection)
        await api('/api/models/selection', {
          method: 'PUT',
          body: JSON.stringify({
            connectionId: selection.connectionId,
            modelId: selection.modelId,
            effort: selection.effort,
          }),
        });
      if (failedRequest) await send(failedRequest, [], null);
      else setRecovered(lastMessage?.id);
    } catch (error) {
      setError(errorMessage(error));
    } finally {
      setRecovering(false);
    }
  }

  async function send(
    value: string,
    attachments: Artifact[],
    reply: ComposerReply | null | undefined = replyTo,
    source:
      | 'composer'
      | 'task_card'
      | 'ask_nod'
      | 'pass'
      | 'task_reply'
      | 'answer_choice'
      | 'approval_card' = reply && reply.id === taskReply.current ? 'task_reply' : 'composer',
    recording?: File,
    questionAnswer?: QuestionAnswer,
    displayText?: string,
    approvalAnswer?: { approvalId: string; approved: boolean },
    inlineError = false,
    mentions?: Message['mentions'],
  ): Promise<ComposerSendResult & { error?: string; questionUnavailable?: true }> {
    if (welcoming) return { sent: false, restoreText: true };
    if (value.trim().toLowerCase() === '/clear' && (attachments.length || recording)) {
      setError(i18n.t('chat.clearNeedsText'));
      return { sent: false, restoreText: true, restoreRecording: true };
    }
    unreadPositioned.current = currentUnreadVisit.current;
    const replyId = reply?.id;
    questionAnswer ??=
      !approvalAnswer &&
      reply &&
      !unavailableQuestions.has(reply.id) &&
      (reply.answerQuestion ||
        allMessages.some((message) => message.id === replyId && message.answerChoicesPending) ||
        state.pendingAnswerChoiceMessageIds?.includes(reply.id))
        ? { custom: true }
        : undefined;
    const cardChoice =
      source === 'answer_choice' && !questionAnswer && !approvalAnswer && Boolean(replyId);
    const directAnswer = source === 'answer_choice' || source === 'approval_card';
    const silentError = directAnswer || inlineError;
    const captureAnalytics = analyticsForCurrentSession();
    const sentThread = threadId;
    const sentChatClearedAt = state.chatClearedAt ?? null;
    const activeReply = { retired: false };
    const replyRetired = () => activeReply.retired;
    const verificationRequests = (
      (questionAnswer && !('custom' in questionAnswer)) || approvalAnswer
        ? []
        : (state.verificationRequests ?? [])
    ).filter(
      (request) =>
        !reply || request.turnId === allMessages.find((message) => message.id === replyId)?.turnId,
    );
    const explicitVerification =
      classifyVerificationReply(value).kind !== 'ordinary' || Boolean(securityCodeIn(value));
    let privateVerification = Boolean(securityCodeIn(value)) && verificationRequests.length > 0;
    const verificationRequestId =
      privateVerification && verificationRequests.length === 1
        ? verificationRequests[0].id
        : undefined;
    let verificationStatus: SubmitMessageResponse['verificationStatus'];
    const masked = i18n.t('chat.codeSent');
    const recordingKey = recording && recordingSource(recording);
    if (recordingKey && !recordingIds.current.has(recordingKey))
      recordingIds.current.set(recordingKey, crypto.randomUUID());
    const attachmentIds = attachments.map((item) => item.id);
    const recordingId = recordingKey ? recordingIds.current.get(recordingKey) : null;
    const plainSignature = privateVerification
      ? null
      : JSON.stringify([value, attachmentIds, null, null, false, recordingId, null, displayText]);
    const signature = privateVerification
      ? null
      : JSON.stringify([
          value,
          attachmentIds,
          reply?.id ?? null,
          reply?.text ?? null,
          reply?.isQuote === true,
          recordingId,
          questionAnswer ?? null,
          displayText,
          approvalAnswer ?? null,
        ]);
    if (privateVerification) retry.current = null;
    const unresolvedReply =
      !reply &&
      retry.current?.threadId === sentThread &&
      (retry.current.replyId || retry.current.retired)
        ? retry.current
        : null;
    if (unresolvedReply) {
      if (acknowledgedIds.current.has(unresolvedReply.id) || unresolvedReply.warned)
        retry.current = null;
      else {
        retry.current = { ...unresolvedReply, warned: true };
        setError(i18n.t('chat.previousMayBeSent'));
        return { sent: false, restoreText: true, restoreRecording: true };
      }
    }
    const previousAttempt =
      signature !== null &&
      retry.current?.threadId === sentThread &&
      retry.current.retired !== true &&
      retry.current.signature === signature
        ? retry.current
        : null;
    const id = previousAttempt?.id ?? crypto.randomUUID();
    const submittedRecording = previousAttempt?.recording ?? recording;
    let audio: ImagePreview | undefined;
    if (submittedRecording && !privateVerification) {
      const previousUrl = audioPreviews.current.get(id);
      if (previousUrl) URL.revokeObjectURL(previousUrl);
      const url = URL.createObjectURL(submittedRecording);
      audioPreviews.current.set(id, url);
      audio = {
        id,
        name: submittedRecording.name,
        mimeType: submittedRecording.type,
        size: submittedRecording.size,
        url,
      };
    }
    const previous = sendQueue.current;
    let finished!: (sent: boolean) => void;
    sendQueue.current = new Promise<boolean>((resolve) => {
      finished = resolve;
    });
    const sequence = ++sendCount.current;
    pendingSends.current++;
    outstandingSends.current++;
    let failed = false;
    let retryableFailure = false;
    let questionUnavailable = false;
    let replyUnavailable = false;
    let responseConflict = false;
    let submittedBody = previousAttempt?.body;
    if (reply && !directAnswer) {
      taskReply.current = null;
      setReplyTo(null);
    }
    const message: Message = {
      id,
      role: 'user',
      text: privateVerification ? masked : value,
      ...(!privateVerification && mentions?.length ? { mentions } : {}),
      ...(!privateVerification && displayText ? { displayText } : {}),
      attachments,
      turnId: null,
      createdAt: new Date().toISOString(),
      ...((questionAnswer || approvalAnswer) && value.trim() && !attachments.length && !recording
        ? { cardAnswer: true as const }
        : {}),
      ...(cardChoice ? { cardChoice: true as const } : {}),
      ...(reply
        ? {
            replyToMessageId: reply.id,
            replyTo: { id: reply.id, role: reply.role, text: reply.text, isQuote: reply.isQuote },
          }
        : {}),
    };
    setOptimistic((current) => [
      ...current.filter((item) => item.message.id !== id),
      { threadId: sentThread, message, audio },
    ]);
    historyVersion.current++;
    setLoadingHistory(false);
    setSending(true);
    if (!silentError) setError('');
    stickToBottom.current = true;
    releaseRead();
    const seenMessageId = persistedMessages.findLast((item) => item.role === 'assistant')?.id;
    if (replyId) {
      const sends = activeReplySends.current.get(replyId) ?? new Set<{ retired: boolean }>();
      sends.add(activeReply);
      activeReplySends.current.set(replyId, sends);
    }
    try {
      if (!(await previous)) {
        failed = true;
        setOptimistic((current) => current.filter((item) => item.message.id !== id));
        return {
          sent: false,
          restoreText: !privateVerification || !explicitVerification,
          restoreRecording: !privateVerification,
        };
      }
      if (!replyId && (clearedHistory.current.at ?? null) !== sentChatClearedAt) {
        failed = true;
        retry.current = null;
        if (recordingKey) recordingIds.current.delete(recordingKey);
        setOptimistic((current) => current.filter((item) => item.message.id !== id));
        setError(i18n.t('chat.cancelledByClear'));
        return { sent: false, restoreText: true, restoreRecording: true };
      }
      if (replyId && (hiddenMessageIds.current.has(replyId) || replyRetired())) {
        failed = true;
        retry.current = previousAttempt
          ? { ...previousAttempt, replyId: undefined, body: undefined, retired: true }
          : null;
        setOptimistic((current) => current.filter((item) => item.message.id !== id));
        setError(i18n.t('chat.replyUnavailable'));
        return {
          sent: false,
          restoreText: !privateVerification || !explicitVerification,
          restoreRecording: !privateVerification,
        };
      }
      if (replyId && replyNeedsValidation(replyId)) {
        const expectedEpoch = hiddenHistory.current.epoch;
        try {
          const nearby = await api<Message[]>(
            `/api/messages/around/${encodeURIComponent(replyId)}${aroundScope}`,
            { signal: AbortSignal.timeout(15_000) },
          );
          if (threadRef.current !== sentThread) return { sent: true };
          if (hiddenHistory.current.epoch !== expectedEpoch) {
            failed = true;
            setOptimistic((current) => current.filter((item) => item.message.id !== id));
            setError(i18n.t('chat.replyChanged'));
            return { sent: false, restoreText: true, restoreRecording: true };
          }
          if (!nearby.some((message) => message.id === replyId)) {
            replyUnavailable = true;
            retireReplyTarget(replyId);
          } else confirmReplyTarget(replyId, expectedEpoch);
        } catch (cause) {
          if (threadRef.current !== sentThread) return { sent: true };
          if (cause instanceof ApiError && cause.status === 404) {
            replyUnavailable = true;
            retireReplyTarget(replyId);
          } else setError(errorMessage(cause));
          failed = true;
          setOptimistic((current) => current.filter((item) => item.message.id !== id));
          if (replyUnavailable) setError(i18n.t('chat.replyUnavailable'));
          return { sent: false, restoreText: true, restoreRecording: true };
        }
        if (replyUnavailable) {
          failed = true;
          setOptimistic((current) => current.filter((item) => item.message.id !== id));
          setError(i18n.t('chat.replyUnavailable'));
          return { sent: false, restoreText: true, restoreRecording: true };
        }
      }
      const messageBody =
        submittedBody ??
        JSON.stringify({
          threadId: sentThread,
          ...(chat ? { botId: chat.id } : {}),
          chatClearedAt: sentChatClearedAt,
          clientMessageId: id,
          text: value,
          ...(displayText ? { displayText } : {}),
          ...(mentions?.length ? { mentions } : {}),
          attachmentIds,
          ...(replyId
            ? {
                replyToMessageId: replyId,
                ...(reply?.isQuote ? { replyQuote: reply.text.slice(0, 4000) } : {}),
              }
            : {}),
          ...(seenMessageId ? { seenMessageId } : {}),
          ...(verificationRequestId ? { verificationRequestId } : {}),
          ...(questionAnswer ? { questionAnswer } : {}),
          ...(cardChoice ? { cardChoice: true } : {}),
          ...(approvalAnswer ? { approvalAnswer } : {}),
        });
      submittedBody = messageBody;
      let body: string | FormData = messageBody;
      if (submittedRecording) {
        body = new FormData();
        body.append('message', messageBody);
        body.append('file', submittedRecording);
      }
      const response = await apiResponse(recording ? '/api/messages/audio' : '/api/messages', {
        method: 'POST',
        credentials: 'same-origin',
        headers: recording ? undefined : { 'Content-Type': 'application/json' },
        body,
      });
      const result = (await response
        .clone()
        .json()
        .catch(() => ({}))) as Partial<SubmitMessageResponse> & {
        error?: string;
        attachments?: Artifact[];
        retryable?: boolean;
        code?: string;
      };
      verificationStatus = result.verificationStatus;
      privateVerification ||= verificationStatus !== undefined;
      if (!response.ok) {
        retryableFailure = result.retryable === true;
        responseConflict = response.status === 409;
        replyUnavailable =
          Boolean(replyId) &&
          (response.status === 404 ||
            (response.status === 400 &&
              result.error === 'The reply is unavailable in this conversation.'));
        questionUnavailable =
          response.status === 409 &&
          (result.code === 'question_unavailable' || result.code === 'approval_unavailable') &&
          Boolean((questionAnswer || approvalAnswer) && replyId) &&
          !privateVerification;
        if (response.status === 409 && verificationStatus === undefined)
          void refresh().catch(() => {});
        throw await responseError(response);
      }
      if (threadRef.current !== sentThread) return { sent: true };
      if (result.messageId !== id || typeof result.turnId !== 'string')
        throw new Error(i18n.t('chat.messageUnconfirmed'));
      const turnId = result.turnId;
      if (!privateVerification)
        captureAnalytics('chat_message_sent', {
          has_attachments: attachments.length > 0 || Boolean(recording),
          input: recording ? 'voice' : 'text',
          is_reply: Boolean(replyId),
          source,
        });
      const messageText =
        typeof result.messageText === 'string'
          ? result.messageText
          : privateVerification
            ? masked
            : message.text;
      retry.current = null;
      setOptimistic((current) =>
        current.map((item) =>
          item.message.id === id
            ? {
                ...item,
                audio:
                  privateVerification ||
                  result.attachments?.some((attachment) => attachment.mimeType.startsWith('audio/'))
                    ? undefined
                    : item.audio,
                message: {
                  ...item.message,
                  turnId,
                  text: messageText,
                  ...(privateVerification
                    ? { displayText: undefined }
                    : typeof result.displayText === 'string'
                      ? { displayText: result.displayText }
                      : {}),
                  ...(typeof result.audioCaption === 'string'
                    ? { audioCaption: result.audioCaption }
                    : {}),
                  ...(result.attachments ? { attachments: result.attachments } : {}),
                },
              }
            : item,
        ),
      );
      if (verificationStatus === 'unavailable')
        setError(verificationFailure(verificationStatus, false));
      await refresh().catch(() => {});
      return { sent: true };
    } catch (cause) {
      if (threadRef.current !== sentThread) return { sent: true };
      const acknowledged = acknowledgedIds.current.has(id);
      if (acknowledged && !responseConflict) {
        retry.current = null;
        return { sent: true };
      }
      failed = true;
      const retiredReply = Boolean(
        replyId && (replyUnavailable || hiddenMessageIds.current.has(replyId) || replyRetired()),
      );
      if (questionUnavailable && replyId && !retiredReply) {
        retry.current = null;
        setOptimistic((current) => current.filter((item) => item.message.id !== id));
        setUnavailableQuestions((current) => new Set([...current, replyId]));
        if (reply) reply = { ...reply, answerQuestion: undefined };
        setReplyTo((current) =>
          current?.id === replyId ? { ...current, answerQuestion: undefined } : current,
        );
        return {
          sent: false,
          restoreText: true,
          restoreRecording: true,
          questionUnavailable: true,
        };
      }
      if (retryableFailure && recordingKey && !retiredReply)
        recordingIds.current.delete(recordingKey);
      if (retiredReply && replyId) retireReplyTarget(replyId);
      retry.current =
        responseConflict && acknowledged
          ? null
          : retiredReply &&
              !replyUnavailable &&
              !questionUnavailable &&
              !privateVerification &&
              signature !== null &&
              plainSignature !== null &&
              submittedBody
            ? {
                id,
                threadId: sentThread,
                signature,
                plainSignature,
                retired: true,
                recording: submittedRecording,
              }
            : !retiredReply &&
                !privateVerification &&
                !retryableFailure &&
                signature !== null &&
                plainSignature !== null &&
                submittedBody
              ? {
                  id,
                  threadId: sentThread,
                  signature,
                  plainSignature,
                  replyId,
                  recording: submittedRecording,
                  body: submittedBody,
                }
              : null;
      setOptimistic((current) => current.filter((item) => item.message.id !== id));
      const failure = privateVerification
        ? attachments.length
          ? i18n.t('chat.codeNoAttachments')
          : verificationFailure(verificationStatus, verificationRequests.length > 1)
        : errorMessage(cause);
      if (!silentError) setError(failure);
      captureAnalytics('ui_error', { area: 'chat', action: 'send' });
      return {
        sent: false,
        restoreText: !privateVerification || !explicitVerification,
        restoreRecording: !privateVerification,
        error: failure,
      };
    } finally {
      if (replyId) {
        const sends = activeReplySends.current.get(replyId);
        sends?.delete(activeReply);
        if (!sends?.size) activeReplySends.current.delete(replyId);
      }
      outstandingSends.current--;
      finished(!failed);
      if (
        failed &&
        reply &&
        !directAnswer &&
        !replyUnavailable &&
        !hiddenMessageIds.current.has(reply.id) &&
        !replyRetired() &&
        sequence === sendCount.current
      )
        setReplyTo((current) => current ?? reply);
      if (threadRef.current === sentThread && --pendingSends.current === 0) {
        sendQueue.current = Promise.resolve(true);
        setSending(false);
      }
    }
  }
  useEffect(() => {
    if (!requestedMessage || !state.configuration.llmReady || welcoming) return;
    if (handledRequest.current === requestedMessage.id) return;
    handledRequest.current = requestedMessage.id;
    onRequestHandled?.(requestedMessage.id);
    setReplyTo(null);
    const requestedThread = threadId;
    const request: { text: string; result?: ComposerSendResult } = {
      text: requestedMessage.text,
    };
    requestedSends.current.push(request);
    void send(requestedMessage.text, [], null, 'ask_nod').then((result) => {
      if (threadRef.current !== requestedThread) return;
      request.result = result;
      if (requestedSends.current.some((item) => !item.result)) return;
      const unsent = requestedSends.current
        .filter((item) => item.result && !item.result.sent && item.result.restoreText)
        .map((item) => item.text);
      requestedSends.current = [];
      if (unsent.length) composer.current?.prependText(unsent.join('\n\n'));
      composer.current?.focus();
    });
  }, [requestedMessage, state.configuration.llmReady, welcoming]);
  function anchorHistoryPage(update: SetStateAction<typeof historyPage>) {
    const element = scroll.current;
    historyAnchor.current = element
      ? {
          version: historyVersion.current,
          position: scrollPosition(element),
          height: element.scrollHeight,
          following: stickToBottom.current,
        }
      : null;
    setHistoryPage(update);
  }
  function cancelHistory() {
    const request = historyRequest.current;
    if (!request) return;
    request.controller.abort();
    historyRequest.current = null;
    if (historyCursor.current === request.cursor) historyCursor.current = null;
    historyAnchor.current = null;
    setLoadingHistory(false);
  }
  useEffect(() => {
    if (historyEpoch === 0 || hiddenHistory.current.threadId !== threadId) return;
    historyVersion.current++;
    cancelHistory();
    historyReload.current?.controller.abort();
    historyReload.current = null;
    historyCursor.current = null;
    historyAnchor.current = null;
    focusRequest.current++;
    focusLoading.current = false;
    setHistoryError('');
    anchorHistoryPage({ threadId, epoch: historyEpoch, messages: [] });
    const oldest = hiddenHistory.current.oldest;
    if (!oldest) return;
    const controller = new AbortController();
    const request = { epoch: historyEpoch, controller };
    historyReload.current = request;
    setLoadingHistory(true);
    void (async () => {
      let before = state.messages[0];
      let messages: Message[] = [];
      let hasMore = false;
      for (let page = 0; before && page < 5; page++) {
        const query = new URLSearchParams({
          threadId,
          before: before.createdAt,
          beforeId: before.id,
        });
        const result = await api<MessageHistoryPage>(`${messagesUrl}?${query}`, {
          signal: controller.signal,
        });
        if (controller.signal.aborted || hiddenHistory.current.epoch !== historyEpoch) return;
        messages = mergeMessages(messages, result.messages, hiddenMessageIds.current);
        hasMore = result.hasMore;
        const first = messages[0];
        if (!first || !hasMore || atOrBefore(first, oldest) || atOrBefore(before, first)) break;
        before = first;
      }
      if (controller.signal.aborted || hiddenHistory.current.epoch !== historyEpoch) return;
      anchorHistoryPage((current) => ({
        threadId,
        epoch: historyEpoch,
        messages: mergeMessages(
          current.threadId === threadId && current.epoch === historyEpoch ? current.messages : [],
          messages,
          hiddenMessageIds.current,
        ),
        hasMore,
      }));
    })()
      .catch((cause) => {
        if (!controller.signal.aborted && hiddenHistory.current.epoch === historyEpoch)
          setHistoryError(errorMessage(cause));
      })
      .finally(() => {
        if (historyReload.current !== request) return;
        historyReload.current = null;
        if (hiddenHistory.current.epoch === historyEpoch) setLoadingHistory(false);
      });
    return () => controller.abort();
  }, [historyEpoch, threadId]);
  useEffect(() => {
    if (hiddenCount <= (state.hiddenMessageIds?.length ?? 0)) return;
    const targets = new Set([
      replyTo?.id,
      taskReply.current,
      retry.current?.replyId,
      focusTarget?.id,
      ...optimistic
        .filter((item) => item.threadId === threadId)
        .map((item) => item.message.replyTo?.id),
    ]);
    const unchecked = [...targets].filter((id): id is string =>
      Boolean(id && replyNeedsValidation(id) && !replyValidationFailed(id)),
    );
    if (!unchecked.length) return;
    const controller = new AbortController();
    const focusVersion = focusRequest.current;
    for (const id of unchecked)
      void api<Message[]>(`/api/messages/around/${encodeURIComponent(id)}${aroundScope}`, {
        signal: controller.signal,
      })
        .then((messages) => {
          if (
            controller.signal.aborted ||
            threadRef.current !== threadId ||
            hiddenHistory.current.epoch !== historyEpoch
          )
            return;
          if (!messages.some((message) => message.id === id)) {
            retireReplyTarget(id);
            return;
          }
          confirmReplyTarget(id, historyEpoch);
          if (
            (focusTarget?.id === id && focusRequest.current === focusVersion) ||
            replyTo?.id === id
          )
            anchorHistoryPage((current) => ({
              threadId,
              epoch: historyEpoch,
              messages: mergeMessages(
                current.threadId === threadId && current.epoch === historyEpoch
                  ? current.messages
                  : [],
                messages,
                hiddenMessageIds.current,
              ),
              hasMore:
                current.threadId === threadId && current.epoch === historyEpoch
                  ? current.hasMore
                  : undefined,
            }));
        })
        .catch((cause) => {
          if (
            controller.signal.aborted ||
            threadRef.current !== threadId ||
            hiddenHistory.current.epoch !== historyEpoch
          )
            return;
          if (cause instanceof ApiError && cause.status === 404) {
            retireReplyTarget(id);
            if (focusTarget?.id === id && focusRequest.current === focusVersion) {
              setFocusTarget((current) => (current?.id === id ? null : current));
              setCanReturn(false);
              returnPosition.current = null;
            }
          } else {
            if (replyTo?.id === id) setFailedReplyValidation({ threadId, epoch: historyEpoch, id });
            if (focusTarget?.id === id && focusRequest.current === focusVersion) {
              setFocusTarget((current) => (current?.id === id ? null : current));
              setError(errorMessage(cause));
            }
          }
        });
    return () => controller.abort();
  }, [
    threadId,
    hiddenCount,
    historyEpoch,
    replyTo?.id,
    failedReplyValidation,
    retry.current?.replyId,
    focusTarget?.id,
    optimistic,
  ]);
  useEffect(() => {
    if (!foreground || !unreadVisit?.cursor || !unreadPending || unreadError) return;
    cancelHistory();
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
    const epoch = historyEpoch;
    const cursor = unreadVisit.cursor;
    const capped = hiddenCount > (state.hiddenMessageIds?.length ?? 0);
    const filteredSnapshot = unreadVisit.messages.filter(
      (message) =>
        !hiddenMessageIds.current.has(message.id) && (!capped || persistedIds.has(message.id)),
    );
    const seedMessages = filteredSnapshot.length ? filteredSnapshot : state.messages;
    const seedHasEarlier = filteredSnapshot.length
      ? unreadVisit.hasEarlier
      : state.hasEarlierMessages === true;
    void loadUnreadChatBoundary(
      seedMessages,
      seedHasEarlier,
      cursor,
      (before, signal) => {
        const query = new URLSearchParams({
          threadId,
          before: before.createdAt,
          beforeId: before.id,
        });
        return api<MessageHistoryPage>(`${messagesUrl}?${query}`, { signal });
      },
      signal,
    )
      .then((result) => {
        if (
          controller.signal.aborted ||
          currentUnreadVisit.current !== unreadVisit ||
          hiddenHistory.current.epoch !== epoch
        )
          return;
        flushSync(() => {
          anchorHistoryPage((current) => {
            const previous =
              current.threadId === threadId && current.epoch === epoch ? current.messages : [];
            const messages = mergeMessages(previous, result.messages, hiddenMessageIds.current);
            return {
              threadId,
              epoch,
              messages,
              hasMore:
                messages[0]?.id === result.messages[0]?.id
                  ? result.hasMore
                  : current.threadId === threadId && current.epoch === epoch
                    ? current.hasMore
                    : undefined,
            };
          });
          setUnreadHistory({
            visit: unreadVisit,
            messageIds: [...unreadChatMessageIds(result.messages, cursor)],
          });
        });
      })
      .catch((cause) => {
        if (
          !controller.signal.aborted &&
          currentUnreadVisit.current === unreadVisit &&
          hiddenHistory.current.epoch === epoch
        )
          setUnreadFailure({ visit: unreadVisit, error: errorMessage(cause) });
      });
    return () => controller.abort();
  }, [
    unreadVisit,
    unreadVisit?.cursor,
    unreadPending,
    unreadError,
    unreadAttempt,
    foreground,
    historyEpoch,
  ]);
  useEffect(() => {
    if (!visible || historyRequest.current?.version !== historyVersion.current) cancelHistory();
  });
  useEffect(() => {
    const changed = () => {
      if (document.visibilityState !== 'visible') cancelHistory();
      else latestScrollUpdate.current();
    };
    document.addEventListener('visibilitychange', changed);
    return () => {
      document.removeEventListener('visibilitychange', changed);
      historyRequest.current?.controller.abort();
      historyRequest.current = null;
    };
  }, []);
  async function history(retryHistory = false) {
    const first = persistedMessages[0];
    const element = scroll.current;
    if (
      !visible ||
      !hasEarlier ||
      !first ||
      !element?.clientHeight ||
      !element.getClientRects().length ||
      document.visibilityState !== 'visible' ||
      historyRequest.current ||
      historyReload.current ||
      historyPage.epoch !== historyEpoch
    )
      return;
    const cursor = `${threadId}:${first.createdAt}:${first.id}`;
    if (!retryHistory && (historyError || historyCursor.current === cursor)) return;
    const request = {
      version: ++historyVersion.current,
      cursor,
      controller: new AbortController(),
    };
    const epoch = historyEpoch;
    historyRequest.current = request;
    historyCursor.current = cursor;
    setLoadingHistory(true);
    setHistoryError('');
    try {
      const query = new URLSearchParams({ threadId, before: first.createdAt, beforeId: first.id });
      const result = await api<MessageHistoryPage>(`${messagesUrl}?${query}`, {
        signal: request.controller.signal,
      });
      if (
        request.controller.signal.aborted ||
        request.version !== historyVersion.current ||
        hiddenHistory.current.epoch !== epoch ||
        threadRef.current !== threadId
      )
        return;
      const progressed =
        mergeMessages(persistedMessages, result.messages, hiddenMessageIds.current)[0]?.id !==
        first.id;
      historyRequest.current = null;
      flushSync(() => {
        anchorHistoryPage((current) => ({
          threadId,
          epoch,
          messages: mergeMessages(
            current.threadId === threadId && current.epoch === epoch ? current.messages : [],
            result.messages,
            hiddenMessageIds.current,
          ),
          hasMore: result.hasMore && progressed,
        }));
        setLoadingHistory(false);
      });
    } catch (cause) {
      if (
        !request.controller.signal.aborted &&
        request.version === historyVersion.current &&
        hiddenHistory.current.epoch === epoch &&
        threadRef.current === threadId
      )
        setHistoryError(errorMessage(cause));
    } finally {
      if (historyRequest.current === request) {
        historyRequest.current = null;
        if (request.controller.signal.aborted || request.version !== historyVersion.current)
          historyCursor.current = null;
        if (hiddenHistory.current.epoch === epoch) setLoadingHistory(false);
      }
    }
  }
  function loadHistoryNearTop() {
    const element = scroll.current;
    if (
      !visible ||
      focusTarget ||
      focusLoading.current ||
      unreadPending ||
      returning.current ||
      historyError ||
      !hasEarlier ||
      !element ||
      element.scrollTop > 160
    )
      return;
    void history();
  }
  function releaseRead() {
    if (!readHeld.current) return;
    readHeld.current = null;
    requestAnimationFrame(reportRead);
  }
  function readingKey(event: ReactKeyboardEvent) {
    return [
      'ArrowDown',
      'ArrowUp',
      'ArrowLeft',
      'ArrowRight',
      'PageDown',
      'PageUp',
      'Home',
      'End',
      ' ',
      'Spacebar',
      'Enter',
    ].includes(event.key);
  }
  function cancelReturn() {
    returning.current = false;
    releaseRead();
    unreadPositioned.current = currentUnreadVisit.current;
  }
  function cancelFocusedMessage() {
    focusRequest.current++;
    focusLoading.current = false;
    setFocusTarget(null);
    cancelHistory();
    returnPosition.current = null;
    unreadPositioned.current = currentUnreadVisit.current;
    setCanReturn(false);
  }
  function reportRead() {
    const element = scroll.current;
    if (
      !visible ||
      covered ||
      focusTarget ||
      (readCursor === null && !readUnavailable) ||
      (unreadPending && unreadPositioned.current !== unreadVisit) ||
      (unreadVisit && readHeld.current === unreadVisit) ||
      !element ||
      !element.clientHeight ||
      !element.getClientRects().length ||
      document.visibilityState !== 'visible' ||
      !document.hasFocus()
    )
      return;
    if (
      Array.from(
        document.querySelectorAll('dialog[open], [role="dialog"], [role="alertdialog"]'),
      ).some(
        (dialog) => dialog.getClientRects().length && !dialog.hasAttribute('data-ending-style'),
      )
    )
      return;
    if (element.scrollHeight - element.scrollTop - element.clientHeight <= 24)
      onReadLatest?.(threadId);
  }
  function updateAway() {
    const element = scroll.current;
    if (!element || !visible || !element.clientHeight) return;
    if (unreadPending && unreadPositioned.current !== unreadVisit) return;
    if (
      stickToBottom.current &&
      !returning.current &&
      !window.getSelection()?.toString() &&
      (scrollSize.current.content !== element.scrollHeight ||
        scrollSize.current.viewport !== element.clientHeight)
    )
      element.scrollTop = element.scrollHeight;
    scrollSize.current = { content: element.scrollHeight, viewport: element.clientHeight };
    const distance = element.scrollHeight - element.scrollTop - element.clientHeight;
    if (distance > 24 && returning.current) return;
    returning.current = false;
    stickToBottom.current = distance <= 24;
    const since = Date.parse(allMessages.at(-1)?.createdAt ?? '') || Date.now();
    setAway((current) => (distance <= 24 ? null : (current ?? { since })));
    reportRead();
    loadHistoryNearTop();
  }
  useEffect(() => {
    const frame = requestAnimationFrame(updateAway);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(updateAway);
    if (scroll.current) observer?.observe(scroll.current);
    if (scroll.current?.firstElementChild) observer?.observe(scroll.current.firstElementChild);
    window.addEventListener('resize', updateAway);
    return () => {
      cancelAnimationFrame(frame);
      observer?.disconnect();
      window.removeEventListener('resize', updateAway);
    };
  }, [
    state.messages,
    historyPage,
    optimistic,
    visible,
    onReadLatest,
    focusTarget,
    loadingHistory,
    historyError,
    hasEarlier,
    unreadPending,
  ]);
  const updateAwayRef = useRef(updateAway);
  updateAwayRef.current = updateAway;
  useEffect(() => {
    if (!visible) return;
    const frame = requestAnimationFrame(() => updateAwayRef.current());
    return () => cancelAnimationFrame(frame);
  }, [streams, visible]);
  const ensureNoReplyDraft = (messageId: string) => {
    if (replyTo?.id === messageId && composer.current?.hasDraft()) {
      composer.current.focus();
      throw new Error(i18n.t('chat.answerFromComposer'));
    }
  };
  const clearUneditedReply = (messageId: string) => {
    if (replyTo?.id === messageId && !composer.current?.hasDraft())
      setReplyTo((current) => (current?.id === messageId ? null : current));
  };
  const messageRowActionsRef = useRef<MessageRowActions>(null!);
  messageRowActionsRef.current = {
    async stopTask(taskId) {
      captureAnalytics('task_action', { action: 'stop' });
      await post(`/api/tasks/${taskId}/stop`);
    },
    recover(useAlternative) {
      void recover(useAlternative ? state.configuration.modelAlternative : undefined);
    },
    retry(message) {
      void send(
        i18n.t('chat.continueAgain'),
        [],
        { id: message.id, role: 'assistant', text: message.text },
        'composer',
      );
    },
    async choose(message, value) {
      ensureNoReplyDraft(message.id);
      const result = await send(
        value,
        [],
        { id: message.id, role: 'assistant', text: message.text },
        'answer_choice',
      );
      if (!result.sent && result.error) throw new Error(result.error);
      if (result.sent) clearUneditedReply(message.id);
      return result.sent;
    },
    async answer(message, value, answer) {
      ensureNoReplyDraft(message.id);
      if (
        message.interaction?.id &&
        message.interaction.status === 'open' &&
        'choiceIds' in answer &&
        !answer.custom
      ) {
        try {
          await post(`/api/interactions/${message.interaction.id}/select`, {
            optionIds: answer.choiceIds,
          });
          clearUneditedReply(message.id);
          return true;
        } catch (caught) {
          const code = (caught as { code?: string })?.code;
          if (code === 'interaction_closed' || code === 'interaction_expired') return 'unavailable';
          throw caught;
        }
      }
      const result = await send(
        value,
        [],
        { id: message.id, role: 'assistant', text: message.text },
        'answer_choice',
        undefined,
        answer,
      );
      if (result.questionUnavailable) return 'unavailable';
      if (!result.sent && result.error) throw new Error(result.error);
      if (result.sent) clearUneditedReply(message.id);
      return result.sent;
    },
    async dismiss(message) {
      const clearReply = () => {
        setUnavailableQuestions((current) => new Set([...current, message.id]));
        setReplyTo((current) => {
          if (current?.id !== message.id) return current;
          if (!composer.current?.hasDraft()) return null;
          if (!current?.answerQuestion) return current;
          const { answerQuestion: _, ...rest } = current;
          return rest;
        });
      };
      const interactionId = message.interaction?.id;
      const endpoint = interactionId
        ? message.interaction?.status === 'open'
          ? `/api/interactions/${interactionId}/dismiss`
          : null
        : message.answerChoicesPending
          ? `/api/messages/${message.id}/dismiss`
          : null;
      if (!endpoint) {
        clearReply();
        return true;
      }
      try {
        await post(endpoint, {});
        clearReply();
        return true;
      } catch (caught) {
        const code = (caught as { code?: string })?.code;
        if (
          code === 'interaction_closed' ||
          code === 'interaction_not_found' ||
          code === 'question_not_found' ||
          code === 'question_unavailable'
        ) {
          clearReply();
          return true;
        }
        throw caught;
      }
    },
    async approve(message, approved, label) {
      const result = await send(
        label,
        [],
        { id: message.id, role: 'assistant', text: message.text },
        'approval_card',
        undefined,
        undefined,
        undefined,
        { approvalId: message.approval!.id, approved },
      );
      if (result.questionUnavailable) return 'unavailable';
      if (!result.sent && result.error) throw new Error(result.error);
      return result.sent;
    },
    async pass(message) {
      const capture = analyticsForCurrentSession();
      const result = await post<{ botId: string; alreadySent: boolean }>(
        `/api/messages/${message.id}/pass`,
        {},
      );
      if (!result.alreadySent) {
        capture('presentation_action', {
          kind: 'pass',
          location: 'message',
          action: 'pass',
        });
        capture('chat_message_sent', {
          has_attachments: false,
          input: 'text',
          is_reply: false,
          source: 'pass',
        });
      }
      await refresh().catch(() => {});
      return result;
    },
    reply(message, quote) {
      taskReply.current = null;
      const preview =
        (message.role === 'user' ? message.displayText : undefined) ??
        message.audioCaption ??
        message.text;
      const text =
        preview.trim() || !message.presentation || !presentations
          ? preview
          : presentations.presentationText(message.presentation);
      setReplyTo({
        ...message,
        ...(message.answerChoicesPending ? { answerQuestion: true as const } : {}),
        isQuote: Boolean(quote?.trim()),
        text: quote?.trim() ? quote : text,
      });
      composer.current?.focus();
    },
    openTask(taskId, messageId) {
      const opened = !window.dispatchEvent(
        new CustomEvent('nod:open-task', { detail: { taskId }, cancelable: true }),
      );
      if (!opened)
        window.dispatchEvent(
          new CustomEvent('nod:focus-message', { detail: { messageId, taskId } }),
        );
    },
  };
  const persistedMessageElements = useMemo(
    () =>
      visiblePersistedMessages.map((message, index) => {
        const started = message.role === 'assistant' ? tasksByMessage.get(message.id) : undefined;
        const work = started ? undefined : message.role === 'assistant' ? message.work : undefined;
        const workItem = work
          ? live.find((entry) =>
              work.kind === 'task' ? entry.taskId === work.id : entry.runId === work.id,
            )
          : undefined;
        const workMoved = work?.kind === 'task' && bottomTaskId === work.id;
        const workStatus: MessageWork['status'] | undefined = work
          ? message.approval?.state === 'pending' || message.answerChoicesPending
            ? 'needs_you'
            : workItem && !workMoved
              ? 'working'
              : 'idle'
          : undefined;
        const workTask =
          work?.kind === 'task' ? state.tasks?.find((entry) => entry.id === work.id) : undefined;
        const startedAnswer = started
          ? allMessages.findLast(
              (item) => item.role === 'assistant' && item.replyToMessageId === message.id,
            )
          : undefined;
        const approvedTask = approvalTask(message);
        return (
          <Fragment key={message.streamId ?? message.id}>
            {(!index ||
              !isSameDay(
                visiblePersistedMessages[index - 1].createdAt,
                message.createdAt,
                dateFormat,
              )) && (
              <div
                className="day-divider"
                ref={
                  !index && !hasEarlier && message.id === unreadBoundary ? unreadDivider : undefined
                }
              >
                <span>{formatDayLabel(message.createdAt, dateFormat)}</span>
              </div>
            )}
            {message.id === unreadBoundary && (index > 0 || hasEarlier) && (
              <div
                className="unread-divider"
                ref={unreadDivider}
                role="separator"
                aria-label={t('chat.newMessages')}
              >
                <span aria-hidden="true">{t('chat.newMessages')}</span>
              </div>
            )}
            {message.suggestions?.tasks.length &&
            message.suggestions.tasks.every((task) => task.origin === 'helper') ? (
              <HelperChoices
                id={message.id}
                grouped={
                  message.id !== unreadBoundary &&
                  messagesAreGrouped(visiblePersistedMessages[index - 1], message, dateFormat)
                }
                speakerName={chat?.name}
                suggestions={message.suggestions}
                answered={allMessages
                  .slice(allMessages.findIndex((item) => item.id === message.id) + 1)
                  .some(
                    (item) => item.role === 'user' && (item.turnId || persistedIds.has(item.id)),
                  )}
                disabled={sending || !state.configuration.llmReady || welcoming || spendingPaused}
                onPick={async (text, position) => {
                  const result = await send(
                    text,
                    [],
                    null,
                    position >= 0 ? 'task_card' : 'composer',
                    undefined,
                    undefined,
                    undefined,
                    undefined,
                    true,
                  );
                  if (!result.sent && result.error) throw new Error(result.error);
                  if (result.sent && position >= 0)
                    captureAnalytics('task_card_started', {
                      origin: 'helper',
                      position,
                    });
                  return result.sent;
                }}
              />
            ) : message.suggestions && !message.suggestions.offer ? (
              <TaskCards
                id={message.id}
                grouped={
                  message.id !== unreadBoundary &&
                  messagesAreGrouped(visiblePersistedMessages[index - 1], message, dateFormat)
                }
                suggestions={message.suggestions}
                connections={connections ?? []}
                status={(task) =>
                  suggestedTaskStatus(
                    { messages: allMessages, tasks: state.tasks, turns: state.turns },
                    task.title,
                    allMessages.findIndex((item) => item.id === message.id),
                    persistedIds,
                  )
                }
                disabled={!state.configuration.llmReady || welcoming || spendingPaused}
                onStart={(task, position) => {
                  captureAnalytics('task_card_started', {
                    ...(task.kind
                      ? { kind: task.kind === 'ongoing' ? 'ongoing' : 'immediate' }
                      : {}),
                    origin: task.origin ?? 'learned',
                    position,
                  });
                  void send(task.title, [], null, 'task_card');
                }}
              />
            ) : (
              <MemoizedMessageRow
                key={message.streamId ?? message.id}
                message={message}
                speakerName={chat?.name}
                replyFrom={message.replyTo?.role === 'assistant' ? chat?.name : undefined}
                workTitle={work?.title}
                workStatus={workStatus}
                workDone={workTask?.status === 'done'}
                workLive={workMoved ? undefined : workItem}
                workTaskId={workTask?.id}
                workTaskMessageId={workTask?.messageId ?? undefined}
                startedTasks={started}
                startedRunning={
                  started
                    ? started
                        .map((task) => (live.some((item) => item.taskId === task.id) ? '1' : '0'))
                        .join('')
                    : undefined
                }
                startedAnswerId={startedAnswer?.id}
                approvalTaskId={approvedTask?.id}
                taskStopped={approvedTask?.status === 'cancelled'}
                answersDisabled={sending || !state.configuration.llmReady || welcoming}
                canRetry={
                  message.role === 'assistant' &&
                  Boolean(message.retryable) &&
                  !hasActiveStreams &&
                  index === visiblePersistedMessages.length - 1 &&
                  !sending &&
                  !state.turns.some(
                    (turn) => turn.status === 'running' || turn.status === 'queued',
                  ) &&
                  state.configuration.llmReady
                }
                recovery={cardRecovery && message.id === lastMessage?.id ? cardRecovery : undefined}
                chosenText={cardChoices.get(message.id)}
                canChoose={
                  message.presentation?.type !== 'draft' ||
                  index > lastOwnerIndex ||
                  cardChoices.has(message.id)
                }
                canPass={
                  message.presentation?.type === 'pass' && !message.passed && index > lastOwnerIndex
                }
                canReply={Boolean(message.turnId || persistedIds.has(message.id))}
                codeRequest={codeRequests.has(message.id)}
                pendingAudio={optimistic.find((item) => item.message.id === message.id)?.audio}
                handoffPaused={spendingPaused}
                connectedAppIds={connectedAppIds}
                arriving={arriving(message)}
                grouped={
                  message.id !== unreadBoundary &&
                  messagesAreGrouped(visiblePersistedMessages[index - 1], message, dateFormat)
                }
                handoff={
                  message.role === 'assistant' &&
                  !sending &&
                  state.turns.some((turn) => turn.handoffMessageId === message.id)
                }
                actionsRef={messageRowActionsRef}
              />
            )}
            {message.suggestions?.offer && message.suggestions.apps?.length ? (
              <SenderOffer apps={message.suggestions.apps} standalone />
            ) : null}
            {message.id === phoneOfferMessageId && phoneOffer && (
              <Suspense fallback={null}>
                <PhoneOfferCard
                  offer={phoneOffer}
                  path="chat"
                  viewKey={message.id}
                  onAnswered={() => void refresh().catch(() => {})}
                />
              </Suspense>
            )}
          </Fragment>
        );
      }),
    [
      visiblePersistedMessages,
      allMessages,
      persistedIds,
      cardChoices,
      lastOwnerIndex,
      state.tasks,
      state.turns,
      state.configuration.llmReady,
      live,
      hasActiveStreams,
      sending,
      welcoming,
      spendingPaused,
      connectedAppIds,
      unreadBoundary,
      hasEarlier,
      dateFormat,
      connections,
      phoneOffer,
      phoneOfferMessageId,
      optimistic,
      finishing,
      bottomTaskId,
      tasksByMessage,
      codeRequests,
      chat?.name,
    ],
  );
  async function stop() {
    if (stopping) return;
    const captureAnalytics = analyticsForCurrentSession();
    const stoppedThread = threadId;
    setStopping(true);
    setError('');
    try {
      await post('/api/thread/stop', chat ? { botId: chat.id } : undefined);
      captureAnalytics('chat_stop_requested');
      await refresh();
    } catch (cause) {
      if (threadRef.current === stoppedThread) setError(errorMessage(cause));
      captureAnalytics('ui_error', { area: 'chat', action: 'stop' });
    } finally {
      if (threadRef.current === stoppedThread) setStopping(false);
    }
  }
  const chatActions = (
    <>
      <ChatTools
        files={files}
        tasks={state.tasks}
        bots={state.bots}
        enabled={visible}
        botId={chat?.id}
      />
      {turnTraces && (
        <Tooltip content={tracing ? i18n.t('trace.hide') : i18n.t('trace.show')}>
          <Button
            variant="ghost"
            size="icon"
            aria-label={tracing ? i18n.t('trace.hide') : i18n.t('trace.show')}
            aria-pressed={tracing}
            onClick={() => toggleTrace(!tracing)}
          >
            <Route size={16} />
          </Button>
        </Tooltip>
      )}
      {onReset && (
        <Suspense fallback={null}>
          <ResetChat onReset={() => onReset(threadId)} />
        </Suspense>
      )}
      {onFeedback && (
        <FeedbackLauncher
          onFeedback={onFeedback}
          onDismissDiscovery={visible ? onDismissFeedbackDiscovery : undefined}
        />
      )}
    </>
  );
  return (
    <PrivateEntryWorkspace key={`${ownerId}.${threadId}`} active={visible}>
      <ArtifactWorkspace
        className="chat-page"
        files={files}
        aside={
          tracing && (
            <Suspense fallback={null}>
              <TraceDrawer changed={state.turns} onClose={() => toggleTrace(false)} />
            </Suspense>
          )
        }
      >
        {toolbarActions || desktopSettingsAvailable() ? (
          <>
            <h1 className="sr-only">{t('chat.title')}</h1>
            {toolbarActions && createPortal(chatActions, toolbarActions)}
          </>
        ) : (
          <header className="chat-report-action">
            <h1 className="sr-only">{t('chat.title')}</h1>
            {chatActions}
          </header>
        )}
        <div
          className="conversation-scroll"
          ref={scroll}
          onDragOver={(event) => {
            if (
              event.dataTransfer.types.includes('Files') ||
              event.dataTransfer.types.includes('application/x-nod-artifact')
            ) {
              event.preventDefault();
              event.currentTarget.dataset.dropFiles = '';
            }
          }}
          onDragLeave={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node))
              delete event.currentTarget.dataset.dropFiles;
          }}
          onDrop={(event) => {
            delete event.currentTarget.dataset.dropFiles;
            if ((event.target as HTMLElement).closest('.browser-handoff')) return;
            const artifact = event.dataTransfer.getData('application/x-nod-artifact');
            if (artifact) {
              event.preventDefault();
              try {
                const item = JSON.parse(artifact);
                if (item && ownedArtifactUrl(item.url)) reuseFile(item, 'composer');
              } catch {}
            } else if (event.dataTransfer.files.length) {
              event.preventDefault();
              composer.current?.upload(Array.from(event.dataTransfer.files));
            }
          }}
          onScroll={updateAway}
          onScrollEnd={() => {
            returning.current = false;
            updateAway();
          }}
          onWheel={cancelReturn}
          onTouchStart={cancelReturn}
          onPointerDown={cancelReturn}
          onKeyDown={(event) => {
            if (readingKey(event)) cancelReturn();
          }}
        >
          <div className="conversation-column">
            {unreadError && (
              <div className="history-control">
                <Tooltip content={unreadError}>
                  <span className="history-error" role="alert">
                    Could not find the first unread message.
                  </span>
                </Tooltip>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setUnreadFailure(null);
                    setUnreadAttempt((value) => value + 1);
                  }}
                >
                  Retry
                </Button>
              </div>
            )}
            {unreadPending && !unreadError && readCursor && (
              <div className="history-control" role="status">
                <LoaderCircle size={16} className="spin" aria-hidden="true" />
                Finding new messages
              </div>
            )}
            {persistedMessages.length > 0 && (hasEarlier || loadingHistory || historyError) && (
              <div className="history-control" aria-busy={loadingHistory || undefined}>
                {historyError ? (
                  <>
                    <Tooltip content={historyError}>
                      <span className="history-error" role="alert">
                        {historyError}
                      </span>
                    </Tooltip>
                    <Button variant="ghost" size="sm" onClick={() => void history(true)}>
                      Retry
                    </Button>
                  </>
                ) : loadingHistory ? (
                  <span className="history-loading" role="status">
                    <LoaderCircle size={16} className="spin" aria-hidden="true" />
                    Loading earlier messages
                  </span>
                ) : null}
              </div>
            )}
            {visibleMessages.length === 0 &&
              !welcoming &&
              !working &&
              !sending &&
              (state.configuration.llmReady ? !chat && <Welcome /> : modelSetup)}
            <div
              className="messages"
              role="log"
              aria-label={i18n.t('chat.conversationAria')}
              aria-live="polite"
              aria-relevant="additions"
            >
              {[
                ...persistedMessageElements,
                ...streamingMessages.map((message, index) => {
                  const previous =
                    index === 0 ? visiblePersistedMessages.at(-1) : streamingMessages[index - 1];
                  return (
                    <Fragment key={message.streamId ?? message.id}>
                      {(!previous ||
                        !isSameDay(previous.createdAt, message.createdAt, dateFormat)) && (
                        <div className="day-divider">
                          <span>{formatDayLabel(message.createdAt, dateFormat)}</span>
                        </div>
                      )}
                      {false}
                      <MessageBubble
                        key={message.streamId ?? message.id}
                        message={message}
                        speakerName={chat?.name}
                        replyFrom={message.replyTo?.role === 'assistant' ? chat?.name : undefined}
                        answersDisabled={sending || !state.configuration.llmReady || welcoming}
                        handoffPaused={spendingPaused}
                        connectedAppIds={connectedAppIds}
                        streaming
                        arriving={arriving(message)}
                        grouped={messagesAreGrouped(previous, message, dateFormat)}
                        handoff={false}
                      />
                      {null}
                      {false}
                    </Fragment>
                  );
                }),
              ]}
              {planning ? (
                <Working
                  bot={chat}
                  label={connected ? state.planningStep || i18n.t('chat.planningIdeas') : undefined}
                />
              ) : (
                <Working
                  bot={chat}
                  items={connected ? (holding && finishing ? [finishing, ...live] : live) : []}
                  sending={sending}
                  writing={Boolean(streamEntries.length) && finishing?.doing !== 'tool'}
                  quiet={!streamEntries.length}
                  tasks={openTasks}
                />
              )}
            </div>
            <div ref={bottom} />
          </div>
        </div>
        <div className="chat-bottom conversation-column">
          {(canReturn || away || onReturnToMemory) && (
            <div className="chat-jump-actions">
              {onReturnToMemory && (
                <Button
                  className="jump-latest"
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    cancelFocusedMessage();
                    onReturnToMemory();
                  }}
                >
                  <CornerUpLeft size={16} />
                  Back to Memory
                </Button>
              )}
              {canReturn && !onReturnToMemory && (
                <Button
                  className="jump-latest"
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    if (scroll.current && returnPosition.current !== null) {
                      stickToBottom.current = false;
                      restoreScrollPosition(scroll.current, returnPosition.current);
                    }
                    cancelFocusedMessage();
                  }}
                >
                  <CornerUpLeft size={16} />
                  {t('chat.returnToPrevious')}
                </Button>
              )}
              {away && (
                <Button
                  className={`jump-latest${unseen ? ' has-unseen' : ''}`}
                  variant="outline"
                  size="sm"
                  aria-label={
                    unseen ? t('chat.backToLatestCount', { count: unseen }) : t('chat.backToLatest')
                  }
                  onClick={() => {
                    unreadPositioned.current = currentUnreadVisit.current;
                    releaseRead();
                    stickToBottom.current = true;
                    returning.current = true;
                    setAway(null);
                    bottom.current?.scrollIntoView({ block: 'end', behavior: scrollBehavior() });
                  }}
                >
                  <ArrowDown size={16} />
                  {unseen
                    ? unseen > 99
                      ? t('chat.newRepliesPlus')
                      : t('chat.newReplies', { count: unseen })
                    : t('chat.backToLatest')}
                </Button>
              )}
            </div>
          )}
          <div
            className="chat-bottom-fade"
            data-away={Boolean(away) || undefined}
            aria-hidden="true"
          />
          {replyNotice && (
            <Notice kind="info" onDismiss={() => setReplyNotice('')}>
              {replyNotice}
            </Notice>
          )}
          {state.chatRecovery && (
            <Notice kind="info">
              <div className="chat-recovery">
                <span>{i18n.t('chat.recoveryNotice')}</span>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={!connected || sending || Boolean(chatWork) || recovering}
                  onClick={async () => {
                    const expectedThread = threadId;
                    setRecovering(true);
                    setError('');
                    try {
                      await post('/api/conversation/restart-context', {
                        threadId,
                        turnId: state.chatRecovery!.turnId,
                      });
                      await refresh();
                      if (threadRef.current === expectedThread) {
                        setReplyTo(null);
                        setReplyNotice(i18n.t('chat.restarted'));
                        composer.current?.focus();
                      }
                    } catch (cause) {
                      if (threadRef.current === expectedThread) setError(errorMessage(cause));
                    } finally {
                      setRecovering(false);
                    }
                  }}
                >
                  {recovering ? i18n.t('chat.restarting') : i18n.t('chat.restart')}
                </Button>
              </div>
            </Notice>
          )}
          {error && <Notice>{error}</Notice>}
          {connectionNotice && (
            <Notice kind={connectionNotice.kind} onDismiss={() => setConnectionNotice(null)}>
              {connectionNotice.text}
            </Notice>
          )}
          {state.configuration.llmReady &&
            state.configuration.modelChecking &&
            !state.configuration.modelIssue && (
              <div className="chat-model-check" role="status">
                <LoaderCircle size={14} className="spin" aria-hidden="true" />
                {t('chat.checkingModel')}
              </div>
            )}
          {state.configuration.llmReady &&
            !state.chatRecovery &&
            !cardRecovery &&
            (state.configuration.modelIssue ||
              (modelFailed &&
                (failedRequest || (modelAdvice && state.configuration.modelAlternative)))) &&
            (() => {
              const issueSummary = state.configuration.modelIssue
                ? describeModelFailure(state.configuration.modelIssue.reason)
                : undefined;
              return (
                <Notice kind="info">
                  {state.configuration.modelIssue
                    ? t('chat.modelNeedsAttention', {
                        reason: issueSummary
                          ? issueSummary.title
                          : state.configuration.modelIssue.reason.replace(/[.!?]+$/, ''),
                      })
                    : t('chat.modelLastFailed')}
                  <span className="notice-actions">
                    {modelAdvice && state.configuration.modelAlternative && (
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        disabled={recovering || working || sending}
                        onClick={() => void recover(state.configuration.modelAlternative)}
                      >
                        {t('chat.useModel', { name: state.configuration.modelAlternative.label })}
                      </Button>
                    )}
                    {failedRequest && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={recovering || working || sending}
                        onClick={() => void recover()}
                      >
                        {t('tryAgain')}
                      </Button>
                    )}
                    {modelAdvice && <a href="/settings/models">{t('settings:sections.models')}</a>}
                  </span>
                </Notice>
              );
            })()}
          {spendingPaused && trust?.limit && (
            <Notice kind="info">
              {i18n.t('chat.spendingLimit', { limit: money(trust.limit.monthlyUsd) })}{' '}
              <a href="/usage">{i18n.t('nav:usage')}</a> {i18n.t('chat.spendingLimitAfter')}
            </Notice>
          )}
          <div
            onInputCapture={() => {
              unreadPositioned.current = currentUnreadVisit.current;
              releaseRead();
            }}
            onPointerDownCapture={releaseRead}
          >
            <ChatComposer
              key={`${ownerId}.${threadId}.${chat?.id ?? ''}`}
              active={visible}
              name={chat?.name ?? 'Nod'}
              placeholder={chat ? i18n.t('chat.messageUser', { name: chat.name }) : undefined}
              ref={composer}
              draftKey={`nod.chat-draft.${ownerId}.${threadId}${chat ? `.${chat.id}` : ''}`}
              privateReply={Boolean(state.verificationRequests?.length)}
              restoreReply={(saved) => {
                if (!saved || !hiddenMessageIds.current.has(saved.id)) setReplyTo(saved);
              }}
              ready={!welcoming && !recovering}
              modelReady={state.configuration.llmReady}
              busy={connected && working}
              onEdit={replyNotice ? () => setReplyNotice('') : undefined}
              replyTo={
                replyTo?.role === 'assistant' && chat ? { ...replyTo, from: chat.name } : replyTo
              }
              replyPreviewPending={Boolean(
                replyTo && replyNeedsValidation(replyTo.id) && !replyValidationFailed(replyTo.id),
              )}
              retryReplyPreview={
                replyTo && replyNeedsValidation(replyTo.id) && replyValidationFailed(replyTo.id)
                  ? () => setFailedReplyValidation(null)
                  : undefined
              }
              clearReply={() => {
                taskReply.current = null;
                setReplyTo(null);
              }}
              enableMentions={!chat && !!state.bots?.length}
              onSend={(value, attachments, recording, displayText, mentions) =>
                send(
                  value,
                  attachments,
                  replyTo,
                  undefined,
                  recording,
                  undefined,
                  displayText,
                  undefined,
                  false,
                  mentions,
                )
              }
              onStop={
                working ||
                state.tasks?.some((task) =>
                  ['queued', 'working', 'needs_you'].includes(task.status),
                )
                  ? () => void stop()
                  : undefined
              }
              stopping={stopping}
              requestedAttachment={requestedAttachment}
              onAttachmentHandled={onAttachmentHandled}
            />
          </div>
          {!state.configuration.llmReady &&
            !working &&
            !sending &&
            visibleMessages.length > 0 &&
            modelSetup}
        </div>
      </ArtifactWorkspace>
    </PrivateEntryWorkspace>
  );
}
