import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { EyeOff } from 'lucide-react';
import { languages, type LanguageCode } from '../../shared/locales';
import { currentLanguage, setUiLanguage } from '../lib/i18n';
import { connectToServer, sessionStore } from '../lib/session';
import { BrandMark } from './brand';
import { Button, Field, Input, Notice } from '../ui/controls';

export function ServerAccess({ onConnected }: { onConnected(): Promise<boolean> }) {
  const { t } = useTranslation('settings');
  const [key, setKey] = useState('');
  const [language, setLanguage] = useState<LanguageCode>(() => currentLanguage());
  const [languageChanged, setLanguageChanged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function connect(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !key.trim()) return;
    setBusy(true);
    setError('');
    const failure = await connectToServer(key, onConnected, {
      code: language,
      changed: languageChanged,
    });
    if (failure) setError(failure);
    else {
      setKey('');
      setLanguageChanged(false);
    }
    setBusy(false);
  }
  return (
    <main className="server-access-page">
      <form
        method="post"
        className="server-access"
        aria-labelledby="server-access-title"
        onSubmit={(event) => void connect(event)}
      >
        <header className="server-access-header">
          <BrandMark />
          <h1 id="server-access-title">{t('apps.connectToNod')}</h1>
          <p>{t('apps.serverIntro')}</p>
        </header>
        <div className="field">
          <label className="field-label" htmlFor="server-access-language">
            {t('appearance.language')}
          </label>
          <select
            id="server-access-language"
            className="input"
            name="language"
            aria-describedby="server-access-language-hint"
            value={language}
            disabled={busy}
            onChange={(event) => {
              const next = event.target.value as LanguageCode;
              setLanguage(next);
              setLanguageChanged(true);
              setUiLanguage(next);
            }}
          >
            {Object.values(languages).map((entry) => (
              <option key={entry.code} value={entry.code}>
                {entry.name}
              </option>
            ))}
          </select>
          <p id="server-access-language-hint" className="field-hint">
            {t('appearance.languageDescription')}
          </p>
        </div>
        <Field label={t('apps.tokenLabel')} hint={t('apps.tokenHint')}>
          <Input
            type="password"
            autoComplete="current-password"
            name="token"
            value={key}
            onChange={(event) => setKey(event.target.value)}
            required
            disabled={busy}
          />
        </Field>
        {error && <Notice>{error}</Notice>}
        <Button type="submit" disabled={busy || !key.trim()}>
          {busy ? t('apps.connecting') : t('apps.connect')}
        </Button>
        <p className="server-access-note">
          <span>{t('apps.tokenPrivate')}</span>{' '}
          <a
            className="ob-link"
            href="https://nod.n8n.io/docs/deploy/self-host/"
            target="_blank"
            rel="noreferrer"
          >
            {t('apps.selfHostGuide')}
          </a>
        </p>
      </form>
    </main>
  );
}

export function AccessTemplate() {
  return (
    <>
      <template id="access">
        <ServerAccess onConnected={sessionStore.refresh} />
      </template>
      <template id="hide-token">
        <EyeOff size={18} aria-hidden="true" />
      </template>
      <template id="access-error">
        <Notice>{null}</Notice>
      </template>
    </>
  );
}
