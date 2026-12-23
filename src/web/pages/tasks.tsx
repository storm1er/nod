import { useEffect, useId, useRef, useState } from 'react';
import Markdown from 'react-markdown';
import { useTranslation } from 'react-i18next';
import {
  CalendarClock,
  ChevronDown,
  Circle,
  CircleAlert,
  CircleCheck,
  CircleSlash,
  Clock,
  Globe2,
  Hourglass,
  LoaderCircle,
  LockKeyhole,
  MessageCircle,
  MessageSquare,
} from '../ui/icons';
import type {
  Activity,
  Schedule,
  Task,
  TaskDetail,
  WorkspaceCommand,
} from '../../shared/contracts';
import { taskLabelKeys, useTaskHeadline } from '../lib/task-status';
import { InlineName } from '../components/inline-name';
import { WorkspaceCommandDialog, WorkspaceCommandLine } from '../components/workspace-command';
import { pageDataCache } from '../lib/page-data-cache';
import { api } from '../lib/api';
import { NewPlan, PlanToast, ScheduleTask } from '../components/plan-controls';
import { TaskNeedsYou } from '../components/task-reply';
import { Button, Loading, Notice } from '../ui/ui';
import { MessageText } from '../components/message';
import { focusMessage, botPath } from '../lib/bots';
import { usePageData } from '../hooks/use-page-data';
import { captureAnalytics } from '../lib/analytics';
import { desktopRuntimeAvailable } from '../lib/desktop';
import { formatDateTime, useDateFormat } from '../lib/date-format';
import { post, errorMessage } from '../lib/api';
import { ScheduleRow } from './schedule';
import { ScheduleIdeas } from '../components/schedule-ideas';
import { WorkModel } from '../components/model-choices';
import './tasks.css';

const icons = {
  queued: Clock,
  failed: CircleAlert,
  working: LoaderCircle,
  needs_you: MessageCircle,
  waiting: Hourglass,
  scheduled: CalendarClock,
  done: CircleCheck,
  cancelled: CircleSlash,
};
const closed = (task: Task) => task.status === 'done' || task.status === 'cancelled';

function TaskActivity({ id }: { id: string }) {
  const { t } = useTranslation('settings');
  const data = usePageData<TaskDetail>(`/api/tasks/${id}`);
  if (data.error) return <Notice>{t('tasks.activityFailed', { error: data.error })}</Notice>;
  const rows: Array<TaskDetail['events'][number] & { count: number }> = [];
  for (const event of data.data?.events ?? []) {
    const last = rows.at(-1);
    if (
      last &&
      event.type !== 'message' &&
      event.type !== 'step' &&
      last.type === event.type &&
      last.summary === event.summary &&
      last.site === event.site &&
      last.parentRunId === event.parentRunId
    )
      last.count++;
    else rows.push({ ...event, count: 1 });
  }
  return (
    <ol className="task-activity" role="list">
      {rows.map((event) => (
        <li
          key={event.id}
          data-kind={event.type === 'message' || event.type === 'step' ? event.type : 'tool'}
          data-helper={Boolean(event.parentRunId)}
        >
          {event.type === 'message' || event.type === 'step' ? (
            <Markdown allowedElements={[]} unwrapDisallowed>
              {event.summary}
            </Markdown>
          ) : (
            <span>
              {event.type === 'tool_failed' && (
                <CircleAlert
                  size={14}
                  aria-label={t('tasks.status.failed')}
                  className="task-activity-failed"
                />
              )}
              {event.parentRunId ? `${t('tasks.helper')} · ` : ''}
              {event.summary}
              {event.site ? ` · ${event.site}` : ''}
              {event.count > 1 ? ` ×${event.count}` : ''}
            </span>
          )}
        </li>
      ))}
    </ol>
  );
}

function TaskCommands({ id }: { id: string }) {
  const { t } = useTranslation('settings');
  const data = usePageData<{ commands: WorkspaceCommand[] }>(`/api/tasks/${id}/commands`);
  const commands = data.data?.commands ?? [];
  const [selected, setSelected] = useState<string | null>(null);
  return (
    <section className="task-commands" aria-label={t('tasks.commandsAria')}>
      <p className="task-commands-where">
        <LockKeyhole size={14} aria-hidden="true" />
        {t('tasks.commandsNote')}
      </p>
      {data.error ? (
        <Notice>{data.error}</Notice>
      ) : !data.data ? (
        <Loading label={t('tasks.commandsLoading')} />
      ) : !commands.length ? (
        <p className="task-preview-meta">{t('tasks.commandsEmpty')}</p>
      ) : (
        <ol role="list">
          {commands.map((command) => (
            <li
              key={command.id}
              className={
                command.state === 'failed' || (command.exitCode !== null && command.exitCode !== 0)
                  ? 'is-failed'
                  : undefined
              }
            >
              {command.helper && <small>{t('tasks.helper')}</small>}
              <WorkspaceCommandLine command={command} onOpen={() => setSelected(command.id)} />
            </li>
          ))}
        </ol>
      )}
      {selected && <WorkspaceCommandDialog id={selected} onClose={() => setSelected(null)} />}
    </section>
  );
}

export function TaskCard({
  task,
  open,
  onAnswered,
}: {
  task: Task;
  open?: boolean;
  onAnswered?(): void;
}) {
  const headingId = useId();
  const { t } = useTranslation('settings');
  const headline = useTaskHeadline();
  const [toggled, setExpanded] = useState(false);
  const expanded = open || toggled;
  const [showActivity, setShowActivity] = useState(false);
  const [showCommands, setShowCommands] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState('');
  const format = useDateFormat();
  const Icon = icons[task.status];
  const when = (value: string) => formatDateTime(value, format, { weekday: true });
  const steps = task.steps ?? [];
  const completed =
    task.status === 'done' ? steps.length : Math.min(task.stepIndex ?? 0, steps.length);
  const state = (index: number) =>
    task.status === 'done' || index < completed
      ? 'done'
      : !closed(task) && index === (task.stepIndex ?? 0)
        ? 'current'
        : 'todo';
  const chevron = <ChevronDown size={16} aria-hidden="true" className="task-preview-chevron" />;
  const handoffMessage = task.browserHandoff ? task.questionMessageId : null;
  const startMessage =
    task.status === 'done'
      ? (task.finishMessageId ?? task.messageId)
      : (task.questionMessageId ?? task.messageId);
  const line =
    expanded && task.status === 'needs_you' ? task.now || t('tasks.waitingAnswer') : headline(task);
  return (
    <article className="task-preview" data-status={task.status} aria-labelledby={headingId}>
      <h2 className="task-preview-heading">
        <button
          type="button"
          className="task-preview-head"
          aria-expanded={open ? undefined : expanded}
          aria-controls={`${headingId}-body`}
          onClick={() => {
            if (open) return;
            if (!expanded) captureAnalytics('task_action', { action: 'expand' });
            setExpanded(!expanded);
          }}
        >
          <span className="task-preview-top">
            <span className="task-preview-title" id={headingId}>
              {task.title}
            </span>
            <span className="task-status" data-status={task.status}>
              <Icon
                size={16}
                aria-hidden="true"
                className={task.status === 'working' ? 'spin' : undefined}
              />
              {t(taskLabelKeys[task.status])}
            </span>
            {!open && chevron}
          </span>
          <span className="task-preview-line">
            <Markdown allowedElements={[]} unwrapDisallowed>
              {line}
            </Markdown>
          </span>
        </button>
      </h2>
      <div
        className="task-preview-disclosure"
        id={`${headingId}-body`}
        data-open={expanded}
        aria-hidden={!expanded}
        inert={!expanded}
      >
        <div className="task-preview-clip">
          <div className="task-preview-body">
            <InlineName
              value={task.title}
              label={t('tasks.titleLabel')}
              save={async (title) => {
                await api(`/api/tasks/${task.id}`, {
                  method: 'PATCH',
                  body: JSON.stringify({ title }),
                });
                await pageDataCache.refresh('/api/tasks', true);
              }}
            />
            {task.status === 'needs_you' && (task.question || task.questionMessageId) && (
              <TaskNeedsYou
                task={task}
                active={expanded}
                onAnswered={onAnswered}
                onStopTask={async () => {
                  captureAnalytics('task_action', { action: 'stop' });
                  await post(`/api/tasks/${task.id}/stop`);
                  onAnswered?.();
                }}
              />
            )}
            {closed(task) && task.result && (
              <div className="task-preview-result">
                <MessageText text={task.result} />
              </div>
            )}
            {steps.length > 0 && (
              <ol className="task-preview-steps">
                {steps.map((step, index) => {
                  const progress = state(index);
                  const StepIcon =
                    progress === 'done' ? CircleCheck : progress === 'current' ? Icon : Circle;
                  return (
                    <li
                      key={index}
                      data-state={progress}
                      aria-current={progress === 'current' ? 'step' : undefined}
                    >
                      <StepIcon
                        size={16}
                        aria-hidden="true"
                        className={
                          progress === 'current' && task.status === 'working' ? 'spin' : undefined
                        }
                      />
                      <span>{step}</span>
                    </li>
                  );
                })}
              </ol>
            )}
            <p className="task-preview-meta">
              <Clock size={16} aria-hidden="true" />
              <span>
                {task.closedAt
                  ? t(task.status === 'cancelled' ? 'tasks.stoppedAt' : 'tasks.finishedAt', {
                      when: formatDateTime(task.closedAt, format),
                    })
                  : t('tasks.startedAt', { when: formatDateTime(task.createdAt, format) })}
              </span>
            </p>
            {!closed(task) && (task.waitingFor.length > 0 || task.nextCheck || task.doneWhen) && (
              <ul className="task-facts">
                {task.waitingFor.map((wait) => (
                  <li key={`${wait.who}:${wait.via}`}>
                    <span>{t('tasks.waitingOn')}</span>
                    {wait.who} · {wait.via}
                  </li>
                ))}
                {task.nextCheck && (
                  <li>
                    <span>{t('tasks.nextCheck')}</span>
                    {when(task.nextCheck)}
                  </li>
                )}
                {task.doneWhen && (
                  <li>
                    <span>{t('tasks.doneWhen')}</span>
                    {task.doneWhen}
                  </li>
                )}
              </ul>
            )}
            {!closed(task) && task.work && <WorkModel task={task} />}
            {(task.revision ?? 0) > (task.appliedRevision ?? 0) && !closed(task) && (
              <p className="task-preview-meta">{t('tasks.updateQueued')}</p>
            )}
            <div className="task-preview-actions">
              {task.delegation && task.botId && (
                <Button variant="ghost" size="sm" render={<a href={botPath(task.botId)} />}>
                  {t('tasks.openBot', { name: task.delegation.name })}
                </Button>
              )}
              {handoffMessage ? (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    captureAnalytics('task_action', { action: 'open_browser' });
                    focusMessage(handoffMessage, task.botId ?? undefined);
                  }}
                >
                  <Globe2 size={16} aria-hidden="true" />
                  {t('tasks.openBrowser')}
                </Button>
              ) : (
                startMessage && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      captureAnalytics('task_action', { action: 'show_in_chat' });
                      focusMessage(
                        startMessage,
                        task.delegation && startMessage === task.delegation.messageId
                          ? undefined
                          : (task.botId ?? undefined),
                      );
                    }}
                  >
                    <MessageSquare size={16} aria-hidden="true" />
                    {t('tasks.showInChat')}
                  </Button>
                )
              )}
              <Button
                variant="ghost"
                size="sm"
                aria-expanded={showActivity}
                onClick={() => {
                  if (!showActivity) captureAnalytics('task_action', { action: 'show_activity' });
                  setShowActivity(!showActivity);
                }}
              >
                {showActivity ? t('tasks.hideActivity') : t('tasks.showActivity')}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                aria-expanded={showCommands}
                onClick={() => {
                  if (!showCommands) captureAnalytics('task_action', { action: 'show_commands' });
                  setShowCommands(!showCommands);
                }}
              >
                {showCommands ? t('tasks.hideCommands') : t('tasks.showCommands')}
              </Button>
              {!closed(task) && (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={stopping}
                  onClick={async () => {
                    captureAnalytics('task_action', { action: 'stop' });
                    setStopping(true);
                    setError('');
                    try {
                      await post(`/api/tasks/${task.id}/stop`);
                    } catch (cause) {
                      setError(errorMessage(cause));
                    } finally {
                      setStopping(false);
                    }
                  }}
                >
                  {stopping ? t('tasks.stopping') : t('tasks.stopTask')}
                </Button>
              )}
            </div>
            {error && <Notice>{error}</Notice>}
            {showActivity && <TaskActivity id={task.id} />}
            {showCommands && <TaskCommands id={task.id} />}
            {task.status === 'done' && <ScheduleTask taskId={task.id} />}
          </div>
        </div>
      </div>
    </article>
  );
}

function LoadError({
  message,
  error,
  refreshing,
  retry,
}: {
  message: string;
  error: string;
  refreshing: boolean;
  retry(): Promise<unknown>;
}) {
  const { t } = useTranslation('common');
  return (
    <Notice>
      {message} {error}{' '}
      <Button variant="ghost" size="sm" disabled={refreshing} onClick={() => void retry()}>
        {refreshing ? t('retrying') : t('tryAgain')}
      </Button>
    </Notice>
  );
}

function Pending({ label }: { label: string }) {
  return (
    <div role="status">
      <Loading label={label} />
    </div>
  );
}

export function Scheduled({
  onAsk,
  activity = [],
}: {
  onAsk(text: string): void;
  activity?: Activity[];
}) {
  const { t } = useTranslation('settings');
  const schedules = usePageData<Schedule[]>('/api/schedules');
  const tasks = usePageData<Task[]>('/api/tasks');
  const finished = (tasks.data ?? []).filter(closed);
  const running = new Set(activity.flatMap((item) => (item.taskId ? [item.taskId] : [])));
  const open = (tasks.data ?? []).filter(
    (task) =>
      !closed(task) &&
      !(
        task.messageId &&
        (task.status === 'queued' || task.status === 'working' || running.has(task.id))
      ),
  );
  const upcoming = (schedules.data ?? [])
    .filter((schedule) => schedule.enabled && schedule.nextRun)
    .sort((a, b) => a.nextRun!.localeCompare(b.nextRun!) || a.id.localeCompare(b.id));
  const inactive = (schedules.data ?? []).filter((schedule) => !upcoming.includes(schedule));
  const inactiveGroup = useRef<HTMLDetailsElement>(null);
  const showInactiveByDefault = upcoming.length === 0;
  const hasActiveInactiveSchedule = inactive.some(
    (schedule) => schedule.activeRun || activity.some((item) => item.scheduleId === schedule.id),
  );
  useEffect(() => {
    if (hasActiveInactiveSchedule && inactiveGroup.current) inactiveGroup.current.open = true;
  }, [hasActiveInactiveSchedule, showInactiveByDefault]);
  const empty = Boolean(schedules.data && !schedules.data.length);
  return (
    <div className="content-page secondary-page tasks-page">
      <PlanToast />
      <header className="page-heading secondary-heading">
        <div className="secondary-heading-actions">
          <Button variant="ghost" size="sm" onClick={() => onAsk(t('tasks.showRules'))}>
            {t('tasks.rules')}
          </Button>
          {!empty && <NewPlan onAsk={onAsk} />}
        </div>
      </header>
      {desktopRuntimeAvailable() && (
        <p className="schedule-computer-note">{t('tasks.desktopNote')}</p>
      )}
      {schedules.error && (
        <LoadError
          message={t('tasks.loadSchedulesFailed')}
          error={schedules.error}
          refreshing={schedules.refreshing}
          retry={schedules.refresh}
        />
      )}
      {tasks.error && (
        <LoadError
          message={t('tasks.loadTasksFailed')}
          error={tasks.error}
          refreshing={tasks.refreshing}
          retry={tasks.refresh}
        />
      )}
      {!schedules.data ? (
        schedules.loading && <Pending label={t('tasks.schedulesLoading')} />
      ) : (
        <>
          {upcoming.length ? (
            <div className="schedule-list">
              {upcoming.map((schedule) => (
                <ScheduleRow
                  key={schedule.id}
                  schedule={schedule}
                  activity={activity}
                  onAsk={onAsk}
                />
              ))}
            </div>
          ) : empty ? (
            <section className="schedule-empty" aria-labelledby="schedule-empty-title">
              <span className="schedule-empty-icon" aria-hidden="true">
                <CalendarClock size={18} />
              </span>
              <div className="schedule-empty-text">
                <h2 id="schedule-empty-title">{t('tasks.emptyTitle')}</h2>
                <p>{t('tasks.emptyText')}</p>
              </div>
              <NewPlan onAsk={onAsk} />
            </section>
          ) : (
            <p className="muted">{t('tasks.noUpcoming')}</p>
          )}
          {inactive.length > 0 && (
            <details className="schedule-inactive" ref={inactiveGroup} open={showInactiveByDefault}>
              <summary>
                {t('tasks.inactive')} <span>{inactive.length}</span>
                <ChevronDown size={16} aria-hidden="true" />
              </summary>
              <div className="schedule-list">
                {inactive.map((schedule) => (
                  <ScheduleRow
                    key={schedule.id}
                    schedule={schedule}
                    activity={activity}
                    onAsk={onAsk}
                  />
                ))}
              </div>
            </details>
          )}
        </>
      )}
      {open.length > 0 && (
        <div className="saved-plan-list open-task-list">
          {open.map((task) => (
            <TaskCard key={task.id} task={task} />
          ))}
        </div>
      )}
      {finished.length > 0 && (
        <details className="schedule-inactive">
          <summary>
            {t('tasks.finished')} <span>{finished.length}</span>
            <ChevronDown size={16} aria-hidden="true" />
          </summary>
          <div className="saved-plan-list">
            {finished.map((task) => (
              <TaskCard key={task.id} task={task} />
            ))}
          </div>
        </details>
      )}
      {schedules.data && <ScheduleIdeas first={empty} onAsk={onAsk} />}
    </div>
  );
}
