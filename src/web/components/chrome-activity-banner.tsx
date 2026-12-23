import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../ui/controls';
import { api, post } from '../lib/api';
import type { ChromeBrowserStatus } from './chrome-browser-settings';

export function ChromeActivityBanner() {
  const { t } = useTranslation('settings');
  const [status, setStatus] = useState<ChromeBrowserStatus | null>(null);
  const [stopping, setStopping] = useState(false);

  useEffect(() => {
    let active = true;
    const poll = () => {
      void api<ChromeBrowserStatus>('/api/chrome-browser')
        .then((next) => {
          if (active) setStatus(next);
        })
        .catch(() => {});
    };
    poll();
    window.addEventListener('nod:chrome', poll);
    return () => {
      active = false;
      window.removeEventListener('nod:chrome', poll);
    };
  }, []);

  useEffect(() => {
    if (!status?.available || !status.enabled) return;
    let active = true;
    const timer = window.setInterval(() => {
      void api<ChromeBrowserStatus>('/api/chrome-browser')
        .then((next) => {
          if (active) setStatus(next);
        })
        .catch(() => {});
    }, 10_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [status?.available, status?.enabled]);

  if (!status?.available || !status.connected || !status.activeTab) return null;

  const stop = () => {
    setStopping(true);
    void post<ChromeBrowserStatus>('/api/chrome-browser/stop', {})
      .then((next) => setStatus(next))
      .catch(() => {})
      .finally(() => setStopping(false));
  };

  return (
    <aside
      className="desktop-update-toast"
      role="status"
      aria-label={t('chromeBrowser.activityAria')}
    >
      <div className="desktop-update-toast-content">
        <strong>{t('chromeBrowser.activityTitle')}</strong>
        <p>
          {status.activeTab.host || status.activeTab.url}
          {status.profileName ? ` · ${status.profileName}` : ''}
        </p>
        <div className="desktop-update-toast-actions">
          <Button type="button" size="sm" variant="secondary" disabled={stopping} onClick={stop}>
            {stopping ? 'Stopping...' : 'Stop'}
          </Button>
        </div>
      </div>
    </aside>
  );
}
