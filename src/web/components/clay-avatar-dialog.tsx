import { useEffect, useRef, useState, type ComponentProps } from 'react';
import { useTranslation } from 'react-i18next';
import {
  formatClayAvatar,
  parseClayAvatar,
  type ClayAvatarConfig,
  type ClayCharacter,
  type ClayColor,
} from '../../shared/clay-avatar';
import { botNameLimit } from '../../shared/bot-profile';
import {
  clayCharacterOptions,
  clayColors,
  clayFinishes,
  setClayFinish,
  useClayFinish,
} from '../lib/clay-avatar';
import { ClayAvatar } from './clay-avatar';
import { Pencil } from '../ui/icons';
import { Button, Dialog, DialogContent, DialogTitle, Notice } from '../ui/ui';
import './clay-avatar-dialog.css';

function pickRandom<T>(list: readonly T[]): T {
  return list[Math.floor(Math.random() * list.length)]!;
}

function toClayDraft(avatar: string, fallback: ClayAvatarConfig): ClayAvatarConfig {
  return parseClayAvatar(avatar) ?? fallback;
}

export function ClayAvatarDialog({
  open,
  mode,
  title,
  initialName,
  canEditName = true,
  avatar,
  fallbackAvatar,
  busy = false,
  error = '',
  submitLabel,
  onClearError,
  onSubmit,
  onOpenChange,
  finalFocus,
}: {
  open: boolean;
  mode: 'create' | 'edit';
  title?: string;
  initialName: string;
  canEditName?: boolean;
  avatar: string;
  fallbackAvatar: ClayAvatarConfig;
  busy?: boolean;
  error?: string;
  submitLabel?: string;
  onClearError?(): void;
  onSubmit(next: { name: string; avatar: string }): Promise<void> | void;
  onOpenChange(open: boolean): void;
  finalFocus?: ComponentProps<typeof DialogContent>['finalFocus'];
}) {
  const { t } = useTranslation('settings');
  const [draft, setDraft] = useState<ClayAvatarConfig>(() => toClayDraft(avatar, fallbackAvatar));
  const [name, setName] = useState(initialName);
  const finish = useClayFinish();
  const wasOpen = useRef(false);
  const nameInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open && !wasOpen.current) {
      setDraft(toClayDraft(avatar, fallbackAvatar));
      setName(initialName);
    }
    wasOpen.current = open;
  }, [open, avatar, fallbackAvatar, initialName]);

  useEffect(() => {
    if (!open || mode !== 'create') return;
    const frame = requestAnimationFrame(() => nameInput.current?.select());
    return () => cancelAnimationFrame(frame);
  }, [open, mode, initialName]);

  const shuffle = () => {
    setDraft({
      color: pickRandom(clayColors).id,
      character: pickRandom(clayCharacterOptions).id as ClayCharacter,
    });
  };

  const trimmedName = name.trim();
  const canSubmit = !busy && (!canEditName || trimmedName.length > 0);
  const heading =
    title ??
    (mode === 'create'
      ? t('botPanel.styleYourNod')
      : t('botPanel.editName', { name: initialName }));
  const primaryLabel =
    submitLabel ??
    (busy
      ? mode === 'create'
        ? t('botPanel.creating')
        : t('botPanel.saving')
      : mode === 'create'
        ? t('botPanel.create')
        : t('common:save'));

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent
        className="clay-dialog"
        aria-describedby={undefined}
        finalFocus={finalFocus}
        initialFocus={
          mode === 'create'
            ? undefined
            : () => document.querySelector<HTMLElement>('.dialog-content.clay-dialog')
        }
      >
        <form
          className="clay-dialog-form"
          autoComplete="off"
          onSubmit={(event) => {
            event.preventDefault();
            if (!canSubmit) return;
            void onSubmit({
              name: canEditName ? trimmedName : initialName,
              avatar: formatClayAvatar(draft),
            });
          }}
        >
          <div className="clay-dialog-head">
            <DialogTitle>{heading}</DialogTitle>
          </div>

          <div className="clay-dialog-body">
            <div className="clay-dialog-preview">
              <ClayAvatar
                config={draft}
                state="idle"
                size={212}
                ground
                arrive
                pokeable
                title={t('botPanel.pokeHint')}
              />
              {canEditName ? (
                <div className="clay-dialog-name-field">
                  <label className="clay-dialog-name-box">
                    <input
                      ref={nameInput}
                      className="clay-dialog-name-input"
                      type="text"
                      value={name}
                      placeholder={t('botPanel.giveName')}
                      spellCheck={false}
                      maxLength={botNameLimit}
                      disabled={busy}
                      autoFocus={mode === 'create'}
                      aria-label={t('botPanel.name')}
                      onChange={(event) => {
                        setName(event.target.value);
                        onClearError?.();
                      }}
                    />
                    <Pencil className="clay-dialog-name-icon" size={16} aria-hidden="true" />
                  </label>
                </div>
              ) : (
                <span className="clay-dialog-name">{initialName}</span>
              )}
              {error && <Notice kind="error">{error}</Notice>}
            </div>

            <div className="clay-dialog-options">
              <fieldset className="clay-group">
                <legend className="sr-only">{t('botPanel.color')}</legend>
                <div className="clay-swatches">
                  {clayColors.map((entry) => (
                    <label
                      key={entry.id}
                      className="clay-swatch"
                      title={t(`botPanel.colors.${entry.id}`)}
                    >
                      <input
                        type="radio"
                        name="clay-color"
                        value={entry.id}
                        checked={draft.color === entry.id}
                        onChange={() =>
                          setDraft((current) => ({ ...current, color: entry.id as ClayColor }))
                        }
                      />
                      <i style={{ background: entry.base }} />
                    </label>
                  ))}
                </div>
              </fieldset>

              <fieldset className="clay-group">
                <legend className="sr-only">{t('botPanel.character')}</legend>
                <div className="clay-tiles">
                  {clayCharacterOptions.map((item) => (
                    <label
                      key={item.id}
                      className="clay-tile"
                      title={t(`botPanel.characters.${item.id}`)}
                    >
                      <input
                        type="radio"
                        name="clay-character"
                        value={item.id}
                        checked={draft.character === item.id}
                        onChange={() =>
                          setDraft((current) => ({
                            ...current,
                            character: item.id as ClayCharacter,
                          }))
                        }
                      />
                      <span className="clay-tile-canvas">
                        <ClayAvatar
                          config={{ ...draft, character: item.id as ClayCharacter }}
                          animated={false}
                          size={50}
                        />
                      </span>
                    </label>
                  ))}
                </div>
              </fieldset>

              <fieldset className="clay-group">
                <legend className="clay-group-label">{t('botPanel.style')}</legend>
                <div
                  className="clay-segmented"
                  role="radiogroup"
                  aria-label={t('botPanel.style')}
                  aria-describedby="clay-style-hint"
                >
                  {clayFinishes.map((entry) => (
                    <label key={entry.id} className="clay-segment">
                      <input
                        type="radio"
                        name="clay-finish"
                        value={entry.id}
                        checked={finish === entry.id}
                        onChange={() => setClayFinish(entry.id)}
                      />
                      <span>{t(`botPanel.finishes.${entry.id}`)}</span>
                    </label>
                  ))}
                </div>
                <span id="clay-style-hint" className="clay-group-hint">
                  {t('botPanel.styleHint')}
                </span>
              </fieldset>
            </div>
          </div>

          <div className="clay-dialog-foot">
            <Button type="button" variant="ghost" disabled={busy} onClick={shuffle}>
              {t('botPanel.shuffle')}
            </Button>
            <Button type="submit" disabled={!canSubmit}>
              {primaryLabel}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
