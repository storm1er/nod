import { sidebarItems } from '../lib/navigation';
import { useTranslation } from 'react-i18next';

const subtitleKeys: Record<string, string> = {
  '/tasks': 'tasksSubtitle',
};

export function PageHeader({ path }: { path: string }) {
  const { t } = useTranslation('nav');
  const item = sidebarItems.find((entry) => entry.path === path && entry.path !== '/');
  if (!item) return null;
  return (
    <header className="chat-header page-header">
      <div className="chat-header-copy">
        <h1>{t(item.labelKey)}</h1>
        {subtitleKeys[path] && <p>{t(subtitleKeys[path])}</p>}
      </div>
    </header>
  );
}
