import { useEffect, type CSSProperties } from 'react';
import { IcuTrans, useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { dataSharingDetailsUrl } from '../../../components/data-sharing';
import { LockKeyhole, MousePointerClick, ShieldCheck, Sparkles } from '../../../ui/icons';
import { Button } from '../../../ui/ui';
import { appPages } from '../../../../shared/app-links';
import { desktopRuntimeAvailable } from '../../../lib/desktop';
import { legalLinks } from '../../../../shared/onboarding';
import type { StepProps } from '..';
import './welcome.css';

function differentiators(local: boolean, t: TFunction<'common'>) {
  return [
    {
      icon: MousePointerClick,
      title: t('onboarding.welcome.point1Title'),
      text: t('onboarding.welcome.point1Text'),
    },
    {
      icon: Sparkles,
      title: t('onboarding.welcome.point2Title'),
      text: t('onboarding.welcome.point2Text', { page: appPages['/settings/notifications'] }),
    },
    {
      icon: LockKeyhole,
      title: t(
        local ? 'onboarding.welcome.point3TitleComputer' : 'onboarding.welcome.point3TitleServer',
      ),
      text: t('onboarding.welcome.point3Text'),
    },
    {
      icon: ShieldCheck,
      title: t('onboarding.welcome.point4Title'),
      text: t('onboarding.welcome.point4Text'),
    },
  ];
}

export function Welcome({
  onNext,
  actionLabel,
  local = desktopRuntimeAvailable() ||
    ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname),
  note = true,
}: Omit<StepProps, 'ownerId'> & { actionLabel?: string; local?: boolean; note?: boolean }) {
  const { t } = useTranslation('common');
  actionLabel ??= t('onboarding.welcome.getStarted');
  useEffect(() => {
    const press = (event: KeyboardEvent) => {
      const surface =
        event.target === document.body || event.target === document.querySelector('.ob-main');
      if (event.key !== 'Enter' || !surface || event.repeat) return;
      onNext();
    };
    window.addEventListener('keydown', press);
    return () => window.removeEventListener('keydown', press);
  }, [onNext]);

  return (
    <section className="ob-step ob-welcome">
      <div className="ob-welcome-content">
        <h1 className="ob-welcome-wordmark" aria-label="Nod">
          <img src="/nod-logo.png" alt="" width={48} height={48} className="ob-welcome-mark" />
          <span aria-hidden="true">Nod</span>
        </h1>
        <p className="ob-welcome-copy">{t('onboarding.welcome.copy')}</p>
        <ul className="ob-welcome-points">
          {differentiators(local, t).map(({ icon: Icon, title, text }, index) => (
            <li
              key={title}
              className="ob-welcome-point"
              style={{ '--point-delay': `${200 + index * 90}ms` } as CSSProperties}
            >
              <span className="ob-welcome-point-icon" aria-hidden="true">
                <Icon size={18} />
              </span>
              <span>
                <strong>{title}</strong>
                <span>{text}</span>
              </span>
            </li>
          ))}
        </ul>
        <Button onClick={onNext}>{actionLabel}</Button>
      </div>
      {note && <WelcomeNote actionLabel={actionLabel} />}
    </section>
  );
}

export function WelcomeNote({ actionLabel = 'Get started' }: { actionLabel?: string }) {
  const { t } = useTranslation('common');
  return (
    <p className="ob-welcome-note">
      <IcuTrans
        i18nKey="onboarding.welcome.termsLine"
        t={t}
        values={{ action: actionLabel }}
        defaultTranslation="By clicking {action}, you agree to the <0>Nod Terms of Use</0>. Our <1>Privacy Policy</1> explains <2>how Nod uses your data</2>."
        content={[
          {
            type: 'a',
            props: {
              className: 'ob-link',
              href: legalLinks.terms,
              target: '_blank',
              rel: 'noreferrer',
            },
          },
          {
            type: 'a',
            props: {
              className: 'ob-link',
              href: legalLinks.privacy,
              target: '_blank',
              rel: 'noreferrer',
            },
          },
          {
            type: 'a',
            props: {
              className: 'ob-link',
              href: dataSharingDetailsUrl,
              target: '_blank',
              rel: 'noreferrer',
            },
          },
        ]}
      />
    </p>
  );
}
