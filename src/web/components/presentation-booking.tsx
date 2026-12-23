import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Collapsible } from '@base-ui/react/collapsible';
import { reviewCount, type Presentation } from '../../shared/presentation';
import { useArtifactDrawer } from './artifact-context';
import { ArrowUpRight, CalendarClock, ChevronDown, ExternalLink, Maximize2 } from '../ui/icons';
import { Toggle, ToggleGroup } from '../ui/ui';
import './presentation-booking.css';

const priceLabel = /price|fare|cost|total|cena|preis|prix|precio|prezzo/i;

function hostOf(url: string) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return null;
  }
}

type BookingVisual = Extract<Presentation, { type: 'booking' }>;
type Venue = Omit<
  BookingVisual,
  'version' | 'type' | 'title' | 'caption' | 'sources' | 'asOf' | 'alternatives'
>;

function VenuePhotos({
  photos,
  name,
  action,
}: {
  photos: NonNullable<Venue['photos']>;
  name: string;
  action?: ReactNode;
}) {
  const { t } = useTranslation('common');
  const drawer = useArtifactDrawer();
  const [active, setActive] = useState(0);
  const [failed, setFailed] = useState<ReadonlySet<string>>(new Set());
  const photo = photos[active]!;
  return (
    <div className="booking-photos">
      <div className="booking-photo-frame">
        {failed.has(photo.artifactId) ? (
          <div className="booking-photo-unavailable" role="status">
            <span>{photo.alt}</span>
            <small>{t('booking.photoUnavailable')}</small>
          </div>
        ) : (
          <button
            className="booking-photo"
            type="button"
            aria-label={t('booking.openPhoto', { name, alt: photo.alt })}
            onClick={(event) =>
              drawer.open(photo.artifactId, {
                element: event.currentTarget,
                keyboard: event.detail === 0,
              })
            }
          >
            <img
              src={`/api/artifacts/${photo.artifactId}`}
              alt={photo.alt}
              loading="lazy"
              onError={() => setFailed((current) => new Set([...current, photo.artifactId]))}
            />
            {!action && (
              <span aria-hidden="true">
                <Maximize2 size={14} />
              </span>
            )}
          </button>
        )}
        {action}
      </div>
      {photos.length > 1 && (
        <ToggleGroup
          className="booking-photo-picker"
          aria-label={t('booking.photosOf', { name })}
          value={[String(active)]}
          onValueChange={([value]) => value && setActive(Number(value))}
        >
          {photos.map((item, index) => (
            <Toggle
              key={`${item.artifactId}-${index}`}
              value={String(index)}
              aria-label={t('booking.photoNumber', { number: index + 1, alt: item.alt })}
            >
              {failed.has(item.artifactId) ? (
                <span>{index + 1}</span>
              ) : (
                <img
                  src={`/api/artifacts/${item.artifactId}`}
                  alt=""
                  loading="lazy"
                  onError={() => setFailed((current) => new Set([...current, item.artifactId]))}
                />
              )}
            </Toggle>
          ))}
        </ToggleGroup>
      )}
    </div>
  );
}

function VenueCard({ venue, action }: { venue: Venue; action?: ReactNode }) {
  const { t } = useTranslation('common');
  const [open, setOpen] = useState(false);
  const hasPhotos = Boolean(venue.photos?.length);
  const first = venue.facts.findIndex((fact) => priceLabel.test(fact.label));
  const price = first > 1 ? first : -1;
  const summary = venue.facts.filter((_, index) => index < 2 || index === price);
  const rest = venue.facts.filter((_, index) => index >= 2 && index !== price);
  const more = rest.length > 0 || Boolean(venue.notes?.length) || Boolean(venue.rating);
  const host = venue.url ? hostOf(venue.url) : null;
  const labels = {
    option: t('booking.notBooked'),
    pending: t('booking.pendingConfirmation'),
    confirmed: t('booking.confirmed'),
    cancelled: t('booking.cancelled'),
  };
  return (
    <Collapsible.Root
      className="booking-summary"
      render={<section aria-label={venue.name} />}
      open={open}
      onOpenChange={setOpen}
    >
      <div className="booking-content">
        <div className="booking-name">
          <div className="booking-title">
            {!hasPhotos && (
              <span className="booking-symbol">
                <CalendarClock size={16} aria-hidden="true" />
                {!venue.url && action}
              </span>
            )}
            <h4>{venue.name}</h4>
          </div>
          <span className={`booking-status is-${venue.status}`}>{labels[venue.status]}</span>
        </div>
        <div className="booking-overview">
          <dl className="booking-facts">
            {summary.map((fact, index) => (
              <div key={index}>
                <dt>{fact.label}</dt>
                <dd>{fact.value}</dd>
              </div>
            ))}
          </dl>
          {venue.photos && venue.photos.length > 0 && (
            <VenuePhotos
              key={JSON.stringify(venue.photos)}
              photos={venue.photos}
              name={venue.name}
              action={!venue.url ? action : undefined}
            />
          )}
        </div>
        {more && (
          <Collapsible.Panel className="booking-details">
            {rest.length > 0 && (
              <dl className="booking-facts">
                {rest.map((fact, index) => (
                  <div key={index}>
                    <dt>{fact.label}</dt>
                    <dd>{fact.value}</dd>
                  </div>
                ))}
              </dl>
            )}
            {venue.rating && <Rating rating={venue.rating} />}
            {venue.notes && venue.notes.length > 0 && (
              <div className="booking-notes">
                <ul aria-label={t('booking.notesAria')}>
                  {venue.notes.map((note, index) => (
                    <li key={index}>{note}</li>
                  ))}
                </ul>
              </div>
            )}
          </Collapsible.Panel>
        )}
        {(venue.url || more) && (
          <div className="booking-actions">
            <div className="booking-buttons">
              {venue.url && (
                <a
                  className="booking-check"
                  href={venue.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  referrerPolicy="no-referrer"
                >
                  {venue.status === 'option'
                    ? host
                      ? t('booking.checkOn', { host })
                      : t('booking.checkSite')
                    : t('travel.viewBooking')}
                  <ArrowUpRight size={16} aria-hidden="true" />
                </a>
              )}
              {more && (
                <Collapsible.Trigger className="booking-more">
                  {open ? t('presentation.hideDetails') : t('booking.seeDetails')}
                  <ChevronDown size={14} aria-hidden="true" />
                </Collapsible.Trigger>
              )}
            </div>
            {venue.url && action}
          </div>
        )}
      </div>
    </Collapsible.Root>
  );
}

function Rating({ rating }: { rating: NonNullable<Venue['rating']> }) {
  const { t } = useTranslation('common');
  return (
    <div className="booking-review">
      <a href={rating.url} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">
        <span className="booking-rating">
          <strong>{rating.value}</strong>
          <span>/{rating.scale}</span>
        </span>
        <span className="booking-rating-source">
          <strong>{rating.sourceLabel}</strong>
          {rating.count !== undefined && <span>{reviewCount(rating.count, t)}</span>}
        </span>
        <ExternalLink size={14} aria-hidden="true" />
      </a>
      {rating.summary && <p className="booking-review-summary">{rating.summary}</p>}
    </div>
  );
}

export function Booking({ visual, action }: { visual: BookingVisual; action?: ReactNode }) {
  return (
    <div className={`booking-venues${visual.alternatives?.length ? ' is-comparison' : ''}`}>
      {[visual, ...(visual.alternatives ?? [])].map((venue, index) => (
        <VenueCard key={index} venue={venue} action={index === 0 ? action : undefined} />
      ))}
    </div>
  );
}
