import { useEffect, useRef, useState, type FormEvent, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import type { Connection } from '../../shared/contracts';
import { errorMessage } from '../lib/api';
import { connectionIdentity, connectionIssue } from '../lib/secondary-pages';
import {
  CircleAlert,
  CircleCheck,
  LoaderCircle,
  Pencil,
  Plus,
  RefreshCw,
  Unlink,
  UserRound,
} from '../ui/icons';
import { ServiceLogo } from './service-logo';
import {
  AlertDialog,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  Field,
  Input,
  Notice,
} from '../ui/ui';
import './app-account-manager.css';

function accountLabel(account: Connection) {
  const identity = connectionIdentity(account);
  return account.slug === 'notion' && identity.secondary
    ? `${identity.primary} · ${identity.secondary}`
    : (identity.secondary ?? identity.primary);
}

export function AppAccountManager({
  group,
  suspended = false,
  busy,
  error,
  warnings,
  onDismissWarning,
  titleRef,
  onDismissError,
  onClose,
  onConnect,
  onDisconnect,
  onRename,
  onRestoreFocus,
  onKeyboard,
}: {
  group?: { key: string; service: Connection; accounts: Connection[] };
  suspended?: boolean;
  busy: boolean;
  error?: string;
  warnings?: Array<{ id: string; message: string }>;
  onDismissWarning?(id: string): void;
  titleRef?: RefObject<HTMLHeadingElement | null>;
  onDismissError(): void;
  onClose(): void;
  onConnect(account: Connection, addAccount: boolean): void;
  onDisconnect(account: Connection): Promise<void>;
  onRename?(service: string, name: string): Promise<void>;
  onRestoreFocus(): void;
  onKeyboard?(): void;
}) {
  const { t } = useTranslation('settings');
  const ownTitle = useRef<HTMLHeadingElement>(null);
  const title = titleRef ?? ownTitle;
  const accountTrigger = useRef<HTMLButtonElement | null>(null);
  const keepAccount = useRef<HTMLButtonElement>(null);
  const removing = useRef(false);
  const renameButton = useRef<HTMLButtonElement>(null);
  const renameInput = useRef<HTMLInputElement>(null);
  const restoreRenameFocus = useRef(false);
  const [selected, setSelected] = useState<Connection>();
  const [disconnecting, setDisconnecting] = useState(false);
  const [disconnectError, setDisconnectError] = useState('');
  const [nameDraft, setNameDraft] = useState<string>();
  const [savingName, setSavingName] = useState(false);
  const [renameError, setRenameError] = useState('');
  const editingName = nameDraft !== undefined;
  const name = nameDraft?.trim();
  const addAccount =
    group?.accounts.find(
      (account) => account.slug === group.service.slug && account.status !== 'not_configured',
    ) ??
    (group?.service.direct ? group.service : undefined) ??
    group?.accounts.find((account) => account.status !== 'not_configured') ??
    group?.service;
  const showAddAccount = !addAccount?.browserUrl && !addAccount?.savedLogin;

  useEffect(() => {
    setSelected(undefined);
    setDisconnectError('');
    setNameDraft(undefined);
    setRenameError('');
    accountTrigger.current = null;
  }, [group?.key]);

  useEffect(() => {
    if (!editingName && restoreRenameFocus.current) {
      restoreRenameFocus.current = false;
      renameButton.current?.focus({ preventScroll: true });
    }
  }, [editingName]);

  useEffect(() => {
    if (renameError && !savingName) renameInput.current?.focus({ preventScroll: true });
  }, [renameError, savingName]);

  function finishRenaming() {
    restoreRenameFocus.current = true;
    setNameDraft(undefined);
    setRenameError('');
  }

  async function saveName(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!group || !onRename || busy || savingName || !name || name === group.service.name) return;
    setSavingName(true);
    setRenameError('');
    try {
      await onRename(group.service.slug, name);
      finishRenaming();
    } catch (cause) {
      setRenameError(errorMessage(cause));
    } finally {
      setSavingName(false);
    }
  }

  function accountFocusTarget() {
    const id = accountTrigger.current?.dataset.disconnectAccount;
    const previous = Array.from(
      title.current
        ?.closest('[role="dialog"]')
        ?.querySelectorAll<HTMLButtonElement>('[data-disconnect-account]') ?? [],
    ).find((button) => button.dataset.disconnectAccount === id);
    return previous ?? title.current;
  }

  function restoreAccountFocus() {
    const target = accountFocusTarget();
    if (target?.isConnected) target.focus({ preventScroll: true });
    else onRestoreFocus();
  }

  async function disconnect() {
    if (!selected || removing.current || busy) return;
    removing.current = true;
    setDisconnecting(true);
    setDisconnectError('');
    try {
      await onDisconnect(selected);
      setSelected(undefined);
    } catch (cause) {
      setDisconnectError(errorMessage(cause));
    } finally {
      removing.current = false;
      setDisconnecting(false);
    }
  }

  return (
    <>
      <Dialog
        open={Boolean(group?.accounts.length) && !suspended && !selected}
        onOpenChange={(open, details) => {
          if (!open && details.reason === 'escape-key' && editingName) {
            details.cancel();
            if (!savingName) finishRenaming();
            return;
          }
          if (!open && !selected && !savingName) onClose();
        }}
        onOpenChangeComplete={(open) => {
          if (!open && !suspended && !selected) onRestoreFocus();
        }}
      >
        <DialogContent
          className="app-manage-dialog"
          aria-busy={savingName || undefined}
          onKeyDownCapture={(event) => {
            if (event.key !== 'Escape') onKeyboard?.();
          }}
          initialFocus={accountFocusTarget}
          finalFocus={false}
        >
          <div className="dialog-heading app-manage-heading">
            {group && <ServiceLogo {...group.service} size={28} />}
            <DialogTitle ref={title} tabIndex={-1}>
              {group?.service.name} accounts
            </DialogTitle>
          </div>
          {error && (
            <div data-analytics-private>
              <Notice onDismiss={onDismissError}>{error}</Notice>
            </div>
          )}
          {warnings?.map((entry) => (
            <div key={entry.id} data-analytics-private>
              <Notice kind="info" onDismiss={() => onDismissWarning?.(entry.id)}>
                {entry.message}
              </Notice>
            </div>
          ))}
          <div className="app-manage-accounts" role="list">
            {group?.accounts.map((account) => {
              const identity = connectionIdentity(account);
              const issue = connectionIssue(account);
              const label = accountLabel(account);
              return (
                <div className="compact-account" key={account.connectionId} role="listitem">
                  <span className="app-account-avatar" aria-hidden="true">
                    <UserRound size={18} />
                  </span>
                  <div className="compact-account-details" data-analytics-private>
                    <span className="compact-account-name">{identity.primary}</span>
                    {identity.secondary && (
                      <span className="compact-account-email">{identity.secondary}</span>
                    )}
                    <span
                      className="app-account-status"
                      data-attention={Boolean(issue) || undefined}
                    >
                      {issue ? (
                        <CircleAlert size={12} aria-hidden="true" />
                      ) : (
                        <CircleCheck size={12} aria-hidden="true" />
                      )}
                      {issue ?? 'Connected'}
                    </span>
                  </div>
                  <div className="app-account-actions">
                    {account.canReconnect && (
                      <Button
                        variant="ghost"
                        size="icon"
                        className="account-reconnect"
                        aria-label={t('apps.reconnectAria', { label, name: account.name })}
                        title={t('apps.reconnectTitle', { label })}
                        disabled={busy || editingName}
                        onClick={() => onConnect(account, false)}
                      >
                        <RefreshCw size={16} aria-hidden="true" />
                      </Button>
                    )}
                    <Button
                      variant="ghost"
                      size="icon"
                      className="account-disconnect"
                      data-disconnect-account={account.connectionId}
                      aria-label={t('apps.disconnectAria', { label, name: account.name })}
                      title={`Disconnect ${label}`}
                      disabled={busy || editingName}
                      onClick={(event) => {
                        accountTrigger.current = event.currentTarget;
                        setDisconnectError('');
                        setSelected(account);
                      }}
                    >
                      <Unlink size={16} aria-hidden="true" />
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
          {editingName && (
            <form className="app-rename-form" onSubmit={(event) => void saveName(event)}>
              <Field label={t('apps.appName')}>
                <Input
                  ref={renameInput}
                  autoFocus
                  value={nameDraft}
                  required
                  maxLength={80}
                  readOnly={savingName}
                  data-analytics-private
                  onFocus={(event) => event.currentTarget.select()}
                  onChange={(event) => setNameDraft(event.target.value)}
                />
              </Field>
              {renameError && (
                <div data-analytics-private>
                  <Notice>{renameError}</Notice>
                </div>
              )}
              <div className="dialog-actions">
                <Button
                  type="button"
                  variant="outline"
                  disabled={savingName}
                  onClick={finishRenaming}
                >
                  {t('common:cancel')}
                </Button>
                <Button
                  type="submit"
                  disabled={busy || savingName || !name || name === group?.service.name}
                >
                  {savingName ? t('dialog.saving') : t('common:save')}
                </Button>
              </div>
            </form>
          )}
          {!editingName && (onRename || showAddAccount) && (
            <div className="dialog-actions app-manage-actions">
              {onRename && group && (
                <Button
                  ref={renameButton}
                  variant="outline"
                  disabled={busy}
                  onClick={() => setNameDraft(group.service.name)}
                >
                  <Pencil size={16} aria-hidden="true" />
                  {t('apps.rename')}
                </Button>
              )}
              {showAddAccount && (
                <Button
                  data-add-account
                  disabled={busy || addAccount?.status === 'not_configured'}
                  onClick={() => addAccount && onConnect(addAccount, true)}
                >
                  {busy ? (
                    <LoaderCircle size={16} className="spin" aria-hidden="true" />
                  ) : (
                    <Plus size={16} aria-hidden="true" />
                  )}
                  {t('apps.addAccount')}
                </Button>
              )}
            </div>
          )}
        </DialogContent>
      </Dialog>
      <AlertDialog
        open={Boolean(selected)}
        onOpenChange={(open) => {
          if (!open && !disconnecting) setSelected(undefined);
        }}
        onOpenChangeComplete={(open) => {
          if (!open) restoreAccountFocus();
        }}
      >
        <DialogContent
          className="app-disconnect-dialog"
          aria-busy={disconnecting}
          onKeyDownCapture={(event) => {
            if (event.key !== 'Escape') onKeyboard?.();
          }}
          initialFocus={keepAccount}
          finalFocus={false}
        >
          <DialogTitle>
            {t('apps.disconnectFrom', {
              name: selected?.canRename ? selected.name : selected?.name.replace(/\s+MCP$/i, ''),
            })}
          </DialogTitle>
          <DialogDescription data-analytics-private>
            {selected && accountLabel(selected)}
            <span>{t('apps.disconnectBody')}</span>
          </DialogDescription>
          {disconnectError && (
            <div data-analytics-private>
              <Notice>{disconnectError}</Notice>
            </div>
          )}
          <div className="app-disconnect-actions">
            <Button
              ref={keepAccount}
              data-keep-account
              variant="outline"
              disabled={disconnecting}
              onClick={() => setSelected(undefined)}
            >
              {t('apps.keepAccount')}
            </Button>
            <Button
              variant="destructive"
              disabled={disconnecting}
              onClick={() => void disconnect()}
            >
              {disconnecting ? t('apps.disconnecting') : t('apps.disconnect')}
            </Button>
          </div>
        </DialogContent>
      </AlertDialog>
    </>
  );
}
