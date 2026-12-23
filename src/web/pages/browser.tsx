import './browser.css';
import { useTranslation } from 'react-i18next';
import { Monitor } from '../ui/icons';
import { BrowserScreen } from '../components/browser-screen';
import { Loading, Notice } from '../ui/ui';
import { useBrowserState } from '../hooks/use-browser-state';
import './browser.css';

export function BrowserWindow() {
  const { t } = useTranslation('common');
  const { data, error, browserStopped } = useBrowserState();
  return (
    <main className="browser-window">
      <header className="browser-window-heading">
        <div>
          <Monitor size={24} />
          <h1>{t('browserScreen.heading')}</h1>
        </div>
      </header>
      {error && <Notice>{error}</Notice>}
      {!data && !error && <Loading label={t('browserScreen.openingView')} />}
      <BrowserScreen data={data} onStopped={browserStopped} />
    </main>
  );
}
