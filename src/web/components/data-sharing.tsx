import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowUpRight,
  ChartColumn,
  Globe2,
  LockKeyhole,
  MessageSquareText,
  type IconComponent,
} from '../ui/icons';
import {
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from '../ui/ui';
import './data-sharing.css';

export const dataSharingDetailsUrl = 'https://nod.n8n.io/docs/trust/privacy/';

function Item({
  icon: Icon,
  title,
  state,
  children,
}: {
  icon: IconComponent;
  title: string;
  state?: string;
  children: ReactNode;
}) {
  return (
    <li>
      <Icon size={20} aria-hidden="true" />
      <div>
        <p className="data-sharing-title">
          <strong>{title}</strong>
          {state && <span>{state}</span>}
        </p>
        <p>{children}</p>
      </div>
    </li>
  );
}

const state = (on: boolean, t: (key: string) => string) => (on ? t('on') : t('off'));

export function DataSharing({
  usage,
  traces,
  className,
}: {
  usage?: boolean;
  traces?: boolean;
  className?: string;
}) {
  const { t } = useTranslation('settings');
  const d = (key: string) => t(`dataSharing.${key}`);
  return (
    <Dialog>
      <DialogTrigger render={<button type="button" className={className} />}>
        {d('open')}
      </DialogTrigger>
      <DialogContent className="data-sharing">
        <DialogTitle>{d('open')}</DialogTitle>
        <DialogDescription>{d('intro')}</DialogDescription>
        <ul>
          {usage !== undefined && (
            <Item icon={ChartColumn} title={d('usageData')} state={state(usage, d)}>
              {d('usageBody')}
            </Item>
          )}
          {traces !== undefined && (
            <Item icon={MessageSquareText} title={d('traces')} state={state(traces, d)}>
              {d('tracesBody')}
            </Item>
          )}
          <Item icon={Globe2} title={d('models')}>
            {d('modelsBody')}
          </Item>
          <Item icon={LockKeyhole} title={d('savedSecrets')}>
            {d('savedSecretsBody')}
          </Item>
        </ul>
        <p>{d('composio')}</p>
        <p>{d('regions')}</p>
        <p>{d('email')}</p>
        <p>{d('stops')}</p>
        <div className="data-sharing-actions">
          <a href={dataSharingDetailsUrl} target="_blank" rel="noreferrer">
            {d('fullDetails')} <ArrowUpRight size={14} aria-hidden="true" />
          </a>
          <DialogClose render={<Button />}>{d('gotIt')}</DialogClose>
        </div>
      </DialogContent>
    </Dialog>
  );
}
