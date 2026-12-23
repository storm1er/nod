import { CircleCheck, CircleDashed, LoaderCircle, MessageCircle, CircleAlert } from '../ui/icons';
import type { TurnStatus } from '../../shared/contracts';

export const statusLabelKeys: Record<TurnStatus, string> = {
  queued: 'common:turnStatus.queued',
  running: 'common:turnStatus.running',
  waiting: 'common:turnStatus.waiting',
  succeeded: 'common:turnStatus.succeeded',
  failed: 'common:turnStatus.failed',
  cancelled: 'common:turnStatus.cancelled',
};

export function StatusIcon({ status }: { status: TurnStatus }) {
  if (status === 'running') return <LoaderCircle size={16} className="spin" aria-hidden="true" />;
  if (status === 'waiting') return <MessageCircle size={16} aria-hidden="true" />;
  if (status === 'succeeded') return <CircleCheck size={16} aria-hidden="true" />;
  if (status === 'failed') return <CircleAlert size={16} aria-hidden="true" />;
  return <CircleDashed size={16} aria-hidden="true" />;
}
