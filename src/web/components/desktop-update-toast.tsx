import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import {
  type DesktopUpdateStatus,
  desktopUpdateStatus,
  dismissDesktopUpdate,
  downloadDesktopUpdate,
  retryDesktopUpdate,
  subscribeDesktopUpdateStatus,
} from '../lib/desktop';
import { Button } from '../ui/controls';
import './desktop-update-toast.css';

const DESKTOP_DOWNLOAD_URL = 'https://nod.n8n.io/docs/get-started/install-desktop/';

type Pending = { key: string; action: 'retry' | 'dismiss' };
type Failed = { key: string; message: string };

function failureHeading(
  phase: 'checking' | 'preparing' | 'downloading' | 'restart',
  t: TFunction<'common'>,
): string {
  switch (phase) {
    case 'checking':
      return t('desktopUpdate.failChecking');
    case 'preparing':
      return t('desktopUpdate.failPreparing');
    case 'downloading':
      return t('desktopUpdate.failDownloading');
    case 'restart':
      return t('desktopUpdate.failRestart');
  }
}

export function DesktopUpdateToast() {
  const { t } = useTranslation('common');
  const [status, setStatus] = useState<DesktopUpdateStatus | undefined>();
  const [pending, setPending] = useState<Pending | undefined>();
  const [failed, setFailed] = useState<Failed | undefined>();

  useEffect(() => {
    let active = true;
    let received = false;
    const stop = subscribeDesktopUpdateStatus((next) => {
      received = true;
      setStatus(next);
    });
    void desktopUpdateStatus()?.then((initial) => {
      if (active && !received && initial) setStatus(initial);
    });
    return () => {
      active = false;
      stop();
    };
  }, []);

  const failure = status?.failure && !status.failure.dismissed ? status.failure : undefined;
  const activeKey = failure ? `failure:${failure.id}` : undefined;
  useEffect(() => {
    setFailed((current) => (current && current.key === activeKey ? current : undefined));
  }, [activeKey]);

  if (!status || !failure) return null;

  const busy = pending?.key === activeKey;
  const retrying = busy && pending?.action === 'retry';
  const dismissing = busy && pending?.action === 'dismiss';
  const run = (action: Pending['action'], work: () => Promise<void>) => {
    setPending({ key: `failure:${failure.id}`, action });
    setFailed(undefined);
    void work()
      .catch((error) => setFailed({ key: `failure:${failure.id}`, message: error.message }))
      .finally(() => setPending(undefined));
  };
  return (
    <aside className="desktop-update-toast" role="alert" aria-live="assertive">
      <div className="desktop-update-toast-content">
        <strong>{failureHeading(failure.phase, t)}</strong>
        <p>{failure.message}</p>
        {failed && failed.key === activeKey && <p role="alert">{failed.message}</p>}
        <div className="desktop-update-toast-actions">
          <Button
            size="sm"
            disabled={busy || status.checking}
            onClick={() => run('retry', () => retryDesktopUpdate(failure.id))}
          >
            {retrying || status.checking ? t('pleaseWait') : t('tryAgain')}
          </Button>
          <Button
            size="sm"
            variant="outline"
            render={
              <a
                href={DESKTOP_DOWNLOAD_URL}
                target="_blank"
                rel="noreferrer"
                onClick={(event) => {
                  event.preventDefault();
                  void downloadDesktopUpdate().catch((error) =>
                    setFailed({ key: `failure:${failure.id}`, message: error.message }),
                  );
                }}
              />
            }
          >
            {t('desktopUpdate.downloadManually')}
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={dismissing}
            onClick={() => run('dismiss', () => dismissDesktopUpdate(failure.id))}
          >
            {t('desktopUpdate.dismiss')}
          </Button>
        </div>
      </div>
    </aside>
  );
}
