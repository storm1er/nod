import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { RotateCcw } from '../ui/common-icons';
import {
  AlertDialog,
  AlertDialogTrigger,
  Button,
  DialogContent,
  DialogDescription,
  DialogTitle,
  Notice,
} from '../ui/ui';
import { Tooltip } from '../ui/tooltip';
import { errorMessage } from '../lib/api';

export function ResetChat({ onReset }: { onReset(): Promise<unknown> }) {
  const { t } = useTranslation('common');
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function reset() {
    setBusy(true);
    setError('');
    try {
      await onReset();
      setOpen(false);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  }
  return (
    <AlertDialog open={open} onOpenChange={(value) => !busy && setOpen(value)}>
      <Tooltip content={t('chat.resetTooltip')}>
        <AlertDialogTrigger
          render={
            <Button
              variant="ghost"
              size="icon"
              aria-label={t('chat.resetTooltip')}
              onClick={() => setError('')}
            />
          }
        >
          <RotateCcw size={16} />
        </AlertDialogTrigger>
      </Tooltip>
      <DialogContent className="delete-plan-dialog">
        <DialogTitle>{t('chat.resetTitle')}</DialogTitle>
        <DialogDescription>
          {t('chat.resetBody')}
          <span>{t('chat.resetBody2')}</span>
        </DialogDescription>
        {error && <Notice kind="error">{error}</Notice>}
        <div className="delete-plan-actions">
          <Button variant="ghost" disabled={busy} onClick={() => setOpen(false)}>
            {t('cancel')}
          </Button>
          <Button variant="destructive" disabled={busy} onClick={() => void reset()}>
            {busy ? t('chat.resetting') : t('chat.resetTooltip')}
          </Button>
        </div>
      </DialogContent>
    </AlertDialog>
  );
}
