import type { ReactNode, Ref } from 'react';
import { useTranslation } from 'react-i18next';
import { Bug } from '../../ui/icons';
import { onboardingSteps, type OnboardingStep } from '../../../shared/onboarding';
import { Button } from '../../ui/ui';

export function OnboardingFrame({
  step,
  steps = onboardingSteps,
  onFeedback,
  mainRef,
  footer,
  children,
}: {
  step: OnboardingStep;
  steps?: readonly OnboardingStep[];
  onFeedback?(): void;
  mainRef?: Ref<HTMLElement>;
  footer?: ReactNode;
  children: ReactNode;
}) {
  const { t } = useTranslation('common');
  const welcome = step === 'welcome';
  const progressSteps = steps.filter((item) => item !== 'welcome');
  const index = progressSteps.findIndex((item) => item === step);
  return (
    <div className="ob" data-step={step}>
      {!welcome && (
        <header className="ob-header">
          <div className="ob-brand">
            <img src="/favicon.png" alt="" width={32} height={32} />
            <span>Nod</span>
          </div>
          <div
            className="ob-dots"
            role="img"
            aria-label={t('onboardingFrame.stepOf', {
              current: index + 1,
              total: progressSteps.length,
            })}
          >
            {progressSteps.map((dot, at) => (
              <span
                key={dot}
                data-state={at < index ? 'done' : at === index ? 'current' : 'next'}
              />
            ))}
          </div>
          <div className="ob-header-end">
            {onFeedback && (
              <Button
                id="feedback-launcher"
                variant="ghost"
                size="sm"
                className="ob-feedback"
                onClick={onFeedback}
                aria-label={t('feedback.reportBug')}
              >
                <Bug size={16} aria-hidden="true" />
                <span className="ob-header-label">{t('feedback.reportBug')}</span>
              </Button>
            )}
          </div>
        </header>
      )}
      <main
        className="ob-main"
        ref={mainRef}
        tabIndex={-1}
        aria-label={t(`onboardingFrame.steps.${step}`)}
      >
        {children}
      </main>
      {footer && <footer className="ob-frame-footer">{footer}</footer>}
    </div>
  );
}
