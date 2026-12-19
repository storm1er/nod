import { useTranslation } from 'react-i18next';
import i18n from '../lib/i18n';
import {
  Suspense,
  createContext,
  lazy,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import type { Activity, Schedule, Task } from '../../shared/contracts';
import { botEmojis, pickBotName, type BotOpenSource } from '../../shared/bot-profile';
import { defaultNodClayAvatar, parseClayAvatar, pickBotClayAvatar } from '../../shared/clay-avatar';
import { botActivity, botPath, botsChanged, toast, type Bot } from '../lib/bots';
import { clayRoles } from '../lib/clay-avatar';
import {
  Blocks,
  FileText,
  LoaderCircle,
  Plus,
  Send,
  Settings,
  X,
  type IconComponent,
} from './common-icons';
import { Tooltip } from './tooltip';
import { NodAvatar, BotAvatar } from './bot-avatar';
import { LiveLine } from './live-line';
import { sidebarItems } from '../lib/navigation';
import { Button, Dialog, DialogContent, DialogTitle, Loading } from './ui';
import { sortSchedules, sortWork, type WorkView } from './bot-work';
import { RemoveBotDialog } from './remove-bot-dialog';
import { usePageData } from '../hooks/use-page-data';
import { schedulesPath } from '../lib/schedule-reconciliation';
import { readUiPreference, writeUiPreference } from '../lib/ui-preferences';
import { desktopSettingsAvailable } from '../lib/desktop';
const DesktopUpdateButton = lazy(() =>
  import('./desktop-update-button').then((module) => ({ default: module.DesktopUpdateButton })),
);

const EditBotDialog = lazy(() =>
  import('./bot-settings').then((m) => ({ default: m.EditBotDialog })),
);
const CreateBotDialog = lazy(() =>
  import('./bot-settings').then((m) => ({ default: m.CreateBotDialog })),
);
const BotPanelContent = lazy(() =>
  import('./bot-settings').then((m) => ({ default: m.BotPanelContent })),
);
const WorkDialog = lazy(() =>
  Promise.all([
    import('./work-dialog'),
    import.meta.env?.SSR === false && import('../pages/tasks.css'),
    import.meta.env?.SSR === false && import('./models.css'),
    import.meta.env?.SSR === false && import('./workspace-command.css'),
  ]).then(([m]) => m),
);

function plain(event: MouseEvent) {
  return !(event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0);
}

function botLine(bot: Bot) {
  if (bot.status === 'needs_you' && bot.question)
    return i18n.t('nav:needsYouDetail', { question: bot.question });
  const last = bot.lastMessage;
  if (!last) return bot.job || i18n.t('nav:noMessages');
  return last.from === 'owner' ? i18n.t('nav:youPreview', { text: last.text }) : last.text;
}

export function Toasts() {
  const [text, setText] = useState('');
  const [open, setOpen] = useState(false);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const show = (event: Event) => {
      setText((event as CustomEvent<string>).detail);
      setOpen(true);
      clearTimeout(timer);
      timer = setTimeout(() => setOpen(false), 2400);
    };
    window.addEventListener('nod:toast', show);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('nod:toast', show);
    };
  }, []);
  return text ? (
    <div
      className="bot-toast"
      role="status"
      data-open={open || undefined}
      onTransitionEnd={(event) => {
        if (!open && event.propertyName === 'opacity') setText('');
      }}
    >
      {text}
    </div>
  ) : null;
}

export function newBot(source: BotOpenSource) {
  window.dispatchEvent(new CustomEvent<BotOpenSource>('nod:new-bot', { detail: source }));
}

function ContextMenu({
  bot,
  point,
  onClose,
  onEdit,
  onRemove,
}: {
  bot: Bot;
  point: { x: number; y: number };
  onClose(): void;
  onEdit(): void;
  onRemove(): void;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState(point);
  useLayoutEffect(() => {
    const element = menu.current;
    if (!element) return;
    setPosition({
      x: Math.min(point.x, window.innerWidth - element.offsetWidth - 8),
      y: Math.min(point.y, window.innerHeight - element.offsetHeight - 8),
    });
    element.querySelector<HTMLButtonElement>('button')?.focus();
  }, [point]);
  useEffect(() => {
    const outside = (event: PointerEvent) => {
      if (!menu.current?.contains(event.target as Node)) onClose();
    };
    const key = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      onClose();
    };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('keydown', key, true);
    window.addEventListener('scroll', onClose, true);
    window.addEventListener('resize', onClose);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('keydown', key, true);
      window.removeEventListener('scroll', onClose, true);
      window.removeEventListener('resize', onClose);
    };
  }, [onClose]);
  return createPortal(
    <div
      ref={menu}
      className="bot-context"
      role="menu"
      aria-label={`${bot.name} options`}
      style={{ left: position.x, top: position.y }}
    >
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          onClose();
          onEdit();
        }}
      >
        Edit nod
      </button>
      <button
        type="button"
        role="menuitem"
        className="danger"
        onClick={() => {
          onClose();
          onRemove();
        }}
      >
        Remove {bot.name}
      </button>
    </div>,
    document.body,
  );
}

const navBleed = 1.4;

function dotColor(avatar: string) {
  const clay = avatar ? parseClayAvatar(avatar) : defaultNodClayAvatar;
  return clay ? { ['--bot-dot' as string]: clayRoles(clay.color).base } : undefined;
}

function BotScroll({ children }: { children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const thumb = useRef<HTMLDivElement>(null);
  const update = useRef<(show: boolean) => void>(() => {});
  useEffect(() => {
    const scroller = box.current;
    const bar = thumb.current;
    if (!scroller || !bar) return;
    let hide: number | undefined;
    update.current = (show) => {
      const { scrollTop, clientHeight } = scroller;
      const content = scroller.firstElementChild;
      const scrollHeight =
        content instanceof HTMLElement ? content.offsetHeight : scroller.scrollHeight;
      const range = scrollHeight - clientHeight;
      scroller.toggleAttribute('data-above', scrollTop > 1);
      scroller.toggleAttribute('data-below', scrollTop < range - 1);
      bar.hidden = range <= 1;
      if (range <= 1) return;
      const size = Math.max(24, (clientHeight * clientHeight) / scrollHeight);
      bar.style.height = `${size}px`;
      bar.style.transform = `translateY(${(scrollTop / range) * (clientHeight - size)}px)`;
      if (!show) return;
      bar.toggleAttribute('data-active', true);
      window.clearTimeout(hide);
      hide = window.setTimeout(() => bar.toggleAttribute('data-active', false), 900);
    };
    const scroll = () => update.current(true);
    const observer = new ResizeObserver(() => update.current(false));
    observer.observe(scroller);
    if (scroller.firstElementChild) observer.observe(scroller.firstElementChild);
    scroller.addEventListener('scroll', scroll, { passive: true });
    update.current(false);
    return () => {
      window.clearTimeout(hide);
      observer.disconnect();
      scroller.removeEventListener('scroll', scroll);
    };
  }, []);
  const drag = (event: ReactPointerEvent<HTMLDivElement>) => {
    const scroller = box.current;
    if (!scroller || event.button !== 0) return;
    event.preventDefault();
    const bar = event.currentTarget;
    bar.setPointerCapture(event.pointerId);
    const startY = event.clientY;
    const startTop = scroller.scrollTop;
    const ratio =
      (scroller.scrollHeight - scroller.clientHeight) /
      Math.max(1, scroller.clientHeight - bar.offsetHeight);
    bar.toggleAttribute('data-dragging', true);
    const move = (next: PointerEvent) => {
      scroller.scrollTop = startTop + (next.clientY - startY) * ratio;
    };
    const stop = () => {
      bar.toggleAttribute('data-dragging', false);
      bar.removeEventListener('pointermove', move);
      bar.removeEventListener('pointerup', stop);
      bar.removeEventListener('pointercancel', stop);
    };
    bar.addEventListener('pointermove', move);
    bar.addEventListener('pointerup', stop);
    bar.addEventListener('pointercancel', stop);
  };
  return (
    <div className="bot-scroll">
      <div ref={box} className="bot-scroller">
        {children}
      </div>
      <div ref={thumb} className="bot-thumb" aria-hidden="true" hidden onPointerDown={drag} />
    </div>
  );
}

const sidebarIcons: Partial<Record<(typeof sidebarItems)[number]['path'], IconComponent>> = {
  '/apps': Blocks,
  '/channels': Send,
  '/artifacts': FileText,
};
const sidebarFootItems = sidebarItems.flatMap((item) => {
  const icon = sidebarIcons[item.path];
  return icon ? [{ ...item, icon }] : [];
});

export function BotNav({
  bots,
  activity,
  activeId,
  mainActive,
  nodLine,
  nodUnread,
  nodWorking,
  path,
  unread,
  onNavigate,
  onSettings,
  rail = false,
}: {
  bots: Bot[];
  activity?: Activity[];
  activeId?: string;
  mainActive: boolean;
  nodLine: string;
  nodUnread: boolean;
  nodWorking: boolean;
  path: string;
  unread(bot: Bot): boolean;
  onNavigate(path: string): void;
  onSettings(trigger: HTMLElement): void;
  rail?: boolean;
}) {
  const { t } = useTranslation('nav');
  const known = useRef<Set<string> | null>(null);
  const [fresh, setFresh] = useState<Set<string>>(new Set());
  const [menu, setMenu] = useState<{ bot: Bot; point: { x: number; y: number } }>();
  const [editing, setEditing] = useState<Bot>();
  const [removing, setRemoving] = useState<Bot>();
  const ids = bots.map((bot) => bot.id).join();
  const list = useRef<HTMLUListElement>(null);
  const rowTops = useRef(new Map<string, number>());
  useLayoutEffect(() => {
    const rows = [
      ...(list.current?.querySelectorAll<HTMLElement>(':scope > li[data-bot-id]') ?? []),
    ];
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const tops = new Map<string, number>();
    for (const row of rows) {
      const id = row.dataset.botId!;
      const top = row.offsetTop;
      tops.set(id, top);
      const before = rowTops.current.get(id);
      if (still || before === undefined || before === top) continue;
      row.animate(
        [{ transform: `translateY(${before - top}px)` }, { transform: 'translateY(0)' }],
        { duration: 360, easing: 'cubic-bezier(0.2, 0, 0, 1)' },
      );
    }
    rowTops.current = tops;
  }, [ids]);
  useEffect(() => {
    const next = new Set(bots.map((bot) => bot.id));
    if (known.current) {
      const added = [...next].filter((id) => !known.current!.has(id));
      if (added.length) {
        setFresh(new Set(added));
        const timer = window.setTimeout(() => setFresh(new Set()), 1800);
        known.current = next;
        return () => window.clearTimeout(timer);
      }
    }
    known.current = next;
  }, [ids]);
  const link = (path: string) => (event: MouseEvent) => {
    if (!plain(event)) return;
    event.preventDefault();
    onNavigate(path);
  };
  const chatLink = (path: string) => (event: MouseEvent) => {
    link(path)(event);
    if (!event.defaultPrevented) return;
    let frames = 30;
    const focus = () => {
      const handled = !window.dispatchEvent(new Event('nod:focus-composer', { cancelable: true }));
      if (!handled && --frames > 0) requestAnimationFrame(focus);
    };
    requestAnimationFrame(focus);
  };
  const openMenu = (bot: Bot, point: { x: number; y: number }) => setMenu({ bot, point });
  return (
    <nav className="bot-nav" aria-label={t('chats')}>
      <div className="bot-top">
        <Button
          variant="ghost"
          size="icon"
          aria-label={t('newNod')}
          onClick={() => newBot('sidebar')}
        >
          <Plus size={16} aria-hidden="true" />
        </Button>
      </div>
      <Tooltip
        content={rail ? 'Nod' : undefined}
        detail={nodLine || 'Ask me anything'}
        side="right"
      >
        <a
          href="/"
          className="bot-brand"
          aria-current={mainActive ? 'page' : undefined}
          onClick={chatLink('/')}
        >
          <NodAvatar
            state={nodWorking ? 'working' : 'idle'}
            paused={!nodWorking}
            bleed={navBleed}
          />
          <span className="bot-meta">
            <span className="bot-name">Nod</span>
            <span className={`bot-sub${nodUnread ? ' bot-sub-unread' : ''}`}>
              {nodWorking ? (
                <LiveLine
                  item={activity?.find((item) => !item.botId && !item.background)}
                  history={false}
                />
              ) : (
                nodLine || t('askMeAnything')
              )}
            </span>
          </span>
          {nodWorking && <span className="sr-only">{t('working')}</span>}
          {nodUnread && <span className="sr-only">{t('unread')}</span>}
          {nodUnread && <span className="bot-dot" aria-hidden="true" style={dotColor('')} />}
        </a>
      </Tooltip>
      {bots.length > 0 && (
        <>
          <hr className="bot-divider" aria-hidden="true" />
          <BotScroll>
            <ul className="bot-list" ref={list}>
              {bots.map((bot) => {
                const active = bot.id === activeId;
                const isUnread = !active && unread(bot);
                const live = botActivity(activity, bot.id);
                return (
                  <li
                    key={bot.id}
                    data-bot-id={bot.id}
                    className={fresh.has(bot.id) ? 'bot-fresh' : ''}
                  >
                    <Tooltip
                      content={rail ? bot.name : undefined}
                      detail={botLine(bot)}
                      side="right"
                    >
                      <a
                        href={botPath(bot.id)}
                        className="bot-item"
                        aria-current={active ? 'page' : undefined}
                        onClick={chatLink(botPath(bot.id))}
                        onContextMenu={(event) => {
                          event.preventDefault();
                          openMenu(bot, { x: event.clientX, y: event.clientY });
                        }}
                        onKeyDown={(event: KeyboardEvent) => {
                          if (
                            event.key !== 'ContextMenu' &&
                            !(event.shiftKey && event.key === 'F10')
                          )
                            return;
                          event.preventDefault();
                          const box = event.currentTarget.getBoundingClientRect();
                          openMenu(bot, { x: box.left + 24, y: box.bottom });
                        }}
                      >
                        <BotAvatar
                          name={bot.name}
                          avatar={bot.avatar}
                          status={bot.status}
                          paused={bot.status === 'idle'}
                          bleed={navBleed}
                        />
                        <span className="bot-meta">
                          <span className="bot-name">{bot.name}</span>
                          <span className={`bot-sub${isUnread ? ' bot-sub-unread' : ''}`}>
                            {bot.status === 'working' ? (
                              <LiveLine item={live} history={false} />
                            ) : (
                              botLine(bot)
                            )}
                          </span>
                        </span>
                        {bot.status === 'working' && (
                          <span className="sr-only">{t('working')}</span>
                        )}
                        {bot.status === 'needs_you' && (
                          <span className="sr-only">{t('needsYou')}</span>
                        )}
                        {isUnread && (
                          <span className="bot-dot" style={dotColor(bot.avatar)}>
                            <span className="sr-only">{t('unread')}</span>
                          </span>
                        )}
                      </a>
                    </Tooltip>
                  </li>
                );
              })}
            </ul>
          </BotScroll>
        </>
      )}
      <div className="bot-foot">
        {sidebarFootItems.map((item) => (
          <a
            key={item.path}
            href={item.path}
            className="bot-foot-item"
            aria-current={path === item.path ? 'page' : undefined}
            onClick={link(item.path)}
          >
            <item.icon size={16} aria-hidden="true" />
            <span>{t(item.labelKey)}</span>
          </a>
        ))}
        <button
          type="button"
          className="bot-foot-item"
          onClick={(event) => onSettings(event.currentTarget)}
        >
          <Settings size={16} aria-hidden="true" />
          <span>{t('common:settings')}</span>
        </button>
        {desktopSettingsAvailable() && (
          <Suspense fallback={null}>
            <DesktopUpdateButton rail={rail} />
          </Suspense>
        )}
      </div>
      {menu && (
        <ContextMenu
          bot={menu.bot}
          point={menu.point}
          onClose={() => setMenu(undefined)}
          onEdit={() => setEditing(menu.bot)}
          onRemove={() => setRemoving(menu.bot)}
        />
      )}
      {editing && (
        <Suspense fallback={<PendingDialog onClose={() => setEditing(undefined)} />}>
          <EditBotDialog key={editing.id} bot={editing} onClose={() => setEditing(undefined)} />
        </Suspense>
      )}
      {removing && (
        <RemoveBotDialog key={removing.id} bot={removing} onClose={() => setRemoving(undefined)} />
      )}
    </nav>
  );
}

export function ChatTop({
  bot,
  toolsRef,
}: {
  bot?: Bot;
  toolsRef?(element: HTMLDivElement | null): void;
}) {
  const { t } = useTranslation('nav');
  const panel = useContext(PanelContext);
  const summary = bot ? bot.job || t('noJobYet') : t('mainAssistant');
  return (
    <header className="chat-top">
      <h1 className="chat-pill-wrap">
        <button
          type="button"
          className="chat-pill"
          aria-expanded={panel.shown}
          aria-controls="bot-panel"
          title={summary}
          onClick={panel.toggle}
        >
          {bot ? (
            <BotAvatar
              name={bot.name}
              avatar={bot.avatar}
              status={bot.status}
              size="sm"
              paused={bot.status === 'idle'}
            />
          ) : (
            <NodAvatar size="sm" paused={!panel.running && !panel.needs} />
          )}
          <span className="chat-pill-name">{bot?.name ?? 'Nod'}</span>
          {(panel.needs > 0 || panel.running > 0) && (
            <span className="chat-pill-work" data-needs={panel.needs > 0 || undefined}>
              {panel.needs > 0 ? (
                <>
                  <span className="chat-pill-dot" aria-hidden="true" />
                  {t('needsYouCount', { count: panel.needs })}
                </>
              ) : (
                <>
                  <LoaderCircle size={12} className="spin" aria-hidden="true" />
                  {t('runningCount', { count: panel.running })}
                </>
              )}
            </span>
          )}
        </button>
      </h1>
      <div className="chat-top-tools" ref={toolsRef} />
    </header>
  );
}

function PendingDialog({ onClose }: { onClose(): void }) {
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent aria-describedby={undefined}>
        <DialogTitle className="sr-only">Loading…</DialogTitle>
        <Loading />
      </DialogContent>
    </Dialog>
  );
}

export function NewBotDialog({ bots, onCreated }: { bots: Bot[]; onCreated(bot: Bot): void }) {
  const [initial, setInitial] = useState<{
    key: number;
    name: string;
    avatar: string;
    clayAvatar: string;
    source: BotOpenSource;
  }>();
  useEffect(() => {
    const show = (event: Event) => {
      const source = (event as CustomEvent<BotOpenSource>).detail;
      const free = botEmojis.filter((emoji) => !bots.some((bot) => bot.avatar === emoji));
      const choices = free.length ? free : botEmojis;
      const name = pickBotName(bots.map((bot) => bot.name));
      const avatar = choices[Math.floor(Math.random() * choices.length)]!;
      const clayAvatar = pickBotClayAvatar(bots.map((bot) => bot.avatar));
      setInitial((last) => ({ key: (last?.key ?? 0) + 1, name, avatar, clayAvatar, source }));
    };
    window.addEventListener('nod:new-bot', show);
    return () => window.removeEventListener('nod:new-bot', show);
  }, [bots]);
  return initial ? (
    <Suspense fallback={<PendingDialog onClose={() => setInitial(undefined)} />}>
      <CreateBotDialog key={initial.key} initial={initial} onCreated={onCreated} />
    </Suspense>
  ) : null;
}

const PanelContext = createContext<{
  shown: boolean;
  toggle(): void;
  needs: number;
  running: number;
  open: Task[];
}>({
  shown: false,
  toggle() {},
  needs: 0,
  running: 0,
  open: [],
});

export const usePanel = () => useContext(PanelContext);

function useFirstWork(
  chat: string,
  available: boolean,
  taskIds: string[] | null,
  scheduleIds: string[] | null,
  onFirst: () => void,
) {
  const seen = useRef(new Map<string, Set<string>>());
  const tasksKey = taskIds?.join() ?? null;
  const schedulesKey = scheduleIds?.join() ?? null;
  useEffect(() => {
    if (!available) return;
    const fresh = (kind: 'task' | 'schedule', ids: string[] | null) => {
      if (!ids) return false;
      const key = `${kind}:${chat}`;
      const known = seen.current.get(key);
      seen.current.set(key, new Set(ids));
      const preference = `nod.panel-first.${kind}.${chat}` as const;
      if (!known) {
        if (ids.length) writeUiPreference(preference, 'seen');
        return false;
      }
      if (readUiPreference(preference) || !ids.some((id) => !known.has(id))) return false;
      writeUiPreference(preference, 'opened');
      return true;
    };
    const task = fresh('task', taskIds);
    const schedule = fresh('schedule', scheduleIds);
    if (task || schedule) onFirst();
  }, [chat, available, tasksKey, schedulesKey]);
}

export function PanelProvider({
  path,
  bot,
  available,
  ready,
  threadId,
  tasks,
  activity,
  onAsk,
  children,
}: {
  path: string;
  bot?: Bot;
  available: boolean;
  ready: boolean;
  threadId?: string;
  tasks: Task[];
  activity: Activity[];
  onAsk(text: string): void;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [leavingFrom, setLeavingFrom] = useState<string>();
  if (open && !available) setOpen(false);
  const shown = open && available;
  const close = () => {
    if (shown) setLeavingFrom(path);
    setOpen(false);
  };
  const toggle = () => {
    if (shown) return close();
    setLeavingFrom(undefined);
    setOpen(true);
  };
  const schedules = usePageData<Schedule[]>(schedulesPath);
  const work = sortWork(tasks, bot?.id);
  const plans = schedules.data && sortSchedules(schedules.data, bot?.id);
  useFirstWork(
    bot?.id ?? `nod-${threadId ?? ''}`,
    available && Boolean(bot || threadId),
    ready ? [...work.open, ...work.done].map((task) => task.id) : null,
    plans ? [...plans.upcoming, ...plans.inactive].map((item) => item.id) : null,
    () => {
      setLeavingFrom(undefined);
      setOpen(true);
    },
  );
  const needs = work.open.filter(
    (task) => task.status === 'needs_you' || task.status === 'failed',
  ).length;
  const [view, setView] = useState<WorkView | null>(null);
  if (view && !available) setView(null);
  useEffect(() => {
    if (!available) return;
    const openSchedules = (event: globalThis.MouseEvent) => {
      const link =
        event.target instanceof Element && event.target.closest<HTMLAnchorElement>('a[href]');
      if (!link || event.button || event.metaKey || event.ctrlKey || event.shiftKey) return;
      if (!link.closest('.chat-page')) return;
      const url = new URL(link.href);
      if (url.origin !== window.location.origin || url.pathname !== '/tasks') return;
      event.preventDefault();
      setView({ kind: 'schedules' });
    };
    const openTask = (event: Event) => {
      const id = (event as CustomEvent<{ taskId?: unknown }>).detail?.taskId;
      if (typeof id !== 'string') return;
      event.preventDefault();
      setView({ kind: 'task', id });
    };
    const openSchedule = (event: Event) => {
      const id = (event as CustomEvent<{ scheduleId?: unknown }>).detail?.scheduleId;
      event.preventDefault();
      setView(typeof id === 'string' ? { kind: 'schedule', id } : { kind: 'schedules' });
    };
    document.addEventListener('click', openSchedules, true);
    window.addEventListener('nod:open-schedule', openSchedule);
    window.addEventListener('nod:open-task', openTask);
    return () => {
      window.removeEventListener('nod:open-task', openTask);
      document.removeEventListener('click', openSchedules, true);
      window.removeEventListener('nod:open-schedule', openSchedule);
    };
  }, [available]);
  return (
    <PanelContext.Provider
      value={{ shown, toggle, needs, running: work.open.length - needs, open: work.open }}
    >
      {children}
      {(shown || leavingFrom === path) && (
        <BotPanel
          bot={bot}
          closing={!shown}
          tasks={tasks}
          dialogOpen={Boolean(view)}
          onOpen={setView}
          onAsk={onAsk}
          onClose={close}
          onClosed={() => setLeavingFrom(undefined)}
        />
      )}
      {view && (
        <Suspense fallback={null}>
          <WorkDialog
            view={view}
            name={bot?.name ?? 'Nod'}
            botId={bot?.id}
            tasks={tasks}
            activity={activity}
            onView={setView}
            onAsk={onAsk}
            onClose={() => setView(null)}
          />
        </Suspense>
      )}
    </PanelContext.Provider>
  );
}

function BotPanel({
  bot,
  closing,
  tasks,
  dialogOpen,
  onOpen,
  onAsk,
  onClose,
  onClosed,
}: {
  bot?: Bot;
  closing: boolean;
  tasks: Task[];
  dialogOpen: boolean;
  onOpen(view: WorkView): void;
  onAsk(text: string): void;
  onClose(): void;
  onClosed(): void;
}) {
  useEffect(() => {
    if (dialogOpen) return;
    const key = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      onClose();
    };
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, [onClose, dialogOpen]);
  const { t } = useTranslation('nav');
  const close = (
    <Button variant="ghost" size="icon" aria-label={t('closeSettings')} onClick={onClose}>
      <X size={16} aria-hidden="true" />
    </Button>
  );
  return (
    <aside
      id="bot-panel"
      className={`bot-panel${closing ? ' bot-panel-closing' : ''}`}
      aria-label={t('settingsFor', { name: bot?.name ?? 'Nod' })}
      inert={closing}
      onTransitionEnd={(event) => {
        if (closing && event.target === event.currentTarget && event.propertyName === 'opacity')
          onClosed();
      }}
    >
      <Suspense
        fallback={
          <div className="panel-head">
            <div className="panel-head-top">{close}</div>
            <Loading />
          </div>
        }
      >
        <BotPanelContent close={close} bot={bot} tasks={tasks} onOpen={onOpen} onAsk={onAsk} />
      </Suspense>
    </aside>
  );
}
