import { useTranslation } from 'react-i18next';
import type { Task, TaskStatus } from '../../shared/contracts';

export const taskLabelKeys: Record<TaskStatus, string> = {
  queued: 'settings:tasks.status.queued',
  failed: 'settings:tasks.status.failed',
  working: 'settings:tasks.status.working',
  needs_you: 'settings:tasks.status.needsYou',
  waiting: 'settings:tasks.status.waiting',
  scheduled: 'settings:tasks.status.checkingBack',
  done: 'settings:tasks.status.done',
  cancelled: 'settings:tasks.status.stopped',
};

export function useTaskHeadline() {
  const { t } = useTranslation('settings');
  return (task: Task) => {
    if (task.status === 'done') return task.result || t('tasks.finishedWithoutResult');
    if (task.status === 'cancelled') return task.result || task.now;
    if (task.status === 'needs_you') return task.question ?? t('tasks.replyToContinue');
    if (task.status === 'failed') return t('tasks.failedHeadline');
    return task.now;
  };
}
