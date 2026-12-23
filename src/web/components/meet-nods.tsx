import { useRef } from 'react';
import { useTranslation } from 'react-i18next';
import type { ClayAvatarConfig } from '../../shared/clay-avatar';
import { analyticsForCurrentSession } from '../lib/analytics';
import { useClayAvailable } from '../lib/clay-avatar';
import { ClayAvatar } from './clay-avatar';
import { CalendarClock, MessageCircle, Users } from '../ui/icons';
import { Button, Dialog, DialogContent, DialogDescription, DialogTitle } from '../ui/ui';
import './meet-nods.css';

const avatars: ClayAvatarConfig[] = [
  { character: 'nod', color: 'pink' },
  { character: 'owl', color: 'mint' },
  { character: 'fox', color: 'tangerine' },
  { character: 'duck', color: 'butter' },
  { character: 'cat', color: 'iris' },
  { character: 'frog', color: 'leaf' },
];

const features = (t: (key: string) => string) => [
  {
    icon: MessageCircle,
    title: t('meetNods.feature1Title'),
    text: t('meetNods.feature1Body'),
  },
  {
    icon: CalendarClock,
    title: t('meetNods.feature2Title'),
    text: t('meetNods.feature2Body'),
  },
  {
    icon: Users,
    title: t('meetNods.feature3Title'),
    text: t('meetNods.feature3Body'),
  },
];

function Parade() {
  const available = useClayAvailable();
  if (!available) return null;
  const row = (copy: number) =>
    avatars.map((config, index) => (
      <span key={`${copy}-${config.character}`} className="meet-nods-walker">
        <span style={{ animationDelay: `${index * 0.18}s` }}>
          <ClayAvatar config={config} animated={false} size={76} />
        </span>
        <i />
      </span>
    ));
  return (
    <div className="meet-nods-parade" aria-hidden="true">
      <div>
        {row(0)}
        {row(1)}
      </div>
    </div>
  );
}

export default function MeetNods({ onDone, onCreate }: { onDone(): void; onCreate(): void }) {
  const { t } = useTranslation('common');
  const answered = useRef(false);
  const answer = (choice: 'create' | 'later' | 'close') => {
    if (answered.current) return;
    answered.current = true;
    analyticsForCurrentSession()('bots_intro_answered', { choice });
    onDone();
    if (choice === 'create') onCreate();
  };
  return (
    <Dialog open onOpenChange={(open) => !open && answer('close')}>
      <DialogContent className="meet-nods">
        <Parade />
        <div className="meet-nods-body">
          <div className="meet-nods-head">
            <span className="meet-nods-new">{t('meetNods.newBadge')}</span>
            <DialogTitle>{t('meetNods.title')}</DialogTitle>
            <DialogDescription>{t('meetNods.description')}</DialogDescription>
          </div>
          <ul className="meet-nods-features">
            {features(t).map(({ icon: Icon, title, text }) => (
              <li key={title}>
                <span>
                  <Icon size={18} aria-hidden="true" />
                </span>
                <div>
                  <b>{title}</b>
                  <p>{text}</p>
                </div>
              </li>
            ))}
          </ul>
          <div className="meet-nods-actions">
            <Button onClick={() => answer('create')}>{t('meetNods.create')}</Button>
            <Button variant="ghost" onClick={() => answer('later')}>
              {t('meetNods.later')}
            </Button>
          </div>
          <p className="meet-nods-note">{t('meetNods.note')}</p>
        </div>
      </DialogContent>
    </Dialog>
  );
}
