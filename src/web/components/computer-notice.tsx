import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../ui/controls';
import {
  chooseDesktopComputerFolder,
  desktopStatus,
  importDesktopRuntime,
  installDesktopWsl,
  resetDesktopComputer,
  retryDesktopComputer,
  subscribeDesktopStatus,
  type DesktopStatus,
} from '../lib/desktop';

export function ComputerNotice() {
  const { t } = useTranslation('common');
  const [status, setStatus] = useState<DesktopStatus>();
  const [dismissed, setDismissed] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string>();

  useEffect(() => {
    let received = false;
    const unsubscribe = subscribeDesktopStatus((value) => {
      received = true;
      setStatus(value);
    });
    void desktopStatus()
      ?.then((value) => {
        if (!received) setStatus(value);
      })
      .catch(() => {});
    return unsubscribe;
  }, []);

  const runtime = status?.runtime;
  const message = runtime?.message ?? '';
  if (status?.phase !== 'ready' || runtime?.phase !== 'error' || dismissed === message) return null;

  const [label, action] = runtime.needsWsl
    ? [t('computer.installWsl'), installDesktopWsl]
    : runtime.needsStorage
      ? [t('computer.chooseFolder'), chooseDesktopComputerFolder]
      : runtime.needsRuntimeArchive
        ? [t('computer.chooseRuntime'), importDesktopRuntime]
        : [t('tryAgain'), retryDesktopComputer];

  const act = (action: () => Promise<unknown>) => {
    setBusy(true);
    setFailed(undefined);
    void action()
      .catch((error: Error) => setFailed(error.message))
      .finally(() => setBusy(false));
  };

  return (
    <aside className="desktop-update-toast" role="status" aria-label={t('computer.computerAria')}>
      <div className="desktop-update-toast-content">
        <strong>{t('computer.unavailableTitle')}</strong>
        <p role="alert">{message}</p>
        <p>{t('computer.keepWorking')}</p>
        {failed && <p role="alert">{failed}</p>}
        <div className="desktop-update-toast-actions">
          <Button type="button" size="sm" disabled={busy} onClick={() => act(action)}>
            {busy ? t('pleaseWait') : label}
          </Button>
          {runtime.needsComputerReset && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={busy}
              onClick={() => act(resetDesktopComputer)}
            >
              {t('computer.resetComputer')}
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={() => setDismissed(message)}
          >
            {t('notNow')}
          </Button>
        </div>
      </div>
    </aside>
  );
}
