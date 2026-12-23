import { createContext, lazy, Suspense, useContext, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, X } from '../ui/common-icons';
import type { VaultListEntry } from '../../shared/contracts';
import { pageDataCache } from '../lib/page-data-cache';
import { Button } from '../ui/ui';
import './private-entry.css';

const VaultItemForm = lazy(() =>
  import('./vault-item-form').then((m) => ({ default: m.VaultItemForm })),
);
const Payment = lazy(() => import('../pages/payment').then((m) => ({ default: m.Payment })));

type Entry = { kind: 'payment' | 'card'; id: string; path: string; serial: number };
type PrivateEntry = { open(href: string, trigger?: HTMLElement): boolean; close(): void };
const PrivateEntryContext = createContext<PrivateEntry | null>(null);

export function usePrivateEntry() {
  return useContext(PrivateEntryContext);
}

function privateRequest(href: string) {
  let url: URL;
  try {
    url = new URL(href, window.location.origin);
  } catch {
    return null;
  }
  if (url.origin !== window.location.origin || url.username || url.password || url.hash)
    return null;
  if (url.pathname === '/vault' && url.search === '?add=card')
    return { kind: 'card' as const, id: 'new', path: '/vault?add=card' };
  if (url.search) return null;
  const payment =
    /^\/payments\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\/?$/i.exec(
      url.pathname,
    );
  return payment
    ? { kind: 'payment' as const, id: payment[1], path: `/payments/${payment[1]}` }
    : null;
}

function NewPaymentCard({ onClose }: { onClose(): void }) {
  const { t } = useTranslation('common');
  const [saved, setSaved] = useState(false);
  return (
    <div className="private-entry-card">
      {saved ? (
        <div className="credential-complete" role="status">
          <div className="success-mark">
            <Check size={24} />
          </div>
          <h2>{t('vaultEntry.cardSaved')}</h2>
          <p>{t('vaultEntry.cardSavedBody')}</p>
          <Button onClick={onClose}>{t('vaultEntry.backToChat')}</Button>
        </div>
      ) : (
        <VaultItemForm
          kind="card"
          onCancel={onClose}
          onSaved={(entry) => {
            pageDataCache.update<VaultListEntry[]>('/api/vault', (current) => [
              entry,
              ...(current ?? []).filter((value) => value.id !== entry.id),
            ]);
            setSaved(true);
          }}
        />
      )}
    </div>
  );
}

export function PrivateEntryWorkspace({
  active = true,
  children,
}: {
  active?: boolean;
  children: React.ReactNode;
}) {
  const { t } = useTranslation('common');
  const [entry, setEntry] = useState<Entry | null>(null);
  const [narrow, setNarrow] = useState(false);
  const workspace = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLElement>(null);
  const trigger = useRef<HTMLElement | undefined>(undefined);
  const serial = useRef(0);
  const close = () => {
    setEntry(null);
    window.requestAnimationFrame(() => {
      if (trigger.current?.isConnected) trigger.current.focus();
      else workspace.current?.querySelector<HTMLElement>('[role="textbox"]')?.focus();
    });
  };
  useEffect(() => {
    if (!active) setEntry(null);
  }, [active]);
  useEffect(() => {
    const element = workspace.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([value]) => setNarrow(value.contentRect.width < 800));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (entry && panel.current && !panel.current.contains(document.activeElement))
      panel.current.focus();
  }, [entry?.serial]);
  const shown = active && entry;
  useEffect(() => {
    const element = panel.current;
    if (!shown || !element) return;
    const update = () =>
      document.documentElement.style.setProperty(
        '--private-entry-space',
        `${element.getBoundingClientRect().width}px`,
      );
    update();
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(update);
    observer?.observe(element);
    return () => {
      observer?.disconnect();
      document.documentElement.style.removeProperty('--private-entry-space');
    };
  }, [entry?.serial, active]);
  return (
    <PrivateEntryContext.Provider
      value={{
        open(href, element) {
          const requested = privateRequest(href);
          if (!active || !requested) return false;
          trigger.current = element;
          setEntry({ ...requested, serial: ++serial.current });
          return true;
        },
        close,
      }}
    >
      <div
        ref={workspace}
        className={`private-entry-workspace${shown ? ' has-private-entry' : ''}${narrow ? ' is-narrow' : ''}`}
      >
        <div className="private-entry-chat" inert={Boolean(shown && narrow)}>
          {children}
        </div>
        {shown && (
          <aside
            key={entry.serial}
            ref={panel}
            className="private-entry-panel"
            role={narrow ? 'dialog' : undefined}
            aria-modal={narrow || undefined}
            aria-label={t(entry.kind === 'card' ? 'payment.newCard' : 'payment.privatePayment')}
            tabIndex={-1}
            data-analytics-private
            onKeyDown={(event) => {
              if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229)
                return;
              if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                close();
              }
              if (event.key !== 'Tab' || !narrow) return;
              const controls = Array.from(
                event.currentTarget.querySelectorAll<HTMLElement>(
                  'button:not([disabled]), input:not([disabled]), a[href], [tabindex="0"]',
                ),
              ).filter((element) => !element.hidden && element.getClientRects().length);
              const first = controls[0];
              const last = controls.at(-1);
              if (
                event.shiftKey &&
                (document.activeElement === first || document.activeElement === panel.current)
              ) {
                event.preventDefault();
                last?.focus();
              } else if (!event.shiftKey && document.activeElement === last) {
                event.preventDefault();
                first?.focus();
              }
            }}
          >
            <div className="private-entry-toolbar">
              <Button
                variant="ghost"
                size="icon"
                aria-label={t('vaultEntry.closeAria')}
                onClick={close}
              >
                <X size={18} aria-hidden="true" />
              </Button>
            </div>
            <Suspense fallback={null}>
              {entry.kind === 'card' ? (
                <NewPaymentCard onClose={close} />
              ) : (
                <Payment id={entry.id} embedded onClose={close} />
              )}
            </Suspense>
          </aside>
        )}
      </div>
    </PrivateEntryContext.Provider>
  );
}
