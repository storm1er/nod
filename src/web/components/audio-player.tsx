import { Tooltip } from '../ui/tooltip';
import { useEffect, useId, useRef, useState, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { Slider } from '@base-ui/react/slider';
import { Download, LoaderCircle, Pause, Play, RotateCcw } from '../ui/icons';
import { loadAudioWaveform } from '../lib/audio-waveform';
import type { ImagePreview } from './attachment-images';
import { Button } from '../ui/ui';
import './audio-player.css';

function audioTime(seconds: number) {
  const value = Math.max(0, Math.floor(seconds));
  return `${Math.floor(value / 60)}:${String(value % 60).padStart(2, '0')}`;
}

export function AudioControls({
  item,
  onDuration,
  container,
}: {
  item: ImagePreview;
  onDuration?(duration: number): void;
  container: RefObject<HTMLDivElement | null>;
}) {
  const { t } = useTranslation('common');
  const audio = useRef<HTMLAudioElement>(null);
  const frame = useRef(0);
  const clip = useId();
  const [visible, setVisible] = useState(false);
  const [peaks, setPeaks] = useState<number[] | null>(null);
  const [duration, setDuration] = useState(0);
  const [current, setCurrent] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [failed, setFailed] = useState(false);
  const [rate, setRate] = useState(1);
  useEffect(() => {
    const element = container.current;
    if (!element) return;
    if (typeof IntersectionObserver === 'undefined') {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        setVisible(true);
        observer.disconnect();
      },
      { rootMargin: '100px' },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!visible || failed) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
    void loadAudioWaveform(item.url, item.size, 0, signal)
      .then((value) => {
        if (signal.aborted) return;
        setPeaks(value.peaks);
        setDuration(value.duration);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [visible, item.url, item.size, failed]);
  useEffect(() => {
    if (duration > 0) onDuration?.(duration);
  }, [duration, onDuration]);
  useEffect(() => {
    const element = audio.current;
    return () => {
      cancelAnimationFrame(frame.current);
      element?.pause();
      element?.removeAttribute('src');
      element?.load();
    };
  }, []);
  const follow = () => {
    const element = audio.current;
    if (!element) return;
    setCurrent(element.currentTime);
    if (!element.paused) frame.current = requestAnimationFrame(follow);
  };
  const stopFollowing = () => {
    cancelAnimationFrame(frame.current);
    setPlaying(false);
    setWaiting(false);
  };
  const seek = (value: number) => {
    const element = audio.current;
    if (!element || !duration) return;
    element.currentTime = Math.max(0, Math.min(duration, value));
    setCurrent(element.currentTime);
  };
  const progress = duration ? Math.min(1, current / duration) : 0;
  const playLabel = failed
    ? t('audioPlayer.retryAudio')
    : playing
      ? t('audioPlayer.pauseAudio')
      : t('audioPlayer.playAudio');
  const bars = peaks ? (
    peaks.map((peak, index) => (
      <rect key={index} x={index * 5} y={24 - peak * 16} width="3" height={peak * 32} rx="1.5" />
    ))
  ) : (
    <rect y="22.5" width="320" height="3" rx="1.5" />
  );
  return (
    <>
      <audio
        ref={audio}
        src={visible ? item.url : undefined}
        preload="metadata"
        onDurationChange={(event) => {
          const value = event.currentTarget.duration;
          const seconds = Number.isFinite(value) && value > 0 ? value : 0;
          if (seconds > 0) {
            setDuration(seconds);
          }
        }}
        onPlay={(event) => {
          document.querySelectorAll('audio').forEach((other) => {
            if (other !== event.currentTarget) other.pause();
          });
          cancelAnimationFrame(frame.current);
          setPlaying(true);
          follow();
        }}
        onPlaying={() => setWaiting(false)}
        onWaiting={() => setWaiting(true)}
        onPause={stopFollowing}
        onEnded={stopFollowing}
        onRateChange={(event) => setRate(event.currentTarget.playbackRate)}
        onTimeUpdate={(event) => setCurrent(event.currentTarget.currentTime)}
        onError={() => {
          stopFollowing();
          setFailed(true);
        }}
      />
      <Tooltip content={playLabel}>
        <button
          type="button"
          className="audio-player-play"
          disabled={!visible}
          aria-label={playLabel}
          onClick={() => {
            const element = audio.current;
            if (!element) return;
            if (failed) {
              setFailed(false);
              setCurrent(0);
              setDuration(0);
              setPeaks(null);
              element.load();
              element.playbackRate = rate;
            }
            if (element.paused)
              void element.play().catch(() => {
                if (element.error) setFailed(true);
              });
            else element.pause();
          }}
        >
          {failed ? (
            <RotateCcw size={20} aria-hidden="true" />
          ) : waiting && playing ? (
            <LoaderCircle size={20} className="audio-player-loading" aria-hidden="true" />
          ) : playing ? (
            <Pause size={20} fill="currentColor" aria-hidden="true" />
          ) : (
            <Play size={20} solid aria-hidden="true" />
          )}
        </button>
      </Tooltip>
      <Slider.Root
        className="audio-player-track"
        data-waveform-ready={Boolean(peaks)}
        value={Math.min(current, duration)}
        max={duration || 1}
        step={0.1}
        disabled={!duration || failed}
        onValueChange={seek}
      >
        <Slider.Control className="audio-player-seek">
          <svg viewBox="0 0 320 48" preserveAspectRatio="none" aria-hidden="true">
            <defs>
              <clipPath id={clip}>
                <rect width={320 * progress} height="48" />
              </clipPath>
            </defs>
            <g className="audio-player-bars">{bars}</g>
            <g className="audio-player-progress" clipPath={`url(#${clip})`}>
              {bars}
            </g>
          </svg>
          <Slider.Thumb
            className="audio-player-position"
            aria-label={t('audioPlayer.seekAudio')}
            getAriaValueText={() =>
              t('voiceRecorder.timeOf', { current: audioTime(current), total: audioTime(duration) })
            }
            onKeyDown={(event) => {
              if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
              event.preventDefault();
              seek(current + (event.key === 'ArrowLeft' ? -5 : 5));
            }}
          />
        </Slider.Control>
      </Slider.Root>
      <div className="audio-player-info">
        <span
          className="audio-player-time"
          aria-label={t('voiceRecorder.timeOf', {
            current: audioTime(current),
            total: audioTime(duration),
          })}
        >
          <span className="audio-player-current">{audioTime(current)}</span>
          <span className="audio-player-separator"> / </span>
          <span className="audio-player-total">{duration ? audioTime(duration) : '–:––'}</span>
        </span>
        <Tooltip content={t('audioPlayer.changeSpeed')}>
          <button
            type="button"
            className="audio-player-rate"
            disabled={failed}
            aria-label={t('audioPlayer.speedAria', { rate })}
            onClick={() => {
              const speeds = [1, 1.25, 1.5, 2, 0.75];
              if (audio.current)
                audio.current.playbackRate = speeds[(speeds.indexOf(rate) + 1) % speeds.length];
            }}
          >
            {rate}×
          </button>
        </Tooltip>
        <Button
          variant="ghost"
          size="icon"
          className="audio-player-download"
          title={t('audioPlayer.downloadAudio')}
          render={
            <a
              href={item.url}
              download={item.name}
              aria-label={t('audioPlayer.downloadName', { name: item.name })}
            />
          }
        >
          <Download size={16} aria-hidden="true" />
        </Button>
      </div>
      {failed && (
        <p className="audio-player-error" role="status">
          {t('audioPlayer.unavailable')}
        </p>
      )}
    </>
  );
}
