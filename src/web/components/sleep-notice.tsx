import { useEffect, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { useAnalyticsView } from '../hooks/use-analytics-view';
import { analyticsForCurrentSession, type SleepNoticeSettings } from '../lib/analytics';
import { errorMessage, post } from '../lib/api';
import { useDesktopSettings } from './desktop-settings';
import { Button } from '../ui/controls';

let due = false;
const listeners = new Set<() => void>();

function publish(value: boolean) {
  if (due === value) return;
  due = value;
  for (const listener of listeners) listener();
}

export function useSleepNotice(value: boolean) {
  useEffect(() => {
    publish(value);
    return () => publish(false);
  }, [value]);
}

export function SleepNotice() {
  const shown = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => due,
    () => false,
  );
  const native = useDesktopSettings(shown);
  const { t } = useTranslation('common');
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState('');
  const settings = native.settings;
  const change = settings && {
    ...(settings.launchAtLogin ? {} : { launchAtLogin: true }),
    ...(settings.keepAwake ? {} : { keepAwake: true }),
  };
  const offer = change && Object.keys(change).length > 0 ? change : undefined;
  const state: SleepNoticeSettings = offer ? 'off' : settings ? 'on' : 'unknown';
  const ready = shown && Boolean(settings || native.error);
  const root = useAnalyticsView<HTMLElement, 'sleep_notice_viewed'>(
    'sleep_notice_viewed',
    { settings: state },
    'sleep-notice',
    ready && !busy,
  );
  if (!ready) return null;

  const close = async (choice: 'turn_on' | 'not_now' | 'ok') => {
    const capture = analyticsForCurrentSession();
    setBusy(true);
    setFailed('');
    try {
      if (choice === 'turn_on' && offer) await native.save(offer);
      await post('/api/sleep-notice');
      capture('sleep_notice_answered', { settings: state, choice });
      publish(false);
    } catch (cause) {
      setFailed(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };
  const disabled = busy || native.busy;

  return (
    <aside
      ref={root}
      className="desktop-update-toast"
      role="status"
      aria-label={t('sleep.schedulesAria')}
    >
      <div className="desktop-update-toast-content">
        <strong>{t('sleep.title')}</strong>
        <p>
          {t(offer ? 'sleep.offerBody' : settings ? 'sleep.keepAwakeBody' : 'sleep.cantRunBody')}
        </p>
        {failed && <p role="alert">{failed}</p>}
        <div className="desktop-update-toast-actions">
          {offer ? (
            <>
              <Button
                type="button"
                size="sm"
                disabled={disabled}
                onClick={() => void close('turn_on')}
              >
                {t('sleep.turnOn')}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={disabled}
                onClick={() => void close('not_now')}
              >
                {t('notNow')}
              </Button>
            </>
          ) : (
            <Button type="button" size="sm" disabled={disabled} onClick={() => void close('ok')}>
              {t('ok')}
            </Button>
          )}
        </div>
      </div>
    </aside>
  );
}
