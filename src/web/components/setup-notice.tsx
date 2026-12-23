import type { Configuration } from '../../shared/contracts';
import { useTranslation } from 'react-i18next';
import { Notice } from '../ui/ui';

export function SetupNotice({ configuration }: { configuration: Configuration }) {
  const { t } = useTranslation('settings');
  if (configuration.integrationsReady) return null;
  return <Notice kind="info">{t('apps.connectionsUnavailable')}</Notice>;
}
