import type { ProactiveIssue } from '../../shared/proactivity';
import { useTranslation } from 'react-i18next';
import { Button, Loading, Notice } from '../ui/ui';
import { usePageData } from '../hooks/use-page-data';
import { navigate } from '../lib/navigation';
import { safeMessageLink } from '../lib/message-links';
import { formatDateTime, useDateFormat } from '../lib/date-format';
import './prepared.css';

export function PreparedWork({ id }: { id: string }) {
  const { t } = useTranslation('common');
  const { data, error, refresh } = usePageData<ProactiveIssue>(`/api/prepared/${id}`);
  const format = useDateFormat();
  return (
    <div className="content-page secondary-page prepared-work" data-analytics-private>
      <Button variant="ghost" onClick={() => navigate('/')}>
        {t('backToChat')}
      </Button>
      {error ? (
        <>
          <Notice>{t('prepared.loadFailed', { error })}</Notice>
          <Button variant="outline" onClick={() => void refresh()}>
            {t('tryAgain')}
          </Button>
        </>
      ) : !data ? (
        <Loading />
      ) : (
        <>
          <header className="page-heading prepared-work-heading">
            <h1 className="page-title">{data.title}</h1>
            <p className="prepared-work-time">
              {t('prepared.lastUpdated')}{' '}
              <time dateTime={data.updatedAt}>{formatDateTime(data.updatedAt, format)}</time>
            </p>
          </header>
          {(data.state === 'resolved' || data.state === 'dismissed') && (
            <Notice kind="info">
              {t(data.state === 'resolved' ? 'prepared.resolved' : 'prepared.dismissed')}
            </Notice>
          )}
          <section aria-label={t('prepared.resultAria')}>
            <div className="prepared-work-draft">{data.draft}</div>
          </section>
          {data.unknowns.length > 0 && (
            <section className="prepared-work-notes">
              <h2>{t('prepared.needsChecking')}</h2>
              <ul>
                {data.unknowns.map((unknown, index) => (
                  <li key={index}>{unknown}</li>
                ))}
              </ul>
            </section>
          )}
          <section className="prepared-work-sources">
            <h2>{t('prepared.sources')}</h2>
            <ul>
              {data.sources.map((source) => {
                const link = source.url
                  ? safeMessageLink(source.url, window.location.origin)
                  : null;
                return (
                  <li key={`${source.sourceId}:${source.id}`}>
                    {link?.kind === 'external' ? (
                      <a href={link.href} target="_blank" rel="noreferrer">
                        {source.label}
                      </a>
                    ) : (
                      source.label
                    )}
                  </li>
                );
              })}
            </ul>
          </section>
        </>
      )}
    </div>
  );
}
