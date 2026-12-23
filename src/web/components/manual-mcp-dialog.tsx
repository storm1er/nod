import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Link2 } from '../ui/icons';
import { api, errorMessage } from '../lib/api';
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  Field,
  Input,
  Notice,
} from '../ui/ui';
import Select from '../ui/select';
import './app-discovery-dialog.css';

export function ManualMcpDialog({
  onClose,
  onCreated,
  returnFocus,
}: {
  onClose(): void;
  onCreated(id: string): void;
  returnFocus(): HTMLElement | null;
}) {
  const { t } = useTranslation('settings');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [auth, setAuth] = useState('oauth');
  const request = useRef<AbortController | null>(null);
  const continuing = useRef(false);
  useEffect(() => () => request.current?.abort(), []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (request.current) return;
    const values = new FormData(event.currentTarget);
    const controller = new AbortController();
    request.current = controller;
    setSaving(true);
    setError('');
    try {
      const result = await api<{ id: string }>('/api/apps/mcp', {
        method: 'POST',
        body: JSON.stringify(Object.fromEntries(values)),
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      continuing.current = true;
      onCreated(result.id);
    } catch (cause) {
      if (!controller.signal.aborted) setError(errorMessage(cause));
    } finally {
      if (request.current === controller) request.current = null;
      if (!controller.signal.aborted) setSaving(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !saving && onClose()}>
      <DialogContent
        className="app-discovery-dialog"
        aria-busy={saving}
        finalFocus={() => (continuing.current ? false : (returnFocus() ?? false))}
      >
        <div className="app-discovery-heading">
          <span className="app-discovery-logo">
            <Link2 size={24} aria-hidden="true" />
          </span>
          <div>
            <DialogTitle>{t('apps.mcpTitle')}</DialogTitle>
            <DialogDescription>{t('apps.mcpDescription')}</DialogDescription>
          </div>
        </div>
        <form onSubmit={(event) => void submit(event)} autoComplete="off">
          <Field label={t('apps.mcpName')}>
            <Input
              name="name"
              placeholder={t('apps.mcpNamePlaceholder')}
              required
              maxLength={80}
              disabled={saving}
            />
          </Field>
          <Field label={t('apps.mcpServerUrl')}>
            <Input
              name="endpoint"
              placeholder="https://example.com/mcp"
              required
              maxLength={2048}
              spellCheck={false}
              disabled={saving}
            />
          </Field>
          <Field label={t('apps.mcpAuthentication')}>
            <Select
              className="input"
              name="auth"
              options={[
                { value: 'oauth', label: t('apps.mcpAuthBrowser') },
                { value: 'bearer', label: t('apps.mcpAuthToken') },
                { value: 'x-api-key', label: t('apps.mcpAuthApiKey') },
              ]}
              value={auth}
              onValueChange={setAuth}
              disabled={saving}
            />
          </Field>
          {error && <Notice>{error}</Notice>}
          <Button type="submit" disabled={saving}>
            {saving ? t('apps.mcpChecking') : t('apps.mcpContinue')}
          </Button>
        </form>
      </DialogContent>
    </Dialog>
  );
}
