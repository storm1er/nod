import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
} from 'react';
import { Toast } from '@base-ui/react/toast';
import { useTranslation } from 'react-i18next';
import i18n from '../lib/i18n';
import { Bug, Check, Copy, Lightbulb, MessageCircle, Paperclip, Send, X } from '../ui/icons';
import {
  feedbackAttachmentAccept,
  feedbackAttachmentMimeType,
  feedbackLimits,
  type FeedbackAttachment as SubmittedAttachment,
  type FeedbackContext,
  type FeedbackReceipt,
  type FeedbackReport,
  type FeedbackSubmission,
} from '../../shared/feedback';
import { api, ApiError, errorMessage } from '../lib/api';
import { desktopFeedbackContext } from '../lib/desktop';
import { feedbackActivitySnapshot } from '../lib/feedback-activity';
import { feedbackClientState } from '../lib/feedback-client';
import { feedbackErrorsAvailable, feedbackErrorsSnapshot } from '../lib/feedback-errors';
import { clipboardFiles } from '../lib/composer-editor';
import type { FeedbackAttachment } from '../lib/feedback-attachment';
import {
  hasFeedbackDraft,
  loadFeedbackDraft,
  readFeedbackPending,
  saveFeedbackDraft,
  writeFeedbackPending,
  type FeedbackDraft,
} from '../lib/feedback-draft';
import { readUiPreference, writeUiPreference } from '../lib/ui-preferences';
import { FeedbackAttachments } from './feedback-attachments';
import { FeedbackDiagnostics, feedbackReportData } from './feedback-diagnostics';
import { FeedbackEditor, type FeedbackEditorHandle } from './feedback-editor';
import { Button, Dialog, DialogContent, DialogTitle } from '../ui/ui';
import './feedback.css';
import './editor-formatting.css';

const categories = [
  { id: 'bug', titleKey: 'feedback.bug', icon: Bug },
  { id: 'feature', titleKey: 'feedback.idea', icon: Lightbulb },
  { id: 'other', titleKey: 'feedback.other', icon: MessageCircle },
] as const;

async function encodeAttachment(file: File): Promise<SubmittedAttachment> {
  const data = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1]);
    reader.onerror = () => reject(new Error(i18n.t('feedback.readFailed', { name: file.name })));
    reader.readAsDataURL(file);
  });
  return { name: file.name, mimeType: file.type as SubmittedAttachment['mimeType'], data };
}

type FeedbackDialogProps = {
  ownerId: string;
  open: boolean;
  onOpenChange(open: boolean): void;
  returnFocus(): HTMLElement | null;
  screenshot?: File | null;
  onDraftCleared?(): void;
};

function sameDraft(first: FeedbackDraft, second: FeedbackDraft | null) {
  return (
    !!second &&
    first.category === second.category &&
    first.feedback === second.feedback &&
    first.attachments === second.attachments &&
    first.pendingId === second.pendingId &&
    first.reportChoice === second.reportChoice
  );
}

const feedbackToasts = Toast.createToastManager();

function FeedbackToasts() {
  const { t } = useTranslation('common');
  const { toasts } = Toast.useToastManager();
  return toasts.map((toast) => (
    <Toast.Root key={toast.id} toast={toast} className="feedback-toast">
      <Check size={16} aria-hidden="true" />
      <Toast.Description render={<span />} />
      <Toast.Close aria-label={t('feedback.dismissToast')}>
        <X size={16} aria-hidden="true" />
      </Toast.Close>
    </Toast.Root>
  ));
}

export function FeedbackDialog(props: FeedbackDialogProps) {
  return <FeedbackDraftDialog key={props.ownerId} {...props} />;
}

function FeedbackDraftDialog({
  ownerId,
  open,
  onOpenChange,
  returnFocus,
  screenshot,
  onDraftCleared,
}: FeedbackDialogProps) {
  const { t } = useTranslation('common');
  const storageKey = `nod.feedback.pending.${ownerId}`;
  const reportKey = `nod.feedback.report.${ownerId}` as const;
  const [pendingId, setPendingId] = useState(() => readFeedbackPending(storageKey));
  const [kind, setKind] = useState<FeedbackSubmission['category']>('bug');
  const [feedback, setFeedback] = useState('');
  const [attachments, setAttachments] = useState<FeedbackAttachment[]>([]);
  const [reportChoice, setReportChoice] = useState<boolean | null>(() => {
    const saved = readUiPreference(reportKey);
    return saved === 'true' ? true : saved === 'false' ? false : null;
  });
  const includeReport = reportChoice ?? true;
  const [report, setReport] = useState<FeedbackReport | null>(null);
  const [reportLoading, setReportLoading] = useState(false);
  const [reportError, setReportError] = useState('');
  const [preview, setPreview] = useState(false);
  const [context, setContext] = useState<FeedbackContext | null>(null);
  const [contextError, setContextError] = useState('');
  const [development, setDevelopment] = useState(import.meta.env?.DEV === true);
  const [receipt, setReceipt] = useState<FeedbackReceipt | null>(() =>
    pendingId ? { submissionId: pendingId, status: 'unknown' } : null,
  );
  const [busy, setBusy] = useState<'sending' | 'checking' | 'repairing' | null>(null);
  const [statusCheckVersion, setStatusCheckVersion] = useState(0);
  const [error, setError] = useState('');
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copying' | 'copied'>('idle');
  const [contextAttempt, setContextAttempt] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [hydrated, setHydrated] = useState(false);
  const [draftError, setDraftError] = useState('');
  const [restoreFailed, setRestoreFailed] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [savingDraft, setSavingDraft] = useState(false);
  const active = useRef(true);
  const discardingRef = useRef(false);
  const allowSave = useRef(false);
  const storageVersion = useRef(0);
  const restoreVersion = useRef(0);
  const persisted = useRef<FeedbackDraft | null>(null);
  const dirty = useRef(false);
  const started = useRef(false);
  const dragDepth = useRef(0);
  const fileInput = useRef<HTMLInputElement>(null);
  const detailsInput = useRef<FeedbackEditorHandle>(null);
  const submission = useRef<FeedbackSubmission | null>(null);
  const reportRequest = useRef<{
    controller: AbortController;
    promise: Promise<FeedbackReport | null>;
  } | null>(null);
  const sendRequest = useRef<AbortController | null>(null);
  const statusRequest = useRef<AbortController | null>(null);
  const copyRequest = useRef<AbortController | null>(null);
  const reportRef = useRef<FeedbackReport | null>(null);
  const statusPoll = useRef<{ id: string; attempts: number } | null>(null);
  const frozen = !!busy || !!pendingId || !hydrated || discarding;
  const valid = !!feedback.trim() && feedback.length <= feedbackLimits.text;
  const draft = useMemo<FeedbackDraft>(
    () => ({
      category: kind,
      feedback,
      attachments,
      pendingId,
      reportChoice,
    }),
    [kind, feedback, attachments, pendingId, reportChoice],
  );
  const currentDraft = useRef(draft);
  currentDraft.current = draft;
  dirty.current = hydrated && !sameDraft(draft, persisted.current);

  async function restoreDraft() {
    const version = ++restoreVersion.current;
    setHydrated(false);
    setDraftError('');
    try {
      const saved = await loadFeedbackDraft(ownerId);
      if (!active.current || restoreVersion.current !== version) return;
      const value = saved ?? {
        category: 'bug' as const,
        reportChoice,
        feedback: '',
        attachments: [],
        pendingId: null,
      };
      const pending = readFeedbackPending(storageKey) ?? value.pendingId;
      persisted.current = value;
      setKind(value.category);
      setFeedback(value.feedback);
      setReportChoice(value.reportChoice ?? reportChoice);
      if (value.reportChoice !== null) writeUiPreference(reportKey, String(value.reportChoice));
      setAttachments(value.attachments);
      setPendingId(pending);
      setReceipt(pending ? { submissionId: pending, status: 'unknown' } : null);
      started.current = (!!saved && hasFeedbackDraft(saved)) || !!pending;
      allowSave.current = true;
      setRestoreFailed(false);
    } catch {
      if (!active.current || restoreVersion.current !== version) return;
      persisted.current = currentDraft.current;
      started.current = true;
      setRestoreFailed(true);
      setDraftError(t('feedback.restoreFailed'));
    } finally {
      if (active.current && restoreVersion.current === version) setHydrated(true);
    }
  }

  async function persistDraft(value: FeedbackDraft) {
    allowSave.current = true;
    const version = ++storageVersion.current;
    setSavingDraft(true);
    setRestoreFailed(false);
    try {
      await saveFeedbackDraft(ownerId, hasFeedbackDraft(value) ? value : null);
      if (!active.current || storageVersion.current !== version) return;
      persisted.current = value;
      if (sameDraft(currentDraft.current, value)) {
        dirty.current = false;
        setDraftError('');
      }
    } catch {
      if (active.current && storageVersion.current === version)
        setDraftError(t('feedback.persistFailed'));
    } finally {
      if (active.current && storageVersion.current === version) setSavingDraft(false);
    }
  }

  useEffect(() => {
    active.current = true;
    void restoreDraft();
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (!dirty.current) return;
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', beforeUnload);
    return () => {
      active.current = false;
      restoreVersion.current++;
      storageVersion.current++;
      window.removeEventListener('beforeunload', beforeUnload);
      if (dirty.current && allowSave.current)
        void saveFeedbackDraft(
          ownerId,
          hasFeedbackDraft(currentDraft.current) ? currentDraft.current : null,
        ).catch(() => {});
    };
  }, []);

  useEffect(() => {
    if (
      !hydrated ||
      discarding ||
      restoreFailed ||
      receipt?.status === 'submitted' ||
      sameDraft(draft, persisted.current)
    )
      return;
    const timer = setTimeout(() => void persistDraft(draft), 250);
    return () => clearTimeout(timer);
  }, [draft, hydrated, discarding, restoreFailed, receipt?.status]);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const native = Promise.resolve(desktopFeedbackContext());
    setContextError('');
    setContext(null);
    void Promise.allSettled([
      api<FeedbackContext>('/api/feedback/context', {
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
      }),
      native,
    ]).then(([server, native]) => {
      if (controller.signal.aborted) return;
      const device = native.status === 'fulfilled' ? native.value : undefined;
      const dev =
        device?.development ??
        (import.meta.env?.DEV === true ||
          (server.status === 'fulfilled' && server.value.development));
      setDevelopment(dev);
      if (server.status === 'rejected' || native.status === 'rejected') {
        setContextError(t('feedback.loadFailed'));
        return;
      }
      setContext({
        ...server.value,
        ...device,
        appRelease: device?.appRelease ?? server.value.appRelease,
        appModified: device?.appModified ?? server.value.appModified,
        platform: device?.platform ?? server.value.platform ?? (navigator.platform || null),
        development: dev,
      });
    });
    return () => controller.abort();
  }, [open, contextAttempt]);

  useEffect(() => {
    if (open) return;
    reportRequest.current?.controller.abort();
    reportRequest.current = null;
    copyRequest.current?.abort();
    copyRequest.current = null;
    setReportLoading(false);
    setCopyStatus('idle');
  }, [open]);

  useEffect(() => {
    if (!open || pendingId) return;
    const saved = readFeedbackPending(storageKey);
    if (!saved) return;
    started.current = true;
    setPendingId(saved);
    setReceipt({ submissionId: saved, status: 'unknown' });
  }, [open, pendingId, storageKey]);

  useEffect(() => {
    if (!open || !hydrated || pendingId || started.current) return;
    started.current = true;
    if (screenshot) addAttachments([screenshot]);
  }, [open, hydrated, pendingId, screenshot]);

  useEffect(() => {
    if (open && hydrated && !pendingId) detailsInput.current?.focus({ preventScroll: true });
  }, [open, hydrated]);

  useEffect(() => {
    if (open && valid && includeReport && !pendingId && !reportRef.current) void prepareReport();
  }, [open, valid, includeReport, pendingId]);

  useEffect(() => {
    if (copyStatus !== 'copied') return;
    const timer = setTimeout(() => setCopyStatus('idle'), 2000);
    return () => clearTimeout(timer);
  }, [copyStatus]);

  useEffect(
    () => () => {
      reportRequest.current?.controller.abort();
      sendRequest.current?.abort();
      copyRequest.current?.abort();
    },
    [],
  );

  async function prepareReport() {
    if (reportRef.current && Date.parse(reportRef.current.expiresAt) > Date.now())
      return reportRef.current;
    if (reportRequest.current) return reportRequest.current.promise;
    const controller = new AbortController();
    setReportLoading(true);
    setReportError('');
    setReport(null);
    reportRef.current = null;
    setPreview(false);
    const promise = api<FeedbackReport>('/api/feedback/report', {
      method: 'POST',
      body: JSON.stringify({
        activity: feedbackActivitySnapshot(),
        errors: feedbackErrorsSnapshot(),
        errorsAvailable: feedbackErrorsAvailable(),
        client: feedbackClientState(),
      }),
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]),
    })
      .then((snapshot) => {
        if (controller.signal.aborted) return null;
        if (!feedbackReportData(snapshot.content))
          throw new Error(i18n.t('feedback.reportUpdateNeeded'));
        reportRef.current = snapshot;
        setReport(snapshot);
        return snapshot;
      })
      .catch((cause) => {
        if (!controller.signal.aborted) setReportError(errorMessage(cause));
        return null;
      })
      .finally(() => {
        if (reportRequest.current?.controller === controller) reportRequest.current = null;
        if (!controller.signal.aborted) setReportLoading(false);
      });
    reportRequest.current = { controller, promise };
    return promise;
  }

  function resetDraft() {
    allowSave.current = true;
    const empty: FeedbackDraft = {
      category: 'bug',
      reportChoice,
      feedback: '',
      attachments: [],
      pendingId: null,
    };
    persisted.current = empty;
    currentDraft.current = empty;
    dirty.current = false;
    writeFeedbackPending(storageKey, null);
    setPendingId(null);
    submission.current = null;
    setReceipt(null);
    setBusy(null);
    started.current = false;
    setKind('bug');
    setFeedback('');
    setAttachments(empty.attachments);
    setReport(null);
    reportRef.current = null;
    setReportError('');
    setPreview(false);
    setError('');
    setDraftError('');
    setRestoreFailed(false);
    setConfirmDiscard(false);
  }

  function stopStatusCheck() {
    statusPoll.current = null;
    const controller = statusRequest.current;
    if (!controller) return;
    controller.abort();
    statusRequest.current = null;
    if (sendRequest.current === controller) sendRequest.current = null;
    setBusy(null);
  }

  async function clearDraft(accepted: boolean) {
    if (discardingRef.current || (!accepted && sendRequest.current && !statusRequest.current))
      return;
    discardingRef.current = true;
    if (!accepted) stopStatusCheck();
    ++storageVersion.current;
    setDiscarding(true);
    setSavingDraft(false);
    try {
      await saveFeedbackDraft(ownerId, null);
      if (!active.current) return;
      resetDraft();
      onDraftCleared?.();
      if (accepted) feedbackToasts.add({ description: t('feedback.thanks'), timeout: 6000 });
      onOpenChange(false);
    } catch {
      if (!active.current) return;
      setDraftError(t(accepted ? 'feedback.sentDraftRemains' : 'feedback.discardFailed'));
    } finally {
      discardingRef.current = false;
      if (active.current) {
        setBusy(null);
        setDiscarding(false);
      }
    }
  }

  function complete() {
    allowSave.current = false;
    setReceipt((current) => current && { ...current, status: 'submitted' });
    void clearDraft(true);
  }

  function applyReceipt(result: FeedbackReceipt) {
    if (result.status === 'submitted') {
      setReceipt(result);
      complete();
      return;
    }
    setReceipt(result);
    if (result.status === 'rejected') {
      writeFeedbackPending(storageKey, null);
      setPendingId(null);
      submission.current = null;
      setError(
        result.message ||
          t(feedback || attachments.length ? 'feedback.sendFailed' : 'feedback.notReceived'),
      );
    } else {
      writeFeedbackPending(storageKey, result.submissionId);
      setPendingId(result.submissionId);
    }
  }

  async function send() {
    if (!valid || frozen || sendRequest.current || !context?.enabled) return;
    const existing = readFeedbackPending(storageKey);
    if (existing) {
      setPendingId(existing);
      setReceipt({ submissionId: existing, status: 'unknown' });
      return;
    }
    if (includeReport && (!report || Date.parse(report.expiresAt) <= Date.now())) {
      setReportError(t('feedback.refreshReport'));
      setReport(null);
      reportRef.current = null;
      return;
    }
    const controller = new AbortController();
    sendRequest.current = controller;
    setBusy('sending');
    setError('');
    setReceipt(null);
    let id: string | null = null;
    try {
      const encoded = await Promise.all(attachments.map(({ file }) => encodeAttachment(file)));
      if (controller.signal.aborted) return;
      const payload: FeedbackSubmission = {
        submissionId: crypto.randomUUID(),
        category: kind,
        feedback: feedback.trim(),
        appVersion: context.appVersion,
        appRelease: context.appRelease,
        appModified: context.appModified,
        platform: context.platform,
        development: context.development,
        source: context.source,
        reportId: includeReport ? report!.id : null,
        attachments: encoded,
      };
      submission.current = payload;
      id = payload.submissionId;
      writeFeedbackPending(storageKey, id);
      setPendingId(id);
      await persistDraft({ ...currentDraft.current, pendingId: id });
      if (controller.signal.aborted) return;
      const result = await api<FeedbackReceipt>('/api/feedback', {
        method: 'POST',
        body: JSON.stringify(payload),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(90_000)]),
      });
      if (!controller.signal.aborted) applyReceipt(result);
    } catch (cause) {
      if (controller.signal.aborted) return;
      const rejected =
        cause instanceof ApiError &&
        ((cause.status >= 400 && cause.status < 500 && ![408, 409].includes(cause.status)) ||
          cause.status === 503);
      if (id && !rejected) applyReceipt({ submissionId: id, status: 'unknown' });
      else {
        writeFeedbackPending(storageKey, null);
        setPendingId(null);
        submission.current = null;
        setError(errorMessage(cause));
        if (cause instanceof ApiError && cause.status === 410) {
          setReport(null);
          reportRef.current = null;
          setReportError(t('feedback.refreshReport'));
        }
      }
    } finally {
      if (sendRequest.current === controller) sendRequest.current = null;
      if (!controller.signal.aborted) setBusy(null);
    }
  }

  async function checkStatus() {
    if (!pendingId || busy || sendRequest.current || discardingRef.current) return;
    const controller = new AbortController();
    sendRequest.current = controller;
    statusRequest.current = controller;
    setBusy('checking');
    setError('');
    try {
      const result = await api<FeedbackReceipt>(`/api/feedback/${pendingId}`, {
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(90_000)]),
      });
      if (!controller.signal.aborted && !discardingRef.current) applyReceipt(result);
    } catch {
      if (!controller.signal.aborted) setError(t('feedback.checkFailed'));
    } finally {
      if (sendRequest.current === controller) sendRequest.current = null;
      if (statusRequest.current === controller) statusRequest.current = null;
      if (!controller.signal.aborted) {
        setBusy(null);
        setStatusCheckVersion((value) => value + 1);
      }
    }
  }

  useEffect(() => {
    if (!open) {
      statusPoll.current = null;
      return;
    }
    if (
      !hydrated ||
      !pendingId ||
      receipt?.status !== 'unknown' ||
      busy ||
      discarding ||
      confirmDiscard
    )
      return;
    if (statusPoll.current?.id !== pendingId) statusPoll.current = { id: pendingId, attempts: 0 };
    if (statusPoll.current.attempts >= 15) return;
    const delay = statusPoll.current.attempts
      ? Math.min(10_000 * 2 ** (statusPoll.current.attempts - 1), 60_000)
      : 2_000;
    const timer = setTimeout(() => {
      if (discardingRef.current || sendRequest.current || statusPoll.current?.id !== pendingId)
        return;
      statusPoll.current.attempts++;
      void checkStatus();
    }, delay);
    return () => clearTimeout(timer);
  }, [
    open,
    hydrated,
    pendingId,
    receipt?.status,
    busy,
    discarding,
    confirmDiscard,
    statusCheckVersion,
  ]);

  async function retryAttachments() {
    if (!pendingId || busy || sendRequest.current || !receipt?.canRetryAttachments) return;
    const controller = new AbortController();
    sendRequest.current = controller;
    setBusy('repairing');
    setError('');
    try {
      const result = await api<FeedbackReceipt>(`/api/feedback/${pendingId}/retry`, {
        method: 'POST',
        body: '{}',
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(90_000)]),
      });
      if (!controller.signal.aborted) applyReceipt(result);
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 410) {
        setReceipt({ ...receipt, canRetryAttachments: false });
        setError(t('feedback.attachmentsGone'));
      } else {
        applyReceipt({ submissionId: pendingId, status: 'unknown' });
      }
    } finally {
      if (sendRequest.current === controller) sendRequest.current = null;
      if (!controller.signal.aborted) setBusy(null);
    }
  }

  async function copyReport() {
    if (frozen || copyRequest.current) return;
    const controller = new AbortController();
    copyRequest.current = controller;
    setCopyStatus('copying');
    setError('');
    try {
      const snapshot = await prepareReport();
      if (controller.signal.aborted) return;
      if (!snapshot) {
        setCopyStatus('idle');
        setError(t('feedback.copyTraceFailed'));
        return;
      }
      await navigator.clipboard.writeText(snapshot.content);
      if (!controller.signal.aborted) setCopyStatus('copied');
    } catch (cause) {
      if (!controller.signal.aborted) {
        setCopyStatus('idle');
        setError(errorMessage(cause));
      }
    } finally {
      if (copyRequest.current === controller) copyRequest.current = null;
    }
  }

  function attachmentError(files: File[]) {
    if (files.length > feedbackLimits.attachments)
      return t('feedback.tooManyFiles', { max: feedbackLimits.attachments });
    if (files.some((file) => !feedbackAttachmentMimeType(file))) return t('feedback.badFileType');
    if (files.some((file) => !file.size || file.size > feedbackLimits.attachmentBytes))
      return t('feedback.badFileSize');
    if (files.reduce((total, file) => total + file.size, 0) > feedbackLimits.totalAttachmentBytes)
      return t('feedback.totalSize');
    return '';
  }

  function addAttachments(files: File[]) {
    if (frozen || !files.length) return;
    const named = files.map((file, index) => {
      const name = file.name
        .replace(/[\\/\x00-\x1f\x7f]/g, '-')
        .trim()
        .slice(0, 160);
      const type = feedbackAttachmentMimeType(file) ?? file.type;
      return name
        ? new File([file], name, { type, lastModified: file.lastModified })
        : new File(
            [file],
            `attachment-${attachments.length + index + 1}.${type.split('/')[1] || 'txt'}`,
            { type },
          );
    });
    const next = [...attachments, ...named.map((file) => ({ id: crypto.randomUUID(), file }))];
    const failure = attachmentError(next.map(({ file }) => file));
    setError(failure);
    if (!failure) setAttachments(next);
  }

  function paste(event: ClipboardEvent) {
    if (frozen || event.defaultPrevented) return;
    const files = clipboardFiles(event.clipboardData);
    if (!files.length) return;
    if (!event.clipboardData.getData('text/plain')) event.preventDefault();
    addAttachments(files);
  }

  function drop(event: DragEvent) {
    dragDepth.current = 0;
    setDragging(false);
    if (!event.dataTransfer.types.includes('Files')) return;
    event.preventDefault();
    if (!frozen) addAttachments(Array.from(event.dataTransfer.files));
  }

  function sendForm(event: FormEvent) {
    event.preventDefault();
    if (!frozen) void send();
  }

  const copyButton = (
    <Button
      type="button"
      variant="ghost"
      disabled={frozen || copyStatus === 'copying'}
      onClick={() => void copyReport()}
    >
      <Copy size={16} aria-hidden="true" />
      {t(
        copyStatus === 'copying'
          ? 'feedback.copying'
          : copyStatus === 'copied'
            ? 'feedback.copied'
            : 'feedback.copyReport',
      )}
    </Button>
  );

  return (
    <>
      <Dialog
        open={open}
        onOpenChange={(value) => {
          if ((busy && busy !== 'checking') || discarding) return;
          if (!value) stopStatusCheck();
          if (!value && dirty.current && !restoreFailed && receipt?.status !== 'submitted')
            void persistDraft(currentDraft.current);
          onOpenChange(value);
        }}
      >
        <DialogContent
          className="feedback-dialog"
          data-busy={(!!busy && busy !== 'checking') || discarding}
          initialFocus={() => {
            if (!detailsInput.current) return true;
            detailsInput.current.focus();
            return false;
          }}
          finalFocus={() => {
            const target = returnFocus();
            return target?.isConnected ? target : true;
          }}
        >
          <header className="feedback-header">
            <DialogTitle>{t('feedback.title')}</DialogTitle>
          </header>
          <form className="feedback-form" onSubmit={sendForm}>
            <div
              className="feedback-body"
              data-dragging={dragging || undefined}
              onPaste={paste}
              onDragEnter={(event) => {
                if (frozen || !event.dataTransfer.types.includes('Files')) return;
                event.preventDefault();
                dragDepth.current++;
                setDragging(true);
              }}
              onDragOver={(event) => {
                if (!event.dataTransfer.types.includes('Files')) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = frozen ? 'none' : 'copy';
              }}
              onDragLeave={() => {
                dragDepth.current = Math.max(0, dragDepth.current - 1);
                if (!dragDepth.current) setDragging(false);
              }}
              onDrop={drop}
            >
              {(!pendingId || feedback) && (
                <>
                  <div
                    className="feedback-category-options"
                    role="group"
                    aria-label={t('feedback.typeAria')}
                  >
                    {categories.map((item) => (
                      <button
                        type="button"
                        key={item.id}
                        className={`feedback-category-option ${kind === item.id ? 'selected' : ''}`}
                        aria-pressed={kind === item.id}
                        disabled={frozen}
                        onClick={() => {
                          setKind(item.id);
                          setPreview(false);
                        }}
                      >
                        <item.icon size={16} aria-hidden="true" />
                        {t(item.titleKey)}
                      </button>
                    ))}
                  </div>
                  <div className="feedback-composer">
                    <FeedbackEditor
                      ref={detailsInput}
                      disabled={frozen}
                      value={feedback}
                      onChange={setFeedback}
                      onSubmit={() => void send()}
                      onUpload={addAttachments}
                      placeholder={
                        kind === 'bug'
                          ? t('feedback.placeholderBug')
                          : kind === 'feature'
                            ? t('feedback.placeholderFeature')
                            : t('feedback.placeholderOther')
                      }
                    />
                    <FeedbackAttachments
                      files={attachments}
                      disabled={frozen}
                      onRemove={(index) => {
                        setAttachments(attachments.filter((_, value) => value !== index));
                        setError('');
                      }}
                      onReplace={(index, file) => {
                        const next = attachments.map((current, value) =>
                          value === index ? file : current,
                        );
                        const failure = attachmentError(next.map(({ file }) => file));
                        setError(failure);
                        if (failure) return false;
                        setAttachments(next);
                        return true;
                      }}
                    />
                    <div className="feedback-composer-toolbar">
                      <input
                        type="file"
                        ref={fileInput}
                        hidden
                        multiple
                        accept={feedbackAttachmentAccept}
                        disabled={frozen}
                        onChange={(event) => {
                          addAttachments(Array.from(event.target.files ?? []));
                          event.target.value = '';
                        }}
                      />
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        aria-label={t('feedback.attachAria')}
                        title={t('feedback.attachAria')}
                        disabled={frozen}
                        onClick={() => fileInput.current?.click()}
                      >
                        <Paperclip size={16} aria-hidden="true" />
                      </Button>
                    </div>
                  </div>
                  {(!pendingId || submission.current) && (
                    <FeedbackDiagnostics
                      included={includeReport}
                      report={report}
                      preview={preview}
                      loading={reportLoading}
                      error={reportError}
                      frozen={frozen}
                      onToggleIncluded={() => {
                        setReportChoice(!includeReport);
                        writeUiPreference(reportKey, String(!includeReport));
                        setPreview(false);
                      }}
                      onReview={async () => {
                        if (report) setPreview(!preview);
                        else if (!frozen && (await prepareReport())) setPreview(true);
                      }}
                      onRefresh={() => void prepareReport()}
                    />
                  )}
                </>
              )}
            </div>
            {!hydrated && (
              <p className="feedback-draft-status" role="status">
                {t('feedback.restoring')}
              </p>
            )}
            {draftError && (
              <div className="feedback-send-notice" role="alert">
                <span>{draftError}</span>
                <button
                  type="button"
                  className="feedback-text-action"
                  disabled={!!busy || discarding || savingDraft}
                  onClick={() => {
                    if (receipt?.status === 'submitted') complete();
                    else if (confirmDiscard) void clearDraft(false);
                    else void persistDraft(currentDraft.current);
                  }}
                >
                  {receipt?.status === 'submitted' || confirmDiscard
                    ? t('tryAgain')
                    : t('feedback.saveDraft')}
                </button>
              </div>
            )}
            {confirmDiscard && (
              <div className="feedback-send-notice" role="alert">
                <strong>{t('feedback.discardTitle')}</strong>
                <span>
                  {t(pendingId ? 'feedback.discardBodyPending' : 'feedback.discardBodySimple')}
                </span>
                <div className="feedback-draft-actions">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={discarding}
                    onClick={() => setConfirmDiscard(false)}
                  >
                    {t('feedback.keepDraft')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    disabled={discarding || (!!busy && busy !== 'checking')}
                    onClick={() => void clearDraft(false)}
                  >
                    {discarding ? t('feedback.discarding') : t('feedback.discardDraft')}
                  </Button>
                </div>
              </div>
            )}
            {context?.enabled && context.recipient && (
              <p className="feedback-send-notice">
                {t('feedback.sendNotice', { recipient: context.recipient })}
              </p>
            )}
            {(contextError || (context && !context.enabled)) && (
              <div className="feedback-send-notice" role={contextError ? 'alert' : 'status'}>
                <span>{contextError || t('feedback.sendDisabled')}</span>
                {contextError && (
                  <button
                    type="button"
                    className="feedback-text-action"
                    disabled={!!busy}
                    onClick={() => setContextAttempt((value) => value + 1)}
                  >
                    {t('tryAgain')}
                  </button>
                )}
              </div>
            )}
            {receipt && ['unknown', 'partial'].includes(receipt.status) && (
              <div className="feedback-send-notice" role="alert">
                <strong>
                  {receipt.status === 'partial'
                    ? t('feedback.partialTitle')
                    : t('feedback.unknownTitle')}
                </strong>
                <span>
                  {receipt.message ||
                    (receipt.status === 'partial'
                      ? receipt.canRetryAttachments
                        ? t('feedback.partialRetry')
                        : t('feedback.partialFinish')
                      : t('feedback.unknownBody'))}
                </span>
                {receipt.issueUrl && (
                  <a href={receipt.issueUrl} target="_blank" rel="noreferrer">
                    {t('feedback.viewFeedback')}
                  </a>
                )}
                {receipt.status === 'unknown' ? (
                  <button
                    type="button"
                    className="feedback-text-action"
                    disabled={!!busy}
                    onClick={() => void checkStatus()}
                  >
                    {busy === 'checking' ? t('feedback.checking') : t('feedback.checkStatus')}
                  </button>
                ) : (
                  <>
                    {receipt.canRetryAttachments && (
                      <button
                        type="button"
                        className="feedback-text-action"
                        disabled={!!busy}
                        onClick={() => void retryAttachments()}
                      >
                        {busy === 'repairing'
                          ? t('feedback.retrying')
                          : t('feedback.retryAttachments')}
                      </button>
                    )}
                    <button
                      type="button"
                      className="feedback-text-action"
                      disabled={!!busy}
                      onClick={complete}
                    >
                      {t('feedback.finishWithout')}
                    </button>
                  </>
                )}
              </div>
            )}
            {error && (
              <p className="feedback-send-notice" role="alert">
                {error}
              </p>
            )}
            <footer className="feedback-footer">
              <div className="feedback-footer-actions">
                {development && copyButton}
                {hydrated && hasFeedbackDraft(draft) && !confirmDiscard && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={(!!busy && busy !== 'checking') || discarding}
                    onClick={() => setConfirmDiscard(true)}
                  >
                    {t('feedback.discardDraft')}
                  </Button>
                )}
              </div>
              <Button
                type="submit"
                disabled={
                  frozen ||
                  !valid ||
                  !context?.enabled ||
                  (includeReport && (!report || reportLoading))
                }
              >
                <Send size={16} aria-hidden="true" />
                {busy === 'sending' ? t('feedback.sending') : t('feedback.sendFeedback')}
              </Button>
            </footer>
          </form>
        </DialogContent>
      </Dialog>
      <Toast.Provider toastManager={feedbackToasts}>
        <Toast.Portal>
          <Toast.Viewport>
            <FeedbackToasts />
          </Toast.Viewport>
        </Toast.Portal>
      </Toast.Provider>
    </>
  );
}
