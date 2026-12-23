import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, ExternalLink, LoaderCircle } from '../ui/icons';
import { QRCodeSVG } from 'qrcode.react';
import type { ChannelSetupSummary } from '../../shared/contracts';
import { telegramState } from '../hooks/use-channel-settings';
import { Button, Field, Input, Notice } from '../ui/ui';
import './telegram-setup.css';

export function TelegramLink({
  url,
  title,
  children,
}: {
  url: string;
  title: string;
  children: React.ReactNode;
}) {
  const { t } = useTranslation('common');
  return (
    <div className="telegram-setup-link">
      <div className="telegram-setup-qr" data-analytics-private>
        <QRCodeSVG value={url} size={152} marginSize={4} level="M" title={title} />
      </div>
      <div>
        <p>{children}</p>
        <Button
          variant="outline"
          size="sm"
          render={<a data-telegram-primary href={url} target="_blank" rel="noopener noreferrer" />}
        >
          {t('telegram.openApp')}
          <ExternalLink size={14} />
        </Button>
      </div>
    </div>
  );
}

export function TelegramSetup({
  setup,
  pairingUrl,
  fields,
  busy,
  error,
  unavailable = false,
  onField,
  onVerify,
  onNewLink,
}: {
  setup?: ChannelSetupSummary;
  pairingUrl: string | null;
  fields: Record<string, string>;
  busy: boolean;
  error: string;
  unavailable?: boolean;
  onField(name: string, value: string): void;
  onVerify(event: React.FormEvent): void;
  onNewLink(): void;
}) {
  const { t } = useTranslation('common');
  const [hasToken, setHasToken] = useState(false);
  const [tokenError, setTokenError] = useState('');
  const [copyResult, setCopyResult] = useState<{ url: string; ok: boolean }>();
  const state = telegramState(setup);
  const disabled = busy || unavailable;
  const current = state.saved ? 3 : hasToken ? 2 : 1;
  const liveUrl = state.waiting ? pairingUrl : null;
  let pairingCommand = '';
  if (liveUrl && setup?.accountHandle) {
    try {
      const target = new URL(liveUrl);
      const code = target.searchParams.get('start');
      if (
        target.origin === 'https://t.me' &&
        !target.username &&
        !target.password &&
        !target.hash &&
        target.pathname.toLowerCase() === `/${setup.accountHandle.slice(1).toLowerCase()}` &&
        [...target.searchParams].length === 1 &&
        code &&
        /^[A-Za-z0-9_-]{32}$/.test(code)
      )
        pairingCommand = `/start ${code}`;
    } catch {}
  }
  const steps = [t('telegram.stepCreate'), t('telegram.stepToken'), t('telegram.stepLink')];
  const setupError =
    error || (unavailable && !state.paired && !setup?.managed ? t('telegram.keyStore') : '');

  function verify(event: React.FormEvent) {
    event.preventDefault();
    if (disabled) return;
    if (!fields.botToken?.trim()) {
      setTokenError(t('telegram.tokenFirst'));
      return;
    }
    setTokenError('');
    onVerify(event);
  }

  return (
    <div className="telegram-setup">
      {setupError && <Notice>{setupError}</Notice>}
      {setup?.managed && <p>{t('telegram.managedNote')}</p>}
      {state.paired || setup?.managed ? null : (
        <ol className="telegram-setup-steps">
          {steps.map((title, index) => {
            const step = index + 1;
            const active = current === step;
            const done = current > step;
            return (
              <li
                key={title}
                data-state={done ? 'done' : active ? 'active' : 'next'}
                aria-current={active ? 'step' : undefined}
              >
                <span className="telegram-setup-marker" aria-hidden="true">
                  {done ? <Check size={14} /> : step}
                </span>
                <div className="telegram-setup-step">
                  <strong>{title}</strong>
                  {active && step === 1 && (
                    <div className="telegram-setup-content">
                      <TelegramLink url="https://t.me/BotFather" title={t('telegram.qrBotfather')}>
                        {t('telegram.openBotfatherLead')} <strong>@BotFather</strong>{' '}
                        {t('telegram.openBotfatherTail')}
                      </TelegramLink>
                      <p>
                        {t('telegram.sendNewbotLead')} <code>/newbot</code>{' '}
                        {t('telegram.sendNewbotTail')}
                      </p>
                      <Button
                        size="sm"
                        data-telegram-token-step
                        onClick={() => {
                          setTokenError('');
                          setHasToken(true);
                        }}
                      >
                        {t('telegram.haveToken')}
                      </Button>
                    </div>
                  )}
                  {active && step === 2 && (
                    <form className="telegram-setup-content" onSubmit={verify}>
                      <p>{t('telegram.pasteToken')}</p>
                      <Field label={t('telegram.botTokenLabel')}>
                        <Input
                          type="password"
                          autoComplete="off"
                          autoFocus
                          required
                          spellCheck={false}
                          placeholder="123456789:AAF…"
                          aria-invalid={Boolean(tokenError) || undefined}
                          data-analytics-private
                          value={fields.botToken ?? ''}
                          disabled={disabled}
                          onChange={(event) => {
                            setTokenError('');
                            onField('botToken', event.target.value);
                          }}
                          onPaste={(event) => {
                            const text = event.clipboardData.getData('text/plain');
                            if (!/[\r\n]/.test(text)) return;
                            event.preventDefault();
                            const input = event.currentTarget;
                            input.setRangeText(
                              text.replace(/[\r\n]+/g, ' '),
                              input.selectionStart ?? input.value.length,
                              input.selectionEnd ?? input.value.length,
                              'end',
                            );
                            setTokenError('');
                            onField('botToken', input.value);
                          }}
                        />
                      </Field>
                      {tokenError && <p role="alert">{tokenError}</p>}
                      <div className="telegram-setup-actions">
                        <Button type="submit" size="sm" disabled={disabled}>
                          {busy ? t('telegram.connecting') : t('telegram.connectBot')}
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={busy}
                          onClick={() => {
                            setTokenError('');
                            setHasToken(false);
                          }}
                        >
                          {t('back')}
                        </Button>
                      </div>
                    </form>
                  )}
                  {active && step === 3 && (
                    <div className="telegram-setup-content">
                      {state.needsDelivery ? (
                        <>
                          <p>{t('telegram.savedNotReceiving')}</p>
                          <Button
                            size="sm"
                            data-telegram-primary
                            disabled={disabled}
                            onClick={onNewLink}
                          >
                            {busy ? t('telegram.connecting') : t('telegram.retryConnection')}
                          </Button>
                        </>
                      ) : (
                        <>
                          {liveUrl ? (
                            <>
                              <TelegramLink url={liveUrl} title={t('telegram.qrPair')}>
                                {t('telegram.openBotLead')} <strong>Start</strong>.
                              </TelegramLink>
                              {pairingCommand && (
                                <div data-analytics-private>
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    disabled={disabled}
                                    onClick={async () => {
                                      try {
                                        await navigator.clipboard.writeText(pairingCommand);
                                        setCopyResult({ url: liveUrl, ok: true });
                                      } catch {
                                        setCopyResult({ url: liveUrl, ok: false });
                                      }
                                    }}
                                  >
                                    {copyResult?.url === liveUrl && copyResult.ok
                                      ? t('message.copied')
                                      : t('telegram.copyPairing')}
                                  </Button>

                                  {copyResult?.url === liveUrl && !copyResult.ok && (
                                    <Input
                                      aria-label={t('telegram.pairingCommandAria')}
                                      readOnly
                                      value={pairingCommand}
                                    />
                                  )}
                                </div>
                              )}
                              <p className="telegram-setup-waiting" role="status">
                                <LoaderCircle size={14} aria-hidden="true" />
                                {t('telegram.waitingStart')}
                              </p>
                              <p>{t('telegram.linkExpires')}</p>
                            </>
                          ) : (
                            <>
                              <p>
                                {state.expired
                                  ? t('telegram.codeExpired')
                                  : t('telegram.getCodeHint')}
                              </p>
                              <Button
                                size="sm"
                                data-telegram-primary
                                disabled={disabled}
                                onClick={onNewLink}
                              >
                                {busy ? t('telegram.creatingCode') : t('telegram.newCode')}
                              </Button>
                            </>
                          )}
                        </>
                      )}
                    </div>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
}
