import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { Activity, Schedule, Task } from '../../shared/contracts';
import { useTaskHeadline } from '../lib/task-status';
import { usePageData } from '../hooks/use-page-data';
import { schedulesPath } from '../lib/schedule-reconciliation';
import { ScheduleDetail, ScheduleRow } from '../pages/schedule';
import { TaskCard } from '../pages/tasks';
import { NewPlan } from './plan-controls';
import { ScheduleIdeas } from './schedule-ideas';
import { ChevronDown, ChevronLeft } from '../ui/icons';
import { Dialog, DialogContent, DialogDescription, DialogTitle, Loading, Notice } from '../ui/ui';
import {
  StatusPill,
  WorkRow,
  scheduleWhen,
  sortSchedules,
  sortWork,
  type WorkView,
} from './bot-work';
import { useDateFormat } from '../lib/date-format';
import './work-dialog.css';
import '../pages/tasks.css';

function Group({ label, children }: { label: string; children: ReactNode }) {
  return (
    <section className="work-group" aria-label={label}>
      <h3>{label}</h3>
      <div className="work-card">{children}</div>
    </section>
  );
}

export default function WorkDialog({
  view,
  name,
  botId,
  tasks,
  activity,
  onView,
  onAsk,
  onClose,
}: {
  view: WorkView;
  name: string;
  botId?: string;
  tasks: Task[];
  activity: Activity[];
  onView(view: WorkView): void;
  onAsk(text: string): void;
  onClose(): void;
}) {
  const { t } = useTranslation('settings');
  const headline = useTaskHeadline();
  const dateFormat = useDateFormat();
  const schedules = usePageData<Schedule[]>(schedulesPath);
  const [finishedOpen, setFinishedOpen] = useState(false);
  useEffect(() => {
    window.addEventListener('nod:focus-message', onClose);
    return () => window.removeEventListener('nod:focus-message', onClose);
  }, [onClose]);
  const work = sortWork(tasks, botId);
  const plans = sortSchedules(schedules.data ?? [], botId);
  const ask = (text: string) => {
    onClose();
    onAsk(text);
  };
  const task = view.kind === 'task' ? tasks.find((item) => item.id === view.id) : undefined;
  const schedule =
    view.kind === 'schedule' ? schedules.data?.find((item) => item.id === view.id) : undefined;
  const back = (view.kind === 'task' || view.kind === 'schedule') && view.back;
  const head = (title: string, description: string, end?: ReactNode) => (
    <header className="work-dialog-head">
      {back && (
        <button
          type="button"
          className="button button-ghost button-icon"
          aria-label={t('common:back')}
          onClick={() => onView(back)}
        >
          <ChevronLeft size={16} aria-hidden="true" />
        </button>
      )}
      <div className="work-dialog-title">
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>{description}</DialogDescription>
      </div>
      {end}
    </header>
  );
  const openTask = (id: string) => onView({ kind: 'task', id, back: view });
  let body: ReactNode;
  if (view.kind === 'tasks') {
    body = (
      <>
        {head(
          botId ? t('tasks.ownerTasks', { name }) : t('tasks.yourTasks'),
          t('tasks.dialogSummary', {
            open: work.open.length,
            doneToday: work.doneToday.length,
          }),
        )}
        <div className="work-dialog-body">
          {work.open.length > 0 && (
            <Group label={t('tasks.openGroup')}>
              {work.open.map((item) => (
                <WorkRow
                  key={item.id}
                  assignedId={!botId ? item.botId : null}
                  title={
                    !botId && item.delegation
                      ? `${item.delegation.name} · ${item.title}`
                      : item.title
                  }
                  line={headline(item)}
                  end={<StatusPill task={item} />}
                  onOpen={() => openTask(item.id)}
                />
              ))}
            </Group>
          )}
          {work.done.length > 0 && (
            <Group label={t('tasks.finished')}>
              {(finishedOpen ? work.done : work.done.slice(0, 5)).map((item) => (
                <WorkRow
                  key={item.id}
                  assignedId={!botId ? item.botId : null}
                  title={
                    !botId && item.delegation
                      ? `${item.delegation.name} · ${item.title}`
                      : item.title
                  }
                  line={headline(item)}
                  onOpen={() => openTask(item.id)}
                />
              ))}
              {work.done.length > 5 && (
                <button
                  type="button"
                  className="work-more"
                  onClick={() => setFinishedOpen(!finishedOpen)}
                >
                  {finishedOpen
                    ? t('schedules.showLess')
                    : t('common:showAll', { count: work.done.length })}
                  <ChevronDown size={14} aria-hidden="true" data-open={finishedOpen} />
                </button>
              )}
            </Group>
          )}
          {!work.open.length && !work.done.length && (
            <p className="panel-note">{t('tasks.none')}</p>
          )}
        </div>
      </>
    );
  } else if (view.kind === 'task') {
    body = task ? (
      <>
        {head(
          task.title,
          botId ? t('tasks.ownerTask', { name }) : (task.delegation?.name ?? t('tasks.taskWord')),
          <StatusPill task={task} />,
        )}
        <div className="work-dialog-body work-dialog-task">
          <TaskCard key={task.id} task={task} open onAnswered={onClose} />
        </div>
      </>
    ) : (
      <>
        {head(t('tasks.taskWord'), t('tasks.gone'))}
        <div className="work-dialog-body">
          <p className="panel-note">{t('tasks.goneNote')}</p>
        </div>
      </>
    );
  } else if (view.kind === 'schedules') {
    body = (
      <>
        {head(
          botId ? t('schedules.ownerSchedules', { name }) : t('schedules.yourSchedules'),
          t('schedules.computerNote'),
          <NewPlan onAsk={ask} />,
        )}
        <div className="work-dialog-body">
          {schedules.error && !schedules.data ? (
            <Notice kind="error">{schedules.error}</Notice>
          ) : !schedules.data ? (
            <Loading label={t('tasks.schedulesLoading')} />
          ) : (
            <>
              {plans.upcoming.length > 0 && (
                <div className="schedule-list">
                  {plans.upcoming.map((item) => (
                    <ScheduleRow
                      key={item.id}
                      schedule={item}
                      activity={activity}
                      onAsk={ask}
                      onOpen={() => onView({ kind: 'schedule', id: item.id, back: view })}
                    />
                  ))}
                </div>
              )}
              {plans.inactive.length > 0 && (
                <details className="schedule-inactive" open={!plans.upcoming.length}>
                  <summary>
                    {t('tasks.inactive')} <span>{plans.inactive.length}</span>
                    <ChevronDown size={16} aria-hidden="true" />
                  </summary>
                  <div className="schedule-list">
                    {plans.inactive.map((item) => (
                      <ScheduleRow
                        key={item.id}
                        schedule={item}
                        activity={activity}
                        onAsk={ask}
                        onOpen={() => onView({ kind: 'schedule', id: item.id, back: view })}
                      />
                    ))}
                  </div>
                </details>
              )}
              <ScheduleIdeas first={!plans.upcoming.length && !plans.inactive.length} onAsk={ask} />
            </>
          )}
        </div>
      </>
    );
  } else {
    body = schedule ? (
      <>
        {head(schedule.title, scheduleWhen(schedule, dateFormat, t))}
        <div className="work-dialog-body">
          <div className="schedule-list">
            <ScheduleDetail
              key={schedule.id}
              schedule={schedule}
              activity={activity}
              onAsk={ask}
              askLabel={t('schedules.askName', { name })}
            />
          </div>
        </div>
      </>
    ) : (
      <>
        {head(
          t('schedules.scheduleWord'),
          schedules.data ? t('schedules.gone') : t('common:loading'),
        )}
        <div className="work-dialog-body">
          {!schedules.data && <Loading label={t('schedules.loadingSchedule')} />}
        </div>
      </>
    );
  }
  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="work-dialog">{body}</DialogContent>
    </Dialog>
  );
}
