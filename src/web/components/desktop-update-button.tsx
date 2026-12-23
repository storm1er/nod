import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Tooltip } from '@base-ui/react/tooltip';
import { ArrowUp } from '../ui/core-icons';
import {
  type DesktopUpdateStatus,
  desktopUpdateStatus,
  restartDesktopUpdate,
  subscribeDesktopUpdateStatus,
} from '../lib/desktop';
import './desktop-update-button.css';

type Failed = { key: string; message: string };

const GENERIC_HEADINGS = new Set([
  'also in this release',
  'other changes',
  'bug fixes',
  'fixes',
  'improvements',
  'what is new',
  "what's new",
  'changes',
  'highlights',
]);

function cleanHighlightLine(raw: string): string {
  return raw
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/(^|\s)\*([^*]+)\*(?=\s|$|[.,!?;:])/g, '$1$2')
    .replace(/\s+/g, ' ')
    .trim();
}

function shorten(text: string, max = 110): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > 40 ? cut.slice(0, space) : cut).replace(/[.,;:!?-]+$/, '')}…`;
}

export function summarizeUpdateHighlights(markdown?: string, limit = 4): string[] {
  if (!markdown) return [];
  const items: string[] = [];
  const seen = new Set<string>();
  const push = (value: string) => {
    const cleaned = shorten(cleanHighlightLine(value));
    if (!cleaned) return;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    items.push(cleaned);
  };
  for (const raw of markdown.split(/\r?\n/)) {
    if (items.length >= limit) break;
    const line = raw.trim();
    if (!line) continue;
    const heading = line.match(/^#{1,4}\s+(.+)$/);
    if (heading) {
      const title = cleanHighlightLine(heading[1]).replace(/[:.!]+$/, '');
      if (title && !GENERIC_HEADINGS.has(title.toLowerCase())) push(title);
      continue;
    }
    const bullet = line.match(/^[-*+]\s+(.+)$/);
    if (bullet) push(bullet[1]);
  }
  if (items.length === 0) {
    for (const block of markdown.split(/\r?\n\s*\r?\n/)) {
      if (items.length >= limit) break;
      const cleaned = cleanHighlightLine(block);
      if (cleaned) push(cleaned);
    }
  }
  return items;
}

export function DesktopUpdateButton({ rail = false }: { rail?: boolean }) {
  const { t } = useTranslation('common');
  const [status, setStatus] = useState<DesktopUpdateStatus | undefined>();
  const [pending, setPending] = useState<{ version: string } | undefined>();
  const [failed, setFailed] = useState<Failed | undefined>();
  const [open, setOpen] = useState(false);

  useEffect(() => {
    let active = true;
    let received = false;
    const stop = subscribeDesktopUpdateStatus((next) => {
      received = true;
      setStatus(next);
    });
    void desktopUpdateStatus()?.then((initial) => {
      if (active && !received && initial) setStatus(initial);
    });
    return () => {
      active = false;
      stop();
    };
  }, []);

  const version = status?.readyVersion;
  const activeKey = version ? `ready:${version}` : undefined;
  useEffect(() => {
    setFailed((current) => (current && current.key === activeKey ? current : undefined));
  }, [activeKey]);

  if (!status || !version) return null;

  const busy = pending?.version === version;
  const label = busy
    ? t('desktopUpdate.restarting')
    : status.phase === 'downloading'
      ? t('desktopUpdate.downloading')
      : status.phase === 'preparing'
        ? t('desktopUpdate.preparing')
        : t('desktopUpdate.restartToUpdate');
  const summary = summarizeUpdateHighlights(status.readyHighlights);

  return (
    <Tooltip.Root open={open} onOpenChange={setOpen}>
      <Tooltip.Trigger
        delay={150}
        closeDelay={250}
        render={
          <button
            type="button"
            className="bot-foot-update"
            aria-label={rail ? label : undefined}
            disabled={busy || status.phase !== 'ready'}
            onClick={() => {
              setPending({ version });
              setFailed(undefined);
              void restartDesktopUpdate()
                .catch((error) => {
                  setFailed({ key: `ready:${version}`, message: error.message });
                  setOpen(true);
                })
                .finally(() => setPending(undefined));
            }}
          />
        }
      >
        <ArrowUp size={15} aria-hidden="true" />
        <span>{label}</span>
      </Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Positioner
          className="desktop-update-card-positioner"
          side="right"
          align="end"
          sideOffset={10}
          collisionPadding={12}
        >
          <Tooltip.Popup
            className="desktop-update-card"
            role="region"
            aria-label={t('desktopUpdate.changesAria', { version })}
          >
            <strong>{t('desktopUpdate.readyTitle', { version })}</strong>
            {summary.length > 0 ? (
              <ul className="desktop-update-card-list">
                {summary.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            ) : (
              <p>{t('desktopUpdate.updateNote')}</p>
            )}
            {failed && failed.key === activeKey && <p role="alert">{failed.message}</p>}
            <p className="desktop-update-card-foot">
              {t('desktopUpdate.clickRestart')}{' '}
              <a
                href={`https://github.com/n8n-io/nod/releases/tag/nod-v${encodeURIComponent(version)}`}
                target="_blank"
                rel="noreferrer"
              >
                {t('desktopUpdate.releaseNotes')}
              </a>
            </p>
          </Tooltip.Popup>
        </Tooltip.Positioner>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}
