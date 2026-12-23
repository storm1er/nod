import type { Schedule, Task } from '../../shared/contracts';
import { useTranslation } from 'react-i18next';
import { routeModel, type WorkUsageResponse } from '../../shared/models';
import type { Bot } from '../../shared/bots';
import { useModels } from '../hooks/use-models';
import { usePageData } from '../hooks/use-page-data';
import { money } from '../lib/money';
import { ModelPicker } from './models';
import { botTarget, modelOf, scheduleTarget, taskTarget, workUsagePath } from './model-targets';
import './model-choices.css';
import './models.css';

export function WorkModel({ task }: { task: Task }) {
  const { t } = useTranslation('settings');
  const models = useModels();
  const usage = usePageData<WorkUsageResponse>(workUsagePath);
  const data = models.data;
  const kind = task.work;
  if (!data || !kind) return null;
  const current = routeModel(data, kind, { task: task.model, schedule: task.scheduleModel });
  if (!current) return null;
  const chosen = modelOf(data, current.selection);
  const follows =
    current.follows === 'task'
      ? t('models.ownChoice')
      : current.follows === 'schedule'
        ? t('models.sameAsItsScheduleShort')
        : current.follows === 'light'
          ? t(
              kind === 'chat'
                ? 'models.sameAsChatLight'
                : kind === 'schedule'
                  ? 'models.sameAsSchedulesLight'
                  : 'models.sameAsBackgroundLight',
            )
          : t(
              kind === 'chat'
                ? 'models.sameAsChat'
                : kind === 'schedule'
                  ? 'models.sameAsSchedules'
                  : 'models.sameAsBackground',
            );
  return (
    <div className="work-model">
      <span className="work-model-label">{t('models.modelLabel')}</span>
      <span className="work-model-value">
        <strong>{chosen?.name ?? t('models.modelUnavailable')}</strong> · {follows}
      </span>
      <ModelPicker
        manageConnections={false}
        target={taskTarget(data, { ...task, work: kind }, usage.data?.tasks[task.id])}
        label={t('models.change')}
        appearance="quiet"
      />
    </div>
  );
}

export function ScheduleCost({ schedule }: { schedule: Schedule }) {
  const { t } = useTranslation('settings');
  const models = useModels();
  const usage = usePageData<WorkUsageResponse>(workUsagePath);
  const data = models.data;
  const current = data && routeModel(data, 'schedule', { schedule: schedule.model });
  const name = data && current ? modelOf(data, current.selection)?.name : undefined;
  const spent = usage.data?.schedules[schedule.id];
  const recent = spent ? spent.agentUsd + spent.otherUsd : 0;
  if (schedule.kind !== 'recurring' && recent <= 0) return null;
  return (
    <div className="work-model">
      <span className="work-model-label">{t('models.expectedCost')}</span>
      <span className="work-model-value">
        {schedule.monthlyUsd !== null ? (
          <>
            <strong>{t('models.perMonth', { amount: money(schedule.monthlyUsd) })}</strong>
            {schedule.runUsd !== null &&
              ` ${t('models.perRun', { amount: money(schedule.runUsd) })}`}
            {name && ` ${t('models.onModel', { name })}`}
            {recent > 0 && ` ${t('models.costLast30', { amount: money(recent) })}`}
          </>
        ) : schedule.kind === 'recurring' ? (
          <>
            <strong>{t('models.noEstimate')}</strong>
            {recent > 0 && ` ${t('models.costLast30', { amount: money(recent) })}`}
          </>
        ) : (
          <>
            <strong>{money(recent)}</strong> {t('models.last30Only')}
          </>
        )}
      </span>
    </div>
  );
}

export function ScheduleModel({ schedule }: { schedule: Schedule }) {
  const { t } = useTranslation('settings');
  const models = useModels();
  const usage = usePageData<WorkUsageResponse>(workUsagePath);
  const data = models.data;
  if (!data) return null;
  const current = routeModel(data, 'schedule', { schedule: schedule.model });
  if (!data.connections.some((item) => item.status === 'connected')) return null;
  return (
    <ModelPicker
      manageConnections={false}
      target={scheduleTarget(data, schedule, usage.data?.schedules[schedule.id])}
      label={
        current && !modelOf(data, current.selection) ? t('models.modelUnavailable') : undefined
      }
    />
  );
}

export function BotModel({ bot }: { bot: Bot }) {
  const data = useModels().data;
  if (!data) return null;
  return <ModelPicker manageConnections={false} target={botTarget(data, bot)} />;
}
