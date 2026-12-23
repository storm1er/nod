import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { IcuTrans, useTranslation } from 'react-i18next';
import { ActionMenu, ActionMenuItem } from '../ui/action-menu';
import { ChevronRight, CreditCard, Globe, Import, Plus, Vault as VaultIcon } from '../ui/icons';
import type { VaultListEntry } from '../../shared/contracts';
import { usePageData } from '../hooks/use-page-data';
import { VaultDetails } from '../components/vault-details';
import { VaultSiteAccess } from '../components/vault-site';
import { VaultEntryIcon, VaultSurface } from '../components/vault-surface';
import { formatCardExpiry, VaultItemForm } from '../components/vault-item-form';
import { VaultCardPayments } from '../components/vault-card';
import { VaultImportDialog } from '../components/vault-import-dialog';
import { originLabel } from '../lib/vault-name';
import { clsx as cn } from 'clsx';
import { Loading, Notice, SearchField, Toggle, ToggleGroup } from '../ui/ui';
import './usage.css';
import '../components/vault-details.css';

function subtitle(item: VaultListEntry, t: (key: string) => string) {
  if (item.kind === 'card')
    return `${item.brand} •••• ${item.last4} · ${formatCardExpiry(item.expiryMonth, item.expiryYear)}`;
  if (item.unreadable) return t('vault:cantOpen');
  return item.username || originLabel(item.origin);
}

function requested() {
  const search =
    window.location.pathname === '/vault' && !window.location.hash ? window.location.search : '';
  return {
    add: search === '?add=login' ? 'login' : search === '?add=card' ? 'card' : null,
    item: /^\?item=([\w-]+)$/.exec(search)?.[1],
  } as const;
}

export function Vault({ hidden = false }: { hidden?: boolean }) {
  const { t } = useTranslation('vault');
  const {
    data: entries,
    error: loadError,
    loading,
    refresh,
    update,
  } = usePageData<VaultListEntry[]>('/api/vault');
  const [request] = useState(requested);
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState<VaultListEntry['kind'] | null>(null);
  const [menu, setMenu] = useState(false);
  const [importing, setImporting] = useState(false);
  const [adding, setAdding] = useState<'login' | 'card' | null>(request.add);
  const [selectedId, setSelectedId] = useState<string | null | undefined>(request.item);
  const [fromUsage, setFromUsage] = useState(request.item);
  const [savingNew, setSavingNew] = useState(false);
  const [chosen, setChosen] = useState(Boolean(request.add || request.item));
  const returnTo = useRef<string | null>(null);
  const newTrigger = useRef<HTMLButtonElement>(null);
  const openingDialog = useRef(false);
  const returnFromImportMenu = useRef(false);
  const items = entries ?? [];
  const empty = Boolean(entries) && !items.length;
  const deferredQuery = useDeferredValue(query);
  const indexed = useMemo(
    () =>
      [...items]
        .sort((a, b) => a.label.localeCompare(b.label))
        .map((item) => ({
          item,
          haystack: [
            item.label,
            subtitle(item, t),
            item.kind === 'card' ? '' : originLabel(item.origin),
          ]
            .join(' ')
            .toLowerCase(),
        })),
    [items],
  );
  const search = deferredQuery.trim().toLowerCase();
  const visible = useMemo(
    () =>
      indexed
        .filter(
          (entry) =>
            (!kind || entry.item.kind === kind) && (!search || entry.haystack.includes(search)),
        )
        .map((entry) => entry.item),
    [indexed, search, kind],
  );
  const selected = items.find((item) => item.id === selectedId);
  const pageMode = Boolean(adding || selected);
  const backToUsage = Boolean(fromUsage) && selected?.id === fromUsage;

  useEffect(() => {
    if (importing || !returnFromImportMenu.current) return;
    returnFromImportMenu.current = false;
    newTrigger.current?.focus({ preventScroll: true });
  }, [importing]);

  useEffect(() => {
    if (hidden || !window.location.search) return;
    const { add, item } = requested();
    window.history.replaceState(null, '', '/vault');
    if (add) {
      setAdding(add);
      setChosen(true);
    } else if (item) {
      setAdding(null);
      setSelectedId(item);
      setFromUsage(item);
      setChosen(true);
    }
  }, [hidden]);

  useEffect(() => {
    if (pageMode || !returnTo.current) return;
    const id = returnTo.current;
    returnTo.current = null;
    (id === 'new'
      ? newTrigger.current
      : [...document.querySelectorAll<HTMLElement>('[data-vault-item]')].find(
          (item) => item.dataset.vaultItem === id,
        )
    )?.focus();
  }, [pageMode, adding, selectedId]);

  function save(entry: VaultListEntry) {
    update((current) => [entry, ...(current ?? []).filter((value) => value.id !== entry.id)]);
    void refresh();
  }

  function open(item: VaultListEntry) {
    setAdding(null);
    setChosen(true);
    setSelectedId(item.id);
  }

  function closeDetail() {
    if (backToUsage) {
      setChosen(false);
      setSelectedId(null);
      setFromUsage(undefined);
      window.history.back();
      return;
    }
    returnTo.current = selectedId ?? null;
    setChosen(false);
    setSelectedId(null);
  }

  function start(kind: 'login' | 'card') {
    setMenu(false);
    setChosen(true);
    setAdding(kind);
  }

  function closeAdd() {
    if (savingNew) return;
    returnTo.current = 'new';
    setChosen(false);
    setAdding(null);
  }

  function removed(id: string) {
    const entry = entries?.find((value) => value.id === id);
    const remaining =
      entry?.kind === 'login'
        ? entries?.filter(
            (value) => value.id !== id && value.kind === 'login' && value.origin === entry.origin,
          )
        : undefined;
    const next =
      remaining?.find((value) => value.kind === 'login' && !value.unreadable) ?? remaining?.[0];
    update((current) => current?.filter((value) => value.id !== id) ?? current);
    returnTo.current = next?.id ?? 'new';
    setSelectedId(next?.id ?? null);
    void refresh();
  }

  function row(item: VaultListEntry) {
    return (
      <button
        key={item.id}
        type="button"
        className="button button-ghost vault-item"
        data-vault-item={item.id}
        onClick={() => open(item)}
      >
        <span className="vault-item-icon" aria-hidden="true">
          <VaultEntryIcon entry={item} size={24} />
        </span>
        <span className="vault-item-text">
          <strong>{item.label}</strong>
          <span>{subtitle(item, t)}</span>
        </span>
        <ChevronRight className="vault-item-chevron" size={16} aria-hidden="true" />
      </button>
    );
  }

  const detail = adding ? (
    <VaultSurface
      key={`new-${adding}`}
      label={adding === 'card' ? t('newCard') : t('newLogin')}
      autoFocus={false}
      onClose={closeAdd}
    >
      <VaultItemForm
        kind={adding}
        onCancel={closeAdd}
        onSavingChange={setSavingNew}
        onSaved={(entry) => {
          setSavingNew(false);
          save(entry);
          setAdding(null);
          setSelectedId(entry.id);
        }}
      />
    </VaultSurface>
  ) : selected ? (
    <VaultDetails
      key={selected.id}
      entry={selected}
      visible={!hidden}
      autoFocus={chosen && selectedId === selected.id}
      backLabel={backToUsage ? t('nav:usage') : t('vault')}
      onClose={closeDetail}
      onSaved={(entry) => {
        save(entry);
        setSelectedId(entry.id);
      }}
      onDeleted={removed}
    >
      {() => (
        <>
          {selected.kind === 'login' && <VaultSiteAccess origin={selected.origin} />}
          {selected.kind === 'card' && <VaultCardPayments cardId={selected.id} />}
        </>
      )}
    </VaultDetails>
  ) : null;

  return (
    <div
      className={cn('content-page secondary-page vault-page', pageMode && 'is-detail')}
      hidden={hidden}
    >
      {!pageMode && (
        <header className="page-heading secondary-heading">
          <div className="secondary-heading-actions">
            <ActionMenu
              label={t('addToVault')}
              open={menu}
              onOpenChange={(next) => {
                if (next) openingDialog.current = false;
                setMenu(next);
              }}
              contentClassName="vault-new-menu"
              finalFocus={() => !openingDialog.current}
              trigger={
                <button ref={newTrigger} type="button" className="button button-primary button-sm">
                  <Plus size={16} aria-hidden="true" />
                  {t('add')}
                </button>
              }
            >
              <ActionMenuItem onClick={() => start('login')}>
                <Globe size={16} aria-hidden="true" />
                {t('loginName')}
              </ActionMenuItem>
              <ActionMenuItem onClick={() => start('card')}>
                <CreditCard size={16} aria-hidden="true" />
                {t('paymentCard')}
              </ActionMenuItem>
              <ActionMenuItem
                onClick={() => {
                  openingDialog.current = true;
                  returnFromImportMenu.current = true;
                  setMenu(false);
                  setImporting(true);
                }}
              >
                <Import size={16} aria-hidden="true" />
                {t('importPasswords')}
              </ActionMenuItem>
            </ActionMenu>
          </div>
        </header>
      )}
      {loadError && <Notice>{loadError}</Notice>}
      <div className="vault-layout">
        {!pageMode && empty && (
          <div className="vault-empty">
            <VaultIcon size={32} aria-hidden="true" />
            <p>
              <IcuTrans
                i18nKey="empty"
                t={t}
                defaultTranslation="Nod has <0>no logins</0> and <1>no cards</1> yet. Add one so Nod can sign in or pay when a task needs it."
                content={[{ type: 'b' }, { type: 'b' }]}
              />
            </p>
          </div>
        )}
        {!pageMode && !empty && (
          <div className="vault-browser">
            <SearchField
              className="vault-search"
              type="search"
              value={query}
              placeholder={t('search')}
              aria-label={t('searchAria')}
              onChange={(event) => setQuery(event.target.value)}
            />
            <ToggleGroup
              className="filter-chips vault-kinds"
              aria-label={t('settings:artifacts.showOneType')}
              value={[kind ?? 'all']}
              onValueChange={([value]) => {
                if (value) setKind(value === 'all' ? null : (value as VaultListEntry['kind']));
              }}
            >
              <Toggle value="all" className="filter-chip">
                {t('settings:apps.all')}
              </Toggle>
              <span className="filter-chips-divider" aria-hidden="true" />
              <Toggle value="login" className="filter-chip">
                {t('loginName')}
              </Toggle>
              <Toggle value="card" className="filter-chip">
                {t('payments')}
              </Toggle>
            </ToggleGroup>
            {!entries ? (
              loading && <Loading label={t('openList')} />
            ) : visible.length ? (
              <div className="vault-items">{visible.map(row)}</div>
            ) : (
              items.length > 0 && (
                <p className="vault-no-results">
                  {search
                    ? t('noMatches', { query: query.trim() })
                    : kind === 'card'
                      ? 'No payment cards yet.'
                      : 'No logins yet.'}
                </p>
              )
            )}
          </div>
        )}
        {detail && <div className="vault-detail-column">{detail}</div>}
      </div>
      <VaultImportDialog
        open={importing}
        onOpenChange={setImporting}
        onImported={() => void refresh()}
      />
    </div>
  );
}
