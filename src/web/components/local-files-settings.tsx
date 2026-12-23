import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { KeepOutList } from './keep-out-list';
import { Switch } from '../ui/check-controls';
import { SettingRow } from '../ui/setting-row';
import { Notice } from '../ui/ui';
import { api, errorMessage } from '../lib/api';
import { usePageData } from '../hooks/use-page-data';
import { savePreferences } from '../lib/preferences';
import type { AccountPreferences } from '../../shared/account';

type KeepOut = { available: boolean; paths: string[] };
const path = '/api/local-files/keep-out';

export function LocalFilesSettings() {
  const { t } = useTranslation('settings');
  const { data, update } = usePageData<KeepOut>(path);
  const { data: preferences, error: loadError } =
    usePageData<AccountPreferences>('/api/preferences');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (!data?.available) return null;

  async function setEnabled(localFilesEnabled: boolean) {
    setBusy(true);
    setError('');
    try {
      await savePreferences({ localFilesEnabled });
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  }

  async function letIn(folder: string) {
    setBusy(true);
    setError('');
    try {
      const saved = await api<KeepOut>(path, {
        method: 'DELETE',
        body: JSON.stringify({ path: folder }),
      });
      update(() => saved);
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="account-region">
      <SettingRow label={t('localFiles.access')} description={t('localFiles.accessHint')}>
        <Switch
          checked={preferences?.localFilesEnabled ?? false}
          disabled={busy || !preferences}
          aria-label={t('localFiles.access')}
          onCheckedChange={(enabled) => void setEnabled(enabled)}
        />
      </SettingRow>
      {!!data.paths.length && (
        <KeepOutList
          title={t('localFiles.keptOut')}
          hint={t('localFiles.keptOutHint')}
          items={data.paths}
          removeLabel={(folder) => t('localFiles.letIn', { folder })}
          disabled={busy}
          onRemove={(folder) => void letIn(folder)}
        />
      )}
      {error && <Notice onDismiss={() => setError('')}>{error}</Notice>}
      {loadError && <Notice>{loadError}</Notice>}
    </section>
  );
}
