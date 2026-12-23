import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Slider } from '@base-ui/react/slider';
import './recording-seek.css';

export default function RecordingSeek({
  current,
  duration,
  disabled,
  label,
  onSeek,
  children,
}: {
  current: number;
  duration: number;
  disabled: boolean;
  label: string;
  onSeek(value: number): void;
  children: ReactNode;
}) {
  const { t } = useTranslation('common');
  return (
    <Slider.Root
      className="recording-preview-position"
      value={Math.min(current, duration)}
      max={duration || 1}
      step={0.05}
      disabled={disabled}
      onValueChange={onSeek}
    >
      <Slider.Control className="recording-preview-seek">
        {children}
        <Slider.Thumb
          aria-label={t('voiceRecorder.seekRecording')}
          getAriaValueText={() => label}
        />
      </Slider.Control>
    </Slider.Root>
  );
}
