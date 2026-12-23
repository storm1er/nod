import { lazy, Suspense, useContext, useEffect, useId, useRef, useState, type Ref } from 'react';
import { useTranslation } from 'react-i18next';
import { parseClayAvatar } from '../../shared/clay-avatar';
import { ApiError, errorMessage } from '../lib/api';
import { botPath, ChatBots } from '../lib/bots';
import { navigate } from '../lib/navigation';
import { presentationSchema, type Presentation } from '../../shared/presentation';
import { ArrowRight, Check, ChevronDown, ExternalLink, LoaderCircle, Maximize2 } from '../ui/icons';
import { useArtifactDrawer } from './artifact-context';
import { useAnalyticsView } from '../hooks/use-analytics-view';
import { captureAnalytics } from '../lib/analytics';
import { Button, Notice } from '../ui/ui';
import './message-presentation.css';

export {
  presentationChoices,
  presentationImages,
  presentationSchema,
  presentationText,
  scheduleRunText,
} from '../../shared/presentation';

const BotAvatar = lazy(() => import('./bot-avatar').then((m) => ({ default: m.BotAvatar })));
const ConnectApps = lazy(() =>
  import('./presentation-apps').then((m) => ({ default: m.ConnectApps })),
);
const Booking = lazy(() => import('./presentation-booking').then((m) => ({ default: m.Booking })));
const PresentationChart = lazy(() =>
  import('./presentation-chart').then((m) => ({ default: m.PresentationChart })),
);
const Flights = lazy(() => import('./presentation-travel').then((m) => ({ default: m.Flights })));
const Seats = lazy(() => import('./presentation-travel').then((m) => ({ default: m.Seats })));
const Places = lazy(() => import('./presentation-places').then((m) => ({ default: m.Places })));
const PresentationCards = lazy(() =>
  import('./presentation-cards').then((m) => ({
    default: function PresentationCards({
      visual,
      preferList,
    }: {
      visual: Presentation;
      preferList?: boolean;
    }) {
      return (
        <>
          {(visual.type === 'items' ||
            visual.type === 'schedule' ||
            visual.type === 'facts' ||
            visual.type === 'compare') && <m.CardHead visual={visual} />}
          {visual.type === 'items' && (
            <m.Items key={JSON.stringify(visual)} visual={visual} preferList={preferList} />
          )}
          {visual.type === 'schedule' && <m.Schedule visual={visual} />}
          {visual.type === 'facts' && <m.FactList visual={visual} />}
          {visual.type === 'compare' && <m.Compare visual={visual} />}
          {visual.type === 'draft' && <m.Draft visual={visual} />}
          {'note' in visual && <m.CardNote note={visual.note} />}
          {visual.type === 'facts' && <m.FactAction action={visual.action} />}
          {(visual.type === 'items' || visual.type === 'compare') && (
            <m.CardPickSend links={m.pickLinks(visual)} />
          )}
        </>
      );
    },
  })),
);

type Visual<T extends Presentation['type']> = Extract<Presentation, { type: T }>;

function PassCard({
  visual,
  analyticsRef,
  passed = false,
  disabled = false,
  onPass,
}: {
  visual: Visual<'pass'>;
  analyticsRef: Ref<HTMLElement>;
  passed?: boolean;
  disabled?: boolean;
  onPass?(): Promise<{ botId: string; alreadySent: boolean }>;
}) {
  const { t } = useTranslation('common');
  const bot = useContext(ChatBots).find((item) => item.id === visual.botId);
  const [sending, setSending] = useState(false);
  const [localSent, setLocalSent] = useState(false);
  const [issue, setIssue] = useState<{ text: string; waiting?: boolean } | null>(null);
  const mounted = useRef(true);
  const sendingRef = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const sent = passed || localSent;
  useEffect(() => {
    if (sent || !onPass || !bot) setIssue(null);
  }, [sent, onPass, bot]);
  const tone = bot ? parseClayAvatar(bot.avatar)?.color : undefined;
  const openBot = () => {
    if (bot) navigate(botPath(bot.id));
  };
  async function send() {
    if (!bot || !onPass || sendingRef.current || sending || sent || disabled) return;
    sendingRef.current = true;
    setSending(true);
    setIssue(null);
    try {
      await onPass();
      if (mounted.current) setLocalSent(true);
    } catch (cause) {
      if (!mounted.current) return;
      const waiting = cause instanceof ApiError && cause.code === 'bot_waiting';
      setIssue({ text: errorMessage(cause), waiting });
    } finally {
      sendingRef.current = false;
      if (mounted.current) setSending(false);
    }
  }
  return (
    <section
      ref={analyticsRef}
      data-analytics-private
      className="message-presentation presentation-pass"
      aria-label={visual.title}
    >
      <blockquote className="pass-body">{visual.body}</blockquote>
      {bot ? (
        sent ? (
          <div className="message-schedule">
            <a
              href={botPath(bot.id)}
              className="message-schedule-button pass-button pass-sent bot-tone"
              data-tone={tone}
              onClick={(event) => {
                if (
                  event.metaKey ||
                  event.ctrlKey ||
                  event.shiftKey ||
                  event.altKey ||
                  event.button !== 0
                )
                  return;
                event.preventDefault();
                openBot();
              }}
            >
              <Suspense fallback={null}>
                <BotAvatar name={bot.name} avatar={bot.avatar} size="sm" />
              </Suspense>
              <Check size={14} aria-hidden="true" />
              {t('presentation.sentTo', { name: bot.name })}
            </a>
          </div>
        ) : onPass ? (
          <div className="message-schedule">
            <button
              type="button"
              className="message-schedule-button pass-button bot-tone"
              data-tone={tone}
              disabled={disabled || sending}
              onClick={() => void send()}
            >
              <Suspense fallback={null}>
                <BotAvatar name={bot.name} avatar={bot.avatar} size="sm" />
              </Suspense>
              {sending ? (
                <>
                  <LoaderCircle size={14} className="spin" aria-hidden="true" />
                  {t('presentation.sending')}
                </>
              ) : (
                t('presentation.sendTo', { name: bot.name })
              )}
            </button>
          </div>
        ) : null
      ) : sent || onPass ? (
        <p className="pass-gone">
          {sent ? t('presentation.sentRemoved') : t('presentation.botRemoved')}
        </p>
      ) : null}
      {issue && (
        <Notice kind={issue.waiting ? 'info' : 'error'}>
          {issue.text}
          {issue.waiting && bot && (
            <>
              {' '}
              <Button type="button" variant="ghost" size="sm" onClick={openBot}>
                {t('presentation.openBot', { name: bot.name })}
              </Button>
            </>
          )}
        </Notice>
      )}
    </section>
  );
}

export function MessagePresentation({
  value,
  messageId,
  analyticsKey,
  preferList,
  passed,
  passDisabled,
  onPass,
}: {
  value: unknown;
  messageId?: string;
  analyticsKey?: string;
  preferList?: boolean;
  passed?: boolean;
  passDisabled?: boolean;
  onPass?(): Promise<{ botId: string; alreadySent: boolean }>;
}) {
  const { t } = useTranslation('common');
  const parsed = presentationSchema.safeParse(value);
  const drawer = useArtifactDrawer();
  const titleId = useId();
  const root = useAnalyticsView<HTMLElement, 'presentation_viewed'>(
    'presentation_viewed',
    { kind: parsed.success ? parsed.data.type : 'image' },
    analyticsKey ?? messageId ?? titleId,
    parsed.success,
  );
  if (!parsed.success)
    return (
      <p className="presentation-unavailable" role="status">
        {t('presentation.unavailable')}
      </p>
    );
  const visual = parsed.data;
  if (visual.type === 'apps')
    return (
      <Suspense fallback={null}>
        <ConnectApps visual={visual} analyticsRef={root} />
      </Suspense>
    );
  if (visual.type === 'pass')
    return (
      <PassCard
        visual={visual}
        analyticsRef={root}
        passed={passed}
        disabled={passDisabled}
        onPass={onPass}
      />
    );
  const expandAction =
    messageId && visual.type !== 'image' ? (
      <Button
        variant="ghost"
        size="icon"
        className="presentation-expand"
        aria-label={t('presentation.openVisualAria', { title: visual.title })}
        title={t('presentation.openVisual')}
        onClick={(event) => {
          drawer.open(`presentation:${messageId}`, {
            element: event.currentTarget,
            keyboard: event.detail === 0,
          });
          captureAnalytics('presentation_action', {
            kind: visual.type,
            location: 'message',
            action: 'open',
          });
        }}
      >
        <Maximize2 size={16} aria-hidden="true" />
      </Button>
    ) : null;
  return (
    <section
      ref={root}
      data-analytics-private
      className={`message-presentation presentation-${visual.type}`}
      aria-label={visual.title}
    >
      {visual.type !== 'flights' && visual.type !== 'booking' && expandAction}
      <Suspense fallback={null}>
        {visual.type === 'image' && <PresentedImage key={visual.artifactId} visual={visual} />}
        {visual.type === 'flights' && (
          <Flights key={JSON.stringify(visual)} visual={visual} action={expandAction} />
        )}
        {visual.type === 'seats' && <Seats key={JSON.stringify(visual)} visual={visual} />}
        {visual.type === 'map' && <Places key={JSON.stringify(visual)} visual={visual} />}
        {visual.type === 'booking' && <Booking visual={visual} action={expandAction} />}
        {visual.type === 'diagram' && <Diagram key={JSON.stringify(visual)} visual={visual} />}
        {visual.type === 'chart' && (
          <PresentationChart key={JSON.stringify(visual)} visual={visual} />
        )}
        {(visual.type === 'items' ||
          visual.type === 'schedule' ||
          visual.type === 'facts' ||
          visual.type === 'compare' ||
          visual.type === 'draft' ||
          'note' in visual) && <PresentationCards visual={visual} preferList={preferList} />}
      </Suspense>
      {visual.type !== 'flights' && (visual.asOf || visual.sources.length > 0) && (
        <details className="presentation-sources">
          <summary>
            {visual.sources.length ? t('presentation.sources') : t('presentation.dataDetails')}
            <ChevronDown size={14} aria-hidden="true" />
          </summary>
          <div>
            {visual.asOf && <p>{t('presentation.asOf', { date: visual.asOf })}</p>}
            {visual.sources.length > 0 && (
              <ul>
                {visual.sources.map((source, index) => (
                  <li key={index}>
                    <a
                      href={source.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      referrerPolicy="no-referrer"
                    >
                      {source.label}
                      <ExternalLink size={12} aria-hidden="true" />
                    </a>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </details>
      )}
    </section>
  );
}

function PresentedImage({ visual }: { visual: Visual<'image'> }) {
  const { t } = useTranslation('common');
  const drawer = useArtifactDrawer();
  const [failed, setFailed] = useState(false);
  return failed ? (
    <p className="presentation-empty">
      {visual.alt}
      <br />
      {t('presentation.imageFailed')}
    </p>
  ) : (
    <button
      type="button"
      className="presentation-image-button"
      aria-label={t('presentation.openImage', { alt: visual.alt })}
      onClick={(event) => {
        drawer.open(visual.artifactId, {
          element: event.currentTarget,
          keyboard: event.detail === 0,
        });
        captureAnalytics('presentation_action', {
          kind: visual.type,
          location: 'message',
          action: 'open',
        });
      }}
    >
      <img
        src={`/api/artifacts/${visual.artifactId}`}
        alt={visual.alt}
        loading="lazy"
        onError={() => setFailed(true)}
      />
    </button>
  );
}

function Diagram({ visual }: { visual: Visual<'diagram'> }) {
  const { t } = useTranslation('common');
  const viewport = useRef<HTMLDivElement>(null);
  const [availableWidth, setAvailableWidth] = useState(0);
  useEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const measure = () => setAvailableWidth(element.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const [selected, setSelected] = useState<string | null>(null);
  const markerId = useId().replaceAll(':', '');
  const nodes = new Map(visual.nodes.map((node, index) => [node.id, { ...node, index }]));
  const active = new Set<string>();
  const visited = new Set<string>();
  const returns = new Set<(typeof visual.edges)[number]>();
  const visit = (id: string) => {
    if (visited.has(id)) return;
    active.add(id);
    for (const edge of visual.edges.filter((edge) => edge.from === id)) {
      if (active.has(edge.to)) returns.add(edge);
      else visit(edge.to);
    }
    active.delete(id);
    visited.add(id);
  };
  for (const id of nodes.keys())
    if (!visual.edges.some((edge) => edge.to === id && edge.from !== id)) visit(id);
  for (const id of nodes.keys()) visit(id);
  const rows = new Map<string, number>();
  const pending = new Set(nodes.keys());
  for (let pass = 0; pass < nodes.size; pass++) {
    for (const id of pending) {
      const parents = visual.edges.filter((edge) => edge.to === id && !returns.has(edge));
      if (parents.some((edge) => !rows.has(edge.from))) continue;
      rows.set(id, Math.max(-1, ...parents.map((edge) => rows.get(edge.from)!)) + 1);
      pending.delete(id);
    }
  }
  for (const id of pending) rows.set(id, Math.max(-1, ...rows.values()) + 1);
  const levels = Array.from(new Set(rows.values())).sort((a, b) => a - b);
  const width = Math.max(
    260,
    ...levels.map((level) => [...rows.values()].filter((row) => row === level).length * 180 + 80),
  );
  const points = new Map<string, { x: number; y: number }>();
  for (const level of levels) {
    const ids = [...rows].filter(([, row]) => row === level).map(([id]) => id);
    ids.forEach((id, index) =>
      points.set(id, { x: 40 + ((index + 0.5) * (width - 80)) / ids.length, y: level * 140 + 64 }),
    );
  }
  const scale = availableWidth ? Math.min(1, availableWidth / width) : 1;
  const height = levels.length * 140;
  const edgeLabels: Array<{ key: number; text: string; x: number; y: number }> = [];
  const railTargets = [
    ...new Set(
      visual.edges
        .filter(
          (edge) =>
            edge.from !== edge.to && points.get(edge.to)!.y - points.get(edge.from)!.y !== 140,
        )
        .map((edge) => edge.to),
    ),
  ];
  const node = selected ? nodes.get(selected) : undefined;
  const connections = visual.edges.filter((edge) => edge.from === selected || edge.to === selected);
  return (
    <>
      <div
        className="diagram-scroll"
        ref={viewport}
        role="group"
        aria-label={t('presentation.diagramAria')}
      >
        <div className="diagram-fit" style={{ width: width * scale, height: height * scale }}>
          <div className="diagram-canvas" style={{ width, height, transform: `scale(${scale})` }}>
            <svg width={width} height={height} aria-hidden="true">
              <defs>
                <marker
                  id={markerId}
                  viewBox="0 0 10 10"
                  refX="9"
                  refY="5"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto-start-reverse"
                >
                  <path d="M 0 0 L 10 5 L 0 10 z" fill="currentColor" />
                </marker>
              </defs>
              {visual.edges.map((edge, index) => {
                const a = points.get(edge.from)!,
                  b = points.get(edge.to)!;
                const y1 = a.y + 42,
                  y2 = b.y - 44;
                const slot = railTargets.indexOf(edge.to);
                const rail = width - 12 - (slot % 6) * 6;
                const loop = edge.from === edge.to;
                const direct = b.y - a.y === 140;
                const path = loop
                  ? `M ${a.x + 78} ${a.y - 14} H ${a.x + 98} V ${a.y + 58} H ${a.x} V ${a.y + 44}`
                  : direct
                    ? `M ${a.x} ${y1} C ${a.x} ${(y1 + y2) / 2}, ${b.x} ${(y1 + y2) / 2}, ${b.x} ${y2}`
                    : `M ${a.x} ${y1} V ${y1 + 16} H ${rail} V ${y2 - 16 - (slot % 4) * 6} H ${b.x} V ${y2}`;
                const crowded = (key: 'from' | 'to', id: string) =>
                  visual.edges.filter(
                    (other) =>
                      other[key] === id &&
                      points.get(other.to)!.y - points.get(other.from)!.y === 140,
                  ).length > 1;
                const along = crowded('to', edge.to) ? (crowded('from', edge.from) ? 0 : 0.3) : 0.7;
                if (edge.label && direct && along)
                  edgeLabels.push({
                    key: index,
                    text: edge.label,
                    x: a.x + (b.x - a.x) * along,
                    y: (y1 + y2) / 2,
                  });
                return (
                  <path
                    key={index}
                    d={path}
                    markerEnd={`url(#${markerId})`}
                    className={edge.from === selected || edge.to === selected ? 'is-selected' : ''}
                  />
                );
              })}
            </svg>
            {edgeLabels.map((label) => (
              <span
                key={label.key}
                className="diagram-edge-label"
                style={{ left: label.x, top: label.y }}
              >
                {label.text}
              </span>
            ))}
            {visual.nodes.map((item) => {
              const point = points.get(item.id)!;
              return (
                <button
                  key={item.id}
                  type="button"
                  className="diagram-node"
                  style={{ left: point.x - 78, top: point.y - 42 }}
                  aria-pressed={item.id === selected}
                  title={item.label}
                  onClick={() => setSelected(item.id)}
                >
                  <span>{item.label}</span>
                  {item.detail && <small>{item.detail}</small>}
                </button>
              );
            })}
          </div>
        </div>
      </div>
      {node && (
        <div className="diagram-detail" aria-live="polite">
          <strong>{node.label}</strong>
          {node.detail && <p>{node.detail}</p>}
          {connections.length > 0 && (
            <ul>
              {connections.map((edge, index) => (
                <li key={index}>
                  {nodes.get(edge.from)!.label}
                  <ArrowRight size={13} aria-label="to" />
                  {nodes.get(edge.to)!.label}
                  {edge.label && <span>{edge.label}</span>}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </>
  );
}
