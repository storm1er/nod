import { useEffect, useRef, type MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { settingsSections } from '../lib/settings-sections';
import type { AccountTab } from './account-menu';
import {
  Bell,
  Brain,
  Gauge,
  KeyRound,
  ListChecks,
  Mic,
  Monitor,
  Settings,
  ShieldCheck,
  Vault,
} from '../ui/common-icons';
import { usePageData } from '../hooks/use-page-data';
import { modelsNeedAttention, type ModelsResponse } from '../../shared/models';
import '../pages/usage.css';

const plain = (event: MouseEvent) =>
  !(event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0);

const sectionIcons = {
  general: Settings,
  notifications: Bell,
  models: KeyRound,
  voice: Mic,
  memory: Brain,
  skills: ListChecks,
  computer: Monitor,
  privacy: ShieldCheck,
  usage: Gauge,
  vault: Vault,
};
const sections = settingsSections.map((item) => ({ ...item, icon: sectionIcons[item.id] }));
const groups = [
  sections.filter((item) => item.id !== 'usage' && item.id !== 'vault'),
  sections.filter((item) => item.id === 'usage' || item.id === 'vault'),
];

export function SettingsNav({
  active,
  onSection,
}: {
  active: string;
  onSection(tab: AccountTab, trigger: HTMLElement): void;
}) {
  const { t } = useTranslation('settings');
  const models = usePageData<ModelsResponse>('/api/models').data;
  const modelsAttention = !!models && modelsNeedAttention(models.connections);
  const nav = useRef<HTMLElement>(null);
  useEffect(() => {
    nav.current
      ?.querySelector('[aria-current]')
      ?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [active]);
  return (
    <nav ref={nav} className="settings-nav" aria-label={t('sectionsAria')}>
      {groups.map((group, index) => (
        <ul key={index} className={index ? 'settings-nav-ruled' : undefined}>
          {group.map((item) => (
            <li key={item.id}>
              <a
                href={item.path}
                className="settings-nav-item"
                aria-current={active === item.id ? 'true' : undefined}
                onClick={(event) => {
                  if (!plain(event)) return;
                  event.preventDefault();
                  onSection(item.id, event.currentTarget);
                }}
              >
                <item.icon size={16} aria-hidden="true" />
                <span>{t(`sections.${item.id}`)}</span>
                {item.id === 'models' && modelsAttention && (
                  <span className="settings-nav-attention">
                    <span className="sr-only">{t('needsAttention')}</span>
                  </span>
                )}
              </a>
            </li>
          ))}
        </ul>
      ))}
    </nav>
  );
}
