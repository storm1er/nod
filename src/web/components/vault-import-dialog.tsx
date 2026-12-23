import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { VaultImportResult } from '../../shared/contracts';
import { parsePasswordCsv, type ImportedLogin } from '../../shared/password-import';
import { api, errorMessage } from '../lib/api';
import { formatNumber } from '../lib/date-format';
import { Button, Dialog, DialogContent, DialogDescription, DialogTitle, Notice } from '../ui/ui';
import './vault-details.css';

export function VaultImportDialog({
  open,
  onOpenChange,
  onImported,
}: {
  open: boolean;
  onOpenChange(open: boolean): void;
  onImported(): void;
}) {
  const { t } = useTranslation('vault');
  const [file, setFile] = useState<{
    name: string;
    logins: ImportedLogin[];
    unreadable: number;
    unusableKeys: number;
  } | null>(null);
  const [unreadable, setUnreadable] = useState(0);
  const [result, setResult] = useState<VaultImportResult | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const reading = useRef(0);

  function close(next: boolean) {
    if (busy) return;
    if (!next) {
      reading.current++;
      setFile(null);
      setResult(null);
      setUnreadable(0);
      setError('');
    }
    onOpenChange(next);
  }

  async function choose(chosen: File | undefined) {
    const generation = ++reading.current;
    setFile(null);
    setError('');
    if (!chosen) return;
    try {
      const text = await chosen.text();
      if (generation !== reading.current) return;
      setFile({ name: chosen.name, ...parsePasswordCsv(text) });
    } catch (cause) {
      if (generation === reading.current) setError(errorMessage(cause));
    }
  }

  async function submit() {
    if (!file) return;
    setBusy(true);
    setError('');
    try {
      setResult(
        await api<VaultImportResult>('/api/vault/import', {
          method: 'POST',
          body: JSON.stringify({ logins: file.logins }),
        }),
      );
      setUnreadable(file.unreadable);
      setFile(null);
      onImported();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="vault-dialog">
        <DialogTitle>{t('importPasswords')}</DialogTitle>
        {result ? (
          <>
            <DialogDescription>
              {t('importedTail', {
                parts: [
                  t('importedLogins', { count: result.imported }),
                  result.existing ? t('importAlreadySaved', { count: result.existing }) : '',
                  result.skipped + unreadable
                    ? t('importSkipped', { count: result.skipped + unreadable })
                    : '',
                  result.authenticatorKeys
                    ? t('importWithCodes', { count: result.authenticatorKeys })
                    : '',
                ]
                  .filter(Boolean)
                  .join(' · '),
              })}
            </DialogDescription>
            <form
              onSubmit={(event) => {
                event.preventDefault();
                close(false);
              }}
            >
              <Button type="submit" autoFocus>
                {t('importDone')}
              </Button>
            </form>
          </>
        ) : (
          <>
            <DialogDescription>{t('importHint')}</DialogDescription>
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void submit();
              }}
            >
              <Button variant="outline" render={<label className="vault-import-file" />}>
                {file ? file.name : t('chooseFile')}
                <input
                  type="file"
                  accept=".csv,text/csv"
                  onChange={(event) => void choose(event.target.files?.[0])}
                />
              </Button>
              {file && (
                <p>
                  {[
                    file.logins.length
                      ? t('loginsCount', { count: file.logins.length })
                      : t('noFileLogins'),
                    file.unreadable ? t('cantRead', { count: file.unreadable }) : '',
                    file.unusableKeys ? t('fileKeysUnusable', { count: file.unusableKeys }) : '',
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </p>
              )}
              {error && <Notice>{error}</Notice>}
              <Button type="submit" disabled={!file?.logins.length || busy}>
                {t('import')}
              </Button>
            </form>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
