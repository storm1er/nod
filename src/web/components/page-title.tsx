import type { ReactNode } from 'react';
import { sidebarItems } from '../lib/navigation';
import { useTranslation } from 'react-i18next';
import './page-title.css';

const subtitleKeys: Record<string, string> = {
  '/tasks': 'tasksSubtitle',
};

export const pagesWithOwnHeader = new Set(['/artifacts', '/apps', '/channels']);

export function PageHeader({
  path,
  large = false,
  children,
}: {
  path: string;
  large?: boolean;
  children?: ReactNode;
}) {
  const { t } = useTranslation('nav');
  const item = sidebarItems.find((entry) => entry.path === path && entry.path !== '/');
  if (!item) return null;
  return (
    <header className={large ? 'chat-header page-header is-large' : 'chat-header page-header'}>
      <div className="chat-header-copy">
        <h1>{t(item.labelKey)}</h1>
        {subtitleKeys[path] && <p>{t(subtitleKeys[path])}</p>}
      </div>
      {children}
    </header>
  );
}
