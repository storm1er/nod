import { useEffect, useId, useRef, useState } from 'react';
import i18n from '../lib/i18n';
import { useTranslation } from 'react-i18next';
import { CreditCard, Globe } from '../ui/icons';
import type { VaultEntry, VaultEntryDetails, VaultListEntry } from '../../shared/contracts';
import { api, ApiError } from '../lib/api';
import { Checkbox } from '../ui/check-controls';
import { Button, Field, Input, Notice } from '../ui/ui';
import { suggestLoginName } from '../lib/vault-name';
import { VaultTitle } from './vault-surface';
import { useSettingsDraft } from './settings-drafts';
import './vault-details.css';

function filled(form: HTMLFormElement | null) {
  return Boolean(form && [...new FormData(form).values()].some((value) => String(value).trim()));
}

export function formatCardExpiry(month: number, year: number) {
  return `${String(month).padStart(2, '0')} / ${year}`;
}

export function parseCardExpiry(value: FormDataEntryValue | null) {
  const match = String(value ?? '').match(/^\s*(0?[1-9]|1[0-2])\s*\/\s*(\d{2}|\d{4})\s*$/);
  if (!match) return null;
  return {
    expiryMonth: Number(match[1]),
    expiryYear: match[2].length === 2 ? 2000 + Number(match[2]) : Number(match[2]),
  };
}

export function clearVaultSecret(form: HTMLFormElement | null) {
  form
    ?.querySelectorAll<HTMLInputElement>(
      'input[name="password"], input[name="cardNumber"], input[name="authenticatorKey"]',
    )
    .forEach((input) => (input.value = ''));
}

export type VaultSecretName = 'password' | 'cardNumber';

function VaultSecretField({
  name,
  label,
  editing,
  saved = true,
  disabled,
}: {
  name: VaultSecretName;
  label: string;
  editing: boolean;
  saved?: boolean;
  disabled: boolean;
}) {
  const { t } = useTranslation('vault');
  return (
    <Field label={name === 'password' ? t('passwordOptional') : label}>
      <Input
        name={name}
        type="password"
        placeholder={editing ? (saved ? t('leaveBlank') : t('notSaved')) : undefined}
        inputMode={name === 'password' ? undefined : 'numeric'}
        autoComplete={name === 'cardNumber' ? 'cc-number' : 'new-password'}
        maxLength={name === 'cardNumber' ? 32 : 8192}
        required={!editing && name === 'cardNumber'}
        disabled={disabled}
      />
    </Field>
  );
}

function AuthenticatorKeyField({ saved, disabled }: { saved: boolean; disabled: boolean }) {
  const { t } = useTranslation('vault');
  const [removing, setRemoving] = useState(false);
  return (
    <>
      <Field label={t('authenticatorKeyOptional')}>
        <Input
          name="authenticatorKey"
          type="password"
          placeholder={
            removing ? t('willBeRemoved') : saved ? t('leaveBlank') : t('setupKeyPlaceholder')
          }
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          maxLength={2048}
          disabled={disabled || removing}
        />
      </Field>
      {saved && (
        <label className="vault-check">
          <Checkbox
            name="removeAuthenticator"
            checked={removing}
            disabled={disabled}
            onCheckedChange={setRemoving}
          />
          <span>{t('removeSavedKey')}</span>
        </label>
      )}
    </>
  );
}

export function VaultFields({
  kind,
  details,
  disabled,
}: {
  kind: 'login' | 'card';
  details?: VaultEntryDetails;
  disabled: boolean;
}) {
  const { t } = useTranslation('vault');
  const identityLabel =
    details?.kind === 'login'
      ? (details.identifierLabel ?? t('usernameOrEmail'))
      : kind === 'card'
        ? t('cardholder')
        : t('usernameOrEmail');
  return (
    <>
      <Field label={t('nameField')}>
        <Input
          name="label"
          defaultValue={details?.label}
          placeholder={kind === 'card' ? t('forExampleCard') : t('forExampleLogin')}
          required={kind === 'card'}
          maxLength={100}
          disabled={disabled}
        />
      </Field>
      {kind === 'login' && (
        <Field label={t('websiteDomain')}>
          <Input
            name="origin"
            defaultValue={details?.kind === 'login' ? details.origin : undefined}
            readOnly={Boolean(details)}
            placeholder="example.com"
            autoCapitalize="none"
            spellCheck={false}
            required
            maxLength={2048}
            disabled={disabled}
          />
        </Field>
      )}
      <Field label={identityLabel}>
        <Input
          name={kind === 'card' ? 'cardholder' : 'username'}
          defaultValue={details?.kind === 'card' ? details.cardholder : (details?.username ?? '')}
          autoComplete={kind === 'card' ? 'cc-name' : 'username'}
          autoCapitalize="none"
          spellCheck={false}
          maxLength={kind === 'card' ? 200 : 320}
          required={kind === 'card'}
          disabled={disabled}
        />
      </Field>
      <VaultSecretField
        name={kind === 'card' ? 'cardNumber' : 'password'}
        label={kind === 'card' ? t('cardNumber') : t('password')}
        editing={Boolean(details)}
        saved={details?.kind !== 'login' || details.hasPassword !== false}
        disabled={disabled}
      />
      {kind === 'login' && (
        <AuthenticatorKeyField
          saved={details?.kind === 'login' && details.hasAuthenticator}
          disabled={disabled}
        />
      )}
      {kind === 'card' && (
        <Field label={t('expiryDate')}>
          <Input
            name="expiry"
            defaultValue={
              details?.kind === 'card'
                ? formatCardExpiry(details.expiryMonth, details.expiryYear)
                : ''
            }
            placeholder="MM / YYYY"
            inputMode="numeric"
            autoComplete="cc-exp"
            maxLength={9}
            required
            disabled={disabled}
          />
        </Field>
      )}
    </>
  );
}

export function VaultItemForm({
  kind,
  onSaved,
  onCancel,
  onSavingChange,
}: {
  kind: 'login' | 'card';
  onSaved(entry: VaultListEntry): void;
  onCancel(): void;
  onSavingChange?(saving: boolean): void;
}) {
  const { t } = useTranslation('vault');
  const formId = useId();
  const [saving, setSaving] = useState(false);
  useEffect(() => onSavingChange?.(saving), [saving, onSavingChange]);
  const [error, setError] = useState('');
  const [dirty, setDirty] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const active = useRef(false);
  const request = useRef<AbortController | null>(null);
  useSettingsDraft(`vault-new-${kind}`, {
    changes: dirty
      ? [{ label: t('vault'), before: '', after: kind === 'card' ? t('newCard') : t('newLogin') }]
      : [],
    busy: saving,
    inline: true,
    save: persist,
    discard: () => {
      form.current?.reset();
      setDirty(false);
      onCancel();
    },
  });
  useEffect(() => {
    active.current = true;
    form.current?.querySelector<HTMLInputElement>('input[name="label"]')?.focus();
    const clear = () => {
      clearVaultSecret(form.current);
      setDirty(filled(form.current));
    };
    const hidden = () => document.hidden && clear();
    window.addEventListener('blur', clear);
    document.addEventListener('visibilitychange', hidden);
    return () => {
      active.current = false;
      request.current?.abort();
      clear();
      window.removeEventListener('blur', clear);
      document.removeEventListener('visibilitychange', hidden);
    };
  }, []);

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    await persist();
  }

  async function persist() {
    if (saving || !active.current || !form.current?.reportValidity()) return false;
    const values = new FormData(form.current);
    const expiry = kind === 'card' ? parseCardExpiry(values.get('expiry')) : null;
    if (kind === 'card' && !expiry) {
      setError(t('expiryHint'));
      form.current?.querySelector<HTMLInputElement>('input[name="expiry"]')?.focus();
      return false;
    }
    const origin = String(values.get('origin') ?? '').trim();
    const label =
      String(values.get('label') ?? '').trim() ||
      (kind === 'login'
        ? suggestLoginName(origin.includes('://') ? origin : `https://${origin}`)
        : '');
    const username = String(values.get('username') ?? '').trim();
    if (kind === 'login' && !username && !values.get('password')) {
      setError(t('saveLoginNeedCredentials'));
      form.current?.querySelector<HTMLInputElement>('input[name="username"]')?.focus();
      return false;
    }
    let body = JSON.stringify(
      kind === 'card'
        ? {
            kind,
            label,
            cardholder: String(values.get('cardholder') ?? ''),
            cardNumber: String(values.get('cardNumber') ?? ''),
            ...expiry,
          }
        : {
            label,
            origin,
            username,
            password: String(values.get('password') ?? ''),
            ...(String(values.get('authenticatorKey') ?? '').trim()
              ? { authenticatorKey: String(values.get('authenticatorKey')) }
              : {}),
          },
    );
    values.delete('password');
    values.delete('cardNumber');
    values.delete('authenticatorKey');
    clearVaultSecret(form.current);
    const controller = new AbortController();
    request.current = controller;
    const current = () =>
      active.current && !controller.signal.aborted && request.current === controller;
    setSaving(true);
    setError('');
    try {
      const pending = api<VaultEntry>('/api/vault', {
        method: 'POST',
        body,
        cache: 'no-store',
        signal: controller.signal,
      });
      body = '';
      const entry = await pending;
      if (!current()) return false;
      if (entry.kind !== kind) throw new Error(i18n.t('vaultEntry.unexpected'));
      form.current?.reset();
      setDirty(false);
      onSaved(entry.kind === 'login' ? { ...entry, username } : entry);
      return true;
    } catch (error) {
      if (current())
        setError(
          error instanceof ApiError
            ? error.message
            : kind === 'card'
              ? t('saveErrorCard')
              : t('saveErrorLogin'),
        );
      return false;
    } finally {
      body = '';
      if (current()) {
        request.current = null;
        setSaving(false);
      }
    }
  }

  return (
    <>
      <div className="vault-hero vault-add-heading">
        <span className="vault-hero-icon" aria-hidden="true">
          {kind === 'card' ? <CreditCard size={48} /> : <Globe size={48} />}
        </span>
        <VaultTitle>{kind === 'card' ? t('newCard') : t('newLogin')}</VaultTitle>
      </div>
      <form
        id={formId}
        ref={form}
        onSubmit={(event) => void submit(event)}
        onInput={(event) => setDirty(filled(event.currentTarget))}
        className="vault-inset vault-add-form"
        autoComplete="off"
      >
        <VaultFields kind={kind} disabled={saving} />
        <div className="vault-form-actions">
          <Button type="button" variant="ghost" disabled={saving} onClick={onCancel}>
            {t('cancel')}
          </Button>
          <Button type="submit" disabled={saving}>
            {saving ? t('saving') : t('save')}
          </Button>
        </div>
      </form>
      {error && <Notice>{error}</Notice>}
    </>
  );
}
