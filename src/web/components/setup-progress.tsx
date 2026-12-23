import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import i18n from '../lib/i18n';
import { NodGlyph } from '../ui/motion';
import { desktopRuntimeAvailable } from '../lib/desktop';
import './setup-progress.css';

function useUnchanged(value: number | undefined, milliseconds: number) {
  const [unchanged, setUnchanged] = useState<number>();
  useEffect(() => {
    setUnchanged(undefined);
    if (value === undefined) return;
    const timer = setTimeout(() => setUnchanged(value), milliseconds);
    return () => clearTimeout(timer);
  }, [value, milliseconds]);
  return value !== undefined && unchanged === value;
}

function downloadLine(fraction: number, secondsLeft: number | undefined, waiting: boolean) {
  const percent = `${Math.floor(fraction * 100)}%`;
  if (waiting) return `${percent} · ${i18n.t('setupProgress.waitingNetwork')}`;
  if (fraction >= 1 || secondsLeft === undefined || !Number.isFinite(secondsLeft)) return percent;
  if (secondsLeft < 45) return `${percent} · ${i18n.t('setupProgress.lessThanMinute')}`;
  const minutes = Math.round(secondsLeft / 60);
  const hours = Math.floor(minutes / 60);
  const left =
    hours > 0
      ? minutes % 60
        ? i18n.t('setupProgress.hoursMinutesLeft', { hours, minutes: minutes % 60 })
        : i18n.t('setupProgress.hoursOnlyLeft', { hours })
      : i18n.t('setupProgress.minutesLeft', { minutes });
  return `${percent} · ${i18n.t('setupProgress.aboutLeft', { left })}`;
}

export function SetupProgress({
  title,
  description,
  error,
  details,
  progress,
  secondsLeft,
  children,
  footer,
  local = desktopRuntimeAvailable(),
}: {
  title: string;
  description?: string;
  error?: string;
  details?: string;
  progress?: number;
  secondsLeft?: number;
  children?: ReactNode;
  footer?: ReactNode;
  local?: boolean;
}) {
  const { t } = useTranslation('common');
  const panel = useRef<HTMLElement>(null);
  const fraction =
    typeof progress === 'number' && Number.isFinite(progress) && !error
      ? Math.max(0, Math.min(1, progress))
      : undefined;
  const waiting = useUnchanged(fraction, 5000) && fraction! < 1;
  const line = fraction === undefined ? undefined : downloadLine(fraction, secondsLeft, waiting);

  useEffect(() => {
    panel.current?.focus();
  }, []);

  return (
    <main className="setup-progress" ref={panel} tabIndex={-1} aria-label={title}>
      <div className="setup-progress-content">
        <NodGlyph
          size={112}
          mode={error ? 'still' : 'bounce'}
          progress={fraction}
          waiting={waiting}
          className="setup-progress-mark"
        />
        <div className="setup-progress-message">
          <div
            className="setup-progress-status"
            data-analytics-private
            role={error ? 'alert' : 'status'}
          >
            <h1>{title}</h1>
            {description && <p>{description}</p>}
            {error && <p data-analytics-private>{error}</p>}
          </div>
          {line && <p className="setup-progress-meta">{line}</p>}
        </div>
        {error && details && (
          <details className="setup-progress-details" data-analytics-private>
            <summary>{t('setupProgress.details')}</summary>
            <pre>{details}</pre>
          </details>
        )}
        {fraction !== undefined && (
          <div
            role="progressbar"
            className="setup-progress-download"
            aria-label={t('setupProgress.downloadAria')}
            aria-valuetext={line}
            aria-valuemin={0}
            aria-valuemax={1}
            aria-valuenow={fraction}
          />
        )}
        {children && <div className="setup-progress-actions">{children}</div>}
      </div>
      <footer className="setup-progress-footer">
        <p className="setup-progress-note">
          {t(local ? 'setupProgress.noteLocal' : 'setupProgress.noteServer')}
        </p>
        {footer}
      </footer>
    </main>
  );
}
