import { useEffect, useRef, useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import type {
  ChannelLinkStatus,
  ChannelSenderClaim,
  ChannelSetupSummary,
} from '../../shared/contracts';
import { api, errorMessage } from '../lib/api';
import { Button, Field, Input, Notice } from './controls';
import { Checkbox } from './check-controls';

const pairingPath = '/api/channel-settings/signal/pairing';
const registrationPath = '/api/channel-settings/signal/registration';
const verificationPath = '/api/channel-settings/signal/verification';
const allowedSendersPath = '/api/channel-settings/signal/allowed-senders';
const claimPath = '/api/channel-settings/signal/claim';
const ownerPath = '/api/channel-settings/signal/owner';
const methodPath = 'nod:signal-method';
const signalNumber = /^\+[1-9]\d{6,14}$/;

function state0(link: ChannelLinkStatus | undefined, setup: ChannelSetupSummary | undefined) {
  return link?.state ?? setup?.connectionState ?? 'connecting';
}

export function SignalSetup({
  setup,
  busy,
  ready,
  error,
  onSave,
  onRefresh,
  onDone,
  onDisconnect,
}: {
  setup?: ChannelSetupSummary;
  busy: boolean;
  ready: boolean;
  error: string;
  onSave(input: { mode: 'managed'; policyConfirmed: true; register?: true }): Promise<boolean>;
  onRefresh(): Promise<unknown>;
  onDone(): void;
  onDisconnect?(): void;
}) {
  const [policy, setPolicy] = useState(false);
  const [method, setMethod] = useState<'qr' | 'register'>(() => {
    try {
      return localStorage.getItem(methodPath) === 'register' ? 'register' : 'qr';
    } catch {
      return 'qr';
    }
  });
  const [number, setNumber] = useState('');
  const [voice, setVoice] = useState(false);
  const [code, setCode] = useState('');
  const [pin, setPin] = useState('');
  const [captcha, setCaptcha] = useState('');
  const [working, setWorking] = useState(false);
  const [link, setLink] = useState<ChannelLinkStatus>();
  const [failure, setFailure] = useState('');
  const [pollFailure, setPollFailure] = useState('');
  const [changing, setChanging] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const currentLink = useRef<ChannelLinkStatus | undefined>(undefined);
  const visible = useRef(false);
  const restartPending = useRef(false);
  const revision = useRef(0);
  const saved = Boolean(setup?.enabled && setup.mode === 'linked');
  const polling = saved && !changing;

  function chooseMethod(next: 'qr' | 'register') {
    setMethod(next);
    try {
      localStorage.setItem(methodPath, next);
    } catch {}
  }

  async function cancel(status?: ChannelLinkStatus) {
    if (setup?.managed || !status?.pairingId || status.state === 'connected') return;
    await api(pairingPath, {
      method: 'DELETE',
      body: JSON.stringify({ pairingId: status.pairingId }),
    })
      .then(() => onRefresh())
      .catch(() => {});
  }

  useEffect(() => {
    if (!polling) return;
    visible.current = true;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      const version = revision.current;
      try {
        if (restartPending.current) return;
        const next = await api<ChannelLinkStatus>(pairingPath, {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
          cache: 'no-store',
        });
        if (controller.signal.aborted || restartPending.current || version !== revision.current)
          return;
        setLink(next);
        setPollFailure('');
        if (next.state === 'connected' && currentLink.current?.state !== 'connected')
          void onRefresh();
        currentLink.current = next;
      } catch (cause) {
        if (!controller.signal.aborted && !restartPending.current && version === revision.current) {
          setLink((current) => (current ? { ...current, qr: undefined } : current));
          setPollFailure(errorMessage(cause));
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
  }, [polling]);

  function apply(next: ChannelLinkStatus) {
    currentLink.current = next;
    setLink(next);
    setFailure('');
    if (next.state === 'connected') void onRefresh();
  }

  async function restart() {
    const pairingId = currentLink.current?.pairingId;
    if (busy || restartPending.current || !pairingId) return;
    restartPending.current = true;
    revision.current++;
    setRestarting(true);
    setLink((current) => (current ? { ...current, qr: undefined } : current));
    try {
      const next = await api<ChannelLinkStatus>(pairingPath, {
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
    } catch (cause) {
      if (visible.current) setFailure(errorMessage(cause));
    } finally {
      restartPending.current = false;
      if (visible.current) setRestarting(false);
    }
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!policy || working || restartPending.current) return;
    restartPending.current = true;
    revision.current++;
    setWorking(true);
    setFailure('');
    try {
      const ok = await onSave({
        mode: 'managed',
        policyConfirmed: true,
        ...(method === 'register' ? { register: true as const } : {}),
      });
      if (ok) setChanging(false);
      if (ok && method === 'register') {
        const next = await api<ChannelLinkStatus>(registrationPath, {
          method: 'POST',
          body: JSON.stringify({
            number: number.trim(),
            voice,
            ...(captcha.trim() ? { captcha: captcha.trim() } : {}),
          }),
        });
        apply(next);
      }
    } catch (cause) {
      setFailure(errorMessage(cause));
    } finally {
      restartPending.current = false;
      setWorking(false);
    }
  }

  async function verify(event: React.FormEvent) {
    event.preventDefault();
    if (working) return;
    setWorking(true);
    try {
      apply(
        await api<ChannelLinkStatus>(verificationPath, {
          method: 'POST',
          body: JSON.stringify({
            code: code.trim(),
            ...(pin.trim() ? { pin: pin.trim() } : {}),
          }),
        }),
      );
      setCode('');
      setPin('');
    } catch (cause) {
      setFailure(errorMessage(cause));
    } finally {
      setWorking(false);
    }
  }

  async function resend(event: React.FormEvent) {
    event.preventDefault();
    if (!signalNumber.test(accountHandle ?? '') || working) return;
    setWorking(true);
    try {
      apply(
        await api<ChannelLinkStatus>(registrationPath, {
          method: 'POST',
          body: JSON.stringify({ number: accountHandle, captcha: captcha.trim() }),
        }),
      );
      setCaptcha('');
    } catch (cause) {
      setFailure(errorMessage(cause));
    } finally {
      setWorking(false);
    }
  }

  const state = state0(link, setup);
  const accountHandle = link?.accountHandle ?? setup?.accountHandle;
  const canRestart = state === 'failed' || state === 'expired' || state === 'logged_out';
  const choosing = !saved || changing || state === 'awaiting_number';
  const qrVisible = Boolean(link?.qr && link.expiresAt && Date.parse(link.expiresAt) > Date.now());
  return (
    <div className="channel-wizard-step" data-analytics-private>
      {(error || failure || pollFailure) && <Notice>{error || failure || pollFailure}</Notice>}
      {choosing ? (
        <form onSubmit={submit}>
          <p>
            {method === 'register' ? (
              <>
                Nod registers the number as its own Signal account. signal-cli becomes the account’s
                primary device, so Nod has a full Signal account of its own. To talk to Nod, message
                that number from your own Signal account.
              </>
            ) : (
              <>
                Nod links to your Signal account as a new device, like Signal Desktop. Then you
                write to Nod in <strong>Note to Self</strong>.
              </>
            )}
          </p>
          <p>
            Nod uses signal-cli, an unofficial Signal client, and runs it on your computer. It keeps
            the device keys there.{' '}
            {method === 'register'
              ? 'Nod reads the messages you send it and ignores your other chats.'
              : 'Nod only reads Note to Self.'}
          </p>
          <fieldset className="channel-method">
            <legend>Connection</legend>
            <label>
              <input
                type="radio"
                name="signal-method"
                value="qr"
                checked={method === 'qr'}
                disabled={busy || working}
                onChange={() => chooseMethod('qr')}
              />
              <span>Link an existing account with a QR code</span>
            </label>
            <label>
              <input
                type="radio"
                name="signal-method"
                value="register"
                checked={method === 'register'}
                disabled={busy || working}
                onChange={() => chooseMethod('register')}
              />
              <span>Register a new number</span>
            </label>
          </fieldset>
          {method === 'register' && (
            <>
              <Field
                label="Phone number"
                hint="The number in international format, with its country code."
              >
                <Input
                  type="tel"
                  required
                  autoFocus
                  spellCheck={false}
                  autoComplete="tel"
                  placeholder="+33…"
                  value={number}
                  disabled={busy || working}
                  data-analytics-private
                  onChange={(event) => setNumber(event.currentTarget.value)}
                />
              </Field>
              <label className="channel-policy">
                <Checkbox checked={voice} disabled={busy || working} onCheckedChange={setVoice} />
                <span>Verify by voice call instead of SMS.</span>
              </label>
              <Field
                label="Captcha token"
                hint={
                  <>
                    Signal may ask for a captcha before it sends the verification code. Open{' '}
                    <a
                      href="https://signalcaptchas.org/registration/generate.html"
                      target="_blank"
                      rel="noreferrer"
                    >
                      signalcaptchas.org
                    </a>
                    , right-click <strong>Open Signal</strong>, copy the link address, and paste the
                    token here. Leave it empty otherwise; if Signal still asks for one, Nod shows
                    this step again.
                  </>
                }
              >
                <Input
                  type="text"
                  spellCheck={false}
                  autoComplete="off"
                  placeholder="Optional, signalcaptcha://…"
                  value={captcha}
                  disabled={busy || working}
                  data-analytics-private
                  onChange={(event) => setCaptcha(event.currentTarget.value)}
                />
              </Field>
            </>
          )}
          <label className="channel-policy">
            <Checkbox
              checked={policy}
              required
              disabled={busy || working}
              onCheckedChange={setPolicy}
            />
            <span>I understand that Signal doesn’t officially support this connection.</span>
          </label>
          <div className="channel-wizard-actions">
            <Button
              type="submit"
              disabled={
                busy ||
                working ||
                !ready ||
                !policy ||
                (method === 'register' && !signalNumber.test(number.trim()))
              }
            >
              {busy || working
                ? 'Preparing connection…'
                : method === 'qr'
                  ? 'Show QR code'
                  : 'Start registration'}
            </Button>
          </div>
        </form>
      ) : (
        <>
          <div className="whatsapp-setup-status" role="status" aria-live="polite">
            {state === 'connected' ? (
              <>
                <div className="whatsapp-connected-identity">
                  <strong>
                    {method === 'register' ? 'Nod’s Signal number' : 'Your Signal account'}
                  </strong>
                  {accountHandle && <span>{accountHandle}</span>}
                </div>
                <p>
                  {method === 'register' ? (
                    <>
                      Nod answers the Signal accounts and groups listed below and ignores everyone
                      else.
                    </>
                  ) : (
                    <>
                      Open Signal, select <strong>Note to Self</strong>, and send Nod a message.
                    </>
                  )}
                </p>
              </>
            ) : state === 'awaiting_scan' ? (
              <>
                <p>
                  In Signal on your phone, open{' '}
                  <strong>Settings → Linked devices → Link new device</strong>, then scan this code.
                </p>
                {qrVisible ? (
                  <div className="whatsapp-setup-qr">
                    <QRCodeSVG
                      value={link!.qr!}
                      size={196}
                      marginSize={4}
                      level="M"
                      title="Link Signal to Nod"
                    />
                  </div>
                ) : (
                  <p>Waiting for a new QR code…</p>
                )}
              </>
            ) : state === 'awaiting_code' ? (
              <form onSubmit={verify}>
                <p>
                  Signal sent a verification code to <strong>{accountHandle}</strong>. Enter it to
                  finish.
                </p>
                {link?.error && <Notice>{link.error}</Notice>}
                <Field label="Verification code">
                  <Input
                    inputMode="numeric"
                    autoFocus
                    required
                    spellCheck={false}
                    autoComplete="one-time-code"
                    placeholder="123 456"
                    value={code}
                    disabled={working}
                    data-analytics-private
                    onChange={(event) => setCode(event.currentTarget.value)}
                  />
                </Field>
                <Field
                  label="Registration lock PIN"
                  hint="Only if the number is locked with a PIN."
                >
                  <Input
                    inputMode="numeric"
                    spellCheck={false}
                    placeholder="Optional"
                    value={pin}
                    disabled={working}
                    data-analytics-private
                    onChange={(event) => setPin(event.currentTarget.value)}
                  />
                </Field>
                <div className="channel-wizard-actions">
                  <Button type="submit" disabled={working || code.trim().length < 2}>
                    {working ? 'Verifying…' : 'Verify number'}
                  </Button>
                </div>
              </form>
            ) : state === 'captcha_required' ? (
              <form onSubmit={resend}>
                <p>
                  Signal asks for a captcha before it sends the verification code to{' '}
                  <strong>{accountHandle}</strong>.
                </p>
                <p>
                  Open{' '}
                  <a
                    href="https://signalcaptchas.org/registration/generate.html"
                    target="_blank"
                    rel="noreferrer"
                  >
                    signalcaptchas.org
                  </a>
                  , right-click <strong>Open Signal</strong>, copy the link address, and paste the
                  token here.
                </p>
                {link?.error && <Notice>{link.error}</Notice>}
                <Field label="Captcha token">
                  <Input
                    required
                    autoFocus
                    spellCheck={false}
                    autoComplete="off"
                    placeholder="signalcaptcha://…"
                    value={captcha}
                    disabled={working}
                    data-analytics-private
                    onChange={(event) => setCaptcha(event.currentTarget.value)}
                  />
                </Field>
                <div className="channel-wizard-actions">
                  <Button type="submit" disabled={working || !captcha.trim()}>
                    {working ? 'Continuing…' : 'Continue'}
                  </Button>
                </div>
              </form>
            ) : state === 'connecting' || state === 'disconnected' ? (
              <p>
                {state === 'connecting'
                  ? 'Starting Signal…'
                  : (link?.error ?? 'Nod can’t reach signal-cli yet. It keeps trying.')}
              </p>
            ) : (
              <Notice>
                {link?.error ??
                  (state === 'expired'
                    ? 'The QR code expired. Start again to get a new one.'
                    : state === 'logged_out'
                      ? 'This device was unlinked. Link the account again.'
                      : 'Signal could not link. Check your connection, then try again.')}
              </Notice>
            )}
          </div>
          {state === 'awaiting_scan' && !setup?.managed && link?.pairingId && (
            <p className="whatsapp-setup-hint">Closing this window cancels setup.</p>
          )}
          {state === 'connected' &&
            !setup?.managed &&
            (setup?.ownNumber ? (
              <SignalSenders
                entries={setup.allowedSenders ?? []}
                owners={setup.ownerSenders ?? []}
                busy={busy}
                onChanged={onRefresh}
              />
            ) : (
              <p>
                Nod answers you in Note to Self. To give each Nod a group and let others talk to
                Nod, connect Nod with its own number.
              </p>
            ))}
          {(state === 'connected' || canRestart || !setup?.managed) && (
            <div className="channel-wizard-actions">
              {state !== 'connected' && !setup?.managed && (
                <Button
                  type="button"
                  variant="ghost"
                  disabled={busy || restarting || working}
                  onClick={() => setChanging(true)}
                >
                  Change connection
                </Button>
              )}
              {state === 'connected' && onDisconnect && (
                <Button
                  type="button"
                  variant="ghost"
                  disabled={busy || restarting}
                  onClick={onDisconnect}
                >
                  Disconnect
                </Button>
              )}
              {state === 'connected' && (
                <Button type="button" onClick={onDone}>
                  Done
                </Button>
              )}
              {canRestart && (
                <Button
                  type="button"
                  onClick={() => void restart()}
                  disabled={busy || restarting || !link?.pairingId}
                >
                  {restarting ? 'Preparing connection…' : 'Start again'}
                </Button>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}

function SignalSenders({
  entries,
  owners,
  busy,
  onChanged,
}: {
  entries: string[];
  owners: string[];
  busy: boolean;
  onChanged(): Promise<unknown>;
}) {
  const [claim, setClaim] = useState<ChannelSenderClaim>();
  const [working, setWorking] = useState(false);
  const [failure, setFailure] = useState('');
  const open = useRef(false);
  const prompted = useRef(false);
  const first = entries.length === 0;

  function show(next: ChannelSenderClaim) {
    open.current = next.state !== 'closed';
    setClaim(next.state === 'closed' ? undefined : next);
  }

  async function act(action: () => Promise<void>) {
    if (working) return;
    setWorking(true);
    setFailure('');
    try {
      await action();
    } catch (cause) {
      setFailure(errorMessage(cause));
    } finally {
      setWorking(false);
    }
  }

  const start = () =>
    act(async () => show(await api<ChannelSenderClaim>(claimPath, { method: 'POST', body: '{}' })));

  useEffect(() => {
    if (!first || prompted.current) return;
    prompted.current = true;
    void start();
  }, [first]);

  useEffect(() => {
    if (claim?.state !== 'waiting') return;
    const timer = setInterval(() => {
      void api<ChannelSenderClaim>(claimPath, { cache: 'no-store' })
        .then(show)
        .catch((cause) => setFailure(errorMessage(cause)));
    }, 2000);
    return () => clearInterval(timer);
  }, [claim?.state]);

  useEffect(
    () => () => {
      if (open.current) void api(claimPath, { method: 'DELETE' }).catch(() => {});
    },
    [],
  );

  const accept = () =>
    act(async () => {
      await api(`${claimPath}/accept`, {
        method: 'POST',
        body: JSON.stringify({
          token: claim!.token,
          sender: claim!.sender,
          ...(first ? { owner: true } : {}),
        }),
      });
      open.current = false;
      setClaim(undefined);
      await onChanged();
    });
  const decline = () =>
    act(async () => show(await api<ChannelSenderClaim>(claimPath, { method: 'DELETE' })));
  const markOwner = (entry: string) =>
    act(async () => {
      await api(ownerPath, { method: 'PUT', body: JSON.stringify({ sender: entry }) });
      await onChanged();
    });
  const remove = (entry: string) =>
    act(async () => {
      await api(allowedSendersPath, {
        method: 'PUT',
        body: JSON.stringify({ allowedSenders: entries.filter((item) => item !== entry) }),
      });
      await onChanged();
    });

  return (
    <div className="signal-senders" data-analytics-private>
      <strong>Who Nod answers</strong>
      {failure && <Notice>{failure}</Notice>}
      {entries.length ? (
        <ul>
          {entries.map((entry) => (
            <li key={entry}>
              <span>
                {entry}
                {owners.includes(entry) ? ' · You' : ''}
              </span>
              {!owners.includes(entry) && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={busy || working}
                  onClick={() => void markOwner(entry)}
                >
                  This is me
                </Button>
              )}
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={busy || working}
                onClick={() => void remove(entry)}
              >
                Remove
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <p>Nobody yet. Nod ignores every message until you add yourself.</p>
      )}
      {claim?.state === 'waiting' ? (
        <p>
          From the Signal account to add, send <strong>{claim.token}</strong> to{' '}
          <strong>{claim.address}</strong>. The code works for five minutes.
        </p>
      ) : claim?.state === 'received' ? (
        <>
          <p>
            Nod received “{claim.text}” from{' '}
            <strong>
              {claim.senderName ? `${claim.senderName} · ` : ''}
              {claim.sender}
            </strong>
            . {first ? 'Is this you?' : 'Answer this account?'}
          </p>
          <div className="channel-wizard-actions">
            <Button type="button" variant="ghost" disabled={working} onClick={() => void decline()}>
              No
            </Button>
            <Button type="button" disabled={working} onClick={() => void accept()}>
              {working ? 'Adding…' : 'Yes, add it'}
            </Button>
          </div>
        </>
      ) : (
        <div className="channel-wizard-actions">
          {claim?.state === 'expired' && <p>The code expired.</p>}
          <Button
            type="button"
            variant="outline"
            disabled={busy || working}
            onClick={() => void start()}
          >
            {claim?.state === 'expired' ? 'Get a new code' : 'Add someone'}
          </Button>
        </div>
      )}
    </div>
  );
}
