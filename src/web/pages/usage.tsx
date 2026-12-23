import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Collapsible } from '@base-ui/react/collapsible';
import { NumberField } from '@base-ui/react/number-field';
import {
  ArrowLeft,
  CalendarClock,
  ChevronRight,
  Download,
  LoaderCircle,
  MessageCircle,
  PenLine,
  ScanSearch,
  Undo2,
  Zap,
} from '../ui/icons';
import {
  becauseText,
  type TrustEntry,
  type TrustPage,
  type TrustSource,
  type TrustStep,
  type TrustView,
  trustStepPage as stepPage,
} from '../../shared/trust';
import { modelSource, type ModelsResponse } from '../../shared/models';
import type { VaultActivity, VaultActivityEntry, VaultListEntry } from '../../shared/contracts';
import { usePageData } from '../hooks/use-page-data';
import { api, errorMessage } from '../lib/api';
import { navigate } from '../lib/navigation';
import {
  browserDateFormat,
  dayKey,
  formatDayLabel,
  formatNumber,
  formatTime,
  useBrowserDateFormat,
  useDateFormat,
  type DateFormat,
} from '../lib/date-format';
import { SettingRow } from '../ui/setting-row';
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
  Loading,
  Notice,
} from '../ui/ui';
import { VaultUse } from '../components/vault-activity';
import { money } from '../lib/money';
import { WorkspaceCommandDialog, WorkspaceCommandLine } from '../components/workspace-command';
import '../components/account-region.css';
import './usage.css';
import '../components/vault-details.css';

const day = 86_400_000;
const sources: Record<TrustSource, { icon: typeof Zap; labelKey: string | null }> = {
  chat: { icon: MessageCircle, labelKey: null },
  task: { icon: MessageCircle, labelKey: 'usage.sourceTask' },
  started: { icon: ScanSearch, labelKey: 'usage.sourceStarted' },
  schedule: { icon: CalendarClock, labelKey: 'usage.sourceSchedule' },
  event: { icon: Zap, labelKey: null },
  check: { icon: ScanSearch, labelKey: 'usage.sourceCheck' },
  resume: { icon: Undo2, labelKey: null },
};

function date(ms: number, format: DateFormat, month: 'long' | 'short' = 'long') {
  return new Date(ms).toLocaleDateString(format.locale, {
    day: 'numeric',
    month,
    timeZone: format.timeZone,
  });
}

function useMonthFormat(month: TrustView['month']) {
  const format = useDateFormat();
  return month.timeZone ? browserDateFormat(format, month.timeZone) : format;
}

const centsFormat = new Intl.NumberFormat('en-US', {
  maximumFractionDigits: 2,
  useGrouping: false,
});
const cents = (value: number) => Number(centsFormat.format(value));

function SpendingBar({ month, limit }: { month: TrustView['month']; limit: number | undefined }) {
  const { t: tSettings } = useTranslation('settings');
  const total = Math.max(month.spentUsd, limit ?? 0);
  const requestsUsd =
    cents(cents(month.spentUsd) - cents(month.proactiveUsd)) ||
    Number((month.spentUsd - month.proactiveUsd).toFixed(6));
  const parts = [
    {
      kind: 'requests',
      label: 'Your requests and schedules',
      usd: Math.max(requestsUsd, 0),
    },
    { kind: 'proactive', label: tSettings('preparation.label'), usd: month.proactiveUsd },
  ];
  return (
    <>
      <div className="usage-bar" aria-hidden="true">
        {parts.map(
          ({ kind, usd }) =>
            usd > 0 && (
              <span key={kind} data-kind={kind} style={{ width: `${(usd / total) * 100}%` }} />
            ),
        )}
      </div>
      <dl className="usage-parts">
        {parts.map(({ kind, label, usd }) => (
          <div key={kind} data-kind={kind}>
            <dt>{label}</dt>
            <dd>{money(usd)}</dd>
          </div>
        ))}
      </dl>
    </>
  );
}

function Month({ view, children }: { view: TrustView; children: ReactNode }) {
  const { t } = useTranslation('common');
  const { month, limit } = view;
  const id = useId();
  const format = useMonthFormat(month);
  const name = new Date(month.start).toLocaleDateString(format.locale, {
    month: 'long',
    timeZone: format.timeZone,
  });
  const lastDay = date(Date.parse(month.start) + (month.days - 0.5) * day, format, 'short');
  const pace = month.spentUsd / Math.max(month.elapsedDays, 1);
  const crossing =
    limit && !limit.reached && month.forecastUsd > limit.monthlyUsd && pace > 0
      ? date(
          Date.parse(month.start) +
            (month.elapsedDays + (limit.monthlyUsd - month.spentUsd) / pace) * day,
          format,
          'short',
        )
      : undefined;
  const notes = [
    month.planUsd > 0
      ? t(month.spentUsd > 0 ? 'usage.planCoveredMore' : 'usage.planCovered', {
          cost: money(month.planUsd),
        })
      : month.planUsage && t('usage.planUsageSeparate'),
    month.unpriced &&
      'Doesn’t include usage Nod can’t price. Your provider may still charge for it.',
  ].filter((note): note is string => Boolean(note));
  return (
    <section
      className="account-region usage-overview"
      aria-labelledby={`${id}-month`}
      data-analytics-private
    >
      <h3 id={`${id}-month`}>{name}</h3>
      <div className="usage-spending">
        <div className="usage-summary">
          <p className="usage-total">
            <strong>{money(month.spentUsd)}</strong>{' '}
            {limit ? `${t('usage.ofWord')} ${money(limit.monthlyUsd)}` : 'spent'}
          </p>
          {month.spentUsd > 0 && (
            <p className={crossing ? 'usage-forecast is-over' : 'usage-forecast'}>
              {money(month.forecastUsd)} projected by {lastDay}
              {crossing && `, reaching your limit around ${crossing}`}
            </p>
          )}
        </div>
        {month.spentUsd > 0 && <SpendingBar month={month} limit={limit?.monthlyUsd} />}
        {notes.map((note) => (
          <p key={note} className="field-hint">
            {note}
          </p>
        ))}
      </div>
      {children}
    </section>
  );
}

const limitFormat = { maximumFractionDigits: 2, useGrouping: false };

type Limit = {
  setting: 'monthlyUsd' | 'preparationUsd';
  label: string;
  description: string;
  saved: number | null;
  optional?: boolean;
};

function LimitForm({
  limit: { setting, label, description, saved, optional },
  busy,
  onBusy,
  onSaved,
  onClose,
}: {
  limit: Limit;
  busy: boolean;
  onBusy(busy: boolean): void;
  onSaved(): Promise<unknown>;
  onClose(): void;
}) {
  const { t } = useTranslation('common');
  const [draft, setDraft] = useState(saved);
  const [error, setError] = useState('');
  async function save(value: number | null) {
    if (busy) return;
    onBusy(true);
    setError('');
    try {
      await api('/api/trust/limit', { method: 'PUT', body: JSON.stringify({ [setting]: value }) });
      await onSaved();
      onClose();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      onBusy(false);
    }
  }
  function submit() {
    if (draft === null || draft < 1) setError(t('usage.limitMin'));
    else void save(draft);
  }
  return (
    <>
      <DialogTitle>{label}</DialogTitle>
      <DialogDescription>{description}</DialogDescription>
      <form
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <div className="usage-limit">
          <span aria-hidden="true">$</span>
          <NumberField.Root
            className="usage-limit-field"
            value={draft}
            onValueChange={(next) => {
              setDraft(next);
              setError('');
            }}
            min={1}
            allowOutOfRange
            step={0.01}
            format={limitFormat}
            disabled={busy}
          >
            <NumberField.Input
              className="input"
              inputMode="decimal"
              aria-label={`${label} in US dollars`}
              aria-invalid={error ? true : undefined}
            />
          </NumberField.Root>
        </div>
        {error && <Notice>{error}</Notice>}
        <div className="usage-limit-actions">
          {optional && saved !== null && (
            <Button type="button" variant="ghost" disabled={busy} onClick={() => void save(null)}>
              Remove limit
            </Button>
          )}
          <Button type="button" variant="secondary" disabled={busy} onClick={onClose}>
            {t('cancel')}
          </Button>
          <Button type="submit" disabled={busy}>
            {busy ? t('saving') : t('save')}
          </Button>
        </div>
      </form>
    </>
  );
}

function LimitRow({ limit, onSaved }: { limit: Limit; onSaved(): Promise<unknown> }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const { label, description, saved } = limit;
  const amount = saved === null ? 'No limit' : money(saved);
  return (
    <SettingRow compact label={label} description={description}>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!busy) setOpen(next);
        }}
      >
        <DialogTrigger
          render={<Button type="button" variant="ghost" size="sm" className="usage-limit-value" />}
          aria-label={`Edit ${label.toLowerCase()}: ${amount}`}
        >
          {amount}
          <PenLine size={16} aria-hidden="true" />
        </DialogTrigger>
        <DialogContent className="usage-limit-dialog">
          <LimitForm
            limit={limit}
            busy={busy}
            onBusy={setBusy}
            onSaved={onSaved}
            onClose={() => setOpen(false)}
          />
        </DialogContent>
      </Dialog>
    </SettingRow>
  );
}

function UsageOverview({
  view,
  plan,
  onSaved,
  onHistory,
}: {
  view: TrustView;
  plan?: string;
  onSaved(): Promise<unknown>;
  onHistory(): void;
}) {
  const { t } = useTranslation('common');
  const { t: tSettings } = useTranslation('settings');
  const { month, limit, preparation } = view;
  const id = useId();
  const format = useMonthFormat(month);
  const resets = date(Date.parse(month.start) + month.days * day + day / 2, format);
  const history = (
    <button type="button" className="usage-history-open" onClick={onHistory}>
      Spending history
      <ChevronRight size={16} aria-hidden="true" />
    </button>
  );
  return (
    <>
      {limit?.reached && (
        <Notice kind="info">
          {plan ? t('usage.planLimitNotice') : t('usage.limitReached', { when: resets })}
        </Notice>
      )}
      {plan ? (
        <section className="account-region">
          <SettingRow label={plan} description="Your usage comes from this plan." />
          {history}
        </section>
      ) : (
        <Month view={view}>{history}</Month>
      )}
      {(!plan || preparation) && (
        <section className="account-region" aria-labelledby={`${id}-limits`}>
          <h3 id={`${id}-limits`}>Limits</h3>
          {!plan && (
            <LimitRow
              limit={{
                setting: 'monthlyUsd',
                label: t('usage.monthlyLimitLabel'),
                description: `Covers all paid usage. New requests pause at this limit until ${resets}.`,
                saved: limit?.monthlyUsd ?? null,
                optional: true,
              }}
              onSaved={onSaved}
            />
          )}
          {preparation && (
            <LimitRow
              limit={{
                setting: 'preparationUsd',
                label: tSettings('preparation.label'),
                description: [
                  'Covers checking your email and apps for changes and preparing useful work before you ask.',
                  !plan && limit && 'Part of your monthly limit.',
                  (plan || Math.abs(preparation.spentUsd - month.proactiveUsd) >= 0.005) &&
                    `${money(preparation.spentUsd)} used this month, counting plan usage at API prices.`,
                  preparation.exhausted
                    ? `Paused until ${resets}.`
                    : preparation.reached &&
                      `Some work is paused until ${resets} because it doesn’t fit what’s left.`,
                  preparation.reservedUsd &&
                    t('usage.prepHeld', { cost: money(preparation.reservedUsd) }),
                ]
                  .filter(Boolean)
                  .join(' '),
                saved: preparation.monthlyUsd,
              }}
              onSaved={onSaved}
            />
          )}
        </section>
      )}
    </>
  );
}

type StepPage = { steps: TrustStep[]; total: number };
const stepHeight = 26;
const stepOverscan = 30;

function StepLine({
  step,
  showCosts,
  format,
  onCommand,
}: {
  step: TrustStep;
  showCosts: boolean;
  format: DateFormat;
  onCommand(id: string): void;
}) {
  const { t } = useTranslation('common');
  const text = [step.title, step.detail, step.because && becauseText(step.because, t)]
    .filter(Boolean)
    .join(' · ');
  return (
    <>
      <time dateTime={step.at}>{formatTime(step.at, format, { seconds: true })}</time>
      {step.command ? (
        <WorkspaceCommandLine command={step.command} onOpen={() => onCommand(step.command!.id)} />
      ) : (
        <span className="usage-log-text" title={text}>
          <b>{step.title}</b>
          {step.detail && <span> · {step.detail}</span>}
          {step.because && <small> · {becauseText(step.because, t)}</small>}
        </span>
      )}
      {showCosts && step.costUsd !== undefined && (
        <span className="usage-log-cost">{money(step.costUsd)}</span>
      )}
    </>
  );
}

function TrustLog({
  entry,
  showCosts,
  format,
}: {
  entry: TrustEntry;
  showCosts: boolean;
  format: DateFormat;
}) {
  const { t } = useTranslation('common');
  const path = `/api/trust/entries/${entry.id}/steps`;
  const first = usePageData<StepPage>(path);
  const total = first.data?.total ?? 0;
  const [pages, setPages] = useState<Map<number, TrustStep[]>>(() => new Map());
  const [range, setRange] = useState<[number, number]>([0, stepOverscan * 2]);
  const [error, setError] = useState('');
  const [commandId, setCommandId] = useState<string | null>(null);
  const loading = useRef(new Map<number, AbortController>());
  const list = useRef<HTMLOListElement>(null);
  useEffect(() => {
    const pending = loading.current;
    for (const controller of pending.values()) controller.abort();
    pending.clear();
    setPages((current) => (current.size ? new Map() : current));
    return () => {
      for (const controller of pending.values()) controller.abort();
      pending.clear();
    };
  }, [first.data]);
  useEffect(() => {
    const target = list.current;
    if (!target || !total) return;
    const scroller = target.closest<HTMLElement>('.settings-scroll');
    let frame = 0;
    const measure = () => {
      frame = 0;
      const box = target.getBoundingClientRect();
      const view = scroller?.getBoundingClientRect() ?? { top: 0, bottom: window.innerHeight };
      const start = Math.min(
        total,
        Math.max(0, Math.floor((view.top - box.top) / stepHeight) - stepOverscan),
      );
      const end = Math.min(total, Math.ceil((view.bottom - box.top) / stepHeight) + stepOverscan);
      setRange((current) =>
        current[0] === start && current[1] === end ? current : [start, Math.max(start, end)],
      );
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(measure);
    };
    measure();
    const source = scroller ?? window;
    source.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule);
    return () => {
      cancelAnimationFrame(frame);
      source.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
    };
  }, [total]);
  useEffect(() => {
    if (!total || error) return;
    const from = Math.floor(range[0] / stepPage);
    const to = Math.floor(Math.max(range[1] - 1, 0) / stepPage);
    for (let page = Math.max(from, 1); page <= to; page++) {
      if (pages.has(page) || loading.current.has(page)) continue;
      const controller = new AbortController();
      loading.current.set(page, controller);
      api<StepPage>(`${path}?offset=${page * stepPage}`, { signal: controller.signal })
        .then(
          (result) => {
            if (!controller.signal.aborted)
              setPages((current) => new Map(current).set(page, result.steps));
          },
          (cause) => {
            if (!controller.signal.aborted) setError(errorMessage(cause));
          },
        )
        .finally(() => {
          if (loading.current.get(page) === controller) loading.current.delete(page);
        });
    }
  }, [error, first.data, pages, path, range, total]);
  const stepAt = (index: number) =>
    index < stepPage
      ? first.data?.steps[index]
      : pages.get(Math.floor(index / stepPage))?.[index % stepPage];
  return (
    <div className="usage-log">
      {first.error ? (
        <Notice>{first.error}</Notice>
      ) : !first.data ? (
        <Loading label={t('usage.openingLog')} />
      ) : !total ? (
        <p className="statement-empty">{t('usage.noSteps')}</p>
      ) : (
        <ol ref={list} className="usage-log-rows" style={{ height: total * stepHeight }}>
          {Array.from(
            { length: Math.max(0, Math.min(range[1], total) - range[0]) },
            (_, offset) => {
              const index = range[0] + offset;
              const step = stepAt(index);
              return (
                <li
                  key={index}
                  aria-setsize={total}
                  aria-posinset={index + 1}
                  style={{ transform: `translateY(${index * stepHeight}px)` }}
                  data-kind={step?.kind}
                  data-helper={step?.helper ? 'true' : undefined}
                  className={step?.failed ? 'is-failed' : undefined}
                >
                  {step ? (
                    <StepLine
                      step={step}
                      showCosts={showCosts}
                      format={format}
                      onCommand={setCommandId}
                    />
                  ) : (
                    <span className="usage-log-pending" aria-label={t('loading')} />
                  )}
                </li>
              );
            },
          )}
        </ol>
      )}
      {error && (
        <Notice>
          {error}{' '}
          <button type="button" onClick={() => setError('')}>
            {t('tryAgain')}
          </button>
        </Notice>
      )}
      {entry.messageId && (
        <button
          type="button"
          className="usage-log-link"
          onClick={() =>
            window.dispatchEvent(
              new CustomEvent('nod:focus-message', { detail: { messageId: entry.messageId } }),
            )
          }
        >
          {t('usage.showInChat')}
        </button>
      )}
      {commandId && <WorkspaceCommandDialog id={commandId} onClose={() => setCommandId(null)} />}
    </div>
  );
}

function TrustRow({
  entry,
  showCosts,
  format,
}: {
  entry: TrustEntry;
  showCosts: boolean;
  format: DateFormat;
}) {
  const { t } = useTranslation('common');
  const { icon: Icon, labelKey } = sources[entry.source];
  const changes = [
    ...new Set(entry.actions.filter((action) => !action.read).map((action) => action.label)),
  ];
  return (
    <Collapsible.Root>
      <Collapsible.Trigger className="vault-use usage-row">
        <Icon size={16} aria-hidden="true" />
        <span className="vault-use-text">
          <b>{entry.title}</b>
          <span className={entry.error ? 'is-error' : undefined}>
            {[
              formatTime(entry.at, format),
              labelKey ? t(labelKey) : '',
              entry.error ?? changes.join(', '),
            ]
              .filter(Boolean)
              .join(' · ')}
          </span>
        </span>
        {showCosts && entry.costUsd !== null ? (
          <span className="usage-row-cost">
            {money(entry.costUsd)}
            {entry.models?.some((model) => model.billing === 'plan') && <small>API</small>}
          </span>
        ) : entry.pricing ? (
          <span className="usage-row-cost is-label">
            {entry.pricing === 'plan'
              ? entry.models?.some(
                  (model) => model.billing === 'plan' && model.provider === 'anthropic',
                )
                ? t('usage.claudePlan')
                : t('usage.chatgptPlan')
              : t('usage.noPrice')}
          </span>
        ) : (
          <span />
        )}
        <ChevronRight size={16} className="usage-chevron" aria-hidden="true" />
      </Collapsible.Trigger>
      <Collapsible.Panel>
        <TrustLog entry={entry} showCosts={showCosts} format={format} />
      </Collapsible.Panel>
    </Collapsible.Root>
  );
}

type Stream<T> = { entries: T[]; next: { at: string; id: string } | null };

function frontier<T extends { at: string }>(stream: Stream<T>) {
  return stream.next ? Date.parse(stream.next.at) : -Infinity;
}

function refreshStream<T extends { id: string }>(current: Stream<T>, fresh: Stream<T>): Stream<T> {
  const boundary = fresh.next && current.entries.findIndex((entry) => entry.id === fresh.next!.id);
  if (boundary === null || boundary === -1) return fresh;
  const ids = new Set(fresh.entries.map((entry) => entry.id));
  return {
    entries: [
      ...fresh.entries,
      ...current.entries.slice(boundary + 1).filter((entry) => !ids.has(entry.id)),
    ],
    next: current.next,
  };
}

function appendStream<T extends { id: string }>(current: Stream<T>, older: Stream<T>): Stream<T> {
  const ids = new Set(current.entries.map((entry) => entry.id));
  return {
    entries: [...current.entries, ...older.entries.filter((entry) => !ids.has(entry.id))],
    next: older.next,
  };
}

function Statement({
  view,
  vault,
  opener,
  session,
  showCosts,
  hidden,
}: {
  view: TrustPage;
  vault: VaultActivity;
  opener(entry: VaultActivityEntry): (() => void) | undefined;
  session?: string;
  showCosts: boolean;
  hidden: boolean;
}) {
  const { t } = useTranslation('common');
  const format = useBrowserDateFormat();
  const [trust, setTrust] = useState<Stream<TrustEntry>>(view);
  const [uses, setUses] = useState<Stream<VaultActivityEntry>>({
    entries: vault.entries,
    next: vault.next ?? null,
  });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const request = useRef<AbortController | null>(null);
  const sentinel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    request.current?.abort();
    request.current = null;
    setTrust((current) => refreshStream(current, view));
    setUses((current) =>
      refreshStream(current, { entries: vault.entries, next: vault.next ?? null }),
    );
    setLoading(false);
  }, [view, vault]);
  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    if (!hidden) return;
    request.current?.abort();
    request.current = null;
    setLoading(false);
  }, [hidden]);
  const cutoff = Math.max(frontier(trust), frontier(uses));
  const rows: Array<{ at: string; key: string; trust?: TrustEntry; use?: VaultActivityEntry }> = [
    ...trust.entries.map((entry) => ({ at: entry.at, key: `t${entry.id}`, trust: entry })),
    ...uses.entries.map((entry) => ({ at: entry.at, key: `v${entry.id}`, use: entry })),
  ]
    .filter((row) => Date.parse(row.at) >= cutoff)
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  const load = useCallback(async () => {
    if (hidden || request.current || cutoff === -Infinity) return;
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    setError('');
    const query = (next: { at: string; id: string }) =>
      `at=${encodeURIComponent(next.at)}&id=${next.id}${session ? `&session=${session}` : ''}`;
    try {
      const [olderTrust, olderUses] = await Promise.all([
        frontier(trust) === cutoff
          ? api<TrustPage>(`/api/trust/entries?${query(trust.next!)}`, {
              signal: controller.signal,
            })
          : undefined,
        frontier(uses) === cutoff
          ? api<VaultActivity>(`/api/vault/activity?${query(uses.next!)}`, {
              signal: controller.signal,
            })
          : undefined,
      ]);
      if (controller.signal.aborted) return;
      if (olderTrust) setTrust((current) => appendStream(current, olderTrust));
      if (olderUses)
        setUses((current) =>
          appendStream(current, { entries: olderUses.entries, next: olderUses.next ?? null }),
        );
    } catch (cause) {
      if (!controller.signal.aborted) setError(errorMessage(cause));
    } finally {
      if (request.current === controller) {
        request.current = null;
        setLoading(false);
      }
    }
  }, [trust, uses, cutoff, session, hidden]);
  useEffect(() => {
    const target = sentinel.current;
    if (!target || hidden || error || cutoff === -Infinity) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) void load();
      },
      { root: target.closest('.settings-scroll'), rootMargin: '0px 0px 240px' },
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, [cutoff, error, hidden, load]);
  if (!rows.length && cutoff === -Infinity)
    return <p className="statement-empty">{t('usage.emptyStatement')}</p>;
  const days = new Map<string, typeof rows>();
  for (const row of rows) {
    const label = formatDayLabel(row.at, format);
    days.set(label, [...(days.get(label) ?? []), row]);
  }
  return (
    <section className="vault-days" aria-label={t('usage.activityAria')}>
      {[...days].map(([label, items]) => (
        <div key={label} className="vault-day">
          <h4>{label}</h4>
          <ul>
            {items.map((row) => (
              <li key={row.key}>
                {row.use ? (
                  <VaultUse entry={row.use} open={opener(row.use)} format={format} />
                ) : (
                  <TrustRow entry={row.trust!} showCosts={showCosts} format={format} />
                )}
              </li>
            ))}
          </ul>
        </div>
      ))}
      {error && cutoff > -Infinity ? (
        <Notice>
          {error}{' '}
          <button type="button" onClick={() => void load()}>
            {t('tryAgain')}
          </button>
        </Notice>
      ) : cutoff > -Infinity ? (
        <div ref={sentinel} className="usage-load-more" role="status" aria-live="polite">
          {loading && (
            <>
              <LoaderCircle size={16} className="spin" aria-hidden="true" />
              <span>{t('usage.loadingActivity')}</span>
            </>
          )}
        </div>
      ) : null}
    </section>
  );
}

function SessionStatement({
  session,
  vault,
  opener,
  onClear,
  showCosts,
  hidden,
}: {
  session: string;
  vault: VaultActivity;
  opener(entry: VaultActivityEntry): (() => void) | undefined;
  onClear(): void;
  showCosts: boolean;
  hidden: boolean;
}) {
  const { t } = useTranslation('common');
  const page = usePageData<TrustPage>(`/api/trust/entries?session=${session}`);
  const none = useMemo(() => ({ ...vault, entries: [], next: undefined }), [vault]);
  if (page.error) return <Notice>{page.error}</Notice>;
  if (!page.data) return <Loading label={t('usage.openingUsage')} />;
  return (
    <>
      <p className="usage-filter">
        {t('usage.oneTaskOrRun')}{' '}
        <button type="button" onClick={onClear}>
          {t('usage.showAll')}
        </button>
      </p>
      <Statement
        view={page.data}
        vault={none}
        opener={opener}
        session={session}
        showCosts={showCosts}
        hidden={hidden}
      />
    </>
  );
}

const historyPath = '/usage?view=history';

function usageView() {
  const { search } = window.location;
  const session = /^\?session=([0-9a-f-]{36})$/.exec(search)?.[1];
  return { session, history: Boolean(session) || search === '?view=history' };
}

export function Usage({ hidden = false, titleId }: { hidden?: boolean; titleId?: string }) {
  const { t } = useTranslation('common');
  const [{ session, history }, setView] = useState(usageView);
  const page = useRef<HTMLDivElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const shown = useRef(history);
  useEffect(() => {
    const update = () => {
      if (window.location.pathname === '/usage') setView(usageView());
    };
    window.addEventListener('popstate', update);
    return () => window.removeEventListener('popstate', update);
  }, []);
  useEffect(() => {
    if (shown.current === history) return;
    shown.current = history;
    if (hidden) return;
    page.current?.closest('.settings-scroll')?.scrollTo({ top: 0 });
    const target = history
      ? title.current
      : page.current?.querySelector<HTMLElement>('.usage-history-open');
    target?.focus({ preventScroll: true });
  }, [history, hidden]);
  const trust = usePageData<TrustView>('/api/trust');
  const models = usePageData<ModelsResponse>('/api/models');
  const vault = usePageData<VaultActivity>('/api/vault/activity');
  const entries = usePageData<VaultListEntry[]>('/api/vault');
  const items = entries.data ?? [];
  const selected = models.data?.connections.find(
    (connection) => connection.id === models.data?.selection?.connectionId,
  );
  const plan = selected?.method === 'subscription' ? modelSource(selected) : undefined;
  function opener(entry: VaultActivityEntry) {
    const item = items.find((value) => value.id === entry.itemId);
    return item
      ? () => {
          window.history.replaceState({ usage: entry.id }, '');
          navigate(`/vault?item=${encodeURIComponent(item.id)}`);
        }
      : undefined;
  }
  const ready = Boolean(trust.data && vault.data && entries.data);
  useEffect(() => {
    const id = (window.history.state as { usage?: string } | null)?.usage;
    if (hidden || !ready || !id) return;
    window.history.replaceState(null, '');
    [...document.querySelectorAll<HTMLElement>('[data-vault-activity]')]
      .find((row) => row.dataset.vaultActivity === id)
      ?.focus();
  }, [ready, hidden]);
  const error = trust.error || vault.error || models.error;
  const data =
    trust.data && vault.data && models.data ? { trust: trust.data, vault: vault.data } : null;
  return (
    <div ref={page} hidden={hidden}>
      {history ? (
        <header className="usage-history-heading">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Back to Usage"
            onClick={() => navigate('/usage')}
          >
            <ArrowLeft size={16} aria-hidden="true" />
          </Button>
          <h2 ref={title} className="settings-page-title" id={titleId} tabIndex={-1}>
            Spending history
          </h2>
          <Button
            variant="ghost"
            size="sm"
            onClick={() =>
              Object.assign(document.createElement('a'), {
                href: `/api/trust/export${session ? `?session=${session}` : ''}`,
                download: '',
              }).click()
            }
          >
            <Download size={16} aria-hidden="true" />
            {t('usage.export')}
          </Button>
        </header>
      ) : (
        <h2 className="settings-page-title" id={titleId} tabIndex={-1}>
          Usage
        </h2>
      )}
      {history && entries.error && <Notice>{entries.error}</Notice>}
      {data ? (
        <>
          <div hidden={history}>
            <UsageOverview
              view={data.trust}
              plan={plan}
              onSaved={trust.refresh}
              onHistory={() => navigate(historyPath)}
            />
          </div>
          {history &&
            (session ? (
              <SessionStatement
                session={session}
                vault={data.vault}
                opener={opener}
                showCosts={!plan}
                hidden={hidden}
                onClear={() => navigate(historyPath)}
              />
            ) : (
              <Statement
                view={data.trust}
                vault={data.vault}
                opener={opener}
                showCosts={!plan}
                hidden={hidden}
              />
            ))}
        </>
      ) : error ? (
        <Notice>{error}</Notice>
      ) : (
        <Loading label={t('usage.openingUsage')} />
      )}
    </div>
  );
}
