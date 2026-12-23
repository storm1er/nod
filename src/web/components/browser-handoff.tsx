import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { ArrowLeft, Keyboard, LockKeyhole, Maximize2, Minimize2, RotateCw } from '../ui/icons';
import type { BrowserHandoffInput } from '../../shared/browser-handoff';
import i18n from '../lib/i18n';
import { ApiError, api, apiStream, errorMessage } from '../lib/api';
import { browserFrames } from '../lib/browser-frames';
import { analyticsForCurrentSession } from '../lib/analytics';
import { isPrimaryModifier } from '../lib/navigation';
import { BrandMark } from './brand';
import { Button, Loading } from '../ui/ui';

const namedKeys = new Set([
  'Enter',
  'Tab',
  'Backspace',
  'Delete',
  'Escape',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'PageUp',
  'PageDown',
]);
const buttons = ['left', 'middle', 'right'] as const;
const batchBytes = 64 * 1024;
const textPiece = 2000;
const encoder = new TextEncoder();
const revealed = new Set<string>();

async function post<T = unknown>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
  try {
    return await api<T>(path, {
      method: 'POST',
      body: JSON.stringify(body),
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(75_000)])
        : AbortSignal.timeout(75_000),
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'TimeoutError')
      throw new Error(i18n.t('browserHandoff.notConfirmed'));
    throw error;
  }
}

export function BrowserHandoff({
  turnId,
  paused = false,
  onKeep,
}: {
  turnId: string;
  paused?: boolean;
  onKeep?(keep: boolean): void;
}) {
  const { t } = useTranslation('common');
  const screen = useRef<HTMLDivElement>(null);
  const keyboard = useRef<HTMLTextAreaElement>(null);
  const typed = useRef('');
  const drag = useRef<{ x: number; y: number } | null>(null);
  const [touch] = useState(() => window.matchMedia('(any-pointer: coarse)').matches);
  const dialog = useRef<HTMLDivElement>(null);
  const pending = useRef<BrowserHandoffInput[]>([]);
  const sending = useRef<Promise<void> | null>(null);
  const lifetime = useRef(new AbortController());
  const clipboardCopies = useRef(
    new Map<
      BrowserHandoffInput,
      { resolve(value: Blob): void; reject(reason: unknown): void; writing: Promise<void> }
    >(),
  );
  const imageLoad = useRef<{
    url: string;
    resolve: () => void;
    reject: (reason: unknown) => void;
  } | null>(null);
  const pressed = useRef<(typeof buttons)[number] | null>(null);
  const pasteFallback = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pasteToken = useRef(0);
  const [attempt, setAttempt] = useState(0);
  const [live, setLive] = useState(false);
  const [shown, setShown] = useState(false);
  const [failures, setFailures] = useState(0);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState<'back' | 'reload' | 'resize' | null>(null);
  const [returning, setReturning] = useState(false);
  const [closed, setClosed] = useState(false);
  const [returned, setReturned] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [naturalSize, setNaturalSize] = useState({ width: 0, height: 0 });
  const [frame, setFrame] = useState('');
  const [origin, setOrigin] = useState<string>();
  const [savable, setSavable] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [saveError, setSaveError] = useState('');
  const unavailable = failures >= 3;

  function clearPasteFallback() {
    pasteToken.current += 1;
    if (pasteFallback.current === null) return;
    clearTimeout(pasteFallback.current);
    pasteFallback.current = null;
  }

  function stopInput(controller: AbortController = lifetime.current) {
    clearPasteFallback();
    controller.abort();
    pending.current.length = 0;
    for (const copy of clipboardCopies.current.values()) copy.reject(controller.signal.reason);
    clipboardCopies.current.clear();
  }

  useEffect(() => {
    if (closed) return;
    if (lifetime.current.signal.aborted) lifetime.current = new AbortController();
    const controller = lifetime.current;
    return () => stopInput(controller);
  }, [closed]);

  function flush(): Promise<void> {
    const signal = lifetime.current.signal;
    sending.current ??= (async () => {
      while (pending.current.length && !signal.aborted) {
        const inputs: BrowserHandoffInput[] = [];
        let bytes = 0;
        for (const input of pending.current) {
          const size = encoder.encode(JSON.stringify(input)).length;
          if (
            inputs.length &&
            (bytes + size > batchBytes || input.type === 'copy' || inputs.at(-1)?.type === 'copy')
          )
            break;
          inputs.push(input);
          bytes += size;
        }
        pending.current.splice(0, inputs.length);
        try {
          const result = await post<{ copiedText?: string }>(
            '/api/browser-handoff',
            { turnId, inputs },
            signal,
          );
          if (signal.aborted) return;
          if (inputs.some((input) => input.type !== 'mouse' || input.event !== 'move'))
            setError('');
          const copy = inputs.find((input) => input.type === 'copy');
          const deferred = copy ? clipboardCopies.current.get(copy) : undefined;
          const copiedText =
            typeof result.copiedText === 'string' && result.copiedText.length
              ? result.copiedText
              : undefined;
          if (copy) clipboardCopies.current.delete(copy);
          if (deferred) {
            if (copiedText) {
              void deferred.writing.catch(() => {
                if (!signal.aborted) setError(t('browserHandoff.copyFailed'));
              });
              deferred.resolve(new Blob([copiedText], { type: 'text/plain' }));
            } else deferred.reject(new Error(t('browserHandoff.noSelection')));
          } else if (copy && copiedText)
            try {
              void navigator.clipboard.writeText(copiedText).catch(() => {
                if (!signal.aborted) setError(t('browserHandoff.copyFailed'));
              });
            } catch {
              setError(t('browserHandoff.copyFailed'));
            }
        } catch (reason) {
          if (signal.aborted) return;
          for (const input of [...inputs, ...pending.current]) {
            const deferred = clipboardCopies.current.get(input);
            if (!deferred) continue;
            clipboardCopies.current.delete(input);
            deferred.reject(reason);
          }
          setError(errorMessage(reason));
          setLive(false);
          pending.current.length = 0;
          setAttempt((value) => value + 1);
          throw reason;
        }
      }
    })().finally(() => {
      sending.current = null;
      if (pending.current.length && !signal.aborted) void flush().catch(() => {});
    });
    return sending.current;
  }

  function queue(input: BrowserHandoffInput) {
    if (!live || returning || loading) return;
    const queued = pending.current;
    const last = queued.at(-1);
    if (
      last?.type === 'mouse' &&
      last.event === 'move' &&
      input.type === 'mouse' &&
      input.event === 'move'
    )
      queued[queued.length - 1] = input;
    else if (last?.type === 'wheel' && input.type === 'wheel')
      queued[queued.length - 1] = {
        type: 'wheel',
        deltaX: last.deltaX + input.deltaX,
        deltaY: last.deltaY + input.deltaY,
      };
    else if (
      last?.type === 'text' &&
      input.type === 'text' &&
      last.text.length + input.text.length <= textPiece
    )
      queued[queued.length - 1] = { type: 'text', text: last.text + input.text };
    else queued.push(input);
    void flush().catch(() => {});
  }

  function zoom(element: HTMLImageElement) {
    const box = element.getBoundingClientRect();
    if (!box.width || !box.height || !naturalSize.width || !naturalSize.height) return null;
    return {
      box,
      scale: Math.min(box.width / naturalSize.width, box.height / naturalSize.height),
    };
  }

  function point(element: HTMLImageElement, clientX: number, clientY: number, clamp = false) {
    const shown = zoom(element);
    if (!shown) return null;
    const { box, scale } = shown;
    const width = naturalSize.width * scale;
    const height = naturalSize.height * scale;
    const x = (clientX - box.left - (box.width - width) / 2) / width;
    const y = (clientY - box.top - (box.height - height) / 2) / height;
    if (clamp) return { x: Math.min(1, Math.max(0, x)), y: Math.min(1, Math.max(0, y)) };
    return x < 0 || x > 1 || y < 0 || y > 1 ? null : { x, y };
  }

  function forget() {
    typed.current = '';
    if (keyboard.current) keyboard.current.value = '';
  }

  function retype(next: string) {
    const before = Array.from(typed.current);
    const after = Array.from(next);
    let same = 0;
    while (same < before.length && same < after.length && before[same] === after[same]) same++;
    for (let index = same; index < before.length; index++) queue({ type: 'key', key: 'Backspace' });
    const text = after.slice(same).join('');
    if (text) queue({ type: 'text', text });
    typed.current = next;
  }

  function typing(event: React.FormEvent<HTMLTextAreaElement>) {
    if ((event.nativeEvent as InputEvent).isComposing) return;
    const field = event.currentTarget;
    const [line, ...rest] = field.value.split('\n');
    retype(line);
    if (rest.length) {
      queue({ type: 'key', key: 'Enter' });
      return forget();
    }
    if (!touch || line.length > 64) forget();
  }

  function showKeyboard() {
    keyboard.current?.blur();
    keyboard.current?.focus();
  }

  function mouse(event: React.MouseEvent<HTMLImageElement>, kind: 'move' | 'down' | 'up') {
    const button = buttons[event.button];
    if (kind !== 'move' && !button) return event.preventDefault();
    if (!live || returning || loading) return;
    if (kind === 'up') {
      if (pressed.current === button) release(event);
      return;
    }
    const at = point(event.currentTarget, event.clientX, event.clientY);
    if (!at) return;
    if (kind === 'down') {
      event.preventDefault();
      if (keyboard.current && document.activeElement === keyboard.current)
        retype(keyboard.current.value);
      forget();
      if (document.activeElement !== keyboard.current)
        screen.current?.focus({ preventScroll: true });
      pressed.current = button;
    }
    queue({ type: 'mouse', event: kind, ...at, ...(kind === 'move' ? {} : { button }) });
  }

  function release(event: React.MouseEvent<HTMLImageElement>) {
    const button = pressed.current;
    if (!button) return;
    pressed.current = null;
    const at = point(event.currentTarget, event.clientX, event.clientY, true);
    if (at) queue({ type: 'mouse', event: 'up', ...at, button });
  }

  function copy() {
    if (!live || returning || loading) return;
    const input: BrowserHandoffInput = { type: 'copy' };
    if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
      let resolve!: (value: Blob) => void;
      let reject!: (reason: unknown) => void;
      const data = new Promise<Blob>((done, fail) => {
        resolve = done;
        reject = fail;
      });
      try {
        const writing = navigator.clipboard.write([new ClipboardItem({ 'text/plain': data })]);
        void writing.catch(() => {});
        clipboardCopies.current.set(input, { resolve, reject, writing });
      } catch {}
    }
    queue(input);
  }

  function key(event: React.KeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.target !== event.currentTarget) {
      if (event.target !== keyboard.current) return;
      if (namedKeys.has(event.key)) {
        if (event.altKey || event.ctrlKey || event.metaKey) return event.preventDefault();
        if (event.key === 'Backspace' && keyboard.current?.value) return;
        forget();
      } else if ((!event.ctrlKey && !event.metaKey) || event.getModifierState('AltGraph')) return;
    }
    const mac = /Mac|iPhone|iPad/.test(window.navigator.platform);
    if (
      event.key.length === 1 &&
      !event.metaKey &&
      (event.getModifierState('AltGraph') || (!event.ctrlKey && (!event.altKey || mac)))
    ) {
      event.preventDefault();
      return queue({ type: 'text', text: event.key });
    }
    if (event.altKey) return;
    const letter = event.key.toLowerCase();
    if (event.ctrlKey || event.metaKey) {
      if (!isPrimaryModifier(event, mac) || !/^[a-z0-9]$/.test(letter)) return;
      if (letter === 'v') {
        if (typeof navigator.clipboard?.readText === 'function') {
          clearPasteFallback();
          const token = pasteToken.current;
          pasteFallback.current = setTimeout(() => {
            pasteFallback.current = null;
            if (pasteToken.current !== token || lifetime.current.signal.aborted) return;
            void navigator.clipboard
              .readText()
              .then((text) => {
                if (text && pasteToken.current === token && !lifetime.current.signal.aborted)
                  pasteText(text);
              })
              .catch(() => {});
          }, 0);
        }
        return;
      }
      event.preventDefault();
      if (letter === 'c' && !event.shiftKey) return copy();
      return queue({ type: 'key', key: `Control+${event.shiftKey ? 'Shift+' : ''}${letter}` });
    }
    if (namedKeys.has(event.key)) {
      event.preventDefault();
      return queue({
        type: 'key',
        key: `${event.shiftKey ? 'Shift+' : ''}${event.key}`,
      });
    }
  }

  function pasteText(raw: string) {
    const text = raw.replace(/\r\n?/g, '\n').replace(/\n+$/, '');
    for (const piece of text.match(/[\s\S]{1,2000}/gu) ?? []) queue({ type: 'text', text: piece });
  }

  function paste(event: ClipboardEvent | React.ClipboardEvent<HTMLDivElement>) {
    clearPasteFallback();
    event.preventDefault();
    const text = event.clipboardData?.getData('text/plain');
    if (text) pasteText(text);
  }

  async function navigate(action: 'back' | 'reload') {
    const capture = analyticsForCurrentSession();
    setLoading(action);
    try {
      await flush();
      await post('/api/browser-handoff/navigate', { turnId, action });
      capture('browser_handoff_action', { action });
      setError('');
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setLoading(null);
    }
  }

  async function done() {
    if (paused) return;
    const capture = analyticsForCurrentSession();
    setReturning(true);
    onKeep?.(true);
    try {
      await flush();
      const result = await post<{ savableLogin?: { host: string } }>('/api/browser-handoff/done', {
        turnId,
      });
      setSavable(Boolean(result.savableLogin));
      onKeep?.(Boolean(result.savableLogin));
      capture('browser_handoff_action', { action: 'done' });
      setReturned(true);
      stopInput();
      setClosed(true);
    } catch (reason) {
      onKeep?.(false);
      setError(errorMessage(reason));
    } finally {
      setReturning(false);
    }
  }

  async function saveLogin() {
    if (saving) return;
    setSaving(true);
    setSaveError('');
    try {
      await post('/api/browser-handoff/save-login', { turnId });
      setSaved(true);
    } catch (reason) {
      setSaveError(errorMessage(reason));
    } finally {
      setSaving(false);
    }
  }

  async function resize(value: boolean) {
    if (returning || loading) return;
    const capture = analyticsForCurrentSession();
    setLoading('resize');
    try {
      await flush();
      setLive(false);
      setShown(false);
      setExpanded(value);
      if (value !== expanded)
        capture('browser_handoff_action', { action: value ? 'expand' : 'collapse' });
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setLoading(null);
    }
  }

  useEffect(() => {
    if (closed || unavailable) return;
    const controller = new AbortController();
    const viewId = crypto.randomUUID();
    let activeSignal: AbortSignal | undefined = controller.signal;
    let current = '';
    const release = () => {
      if (imageLoad.current?.url === current) imageLoad.current = null;
      if (current) URL.revokeObjectURL(current);
      current = '';
    };
    setLive(false);
    setShown(false);
    pressed.current = null;
    setOrigin(undefined);
    setFrame('');
    void apiStream(
      `/api/browser-handoff/stream?turnId=${encodeURIComponent(turnId)}&view=${viewId}`,
      { signal: controller.signal },
      (body, signal) => {
        activeSignal = signal;
        return browserFrames(body, async (bytes) => {
          await new Promise<void>((resolve, reject) => {
            signal?.throwIfAborted();
            const url = URL.createObjectURL(new Blob([bytes], { type: 'image/jpeg' }));
            release();
            current = url;
            const finish = (error?: unknown) => {
              window.clearTimeout(timeout);
              signal?.removeEventListener('abort', abort);
              if (imageLoad.current?.url === url) imageLoad.current = null;
              if (error) reject(error);
              else resolve();
            };
            const abort = () => finish(signal?.reason);
            const timeout = window.setTimeout(
              () => finish(new Error(i18n.t('browserHandoff.frameNotLoaded'))),
              10_000,
            );
            imageLoad.current = { url, resolve: () => finish(), reject: finish };
            signal?.addEventListener('abort', abort, { once: true });
            setFrame(url);
          });
          const acknowledged = await post<{ origin?: string }>(
            '/api/browser-handoff/frame-ack',
            { turnId, view: viewId },
            signal,
          );
          if (signal?.aborted) return;
          setOrigin(acknowledged.origin);
          setLive(true);
          setShown(true);
          setFailures(0);
        });
      },
    )
      .catch((reason) => {
        if (controller.signal.aborted) return;
        setLive(false);
        if (
          activeSignal?.aborted ||
          (reason instanceof DOMException && reason.name === 'AbortError') ||
          (reason instanceof ApiError && reason.status === 423)
        ) {
          stopInput();
          setClosed(true);
          return;
        }
        setFailures((value) => value + 1);
      })
      .finally(release);
    return () => {
      controller.abort();
      release();
    };
  }, [turnId, attempt, closed, expanded, unavailable]);

  useEffect(() => {
    const element = dialog.current;
    if (!shown || !element || revealed.has(turnId)) return;
    const reveal = () => {
      if (revealed.has(turnId) || !element.getClientRects().length) return;
      revealed.add(turnId);
      observer?.disconnect();
      element.scrollIntoView({
        block: 'nearest',
        behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches
          ? 'instant'
          : 'smooth',
      });
    };
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(reveal);
    observer?.observe(element);
    reveal();
    return () => observer?.disconnect();
  }, [shown, turnId]);

  useEffect(() => {
    if (closed || live || failures >= 3) return;
    const timer = window.setTimeout(() => setFailures((value) => value + 1), 15_000);
    return () => window.clearTimeout(timer);
  }, [attempt, closed, live, failures]);

  useEffect(() => {
    if (closed || !failures || failures >= 3) return;
    const timer = window.setTimeout(() => setAttempt((value) => value + 1), 1000);
    return () => window.clearTimeout(timer);
  }, [closed, failures]);

  useEffect(() => {
    const element = screen.current;
    if (!element || closed) return;
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      const scale = event.deltaMode === 1 ? 40 : event.deltaMode === 2 ? 800 : 1;
      queue({
        type: 'wheel',
        deltaX: Math.round(event.deltaX * scale),
        deltaY: Math.round(event.deltaY * scale),
      });
    };
    const touchStart = (event: TouchEvent) => {
      const [finger] = event.touches;
      drag.current = null;
      if (event.touches.length !== 1 || !(event.target instanceof HTMLImageElement)) return;
      drag.current = { x: finger.clientX, y: finger.clientY };
    };
    const touchMove = (event: TouchEvent) => {
      const from = drag.current;
      const [finger] = event.touches;
      if (!from || event.touches.length !== 1 || !(event.target instanceof HTMLImageElement))
        return;
      const shown = zoom(event.target);
      if (!shown) return;
      const deltaX = Math.round((from.x - finger.clientX) / shown.scale);
      const deltaY = Math.round((from.y - finger.clientY) / shown.scale);
      if (!deltaX && !deltaY) return;
      const at = point(event.target, finger.clientX, finger.clientY);
      if (at) queue({ type: 'mouse', event: 'move', ...at });
      queue({ type: 'wheel', deltaX, deltaY });
      drag.current = { x: from.x - deltaX * shown.scale, y: from.y - deltaY * shown.scale };
    };
    const touchEnd = () => {
      drag.current = null;
    };
    const erase = (event: InputEvent) => {
      const field = keyboard.current;
      if (!field || event.target !== field || field.value || event.isComposing) return;
      if (event.inputType.startsWith('delete')) queue({ type: 'key', key: 'Backspace' });
    };
    element.addEventListener('wheel', wheel, { passive: false });
    element.addEventListener('touchstart', touchStart, { passive: true });
    element.addEventListener('touchmove', touchMove, { passive: true });
    element.addEventListener('touchend', touchEnd);
    element.addEventListener('touchcancel', touchEnd);
    element.addEventListener('beforeinput', erase);
    return () => {
      element.removeEventListener('wheel', wheel);
      element.removeEventListener('touchstart', touchStart);
      element.removeEventListener('touchmove', touchMove);
      element.removeEventListener('touchend', touchEnd);
      element.removeEventListener('touchcancel', touchEnd);
      element.removeEventListener('beforeinput', erase);
    };
  }, [closed, live, expanded, loading, returning, naturalSize]);

  useEffect(() => {
    if (closed) return;
    const onPaste = (event: ClipboardEvent) => {
      const element = screen.current;
      if (!element || document.activeElement !== element) return;
      if (event.defaultPrevented) return;
      paste(event);
    };
    document.addEventListener('paste', onPaste);
    return () => document.removeEventListener('paste', onPaste);
  }, [closed, live, loading, returning]);

  useEffect(() => {
    if (!expanded || closed) return;
    screen.current?.focus();
    const keydown = (event: KeyboardEvent) => {
      if (
        event.key === 'Escape' &&
        !event.defaultPrevented &&
        !event.isComposing &&
        !event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.shiftKey &&
        !screen.current?.contains(event.target as Node)
      )
        void resize(false);
    };
    window.addEventListener('keydown', keydown);
    return () => window.removeEventListener('keydown', keydown);
  }, [expanded, closed, loading, returning]);

  if (closed)
    return (
      <div className="browser-handoff-feedback">
        <p role="status">
          {returned ? t('browserHandoff.returnedToNod') : t('browserHandoff.ended')}
        </p>
        {returned &&
          savable &&
          (saved ? (
            <p role="status">{t('browserHandoff.savedToVault')}</p>
          ) : (
            <Button variant="ghost" size="sm" disabled={saving} onClick={() => void saveLogin()}>
              {t('browserHandoff.saveLogin')}
            </Button>
          ))}
        {saveError && <p role="alert">{saveError}</p>}
      </div>
    );
  const busy = returning || loading !== null;
  const status = returning
    ? t('browserHandoff.returningControl')
    : unavailable
      ? t('browserHandoff.disconnected')
      : live
        ? t('browserHandoff.youHaveControl')
        : failures
          ? t('browserHandoff.reconnecting')
          : t('browserHandoff.opening');
  const sizeToggle = (
    <Button
      variant="ghost"
      size="icon"
      onClick={() => void resize(!expanded)}
      disabled={busy}
      aria-label={expanded ? t('browserHandoff.shrink') : t('browserHandoff.enlarge')}
      title={expanded ? t('browserHandoff.shrink') : t('browserHandoff.enlarge')}
    >
      {expanded ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
    </Button>
  );
  const panel = (
    <div
      ref={dialog}
      className={`browser-handoff${expanded ? ' browser-handoff-expanded' : ''}`}
      role={expanded ? 'dialog' : undefined}
      aria-modal={expanded || undefined}
      aria-label={expanded ? t('browserHandoff.nodBrowser') : undefined}
      style={
        expanded && naturalSize.width
          ? { width: `min(${naturalSize.width + 2}px, calc(100vw - 48px))` }
          : undefined
      }
    >
      <div className="browser-handoff-header">
        <BrandMark small />
        <span className="browser-handoff-title">
          {origin?.startsWith('https:') && <LockKeyhole size={14} aria-hidden="true" />}
          <span>{origin ? new URL(origin).host : t('browserHandoff.browserFallback')}</span>
        </span>
        <span className="browser-handoff-state" role="status" aria-live="polite">
          {status}
        </span>
        {sizeToggle}
      </div>
      <div
        className="browser-handoff-screen"
        ref={screen}
        tabIndex={0}
        role="application"
        aria-disabled={!live || busy}
        aria-label={t('browserHandoff.clickToUse')}
        onKeyDown={key}
        onPaste={paste}
      >
        <textarea
          ref={keyboard}
          className="browser-handoff-keyboard"
          aria-label={t('browserHandoff.typeAria')}
          tabIndex={-1}
          autoCapitalize="off"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          onInput={typing}
          onCompositionEnd={typing}
        />
        {!unavailable && (
          <img
            key={attempt}
            src={frame || undefined}
            alt={t('browserHandoff.nodBrowser')}
            draggable={false}
            hidden={!shown}
            onLoad={(event) => {
              if (imageLoad.current?.url !== event.currentTarget.src) return;
              const { naturalWidth: width, naturalHeight: height } = event.currentTarget;
              setNaturalSize((size) =>
                size.width === width && size.height === height ? size : { width, height },
              );
              imageLoad.current.resolve();
            }}
            onError={(event) => {
              if (imageLoad.current?.url !== event.currentTarget.src) return;
              imageLoad.current?.reject(new Error(t('browserHandoff.frameNotLoaded')));
            }}
            onMouseMove={(event) => mouse(event, 'move')}
            onMouseDown={(event) => mouse(event, 'down')}
            onMouseUp={(event) => mouse(event, 'up')}
            onMouseLeave={release}
            onClick={(event) => {
              if (
                !live ||
                busy ||
                !keyboard.current ||
                !point(event.currentTarget, event.clientX, event.clientY)
              )
                return;
              const pointer = (event.nativeEvent as PointerEvent).pointerType;
              const tapped = pointer
                ? pointer === 'touch'
                : window.matchMedia('(pointer: coarse)').matches;
              (tapped || !touch ? keyboard.current : screen.current)?.focus({
                preventScroll: true,
              });
            }}
            onContextMenu={(event) => event.preventDefault()}
          />
        )}
        {unavailable ? (
          <div className="browser-handoff-recovery">
            <strong>{t('browserHandoff.couldNotConnect')}</strong>
            <p>{t('browserHandoff.waitingBody')}</p>
            <Button
              variant="outline"
              onClick={() => {
                setFailures(0);
                setShown(false);
                setError('');
                setAttempt((value) => value + 1);
              }}
            >
              {t('browserHandoff.reconnectView')}
            </Button>
          </div>
        ) : !shown ? (
          <Loading label={t('browserHandoff.openingNodBrowser')} />
        ) : null}
      </div>
      {error && (
        <p className="browser-handoff-feedback" role="alert">
          {error}
        </p>
      )}
      <div className="browser-handoff-bar">
        <div className="browser-handoff-actions">
          <Button
            variant="ghost"
            size="icon"
            onClick={() => void navigate('back')}
            disabled={!live || busy}
            aria-label={t('browserHandoff.back')}
            title={t('browserHandoff.back')}
          >
            <ArrowLeft size={16} />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            onClick={() => void navigate('reload')}
            disabled={!live || busy}
            aria-label={
              loading === 'reload' ? t('browserHandoff.reloading') : t('browserHandoff.reload')
            }
            title={t('browserHandoff.reload')}
          >
            <RotateCw size={16} className={loading ? 'spin' : undefined} />
          </Button>
          {touch && (
            <Button
              variant="ghost"
              size="icon"
              onClick={showKeyboard}
              disabled={!live || busy}
              aria-label={t('browserHandoff.keyboard')}
              title={t('browserHandoff.keyboard')}
            >
              <Keyboard size={16} />
            </Button>
          )}
        </div>
        <span>
          {paused ? t('browserHandoff.replyToContinue') : t('browserHandoff.pausedWhileUse')}
        </span>
        <div className="browser-handoff-actions">
          <Button
            onClick={() => void done()}
            disabled={busy || paused}
            title={paused ? t('browserHandoff.pausedAtLimit') : undefined}
          >
            {returning ? t('browserHandoff.returning') : t('browserHandoff.returnToNod')}
          </Button>
        </div>
      </div>
    </div>
  );
  if (!expanded) return panel;
  return (
    <>
      <div className="browser-handoff browser-handoff-placeholder">
        <span>{t('browserHandoff.largerView')}</span>
        {sizeToggle}
      </div>
      {createPortal(
        <>
          <div className="browser-handoff-overlay" onClick={() => void resize(false)} />
          {panel}
        </>,
        document.body,
      )}
    </>
  );
}
