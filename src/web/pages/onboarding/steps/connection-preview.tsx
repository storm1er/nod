import type { RevealStep } from '../motion';

export const connectionSequence: RevealStep[] = [{ typing: 500 }, { wait: 200 }, { wait: 200 }];

export const emailCopy = (t: (key: string) => string) => ({
  introduction: t('onboarding.email.introduction'),
  action: t('onboarding.email.action'),
  note: t('onboarding.email.note'),
});

export function ComposioMark({ src = '/logos/composio.svg' }: { src?: string }) {
  return (
    <span
      className="ob-composio"
      aria-hidden="true"
      style={{ maskImage: `url(${src})`, WebkitMaskImage: `url(${src})` }}
    />
  );
}
