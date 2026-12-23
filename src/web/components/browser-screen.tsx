import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Maximize2, Monitor } from '../ui/icons';
import { Button, Dialog, DialogContent, DialogTitle, Notice } from '../ui/ui';
import { post, errorMessage, apiResponse } from '../lib/api';
import { formatTime } from '../lib/date-format';
import type { CurrentBrowser } from '../../shared/contracts';
import { browserErrorMessage } from '../../shared/browser-errors';

export function BrowserScreen({
  data,
  onStopped,
}: {
  data: { currentBrowser?: CurrentBrowser | null } | null;
  onStopped(browserId: string): void;
}) {
  const { t } = useTranslation('common');
  const browserId = data?.currentBrowser?.browserId;
  const activity = useRef(data?.currentBrowser?.lastActivityAt);
  activity.current = data?.currentBrowser?.lastActivityAt;
  const [error, setError] = useState('');
  const [stoppingBrowser, setStoppingBrowser] = useState<string>();
  const [screen, setScreen] = useState('');
  const [screenThread, setScreenThread] = useState<string>();
  const currentScreen = screenThread === browserId ? screen : '';
  const [screenState, setScreenState] = useState(t('browserScreen.waitingSession'));
  const [updated, setUpdated] = useState<Date | null>(null);
  const [enlarged, setEnlarged] = useState(false);
  const [captureAttempt, setCaptureAttempt] = useState(0);
  const [capturePaused, setCapturePaused] = useState(false);
  const imageUrl = useRef('');
  useEffect(() => {
    if (!currentScreen) setEnlarged(false);
  }, [currentScreen]);
  useEffect(() => {
    let stopped = false,
      timer: ReturnType<typeof setTimeout>;
    let blockedActivity: string | null = null;
    const controller = new AbortController();
    setScreen('');
    setUpdated(null);
    setCapturePaused(false);
    if (imageUrl.current) URL.revokeObjectURL(imageUrl.current);
    imageUrl.current = '';
    setScreenState(browserId ? t('browserScreen.openingView') : t('browserScreen.appearsHere'));
    async function frame() {
      if (
        !browserId ||
        document.hidden ||
        (blockedActivity !== null && blockedActivity === (activity.current ?? ''))
      ) {
        if (!stopped) timer = setTimeout(() => void frame(), 1000);
        return;
      }
      blockedActivity = null;
      setCapturePaused(false);
      const requestedActivity = activity.current ?? '';
      try {
        const response = await apiResponse('/api/browser/screen', {
          cache: 'no-store',
          credentials: 'same-origin',
          signal: controller.signal,
        });
        if (stopped) return;
        if (!response.ok) {
          setScreen('');
          setUpdated(null);
          if (imageUrl.current) URL.revokeObjectURL(imageUrl.current);
          imageUrl.current = '';
          const payload = response.status === 409 ? await response.json().catch(() => null) : null;
          if (stopped) return;
          const message = browserErrorMessage(payload?.code);
          if (message || response.status === 423) {
            blockedActivity = requestedActivity;
            setCapturePaused(Boolean(message));
          }
          setScreenState(
            message
              ? message
              : response.status === 423
                ? ''
                : response.status === 404
                  ? t('browserScreen.noneYet')
                  : t('browserScreen.temporarilyUnavailable'),
          );
        } else {
          const bytes = await response.blob();
          if (stopped) return;
          const next = URL.createObjectURL(bytes),
            previous = imageUrl.current;
          imageUrl.current = next;
          setScreenThread(browserId);
          setScreen(next);
          setUpdated(new Date(response.headers.get('X-Screen-Captured-At') ?? Date.now()));
          setScreenState('');
          if (previous) URL.revokeObjectURL(previous);
        }
      } catch {
        if (!stopped) {
          setScreen('');
          setUpdated(null);
          if (imageUrl.current) URL.revokeObjectURL(imageUrl.current);
          imageUrl.current = '';
          setScreenState(t('browserScreen.reconnecting'));
        }
      } finally {
        if (!stopped) timer = setTimeout(() => void frame(), 1000);
      }
    }
    void frame();
    return () => {
      stopped = true;
      controller.abort();
      clearTimeout(timer);
      if (imageUrl.current) URL.revokeObjectURL(imageUrl.current);
      imageUrl.current = '';
    };
  }, [browserId, captureAttempt]);
  return (
    <>
      {error && <Notice>{error}</Notice>}
      <section className="live-screen">
        <div className="browser-control">
          <div
            className="browser-control-heading"
            role="group"
            aria-label={t('browserScreen.viewGroup')}
          >
            {screen && (
              <Button
                variant="ghost"
                size="icon"
                aria-label={t('browserScreen.enlarge')}
                title={t('browserScreen.enlarge')}
                onClick={() => setEnlarged(true)}
              >
                <Maximize2 size={16} />
              </Button>
            )}
            {capturePaused && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => setCaptureAttempt((value) => value + 1)}
              >
                {t('browserScreen.retryView')}
              </Button>
            )}
            {browserId &&
              data?.currentBrowser?.browserId === browserId &&
              data.currentBrowser.status === 'running' && (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={stoppingBrowser === browserId}
                  aria-label={t('browserScreen.stopNod')}
                  onClick={() => {
                    const id = browserId;
                    setStoppingBrowser(id);
                    void post('/api/thread/stop', { all: true })
                      .then(() => {
                        setError('');
                        onStopped(id);
                      })
                      .catch((cause) => setError(errorMessage(cause)))
                      .finally(() => setStoppingBrowser(undefined));
                  }}
                >
                  {t('browserScreen.stop')}
                </Button>
              )}
          </div>
          {currentScreen ? (
            <button
              className="screen-preview"
              aria-label={t('browserScreen.enlarge')}
              onClick={() => setEnlarged(true)}
            >
              <img src={currentScreen} alt={t('browserScreen.screenAlt')} draggable={false} />
            </button>
          ) : (
            <div className="screen-empty">
              <Monitor size={24} />
              <p>{screenState}</p>
            </div>
          )}
        </div>
        {updated && (
          <div className="screen-caption">
            {t('browserScreen.updated', {
              time: formatTime(updated, undefined, { seconds: true }),
            })}
          </div>
        )}
      </section>

      <Dialog open={enlarged && Boolean(currentScreen)} onOpenChange={setEnlarged}>
        <DialogContent className="screen-dialog">
          <DialogTitle>{t('browserScreen.screenAlt')}</DialogTitle>
          <img src={currentScreen} alt={t('browserScreen.enlargedAlt')} />
          <p className="field-hint">
            {updated &&
              t('browserScreen.captured', {
                time: formatTime(updated, undefined, { seconds: true }),
              })}
          </p>
        </DialogContent>
      </Dialog>
    </>
  );
}
