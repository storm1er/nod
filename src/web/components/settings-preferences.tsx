import { useEffect, useId, useRef, useState } from 'react';
import { IcuTrans, useTranslation } from 'react-i18next';
import type { AccountPreferences, AccountTheme } from '../../shared/account';
import type { ModelsResponse } from '../../shared/models';
import type { HourCycle } from '../../shared/contracts';
import type { AccountControls } from './account-menu';
import type { useDesktopSettings } from './desktop-settings';
import type { LanguageCode } from '../../shared/locales';
import { languages } from '../../shared/locales';
import { Minus, Monitor, Moon, Plus, Sun } from '../ui/icons';
import { Switch } from '../ui/check-controls';
import { Button, Loading, Notice, Toggle, ToggleGroup } from '../ui/ui';
import { SearchPicker } from '../ui/search-picker';
import { TimeZonePicker } from '../ui/time-zone-picker';
import { TimePicker } from '../ui/time-picker';
import { useSettingsDraft } from './settings-drafts';
import { SettingRow } from '../ui/setting-row';
import { WorkspaceNetworkSettings } from './workspace-network-settings';
import { usePageData } from '../hooks/use-page-data';
import { errorMessage } from '../lib/api';
import { currentLanguage, detectSystemLanguage, setUiLanguage } from '../lib/i18n';
import {
  desktopRuntimeAvailable,
  desktopZoomAvailable,
  getDesktopZoomFactor,
  setDesktopZoomFactor,
} from '../lib/desktop';
import { savePreferences } from '../lib/preferences';
import { localeRegion } from '../../shared/date-locale';
import { communityLinks, legalLinks } from '../../shared/onboarding';
import {
  dateFormatFrom,
  formatCalendarDate,
  formatClockTime,
  dayKey,
  formatTime,
  regionLocale,
  regions,
  useBrowserRegion,
  usesTwelveHourClock,
} from '../lib/date-format';

const fontSizeSteps = [0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2];

function FontSizeControls() {
  const { t } = useTranslation('settings');
  const id = useId();
  const [factor, setFactor] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef(false);
  const revision = useRef(0);
  useEffect(() => {
    let active = true;
    const refresh = () => {
      if (pending.current) return;
      const current = ++revision.current;
      void getDesktopZoomFactor().then(
        (value) => {
          if (active && revision.current === current) {
            setFactor(value);
            setError('');
          }
        },
        (cause) => {
          if (active && revision.current === current) {
            setFactor(null);
            setError(errorMessage(cause));
          }
        },
      );
    };
    refresh();
    window.addEventListener('resize', refresh);
    window.addEventListener('focus', refresh);
    return () => {
      active = false;
      window.removeEventListener('resize', refresh);
      window.removeEventListener('focus', refresh);
    };
  }, []);
  async function change(value: number) {
    if (pending.current) return;
    pending.current = true;
    const current = ++revision.current;
    setBusy(true);
    setError('');
    try {
      const saved = await setDesktopZoomFactor(value);
      if (revision.current === current) setFactor(saved);
    } catch (cause) {
      if (revision.current === current) {
        setError(errorMessage(cause));
        try {
          const actual = await getDesktopZoomFactor();
          if (revision.current === current) setFactor(actual);
        } catch {
          if (revision.current === current) setFactor(null);
        }
      }
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  const percent = factor === null ? null : Math.round(factor * 100);
  const smaller =
    percent === null
      ? undefined
      : [...fontSizeSteps].reverse().find((value) => Math.round(value * 100) < percent);
  const larger =
    percent === null ? undefined : fontSizeSteps.find((value) => Math.round(value * 100) > percent);
  return (
    <>
      <SettingRow className="account-font-size" label={t('appearance.fontSize')} labelId={id}>
        <div className="account-font-size-actions" role="group" aria-labelledby={id}>
          <div className="settings-segmented account-font-size-stepper">
            <Button
              type="button"
              size="icon"
              variant="ghost"
              aria-label={t('appearance.fontDecrease')}
              disabled={busy || smaller === undefined}
              onClick={() => {
                if (smaller !== undefined) void change(smaller);
              }}
            >
              <Minus size={16} aria-hidden="true" />
            </Button>
            <output aria-live="polite">{percent === null ? '—' : `${percent}%`}</output>
            <Button
              type="button"
              size="icon"
              variant="ghost"
              aria-label={t('appearance.fontIncrease')}
              disabled={busy || larger === undefined}
              onClick={() => {
                if (larger !== undefined) void change(larger);
              }}
            >
              <Plus size={16} aria-hidden="true" />
            </Button>
          </div>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            aria-label={t('appearance.fontReset')}
            disabled={busy || factor === null || Math.abs(factor - 1) < 0.001}
            onClick={() => void change(1)}
          >
            {t('appearance.fontResetAction')}
          </Button>
        </div>
      </SettingRow>
      {error && <Notice>{error}</Notice>}
    </>
  );
}

export function GeneralPreferences({
  account,
  native,
  desktop,
}: {
  account: AccountControls;
  native: ReturnType<typeof useDesktopSettings>;
  desktop: boolean;
}) {
  const { t } = useTranslation('settings');
  const {
    data,
    loading,
    error: loadError,
    refresh,
  } = usePageData<AccountPreferences>('/api/preferences');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const controller = useRef<AbortController | null>(null);
  const active = useRef(true);
  const id = useId();
  const detected = useBrowserRegion();
  const [example] = useState(() => new Date());
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      controller.current?.abort();
    };
  }, []);
  useSettingsDraft('general', { changes: [], busy, save: async () => !busy, discard: () => {} });
  async function save(change: Partial<AccountPreferences>) {
    if (controller.current) return;
    const request = new AbortController();
    controller.current = request;
    setBusy(true);
    setError('');
    try {
      await savePreferences(change, request.signal);
    } catch (cause) {
      if (!request.signal.aborted) setError(errorMessage(cause));
    } finally {
      if (controller.current === request) {
        controller.current = null;
        if (!request.signal.aborted) setBusy(false);
      }
    }
  }
  const theme = desktop ? native.settings?.theme : account.theme;
  const themeBusy = desktop ? native.busy || !native.settings : account.saving;
  const region = data ? (localeRegion(data.locale) ?? 'auto') : 'auto';
  const names = new Intl.DisplayNames([currentLanguage(), 'en'], { type: 'region' });
  const regionOptions = [
    {
      value: 'auto',
      label: `${t('common:automatic')} (${names.of(detected) ?? detected})`,
      keywords: `location ${detected}`,
    },
    ...[...new Set([region, detected, ...regions])]
      .filter((value) => value !== 'auto')
      .map((value) => ({ value, label: names.of(value) ?? value, keywords: value }))
      .sort((a, b) => a.label.localeCompare(b.label, currentLanguage())),
  ];
  const system = detectSystemLanguage();
  const language = data ? (data.language ?? 'auto') : 'auto';
  const languageOptions = [
    {
      value: 'auto',
      label: system
        ? t('appearance.languageAutomatic', { language: languages[system].name })
        : t('common:automatic'),
      keywords: system ? `system ${system}` : 'system',
    },
    ...Object.values(languages).map((entry) => ({
      value: entry.code,
      label: entry.name,
      keywords: `${entry.code} ${entry.name}`,
    })),
  ];
  const format = data ? dateFormatFrom(data) : null;
  return (
    <>
      <section className="account-region" aria-labelledby={`${id}-appearance`}>
        <h3 id={`${id}-appearance`}>{t('appearance.heading')}</h3>
        <SettingRow
          label={t('appearance.theme')}
          labelId={`${id}-theme`}
          description={t('appearance.themeDescription')}
        >
          <ToggleGroup
            className="settings-segmented"
            aria-labelledby={`${id}-theme`}
            value={theme ? [theme] : ([] as AccountTheme[])}
            aria-busy={themeBusy || undefined}
            onValueChange={([value]) => {
              if (!value || themeBusy) return;
              setError('');
              void (desktop ? native.save({ theme: value }) : account.onTheme(value)).catch(
                (cause) => {
                  if (active.current) setError(errorMessage(cause));
                },
              );
            }}
          >
            {(['light', 'dark', 'system'] as AccountTheme[]).map((value) => {
              const Icon = value === 'system' ? Monitor : value === 'light' ? Sun : Moon;
              return (
                <Toggle key={value} value={value} render={<Button size="sm" variant="ghost" />}>
                  <Icon size={14} aria-hidden="true" />
                  {t(`appearance.${value}`)}
                </Toggle>
              );
            })}
          </ToggleGroup>
        </SettingRow>
        <SettingRow
          label={t('appearance.language')}
          labelId={`${id}-language`}
          description={t('appearance.languageDescription')}
        >
          <SearchPicker
            value={language}
            options={languageOptions}
            labels={{
              choose: t('appearance.languageChoose'),
              search: t('appearance.languageSearch'),
              placeholder: t('appearance.languageSearch'),
              clear: t('appearance.languageClear'),
              list: t('appearance.languageList'),
              empty: t('appearance.languageEmpty'),
            }}
            labelledBy={`${id}-language`}
            disabled={busy}
            onChange={(value) => {
              if (value === language) return;
              const next = value === 'auto' ? null : (value as LanguageCode);
              setUiLanguage(next);
              void save({ language: next });
            }}
          />
        </SettingRow>
        {desktop && desktopZoomAvailable() && <FontSizeControls />}
      </section>
      <WorkspaceNetworkSettings />
      <section className="account-region" aria-labelledby={`${id}-date`}>
        <header className="settings-subheading">
          <h3 id={`${id}-date`}>{t('dateTime.heading')}</h3>
          {format && (
            <time
              className="settings-date-example"
              dateTime={example.toISOString()}
              aria-label={t('dateTime.exampleAria')}
            >
              <span>{formatCalendarDate(dayKey(example, format), format)}</span>
              <span>{formatTime(example, format)}</span>
            </time>
          )}
        </header>
        {data && format ? (
          <>
            <SettingRow
              label={t('dateTime.region')}
              labelId={`${id}-region`}
              description={t('dateTime.regionDescription')}
            >
              <SearchPicker
                value={region}
                options={regionOptions}
                labels={{
                  choose: t('dateTime.regionChoose'),
                  search: t('dateTime.regionSearch'),
                  placeholder: t('dateTime.regionPlaceholder'),
                  clear: t('dateTime.regionClear'),
                  list: t('dateTime.regionList'),
                  empty: t('dateTime.regionEmpty'),
                }}
                labelledBy={`${id}-region`}
                onChange={(value) => {
                  if (value !== region)
                    void save({ locale: value === 'auto' ? null : regionLocale(value) });
                }}
                disabled={busy}
              />
            </SettingRow>
            <SettingRow label={t('dateTime.clock')} labelId={`${id}-clock`}>
              <ToggleGroup
                className="settings-segmented"
                aria-labelledby={`${id}-clock`}
                value={[data.hourCycle]}
                disabled={busy}
                onValueChange={([value]) => {
                  if (value) void save({ hourCycle: value as HourCycle });
                }}
              >
                {(
                  [
                    ['auto', t('common:automatic')],
                    ['h12', t('dateTime.clock12')],
                    ['h23', t('dateTime.clock24')],
                  ] as Array<[HourCycle, string]>
                ).map(([value, label]) => (
                  <Toggle key={value} value={value} render={<Button size="sm" variant="ghost" />}>
                    {label}
                  </Toggle>
                ))}
              </ToggleGroup>
            </SettingRow>
            <SettingRow
              label={t('dateTime.timeZone')}
              labelId={`${id}-zone`}
              description={t('dateTime.timeZoneDescription')}
            >
              <TimeZonePicker
                value={format.timeZone}
                labelledBy={`${id}-zone`}
                disabled={busy}
                onChange={(timeZone) => {
                  if (timeZone !== data.timeZone) void save({ timeZone });
                }}
              />
            </SettingRow>
          </>
        ) : loading ? (
          <Loading />
        ) : (
          <Notice>
            {loadError || t('dateTime.loadFailed')}
            <Button variant="ghost" size="sm" onClick={() => void refresh()}>
              {t('common:tryAgain')}
            </Button>
          </Notice>
        )}
      </section>
      {desktop && native.settings && (
        <section className="account-region" aria-labelledby={`${id}-desktop`}>
          <h3 id={`${id}-desktop`}>{t('desktopApp.heading')}</h3>
          <SettingRow
            label={t('desktopApp.openAtLogin')}
            description={t('desktopApp.openAtLoginDescription')}
          >
            <Switch
              checked={native.settings.launchAtLogin}
              disabled={native.busy}
              aria-label={t('desktopApp.openAtLogin')}
              onCheckedChange={(launchAtLogin) =>
                void native.save({ launchAtLogin }).catch(() => {})
              }
            />
          </SettingRow>
          {desktopRuntimeAvailable() && (
            <SettingRow
              label={t('desktopApp.keepAwake')}
              description={t('desktopApp.keepAwakeDescription')}
            >
              <Switch
                checked={native.settings.keepAwake}
                disabled={native.busy}
                aria-label={t('desktopApp.keepAwake')}
                onCheckedChange={(keepAwake) => void native.save({ keepAwake }).catch(() => {})}
              />
            </SettingRow>
          )}
        </section>
      )}
      <section className="account-region" aria-labelledby={`${id}-about`}>
        <h3 id={`${id}-about`}>{t('about.heading')}</h3>
        <SettingRow
          label={t('about.community')}
          description={
            <IcuTrans
              i18nKey="about.communityDescription"
              t={t}
              defaultTranslation="Talk with other Nod users on <0>Discord</0> or share ideas in the <1>n8n Labs forum</1>."
              content={[
                {
                  type: 'a',
                  props: { href: communityLinks.discord, target: '_blank', rel: 'noreferrer' },
                },
                {
                  type: 'a',
                  props: { href: communityLinks.forum, target: '_blank', rel: 'noreferrer' },
                },
              ]}
            />
          }
        />
        <SettingRow
          label={t('about.legal')}
          description={
            <IcuTrans
              i18nKey="about.legalDescription"
              t={t}
              defaultTranslation="<0>Terms of Use</0> · <1>Privacy policy</1>"
              content={[
                {
                  type: 'a',
                  props: { href: legalLinks.terms, target: '_blank', rel: 'noreferrer' },
                },
                {
                  type: 'a',
                  props: { href: legalLinks.privacy, target: '_blank', rel: 'noreferrer' },
                },
              ]}
            />
          }
        />
      </section>
      {error && <Notice>{error}</Notice>}
    </>
  );
}

export function QuietHours() {
  const { t } = useTranslation('settings');
  const {
    data,
    loading,
    error: loadError,
    refresh,
  } = usePageData<AccountPreferences>('/api/preferences');
  const unpriced = usePageData<ModelsResponse>('/api/models').data?.unpricedPreparationModel;
  const [pending, setPending] = useState<Partial<AccountPreferences>>({});
  const [errors, setErrors] = useState<Partial<Record<keyof AccountPreferences, string>>>({});
  const active = useRef(true);
  const sequence = useRef(0);
  const latest = useRef<Partial<Record<keyof AccountPreferences, number>>>({});
  const waiting = useRef(new Map<keyof AccountPreferences, ReturnType<typeof setTimeout>>());
  const id = useId();
  useEffect(() => {
    active.current = true;
    const timers = waiting.current;
    return () => {
      active.current = false;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    };
  }, []);
  useSettingsDraft('quiet-hours', {
    changes: [],
    busy: Object.keys(pending).length > 0,
    save: async () => !Object.keys(pending).length,
    discard: () => {},
  });
  const draft = data && { ...data, ...pending };
  const format = data ? dateFormatFrom(data) : null;
  const error = Object.values(errors).find(Boolean) ?? '';
  function finish(keys: Array<keyof AccountPreferences>, request: number, message: string) {
    if (!active.current) return;
    const current = keys.filter(
      (key) => latest.current[key] === request && !waiting.current.has(key),
    );
    if (!current.length) return;
    setPending((values) =>
      Object.fromEntries(
        Object.entries(values).filter(
          ([key]) => !current.includes(key as keyof AccountPreferences),
        ),
      ),
    );
    setErrors((values) => {
      const nextErrors = { ...values };
      for (const key of current) {
        if (message) nextErrors[key] = message;
        else delete nextErrors[key];
      }
      return nextErrors;
    });
  }
  function send(next: Partial<AccountPreferences>) {
    const keys = Object.keys(next) as Array<keyof AccountPreferences>;
    const request = ++sequence.current;
    for (const key of keys) {
      latest.current[key] = request;
      waiting.current.delete(key);
    }
    savePreferences(next).then(
      () => finish(keys, request, ''),
      (cause) => finish(keys, request, errorMessage(cause)),
    );
  }
  function change(next: Partial<AccountPreferences>, delay = 0) {
    setPending((current) => ({ ...current, ...next }));
    const keys = Object.keys(next) as Array<keyof AccountPreferences>;
    for (const key of keys) clearTimeout(waiting.current.get(key));
    if (!delay) return send(next);
    const timer = setTimeout(() => send(next), delay);
    for (const key of keys) waiting.current.set(key, timer);
  }
  if (!data || !draft || !format)
    return loading ? (
      <Loading />
    ) : (
      <Notice>
        {loadError || t('quietHours.loadFailed')}
        <Button variant="ghost" size="sm" onClick={() => void refresh()}>
          {t('common:tryAgain')}
        </Button>
      </Notice>
    );
  return (
    <>
      <section className="account-region">
        <SettingRow
          label={t('preparation.label')}
          labelId={`${id}-proactive`}
          description={t('preparation.description')}
        >
          <Switch
            checked={!draft.proactivePaused}
            aria-labelledby={`${id}-proactive`}
            onCheckedChange={(enabled) => change({ proactivePaused: !enabled })}
          />
        </SettingRow>
        {!draft.proactivePaused && unpriced && (
          <Notice kind="info">{t('preparation.unpricedNotice', { model: unpriced })}</Notice>
        )}
      </section>
      <section className="account-region account-quiet-hours">
        <SettingRow
          label={t('quietHours.label')}
          labelId={`${id}-heading`}
          description={t('quietHours.description')}
        >
          <Switch
            checked={draft.quietHoursEnabled}
            aria-labelledby={`${id}-heading`}
            onCheckedChange={(quietHoursEnabled) => change({ quietHoursEnabled })}
          />
        </SettingRow>
        {draft.quietHoursEnabled && (
          <div
            className="account-quiet-times"
            data-cycle={usesTwelveHourClock(format) ? 'h12' : 'h23'}
          >
            <TimePicker
              id={`${id}-start`}
              label={t('quietHours.from')}
              format={format}
              value={draft.quietStart}
              onChange={(quietStart) => change({ quietStart }, 600)}
            />
            <TimePicker
              id={`${id}-end`}
              label={t('quietHours.until')}
              format={format}
              value={draft.quietEnd}
              onChange={(quietEnd) => change({ quietEnd }, 600)}
            />
          </div>
        )}
        {error && <Notice>{error}</Notice>}
      </section>
    </>
  );
}
