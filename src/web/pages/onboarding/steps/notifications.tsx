import { useTranslation } from 'react-i18next';
import { useNotificationChoice } from '../../../components/browser-notifications';
import { useDesktopSettings } from '../../../components/desktop-settings';
import { Ellipsis, X } from '../../../ui/icons';
import { Rise } from '../../../ui/motion';
import { Button } from '../../../ui/ui';
import { desktopSettingsAvailable } from '../../../lib/desktop';
import type { StepProps } from '..';
import { Bubble, Footer, Messages, useReveal, type RevealStep } from '../motion';
import './notifications.css';

type Choice = {
  on: boolean;
  retry?: boolean;
  tab?: boolean;
  busy: boolean;
  error: string;
  enable(): Promise<unknown>;
  dismiss(): void;
};

const sequence: RevealStep[] = [{ typing: 450 }, { wait: 200 }];

function SampleBanner() {
  const { t } = useTranslation('common');
  if (/Win/.test(navigator.platform))
    return (
      <div className="ob-notify-banner" data-platform="windows" aria-hidden="true">
        <span className="ob-notify-app">
          <img src="/nod-logo.png" alt="" />
          <span>Nod</span>
          <Ellipsis size={14} />
          <X size={14} />
        </span>
        <span className="ob-notify-content">
          <img src="/nod-logo.png" alt="" />
          <span className="ob-notify-text">
            <strong>Nod</strong>
            <span>{t('onboarding.notifications.sample')}</span>
          </span>
        </span>
      </div>
    );
  return (
    <div className="ob-notify-banner" aria-hidden="true">
      <img src="/nod-logo.png" alt="" />
      <div className="ob-notify-text">
        <span className="ob-notify-head">
          <strong>Nod</strong>
          <span>now</span>
        </span>
        <span>{t('onboarding.notifications.sample')}</span>
      </div>
    </div>
  );
}

export function Notifications(props: StepProps) {
  return desktopSettingsAvailable() ? (
    <DesktopNotifications {...props} />
  ) : (
    <BrowserNotifications {...props} />
  );
}

function DesktopNotifications(props: StepProps) {
  const native = useDesktopSettings();
  return (
    <NotificationsStep
      {...props}
      choice={{
        on: Boolean(native.settings?.notifications),
        retry: !native.settings,
        busy: native.busy || native.loading,
        error: native.error,
        enable: () =>
          native.settings ? native.save({ notifications: true }).catch(() => {}) : native.refresh(),
        dismiss() {},
      }}
    />
  );
}

function BrowserNotifications(props: StepProps) {
  const browser = useNotificationChoice(props.ownerId);
  return (
    <NotificationsStep
      {...props}
      choice={{
        on: browser.enabled,
        tab: true,
        busy: browser.busy,
        error: browser.error,
        enable: () => browser.change(true),
        dismiss: browser.dismiss,
      }}
    />
  );
}

function NotificationsStep({
  arrived,
  onNext,
  onBack,
  onSkip,
  choice,
}: StepProps & { choice: Choice }) {
  const { t } = useTranslation('common');
  const { revealed, typing, done, skip } = useReveal(sequence, {
    enabled: arrived === 'forward',
  });
  return (
    <section className="ob-step ob-notifications" onClick={done ? undefined : skip}>
      <Messages
        revealed={revealed}
        typing={typing}
        items={[<Bubble>{t('onboarding.notifications.bubble')}</Bubble>]}
      />
      <Rise show={done} className="ob-notify">
        <SampleBanner />
      </Rise>
      <Rise show={done} className="ob-choices">
        {choice.on ? (
          <Button autoFocus onClick={onNext}>
            {t('onboarding.continue')}
          </Button>
        ) : (
          <>
            <Button
              variant="secondary"
              disabled={choice.busy}
              onClick={() => {
                choice.dismiss();
                onSkip?.();
                onNext();
              }}
            >
              {t('phoneOffer.notNow')}
            </Button>
            <Button
              disabled={choice.busy}
              aria-busy={choice.busy}
              onClick={() => void choice.enable()}
            >
              {choice.retry ? t('tryAgain') : t('onboarding.notifications.turnOn')}
            </Button>
          </>
        )}
        {choice.error ? (
          <p className="ob-choices-error" role="alert" data-analytics-private>
            {choice.error}
          </p>
        ) : (
          <p className="ob-notify-note">
            {choice.on
              ? t('onboarding.notifications.onNote')
              : t('onboarding.notifications.noSound')}
            {choice.tab && t('onboarding.notifications.keepTab')}
            {t('onboarding.notifications.settingsNote')}
          </p>
        )}
      </Rise>
      <Footer onBack={onBack} busy={choice.busy} />
    </section>
  );
}
