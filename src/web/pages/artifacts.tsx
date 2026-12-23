import { useEffect, useRef, useState, type ComponentProps } from 'react';
import { useTranslation } from 'react-i18next';
import {
  artifactSorts,
  artifactTypes,
  type ArtifactSort,
  type ArtifactType,
} from '../../shared/attachment-kind';
import type { Artifact, ArtifactEntry, ArtifactVersion } from '../../shared/contracts';
import type { Bot } from '../lib/bots';
import { ActionMenu, ActionMenuItem } from '../ui/action-menu';
import { useArtifactDrawer } from '../components/artifact-context';
import { ArtifactWorkspace } from '../components/artifact-workspace';
import { AttachTargets } from '../components/file-actions';
import { DataThumbnail, thumbnailKinds } from '../components/attachment-card';
import { FileGlyph } from '../components/attachment-glyph';
import type { ImagePreview } from '../components/attachment-images';
import {
  Ellipsis,
  File,
  FileImage,
  FileSpreadsheet,
  FileText,
  Folder,
  LayoutGrid,
  List,
  ListSort,
  Presentation,
  Search,
  Trash2,
  type IconComponent,
} from '../ui/icons';
import { PageHeader } from '../components/page-title';
import {
  AlertDialog,
  Button,
  DialogContent,
  DialogTitle,
  Loading,
  Notice,
  SearchField,
  Toggle,
  ToggleGroup,
} from '../ui/ui';
import { usePageData } from '../hooks/use-page-data';
import { api, errorMessage } from '../lib/api';
import { attachmentKind } from '../lib/attachment-kind';
import { formatDateTime, useDateFormat } from '../lib/date-format';
import { navigate } from '../lib/navigation';
import { readUiPreference, writeUiPreference } from '../lib/ui-preferences';
import './artifacts.css';
import '../components/artifact-preview.css';

type ThumbnailKind = ComponentProps<typeof DataThumbnail>['kind'];

const typeLabelKeys: Record<ArtifactType, string> = {
  docs: 'typeDocs',
  slides: 'typeSlides',
  data: 'typeData',
  images: 'typeImages',
  files: 'typeFiles',
};
const typeIcons: Record<ArtifactType, IconComponent> = {
  docs: FileText,
  slides: Presentation,
  data: FileSpreadsheet,
  images: FileImage,
  files: File,
};

function EmptyState({ icon: Icon, children }: { icon: IconComponent; children: string }) {
  return (
    <div className="artifacts-empty">
      <Icon size={32} />
      <p>{children}</p>
    </div>
  );
}

const sortLabelKeys: Record<ArtifactSort, string> = {
  newest: 'sortNewest',
  oldest: 'sortOldest',
  title: 'sortTitle',
};

interface ArtifactList {
  artifacts: ArtifactEntry[];
  next?: string;
}

function ArtifactCards({
  artifacts,
  list,
  onVersions,
  onDelete,
}: {
  artifacts: ArtifactEntry[];
  list: boolean;
  onVersions(entry: ArtifactEntry, versions: ArtifactVersion[]): void;
  onDelete(entry: ArtifactEntry): void;
}) {
  const drawer = useArtifactDrawer();
  const { t } = useTranslation('settings');
  const format = useDateFormat();
  const [failed, setFailed] = useState<string | null>(null);
  const opening = useRef(0);
  const open = async (entry: ArtifactEntry) => {
    const request = ++opening.current;
    setFailed(null);
    try {
      const { versions } = await api<{ versions: ArtifactVersion[] }>(
        `/api/artifacts/${entry.id}/versions`,
      );
      if (request !== opening.current) return;
      if (!versions.length) throw new Error('The artifact has no versions.');
      onVersions(entry, versions);
      drawer.open(versions[0].artifact.id);
    } catch {
      if (request === opening.current) setFailed(entry.id);
    }
  };
  return (
    <ul className={list ? 'artifacts-grid is-list' : 'artifacts-grid'}>
      {artifacts.map((entry) => {
        const kind = attachmentKind(entry.artifact.mimeType, entry.artifact.name);
        return (
          <li key={entry.id}>
            <div className="artifacts-card">
              <button
                type="button"
                className="artifacts-card-open"
                onClick={() => void open(entry)}
              >
                {list ? (
                  <span className="artifacts-card-glyph" data-type={entry.type} aria-hidden="true">
                    <FileGlyph
                      name={entry.artifact.name}
                      mimeType={entry.artifact.mimeType}
                      size={20}
                    />
                  </span>
                ) : kind === 'image' ? (
                  <span className="artifacts-card-image" aria-hidden="true">
                    <img src={entry.artifact.url} alt="" loading="lazy" decoding="async" />
                  </span>
                ) : kind && thumbnailKinds.has(kind) ? (
                  <DataThumbnail item={entry.artifact} kind={kind as ThumbnailKind} wide />
                ) : (
                  <span className="artifacts-card-blank" aria-hidden="true">
                    <FileGlyph
                      name={entry.artifact.name}
                      mimeType={entry.artifact.mimeType}
                      size={32}
                    />
                  </span>
                )}
                <span className="artifacts-card-details">
                  <span className="artifacts-card-title">{entry.title}</span>
                  <span className="artifacts-card-meta">
                    {t(`artifacts.${typeLabelKeys[entry.type]}`)} ·{' '}
                    {t('artifacts.version', { version: entry.version })} ·{' '}
                    <time dateTime={entry.createdAt}>
                      {formatDateTime(entry.createdAt, format)}
                    </time>
                  </span>
                </span>
              </button>
              <ActionMenu
                label={`Options for ${entry.title}`}
                className="artifacts-card-menu"
                trigger={
                  <Button variant="ghost" size="icon" title="Options">
                    <Ellipsis size={18} aria-hidden="true" />
                  </Button>
                }
              >
                {(close) => (
                  <ActionMenuItem
                    destructive
                    onClick={() => {
                      close();
                      onDelete(entry);
                    }}
                  >
                    <Trash2 size={16} aria-hidden="true" />
                    {t('artifacts.delete')}
                  </ActionMenuItem>
                )}
              </ActionMenu>
            </div>
            {failed === entry.id && <Notice>{t('artifacts.openFailed')}</Notice>}
          </li>
        );
      })}
    </ul>
  );
}

export function Artifacts({
  bots = [],
  onAttach,
}: {
  bots?: Bot[];
  onAttach?(artifact: Artifact, botId?: string): void;
}) {
  const { t } = useTranslation('settings');
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setSearch(query.trim()), 200);
    return () => clearTimeout(timer);
  }, [query]);
  const [type, setType] = useState<ArtifactType | null>(null);
  const [sort, setSort] = useState<ArtifactSort>(
    () => artifactSorts.find((item) => item === readUiPreference('nod.artifacts-sort')) ?? 'newest',
  );
  const [list, setList] = useState(() => readUiPreference('nod.artifacts-view') === 'list');
  const filter = [
    search && `q=${encodeURIComponent(search)}`,
    type && `type=${type}`,
    sort !== 'newest' && `sort=${sort}`,
  ]
    .filter(Boolean)
    .join('&');
  const { data, error, refresh } = usePageData<ArtifactList>(
    `/api/artifacts${filter && `?${filter}`}`,
  );
  const [more, setMore] = useState<{
    filter: string;
    from?: string;
    artifacts: ArtifactEntry[];
    next?: string;
  } | null>(null);
  const current = useRef(filter);
  const removed = useRef(new Set<string>());
  current.current = filter;
  const loaded = more?.filter === filter && more.from === data?.next ? more : null;
  const older = loaded?.artifacts ?? [];
  const next = loaded ? loaded.next : data?.next;
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const olderFailed = failed === filter;
  const [opened, setOpened] = useState<{
    entry: ArtifactEntry;
    versions: ArtifactVersion[];
  } | null>(null);
  const [deleting, setDeleting] = useState<ArtifactEntry | null>(null);
  const [busy, setBusy] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const remove = async () => {
    if (!deleting) return;
    setBusy(true);
    setDeleteError('');
    try {
      await api(`/api/artifacts/${deleting.id}`, { method: 'DELETE' });
      removed.current.add(deleting.id);
      if (opened?.entry.id === deleting.id) setOpened(null);
      setMore((value) =>
        value
          ? { ...value, artifacts: value.artifacts.filter((entry) => entry.id !== deleting.id) }
          : value,
      );
      setDeleting(null);
      await refresh();
    } catch (error) {
      setDeleteError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    if (onAttach) return;
    const attached = () => navigate('/');
    window.addEventListener('nod:attach-artifact', attached);
    return () => window.removeEventListener('nod:attach-artifact', attached);
  }, [onAttach]);
  const files: ImagePreview[] = (opened?.versions ?? []).map(({ version, artifact }, index) => ({
    id: artifact.id,
    url: artifact.url,
    name: `${opened!.entry.title} (version ${version})${/\.(?:n8n\.json|tar\.gz|[a-z0-9]{1,10})$/i.exec(artifact.name)?.[0] ?? ''}`,
    size: artifact.size,
    mimeType: artifact.mimeType,
    version: artifact.version,
    readOnly: index > 0,
  }));
  const shown = [
    ...(data?.artifacts ?? []),
    ...older.filter((entry) => !data?.artifacts.some((item) => item.id === entry.id)),
  ];
  const loadOlder = async () => {
    if (!next) return;
    setLoadingOlder(true);
    setFailed(null);
    try {
      const result = await api<ArtifactList>(
        `/api/artifacts?before=${encodeURIComponent(next)}${filter && `&${filter}`}`,
      );
      if (current.current !== filter) return;
      setMore({
        filter,
        from: loaded ? loaded.from : data?.next,
        artifacts: [...older, ...result.artifacts].filter(
          (entry) => !removed.current.has(entry.id),
        ),
        next: result.next,
      });
    } catch {
      setFailed(filter);
    } finally {
      setLoadingOlder(false);
    }
  };
  const handleArtifactSaved = (_previousId: string, artifact: Artifact) => {
    setOpened((currentOpened) => {
      if (!currentOpened || !artifact.version || currentOpened.entry.id !== artifact.version.id)
        return currentOpened;
      const nextVersion: ArtifactVersion = {
        version: artifact.version.version,
        createdAt: new Date().toISOString(),
        artifact,
      };
      return {
        entry: {
          ...currentOpened.entry,
          version: nextVersion.version,
          createdAt: nextVersion.createdAt,
          artifact,
        },
        versions: [
          nextVersion,
          ...currentOpened.versions.filter((item) => item.artifact.id !== artifact.id),
        ],
      };
    });
    void refresh();
  };
  const workspace = (
    <ArtifactWorkspace
      files={files}
      className="artifacts-workspace"
      fullView
      besideLabel="Show artifacts"
      onArtifactSaved={handleArtifactSaved}
    >
      <div className="artifacts-scroll">
        <PageHeader path="/artifacts" large>
          <SearchField
            className="page-header-search"
            type="search"
            value={query}
            placeholder={t('artifacts.search')}
            aria-label={t('artifacts.searchByTitle')}
            onChange={(event) => setQuery(event.target.value)}
          />
        </PageHeader>
        <div className="content-page secondary-page artifacts-page">
          <div className="artifacts-toolbar">
            <ToggleGroup
              className="filter-chips artifacts-types"
              aria-label={t('artifacts.showOneType')}
              value={[type ?? 'all']}
              onValueChange={([value]) => {
                if (value) setType(value === 'all' ? null : (value as ArtifactType));
              }}
            >
              <Toggle value="all" className="filter-chip">
                All
              </Toggle>
              <span className="filter-chips-divider" aria-hidden="true" />
              {artifactTypes.map((item) => (
                <Toggle key={item} value={item} className="filter-chip">
                  {t(`artifacts.${typeLabelKeys[item]}`)}
                </Toggle>
              ))}
            </ToggleGroup>
            <ActionMenu
              label={t('artifacts.sort')}
              trigger={
                <Button
                  variant="ghost"
                  size="icon"
                  title={t('artifacts.sortTitle', { label: t(`artifacts.${sortLabelKeys[sort]}`) })}
                >
                  <ListSort size={18} />
                </Button>
              }
            >
              {(close) =>
                artifactSorts.map((item) => (
                  <ActionMenuItem
                    key={item}
                    checked={sort === item}
                    onClick={() => {
                      close();
                      setSort(item);
                      writeUiPreference('nod.artifacts-sort', item);
                    }}
                  >
                    {t(`artifacts.${sortLabelKeys[item]}`)}
                  </ActionMenuItem>
                ))
              }
            </ActionMenu>
            <span className="artifacts-toolbar-divider" aria-hidden="true" />
            <ToggleGroup
              className="artifacts-views"
              aria-label={t('artifacts.view')}
              value={[list ? 'list' : 'grid']}
              onValueChange={([value]) => {
                if (!value) return;
                setList(value === 'list');
                writeUiPreference('nod.artifacts-view', value);
              }}
            >
              <Toggle value="grid" className="artifacts-view" aria-label="Grid" title="Grid">
                <LayoutGrid size={18} />
              </Toggle>
              <Toggle value="list" className="artifacts-view" aria-label="List" title="List">
                <List size={18} />
              </Toggle>
            </ToggleGroup>
          </div>
          <div data-analytics-private>
            {error ? (
              <>
                <Notice>{t('artifacts.loadFailed')}</Notice>
                <Button variant="outline" onClick={() => void refresh()}>
                  {t('artifacts.retry')}
                </Button>
              </>
            ) : !data ? (
              <div role="status">
                <Loading label={t('artifacts.loading')} />
              </div>
            ) : !shown.length && search ? (
              <EmptyState icon={Search}>{t('artifacts.noMatches', { query: search })}</EmptyState>
            ) : !shown.length && type ? (
              <EmptyState icon={typeIcons[type]}>
                {t('artifacts.noneInType', { type: t(`artifacts.${typeLabelKeys[type]}`) })}
              </EmptyState>
            ) : !shown.length ? (
              <EmptyState icon={Folder}>
                {`${t('artifacts.emptyTitle')}. ${t('artifacts.emptyBody')}`}
              </EmptyState>
            ) : (
              <>
                <ArtifactCards
                  artifacts={shown}
                  list={list}
                  onVersions={(entry, versions) => setOpened({ entry, versions })}
                  onDelete={(entry) => {
                    setDeleteError('');
                    setDeleting(entry);
                  }}
                />
                {olderFailed && <Notice>{t('artifacts.olderLoadFailed')}</Notice>}
                {next && (
                  <Button
                    variant="outline"
                    disabled={loadingOlder}
                    onClick={() => void loadOlder()}
                  >
                    {t('artifacts.showOlder')}
                  </Button>
                )}
              </>
            )}
          </div>
        </div>
      </div>
      <AlertDialog
        open={deleting !== null}
        onOpenChange={(open) => {
          if (!open && !busy) setDeleting(null);
        }}
      >
        <DialogContent>
          <DialogTitle>{t('artifacts.deleteTitle', { title: deleting?.title ?? '' })}</DialogTitle>
          <p className="field-hint">{t('artifacts.deleteBody')}</p>
          {deleteError && <Notice>{deleteError}</Notice>}
          <div className="dialog-actions">
            <Button variant="ghost" disabled={busy} onClick={() => setDeleting(null)}>
              {t('artifacts.cancel')}
            </Button>
            <Button variant="destructive" disabled={busy} onClick={() => void remove()}>
              {t('artifacts.delete')}
            </Button>
          </div>
        </DialogContent>
      </AlertDialog>
    </ArtifactWorkspace>
  );
  return onAttach ? (
    <AttachTargets.Provider value={{ bots, onAttach }}>{workspace}</AttachTargets.Provider>
  ) : (
    workspace
  );
}
