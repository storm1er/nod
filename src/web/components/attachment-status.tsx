import { useTranslation } from 'react-i18next';
import { Download } from '../ui/common-icons';
import { ownedArtifactUrl } from '../lib/attachment-url';
import type { ImagePreview } from './attachment-images';
import { FileGlyph } from './attachment-glyph';
import { Button, Skeleton } from '../ui/ui';
import './attachment-status.css';
import './artifact-drawer.css';

export function PreviewUnavailable({ item, message }: { item: ImagePreview; message?: string }) {
  const { t } = useTranslation('common');
  return (
    <div className="artifact-empty" role="status">
      <FileGlyph name={item.name} mimeType={item.mimeType ?? ''} size={32} />
      <span>{message ?? t('attachment.previewUnavailable')}</span>
      {item.downloadUrl && ownedArtifactUrl(item.downloadUrl) && (
        <Button
          variant="outline"
          size="sm"
          render={<a href={item.downloadUrl} download={item.name} />}
        >
          <Download size={16} aria-hidden="true" />
          {t('attachment.download')}
        </Button>
      )}
    </div>
  );
}

export function PreviewLoading() {
  const { t } = useTranslation('common');
  return (
    <div className="artifact-loading" role="status" aria-label={t('attachment.loadingPreview')}>
      {[72, 88, 64, 80, 46].map((width) => (
        <Skeleton key={width} style={{ width: `${width}%` }} />
      ))}
    </div>
  );
}
