import { useTranslation } from 'react-i18next';
import i18n from '../lib/i18n';
import { useEffect, useCallback, useState, useMemo, useRef, type ReactNode } from 'react';
import { captureAnalytics } from '../lib/analytics';
import { errorMessage } from '../lib/api';
import { attachmentKind } from '../lib/attachment-kind';
import { ownedArtifactUrl } from '../lib/attachment-url';
import { loadAttachmentStyles } from './attachment-files';
import { PreviewLoading, PreviewUnavailable } from './attachment-status';
import { ArtifactDrawerContext } from './artifact-context';
import { Button } from '../ui/ui';
import type { Artifact } from '../../shared/contracts';
import type { AttachmentTrigger, ImagePreview } from './attachment-images';
import './artifact-drawer.css';

function restoreAttachmentFocus(trigger: AttachmentTrigger | null) {
  if (!trigger?.element.isConnected) return;
  const { element, keyboard } = trigger;
  const options = { preventScroll: true, focusVisible: keyboard };
  element.focus(options);
  if (!keyboard) {
    element.dataset.attachmentPointerFocus = '';
    const controller = new AbortController();
    const reset = () => {
      delete element.dataset.attachmentPointerFocus;
      controller.abort();
    };
    for (const event of ['blur', 'keydown', 'pointerdown'])
      element.addEventListener(event, reset, { once: true, signal: controller.signal });
  }
}

export function ArtifactWorkspace({
  files,
  className,
  children,
  aside,
  fullView,
  besideLabel,
  onArtifactSaved,
}: {
  files: ImagePreview[];
  fullView?: boolean;
  besideLabel?: string;
  className: string;
  children: ReactNode;
  aside?: ReactNode;
  onArtifactSaved?(previousId: string, artifact: Artifact): void;
}) {
  const { t } = useTranslation('common');
  const [state, setState] = useState<{ id: string; source?: 'drafts' } | null>(null);
  const [drafts, setDrafts] = useState<ImagePreview[]>([]);
  const [savedItems, setSavedItems] = useState<
    { previousId: string; source?: 'drafts'; item: ImagePreview }[]
  >([]);
  const savedItemsRef = useRef(savedItems);
  savedItemsRef.current = savedItems;
  const trigger = useRef<AttachmentTrigger | null>(null);
  const baseItems = state?.source === 'drafts' ? drafts : files;
  const items = useMemo(() => {
    if (!savedItems.length) return baseItems;
    const known = new Set(baseItems.map((item) => item.id));
    const relevant: ImagePreview[] = [];
    let progress = true;
    while (progress) {
      progress = false;
      for (const entry of savedItems) {
        if (entry.source !== state?.source) continue;
        if (known.has(entry.item.id) || !known.has(entry.previousId)) continue;
        known.add(entry.item.id);
        relevant.push(entry.item);
        progress = true;
      }
    }
    return relevant.length ? [...relevant, ...baseItems] : baseItems;
  }, [baseItems, savedItems, state?.source]);
  const handleSaved = useCallback(
    (previousId: string, artifact: Artifact) => {
      onArtifactSaved?.(previousId, artifact);
      const saved: ImagePreview = {
        id: artifact.id,
        url: artifact.url,
        name: artifact.name,
        size: artifact.size,
        mimeType: artifact.mimeType,
        version: artifact.version,
      };
      setSavedItems((previous) => [
        { previousId, source: state?.source, item: saved },
        ...previous.filter((entry) => entry.item.id !== artifact.id),
      ]);
      setState((currentState) =>
        currentState && currentState.id === previousId
          ? { id: artifact.id, source: currentState.source }
          : currentState,
      );
    },
    [onArtifactSaved, state?.source],
  );
  const retained = useRef<ImagePreview | null>(null);
  const current = state ? items.find((item) => item.id === state.id) : undefined;
  const [Drawer, setDrawer] = useState<typeof import('./artifact-drawer').default>();
  const [failure, setFailure] = useState('');
  const opening = Boolean(current) && !Drawer;
  useEffect(() => {
    if (!opening) return;
    let active = true;
    void Promise.all([import('./artifact-drawer'), loadAttachmentStyles()]).then(
      ([module]) => {
        if (active) setDrawer(() => module.default);
      },
      (cause) => {
        if (active)
          setFailure(i18n.t('artifactWorkspace.loadFailed', { reason: errorMessage(cause) }));
      },
    );
    return () => {
      active = false;
    };
  }, [opening]);
  if (current && Drawer) retained.current = current;
  const displayed =
    current ?? (retained.current && items.find((item) => item.id === retained.current!.id));
  const open = useCallback((id: string, from?: AttachmentTrigger, source?: 'drafts') => {
    trigger.current = from ?? null;
    let targetId = id;
    if (source !== 'drafts') {
      const seen = new Set<string>([targetId]);
      for (;;) {
        const next = savedItemsRef.current.find(
          (entry) =>
            entry.source === source && entry.previousId === targetId && !seen.has(entry.item.id),
        );
        if (!next) break;
        targetId = next.item.id;
        seen.add(targetId);
      }
    }
    setState({ id: targetId, source });
  }, []);
  const close = useCallback(() => {
    setState(null);
    setFailure('');
    restoreAttachmentFocus(trigger.current);
  }, []);
  const value = useMemo(
    () => ({ selectedId: current?.id ?? null, open, setDrafts }),
    [current?.id, open],
  );
  return (
    <ArtifactDrawerContext.Provider value={value}>
      <div
        className={className}
        onClick={(event) => {
          if (event.defaultPrevented || !(event.target instanceof Element)) return;
          const link = event.target.closest<HTMLAnchorElement>('a[download]');
          const url = link?.getAttribute('href');
          if (!url || !ownedArtifactUrl(url)) return;
          const file = [...items, ...files, ...drafts].find(
            (item) => item.url === url || item.downloadUrl === url,
          );
          if (!file) return;
          captureAnalytics('artifact_action', {
            kind: attachmentKind(file.mimeType ?? '', file.name) ?? 'file',
            location: link?.closest('.artifact-drawer') ? 'drawer' : 'message',
            action: 'download_requested',
          });
        }}
      >
        {children}
        {current && !Drawer && (
          <aside
            className="artifact-drawer is-overlay"
            aria-label={current.name}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault();
                close();
              }
            }}
          >
            <div className="artifact-empty">
              {failure ? (
                <PreviewUnavailable item={current} message={failure} />
              ) : (
                <PreviewLoading />
              )}
              <Button variant="outline" autoFocus onClick={close}>
                {t('artifactDrawer.closePreview')}
              </Button>
            </div>
          </aside>
        )}
        {Drawer && displayed && (
          <Drawer
            visible={Boolean(current)}
            fullView={fullView}
            besideLabel={besideLabel}
            items={items}
            current={displayed}
            onSelect={(id) => setState({ id, source: state?.source })}
            onClose={close}
            onSaved={state?.source === 'drafts' ? undefined : handleSaved}
          />
        )}
        {!current && aside}
      </div>
    </ArtifactDrawerContext.Provider>
  );
}
