import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Trash2 } from '../ui/icons';
import {
  AlertDialog,
  AlertDialogTrigger,
  Button,
  DialogContent,
  DialogDescription,
  DialogTitle,
  Notice,
} from '../ui/ui';
import type { Schedule } from '../../shared/contracts';
import { api, ApiError, errorMessage, requestAccountVersion } from '../lib/api';
import { pageDataCache } from '../lib/page-data-cache';
import {
  reconcileSchedule,
  schedulesPath,
  uncertainScheduleMutation,
} from '../lib/schedule-reconciliation';

export function DeletePlan({ id, title }: { id: string; title: string }) {
  const { t } = useTranslation('settings');
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [retryable, setRetryable] = useState(false);
  const [error, setError] = useState('');
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  function removed(schedules?: Schedule[]) {
    setOpen(false);
    setError('');
    setUncertain(false);
    setRetryable(false);
    pageDataCache.update<Schedule[]>(
      schedulesPath,
      (items) => schedules ?? (items ? items.filter((item) => item.id !== id) : null),
    );
    void pageDataCache.refresh(schedulesPath, true);
    queueMicrotask(() =>
      document.querySelector<HTMLButtonElement>('.secondary-heading button')?.focus(),
    );
  }
  async function verify(controller: AbortController, accountVersion: number, checked = false) {
    const result = await reconcileSchedule(
      id,
      (schedule) => schedule === undefined,
      accountVersion,
      controller.signal,
    );
    if (result.status === 'aborted') return;
    if (result.status === 'confirmed') {
      removed(result.schedules);
      return;
    }
    if (result.schedules) pageDataCache.update<Schedule[]>(schedulesPath, () => result.schedules!);
    const canRetry = checked && result.schedules?.some((schedule) => schedule.id === id) === true;
    setUncertain(true);
    setRetryable(canRetry);
    setError(canRetry ? t('schedules.deleteRetry') : t('schedules.deleteUnknown'));
  }
  async function remove(retrying = false) {
    if (request.current || (uncertain && !retrying)) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setUncertain(false);
    setRetryable(false);
    setError('');
    const accountVersion = requestAccountVersion();
    try {
      await api(`${schedulesPath}/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(45_000)]),
      });
      if (controller.signal.aborted || accountVersion !== requestAccountVersion()) return;
      removed();
    } catch (cause) {
      if (controller.signal.aborted || accountVersion !== requestAccountVersion()) return;
      if (uncertainScheduleMutation(cause) || (cause instanceof ApiError && cause.status === 404))
        await verify(controller, accountVersion);
      else {
        setError(errorMessage(cause));
        void pageDataCache.refresh(schedulesPath, true);
      }
    } finally {
      if (request.current === controller) request.current = null;
      if (!controller.signal.aborted) {
        setBusy(false);
      }
    }
  }
  async function check() {
    if (request.current || !uncertain) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    try {
      await verify(controller, requestAccountVersion(), true);
    } finally {
      if (request.current === controller) request.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  function retry() {
    if (retryable) void remove(true);
  }
  function close() {
    setOpen(false);
    setRetryable(false);
  }
  return (
    <AlertDialog
      open={open}
      onOpenChange={(value) => {
        if (busy) return;
        if (value) setOpen(true);
        else close();
      }}
    >
      <AlertDialogTrigger
        render={
          <Button
            variant="ghost"
            size="icon"
            aria-label={t('schedules.deleteAria', { title })}
            title={t('schedules.delete')}
            onClick={() => !uncertain && setError('')}
          />
        }
      >
        <Trash2 size={16} aria-hidden="true" />
      </AlertDialogTrigger>
      <DialogContent
        className="delete-plan-dialog"
        initialFocus={() => document.querySelector<HTMLButtonElement>('[data-keep-plan]')}
      >
        <DialogTitle>{t('schedules.deleteTitle')}</DialogTitle>
        <DialogDescription>
          {title}
          <span>{t('schedules.deleteBody')}</span>
        </DialogDescription>
        {error && <Notice kind={uncertain ? 'info' : 'error'}>{error}</Notice>}
        <div className="delete-plan-actions">
          <Button variant="ghost" data-keep-plan disabled={busy} onClick={close}>
            {uncertain ? t('common:close') : t('schedules.keepSchedule')}
          </Button>
          {uncertain && (
            <>
              <Button variant="outline" disabled={busy} onClick={() => void check()}>
                {t('schedules.checkStatus')}
              </Button>
              {retryable && (
                <Button variant="destructive" disabled={busy} onClick={retry}>
                  {t('schedules.tryDeletingAgain')}
                </Button>
              )}
            </>
          )}
          <Button variant="destructive" disabled={busy || uncertain} onClick={() => void remove()}>
            {busy ? t('schedules.deleting') : t('schedules.deleteSchedule')}
          </Button>
        </div>
      </DialogContent>
    </AlertDialog>
  );
}
