import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Popover } from '@base-ui/react/popover';
import { Copy, Download, List, Plus } from '../ui/icons';
import type { Artifact } from '../../shared/contracts';
import type { Bot } from '../lib/bots';
import type { ImagePreview } from './attachment-images';
import { artifactFromPreview, reuseFile } from './attachment-files';
import { ownedArtifactUrl } from '../lib/attachment-url';
import { copyImage, selectedText } from '../lib/clipboard';
import { desktopFileAction, desktopFilesAvailable, nativeFileMenu } from '../lib/desktop';
import { errorMessage } from '../lib/api';
import { Button, PopoverPositioner, PopoverRoot } from '../ui/ui';
import { analyticsForCurrentSession } from '../lib/analytics';
import { attachmentKind, textPreviewBytes } from '../lib/attachment-kind';
import { ActionMenu, ActionMenuItem, actionMenuTabTarget } from '../ui/action-menu';
import { exportFile, exportFormats, tabSeparated } from '../lib/convert';

const savedNotice = 'Saved to Downloads';

export const AttachTargets = createContext<{
  bots: Bot[];
  onAttach(artifact: Artifact, botId?: string): void;
} | null>(null);

export function fileDrag(event: React.DragEvent, item: ImagePreview) {
  const artifact = artifactFromPreview(item);
  if (!ownedArtifactUrl(artifact.url)) return;
  event.dataTransfer.setData('application/x-nod-artifact', JSON.stringify(artifact));
  event.dataTransfer.setData('text/uri-list', new URL(artifact.url, location.origin).href);
  event.dataTransfer.effectAllowed = 'copy';
  if (desktopFilesAvailable()) {
    event.preventDefault();
    void desktopFileAction(artifact.id, 'drag').catch((cause) =>
      window.dispatchEvent(new CustomEvent('nod:file-notice', { detail: errorMessage(cause) })),
    );
  }
}

export function prepareFile(item: ImagePreview) {
  const artifact = artifactFromPreview(item);
  if (desktopFilesAvailable() && ownedArtifactUrl(artifact.url))
    void desktopFileAction(artifact.id, 'prepare').catch(() => {});
}

export function FileActions({
  item,
  location = 'message',
}: {
  item: ImagePreview;
  location?: 'message' | 'drawer';
}) {
  const { t } = useTranslation('common');
  const attachTargets = useContext(AttachTargets);
  const artifact = artifactFromPreview(item);
  const kind = attachmentKind(item.mimeType ?? '', item.name) ?? 'file';
  const actions = useRef<HTMLSpanElement>(null);
  const noticePanel = useRef<HTMLDivElement>(null);
  const noticeTabTarget = useRef<HTMLElement | null>(null);
  const focusNotice = useRef(false);
  const focusOrigin = useRef<HTMLElement | null>(null);
  const returnFocus = useRef(true);
  const activeId = useRef(item.id);
  activeId.current = item.id;
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setNotice('');
    setBusy(false);
    focusNotice.current = false;
    focusOrigin.current = null;
  }, [item.id]);
  useEffect(() => {
    if (!busy || !focusNotice.current) return;
    const cancel = () => {
      focusNotice.current = false;
    };
    const moved = (event: FocusEvent) => {
      if (event.target !== focusOrigin.current) cancel();
    };
    document.addEventListener('focusin', moved, true);
    document.addEventListener('pointerdown', cancel, true);
    document.addEventListener('keydown', cancel, true);
    return () => {
      document.removeEventListener('focusin', moved, true);
      document.removeEventListener('pointerdown', cancel, true);
      document.removeEventListener('keydown', cancel, true);
    };
  }, [busy]);
  const image = /^image\/(png|jpeg|webp|gif|avif|bmp)$/.test(item.mimeType ?? '');
  useEffect(() => {
    const target =
      actions.current?.closest<HTMLElement>(
        '.attachment-card,.attachment-image-item,.artifact-drawer-panel',
      ) ?? actions.current;
    if (!target || !desktopFilesAvailable()) return;
    const open = (event: MouseEvent) => {
      if (
        selectedText(target) ||
        (event.target as Element).closest('a[href],input,textarea,select,[contenteditable]')
      )
        return;
      event.preventDefault();
      event.stopPropagation();
      void menu();
    };
    target.addEventListener('contextmenu', open);
    return () => target.removeEventListener('contextmenu', open);
  }, [item.id, item.url, item.downloadUrl, image]);
  useEffect(() => {
    if (!notice || notice === savedNotice) return;
    const timer = setTimeout(() => setNotice(''), 5000);
    return () => clearTimeout(timer);
  }, [notice]);
  useEffect(() => {
    if (!notice) return;
    const leave = (event: FocusEvent) => {
      if (noticePanel.current?.contains(event.target as Node)) return;
      returnFocus.current = false;
      noticeTabTarget.current = null;
      setNotice('');
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.isComposing) event.preventDefault();
    };
    document.addEventListener('focusin', leave);
    document.addEventListener('keydown', escape, true);
    return () => {
      document.removeEventListener('focusin', leave);
      document.removeEventListener('keydown', escape, true);
    };
  }, [notice]);
  const converted =
    location === 'drawer' && kind !== 'file' && (kind === 'html' || item.size <= textPreviewBytes)
      ? exportFormats[kind]
      : undefined;
  const original =
    kind === 'html'
      ? t('fileActions.htmlFile')
      : kind === 'markdown'
        ? t('fileActions.markdownFile')
        : kind === 'spreadsheet'
          ? /\.ods$/i.test(item.name) || artifact.mimeType.includes('opendocument')
            ? t('fileActions.openDocumentFile')
            : t('fileActions.excelFile')
          : `${tabSeparated(item.name, artifact.mimeType) ? 'TSV' : 'CSV'} ${t('fileActions.fileWord')}`;
  if (!ownedArtifactUrl(artifact.url)) return null;
  function attach(botId?: string, capture = analyticsForCurrentSession()) {
    if (attachTargets) {
      capture('artifact_action', {
        kind,
        location,
        action: 'reuse_requested',
      });
      attachTargets.onAttach(artifact, botId);
      return;
    }
    reuseFile(item, location, capture);
  }
  async function run(action: string, origin?: HTMLElement, capture = analyticsForCurrentSession()) {
    if (action === 'reuse') {
      attach(undefined, capture);
      return;
    }
    focusOrigin.current = origin ?? null;
    focusNotice.current = action === 'save' && origin === document.activeElement;
    const id = item.id;
    if (activeId.current === id) setBusy(true);
    try {
      if (action === 'export' && converted && kind !== 'file') {
        const note = await exportFile(
          artifact.url,
          item.name,
          artifact.mimeType,
          item.size,
          kind,
          converted.format,
        );
        if (note && activeId.current === id) setNotice(note);
        capture('artifact_action', {
          kind,
          location,
          action: converted.format === 'pdf' ? 'print' : 'download_requested',
        });
      } else if (action === 'copy') {
        await copyImage(artifact.url);
        capture('artifact_action', { kind, location, action: 'copy' });
        if (activeId.current === id) setNotice(t('fileActions.imageCopied'));
      } else {
        await desktopFileAction(artifact.id, action as 'save' | 'open' | 'show' | 'prepare');
        if (action === 'save') capture('artifact_action', { kind, location, action: 'download' });
        else if (action === 'open' || action === 'show')
          capture('artifact_action', {
            kind,
            location,
            action: action === 'open' ? 'open' : 'reveal',
          });
        if (activeId.current === id) setNotice(action === 'save' ? savedNotice : '');
      }
    } catch (cause) {
      if (activeId.current === id) setNotice(errorMessage(cause));
    } finally {
      if (activeId.current === id) setBusy(false);
    }
  }
  async function menu() {
    const capture = analyticsForCurrentSession();
    try {
      const action = await nativeFileMenu(artifact.id, image);
      if (action) await run(action, undefined, capture);
    } catch (cause) {
      setNotice(errorMessage(cause));
    }
  }
  return (
    <PopoverRoot
      open={Boolean(notice)}
      onOpenChange={(open, details) => {
        if (open) return;
        if (['outside-press', 'focus-out'].includes(details.reason)) {
          returnFocus.current = false;
          noticeTabTarget.current = null;
        }
        setNotice('');
      }}
    >
      <span className="file-actions" ref={actions}>
        {attachTargets && attachTargets.bots.length > 0 ? (
          <ActionMenu
            label={t('fileActions.useInMessage', { name: item.name })}
            trigger={
              <Button variant="ghost" size="icon" title={t('fileActions.addToMessage')}>
                <Plus size={15} />
              </Button>
            }
          >
            {(close) => (
              <>
                <ActionMenuItem
                  onClick={() => {
                    close();
                    attach();
                  }}
                >
                  Nod
                </ActionMenuItem>
                {attachTargets.bots.map((bot) => (
                  <ActionMenuItem
                    key={bot.id}
                    onClick={() => {
                      close();
                      attach(bot.id);
                    }}
                  >
                    {bot.name}
                  </ActionMenuItem>
                ))}
              </>
            )}
          </ActionMenu>
        ) : (
          <Button
            variant="ghost"
            size="icon"
            aria-label={t('fileActions.useInMessage', { name: item.name })}
            title={t('fileActions.addToMessage')}
            onClick={() => attach()}
          >
            <Plus size={15} />
          </Button>
        )}
        {image && (
          <Button
            variant="ghost"
            size="icon"
            disabled={busy}
            aria-label={t('fileActions.copyImageAria', { name: item.name })}
            title={t('fileActions.copyImage')}
            onClick={() => void run('copy')}
          >
            <Copy size={15} />
          </Button>
        )}
        {converted ? (
          <ActionMenu
            label={t('fileActions.downloadName', { name: item.name })}
            disabled={busy}
            trigger={
              <Button variant="ghost" size="icon" title={t('attachment.download')}>
                <Download size={15} />
              </Button>
            }
          >
            {(close) => (
              <>
                <ActionMenuItem
                  onClick={() => {
                    close();
                    if (desktopFilesAvailable()) void run('save');
                    else {
                      const link = document.createElement('a');
                      link.href = artifact.url;
                      link.download = item.name;
                      link.click();
                      analyticsForCurrentSession()('artifact_action', {
                        kind,
                        location,
                        action: 'download_requested',
                      });
                    }
                  }}
                >
                  {original}
                </ActionMenuItem>
                <ActionMenuItem
                  onClick={() => {
                    close();
                    void run('export');
                  }}
                >
                  {converted.label}
                </ActionMenuItem>
              </>
            )}
          </ActionMenu>
        ) : desktopFilesAvailable() ? (
          <Button
            variant="ghost"
            size="icon"
            disabled={busy}
            aria-label={t('fileActions.saveAria', { name: item.name })}
            title={t('fileActions.saveToDownloads')}
            onClick={(event) =>
              void run('save', event.detail === 0 ? event.currentTarget : undefined)
            }
          >
            <Download size={15} />
          </Button>
        ) : (
          <Button
            variant="ghost"
            size="icon"
            title={t('fileActions.downloadFile')}
            render={
              <a
                href={artifact.url}
                download={item.name}
                aria-label={t('fileActions.downloadName', { name: item.name })}
              />
            }
          >
            <Download size={15} />
          </Button>
        )}
        {desktopFilesAvailable() && (
          <Button
            variant="ghost"
            size="icon"
            disabled={busy}
            aria-label={t('fileActions.moreAria', { name: item.name })}
            title={t('fileActions.more')}
            onClick={() => void menu()}
          >
            <List size={15} />
          </Button>
        )}
      </span>
      <Popover.Portal>
        <PopoverPositioner
          className="file-action-notice-positioner"
          anchor={actions}
          side="bottom"
          align="end"
          sideOffset={4}
          collisionPadding={12}
        >
          <Popover.Popup
            ref={noticePanel}
            role="status"
            className="file-action-notice"
            data-analytics-private
            initialFocus={() => {
              noticeTabTarget.current = null;
              returnFocus.current = true;
              const origin = focusOrigin.current;
              const focus =
                focusNotice.current &&
                (document.activeElement === origin ||
                  (document.activeElement === document.body && origin && !origin.isConnected));
              focusNotice.current = false;
              focusOrigin.current = null;
              return focus
                ? (noticePanel.current?.querySelector<HTMLElement>('button') ?? noticePanel.current)
                : false;
            }}
            onKeyDownCapture={(event) => {
              if (
                event.key !== 'Tab' ||
                event.altKey ||
                event.ctrlKey ||
                event.metaKey ||
                event.nativeEvent.isComposing
              )
                return;
              const items = Array.from(
                noticePanel.current?.querySelectorAll<HTMLElement>('button:not(:disabled),a') ?? [],
              );
              if (document.activeElement !== (event.shiftKey ? items[0] : items.at(-1))) return;
              event.preventDefault();
              event.stopPropagation();
              const controls = Array.from(
                actions.current?.querySelectorAll<HTMLElement>('button:not(:disabled),a') ?? [],
              );
              noticeTabTarget.current = actionMenuTabTarget(
                event.shiftKey ? controls[0] : controls.at(-1),
                event.shiftKey,
                noticePanel.current,
              );
              setNotice('');
            }}
            finalFocus={() => {
              if (!returnFocus.current) return false;
              const target = noticeTabTarget.current;
              if (target?.isConnected) return target;
              const focused = document.activeElement;
              if (focused !== document.body && !focused?.closest('.file-action-notice'))
                return false;
              return (
                actions.current?.querySelector<HTMLElement>('button:not(:disabled),a') ?? false
              );
            }}
          >
            {notice === savedNotice ? t('fileActions.savedToDownloads') : notice}
            {notice === savedNotice && (
              <>
                <Button type="button" variant="ghost" size="sm" onClick={() => void run('open')}>
                  {t('fileActions.open')}
                </Button>
                <Button type="button" variant="ghost" size="sm" onClick={() => void run('show')}>
                  {t('fileActions.showInFolder')}
                </Button>
              </>
            )}
          </Popover.Popup>
        </PopoverPositioner>
      </Popover.Portal>
    </PopoverRoot>
  );
}
