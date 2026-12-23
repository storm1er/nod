import { Fragment, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { ApprovalState, MessageApproval } from '../../shared/contracts';
import type { AskReason } from '../../shared/trust';
import { errorMessage } from '../lib/api';
import { ChoiceBadge, ChoiceCopy } from './choice';
import { AlertCircle, ArrowDown, Check, LoaderCircle, X } from '../ui/common-icons';
import { ServiceLogo } from './service-logo';
import { Button } from '../ui/ui';
import './action-card.css';

export function ActionCard({
  label,
  title,
  logo,
  settled = false,
  footer,
  children,
}: {
  label: string;
  title?: ReactNode;
  logo?: ReactNode;
  settled?: boolean;
  footer?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section
      className={`action-card${settled ? ' action-card-settled' : ''}`}
      aria-label={label}
      data-analytics-private
    >
      {title && (
        <>
          <header className="action-card-header">
            {logo}
            <h3 className="action-card-title">{title}</h3>
          </header>
          <div className="action-card-divider" aria-hidden="true" />
        </>
      )}
      <div className="action-card-body">{children}</div>
      {footer}
    </section>
  );
}

export function ApprovalFields({
  fields,
  body,
  bodyCut = false,
}: {
  fields: Array<{ label: string; value: string }>;
  body?: string;
  bodyCut?: boolean;
}) {
  const { t } = useTranslation('common');
  return (
    <>
      <dl className="action-card-fields">
        {fields.map((field) => (
          <Fragment key={field.label}>
            <dt>{field.label}</dt>
            <dd>{field.value}</dd>
          </Fragment>
        ))}
      </dl>
      {body && <div className="action-card-content">{body}</div>}
      {bodyCut && <p className="action-card-cut">{t('actionCard.bodyCut')}</p>}
    </>
  );
}

const askTexts: Record<AskReason, string> = {
  unrequested: 'Your messages and rules don’t cover this',
  rule: 'One of your rules asks first',
  background: 'Your notification rule doesn’t cover this',
  schedule: 'The schedule doesn’t cover this',
  check_failed: 'The action check failed',
  answer_rejected: 'The action check gave no usable answer',
};

function ApprovalReason({
  approval: { reason, trustCheck: check },
}: {
  approval: MessageApproval;
}) {
  if (!reason) return null;
  const detail =
    reason === 'answer_rejected' && check && 'rejection' in check
      ? [check.rejection]
      : reason === 'check_failed' && check && !('rejection' in check)
        ? [check.errorClass, check.status && `HTTP ${check.status}`, check.code].filter(Boolean)
        : undefined;
  return (
    <p className="approval-reason">
      {askTexts[reason]}
      {detail?.length ? ` (${detail.join(', ')})` : ''}
    </p>
  );
}

type Answer = (approved: boolean, label: string) => Promise<boolean | 'unavailable'>;

function useApproval(approval: MessageApproval, disabled: boolean, onAnswer?: Answer) {
  const { t } = useTranslation('common');
  const [answered, setAnswered] = useState<ApprovalState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (approval.state === 'pending') return;
    setAnswered(null);
    setError('');
  }, [approval.state]);
  async function answer(approved: boolean, label: string) {
    if (!onAnswer || busy || disabled) return;
    setBusy(true);
    setError('');
    const focused = document.activeElement;
    const message = focused?.closest<HTMLElement>('[data-message-id]');
    try {
      const sent = await onAnswer(approved, label);
      if (
        sent === true &&
        message?.isConnected &&
        (document.activeElement === focused ||
          (document.activeElement === document.body && !focused?.isConnected))
      )
        message.focus({ preventScroll: true });
      if (!mounted.current) return;
      if (sent === 'unavailable') setError(t('actionCard.unavailableAnswer'));
      else if (sent) setAnswered(approved ? 'working' : 'declined');
      else setError(t('actionCard.answerSendFailed'));
    } catch (cause) {
      if (mounted.current) setError(errorMessage(cause));
    } finally {
      if (mounted.current) setBusy(false);
    }
  }
  return {
    state: approval.state === 'pending' && answered ? answered : approval.state,
    locked: busy || disabled || !onAnswer,
    error,
    answer,
  };
}

function ApprovalStatus({
  state,
  sends = false,
  notRun = false,
}: {
  state: ApprovalState;
  sends?: boolean;
  notRun?: boolean;
}) {
  const { t } = useTranslation('common');
  return (
    <span className="action-card-status" data-state={state} role="status">
      {state === 'working' && <LoaderCircle size={16} className="spin" aria-hidden="true" />}
      {state === 'done' && <Check size={16} aria-hidden="true" />}
      {state === 'declined' && <X size={16} aria-hidden="true" />}
      {state === 'working'
        ? sends
          ? t('actionCard.sending')
          : t('actionCard.working')
        : state === 'done'
          ? sends
            ? t('actionCard.sent')
            : t('actionCard.done')
          : state === 'declined'
            ? t('actionCard.cancelled')
            : notRun
              ? t('actionCard.notRun')
              : t('actionCard.expired')}
    </span>
  );
}

function UncertainNote({ app }: { app: string }) {
  const { t } = useTranslation('common');
  return (
    <div className="action-card-note" role="status">
      <p className="action-card-note-title">
        <AlertCircle size={16} aria-hidden="true" />
        {t('actionCard.mayHaveRun')}
      </p>
      <p>{app ? t('actionCard.uncertainBody', { app }) : t('actionCard.uncertainBodyNoApp')}</p>
    </div>
  );
}

interface ApprovalProps {
  approval: MessageApproval;
  disabled?: boolean;
  onAnswer?: Answer;
  onStopTask?(): Promise<void>;
  taskStopped?: boolean;
  children: ReactNode;
}

function declineLabel(approval: MessageApproval, no: string, cancel: string) {
  return approval.decline ?? (/^cancel\b/i.test(approval.title) ? no : cancel);
}

export function ApprovalChoiceCard({
  approval,
  disabled = false,
  onAnswer,
  onStopTask,
  taskStopped = false,
  children,
}: ApprovalProps) {
  const id = useId();
  const { t } = useTranslation('common');
  const { state, locked, error, answer } = useApproval(approval, disabled, onAnswer);
  const [stopping, setStopping] = useState(false);
  const [stopped, setStopped] = useState(false);
  const [stopError, setStopError] = useState('');
  const task = Boolean(onStopTask);
  const rows = task
    ? [approval.title, t('actionCard.skipStep'), t('actionCard.stopTask')]
    : [approval.title, declineLabel(approval, t('actionCard.no'), t('cancel'))];
  const ended =
    task &&
    (stopped || taskStopped) &&
    (state === 'pending' || (state === 'expired' && !approval.failure));
  const chosen = ended ? 2 : state === 'declined' ? 1 : 0;
  const stop = async () => {
    if (!onStopTask || stopping || locked) return;
    setStopping(true);
    setStopError('');
    try {
      await onStopTask();
      setStopped(true);
    } catch (cause) {
      setStopError(errorMessage(cause));
    } finally {
      setStopping(false);
    }
  };
  return (
    <section
      className={`action-card choice-card${state === 'pending' && !ended ? '' : ' action-card-settled'}`}
      aria-labelledby={`${id}-question`}
      data-analytics-private
    >
      <div className="choice-card-heading">
        <div id={`${id}-question`} className="choice-card-title">
          {children}
        </div>
        <ApprovalReason approval={approval} />
      </div>
      {state === 'pending' && !ended ? (
        <div className="choice-card-list" role="group" aria-labelledby={`${id}-question`}>
          {rows.map((label, index) => (
            <button
              key={label}
              type="button"
              className="choice-card-row"
              aria-disabled={locked || stopping}
              onClick={() => {
                if (stopping) return;
                setStopError('');
                if (index === 2) void stop();
                else void answer(index === 0, label);
              }}
            >
              <ChoiceBadge index={index} />
              <ChoiceCopy label={stopping && index === 2 ? t('actionCard.stopping') : label} />
            </button>
          ))}
        </div>
      ) : (
        <div className="choice-card-list" role="group" aria-label={t('actionCard.yourAnswer')}>
          <div className="choice-card-row choice-card-chosen">
            {(ended || state !== 'expired') && <ChoiceBadge index={chosen} on />}
            <ChoiceCopy
              label={
                ended
                  ? t('actionCard.taskStopped')
                  : state === 'expired'
                    ? approval.failure
                      ? t('actionCard.notRun')
                      : t('actionCard.expired')
                    : rows[chosen]!
              }
            />
            {(state === 'working' || state === 'done') && <ApprovalStatus state={state} />}
          </div>
        </div>
      )}
      {stopError && (
        <div className="choice-card-footer">
          <p className="choice-card-error" role="alert">
            {stopError}
          </p>
        </div>
      )}
      {state === 'uncertain' && <UncertainNote app={approval.app} />}
      {approval.failure && (
        <div className="choice-card-footer">
          <p className="choice-card-error" role="alert">
            {approval.failure}
          </p>
        </div>
      )}
      {error && (
        <div className="choice-card-footer">
          <p className="choice-card-error" role="alert">
            {error}
          </p>
        </div>
      )}
    </section>
  );
}

export function ApprovalCard({ approval, disabled = false, onAnswer, children }: ApprovalProps) {
  const { t } = useTranslation('common');
  const { state, locked, error, answer } = useApproval(approval, disabled, onAnswer);
  const verb = approval.title.split(' ')[0] || t('actionCard.approve');
  const refusal = declineLabel(approval, t('actionCard.no'), t('cancel'));
  return (
    <ActionCard
      label={approval.app ? `${approval.app}: ${approval.title}` : approval.title}
      title={approval.title}
      logo={approval.slug ? <ServiceLogo slug={approval.slug} size={20} /> : undefined}
      settled={state !== 'pending'}
      footer={
        state === 'pending' ? (
          <div className="action-card-actions">
            {error && (
              <p className="action-card-error" role="alert">
                {error}
              </p>
            )}
            <Button
              type="button"
              variant="ghost"
              aria-disabled={locked}
              onClick={() => void answer(false, refusal)}
            >
              {refusal}
            </Button>
            <Button
              type="button"
              variant={
                approval.destructive || /^(delete|remove|trash)\b/i.test(verb)
                  ? 'destructive'
                  : 'default'
              }
              aria-disabled={locked}
              onClick={() => void answer(true, verb)}
            >
              {verb}
            </Button>
          </div>
        ) : state === 'uncertain' ? (
          <UncertainNote app={approval.app} />
        ) : (
          <div className="action-card-footer">
            <ApprovalStatus
              state={state}
              sends={approval.sends ?? verb === 'Send'}
              notRun={Boolean(approval.failure)}
            />
          </div>
        )
      }
    >
      {children}
      <ApprovalReason approval={approval} />
      {approval.failure && (
        <p className="action-card-error" role="alert">
          {approval.failure}
        </p>
      )}
    </ActionCard>
  );
}

export function CodeRequestCard() {
  const { t } = useTranslation('common');
  return (
    <ActionCard label={t('actionCard.waitingCode')} title={t('actionCard.cardCodeTitle')}>
      <div className="code-card-slots" aria-hidden="true">
        {Array.from({ length: 3 }, (_, index) => (
          <span key={index} />
        ))}
      </div>
      <p className="code-card-hint">
        <ArrowDown size={16} aria-hidden="true" />
        {t('actionCard.cardCodeHint')}
      </p>
    </ActionCard>
  );
}
