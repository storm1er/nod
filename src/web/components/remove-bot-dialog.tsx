import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, errorMessage } from '../lib/api';
import { botsChanged, toast, type Bot } from '../lib/bots';
import { Button, Dialog, DialogContent, DialogDescription, DialogTitle, Notice } from '../ui/ui';

async function removeBot(id: string) {
  await api(`/api/bots/${id}`, { method: 'DELETE' });
  botsChanged();
}

export function RemoveBotDialog({ bot, onClose }: { bot: Bot; onClose(): void }) {
  const { t } = useTranslation('settings');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function remove() {
    setBusy(true);
    setError('');
    try {
      await removeBot(bot.id);
      toast(t('botPanel.removeDone', { name: bot.name }));
      onClose();
    } catch (cause) {
      setError(errorMessage(cause));
      setBusy(false);
    }
  }
  return (
    <Dialog open onOpenChange={(next) => !next && !busy && onClose()}>
      <DialogContent className="delete-plan-dialog">
        <DialogTitle>{t('botPanel.removeTitle', { name: bot.name })}</DialogTitle>
        <DialogDescription>{t('botPanel.removeBody')}</DialogDescription>
        {error && <Notice kind="error">{error}</Notice>}
        <div className="delete-plan-actions">
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            {t('common:cancel')}
          </Button>
          <Button variant="destructive" disabled={busy} onClick={() => void remove()}>
            {busy ? t('botPanel.removing') : t('common:remove')}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
