import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { Presentation } from '../../shared/presentation';
import { AlertCircle, ArrowRight, Check, ChevronDown, ExternalLink, Plane } from '../ui/icons';
import { Tooltip } from '../ui/tooltip';
import { Toggle, ToggleGroup } from '../ui/ui';
import './presentation-travel.css';

type FlightsVisual = Extract<Presentation, { type: 'flights' }>;
type SeatsVisual = Extract<Presentation, { type: 'seats' }>;
type Journey = FlightsVisual['options'][number]['journeys'][number];

function FlightAirport({
  point,
  compact = false,
  showDate = true,
}: {
  point: Journey['segments'][number]['departure'];
  compact?: boolean;
  showDate?: boolean;
}) {
  const { t } = useTranslation('common');
  return (
    <div className="flight-airport">
      <strong>{point.time}</strong>
      <span className="flight-airport-code">{point.airport}</span>
      {showDate && point.date && <span className="flight-airport-date">{point.date}</span>}
      {!compact && point.terminal && (
        <span>{t('travel.terminal', { terminal: point.terminal })}</span>
      )}
      {!compact && point.timeZone && <small>{point.timeZone}</small>}
    </div>
  );
}

function JourneyStops({ journey }: { journey: Journey }) {
  const { t } = useTranslation('common');
  const stops = journey.segments.flatMap((segment, index) => [
    ...(segment.technicalStops ?? []).map((stop) => ({
      airport: stop.airport,
      duration: stop.duration,
      type: t('travel.technicalStop'),
    })),
    ...(segment.connectionAfter
      ? [
          {
            airport:
              segment.arrival.airport === journey.segments[index + 1]!.departure.airport
                ? segment.arrival.airport
                : `${segment.arrival.airport} → ${journey.segments[index + 1]!.departure.airport}`,
            duration: segment.connectionAfter.duration,
            type:
              segment.connectionAfter.airportChange === 'yes'
                ? t('travel.airportChange')
                : t('travel.connection'),
          },
        ]
      : []),
  ]);
  if (!stops.length) return null;
  return (
    <ul
      className="flight-summary-stops"
      aria-label={t('travel.journeyStopsAria', { label: journey.label })}
    >
      {stops.map((stop, index) => (
        <li key={index}>
          <span>{stop.type}</span>
          <strong>{stop.airport}</strong>
          {stop.duration && <span>{stop.duration}</span>}
        </li>
      ))}
    </ul>
  );
}

export function Flights({ visual, action }: { visual: FlightsVisual; action?: ReactNode }) {
  const { t } = useTranslation('common');
  return (
    <div className="flight-options">
      {visual.options.map((flight, optionIndex) => {
        const booked = flight.status === 'booked';
        const bookingUnknown = flight.status === 'unknown';
        const airlines = [
          ...new Set(
            flight.journeys.flatMap((journey) =>
              journey.segments.map((segment) => segment.airline),
            ),
          ),
        ].join(' + ');
        const warnings = [
          ...new Set(
            flight.journeys.flatMap((journey) =>
              journey.segments.flatMap((segment, index) => {
                const connection = segment.connectionAfter;
                return connection
                  ? [
                      connection.airportChange === 'yes'
                        ? t('travel.airportChangeDetail', {
                            from: segment.arrival.airport,
                            to: journey.segments[index + 1]!.departure.airport,
                          })
                        : undefined,
                      connection.selfTransfer === 'yes' ? t('travel.selfTransfer') : undefined,
                    ].filter((value): value is string => Boolean(value))
                  : [];
              }),
            ),
          ),
        ];
        const hasDetails = Boolean(
          flight.label ||
          flight.bookingReference ||
          flight.baggage ||
          flight.url ||
          visual.asOf ||
          visual.sources.length ||
          flight.journeys.some((journey) =>
            journey.segments.some(
              (segment) =>
                segment.departure.terminal ||
                segment.arrival.terminal ||
                segment.departure.timeZone ||
                segment.arrival.timeZone ||
                segment.operatedBy ||
                segment.aircraft ||
                segment.cabin ||
                segment.connectionAfter ||
                segment.technicalStops?.length,
            ),
          ),
        );
        return (
          <article
            className={`flight-option${flight.recommended && !booked && !bookingUnknown ? ' is-recommended' : ''}`}
            key={flight.id}
            aria-label={airlines}
          >
            <div className="flight-overview">
              <div className="flight-topline">
                <span className="flight-airline">
                  <span className="flight-airline-symbol">
                    <Plane size={16} aria-hidden="true" />
                    {!hasDetails && optionIndex === 0 && action}
                  </span>
                  <span>{airlines}</span>
                </span>
                <div className="flight-summary-meta">
                  {booked || bookingUnknown ? (
                    <span className="flight-status">
                      {booked && <Check size={12} aria-hidden="true" />}
                      {booked ? t('travel.booked') : t('travel.bookingUnknown')}
                    </span>
                  ) : (
                    flight.recommended && (
                      <span className="presentation-tag">{t('travel.recommended')}</span>
                    )
                  )}
                  {flight.price && <span className="flight-price">{flight.price}</span>}
                </div>
              </div>
              {flight.journeys.map((journey) => {
                const departure = journey.segments[0]!.departure;
                const arrival = journey.segments.at(-1)!.arrival;
                const duration =
                  journey.duration ??
                  (journey.segments.length === 1 ? journey.segments[0]!.duration : undefined);
                const nonstop =
                  journey.segments.length === 1 &&
                  journey.segments[0]!.technicalStops?.length === 0;
                const flightNumbers = journey.segments
                  .map((segment) => segment.flightNumber)
                  .filter(Boolean)
                  .join(' · ');
                return (
                  <div className="flight-summary-journey" key={journey.id}>
                    <div className="flight-journey-heading">
                      <span className="flight-journey-date">
                        <span>{journey.label}</span>
                        {departure.date && <strong>{departure.date}</strong>}
                      </span>
                      {flightNumbers && <span className="flight-numbers">{flightNumbers}</span>}
                    </div>
                    <div className="flight-route">
                      <FlightAirport point={departure} compact showDate={false} />
                      <div className="flight-journey">
                        <span className="flight-track" aria-hidden="true">
                          <i />
                          <Plane size={16} />
                          <i />
                        </span>
                        {duration && <span>{duration}</span>}
                        {nonstop && <span>{t('travel.nonstop')}</span>}
                      </div>
                      <FlightAirport
                        point={arrival}
                        compact
                        showDate={arrival.date !== departure.date}
                      />
                    </div>
                    <JourneyStops journey={journey} />
                  </div>
                );
              })}
              {warnings.length > 0 && (
                <div className="flight-warnings">
                  <AlertCircle size={15} aria-hidden="true" />
                  <span>{warnings.join(' · ')}</span>
                </div>
              )}
            </div>
            {hasDetails && (
              <div className="flight-actions">
                <details className="flight-disclosure">
                  <summary className="flight-details-toggle">
                    <span className="flight-toggle-closed">{t('travel.details')}</span>
                    <span className="flight-toggle-open">{t('presentation.hideDetails')}</span>
                    <ChevronDown size={16} aria-hidden="true" />
                  </summary>
                  <div className="flight-details">
                    {flight.label && <p className="flight-description">{flight.label}</p>}
                    {(flight.bookingReference || flight.baggage) && (
                      <dl className="flight-facts">
                        {flight.bookingReference && (
                          <div>
                            <dt>{t('travel.bookingReference')}</dt>
                            <dd>{flight.bookingReference}</dd>
                          </div>
                        )}
                        {flight.baggage && (
                          <div>
                            <dt>{t('travel.baggage')}</dt>
                            <dd>{flight.baggage}</dd>
                          </div>
                        )}
                      </dl>
                    )}
                    {flight.journeys
                      .filter(
                        (journey) =>
                          journey.segments.length > 1 ||
                          journey.segments.some(
                            (segment) =>
                              segment.departure.terminal ||
                              segment.arrival.terminal ||
                              segment.departure.timeZone ||
                              segment.arrival.timeZone ||
                              segment.operatedBy ||
                              segment.aircraft ||
                              segment.cabin ||
                              segment.technicalStops?.length,
                          ),
                      )
                      .map((journey) => (
                        <section
                          className="flight-itinerary"
                          key={journey.id}
                          aria-label={journey.label}
                        >
                          <h4>{journey.label}</h4>
                          <ol className="flight-segments">
                            {journey.segments.map((segment, index) => (
                              <li key={index}>
                                {journey.segments.length > 1 && (
                                  <div className="flight-segment-heading">
                                    <strong>
                                      {[segment.airline, segment.flightNumber]
                                        .filter(Boolean)
                                        .join(' · ')}
                                    </strong>
                                    {segment.duration && <span>{segment.duration}</span>}
                                  </div>
                                )}
                                {segment.operatedBy && (
                                  <p className="flight-segment-meta">
                                    Operated by {segment.operatedBy}
                                  </p>
                                )}
                                {journey.segments.length > 1 ? (
                                  <div className="flight-segment-route">
                                    <FlightAirport point={segment.departure} />
                                    <ArrowRight size={16} aria-hidden="true" />
                                    <FlightAirport point={segment.arrival} />
                                  </div>
                                ) : (
                                  <dl className="flight-facts flight-endpoints">
                                    {(['departure', 'arrival'] as const).map((end) => {
                                      const point = segment[end];
                                      if (!point.terminal && !point.timeZone) return null;
                                      return (
                                        <div key={end}>
                                          <dt>{end === 'departure' ? 'Departure' : 'Arrival'}</dt>
                                          <dd>
                                            {point.terminal && (
                                              <span>Terminal {point.terminal}</span>
                                            )}
                                            {point.timeZone && <span>{point.timeZone}</span>}
                                          </dd>
                                        </div>
                                      );
                                    })}
                                  </dl>
                                )}
                                {(segment.aircraft || segment.cabin) && (
                                  <p className="flight-segment-meta">
                                    {[segment.aircraft, segment.cabin].filter(Boolean).join(' · ')}
                                  </p>
                                )}
                                {segment.technicalStops?.map((stop, stopIndex) => (
                                  <div className="flight-stop" key={stopIndex}>
                                    <strong>Technical stop · {stop.airport}</strong>
                                    {stop.duration && <span>{stop.duration}</span>}
                                    {stop.details && <p>{stop.details}</p>}
                                  </div>
                                ))}
                                {segment.connectionAfter && (
                                  <div
                                    className={`flight-connection${segment.connectionAfter.airportChange === 'yes' || segment.connectionAfter.selfTransfer === 'yes' ? ' has-risk' : ''}`}
                                  >
                                    <strong>
                                      Connection · {segment.arrival.airport}
                                      {segment.arrival.airport !==
                                        journey.segments[index + 1]!.departure.airport &&
                                        ` → ${journey.segments[index + 1]!.departure.airport}`}
                                    </strong>
                                    {segment.connectionAfter.duration && (
                                      <span>{segment.connectionAfter.duration}</span>
                                    )}
                                    {segment.connectionAfter.airportChange === 'yes' && (
                                      <p>{t('travel.airportChange')}</p>
                                    )}
                                    {segment.connectionAfter.selfTransfer === 'yes' && (
                                      <p>{t('travel.selfTransfer')}</p>
                                    )}
                                    {(segment.connectionAfter.airportChange === 'unknown' ||
                                      segment.connectionAfter.selfTransfer === 'unknown') && (
                                      <p>{t('travel.transferUnconfirmed')}</p>
                                    )}
                                    {segment.connectionAfter.details && (
                                      <p>{segment.connectionAfter.details}</p>
                                    )}
                                  </div>
                                )}
                              </li>
                            ))}
                          </ol>
                        </section>
                      ))}
                    {flight.url && (
                      <a
                        className="flight-source-link"
                        href={flight.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        referrerPolicy="no-referrer"
                      >
                        {booked ? t('travel.viewBooking') : t('travel.viewFlight')}{' '}
                        <ExternalLink size={14} aria-hidden="true" />
                      </a>
                    )}
                    {(visual.asOf || visual.sources.length > 0) && (
                      <div className="flight-evidence">
                        {visual.asOf && (
                          <span>{t('presentation.asOf', { date: visual.asOf })}</span>
                        )}
                        {visual.sources.length > 0 && (
                          <div className="flight-sources" aria-label={t('presentation.sources')}>
                            {visual.sources.map((source, index) => (
                              <a
                                key={index}
                                href={source.url}
                                target="_blank"
                                rel="noopener noreferrer"
                                referrerPolicy="no-referrer"
                              >
                                {source.label} <ExternalLink size={12} aria-hidden="true" />
                              </a>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </details>
                {optionIndex === 0 && action}
              </div>
            )}
          </article>
        );
      })}
    </div>
  );
}

export function Seats({ visual }: { visual: SeatsVisual }) {
  const { t } = useTranslation('common');
  const seats = visual.sections.flatMap((section) =>
    section.rows.flatMap((row) =>
      row.groups.flatMap((group) => group.flatMap((seat) => (seat ? [{ seat, section }] : []))),
    ),
  );
  const noted = seats.filter(({ seat }) => seat.note);
  const notes = new Set(noted.map(({ seat }) => seat.note));
  const sharedNote = notes.size === 1 ? [...notes][0]! : undefined;
  const opening = noted[0] ?? seats[0]!;
  const [selected, setSelected] = useState(
    visual.recommended ?? {
      sectionId: opening.section.id,
      seatLabel: opening.seat.label,
    },
  );
  const [sectionFilter, setSectionFilter] = useState<string | null>(
    visual.recommended?.sectionId ?? null,
  );
  const current = seats.find(
    ({ seat, section }) => section.id === selected.sectionId && seat.label === selected.seatLabel,
  )!;
  const recommended =
    visual.recommended?.sectionId === current.section.id &&
    visual.recommended.seatLabel === current.seat.label;
  const detailId = useId();
  const sectionId = useId();
  const planId = useId();
  const planRef = useRef<HTMLDivElement>(null);
  const shown = visual.sections.filter(
    (section) => sectionFilter === null || section.id === sectionFilter,
  );
  const statuses = new Set(seats.map(({ seat }) => seat.status));
  useEffect(() => {
    const plan = planRef.current;
    const seat = plan?.querySelector<HTMLButtonElement>('.seat[aria-pressed="true"]');
    if (!plan || !seat) return;
    const viewport = plan.getBoundingClientRect();
    const target = seat.getBoundingClientRect();
    if (target.top < viewport.top) plan.scrollTop += target.top - viewport.top - 16;
    else if (target.bottom > viewport.bottom)
      plan.scrollTop += target.bottom - viewport.bottom + 16;
    if (target.left < viewport.left) plan.scrollLeft += target.left - viewport.left - 16;
    else if (target.right > viewport.right) plan.scrollLeft += target.right - viewport.right + 16;
  }, [sectionFilter, selected]);
  function showSection(id: string | null) {
    setSectionFilter(id);
    if (id && id !== selected.sectionId) {
      const next =
        seats.find(
          ({ section, seat }) =>
            section.id === id &&
            section.id === visual.recommended?.sectionId &&
            seat.label === visual.recommended.seatLabel,
        ) ??
        noted.find(({ section }) => section.id === id) ??
        seats.find(({ section }) => section.id === id)!;
      setSelected({ sectionId: id, seatLabel: next.seat.label });
    }
  }
  return (
    <>
      <div className="seat-context">
        <div>
          <Plane size={18} aria-hidden="true" />
          <strong>{visual.aircraft || t('travel.seatPlan')}</strong>
        </div>
        {visual.flight && <p>{visual.flight}</p>}
      </div>
      <p className="seat-coverage">
        {visual.coverage
          ? `${t({ 'full-aircraft': 'travel.coverageFull', cabin: 'travel.coverageCabin', selection: 'travel.coverageSelection' }[visual.coverage.scope])} · ${visual.coverage.description}`
          : t('travel.coverageNote')}
      </p>
      {visual.sections.length > 1 && (
        <ToggleGroup
          className="seat-section-controls"
          aria-label={t('travel.cabinDeck')}
          aria-controls={planId}
          value={[sectionFilter ?? planId]}
          onValueChange={([value = sectionFilter ?? planId]) =>
            showSection(value === planId ? null : value)
          }
        >
          <Toggle value={planId} aria-controls={planId}>
            All sections
          </Toggle>
          {visual.sections.map((section) => (
            <Toggle key={section.id} value={section.id} aria-controls={planId}>
              <span>{section.name}</span>
              {section.deck && <small>{section.deck}</small>}
            </Toggle>
          ))}
        </ToggleGroup>
      )}
      <div className="seat-legend">
        {(['available', 'unavailable', 'unknown'] as const)
          .filter((status) => statuses.has(status))
          .map((status) => (
            <span key={status}>
              <i className={`is-${status}`} />
              {status === 'available'
                ? t('travel.available')
                : status === 'unavailable'
                  ? t('travel.unavailable')
                  : t('travel.statusUnknown')}
            </span>
          ))}
        {noted.length > 0 && (
          <span>
            <i className="has-note" />
            {sharedNote && sharedNote.length <= 60 ? sharedNote : t('travel.hasNote')}
          </span>
        )}
      </div>
      <div className="seat-layout">
        <div
          className="seat-plan-scroll"
          id={planId}
          ref={planRef}
          tabIndex={0}
          role="region"
          aria-label={t('travel.seatPlan')}
        >
          <div className="seat-plan">
            {shown.map((section, index) => (
              <section
                className="seat-section"
                key={section.id}
                aria-labelledby={`${sectionId}-${index}`}
              >
                <header className="seat-section-header">
                  <h4 id={`${sectionId}-${index}`}>{section.name}</h4>
                  {section.deck && <span>{section.deck}</span>}
                </header>
                <div className="seat-rows">
                  {section.rows.map((row) => (
                    <div
                      className="seat-row"
                      key={row.label}
                      role="group"
                      aria-label={t('travel.rowAria', { label: row.label })}
                    >
                      <span className="seat-row-label" aria-hidden="true">
                        {row.label}
                      </span>
                      <div className="seat-row-groups">
                        {row.groups.map((group, groupIndex) => (
                          <div
                            className="seat-group"
                            key={groupIndex}
                            role="group"
                            aria-label={t('travel.seatGroupAria', {
                              number: groupIndex + 1,
                              total: row.groups.length,
                            })}
                          >
                            {group.map((item, index) => {
                              if (!item)
                                return (
                                  <span className="seat-empty" key={index} aria-hidden="true" />
                                );
                              const active =
                                selected.sectionId === section.id &&
                                selected.seatLabel === item.label;
                              const suggested =
                                visual.recommended?.sectionId === section.id &&
                                visual.recommended.seatLabel === item.label;
                              return (
                                <Tooltip key={item.label} content={item.label}>
                                  <button
                                    type="button"
                                    className={`seat is-${item.status}${suggested ? ' is-recommended' : ''}${item.note ? ' has-note' : ''}`}
                                    aria-label={t('travel.seatAria', {
                                      label: item.label,
                                      status: t(
                                        item.status === 'available'
                                          ? 'travel.available'
                                          : item.status === 'unavailable'
                                            ? 'travel.unavailable'
                                            : 'travel.statusUnknown',
                                      ),
                                      section: section.name,
                                      deck: section.deck
                                        ? t('travel.seatDeck', { deck: section.deck })
                                        : '',
                                      recommended: suggested ? t('travel.seatRecommended') : '',
                                      note: item.note
                                        ? t('travel.seatNote', { note: item.note })
                                        : '',
                                    })}
                                    aria-pressed={active}
                                    aria-describedby={active ? detailId : undefined}
                                    onClick={() =>
                                      setSelected({ sectionId: section.id, seatLabel: item.label })
                                    }
                                  >
                                    <span className="seat-label">{item.label}</span>
                                    {active && (
                                      <Check
                                        className="seat-selection-check"
                                        size={10}
                                        aria-hidden="true"
                                      />
                                    )}
                                  </button>
                                </Tooltip>
                              );
                            })}
                          </div>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            ))}
          </div>
        </div>
        <div className="seat-inspector" id={detailId} aria-live="polite" aria-atomic="true">
          <strong className="seat-number">{current.seat.label}</strong>
          <div className="seat-inspector-facts">
            <span className="seat-location">
              {recommended ? t('travel.recommended') : t('travel.selected')} ·{' '}
              {current.section.name}
              {current.section.deck ? ` · ${current.section.deck}` : ''}
            </span>
            <span className={`seat-status is-${current.seat.status}`}>
              {current.seat.status === 'unknown'
                ? t('travel.availabilityUnknown')
                : current.seat.status === 'available'
                  ? t('travel.availableInSource')
                  : t('travel.unavailableInSource')}
            </span>
            {current.seat.price && <strong className="seat-price">{current.seat.price}</strong>}
            {current.seat.note && <p>{current.seat.note}</p>}
          </div>
          <p className="presentation-footnote">{t('travel.nothingReserved')}</p>
        </div>
      </div>
    </>
  );
}
