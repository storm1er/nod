import type { ReactNode } from 'react';
import { clsx as cn } from 'clsx';
import './setting-row.css';

export function SettingRow({
  label,
  labelId,
  description,
  descriptionId,
  descriptionRole,
  className,
  compact = false,
  children,
}: {
  label: ReactNode;
  labelId?: string;
  description?: ReactNode;
  descriptionId?: string;
  descriptionRole?: 'status' | 'alert';
  className?: string;
  compact?: boolean;
  children?: ReactNode;
}) {
  return (
    <div className={cn('setting-row', compact && 'setting-row-compact', className)}>
      <div className="setting-row-text">
        <span className="setting-row-label" id={labelId}>
          {label}
        </span>
        {description && (
          <p className="setting-row-description" id={descriptionId} role={descriptionRole}>
            {description}
          </p>
        )}
      </div>
      {children && <div className="setting-row-control">{children}</div>}
    </div>
  );
}
