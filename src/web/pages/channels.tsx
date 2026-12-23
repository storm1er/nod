import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { QRCodeSVG } from 'qrcode.react';
import { Collapsible } from '@base-ui/react/collapsible';
import {
  ArrowLeft,
  ArrowRight,
  Bot,
  CircleCheck,
  ExternalLink,
  Settings,
  Unlink,
  UserRound,
} from '../ui/icons';
import { IntegrationCard } from '../components/integration-card';
import { TelegramLink, TelegramSetup } from '../components/telegram-setup';
import {
  WhatsAppSetup,
  whatsappSetupHeading,
  type WhatsAppSetupStep,
} from '../components/whatsapp-setup';
import type { ChannelProvider, ChannelSetupSummary } from '../../shared/contracts';
import { telegramState, useChannelSettings } from '../hooks/use-channel-settings';
import { channelSetupBody, telegramBotUrl } from '../lib/secondary-pages';
import { formatDateTime } from '../lib/date-format';
import { PageHeader } from '../components/page-title';
import { Checkbox } from '../ui/check-controls';
import {
  AlertDialog,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
  Field,
  Input,
  Loading,
  Notice,
} from '../ui/ui';
import './channels.css';
import '../components/app-account-manager.css';

const providers = [
  {
    id: 'telegram' as const,
    name: 'Telegram',
    descriptionKey: 'telegramDescription',
  },
  {
    id: 'whatsapp' as const,
    name: 'WhatsApp',
    descriptionKey: 'whatsappDescription',
  },
];
const statusKeys = {
  'needs-setup': 'statusNeedsSetup',
  'coming-soon': 'statusComingSoon',
  'connection-failed': 'statusConnectionFailed',
  connecting: 'statusConnecting',
};
const whatsappStepKeys = [
  'channels.cloudStep0',
  'channels.cloudStep1',
  'channels.cloudStep2',
  'channels.cloudStep3',
];

function ExternalLinkText({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <a className="channel-external-link" href={href} target="_blank" rel="noopener noreferrer">
      {children}
      <ExternalLink size={16} />
    </a>
  );
}

function TelegramChat({ url }: { url: string }) {
  const { t } = useTranslation('settings');
  const id = useId();
  return (
    <Collapsible.Root className="channel-chat" render={<section aria-labelledby={`${id}-title`} />}>
      <h3 id={`${id}-title`}>{t('channels.chatFromTelegram')}</h3>
      <div className="channel-chat-actions">
        <Button render={<a href={url} target="_blank" rel="noopener noreferrer" />}>
          {t('channels.openOnComputer')}
          <ExternalLink size={16} aria-hidden="true" />
        </Button>
        <Collapsible.Trigger render={<Button variant="outline" />}>
          {t('channels.scanOnPhone')}
        </Collapsible.Trigger>
      </div>
      <Collapsible.Panel className="channel-chat-phone">
        <div className="channel-chat-qr" data-analytics-private>
          <QRCodeSVG
            value={url}
            size={160}
            marginSize={4}
            level="M"
            role="img"
            title={t('channels.qrOpenBot')}
          />
        </div>
        <p>{t('channels.scanHint')}</p>
      </Collapsible.Panel>
    </Collapsible.Root>
  );
}

function ChannelSetupStep({
  step,
  fields,
  onField,
  policy,
  onPolicy,
}: {
  step: number;
  fields: Record<string, string>;
  onField(name: string, value: string): void;
  policy: boolean;
  onPolicy(value: boolean): void;
}) {
  const { t } = useTranslation('settings');
  const field = (name: string) => ({
    value: fields[name] ?? '',
    onChange: (event: React.ChangeEvent<HTMLInputElement>) => onField(name, event.target.value),
  });
  if (step === 0)
    return (
      <>
        <p>{t('channels.cloudIntro')}</p>
        <ul className="channel-requirements">
          <li>{t('channels.requirementApp')}</li>
          <li>{t('channels.requirementNumber')}</li>
          <li>{t('channels.requirementCallback')}</li>
        </ul>
        <p>{t('channels.repliesWindow')}</p>
        <label className="channel-policy">
          <Checkbox checked={policy} required onCheckedChange={onPolicy} />
          <span>
            {t('channels.policyLead')}{' '}
            <ExternalLinkText href="https://www.whatsapp.com/legal/business-solution-terms">
              {t('channels.policyTerms')}
            </ExternalLinkText>
            .
          </span>
        </label>
      </>
    );
  if (step === 1)
    return (
      <>
        <Field label={t('channels.phoneNumberIdLabel')} hint={t('channels.phoneNumberIdHint')}>
          <Input
            inputMode="numeric"
            pattern="[0-9]+"
            required
            autoFocus
            {...field('phoneNumberId')}
          />
        </Field>
        <Field label={t('channels.numberLabel')} hint={t('channels.numberHint')}>
          <Input
            inputMode="tel"
            pattern="[0-9]{7,15}"
            placeholder="351910000000"
            required
            {...field('allowedNumber')}
          />
        </Field>
      </>
    );
  if (step === 2)
    return (
      <>
        <p>{t('channels.copyMeta')}</p>
        <Field label={t('channels.accessTokenLabel')}>
          <Input type="password" autoComplete="off" required autoFocus {...field('accessToken')} />
        </Field>
        <Field label={t('channels.appSecretLabel')}>
          <Input type="password" autoComplete="off" required {...field('appSecret')} />
        </Field>
      </>
    );
  return (
    <>
      <p>{t('channels.callbackIntro')}</p>
      <Field label={t('channels.callbackLabel')} hint={t('channels.callbackHint')}>
        <Input
          type="url"
          pattern="https://.*"
          placeholder="https://your-domain.example/api/webhooks/whatsapp"
          autoFocus
          {...field('webhookUrl')}
        />
      </Field>
      <Field label={t('channels.tokenLabel')} hint={t('channels.tokenHint')}>
        <Input
          type="password"
          autoComplete="off"
          minLength={16}
          maxLength={256}
          pattern="[A-Za-z0-9_-]{16,256}"
          required
          {...field('verifyToken')}
        />
      </Field>
    </>
  );
}

function ChannelCard({
  provider,
  setup,
  configured,
  connected,
  busy,
  onConnect,
  onPair,
  onReconnect,
  available,
  error,
  lastMessageAt,
}: {
  provider: (typeof providers)[number];
  setup?: ChannelSetupSummary;
  configured: boolean;
  connected: boolean;
  busy: boolean;
  onConnect(): void;
  onPair(): void;
  onReconnect(): void;
  available?: boolean;
  error?: string;
  lastMessageAt?: string | null;
}) {
  const { t } = useTranslation('settings');
  const comingSoon = 'comingSoon' in provider;
  const needsDelivery = Boolean(
    setup?.enabled &&
    (setup.webhookStatus === 'registration_pending' ||
      (setup.mode === 'webhook' && setup.webhookStatus !== 'registered')),
  );
  const needsPairing = Boolean(
    setup?.enabled &&
    ((provider.id === 'telegram' && !setup.allowedUserId) ||
      (setup.mode === 'linked' && setup.connectionState !== 'connected')),
  );
  const retrying =
    setup?.mode === 'linked' &&
    (setup.connectionState === 'connecting' || setup.connectionState === 'disconnected');
  const status: keyof typeof statusKeys | null = connected
    ? retrying
      ? 'connecting'
      : setup?.connectionState === 'awaiting_scan'
        ? 'needs-setup'
        : available === false
          ? 'connection-failed'
          : needsDelivery || needsPairing || !configured
            ? 'needs-setup'
            : null
    : comingSoon
      ? 'coming-soon'
      : null;
  const reconnect = setup?.enabled ? (
    <Button
      variant="outline"
      size="sm"
      aria-label={t('channels.reconnectAria', { name: provider.name })}
      disabled={busy}
      onClick={onReconnect}
    >
      {t('channels.reconnect')}
    </Button>
  ) : null;
  return (
    <IntegrationCard
      id={`channel-${provider.id}`}
      className="channel-option"
      name={provider.name}
      logo={<img src={`/logos/${provider.id}.svg`} alt="" width={24} height={24} />}
      description={t(`channels.${provider.descriptionKey}`)}
      detail={
        [
          setup?.managed ? t('channels.managedByServer') : '',
          error ||
            (connected && !needsDelivery && !needsPairing && lastMessageAt !== undefined
              ? lastMessageAt
                ? t('channels.lastMessage', {
                    date: formatDateTime(lastMessageAt),
                  })
                : t('channels.noMessage')
              : ''),
        ]
          .filter(Boolean)
          .join(' ') || undefined
      }
      badge={
        status && (
          <span className="channel-chip" data-status={status}>
            {t(`channels.${statusKeys[status]}`)}
          </span>
        )
      }
      actions={
        setup?.managed ? (
          reconnect
        ) : connected ? (
          <div className="channel-account-actions">
            {reconnect}
            {provider.id === 'telegram' && (needsDelivery || needsPairing) ? (
              <Button variant="outline" size="sm" disabled={busy} onClick={onPair}>
                {needsDelivery ? t('channels.retryConnection') : t('channels.finishSetup')}
                <ArrowRight size={16} />
              </Button>
            ) : needsDelivery ? (
              <Dialog>
                <DialogTrigger render={<Button variant="outline" size="sm" disabled={busy} />}>
                  {t('channels.finishSetup')}
                  <ArrowRight size={16} />
                </DialogTrigger>
                <DialogContent>
                  <DialogTitle>
                    {t('channels.finishSetupTitle', { name: provider.name })}
                  </DialogTitle>
                  <DialogDescription>
                    {setup?.webhookStatus === 'registration_pending'
                      ? t('channels.restartNotice')
                      : t('channels.finishCallback')}
                  </DialogDescription>
                  {setup?.webhookUrl && (
                    <div className="channel-delivery-address">
                      <span>{t('channels.callbackUrl')}</span>
                      <code>{setup.webhookUrl}</code>
                    </div>
                  )}
                  {setup?.webhookStatus !== 'registration_pending' && (
                    <p>{t('channels.useSavedToken')}</p>
                  )}
                </DialogContent>
              </Dialog>
            ) : null}
            <Button
              variant="ghost"
              size="icon"
              data-manage-channel={provider.id}
              title={t('channels.manageAria', { name: provider.name })}
              aria-label={t('channels.manageAria', { name: provider.name })}
              disabled={busy}
              onClick={onConnect}
            >
              <Settings size={16} aria-hidden="true" />
            </Button>
          </div>
        ) : (
          !comingSoon && (
            <Button
              variant="outline"
              size="sm"
              className="channel-connect"
              aria-label={t('channels.connectAria', { name: provider.name })}
              data-connect-channel={provider.id}
              disabled={busy}
              onClick={onConnect}
            >
              {t('channels.connect')}
            </Button>
          )
        )
      }
    />
  );
}

export function Channels() {
  const { t } = useTranslation('settings');
  const [editing, setEditing] = useState<ChannelProvider | null>(null);
  const {
    data,
    settings,
    error,
    setError,
    loadError,
    loading,
    busy,
    pairingUrl,
    setPairingUrl,
    load,
    save,
    pairingLink,
    remove,
    reconnect,
  } = useChannelSettings({
    watchTelegram: editing === 'telegram',
    watchWhatsApp: editing === 'whatsapp',
  });
  const [step, setStep] = useState(0);
  const [fields, setFields] = useState<Record<string, string>>({});
  const whatsappCloud = fields.connection === 'cloud';
  const [policy, setPolicy] = useState(false);
  const [resuming, setResuming] = useState(false);
  const [whatsappStep, setWhatsappStep] = useState<WhatsAppSetupStep>('start');
  const [removing, setRemoving] = useState<ChannelProvider | null>(null);
  const [removeError, setRemoveError] = useState('');
  const page = useRef<HTMLDivElement>(null);
  const removeTrigger = useRef<HTMLButtonElement | null>(null);
  const setupTrigger = useRef<HTMLButtonElement | null>(null);
  const manageTitle = useRef<HTMLHeadingElement>(null);
  const returnToDisconnect = useRef(false);
  const removeProvider = useRef<ChannelProvider | null>(null);
  const channels = providers.map((provider) => {
    const setup = settings?.channels.find((item) => item.provider === provider.id);
    const live = data?.channels.find((item) => item.provider === provider.id);
    const configured = Boolean(
      data?.channels.some((item) => item.provider === provider.id && item.status === 'configured'),
    );
    return {
      provider,
      setup,
      configured,
      connected: Boolean(setup?.enabled || configured),
      available: live?.available,
      error: live?.error,
      lastMessageAt: live?.lastMessageAt,
    };
  });
  const telegramSetup = channels[0].setup;
  const telegramStatus = telegramState(telegramSetup);
  const telegramUrl = telegramBotUrl(telegramSetup?.accountHandle);
  const telegramWaiting = editing === 'telegram' && telegramStatus.waiting;
  const telegramStage =
    editing !== 'telegram'
      ? ''
      : [
          telegramSetup?.enabled,
          telegramSetup?.webhookStatus,
          telegramSetup?.allowedUserId,
          telegramWaiting,
          pairingUrl,
        ].join(':');
  useEffect(() => {
    if (telegramStage)
      document
        .querySelector<HTMLElement>('[role="dialog"] [data-telegram-primary]')
        ?.focus({ preventScroll: true });
  }, [telegramStage]);
  function close() {
    returnToDisconnect.current = false;
    setEditing(null);
    setFields({});
    setPolicy(false);
    setStep(0);
    setError('');
    setPairingUrl(null);
  }
  useEffect(() => {
    if (!settings?.ready) return;
    const openRequested = () => {
      const url = new URL(window.location.href);
      if (!url.searchParams.has('connect')) return;
      const requested = providers.find(({ id }) => id === url.searchParams.get('connect'))?.id;
      url.searchParams.delete('connect');
      window.history.replaceState(
        window.history.state,
        '',
        `${url.pathname}${url.search}${url.hash}`,
      );
      if (requested) open(requested);
    };
    openRequested();
    window.addEventListener('popstate', openRequested);
    return () => window.removeEventListener('popstate', openRequested);
  }, [settings?.ready]);
  function open(provider: ChannelProvider) {
    setupTrigger.current =
      document.activeElement instanceof HTMLButtonElement ? document.activeElement : null;
    setFields({});
    setPolicy(false);
    setError('');
    setStep(0);
    setEditing(provider);
  }
  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!editing || busy || !settings?.ready) return;
    if (editing === 'whatsapp' && whatsappCloud && step < whatsappStepKeys.length - 1) {
      setStep((value) => value + 1);
      return;
    }
    const provider = editing;
    const result = await save(provider, channelSetupBody(provider, fields, policy));
    if (provider === 'telegram') {
      if (result.ok && telegramState(result.channel).paired) close();
      else if (result.ok || result.channel?.enabled) setFields({});
    } else if (result.ok) close();
  }
  async function newTelegramLink() {
    if (busy || !settings?.ready) return;
    if (!(await pairingLink('telegram'))) return;
    setFields({});
    setEditing('telegram');
  }
  async function resumeTelegram() {
    if (busy || resuming) return;
    setupTrigger.current =
      document.activeElement instanceof HTMLButtonElement ? document.activeElement : null;
    setError('');
    setEditing('telegram');
    setResuming(true);
    try {
      const latest = await load();
      if (!latest?.ready) return;
      const state = telegramState(
        latest.channels.find((channel) => channel.provider === 'telegram'),
      );
      if (state.saved && !state.paired && !state.waiting) await newTelegramLink();
    } finally {
      setResuming(false);
    }
  }
  async function disconnect() {
    const provider = removing;
    if (!provider || busy) return;
    setRemoveError('');
    const failure = await remove(provider);
    if (failure === '') {
      setRemoving(null);
      close();
    } else if (failure) setRemoveError(failure);
  }
  function confirmDisconnect(provider: ChannelProvider) {
    removeTrigger.current =
      document.activeElement instanceof HTMLButtonElement ? document.activeElement : null;
    removeProvider.current = provider;
    returnToDisconnect.current = true;
    setRemoveError('');
    setRemoving(provider);
  }
  const selected = channels.find((channel) => channel.provider.id === editing);
  const managing = Boolean(
    selected?.setup?.enabled &&
    !whatsappCloud &&
    (editing === 'telegram' ? telegramStatus.paired : selected.setup.mode !== 'linked'),
  );
  function cards(items: typeof channels) {
    return (
      <div className="channel-options">
        {items.map((channel) => (
          <ChannelCard
            key={channel.provider.id}
            {...channel}
            busy={busy || resuming || (!settings?.ready && !channel.setup?.managed)}
            onConnect={() => open(channel.provider.id)}
            onPair={() =>
              channel.provider.id === 'whatsapp' ? open('whatsapp') : void resumeTelegram()
            }
            onReconnect={async () => {
              if ((await reconnect(channel.provider.id)) && channel.setup?.mode === 'linked')
                open('whatsapp');
            }}
          />
        ))}
      </div>
    );
  }
  return (
    <div className="channels-route">
      <PageHeader path="/channels" large />
      <div className="content-page secondary-page channels-page" ref={page}>
        <p className="channel-runtime-note">
          Nod must be running to receive messages. If Nod runs on this computer, keep the computer
          awake.
        </p>
        {(error || loadError) && !editing && <Notice>{error || loadError}</Notice>}
        {loadError && !editing && (
          <Button
            variant="outline"
            size="sm"
            disabled={loading || busy}
            onClick={() => void load()}
          >
            {loading ? t('channels.retrying') : t('channels.retryLoading')}
          </Button>
        )}
        {data?.error && !data.channels.some((channel) => channel.error === data.error) && (
          <Notice>{data.error}</Notice>
        )}
        {settings && !settings.ready && (
          <Notice>The secure key store needs local setup before you can save a channel.</Notice>
        )}
        {!data || !settings ? (
          loading ? (
            <Loading label={t('channels.checking')} />
          ) : null
        ) : (
          cards(channels)
        )}
        <AlertDialog
          open={Boolean(removing)}
          onOpenChange={(value) => {
            if (!value && !busy) setRemoving(null);
          }}
          onOpenChangeComplete={(open) => {
            if (open || editing) return;
            const trigger = removeTrigger.current;
            if (trigger?.isConnected) trigger.focus({ preventScroll: true });
            else
              (
                document.querySelector<HTMLButtonElement>('[data-channel-disconnect]') ??
                page.current?.querySelector<HTMLButtonElement>(
                  `[data-connect-channel="${removeProvider.current}"]`,
                ) ??
                document.querySelector<HTMLElement>('#workspace')
              )?.focus({ preventScroll: true });
          }}
        >
          <DialogContent
            className="channel-remove-dialog"
            aria-busy={busy}
            initialFocus={() => document.querySelector<HTMLButtonElement>('[data-keep-channel]')}
            finalFocus={false}
          >
            <DialogTitle>
              Disconnect {removing === 'whatsapp' ? 'WhatsApp' : 'Telegram'}?
            </DialogTitle>
            <DialogDescription>
              Nod will stop receiving messages here. You can connect again later.
            </DialogDescription>
            {removeError && <Notice>{removeError}</Notice>}
            <div className="channel-remove-actions">
              <Button
                data-keep-channel
                variant="outline"
                disabled={busy}
                onClick={() => setRemoving(null)}
              >
                {t('channels.keepConnected')}
              </Button>
              <Button variant="destructive" disabled={busy} onClick={() => void disconnect()}>
                {busy ? t('channels.disconnecting') : t('channels.disconnect')}
              </Button>
            </div>
          </DialogContent>
        </AlertDialog>
        <Dialog
          open={Boolean(editing) && !removing}
          onOpenChange={(value) => {
            if (!value && !busy && !resuming) close();
          }}
          onOpenChangeComplete={(open) => {
            if (open || removing) return;
            const trigger = setupTrigger.current;
            if (trigger?.isConnected) trigger.focus({ preventScroll: true });
            else
              (
                page.current?.querySelector<HTMLElement>(
                  '[data-manage-channel], [data-connect-channel]',
                ) ?? document.querySelector<HTMLElement>('#workspace')
              )?.focus({ preventScroll: true });
          }}
        >
          <DialogContent
            className={
              managing ? 'channel-wizard app-manage-dialog channel-manage-dialog' : 'channel-wizard'
            }
            initialFocus={() => {
              const back = returnToDisconnect.current;
              returnToDisconnect.current = false;
              const disconnect = back
                ? document.querySelector<HTMLButtonElement>('[data-channel-disconnect]')
                : null;
              return disconnect ?? (managing ? manageTitle.current : true);
            }}
            finalFocus={false}
          >
            {managing ? (
              <>
                <div className="dialog-heading app-manage-heading">
                  <img src={`/logos/${editing}.svg`} alt="" width={28} height={28} />
                  <DialogTitle ref={manageTitle} tabIndex={-1}>
                    {selected?.provider.name}
                  </DialogTitle>
                </div>
                <div className="compact-account" data-analytics-private>
                  <span className="app-account-avatar" aria-hidden="true">
                    {editing === 'telegram' ? <Bot size={18} /> : <UserRound size={18} />}
                  </span>
                  <div className="compact-account-details">
                    <span className="compact-account-name">
                      {selected?.setup?.accountName ||
                        selected?.setup?.accountHandle ||
                        t('channels.yourAccount')}
                    </span>
                    {selected?.setup?.accountName && selected.setup.accountHandle && (
                      <span className="compact-account-email">{selected.setup.accountHandle}</span>
                    )}
                    <span className="app-account-status">
                      <CircleCheck size={12} aria-hidden="true" />
                      {t('apps.connected')}
                    </span>
                  </div>
                  <div className="app-account-actions">
                    <Button
                      variant="ghost"
                      size="icon"
                      className="account-disconnect"
                      data-channel-disconnect
                      aria-label={`Disconnect ${selected?.provider.name}`}
                      title={`Disconnect ${selected?.provider.name}`}
                      disabled={busy}
                      onClick={() => confirmDisconnect(editing!)}
                    >
                      <Unlink size={16} aria-hidden="true" />
                    </Button>
                  </div>
                </div>
                {editing === 'telegram' && (
                  <div className="channel-authorized-account" data-analytics-private>
                    <span className="app-account-avatar" aria-hidden="true">
                      <UserRound size={18} />
                    </span>
                    <div className="compact-account-details">
                      <span className="channel-identity-label">{t('channels.allowedAccount')}</span>
                      <span className="compact-account-name">
                        {telegramSetup?.pairedUser || t('channels.telegramAccountFallback')}
                      </span>
                      {telegramSetup?.pairedUsername && (
                        <span className="compact-account-email">
                          @{telegramSetup.pairedUsername.replace(/^@/, '')}
                        </span>
                      )}
                    </div>
                  </div>
                )}
                {editing === 'telegram' &&
                  !telegramSetup?.managed &&
                  (telegramStatus.waiting && pairingUrl ? (
                    <TelegramLink url={pairingUrl} title={t('channels.qrLinkAnother')}>
                      Open the bot from the account you want to use and press <strong>Start</strong>
                      . It replaces the current account. The code works for 15 minutes.
                    </TelegramLink>
                  ) : (
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={busy}
                      onClick={() => void pairingLink('telegram')}
                    >
                      Link another account
                    </Button>
                  ))}
                {editing === 'telegram' && telegramUrl ? (
                  <TelegramChat key={telegramUrl} url={telegramUrl} />
                ) : editing === 'whatsapp' ? (
                  <div className="dialog-actions app-manage-actions">
                    <Button
                      variant="outline"
                      disabled={busy}
                      onClick={() => {
                        setFields({ connection: 'cloud' });
                        setStep(0);
                        setPolicy(false);
                      }}
                    >
                      Update connection
                    </Button>
                  </div>
                ) : null}
              </>
            ) : editing === 'telegram' ? (
              <>
                <DialogTitle className="channel-wizard-title">
                  <img src="/logos/telegram.svg" alt="" width={24} height={24} />
                  {telegramStatus.paired ? 'Telegram' : t('channels.connectTelegram')}
                </DialogTitle>
                <DialogDescription>
                  Nod replies only in your private chat with the bot, not in groups.
                </DialogDescription>
                <TelegramSetup
                  setup={telegramSetup}
                  pairingUrl={pairingUrl}
                  fields={fields}
                  busy={busy || resuming}
                  error={error || loadError}
                  unavailable={!settings?.ready}
                  onField={(name, value) => setFields((current) => ({ ...current, [name]: value }))}
                  onVerify={(event) => void submit(event)}
                  onNewLink={() => void newTelegramLink()}
                />
                <div className="channel-wizard-actions">
                  {telegramSetup?.enabled && (
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={busy || resuming}
                      onClick={() => confirmDisconnect('telegram')}
                    >
                      {t('channels.disconnect')}
                    </Button>
                  )}
                  {loadError && (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={loading || busy || resuming}
                      onClick={() => void load()}
                    >
                      {loading ? t('channels.retrying') : t('channels.retryLoading')}
                    </Button>
                  )}
                </div>
              </>
            ) : !whatsappCloud ? (
              <>
                <DialogTitle className="channel-wizard-title">
                  <img src="/logos/whatsapp.svg" alt="" width={24} height={24} />
                  {whatsappSetupHeading(whatsappStep, t).title}
                </DialogTitle>
                <DialogDescription>
                  {whatsappSetupHeading(whatsappStep, t).description}
                </DialogDescription>
                <WhatsAppSetup
                  setup={channels.find((item) => item.provider.id === 'whatsapp')?.setup}
                  busy={busy}
                  ready={Boolean(settings?.ready)}
                  error={error}
                  onSave={async (input) => (await save('whatsapp', input)).ok}
                  onRefresh={load}
                  onDisconnect={
                    selected?.setup?.managed ? undefined : () => confirmDisconnect('whatsapp')
                  }
                  onCloud={() => {
                    setFields({ connection: 'cloud' });
                    setPolicy(false);
                    setStep(0);
                  }}
                  onDone={close}
                  onPhone={selected?.setup?.managed ? undefined : () => pairingLink('whatsapp')}
                  onStep={setWhatsappStep}
                  lastMessageAt={
                    channels.find((item) => item.provider.id === 'whatsapp')?.lastMessageAt
                  }
                />
              </>
            ) : (
              <>
                <div className="channel-wizard-heading">
                  <img src="/logos/whatsapp.svg" alt="" width={24} height={24} />
                  <span>WhatsApp</span>
                  <small>
                    {t('channels.stepOf', { current: step + 1, total: whatsappStepKeys.length })}
                  </small>
                </div>
                <DialogTitle>{t(whatsappStepKeys[step])}</DialogTitle>
                <DialogDescription>
                  {step === 0
                    ? t('channels.cloudFirstDescription')
                    : t('channels.cloudLaterDescription')}
                </DialogDescription>
                {error && <Notice>{error}</Notice>}
                <form onSubmit={(event) => void submit(event)}>
                  <div className="channel-wizard-step" key={`${editing}:${step}`}>
                    <ChannelSetupStep
                      step={step}
                      fields={fields}
                      onField={(name, value) =>
                        setFields((current) => ({ ...current, [name]: value }))
                      }
                      policy={policy}
                      onPolicy={setPolicy}
                    />
                  </div>
                  <div className="channel-wizard-actions">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={busy}
                      onClick={() => (step ? setStep((value) => value - 1) : close())}
                    >
                      {step ? <ArrowLeft size={16} /> : null}
                      {step ? t('channels.back') : t('channels.cancel')}
                    </Button>
                    <Button type="submit" disabled={busy}>
                      {busy
                        ? t('channels.verifying')
                        : step === whatsappStepKeys.length - 1
                          ? t('channels.verifyAndSave')
                          : t('channels.continue')}
                      {!busy && step < whatsappStepKeys.length - 1 && <ArrowRight size={16} />}
                    </Button>
                  </div>
                </form>
              </>
            )}
          </DialogContent>
        </Dialog>
      </div>
    </div>
  );
}
