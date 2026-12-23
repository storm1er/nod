import { useId, useState } from 'react';
import {
  workspaceLanAccessConfirmation,
  type WorkspaceNetworkSettings as WorkspaceNetworkSettingsData,
} from '../../shared/contracts';
import { usePageData } from '../hooks/use-page-data';
import { api, errorMessage } from '../lib/api';
import { Switch } from '../ui/check-controls';
import { SettingRow } from '../ui/setting-row';
import {
  AlertDialog,
  Button,
  DialogContent,
  DialogDescription,
  DialogTitle,
  Loading,
  Notice,
} from '../ui/ui';

export function WorkspaceNetworkConfirmationContent({
  busy,
  error,
  onCancel,
  onConfirm,
}: {
  busy: boolean;
  error: string;
  onCancel(): void;
  onConfirm(): void;
}) {
  return (
    <>
      <DialogTitle>Allow LAN access?</DialogTitle>
      <DialogDescription>
        Sandbox commands will be able to reach private devices and services on your local network,
        including printers, home automation and other computers. This can expose data or allow
        unauthorized access. Cloud metadata, loopback, multicast and other reserved addresses remain
        blocked.
      </DialogDescription>
      {error && <Notice kind="error">{error}</Notice>}
      <div className="dialog-actions">
        <Button variant="ghost" disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
        <Button variant="destructive" disabled={busy} onClick={onConfirm}>
          {busy ? 'Allowing…' : 'Allow LAN access'}
        </Button>
      </div>
    </>
  );
}

export function WorkspaceNetworkSettings() {
  const {
    data,
    loading,
    error: loadError,
    refresh,
    update,
  } = usePageData<WorkspaceNetworkSettingsData>('/api/workspace-network');
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const id = useId();

  async function save(enabled: boolean, confirmation?: string) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const saved = await api<WorkspaceNetworkSettingsData>('/api/workspace-network', {
        method: 'PATCH',
        body: JSON.stringify({ enabled, ...(confirmation ? { confirmation } : {}) }),
      });
      update(() => saved);
      setConfirm(false);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  }

  if (loading && !data) return <Loading />;
  if (!data)
    return (
      <Notice>
        {loadError || 'Workspace network settings could not be loaded.'}
        <Button variant="ghost" size="sm" onClick={() => void refresh()}>
          Try again
        </Button>
      </Notice>
    );

  return (
    <>
      <section className="account-region" aria-labelledby={`${id}-network-heading`}>
        <h3 id={`${id}-network-heading`}>Sandbox network</h3>
        <SettingRow
          label="Allow LAN access"
          labelId={`${id}-network`}
          description="Let sandbox commands reach private devices and services on your local network. This increases the risk of unauthorized access and data exposure."
        >
          <Switch
            checked={data.enabled}
            disabled={!data.available || data.environmentOverride || busy}
            aria-labelledby={`${id}-network`}
            onCheckedChange={(enabled) => {
              if (enabled) setConfirm(true);
              else void save(false);
            }}
          />
        </SettingRow>
        {data.environmentOverride && (
          <Notice kind="info">
            NOD_WORKSPACE_LAN_ACCESS is set in .env and takes precedence over this setting. Change
            it there and restart Nod.
          </Notice>
        )}
        {!data.available && <Notice>LAN access is not available in this runtime.</Notice>}
        {error && !confirm && <Notice kind="error">{error}</Notice>}
      </section>
      <AlertDialog open={confirm} onOpenChange={(open) => !busy && setConfirm(open)}>
        <DialogContent>
          <WorkspaceNetworkConfirmationContent
            busy={busy}
            error={error}
            onCancel={() => setConfirm(false)}
            onConfirm={() => void save(true, workspaceLanAccessConfirmation)}
          />
        </DialogContent>
      </AlertDialog>
    </>
  );
}
