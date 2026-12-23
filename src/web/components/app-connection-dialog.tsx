import { useEffect, useRef, type ComponentProps } from 'react';
import { useTranslation } from 'react-i18next';
import { ExternalLink } from '../ui/icons';
import { NodGlyph } from '../ui/motion';
import { ServiceLogo } from './service-logo';
import { Button, Dialog, DialogContent, DialogDescription, DialogTitle } from '../ui/ui';
import './app-connection-dialog.css';

export type AppSignIn = {
  service: string;
  name: string;
  logoUrl?: string;
  accountLabel?: string;
  url?: string;
  opened: boolean;
  reopened?: boolean;
  pairingConfirmed?: boolean;
  broker?: boolean;
  outcome?: 'connected' | 'cancelled' | 'failed' | 'unavailable';
};

export function AppConnectionDialog({
  signIn,
  opening,
  error,
  onClose,
  onOpened,
  onRetry,
  finalFocus,
  onClosed,
  fallbackOnly = false,
}: {
  signIn?: AppSignIn;
  opening: boolean;
  error?: string;
  onClose(): void;
  onOpened(): void;
  onRetry?(): void;
  finalFocus?: ComponentProps<typeof DialogContent>['finalFocus'];
  onClosed?(): void;
  fallbackOnly?: boolean;
}) {
  const { t } = useTranslation('settings');
  const title = useRef<HTMLHeadingElement>(null);
  const outcome = signIn?.outcome ?? (error ? 'failed' : undefined);
  const connected = outcome === 'connected';
  const recovery = Boolean(outcome && !connected);
  const canOpen = !outcome && signIn?.url && !signIn.opened && !signIn.pairingConfirmed && !opening;
  useEffect(() => {
    if (connected) onClose();
  }, [connected, onClose]);
  const heading =
    outcome === 'unavailable'
      ? t('apps.headingNewLink')
      : outcome === 'cancelled'
        ? t('apps.headingCancelled')
        : outcome === 'failed'
          ? t('apps.headingFailed')
          : t('apps.connectNamed', { name: signIn?.name });
  const description =
    error ||
    (outcome === 'unavailable'
      ? onRetry
        ? t('apps.descUnavailableRetry')
        : t('apps.descUnavailableLink')
      : outcome === 'cancelled'
        ? t('apps.descCancelled')
        : outcome === 'failed'
          ? onRetry
            ? t('apps.descFailedRetry')
            : t('apps.descFailedLink')
          : signIn?.reopened && !onRetry
            ? t('apps.descReopened')
            : signIn?.broker
              ? t('apps.descBroker')
              : opening || !signIn?.url
                ? t('apps.descPreparing')
                : t('apps.descReview'));
  return (
    <Dialog
      open={Boolean(
        signIn && !connected && (!fallbackOnly || (signIn.url && !signIn.opened && !opening)),
      )}
      onOpenChange={(open) => !open && onClose()}
      onOpenChangeComplete={(open) => !open && onClosed?.()}
      disablePointerDismissal
    >
      <DialogContent className="app-connect-dialog" initialFocus={title} finalFocus={finalFocus}>
        {signIn && (
          <>
            <div className="app-connect-heading" role={recovery ? 'alert' : undefined}>
              <div className="app-connect-flow" aria-hidden="true">
                <span className="app-connect-logo">
                  <NodGlyph size={40} mode={!outcome && opening ? 'bounce' : 'still'} />
                </span>
                <span className="app-connect-route" data-pending={!outcome || undefined}>
                  <span />
                  <span />
                  <span />
                </span>
                <span className="app-connect-logo">
                  <ServiceLogo slug={signIn.service} logoUrl={signIn.logoUrl} size={36} />
                </span>
              </div>
              <DialogTitle ref={title} tabIndex={-1}>
                {heading}
              </DialogTitle>
              {(signIn.accountLabel || recovery) && (
                <p className="app-connect-account" data-analytics-private>
                  {recovery ? `${signIn.name}${signIn.accountLabel ? ' · ' : ''}` : ''}
                  {signIn.accountLabel}
                </p>
              )}
              <DialogDescription>{description}</DialogDescription>
            </div>
            {!outcome && (
              <p className="app-connect-waiting" role="status">
                {opening || !signIn.url
                  ? t('apps.waitingPreparing')
                  : signIn.opened || signIn.pairingConfirmed
                    ? t('apps.waitingSignIn')
                    : t('apps.readyToOpen')}
              </p>
            )}
            <div className="app-connect-actions">
              <Button variant="ghost" onClick={onClose}>
                {recovery ? t('apps.notNow') : t('common:close')}
              </Button>
              {recovery && onRetry ? (
                <Button onClick={onRetry}>{t('dialog.tryAgain')}</Button>
              ) : canOpen ? (
                <Button
                  render={
                    <a href={signIn.url} target="_blank" rel="noreferrer" onClick={onOpened} />
                  }
                >
                  {t('apps.openSignInWindow')} <ExternalLink size={16} aria-hidden="true" />
                </Button>
              ) : !outcome && onRetry && !opening ? (
                <Button variant="outline" onClick={onRetry}>
                  {t('apps.startAgain')}
                </Button>
              ) : null}
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
