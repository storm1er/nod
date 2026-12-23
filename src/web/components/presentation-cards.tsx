import { Fragment, useContext, useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { appPagePath, appPages } from '../../shared/app-links';
import {
  compareColumn,
  draftSendLabel,
  mapLocationUrl,
  mapPoint,
  mapTileSize,
  type Presentation,
} from '../../shared/presentation';
import { copyContent } from '../lib/clipboard';
import { CardPickContext, type CardPick } from './card-pick-context';
import { AlertCircle, Check, ChevronDown, Copy, ExternalLink, PenLine, Send } from '../ui/icons';
import './presentation-places.css';
import './presentation-cards.css';
import './action-card.css';

export { CardPickContext, type CardPick };

const hostLabel = (link: string) => new URL(link).hostname.replace(/^www\./, '');

export function pickLinks(visual: Presentation) {
  if (visual.type === 'items') return visual.items.map(itemLink);
  if (visual.type === 'compare') return visual.columns.map((column) => compareColumn(column).url);
  return [];
}

export function CardPickSend({
  placeholder,
  action,
  links,
  children,
}: {
  placeholder?: string;
  action?: { label: string; icon?: ReactNode };
  links?: (string | undefined)[];
  children?: ReactNode;
}) {
  const { t } = useTranslation('common');
  placeholder ??= t('presentation.typeOwnAnswer');
  const pick = useContext(CardPickContext);
  const link = pick?.chosen.length === 1 ? links?.[pick.chosen[0]!] : undefined;
  const extra =
    children ??
    (link && (
      <a
        className="card-pick-open"
        href={link}
        target="_blank"
        rel="noopener noreferrer"
        referrerPolicy="no-referrer"
      >
        {t('presentation.openOn', { host: hostLabel(link) })}
        <ExternalLink size={14} aria-hidden="true" />
      </a>
    ));
  const open = pick && !pick.sent;
  if (!open && !extra) return null;
  const written = pick?.written.trim() ?? '';
  const idle = !open || pick.disabled || (!written && !action && !pick.chosen.length);
  const send = () => {
    if (!idle) pick.send(written || pick.chosen.length ? undefined : action?.label);
  };
  const skip = () => {
    if (open && !pick.disabled) pick.skip();
  };
  const selectedCount = pick?.chosen.length ?? 0;
  return (
    <div className="card-band card-pick-send">
      {open && (
        <div className="card-pick-input">
          <span
            className="choice-card-badge"
            data-on={written ? true : undefined}
            aria-hidden="true"
          >
            <PenLine size={14} />
          </span>
          <input
            className="card-pick-write"
            value={pick.written}
            maxLength={4000}
            placeholder={placeholder}
            aria-label={placeholder}
            readOnly={pick.disabled}
            onChange={(event) => pick.write(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
              event.preventDefault();
              send();
            }}
          />
        </div>
      )}
      <div className="card-pick-footer">
        {extra}
        {open && pick.multiple && (
          <p className="card-pick-hint" aria-live="polite">
            {selectedCount
              ? t('presentation.selectedCount', { count: selectedCount })
              : t('presentation.pickOneOrMore')}
          </p>
        )}
        {open && (
          <div className="card-pick-actions">
            <button
              type="button"
              className="choice-card-skip"
              aria-disabled={pick.disabled || undefined}
              onClick={skip}
            >
              {t('presentation.dismiss')}
            </button>
            <button
              type="button"
              className="choice-card-done"
              aria-disabled={idle || undefined}
              onClick={send}
            >
              {action && !written && !pick.multiple && !pick.chosen.length ? (
                <>
                  {action.icon}
                  {action.label}
                </>
              ) : pick.multiple && selectedCount > 0 ? (
                t('presentation.sendCount', { count: selectedCount })
              ) : (
                t('send')
              )}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

type Visual<T extends Presentation['type']> = Extract<Presentation, { type: T }>;
type Item = Visual<'items'>['items'][number];
type Located = Item & { location: NonNullable<Item['location']> };

export function CardHead({
  visual,
}: {
  visual: Visual<'items' | 'schedule' | 'facts' | 'compare'>;
}) {
  return (
    <header className="card-head">
      <strong>{visual.title}</strong>
      {visual.type === 'facts' && visual.status && (
        <em className="card-status" data-tone={visual.status.tone}>
          {visual.status.label}
        </em>
      )}
    </header>
  );
}

export function CardNote({ note }: { note?: string }) {
  return note ? <p className="card-band card-note">{note}</p> : null;
}

function Chips({ badge, tags }: { badge?: string; tags?: string[] }) {
  if (!badge && !tags?.length) return null;
  return (
    <span className="card-chips">
      {badge && <span className="card-badge">{badge}</span>}
      {tags?.map((tag, index) => (
        <span key={index} className="card-tag">
          {tag}
        </span>
      ))}
    </span>
  );
}

function Choosable({
  index,
  className,
  pick,
  onChoose,
  children,
}: {
  index: number;
  className: string;
  pick: CardPick;
  onChoose?(): void;
  children: ReactNode;
}) {
  const chosen = pick.chosen.includes(index);
  const locked = pick.disabled || pick.sent;
  return (
    <button
      type="button"
      className={className}
      data-choice
      aria-pressed={chosen}
      aria-disabled={locked || undefined}
      onClick={() => {
        if (locked) return;
        pick.choose(index);
        onChoose?.();
      }}
    >
      {children}
    </button>
  );
}

function monogramLabel(text?: string) {
  const words = (text ?? '')
    .trim()
    .split(/[\s/&_-]+/)
    .filter((word) => /[\p{L}\p{N}]/u.test(word));
  if (!words.length) return '';
  if (words.length === 1) return Array.from(words[0]!)[0]?.toUpperCase() ?? '';
  const first = Array.from(words[0]!)[0] ?? '';
  const second = Array.from(words[1]!)[0] ?? '';
  return `${first}${second}`.toUpperCase();
}

function Picture({
  item,
  className,
  keepSpace,
  logo,
  fallbackText,
}: {
  item: { image?: Item['image'] };
  className: string;
  keepSpace?: boolean;
  logo?: boolean;
  fallbackText?: string;
}) {
  const [failed, setFailed] = useState(false);
  if (!item.image || typeof item.image !== 'object' || failed) {
    if (!keepSpace) return null;
    const label = logo ? '' : monogramLabel(fallbackText);
    return (
      <span className={className} data-logo={logo || undefined} data-empty="" aria-hidden="true">
        {label || null}
      </span>
    );
  }
  return (
    <img
      className={className}
      data-logo={logo || undefined}
      src={`/api/artifacts/${item.image.artifactId}`}
      alt={item.image.alt}
      loading="lazy"
      draggable={false}
      onError={() => setFailed(true)}
    />
  );
}

const pictured = (item: Item) => Boolean(item.image && typeof item.image === 'object');
const itemLink = (item: Item) => item.url ?? (item.location && mapLocationUrl(item.location));

function Tiles({ visual }: { visual: Visual<'items'> }) {
  const pick = useContext(CardPickContext);
  const located = visual.items.every((item) => item.location) ? (visual.items as Located[]) : null;
  const [selected, setSelected] = useState(0);
  const gallery = visual.items.some(pictured);
  return (
    <div className="card-band">
      {located && (
        <Pins items={located} map={visual.map} selected={selected} onSelect={setSelected} />
      )}
      <ul
        className="card-tiles"
        data-settled={(pick?.sent && pick.chosen.length > 0) || undefined}
        data-count={visual.items.length % 3 === 0 || visual.items.length === 5 ? 3 : 2}
        data-pictured={gallery || undefined}
      >
        {visual.items.map((item, index) => {
          const link = itemLink(item);
          const body = (
            <>
              <Picture
                item={item}
                className="card-tile-image"
                keepSpace={gallery}
                fallbackText={item.title}
              />
              <span className="card-tile-top">
                {(visual.ranked || located) && <span className="card-rank">{index + 1}</span>}
                {item.badge && <span className="card-badge">{item.badge}</span>}
                {pick && (
                  <span
                    className="card-radio"
                    data-multiple={pick.multiple || undefined}
                    data-on={pick.chosen.includes(index) || undefined}
                  >
                    {pick.chosen.includes(index) && <Check size={12} aria-hidden="true" />}
                  </span>
                )}
              </span>
              <span className="card-title">{item.title}</span>
              {item.sub && <span className="card-sub">{item.sub}</span>}
              {item.detail && <span className="card-tile-detail">{item.detail}</span>}
              {item.tags && <Chips tags={item.tags} />}
              {item.value && (
                <span className="card-tile-value">
                  {item.value}
                  {item.valueSub && <small>{item.valueSub}</small>}
                </span>
              )}
            </>
          );
          return (
            <li
              key={index}
              data-badge={item.badge ? true : undefined}
              data-chosen={pick?.chosen.includes(index) || undefined}
              data-selected={(located && selected === index) || undefined}
              onPointerEnter={located ? () => setSelected(index) : undefined}
            >
              {pick ? (
                <Choosable index={index} className="card-tile" pick={pick}>
                  {body}
                </Choosable>
              ) : link ? (
                <a
                  className="card-tile"
                  href={link}
                  target="_blank"
                  rel="noopener noreferrer"
                  referrerPolicy="no-referrer"
                >
                  {body}
                </a>
              ) : (
                <div className="card-tile">{body}</div>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export function Items({
  visual,
  preferList = false,
}: {
  visual: Visual<'items'>;
  preferList?: boolean;
}) {
  const pick = useContext(CardPickContext);
  const count = visual.items.length;
  const gallery =
    visual.items.filter(pictured).length >= Math.max(2, count - 1) &&
    visual.items.every(
      (item) => !item.status && !item.route && !item.facts?.length && !item.journeys,
    );
  const explicitTiles =
    visual.layout === 'tiles' &&
    !preferList &&
    !pick &&
    count <= 6 &&
    visual.items.every(
      (item) =>
        !item.status && !item.route && !item.warning && !item.facts?.length && !item.journeys,
    );
  if (visual.layout !== 'list' && count > 1 && (explicitTiles || (count <= 6 && gallery)))
    return <Tiles visual={visual} />;
  return <List visual={visual} />;
}

function List({ visual }: { visual: Visual<'items'> }) {
  const { t } = useTranslation('common');
  const located = visual.items.every((item) => item.location) ? (visual.items as Located[]) : null;
  const [open, setOpen] = useState<number | null>(null);
  const [selected, setSelected] = useState(0);
  const pick = useContext(CardPickContext);
  const dots = visual.items.some((item) => item.status);
  const pinned = Boolean(located && located.length > 1);
  const gutter = pick ? 'choice' : dots ? 'dot' : pinned || visual.ranked ? 'index' : undefined;
  const usualDate = mostCommon(visual.items.map((item) => item.route?.from.note));
  const hasImages = visual.items.some(pictured);
  const hasLogos = visual.items.some((item) => item.route && pictured(item));
  return (
    <div className="card-band">
      {visual.label && <p className="card-label">{visual.label}</p>}
      {located && located.length > 1 && (
        <Pins items={located} map={visual.map} selected={selected} onSelect={setSelected} />
      )}
      <ul
        className="card-items"
        data-gutter={gutter}
        data-pictured={hasImages || undefined}
        data-settled={(pick?.sent && pick.chosen.length > 0) || undefined}
      >
        {visual.items.map((item, index) => {
          const expandable = Boolean(item.detail || item.facts || item.journeys);
          const link = itemLink(item);
          const chosen = pick?.chosen.includes(index);
          const row = (
            <>
              {gutter === 'choice' && (
                <span
                  className="card-radio"
                  data-multiple={pick?.multiple || undefined}
                  data-on={chosen || undefined}
                >
                  {chosen && <Check size={12} aria-hidden="true" />}
                </span>
              )}
              {gutter === 'dot' && (
                <span className="card-dot" data-tone={item.status?.tone ?? 'none'} />
              )}
              {gutter === 'index' && <span className="card-index">{index + 1}</span>}
              {item.route && (
                <Picture item={item} className="card-thumb" keepSpace={hasLogos} logo />
              )}
              <span className="card-main">
                {item.route ? (
                  <RouteLine item={item} usualDate={usualDate} />
                ) : (
                  <>
                    <span className="card-title-line">
                      <span className="card-title">{item.title}</span>
                      {item.badge && <span className="card-badge">{item.badge}</span>}
                    </span>
                    {(item.status || item.sub) && (
                      <span className="card-sub">
                        {item.status && (
                          <span className="card-row-status">{item.status.label}</span>
                        )}
                        {item.status && item.sub && ' · '}
                        {item.sub}
                      </span>
                    )}
                    {item.tags && <Chips tags={item.tags} />}
                  </>
                )}
                {item.warning && (
                  <span className="card-warning">
                    <AlertCircle size={13} aria-hidden="true" />
                    {item.warning}
                  </span>
                )}
              </span>
              {item.value && (
                <span className="card-value">
                  {item.value}
                  {item.valueSub && <small>{item.valueSub}</small>}
                </span>
              )}
              {!item.route && <Picture item={item} className="card-thumb" />}
              {pick ? null : expandable ? (
                <ChevronDown size={14} className="card-chevron" aria-hidden="true" />
              ) : (
                link && <ExternalLink size={13} className="card-chevron" aria-hidden="true" />
              )}
            </>
          );
          const toggle = (
            <button
              type="button"
              className="card-toggle"
              aria-expanded={open === index}
              aria-label={
                open === index ? t('presentation.hideDetails') : t('presentation.showDetails')
              }
              onClick={() => setOpen(open === index ? null : index)}
            >
              <ChevronDown size={14} aria-hidden="true" />
            </button>
          );
          return (
            <li
              key={index}
              data-open={open === index || undefined}
              data-tall={item.route || item.tags || item.warning ? true : undefined}
              data-chosen={chosen || undefined}
              data-selected={(located && selected === index) || undefined}
              onPointerEnter={located ? () => setSelected(index) : undefined}
            >
              {pick ? (
                <span className="card-row-pick">
                  <Choosable
                    index={index}
                    className="card-row"
                    pick={pick}
                    onChoose={expandable ? () => setOpen(index) : undefined}
                  >
                    {row}
                  </Choosable>
                  {expandable && toggle}
                </span>
              ) : expandable ? (
                <button
                  type="button"
                  className="card-row"
                  aria-expanded={open === index}
                  onClick={() => setOpen(open === index ? null : index)}
                >
                  {row}
                </button>
              ) : link ? (
                <a
                  className="card-row"
                  href={link}
                  target="_blank"
                  rel="noopener noreferrer"
                  referrerPolicy="no-referrer"
                >
                  {row}
                </a>
              ) : (
                <div className="card-row">{row}</div>
              )}
              {open === index && (
                <div className="card-detail">
                  {item.detail && <p>{item.detail}</p>}
                  {item.journeys?.map((journey, index) => (
                    <Journey key={index} journey={journey} />
                  ))}
                  {item.facts && <Facts items={item.facts} />}
                  {link && !(pick?.chosen.length === 1 && pick.chosen[0] === index) && (
                    <a
                      className="button button-outline button-sm card-open"
                      href={link}
                      target="_blank"
                      rel="noopener noreferrer"
                      referrerPolicy="no-referrer"
                    >
                      Open on {hostLabel(link)}
                      <ExternalLink size={13} aria-hidden="true" />
                    </a>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function mostCommon(values: Array<string | undefined>) {
  const counts = new Map<string, number>();
  for (const value of values) if (value) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
}

function RouteLine({ item, usualDate }: { item: Item; usualDate?: string }) {
  const { t } = useTranslation('common');
  const route = item.route!;
  const timed = Boolean(route.from.time && route.to.time);
  const nextDay = Boolean(route.to.note && route.from.note && route.to.note !== route.from.note);
  const otherDate = route.from.note && route.from.note !== usualDate ? route.from.note : undefined;
  const places = `${route.from.place} → ${route.to.place}`;
  const via =
    route.middle && !item.valueSub
      ? t('presentation.via', { places: route.middle.join(', ') })
      : undefined;
  return (
    <>
      <span className="card-title-line">
        <span className="card-times">
          {timed ? (
            <>
              {route.from.time}
              <span className="card-dash"> – </span>
              {route.to.time}
              {nextDay && <sup>+1</sup>}
            </>
          ) : (
            places
          )}
        </span>
        {item.badge && <span className="card-badge">{item.badge}</span>}
      </span>
      <span className="card-sub">
        {[otherDate, item.title, timed ? places : undefined, via, route.duration, item.sub]
          .filter(Boolean)
          .join(' · ')}
      </span>
      {route.stops?.map((stop, index) => (
        <span className="card-stop" key={index}>
          {stop.label} · <b>{stop.place}</b>
          {stop.detail && ` · ${stop.detail}`}
        </span>
      ))}
    </>
  );
}

function Pins({
  items,
  map,
  selected,
  onSelect,
}: {
  items: Located[];
  map?: Visual<'items'>['map'];
  selected: number;
  onSelect: (index: number) => void;
}) {
  const { t } = useTranslation('common');
  const [broken, setBroken] = useState(false);
  if (map && !broken) {
    const rows = Math.ceil(map.tiles.length / map.columns);
    const width = map.columns * mapTileSize;
    const height = rows * mapTileSize;
    return (
      <div className="card-map" style={{ aspectRatio: `${width} / ${height}` }}>
        <div
          className="card-map-tiles"
          style={{ gridTemplateColumns: `repeat(${map.columns}, 1fr)` }}
        >
          {map.tiles.map((tile) => (
            <img
              key={tile.artifactId}
              src={`/api/artifacts/${tile.artifactId}`}
              alt=""
              draggable={false}
              onError={() => setBroken(true)}
            />
          ))}
        </div>
        {items.map((item, index) => {
          const point = mapPoint(item.location, map.zoom, map.x);
          return (
            <button
              key={index}
              type="button"
              className="card-map-pin"
              aria-label={t('presentation.showTitle', { title: item.title })}
              aria-pressed={selected === index}
              style={{
                left: `${((point.x - map.x * mapTileSize) / width) * 100}%`,
                top: `${((point.y - map.y * mapTileSize) / height) * 100}%`,
              }}
              onClick={() => onSelect(index)}
            >
              {index + 1}
            </button>
          );
        })}
        <a
          className="card-map-credit"
          href="https://www.openstreetmap.org/copyright"
          target="_blank"
          rel="noopener noreferrer"
          referrerPolicy="no-referrer"
        >
          © OpenStreetMap
        </a>
      </div>
    );
  }
  const lat = items.map((item) => item.location.latitude);
  const lon = items.map((item) => item.location.longitude);
  const midLat = (Math.min(...lat) + Math.max(...lat)) / 2;
  const midLon = (Math.min(...lon) + Math.max(...lon)) / 2;
  const squash = Math.cos((midLat * Math.PI) / 180);
  const span = Math.max(
    (Math.max(...lon) - Math.min(...lon)) * squash,
    Math.max(...lat) - Math.min(...lat),
    0.001,
  );
  return (
    <div className="card-plot">
      <div className="places-plot">
        {items.map((item, index) => (
          <div
            key={index}
            className="place-marker-group"
            style={{
              left: `${50 + (((item.location.longitude - midLon) * squash) / span) * 70}%`,
              top: `${50 - ((item.location.latitude - midLat) / span) * 70}%`,
            }}
          >
            <button
              type="button"
              className="place-pin"
              aria-label={t('presentation.showTitle', { title: item.title })}
              aria-pressed={selected === index}
              onClick={() => onSelect(index)}
            >
              {index + 1}
            </button>
          </div>
        ))}
      </div>
      <span className="places-map-label">{t('presentation.relativeLocations')}</span>
    </div>
  );
}

export function Schedule({ visual }: { visual: Visual<'schedule'> }) {
  const days: Array<{ day?: string; items: Visual<'schedule'>['items'] }> = [];
  for (const item of visual.items) {
    const last = days.at(-1);
    if (last && (item.day === undefined || item.day === last.day)) last.items.push(item);
    else days.push({ day: item.day, items: [item] });
  }
  return (
    <div className="card-band">
      {days.map((group, groupIndex) => (
        <section key={groupIndex} className="card-day">
          {group.day && <p className="card-label">{group.day}</p>}
          <ScheduleItems items={group.items} />
        </section>
      ))}
    </div>
  );
}

function ScheduleItems({ items }: { items: Visual<'schedule'>['items'] }) {
  return (
    <ol className="card-schedule">
      {items.map((item, index) => (
        <li key={index} data-quiet={item.quiet || undefined}>
          <span className="card-time">
            {item.start}
            {item.end && <small>{item.end}</small>}
          </span>
          <span className="card-bar" data-clash={item.clash || undefined} />
          <span className="card-main">
            <span className="card-title">{item.title}</span>
            {item.detail && <small>{item.detail}</small>}
          </span>
        </li>
      ))}
    </ol>
  );
}

function Journey({ journey }: { journey: NonNullable<Item['journeys']>[number] }) {
  return (
    <section className="card-journey">
      <header>
        <span>{journey.label}</span>
        {journey.summary && <small>{journey.summary}</small>}
      </header>
      <ol>
        {journey.legs.map((leg, index) => {
          const date = index === 0 || leg.from.note !== journey.legs[index - 1]!.to.note;
          return (
            <Fragment key={index}>
              <li data-kind="stop">
                <time>{leg.from.time}</time>
                <b>{leg.from.place}</b>
                {date && leg.from.note && <small>{leg.from.note}</small>}
              </li>
              <li data-kind="leg">
                <span>
                  {leg.name}
                  {leg.detail && <small> · {leg.detail}</small>}
                </span>
              </li>
              <li data-kind="stop">
                <time>{leg.to.time}</time>
                <b>{leg.to.place}</b>
                {leg.to.note && leg.to.note !== leg.from.note && <small>{leg.to.note}</small>}
              </li>
              {leg.after && (
                <li data-kind="wait">
                  <span>{leg.after}</span>
                </li>
              )}
            </Fragment>
          );
        })}
      </ol>
    </section>
  );
}

function useCopyState() {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  useEffect(() => {
    if (state === 'idle') return;
    const timer = setTimeout(() => setState('idle'), 2000);
    return () => clearTimeout(timer);
  }, [state]);
  const copy = (value: string) => {
    void copyContent(value)
      .then(() => setState('copied'))
      .catch(() => setState('failed'));
  };
  return { state, copy };
}

function CopyValueButton({ value, label }: { value: string; label: string }) {
  const { t } = useTranslation('common');
  const { state, copy } = useCopyState();
  const statusText =
    state === 'copied'
      ? t('presentation.copiedLabel', { label })
      : state === 'failed'
        ? t('presentation.copyFailedLabel', { label })
        : t('presentation.copyLabel', { label });
  return (
    <button
      type="button"
      className="card-copy"
      data-copy-state={state === 'idle' ? undefined : state}
      aria-label={statusText}
      title={statusText}
      onClick={() => copy(value)}
    >
      {state === 'copied' ? (
        <Check size={13} aria-hidden="true" />
      ) : (
        <Copy size={13} aria-hidden="true" />
      )}
    </button>
  );
}

function Facts({
  items,
}: {
  items: Array<{ label: string; value: string; strong?: boolean; copy?: boolean }>;
}) {
  return (
    <dl className="card-facts">
      {items.map((item, index) => {
        const stacked =
          !item.copy &&
          (item.value.length > 56 ||
            item.label.length + item.value.length > 72 ||
            item.value.includes('\n'));
        return (
          <div
            key={index}
            data-strong={item.strong || undefined}
            data-stacked={stacked || undefined}
          >
            <dt>{item.label}</dt>
            <dd className={item.copy ? 'card-fact-copy' : undefined}>
              {item.copy ? <code>{item.value}</code> : item.value}
              {item.copy && <CopyValueButton value={item.value} label={item.label} />}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

function Stats({ items }: { items: NonNullable<Visual<'facts'>['stats']> }) {
  return (
    <dl className="card-stats" data-count={items.length}>
      {items.map((item, index) => (
        <div key={index}>
          <dt>{item.label}</dt>
          <dd>{item.value}</dd>
          {item.sub && <dd className="card-stat-sub">{item.sub}</dd>}
        </div>
      ))}
    </dl>
  );
}

function FactReference({ reference }: { reference: NonNullable<Visual<'facts'>['reference']> }) {
  const { t } = useTranslation('common');
  const { state, copy } = useCopyState();
  const ariaLabel =
    state === 'copied'
      ? t('presentation.copiedLabel', { label: reference.label })
      : state === 'failed'
        ? t('presentation.copyFailedLabel', { label: reference.label })
        : t('presentation.copyLabel', { label: reference.label });
  return (
    <div className="card-band card-reference">
      <div className="card-reference-meta">
        <span className="card-reference-label">{reference.label}</span>
        <code className="card-reference-value">{reference.value}</code>
      </div>
      <button
        type="button"
        className="card-reference-copy"
        data-copy-state={state === 'idle' ? undefined : state}
        aria-label={ariaLabel}
        onClick={() => copy(reference.value)}
      >
        {state === 'copied' ? (
          <>
            <Check size={13} aria-hidden="true" />
            {t('message.copied')}
          </>
        ) : state === 'failed' ? (
          <>
            <Copy size={13} aria-hidden="true" />
            {t('presentation.couldNotCopy')}
          </>
        ) : (
          <>
            <Copy size={13} aria-hidden="true" />
            {t('copy')}
          </>
        )}
      </button>
    </div>
  );
}

export function FactAction({ action }: { action?: Visual<'facts'>['action'] }) {
  const { t } = useTranslation('common');
  if (!action) return null;
  const appPath = appPagePath(action.url);
  if (appPath) {
    const pageName = Object.hasOwn(appPages, appPath)
      ? appPages[appPath as keyof typeof appPages]
      : 'Nod';
    return (
      <div className="card-band card-action-bar">
        <a className="button button-outline button-sm card-action-link" href={appPath}>
          <span className="card-action-label">
            {action.label ?? t('presentation.openApp', { name: pageName })}
          </span>
        </a>
      </div>
    );
  }
  const host = hostLabel(action.url);
  return (
    <div className="card-band card-action-bar">
      <a
        className="button button-outline button-sm card-action-link"
        href={action.url}
        target="_blank"
        rel="noopener noreferrer"
        referrerPolicy="no-referrer"
      >
        <span className="card-action-label">
          {action.label ?? t('presentation.openOn', { host })}
        </span>
        <ExternalLink size={13} aria-hidden="true" />
      </a>
      <span className="card-action-host">{host}</span>
    </div>
  );
}

export function FactList({ visual }: { visual: Visual<'facts'> }) {
  return (
    <>
      {visual.reference && <FactReference reference={visual.reference} />}
      {visual.stats && (
        <div className="card-band">
          <Stats items={visual.stats} />
        </div>
      )}
      {visual.items?.length ? (
        <div className="card-band">
          <Facts items={visual.items} />
        </div>
      ) : null}
    </>
  );
}

export function Compare({ visual }: { visual: Visual<'compare'> }) {
  const { t } = useTranslation('common');
  const winner = visual.winner;
  const columns = visual.columns.map(compareColumn);
  const pick = useContext(CardPickContext);
  return (
    <>
      {visual.verdict && <p className="card-band card-verdict">{visual.verdict}</p>}
      <div className="card-band">
        <div className="card-compare-scroll">
          <table
            className="card-compare"
            data-columns={visual.columns.length}
            data-settled={(pick?.sent && pick.chosen.length > 0) || undefined}
          >
            <thead>
              <tr>
                <td />
                {columns.map((column, index) => {
                  const chosen = pick?.chosen.includes(index) ?? false;
                  const body = (
                    <>
                      <Picture
                        item={column}
                        className="card-contender-image"
                        keepSpace={columns.some((other) => other.image)}
                        fallbackText={column.label}
                      />
                      <span className="card-contender-text">
                        <span className="card-title">
                          {column.url && !pick ? (
                            <a
                              href={column.url}
                              target="_blank"
                              rel="noopener noreferrer"
                              referrerPolicy="no-referrer"
                            >
                              {column.label}
                            </a>
                          ) : (
                            column.label
                          )}
                        </span>
                        {column.sub && <span className="card-sub">{column.sub}</span>}
                      </span>
                      {winner === index && <span className="card-pick">Pick</span>}
                      {pick && (
                        <span
                          className="card-radio"
                          data-multiple={pick.multiple || undefined}
                          data-on={chosen || undefined}
                        >
                          {chosen && <Check size={12} aria-hidden="true" />}
                        </span>
                      )}
                    </>
                  );
                  return (
                    <th
                      key={index}
                      scope="col"
                      data-winner={winner === index || undefined}
                      data-chosen={chosen || undefined}
                    >
                      {pick ? (
                        <Choosable index={index} className="card-contender" pick={pick}>
                          {body}
                        </Choosable>
                      ) : (
                        <span className="card-contender">{body}</span>
                      )}
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {visual.rows.map((row, rowIndex) => {
                const largest = Math.max(0, ...(row.amounts ?? []));
                return (
                  <tr key={rowIndex}>
                    <th scope="row">{row.label}</th>
                    {row.values.map((value, index) => (
                      <td
                        key={index}
                        data-best={row.best === index || undefined}
                        data-winner={winner === index || undefined}
                      >
                        <span className="card-cell">
                          {row.best === index && (
                            <Check
                              size={12}
                              className="card-best"
                              aria-label={t('presentation.better')}
                            />
                          )}
                          {value}
                        </span>
                        {row.amounts && largest > 0 && (
                          <span className="card-barline" aria-hidden="true">
                            <i style={{ width: `${(row.amounts[index]! / largest) * 100}%` }} />
                          </span>
                        )}
                      </td>
                    ))}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </>
  );
}

export function Draft({ visual }: { visual: Visual<'draft'> }) {
  const { t } = useTranslation('common');
  const draftStatus = {
    draft: t('presentation.draftNotSent'),
    sent: t('presentation.draftSent'),
    scheduled: t('presentation.draftScheduled'),
  } as const;
  const people: [string, string[] | undefined][] = [
    [t('presentation.draftFrom'), visual.from ? [visual.from] : undefined],
    [t('presentation.draftTo'), visual.to],
    [t('presentation.draftCc'), visual.cc],
  ];
  return (
    <>
      <header className="card-head card-draft-head">
        <strong>{visual.subject || visual.title}</strong>
        <em className="card-status" data-tone={visual.status === 'draft' ? undefined : 'done'}>
          {draftStatus[visual.status]}
          {visual.when ? ` · ${visual.when}` : ''}
        </em>
      </header>
      <div className="card-band">
        <Facts
          items={people.flatMap(([label, values]) =>
            values ? [{ label, value: values.join(', ') }] : [],
          )}
        />
      </div>
      <div className="card-band card-draft-body">{visual.body}</div>
      {visual.attachments && (
        <div className="card-band">
          <Chips tags={visual.attachments} />
        </div>
      )}
      <CardPickSend
        placeholder={t('presentation.askForChange')}
        action={{ label: draftSendLabel, icon: <Send size={14} aria-hidden="true" /> }}
      >
        {visual.open && (
          <a
            className="card-pick-open"
            href={visual.open}
            target="_blank"
            rel="noopener noreferrer"
            referrerPolicy="no-referrer"
          >
            {visual.via ? t('presentation.openIn', { via: visual.via }) : t('taskCard.open')}
            <ExternalLink size={14} aria-hidden="true" />
          </a>
        )}
      </CardPickSend>
    </>
  );
}
