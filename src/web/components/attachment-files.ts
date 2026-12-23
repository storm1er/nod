import type { Artifact, Message } from '../../shared/contracts';
import type { presentationSchema } from '../../shared/presentation';
import { analyticsForCurrentSession } from '../lib/analytics';
import { attachmentKind } from '../lib/attachment-kind';
import { ownedArtifactUrl } from '../lib/attachment-url';
import type { ImagePreview } from './attachment-images';

export function loadAttachmentStyles() {
  return Promise.all([
    import('./attachment-images.css'),
    import('./artifact-preview.css'),
    import('./attachment-card.css'),
  ]);
}

export function artifactFromPreview(item: ImagePreview): Artifact {
  const url = item.downloadUrl && ownedArtifactUrl(item.downloadUrl) ? item.downloadUrl : item.url;
  return {
    id: ownedArtifactUrl(url) ? url.slice('/api/artifacts/'.length) : item.id,
    name: item.name,
    mimeType: item.mimeType ?? 'application/octet-stream',
    size: item.size,
    url,
    ...(item.version ? { version: item.version } : {}),
  };
}

export function reuseFile(
  item: ImagePreview,
  location: 'message' | 'drawer' | 'commands' | 'composer',
  capture = analyticsForCurrentSession(),
) {
  const artifact = artifactFromPreview(item);
  if (!ownedArtifactUrl(artifact.url)) return false;
  window.dispatchEvent(new CustomEvent('nod:attach-artifact', { detail: artifact }));
  capture('artifact_action', {
    kind: attachmentKind(artifact.mimeType, artifact.name) ?? 'file',
    location,
    action: 'reuse_requested',
  });
  return true;
}

export function messageFiles(attachments: Artifact[]) {
  const owned = [...new Map(attachments.map((artifact) => [artifact.id, artifact])).values()]
    .filter((artifact) => ownedArtifactUrl(artifact.url))
    .map((artifact): ImagePreview => ({ ...artifact, downloadUrl: artifact.url }));
  const animated = owned.some(
    (item) =>
      item.source === 'sticker' &&
      ['sticker', 'video'].includes(attachmentKind(item.mimeType ?? '', item.name) ?? ''),
  );
  const preview = (item: ImagePreview) =>
    animated &&
    (item.source === 'sticker-preview' ||
      (item.source === 'sticker' &&
        item.name === 'sticker-preview.jpg' &&
        item.mimeType === 'image/jpeg'));
  return owned.filter((item) => !preview(item));
}

export function conversationFiles(
  messages: (Pick<Message, 'attachments'> & Partial<Pick<Message, 'id' | 'presentation'>>)[],
  schema: typeof presentationSchema | undefined,
) {
  const files = new Map<string, ImagePreview>();
  for (const message of messages) {
    if (message.id && message.presentation && schema) {
      const parsed = schema.safeParse(message.presentation);
      if (
        parsed.success &&
        !['image', 'apps', 'pass', 'bug-report', 'schedule-run'].includes(parsed.data.type)
      ) {
        const id = `presentation:${message.id}`;
        files.set(id, { id, url: '', name: parsed.data.title, size: 0, presentation: parsed.data });
      }
    }
    if (message.attachments.length)
      for (const file of messageFiles(message.attachments)) files.set(file.id, file);
  }
  return [...files.values()];
}
