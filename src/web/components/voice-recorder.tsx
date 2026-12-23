import { Tooltip } from '../ui/tooltip';
import { lazy, Suspense, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Menu } from '@base-ui/react/menu';
import { Popover } from '@base-ui/react/popover';
import { Meter } from '@base-ui/react/meter';
import type { useVoiceRecorder } from '../hooks/use-voice-recorder';
import { Check, LoaderCircle, Mic, Pause, Play, Trash2, X } from '../ui/common-icons';
import { Button, keepFocusInside, PopoverPositioner, PopoverRoot } from '../ui/ui';
import { ActionMenuItem, ActionMenuPopup, focusMenuItem, useActionMenu } from '../ui/action-menu';
import './audio-player.css';
import './voice-recorder.css';

export function MicrophonePicker({
  recorder,
  disabled,
  triggerDisabled,
  hint,
  shortcut,
  children,
  setup,
  setupOpen = false,
  onSetupOpenChange,
}: {
  recorder: ReturnType<typeof useVoiceRecorder>;
  disabled: boolean;
  triggerDisabled: boolean;
  hint: string;
  shortcut?: string;
  children: ReactNode;
  setup?: ReactNode;
  setupOpen?: boolean;
  onSetupOpenChange?(open: boolean): void;
}) {
  const [open, setOpen] = useState(false);
  const { t } = useTranslation('common');
  const anchor = useRef<HTMLSpanElement>(null);
  const restoreSetupFocus = useRef(true);
  const awaitSelected = useRef(false);
  const currentlyDisabled = useRef(disabled);
  currentlyDisabled.current = disabled;
  const selected = recorder.microphones.find((device) => device.deviceId === recorder.microphoneId);
  const microphoneAccess = recorder.microphoneAccess;
  const choices = microphoneAccess
    ? [
        { id: '', label: t('voiceRecorder.systemDefault') },
        ...recorder.microphones.map((device, index) => ({
          id: device.deviceId,
          label: device.label || t('voiceRecorder.microphoneNumber', { number: index + 1 }),
        })),
      ]
    : [];
  const recordButton = () => anchor.current?.querySelector('button');
  function changeOpen(value: boolean) {
    awaitSelected.current = value;
    setOpen(value);
    if (value) void recorder.refreshMicrophones();
    else recorder.cancelMicrophoneDiscovery();
  }
  const menu = useActionMenu({
    open,
    onOpenChange: changeOpen,
    control: recordButton,
    restoreFocus: () => !currentlyDisabled.current,
    onOpened(popup) {
      focusMenuItem(
        popup.querySelector<HTMLElement>('[aria-checked="true"], [data-microphone-access]'),
      );
      if (microphoneAccess && (!recorder.microphoneId || selected)) awaitSelected.current = false;
    },
  });
  const stopWaiting = () => {
    awaitSelected.current = false;
  };
  useEffect(() => {
    if (disabled) changeOpen(false);
  }, [disabled]);
  useEffect(() => {
    if (setupOpen) changeOpen(false);
  }, [setupOpen]);
  useEffect(() => {
    if (!triggerDisabled && document.activeElement === anchor.current)
      anchor.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
  }, [triggerDisabled]);
  useEffect(() => {
    const popup = menu.popup.ref.current;
    if (
      !open ||
      !awaitSelected.current ||
      !microphoneAccess ||
      (recorder.microphoneId && !selected) ||
      !popup ||
      (!popup.contains(document.activeElement) && document.activeElement !== document.body)
    )
      return;
    awaitSelected.current = false;
    focusMenuItem(popup.querySelector<HTMLElement>('[aria-checked="true"]'));
  }, [open, recorder.microphoneId, selected?.deviceId, microphoneAccess]);
  useEffect(() => () => recorder.cancelMicrophoneDiscovery(), []);
  return (
    <>
      <Tooltip content={hint} shortcut={shortcut} disabled={open || setupOpen}>
        <span
          ref={anchor}
          className="composer-microphone tooltip-disabled-trigger"
          tabIndex={triggerDisabled ? 0 : undefined}
          aria-label={triggerDisabled ? hint : undefined}
          onContextMenu={(event) => {
            if (disabled) return;
            event.preventDefault();
            onSetupOpenChange?.(false);
            changeOpen(true);
          }}
          onKeyDown={(event) => {
            if (
              !disabled &&
              (event.key === 'ContextMenu' ||
                (event.shiftKey && event.key === 'F10') ||
                (event.altKey && event.key === 'ArrowDown'))
            ) {
              event.preventDefault();
              onSetupOpenChange?.(false);
              changeOpen(true);
            }
          }}
        >
          {children}
        </span>
      </Tooltip>
      <Menu.Root {...menu.root}>
        <ActionMenuPopup
          menu={menu}
          label={t('voiceRecorder.microphone')}
          className="microphone-picker"
          anchor={anchor}
          side="top"
          data-analytics-private
          onKeyDown={stopWaiting}
          onPointerDownCapture={stopWaiting}
          onWheelCapture={stopWaiting}
        >
          <p className="microphone-picker-heading">{t('voiceRecorder.microphone')}</p>
          {choices.map((choice) => (
            <ActionMenuItem
              key={choice.id}
              aria-label={choice.label}
              checked={choice.id === (selected?.deviceId ?? '')}
              onClick={() => {
                recorder.selectMicrophone(choice.id);
                changeOpen(false);
              }}
            >
              <span>{choice.label}</span>
              {choice.id === (selected?.deviceId ?? '') && <Check size={14} aria-hidden="true" />}
            </ActionMenuItem>
          ))}
          {!microphoneAccess && (
            <ActionMenuItem
              data-microphone-access=""
              aria-label={t('voiceRecorder.allowAccess')}
              aria-disabled={recorder.discovering}
              onClick={() => {
                awaitSelected.current = true;
                void recorder.discoverMicrophones();
              }}
            >
              {recorder.discovering ? (
                <LoaderCircle size={14} className="spin" />
              ) : (
                <Mic size={14} />
              )}
              {recorder.discovering
                ? t('voiceRecorder.waitingPermission')
                : t('voiceRecorder.allowAccess')}
            </ActionMenuItem>
          )}
          {recorder.microphoneFailure && <p role="alert">{recorder.microphoneFailure}</p>}
        </ActionMenuPopup>
      </Menu.Root>
      <PopoverRoot
        open={setupOpen}
        onOpenChange={(value, details) => {
          if (!value && (details.reason === 'outside-press' || details.reason === 'focus-out'))
            restoreSetupFocus.current = false;
          onSetupOpenChange?.(value);
        }}
      >
        <Popover.Portal>
          <PopoverPositioner
            className="microphone-setup-positioner"
            anchor={anchor}
            align="end"
            side="top"
            sideOffset={8}
            collisionPadding={12}
          >
            <Popover.Popup
              className="microphone-setup"
              data-analytics-private
              aria-label={t('voiceRecorder.audioMessages')}
              initialFocus={() => {
                restoreSetupFocus.current = true;
                return true;
              }}
              finalFocus={() =>
                restoreSetupFocus.current && !currentlyDisabled.current
                  ? (recordButton() ?? false)
                  : false
              }
              onKeyDown={keepFocusInside}
            >
              {setup}
            </Popover.Popup>
          </PopoverPositioner>
        </Popover.Portal>
      </PopoverRoot>
    </>
  );
}

function recordingTime(milliseconds: number) {
  const seconds = Math.floor(milliseconds / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

function RecordingWaveform({ levels, progress = 1 }: { levels: number[]; progress?: number }) {
  const clip = useId();
  const bars = Array.from({ length: 64 }, (_, index) => {
    const start = Math.floor((index * levels.length) / 64);
    const end = Math.max(start + 1, Math.floor(((index + 1) * levels.length) / 64));
    const peak = Math.max(0.12, Math.sqrt(Math.min(1, Math.max(0, ...levels.slice(start, end)))));
    return (
      <rect key={index} x={index * 5} y={16 - peak * 14} width="3" height={peak * 28} rx="1.5" />
    );
  });
  return (
    <svg viewBox="0 0 320 32" preserveAspectRatio="none" aria-hidden="true">
      <defs>
        <clipPath id={clip}>
          <rect width={320 * progress} height="32" />
        </clipPath>
      </defs>
      <g className="recording-waveform-base">{bars}</g>
      <g className="recording-waveform-progress" clipPath={`url(#${clip})`}>
        {bars}
      </g>
    </svg>
  );
}

const RecordingSeek = lazy(() => import('./recording-seek'));

function RecordingPreview({
  recording,
  sending,
  levels,
}: {
  recording: NonNullable<ReturnType<typeof useVoiceRecorder>['recording']>;
  sending: boolean;
  levels: number[];
}) {
  const { t } = useTranslation('common');
  const audio = useRef<HTMLAudioElement>(null);
  const playButton = useRef<HTMLButtonElement>(null);
  const [playing, setPlaying] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [failed, setFailed] = useState(false);
  const [current, setCurrent] = useState(0);
  const [duration, setDuration] = useState(recording.duration / 1000);
  const timeLabel = t('voiceRecorder.timeOf', {
    current: recordingTime(current * 1000),
    total: recordingTime(Math.ceil(duration) * 1000),
  });
  const progress = duration ? Math.min(1, current / duration) : 0;
  useEffect(() => {
    const element = audio.current;
    if (element) element.src = recording.url;
    playButton.current?.focus();
    return () => {
      element?.pause();
      element?.removeAttribute('src');
      element?.load();
    };
  }, []);
  useEffect(() => {
    if (sending) audio.current?.pause();
  }, [sending]);
  function pause() {
    setPlaying(false);
    setWaiting(false);
  }
  return (
    <div className="recording-preview" role="group" aria-label={t('voiceRecorder.previewGroup')}>
      <audio
        ref={audio}
        src={recording.url}
        preload="metadata"
        onDurationChange={(event) => {
          const value = event.currentTarget.duration;
          if (Number.isFinite(value) && value > 0) setDuration(value);
        }}
        onPlay={(event) => {
          document.querySelectorAll('audio').forEach((other) => {
            if (other !== event.currentTarget) other.pause();
          });
          setPlaying(true);
        }}
        onPlaying={() => setWaiting(false)}
        onWaiting={() => setWaiting(true)}
        onPause={pause}
        onEnded={() => {
          pause();
          setCurrent(Math.ceil(duration));
        }}
        onTimeUpdate={(event) => setCurrent(event.currentTarget.currentTime)}
        onError={() => {
          pause();
          setFailed(true);
        }}
      />
      <button
        ref={playButton}
        type="button"
        className="audio-player-play"
        aria-label={playing ? t('voiceRecorder.pauseRecording') : t('voiceRecorder.playRecording')}
        disabled={sending}
        onClick={() => {
          const element = audio.current;
          if (!element) return;
          if (!element.paused) {
            element.pause();
            return;
          }
          setFailed(false);
          setWaiting(true);
          if (element.error) element.load();
          if (element.ended || element.currentTime >= duration) element.currentTime = 0;
          void element.play().catch(() => {
            if (audio.current !== element) return;
            pause();
            setFailed(true);
          });
        }}
      >
        {waiting ? (
          <LoaderCircle size={20} className="spin" />
        ) : playing ? (
          <Pause size={20} fill="currentColor" />
        ) : (
          <Play size={20} solid />
        )}
      </button>
      <Tooltip
        content={`${recordingTime(current * 1000)} / ${recordingTime(Math.ceil(duration) * 1000)}`}
      >
        <span className="recording-preview-time" aria-label={timeLabel}>
          {recordingTime((current > 0 || playing ? current : Math.ceil(duration)) * 1000)}
        </span>
      </Tooltip>
      <Suspense
        fallback={
          <div className="recording-preview-position" aria-busy="true">
            <RecordingWaveform levels={levels} progress={progress} />
          </div>
        }
      >
        <RecordingSeek
          current={current}
          duration={duration}
          disabled={sending || !duration || failed}
          label={timeLabel}
          onSeek={(value) => {
            if (!audio.current) return;
            audio.current.currentTime = value;
            setCurrent(audio.current.currentTime);
          }}
        >
          <RecordingWaveform levels={levels} progress={progress} />
        </RecordingSeek>
      </Suspense>
      {failed && <p role="alert">{t('voiceRecorder.previewFailed')}</p>}
    </div>
  );
}

export function VoiceRecorder({
  recorder,
  sending,
  preparing = false,
  progress,
  onCancel,
  onDiscard,
}: {
  recorder: ReturnType<typeof useVoiceRecorder>;
  sending: boolean;
  preparing?: boolean;
  progress?: number;
  onCancel?(): void;
  onDiscard(): void;
}) {
  const { t } = useTranslation('common');
  const discardButton = useRef<HTMLButtonElement>(null);
  const sampledAt = useRef(-1);
  const [levels, setLevels] = useState<number[]>([]);
  const { phase, recording, elapsed, level } = recorder;
  const preview = phase === 'preview' && recording && !sending;
  useEffect(() => {
    if (phase === 'requesting') discardButton.current?.focus();
  }, [phase]);
  useEffect(() => {
    if (phase !== 'recording' || elapsed === sampledAt.current) return;
    const restart = elapsed < sampledAt.current;
    sampledAt.current = elapsed;
    setLevels((current) =>
      elapsed === 0 ? [] : [...(restart ? [] : current), level].slice(-3000),
    );
  }, [phase, elapsed, level]);
  if (phase === 'idle') return null;
  return (
    <section
      className="voice-recorder voice-recorder-inline"
      aria-label={t('voiceRecorder.audioMessageGroup')}
      data-analytics-private
    >
      <div className="voice-recorder-bar">
        {preview ? (
          <RecordingPreview
            key={recording.url}
            recording={recording}
            sending={sending}
            levels={levels}
          />
        ) : phase === 'recording' ? (
          <div className="voice-recorder-input">
            <span className="voice-recorder-dot" aria-hidden="true" />
            <span
              className="voice-recorder-time"
              role="timer"
              aria-label={t('voiceRecorder.recordingDuration')}
            >
              {recordingTime(elapsed)}
            </span>
            <Meter.Root
              className="voice-recorder-level"
              aria-label={t('voiceRecorder.inputLevel')}
              value={Math.round(level * 100)}
            >
              <RecordingWaveform levels={[...Array<number>(64).fill(0), ...levels].slice(-64)} />
            </Meter.Root>
          </div>
        ) : (
          <div className="voice-recorder-status" role="status">
            <LoaderCircle size={16} className="spin" />
            <span>
              {phase === 'requesting'
                ? t('voiceRecorder.waitingMic')
                : preparing
                  ? progress === undefined
                    ? t('voiceRecorder.preparingMessages')
                    : t('voiceRecorder.preparingMessagesProgress', { progress })
                  : sending
                    ? t('actionCard.sending')
                    : t('voiceRecorder.preparingAudio')}
            </span>
          </div>
        )}
        <div className="voice-recorder-actions">
          <Button
            ref={discardButton}
            type="button"
            variant="ghost"
            size="icon"
            aria-label={
              preparing
                ? t('voiceRecorder.cancelSending')
                : phase === 'requesting'
                  ? t('voiceRecorder.cancelRecording')
                  : t('voiceRecorder.discardRecording')
            }
            title={
              preparing
                ? t('voiceRecorder.cancelSending')
                : phase === 'requesting'
                  ? t('voiceRecorder.cancelRecording')
                  : t('voiceRecorder.discardRecording')
            }
            onClick={preparing ? onCancel : onDiscard}
            disabled={sending && !preparing}
          >
            {preparing ? <X size={16} /> : <Trash2 size={16} />}
          </Button>
        </div>
      </div>
      {preview && recorder.notice && <p>{recorder.notice}</p>}
    </section>
  );
}

export function VoiceSetup({ error, onRetry }: { error: string; onRetry(): void }) {
  const { t } = useTranslation('common');
  return (
    <div className="voice-setup">
      <p role="alert">{error}</p>
      <Button type="button" size="sm" onClick={onRetry}>
        {t('tryAgain')}
      </Button>
    </div>
  );
}
