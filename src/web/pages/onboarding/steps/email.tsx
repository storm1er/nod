import { useTranslation } from 'react-i18next';
import { onboardingEmailProviders } from '../../../../shared/onboarding';
import type { StepProps } from '..';
import { emailCopy } from './connection-preview';
import { PersonalConnection } from './personal-connection';

export function Email(props: StepProps) {
  const { t } = useTranslation('common');
  const copy = emailCopy(t);
  return (
    <PersonalConnection
      {...props}
      kind="email"
      providerSlugs={onboardingEmailProviders}
      introduction={copy.introduction}
      action={copy.action}
      note={copy.note}
    />
  );
}
