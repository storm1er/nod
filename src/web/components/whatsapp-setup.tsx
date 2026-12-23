import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { QRCodeSVG } from 'qrcode.react';
import type { ChannelLinkStatus, ChannelSetupSummary } from '../../shared/contracts';
import { api, errorMessage } from '../lib/api';
import { Check, LoaderCircle } from '../ui/icons';
import { Checkbox } from '../ui/check-controls';
import { Button, Notice } from '../ui/ui';
import './whatsapp-setup.css';
import './models.css';

export type WhatsAppSetupStep = 'start' | 'link' | 'linked' | 'hello' | 'done' | 'reconnect';

export function whatsappSetupHeading(step: WhatsAppSetupStep, t: TFunction<'common'>) {
  const linking = { title: t('whatsapp.connectTitle'), description: t('whatsapp.stepOne') };
  const linked = {
    title: t('whatsapp.linkedTitle'),
    description: t('whatsapp.keepRunning'),
  };
  const headings: Record<WhatsAppSetupStep, { title: string; description: string }> = {
    start: linking,
    link: linking,
    linked: linking,
    hello: { title: t('whatsapp.linkedTitle'), description: t('whatsapp.stepTwo') },
    done: linked,
    reconnect: { title: 'WhatsApp', description: t('whatsapp.keepRunning') },
  };
  return headings[step];
}

function Viewfinder({ done, children }: { done: boolean; children: ReactNode }) {
  return (
    <div className="whatsapp-viewfinder" data-done={done || undefined}>
      <i data-corner="top-left" aria-hidden="true" />
      <i data-corner="top-right" aria-hidden="true" />
      <i data-corner="bottom-left" aria-hidden="true" />
      <i data-corner="bottom-right" aria-hidden="true" />
      <div className="whatsapp-viewfinder-code">
        {done ? (
          <span className="whatsapp-viewfinder-check">
            <Check size={40} aria-hidden="true" />
          </span>
        ) : (
          children
        )}
      </div>
    </div>
  );
}

function Waiting({ children }: { children: ReactNode }) {
  return (
    <p className="whatsapp-pill" role="status">
      <LoaderCircle className="whatsapp-spinner" size={16} aria-hidden="true" />
      {children}
    </p>
  );
}

export function WhatsAppSetup({
  setup,
  busy,
  ready,
  error,
  onSave,
  onRefresh,
  onCloud,
  onDone,
  onDisconnect,
  onPhone,
  onStep,
  lastMessageAt,
}: {
  setup?: ChannelSetupSummary;
  busy: boolean;
  ready: boolean;
  error: string;
  onSave(input: { mode: 'linked'; policyConfirmed: true }): Promise<boolean>;
  onRefresh(): Promise<unknown>;
  onCloud?(): void;
  onDone(): void;
  onDisconnect?(): void;
  onPhone?(): Promise<string | null>;
  onStep?(step: WhatsAppSetupStep): void;
  lastMessageAt?: string | null;
}) {
  const { t } = useTranslation('common');
  const [policy, setPolicy] = useState(false);
  const [phoneUrl, setPhoneUrl] = useState<string | null>(null);
  const [link, setLink] = useState<ChannelLinkStatus>();
  const [failure, setFailure] = useState('');
  const [restarting, setRestarting] = useState(false);
  const [stuck, setStuck] = useState(false);
  const [justLinked, setJustLinked] = useState(false);
  const [pairing, setPairing] = useState(false);
  const [sawPairing, setSawPairing] = useState(false);
  const currentLink = useRef<ChannelLinkStatus | undefined>(undefined);
  const visible = useRef(false);
  const restartPending = useRef(false);
  const revision = useRef(0);
  const sawCode = useRef(false);
  const saved = Boolean(setup?.enabled && setup.mode === 'linked');
  async function cancel(link?: ChannelLinkStatus) {
    if (setup?.managed) return;
    if (!link?.pairingId || link.state === 'connected') return;
    await api('/api/channel-settings/whatsapp/pairing', {
      method: 'DELETE',
      body: JSON.stringify({ pairingId: link.pairingId }),
    })
      .then(() => onRefresh())
      .catch(() => {});
  }
  useEffect(() => {
    if (!saved) return;
    visible.current = true;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      const version = revision.current;
      try {
        if (restartPending.current) return;
        const next = await api<ChannelLinkStatus>('/api/channel-settings/whatsapp/pairing', {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
          cache: 'no-store',
        });
        if (controller.signal.aborted || restartPending.current || version !== revision.current)
          return;
        setLink(next);
        setFailure('');
        if (next.state === 'connected' && currentLink.current?.state !== 'connected')
          void onRefresh();
        currentLink.current = next;
      } catch (cause) {
        if (!controller.signal.aborted && !restartPending.current && version === revision.current) {
          setLink((current) => (current ? { ...current, qr: undefined } : current));
          setFailure(errorMessage(cause));
        }
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(() => void poll(), 2000);
      }
    }
    void poll();
    return () => {
      visible.current = false;
      controller.abort();
      clearTimeout(timer);
      void cancel(currentLink.current);
    };
  }, [saved]);

  const state = link?.state ?? setup?.connectionState ?? 'connecting';
  const hasAccount = state === 'connected' || Boolean(link?.accountHandle || setup?.accountHandle);
  const canRestart = state === 'failed' || state === 'expired' || state === 'logged_out' || stuck;

  useEffect(() => {
    setStuck(false);
    if (state === 'awaiting_scan') sawCode.current = true;
    if (state === 'connected' && sawCode.current) {
      sawCode.current = false;
      setJustLinked(true);
    }
    if (state !== 'disconnected') return;
    const timer = setTimeout(() => setStuck(true), 20_000);
    return () => clearTimeout(timer);
  }, [state]);

  useEffect(() => {
    if (!justLinked) return;
    const timer = setTimeout(() => setJustLinked(false), 1500);
    return () => clearTimeout(timer);
  }, [justLinked]);

  useEffect(() => {
    const expiresAt = link?.expiresAt;
    if (!link?.qr || !expiresAt) return;
    const timer = setTimeout(
      () => {
        setLink((current) =>
          current?.expiresAt === expiresAt ? { ...current, qr: undefined } : current,
        );
      },
      Math.max(0, Date.parse(expiresAt) - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [link?.qr, link?.expiresAt]);

  const waitingPhone = Boolean(
    setup?.pairingExpiresAt && Date.parse(setup.pairingExpiresAt) > Date.now(),
  );
  useEffect(() => {
    if (pairing && waitingPhone) setSawPairing(true);
  }, [pairing, waitingPhone]);
  const paired = pairing && sawPairing && !setup?.pairingExpiresAt;
  const pairingExpired = pairing && sawPairing && !waitingPhone && !paired;

  const step: WhatsAppSetupStep = !saved
    ? 'start'
    : justLinked
      ? 'linked'
      : state === 'connected'
        ? (lastMessageAt &&
            (!link?.linkedAt || Date.parse(lastMessageAt) >= Date.parse(link.linkedAt))) ||
          paired
          ? 'done'
          : 'hello'
        : hasAccount
          ? 'reconnect'
          : 'link';
  useLayoutEffect(() => onStep?.(step), [step]);

  async function restart() {
    const pairingId = currentLink.current?.pairingId;
    if (busy || restartPending.current || !pairingId) return;
    restartPending.current = true;
    revision.current++;
    setRestarting(true);
    setLink((current) => (current ? { ...current, qr: undefined } : current));
    try {
      const next = await api<ChannelLinkStatus>('/api/channel-settings/whatsapp/pairing', {
        method: 'POST',
        body: JSON.stringify({ pairingId }),
      });
      currentLink.current = next;
      if (!visible.current) {
        await cancel(next);
        return;
      }
      setLink(next);
      setFailure('');
      await onRefresh();
    } catch (cause) {
      if (visible.current) setFailure(errorMessage(cause));
    } finally {
      restartPending.current = false;
      if (visible.current) setRestarting(false);
    }
  }

  const accountName = link?.accountName || setup?.accountName || t('whatsapp.defaultAccountName');
  const accountHandle = link?.accountHandle || setup?.accountHandle;
  const linkedNumber = accountHandle?.replace(/^\+/, '');
  const chatUrl =
    linkedNumber && /^\d{7,15}$/.test(linkedNumber) ? `https://wa.me/${linkedNumber}` : undefined;
  async function pairPhone() {
    if (!onPhone) return;
    setPairing(true);
    setSawPairing(false);
    setPhoneUrl(await onPhone());
  }
  const qr = link?.qr && link.expiresAt && Date.parse(link.expiresAt) > Date.now() ? link.qr : '';
  const rescan = Boolean(qr && state === 'awaiting_scan' && link?.rescan);
  const problem = canRestart
    ? (link?.error ??
      (state === 'expired'
        ? t('whatsapp.expiredQr')
        : state === 'logged_out'
          ? t('whatsapp.loggedOut')
          : t('whatsapp.couldNotConnect')))
    : '';
  const startAgain = canRestart && (
    <Button
      type="button"
      onClick={() => void restart()}
      disabled={busy || restarting || !link?.pairingId}
    >
      {restarting ? t('whatsapp.preparing') : t('whatsapp.startAgain')}
    </Button>
  );
  const footer = (
    <div className="whatsapp-setup-footer">
      <span>
        {step === 'done' && (
          <>
            {t('whatsapp.nodNumberFooter')}
            <br />
            <strong>{accountHandle}</strong> · {accountName}
          </>
        )}
      </span>
      {onDisconnect && (
        <Button type="button" variant="ghost" disabled={busy || restarting} onClick={onDisconnect}>
          {t('whatsapp.disconnect')}
        </Button>
      )}
      <Button type="button" onClick={onDone}>
        {t('whatsapp.done')}
      </Button>
    </div>
  );

  return (
    <div className="channel-wizard-step whatsapp-setup" data-analytics-private>
      {(error || failure) && <Notice>{error || failure}</Notice>}
      {step === 'start' ? (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (policy) void onSave({ mode: 'linked', policyConfirmed: true });
          }}
        >
          <p>
            <strong>{t('whatsapp.howTitle')}</strong> {t('whatsapp.howLead')}{' '}
            <strong>{t('whatsapp.messageYourself')}</strong>
            {t('whatsapp.howTail')}
          </p>
          <p>
            <strong>{t('whatsapp.goodTitle')}</strong> {t('whatsapp.goodText')}
          </p>
          <label className="channel-policy whatsapp-consent">
            <Checkbox checked={policy} required disabled={busy} onCheckedChange={setPolicy} />
            <span>
              {t('whatsapp.consentLead')}{' '}
              <a
                href="https://www.whatsapp.com/legal/terms-of-service"
                target="_blank"
                rel="noopener noreferrer"
              >
                {t('whatsapp.terms')}
              </a>
              .
            </span>
          </label>
          <div className="channel-wizard-actions">
            <Button type="submit" disabled={busy || !ready || !policy}>
              {busy ? t('whatsapp.preparing') : t('whatsapp.showQr')}
            </Button>
          </div>
          {onCloud && (
            <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={onCloud}>
              {t('whatsapp.useCloud')}
            </Button>
          )}
        </form>
      ) : step === 'link' || step === 'linked' ? (
        <>
          <ol className="whatsapp-link-steps" data-done={step === 'linked' || undefined}>
            <li>
              <span className="whatsapp-step-marker">
                {step === 'linked' ? <Check size={14} aria-hidden="true" /> : 1}
              </span>
              <span>{t('whatsapp.stepPhone')}</span>
            </li>
            <li>
              <span className="whatsapp-step-marker">
                {step === 'linked' ? <Check size={14} aria-hidden="true" /> : 2}
              </span>
              <div>
                {t('whatsapp.stepDevicesLead')} <strong>{t('whatsapp.linkedDevices')}</strong>.
                <dl className="whatsapp-paths">
                  <dt>iPhone</dt>
                  <dd>{t('whatsapp.pathIphone')}</dd>
                  <dt>Android</dt>
                  <dd>{t('whatsapp.pathAndroid')}</dd>
                </dl>
              </div>
            </li>
            <li>
              <span className="whatsapp-step-marker">
                {step === 'linked' ? <Check size={14} aria-hidden="true" /> : 3}
              </span>
              <span>
                {t('whatsapp.stepScanLead')} <strong>{t('whatsapp.linkADevice')}</strong>{' '}
                {t('whatsapp.stepScanTail')}
              </span>
            </li>
          </ol>
          <section
            className="whatsapp-panel"
            data-done={step === 'linked' || undefined}
            data-attention={rescan || undefined}
          >
            <Viewfinder done={step === 'linked'}>
              {qr && state === 'awaiting_scan' ? (
                <QRCodeSVG
                  className="whatsapp-qr"
                  value={qr}
                  size={128}
                  marginSize={0}
                  level="M"
                  title={t('whatsapp.qrLinkTitle')}
                />
              ) : (
                <LoaderCircle className="whatsapp-spinner" size={28} aria-hidden="true" />
              )}
            </Viewfinder>
            {step === 'linked' ? (
              <p className="whatsapp-pill" role="status">
                {t('whatsapp.linkedAs', { name: accountName })}
              </p>
            ) : problem ? (
              <p className="whatsapp-pill" role="status">
                {problem}
              </p>
            ) : rescan ? (
              <p className="whatsapp-pill" role="status" data-attention>
                {t('whatsapp.scanAgain')}
              </p>
            ) : (
              <Waiting>
                {qr && state === 'awaiting_scan'
                  ? t('whatsapp.waitingScan')
                  : sawCode.current
                    ? t('whatsapp.linkingProgress')
                    : t('whatsapp.connecting')}
              </Waiting>
            )}
          </section>
          {step === 'linked' ? (
            <p className="whatsapp-setup-hint">{t('whatsapp.movingOn')}</p>
          ) : startAgain ? (
            <div className="channel-wizard-actions">{startAgain}</div>
          ) : (
            link?.pairingId && <p className="whatsapp-setup-hint">{t('whatsapp.closingCancels')}</p>
          )}
        </>
      ) : step === 'hello' || step === 'done' ? (
        <>
          {step === 'hello' && (
            <div className="whatsapp-number">
              <span>
                <strong>{t('whatsapp.nodNumber')}</strong> {accountHandle} · {accountName}
              </span>
              {onPhone && !pairing && (
                <span>
                  {t('whatsapp.notYourNumber')}{' '}
                  <button type="button" disabled={busy} onClick={() => void pairPhone()}>
                    {t('whatsapp.pairPhone')}
                  </button>
                </span>
              )}
            </div>
          )}
          <section className="whatsapp-panel" data-done={step === 'done' || undefined}>
            <h3>
              {step === 'hello'
                ? pairing
                  ? t('whatsapp.pairPhone')
                  : t('whatsapp.helloTitle')
                : paired
                  ? t('whatsapp.phonePaired')
                  : t('whatsapp.gotMessage')}
            </h3>
            <Viewfinder done={step === 'done'}>
              {(pairing ? phoneUrl : chatUrl) ? (
                <QRCodeSVG
                  className="whatsapp-qr"
                  value={(pairing ? phoneUrl : chatUrl)!}
                  size={128}
                  marginSize={0}
                  level="H"
                  title={pairing ? t('whatsapp.qrPairTitle') : t('whatsapp.qrChatTitle')}
                  imageSettings={{ src: '/favicon.png', height: 32, width: 32, excavate: true }}
                />
              ) : (
                <LoaderCircle className="whatsapp-spinner" size={28} aria-hidden="true" />
              )}
            </Viewfinder>
            {step === 'done' ? (
              paired ? (
                <p>
                  {t('whatsapp.repliesFromLead')} <strong>{accountHandle}</strong>
                  {t('whatsapp.repliesFromTail')}
                </p>
              ) : (
                <p>
                  {t('whatsapp.allSetLead')} <strong>{t('whatsapp.messageYourself')}</strong>
                  {t('whatsapp.allSetTail')}
                </p>
              )
            ) : (
              <>
                <ol className="whatsapp-hello-steps">
                  <li>
                    <span>1</span>
                    {t('whatsapp.scanCamera')}
                  </li>
                  <li>
                    <span>2</span>
                    {pairing ? t('whatsapp.sendCode') : t('whatsapp.openWhatsapp')}
                  </li>
                  <li>
                    <span>3</span>
                    {pairing ? t('whatsapp.chatWithNod') : t('whatsapp.sendHi')}
                  </li>
                </ol>
                {pairingExpired ? (
                  <p className="whatsapp-pill" role="status">
                    {t('whatsapp.codeExpired')}
                  </p>
                ) : (
                  <Waiting>
                    {pairing ? t('whatsapp.waitingPhone') : t('whatsapp.waitingMessage')}
                  </Waiting>
                )}
              </>
            )}
          </section>
          {step === 'hello' && pairing ? (
            <p className="whatsapp-setup-hint">
              {t('whatsapp.pairHint')}
              <br />
              {pairingExpired && (
                <>
                  <button type="button" disabled={busy} onClick={() => void pairPhone()}>
                    {t('whatsapp.newCode')}
                  </button>
                  {' · '}
                </>
              )}
              <button type="button" onClick={() => setPairing(false)}>
                {t('whatsapp.ownNumberBack')}
              </button>
            </p>
          ) : (
            chatUrl &&
            (step === 'done' ? (
              <a className="whatsapp-setup-link" href={chatUrl} target="_blank" rel="noreferrer">
                {t('whatsapp.openOnComputer')}
              </a>
            ) : (
              <p className="whatsapp-setup-hint">
                {t('whatsapp.alsoSayHiLead')} <strong>{t('whatsapp.messageYourself')}</strong>
                <br />
                {t('whatsapp.alsoSayHiMid')}{' '}
                <a href={chatUrl} target="_blank" rel="noreferrer">
                  {t('whatsapp.alsoSayHiLink')}
                </a>
                .
              </p>
            ))
          )}
          {step === 'done' &&
            !paired &&
            (phoneUrl && waitingPhone ? (
              <div className="whatsapp-setup-phone">
                <div className="whatsapp-setup-qr">
                  <QRCodeSVG
                    value={phoneUrl}
                    size={152}
                    marginSize={4}
                    level="M"
                    title={t('whatsapp.openOnOtherPhone')}
                  />
                </div>
                <p>{t('whatsapp.otherPhoneHint')}</p>
              </div>
            ) : (
              <>
                {setup?.pairedUser && <p>{t('whatsapp.alsoFrom', { user: setup.pairedUser })}</p>}
                {onPhone && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={busy}
                    onClick={async () => setPhoneUrl(await onPhone())}
                  >
                    {t('whatsapp.writeFromAnother')}
                  </Button>
                )}
              </>
            ))}
          {footer}
        </>
      ) : (
        <>
          <div className="whatsapp-connected-identity">
            <strong>{accountName}</strong>
            {accountHandle && <span>{accountHandle}</span>}
          </div>
          {problem ? (
            <Notice>{problem}</Notice>
          ) : (
            <Waiting>
              {state === 'disconnected'
                ? (link?.error ?? t('whatsapp.disconnected'))
                : t('whatsapp.connecting')}
            </Waiting>
          )}
          <div className="channel-wizard-actions">
            {onDisconnect && (
              <Button
                type="button"
                variant="ghost"
                disabled={busy || restarting}
                onClick={onDisconnect}
              >
                {t('whatsapp.disconnect')}
              </Button>
            )}
            {startAgain}
          </div>
        </>
      )}
    </div>
  );
}
