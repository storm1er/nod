import { useTranslation } from 'react-i18next';
import { appPages } from '../../shared/app-links';
import type { ModelFailureSummary } from '../../shared/model-quota';
import { CircleAlert, ExternalLink } from '../ui/common-icons';
import { Button } from '../ui/ui';
import './model-failure.css';

export function modelFailureBlocksRetry(failure: ModelFailureSummary | undefined) {
  return ['credits_depleted', 'sign_in', 'zero_quota'].includes(failure?.kind ?? '');
}

export function ModelFailureFix({
  failure,
  onFollow,
}: {
  failure: ModelFailureSummary;
  onFollow?: () => void;
}) {
  const { t } = useTranslation('common');
  if (failure.kind === 'credits_depleted')
    return (
      <a
        className="button button-sm button-primary"
        href={failure.billingUrl ?? '/settings/models'}
        {...(failure.billingUrl ? { target: '_blank', rel: 'noreferrer' } : {})}
        onClick={onFollow}
      >
        {t('failure.addCredits')}
        {failure.billingUrl && <ExternalLink size={14} aria-hidden="true" />}
      </a>
    );
  const label =
    failure.kind === 'sign_in'
      ? t('failure.reconnect')
      : failure.kind === 'zero_quota'
        ? t('failure.chooseModel')
        : undefined;
  if (!label) return null;
  return (
    <a className="button button-sm button-primary" href="/settings/models" onClick={onFollow}>
      {label}
    </a>
  );
}

export function NoticeDetails({ children }: { children: string }) {
  const { t } = useTranslation('common');
  return (
    <details className="model-failure-details" data-analytics-private>
      <summary>{t('failure.details')}</summary>
      <pre>{children}</pre>
    </details>
  );
}

export type ModelRecovery = {
  tryAgain?: () => void;
  alternative?: { label: string; use: () => void };
  disabled: boolean;
};

export function ModelFailureCard({
  failure,
  alternative,
  onRetry,
  useAlternative,
  retryDisabled,
}: {
  failure: ModelFailureSummary;
  alternative?: string;
  onRetry?: () => void;
  useAlternative?: ModelRecovery['alternative'];
  retryDisabled?: boolean;
}) {
  const { t } = useTranslation('common');
  const blocked = modelFailureBlocksRetry(failure);
  return (
    <section className="chat-notice model-failure-card" aria-label={failure.sentence}>
      <header className="chat-notice-header">
        <CircleAlert size={16} className="chat-notice-icon" aria-hidden="true" />
        <span className="chat-notice-title">{failure.sentence}</span>
      </header>
      <p className="chat-notice-text">
        {failure.guidance}
        {alternative ? ` ${alternative}` : ''}
      </p>
      <div className="chat-notice-actions">
        <ModelFailureFix failure={failure} />
        {useAlternative && (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={retryDisabled}
            onClick={useAlternative.use}
          >
            {t('failure.useModel', { label: useAlternative.label })}
          </Button>
        )}
        {onRetry && !blocked && (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={retryDisabled}
            onClick={onRetry}
          >
            {t('tryAgain')}
          </Button>
        )}
        {!blocked && (
          <a className="chat-notice-link" href="/settings/models">
            {appPages['/settings/models']}
          </a>
        )}
      </div>
      <NoticeDetails>{failure.details}</NoticeDetails>
    </section>
  );
}

export function ModelFailureInline({
  failure,
  prefix,
  code,
  showDetails = true,
}: {
  failure: ModelFailureSummary;
  prefix?: string;
  code?: string;
  showDetails?: boolean;
}) {
  const { t } = useTranslation('common');
  return (
    <div className="model-failure-inline">
      <p className="model-failure-inline-lead">
        {prefix}
        <strong>{failure.title}.</strong> {failure.guidance}
        {failure.status && <code className="model-failure-badge">{failure.status}</code>}
        {code && <code className="model-failure-badge">{code}</code>}
      </p>
      {showDetails && (
        <details className="model-failure-details" data-analytics-private>
          <summary>{t('failure.providerDetails')}</summary>
          <pre>{failure.details}</pre>
        </details>
      )}
    </div>
  );
}
