import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { KeepOutList } from './keep-out-list';
import { Switch } from '../ui/check-controls';
import { SettingRow } from '../ui/setting-row';
import { Button, Notice } from '../ui/ui';
import { api, errorMessage, post } from '../lib/api';
import { usePageData } from '../hooks/use-page-data';

type Permission = 'granted' | 'denied' | 'not_required' | 'unknown';
type Status = {
  available: boolean;
  platform: string;
  enabled: boolean;
  keptOut: string[];
  permissions: {
    accessibility: Permission;
    screen: Permission;
    ready: boolean;
    sandboxed: boolean;
  };
};
const path = '/api/computer-use';
const permissionKeys = { accessibility: 'accessibility', screen: 'screen' } as const;

export function ComputerUseSettings() {
  const { t } = useTranslation('settings');
  const { data, error: loadError, update, refresh } = usePageData<Status>(path);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (!data)
    return loadError ? (
      <section className="account-region">
        <Notice>{loadError}</Notice>
        <Button variant="secondary" size="sm" onClick={() => void refresh()}>
          {t('dialog.tryAgain')}
        </Button>
      </section>
    ) : null;
  if (!data.available)
    return (
      <section className="account-region">
        <p className="field-hint">{t('computerUse.desktopOnly')}</p>
      </section>
    );

  async function save(request: () => Promise<Status>) {
    setBusy(true);
    setError('');
    try {
      const saved = await request();
      update(() => saved);
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  }

  const mac = data.platform === 'darwin';
  const label = mac ? t('computerUse.allowMac') : t('computerUse.allowOther');
  const fileManager = mac
    ? t('computerUse.fileManagerMac')
    : data.platform === 'win32'
      ? t('computerUse.fileManagerWindows')
      : t('computerUse.fileManagerOther');
  const permissions = (['accessibility', 'screen'] as const).filter(
    (which) => data.permissions[which] !== 'not_required' && (mac || which === 'accessibility'),
  );

  return (
    <>
      <section className="account-region">
        <SettingRow label={label} description={t('computerUse.description', { fileManager })}>
          <Switch
            checked={data.enabled}
            disabled={busy}
            aria-label={label}
            onCheckedChange={(enabled) =>
              void save(() =>
                api<Status>(path, { method: 'PATCH', body: JSON.stringify({ enabled }) }),
              )
            }
          />
        </SettingRow>
      </section>
      {data.enabled && data.platform === 'linux' && !data.permissions.ready && (
        <section className="account-region">
          <p className="field-hint">
            {data.permissions.sandboxed
              ? t('computerUse.flatpak')
              : t('computerUse.linuxAccessibility')}
          </p>
        </section>
      )}
      {data.enabled &&
        permissions.map((which) => (
          <section key={which} className="account-region">
            <SettingRow
              label={t(`computerUse.${permissionKeys[which]}`)}
              description={
                <>
                  {t(`computerUse.${permissionKeys[which]}Hint`)}
                  {mac && data.permissions[which] !== 'granted' && (
                    <>
                      {t('computerUse.macOpens')}
                      {which === 'screen' && t('computerUse.macRestart')}
                    </>
                  )}
                </>
              }
            >
              {data.permissions[which] === 'granted' ? (
                <span className="field-hint">{t('computerUse.allowed')}</span>
              ) : !mac ? (
                <span className="field-hint">{t('computerUse.notAvailable')}</span>
              ) : (
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={busy}
                  onClick={() => void save(() => post<Status>(`${path}/permission`, { which }))}
                >
                  {t('computerUse.allow')}
                </Button>
              )}
            </SettingRow>
          </section>
        ))}
      {data.keptOut.length > 0 && (
        <section className="account-region">
          <KeepOutList
            title={t('computerUse.keptOut')}
            hint={t('computerUse.keptOutHint')}
            items={data.keptOut}
            removeLabel={(bundle) => t('computerUse.useAgain', { app: bundle })}
            disabled={busy}
            onRemove={(bundle) =>
              void save(() =>
                api<Status>(`${path}/keep-out`, {
                  method: 'DELETE',
                  body: JSON.stringify({ bundle }),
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
