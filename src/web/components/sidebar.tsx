import { trackResize } from '../lib/track-resize';
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { isEditingTarget, navigationShortcut } from '../lib/navigation';
import { readUiPreference, writeUiPreference } from '../lib/ui-preferences';
import './sidebar.css';

const defaultWidth = 260;
const minimumWidth = 240;
const maximumWidth = 420;
const collapseWidth = 190;
const railWidth = 86;

const clampWidth = (value: number) =>
  Math.round(Math.min(Math.max(value, minimumWidth), maximumWidth));

function savedWidth() {
  const value = Number(readUiPreference('nod.sidebar-width'));
  return value ? clampWidth(value) : defaultWidth;
}

export function Sidebar({
  nav,
  panelHidden = false,
  onToggle,
  onNavigate,
}: {
  nav: React.ReactNode;
  panelHidden?: boolean;
  onToggle(): void;
  onNavigate(path: string): void;
}) {
  const { t } = useTranslation('common');
  const mac = /Mac|iPhone|iPad/.test(navigator.platform);
  const navigate = useRef(onNavigate);
  navigate.current = onNavigate;
  const toggle = useRef(onToggle);
  toggle.current = onToggle;
  const aside = useRef<HTMLElement>(null);
  const [width, setWidth] = useState(savedWidth);
  const [preview, setPreview] = useState<boolean>();
  const rail = preview ?? panelHidden;
  function saveWidth(next: number) {
    setWidth(next);
    writeUiPreference('nod.sidebar-width', String(next));
  }
  function resize(event: ReactPointerEvent<HTMLDivElement>) {
    const left = aside.current?.getBoundingClientRect().left;
    if (left === undefined || event.button !== 0) return;
    event.preventDefault();
    const start = width;
    let latest = width;
    let collapse = panelHidden;
    document.documentElement.classList.add('is-resizing-sidebar');
    const follow = (move: PointerEvent) => {
      const raw = move.clientX - left;
      collapse = raw < collapseWidth;
      setPreview(collapse);
      if (!collapse) {
        latest = clampWidth(raw);
        setWidth(latest);
      }
    };
    const stop = () => {
      document.documentElement.classList.remove('is-resizing-sidebar');
      setPreview(undefined);
      if (collapse) setWidth(start);
      else saveWidth(latest);
      if (collapse !== panelHidden) toggle.current();
    };
    trackResize(event, follow, stop);
  }
  useEffect(() => {
    let focusFrame: number | undefined;
    const down = (event: KeyboardEvent) => {
      const action = navigationShortcut(event, mac);
      if (!action || event.defaultPrevented) return;
      const composer =
        action.type === 'navigate' &&
        event.target instanceof Element &&
        event.target.closest('.composer .composer-editor[contenteditable="true"]') ===
          document.activeElement;
      if (
        (event.composedPath().some(isEditingTarget) || isEditingTarget(document.activeElement)) &&
        !composer
      )
        return;
      if (
        event
          .composedPath()
          .some(
            (target) =>
              target instanceof Element &&
              Boolean(target.closest('[role="dialog"],[role="alertdialog"]')),
          )
      )
        return;
      event.preventDefault();
      event.stopPropagation();
      if (action.type === 'sidebar') {
        if (window.innerWidth > 760) toggle.current();
        return;
      }
      navigate.current(action.path);
      if (focusFrame !== undefined) window.cancelAnimationFrame(focusFrame);
      focusFrame = window.requestAnimationFrame(() => {
        focusFrame = undefined;
        const target =
          action.path === '/'
            ? document.querySelector<HTMLElement>('.composer-editor[contenteditable="true"]')
            : document.getElementById('workspace');
        target?.focus();
      });
    };
    window.addEventListener('keydown', down);
    return () => {
      if (focusFrame !== undefined) window.cancelAnimationFrame(focusFrame);
      window.removeEventListener('keydown', down);
    };
  }, [mac]);
  return (
    <>
      <aside
        ref={aside}
        className={`sidebar${rail ? ' sidebar-rail' : ''}`}
        aria-label={t('sidebar')}
        style={{ ['--sidebar-width' as string]: `${width}px` }}
      >
        {nav}
      </aside>
      <div
        className="sidebar-resize"
        role="separator"
        aria-orientation="vertical"
        aria-label={t('resizeSidebar')}
        aria-valuemin={railWidth}
        aria-valuemax={maximumWidth}
        aria-valuenow={rail ? railWidth : width}
        tabIndex={0}
        onPointerDown={resize}
        onDoubleClick={() => {
          saveWidth(defaultWidth);
          if (panelHidden) toggle.current();
        }}
        onKeyDown={(event) => {
          if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
          event.preventDefault();
          const grow = event.key === 'ArrowRight';
          if (panelHidden) {
            if (grow) toggle.current();
            return;
          }
          if (!grow && width <= minimumWidth) {
            toggle.current();
            return;
          }
          saveWidth(clampWidth(width + (grow ? 24 : -24)));
        }}
      />
    </>
  );
}
