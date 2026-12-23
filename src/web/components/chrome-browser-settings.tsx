import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { KeepOutList } from './keep-out-list';
import { Switch } from '../ui/check-controls';
import { SettingRow } from '../ui/setting-row';
import { Button, Input, Notice } from '../ui/ui';
import { api, errorMessage, post } from '../lib/api';
import { usePageData } from '../hooks/use-page-data';

export type ChromeBrowserStatus = {
  available: boolean;
  enabled: boolean;
  allowAllSites: boolean;
  chromeInstalled: boolean;
  nativeHostRegistered: boolean;
  connected: boolean;
  extensionVersion: string | null;
  profileName: string | null;
  activeTab: { tabId: number; url: string; host: string; title: string } | null;
  installUrl: string | null;
  bridgeError?: string | null;
  allowedHosts: string[];
  onceHosts: string[];
};

const path = '/api/chrome-browser';

export function ChromeBrowserSettings() {
  const { t } = useTranslation('settings');
  const { data, error: loadError, update, refresh } = usePageData<ChromeBrowserStatus>(path);
  const [busy, setBusy] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [hostInput, setHostInput] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    if (!connecting || data?.connected) {
      if (data?.connected && connecting) setConnecting(false);
      return;
    }
    const timer = window.setInterval(() => {
      void refresh();
    }, 2000);
    return () => window.clearInterval(timer);
  }, [connecting, data?.connected, refresh]);

  if (!data) {
    return loadError ? (
      <section className="account-region">
        <Notice>{loadError}</Notice>
        <Button variant="secondary" size="sm" onClick={() => void refresh()}>
          {t('dialog.tryAgain')}
        </Button>
      </section>
    ) : null;
  }

  if (!data.available) {
    return (
      <section className="account-region">
        <p className="field-hint">{t('chromeBrowser.desktopOnly')}</p>
      </section>
    );
  }

  async function save(request: () => Promise<ChromeBrowserStatus>): Promise<boolean> {
    setBusy(true);
    setError('');
    try {
      const saved = await request();
      update(() => saved);
      return true;
    } catch (failure) {
      setError(errorMessage(failure));
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function addHost() {
    const trimmed = hostInput.trim();
    if (!trimmed) return;
    await save(() =>
      post<ChromeBrowserStatus>(`${path}/allow-host`, { host: trimmed, mode: 'always' }),
    );
    setHostInput('');
  }

  const connectionSummary = data.connected
    ? data.extensionVersion
      ? t('chromeBrowser.connectedVersion', {
          profile: data.profileName || t('chromeBrowser.defaultProfile'),
          version: data.extensionVersion,
        })
      : t('chromeBrowser.connected', {
          profile: data.profileName || t('chromeBrowser.defaultProfile'),
        })
    : data.bridgeError
      ? t('chromeBrowser.bridgeError', { error: data.bridgeError })
      : connecting
        ? t('chromeBrowser.waiting')
        : data.chromeInstalled
          ? t('chromeBrowser.notConnected')
          : t('chromeBrowser.notDetected');

  return (
    <>
      <section className="account-region">
        <SettingRow label={t('chromeBrowser.title')} description={t('chromeBrowser.hint')}>
          <Switch
            checked={data.enabled}
            disabled={busy}
            aria-label={t('chromeBrowser.title')}
            onCheckedChange={(enabled) =>
              void save(() =>
                api<ChromeBrowserStatus>(path, {
                  method: 'PATCH',
                  body: JSON.stringify({ enabled }),
                }),
              )
            }
          />
        </SettingRow>
      </section>

      {data.enabled && (
        <section className="account-region">
          <SettingRow
            label={connectionSummary}
            description={
              data.connected ? t('chromeBrowser.pairHint') : t('chromeBrowser.installHint')
            }
          >
            {data.connected ? (
              <Button
                variant="secondary"
                size="sm"
                disabled={busy}
                onClick={() => void save(() => post<ChromeBrowserStatus>(`${path}/disconnect`, {}))}
              >
                {t('chromeBrowser.disconnect')}
              </Button>
            ) : (
              <Button
                variant="secondary"
                size="sm"
                disabled={busy || !data.chromeInstalled}
                onClick={() => {
                  setConnecting(true);
                  void save(() => post<ChromeBrowserStatus>(`${path}/connect`, {})).then((ok) => {
                    if (!ok) setConnecting(false);
                  });
                }}
              >
                {connecting ? t('chromeBrowser.connecting') : t('chromeBrowser.connectChrome')}
              </Button>
            )}
          </SettingRow>
        </section>
      )}

      {data.enabled && data.activeTab && (
        <section className="account-region">
          <SettingRow
            label={t('chromeBrowser.activeTab', {
              site: data.activeTab.host || data.activeTab.url,
            })}
          >
            <Button
              variant="secondary"
              size="sm"
              disabled={busy}
              onClick={() => void save(() => post<ChromeBrowserStatus>(`${path}/stop`, {}))}
            >
              {t('chromeBrowser.stop')}
            </Button>
          </SettingRow>
        </section>
      )}

      {data.enabled && (
        <section className="account-region">
          <SettingRow
            label={t('chromeBrowser.allowAll')}
            description={
              data.allowAllSites ? t('chromeBrowser.allowAllOn') : t('chromeBrowser.allowAllOff')
            }
          >
            <Switch
              checked={data.allowAllSites}
              disabled={busy}
              aria-label={t('chromeBrowser.allowAll')}
              onCheckedChange={(allowAllSites) =>
                void save(() =>
                  api<ChromeBrowserStatus>(path, {
                    method: 'PATCH',
                    body: JSON.stringify({ allowAllSites }),
                  }),
                )
              }
            />
          </SettingRow>
        </section>
      )}

      {data.enabled && !data.allowAllSites && (
        <section className="account-region">
          <SettingRow
            label={t('chromeBrowser.allowedDomain')}
            description={t('chromeBrowser.allowedDomainHint')}
          >
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <Input
                type="text"
                value={hostInput}
                disabled={busy}
                placeholder="vercel.com"
                aria-label={t('chromeBrowser.domainAria')}
                onChange={(event) => setHostInput(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') void addHost();
                }}
              />
              <Button
                variant="secondary"
                size="sm"
                disabled={busy || !hostInput.trim()}
                onClick={() => void addHost()}
              >
                {t('chromeBrowser.allowSite')}
              </Button>
            </div>
          </SettingRow>
        </section>
      )}

      {data.enabled && !data.allowAllSites && data.allowedHosts.length > 0 && (
        <section className="account-region">
          <KeepOutList
            title={t('chromeBrowser.allowedSites')}
            hint={t('chromeBrowser.allowedSitesHint')}
            items={data.allowedHosts}
            removeLabel={(host) => t('chromeBrowser.removeAccess', { host })}
            disabled={busy}
            onRemove={(host) =>
              void save(() =>
                api<ChromeBrowserStatus>(`${path}/allow-host`, {
                  method: 'DELETE',
                  body: JSON.stringify({ host }),
                }),
              )
            }
          />
        </section>
      )}

      {error && <Notice onDismiss={() => setError('')}>{error}</Notice>}
    </>
  );
}
