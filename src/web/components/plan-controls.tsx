import { useEffect, useId, useRef, useState } from 'react';
import { Toast } from '@base-ui/react/toast';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { LoaderCircle, Pencil, Plus } from '../ui/icons';
import type { PhoneOffer, Schedule } from '../../shared/contracts';
import { Checkbox, Switch } from '../ui/check-controls';
import {
  Button,
  Dialog,
  DialogContent,
  DialogTitle,
  DialogTrigger,
  Field,
  Input,
  Notice,
} from '../ui/ui';
import { PhoneOfferCard } from './phone-offer';
import { SearchPicker, type PickerOption } from '../ui/search-picker';
import { TimeZonePicker } from '../ui/time-zone-picker';
import { api, ApiError, errorMessage, requestAccountVersion } from '../lib/api';
import { pageDataCache } from '../lib/page-data-cache';
import { navigate } from '../lib/navigation';
import {
  reconcileSchedule,
  scheduleMatchesPatch,
  schedulesPath,
  uncertainScheduleMutation,
} from '../lib/schedule-reconciliation';
import { formatDateTime, useDateFormat } from '../lib/date-format';
import {
  newPlanPrompt,
  readSchedule,
  scheduleExpression,
  scheduleLocalTime,
  scheduleRunAt,
  scheduleWeekDays,
  type ScheduleFrequency,
} from '../lib/schedules';
import '../pages/plan-controls.css';
import './plan-controls.css';

async function patchSchedule(id: string, body: Record<string, unknown>) {
  const saved = await api<Schedule>(`${schedulesPath}/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(45_000),
  });
  pageDataCache.update<Schedule[]>(schedulesPath, (items) =>
    items ? items.map((entry) => (entry.id === id ? { ...entry, ...saved } : entry)) : items,
  );
  void pageDataCache.refresh(schedulesPath, true);
  return saved;
}

type PlanNote = {
  text: string;
  kind?: 'info' | 'error';
  undo?(): void;
  phoneOffer?: PhoneOffer;
};
const planToasts = Toast.createToastManager<PlanNote>();
function showToast(value: PlanNote | null) {
  planToasts.close();
  if (value)
    planToasts.add({
      description: value.text,
      type: value.kind ?? 'success',
      priority: value.kind === 'error' ? 'high' : 'low',
      timeout: value.phoneOffer ? 0 : 6000,
      data: value,
    });
}

function PlanToasts() {
  const { t } = useTranslation('settings');
  const { toasts } = Toast.useToastManager<PlanNote>();
  return toasts.map((toast) => (
    <Toast.Root key={toast.id} toast={toast}>
      <div className={`notice notice-${toast.type}`}>
        <Toast.Description render={<span />} />
        {toast.data?.undo && (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              showToast(null);
              toast.data?.undo?.();
            }}
          >
            {t('schedules.undo')}
          </Button>
        )}
      </div>
      {toast.data?.phoneOffer && (
        <PhoneOfferCard
          offer={toast.data.phoneOffer}
          path="form"
          viewKey={toast.id}
          onAnswered={() => showToast(null)}
        />
      )}
    </Toast.Root>
  ));
}

export function PlanToast() {
  useEffect(() => () => showToast(null), []);
  return (
    <Toast.Provider toastManager={planToasts}>
      <Toast.Viewport className="plan-toast">
        <PlanToasts />
      </Toast.Viewport>
    </Toast.Provider>
  );
}

export function useDirectChange(id: string) {
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [retryable, setRetryable] = useState(false);
  const working = useRef(false);
  const pending = useRef<{
    body: Record<string, unknown>;
    note: string;
    undo?: Record<string, unknown>;
    accountVersion: number;
  } | null>(null);
  const { t } = useTranslation('settings');
  const unknownText = t('schedules.changeUnknown');
  const retryText = t('schedules.changeRetry');
  function complete(saved: Schedule, note: string, undo?: Record<string, unknown>) {
    pending.current = null;
    setUncertain(false);
    setRetryable(false);
    showToast({
      text: note,
      ...(undo
        ? {
            undo: () =>
              void apply(
                { ...undo, expectedRevision: saved.revision },
                t('schedules.undidChange', { title: saved.title }),
              ),
          }
        : {}),
    });
  }
  async function settle(change: NonNullable<typeof pending.current>, checked = false) {
    const result = await reconcileSchedule(
      id,
      (schedule) => scheduleMatchesPatch(schedule, change.body),
      change.accountVersion,
    );
    if (result.status === 'aborted') return t('schedules.statusCheckFailed');
    if (result.schedules) pageDataCache.update<Schedule[]>(schedulesPath, () => result.schedules!);
    if (result.status === 'confirmed') {
      const saved = result.schedules.find((schedule) => schedule.id === id)!;
      complete(saved, change.note, change.undo);
      void pageDataCache.refresh(schedulesPath, true);
      return;
    }
    const current = result.schedules?.find((schedule) => schedule.id === id);
    const expectedRevision = change.body.expectedRevision;
    if (current && typeof expectedRevision === 'number' && current.revision > expectedRevision) {
      const conflict = t('schedules.conflictChanged');
      pending.current = null;
      setUncertain(false);
      setRetryable(false);
      showToast({ text: conflict, kind: 'info' });
      return conflict;
    }
    const canRetry = checked && current?.revision === expectedRevision;
    pending.current = change;
    setUncertain(true);
    setRetryable(canRetry);
    showToast({ text: canRetry ? retryText : unknownText, kind: 'info' });
    return canRetry ? retryText : unknownText;
  }
  async function apply(
    body: Record<string, unknown>,
    note: string,
    undo?: Record<string, unknown>,
    reconcileConflict = false,
  ) {
    if (working.current || pending.current) return unknownText;
    working.current = true;
    setBusy(true);
    const change = { body, note, undo, accountVersion: requestAccountVersion() };
    try {
      const saved = await patchSchedule(id, body);
      complete(saved, note, undo);
    } catch (cause) {
      if (uncertainScheduleMutation(cause)) return await settle(change);
      if (cause instanceof ApiError && cause.status === 409 && reconcileConflict)
        return await settle(change);
      if (cause instanceof ApiError && cause.status === 409)
        void pageDataCache.refresh(schedulesPath, true);
      const error = errorMessage(cause);
      showToast({ text: error, kind: 'error' });
      return error;
    } finally {
      working.current = false;
      setBusy(false);
    }
  }
  async function check() {
    const change = pending.current;
    if (!change || working.current) return;
    working.current = true;
    setBusy(true);
    try {
      return await settle(change, true);
    } finally {
      working.current = false;
      setBusy(false);
    }
  }
  async function retry() {
    const change = pending.current;
    if (!change || !retryable || working.current) return unknownText;
    pending.current = null;
    setUncertain(false);
    setRetryable(false);
    return apply(change.body, change.note, change.undo, true);
  }
  return { busy, uncertain, retryable, apply, check, retry };
}

type ScheduleChange = ReturnType<typeof useDirectChange>;

function pauseNote(pausing: boolean, title: string, t: TFunction<'settings'>) {
  return t(pausing ? 'schedules.pausedToast' : 'schedules.resumedToast', { title });
}

const frequencyKeys: Record<string, string> = {
  daily: 'schedules.everyDay',
  weekdays: 'schedules.freqWeekdays',
  weekends: 'schedules.freqWeekends',
  weekly: 'schedules.freqWeekly',
  monthly: 'schedules.freqMonthly',
};

const weekDayKeys = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

function useFrequencies(t: TFunction<'settings'>) {
  return Object.entries(frequencyKeys).map(([value, labelKey]) => ({
    value,
    label: t(labelKey),
  }));
}

function SchedulePicker({
  label,
  chooseLabel,
  searchLabel,
  ...props
}: {
  label: string;
  chooseLabel: string;
  searchLabel: string;
  value: string;
  options: PickerOption[];
  disabled: boolean;
  onChange(value: string): void;
}) {
  const { t } = useTranslation('settings');
  const id = useId();
  return (
    <div className="schedule-timing-field">
      <span className="field-label" id={id}>
        {label}
      </span>
      <SearchPicker
        {...props}
        labelledBy={id}
        labels={{
          choose: chooseLabel,
          search: searchLabel,
          placeholder: t('schedules.searchOptions'),
          clear: t('schedules.clearSearch'),
          list: label,
          empty: t('schedules.noOptions'),
        }}
      />
    </div>
  );
}

export function PauseSwitch({ schedule, change }: { schedule: Schedule; change: ScheduleChange }) {
  const { t } = useTranslation('settings');
  return (
    <>
      {change.busy && (
        <LoaderCircle size={16} className="spin" aria-label={t('schedules.savingAria')} />
      )}
      {change.uncertain && (
        <>
          <Button
            variant="ghost"
            size="sm"
            disabled={change.busy}
            onClick={() => void change.check()}
          >
            {t('schedules.checkStatus')}
          </Button>
          {change.retryable && (
            <Button
              variant="outline"
              size="sm"
              disabled={change.busy}
              onClick={() => void change.retry()}
            >
              {t('dialog.tryAgain')}
            </Button>
          )}
        </>
      )}
      <Switch
        checked={schedule.enabled}
        aria-label={t('schedules.activeAria', { title: schedule.title })}
        disabled={
          change.busy || change.uncertain || (!schedule.enabled && schedule.needsInstruction)
        }
        onCheckedChange={() =>
          void change.apply(
            { enabled: !schedule.enabled, expectedRevision: schedule.revision },
            pauseNote(schedule.enabled, schedule.title, t),
            schedule.needsInstruction ? undefined : { enabled: schedule.enabled },
          )
        }
      />
    </>
  );
}

export function ScheduleEditor({
  schedule,
  change,
}: {
  schedule: Schedule;
  change: ScheduleChange;
}) {
  const { t } = useTranslation('settings');
  const [editing, setEditing] = useState<Schedule | null>(null);
  return (
    <Dialog
      open={Boolean(editing)}
      onOpenChange={(open) => {
        if (!change.busy) setEditing(open ? { ...schedule } : null);
      }}
    >
      <DialogTrigger
        render={
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={change.busy}
            aria-label={t('schedules.editScheduleAria', { title: schedule.title })}
          />
        }
      >
        <Pencil size={16} aria-hidden="true" />
        {t('schedules.editSchedule')}
      </DialogTrigger>
      {editing && (
        <DialogContent className="schedule-editor-dialog" aria-busy={change.busy}>
          <DialogTitle>{t('schedules.editSchedule')}</DialogTitle>
          <ScheduleEditorForm schedule={editing} change={change} onClose={() => setEditing(null)} />
        </DialogContent>
      )}
    </Dialog>
  );
}

function ScheduleEditorForm({
  schedule,
  change,
  onClose,
}: {
  schedule: Schedule;
  change: ScheduleChange;
  onClose(): void;
}) {
  const { t } = useTranslation('settings');
  const frequencies = useFrequencies(t);
  const initial = {
    title: schedule.title,
    prompt: schedule.prompt,
    ...readSchedule(schedule.cron ?? ''),
    ...(schedule.kind === 'once' && schedule.runAt
      ? scheduleLocalTime(schedule.runAt, schedule.timeZone)
      : { date: '' }),
    timeZone: schedule.timeZone,
  };
  const dateFormat = useDateFormat();
  const [draft, setDraft] = useState(initial);
  const [error, setError] = useState('');
  const timeZoneLabel = useId();
  const [nextRun, setNextRun] = useState<string | null>(schedule.nextRun);
  const [previewError, setPreviewError] = useState('');
  const [previewing, setPreviewing] = useState(false);
  const timingDirty =
    draft.frequency !== initial.frequency ||
    draft.time !== initial.time ||
    draft.day !== initial.day ||
    draft.date !== initial.date ||
    draft.timeZone !== initial.timeZone;
  const [confirmed, setConfirmed] = useState(false);
  const repeatPrompt = schedule.needsInstruction && draft.prompt.trim() === schedule.prompt;
  const savePrompt = repeatPrompt && confirmed;
  const dirty =
    savePrompt ||
    timingDirty ||
    draft.title.trim() !== schedule.title ||
    draft.prompt.trim() !== schedule.prompt;
  const locked = change.busy || change.uncertain;
  const timing = () => ({
    timeZone: draft.timeZone,
    ...(schedule.kind === 'once'
      ? { runAt: scheduleRunAt(draft.date, draft.time, draft.timeZone) }
      : {
          cron: scheduleExpression(
            draft.frequency,
            draft.time,
            draft.day,
            schedule.cron ?? undefined,
          ),
        }),
  });
  useEffect(() => {
    setPreviewError('');
    if (!timingDirty) {
      setNextRun(schedule.nextRun);
      setPreviewing(false);
      return;
    }
    const controller = new AbortController();
    setNextRun(null);
    setPreviewing(true);
    const timer = setTimeout(() => {
      try {
        void api<{ nextRun: string | null }>(`/api/schedules/${schedule.id}/preview`, {
          method: 'POST',
          body: JSON.stringify(timing()),
          signal: controller.signal,
        })
          .then((result) => {
            if (!controller.signal.aborted) {
              setNextRun(result.nextRun);
              setPreviewing(false);
            }
          })
          .catch((cause) => {
            if (!controller.signal.aborted) {
              setPreviewError(errorMessage(cause));
              setPreviewing(false);
            }
          });
      } catch (cause) {
        setPreviewError(errorMessage(cause));
        setPreviewing(false);
      }
    }, 250);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [draft.frequency, draft.time, draft.day, draft.date, draft.timeZone, timingDirty, schedule]);
  const update = (value: Partial<typeof draft>) => {
    setDraft((previous) => ({ ...previous, ...value }));
    setError('');
  };
  return (
    <form
      className="schedule-editor-form"
      aria-label={`Edit ${schedule.title}`}
      onSubmit={(event) => {
        event.preventDefault();
        if (!dirty || locked || !draft.title.trim() || !draft.prompt.trim()) return;
        try {
          const values = {
            title: draft.title.trim(),
            prompt: draft.prompt.trim(),
            ...(timingDirty ? timing() : {}),
          };
          const body = Object.fromEntries(
            Object.entries(values).filter(
              ([key, value]) =>
                (key === 'prompt' && savePrompt) || value !== schedule[key as keyof Schedule],
            ),
          );
          const undo = Object.fromEntries(
            Object.keys(body).map((key) => [key, schedule[key as keyof Schedule]]),
          );
          setError('');
          void change
            .apply(
              { ...body, expectedRevision: schedule.revision },
              `Updated ${draft.title.trim()}.`,
              schedule.needsInstruction && 'prompt' in body ? undefined : undo,
            )
            .then((error) => {
              if (error) setError(error);
              else onClose();
            });
        } catch (cause) {
          setError(errorMessage(cause));
        }
      }}
    >
      <div className="schedule-editor-fields">
        <Field label={t('schedules.nameField')}>
          <Input
            value={draft.title}
            maxLength={160}
            required
            disabled={locked}
            onChange={(event) => update({ title: event.target.value })}
          />
        </Field>
        <Field label={t('schedules.whatNodShouldDo')}>
          <textarea
            className="input"
            rows={4}
            value={draft.prompt}
            required
            disabled={locked}
            onChange={(event) => update({ prompt: event.target.value })}
          />
        </Field>
        {repeatPrompt && (
          <label className="field-hint">
            <Checkbox checked={confirmed} disabled={locked} onCheckedChange={setConfirmed} />{' '}
            {t('schedules.completeInstruction')}
          </label>
        )}
        <div className="schedule-editor-timing" role="group" aria-label={t('schedules.timingAria')}>
          <div
            className="schedule-timing-fields"
            data-columns={
              schedule.kind === 'recurring' && ['weekly', 'monthly'].includes(draft.frequency)
                ? 3
                : 2
            }
            data-custom={
              (schedule.kind === 'recurring' && draft.frequency === 'custom') || undefined
            }
          >
            {schedule.kind === 'once' ? (
              <Field label={t('schedules.dateField')}>
                <Input
                  type="date"
                  value={draft.date}
                  required
                  disabled={locked}
                  onChange={(event) => update({ date: event.target.value })}
                />
              </Field>
            ) : (
              <SchedulePicker
                label={t('schedules.repeat')}
                chooseLabel={t('schedules.chooseRepeat')}
                searchLabel={t('schedules.searchRepeat')}
                value={draft.frequency}
                options={
                  initial.frequency === 'custom'
                    ? [...frequencies, { value: 'custom', label: t('schedules.customSchedule') }]
                    : frequencies
                }
                disabled={locked}
                onChange={(frequency) =>
                  update({
                    frequency: frequency as ScheduleFrequency,
                    day: initial.frequency === frequency ? initial.day : '1',
                  })
                }
              />
            )}
            {schedule.kind === 'recurring' && draft.frequency === 'weekly' && (
              <SchedulePicker
                label={t('schedules.day')}
                chooseLabel={t('schedules.chooseDay')}
                searchLabel={t('schedules.searchDay')}
                value={draft.day}
                options={[1, 2, 3, 4, 5, 6, 0].map((day) => ({
                  value: String(day),
                  label: t(`schedules.weekday.${weekDayKeys[day]}`),
                }))}
                disabled={locked}
                onChange={(day) => update({ day })}
              />
            )}
            {schedule.kind === 'recurring' && draft.frequency === 'monthly' && (
              <SchedulePicker
                label={t('schedules.dayOfMonth')}
                chooseLabel={t('schedules.chooseDayOfMonth')}
                searchLabel={t('schedules.searchDayOfMonth')}
                value={draft.day}
                options={Array.from({ length: 31 }, (_, index) => ({
                  value: String(index + 1),
                  label: String(index + 1),
                }))}
                disabled={locked}
                onChange={(day) => update({ day })}
              />
            )}
            {(schedule.kind === 'once' || draft.frequency !== 'custom') && (
              <Field label={t('schedules.timeField')}>
                <Input
                  type="time"
                  value={draft.time}
                  required
                  disabled={locked}
                  onChange={(event) => update({ time: event.target.value })}
                />
              </Field>
            )}
            <div className="schedule-timing-field schedule-time-zone">
              <span className="field-label" id={timeZoneLabel}>
                {t('dateTime.timeZone')}
              </span>
              <TimeZonePicker
                value={draft.timeZone}
                savedZone={schedule.timeZone}
                disabled={locked}
                labelledBy={timeZoneLabel}
                onChange={(timeZone) => update({ timeZone })}
              />
            </div>
          </div>
          {schedule.kind === 'recurring' && draft.frequency === 'custom' && (
            <p className="field-hint">{t('schedules.customKept')}</p>
          )}
          {schedule.kind === 'recurring' &&
            draft.frequency === 'monthly' &&
            Number(draft.day) > 28 && <p className="field-hint">{t('schedules.monthsSkipped')}</p>}
          <div
            className="schedule-editor-status"
            role="status"
            data-error={Boolean(previewError) || undefined}
          >
            {previewError ||
              (nextRun ? (
                <>
                  {t(schedule.enabled ? 'schedules.nextRunLabel' : 'schedules.nextRunIfEnabled')}{' '}
                  {formatDateTime(nextRun, dateFormat, { timeZone: draft.timeZone })} (
                  {draft.timeZone})
                </>
              ) : previewing ? (
                t('schedules.checkingNextRun')
              ) : timingDirty ? (
                t('schedules.noUpcomingRun')
              ) : null)}
          </div>
        </div>
        {(error || change.uncertain) && (
          <Notice>
            {error || t('schedules.statusUnconfirmed')}
            {change.uncertain && (
              <>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={change.busy}
                  onClick={() =>
                    void change.check().then((result) => {
                      if (result) setError(result);
                      else onClose();
                    })
                  }
                >
                  {t('schedules.checkStatus')}
                </Button>
                {change.retryable && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={change.busy}
                    onClick={() =>
                      void change.retry().then((result) => {
                        if (result) setError(result);
                        else onClose();
                      })
                    }
                  >
                    {t('dialog.tryAgain')}
                  </Button>
                )}
              </>
            )}
          </Notice>
        )}
      </div>
      <div className="schedule-timing-actions">
        <Button type="button" variant="ghost" disabled={change.busy} onClick={onClose}>
          {t('common:cancel')}
        </Button>
        <Button
          type="submit"
          disabled={!dirty || locked || !draft.title.trim() || !draft.prompt.trim()}
        >
          {change.busy ? t('dialog.saving') : t('dialog.saveChanges')}
        </Button>
      </div>
    </form>
  );
}

function TaskScheduleForm({
  taskId,
  onClose,
  onCreated,
}: {
  taskId: string;
  onClose(): void;
  onCreated(): void;
}) {
  const { t } = useTranslation('settings');
  const frequencies = useFrequencies(t);
  const format = useDateFormat();
  const [draft, setDraft] = useState<{
    title: string;
    prompt: string;
    omittedSensitive: boolean;
    hasAttachments: boolean;
  } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState('');
  const [frequency, setFrequency] = useState<ScheduleFrequency | ''>('');
  const [day, setDay] = useState('1');
  const [time, setTime] = useState('09:00');
  const [timeZone, setTimeZone] = useState(format.timeZone);
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const submitting = useRef(false);
  const mounted = useRef(true);
  const zoneLabel = useId();
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    setDraft(null);
    setError('');
    void api<NonNullable<typeof draft>>(`/api/tasks/${encodeURIComponent(taskId)}/schedule-draft`, {
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
    })
      .then((value) => {
        if (!controller.signal.aborted) setDraft(value);
      })
      .catch((cause) => {
        if (!controller.signal.aborted) setError(errorMessage(cause));
      });
    return () => controller.abort();
  }, [taskId, attempt]);
  const valid = Boolean(
    !uncertain && draft?.title.trim() && draft.prompt.trim() && frequency && time,
  );
  async function submit() {
    if (!valid || !draft || !frequency || submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError('');
    let unconfirmed = false;
    try {
      const { phoneOffer, ...saved } = await api<Schedule & { phoneOffer?: PhoneOffer }>(
        '/api/schedules',
        {
          method: 'POST',
          body: JSON.stringify({
            title: draft.title.trim(),
            prompt: draft.prompt.trim(),
            kind: 'recurring',
            cron: scheduleExpression(frequency, time, day),
            timeZone,
          }),
          signal: AbortSignal.timeout(10000),
        },
      );
      pageDataCache.update<Schedule[]>('/api/schedules', (items) => [saved, ...(items ?? [])]);
      void pageDataCache.refresh('/api/schedules', true);
      if (mounted.current) {
        showToast({ text: t('schedules.scheduledToast', { title: saved.title }), phoneOffer });
        onCreated();
      }
    } catch (cause) {
      unconfirmed = !(cause instanceof ApiError && cause.status >= 400 && cause.status < 500);
      if (mounted.current) {
        setUncertain(unconfirmed);
        setError(unconfirmed ? t('schedules.createUnconfirmed') : errorMessage(cause));
      }
    } finally {
      submitting.current = unconfirmed;
      if (mounted.current) setBusy(false);
    }
  }
  return (
    <form
      className="schedule-timing task-schedule-form"
      aria-label={t('schedules.scheduleTaskAria')}
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      {draft ? (
        <>
          <p className="field-hint">{t('schedules.reviewRequests')}</p>
          <Field label={t('schedules.nameField')}>
            <Input
              value={draft.title}
              disabled={busy}
              required
              onChange={(event) => setDraft({ ...draft, title: event.target.value })}
            />
          </Field>
          <Field label={t('schedules.instructionsPerRun')}>
            <textarea
              className="input"
              rows={5}
              value={draft.prompt}
              disabled={busy}
              required
              onChange={(event) => setDraft({ ...draft, prompt: event.target.value })}
            />
          </Field>
          {draft.omittedSensitive && <Notice kind="info">{t('schedules.sensitiveOmitted')}</Notice>}
          {draft.hasAttachments && <Notice kind="info">{t('schedules.attachmentsOmitted')}</Notice>}
          <div className="schedule-timing-fields">
            <SchedulePicker
              label={t('schedules.repeat')}
              chooseLabel={t('schedules.chooseRepeat')}
              searchLabel={t('schedules.searchRepeat')}
              value={frequency}
              options={[{ value: '', label: t('schedules.chooseFrequencyOption') }, ...frequencies]}
              disabled={busy}
              onChange={(value) => {
                setFrequency(value as ScheduleFrequency);
                setDay('1');
              }}
            />
            {(frequency === 'weekly' || frequency === 'monthly') && (
              <SchedulePicker
                label={t(frequency === 'weekly' ? 'schedules.day' : 'schedules.dayOfMonth')}
                chooseLabel={t(
                  frequency === 'weekly' ? 'schedules.chooseDay' : 'schedules.chooseDayOfMonth',
                )}
                searchLabel={t(
                  frequency === 'weekly' ? 'schedules.searchDay' : 'schedules.searchDayOfMonth',
                )}
                value={day}
                options={
                  frequency === 'weekly'
                    ? [1, 2, 3, 4, 5, 6, 0].map((day) => ({
                        value: String(day),
                        label: t(`schedules.weekday.${weekDayKeys[day]}`),
                      }))
                    : Array.from({ length: 31 }, (_, index) => ({
                        value: String(index + 1),
                        label: String(index + 1),
                      }))
                }
                disabled={busy}
                onChange={setDay}
              />
            )}
            <Field label={t('schedules.timeField')}>
              <Input
                type="time"
                value={time}
                required
                disabled={busy}
                onChange={(event) => setTime(event.target.value)}
              />
            </Field>
            <div className="schedule-timing-field schedule-time-zone">
              <span className="field-label" id={zoneLabel}>
                {t('dateTime.timeZone')}
              </span>
              <TimeZonePicker
                value={timeZone}
                savedZone={format.timeZone}
                disabled={busy}
                labelledBy={zoneLabel}
                onChange={setTimeZone}
              />
            </div>
          </div>
          {frequency === 'monthly' && Number(day) > 28 && (
            <p className="field-hint">{t('schedules.monthsSkipped')}</p>
          )}
        </>
      ) : !error ? (
        <p role="status">{t('schedules.loadingInstructions')}</p>
      ) : null}
      {error && (
        <Notice>
          {error}
          {!draft && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setAttempt((value) => value + 1)}
            >
              {t('dialog.tryAgain')}
            </Button>
          )}
        </Notice>
      )}
      <div className="schedule-timing-actions">
        <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={onClose}>
          {t('common:cancel')}
        </Button>
        {uncertain && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => {
              void pageDataCache.refresh('/api/schedules', true);
              onClose();
              navigate('/tasks');
            }}
          >
            {t('schedules.viewSchedules')}
          </Button>
        )}
        {draft && (
          <Button type="submit" size="sm" disabled={busy || !valid}>
            {busy ? t('schedules.creating') : t('schedules.createSchedule')}
          </Button>
        )}
      </div>
    </form>
  );
}

export function ScheduleTask({ taskId, onCreated }: { taskId: string; onCreated?(): void }) {
  const { t } = useTranslation('settings');
  const [open, setOpen] = useState(false);
  return open ? (
    <TaskScheduleForm
      key={taskId}
      taskId={taskId}
      onClose={() => setOpen(false)}
      onCreated={() => {
        setOpen(false);
        onCreated?.();
      }}
    />
  ) : (
    <div className="saved-plan-footer">
      <Button type="button" variant="outline" size="sm" onClick={() => setOpen(true)}>
        {t('schedules.scheduleTask')}
      </Button>
    </div>
  );
}

export function NewPlan({ onAsk }: { onAsk(text: string): void }) {
  const { t } = useTranslation('settings');
  return (
    <Button size="sm" onClick={() => onAsk(newPlanPrompt)}>
      <Plus size={16} aria-hidden="true" />
      {t('schedules.newSchedule')}
    </Button>
  );
}
