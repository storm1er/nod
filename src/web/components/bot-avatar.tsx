import { useRef } from 'react';
import type { BotStatus } from '../../shared/bots';
import { avatarUpload } from '../../shared/bot-profile';
import { defaultNodClayAvatar, parseClayAvatar } from '../../shared/clay-avatar';
import { clayStateOf, useClayAvailable, type ClayAvatarState } from '../lib/clay-avatar';
import { BrandMark } from './brand';
import { ClayAvatar } from './clay-avatar';
import './bot-avatar.css';

type Size = 'sm' | 'md' | 'lg' | 'hero' | 'xl';

const clayPixelSize: Record<Size, number> = {
  sm: 28,
  md: 38,
  lg: 60,
  hero: 84,
  xl: 136,
};

export function NodAvatar({
  size = 'md',
  state = 'idle',
  ground = false,
  pokeable = false,
  paused = false,
  bleed,
}: {
  size?: Size;
  state?: ClayAvatarState;
  ground?: boolean;
  pokeable?: boolean;
  paused?: boolean;
  bleed?: number;
}) {
  const available = useClayAvailable();
  if (available) {
    return (
      <span className={`av av-${size} av-clay`} aria-hidden="true">
        <ClayAvatar
          config={defaultNodClayAvatar}
          state={state}
          size={clayPixelSize[size]}
          ground={ground}
          pokeable={pokeable}
          paused={paused}
          bleed={bleed}
        />
      </span>
    );
  }
  return (
    <span className={`av av-${size} av-nod`} aria-hidden="true">
      <BrandMark />
    </span>
  );
}

function useChangeKey(signature: string) {
  const shown = useRef(signature);
  const changed = useRef(false);
  if (shown.current !== signature) {
    shown.current = signature;
    changed.current = true;
  }
  return changed.current ? signature : undefined;
}

export function BotAvatar({
  name,
  avatar,
  size = 'md',
  status,
  state,
  ground = false,
  pokeable = false,
  paused = false,
  bleed,
}: {
  name: string;
  avatar: string;
  size?: Size;
  status?: BotStatus;
  state?: ClayAvatarState;
  ground?: boolean;
  pokeable?: boolean;
  paused?: boolean;
  bleed?: number;
}) {
  const available = useClayAvailable();
  const clay = parseClayAvatar(avatar);
  const image = avatarUpload(avatar) ? avatar : '';
  const rawGlyph = avatar && !avatar.startsWith('clay:') ? avatar : '';
  const glyph = (!clay && rawGlyph) || [...name.trim()][0]?.toUpperCase() || '?';
  const changeKey = useChangeKey(clay ? 'clay' : image || glyph);
  const changed = changeKey && !clay ? ' av-changed' : '';

  if (clay && available) {
    return (
      <span className={`av av-${size} av-clay`} aria-hidden="true">
        <ClayAvatar
          config={clay}
          state={state ?? clayStateOf(status)}
          size={clayPixelSize[size]}
          ground={ground}
          pokeable={pokeable}
          paused={paused}
          bleed={bleed}
          instant
        />
      </span>
    );
  }

  if (image)
    return (
      <span key={changeKey} className={`av av-${size} av-image${changed}`} aria-hidden="true">
        <img src={image} alt="" draggable={false} />
      </span>
    );

  return (
    <span
      key={changeKey}
      className={`av av-${size}${rawGlyph && !clay ? ' av-mark' : ''}${changed}`}
      aria-hidden="true"
    >
      {glyph}
    </span>
  );
}
