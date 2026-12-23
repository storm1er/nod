import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { scheduleRunLate, type ScheduleRunPresentation } from '../../shared/presentation';
import { appPages } from '../../shared/app-links';
import { describeModelFailure, modelFailureAlternative } from '../../shared/model-quota';
import { useAnalyticsView } from '../hooks/use-analytics-view';
import {
  analyticsForCurrentSession,
  captureAnalytics,
  type ScheduleNoticeKind,
} from '../lib/analytics';
import { api, errorMessage } from '../lib/api';
import { browserDateFormat, formatDateTime, formatTime, useDateFormat } from '../lib/date-format';
import { schedulesPath, uncertainScheduleMutation } from '../lib/schedule-reconciliation';
import { Check, CircleAlert, Play, Server } from '../ui/icons';
import { ModelFailureFix, modelFailureBlocksRetry, NoticeDetails } from './model-failure';
import { Button } from '../ui/ui';
import './schedule-run.css';

function firstSentence(text: string) {
  const sentence = text.trim().split(/(?<=[.!?])\s/)[0] ?? '';
  return sentence.length > 200 ? '' : /[.!?]$/.test(sentence) ? sentence : `${sentence}.`;
}

function noticeKind(run: ScheduleRunPresentation): ScheduleNoticeKind {
  if (run.outcome === 'ran') return scheduleRunLate(run) ? 'ran_late' : 'ran_after_skips';
  return run.link === 'models'
    ? 'failed_model'
    : run.link === 'usage'
      ? 'failed_usage'
      : run.code && run.code !== 'owner_instruction_unavailable'
        ? 'failed_offline'
        : 'failed_other';
}

function RunNow({ run, onStarted }: { run: ScheduleRunPresentation; onStarted: () => void }) {
  const { t } = useTranslation('settings');
  const [state, setState] = useState<'idle' | 'busy'>('idle');
  const [error, setError] = useState('');
  const pending = useRef<{ requestId: string; expectedRevision: number } | null>(null);
  async function start() {
    setState('busy');
    setError('');
    const input = (pending.current ??= {
      requestId: crypto.randomUUID(),
      expectedRevision: run.revision,
    });
    const capture = analyticsForCurrentSession();
    try {
      await api(`${schedulesPath}/${encodeURIComponent(run.scheduleId)}/run`, {
        method: 'POST',
        body: JSON.stringify(input),
        signal: AbortSignal.timeout(45_000),
      });
      pending.current = null;
      capture('schedule_notice_action', { kind: noticeKind(run), action: 'run_now' });
      onStarted();
    } catch (cause) {
      const uncertain = uncertainScheduleMutation(cause);
      if (!uncertain) pending.current = null;
      setError(
        uncertain
          ? t('schedules.runNoticeUnconfirmed', { error: errorMessage(cause) })
          : errorMessage(cause),
      );
      setState('idle');
    }
  }
  return (
    <>
      <Button
        type="button"
        size="sm"
        variant="secondary"
        disabled={state === 'busy'}
        onClick={() => void start()}
      >
        <Play size={14} aria-hidden="true" />
        {state === 'busy' ? t('schedules.starting') : t('schedules.runNow')}
      </Button>
      {error && (
        <p className="schedule-run-error" role="alert">
          {error}
        </p>
      )}
    </>
  );
}

export function ScheduleRunTrack({ run }: { run: ScheduleRunPresentation }) {
  const { t } = useTranslation('settings');
  const format = useDateFormat();
  const zoned = browserDateFormat(format, run.timeZone);
  const [restarted, setRestarted] = useState(false);
  const kind = noticeKind(run);
  const root = useAnalyticsView<HTMLElement, 'schedule_notice_viewed'>(
    'schedule_notice_viewed',
    { kind },
    `${run.scheduleId}:${run.dueAt}`,
  );
  const followed = (action: 'models' | 'usage' | 'server') => () =>
    captureAnalytics('schedule_notice_action', { kind, action });
  const failed = run.outcome === 'failed';
  const late = scheduleRunLate(run);
  const lateMinutes = Math.round((Date.parse(run.startedAt) - Date.parse(run.dueAt)) / 60_000);
  const lateHours = Math.floor(lateMinutes / 60);
  const lateness = lateHours
    ? t('schedules.durationHoursMinutes', { hours: lateHours, minutes: lateMinutes % 60 })
    : t('schedules.durationMinutes', { minutes: lateMinutes });
  const day = (value: string | number) =>
    new Intl.DateTimeFormat('en-CA', { timeZone: zoned.timeZone }).format(new Date(value));
  const time = (value: string) =>
    day(value) === day(Date.now())
      ? formatTime(value, zoned)
      : formatDateTime(value, zoned, { weekday: true });
  const stopped = Math.min(run.skipped.filter((skip) => skip.reason === 'stopped').length, 100);
  const paused = Math.min(run.skipped.filter((skip) => skip.reason === 'paused').length, 100);
  const incomplete = Math.min(
    run.skipped.filter((skip) => skip.reason === 'instruction').length,
    100,
  );
  const skipped = [
    stopped ? t('schedules.noticeSkippedStopped', { count: stopped }) : '',
    paused ? t('schedules.noticeSkippedPaused', { count: paused }) : '',
    incomplete ? t('schedules.noticeSkippedIncomplete', { count: incomplete }) : '',
  ]
    .filter(Boolean)
    .join(' ');
  const settled = !failed || restarted;
  const modelFailure =
    failed && run.link === 'models' && run.reason ? describeModelFailure(run.reason) : undefined;
  const reason = !failed
    ? ''
    : modelFailure
      ? modelFailure.sentence
      : run.link === 'models'
        ? t('schedules.noticeModelFailed')
        : firstSentence(run.reason ?? '') || t('schedules.noticeUnknown');
  const alternative = modelFailure ? modelFailureAlternative(run.reason ?? '') : undefined;
  const stated = run.reason?.trim().replace(/(?<![.!?])$/, '.');
  const needsInstruction = run.code === 'owner_instruction_unavailable';
  const details = modelFailure
    ? modelFailure.details
    : [stated !== reason ? run.reason : '', needsInstruction ? '' : run.code]
        .filter(Boolean)
        .join(' · ');
  const blocked = run.link === 'usage' || needsInstruction || modelFailureBlocksRetry(modelFailure);
  const headline = failed
    ? run.acted
      ? t('schedules.noticeFailedActedTitle', { title: run.title, when: time(run.startedAt) })
      : t('schedules.noticeFailedTitle', { title: run.title, when: time(run.dueAt) })
    : late
      ? t('schedules.noticeRanLateTitle', { title: run.title })
      : t('schedules.noticeRanAfterSkipsTitle', { title: run.title });
  return (
    <section
      ref={root}
      className="chat-notice"
      data-tone={settled ? 'done' : 'error'}
      aria-label={headline}
    >
      <header className="chat-notice-header">
        {settled ? (
          <Check size={16} className="chat-notice-icon" aria-hidden="true" />
        ) : (
          <CircleAlert size={16} className="chat-notice-icon" aria-hidden="true" />
        )}
        <span className="chat-notice-title">{headline}</span>
      </header>
      {failed ? (
        <p className="chat-notice-text">
          {reason}
          {needsInstruction ? ` ${t('schedules.noticeReviewInstruction')}` : ''}
          {alternative ? ` ${alternative}` : ''}
          {run.acted ? ` ${t('schedules.noticeOutsideAction')}` : ''}
          {late ? ` ${t('schedules.noticeTriedAt', { when: time(run.startedAt) })}` : ''}
        </p>
      ) : (
        late && (
          <p className="chat-notice-text">
            {t('schedules.noticeLateDetail', {
              due: time(run.dueAt),
              started: time(run.startedAt),
              late: lateness,
            })}
          </p>
        )
      )}
      {skipped && <p className="chat-notice-text chat-notice-quiet">{skipped}</p>}
      {settled ? (
        <p className="chat-notice-text chat-notice-quiet" role="status">
          {restarted ? `${t('schedules.noticeStartedNow')} ` : ''}
          {t('schedules.noticeNoAction')}
        </p>
      ) : (
        <div className="chat-notice-actions">
          {modelFailure && <ModelFailureFix failure={modelFailure} onFollow={followed('models')} />}
          {run.link === 'usage' && (
            <a
              className="button button-sm button-primary"
              href="/usage"
              onClick={followed('usage')}
            >
              {t('schedules.raiseLimit')}
            </a>
          )}
          {!blocked && !run.acted && <RunNow run={run} onStarted={() => setRestarted(true)} />}
          {run.link === 'server' && (
            <a
              className="chat-notice-link"
              href="https://nod.n8n.io/docs/deploy/self-host/"
              target="_blank"
              rel="noreferrer"
              onClick={followed('server')}
            >
              <Server size={14} aria-hidden="true" />
              {t('schedules.sleepDocLink')}
            </a>
          )}
          {run.link === 'models' && !blocked && (
            <a className="chat-notice-link" href="/settings/models" onClick={followed('models')}>
              {appPages['/settings/models']}
            </a>
          )}
        </div>
      )}
      {failed && !settled && details && <NoticeDetails>{details}</NoticeDetails>}
    </section>
  );
}
