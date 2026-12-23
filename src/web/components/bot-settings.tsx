import { lazy, Suspense, useState, useEffect, useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { Task } from '../../shared/contracts';
import { botInstructionsLimit, botNameLimit, type BotOpenSource } from '../../shared/bot-profile';
import { defaultBotClayAvatar, parseClayAvatar } from '../../shared/clay-avatar';
import { api, errorMessage } from '../lib/api';
import { botsChanged, toast, type Bot } from '../lib/bots';
import { useClayAvailable } from '../lib/clay-avatar';
import { useModels } from '../hooks/use-models';
import { modelOf } from './model-targets';
import { Pencil, ChevronRight } from '../ui/icons';
import { NodAvatar, BotAvatar } from './bot-avatar';
import { ClayAvatarDialog } from './clay-avatar-dialog';
import {
  Button,
  Dialog,
  DialogContent,
  DialogTitle,
  DialogDescription,
  Input,
  Loading,
  Notice,
} from '../ui/ui';
import { Tabs } from '../ui/tabs';
import { PanelWork, type WorkView } from './bot-work';
import { RemoveBotDialog } from './remove-bot-dialog';
import './bot-settings.css';
import './emoji-picker.css';

const EmojiCatalog = lazy(() => import('./emoji-catalog'));
const BotModel = lazy(() => import('./model-choices').then((m) => ({ default: m.BotModel })));
function NodModelName() {
  const { t } = useTranslation('settings');
  const models = useModels();
  const data = models.data;
  return (
    <>{data ? (modelOf(data, data.selection)?.name ?? t('botPanel.modelUnavailable')) : '…'}</>
  );
}

async function changeBot(id: string, body: object) {
  const result = await api<Bot>(`/api/bots/${id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  botsChanged();
  return result;
}

export function EditBotDialog({ bot, onClose }: { bot: Bot; onClose(): void }) {
  const { t } = useTranslation('settings');
  const available = useClayAvailable();
  const [open, setOpen] = useState(true);
  const [name, setName] = useState(bot.name);
  const [avatar, setAvatar] = useState(bot.avatar);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function save(nextName: string, nextAvatar: string) {
    const trimmed = nextName.trim();
    if (busy || !trimmed) return;
    const change = {
      ...(trimmed !== bot.name && { name: trimmed }),
      ...(nextAvatar !== bot.avatar && { avatar: nextAvatar }),
    };
    if (!Object.keys(change).length) {
      setOpen(false);
      onClose();
      return;
    }
    setBusy(true);
    setError('');
    try {
      await changeBot(bot.id, change);
      toast(t('botPanel.saved', { name: trimmed }));
      setOpen(false);
      onClose();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  }
  if (available) {
    return (
      <ClayAvatarDialog
        open={open}
        mode="edit"
        initialName={name}
        avatar={avatar}
        fallbackAvatar={parseClayAvatar(avatar) ?? defaultBotClayAvatar}
        busy={busy}
        error={error}
        onClearError={() => setError('')}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) onClose();
        }}
        onSubmit={({ name: nextName, avatar: nextAvatar }) => save(nextName, nextAvatar)}
      />
    );
  }
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (busy) return;
        setOpen(next);
        if (!next) onClose();
      }}
    >
      <DialogContent className="new-bot-dialog" aria-describedby={undefined}>
        <DialogTitle>{t('botPanel.editName', { name: bot.name })}</DialogTitle>
        <form
          autoComplete="off"
          onSubmit={(event) => {
            event.preventDefault();
            void save(name, avatar);
          }}
        >
          <div className="new-bot-identity">
            <AvatarField name={name.trim() || bot.name} avatar={avatar} onPick={setAvatar} />
            <Input
              aria-label={t('botPanel.name')}
              placeholder={t('botPanel.name')}
              value={name}
              maxLength={botNameLimit}
              disabled={busy}
              onChange={(event) => {
                setName(event.target.value);
                setError('');
              }}
            />
          </div>
          {error && <Notice kind="error">{error}</Notice>}
          <Button type="submit" disabled={busy || !name.trim()}>
            {busy ? t('botPanel.saving') : t('common:save')}
          </Button>
        </form>
      </DialogContent>
    </Dialog>
  );
}

async function uploadAvatar(dataUrl: string) {
  const blob = await (await fetch(dataUrl)).blob();
  const body = new FormData();
  body.append(
    'file',
    new File([blob], `avatar.${blob.type.split('/')[1] ?? 'webp'}`, { type: blob.type }),
  );
  return (await api<{ url: string }>('/api/uploads', { method: 'POST', body })).url;
}

function resizedImage(file: File, errors: { format: string; unreadable: string }) {
  return new Promise<string>((resolve, reject) => {
    if (!/^image\/(png|jpeg|webp)$/.test(file.type)) return reject(new Error(errors.format));
    const url = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => {
      const size = 256;
      const canvas = document.createElement('canvas');
      canvas.width = size;
      canvas.height = size;
      const context = canvas.getContext('2d')!;
      const side = Math.min(image.naturalWidth, image.naturalHeight);
      context.drawImage(
        image,
        (image.naturalWidth - side) / 2,
        (image.naturalHeight - side) / 2,
        side,
        side,
        0,
        0,
        size,
        size,
      );
      URL.revokeObjectURL(url);
      const webp = canvas.toDataURL('image/webp', 0.86);
      resolve(webp.startsWith('data:image/webp') ? webp : canvas.toDataURL('image/jpeg', 0.86));
    };
    image.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error(errors.unreadable));
    };
    image.src = url;
  });
}

function AvatarMenu({
  onPick,
  onCustomize,
  onClose,
}: {
  onPick(next: string): Promise<unknown> | void;
  onCustomize?(): void;
  onClose(): void;
}) {
  const { t } = useTranslation('settings');
  const [tab, setTab] = useState<'emoji' | 'upload'>('emoji');
  const [busy, setBusy] = useState(false);
  const save = (next: string | Promise<string>, done?: string) => {
    setBusy(true);
    void Promise.resolve(next)
      .then(onPick)
      .then(() => {
        if (done) toast(done);
        onClose();
      })
      .catch((cause) => toast(errorMessage(cause)))
      .finally(() => setBusy(false));
  };
  const available = useClayAvailable();
  return (
    <div className="avatar-menu" role="dialog" aria-label={t('botPanel.changeAvatar')}>
      {onCustomize && available && (
        <Button
          type="button"
          variant="secondary"
          size="sm"
          onClick={() => {
            onClose();
            onCustomize();
          }}
        >
          {t('botPanel.customize3d')}
        </Button>
      )}
      <div className="avatar-tabs" role="tablist">
        {(
          [
            ['emoji', t('botPanel.emoji')],
            ['upload', t('botPanel.upload')],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={tab === key}
            onClick={() => setTab(key)}
          >
            {label}
          </button>
        ))}
      </div>
      {tab === 'emoji' ? (
        <div className="avatar-catalog">
          <Suspense fallback={<Loading />}>
            <EmojiCatalog
              autoFocus={false}
              skinTones={false}
              onSelect={(emoji) => !busy && save(emoji)}
            />
          </Suspense>
        </div>
      ) : (
        <div className="avatar-upload">
          <label>
            <input
              type="file"
              accept="image/png,image/jpeg,image/webp"
              hidden
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = '';
                if (file)
                  save(
                    resizedImage(file, {
                      format: t('botPanel.imageChooseFormat'),
                      unreadable: t('botPanel.imageUnreadable'),
                    }).then(uploadAvatar),
                    t('botPanel.avatarUpdated'),
                  );
              }}
            />
            <Button render={<span />} variant="secondary" size="sm">
              {t('botPanel.chooseImage')}
            </Button>
          </label>
          <span className="avatar-hint">{t('botPanel.chooseImageHint')}</span>
        </div>
      )}
      <button type="button" className="sr-only" onClick={onClose}>
        {t('common:close')}
      </button>
    </div>
  );
}

function AvatarField({
  name,
  avatar,
  status,
  size = 'lg',
  bot,
  onPick,
}: {
  name: string;
  avatar: string;
  status?: Bot['status'];
  bot?: Bot;
  size?: 'lg' | 'hero';
  onPick(next: string): Promise<unknown> | void;
}) {
  const { t } = useTranslation('settings');
  const available = useClayAvailable();
  const [menuOpen, setMenuOpen] = useState(false);
  const [clayOpen, setClayOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const root = useRef<HTMLSpanElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const closeMenu = () => {
    setMenuOpen(false);
    trigger.current?.focus();
  };
  useEffect(() => {
    if (!menuOpen) return;
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setMenuOpen(false);
    };
    const key = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      closeMenu();
    };
    document.addEventListener('pointerdown', outside, true);
    window.addEventListener('keydown', key, true);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      window.removeEventListener('keydown', key, true);
    };
  }, [menuOpen]);
  useEffect(() => {
    if (!available && clayOpen && !bot) {
      setClayOpen(false);
      setMenuOpen(true);
    }
  }, [available, clayOpen, bot]);
  const fallback = parseClayAvatar(avatar) ?? defaultBotClayAvatar;
  return (
    <span className="avatar-wrap" ref={root}>
      <button
        ref={trigger}
        type="button"
        className="avatar-button"
        aria-expanded={menuOpen || clayOpen}
        aria-label={t('botPanel.changeAvatar')}
        onClick={() => {
          if (available) {
            setError('');
            setClayOpen(true);
          } else {
            setMenuOpen((value) => !value);
          }
        }}
        onContextMenu={(event) => {
          if (!available) return;
          event.preventDefault();
          setMenuOpen(true);
        }}
      >
        <BotAvatar
          name={name}
          avatar={avatar}
          status={status}
          size={size}
          paused={!status || status === 'idle'}
        />
        <span className="avatar-edit-badge" aria-hidden="true">
          <Pencil size={11} />
        </span>
      </button>
      {menuOpen && (
        <AvatarMenu
          onPick={onPick}
          onCustomize={() => {
            setError('');
            setClayOpen(true);
          }}
          onClose={closeMenu}
        />
      )}
      {bot
        ? clayOpen && <EditBotDialog bot={bot} onClose={() => setClayOpen(false)} />
        : available && (
            <ClayAvatarDialog
              open={clayOpen}
              mode="edit"
              title={t('botPanel.editName', { name })}
              initialName={name}
              canEditName={false}
              avatar={avatar}
              fallbackAvatar={fallback}
              busy={busy}
              error={error}
              onClearError={() => setError('')}
              onOpenChange={setClayOpen}
              onSubmit={async ({ avatar: next }) => {
                setBusy(true);
                setError('');
                try {
                  await onPick(next);
                  toast(t('botPanel.avatarUpdated'));
                  setClayOpen(false);
                } catch (cause) {
                  setError(errorMessage(cause));
                } finally {
                  setBusy(false);
                }
              }}
            />
          )}
    </span>
  );
}

export function CreateBotDialog({
  initial,
  onCreated,
}: {
  initial: { name: string; avatar: string; clayAvatar: string; source: BotOpenSource };
  onCreated(bot: Bot): void;
}) {
  const { t } = useTranslation('settings');
  const available = useClayAvailable();
  const [open, setOpen] = useState(true);
  const [name, setName] = useState(initial.name);
  const [avatar, setAvatar] = useState(initial.avatar);
  const clayAvatar = initial.clayAvatar;
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const createdBot = useRef(false);
  const nameInput = useRef<HTMLInputElement>(null);
  async function create(nextName: string, nextAvatar: string) {
    if (busy || !nextName.trim()) return;
    setBusy(true);
    setError('');
    try {
      const created = await api<Bot>('/api/bots', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: nextName, avatar: nextAvatar, source: initial.source }),
      });
      botsChanged();
      createdBot.current = true;
      setOpen(false);
      onCreated(created);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  }
  if (available) {
    const fallback = parseClayAvatar(clayAvatar) ?? defaultBotClayAvatar;
    return (
      <ClayAvatarDialog
        open={open}
        mode="create"
        initialName={name}
        avatar={clayAvatar}
        fallbackAvatar={fallback}
        busy={busy}
        error={error}
        onClearError={() => setError('')}
        onOpenChange={setOpen}
        finalFocus={() => !createdBot.current}
        onSubmit={({ name: nextName, avatar: nextAvatar }) => create(nextName, nextAvatar)}
      />
    );
  }
  return (
    <Dialog open={open} onOpenChange={(next) => !busy && setOpen(next)}>
      <DialogContent
        className="new-bot-dialog"
        initialFocus={nameInput}
        aria-describedby={undefined}
        finalFocus={() => !createdBot.current}
      >
        <DialogTitle>{t('botPanel.styleYourNod')}</DialogTitle>
        <form
          autoComplete="off"
          onSubmit={(event) => {
            event.preventDefault();
            void create(name, avatar);
          }}
        >
          <div className="new-bot-identity">
            <AvatarField name={name.trim() || 'A'} avatar={avatar} onPick={setAvatar} />
            <Input
              ref={nameInput}
              aria-label={t('botPanel.name')}
              placeholder={t('botPanel.name')}
              value={name}
              onFocus={(event) => event.currentTarget.select()}
              maxLength={botNameLimit}
              disabled={busy}
              onChange={(event) => {
                setName(event.target.value);
                setError('');
              }}
            />
          </div>
          {error && <Notice kind="error">{error}</Notice>}
          <Button type="submit" disabled={busy || !name.trim()}>
            {busy ? t('botPanel.creating') : t('botPanel.create')}
          </Button>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function NameField({ bot }: { bot: Bot }) {
  const { t } = useTranslation('settings');
  const [value, setValue] = useState(bot.name);
  const editing = useRef(false);
  useEffect(() => {
    if (!editing.current) setValue(bot.name);
  }, [bot.name]);
  function commit() {
    if (!editing.current) return setValue(bot.name);
    editing.current = false;
    const next = value.replace(/\s+/g, ' ').trim();
    if (!next || next === bot.name) return setValue(bot.name);
    void changeBot(bot.id, { name: next }).catch((cause) => {
      toast(errorMessage(cause));
      setValue(bot.name);
    });
  }
  return (
    <input
      className="panel-name"
      value={value}
      maxLength={botNameLimit}
      aria-label={t('botPanel.name')}
      onFocus={() => (editing.current = true)}
      onChange={(event) => setValue(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === 'Enter') event.currentTarget.blur();
        if (event.key !== 'Escape') return;
        event.preventDefault();
        editing.current = false;
        setValue(bot.name);
        event.currentTarget.blur();
      }}
    />
  );
}

function InstructionsRow({ bot }: { bot: Bot }) {
  const { t } = useTranslation('settings');
  const [editing, setEditing] = useState(false);
  const text = bot.instructions.trim();
  const words = text ? text.split(/\s+/u).length : 0;
  const lines = text ? text.split(/\n+/u).length : 0;
  const summary = !words
    ? t('botPanel.none')
    : lines > 1
      ? t('botPanel.linesWords', { lines, words })
      : t('botPanel.words', { count: words });
  return (
    <>
      <button
        type="button"
        className="panel-row-head"
        aria-label={t('botPanel.editInstructions')}
        onClick={() => setEditing(true)}
      >
        <span>{t('botPanel.instructions')}</span>
        <span className="panel-row-value">{summary}</span>
        <ChevronRight size={14} aria-hidden="true" className="panel-row-icon" />
      </button>
      {editing && <InstructionsDialog bot={bot} onClose={() => setEditing(false)} />}
    </>
  );
}

function InstructionsDialog({ bot, onClose }: { bot: Bot; onClose(): void }) {
  const { t } = useTranslation('settings');
  const [value, setValue] = useState(bot.instructions);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const changed = value.trim() !== bot.instructions.trim();
  async function save() {
    if (!changed) return onClose();
    setBusy(true);
    setError('');
    try {
      await changeBot(bot.id, { instructions: value.trim() });
      onClose();
    } catch (cause) {
      setError(errorMessage(cause));
      setBusy(false);
    }
  }
  return (
    <Dialog open onOpenChange={(next) => !next && !busy && onClose()}>
      <DialogContent className="instructions-dialog">
        <DialogTitle>{t('botPanel.instructions')}</DialogTitle>
        <DialogDescription>
          {t('botPanel.instructionsDescription', { name: bot.name })}
        </DialogDescription>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <textarea
            className="input"
            value={value}
            rows={10}
            autoFocus
            aria-label={t('botPanel.instructions')}
            placeholder={t('botPanel.instructionsPlaceholder')}
            maxLength={botInstructionsLimit}
            disabled={busy}
            onChange={(event) => {
              setValue(event.target.value);
              setError('');
            }}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey)) return;
              event.preventDefault();
              void save();
            }}
          />
          {error && <Notice kind="error">{error}</Notice>}
          <div className="instructions-dialog-actions">
            <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>
              {t('common:cancel')}
            </Button>
            <Button type="submit" disabled={busy || !changed}>
              {busy ? t('botPanel.saving') : t('common:save')}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function RemoveBotLink({ bot }: { bot: Bot }) {
  const { t } = useTranslation('settings');
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="panel-remove" onClick={() => setOpen(true)}>
        {t('botPanel.remove', { name: bot.name })}
      </button>
      {open && <RemoveBotDialog bot={bot} onClose={() => setOpen(false)} />}
    </>
  );
}

export function BotPanelContent({
  bot,
  tasks,
  onOpen,
  onAsk,
  close,
}: {
  close: ReactNode;
  bot?: Bot;
  tasks: Task[];
  onOpen(view: WorkView): void;
  onAsk(text: string): void;
}) {
  const { t } = useTranslation('settings');
  const [tab, setTab] = useState<'work' | 'settings'>('work');
  return (
    <>
      <div className="panel-head">
        <div className="panel-head-top">{close}</div>
        <div className="panel-identity">
          {bot ? (
            <AvatarField
              key={bot.id}
              name={bot.name}
              avatar={bot.avatar}
              status={bot.status}
              bot={bot}
              size="hero"
              onPick={(avatar) => changeBot(bot.id, { avatar })}
            />
          ) : (
            <NodAvatar size="hero" pokeable paused />
          )}
          <div className="panel-identity-text">
            {bot ? (
              <NameField key={bot.id} bot={bot} />
            ) : (
              <>
                <h2>Nod</h2>
                <p>{t('nav:mainAssistant')}</p>
              </>
            )}
          </div>
        </div>
      </div>
      <Tabs
        id="panel-tabs"
        panelId="panel-body"
        label={t('botPanel.panelAria', { name: bot?.name ?? 'Nod' })}
        className="panel-tabs"
        items={[
          { value: 'work', label: t('tasks.heading') },
          { value: 'settings', label: t('common:settings') },
        ]}
        value={tab}
        onValueChange={setTab}
      />
      <div
        className="panel-body"
        id="panel-body"
        role="tabpanel"
        aria-labelledby={`panel-tabs-${tab}`}
      >
        {tab === 'work' ? (
          <PanelWork
            botId={bot?.id}
            name={bot?.name ?? 'Nod'}
            tasks={tasks}
            onOpen={onOpen}
            onAsk={onAsk}
          />
        ) : bot ? (
          <>
            <div className="panel-rows">
              <div className="panel-row">
                <div className="panel-row-head panel-row-still">
                  <span>{t('botPanel.model')}</span>
                  <Suspense fallback={null}>
                    <BotModel bot={bot} />
                  </Suspense>
                </div>
              </div>
              <div className="panel-row">
                <InstructionsRow key={bot.id} bot={bot} />
              </div>
            </div>
            <RemoveBotLink key={bot.id} bot={bot} />
          </>
        ) : (
          <>
            <div className="panel-rows">
              <div className="panel-row">
                <div className="panel-row-head panel-row-still">
                  <span>{t('botPanel.model')}</span>
                  <span className="panel-row-value">
                    <NodModelName />
                  </span>
                </div>
              </div>
              <div className="panel-row">
                <div className="panel-row-head panel-row-still">
                  <span>{t('botPanel.apps')}</span>
                  <span className="panel-row-value">{t('botPanel.allConnectedApps')}</span>
                </div>
              </div>
              <div className="panel-row">
                <div className="panel-row-head panel-row-still">
                  <span>{t('botPanel.memory')}</span>
                  <span className="panel-row-value">{t('botPanel.memoryYours')}</span>
                </div>
              </div>
            </div>
          </>
        )}
      </div>
    </>
  );
}
