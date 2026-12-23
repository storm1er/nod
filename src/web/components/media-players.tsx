import { lazy, Suspense, useRef, type ComponentProps } from 'react';
import { localPreviewUrl, ownedArtifactUrl } from '../lib/attachment-url';
import type { ImagePreview } from './attachment-images';
import './media-players.css';

const AudioControls = lazy(() =>
  import('./audio-player').then((m) => ({ default: m.AudioControls })),
);
const Sticker = lazy(() => import('./sticker-player').then((m) => ({ default: m.StickerPlayer })));

export function AudioPlayer({
  item,
  selected,
  onDuration,
}: {
  item: ImagePreview;
  selected?: boolean;
  onDuration?(duration: number): void;
}) {
  const container = useRef<HTMLDivElement>(null);
  if (!ownedArtifactUrl(item.url) && !localPreviewUrl(item.url)) return null;
  return (
    <div
      className="audio-player"
      ref={container}
      role="group"
      aria-label={item.name}
      aria-current={selected || undefined}
    >
      <Suspense fallback={<span aria-busy="true">…</span>}>
        <AudioControls key={item.url} item={item} onDuration={onDuration} container={container} />
      </Suspense>
    </div>
  );
}

export function StickerPlayer(props: ComponentProps<typeof Sticker>) {
  return (
    <Suspense fallback={null}>
      <Sticker {...props} />
    </Suspense>
  );
}
