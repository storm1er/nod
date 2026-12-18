import { useEffect, useRef, useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import type { ChannelLinkStatus, ChannelSetupSummary } from '../../shared/contracts';
import { api, errorMessage } from '../lib/api';
import { Button, Notice } from './controls';
import { Checkbox } from './check-controls';

const pairingPath = '/api/channel-settings/signal/pairing';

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
  onSave(input: { mode: 'managed'; policyConfirmed: true }): Promise<boolean>;
  onRefresh(): Promise<unknown>;
  onDone(): void;
  onDisconnect?(): void;
}) {
  const [policy, setPolicy] = useState(false);
  const [link, setLink] = useState<ChannelLinkStatus>();
  const [failure, setFailure] = useState('');
  const [restarting, setRestarting] = useState(false);
  const currentLink = useRef<ChannelLinkStatus | undefined>(undefined);
  const visible = useRef(false);
  const restartPending = useRef(false);
  const revision = useRef(0);
  const saved = Boolean(setup?.enabled && setup.mode === 'linked');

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
    if (!saved) return;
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

  const state = link?.state ?? setup?.connectionState ?? 'connecting';
  const accountHandle = link?.accountHandle ?? setup?.accountHandle;
  const canRestart = state === 'failed' || state === 'expired' || state === 'logged_out';
  const qrVisible = Boolean(link?.qr && link.expiresAt && Date.parse(link.expiresAt) > Date.now());
  return (
    <div className="channel-wizard-step" data-analytics-private>
      {(error || failure) && <Notice>{error || failure}</Notice>}
      {!saved ? (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (policy) void onSave({ mode: 'managed', policyConfirmed: true });
          }}
        >
          <p>
            Nod links to your Signal account as a new device, like Signal Desktop. Then you write to
            Nod in <strong>Note to Self</strong>.
          </p>
          <p>
            Nod uses signal-cli, an unofficial Signal client, and runs it on your computer. It keeps
            the device keys there and only reads your Note to Self.
          </p>
          <label className="channel-policy">
            <Checkbox checked={policy} required disabled={busy} onCheckedChange={setPolicy} />
            <span>I understand that Signal doesn’t officially support this connection.</span>
          </label>
          <div className="channel-wizard-actions">
            <Button type="submit" disabled={busy || !ready || !policy}>
              {busy ? 'Preparing connection…' : 'Show QR code'}
            </Button>
          </div>
        </form>
      ) : (
        <>
          <div className="whatsapp-setup-status" role="status" aria-live="polite">
            {state === 'connected' ? (
              <>
                <div className="whatsapp-connected-identity">
                  <strong>Your Signal account</strong>
                  {accountHandle && <span>{accountHandle}</span>}
                </div>
                <p>
                  Open Signal, select <strong>Note to Self</strong>, and send Nod a message.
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
          {state !== 'connected' && !setup?.managed && link?.pairingId && !canRestart && (
            <p className="whatsapp-setup-hint">Closing this window cancels setup.</p>
          )}
          {(state === 'connected' || canRestart) && (
            <div className="channel-wizard-actions">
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
